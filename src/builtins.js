/**
 * builtins.js — in-process POSIX-subset builtins (zero child processes).
 *
 * Modelled on fastsh: commands an agent runs constantly (echo / pwd / cat / ls /
 * wc / head / tail / grep / sort / mkdir / rm / cp / mv / touch ...) are executed
 * right here instead of being shipped to a shell. That removes the entire
 * PowerShell round trip — the difference between ~7 ms and ~0.5 ms.
 *
 * Safety: this module only ever runs a command it can fully parse itself. The
 * moment it sees a shell metacharacter (pipe, redirect, `;`, `$`, backtick,
 * `&`, parens) or an unknown command it returns `null` and the caller falls
 * back to the warm shell pool. Quoting is honoured, globs are expanded in JS.
 *
 * Semantics are POSIX (not PowerShell). Use it with `lang: "sh"`.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const META_CHARS = new Set(['|', '&', ';', '>', '<', '(', ')', '`', '$', '\n', '\r'])
// Lookup table for the tokenizer's fast path: any of these characters in a
// command means the simple "split on whitespace" interpretation is wrong.
const SPECIAL_CODE = new Uint8Array(128)
// NOTE: backslash is deliberately NOT in this set. This engine targets Windows,
// where `ls C:\Users` must keep its backslashes; POSIX `\ ` escaping would turn
// it into `C:Users`. Quotes still group arguments that contain spaces.
for (const ch of `"'|&;><()\`$\n\r`) SPECIAL_CODE[ch.charCodeAt(0)] = 1
const DEFAULT_OUTPUT_LIMIT = 512 * 1024

/** Characters that make a command unsafe to interpret outside a real shell. */
export const SHELL_METACHARACTERS = [...META_CHARS]

/**
 * Split a command line into argv, honouring single/double quotes and
 * backslash escapes. Returns `null` when the line contains anything that
 * needs a real shell (metacharacter, unterminated quote).
 */
export function tokenize(cmd) {
  const src = typeof cmd === 'string' ? cmd : String(cmd ?? '')
  // Fast path: no quotes, no escapes, no metacharacters — just split on
  // whitespace. `echo job-1`, `cat a.txt`, `pwd` and friends all take it.
  let simple = true
  for (let i = 0; i < src.length; i++) {
    const c = src.charCodeAt(i)
    if (c < 128 && SPECIAL_CODE[c]) { simple = false; break }
  }
  if (simple) {
    const out = []
    let start = -1
    for (let i = 0; i < src.length; i++) {
      const c = src.charCodeAt(i)
      if (c === 32 || c === 9) {
        if (start >= 0) { out.push(src.slice(start, i)); start = -1 }
      } else if (start < 0) start = i
    }
    if (start >= 0) out.push(src.slice(start))
    return out.length ? out : null
  }

  const out = []
  let cur = ''
  let quote = null
  let any = false
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (quote) {
      if (ch === quote) { quote = null; continue }
      // Backslash is a literal inside quotes too: Windows paths (`"C:\a b"`)
      // must survive untouched.
      cur += ch
      any = true
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; any = true; continue }
    if (META_CHARS.has(ch)) return null
    if (ch === ' ' || ch === '\t') {
      if (any) { out.push(cur); cur = ''; any = false }
      continue
    }
    cur += ch
    any = true
  }
  if (quote) return null
  if (any) out.push(cur)
  return out.length ? out : null
}

function globToRegex(pattern) {
  let re = ''
  for (const ch of pattern) {
    if (ch === '*') re += '[^\\\\/]*'
    else if (ch === '?') re += '[^\\\\/]'
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp('^' + re + '$')
}

/** Expand `*` / `?` against the filesystem. Returns the literal when nothing matches. */
export function expandGlob(arg, cwd) {
  if (!/[*?]/.test(arg)) return [arg]
  const abs = path.isAbsolute(arg) ? arg : path.join(cwd, arg)
  const parsed = path.parse(abs)
  const segs = abs.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean)
  let current = [parsed.root]
  for (const seg of segs) {
    if (!/[*?]/.test(seg)) {
      current = current.map((d) => path.join(d, seg)).filter((p) => fs.existsSync(p))
      continue
    }
    const rx = globToRegex(seg)
    const next = []
    for (const d of current) {
      let entries = []
      try { entries = fs.readdirSync(d) } catch { continue }
      for (const e of entries) if (rx.test(e)) next.push(path.join(d, e))
    }
    current = next
  }
  return current.length ? current : [arg]
}

class Out {
  constructor(limit = DEFAULT_OUTPUT_LIMIT) {
    this.limit = limit
    this.parts = []
    this.size = 0
    this.truncated = false
  }
  push(s) {
    if (this.truncated || !s) return
    if (this.size + s.length > this.limit) {
      this.parts.push(s.slice(0, Math.max(0, this.limit - this.size)))
      this.truncated = true
      this.size = this.limit
      return
    }
    this.parts.push(s)
    this.size += s.length
  }
  text() { return this.parts.join('') }
}

const resolve = (p, cwd) => (path.isAbsolute(p) ? p : path.join(cwd, p))

// ---- file content cache -----------------------------------------------------
// fastsh-style workspace cache: repeated `cat`/`wc`/`grep`/`head`/`tail` on the
// same file should not hit the disk again. Every hit is validated against
// (mtimeMs, size), so a changed file is always re-read.
const CACHE_LIMIT_BYTES = 64 * 1024 * 1024
const fileCache = new Map() // absPath -> { mtimeMs, size, text }
let cacheBytes = 0

function cacheEvict() {
  while (cacheBytes > CACHE_LIMIT_BYTES && fileCache.size > 1) {
    const oldest = fileCache.keys().next().value
    const entry = fileCache.get(oldest)
    if (entry) cacheBytes -= entry.text.length
    fileCache.delete(oldest)
  }
}

/** Read a file as UTF-8, reusing a cached copy when (mtime, size) is unchanged. */
function readTextCached(absPath) {
  const stat = fs.statSync(absPath)
  const hit = fileCache.get(absPath)
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    fileCache.delete(absPath)
    fileCache.set(absPath, hit)
    return hit.text
  }
  const text = fs.readFileSync(absPath, 'utf8')
  if (hit) cacheBytes -= hit.text.length
  fileCache.set(absPath, { mtimeMs: stat.mtimeMs, size: stat.size, text })
  cacheBytes += text.length
  cacheEvict()
  return text
}

/** Count lines without allocating an array of every line. */
function countLines(text) {
  if (!text) return 0
  let n = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) n++
  }
  if (text.charCodeAt(text.length - 1) !== 10) n++
  return n
}

/**
 * Strip trailing whitespace with a plain char scan.
 *
 * `String.replace(/\s+$/, '')` has to run a regex engine for every result —
 * measurably slower than walking backwards when called once per task in a
 * 1000-task batch.
 */
function trimEndFast(text) {
  if (!text) return ''
  let end = text.length
  while (end > 0) {
    const c = text.charCodeAt(end - 1)
    if (c === 32 || c === 9 || c === 10 || c === 13) end--
    else break
  }
  return end === text.length ? text : text.slice(0, end)
}

function fail(ctx, msg) {
  ctx.err.push(msg.endsWith('\n') ? msg : msg + '\n')
  return 1
}

function readFileOrFail(ctx, arg) {
  const p = resolve(arg, ctx.cwd)
  try {
    return readTextCached(p)
  } catch (err) {
    fail(ctx, `cat: ${arg}: ${err.code === 'ENOENT' ? 'No such file or directory' : err.message}`)
    return null
  }
}

/** Split text into lines, keeping the trailing-newline semantics of `wc -l`. */
function splitLines(text) {
  if (!text) return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

// ---------------------------------------------------------------------------
// command implementations — each returns an exit code
// ---------------------------------------------------------------------------

function cmdEcho(argv, ctx) {
  let nl = true
  let i = 0
  if (argv[0] === '-n') { nl = false; i = 1 }
  ctx.out.push(argv.slice(i).join(' ') + (nl ? '\n' : ''))
  return 0
}

function cmdPwd(argv, ctx) {
  ctx.out.push(ctx.cwd + '\n')
  return 0
}

function cmdCat(argv, ctx) {
  if (!argv.length) return fail(ctx, 'cat: stdin is not supported in builtin mode (pass file arguments)')
  let code = 0
  for (const a of argv) {
    const text = readFileOrFail(ctx, a)
    if (text === null) { code = 1; continue }
    ctx.out.push(text)
  }
  return code
}

function parseCount(argv, def) {
  let n = def
  const rest = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-n' && i + 1 < argv.length) { n = Number(argv[++i]); continue }
    const m = /^-n?(\d+)$/.exec(a)
    if (m) { n = Number(m[1]); continue }
    rest.push(a)
  }
  return { n: Number.isFinite(n) ? Math.max(0, n) : def, rest }
}

function cmdHead(argv, ctx) {
  const { n, rest } = parseCount(argv, 10)
  const files = rest.length ? rest : ['-']
  let code = 0
  for (const f of files) {
    if (f === '-') { fail(ctx, 'head: stdin is not supported in builtin mode'); code = 1; continue }
    const text = readFileOrFail(ctx, f)
    if (text === null) { code = 1; continue }
    const lines = splitLines(text)
    if (lines.slice(0, n).length) ctx.out.push(lines.slice(0, n).join('\n') + '\n')
  }
  return code
}

function cmdTail(argv, ctx) {
  const { n, rest } = parseCount(argv, 10)
  const files = rest.length ? rest : ['-']
  let code = 0
  for (const f of files) {
    if (f === '-') { fail(ctx, 'tail: stdin is not supported in builtin mode'); code = 1; continue }
    const text = readFileOrFail(ctx, f)
    if (text === null) { code = 1; continue }
    const lines = splitLines(text)
    const slice = n === 0 ? [] : lines.slice(-n)
    if (slice.length) ctx.out.push(slice.join('\n') + '\n')
  }
  return code
}

function cmdWc(argv, ctx) {
  const want = { l: false, w: false, c: false }
  const files = []
  for (const a of argv) {
    if (/^-[lwc]+$/.test(a)) {
      for (const ch of a.slice(1)) want[ch] = true
      continue
    }
    files.push(a)
  }
  if (!want.l && !want.w && !want.c) { want.l = true; want.w = true; want.c = true }
  const all = !files.length
  const targets = all ? ['-'] : files
  let code = 0
  let total = { l: 0, w: 0, c: 0 }
  for (const f of targets) {
    let text
    if (f === '-') text = ''
    else {
      text = readFileOrReadable(ctx, f)
      if (text === null) { code = 1; continue }
    }
    const l = want.l ? countLines(text) : 0
    const w = want.w ? text.split(/\s+/).filter(Boolean).length : 0
    const c = want.c ? Buffer.byteLength(text, 'utf8') : 0
    total = { l: total.l + l, w: total.w + w, c: total.c + c }
    const cols = []
    if (want.l) cols.push(String(l).padStart(7))
    if (want.w) cols.push(String(w).padStart(7))
    if (want.c) cols.push(String(c).padStart(7))
    ctx.out.push(cols.join(' ') + (f === '-' ? '' : ' ' + f) + '\n')
  }
  if (!all && files.length > 1) {
    const cols = []
    if (want.l) cols.push(String(total.l).padStart(7))
    if (want.w) cols.push(String(total.w).padStart(7))
    if (want.c) cols.push(String(total.c).padStart(7))
    ctx.out.push(cols.join(' ') + ' total\n')
  }
  return code
}

function readFileOrReadable(ctx, arg) {
  const p = resolve(arg, ctx.cwd)
  try { return readTextCached(p) } catch (err) {
    fail(ctx, `wc: ${arg}: ${err.code === 'ENOENT' ? 'No such file or directory' : err.message}`)
    return null
  }
}

async function cmdLs(argv, ctx) {
  const flags = new Set()
  const paths = []
  for (const a of argv) {
    if (a.startsWith('-') && a.length > 1 && !fs.existsSync(resolve(a, ctx.cwd))) {
      for (const ch of a.slice(1)) flags.add(ch)
      continue
    }
    paths.push(a)
  }
  const all = flags.has('a')
  const long = flags.has('l')
  const targets = paths.length ? paths : ['.']
  let code = 0
  for (const t of targets) {
    const p = resolve(t, ctx.cwd)
    let st
    try { st = await fsp.stat(p) } catch (err) {
      fail(ctx, `ls: ${t}: ${err.code === 'ENOENT' ? 'No such file or directory' : err.message}`)
      code = 1
      continue
    }
    if (st.isDirectory()) {
      if (targets.length > 1) ctx.out.push(`${t}:\n`)
      let entries = []
      try { entries = await fsp.readdir(p) } catch (err) { fail(ctx, `ls: ${t}: ${err.message}`); code = 1; continue }
      entries.sort()
      if (!all) entries = entries.filter((e) => !e.startsWith('.'))
      if (long) ctx.out.push((await formatLong(p, entries)) + '\n')
      else ctx.out.push(entries.join('\n') + (entries.length ? '\n' : ''))
    } else {
      if (long) ctx.out.push((await formatLong(path.dirname(p), [path.basename(p)])) + '\n')
      else ctx.out.push(t + '\n')
    }
  }
  return code
}

function modeString(st) {
  const type = st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : '-'
  const m = st.mode || 0
  const rwx = (bits, shift) =>
    ((bits >> shift) & 4 ? 'r' : '-') + ((bits >> shift) & 2 ? 'w' : '-') + ((bits >> shift) & 1 ? 'x' : '-')
  return type + rwx(m, 6) + rwx(m, 3) + rwx(m, 0)
}

async function formatLong(dir, names) {
  const rows = (await Promise.all(names.map(async (name) => {
    let st
    try { st = await fsp.lstat(path.join(dir, name)) } catch { return null }
    return {
      name,
      mode: modeString(st),
      size: st.isDirectory() ? 0 : st.size,
      mtime: new Date(st.mtime).toISOString().slice(0, 16).replace('T', ' '),
    }
  }))).filter(Boolean)
  if (!rows.length) return ''
  const w = Math.max(...rows.map((r) => String(r.size).length))
  return rows.map((r) => `${r.mode} ${String(r.size).padStart(w)} ${r.mtime} ${r.name}`).join('\n')
}

function cmdMkdir(argv, ctx) {
  const parents = argv.includes('-p') || argv.includes('--parents')
  const dirs = argv.filter((a) => a !== '-p' && a !== '--parents')
  if (!dirs.length) return fail(ctx, 'mkdir: missing operand')
  let code = 0
  for (const d of dirs) {
    try {
      fs.mkdirSync(resolve(d, ctx.cwd), { recursive: parents })
    } catch (err) {
      fail(ctx, `mkdir: ${d}: ${err.message}`)
      code = 1
    }
  }
  return code
}

function cmdRm(argv, ctx) {
  const recursive = argv.some((a) => /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(a) || a === '--recursive')
  const force = argv.some((a) => /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a) || a === '--force')
  const targets = argv.filter((a) => !a.startsWith('-'))
  if (!targets.length) return fail(ctx, 'rm: missing operand')
  let code = 0
  for (const t of targets) {
    const p = resolve(t, ctx.cwd)
    let st
    try { st = fs.lstatSync(p) } catch (err) {
      if (err.code === 'ENOENT' && force) continue
      fail(ctx, `rm: ${t}: ${err.code === 'ENOENT' ? 'No such file or directory' : err.message}`)
      code = 1
      continue
    }
    try {
      if (st.isDirectory()) {
        if (!recursive) { fail(ctx, `rm: ${t}: Is a directory (use -r)`); code = 1; continue }
        fs.rmSync(p, { recursive: true, force })
      } else {
        fs.unlinkSync(p)
      }
    } catch (err) {
      fail(ctx, `rm: ${t}: ${err.message}`)
      code = 1
    }
  }
  return code
}

function cmdCp(argv, ctx) {
  const recursive = argv.some((a) => /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(a) || a === '--recursive')
  const args = argv.filter((a) => !a.startsWith('-'))
  if (args.length < 2) return fail(ctx, 'cp: missing operand')
  const dst = resolve(args[args.length - 1], ctx.cwd)
  const srcs = args.slice(0, -1)
  let code = 0
  for (const s of srcs) {
    const src = resolve(s, ctx.cwd)
    let st
    try { st = fs.statSync(src) } catch (err) {
      fail(ctx, `cp: ${s}: ${err.code === 'ENOENT' ? 'No such file or directory' : err.message}`)
      code = 1
      continue
    }
    const target = fs.existsSync(dst) && fs.statSync(dst).isDirectory() ? path.join(dst, path.basename(src)) : dst
    try {
      if (st.isDirectory()) {
        if (!recursive) { fail(ctx, `cp: ${s}: omitting directory (use -r)`); code = 1; continue }
        fs.cpSync(src, target, { recursive: true })
      } else {
        fs.copyFileSync(src, target)
      }
    } catch (err) { fail(ctx, `cp: ${s}: ${err.message}`); code = 1 }
  }
  return code
}

function cmdMv(argv, ctx) {
  const args = argv.filter((a) => !a.startsWith('-'))
  if (args.length < 2) return fail(ctx, 'mv: missing operand')
  const dst = resolve(args[args.length - 1], ctx.cwd)
  let code = 0
  for (const s of args.slice(0, -1)) {
    const src = resolve(s, ctx.cwd)
    const target = fs.existsSync(dst) && fs.statSync(dst).isDirectory() ? path.join(dst, path.basename(src)) : dst
    try { fs.renameSync(src, target) } catch (err) { fail(ctx, `mv: ${s}: ${err.message}`); code = 1 }
  }
  return code
}

function cmdTouch(argv, ctx) {
  const files = argv.filter((a) => !a.startsWith('-'))
  if (!files.length) return fail(ctx, 'touch: missing operand')
  let code = 0
  const now = new Date()
  for (const f of files) {
    const p = resolve(f, ctx.cwd)
    try {
      if (fs.existsSync(p)) fs.utimesSync(p, now, now)
      else { fs.writeFileSync(p, ''); }
    } catch (err) { fail(ctx, `touch: ${f}: ${err.message}`); code = 1 }
  }
  return code
}

function cmdBasename(argv, ctx) {
  if (!argv.length) return fail(ctx, 'basename: missing operand')
  ctx.out.push(path.basename(argv[0]) + '\n')
  return 0
}

function cmdDirname(argv, ctx) {
  if (!argv.length) return fail(ctx, 'dirname: missing operand')
  const d = path.dirname(argv[0])
  ctx.out.push((d === '.' ? '.' : d) + '\n')
  return 0
}

function cmdHostname(_argv, ctx) {
  ctx.out.push(os.hostname() + '\n')
  return 0
}

function cmdWhoami(_argv, ctx) {
  try { ctx.out.push(os.userInfo().username + '\n') } catch { ctx.out.push((process.env.USERNAME || process.env.USER || 'unknown') + '\n') }
  return 0
}

function cmdDate(argv, ctx) {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const fmt = argv.find((a) => a.startsWith('+'))
  if (fmt) {
    const out = fmt.slice(1).replace(/%[YmdHMS%]/g, (m) => {
      switch (m) {
        case '%Y': return String(d.getFullYear())
        case '%m': return pad(d.getMonth() + 1)
        case '%d': return pad(d.getDate())
        case '%H': return pad(d.getHours())
        case '%M': return pad(d.getMinutes())
        case '%S': return pad(d.getSeconds())
        default: return '%'
      }
    })
    ctx.out.push(out + '\n')
    return 0
  }
  ctx.out.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}\n`)
  return 0
}

function cmdSleep(argv, ctx) {
  const sec = Number(argv[0])
  if (!Number.isFinite(sec) || sec < 0) return fail(ctx, 'sleep: invalid time interval')
  return new Promise((resolveP) => setTimeout(() => resolveP(0), Math.min(sec * 1000, 180_000)))
}

function cmdSeq(argv, ctx) {
  const nums = argv.map(Number)
  if (nums.some((n) => !Number.isFinite(n)) || !nums.length) return fail(ctx, 'seq: invalid argument')
  let start = 1, end = nums[0], step = 1
  if (nums.length === 2) { start = nums[0]; end = nums[1] }
  if (nums.length >= 3) { start = nums[0]; step = nums[2]; end = nums[1] }
  if (step === 0) return fail(ctx, 'seq: zero step')
  const lines = []
  for (let v = start; step > 0 ? v <= end : v >= end; v += step) lines.push(String(v))
  if (lines.length) ctx.out.push(lines.join('\n') + '\n')
  return 0
}

function cmdGrep(argv, ctx) {
  let ignoreCase = false, count = false, lineNo = false, invert = false
  const rest = []
  for (const a of argv) {
    if (/^-[iIlLcneEvw]+$/.test(a)) {
      for (const ch of a.slice(1)) {
        if (ch === 'i') ignoreCase = true
        if (ch === 'c') count = true
        if (ch === 'n') lineNo = true
        if (ch === 'v') invert = true
      }
      continue
    }
    rest.push(a)
  }
  if (!rest.length) return fail(ctx, 'grep: missing pattern')
  const pattern = rest[0]
  const files = rest.slice(1)
  let rx
  try { rx = new RegExp(pattern, ignoreCase ? 'i' : '') } catch (err) { return fail(ctx, `grep: invalid pattern: ${err.message}`) }
  const targets = files.length ? files : ['-']
  let code = 1
  for (const f of targets) {
    let text = ''
    if (f !== '-') {
      const p = resolve(f, ctx.cwd)
      try { text = fs.readFileSync(p, 'utf8') } catch (err) {
        fail(ctx, `grep: ${f}: ${err.code === 'ENOENT' ? 'No such file or directory' : err.message}`)
        code = 2
        continue
      }
    }
    const lines = splitLines(text)
    let hits = 0
    const out = []
    lines.forEach((line, idx) => {
      const ok = rx.test(line)
      if (ok !== invert) {
        hits++
        if (!count) out.push((lineNo ? `${idx + 1}:` : '') + (targets.length > 1 ? `${f}:` : '') + line)
      }
    })
    if (hits > 0) {
      code = 0
      if (count) ctx.out.push(`${hits}\n`)
      else if (out.length) ctx.out.push(out.join('\n') + '\n')
    } else if (count) {
      ctx.out.push('0\n')
    }
  }
  return code
}

function cmdSort(argv, ctx) {
  const numeric = argv.includes('-n')
  const reverse = argv.includes('-r')
  const unique = argv.includes('-u')
  const files = argv.filter((a) => !a.startsWith('-'))
  let text = ''
  for (const f of files) {
    const t = readFileOrReadable(ctx, f)
    if (t === null) return 1
    text += t
  }
  let lines = splitLines(text)
  if (numeric) lines.sort((a, b) => (parseFloat(a) || 0) - (parseFloat(b) || 0))
  else lines.sort()
  if (reverse) lines.reverse()
  if (unique) lines = lines.filter((v, i, arr) => i === 0 || arr[i - 1] !== v)
  if (lines.length) ctx.out.push(lines.join('\n') + '\n')
  return 0
}

function cmdUniq(argv, ctx) {
  const withCount = argv.includes('-c')
  const files = argv.filter((a) => !a.startsWith('-'))
  const text = files.length ? (readFileOrReadable(ctx, files[0]) || '') : ''
  const lines = splitLines(text)
  const groups = []
  for (const l of lines) {
    const last = groups[groups.length - 1]
    if (last && last.line === l) last.count++
    else groups.push({ line: l, count: 1 })
  }
  const out = groups.map((g) => (withCount ? `${String(g.count).padStart(7)} ${g.line}` : g.line))
  if (out.length) ctx.out.push(out.join('\n') + '\n')
  return 0
}

function cmdCut(argv, ctx) {
  let delim = '\t'
  let fields = []
  const files = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '-d' && i + 1 < argv.length) { delim = argv[++i]; continue }
    if (a.startsWith('-d') && a.length > 2) { delim = a.slice(2); continue }
    if (a === '-f' && i + 1 < argv.length) { fields = argv[++i].split(',').map(Number); continue }
    if (a.startsWith('-f') && a.length > 2) { fields = a.slice(2).split(',').map(Number); continue }
    files.push(a)
  }
  if (!fields.length) return fail(ctx, 'cut: field list required (-f)')
  const text = files.length ? (readFileOrReadable(ctx, files[0]) || '') : ''
  const out = splitLines(text).map((line) => {
    const parts = line.split(delim)
    return fields.map((f) => parts[f - 1] ?? '').join(delim)
  })
  if (out.length) ctx.out.push(out.join('\n') + '\n')
  return 0
}

function cmdTr(argv, ctx) {
  const del = argv.includes('-d')
  const sets = argv.filter((a) => !a.startsWith('-'))
  if (del) {
    if (!sets.length) return fail(ctx, 'tr: missing set')
    const drop = new Set(sets[0].split(''))
    ctx.out.push(sets.slice(1).join('\n').split('').filter((c) => !drop.has(c)).join(''))
    return 0
  }
  if (sets.length < 2) return fail(ctx, 'tr: two sets required')
  const from = sets[0].split('')
  const to = sets[1].split('')
  const map = new Map(from.map((c, i) => [c, to[Math.min(i, to.length - 1)] ?? c]))
  ctx.out.push(sets.slice(2).join('\n').split('').map((c) => map.get(c) ?? c).join(''))
  return 0
}

function cmdNl(argv, ctx) {
  const files = argv.filter((a) => !a.startsWith('-'))
  const text = files.length ? (readFileOrReadable(ctx, files[0]) || '') : ''
  const lines = splitLines(text)
  if (lines.length) ctx.out.push(lines.map((l, i) => `${String(i + 1).padStart(6)}\t${l}`).join('\n') + '\n')
  return 0
}

function cmdRev(argv, ctx) {
  const files = argv.filter((a) => !a.startsWith('-'))
  const text = files.length ? (readFileOrReadable(ctx, files[0]) || '') : ''
  const lines = splitLines(text)
  if (lines.length) ctx.out.push(lines.map((l) => l.split('').reverse().join('')).join('\n') + '\n')
  return 0
}

function cmdRealpath(argv, ctx) {
  if (!argv.length) return fail(ctx, 'realpath: missing operand')
  let code = 0
  for (const a of argv) {
    try { ctx.out.push(fs.realpathSync(resolve(a, ctx.cwd)) + '\n') }
    catch (err) { fail(ctx, `realpath: ${a}: ${err.message}`); code = 1 }
  }
  return code
}

function cmdStat(argv, ctx) {
  const files = argv.filter((a) => !a.startsWith('-'))
  if (!files.length) return fail(ctx, 'stat: missing operand')
  let code = 0
  for (const f of files) {
    try {
      const st = fs.statSync(resolve(f, ctx.cwd))
      ctx.out.push(`  File: ${f}\n  Size: ${st.size}\nModify: ${new Date(st.mtime).toISOString()}\n  Mode: ${modeString(st)}\n`)
    } catch (err) { fail(ctx, `stat: ${f}: ${err.message}`); code = 1 }
  }
  return code
}

function cmdDu(argv, ctx) {
  const files = argv.filter((a) => !a.startsWith('-'))
  const targets = files.length ? files : ['.']
  let total = 0
  const walk = (p) => {
    let st
    try { st = fs.statSync(p) } catch { return 0 }
    if (st.isDirectory()) {
      let sum = 0
      let entries = []
      try { entries = fs.readdirSync(p) } catch { return 0 }
      for (const e of entries) sum += walk(path.join(p, e))
      ctx.out.push(`${sum}\t${p}\n`)
      return sum
    }
    return st.size
  }
  for (const t of targets) total += walk(resolve(t, ctx.cwd))
  if (files.length > 1) ctx.out.push(`${total}\ttotal\n`)
  return 0
}

function cmdWhich(argv, ctx) {
  if (!argv.length) return fail(ctx, 'which: missing operand')
  const exts = (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  let code = 0
  for (const name of argv) {
    let found = null
    for (const d of dirs) {
      for (const ext of ['', ...exts]) {
        const p = path.join(d, name + ext)
        try { if (fs.statSync(p).isFile()) { found = p; break } } catch {}
      }
      if (found) break
    }
    if (found) ctx.out.push(found + '\n')
    else { fail(ctx, `which: ${name}: not found`); code = 1 }
  }
  return code
}

function cmdTest(argv, ctx) {
  let negate = false
  let args = argv
  if (args[0] === '!') { negate = true; args = args.slice(1) }
  const p = (x) => resolve(x, ctx.cwd)
  let result = false
  if (args.length === 1) result = args[0] !== ''
  else if (args.length === 2) {
    const [op, arg] = args
    if (op === '-e') result = fs.existsSync(p(arg))
    else if (op === '-f') { try { result = fs.statSync(p(arg)).isFile() } catch {} }
    else if (op === '-d') { try { result = fs.statSync(p(arg)).isDirectory() } catch {} }
    else if (op === '-z') result = arg === ''
    else if (op === '-n') result = arg !== ''
    else if (op === '-s') { try { result = fs.statSync(p(arg)).size > 0 } catch {} }
    else if (op === '-r' || op === '-w') { try { fs.accessSync(p(arg)); result = true } catch {} }
    else result = false
  } else if (args.length === 3) {
    const [a, op, b] = args
    if (op === '=' || op === '==') result = a === b
    else if (op === '!=') result = a !== b
    else if (op === '-eq') result = Number(a) === Number(b)
    else if (op === '-ne') result = Number(a) !== Number(b)
    else if (op === '-lt') result = Number(a) < Number(b)
    else if (op === '-le') result = Number(a) <= Number(b)
    else if (op === '-gt') result = Number(a) > Number(b)
    else if (op === '-ge') result = Number(a) >= Number(b)
    else return 2
  }
  return (negate ? !result : result) ? 0 : 1
}

const COMMANDS = new Map(Object.entries({
  echo: cmdEcho,
  pwd: cmdPwd,
  true: () => 0,
  false: () => 1,
  cat: cmdCat,
  head: cmdHead,
  tail: cmdTail,
  wc: cmdWc,
  ls: cmdLs,
  mkdir: cmdMkdir,
  rm: cmdRm,
  cp: cmdCp,
  mv: cmdMv,
  touch: cmdTouch,
  basename: cmdBasename,
  dirname: cmdDirname,
  hostname: cmdHostname,
  whoami: cmdWhoami,
  date: cmdDate,
  sleep: cmdSleep,
  seq: cmdSeq,
  grep: cmdGrep,
  sort: cmdSort,
  uniq: cmdUniq,
  cut: cmdCut,
  tr: cmdTr,
  nl: cmdNl,
  rev: cmdRev,
  realpath: cmdRealpath,
  stat: cmdStat,
  du: cmdDu,
  which: cmdWhich,
  test: cmdTest,
  '[': (argv, ctx) => {
    const args = argv.length && argv[argv.length - 1] === ']' ? argv.slice(0, -1) : argv
    return cmdTest(args, ctx)
  },
}))

/** Names handled without touching a shell. */
export const BUILTIN_NAMES = [...COMMANDS.keys()].sort()

/** Cheap check: does `cmd` start with a builtin name? Returns that name or null. */
export function builtinHead(cmd) {
  const tokens = tokenize(String(cmd || '').trim())
  if (!tokens || !tokens.length) return null
  const head = tokens[0].toLowerCase()
  return COMMANDS.has(head) ? head : null
}

/**
 * Execute `cmd` if it is a simple command whose head is a builtin.
 *
 * @returns {null | { ok: boolean, exitCode: number, output: string, stderr: string,
 *   truncated: boolean, totalLines: number, builtin: string, argv: string[] }}
 *          `null` when the line is not a simple builtin invocation — the caller
 *          must fall back to the shell pool.
 */
export async function runBuiltin(cmd, opts = {}) {
  const { cwd = process.cwd(), maxChars = 8000, limit = DEFAULT_OUTPUT_LIMIT } = opts
  const trimmed = String(cmd || '').trim()
  if (!trimmed) return null
  const tokens = tokenize(trimmed)
  if (!tokens || !tokens.length) return null
  const head = tokens[0].toLowerCase()
  const fn = COMMANDS.get(head)
  if (!fn) return null

  const argv = []
  for (const a of tokens.slice(1)) {
    for (const g of expandGlob(a, cwd)) argv.push(g)
  }

  const ctx = { cwd, out: new Out(limit), err: [] }
  const t0 = performance.now()
  let exitCode
  try {
    exitCode = await fn(argv, ctx)
  } catch (err) {
    ctx.err.push(`builtin ${head}: ${err?.message || err}\n`)
    exitCode = 1
  }
  const stdout = ctx.out.text()
  const stderr = ctx.err.join('')
  const output = stdout.length > maxChars
    ? stdout.slice(0, maxChars)
    : trimEndFast(stdout)
  return {
    ok: exitCode === 0,
    exitCode,
    output,
    stderr: trimEndFast(stderr),
    truncated: ctx.out.truncated || stdout.length > maxChars,
    totalLines: countLines(stdout),
    builtin: head,
    argv,
    ms: Math.round(performance.now() - t0),
  }
}

/**
 * Synchronous variant of {@link runBuiltin}.
 *
 * Returns `null` for anything that cannot be finished synchronously (an unknown
 * command, a shell metacharacter, or a builtin that genuinely awaits — `ls` is
 * the only one). The point is to let `executeFast` and `batch` skip the promise
 * machinery entirely for the commands an agent runs thousands of times.
 */
export function runBuiltinSync(cmd, opts = {}) {
  const { cwd = process.cwd(), maxChars = 8000, limit = DEFAULT_OUTPUT_LIMIT } = opts
  const trimmed = String(cmd || '').trim()
  if (!trimmed) return null
  const tokens = tokenize(trimmed)
  if (!tokens || !tokens.length) return null
  const head = tokens[0].toLowerCase()
  const fn = COMMANDS.get(head)
  if (!fn) return null
  if (fn.constructor && fn.constructor.name === 'AsyncFunction') return null

  const argv = []
  for (const a of tokens.slice(1)) {
    for (const g of expandGlob(a, cwd)) argv.push(g)
  }

  const ctx = { cwd, out: new Out(limit), err: [] }
  const t0 = performance.now()
  let exitCode
  try {
    exitCode = fn(argv, ctx)
  } catch (err) {
    ctx.err.push(`builtin ${head}: ${err?.message || err}\n`)
    exitCode = 1
  }
  if (exitCode && typeof exitCode.then === 'function') return null
  const stdout = ctx.out.text()
  const stderr = ctx.err.join('')
  const output = stdout.length > maxChars
    ? stdout.slice(0, maxChars)
    : trimEndFast(stdout)
  return {
    ok: exitCode === 0,
    exitCode,
    output,
    stderr: stderr.replace(/\s+$/, ''),
    truncated: ctx.out.truncated || stdout.length > maxChars,
    totalLines: countLines(stdout),
    builtin: head,
    argv,
    ms: Math.round(performance.now() - t0),
  }
}
