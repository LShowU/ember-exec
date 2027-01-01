//! Output budgeting + stream formatting.
//!
//! Mirrors the JS `budgetOutput` / `formatStreams` contract exactly so that a
//! caller migrating from the Node engine sees identical `output`, `stderr`,
//! `truncated`, `totalLines` and `fullLogPath` fields.

use regex::Regex;
use std::fs;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

/// Cap for in-memory capture of a worker's streams (matches the JS constant).
pub const MAX_MEM_CAPTURE: usize = 512 * 1024;

pub fn strip_ansi(s: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"\x1b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])").unwrap()
    });
    re.replace_all(s, "").into_owned()
}

/// Append `chunk` to `cur`, capping the total at [`MAX_MEM_CAPTURE`].
pub fn append_capped(cur: &mut String, chunk: &str) {
    if cur.len() >= MAX_MEM_CAPTURE {
        return;
    }
    let remain = MAX_MEM_CAPTURE - cur.len();
    if chunk.len() <= remain {
        cur.push_str(chunk);
    } else {
        // Truncate on a char boundary.
        let mut end = remain;
        while end > 0 && !chunk.is_char_boundary(end) {
            end -= 1;
        }
        cur.push_str(&chunk[..end]);
        cur.push_str("\n... [stream output capped at 512KB] ...\n");
    }
}

pub fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn rand_hex(bytes: usize) -> String {
    // Cheap, dependency-free entropy: mix the clock with an address.
    let mut seed = now_ms() as u64 ^ (&bytes as *const _ as u64);
    let mut out = String::with_capacity(bytes * 2);
    for _ in 0..bytes {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        let b = ((seed >> 33) & 0xff) as u8;
        out.push_str(&format!("{:02x}", b));
    }
    out
}

pub fn tmp_dir() -> PathBuf {
    if let Ok(v) = std::env::var("EMBER_TMP") {
        if !v.trim().is_empty() {
            return PathBuf::from(v);
        }
    }
    std::env::temp_dir().join("ember")
}

fn sweep_old_logs() {
    let dir = tmp_dir();
    let Ok(entries) = fs::read_dir(&dir) else { return };
    let cutoff = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
        .saturating_sub(24 * 3600 * 1000);
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !name.starts_with("ember-") {
            continue;
        }
        if !(name.ends_with(".log")
            || name.ends_with(".mjs")
            || name.ends_with(".py")
            || name.ends_with(".ps1"))
        {
            continue;
        }
        if let Ok(md) = e.metadata() {
            if let Ok(mtime) = md.modified() {
                if let Ok(d) = mtime.duration_since(UNIX_EPOCH) {
                    if (d.as_millis() as u128) < cutoff {
                        let _ = fs::remove_file(e.path());
                    }
                }
            }
        }
    }
}

pub struct Budgeted {
    pub text: String,
    pub truncated: bool,
    pub total_lines: usize,
    pub full_log_path: Option<String>,
}

pub fn budget_output(
    raw_text: &str,
    max_lines: usize,
    max_chars: usize,
    strip: bool,
    save_full: bool,
) -> Budgeted {
    let mut text = raw_text.to_string();
    if text.contains('\r') {
        text = text.replace("\r\n", "\n");
    }
    if strip && text.contains('\x1b') {
        text = strip_ansi(&text);
    }
    let line_count = text.split('\n').count();
    if line_count <= max_lines && text.len() <= max_chars {
        return Budgeted {
            text,
            truncated: false,
            total_lines: line_count,
            full_log_path: None,
        };
    }
    let lines: Vec<&str> = text.split('\n').collect();
    let mut full_log_path = None;
    if save_full {
        let dir = tmp_dir();
        if fs::create_dir_all(&dir).is_ok() {
            let p = dir.join(format!("ember-{}-{}.log", now_ms(), rand_hex(3)));
            if fs::write(&p, &text).is_ok() {
                full_log_path = Some(p.to_string_lossy().to_string());
                sweep_old_logs();
            }
        }
    }
    let half = std::cmp::max(10, (max_lines / 2).saturating_sub(2));
    let head: Vec<&str> = lines.iter().take(half).cloned().collect();
    let tail_start = lines.len().saturating_sub(half);
    let tail: Vec<&str> = lines.iter().skip(tail_start).cloned().collect();
    let omitted = lines.len().saturating_sub(half * 2);
    let mut out = format!(
        "{}\n... [{} lines omitted; full output saved to {}] ...\n{}",
        head.join("\n"),
        omitted,
        full_log_path.as_deref().unwrap_or("memory"),
        tail.join("\n")
    );
    if out.len() > max_chars {
        let half_chars = (max_chars.saturating_sub(120)) / 2;
        let chars: Vec<char> = text.chars().collect();
        let h = std::cmp::min(half_chars, chars.len());
        let head_s: String = chars[..h].iter().collect();
        let tail_s: String = chars[chars.len() - h..].iter().collect();
        out = format!(
            "{}\n... [{} chars omitted; full output: {}] ...\n{}",
            head_s,
            chars.len().saturating_sub(h * 2),
            full_log_path.as_deref().unwrap_or("memory"),
            tail_s
        );
    }
    Budgeted {
        text: out,
        truncated: true,
        total_lines: lines.len(),
        full_log_path,
    }
}

pub struct Formatted {
    pub output: String,
    pub stderr: Option<String>,
    pub truncated: bool,
    pub total_lines: usize,
    pub full_log_path: Option<String>,
}

pub fn format_streams(
    stdout_raw: &str,
    stderr_raw: &str,
    max_lines: usize,
    max_chars: usize,
    error_text: &str,
) -> Formatted {
    let clean_out = stdout_raw.trim_end().to_string();
    let err_parts: Vec<&str> = [stderr_raw.trim_end(), error_text.trim_end()]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect();
    let clean_err = err_parts.join("\n");
    let out_budget = budget_output(&clean_out, max_lines, max_chars, true, true);
    let err_budget = if clean_err.is_empty() {
        Budgeted {
            text: String::new(),
            truncated: false,
            total_lines: 0,
            full_log_path: None,
        }
    } else {
        let el = std::cmp::max(24, (max_lines as f64 * 0.6).floor() as usize);
        let ec = std::cmp::max(2000, (max_chars as f64 * 0.5).floor() as usize);
        budget_output(&clean_err, el, ec, true, out_budget.full_log_path.is_none())
    };
    Formatted {
        output: out_budget.text.clone(),
        stderr: if err_budget.text.is_empty() {
            None
        } else {
            Some(err_budget.text.clone())
        },
        truncated: out_budget.truncated || err_budget.truncated,
        total_lines: out_budget.total_lines + err_budget.total_lines,
        full_log_path: out_budget.full_log_path.clone().or(err_budget.full_log_path.clone()),
    }
}

/// Kill a whole process tree (Windows: `taskkill /T /F`).
pub fn kill_tree(pid: u32) {
    if pid == 0 {
        return;
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = std::process::Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("kill")
            .args(["-9", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
    }
}
