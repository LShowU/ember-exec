//! MCP stdio server (newline-delimited JSON-RPC 2.0).
//!
//! Two token-cost design rules, because the schema is re-sent on every model
//! turn while the result is paid once per call:
//!
//! 1. **Schema stays tiny.** Only the handful of always-used properties are
//!    declared; op-specific parameters are listed in the description as a
//!    compact reference instead of ~40 JSON Schema entries. MCP does not
//!    validate arguments against the schema, so undeclared params still work.
//!
//! 2. **Results are plain text, not a JSON envelope.** A JSON wrapper costs
//!    ~30 tokens of field names even when the payload is one word. We return
//!    the output verbatim and append a short `[tag]` line only when something
//!    notable happened (non-zero exit, stderr, truncation, timeout). An agent
//!    reads "no tag" as "clean success", which is the common case.

use serde_json::{json, Value};
use std::io::{BufRead, Write};

use crate::engine::{execute_fast, Engine};

const TOOL_NAME: &str = "ember";

fn tool_schema() -> Value {
    json!({
        "name": TOOL_NAME,
        "description": concat!(
            "Warm exec for agents. Run `code` (alias `command`) with `lang`: pwsh|python|sh, or a native `op`.\n",
            "ops and their params: ls(dir,limit,sort,detail) find(dir,pattern,ext,maxResults) ",
            "grep(pattern,dir,ext,maxMatches,isRegex) tail(file,lines,head,filter) json(file,query) ",
            "env(name) diff(fileA,fileB) batch(tasks) proc(action,name,pid) ",
            "http(url,method,headers,body,saveTo) ports(ports,host) poll(jobId) kill(jobId) jobs sessions session_close\n",
            "Also: cwd, session, reset, background, timeoutMs, maxLines, maxChars, verbose.\n",
            "session=<name> keeps pwsh/python variables and imports across calls (reset:true starts fresh). ",
            "Long jobs: background=true then op=poll. Prefer op=ls/find/grep/tail over shell for file work.\n",
            "Returns plain text (the output). A trailing [tag] line appears only when something notable ",
            "happened: [exit N], [stderr] ..., [timeout] ..., [+N lines -> path]. No tag means clean success. ",
            "Pass verbose:true to get the full JSON instead."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "code": {"type": "string"},
                "lang": {"type": "string"},
                "op": {"type": "string"},
                "cwd": {"type": "string"},
                "session": {"type": "string"},
                "timeoutMs": {"type": "number"},
                "maxLines": {"type": "number"},
                "verbose": {"type": "boolean"}
            }
        }
    })
}

/// Print a path relative to the op's `dir` when it lives inside it. The caller
/// already knows the directory it asked for, so repeating the full absolute
/// prefix on every hit is pure token waste.
fn short_path<'a>(dir: &str, file: &'a str) -> &'a str {
    if !dir.is_empty() {
        if let Some(rest) = file.strip_prefix(dir) {
            let trimmed = rest.trim_start_matches(['\\', '/']);
            if !trimmed.is_empty() {
                return trimmed;
            }
        }
    }
    file
}

/// Render a result as the least text that still tells the agent everything.
fn compact_text(v: &Value) -> String {
    // Hard error with no payload.
    if let Some(err) = v.get("error").and_then(|x| x.as_str()) {
        if !err.is_empty() {
            return format!("[error] {}", err);
        }
    }

    let out = v.get("output").and_then(|x| x.as_str()).unwrap_or("");
    let mut s = out.to_string();

    // Ops that carry a payload array instead of `output`.
    if s.is_empty() {
        if let Some(entries) = v.get("entries").and_then(|x| x.as_array()) {
            for e in entries {
                let name = e.get("name").and_then(|x| x.as_str()).unwrap_or("");
                let kind = e.get("type").and_then(|x| x.as_str()).unwrap_or("file");
                if kind == "dir" {
                    s.push_str(name);
                    s.push('/');
                } else {
                    s.push_str(name);
                }
                s.push('\n');
            }
        } else if let Some(files) = v.get("files").and_then(|x| x.as_array()) {
            let dir = v.get("dir").and_then(|x| x.as_str()).unwrap_or("");
            for f in files {
                if let Some(p) = f.get("path").and_then(|x| x.as_str()) {
                    s.push_str(short_path(dir, p));
                    s.push('\n');
                }
            }
        } else if let Some(matches) = v.get("matches").and_then(|x| x.as_array()) {
            // Group by file: the path is printed once, not once per match. Ten
            // matches in one file used to repeat a ~50-char path ten times.
            let dir = v.get("dir").and_then(|x| x.as_str()).unwrap_or("");
            let mut last_file = "";
            for m in matches {
                let file = m.get("file").and_then(|x| x.as_str()).unwrap_or("");
                if file != last_file {
                    s.push_str(short_path(dir, file));
                    s.push('\n');
                    last_file = file;
                }
                let line = m.get("line").and_then(|x| x.as_u64()).unwrap_or(0);
                let text = m.get("text").and_then(|x| x.as_str()).unwrap_or("");
                s.push_str(&format!("{}: {}\n", line, text));
            }
        } else if let Some(procs) = v.get("processes").and_then(|x| x.as_array()) {
            for p in procs {
                let name = p.get("name").and_then(|x| x.as_str()).unwrap_or("");
                let pid = p.get("pid").and_then(|x| x.as_u64()).unwrap_or(0);
                let mem = p.get("memMB").and_then(|x| x.as_f64()).unwrap_or(0.0);
                s.push_str(&format!("{} {} {:.0}MB\n", pid, name, mem));
            }
        } else if let Some(results) = v.get("results").and_then(|x| x.as_array()) {
            // `results` is shared: op=ports puts {port, open} here, op=batch puts
            // one full result object per task. Distinguish by the port key.
            let is_ports = results
                .first()
                .map(|r| r.get("port").is_some())
                .unwrap_or(false);
            for r in results {
                if is_ports {
                    let port = r.get("port").and_then(|x| x.as_u64()).unwrap_or(0);
                    let open = r.get("open").and_then(|x| x.as_bool()).unwrap_or(false);
                    s.push_str(&format!("{} {}\n", port, if open { "open" } else { "closed" }));
                } else {
                    // batch: render each sub-result as its own compact text
                    let sub = compact_text(r);
                    s.push_str(&sub);
                    if !sub.ends_with('\n') {
                        s.push('\n');
                    }
                }
            }
        } else if let Some(val) = v.get("value") {
            // op=json: the queried leaf, rendered compactly.
            match val {
                Value::String(x) => s.push_str(x),
                other => s.push_str(&serde_json::to_string(other).unwrap_or_default()),
            }
        } else if let Some(text) = v.get("text").and_then(|x| x.as_str()) {
            // op=diff
            s.push_str(text);
        } else if let Some(b) = v.get("binaries").and_then(|x| x.as_object()) {
            // op=env — print the essentials, not the whole blob.
            for key in ["pwsh", "node", "python", "git", "uv", "npm", "pnpm"] {
                let Some(vv) = b.get(key) else { continue };
                let shown = match vv {
                    Value::String(x) => x.clone(),
                    Value::Null => continue,
                    obj => {
                        if let Some(p) = obj.get("path").and_then(|x| x.as_str()) {
                            let ver = obj
                                .get("version")
                                .and_then(|x| x.as_str())
                                .filter(|s| !s.is_empty());
                            match ver {
                                Some(ver) => format!("{} ({})", p, ver),
                                None => p.to_string(),
                            }
                        } else if let Some(a) = obj.get("active").and_then(|x| x.as_str()) {
                            a.to_string()
                        } else {
                            continue;
                        }
                    }
                };
                s.push_str(&format!("{}: {}\n", key, shown));
            }
            if let Some(cwd) = v.get("cwd").and_then(|x| x.as_str()) {
                s.push_str(&format!("cwd: {}\n", cwd));
            }
        } else if let Some(id) = v.get("jobId").and_then(|x| x.as_str()) {
            // background job — the id is the whole point of the call.
            s.push_str(&format!("jobId: {}\n", id));
            if v.get("detached").and_then(|x| x.as_bool()).unwrap_or(false) {
                s.push_str("detached: still running\n");
            }
            if let Some(pid) = v.get("pid").and_then(|x| x.as_u64()) {
                s.push_str(&format!("pid: {}\n", pid));
            }
            if let Some(lp) = v.get("logPath").and_then(|x| x.as_str()) {
                s.push_str(&format!("log: {}\n", lp));
            }
        } else if let Some(arr) = v.get("sessions").and_then(|x| x.as_array()) {
            for e in arr {
                let name = e.get("session").and_then(|x| x.as_str()).unwrap_or("");
                let lang = e.get("lang").and_then(|x| x.as_str()).unwrap_or("");
                let calls = e.get("calls").and_then(|x| x.as_u64()).unwrap_or(0);
                s.push_str(&format!("{} ({}, {} calls)\n", name, lang, calls));
            }
        } else if let Some(arr) = v.get("jobs").and_then(|x| x.as_array()) {
            for e in arr {
                let id = e.get("jobId").and_then(|x| x.as_str()).unwrap_or("");
                let lang = e.get("lang").and_then(|x| x.as_str()).unwrap_or("");
                let running = e.get("running").and_then(|x| x.as_bool()).unwrap_or(false);
                s.push_str(&format!(
                    "{} ({}, {})\n",
                    id,
                    lang,
                    if running { "running" } else { "done" }
                ));
            }
        }
    }

    let push_tag = |s: &mut String, tag: &str| {
        if !s.is_empty() && !s.ends_with('\n') {
            s.push('\n');
        }
        s.push_str(tag);
        s.push('\n');
    };

    if let Some(e) = v.get("stderr").and_then(|x| x.as_str()) {
        if !e.is_empty() {
            push_tag(&mut s, &format!("[stderr] {}", e.trim_end()));
        }
    }

    // op=poll: say whether the job is still running.
    if v.get("op").and_then(|x| x.as_str()) == Some("poll") {
        let running = v.get("running").and_then(|x| x.as_bool()).unwrap_or(false);
        push_tag(&mut s, if running { "[running]" } else { "[done]" });
    }

    let timed_out = v.get("timedOut").and_then(|x| x.as_bool()).unwrap_or(false);
    if timed_out {
        let reason = v.get("timeoutReason").and_then(|x| x.as_str()).unwrap_or("timeout");
        push_tag(&mut s, &format!("[timeout] {}", reason));
    } else {
        let code = v.get("exitCode").and_then(|x| x.as_i64()).unwrap_or(0);
        if code != 0 {
            push_tag(&mut s, &format!("[exit {}]", code));
        }
    }

    if v.get("truncated").and_then(|x| x.as_bool()).unwrap_or(false) {
        // budget_output already embeds "... [N lines omitted; full output saved
        // to PATH] ..." inside the text — do not repeat it.
        let already_marked = s.contains("lines omitted");
        if !already_marked {
            // Ops report their size as `total`; command output uses `totalLines`.
            let total = v
                .get("totalLines")
                .and_then(|x| x.as_u64())
                .or_else(|| v.get("total").and_then(|x| x.as_u64()))
                .unwrap_or(0);
            let shown = v.get("count").and_then(|x| x.as_u64()).unwrap_or(0);
            match v.get("fullLogPath").and_then(|x| x.as_str()) {
                Some(p) if !p.is_empty() => {
                    push_tag(&mut s, &format!("[+{} lines -> {}]", total, p))
                }
                _ if total > 0 && shown > 0 => {
                    push_tag(&mut s, &format!("[showing {} of {}]", shown, total))
                }
                _ => {}
            }
        }
    }

    if let Some(d) = v.get("diagnosis") {        if let Some(hint) = d.get("hint").and_then(|x| x.as_str()) {
            push_tag(&mut s, &format!("[hint] {}", hint));
        }
    }

    if s.is_empty() {
        // Nothing to say — an empty result plus isError:false already means
        // "ran fine, produced nothing". "(no output)" was 3 tokens of noise.
        return String::new();
    }
    s
}

pub async fn serve(engine: Engine) -> std::io::Result<()> {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();

    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let id = msg.get("id").cloned();
        let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");

        let response = match method {
            "initialize" => Some(json!({
                "jsonrpc": "2.0",
                "id": id.clone().unwrap_or(Value::Null),
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "ember-exec", "version": "0.2.0"}
                }
            })),
            "notifications/initialized" | "initialized" => None,
            "tools/list" => Some(json!({
                "jsonrpc": "2.0",
                "id": id.clone().unwrap_or(Value::Null),
                "result": {"tools": [tool_schema()]}
            })),
            "tools/call" => {
                let params = msg.get("params").cloned().unwrap_or(json!({}));
                let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
                if name != TOOL_NAME {
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": id.clone().unwrap_or(Value::Null),
                        "error": {"code": -32601, "message": format!("unknown tool: {}", name)}
                    }))
                } else {
                    let args = params.get("arguments").cloned().unwrap_or(json!({}));
                    let verbose = args.get("verbose").and_then(|v| v.as_bool()).unwrap_or(false);
                    let result = execute_fast(&engine, &args).await;
                    let text = if verbose {
                        serde_json::to_string(&result).unwrap_or_default()
                    } else {
                        compact_text(&result)
                    };
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": id.clone().unwrap_or(Value::Null),
                        "result": {
                            "content": [{"type": "text", "text": text}],
                            "isError": !result.get("ok").and_then(|v| v.as_bool()).unwrap_or(false)
                        }
                    }))
                }
            }
            "ping" => Some(json!({
                "jsonrpc": "2.0",
                "id": id.clone().unwrap_or(Value::Null),
                "result": {}
            })),
            _ => {
                if id.is_some() {
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": id.clone().unwrap_or(Value::Null),
                        "error": {"code": -32601, "message": format!("unknown method: {}", method)}
                    }))
                } else {
                    None
                }
            }
        };

        if let Some(resp) = response {
            let s = serde_json::to_string(&resp).unwrap_or_default();
            let _ = writeln!(stdout, "{}", s);
            let _ = stdout.flush();
        }
    }
    Ok(())
}
