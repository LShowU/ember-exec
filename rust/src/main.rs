// The MCP tool schema is one large json! literal; the default macro recursion
// limit is not deep enough for it.
#![recursion_limit = "512"]

mod builtins;
mod diagnose;
mod engine;
mod jobs;
mod mcp;
mod server;
mod oneshot;
mod ops;
mod output;
mod pathutil;
mod pwsh;
mod python;
mod sessions;

use engine::{execute_fast, Engine};
use serde_json::{json, Value};
use std::io::{Read, Write};

fn print_json(v: &Value) {
    let s = serde_json::to_string_pretty(v).unwrap_or_else(|_| v.to_string());
    println!("{}", s);
}

fn print_human(v: &Value) {
    if let Some(out) = v.get("output").and_then(|x| x.as_str()) {
        print!("{}", out);
        if !out.is_empty() && !out.ends_with('\n') {
            println!();
        }
    } else {
        print_json(v);
    }
    if let Some(err) = v.get("stderr").and_then(|x| x.as_str()) {
        if !err.is_empty() {
            let _ = std::io::stderr().write_all(err.as_bytes());
        }
    }
}

fn stats_json(engine: &Engine) -> Value {
    json!({
        "ok": true,
        "stats": {
            "calls": engine.calls,
            "builtinHits": engine.builtin_hits,
        }
    })
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let mut lang = String::new();
    let mut op = String::new();
    let mut cwd = String::new();
    let mut session = String::new();
    let mut dir = String::new();
    let mut file = String::new();
    let mut pattern = String::new();
    let mut ext = String::new();
    let mut lines: Option<u64> = None;
    let mut detail = false;
    let mut background = false;
    let mut timeout_ms: Option<u64> = None;
    let mut idle_ms: Option<u64> = None;
    let mut max_lines: Option<u64> = None;
    let mut max_chars: Option<u64> = None;
    let mut raw_out = false;
    let mut read_json_stdin = false;
    let mut show_stats = false;
    let mut mcp_mode = false;
    let mut server_mode = false;
    let mut rest: Vec<String> = Vec::new();

    let mut i = 1;
    while i < args.len() {
        let a = args[i].as_str();
        let next = |i: &mut usize| -> Option<String> {
            let v = args.get(*i + 1).cloned();
            if v.is_some() {
                *i += 1;
            }
            v
        };
        match a {
            "--mcp" => mcp_mode = true,
            "--server" => server_mode = true,
            "--raw" => raw_out = true,
            "--json" => read_json_stdin = true,
            "--stats" => show_stats = true,
            "--background" => background = true,
            "--lang" => {
                if let Some(v) = next(&mut i) {
                    lang = v;
                }
            }
            "--op" => {
                if let Some(v) = next(&mut i) {
                    op = v;
                }
            }
            "--cwd" => {
                if let Some(v) = next(&mut i) {
                    cwd = v;
                }
            }
            "--session" => {
                if let Some(v) = next(&mut i) {
                    session = v;
                }
            }
            "--dir" => {
                if let Some(v) = next(&mut i) {
                    dir = v;
                }
            }
            "--file" => {
                if let Some(v) = next(&mut i) {
                    file = v;
                }
            }
            "--pattern" => {
                if let Some(v) = next(&mut i) {
                    pattern = v;
                }
            }
            "--detail" => detail = true,
            "--ext" => {
                if let Some(v) = next(&mut i) {
                    ext = v;
                }
            }
            "--lines" => {
                if let Some(v) = next(&mut i) {
                    lines = v.parse().ok();
                }
            }
            "--timeout" | "--timeoutMs" => {
                if let Some(v) = next(&mut i) {
                    timeout_ms = v.parse().ok();
                }
            }
            "--idle" | "--idleTimeoutMs" => {
                if let Some(v) = next(&mut i) {
                    idle_ms = v.parse().ok();
                }
            }
            "--max-lines" | "--maxLines" => {
                if let Some(v) = next(&mut i) {
                    max_lines = v.parse().ok();
                }
            }
            "--max-chars" | "--maxChars" => {
                if let Some(v) = next(&mut i) {
                    max_chars = v.parse().ok();
                }
            }
            "--help" | "-h" => {
                println!("ember-exec — always-warm execution engine (one-shot CLI)");
                println!();
                println!("Usage:");
                println!("  ember-exec [options] <code...>          Run code (default lang: pwsh)");
                println!("  ember-exec --json                       Read a full JSON request object from stdin");
                println!("  ember-exec --stats                      Print engine statistics");
                println!("  ember-exec --mcp                        Run the MCP stdio server");
                println!("  ember-exec --help                       Show this help");
                println!();
                println!("Options:");
                println!("  --lang <pwsh|python|sh>                 Language to run (default: pwsh)");
                println!("  --cwd <dir>                             Working directory");
                println!("  --op <op>                               Native primitive: ls|tail|find|grep|proc|http|ports|json|env|diff|batch");
                println!("  --dir <dir>                             op=ls/find/grep/env/diff target directory");
                println!("  --file <path>                           op=tail/json/diff target file");
                println!("  --pattern <glob|text>                   op=find pattern / op=grep search text");
                println!("  --ext <ext>                             op=find/grep extension filter");
                println!("  --lines <n>                             op=tail line count");
                println!("  --detail                                op=ls: include sizeKB and mtime (costs one stat per entry)");
                println!("  --session <name>                        Named stateful session");
                println!("  --timeoutMs <n>                         Total timeout in ms");
                println!("  --idleTimeoutMs <n>                     No-output idle timeout in ms");
                println!("  --background                            Start in background and print the jobId");
                println!("  --raw                                   Print the raw JSON result instead of output text");
                println!();
                println!("Environment:");
                println!("  EMBER_TMP               Temp directory for logs/scripts (default: <os.tmpdir()>/ember)");
                return;
            }
            _ => rest.push(a.to_string()),
        }
        i += 1;
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    if mcp_mode {
        let engine = Engine::new();
        let res = rt.block_on(mcp::serve(engine));
        if let Err(e) = res {
            eprintln!("ember-exec mcp: {}", e);
            std::process::exit(1);
        }
        return;
    }

    // Persistent stdio server used by the DSH plugin bridge.
    if server_mode {
        let engine = std::sync::Arc::new(Engine::new());
        let e2 = engine.clone();
        rt.block_on(async move { server::serve(e2).await });
        let _ = rt.block_on(async { engine.dispose().await });
        return;
    }

    let mut req: Value = if read_json_stdin {
        let mut buf = String::new();
        let _ = std::io::stdin().read_to_string(&mut buf);
        serde_json::from_str(&buf).unwrap_or(json!({}))
    } else {
        let code = rest.join(" ");
        json!({"lang": if lang.is_empty() { "pwsh".to_string() } else { lang.clone() }, "code": code})
    };

    if !op.is_empty() {
        req["op"] = Value::String(op.clone());
        match op.as_str() {
            "find" => {
                if !dir.is_empty() {
                    req["path"] = Value::String(dir.clone());
                } else if !rest.is_empty() {
                    req["path"] = Value::String(rest.join(" "));
                }
                if !pattern.is_empty() {
                    req["pattern"] = Value::String(pattern.clone());
                }
                if !ext.is_empty() {
                    req["ext"] = Value::String(ext.clone());
                }
            }
            "grep" => {
                if !pattern.is_empty() {
                    req["pattern"] = Value::String(pattern.clone());
                } else if !rest.is_empty() {
                    req["pattern"] = Value::String(rest[0].clone());
                }
                if !dir.is_empty() {
                    req["path"] = Value::String(dir.clone());
                } else if rest.len() >= 2 {
                    req["path"] = Value::String(rest[1].clone());
                }
            }
            "ls" => {
                if !dir.is_empty() {
                    req["path"] = Value::String(dir.clone());
                } else if !rest.is_empty() {
                    req["path"] = Value::String(rest.join(" "));
                }
                if detail {
                    req["detail"] = Value::Bool(true);
                }
            }
            "tail" => {
                if !file.is_empty() {
                    req["path"] = Value::String(file.clone());
                } else if !rest.is_empty() {
                    req["path"] = Value::String(rest.join(" "));
                }
                if let Some(n) = lines {
                    req["lines"] = json!(n);
                }
            }
            "json" => {
                if !file.is_empty() {
                    req["path"] = Value::String(file.clone());
                } else if !rest.is_empty() {
                    req["code"] = Value::String(rest.join(" "));
                }
            }
            "diff" => {
                if !dir.is_empty() {
                    req["a"] = Value::String(dir.clone());
                } else if !rest.is_empty() {
                    req["a"] = Value::String(rest[0].clone());
                }
                if !file.is_empty() {
                    req["b"] = Value::String(file.clone());
                } else if rest.len() >= 2 {
                    req["b"] = Value::String(rest[1].clone());
                }
            }
            "ports" => {
                let nums: Vec<u64> = rest
                    .iter()
                    .flat_map(|s| s.split(',').map(|x| x.to_string()))
                    .filter_map(|s| s.trim().parse::<u64>().ok())
                    .collect();
                if !nums.is_empty() {
                    req["ports"] = json!(nums);
                }
            }
            "http" => {
                if !rest.is_empty() {
                    req["url"] = Value::String(rest.join(" "));
                }
            }
            "env" => {
                if !rest.is_empty() {
                    req["name"] = Value::String(rest[0].clone());
                }
            }
            "proc" => {
                if !rest.is_empty() {
                    req["name"] = Value::String(rest.join(" "));
                }
            }
            _ => {}
        }
    }
    if !cwd.is_empty() {
        req["cwd"] = Value::String(cwd);
    }
    if !session.is_empty() {
        req["session"] = Value::String(session);
    }
    if background {
        req["background"] = Value::Bool(true);
    }
    if let Some(t) = timeout_ms {
        req["timeoutMs"] = json!(t);
    }
    if let Some(t) = idle_ms {
        req["idleTimeoutMs"] = json!(t);
    }
    if let Some(n) = max_lines {
        req["maxLines"] = json!(n);
    }
    if let Some(n) = max_chars {
        req["maxChars"] = json!(n);
    }
    if !lang.is_empty() && read_json_stdin {
        req["lang"] = Value::String(lang);
    }

    let engine = Engine::new();
    if show_stats {
        print_json(&stats_json(&engine));
        return;
    }
    let result = rt.block_on(async { execute_fast(&engine, &req).await });
    let _ = rt.block_on(async { engine.dispose().await });

    if raw_out || read_json_stdin {
        print_json(&result);
    } else {
        print_human(&result);
    }

    let ok = result.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    if !ok {
        std::process::exit(1);
    }
}
