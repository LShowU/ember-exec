//! Structured high-confidence failure diagnosis (zero-noise on ok: true).
//!
//! Port of the Node engine's `diagnoseFailure` / `attachDiagnosis`.

use regex::Regex;
use serde_json::{json, Value};

fn rx(pattern: &str) -> Option<Regex> {
    Regex::new(pattern).ok()
}

fn first_capture(text: &str, pattern: &str) -> Option<String> {
    let r = rx(pattern)?;
    r.captures(text)
        .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
}

/// Attach a `diagnosis` object to a failed result. No-op when `ok` is true or a
/// diagnosis is already present.
pub fn attach(mut res: Value, req: &Value) -> Value {
    let ok = res.get("ok").and_then(|v| v.as_bool()).unwrap_or(true);
    if ok || res.get("diagnosis").is_some() {
        return res;
    }
    let Some(diag) = diagnose(&res, req) else {
        return res;
    };
    if let Some(obj) = res.as_object_mut() {
        obj.insert("diagnosis".to_string(), diag);
    }
    res
}

fn diagnose(res: &Value, req: &Value) -> Option<Value> {
    let timed_out = res.get("timedOut").and_then(|v| v.as_bool()).unwrap_or(false);
    if timed_out {
        return Some(json!({
            "code": "TIMEOUT",
            "hint": "Command timed out; re-run with detachOnTimeout=true or background=true and track via op=\"poll\"."
        }));
    }

    let combined = {
        let mut parts: Vec<String> = Vec::new();
        for key in ["stderr", "error", "output"] {
            if let Some(s) = res.get(key).and_then(|v| v.as_str()) {
                if !s.is_empty() {
                    parts.push(s.to_string());
                }
            }
        }
        parts.join("\n")
    };

    // ---- python module not found -----------------------------------------
    let py_mod = first_capture(
        &combined,
        r#"ModuleNotFoundError:\s*No module named ['"]?([^'"]+)['"]?"#,
    )
    .or_else(|| first_capture(&combined, r"ImportError:\s*No module named '?([A-Za-z0-9_.\-]+)'?"));
    if let Some(modname) = py_mod {
        let cwd = req
            .get("cwd")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                std::env::current_dir()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_default()
            });
        let venvs = crate::pathutil::discover_venvs(&cwd, 4);
        let active_key = res
            .get("pythonBin")
            .and_then(|v| v.as_str())
            .map(crate::pathutil::normalize_bin_key)
            .unwrap_or_default();
        let active_py = res
            .get("pythonBin")
            .and_then(|v| v.as_str())
            .unwrap_or("python");
        if let Some((bin, _dir, _lvl)) = venvs
            .iter()
            .find(|(b, _, _)| crate::pathutil::normalize_bin_key(b) != active_key)
        {
            return Some(json!({
                "code": "MODULE_NOT_FOUND",
                "module": modname,
                "suggestedPythonBin": bin,
                "hint": format!(
                    "Python module '{}' not found in {}; nearby venv detected at '{}' (pass pythonBin or cwd inside project, or run pip install {}).",
                    modname, active_py, bin, modname
                )
            }));
        }
        return Some(json!({
            "code": "MODULE_NOT_FOUND",
            "module": modname,
            "hint": format!(
                "Python module '{}' is not installed in {}; install via pip install {} (or uv pip install {}).",
                modname, active_py, modname, modname
            )
        }));
    }

    // ---- port in use ------------------------------------------------------
    if let Some(r) = rx(r"EADDRINUSE|address already in use|Only one usage of each socket address") {
        if r.is_match(&combined) {
            let port = first_capture(
                &combined,
                r"(?:EADDRINUSE[^:\n]*:|port\s+|127\.0\.0\.1:|0\.0\.0\.0:|localhost:)(\d{2,5})\b",
            );
            return Some(match port {
                Some(p) => json!({
                    "code": "PORT_IN_USE",
                    "port": p,
                    "hint": format!("Port {} is already in use; inspect the occupying process with op=\"proc\", port={}.", p, p)
                }),
                None => json!({
                    "code": "PORT_IN_USE",
                    "hint": "Socket address/port is already in use; inspect occupying processes with op=\"proc\", port=<PORT>."
                }),
            });
        }
    }

    // ---- PowerShell 5.1 syntax -------------------------------------------
    if let Some(r) = rx(r"The token '(?:&&|\|\|)' is not a valid statement separator|Unexpected token '\?\?'") {
        if r.is_match(&combined) {
            return Some(json!({
                "code": "PWSH51_SYNTAX",
                "hint": "PowerShell 5.1 does not support &&/||/??; use \";\" and check $LASTEXITCODE, or switch to PowerShell 7 / lang=\"node\" / lang=\"python\"."
            }));
        }
    }

    // ---- file locked / access denied --------------------------------------
    if let Some(r) = rx(r"\b(?:EBUSY|EPERM|EACCES)\b|WinError 32|being used by another process|PermissionError:|Access is denied") {
        if r.is_match(&combined) {
            return Some(json!({
                "code": "FILE_LOCKED_OR_DENIED",
                "hint": "File is locked by another process or access was denied; check active processes with op=\"proc\" or verify path permissions."
            }));
        }
    }

    // ---- node module not found -------------------------------------------
    if let Some(modname) = first_capture(
        &combined,
        r#"Cannot find (?:module|package) ['"]([^'"]+)['"]"#,
    ) {
        return Some(json!({
            "code": "NODE_MODULE_NOT_FOUND",
            "module": modname,
            "hint": format!("Node module '{}' not found; verify cwd/package.json or install dependencies.", modname)
        }));
    }

    // ---- command not found ------------------------------------------------
    let cmd_bin = first_capture(&combined, r"The term '([^']+)' is not recognized as")
        .or_else(|| first_capture(&combined, r"'([^']+)' is not recognized as an internal or external command"))
        .or_else(|| first_capture(&combined, r"spawn\s+([^\s]+)\s+ENOENT"));
    let cmd_not_found = cmd_bin.is_some()
        || rx(r"CommandNotFoundException")
            .map(|r| r.is_match(&combined))
            .unwrap_or(false);
    if cmd_not_found {
        return Some(match cmd_bin {
            Some(b) => json!({
                "code": "COMMAND_NOT_FOUND",
                "binary": b,
                "hint": format!("Command/binary '{}' was not found; check PATH and installed tools with op=\"env\" or pass an explicit path.", b)
            }),
            None => json!({
                "code": "COMMAND_NOT_FOUND",
                "hint": "Command or executable was not found; inspect PATH and binaries with op=\"env\"."
            }),
        });
    }

    // ---- network ----------------------------------------------------------
    if let Some(r) = rx(r"\b(?:ECONNREFUSED|ENOTFOUND|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID)\b") {
        if r.is_match(&combined) {
            return Some(json!({
                "code": "NETWORK_ERROR",
                "hint": "Network or TLS error; inspect proxy settings with op=\"env\" or use op=\"http\" with proxy=\"auto\"."
            }));
        }
    }

    None
}

