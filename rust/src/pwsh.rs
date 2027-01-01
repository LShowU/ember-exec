//! Warm persistent PowerShell worker pool.
//!
//! Protocol (identical to the Node engine):
//!   worker prints `__EMBER_READY__` once, then loops reading
//!   `__EMBER_JOB__|<nonce>|<cwdB64>|<codeB64>` lines from stdin and answering
//!   with stdout output followed by
//!   `__EMBER_DONE__<nonce>__<exitCode>__<rssKB>__`.

use base64::Engine as _;
use serde_json::{json, Value};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, Mutex as AsyncMutex};

use crate::output::{append_capped, format_streams, kill_tree};

pub const WARM_BOOT_SCRIPT: &str = r#"try { [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ProgressPreference = "SilentlyContinue"
[Console]::Out.WriteLine("__EMBER_READY__")
[Console]::Out.Flush()
while ($null -ne ($__line = [Console]::In.ReadLine())) {
  if (-not $__line.StartsWith("__EMBER_JOB__")) { continue }
  $__parts = $__line.Split("|", 4)
  $__nonce = $__parts[1]
  $__cwd = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($__parts[2]))
  $__code = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($__parts[3]))
  $__ec = 0
  try {
    $Error.Clear()
    $ErrorActionPreference = "Continue"
    if ($__cwd -and (Test-Path -LiteralPath $__cwd)) { Set-Location -LiteralPath $__cwd }
    $global:LASTEXITCODE = 0
    $__sb = [ScriptBlock]::Create($__code)
    & $__sb 2>&1 | ForEach-Object {
      if ($_ -is [System.Management.Automation.ErrorRecord]) {
        [Console]::Error.WriteLine($_.ToString())
        [Console]::Error.Flush()
      } elseif ($_ -is [string]) {
        [Console]::Out.WriteLine($_)
        [Console]::Out.Flush()
      } else {
        [Console]::Out.WriteLine(($_ | Out-String).TrimEnd("`r","`n"))
        [Console]::Out.Flush()
      }
    }
    if ($null -ne $global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { $__ec = [int]$global:LASTEXITCODE }
    elseif ($Error.Count -gt 0) {
      $__realErr = $Error | Where-Object { $_.FullyQualifiedErrorId -notin @("NativeCommandError", "NativeCommandErrorMessage") }
      if ($__realErr) { $__ec = 1 }
    }
  } catch {
    $__ec = 1
    [Console]::Error.WriteLine($_.Exception.Message)
    if ($_.InvocationInfo -and $_.InvocationInfo.PositionMessage) { [Console]::Error.WriteLine($_.InvocationInfo.PositionMessage) }
  }
  $__rss = 0
  try { $__rss = [int]([System.Diagnostics.Process]::GetCurrentProcess().WorkingSet64 / 1KB) } catch {}
  [Console]::Out.Flush()
  [Console]::Error.Flush()
  [Console]::Out.WriteLine("__EMBER_DONE__" + $__nonce + "__" + $__ec + "__" + $__rss + "__")
  [Console]::Out.Flush()
}"#;

const MAX_WARM_WORKERS: usize = 6;
/// Idle workers beyond the first are disposed after this long, so a burst of
/// concurrent calls does not leave a pile of ~100MB pwsh processes behind.
const IDLE_TRIM_SECS: u64 = 60;
const MAX_WARM_RSS_MB: f64 = 300.0;

pub fn resolve_pwsh_binary() -> (String, bool) {
    for p in [
        "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
        "C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe",
    ] {
        if std::path::Path::new(p).is_file() {
            return (p.to_string(), true);
        }
    }
    if let Some(p) = crate::pathutil::resolve_on_path(&["pwsh"]) {
        return (p, true);
    }
    ("powershell.exe".to_string(), false)
}

pub enum Ev {
    Out(String),
    Err(String),
    Exit(i32),
}

/// Incremental UTF-8 decoder that survives chunk boundaries.
struct Utf8Chunker {
    pending: Vec<u8>,
}

impl Utf8Chunker {
    fn new() -> Self {
        Self {
            pending: Vec::new(),
        }
    }
    fn push(&mut self, chunk: &[u8]) -> String {
        self.pending.extend_from_slice(chunk);
        match std::str::from_utf8(&self.pending) {
            Ok(s) => {
                let out = s.to_string();
                self.pending.clear();
                out
            }
            Err(e) => {
                let valid = e.valid_up_to();
                let out = String::from_utf8_lossy(&self.pending[..valid]).into_owned();
                self.pending.drain(..valid);
                out
            }
        }
    }
}

pub struct WarmPwshWorker {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    rx: mpsc::UnboundedReceiver<Ev>,
    ready: bool,
    pub dead: bool,
    pub busy: bool,
    pub last_rss_mb: f64,
    pub last_used_at: Instant,
    pub warmed: bool,
    buf: String,
    err_buf: String,
    /// Shared death flag so the pool can prune without taking the worker lock.
    pub dead_flag: Arc<AtomicBool>,
}

impl WarmPwshWorker {
    fn mark_dead(&mut self) {
        self.dead = true;
        self.dead_flag.store(true, Ordering::SeqCst);
    }
}

impl WarmPwshWorker {
    pub fn spawn(bin: &str) -> Self {
        let (tx, rx) = mpsc::unbounded_channel::<Ev>();
        let encoded = {
            let bytes: Vec<u8> = WARM_BOOT_SCRIPT
                .encode_utf16()
                .flat_map(|u| u.to_le_bytes())
                .collect();
            base64::engine::general_purpose::STANDARD.encode(bytes)
        };
        let mut cmd = Command::new(bin);
        cmd.args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-EncodedCommand",
            &encoded,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
        cmd.env_remove("ELECTRON_RUN_AS_NODE");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }

        let mut worker = WarmPwshWorker {
            child: None,
            stdin: None,
            rx,
            ready: false,
            dead: false,
            busy: false,
            last_rss_mb: 0.0,
            last_used_at: Instant::now(),
            warmed: false,
            buf: String::new(),
            err_buf: String::new(),
            dead_flag: Arc::new(AtomicBool::new(false)),
        };

        match cmd.spawn() {
            Ok(mut child) => {
                worker.stdin = child.stdin.take();
                let mut out = child.stdout.take().unwrap();
                let mut err = child.stderr.take().unwrap();
                let tx_o = tx.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 8192];
                    let mut dec = Utf8Chunker::new();
                    loop {
                        match out.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                let s = dec.push(&buf[..n]);
                                if !s.is_empty() && tx_o.send(Ev::Out(s)).is_err() {
                                    break;
                                }
                            }
                        }
                    }
                    let _ = tx_o.send(Ev::Exit(-1));
                });
                let tx_e = tx.clone();
                tokio::spawn(async move {
                    let mut buf = [0u8; 8192];
                    let mut dec = Utf8Chunker::new();
                    loop {
                        match err.read(&mut buf).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                let s = dec.push(&buf[..n]);
                                if !s.is_empty() && tx_e.send(Ev::Err(s)).is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
                worker.child = Some(child);
            }
            Err(_) => {
                worker.dead = true;
            }
        }
        worker
    }

    pub fn pid(&self) -> u32 {
        self.child.as_ref().and_then(|c| c.id()).unwrap_or(0)
    }

    pub async fn wait_ready(&mut self, timeout_ms: u64) -> Result<(), String> {
        if self.ready {
            return Ok(());
        }
        if self.dead {
            return Err("Worker dead".to_string());
        }
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        while !self.ready {
            let remain = deadline.saturating_duration_since(Instant::now());
            if remain.is_zero() {
                self.dispose();
                return Err("Warm pwsh worker boot timeout".to_string());
            }
            match tokio::time::timeout(remain, self.rx.recv()).await {
                Ok(Some(Ev::Out(s))) => {
                    self.buf.push_str(&s);
                    if let Some(idx) = self.buf.find("__EMBER_READY__") {
                        self.ready = true;
                        let cut = idx + "__EMBER_READY__".len();
                        let rest = self.buf[cut..].to_string();
                        self.buf = rest
                            .strip_prefix("\r\n")
                            .or_else(|| rest.strip_prefix('\n'))
                            .unwrap_or(&rest)
                            .to_string();
                    }
                }
                Ok(Some(Ev::Err(s))) => {
                    append_capped(&mut self.err_buf, &s);
                }
                Ok(Some(Ev::Exit(_))) | Ok(None) => {
                    self.mark_dead();
                    return Err("Warm pwsh worker exited before ready".to_string());
                }
                Err(_) => {
                    self.dispose();
                    return Err("Warm pwsh worker boot timeout".to_string());
                }
            }
        }
        Ok(())
    }

    pub async fn run(&mut self, code: &str, opts: &RunOpts) -> Value {
        if self.dead {
            return json!({"ok": false, "lang": "pwsh", "warm": true, "exitCode": -1, "error": "Worker dead", "output": "", "truncated": false, "totalLines": 0});
        }
        let nonce = crate::output::now_ms().to_string() + &format!("{:x}", std::process::id());
        let t0 = Instant::now();

        let cwd_b64 = base64::engine::general_purpose::STANDARD.encode(opts.cwd.as_bytes());
        let code_b64 = base64::engine::general_purpose::STANDARD.encode(code.as_bytes());
        let line = format!("__EMBER_JOB__|{}|{}|{}\n", nonce, cwd_b64, code_b64);
        if let Some(stdin) = self.stdin.as_mut() {
            if stdin.write_all(line.as_bytes()).await.is_err() {
                self.mark_dead();
                return json!({"ok": false, "lang": "pwsh", "warm": true, "exitCode": -1, "error": "stdin write failed", "output": "", "truncated": false, "totalLines": 0});
            }
            let _ = stdin.flush().await;
        }

        let mut stdout = String::new();
        let mut stderr = String::new();
        let marker = format!("__EMBER_DONE__{}__", nonce);
        let deadline = Instant::now() + Duration::from_millis(opts.timeout_ms);
        let mut idle_deadline = if opts.idle_timeout_ms > 0 {
            Some(Instant::now() + Duration::from_millis(opts.idle_timeout_ms))
        } else {
            None
        };

        let mut timed_out: Option<String> = None;
        let mut exit_code: Option<i32> = None;

        loop {
            let now = Instant::now();
            if now >= deadline {
                timed_out = Some(format!("总超时 ({}ms)", opts.timeout_ms));
                break;
            }
            let mut wait = deadline.saturating_duration_since(now);
            if let Some(id) = idle_deadline {
                if id <= now {
                    timed_out = Some(format!("无输出空闲超时 ({}ms)", opts.idle_timeout_ms));
                    break;
                }
                wait = wait.min(id.saturating_duration_since(now));
            }
            match tokio::time::timeout(wait, self.rx.recv()).await {
                Ok(Some(Ev::Out(s))) => {
                    self.buf.push_str(&s);
                    if let Some(idx) = self.buf.find(&marker) {
                        let after = self.buf[idx + marker.len()..].to_string();
                        // exit code then rss
                        if let Some(parsed) = parse_done_tail(&after) {
                            let (ec, rss_kb, consumed) = parsed;
                            stdout.push_str(&self.buf[..idx]);
                            if rss_kb > 0 {
                                self.last_rss_mb = (rss_kb as f64 / 1024.0 * 10.0).round() / 10.0;
                            }
                            let rest = after[consumed..].to_string();
                            self.buf = rest
                                .strip_prefix("\r\n")
                                .or_else(|| rest.strip_prefix('\n'))
                                .unwrap_or(&rest)
                                .to_string();
                            self.last_used_at = Instant::now();
                            exit_code = Some(ec);
                            break;
                        }
                    }
                    if let Some(id) = idle_deadline.as_mut() {
                        *id = Instant::now() + Duration::from_millis(opts.idle_timeout_ms);
                    }
                    // streaming flush: keep the tail so the sentinel can still match
                    if self.buf.len() > 96 {
                        let cut = self.buf.len() - 96;
                        let mut cut = cut;
                        while cut > 0 && !self.buf.is_char_boundary(cut) {
                            cut -= 1;
                        }
                        let chunk = self.buf[..cut].to_string();
                        stdout.push_str(&chunk);
                        self.buf = self.buf[cut..].to_string();
                    }
                }
                Ok(Some(Ev::Err(s))) => {
                    append_capped(&mut stderr, &s);
                    if let Some(id) = idle_deadline.as_mut() {
                        *id = Instant::now() + Duration::from_millis(opts.idle_timeout_ms);
                    }
                }
                Ok(Some(Ev::Exit(code))) => {
                    self.mark_dead();
                    // The reader task sends -1; ask the child for its real code.
                    let real = if let Some(child) = self.child.as_mut() {
                        match tokio::time::timeout(
                            Duration::from_millis(800),
                            child.wait(),
                        )
                        .await
                        {
                            Ok(Ok(status)) => status.code(),
                            _ => None,
                        }
                    } else {
                        None
                    };
                    exit_code = Some(real.unwrap_or(code));
                    break;
                }
                Ok(None) => {
                    self.mark_dead();
                    break;
                }
                Err(_) => {
                    // timed out on this slice
                    let now2 = Instant::now();
                    if now2 >= deadline {
                        timed_out = Some(format!("总超时 ({}ms)", opts.timeout_ms));
                    } else {
                        timed_out = Some(format!("无输出空闲超时 ({}ms)", opts.idle_timeout_ms));
                    }
                    break;
                }
            }
        }

        if timed_out.is_some() {
            self.mark_dead();
            stdout.push_str(&self.buf);
            self.buf.clear();
            kill_tree(self.pid());
        }

        let ms = t0.elapsed().as_millis() as u64;
        let fmt = format_streams(&stdout, &stderr, opts.max_lines, opts.max_chars, "");
        let mut res = json!({
            "ok": timed_out.is_none() && exit_code == Some(0),
            "lang": "pwsh",
            "warm": true,
            "exitCode": if timed_out.is_some() { 124 } else { exit_code.unwrap_or(0) },
            "timedOut": timed_out.is_some(),
            "timeoutReason": timed_out,
            "ms": ms,
            "output": fmt.output,
            "truncated": fmt.truncated,
            "totalLines": fmt.total_lines,
            "fullLogPath": fmt.full_log_path,
        });
        if let Some(s) = fmt.stderr {
            res["stderr"] = Value::String(s);
        }
        if let Some(name) = &opts.session_name {
            res["session"] = Value::String(name.clone());
        }
        res
    }

    pub fn dispose(&mut self) {
        self.mark_dead();
        let pid = self.pid();
        if let Some(mut c) = self.child.take() {
            let _ = c.start_kill();
        }
        if pid > 0 {
            kill_tree(pid);
        }
    }
}

fn parse_done_tail(after: &str) -> Option<(i32, i64, usize)> {
    let bytes = after.as_bytes();
    let mut i = 0;
    let mut neg = false;
    if i < bytes.len() && bytes[i] == b'-' {
        neg = true;
        i += 1;
    }
    let start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == start {
        return None;
    }
    let ec: i32 = std::str::from_utf8(&bytes[start..i]).ok()?.parse().ok()?;
    let ec = if neg { -ec } else { ec };
    if i + 1 >= bytes.len() || bytes[i] != b'_' || bytes[i + 1] != b'_' {
        return None;
    }
    i += 2;
    let rstart = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let rss: i64 = if i > rstart {
        std::str::from_utf8(&bytes[rstart..i]).ok()?.parse().unwrap_or(0)
    } else {
        0
    };
    if i + 1 < bytes.len() && bytes[i] == b'_' && bytes[i + 1] == b'_' {
        i += 2;
    }
    // consume trailing newline
    if i < bytes.len() && bytes[i] == b'\r' {
        i += 1;
    }
    if i < bytes.len() && bytes[i] == b'\n' {
        i += 1;
    }
    Some((ec, rss, i))
}

pub struct RunOpts {
    pub cwd: String,
    pub timeout_ms: u64,
    pub idle_timeout_ms: u64,
    pub max_lines: usize,
    pub max_chars: usize,
    pub session_name: Option<String>,
}

impl Default for RunOpts {
    fn default() -> Self {
        Self {
            cwd: std::env::current_dir()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default(),
            timeout_ms: 30_000,
            idle_timeout_ms: 20_000,
            max_lines: 100,
            max_chars: 8000,
            session_name: None,
        }
    }
}

pub struct PwshPool {
    workers: Vec<Arc<AsyncMutex<WarmPwshWorker>>>,
    busy: Vec<Arc<AtomicBool>>,
    dead: Vec<Arc<AtomicBool>>,
    last_used: Vec<Instant>,
    pub hits: u64,
    pub cold: u64,
}

impl PwshPool {
    pub fn new() -> Self {
        Self {
            workers: Vec::new(),
            busy: Vec::new(),
            dead: Vec::new(),
            last_used: Vec::new(),
            hits: 0,
            cold: 0,
        }
    }

    /// Drop every worker whose shared death flag is set.
    fn prune(&mut self) {
        let mut i = 0;
        while i < self.workers.len() {
            if self.dead[i].load(Ordering::SeqCst) {
                self.workers.remove(i);
                self.busy.remove(i);
                self.dead.remove(i);
                self.last_used.remove(i);
            } else {
                i += 1;
            }
        }
    }

    /// Dispose idle workers past the first so a burst does not pin memory.
    fn trim_idle(&mut self) {
        let now = Instant::now();
        let mut i = 0;
        while i < self.workers.len() && self.workers.len() > 1 {
            let idle = now.duration_since(self.last_used[i])
                > Duration::from_secs(IDLE_TRIM_SECS);
            if idle && !self.busy[i].load(Ordering::SeqCst) {
                if let Ok(mut g) = self.workers[i].try_lock() {
                    g.dispose();
                }
                self.workers.remove(i);
                self.busy.remove(i);
                self.dead.remove(i);
                self.last_used.remove(i);
            } else {
                i += 1;
            }
        }
    }

    fn push_worker(&mut self, bin: &str, busy_now: bool) -> (Arc<AsyncMutex<WarmPwshWorker>>, Arc<AtomicBool>, Arc<AtomicBool>) {
        let w = Arc::new(AsyncMutex::new(WarmPwshWorker::spawn(bin)));
        let busy = Arc::new(AtomicBool::new(busy_now));
        let dead = w
            .try_lock()
            .map(|g| g.dead_flag.clone())
            .unwrap_or_else(|_| Arc::new(AtomicBool::new(false)));
        self.workers.push(w.clone());
        self.busy.push(busy.clone());
        self.dead.push(dead.clone());
        self.last_used.push(Instant::now());
        self.cold += 1;
        (w, busy, dead)
    }

    pub fn warm_up(&mut self, bin: &str) {
        self.prune();
        if self.workers.is_empty() {
            self.push_worker(bin, false);
        }
    }

    /// Pick a free worker **without holding the pool lock across the run**.
    ///
    /// The old `run()` kept the pool mutex for the whole command, so concurrent
    /// callers serialised even though the pool has room for several workers.
    /// Returns (worker, busy_flag); `None` means every worker is busy.
    pub fn pick(&mut self, bin: &str) -> Option<(Arc<AsyncMutex<WarmPwshWorker>>, Arc<AtomicBool>)> {
        self.prune();
        self.trim_idle();
        for i in 0..self.workers.len() {
            if !self.busy[i].swap(true, Ordering::SeqCst) {
                self.hits += 1;
                self.last_used[i] = Instant::now();
                return Some((self.workers[i].clone(), self.busy[i].clone()));
            }
        }
        if self.workers.len() < MAX_WARM_WORKERS {
            let (w, busy, _dead) = self.push_worker(bin, true);
            return Some((w, busy));
        }
        None
    }

    /// Last-resort: spawn an extra worker past the cap (used after the wait
    /// deadline expires so a caller is never blocked indefinitely).
    pub fn pick_any(&mut self, bin: &str) -> (Arc<AsyncMutex<WarmPwshWorker>>, Arc<AtomicBool>) {
        let (w, busy, _dead) = self.push_worker(bin, true);
        (w, busy)
    }

    /// Housekeeping after a run: drop dead workers, keep at least one alive.
    pub fn after_run(&mut self, bin: &str) {
        self.prune();
        if self.workers.is_empty() {
            self.push_worker(bin, false);
        }
    }

    pub async fn run(&mut self, bin: &str, code: &str, opts: RunOpts) -> Value {
        let deadline = Instant::now() + Duration::from_millis(opts.timeout_ms.max(1000));
        loop {
            if let Some((w, busy)) = self.pick(bin) {
                let mut guard = w.lock().await;
                let _ = guard.wait_ready(8000).await;
                let res = guard.run(code, &opts).await;
                drop(guard);
                busy.store(false, Ordering::SeqCst);
                self.after_run(bin);
                return res;
            }
            if Instant::now() >= deadline {
                let (w, busy) = self.pick_any(bin);
                let mut guard = w.lock().await;
                let _ = guard.wait_ready(8000).await;
                let res = guard.run(code, &opts).await;
                drop(guard);
                busy.store(false, Ordering::SeqCst);
                return res;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    pub async fn dispose_all(&mut self) {
        for w in self.workers.drain(..) {
            let mut g = w.lock().await;
            g.dispose();
        }
        self.busy.clear();
        self.dead.clear();
        self.last_used.clear();
    }
}
