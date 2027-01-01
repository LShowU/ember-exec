//! MCP stdio server (newline-delimited JSON-RPC 2.0).

use serde_json::{json, Value};
use std::io::{BufRead, Write};

use crate::engine::{execute_fast, Engine};

const TOOL_NAME: &str = "ember_exec";

fn tool_schema() -> Value {
    json!({
        "name": TOOL_NAME,
        "description": concat!(
            "Always-warm execution engine for agents. Two modes:\n",
            "1) Run code — set `lang` to pwsh (default), python or sh, and pass `code`.\n",
            "   sh runs 34 POSIX builtins in-process (echo/cat/ls/grep/sort/wc/tail/head/\n",
            "   mkdir/rm/cp/mv/touch/seq/uniq/cut/tr/base/...); anything else falls through to pwsh.\n",
            "2) Native ops — set `op` to ls/find/grep/tail/proc/http/ports/json/env/diff/batch.\n",
            "   These avoid starting a shell entirely and are the fastest path for file/system queries.\n",
            "Warm pools: a persistent pwsh worker and a persistent python kernel are kept alive,\n",
            "so a second call costs a few ms instead of a process spawn. Use `session` to keep\n",
            "state (variables, imports) between calls; use `background` for long jobs and poll with op=\"poll\".\n",
            "Output is budgeted: long output is truncated with `truncated` + `fullLogPath`.\n",
            "Prefer native ops over shell for listing, searching and reading files."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "op": {
                    "type": "string",
                    "enum": ["ls", "find", "grep", "tail", "proc", "http", "ports", "json", "env", "diff", "batch", "poll", "kill", "jobs", "sessions", "session_close"],
                    "description": "Run a native operation instead of code. See per-op params below."
                },
                "lang": {
                    "type": "string",
                    "enum": ["pwsh", "python", "sh"],
                    "default": "pwsh",
                    "description": "Language for `code`. sh = in-process POSIX builtins; pwsh/python use warm pools."
                },
                "code": {"type": "string", "description": "Code to execute (alias: command)."},
                "command": {"type": "string", "description": "Alias for `code`."},
                "cwd": {"type": "string", "description": "Working directory. Defaults to the server cwd."},
                "session": {"type": "string", "description": "Named stateful session. Variables persist across calls."},
                "reset": {"type": "boolean", "description": "With `session`: start a fresh session, discarding previous state."},
                "background": {"type": "boolean", "description": "Start detached and return a jobId; poll it with op=\"poll\"."},
                "timeoutMs": {"type": "number", "default": 30000, "description": "Total timeout."},
                "idleTimeoutMs": {"type": "number", "default": 20000, "description": "Kill if no output for this long."},
                "maxLines": {"type": "number", "default": 100, "description": "Output budget (lines)."},
                "maxChars": {"type": "number", "default": 8000, "description": "Output budget (chars)."},

                "dir": {"type": "string", "description": "op=ls/find/grep/env: target directory."},
                "path": {"type": "string", "description": "Alias for `dir`."},
                "file": {"type": "string", "description": "op=tail/json: target file."},
                "pattern": {"type": "string", "description": "op=find: glob (*.json); op=grep: text or regex."},
                "ext": {"type": "string", "description": "op=find/grep: extension filter, e.g. json."},
                "query": {"type": "string", "description": "op=json: dot path, e.g. items.0.name."},
                "detail": {"type": "boolean", "default": false, "description": "op=ls: include sizeKB and mtime (costs one stat per entry)."},
                "sort": {"type": "string", "enum": ["name", "size", "mtime"], "default": "name", "description": "op=ls: sort order."},
                "limit": {"type": "number", "default": 120, "description": "op=ls: max entries returned."},
                "hidden": {"type": "boolean", "default": true, "description": "op=ls: include dotfiles."},
                "lines": {"type": "number", "default": 80, "description": "op=tail: how many lines."},
                "head": {"type": "boolean", "default": false, "description": "op=tail: read from the start instead of the end."},
                "filter": {"type": "string", "description": "op=tail: only lines matching this text."},
                "caseSensitive": {"type": "boolean", "description": "op=tail/grep: case-sensitive match."},
                "maxResults": {"type": "number", "description": "op=find: max files."},
                "maxMatches": {"type": "number", "description": "op=grep: max matches."},
                "isRegex": {"type": "boolean", "description": "op=grep: treat pattern as a regex."},
                "name": {"type": "string", "description": "op=proc/env: process-name or env-var filter."},
                "action": {"type": "string", "enum": ["list", "kill"], "description": "op=proc."},
                "pid": {"type": "number", "description": "op=proc: target process."},
                "ports": {"type": "array", "items": {"type": "number"}, "description": "op=ports: ports to probe."},
                "host": {"type": "string", "default": "127.0.0.1", "description": "op=ports: host."},
                "url": {"type": "string", "description": "op=http: URL to fetch."},
                "method": {"type": "string", "default": "GET", "description": "op=http: HTTP method."},
                "headers": {"type": "object", "description": "op=http: request headers."},
                "body": {"type": "string", "description": "op=http: request body."},
                "saveTo": {"type": "string", "description": "op=http: save the response body to this file."},
                "fileA": {"type": "string", "description": "op=diff: first file."},
                "fileB": {"type": "string", "description": "op=diff: second file."},
                "tasks": {"type": "array", "description": "op=batch: list of requests to run in one call."},
                "jobId": {"type": "string", "description": "op=poll/kill: job to query or stop."}
            }
        }
    })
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
                    let result = execute_fast(&engine, &args).await;
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": id.clone().unwrap_or(Value::Null),
                        "result": {
                            "content": [{"type": "text", "text": serde_json::to_string(&result).unwrap_or_default()}],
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
