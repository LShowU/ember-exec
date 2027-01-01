//! In-process POSIX builtins (fastsh-style).
//!
//! A simple command whose head is one of [`BUILTIN_NAMES`] runs right here with
//! no shell round trip at all. Compound syntax (pipes, redirects, variables) is
//! rejected by `is_simple_command` so a `lang: sh` caller never silently gets
//! PowerShell semantics.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
/// Map an `io::Error` to the English message Node produces, so the stderr text
/// matches the JS engine regardless of the host locale.
fn io_err(e: &std::io::Error) -> String {
    use std::io::ErrorKind::*;
    match e.kind() {
        NotFound => "No such file or directory".to_string(),
        PermissionDenied => "Permission denied".to_string(),
        AlreadyExists => "File exists".to_string(),
        InvalidInput => "Invalid argument".to_string(),
        _ => {
            // Strip the localized suffix Windows appends: "(os error N)".
            let s = e.to_string();
            match s.find(" (os error ") {
                Some(idx) => s[..idx].to_string(),
                None => s,
            }
        }
    }
}
use std::time::{SystemTime, UNIX_EPOCH};

pub const DEFAULT_OUTPUT_LIMIT: usize = 512 * 1024;

pub const BUILTIN_NAMES: &[&str] = &[
    "echo", "pwd", "true", "false", "cat", "head", "tail", "wc", "ls", "mkdir", "rm", "cp", "mv",
    "touch", "basename", "dirname", "hostname", "whoami", "date", "sleep", "seq", "grep", "sort",
    "uniq", "cut", "tr", "nl", "rev", "realpath", "stat", "du", "which", "test", "[",
];

pub struct Out {
    limit: usize,
    buf: String,
    pub truncated: bool,
}

impl Out {
    pub fn new(limit: usize) -> Self {
        Self {
            limit,
            buf: String::new(),
            truncated: false,
        }
    }
    pub fn push(&mut self, s: &str) {
        if self.truncated || s.is_empty() {
            return;
        }
        if self.buf.len() + s.len() > self.limit {
            let remain = self.limit.saturating_sub(self.buf.len());
            let mut end = remain.min(s.len());
            while end > 0 && !s.is_char_boundary(end) {
                end -= 1;
            }
            self.buf.push_str(&s[..end]);
            self.truncated = true;
            return;
        }
        self.buf.push_str(s);
    }
    pub fn push_line(&mut self, s: &str) {
        self.push(s);
        self.push("\n");
    }
    pub fn text(&self) -> &str {
        &self.buf
    }
}

pub struct Ctx {
    pub cwd: String,
    pub out: Out,
    pub err: Vec<String>,
    pub code: i32,
}

impl Ctx {
    fn fail(&mut self, msg: &str) {
        self.err.push(format!("{}\n", msg.trim_end_matches('\n')));
        if self.code == 0 {
            self.code = 1;
        }
    }
}

pub struct BuiltinResult {
    pub ok: bool,
    pub exit_code: i32,
    pub output: String,
    pub stderr: String,
    pub truncated: bool,
    pub command: String,
    pub argv: Vec<String>,
}

fn is_meta(c: char) -> bool {
    matches!(c, '|' | '&' | ';' | '>' | '<' | '(' | ')' | '`' | '$' | '\n' | '\r')
}

pub fn tokenize(cmd: &str) -> Option<Vec<String>> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut any = false;
    for ch in cmd.chars() {
        if let Some(q) = quote {
            if ch == q {
                quote = None;
                continue;
            }
            cur.push(ch);
            any = true;
            continue;
        }
        if ch == '\'' || ch == '"' {
            quote = Some(ch);
            any = true;
            continue;
        }
        if is_meta(ch) {
            return None;
        }
        if ch == ' ' || ch == '\t' {
            if any {
                out.push(cur.clone());
                cur.clear();
                any = false;
            }
            continue;
        }
        cur.push(ch);
        any = true;
    }
    if quote.is_some() {
        return None;
    }
    if any {
        out.push(cur);
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

pub fn builtin_head(cmd: &str) -> Option<String> {
    let argv = tokenize(cmd)?;
    let head = argv.first()?.to_ascii_lowercase();
    if BUILTIN_NAMES.contains(&head.as_str()) {
        Some(head)
    } else {
        None
    }
}

pub fn is_simple_command(cmd: &str) -> bool {
    tokenize(cmd).is_some()
}

fn resolve(arg: &str, cwd: &str) -> PathBuf {
    let p = Path::new(arg);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        Path::new(cwd).join(p)
    }
}

fn read_text(path: &Path) -> std::io::Result<String> {
    fs::read_to_string(path)
}

fn parse_num(s: &str) -> Option<usize> {
    s.parse().ok()
}

/// Flags of the form `-n` / `--name`.
fn flag_value(argv: &[String], short: char) -> Option<String> {
    let mut i = 0;
    while i < argv.len() {
        let a = &argv[i];
        if a == &format!("-{}", short) {
            return argv.get(i + 1).cloned();
        }
        i += 1;
    }
    None
}

fn has_flag(argv: &[String], short: char) -> bool {
    argv.iter().any(|a| a == &format!("-{}", short))
}

fn positional(argv: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < argv.len() {
        let a = &argv[i];
        if a.starts_with('-') && a.len() > 1 {
            // skip option and its value if it's a known value-taking flag
            let short = a.chars().nth(1).unwrap_or(' ');
            if matches!(short, 'n' | 'c' | 'd' | 'f' | 's' | 'm' | 'l' | 'k' | 't' | 'o') {
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }
        out.push(a.clone());
        i += 1;
    }
    out
}

pub fn run_builtin(cmd: &str, cwd: &str, max_chars: usize) -> Option<BuiltinResult> {
    let argv = tokenize(cmd)?;
    let head = argv[0].to_ascii_lowercase();
    if !BUILTIN_NAMES.contains(&head.as_str()) {
        return None;
    }
    let mut ctx = Ctx {
        cwd: cwd.to_string(),
        out: Out::new(DEFAULT_OUTPUT_LIMIT),
        err: Vec::new(),
        code: 0,
    };
    let args: Vec<String> = argv[1..].to_vec();
    dispatch(&head, &args, &mut ctx);
    let _ = max_chars;
    Some(BuiltinResult {
        ok: ctx.code == 0,
        exit_code: ctx.code,
        output: ctx.out.text().to_string(),
        stderr: ctx.err.join(""),
        truncated: ctx.out.truncated,
        command: cmd.to_string(),
        argv,
    })
}

fn dispatch(name: &str, args: &[String], ctx: &mut Ctx) {
    match name {
        "echo" => {
            let mut no_nl = false;
            let mut parts: Vec<String> = Vec::new();
            for a in args {
                if a == "-n" && parts.is_empty() {
                    no_nl = true;
                    continue;
                }
                parts.push(a.clone());
            }
            let line = parts.join(" ");
            if no_nl {
                ctx.out.push(&line);
            } else {
                ctx.out.push_line(&line);
            }
        }
        "pwd" => {
            let c = ctx.cwd.clone();
            ctx.out.push_line(&c);
        }
        "true" => {}
        "false" => ctx.code = 1,
        "cat" => cmd_cat(args, ctx),
        "head" => cmd_head(args, ctx),
        "tail" => cmd_tail(args, ctx),
        "wc" => cmd_wc(args, ctx),
        "ls" => cmd_ls(args, ctx),
        "mkdir" => cmd_mkdir(args, ctx),
        "rm" => cmd_rm(args, ctx),
        "cp" => cmd_cp(args, ctx),
        "mv" => cmd_mv(args, ctx),
        "touch" => cmd_touch(args, ctx),
        "basename" => {
            let pos = positional(args);
            if let Some(p) = pos.first() {
                let b = Path::new(p).file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                ctx.out.push_line(&b);
            }
        }
        "dirname" => {
            let pos = positional(args);
            if let Some(p) = pos.first() {
                let d = Path::new(p).parent().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                ctx.out.push_line(&d);
            }
        }
        "hostname" => {
            let h = std::env::var("COMPUTERNAME")
                .or_else(|_| std::env::var("HOSTNAME"))
                .unwrap_or_else(|_| "localhost".to_string());
            ctx.out.push_line(&h);
        }
        "whoami" => {
            let u = std::env::var("USERNAME")
                .or_else(|_| std::env::var("USER"))
                .unwrap_or_else(|_| "unknown".to_string());
            ctx.out.push_line(&u);
        }
        "date" => cmd_date(args, ctx),
        "sleep" => {
            if let Some(v) = positional(args).first() {
                if let Ok(secs) = v.parse::<f64>() {
                    std::thread::sleep(std::time::Duration::from_secs_f64(secs.max(0.0)));
                }
            }
        }
        "seq" => cmd_seq(args, ctx),
        "grep" => cmd_grep(args, ctx),
        "sort" => cmd_sort(args, ctx),
        "uniq" => cmd_uniq(args, ctx),
        "cut" => cmd_cut(args, ctx),
        "tr" => cmd_tr(args, ctx),
        "nl" => cmd_nl(args, ctx),
        "rev" => cmd_rev(args, ctx),
        "realpath" => cmd_realpath(args, ctx),
        "stat" => cmd_stat(args, ctx),
        "du" => cmd_du(args, ctx),
        "which" => cmd_which(args, ctx),
        "test" | "[" => cmd_test(args, ctx),
        _ => {}
    }
}

fn cmd_cat(args: &[String], ctx: &mut Ctx) {
    let pos = positional(args);
    let files: Vec<String> = if pos.is_empty() {
        Vec::new()
    } else {
        pos
    };
    if files.is_empty() {
        ctx.fail("cat: missing file operand");
        return;
    }
    for f in files {
        let p = resolve(&f, &ctx.cwd);
        match read_text(&p) {
            Ok(t) => ctx.out.push(&t),
            Err(e) => ctx.fail(&format!("cat: {}: {}", f, io_err(&e))),
        }
    }
}

fn cmd_head(args: &[String], ctx: &mut Ctx) {
    let n = flag_value(args, 'n')
        .and_then(|v| parse_num(&v))
        .unwrap_or(10);
    let pos = positional(args);
    let Some(f) = pos.first() else {
        ctx.fail("head: missing file operand");
        return;
    };
    let p = resolve(f, &ctx.cwd);
    match read_text(&p) {
        Ok(t) => {
            for line in t.lines().take(n) {
                ctx.out.push_line(line);
            }
        }
        Err(e) => ctx.fail(&format!("head: {}: {}", f, io_err(&e))),
    }
}

fn cmd_tail(args: &[String], ctx: &mut Ctx) {
    let n = flag_value(args, 'n')
        .and_then(|v| parse_num(&v))
        .unwrap_or(10);
    let pos = positional(args);
    let Some(f) = pos.first() else {
        ctx.fail("tail: missing file operand");
        return;
    };
    let p = resolve(f, &ctx.cwd);
    match read_text(&p) {
        Ok(t) => {
            let lines: Vec<&str> = t.lines().collect();
            let start = lines.len().saturating_sub(n);
            for line in &lines[start..] {
                ctx.out.push_line(line);
            }
        }
        Err(e) => ctx.fail(&format!("tail: {}: {}", f, io_err(&e))),
    }
}

fn cmd_wc(args: &[String], ctx: &mut Ctx) {
    let pos = positional(args);
    let Some(f) = pos.first() else {
        ctx.fail("wc: missing file operand");
        return;
    };
    let p = resolve(f, &ctx.cwd);
    match read_text(&p) {
        Ok(t) => {
            let lines = t.lines().count();
            let words = t.split_whitespace().count();
            let bytes = t.len();
            ctx.out.push_line(&format!("{} {} {}", lines, words, bytes));
        }
        Err(e) => ctx.fail(&format!("wc: {}: {}", f, io_err(&e))),
    }
}

fn cmd_ls(args: &[String], ctx: &mut Ctx) {
    let long = has_flag(args, 'l');
    let all = has_flag(args, 'a');
    let pos = positional(args);
    let dir = pos.first().cloned().unwrap_or_else(|| ctx.cwd.clone());
    let p = resolve(&dir, &ctx.cwd);
    let rd = match fs::read_dir(&p) {
        Ok(r) => r,
        Err(e) => {
            ctx.fail(&format!("ls: {}: {}", dir, io_err(&e)));
            return;
        }
    };
    let mut names: Vec<String> = Vec::new();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !all && name.starts_with('.') {
            continue;
        }
        names.push(name);
    }
    names.sort();
    for name in names {
        if long {
            let full = p.join(&name);
            let meta = fs::metadata(&full);
            let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
            let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
            ctx.out.push_line(&format!(
                "{:>10} {}{}",
                size,
                name,
                if is_dir { "/" } else { "" }
            ));
        } else {
            ctx.out.push_line(&name);
        }
    }
}

fn cmd_mkdir(args: &[String], ctx: &mut Ctx) {
    let parents = has_flag(args, 'p');
    for f in positional(args) {
        let p = resolve(&f, &ctx.cwd);
        let r = if parents {
            fs::create_dir_all(&p)
        } else {
            fs::create_dir(&p)
        };
        if let Err(e) = r {
            ctx.fail(&format!("mkdir: {}: {}", f, io_err(&e)));
        }
    }
}

fn cmd_rm(args: &[String], ctx: &mut Ctx) {
    let recursive = has_flag(args, 'r') || has_flag(args, 'R');
    let force = has_flag(args, 'f');
    for f in positional(args) {
        let p = resolve(&f, &ctx.cwd);
        let meta = fs::metadata(&p);
        match meta {
            Ok(m) if m.is_dir() => {
                if !recursive {
                    ctx.fail(&format!("rm: {}: is a directory", f));
                    continue;
                }
                if let Err(e) = fs::remove_dir_all(&p) {
                    ctx.fail(&format!("rm: {}: {}", f, io_err(&e)));
                }
            }
            Ok(_) => {
                if let Err(e) = fs::remove_file(&p) {
                    ctx.fail(&format!("rm: {}: {}", f, io_err(&e)));
                }
            }
            Err(e) => {
                if !force {
                    ctx.fail(&format!("rm: {}: {}", f, io_err(&e)));
                }
            }
        }
    }
}

fn cmd_cp(args: &[String], ctx: &mut Ctx) {
    let pos = positional(args);
    if pos.len() < 2 {
        ctx.fail("cp: missing operand");
        return;
    }
    let src = resolve(&pos[0], &ctx.cwd);
    let dst = resolve(&pos[1], &ctx.cwd);
    if let Err(e) = fs::copy(&src, &dst) {
        ctx.fail(&format!("cp: {} -> {}: {}", pos[0], pos[1], io_err(&e)));
    }
}

fn cmd_mv(args: &[String], ctx: &mut Ctx) {
    let pos = positional(args);
    if pos.len() < 2 {
        ctx.fail("mv: missing operand");
        return;
    }
    let src = resolve(&pos[0], &ctx.cwd);
    let dst = resolve(&pos[1], &ctx.cwd);
    if let Err(e) = fs::rename(&src, &dst) {
        ctx.fail(&format!("mv: {} -> {}: {}", pos[0], pos[1], io_err(&e)));
    }
}

fn cmd_touch(args: &[String], ctx: &mut Ctx) {
    for f in positional(args) {
        let p = resolve(&f, &ctx.cwd);
        if p.exists() {
            // touch: rewrite nothing, just ensure it exists
            if let Ok(mut fh) = fs::OpenOptions::new().append(true).open(&p) {
                let _ = fh.write_all(b"");
            }
        } else if let Err(e) = fs::File::create(&p) {
            ctx.fail(&format!("touch: {}: {}", f, io_err(&e)));
        }
    }
}

fn cmd_date(args: &[String], ctx: &mut Ctx) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if has_flag(args, 'u') {
        ctx.out.push_line(&format!("{}", now));
    } else {
        ctx.out.push_line(&format!("{}", now));
    }
}

fn cmd_seq(args: &[String], ctx: &mut Ctx) {
    let pos = positional(args);
    let (start, end) = match pos.len() {
        1 => (1i64, pos[0].parse::<i64>().unwrap_or(1)),
        2 => (
            pos[0].parse::<i64>().unwrap_or(1),
            pos[1].parse::<i64>().unwrap_or(1),
        ),
        _ => {
            ctx.fail("seq: need 1 or 2 operands");
            return;
        }
    };
    for i in start..=end {
        ctx.out.push_line(&i.to_string());
    }
}

fn cmd_grep(args: &[String], ctx: &mut Ctx) {
    let ignore_case = has_flag(args, 'i');
    let invert = has_flag(args, 'v');
    let count_only = has_flag(args, 'c');
    let pos = positional(args);
    if pos.len() < 2 {
        ctx.fail("grep: need PATTERN and FILE");
        return;
    }
    let pattern = &pos[0];
    let file = &pos[1];
    let p = resolve(file, &ctx.cwd);
    let text = match read_text(&p) {
        Ok(t) => t,
        Err(e) => {
            ctx.fail(&format!("grep: {}: {}", file, io_err(&e)));
            return;
        }
    };
    let pat_cmp = if ignore_case {
        pattern.to_lowercase()
    } else {
        pattern.clone()
    };
    let mut count = 0usize;
    for line in text.lines() {
        let hay = if ignore_case {
            line.to_lowercase()
        } else {
            line.to_string()
        };
        let matched = hay.contains(&pat_cmp);
        if matched != invert {
            count += 1;
            if !count_only {
                ctx.out.push_line(line);
            }
        }
    }
    if count_only {
        ctx.out.push_line(&count.to_string());
    }
    if count == 0 {
        ctx.code = 1;
    }
}

fn cmd_sort(args: &[String], ctx: &mut Ctx) {
    let reverse = has_flag(args, 'r');
    let numeric = has_flag(args, 'n');
    let pos = positional(args);
    let Some(f) = pos.first() else {
        ctx.fail("sort: missing file operand");
        return;
    };
    let p = resolve(f, &ctx.cwd);
    let text = match read_text(&p) {
        Ok(t) => t,
        Err(e) => {
            ctx.fail(&format!("sort: {}: {}", f, io_err(&e)));
            return;
        }
    };
    let mut lines: Vec<&str> = text.lines().collect();
    if numeric {
        lines.sort_by(|a, b| {
            let na = a.trim().parse::<f64>().unwrap_or(0.0);
            let nb = b.trim().parse::<f64>().unwrap_or(0.0);
            na.partial_cmp(&nb).unwrap_or(std::cmp::Ordering::Equal)
        });
    } else {
        lines.sort();
    }
    if reverse {
        lines.reverse();
    }
    for l in lines {
        ctx.out.push_line(l);
    }
}

fn cmd_uniq(args: &[String], ctx: &mut Ctx) {
    let count = has_flag(args, 'c');
    let pos = positional(args);
    let Some(f) = pos.first() else {
        ctx.fail("uniq: missing file operand");
        return;
    };
    let p = resolve(f, &ctx.cwd);
    let text = match read_text(&p) {
        Ok(t) => t,
        Err(e) => {
            ctx.fail(&format!("uniq: {}: {}", f, io_err(&e)));
            return;
        }
    };
    let mut prev: Option<String> = None;
    let mut n = 0usize;
    for line in text.lines() {
        match &prev {
            Some(p2) if p2 == line => n += 1,
            _ => {
                if let Some(p2) = prev.take() {
                    if count {
                        ctx.out.push_line(&format!("{} {}", n, p2));
                    } else {
                        ctx.out.push_line(&p2);
                    }
                }
                prev = Some(line.to_string());
                n = 1;
            }
        }
    }
    if let Some(p2) = prev {
        if count {
            ctx.out.push_line(&format!("{} {}", n, p2));
        } else {
            ctx.out.push_line(&p2);
        }
    }
}

fn cmd_cut(args: &[String], ctx: &mut Ctx) {
    let delim = flag_value(args, 'd').unwrap_or_else(|| "\t".to_string());
    let fields = flag_value(args, 'f')
        .and_then(|v| v.split(',').next().and_then(|x| x.parse::<usize>().ok()))
        .unwrap_or(1);
    let pos = positional(args);
    let Some(f) = pos.first() else {
        ctx.fail("cut: missing file operand");
        return;
    };
    let p = resolve(f, &ctx.cwd);
    let text = match read_text(&p) {
        Ok(t) => t,
        Err(e) => {
            ctx.fail(&format!("cut: {}: {}", f, io_err(&e)));
            return;
        }
    };
    for line in text.lines() {
        let parts: Vec<&str> = line.split(&delim).collect();
        if let Some(v) = parts.get(fields.saturating_sub(1)) {
            ctx.out.push_line(v);
        }
    }
}

fn cmd_tr(args: &[String], ctx: &mut Ctx) {
    let pos = positional(args);
    if pos.len() < 2 {
        ctx.fail("tr: need SET1 and SET2");
        return;
    }
    let from: Vec<char> = pos[0].chars().collect();
    let to: Vec<char> = pos[1].chars().collect();
    let Some(f) = pos.get(2) else {
        ctx.fail("tr: missing file operand");
        return;
    };
    let p = resolve(f, &ctx.cwd);
    let text = match read_text(&p) {
        Ok(t) => t,
        Err(e) => {
            ctx.fail(&format!("tr: {}: {}", f, io_err(&e)));
            return;
        }
    };
    let mut out = String::new();
    for ch in text.chars() {
        match from.iter().position(|c| *c == ch) {
            Some(i) if i < to.len() => out.push(to[i]),
            _ => out.push(ch),
        }
    }
    ctx.out.push(&out);
}

fn cmd_nl(args: &[String], ctx: &mut Ctx) {
    let pos = positional(args);
    let Some(f) = pos.first() else {
        ctx.fail("nl: missing file operand");
        return;
    };
    let p = resolve(f, &ctx.cwd);
    match read_text(&p) {
        Ok(t) => {
            for (i, line) in t.lines().enumerate() {
                ctx.out.push_line(&format!("{:>6}\t{}", i + 1, line));
            }
        }
        Err(e) => ctx.fail(&format!("nl: {}: {}", f, io_err(&e))),
    }
}

fn cmd_rev(args: &[String], ctx: &mut Ctx) {
    let pos = positional(args);
    let Some(f) = pos.first() else {
        ctx.fail("rev: missing file operand");
        return;
    };
    let p = resolve(f, &ctx.cwd);
    match read_text(&p) {
        Ok(t) => {
            for line in t.lines() {
                let r: String = line.chars().rev().collect();
                ctx.out.push_line(&r);
            }
        }
        Err(e) => ctx.fail(&format!("rev: {}: {}", f, io_err(&e))),
    }
}

fn cmd_realpath(args: &[String], ctx: &mut Ctx) {
    let pos = positional(args);
    let Some(f) = pos.first() else {
        ctx.fail("realpath: missing operand");
        return;
    };
    let p = resolve(f, &ctx.cwd);
    match fs::canonicalize(&p) {
        Ok(c) => ctx.out.push_line(&c.to_string_lossy()),
        Err(e) => ctx.fail(&format!("realpath: {}: {}", f, io_err(&e))),
    }
}

fn cmd_stat(args: &[String], ctx: &mut Ctx) {
    let pos = positional(args);
    let Some(f) = pos.first() else {
        ctx.fail("stat: missing operand");
        return;
    };
    let p = resolve(f, &ctx.cwd);
    match fs::metadata(&p) {
        Ok(m) => {
            let kind = if m.is_dir() { "directory" } else { "file" };
            ctx.out.push_line(&format!("{} {}", f, kind));
            ctx.out.push_line(&format!("size: {}", m.len()));
        }
        Err(e) => ctx.fail(&format!("stat: {}: {}", f, io_err(&e))),
    }
}

fn cmd_du(args: &[String], ctx: &mut Ctx) {
    let pos = positional(args);
    let dir = pos.first().cloned().unwrap_or_else(|| ctx.cwd.clone());
    let p = resolve(&dir, &ctx.cwd);
    let mut total: u64 = 0;
    fn walk(p: &Path, total: &mut u64) {
        let Ok(rd) = fs::read_dir(p) else { return };
        for e in rd.flatten() {
            let path = e.path();
            if let Ok(m) = e.metadata() {
                if m.is_dir() {
                    walk(&path, total);
                } else {
                    *total += m.len();
                }
            }
        }
    }
    walk(&p, &mut total);
    ctx.out.push_line(&format!("{} {}", total, dir));
}

fn cmd_which(args: &[String], ctx: &mut Ctx) {
    for f in positional(args) {
        match crate::pathutil::resolve_on_path(&[f.as_str()]) {
            Some(p) => ctx.out.push_line(&p),
            None => ctx.code = 1,
        }
    }
}

fn cmd_test(args: &[String], ctx: &mut Ctx) {
    let args: Vec<String> = args
        .iter()
        .filter(|a| a.as_str() != "]" && a.as_str() != "[")
        .cloned()
        .collect();
    let ok = match args.len() {
        1 => !args[0].is_empty(),
        2 => {
            let (op, val) = (args[0].as_str(), &args[1]);
            let p = resolve(val, &ctx.cwd);
            match op {
                "-e" => p.exists(),
                "-f" => p.is_file(),
                "-d" => p.is_dir(),
                "-s" => fs::metadata(&p).map(|m| m.len() > 0).unwrap_or(false),
                "-n" => !val.is_empty(),
                "-z" => val.is_empty(),
                _ => false,
            }
        }
        3 => {
            let (a, op, b) = (args[0].clone(), args[1].as_str(), args[2].clone());
            match op {
                "=" | "==" => a == b,
                "!=" => a != b,
                "-eq" => a.parse::<i64>().ok() == b.parse::<i64>().ok(),
                "-ne" => a.parse::<i64>().ok() != b.parse::<i64>().ok(),
                "-lt" => a.parse::<i64>().unwrap_or(0) < b.parse::<i64>().unwrap_or(0),
                "-gt" => a.parse::<i64>().unwrap_or(0) > b.parse::<i64>().unwrap_or(0),
                _ => false,
            }
        }
        _ => false,
    };
    if !ok {
        ctx.code = 1;
    }
}

