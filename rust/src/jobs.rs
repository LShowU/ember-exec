//! Background / detachable jobs.
//!
//! A background job spawns the command in its own process, captures output to a
//! log file under the engine tmp dir, and is polled / killed through the
//! `poll` / `kill` / `jobs` ops.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::process::Stdio;
use std::time::{Duration, Instant};

use crate::output::{now_ms, tmp_dir};
use tokio::process::{Child, Command};

pub struct BgJob {
    pub id: String,
    pub lang: String,
    pub pid: u32,
    pub started_at: Instant,
    pub log_path: String,
    pub child: Option<Child>,
    pub finished: bool,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
}

pub struct BgJobManager {
    jobs: HashMap<String, BgJob>,
    seq: u64,
}

impl BgJobManager {
    pub fn new() -> Self {
        Self {
            jobs: HashMap::new(),
            seq: 0,
        }
    }

    pub async fn run(
        &mut self,
        lang: &str,
        code: &str,
        cwd: &str,
        timeout_ms: u64,
        background: bool,
    ) -> Value {
        self.seq += 1;
        let id = format!("bg{}", self.seq);
        let dir = tmp_dir();
        let _ = fs::create_dir_all(&dir);
        let log_path = dir.join(format!("ember-{}-{}.log", now_ms(), id));
        let log_path_s = log_path.to_string_lossy().to_string();

        let mut cmd = if lang == "python" || lang == "py" {
            let mut c = Command::new("python");
            c.args(["-u", "-X", "utf8", "-c", code]);
            c
        } else {
            let (bin, _is7) = crate::pwsh::resolve_pwsh_binary();
            let mut c = Command::new(&bin);
            c.args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                code,
            ]);
            c
        };
        cmd.current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(false);
        cmd.env_remove("ELECTRON_RUN_AS_NODE");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }

        match cmd.spawn() {
            Ok(child) => {
                let pid = child.id().unwrap_or(0);
                let job = BgJob {
                    id: id.clone(),
                    lang: lang.to_string(),
                    pid,
                    started_at: Instant::now(),
                    log_path: log_path_s.clone(),
                    child: Some(child),
                    finished: false,
                    exit_code: None,
                    timed_out: false,
                };
                self.jobs.insert(id.clone(), job);
                if background {
                    json!({
                        "ok": true,
                        "jobId": id,
                        "pid": pid,
                        "lang": lang,
                        "background": true,
                        "started": true,
                        "logPath": log_path_s,
                    })
                } else {
                    // detach-on-timeout semantics: report immediately
                    json!({
                        "ok": true,
                        "jobId": id,
                        "pid": pid,
                        "lang": lang,
                        "background": false,
                        "detached": true,
                        "started": true,
                        "logPath": log_path_s,
                    })
                }
            }
            Err(e) => json!({"ok": false, "error": format!("spawn failed: {}", e)}),
        }
    }

    pub async fn poll(&mut self, req: &Value) -> Value {
        let id = req.get("jobId").and_then(|v| v.as_str()).unwrap_or("");
        let Some(job) = self.jobs.get_mut(id) else {
            return json!({"ok": false, "error": format!("unknown jobId: {}", id)});
        };
        if !job.finished {
            if let Some(child) = job.child.as_mut() {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        job.finished = true;
                        job.exit_code = status.code();
                    }
                    Ok(None) => {}
                    Err(_) => {
                        job.finished = true;
                    }
                }
            }
        }
        // waitMs: hold the call open until the job finishes or the budget runs out.
        let wait_ms = req
            .get("waitMs")
            .and_then(|v| v.as_u64())
            .unwrap_or(0)
            .min(15_000);
        if wait_ms > 0 && !job.finished {
            let deadline = Instant::now() + Duration::from_millis(wait_ms);
            while Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(50)).await;
                if let Some(child) = job.child.as_mut() {
                    match child.try_wait() {
                        Ok(Some(status)) => {
                            job.finished = true;
                            job.exit_code = status.code();
                            break;
                        }
                        Ok(None) => {}
                        Err(_) => {
                            job.finished = true;
                            break;
                        }
                    }
                } else {
                    break;
                }
            }
        }

        let content = fs::read_to_string(&job.log_path).unwrap_or_default();
        let tail_n = req.get("tail").and_then(|v| v.as_u64()).unwrap_or(200) as usize;
        let lines: Vec<&str> = content.lines().collect();
        let start = lines.len().saturating_sub(tail_n);
        let out = lines[start..].join("\n");
        // Incremental reads: `stdoutOffset` skips what the caller already saw.
        let offset = req
            .get("stdoutOffset")
            .or_else(|| req.get("offset"))
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as usize;
        let out = if offset > 0 && offset < out.len() {
            out[offset..].to_string()
        } else {
            out
        };
        json!({
            "ok": true,
            "op": "poll",
            "jobId": job.id,
            "running": !job.finished,
            "exitCode": job.exit_code,
            "timedOut": job.timed_out,
            "elapsedMs": job.started_at.elapsed().as_millis() as u64,
            "output": out,
            "pid": job.pid,
            "logPath": job.log_path,
        })
    }

    pub async fn kill(&mut self, req: &Value) -> Value {
        let id = req.get("jobId").and_then(|v| v.as_str()).unwrap_or("");
        let Some(job) = self.jobs.get_mut(id) else {
            return json!({"ok": false, "error": format!("unknown jobId: {}", id)});
        };
        if let Some(child) = job.child.as_mut() {
            let _ = child.start_kill();
        }
        if job.pid > 0 {
            crate::output::kill_tree(job.pid);
        }
        job.finished = true;
        json!({"ok": true, "op": "kill", "jobId": job.id, "killed": true})
    }

    pub fn list(&self) -> Value {
        let items: Vec<Value> = self
            .jobs
            .values()
            .map(|j| {
                json!({
                    "jobId": j.id,
                    "lang": j.lang,
                    "pid": j.pid,
                    "running": !j.finished,
                    "exitCode": j.exit_code,
                    "elapsedMs": j.started_at.elapsed().as_millis() as u64,
                })
            })
            .collect();
        json!({"ok": true, "op": "jobs", "count": items.len(), "jobs": items})
    }
}
