//! One-shot process runner for languages that have no warm pool.
//!
//! `node` and `cmd` were missing in the Rust engine (the Node engine supports
//! them through a plain spawn). They do not benefit from a pooled worker, so
//! they go through a single spawn with the same framing as the pooled paths.

use serde_json::{json, Value};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::output::{format_streams, kill_tree, tmp_dir};

/// Build (bin, args, stdin payload) for node / cmd.
fn build(lang: &str, code: &str) -> Option<(String, Vec<String>, Option<String>)> {
    match lang {
        "node" => {
            // ESM (import/export/top-level await) must be a real file; otherwise
            // feed the script through stdin.
            let needs_file = code.contains("import ")
                || code.contains("export ")
                || code.trim_start().starts_with("await ");
            if needs_file {
                let dir = tmp_dir();
                let _ = std::fs::create_dir_all(&dir);
                let nanos = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                let p = dir.join(format!("ember-{}.mjs", nanos));
                if std::fs::write(&p, code).is_err() {
                    return None;
                }
                Some(("node".to_string(), vec![p.to_string_lossy().to_string()], None))
            } else {
                Some(("node".to_string(), vec!["-".to_string()], Some(code.to_string())))
            }
        }
        "cmd" => Some((
            "cmd.exe".to_string(),
            vec![
                "/d".to_string(),
                "/s".to_string(),
                "/c".to_string(),
                format!("chcp 65001 >nul & {}", code),
            ],
            None,
        )),
        _ => None,
    }
}

pub async fn run(
    lang: &str,
    code: &str,
    cwd: &str,
    timeout_ms: u64,
    max_lines: usize,
    max_chars: usize,
) -> Value {
    let t0 = Instant::now();
    let Some((bin, args, stdin_payload)) = build(lang, code) else {
        return json!({"ok": false, "error": format!("unsupported lang: {}", lang)});
    };

    let mut cmd = Command::new(&bin);
    cmd.args(&args)
        .stdin(if stdin_payload.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if !cwd.is_empty() {
        cmd.current_dir(cwd);
    }
    cmd.env_remove("ELECTRON_RUN_AS_NODE");
    if lang == "node" {
        cmd.env("ELECTRON_RUN_AS_NODE", "1");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return json!({
                "ok": false,
                "lang": lang,
                "ms": t0.elapsed().as_millis() as u64,
                "error": format!("spawn failed: {}", e),
            });
        }
    };
    let pid = child.id().unwrap_or(0);

    if let Some(payload) = stdin_payload {
        if let Some(mut si) = child.stdin.take() {
            use tokio::io::AsyncWriteExt;
            let _ = si.write_all(payload.as_bytes()).await;
            let _ = si.shutdown().await;
        }
    }

    let mut out_buf = Vec::new();
    let mut err_buf = Vec::new();
    let mut stdout = child.stdout.take();
    let mut stderr = child.stderr.take();

    let timed_out;
    let mut exit_code: Option<i32> = None;

    let read_all = async {
        let (a, b) = tokio::join!(
            async {
                if let Some(s) = stdout.as_mut() {
                    let mut v = Vec::new();
                    let _ = s.read_to_end(&mut v).await;
                    v
                } else {
                    Vec::new()
                }
            },
            async {
                if let Some(s) = stderr.as_mut() {
                    let mut v = Vec::new();
                    let _ = s.read_to_end(&mut v).await;
                    v
                } else {
                    Vec::new()
                }
            }
        );
        (a, b)
    };

    match tokio::time::timeout(Duration::from_millis(timeout_ms.max(1000)), read_all).await {
        Ok((a, b)) => {
            out_buf = a;
            err_buf = b;
            timed_out = false;
            if let Ok(st) = child.wait().await {
                exit_code = st.code();
            }
        }
        Err(_) => {
            timed_out = true;
            if pid > 0 {
                kill_tree(pid);
            }
            let _ = child.kill().await;
        }
    }

    // Cap the buffers the same way the pooled paths do.
    const CAP: usize = 512 * 1024;
    if out_buf.len() > CAP {
        out_buf.truncate(CAP);
    }
    if err_buf.len() > CAP {
        err_buf.truncate(CAP);
    }

    let out_text = String::from_utf8_lossy(&out_buf).to_string();
    let err_text = String::from_utf8_lossy(&err_buf).to_string();
    let fmt = format_streams(&out_text, &err_text, max_lines, max_chars, "");

    let mut v = json!({
        "ok": !timed_out && exit_code.unwrap_or(0) == 0,
        "lang": lang,
        "ms": t0.elapsed().as_millis() as u64,
        "output": fmt.output,
        "truncated": fmt.truncated,
        "totalLines": fmt.total_lines,
        "fullLogPath": fmt.full_log_path,
        "exitCode": if timed_out { 124 } else { exit_code.unwrap_or(0) },
    });
    if timed_out {
        v["timedOut"] = Value::Bool(true);
        v["timeoutReason"] = Value::String(format!("总超时 ({}ms)", timeout_ms));
    }
    if let Some(s) = fmt.stderr {
        v["stderr"] = Value::String(s);
    }
    v
}
