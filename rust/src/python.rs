//! Warm persistent Python kernel pool.
//!
//! Protocol (identical to the Node engine):
//!   worker prints `__EMBER_PY_READY__\n`, then loops reading
//!   `__EMBER_PY_JOB__|<nonce>|<cwdB64>|<codeB64>` from stdin and answering
//!   with stdout output, then on stderr `__EMBER_PY_ERR_DONE__|<nonce>\n`,
//!   then on stdout `__EMBER_PY_DONE__|<nonce>|<exitCode>|<rssKB>\n`.

use base64::Engine as _;
use serde_json::{json, Value};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, Mutex as AsyncMutex};

use crate::output::{append_capped, format_streams, kill_tree};

/// Matches the Node engine's MAX_WARM_PYTHON_WORKERS.
const MAX_WARM_PYTHON_WORKERS: usize = 4;

pub const WARM_PYTHON_BOOT_SCRIPT: &str = r#"import sys, os, io, gc, base64, traceback, contextlib
_EMBER_STATEFUL = (os.environ.pop("EMBER_PY_STATEFUL", "0") == "1")
_real_in = sys.stdin
_real_out = sys.stdout
_real_err = sys.stderr
try:
    _real_in.reconfigure(encoding="utf-8", errors="replace")
    _real_out.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
    _real_err.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)
except Exception:
    pass
_ember_rss_fn = None
if sys.platform == "win32":
    try:
        import ctypes
        from ctypes import wintypes
        class _PMC(ctypes.Structure):
            _fields_ = [
                ("cb", wintypes.DWORD),
                ("PageFaultCount", wintypes.DWORD),
                ("PeakWorkingSetSize", ctypes.c_size_t),
                ("WorkingSetSize", ctypes.c_size_t),
                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPagedPoolUsage", ctypes.c_size_t),
                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                ("PagefileUsage", ctypes.c_size_t),
                ("PeakPagefileUsage", ctypes.c_size_t),
            ]
        _k32 = ctypes.windll.kernel32
        _k32.GetCurrentProcess.restype = wintypes.HANDLE
        _k32.K32GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD]
        _k32.K32GetProcessMemoryInfo.restype = wintypes.BOOL
        _proc_h = _k32.GetCurrentProcess()
        _pmc = _PMC()
        _pmc.cb = ctypes.sizeof(_PMC)
        def _win_rss_kb():
            try:
                if _k32.K32GetProcessMemoryInfo(_proc_h, ctypes.byref(_pmc), _pmc.cb):
                    return int(_pmc.WorkingSetSize // 1024)
            except Exception:
                pass
            return 0
        _ember_rss_fn = _win_rss_kb
    except Exception:
        _ember_rss_fn = lambda: 0
else:
    try:
        import resource
        _ember_rss_fn = lambda: int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    except Exception:
        _ember_rss_fn = lambda: 0
class _EmberStream:
    def __init__(self, target):
        self._t = target
        self.encoding = "utf-8"
        self.errors = "replace"
    def write(self, s):
        if not s:
            return 0
        if isinstance(s, bytes):
            s = s.decode("utf-8", errors="replace")
        n = self._t.write(s)
        self._t.flush()
        return n
    def writelines(self, lines):
        for l in lines:
            self.write(l)
    def flush(self):
        self._t.flush()
    def isatty(self):
        return False
    def fileno(self):
        return self._t.fileno()
    @property
    def buffer(self):
        return getattr(self._t, "buffer", None)
_base_sys_path = list(sys.path)
_stateful_ns = {"__name__": "__main__", "__builtins__": __builtins__}
_job_count = 0
sys.argv = ["<ember_exec>"]
_real_out.write("__EMBER_PY_READY__\n")
_real_out.flush()
while True:
    _line = _real_in.readline()
    if not _line:
        break
    _line = _line.rstrip("\r\n")
    if not _line.startswith("__EMBER_PY_JOB__|"):
        continue
    _parts = _line.split("|", 3)
    if len(_parts) < 4:
        continue
    _nonce = _parts[1]
    _cwd = base64.b64decode(_parts[2]).decode("utf-8", errors="replace")
    _code = base64.b64decode(_parts[3]).decode("utf-8", errors="replace")
    _ec = 0
    _out_proxy = _EmberStream(_real_out)
    _err_proxy = _EmberStream(_real_err)
    _saved_stdin = sys.stdin
    _saved_path = None
    _ns = None
    try:
        if _cwd and os.path.isdir(_cwd):
            os.chdir(_cwd)
        _cur_dir = os.getcwd()
        if _EMBER_STATEFUL:
            _ns = _stateful_ns
            if not sys.path or sys.path[0] != _cur_dir:
                sys.path.insert(0, _cur_dir)
        else:
            _saved_path = list(sys.path)
            sys.path[:] = [_cur_dir] + [p for p in _base_sys_path if p != _cur_dir]
            sys.argv = ["<ember_exec>"]
            _ns = {"__name__": "__main__", "__builtins__": __builtins__}
        sys.stdin = io.StringIO("")
        with contextlib.redirect_stdout(_out_proxy), contextlib.redirect_stderr(_err_proxy):
            try:
                _compiled = compile(_code, "<ember_exec>", "exec")
                exec(_compiled, _ns)
            except SystemExit as _se:
                if _se.code is None:
                    _ec = 0
                elif isinstance(_se.code, int):
                    _ec = int(_se.code)
                else:
                    _ec = 1
                    _err_proxy.write(str(_se.code) + "\n")
            except BaseException as _ex:
                _ec = 1
                _tb = sys.exc_info()[2]
                if isinstance(_ex, SyntaxError):
                    traceback.print_exception(type(_ex), _ex, None, file=_err_proxy)
                else:
                    if _tb is not None and _tb.tb_next is not None:
                        _tb = _tb.tb_next
                    traceback.print_exception(type(_ex), _ex, _tb, file=_err_proxy)
    except BaseException:
        _ec = 1
        _err_proxy.write(traceback.format_exc())
    finally:
        sys.stdin = _saved_stdin
        if not _EMBER_STATEFUL:
            if _saved_path is not None:
                sys.path[:] = _saved_path
            if _ns is not None:
                _ns.clear()
                _ns = None
            _job_count += 1
            if _job_count % 5 == 0:
                gc.collect()
    _rss_kb = _ember_rss_fn() if _ember_rss_fn else 0
    _real_err.flush()
    _real_err.write("__EMBER_PY_ERR_DONE__|" + _nonce + "\n")
    _real_err.flush()
    _real_out.flush()
    _real_out.write("__EMBER_PY_DONE__|" + _nonce + "|" + str(_ec) + "|" + str(_rss_kb) + "\n")
    _real_out.flush()"#;

pub enum Ev {
    Out(String),
    Err(String),
    Exit(i32),
}

struct Utf8Chunker {
    pending: Vec<u8>,
}
impl Utf8Chunker {
    fn new() -> Self {
        Self { pending: Vec::new() }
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

pub struct WarmPythonWorker {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    rx: mpsc::UnboundedReceiver<Ev>,
    ready: bool,
    pub dead: bool,
    pub busy: bool,
    pub last_rss_mb: f64,
    pub last_used_at: Instant,
    pub calls: u64,
    pub python_bin: String,
    pub stateful: bool,
    buf: String,
    err_buf: String,
    err_done_seen: bool,
    /// Shared death flag so the pool can prune without taking the worker lock.
    pub dead_flag: Arc<std::sync::atomic::AtomicBool>,
}

impl WarmPythonWorker {
    fn mark_dead(&mut self) {
        self.dead = true;
        self.dead_flag
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }
}

impl WarmPythonWorker {
    pub fn spawn(python_bin: &str, stateful: bool) -> Self {
        let (tx, rx) = mpsc::unbounded_channel::<Ev>();
        let mut cmd = Command::new(python_bin);
        cmd.args(["-u", "-X", "utf8", "-c", WARM_PYTHON_BOOT_SCRIPT])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        cmd.env("PYTHONIOENCODING", "utf-8");
        cmd.env("PYTHONUTF8", "1");
        cmd.env("PYTHONUNBUFFERED", "1");
        cmd.env("EMBER_PY_STATEFUL", if stateful { "1" } else { "0" });
        cmd.env_remove("ELECTRON_RUN_AS_NODE");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }

        let mut worker = WarmPythonWorker {
            child: None,
            stdin: None,
            rx,
            ready: false,
            dead: false,
            busy: false,
            last_rss_mb: 0.0,
            last_used_at: Instant::now(),
            calls: 0,
            python_bin: python_bin.to_string(),
            stateful,
            buf: String::new(),
            err_buf: String::new(),
            err_done_seen: false,
            dead_flag: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };

        match cmd.spawn() {
            Ok(mut child) => {
                worker.stdin = child.stdin.take();
                let mut out = child.stdout.take().unwrap();
                let mut err = child.stderr.take().unwrap();
                let tx_o = tx.clone();
                tokio::spawn(async move {
                    let mut b = [0u8; 8192];
                    let mut dec = Utf8Chunker::new();
                    loop {
                        match out.read(&mut b).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                let s = dec.push(&b[..n]);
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
                    let mut b = [0u8; 8192];
                    let mut dec = Utf8Chunker::new();
                    loop {
                        match err.read(&mut b).await {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                let s = dec.push(&b[..n]);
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
                return Err("Warm python worker boot timeout".to_string());
            }
            match tokio::time::timeout(remain, self.rx.recv()).await {
                Ok(Some(Ev::Out(s))) => {
                    self.buf.push_str(&s);
                    if let Some(idx) = self.buf.find("__EMBER_PY_READY__") {
                        self.ready = true;
                        let cut = idx + "__EMBER_PY_READY__".len();
                        let rest = self.buf[cut..].to_string();
                        self.buf = rest
                            .strip_prefix("\r\n")
                            .or_else(|| rest.strip_prefix('\n'))
                            .unwrap_or(&rest)
                            .to_string();
                    }
                }
                Ok(Some(Ev::Err(s))) => append_capped(&mut self.err_buf, &s),
                Ok(Some(Ev::Exit(_))) | Ok(None) => {
                    self.mark_dead();
                    return Err("Warm python worker exited before ready".to_string());
                }
                Err(_) => {
                    self.dispose();
                    return Err("Warm python worker boot timeout".to_string());
                }
            }
        }
        Ok(())
    }

    pub async fn run(&mut self, code: &str, opts: &RunOpts) -> Value {
        if self.dead {
            return json!({"ok": false, "lang": "python", "warm": true, "exitCode": -1, "error": "Worker dead", "output": "", "truncated": false, "totalLines": 0});
        }
        self.calls += 1;
        let nonce = crate::output::now_ms().to_string() + &format!("{:x}", std::process::id());
        let t0 = Instant::now();
        let cwd_b64 = base64::engine::general_purpose::STANDARD.encode(opts.cwd.as_bytes());
        let code_b64 = base64::engine::general_purpose::STANDARD.encode(code.as_bytes());
        let line = format!("__EMBER_PY_JOB__|{}|{}|{}\n", nonce, cwd_b64, code_b64);
        if let Some(stdin) = self.stdin.as_mut() {
            if stdin.write_all(line.as_bytes()).await.is_err() {
                self.mark_dead();
                return json!({"ok": false, "lang": "python", "warm": true, "exitCode": -1, "error": "stdin write failed", "output": "", "truncated": false, "totalLines": 0});
            }
            let _ = stdin.flush().await;
        }

        let mut stdout = String::new();
        let mut stderr = String::new();
        self.err_done_seen = false;
        let marker = format!("__EMBER_PY_DONE__|{}|", nonce);
        let err_marker = format!("__EMBER_PY_ERR_DONE__|{}", nonce);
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
                        if let Some((ec, rss, consumed)) = parse_py_done_tail(&after) {
                            stdout.push_str(&self.buf[..idx]);
                            if rss > 0 {
                                self.last_rss_mb = (rss as f64 / 1024.0 * 10.0).round() / 10.0;
                            }
                            let rest = after[consumed..].to_string();
                            self.buf = rest
                                .strip_prefix("\r\n")
                                .or_else(|| rest.strip_prefix('\n'))
                                .unwrap_or(&rest)
                                .to_string();
                            self.last_used_at = Instant::now();
                            exit_code = Some(ec);
                            // stdout and stderr are separate pipes, so the stderr
                            // chunks may still be in flight. Drain briefly so the
                            // traceback is not lost.
                            let drain_deadline = Instant::now() + Duration::from_millis(300);
                            while !self.err_done_seen && Instant::now() < drain_deadline {
                                match tokio::time::timeout(
                                    Duration::from_millis(50),
                                    self.rx.recv(),
                                )
                                .await
                                {
                                    Ok(Some(Ev::Err(es))) => {
                                        if let Some(eidx) = es.find(&err_marker) {
                                            append_capped(&mut stderr, &es[..eidx]);
                                            self.err_done_seen = true;
                                            // the stderr side is complete: stop now
                                            break;
                                        } else {
                                            append_capped(&mut stderr, &es);
                                        }
                                    }
                                    Ok(Some(Ev::Out(_))) => {}
                                    Ok(Some(Ev::Exit(_))) | Ok(None) => break,
                                    Err(_) => {
                                        if self.err_done_seen {
                                            break;
                                        }
                                    }
                                }
                            }
                            break;
                        }
                    }
                    if let Some(id) = idle_deadline.as_mut() {
                        *id = Instant::now() + Duration::from_millis(opts.idle_timeout_ms);
                    }
                    if self.buf.len() > 96 {
                        let mut cut = self.buf.len() - 96;
                        while cut > 0 && !self.buf.is_char_boundary(cut) {
                            cut -= 1;
                        }
                        stdout.push_str(&self.buf[..cut]);
                        self.buf = self.buf[cut..].to_string();
                    }
                }
                Ok(Some(Ev::Err(s))) => {
                    if let Some(idx) = s.find(&err_marker) {
                        // everything before the marker is real stderr
                        append_capped(&mut stderr, &s[..idx]);
                        self.err_done_seen = true;
                    } else {
                        append_capped(&mut stderr, &s);
                    }
                    if let Some(id) = idle_deadline.as_mut() {
                        *id = Instant::now() + Duration::from_millis(opts.idle_timeout_ms);
                    }
                }
                Ok(Some(Ev::Exit(code))) => {
                    self.mark_dead();
                    let real = if let Some(child) = self.child.as_mut() {
                        match tokio::time::timeout(Duration::from_millis(800), child.wait()).await {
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
            "lang": "python",
            "warm": true,
            "pythonBin": self.python_bin,
            "rssMB": self.last_rss_mb,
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

fn parse_py_done_tail(after: &str) -> Option<(i32, i64, usize)> {
    // after looks like "<ec>|<rss>\n"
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
    if i >= bytes.len() || bytes[i] != b'|' {
        return None;
    }
    i += 1;
    let rstart = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let rss: i64 = if i > rstart {
        std::str::from_utf8(&bytes[rstart..i]).ok()?.parse().unwrap_or(0)
    } else {
        0
    };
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

pub struct PythonPool {
    workers: Vec<Arc<AsyncMutex<WarmPythonWorker>>>,
    busy: Vec<Arc<std::sync::atomic::AtomicBool>>,
    dead: Vec<Arc<std::sync::atomic::AtomicBool>>,
    bin_key: String,
    python_bin: String,
    pub hits: u64,
    pub cold: u64,
}

impl PythonPool {
    pub fn new(python_bin: &str) -> Self {
        Self {
            workers: Vec::new(),
            busy: Vec::new(),
            dead: Vec::new(),
            bin_key: crate::pathutil::normalize_bin_key(python_bin),
            python_bin: python_bin.to_string(),
            hits: 0,
            cold: 0,
        }
    }

    fn prune(&mut self) {
        let mut i = 0;
        while i < self.workers.len() {
            if self.dead[i].load(std::sync::atomic::Ordering::SeqCst) {
                self.workers.remove(i);
                self.busy.remove(i);
                self.dead.remove(i);
            } else {
                i += 1;
            }
        }
    }

    fn push_worker(
        &mut self,
        python_bin: &str,
        busy_now: bool,
    ) -> (
        Arc<AsyncMutex<WarmPythonWorker>>,
        Arc<std::sync::atomic::AtomicBool>,
        Arc<std::sync::atomic::AtomicBool>,
    ) {
        let w = Arc::new(AsyncMutex::new(WarmPythonWorker::spawn(python_bin, false)));
        let busy = Arc::new(std::sync::atomic::AtomicBool::new(busy_now));
        let dead = w
            .try_lock()
            .map(|g| g.dead_flag.clone())
            .unwrap_or_else(|_| Arc::new(std::sync::atomic::AtomicBool::new(false)));
        self.workers.push(w.clone());
        self.busy.push(busy.clone());
        self.dead.push(dead.clone());
        self.cold += 1;
        (w, busy, dead)
    }

    pub fn ensure(&mut self) {
        self.prune();
        if self.workers.is_empty() {
            let bin = self.python_bin.clone();
            self.push_worker(&bin, false);
        }
    }

    pub async fn run(&mut self, python_bin: &str, code: &str, opts: RunOpts) -> Value {
        let key = crate::pathutil::normalize_bin_key(python_bin);
        if key != self.bin_key {
            for w in self.workers.drain(..) {
                let mut g = w.lock().await;
                g.dispose();
            }
            self.busy.clear();
            self.dead.clear();
            self.bin_key = key;
            self.python_bin = python_bin.to_string();
        }
        self.prune();
        if self.workers.is_empty() {
            self.push_worker(python_bin, false);
        }
        let (worker, busy) = match self.pick(python_bin) {
            Some(x) => x,
            None => {
                let (w, b, _d) = self.push_worker(python_bin, true);
                (w, b)
            }
        };
        let mut guard = worker.lock().await;
        let _ = guard.wait_ready(8000).await;
        let res = guard.run(code, &opts).await;
        guard.busy = false;
        drop(guard);
        busy.store(false, std::sync::atomic::Ordering::SeqCst);
        self.after_run(python_bin);
        res
    }

    /// Pick a free python worker without holding the pool lock during the run.
    pub fn pick(
        &mut self,
        python_bin: &str,
    ) -> Option<(Arc<AsyncMutex<WarmPythonWorker>>, Arc<std::sync::atomic::AtomicBool>)> {
        self.prune();
        for i in 0..self.workers.len() {
            if !self.busy[i].swap(true, std::sync::atomic::Ordering::SeqCst) {
                self.hits += 1;
                return Some((self.workers[i].clone(), self.busy[i].clone()));
            }
        }
        if self.workers.len() < MAX_WARM_PYTHON_WORKERS {
            let (w, b, _d) = self.push_worker(python_bin, true);
            return Some((w, b));
        }
        None
    }

    /// Spawn an extra worker past the cap (deadline fallback).
    pub fn pick_any(
        &mut self,
        python_bin: &str,
    ) -> (Arc<AsyncMutex<WarmPythonWorker>>, Arc<std::sync::atomic::AtomicBool>) {
        let (w, b, _d) = self.push_worker(python_bin, true);
        (w, b)
    }

    pub fn after_run(&mut self, python_bin: &str) {
        self.prune();
        if self.workers.is_empty() {
            self.push_worker(python_bin, false);
        }
    }

    pub fn max_rss_mb(&mut self) -> f64 {
        let mut m = 0.0;
        for w in self.workers.iter() {
            if let Ok(g) = w.try_lock() {
                if !g.dead && g.last_rss_mb > m {
                    m = g.last_rss_mb;
                }
            }
        }
        m
    }

    pub async fn dispose_all(&mut self) {
        for w in self.workers.drain(..) {
            let mut g = w.lock().await;
            g.dispose();
        }
        self.busy.clear();
        self.dead.clear();
    }
}
