//! MCP stdio server (newline-delimited JSON-RPC 2.0).

use serde_json::{json, Value};
use std::io::{BufRead, Write};

use crate::engine::{execute_fast, Engine};

const TOOL_NAME: &str = "ember_exec";

fn tool_schema() -> Value {
    json!({
        "name": TOOL_NAME,
        "description": "Always-warm execution engine. Run shell/python/builtins or native ops (find/grep/ls/tail/proc/http/ports/json/env/diff) with a warm process pool.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "code": {"type": "string"},
                "command": {"type": "string"},
                "lang": {"type": "string"},
                "cwd": {"type": "string"},
                "op": {"type": "string"},
                "session": {"type": "string"},
                "background": {"type": "boolean"},
                "timeoutMs": {"type": "number"},
                "idleTimeoutMs": {"type": "number"},
                "maxLines": {"type": "number"},
                "maxChars": {"type": "number"},
                "reset": {"type": "boolean"}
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
