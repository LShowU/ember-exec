//! Persistent stdio server mode, used by the DSH plugin bridge.
//!
//! One JSON request per line in, one JSON response per line out:
//!
//! ```text
//! {"id":1,"args":{"lang":"pwsh","code":"1+1"}}
//! {"id":1,"result":{"ok":true,"output":"2",...}}
//! ```
//!
//! A bare object with no `args` key is accepted as the request itself.
//!
//! Unlike the MCP server (a serial `for line in stdin` loop), each line here
//! spawns a task, so concurrent requests actually run concurrently. Responses
//! carry the request `id` and may therefore come back out of order.

use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::engine::{execute_fast, Engine};

pub async fn serve(engine: Arc<Engine>) {
    // Pre-warm one pwsh worker so the first tool call is not a cold start. The
    // Node plugin does the same 1.5s after load.
    {
        let (bin, _is7) = crate::pwsh::resolve_pwsh_binary();
        engine.warm(&bin, 1).await;
        // warm_up only spawns the process; drive one real round trip so the
        // worker is actually booted before the first tool call arrives.
        let _ = crate::engine::execute_fast(
            &engine,
            &serde_json::json!({"lang": "pwsh", "code": "1+1"}),
        )
        .await;
    }

    let stdin = tokio::io::stdin();
    let mut lines = BufReader::new(stdin).lines();
    let out = Arc::new(tokio::sync::Mutex::new(tokio::io::stdout()));
    let mut in_flight: Vec<tokio::task::JoinHandle<()>> = Vec::new();

    while let Ok(Some(line)) = lines.next_line().await {
        let line = line.trim().to_string();
        if line.is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        // {"id":N,"args":{...}} is the normal shape; a bare args object also works.
        // `id` is always echoed back, even when the request has no `args` (ping).
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let args = match req.get("args") {
            Some(a) => a.clone(),
            None => req.clone(),
        };

        // Handshake: the bridge pings once after spawn to prove the process is
        // really up before it starts serving tool calls.
        if req.get("ping").is_some() {
            let payload = json!({"id": id, "result": {"ok": true, "pong": true}});
            let s = serde_json::to_string(&payload).unwrap_or_default();
            let mut o = out.lock().await;
            let _ = o.write_all(s.as_bytes()).await;
            let _ = o.write_all(b"\n").await;
            let _ = o.flush().await;
            continue;
        }

        let engine = engine.clone();
        let out = out.clone();
        in_flight.push(tokio::spawn(async move {
            let result = execute_fast(&engine, &args).await;
            let payload = json!({"id": id, "result": result});
            let s = serde_json::to_string(&payload).unwrap_or_default();
            let mut o = out.lock().await;
            let _ = o.write_all(s.as_bytes()).await;
            let _ = o.write_all(b"\n").await;
            let _ = o.flush().await;
        }));
    }

    // Stdin closed: let outstanding requests finish before exiting.
    for h in in_flight {
        let _ = h.await;
    }
}
