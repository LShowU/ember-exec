//! `execute_fast` — the dispatcher that mirrors the Node engine's request/response
//! contract.

use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex as AsyncMutex;

use crate::builtins;
use crate::jobs::BgJobManager;
use crate::ops;
use crate::output::format_streams;
use crate::pathutil;
use crate::python::{PythonPool, RunOpts as PyRunOpts};
use crate::pwsh::{resolve_pwsh_binary, PwshPool, RunOpts as PwshRunOpts};
use crate::sessions::SessionManager;

pub struct Engine {
    pub pwsh_pool: Arc<AsyncMutex<PwshPool>>,
    pub python_pool: Arc<AsyncMutex<PythonPool>>,
    pub sessions: Arc<AsyncMutex<SessionManager>>,
    pub jobs: Arc<AsyncMutex<BgJobManager>>,
    pub calls: u64,
    pub builtin_hits: u64,
}

impl Engine {
    pub fn new() -> Self {
        Self {
            pwsh_pool: Arc::new(AsyncMutex::new(PwshPool::new())),
            python_pool: Arc::new(AsyncMutex::new(PythonPool::new("python"))),
            sessions: Arc::new(AsyncMutex::new(SessionManager::new())),
            jobs: Arc::new(AsyncMutex::new(BgJobManager::new())),
            calls: 0,
            builtin_hits: 0,
        }
    }

    /// Pre-warm the shell pool so the first real call is not a cold start.
    pub async fn warm(&self, bin: &str, n: usize) {
        let mut pool = self.pwsh_pool.lock().await;
        for _ in 0..n {
            pool.warm_up(bin);
        }
    }

    pub async fn dispose(&self) {
        self.pwsh_pool.lock().await.dispose_all().await;
        self.python_pool.lock().await.dispose_all().await;
        self.sessions.lock().await.dispose_all().await;
    }
}

fn str_arg(req: &Value, key: &str) -> String {
    req.get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_default()
}

fn num_arg(req: &Value, key: &str, default: u64) -> u64 {
    req.get(key)
        .and_then(|v| v.as_u64())
        .unwrap_or(default)
}

fn cwd_of(req: &Value) -> String {
    let c = str_arg(req, "cwd");
    if !c.trim().is_empty() {
        c
    } else {
        std::env::current_dir()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default()
    }
}

/// `countLines` from the JS builtins: newline count, plus one when the text does
/// not end with a newline; the empty string counts as zero lines.
fn count_lines(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let mut n = text.chars().filter(|c| *c == '\n').count();
    if !text.ends_with('\n') {
        n += 1;
    }
    n
}

/// Strip fields that carry no information so the model pays fewer tokens.
///
///  * `null` values are dropped entirely
///  * `timedOut` / `truncated` are only meaningful when true
///  * the `command` / `argv` echo is dropped (the caller already knows it)
pub(crate) fn compact(mut v: Value) -> Value {
    if let Some(obj) = v.as_object_mut() {
        obj.retain(|_, val| !val.is_null());
        for key in ["timedOut", "truncated"] {
            if obj.get(key) == Some(&Value::Bool(false)) {
                obj.remove(key);
            }
        }
    }
    v
}

fn builtin_result(r: builtins::BuiltinResult, max_lines: usize, max_chars: usize) -> Value {
    let f = format_streams(&r.output, &r.stderr, max_lines, max_chars, "");
    let total_lines = count_lines(&r.output);
    let mut v = json!({
        "ok": r.ok,
        "lang": "sh",
        "builtin": true,
        "exitCode": r.exit_code,
        "ms": 0,
        "output": f.output,
        "truncated": f.truncated || r.truncated,
        "totalLines": total_lines,
        "fullLogPath": f.full_log_path,
    });
    if let Some(s) = f.stderr {
        v["stderr"] = Value::String(s);
    }
    v
}

/// Synchronous subset: only builtins and ops that need no async runtime.
pub fn execute_fast_sync(req: &Value) -> Value {
    compact(execute_fast_sync_inner(req))
}

fn execute_fast_sync_inner(req: &Value) -> Value {
    let op = str_arg(req, "op").to_lowercase();
    if op == "find" || op == "grep" || op == "ls" || op == "tail" || op == "json" || op == "env"
        || op == "diff" || op == "ports" || op == "proc"
    {
        if let Some(r) = ops::dispatch_op(&op, req) {
            return r;
        }
    }
    let lang = str_arg(req, "lang").to_lowercase();
    let is_posix = matches!(lang.as_str(), "sh" | "posix" | "builtin" | "bash");
    let code = {
        let c = str_arg(req, "code");
        if c.is_empty() {
            str_arg(req, "command")
        } else {
            c
        }
    };
    let code = code.trim().to_string();
    if code.is_empty() {
        return json!({"ok": false, "error": "Missing command/code"});
    }
    let cwd = cwd_of(req);
    if is_posix {
        if let Some(r) = builtins::run_builtin(&code, &cwd, num_arg(req, "maxChars", 8000) as usize)
        {
            return builtin_result(r, num_arg(req, "maxLines", 100) as usize, num_arg(req, "maxChars", 8000) as usize);
        }
    }
    json!({"ok": false, "error": "execute_fast_sync only handles builtins and sync ops"})
}

/// detachOnTimeout: the job exists from the start.
///
/// A timeout means "stop waiting", never "kill and re-run". The command keeps
/// running, its output keeps flowing into the job log, and the caller gets a
/// jobId it can poll. Re-launching the command on timeout — what this replaced
/// — would duplicate every side effect.
async fn run_detachable(
    engine: &Engine,
    lang: &str,
    code: &str,
    cwd: &str,
    timeout_ms: u64,
    max_lines: usize,
    max_chars: usize,
) -> Value {
    let mut jobs = engine.jobs.lock().await;
    let started = jobs.run(lang, code, cwd, timeout_ms, true).await;
    let id = started
        .get("jobId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if id.is_empty() {
        return started;
    }

    if jobs.wait_for(&id, timeout_ms).await {
        // Finished within the budget — hand back a normal result.
        let p = jobs.poll(&json!({"jobId": id, "tail": 1_000_000u64})).await;
        let out = p
            .get("output")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let ec = p.get("exitCode").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
        let fmt = crate::output::format_streams(&out, "", max_lines, max_chars, "");
        let mut v = json!({
            "ok": ec == 0,
            "lang": lang,
            "exitCode": ec,
            "ms": p.get("elapsedMs").cloned().unwrap_or(json!(0)),
            "output": fmt.output,
            "truncated": fmt.truncated,
            "totalLines": fmt.total_lines,
        });
        if fmt.truncated {
            if let Some(lp) = p.get("logPath") {
                v["fullLogPath"] = lp.clone();
            }
        }
        return v;
    }

    let mut v = json!({
        "ok": true,
        "lang": lang,
        "detached": true,
        "jobId": id,
    });
    for key in ["pid", "logPath"] {
        if let Some(x) = started.get(key) {
            v[key] = x.clone();
        }
    }
    v
}

pub async fn execute_fast(engine: &Engine, req: &Value) -> Value {
    compact(execute_fast_inner(engine, req).await)
}

async fn execute_fast_inner(engine: &Engine, req: &Value) -> Value {
    let op = str_arg(req, "op").to_lowercase();
    if op == "http" {
        // Must be awaited: blocking on a runtime from inside a runtime panics.
        return crate::ops::native_http(req).await;
    }
    if op == "find" || op == "grep" || op == "ls" || op == "tail" || op == "json" || op == "env"
        || op == "diff" || op == "ports" || op == "proc"
    {
        if let Some(r) = ops::dispatch_op(&op, req) {
            return r;
        }
    }
    if op == "batch" {
        return ops::dispatch_batch(req).await;
    }
    if op == "poll" {
        return engine.jobs.lock().await.poll(req).await;
    }
    if op == "kill" {
        return engine.jobs.lock().await.kill(req).await;
    }
    if op == "jobs" {
        return engine.jobs.lock().await.list();
    }
    if op == "sessions" {
        return engine.sessions.lock().await.list();
    }
    if op == "session_close" {
        let target_lang = str_arg(req, "lang").to_lowercase();
        let name = str_arg(req, "session");
        let mut mgr = engine.sessions.lock().await;
        if target_lang == "python" || target_lang == "py" {
            return mgr.close_python(&name).await;
        }
        if target_lang == "pwsh" || target_lang == "powershell" || target_lang == "ps" {
            return mgr.close_pwsh(&name).await;
        }
        let rp = mgr.close_pwsh(&name).await;
        let rpy = mgr.close_python(&name).await;
        return json!({
            "ok": true,
            "op": "session_close",
            "session": name,
            "existed": rp["existed"].as_bool().unwrap_or(false) || rpy["existed"].as_bool().unwrap_or(false),
        });
    }

    let code = {
        let c = str_arg(req, "code");
        if c.is_empty() {
            str_arg(req, "command")
        } else {
            c
        }
    };
    let code = code.trim().to_string();
    if code.is_empty() {
        return json!({"ok": false, "error": "Missing command/code"});
    }

    let lang = {
        let l = str_arg(req, "lang").to_lowercase();
        if l.is_empty() {
            "pwsh".to_string()
        } else {
            l
        }
    };
    let is_python = lang == "python" || lang == "py";
    let is_posix = matches!(lang.as_str(), "sh" | "posix" | "builtin" | "bash");
    let cwd = cwd_of(req);
    let max_lines = num_arg(req, "maxLines", 100) as usize;
    let max_chars = num_arg(req, "maxChars", 8000) as usize;
    let timeout_ms = num_arg(req, "timeoutMs", 30_000);
    let idle_ms = num_arg(req, "idleTimeoutMs", 20_000);
    let session = str_arg(req, "session");
    let background = req
        .get("background")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    // ---- in-process POSIX builtins ----------------------------------------
    if is_posix && session.is_empty() && !background {
        if let Some(r) = builtins::run_builtin(&code, &cwd, max_chars) {
            return crate::diagnose::attach(builtin_result(r, max_lines, max_chars), req);
        }
        if !builtins::is_simple_command(&code) {
            return json!({
                "ok": false,
                "lang": "sh",
                "error": "lang \"sh\" only supports single builtin commands or a plain external command. Use lang \"pwsh\" for pipes/redirects/variables.",
            });
        }
    }

    // ---- background / detachable ------------------------------------------
    if background {
        let mut jobs = engine.jobs.lock().await;
        return jobs.run(&lang, &code, &cwd, timeout_ms, true).await;
    }

    // detachOnTimeout: run as a job from the start and just stop waiting when the
    // budget runs out. Sessions are excluded — they need the persistent worker.
    if session.is_empty()
        && req
            .get("detachOnTimeout")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
    {
        let r =
            run_detachable(engine, &lang, &code, &cwd, timeout_ms, max_lines, max_chars).await;
        return crate::diagnose::attach(r, req);
    }

    // ---- python ------------------------------------------------------------
    // ---- node / cmd (one-shot, no warm pool) -------------------------------
    if lang == "node" || lang == "cmd" {
        let r = crate::oneshot::run(&lang, &code, &cwd, timeout_ms, max_lines, max_chars).await;
        return crate::diagnose::attach(r, req);
    }

    if is_python {
        let (bin, _src, _key) = pathutil::resolve_python_bin(&cwd, &str_arg(req, "pythonBin"));
        let opts = PyRunOpts {
            cwd: cwd.clone(),
            timeout_ms,
            idle_timeout_ms: idle_ms,
            max_lines,
            max_chars,
            session_name: None,
        };
        if !session.is_empty() {
            let mut mgr = engine.sessions.lock().await;
            let reset = req.get("reset").and_then(|v| v.as_bool()).unwrap_or(false);
            let r = mgr.run_python(&session, &code, opts, &bin, reset).await;
            return crate::diagnose::attach(r, req);
        }
        // Pick a worker under a short lock; the command itself runs without
        // holding the pool lock, so concurrent calls really run concurrently.
        let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(1000));
        let (worker, busy) = loop {
            let picked = {
                let mut pool = engine.python_pool.lock().await;
                pool.pick(&bin)
            };
            if let Some(x) = picked {
                break x;
            }
            if Instant::now() >= deadline {
                let mut pool = engine.python_pool.lock().await;
                break pool.pick_any(&bin);
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        };
        let mut g = worker.lock().await;
        let _ = g.wait_ready(8000).await;
        let r = g.run(&code, &opts).await;
        drop(g);
        busy.store(false, Ordering::SeqCst);
        {
            let mut pool = engine.python_pool.lock().await;
            pool.after_run(&bin);
        }
        return crate::diagnose::attach(r, req);
    }

    // ---- pwsh (and posix fallthrough) --------------------------------------
    if lang == "pwsh" || lang == "powershell" || lang == "ps" || is_posix {
        let (bin, _is7) = resolve_pwsh_binary();
        let opts = PwshRunOpts {
            cwd: cwd.clone(),
            timeout_ms,
            idle_timeout_ms: idle_ms,
            max_lines,
            max_chars,
            session_name: None,
        };
        if !session.is_empty() {
            let mut mgr = engine.sessions.lock().await;
            let reset = req.get("reset").and_then(|v| v.as_bool()).unwrap_or(false);
            let r = mgr.run_pwsh(&session, &code, opts, &bin, reset).await;
            return crate::diagnose::attach(r, req);
        }
        // Same as the python path: short lock to pick, no lock during the run.
        let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(1000));
        let (worker, busy) = loop {
            let picked = {
                let mut pool = engine.pwsh_pool.lock().await;
                pool.pick(&bin)
            };
            if let Some(x) = picked {
                break x;
            }
            if Instant::now() >= deadline {
                let mut pool = engine.pwsh_pool.lock().await;
                break pool.pick_any(&bin);
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        };
        let mut g = worker.lock().await;
        let _ = g.wait_ready(8000).await;
        let r = g.run(&code, &opts).await;
        drop(g);
        busy.store(false, Ordering::SeqCst);
        {
            let mut pool = engine.pwsh_pool.lock().await;
            pool.after_run(&bin);
        }
        return crate::diagnose::attach(r, req);
    }

    json!({"ok": false, "error": format!("unsupported lang: {}", lang)})
}
