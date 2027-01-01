//! Path / binary resolution helpers (mirrors the Node `pathutil` behaviour).

use std::path::{Path, PathBuf};

/// Resolve a bare binary name against PATH, honouring PATHEXT on Windows.
pub fn resolve_on_path(names: &[&str]) -> Option<String> {
    let exts: Vec<String> = if cfg!(windows) {
        vec![
            ".exe".to_string(),
            ".cmd".to_string(),
            ".bat".to_string(),
            String::new(),
        ]
    } else {
        vec![String::new()]
    };
    let path = std::env::var("PATH").unwrap_or_default();
    let dirs: Vec<String> = std::env::split_paths(&path)
        .map(|d| d.to_string_lossy().trim().trim_matches('"').to_string())
        .filter(|d| !d.is_empty())
        .collect();
    let mut fallback_store_stub: Option<String> = None;

    for name in names {
        // absolute or relative path with a separator: test directly
        if name.contains('\\') || name.contains('/') {
            let p = Path::new(name);
            if p.is_file() {
                return Some(p.to_string_lossy().to_string());
            }
            continue;
        }
        let has_ext = Path::new(name).extension().is_some();
        let cand_exts: Vec<String> = if has_ext {
            vec![String::new()]
        } else {
            exts.clone()
        };
        for dir in &dirs {
            for ext in &cand_exts {
                let cand = Path::new(dir).join(format!("{}{}", name, ext));
                if cand.is_file() {
                    let full = cand.to_string_lossy().to_string();
                    if cfg!(windows) && full.to_lowercase().contains("\\microsoft\\windowsapps\\") {
                        if fallback_store_stub.is_none() {
                            fallback_store_stub = Some(full);
                        }
                        continue;
                    }
                    return Some(full);
                }
            }
        }
    }
    fallback_store_stub
}

pub fn normalize_bin_key(p: &str) -> String {
    let s = p.replace('\\', "/").to_ascii_lowercase();
    s
}

/// Resolve a user-supplied path against `cwd` when it is not absolute.
pub fn resolve(arg: &str, cwd: &str) -> PathBuf {
    let p = Path::new(arg);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        Path::new(cwd).join(p)
    }
}

pub fn discover_venvs(start_dir: &str, max_levels: usize) -> Vec<(String, String, usize)> {
    let mut found = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut cur = PathBuf::from(start_dir);
    if cur.as_os_str().is_empty() {
        return found;
    }
    let candidates: &[(&str, &[&str])] = if cfg!(windows) {
        &[
            (".venv", &["Scripts", "python.exe"]),
            ("venv", &["Scripts", "python.exe"]),
        ]
    } else {
        &[(".venv", &["bin", "python"]), ("venv", &["bin", "python"])]
    };
    for level in 0..=max_levels {
        for (venv_name, sub) in candidates {
            let venv_dir = cur.join(venv_name);
            let mut py = venv_dir.clone();
            for s in *sub {
                py.push(s);
            }
            let key = normalize_bin_key(&py.to_string_lossy());
            if seen.contains(&key) {
                continue;
            }
            if py.is_file() {
                seen.insert(key);
                found.push((
                    py.to_string_lossy().to_string(),
                    venv_dir.to_string_lossy().to_string(),
                    level,
                ));
            }
        }
        match cur.parent() {
            Some(p) if p != cur => cur = p.to_path_buf(),
            _ => break,
        }
    }
    found
}

pub fn resolve_python_bin(cwd: &str, explicit: &str) -> (String, String, String) {
    let explicit = explicit.trim();
    if !explicit.is_empty() {
        let resolved = if explicit.contains('\\') || explicit.contains('/') || explicit.ends_with(".exe")
        {
            let p = Path::new(explicit);
            if p.is_absolute() {
                explicit.to_string()
            } else {
                Path::new(cwd).join(p).to_string_lossy().to_string()
            }
        } else {
            resolve_on_path(&[explicit]).unwrap_or_else(|| explicit.to_string())
        };
        let key = normalize_bin_key(&resolved);
        return (resolved, "explicit".to_string(), key);
    }
    let venvs = discover_venvs(cwd, 4);
    if let Some((bin, _dir, _lvl)) = venvs.first() {
        return (
            bin.clone(),
            "venv".to_string(),
            normalize_bin_key(bin),
        );
    }
    if let Some(sys) = resolve_on_path(&["python", "python3"]) {
        return (sys.clone(), "system".to_string(), normalize_bin_key(&sys));
    }
    ("python".to_string(), "fallback".to_string(), "python".to_string())
}

