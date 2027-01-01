//! Native ops — shape-identical to the Node engine's implementations.
//!
//! Response keys mirror `nativeFind` / `nativeGrep` / `nativeLs` / `nativeTail`
//! / `nativeProc` / `nativeHttp` / `nativePorts` / `nativeJson` / `nativeEnv`
//! / `nativeDiff` so a caller migrating from Node sees the same fields.

use regex::RegexBuilder;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const DEFAULT_IGNORE_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".backup",
    "sessions-archive",
    "__pycache__",
    ".venv",
    "venv",
    ".next",
    ".nuxt",
    "dist",
    "build",
    ".cache",
    ".turbo",
];

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn s_arg(v: &Value, k: &str) -> String {
    v.get(k)
        .and_then(|x| x.as_str())
        .map(|s| s.to_string())
        .unwrap_or_default()
}

fn n_arg(v: &Value, k: &str, d: f64) -> f64 {
    v.get(k).and_then(|x| x.as_f64()).unwrap_or(d)
}

fn b_arg(v: &Value, k: &str, d: bool) -> bool {
    v.get(k).and_then(|x| x.as_bool()).unwrap_or(d)
}

fn cwd_default(v: &Value) -> String {
    for key in ["dir", "path", "cwd"] {
        let d = s_arg(v, key);
        if !d.trim().is_empty() {
            return d;
        }
    }
    std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default()
}

/// JS `globToRegex`: `*`→`.*`, `?`→`.`, everything else escaped, case-insensitive.
fn glob_to_regex(glob: &str) -> Option<String> {
    if glob.is_empty() || glob == "*" {
        return None;
    }
    let mut out = String::new();
    for ch in glob.chars() {
        match ch {
            '*' => out.push_str(".*"),
            '?' => out.push('.'),
            '.' | '+' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    Some(out)
}

fn norm_ext(ext: &str) -> String {
    if ext.is_empty() {
        String::new()
    } else if ext.starts_with('.') {
        ext.to_lowercase()
    } else {
        format!(".{}", ext.to_lowercase())
    }
}

fn round1(v: f64) -> f64 {
    (v * 10.0).round() / 10.0
}

fn mtime_string(ms: u128) -> Option<String> {
    if ms == 0 {
        return None;
    }
    // seconds since epoch → "YYYY-MM-DD HH:MM:SS" (UTC, like JS toISOString slice)
    let secs = (ms / 1000) as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (h, mi, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    // civil from days (Howard Hinnant)
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    Some(format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        year, m, d, h, mi, s
    ))
}

pub fn native_find(req: &Value) -> Value {
    let t0 = Instant::now();
    let dir = cwd_default(req);
    let pattern = s_arg(req, "pattern");
    let ext = norm_ext(&s_arg(req, "ext"));
    let max_results = n_arg(req, "maxResults", 100.0) as usize;
    let max_depth = n_arg(req, "maxDepth", 12.0) as usize;
    let include_ignored = b_arg(req, "includeIgnored", false);

    let rx = glob_to_regex(&pattern).and_then(|p| RegexBuilder::new(&p).case_insensitive(true).build().ok());

    let mut files: Vec<Value> = Vec::new();
    let mut scanned_dirs = 0usize;
    let mut truncated = false;

    fn walk(
        cur: &Path,
        depth: usize,
        max_depth: usize,
        max_results: usize,
        ext: &str,
        rx: &Option<regex::Regex>,
        include_ignored: bool,
        files: &mut Vec<Value>,
        scanned_dirs: &mut usize,
        truncated: &mut bool,
    ) {
        if depth > max_depth || files.len() >= max_results {
            if files.len() >= max_results {
                *truncated = true;
            }
            return;
        }
        *scanned_dirs += 1;
        let Ok(rd) = fs::read_dir(cur) else { return };
        for e in rd.flatten() {
            if files.len() >= max_results {
                *truncated = true;
                return;
            }
            let name = e.file_name().to_string_lossy().to_string();
            let p = e.path();
            let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
            let is_file = e.file_type().map(|t| t.is_file()).unwrap_or(false);
            if is_dir {
                if !include_ignored && DEFAULT_IGNORE_DIRS.contains(&name.as_str()) {
                    continue;
                }
                walk(
                    &p,
                    depth + 1,
                    max_depth,
                    max_results,
                    ext,
                    rx,
                    include_ignored,
                    files,
                    scanned_dirs,
                    truncated,
                );
            } else if is_file {
                if !ext.is_empty() {
                    let e_low = Path::new(&name)
                        .extension()
                        .map(|s| format!(".{}", s.to_string_lossy().to_lowercase()))
                        .unwrap_or_default();
                    if e_low != ext {
                        continue;
                    }
                }
                if let Some(r) = rx {
                    if !r.is_match(&name) {
                        continue;
                    }
                }
                let size_kb = fs::metadata(&p)
                    .map(|m| round1(m.len() as f64 / 1024.0))
                    .unwrap_or(0.0);
                files.push(json!({"path": p.to_string_lossy(), "sizeKB": size_kb}));
            }
        }
    }

    walk(
        Path::new(&dir),
        0,
        max_depth,
        max_results,
        &ext,
        &rx,
        include_ignored,
        &mut files,
        &mut scanned_dirs,
        &mut truncated,
    );

    json!({
        "ok": true,
        "op": "find",
        "dir": dir,
        "count": files.len(),
        "scannedDirs": scanned_dirs,
        "truncated": truncated,
        "ms": t0.elapsed().as_millis() as u64,
        "files": files,
    })
}

pub fn native_grep(req: &Value) -> Value {
    let t0 = Instant::now();
    let dir = cwd_default(req);
    let pattern = s_arg(req, "pattern");
    if pattern.is_empty() {
        return json!({"ok": false, "op": "grep", "error": "pattern is required"});
    }
    let is_regex = b_arg(req, "isRegex", false);
    let case_sensitive = b_arg(req, "caseSensitive", false);
    let ext = norm_ext(&s_arg(req, "ext"));
    let max_matches = n_arg(req, "maxMatches", 80.0) as usize;
    let max_file_kb = n_arg(req, "maxFileKB", 1024.0);
    let include_ignored = b_arg(req, "includeIgnored", false);

    let pat = if is_regex {
        pattern.clone()
    } else {
        regex::escape(&pattern)
    };
    let rx = match RegexBuilder::new(&pat).case_insensitive(!case_sensitive).build() {
        Ok(r) => r,
        Err(e) => return json!({"ok": false, "op": "grep", "error": format!("Invalid regex: {}", e)}),
    };

    let mut matches: Vec<Value> = Vec::new();
    let mut files_scanned = 0usize;
    let mut truncated = false;
    // Literal patterns take a substring-scan fast path instead of the regex
    // engine: (needle bytes, case_insensitive).
    let lit: Option<(Vec<u8>, bool)> = if !is_regex && pattern.is_ascii() {
        if case_sensitive {
            Some((pattern.as_bytes().to_vec(), false))
        } else {
            Some((pattern.to_ascii_lowercase().into_bytes(), true))
        }
    } else {
        None
    };

    fn walk(
        cur: &Path,
        depth: usize,
        rx: &regex::Regex,
        lit: Option<&(Vec<u8>, bool)>,
        ext: &str,
        max_matches: usize,
        max_file_kb: f64,
        include_ignored: bool,
        matches: &mut Vec<Value>,
        files_scanned: &mut usize,
        truncated: &mut bool,
    ) {
        if depth > 12 || matches.len() >= max_matches {
            if matches.len() >= max_matches {
                *truncated = true;
            }
            return;
        }
        let Ok(rd) = fs::read_dir(cur) else { return };
        for e in rd.flatten() {
            if matches.len() >= max_matches {
                *truncated = true;
                return;
            }
            let name = e.file_name().to_string_lossy().to_string();
            let p = e.path();
            let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if is_dir {
                if !include_ignored && DEFAULT_IGNORE_DIRS.contains(&name.as_str()) {
                    continue;
                }
                walk(
                    &p,
                    depth + 1,
                    rx,
                    lit,
                    ext,
                    max_matches,
                    max_file_kb,
                    include_ignored,
                    matches,
                    files_scanned,
                    truncated,
                );
            } else {
                if !ext.is_empty() {
                    let e_low = Path::new(&name)
                        .extension()
                        .map(|s| format!(".{}", s.to_string_lossy().to_lowercase()))
                        .unwrap_or_default();
                    if e_low != ext {
                        continue;
                    }
                }
                let Ok(md) = fs::metadata(&p) else { continue };
                let size = md.len();
                if size == 0 || size as f64 > max_file_kb * 1024.0 {
                    continue;
                }
                // Stream the file line by line. Reading the whole 9.5MB first
                // dominated the cost when the matches are near the top.
                let mut f = match fs::File::open(&p) {
                    Ok(f) => f,
                    Err(_) => continue,
                };
                {
                    use std::io::Read;
                    let mut sniff = [0u8; 512];
                    let n = f.read(&mut sniff).unwrap_or(0);
                    if sniff[..n].contains(&0u8) {
                        continue;
                    }
                }
                {
                    use std::io::Seek;
                    let _ = f.seek(std::io::SeekFrom::Start(0));
                }
                *files_scanned += 1;
                // Chunked scan: read 256KB at a time, run one regex pass per chunk,
                // and stop as soon as max_matches is reached. Reading the whole
                // 9.5MB first made a hit on line 1 cost the same as line 200000.
                {
                    use std::io::Read;
                    let mut reader = std::io::BufReader::with_capacity(256 * 1024, f);
                    let mut pending: Vec<u8> = Vec::new();
                    let mut read_buf = vec![0u8; 256 * 1024];
                    let mut nl_base: usize = 0;
                    let mut stop = false;
                    loop {
                        let n = reader.read(&mut read_buf).unwrap_or(0);
                        let eof = n == 0;
                        if n > 0 {
                            pending.extend_from_slice(&read_buf[..n]);
                        }
                        // Only scan up to the last newline so a chunk never ends
                        // mid-line; the remainder is carried to the next round.
                        let split = memchr::memrchr(b'\n', &pending)
                            .map(|i| i + 1)
                            .unwrap_or(0);
                        let take = if eof { pending.len() } else { split };
                        if take > 0 {
                            let text = String::from_utf8_lossy(&pending[..take]);
                            let bytes = text.as_bytes();
                            let mut search_from = 0usize;
                            let mut nl = 0usize;
                            // Literal patterns get a substring scan: memmem over
                            // the bytes (lowercased for case-insensitive) is a lot
                            // cheaper than the regex engine. Non-ASCII falls back to
                            // the regex so Unicode case folding stays identical.
                            let positions: Vec<usize> = match lit {
                                Some((needle, ci)) if *ci => {
                                    if text.is_ascii() {
                                        let hay = text.to_ascii_lowercase();
                                        memchr::memmem::find_iter(hay.as_bytes(), needle.as_slice())
                                            .collect()
                                    } else {
                                        rx.find_iter(&text).map(|m| m.start()).collect()
                                    }
                                }
                                Some((needle, _)) => {
                                    memchr::memmem::find_iter(bytes, needle.as_slice()).collect()
                                }
                                None => rx.find_iter(&text).map(|m| m.start()).collect(),
                            };
                            for pos in positions {
                                if pos < search_from {
                                    continue;
                                }
                                nl += memchr::memchr_iter(b'\n', &bytes[search_from..pos]).count();
                                let line_start = memchr::memrchr(b'\n', &bytes[..pos])
                                    .map(|i| i + 1)
                                    .unwrap_or(0);
                                let line_end = memchr::memchr(b'\n', &bytes[pos..])
                                    .map(|i| pos + i)
                                    .unwrap_or(bytes.len());
                                // One match per line: a line can contain several
                                // occurrences ("ember-exec" + "Ember"), and the
                                // reference implementation reports the line once.
                                search_from = line_end;
                                let line = text[line_start..line_end].trim_end_matches('\r');
                                let t: String = line.trim().chars().take(200).collect();
                                matches.push(json!({
                                    "file": p.to_string_lossy(),
                                    "line": nl_base + nl + 1,
                                    "text": t,
                                }));
                                if matches.len() >= max_matches {
                                    *truncated = true;
                                    stop = true;
                                    break;
                                }
                            }
                            nl_base += memchr::memchr_iter(b'\n', &pending[..take]).count();
                            pending.drain(..take);
                        }
                        if stop || eof {
                            break;
                        }
                    }
                    if stop {
                        return;
                    }
                }
            }
        }
    }

    walk(
        Path::new(&dir),
        0,
        &rx,
        lit.as_ref(),
        &ext,
        max_matches,
        max_file_kb,
        include_ignored,
        &mut matches,
        &mut files_scanned,
        &mut truncated,
    );

    json!({
        "ok": true,
        "op": "grep",
        "dir": dir,
        "pattern": pattern,
        "filesScanned": files_scanned,
        "count": matches.len(),
        "truncated": truncated,
        "ms": t0.elapsed().as_millis() as u64,
        "matches": matches,
    })
}

/// Fetch (size, mtime_ms) for one path. Missing files yield (0, 0).
fn stat_entry(p: &Path) -> (u64, u128) {
    fs::metadata(p)
        .map(|m| {
            let mt = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis())
                .unwrap_or(0);
            (m.len(), mt)
        })
        .unwrap_or((0, 0))
}

pub fn native_ls(req: &Value) -> Value {
    let t0 = Instant::now();
    let dir = cwd_default(req);
    let sort = {
        let s = s_arg(req, "sort");
        if s.is_empty() { "name".to_string() } else { s.to_lowercase() }
    };
    let limit = n_arg(req, "limit", 120.0) as usize;
    let hidden = b_arg(req, "hidden", true);

    let rd = match fs::read_dir(&dir) {
        Ok(r) => r,
        Err(e) => {
            return json!({"ok": false, "op": "ls", "dir": dir, "error": e.to_string()});
        }
    };

    // Pass 1 — names + types only. `file_type()` comes straight from the
    // directory entry (no extra syscall), so a 1000-entry directory costs one
    // readdir instead of 1000 stat() calls.
    let mut names: Vec<(String, String)> = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !hidden && name.starts_with('.') {
            continue;
        }
        let ft = e.file_type().ok();
        let kind = if ft.as_ref().map(|t| t.is_dir()).unwrap_or(false) {
            "dir"
        } else if ft.as_ref().map(|t| t.is_symlink()).unwrap_or(false) {
            "link"
        } else {
            "file"
        };
        names.push((name, kind.to_string()));
    }
    let total = names.len();
    let cap = limit.clamp(1, 500);

    // Sorting by size/mtime needs metadata, so only those paths pay the stat
    // cost — and even then only for the entries we are going to return.
    let mut items: Vec<(String, String, Option<(u64, u128)>)> = Vec::new();
    if sort == "size" || sort == "mtime" {
        for (name, kind) in names {
            let p = Path::new(&dir).join(&name);
            let st = stat_entry(&p);
            items.push((name, kind, Some(st)));
        }
        if sort == "mtime" {
            items.sort_by(|a, b| {
                let (_, _, sa) = a;
                let (_, _, sb) = b;
                sb.as_ref().map(|v| v.1).cmp(&sa.as_ref().map(|v| v.1))
            });
        } else {
            items.sort_by(|a, b| {
                let (_, ka, sa) = a;
                let (_, kb, sb) = b;
                let va = if ka == "dir" { 0 } else { sa.as_ref().map(|v| v.0).unwrap_or(0) };
                let vb = if kb == "dir" { 0 } else { sb.as_ref().map(|v| v.0).unwrap_or(0) };
                vb.cmp(&va)
            });
        }
    } else {
        names.sort_by(|a, b| {
            let da = if a.1 == "dir" { 0 } else { 1 };
            let db = if b.1 == "dir" { 0 } else { 1 };
            da.cmp(&db)
                .then_with(|| a.0.to_lowercase().cmp(&b.0.to_lowercase()))
        });
        items = names.into_iter().map(|(n, k)| (n, k, None)).collect();
    }

    // Stat only the slice we actually return.
    let truncated = total > cap;
    let detail = b_arg(req, "detail", false);
    let entries: Vec<Value> = items
        .iter()
        .take(cap)
        .map(|(name, kind, pre)| {
            if !detail {
                // Lean default: the agent almost always wants just the listing.
                // Skipping size/mtime also avoids a stat per entry.
                return json!({"name": name, "type": kind});
            }
            let (size, mt) = match pre {
                Some(v) => *v,
                None => stat_entry(&Path::new(&dir).join(name)),
            };
            let size_kb = if kind == "dir" {
                None
            } else {
                Some(round1(size as f64 / 1024.0))
            };
            json!({
                "name": name,
                "type": kind,
                "sizeKB": size_kb,
                "mtime": mtime_string(mt),
            })
        })
        .collect();

    json!({
        "ok": true,
        "op": "ls",
        "dir": dir,
        "total": total,
        "count": entries.len(),
        "truncated": truncated,
        "ms": t0.elapsed().as_millis() as u64,
        "entries": entries,
    })
}

/// Read the last `want` lines of a file by seeking from the end.
///
/// Walks backwards in fixed-size chunks and stops as soon as `want` newlines
/// have been seen, so a 200k-line log costs one chunk read rather than the
/// whole file.
fn tail_from_end(path: &str, want: usize) -> std::io::Result<Vec<String>> {
    use std::io::{Read, Seek, SeekFrom};

    const CHUNK: u64 = 64 * 1024;
    let mut f = fs::File::open(path)?;
    let len = f.metadata()?.len();
    if len == 0 {
        return Ok(Vec::new());
    }

    let mut pos = len;
    let mut buf: Vec<u8> = Vec::new();
    let mut nl_seen = 0usize;

    while pos > 0 {
        let read_from = pos.saturating_sub(CHUNK);
        let to_read = (pos - read_from) as usize;
        f.seek(SeekFrom::Start(read_from))?;
        let mut chunk = vec![0u8; to_read];
        f.read_exact(&mut chunk)?;
        // Count only the newlines in the freshly-read chunk — counting the
        // whole buffer would double-count everything already read.
        nl_seen += chunk.iter().filter(|&&b| b == b'\n').count();
        let mut new_buf = chunk;
        new_buf.extend_from_slice(&buf);
        buf = new_buf;
        pos = read_from;
        if nl_seen > want {
            break;
        }
    }

    let text = String::from_utf8_lossy(&buf).replace("\r\n", "\n");
    let lines: Vec<&str> = text.split('\n').collect();
    // The buffer may start mid-line; drop that partial line unless we hit BOF.
    // Keep the trailing "" that split() produces when the file ends with a
    // newline — the reference implementation counts it as a line too.
    let slice: Vec<&str> = if pos > 0 { lines[1..].to_vec() } else { lines.clone() };
    let start = slice.len().saturating_sub(want);
    Ok(slice[start..].iter().map(|s| s.to_string()).collect())
}

pub fn native_tail(req: &Value) -> Value {
    let t0 = Instant::now();
    let file = {
        let f = s_arg(req, "file");
        if f.is_empty() { s_arg(req, "path") } else { f }
    };
    if file.is_empty() {
        return json!({"ok": false, "op": "tail", "error": "file is required"});
    }
    let md = match fs::metadata(&file) {
        Ok(m) => m,
        Err(e) => {
            return json!({"ok": false, "op": "tail", "file": file, "error": e.to_string()});
        }
    };
    let lines_want = n_arg(req, "lines", 80.0).clamp(1.0, 500.0) as usize;
    let head = b_arg(req, "head", false);
    let filter = s_arg(req, "filter");
    let case_sensitive = b_arg(req, "caseSensitive", false);

    let sliced: Vec<String> = if head || !filter.is_empty() {
        // Head and filtered scans have to look at the file from the start.
        let text = match fs::read_to_string(&file) {
            Ok(t) => t.replace("\r\n", "\n"),
            Err(e) => {
                return json!({"ok": false, "op": "tail", "file": file, "error": e.to_string()});
            }
        };
        let mut arr: Vec<&str> = text.split('\n').collect();
        if !filter.is_empty() {
            let pat = regex::escape(&filter);
            if let Ok(rx) = RegexBuilder::new(&pat).case_insensitive(!case_sensitive).build() {
                arr = arr.into_iter().filter(|l| rx.is_match(l)).collect();
            }
        }
        if head {
            arr.iter().take(lines_want).map(|s| s.to_string()).collect()
        } else {
            let start = arr.len().saturating_sub(lines_want);
            arr[start..].iter().map(|s| s.to_string()).collect()
        }
    } else {
        // Plain tail: seek from the end and walk backwards until we have
        // enough lines. Never reads the whole file.
        match tail_from_end(&file, lines_want) {
            Ok(v) => v,
            Err(e) => {
                return json!({"ok": false, "op": "tail", "file": file, "error": e.to_string()});
            }
        }
    };

    json!({
        "ok": true,
        "op": "tail",
        "file": file,
        "sizeKB": round1(md.len() as f64 / 1024.0),
        "linesReturned": sliced.len(),
        "mode": if head { "head" } else { "tail" },
        "ms": t0.elapsed().as_millis() as u64,
        "output": sliced.join("\n"),
    })
}

pub fn native_json(req: &Value) -> Value {
    let t0 = Instant::now();
    let file = {
        let f = s_arg(req, "file");
        if f.is_empty() { s_arg(req, "path") } else { f }
    };
    if file.is_empty() || !Path::new(&file).exists() {
        return json!({"ok": false, "op": "json", "error": format!("File not found: {}", file)});
    }
    let text = match fs::read_to_string(&file) {
        Ok(t) => t,
        Err(e) => return json!({"ok": false, "op": "json", "error": e.to_string()}),
    };
    let parsed: Value = match serde_json::from_slice(text.as_bytes()) {
        Ok(v) => v,
        Err(e) => return json!({"ok": false, "op": "json", "error": e.to_string()}),
    };
    let query = s_arg(req, "query");
    // Walk the parsed tree by reference — cloning at every step would copy the
    // entire subtree (e.g. a 100k-item array) just to read one leaf.
    let value = if query.trim().is_empty() {
        parsed
    } else {
        let mut cur: &Value = &parsed;
        for seg in query.split('.') {
            if seg.is_empty() {
                continue;
            }
            cur = match cur {
                Value::Object(m) => match m.get(seg) {
                    Some(v) => v,
                    None => {
                        return json!({"ok": false, "op": "json", "error": format!("key not found: {}", seg)})
                    }
                },
                Value::Array(a) => match seg.parse::<usize>().ok().and_then(|i| a.get(i)) {
                    Some(v) => v,
                    None => {
                        return json!({"ok": false, "op": "json", "error": format!("index not found: {}", seg)})
                    }
                },
                _ => {
                    return json!({"ok": false, "op": "json", "error": format!("cannot descend into {}", seg)})
                }
            };
        }
        cur.clone()
    };
    json!({
        "ok": true,
        "op": "json",
        "file": file,
        "query": if query.is_empty() { Value::Null } else { Value::String(query) },
        "ms": t0.elapsed().as_millis() as u64,
        "value": value,
    })
}

pub fn native_ports(req: &Value) -> Value {
    let t0 = Instant::now();
    let host = {
        let h = s_arg(req, "host");
        if h.is_empty() { "127.0.0.1".to_string() } else { h }
    };
    let timeout_ms = n_arg(req, "timeoutMs", 400.0) as u64;
    let list: Vec<Value> = match req.get("ports") {
        Some(Value::Array(a)) => a.clone(),
        Some(v) => vec![v.clone()],
        None => Vec::new(),
    };
    let mut results = Vec::new();
    for p in list {
        let port = p.as_f64().unwrap_or(-1.0) as i64;
        let pt0 = Instant::now();
        if port <= 0 {
            results.push(json!({"port": port, "open": false, "error": "invalid port"}));
            continue;
        }
        let addr = format!("{}:{}", host, port);
        let open = match addr.parse() {
            Ok(sa) => {
                std::net::TcpStream::connect_timeout(&sa, Duration::from_millis(timeout_ms.max(1)))
                    .is_ok()
            }
            Err(_) => false,
        };
        results.push(json!({
            "port": port,
            "open": open,
            "latencyMs": if open { Some(pt0.elapsed().as_millis() as u64) } else { None },
        }));
    }
    json!({
        "ok": true,
        "op": "ports",
        "host": host,
        "ms": t0.elapsed().as_millis() as u64,
        "results": results,
    })
}

pub fn native_proc(req: &Value) -> Value {
    let t0 = Instant::now();
    let action = {
        let a = s_arg(req, "action");
        if a.is_empty() { "list".to_string() } else { a.to_lowercase() }
    };
    if action == "kill" {
        let pid = n_arg(req, "pid", 0.0) as i64;
        if pid <= 4 {
            return json!({"ok": false, "op": "proc", "action": "kill", "error": "Refused: valid pid > 4 is required"});
        }
        crate::output::kill_tree(pid as u32);
        return json!({
            "ok": true,
            "op": "proc",
            "action": "kill",
            "pid": pid,
            "ms": t0.elapsed().as_millis() as u64,
        });
    }

    let name_filter = s_arg(req, "name").to_lowercase();
    let want_pid = req.get("pid").and_then(|v| v.as_f64()).map(|f| f as i64);
    let limit = n_arg(req, "limit", 40.0).clamp(1.0, 200.0) as usize;

    let mut cmd = if cfg!(windows) {
        let mut c = std::process::Command::new("tasklist.exe");
        c.args(["/FO", "CSV", "/NH"]);
        c
    } else {
        let mut c = std::process::Command::new("ps");
        c.args(["-eo", "pid,comm,rss"]);
        c
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let out = match cmd.output() {
        Ok(o) => String::from_utf8_lossy(&o.stdout).to_string(),
        Err(e) => return json!({"ok": false, "op": "proc", "action": "list", "error": e.to_string()}),
    };

    let mut procs: Vec<(i64, String, f64)> = Vec::new();
    for line in out.lines() {
        if cfg!(windows) {
            if !line.starts_with('"') {
                continue;
            }
            let cols: Vec<&str> = line.trim_matches('"').split("\",\"").collect();
            if cols.len() < 5 {
                continue;
            }
            let pname = cols[0].to_string();
            let pid: i64 = cols[1].parse().unwrap_or(0);
            let mem_digits: String = cols[4].chars().filter(|c| c.is_ascii_digit()).collect();
            let mem_kb: f64 = mem_digits.parse().unwrap_or(0.0);
            if !name_filter.is_empty() && !pname.to_lowercase().contains(&name_filter) {
                continue;
            }
            if let Some(w) = want_pid {
                if pid != w {
                    continue;
                }
            }
            procs.push((pid, pname, round1(mem_kb / 1024.0)));
        } else {
            let parts: Vec<&str> = line.split_whitespace().collect();
            if parts.len() < 3 {
                continue;
            }
            let pid: i64 = parts[0].parse().unwrap_or(0);
            let pname = parts[1].to_string();
            let mem_kb: f64 = parts[2].parse().unwrap_or(0.0);
            if !name_filter.is_empty() && !pname.to_lowercase().contains(&name_filter) {
                continue;
            }
            if let Some(w) = want_pid {
                if pid != w {
                    continue;
                }
            }
            procs.push((pid, pname, round1(mem_kb / 1024.0)));
        }
    }
    procs.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal));
    let total = procs.len();
    let processes: Vec<Value> = procs
        .iter()
        .take(limit)
        .map(|(pid, name, mem)| json!({"pid": pid, "name": name, "memMB": mem}))
        .collect();

    json!({
        "ok": true,
        "op": "proc",
        "action": "list",
        "total": total,
        "count": processes.len(),
        "ms": t0.elapsed().as_millis() as u64,
        "processes": processes,
    })
}

pub async fn native_http(req: &Value) -> Value {
    let t0 = Instant::now();
    let url = s_arg(req, "url");
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return json!({"ok": false, "op": "http", "error": "Valid http(s):// url is required"});
    }
    let method = {
        let m = s_arg(req, "method");
        if m.is_empty() { "GET".to_string() } else { m.to_uppercase() }
    };
    let timeout_ms = n_arg(req, "timeoutMs", 20_000.0).clamp(1000.0, 120_000.0) as u64;
    let max_chars = n_arg(req, "maxChars", 8000.0) as usize;
    let body = req.get("body").cloned();
    let save_to = s_arg(req, "saveTo");

    let url_for_err = url.clone();
    let proxy_mode = s_arg(req, "proxy");
    let local_proxy = match discover_local_proxy_url() {
        Value::String(s) => Some(s),
        _ => None,
    };
    let res = async move {
        let m = reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::GET);

        // try(proxy_url) -> Option<(status, final_url, content_type, bytes)>
        let attempt = |proxy_url: Option<String>| {
            let url = url.clone();
            let headers = req.get("headers").cloned();
            let body = body.clone();
            let m = m.clone();
            async move {
                let mut builder = reqwest::Client::builder().timeout(Duration::from_millis(timeout_ms));
                match &proxy_url {
                    Some(p) => {
                        if let Ok(px) = reqwest::Proxy::all(p) {
                            builder = builder.proxy(px);
                        }
                    }
                    None => {
                        builder = builder.no_proxy();
                    }
                }
                let client = match builder.build() {
                    Ok(c) => c,
                    Err(e) => return Err(e.to_string()),
                };
                let mut rb = client.request(m, &url);
                if let Some(Value::Object(h)) = headers {
                    for (k, v) in h {
                        if let Some(s) = v.as_str() {
                            rb = rb.header(k.as_str(), s);
                        }
                    }
                }
                if let Some(b) = body {
                    if !b.is_null() {
                        let text = if let Some(s) = b.as_str() {
                            s.to_string()
                        } else {
                            b.to_string()
                        };
                        rb = rb.body(text);
                    }
                }
                match rb.send().await {
                    Ok(resp) => {
                        let status = resp.status().as_u16();
                        let final_url = resp.url().to_string();
                        let ct = resp
                            .headers()
                            .get("content-type")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        let bytes = resp.bytes().await.unwrap_or_default();
                        Ok((status, final_url, ct, bytes, proxy_url))
                    }
                    Err(e) => Err(e.to_string()),
                }
            }
        };

        let mode = proxy_mode.to_lowercase();
        let first_proxy = match mode.as_str() {
            "direct" => None,
            "proxy" => local_proxy.clone(),
            "" | "auto" => None,
            other => Some(other.to_string()),
        };

        match attempt(first_proxy.clone()).await {
            Ok(v) => Ok(v),
            Err(e) => {
                // "auto" (and the default) retries through the local proxy when
                // the direct attempt fails — mirrors the Node engine.
                if (mode.is_empty() || mode == "auto") && local_proxy.is_some() {
                    if let Some(lp) = local_proxy.clone() {
                        if Some(&lp) != first_proxy.as_ref() {
                            return attempt(Some(lp)).await;
                        }
                    }
                }
                Err(e)
            }
        }
    }
    .await;

    match res {
        Ok((status, final_url, ct, bytes, used_proxy)) => {
            let via = used_proxy
                .clone()
                .map(Value::String)
                .unwrap_or(Value::Null);
            if !save_to.is_empty() {
                if let Some(parent) = Path::new(&save_to).parent() {
                    let _ = fs::create_dir_all(parent);
                }
                if let Err(e) = fs::write(&save_to, &bytes) {
                    return json!({"ok": false, "op": "http", "status": status, "error": format!("Failed to save file: {}", e)});
                }
                use sha2::{Digest, Sha256};
                let mut hasher = Sha256::new();
                hasher.update(&bytes);
                let digest = hex::encode(hasher.finalize());
                return json!({
                    "ok": status < 400,
                    "op": "http",
                    "status": status,
                    "url": final_url,
                    "contentType": ct,
                    "bytes": bytes.len(),
                    "sha256": digest,
                    "saveTo": save_to,
                "viaProxy": via.clone(),
                    "ms": t0.elapsed().as_millis() as u64,
                });
            }
            let text = String::from_utf8_lossy(&bytes).to_string();
            let budgeted = crate::output::budget_output(&text, 140, max_chars, false, true);
            json!({
                "ok": status < 400,
                "op": "http",
                "status": status,
                "url": final_url,
                "contentType": ct,
                "bytes": bytes.len(),
                "viaProxy": Value::Null,
                "ms": t0.elapsed().as_millis() as u64,
                "output": budgeted.text,
                "truncated": budgeted.truncated,
                "fullLogPath": budgeted.full_log_path,
            })
        }
        Err(e) => json!({
            "ok": false,
            "op": "http",
            "url": url_for_err,
            "ms": t0.elapsed().as_millis() as u64,
            "error": e,
        }),
    }
}

/// Mirror of the JS `discoverLocalProxyUrl`: probe a short list of well-known
/// local proxy ports and return the first one that accepts a connection.
fn discover_local_proxy_url() -> Value {
    let mut candidates: Vec<u16> = Vec::new();
    if let Ok(cfg_path) = std::env::var("EMBER_PROXY_CONFIG") {
        if !cfg_path.trim().is_empty() {
            if let Ok(text) = fs::read_to_string(&cfg_path) {
                if let Ok(cfg) = serde_json::from_str::<Value>(&text) {
                    if let Some(Value::Array(arr)) = cfg.get("ports") {
                        for p in arr {
                            let fixed = p.get("fixed").and_then(|v| v.as_bool()).unwrap_or(false);
                            let port = p.get("listenPort").and_then(|v| v.as_u64()).unwrap_or(0);
                            if !fixed && port > 1024 {
                                candidates.push(port as u16);
                            }
                        }
                    }
                    if let Some(pu) = cfg.get("proxyUrl").and_then(|v| v.as_str()) {
                        if let Some(m) = pu.rsplit(':').next() {
                            if let Ok(n) = m.trim_matches('/').parse::<u16>() {
                                if n > 1024 {
                                    candidates.push(n);
                                }
                            }
                        }
                    }
                    if let Some(mp) = cfg.get("managedPort").and_then(|v| v.as_u64()) {
                        if mp > 1024 {
                            candidates.push(mp as u16);
                        }
                    }
                }
            }
        }
    }
    if let Ok(ep) = std::env::var("EMBER_PROXY") {
        if let Some(m) = ep.rsplit(':').next() {
            if let Ok(n) = m.trim_matches('/').parse::<u16>() {
                if n > 1024 {
                    candidates.push(n);
                }
            }
        }
    }
    for p in [7890u16, 7897, 10809] {
        candidates.push(p);
    }
    let mut seen = std::collections::HashSet::new();
    for port in candidates {
        if !seen.insert(port) {
            continue;
        }
        let addr = format!("127.0.0.1:{}", port);
        if let Ok(sa) = addr.parse() {
            if std::net::TcpStream::connect_timeout(&sa, Duration::from_millis(120)).is_ok() {
                return Value::String(format!("http://127.0.0.1:{}", port));
            }
        }
    }
    Value::Null
}

/// Node binary info — the Rust engine has no embedded node, so we look it up
/// on PATH and ask it for its version (matches the JS `env` op shape).
fn node_info() -> Value {
    let path = crate::pathutil::resolve_on_path(&["node"]);
    let version = {
        let mut cmd = std::process::Command::new("node");
        cmd.arg("--version");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        cmd.output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .unwrap_or_default()
    };
    match (path, version) {
        (Some(p), v) => json!({"path": p, "version": v}),
        (None, v) => json!({"path": Value::Null, "version": v}),
    }
}

pub fn native_env(req: &Value) -> Value {
    let t0 = Instant::now();
    let target_dir = cwd_default(req);
    let raw_path = std::env::var("PATH").unwrap_or_default();
    let mut seen = std::collections::HashSet::new();
    let mut path_entries: Vec<Value> = Vec::new();
    for part in std::env::split_paths(&raw_path) {
        let clean = part.to_string_lossy().trim().trim_matches('"').to_string();
        if clean.is_empty() {
            continue;
        }
        let k = crate::pathutil::normalize_bin_key(&clean);
        if seen.contains(&k) {
            continue;
        }
        seen.insert(k);
        path_entries.push(json!({
            "path": clean,
            "exists": Path::new(&clean).exists(),
        }));
    }

    let venvs = crate::pathutil::discover_venvs(&target_dir, 4);
    let (active_py, py_source, _k) = crate::pathutil::resolve_python_bin(&target_dir, "");
    let system_py = crate::pathutil::resolve_on_path(&["python", "python3"]);
    let mut proxy_env = Map::new();
    for k in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
    ] {
        if let Ok(v) = std::env::var(k) {
            proxy_env.insert(k.to_string(), Value::String(v));
        }
    }
    let (pwsh_path, is_pwsh7) = crate::pwsh::resolve_pwsh_binary();

    json!({
        "ok": true,
        "op": "env",
        "cwd": target_dir,
        "platform": if cfg!(windows) { "win32" } else { "linux" },
        "arch": if cfg!(target_pointer_width = "64") { "x64" } else { "ia32" },
        "binaries": {
            "pwsh": {"path": pwsh_path, "isPwsh7": is_pwsh7},
            "node": node_info(),
            "python": {
                "active": active_py,
                "source": py_source,
                "system": system_py,
            },
            "git": crate::pathutil::resolve_on_path(&["git"]),
            "uv": crate::pathutil::resolve_on_path(&["uv"]),
            "npm": crate::pathutil::resolve_on_path(&["npm"]),
            "pnpm": crate::pathutil::resolve_on_path(&["pnpm"]),
        },
        "venvs": venvs.iter().map(|(bin, dir, lvl)| json!({"path": bin, "venvDir": dir, "level": lvl})).collect::<Vec<_>>(),
        "proxy": {
            "env": Value::Object(proxy_env),
            "localProxy": discover_local_proxy_url(),
        },
        "pathTotal": path_entries.len(),
        "pathEntries": path_entries.iter().take(60).cloned().collect::<Vec<_>>(),
        "ms": t0.elapsed().as_millis() as u64,
    })
}

/// `git diff` mode of op=diff (no fileA/fileB given).
fn native_diff_git(req: &Value, dir: &str, t0: Instant) -> Value {
    let staged = b_arg(req, "staged", false);
    let git_ref = s_arg(req, "ref");
    let single = s_arg(req, "file");
    let want_stat = b_arg(req, "stat", true);

    let mut args: Vec<String> = vec!["diff".to_string()];
    if staged {
        args.push("--cached".to_string());
    }
    if want_stat && single.is_empty() {
        args.push("--stat".to_string());
    }
    if let Some(c) = req.get("contextLines").and_then(|v| v.as_u64()) {
        args.push(format!("-U{}", c));
    }
    if !git_ref.is_empty() {
        args.push(git_ref.clone());
    }
    if !single.is_empty() {
        args.push(single.clone());
    }

    let mut cmd = std::process::Command::new("git");
    cmd.args(&args).current_dir(dir);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let out = match cmd.output() {
        Ok(o) => o,
        Err(e) => {
            return json!({
                "ok": false, "op": "diff", "mode": "git", "dir": dir,
                "error": format!("git failed: {}", e),
            });
        }
    };
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    let exit_code = out.status.code().unwrap_or(1);

    // Parse the "--stat" summary: "2 files changed, 7 insertions(+), 1 deletion(-)"
    let mut files_changed = 0u64;
    let mut insertions = 0u64;
    let mut deletions = 0u64;
    for line in stdout.lines().rev().take(3) {
        if line.contains("changed") || line.contains("insertion") || line.contains("deletion") {
            for part in line.split(',') {
                let num: u64 = part
                    .trim()
                    .split_whitespace()
                    .next()
                    .and_then(|s| s.parse().ok())
                    .unwrap_or(0);
                if part.contains("file") {
                    files_changed = num;
                } else if part.contains("insertion") {
                    insertions = num;
                } else if part.contains("deletion") {
                    deletions = num;
                }
            }
        }
    }

    let mut v = json!({
        "ok": exit_code == 0,
        "op": "diff",
        "mode": "git",
        "dir": dir,
        "stat": want_stat,
        "staged": staged,
        "ref": if git_ref.is_empty() { Value::Null } else { Value::String(git_ref) },
        "exitCode": exit_code,
        "filesChanged": files_changed,
        "insertions": insertions,
        "deletions": deletions,
        "ms": t0.elapsed().as_millis() as u64,
        "output": stdout.trim_end().to_string(),
        "truncated": false,
    });
    if !stderr.trim().is_empty() {
        v["stderr"] = Value::String(stderr.trim_end().to_string());
    }
    v
}

pub fn native_diff(req: &Value) -> Value {
    let t0 = Instant::now();
    let a = {
        let x = s_arg(req, "fileA");
        if x.is_empty() { s_arg(req, "a") } else { x }
    };
    let b = {
        let x = s_arg(req, "fileB");
        if x.is_empty() { s_arg(req, "b") } else { x }
    };
    if a.is_empty() || b.is_empty() {
        // No file pair — fall back to `git diff` in `dir`, like the Node op.
        return native_diff_git(req, &cwd_default(req), t0);
    }
    let ta = match fs::read_to_string(&a) {
        Ok(t) => t,
        Err(e) => return json!({"ok": false, "op": "diff", "mode": "files", "fileA": a, "error": format!("Cannot read fileA: {}", e)}),
    };
    let tb = match fs::read_to_string(&b) {
        Ok(t) => t,
        Err(e) => return json!({"ok": false, "op": "diff", "mode": "files", "fileB": b, "error": format!("Cannot read fileB: {}", e)}),
    };
    let la: Vec<&str> = ta.split('\n').collect();
    let lb: Vec<&str> = tb.split('\n').collect();
    let mut additions = 0usize;
    let mut deletions = 0usize;
    let mut text = String::new();
    let max = la.len().max(lb.len());
    for i in 0..max {
        match (la.get(i), lb.get(i)) {
            (Some(x), Some(y)) if x == y => {}
            (Some(x), Some(y)) => {
                deletions += 1;
                additions += 1;
                text.push_str(&format!("- {}\n+ {}\n", x, y));
            }
            (Some(x), None) => {
                deletions += 1;
                text.push_str(&format!("- {}\n", x));
            }
            (None, Some(y)) => {
                additions += 1;
                text.push_str(&format!("+ {}\n", y));
            }
            _ => {}
        }
    }
    let identical = additions == 0 && deletions == 0;
    json!({
        "ok": true,
        "op": "diff",
        "mode": "files",
        "fileA": a,
        "fileB": b,
        "identical": identical,
        "additions": additions,
        "deletions": deletions,
        "hunks": if identical { 0 } else { 1 },
        "ms": t0.elapsed().as_millis() as u64,
        "output": text,
        "truncated": false,
    })
}

pub fn dispatch_op(op: &str, req: &Value) -> Option<Value> {
    match op {
        "find" => Some(native_find(req)),
        "grep" => Some(native_grep(req)),
        "ls" => Some(native_ls(req)),
        "tail" => Some(native_tail(req)),
        "proc" => Some(native_proc(req)),
        "ports" => Some(native_ports(req)),
        "json" => Some(native_json(req)),
        "env" => Some(native_env(req)),
        "diff" => Some(native_diff(req)),
        _ => None,
    }
}

pub async fn dispatch_batch(req: &Value) -> Value {
    let t0 = Instant::now();
    let tasks = req
        .get("tasks")
        .and_then(|x| x.as_array())
        .cloned()
        .unwrap_or_default();
    let mut results = Vec::new();
    for t in tasks {
        let op = t.get("op").and_then(|x| x.as_str()).unwrap_or("").to_lowercase();
        let r = if op == "http" {
            native_http(&t).await
        } else if !op.is_empty() {
            dispatch_op(&op, &t).unwrap_or_else(|| json!({"ok": false, "error": format!("unknown op: {}", op)}))
        } else {
            crate::engine::execute_fast_sync(&t)
        };
        results.push(r);
    }
    let all_ok = results
        .iter()
        .all(|r| r.get("ok").and_then(|v| v.as_bool()).unwrap_or(false));
    json!({
        "ok": all_ok,
        "op": "batch",
        "count": results.len(),
        "ms": t0.elapsed().as_millis() as u64,
        "results": results,
    })
}

