/**
 * ember — always-warm execution engine for AI agents
 *
 * The engine keeps PowerShell and Python processes alive, so the only thing you
 * pay for is the command itself: ms-level round trips instead of 200–800 ms
 * process cold starts, plus stateful sessions, background jobs and zero-shell
 * native primitives.
 *
 * A high-performance, zero-dependency execution runtime for AI agents, designed for Windows
 * (works on POSIX too) and a drop-in replacement for slow, fragile one-shot shells:
 *   1. Warm persistent PowerShell worker pool (~15ms warm, UTF-8 Base64 framed, zero escaping)
 *   2. Warm persistent Python kernel pool: auto `.venv` discovery, keyed by (pythonBin, session),
 *      hot `sys.modules` in a stateless pool + persistent globals in a named session,
 *      deterministic stdout/stderr framing, and a ~600MB idle RSS self-guard
 *   3. Stateful named sessions (`session: "name"`) for pwsh and python (10m idle auto-GC)
 *   4. Auto-detach background job pool (`background` / `detachOnTimeout` + `op: poll|kill|jobs`)
 *   5. Structured high-confidence error diagnosis on failures (zero noise on ok: true)
 *   6. Multi-language zero-escape runner: pwsh | node | python | cmd
 *   7. Zero-shell native primitives: find | grep | ls | tail | proc | http | ports | json | env | diff | batch
 *
 * Public API: executeFast(req), getExecStats(), disposeExecEngine(), createToolDefinition()
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { runBuiltin, runBuiltinSync, tokenize, BUILTIN_NAMES, builtinHead } from './builtins.js'
import { getHeavyBuiltinPool, disposeHeavyBuiltinPool, HEAVY_BUILTINS } from './heavy-pool.mjs'

const TMP_DIR = process.env.EMBER_TMP || path.join(os.tmpdir(), 'ember')
const PROXY_CONFIG_PATH = process.env.EMBER_PROXY_CONFIG || ''
const MAX_MEM_CAPTURE = 512 * 1024 // 512 KB cap per stream to prevent host OOM
const DEFAULT_IGNORE_DIRS = new Set([
  'node_modules', '.git', '.backup', 'sessions-archive', '__pycache__',
  '.venv', 'venv', '.next', '.nuxt', 'dist', 'build', '.cache', '.turbo',
])
const MAX_WARM_WORKERS = 3
const MAX_WARM_PYTHON_WORKERS = 4
const MAX_WARM_PYTHON_PER_BIN = 2
const MAX_NAMED_SESSIONS = 6
const MAX_PYTHON_SESSIONS = 6
const SESSION_IDLE_TTL_MS = 10 * 60_000
const PYTHON_POOL_IDLE_TTL_MS = 15 * 60_000
const MAX_WARM_RSS_MB = 600
const VENV_WALK_MAX_LEVELS = 4
const MAX_BG_JOBS = 12
const BG_JOB_DONE_TTL_MS = 15 * 60_000
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g

const HEAVY_SILENT_CMD_RE = /\b(pip3?|uv|conda|mamba|npm|pnpm|yarn|bun|winget|choco|scoop|cargo|rustc|cmake|msbuild|dotnet|gradle|mvn|pytest|vitest|jest|playwright|ffmpeg|yt-dlp|aria2c|curl|wget|Invoke-WebRequest|Invoke-RestMethod|Expand-Archive|Compress-Archive|tar|7z|robocopy)\b|\bgit\s+(clone|fetch|pull|push|submodule|gc|repack)\b/i

function yieldLoop() {
  return new Promise((r) => setImmediate(r))
}

/** True when `code` is a single plain command with no shell metacharacters. */
function isSimpleCommand(code) {
  return tokenize(String(code || '').trim()) !== null
}

const stats = {
  calls: 0,
  warmHits: 0,
  sessionHits: 0,
  coldSpawns: 0,
  pythonWarmHits: 0,
  pythonSessionHits: 0,
  pythonColdSpawns: 0,
  memRecycled: 0,
  nativeOps: 0,
  builtinHits: 0,
  heavyOffloaded: 0,
  bgStarted: 0,
  autoDetached: 0,
  timeoutsKilled: 0,
  cancelled: 0,
  totalMs: 0,
}

/** Normalise an AbortSignal reason into a short human-readable string. */
function abortReasonText(signal, fallback = 'aborted') {
  const r = signal?.reason
  if (r === undefined || r === null) return fallback
  if (typeof r === 'string') return r
  if (r instanceof Error) return r.message || fallback
  try { return String(r) } catch { return fallback }
}

/** Invoke a user-supplied streaming callback without ever breaking the engine. */
function safeEmit(job, chunk, stream) {
  if (!job || typeof job.onOutput !== 'function' || !chunk) return
  try { job.onOutput(chunk, stream) } catch {}
}

/** A cancelled result keeps the standard result shape so callers stay compatible. */
function cancelledFields(reason) {
  return { cancelled: true, cancelReason: reason || 'aborted' }
}

function stripAnsi(s) {
  return typeof s === 'string' ? s.replace(ANSI_RE, '') : ''
}

function killTree(pid) {
  if (!pid || !Number.isFinite(pid)) return
  try {
    if (process.platform === 'win32') {
      const tk = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore',
      })
      tk.unref()
    } else {
      process.kill(-pid, 'SIGKILL')
    }
  } catch {
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
}

function sweepOldLogsAsync() {
  fsp.readdir(TMP_DIR).then(async (entries) => {
    const cutoff = Date.now() - 24 * 3600_000
    for (const f of entries) {
      if (!/^ember-\d+-[a-f0-9]+\.(log|mjs|py|ps1)$/.test(f)) continue
      const fp = path.join(TMP_DIR, f)
      try {
        const st = await fsp.stat(fp)
        if (st.mtimeMs < cutoff) await fsp.unlink(fp)
      } catch {}
    }
  }).catch(() => {})
}

function appendCapped(cur, chunk) {
  if (cur.length >= MAX_MEM_CAPTURE) return cur
  const remain = MAX_MEM_CAPTURE - cur.length
  return chunk.length <= remain ? cur + chunk : cur + chunk.slice(0, remain) + '\n... [stream output capped at 512KB] ...\n'
}

function budgetOutput(rawText, { maxLines = 100, maxChars = 8000, strip = true, saveFull = true } = {}) {
  let text = String(rawText ?? '')
  // Fast path: no CR and no ESC means neither normalisation nor ANSI stripping
  // can change anything, so skip both regexes (they are the bulk of the cost
  // for the thousands of tiny outputs an agent produces).
  if (text.includes('\r')) text = text.replace(/\r\n/g, '\n')
  if (strip && text.includes('\x1b')) text = stripAnsi(text)
  const lines = text.split('\n')
  if (lines.length <= maxLines && text.length <= maxChars) {
    return { text, truncated: false, totalLines: lines.length, fullLogPath: null }
  }
  let fullLogPath = null
  if (saveFull) {
    try {
      fs.mkdirSync(TMP_DIR, { recursive: true })
      fullLogPath = path.join(TMP_DIR, `ember-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.log`)
      fs.writeFileSync(fullLogPath, text, 'utf8')
      sweepOldLogsAsync()
    } catch {}
  }
  const half = Math.max(10, Math.floor(maxLines / 2) - 2)
  const head = lines.slice(0, half).join('\n')
  const tail = lines.slice(-half).join('\n')
  const omitted = Math.max(0, lines.length - half * 2)
  let out = `${head}\n... [${omitted} lines omitted; full output saved to ${fullLogPath || 'memory'}] ...\n${tail}`
  if (out.length > maxChars) {
    const halfChars = Math.floor((maxChars - 120) / 2)
    out = `${text.slice(0, halfChars)}\n... [${text.length - halfChars * 2} chars omitted; full output: ${fullLogPath || 'memory'}] ...\n${text.slice(-halfChars)}`
  }
  return { text: out, truncated: true, totalLines: lines.length, fullLogPath }
}

function formatStreams(stdoutRaw, stderrRaw, { maxLines = 100, maxChars = 8000, errorText = '' } = {}) {
  const cleanOut = String(stdoutRaw || '').trimEnd()
  const cleanErr = [String(stderrRaw || '').trimEnd(), String(errorText || '').trimEnd()].filter(Boolean).join('\n')
  const outBudget = budgetOutput(cleanOut, { maxLines, maxChars, saveFull: true })
  const errBudget = cleanErr
    ? budgetOutput(cleanErr, {
        maxLines: Math.max(24, Math.floor(maxLines * 0.6)),
        maxChars: Math.max(2000, Math.floor(maxChars * 0.5)),
        saveFull: !outBudget.fullLogPath,
      })
    : { text: '', truncated: false, totalLines: 0, fullLogPath: null }
  return {
    output: outBudget.text,
    stderr: errBudget.text || undefined,
    truncated: Boolean(outBudget.truncated || errBudget.truncated),
    totalLines: outBudget.totalLines + errBudget.totalLines,
    fullLogPath: outBudget.fullLogPath || errBudget.fullLogPath || null,
  }
}

const PWSH7_CANDIDATES = [
  'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe',
]

function resolvePwshBinary() {
  for (const p of PWSH7_CANDIDATES) {
    try { if (fs.existsSync(p)) return { bin: p, isPwsh7: true } } catch {}
  }
  const onPath = resolveBinaryOnPath(['pwsh'])
  if (onPath) return { bin: onPath, isPwsh7: true }
  return { bin: 'powershell.exe', isPwsh7: false }
}

const PWSH_BIN = resolvePwshBinary()

function normalizeBinKey(bin) {
  const s = String(bin || '').trim()
  return process.platform === 'win32' ? s.toLowerCase().replace(/\//g, '\\') : s
}

function resolveBinaryOnPath(names) {
  const list = Array.isArray(names) ? names : [names]
  const rawPath = process.env.PATH || process.env.Path || ''
  const dirs = rawPath.split(path.delimiter).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean)
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  let fallbackStoreStub = null

  for (const name of list) {
    const hasExt = Boolean(path.extname(name))
    const candExts = hasExt ? [''] : exts
    for (const dir of dirs) {
      for (const ext of candExts) {
        const full = path.join(dir, name + ext)
        try {
          if (fs.existsSync(full) && fs.statSync(full).isFile()) {
            if (process.platform === 'win32' && /\\microsoft\\windowsapps\\/i.test(full)) {
              if (!fallbackStoreStub) fallbackStoreStub = full
              continue
            }
            return full
          }
        } catch {}
      }
    }
  }
  return fallbackStoreStub
}

function discoverVenvs(startDir, maxLevels = VENV_WALK_MAX_LEVELS) {
  const found = []
  const seen = new Set()
  let cur
  try {
    cur = path.resolve(String(startDir || process.cwd()))
  } catch {
    return found
  }
  const relCandidates = process.platform === 'win32'
    ? [
        { venvName: '.venv', sub: ['Scripts', 'python.exe'] },
        { venvName: 'venv', sub: ['Scripts', 'python.exe'] },
      ]
    : [
        { venvName: '.venv', sub: ['bin', 'python'] },
        { venvName: 'venv', sub: ['bin', 'python'] },
      ]

  for (let level = 0; level <= maxLevels; level++) {
    for (const c of relCandidates) {
      const venvDir = path.join(cur, c.venvName)
      const pyExe = path.join(venvDir, ...c.sub)
      const key = normalizeBinKey(pyExe)
      if (seen.has(key)) continue
      try {
        if (fs.existsSync(pyExe) && fs.statSync(pyExe).isFile()) {
          seen.add(key)
          found.push({ path: pyExe, venvDir, level })
        }
      } catch {}
    }
    const parent = path.dirname(cur)
    if (!parent || parent === cur) break
    cur = parent
  }
  return found
}

function resolvePythonBin({ cwd = '', pythonBin = '' } = {}) {
  const explicit = String(pythonBin || '').trim()
  if (explicit) {
    let resolved = explicit
    if (/[\\/]/.test(explicit) || /\.exe$/i.test(explicit)) {
      try {
        resolved = path.isAbsolute(explicit)
          ? path.resolve(explicit)
          : path.resolve(cwd || process.cwd(), explicit)
      } catch {}
    } else {
      resolved = resolveBinaryOnPath([explicit]) || explicit
    }
    return { bin: resolved, source: 'explicit', venvDir: null, key: normalizeBinKey(resolved) }
  }
  const venvs = discoverVenvs(cwd || process.cwd(), VENV_WALK_MAX_LEVELS)
  if (venvs.length > 0) {
    return {
      bin: venvs[0].path,
      source: 'venv',
      venvDir: venvs[0].venvDir,
      key: normalizeBinKey(venvs[0].path),
    }
  }
  const sysPy = resolveBinaryOnPath(['python', 'python3'])
  if (sysPy) {
    return { bin: sysPy, source: 'system', venvDir: null, key: normalizeBinKey(sysPy) }
  }
  return { bin: 'python', source: 'fallback', venvDir: null, key: 'python' }
}

// ============================================================================
// 1. Warm Persistent PowerShell 7 Worker Pool (Separate stdout / stderr!)
// ============================================================================
const WARM_BOOT_SCRIPT = [
  'try { [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}',
  'try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}',
  '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
  '$ProgressPreference = "SilentlyContinue"',
  '[Console]::Out.WriteLine("__EMBER_READY__")',
  '[Console]::Out.Flush()',
  'while ($null -ne ($__line = [Console]::In.ReadLine())) {',
  '  if (-not $__line.StartsWith("__EMBER_JOB__")) { continue }',
  '  $__parts = $__line.Split("|", 4)',
  '  $__nonce = $__parts[1]',
  '  $__cwd = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($__parts[2]))',
  '  $__code = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($__parts[3]))',
  '  $__ec = 0',
  '  try {',
  '    $Error.Clear()',
  '    $ErrorActionPreference = "Continue"',
  '    if ($__cwd -and (Test-Path -LiteralPath $__cwd)) { Set-Location -LiteralPath $__cwd }',
  '    $global:LASTEXITCODE = 0',
  '    $__sb = [ScriptBlock]::Create($__code)',
  '    & $__sb 2>&1 | ForEach-Object {',
  '      if ($_ -is [System.Management.Automation.ErrorRecord]) {',
  '        [Console]::Error.WriteLine($_.ToString())',
  '        [Console]::Error.Flush()',
  '      } elseif ($_ -is [string]) {',
  '        [Console]::Out.WriteLine($_)',
  '        [Console]::Out.Flush()',
  '      } else {',
  '        [Console]::Out.WriteLine(($_ | Out-String).TrimEnd("`r","`n"))',
  '        [Console]::Out.Flush()',
  '      }',
  '    }',
  '    if ($null -ne $global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { $__ec = [int]$global:LASTEXITCODE }',
  '    elseif ($Error.Count -gt 0) {',
  '      $__realErr = $Error | Where-Object { $_.FullyQualifiedErrorId -notin @("NativeCommandError", "NativeCommandErrorMessage") }',
  '      if ($__realErr) { $__ec = 1 }',
  '    }',
  '  } catch {',
  '    $__ec = 1',
  '    [Console]::Error.WriteLine($_.Exception.Message)',
  '    if ($_.InvocationInfo -and $_.InvocationInfo.PositionMessage) { [Console]::Error.WriteLine($_.InvocationInfo.PositionMessage) }',
  '  }',
  '  $__rss = 0',
  '  try { $__rss = [int]([System.Diagnostics.Process]::GetCurrentProcess().WorkingSet64 / 1KB) } catch {}',
  '  [Console]::Out.Flush()',
  '  [Console]::Error.Flush()',
  '  [Console]::Out.WriteLine("__EMBER_DONE__" + $__nonce + "__" + $__ec + "__" + $__rss + "__")',
  '  [Console]::Out.Flush()',
  '}',
].join('\n')

class WarmPwshWorker {
  constructor() {
    this.proc = null
    this.ready = false
    this.busy = false
    this.dead = false
    this.readyWaiters = []
    this.activeJob = null
    this.buf = ''
    this.errBuf = ''
    this.lastRssMB = 0
    this.lastUsedAt = Date.now()
    this.warmed = false
    this._spawn()
  }

  _spawn() {
    stats.coldSpawns++
    const encodedBoot = Buffer.from(WARM_BOOT_SCRIPT, 'utf16le').toString('base64')
    const proc = spawn(PWSH_BIN.bin, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', encodedBoot,
    ], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
    })
    this.proc = proc
    proc.stdout.setEncoding('utf8')
    proc.stderr.setEncoding('utf8')
    proc.stdin.on('error', () => {})
    proc.on('error', (err) => {
      this.dead = true
      this.ready = false
      const msg = String(err?.message || err)
      const w = this.readyWaiters.splice(0)
      for (const fn of w) fn(new Error(`Warm pwsh spawn error: ${msg}`))
      if (this.activeJob) {
        const job = this.activeJob
        this.activeJob = null
        this.busy = false
        job.stderr = appendCapped(job.stderr, msg)
        job.finish({ ok: false, exitCode: -1, error: msg })
      }
    })

    proc.stdout.on('data', (chunk) => {
      this.buf = appendCapped(this.buf, chunk)
      if (this.ready && this.activeJob) this.activeJob.touch()
      this._drainStdout()
    })
    proc.stderr.on('data', (chunk) => {
      if (this.activeJob) {
        this.activeJob.stderr = appendCapped(this.activeJob.stderr, chunk)
        safeEmit(this.activeJob, chunk, 'stderr')
        this.activeJob.touch()
      } else {
        this.errBuf = appendCapped(this.errBuf, chunk)
      }
    })
    proc.on('close', (code) => {
      this.dead = true
      this.ready = false
      const w = this.readyWaiters.splice(0)
      for (const fn of w) fn(new Error('Warm pwsh worker exited before ready'))
      if (this.activeJob) {
        const job = this.activeJob
        this.activeJob = null
        this.busy = false
        if (this.buf) {
          job.stdout = appendCapped(job.stdout, this.buf)
          this.buf = ''
        }
        const realCode = typeof code === 'number' && Number.isFinite(code) ? code : -1
        job.finish({ ok: realCode === 0, exitCode: realCode })
      }
    })
  }

  _drainStdout() {
    if (!this.ready) {
      const idx = this.buf.indexOf('__EMBER_READY__')
      if (idx >= 0) {
        this.ready = true
        this.buf = this.buf.slice(idx + '__EMBER_READY__'.length).replace(/^\r?\n/, '')
        const w = this.readyWaiters.splice(0)
        for (const fn of w) fn(null)
      }
    }
    if (!this.activeJob) return
    const job = this.activeJob
    const marker = `__EMBER_DONE__${job.nonce}__`
    const idx = this.buf.indexOf(marker)
    if (idx >= 0) {
      const after = this.buf.slice(idx + marker.length)
      const m = after.match(/^(-?\d+)__(?:(\d+)__)?/)
      if (m && (after.includes('\n') || (m[2] !== undefined) || after.length >= m[0].length + 12)) {
        const tailChunk = this.buf.slice(0, idx)
        job.stdout += tailChunk
        safeEmit(job, tailChunk, 'stdout')
        const ec = Number(m[1])
        const rssKB = m[2] ? Number(m[2]) : 0
        if (rssKB > 0) this.lastRssMB = +(rssKB / 1024).toFixed(1)
        this.lastUsedAt = Date.now()
        this.buf = after.slice(m[0].length).replace(/^\r?\n/, '')
        this.activeJob = null
        this.busy = false
        // Wait one tick so any trailing stderr chunk flushed right before sentinel lands in job.stderr
        setImmediate(() => {
          job.finish({ ok: ec === 0, exitCode: Number.isFinite(ec) ? ec : 0 })
        })
        return
      }
    }
    if (this.buf.length > 96) {
      const flushLen = this.buf.length - 96
      const chunk = this.buf.slice(0, flushLen)
      job.stdout = appendCapped(job.stdout, chunk)
      safeEmit(job, chunk, 'stdout')
      this.buf = this.buf.slice(flushLen)
      job.touch()
    }
  }

  waitReady(timeoutMs = 8000) {
    if (this.ready) return Promise.resolve()
    if (this.dead) return Promise.reject(new Error('Worker dead'))
    return new Promise((resolve, reject) => {
      let settled = false
      const onReady = (err) => {
        if (settled) return
        settled = true
        clearTimeout(t)
        if (err) reject(err)
        else resolve()
      }
      const t = setTimeout(() => {
        if (settled) return
        settled = true
        const idx = this.readyWaiters.indexOf(onReady)
        if (idx >= 0) this.readyWaiters.splice(idx, 1)
        this.dispose()
        reject(new Error('Warm pwsh worker boot timeout'))
      }, timeoutMs)
      this.readyWaiters.push(onReady)
    })
  }

  async run(code, { cwd = '', timeoutMs = 30_000, idleTimeoutMs = 20_000, maxLines = 100, maxChars = 8000, sessionName = null, onOutput = null, signal = null } = {}) {
    // One job at a time: a second concurrent run() on the same shell would overwrite
    // activeJob and leave the first caller waiting for a sentinel nobody reads.
    if (this.activeJob) throw new Error('Warm pwsh worker already has an active job')
    this.busy = true
    try {
      await this.waitReady()
    } catch (err) {
      this.busy = false
      throw err
    }
    if (this.dead) {
      this.busy = false
      throw new Error('Worker dead')
    }
    const nonce = crypto.randomBytes(6).toString('hex')
    const t0 = performance.now()

    return new Promise((resolve) => {
      let settled = false
      let totalTimer = null
      let idleTimer = null

      const job = {
        nonce,
        stdout: '',
        stderr: '',
        onOutput: typeof onOutput === 'function' ? onOutput : null,
        touch: () => {
          if (idleTimeoutMs > 0) {
            clearTimeout(idleTimer)
            idleTimer = setTimeout(() => onTimeout('idle'), idleTimeoutMs)
          }
        },
        finish: (meta) => {
          if (settled) return
          settled = true
          clearTimeout(totalTimer)
          clearTimeout(idleTimer)
          if (signal && onAbort) signal.removeEventListener('abort', onAbort)
          const ms = Math.round(performance.now() - t0)
          stats.totalMs += ms
          const formatted = formatStreams(job.stdout, job.stderr, { maxLines, maxChars, errorText: meta.error })
          const res = {
            ok: Boolean(meta.ok),
            lang: 'pwsh',
            warm: true,
            ...(sessionName ? { session: sessionName } : {}),
            exitCode: meta.exitCode ?? 0,
            ...(meta.error ? { error: meta.error } : {}),
            timedOut: Boolean(meta.timedOut),
            timeoutReason: meta.timeoutReason || null,
            ...(meta.cancelled ? cancelledFields(meta.cancelReason) : {}),
            ms,
            output: formatted.output,
            ...(formatted.stderr ? { stderr: formatted.stderr } : {}),
            truncated: formatted.truncated,
            totalLines: formatted.totalLines,
            fullLogPath: formatted.fullLogPath,
          }
          resolve(res)
        },
      }

      const onTimeout = (reason) => {
        if (settled) return
        stats.timeoutsKilled++
        this.activeJob = null
        this.busy = false
        this.dead = true
        if (this.buf) {
          job.stdout += this.buf
          this.buf = ''
        }
        killTree(this.proc?.pid)
        job.finish({
          ok: false,
          exitCode: 124,
          timedOut: true,
          timeoutReason: reason === 'idle' ? `无输出空闲超时 (${idleTimeoutMs}ms)` : `总超时 (${timeoutMs}ms)`,
        })
      }

      const onAbort = () => {
        if (settled) return
        stats.cancelled++
        this.activeJob = null
        this.busy = false
        this.dead = true
        if (this.buf) {
          job.stdout += this.buf
          this.buf = ''
        }
        killTree(this.proc?.pid)
        job.finish({ ok: false, exitCode: 130, cancelled: true, cancelReason: abortReasonText(signal) })
      }

      this.activeJob = job
      totalTimer = setTimeout(() => onTimeout('total'), timeoutMs)
      job.touch()

      if (signal) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      const cwdB64 = Buffer.from(String(cwd || ''), 'utf8').toString('base64')
      const codeB64 = Buffer.from(String(code || ''), 'utf8').toString('base64')
      try {
        this.proc.stdin.write(`__EMBER_JOB__|${nonce}|${cwdB64}|${codeB64}\n`)
      } catch (err) {
        this.dead = true
        this.activeJob = null
        this.busy = false
        job.finish({ ok: false, exitCode: -1, error: String(err?.message || err) })
      }
    })
  }

  dispose() {
    this.dead = true
    try { this.proc?.stdin?.destroy() } catch {}
    try { this.proc?.stdout?.destroy() } catch {}
    try { this.proc?.stderr?.destroy() } catch {}
    try { this.proc?.kill('SIGKILL') } catch {}
    try { this.proc?.unref() } catch {}
    if (this.proc?.pid) killTree(this.proc.pid)
  }
}

class WarmPwshPool {
  constructor() {
    this.workers = []
    this.disposed = false
    this.exitHookInstalled = false
    this._waiters = []
  }

  _installExitHook() {
    if (this.exitHookInstalled) return
    this.exitHookInstalled = true
    process.once('exit', () => {
      for (const w of this.workers) {
        try { w.proc?.kill('SIGKILL') } catch {}
      }
      this.workers = []
      namedSessionManager.disposeAllSync()
      pythonPool.dispose()
      pythonSessionManager.disposeAllSync()
      bgJobManager.disposeAllSync()
    })
  }

  warmUp() {
    if (this.disposed) return
    this._installExitHook()
    this.workers = this.workers.filter((w) => !w.dead)
    if (this.workers.length === 0) {
      this.workers.push(new WarmPwshWorker())
    }
  }

  /**
   * Spawn up to `n` workers, wait until they are ready, and absorb the cost of
   * the very first command (a fresh pwsh compiles its boot script on the first
   * job: ~350 ms, versus ~15 ms afterwards). Used before a batch so N concurrent
   * tasks reuse N already-warm shells instead of paying N cold starts.
   */
  async ensureWarm(n) {
    if (this.disposed) return
    this._installExitHook()
    this.workers = this.workers.filter((w) => !w.dead)
    const want = Math.max(1, Math.min(Number(n) || 1, MAX_WARM_WORKERS))
    while (this.workers.length < want) this.workers.push(new WarmPwshWorker())
    await Promise.all(this.workers.filter((w) => !w.dead).map(async (w) => {
      await w.waitReady().catch(() => {})
      // A real job may already have claimed this worker while we were waiting for
      // it to become ready (the prewarm at import time races with the very first
      // call). Warming a busy worker would run a second job on the same shell and
      // orphan the first one — never do that; the real job warms it anyway.
      if (w.warmed || w.dead || w.busy) return
      w.warmed = true
      try { await w.run('1', { timeoutMs: 15_000, idleTimeoutMs: 15_000 }) } catch {}
    }))
  }

  _notifyFree() {
    const waiters = this._waiters
    this._waiters = []
    for (const fn of waiters) {
      try { fn() } catch {}
    }
  }

  async run(code, opts) {
    this._installExitHook()
    const deadline = Date.now() + Math.max(1000, Number(opts?.timeoutMs) || 30_000)
    let worker = null
    let isOverflow = false
    for (;;) {
      this.workers = this.workers.filter((w) => !w.dead)
      worker = this.workers.find((w) => !w.busy && w.ready)
      if (worker) {
        worker.busy = true
        stats.warmHits++
        break
      }
      worker = this.workers.find((w) => !w.busy)
      if (worker) {
        worker.busy = true
        break
      }
      if (this.workers.length < MAX_WARM_WORKERS) {
        worker = new WarmPwshWorker()
        worker.busy = true
        this.workers.push(worker)
        break
      }
      if (Date.now() >= deadline) {
        // Still nothing free after the caller's budget: isolate the overflow so
        // a stuck warm worker cannot block this call forever.
        worker = new WarmPwshWorker()
        worker.busy = true
        isOverflow = true
        break
      }
      // Queue behind the busy warm workers instead of paying a cold start.
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 250)
        this._waiters.push(() => { clearTimeout(timer); resolve() })
      })
    }
    try {
      return await worker.run(code, opts)
    } finally {
      this._notifyFree()
      if (isOverflow) {
        worker.dispose()
      } else if (worker.dead && !this.disposed) {
        this.workers = this.workers.filter((w) => !w.dead)
        if (this.workers.length === 0) this.workers.push(new WarmPwshWorker())
      } else if (!worker.busy && !worker.dead && worker.lastRssMB >= MAX_WARM_RSS_MB && !this.disposed) {
        worker.dispose()
        stats.memRecycled++
        this.workers = this.workers.filter((w) => !w.dead)
        if (this.workers.length === 0) this.workers.push(new WarmPwshWorker())
      }
    }
  }

  dispose() {
    this.disposed = true
    for (const w of this.workers) w.dispose()
    this.workers = []
  }
}

// ============================================================================
// 2. Stateful Named Sessions (`session: "name"`, 10-min idle auto-GC)
// ============================================================================
class NamedSessionManager {
  constructor() {
    this.sessions = new Map()
    this.gcTimer = null
  }

  _ensureGc() {
    if (this.gcTimer) return
    this.gcTimer = setInterval(() => {
      const now = Date.now()
      for (const [name, entry] of this.sessions.entries()) {
        if (!entry.worker.busy && now - entry.lastUsedAt > SESSION_IDLE_TTL_MS) {
          entry.worker.dispose()
          this.sessions.delete(name)
        }
      }
      if (this.sessions.size === 0 && this.gcTimer) {
        clearInterval(this.gcTimer)
        this.gcTimer = null
      }
    }, 60_000)
    if (this.gcTimer.unref) this.gcTimer.unref()
  }

  _normalize(name) {
    return String(name || '').trim().replace(/[^\w.-]/g, '_').slice(0, 48)
  }

  _evictIfFull() {
    if (this.sessions.size < MAX_NAMED_SESSIONS) return
    let oldestName = null
    let oldestTs = Infinity
    for (const [k, v] of this.sessions.entries()) {
      if (!v.worker.busy && v.lastUsedAt < oldestTs) {
        oldestTs = v.lastUsedAt
        oldestName = k
      }
    }
    if (oldestName) {
      this.sessions.get(oldestName)?.worker?.dispose()
      this.sessions.delete(oldestName)
    }
  }

  async run(rawName, code, opts, { explicitCwd = false, reset = false } = {}) {
    pwshPool._installExitHook()
    const name = this._normalize(rawName)
    if (!name) return { ok: false, error: 'Invalid session name' }

    if (reset && this.sessions.has(name)) {
      this.sessions.get(name).worker.dispose()
      this.sessions.delete(name)
    }

    let entry = this.sessions.get(name)
    let isNew = false
    if (!entry || entry.worker.dead) {
      if (entry) this.sessions.delete(name)
      this._evictIfFull()
      entry = {
        name,
        worker: new WarmPwshWorker(),
        lastUsedAt: Date.now(),
        createdAt: Date.now(),
        calls: 0,
        queue: Promise.resolve(),
      }
      this.sessions.set(name, entry)
      this._ensureGc()
      isNew = true
    } else {
      stats.sessionHits++
    }

    const task = async () => {
      if (entry.worker.dead) {
        entry.worker = new WarmPwshWorker()
        isNew = true
      }
      entry.lastUsedAt = Date.now()
      entry.calls++
      // Preserve session cwd across turns unless explicitly specified or brand-new session
      const passCwd = (explicitCwd || isNew) ? (opts.cwd || process.cwd()) : ''
      const res = await entry.worker.run(code, { ...opts, cwd: passCwd, sessionName: name })
      entry.lastUsedAt = Date.now()
      if (entry.worker.dead) this.sessions.delete(name)
      return res
    }

    const p = entry.queue.then(task, task)
    entry.queue = p.catch(() => {})
    return p
  }

  close(rawName) {
    const name = this._normalize(rawName)
    const entry = this.sessions.get(name)
    if (!entry) return { ok: true, op: 'session_close', session: name, existed: false }
    entry.worker.dispose()
    this.sessions.delete(name)
    return { ok: true, op: 'session_close', session: name, existed: true }
  }

  list() {
    const now = Date.now()
    const list = []
    for (const [name, e] of this.sessions.entries()) {
      list.push({
        session: name,
        lang: 'pwsh',
        busy: Boolean(e.worker.busy),
        ready: Boolean(e.worker.ready),
        rssMB: e.worker.lastRssMB || null,
        calls: e.calls,
        idleSec: Math.round((now - e.lastUsedAt) / 1000),
      })
    }
    return { ok: true, op: 'sessions', count: list.length, sessions: list }
  }

  disposeAllSync() {
    if (this.gcTimer) { clearInterval(this.gcTimer); this.gcTimer = null }
    for (const e of this.sessions.values()) {
      try { e.worker.dispose() } catch {}
    }
    this.sessions.clear()
  }
}

// ============================================================================
// 2B. Warm Persistent Python Kernel Pool & Stateful Python Sessions
// ============================================================================
const WARM_PYTHON_BOOT_SCRIPT = [
  'import sys, os, io, gc, base64, traceback, contextlib',
  '_EMBER_STATEFUL = (os.environ.pop("EMBER_PY_STATEFUL", "0") == "1")',
  '_real_in = sys.stdin',
  '_real_out = sys.stdout',
  '_real_err = sys.stderr',
  'try:',
  '    _real_in.reconfigure(encoding="utf-8", errors="replace")',
  '    _real_out.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)',
  '    _real_err.reconfigure(encoding="utf-8", errors="replace", line_buffering=True)',
  'except Exception:',
  '    pass',
  '_ember_rss_fn = None',
  'if sys.platform == "win32":',
  '    try:',
  '        import ctypes',
  '        from ctypes import wintypes',
  '        class _PMC(ctypes.Structure):',
  '            _fields_ = [',
  '                ("cb", wintypes.DWORD),',
  '                ("PageFaultCount", wintypes.DWORD),',
  '                ("PeakWorkingSetSize", ctypes.c_size_t),',
  '                ("WorkingSetSize", ctypes.c_size_t),',
  '                ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),',
  '                ("QuotaPagedPoolUsage", ctypes.c_size_t),',
  '                ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),',
  '                ("QuotaNonPagedPoolUsage", ctypes.c_size_t),',
  '                ("PagefileUsage", ctypes.c_size_t),',
  '                ("PeakPagefileUsage", ctypes.c_size_t),',
  '            ]',
  '        _k32 = ctypes.windll.kernel32',
  '        _k32.GetCurrentProcess.restype = wintypes.HANDLE',
  '        _k32.K32GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD]',
  '        _k32.K32GetProcessMemoryInfo.restype = wintypes.BOOL',
  '        _proc_h = _k32.GetCurrentProcess()',
  '        _pmc = _PMC()',
  '        _pmc.cb = ctypes.sizeof(_PMC)',
  '        def _win_rss_kb():',
  '            try:',
  '                if _k32.K32GetProcessMemoryInfo(_proc_h, ctypes.byref(_pmc), _pmc.cb):',
  '                    return int(_pmc.WorkingSetSize // 1024)',
  '            except Exception:',
  '                pass',
  '            return 0',
  '        _ember_rss_fn = _win_rss_kb',
  '    except Exception:',
  '        _ember_rss_fn = lambda: 0',
  'else:',
  '    try:',
  '        import resource',
  '        _ember_rss_fn = lambda: int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)',
  '    except Exception:',
  '        _ember_rss_fn = lambda: 0',
  'class _EmberStream:',
  '    def __init__(self, target):',
  '        self._t = target',
  '        self.encoding = "utf-8"',
  '        self.errors = "replace"',
  '    def write(self, s):',
  '        if not s:',
  '            return 0',
  '        if isinstance(s, bytes):',
  '            s = s.decode("utf-8", errors="replace")',
  '        n = self._t.write(s)',
  '        self._t.flush()',
  '        return n',
  '    def writelines(self, lines):',
  '        for l in lines:',
  '            self.write(l)',
  '    def flush(self):',
  '        self._t.flush()',
  '    def isatty(self):',
  '        return False',
  '    def fileno(self):',
  '        return self._t.fileno()',
  '    @property',
  '    def buffer(self):',
  '        return getattr(self._t, "buffer", None)',
  '_base_sys_path = list(sys.path)',
  '_stateful_ns = {"__name__": "__main__", "__builtins__": __builtins__}',
  '_job_count = 0',
  'sys.argv = ["<ember>"]',
  '_real_out.write("__EMBER_PY_READY__\\n")',
  '_real_out.flush()',
  'while True:',
  '    _line = _real_in.readline()',
  '    if not _line:',
  '        break',
  '    _line = _line.rstrip("\\r\\n")',
  '    if not _line.startswith("__EMBER_PY_JOB__|"):',
  '        continue',
  '    _parts = _line.split("|", 3)',
  '    if len(_parts) < 4:',
  '        continue',
  '    _nonce = _parts[1]',
  '    _cwd = base64.b64decode(_parts[2]).decode("utf-8", errors="replace")',
  '    _code = base64.b64decode(_parts[3]).decode("utf-8", errors="replace")',
  '    _ec = 0',
  '    _out_proxy = _EmberStream(_real_out)',
  '    _err_proxy = _EmberStream(_real_err)',
  '    _saved_stdin = sys.stdin',
  '    _saved_path = None',
  '    _ns = None',
  '    try:',
  '        if _cwd and os.path.isdir(_cwd):',
  '            os.chdir(_cwd)',
  '        _cur_dir = os.getcwd()',
  '        if _EMBER_STATEFUL:',
  '            _ns = _stateful_ns',
  '            if not sys.path or sys.path[0] != _cur_dir:',
  '                sys.path.insert(0, _cur_dir)',
  '        else:',
  '            _saved_path = list(sys.path)',
  '            sys.path[:] = [_cur_dir] + [p for p in _base_sys_path if p != _cur_dir]',
  '            sys.argv = ["<ember>"]',
  '            _ns = {"__name__": "__main__", "__builtins__": __builtins__}',
  '        sys.stdin = io.StringIO("")',
  '        with contextlib.redirect_stdout(_out_proxy), contextlib.redirect_stderr(_err_proxy):',
  '            try:',
  '                _compiled = compile(_code, "<ember>", "exec")',
  '                exec(_compiled, _ns)',
  '            except SystemExit as _se:',
  '                if _se.code is None:',
  '                    _ec = 0',
  '                elif isinstance(_se.code, int):',
  '                    _ec = int(_se.code)',
  '                else:',
  '                    _ec = 1',
  '                    _err_proxy.write(str(_se.code) + "\\n")',
  '            except BaseException as _ex:',
  '                _ec = 1',
  '                _tb = sys.exc_info()[2]',
  '                if isinstance(_ex, SyntaxError):',
  '                    traceback.print_exception(type(_ex), _ex, None, file=_err_proxy)',
  '                else:',
  '                    if _tb is not None and _tb.tb_next is not None:',
  '                        _tb = _tb.tb_next',
  '                    traceback.print_exception(type(_ex), _ex, _tb, file=_err_proxy)',
  '    except BaseException:',
  '        _ec = 1',
  '        _err_proxy.write(traceback.format_exc())',
  '    finally:',
  '        sys.stdin = _saved_stdin',
  '        if not _EMBER_STATEFUL:',
  '            if _saved_path is not None:',
  '                sys.path[:] = _saved_path',
  '            if _ns is not None:',
  '                _ns.clear()',
  '                _ns = None',
  '            _job_count += 1',
  '            if _job_count % 5 == 0:',
  '                gc.collect()',
  '    _rss_kb = _ember_rss_fn() if _ember_rss_fn else 0',
  '    _real_err.flush()',
  '    _real_err.write("__EMBER_PY_ERR_DONE__|" + _nonce + "\\n")',
  '    _real_err.flush()',
  '    _real_out.flush()',
  '    _real_out.write("__EMBER_PY_DONE__|" + _nonce + "|" + str(_ec) + "|" + str(_rss_kb) + "\\n")',
  '    _real_out.flush()',
].join('\n')

class WarmPythonWorker {
  constructor({ pythonBin = 'python', binKey = 'python', venvDir = null, stateful = false } = {}) {
    this.pythonBin = pythonBin
    this.binKey = binKey
    this.venvDir = venvDir
    this.stateful = Boolean(stateful)
    this.proc = null
    this.ready = false
    this.busy = false
    this.dead = false
    this.readyWaiters = []
    this.activeJob = null
    this.buf = ''
    this.errBuf = ''
    this.lastRssMB = 0
    this.lastUsedAt = Date.now()
    this.calls = 0
    this._spawn()
  }

  _spawn() {
    stats.coldSpawns++
    stats.pythonColdSpawns++
    const childEnv = {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      PYTHONUNBUFFERED: '1',
      EMBER_PY_STATEFUL: this.stateful ? '1' : '0',
    }
    delete childEnv.ELECTRON_RUN_AS_NODE
    const proc = spawn(this.pythonBin, ['-u', '-X', 'utf8', '-c', WARM_PYTHON_BOOT_SCRIPT], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    })
    this.proc = proc
    proc.stdout.setEncoding('utf8')
    proc.stderr.setEncoding('utf8')
    proc.stdin.on('error', () => {})

    proc.on('error', (err) => {
      this.dead = true
      this.ready = false
      const msg = String(err?.message || err)
      const w = this.readyWaiters.splice(0)
      for (const fn of w) fn(new Error(`Warm python spawn error (${this.pythonBin}): ${msg}`))
      if (this.activeJob) {
        const job = this.activeJob
        this.activeJob = null
        this.busy = false
        job.stderr = appendCapped(job.stderr, msg)
        job.finish({ ok: false, exitCode: -1, error: msg })
      }
    })

    proc.stdout.on('data', (chunk) => {
      this.buf = appendCapped(this.buf, chunk)
      if (this.ready && this.activeJob) this.activeJob.touch()
      this._drainStdout()
    })

    proc.stderr.on('data', (chunk) => {
      this.errBuf = appendCapped(this.errBuf, chunk)
      if (this.ready && this.activeJob) this.activeJob.touch()
      this._drainStderr()
    })

    proc.on('close', (code) => {
      this.dead = true
      this.ready = false
      const bootErr = this.errBuf.trim()
      const w = this.readyWaiters.splice(0)
      for (const fn of w) {
        fn(new Error(`Warm python worker exited before ready (code=${code})${bootErr ? ': ' + bootErr.slice(0, 300) : ''}`))
      }
      if (this.activeJob) {
        const job = this.activeJob
        this.activeJob = null
        this.busy = false
        if (this.buf) {
          job.stdout = appendCapped(job.stdout, this.buf)
          this.buf = ''
        }
        if (this.errBuf) {
          job.stderr = appendCapped(job.stderr, this.errBuf)
          this.errBuf = ''
        }
        const realCode = typeof code === 'number' && Number.isFinite(code) ? code : -1
        job.finish({ ok: realCode === 0, exitCode: realCode })
      }
    })
  }

  _tryCompleteJob(job) {
    if (!job || !job.stdoutDone) return
    if (job.stderrDone) {
      if (job.errGraceTimer) { clearTimeout(job.errGraceTimer); job.errGraceTimer = null }
      if (this.activeJob === job) {
        this.activeJob = null
        this.busy = false
      }
      this.lastUsedAt = Date.now()
      job.finish({ ok: job.ec === 0, exitCode: job.ec })
      return
    }
    if (!job.errGraceTimer) {
      job.errGraceTimer = setTimeout(() => {
        job.errGraceTimer = null
        if (this.errBuf) {
          const errMarker = `__EMBER_PY_ERR_DONE__|${job.nonce}`
          const eIdx = this.errBuf.indexOf(errMarker)
          if (eIdx >= 0) {
            job.stderr = appendCapped(job.stderr, this.errBuf.slice(0, eIdx))
            this.errBuf = this.errBuf.slice(eIdx + errMarker.length).replace(/^\r?\n/, '')
          } else {
            job.stderr = appendCapped(job.stderr, this.errBuf)
            this.errBuf = ''
          }
        }
        if (this.activeJob === job) {
          this.activeJob = null
          this.busy = false
        }
        this.lastUsedAt = Date.now()
        job.finish({ ok: job.ec === 0, exitCode: job.ec })
      }, 60)
    }
  }

  _drainStdout() {
    if (!this.ready) {
      const idx = this.buf.indexOf('__EMBER_PY_READY__')
      if (idx >= 0) {
        this.ready = true
        this.buf = this.buf.slice(idx + '__EMBER_PY_READY__'.length).replace(/^\r?\n/, '')
        this.errBuf = ''
        const w = this.readyWaiters.splice(0)
        for (const fn of w) fn(null)
      }
    }
    const job = this.activeJob
    if (!job || job.stdoutDone) return
    const marker = `__EMBER_PY_DONE__|${job.nonce}|`
    const idx = this.buf.indexOf(marker)
    if (idx >= 0) {
      const after = this.buf.slice(idx + marker.length)
      const nlIdx = after.indexOf('\n')
      if (nlIdx >= 0) {
        const tailChunk = this.buf.slice(0, idx)
        job.stdout = appendCapped(job.stdout, tailChunk)
        safeEmit(job, tailChunk, 'stdout')
        const metaLine = after.slice(0, nlIdx).replace(/\r$/, '')
        const parts = metaLine.split('|')
        const ec = Number(parts[0])
        const rssKB = parts[1] ? Number(parts[1]) : 0
        if (rssKB > 0) this.lastRssMB = +(rssKB / 1024).toFixed(1)
        this.buf = after.slice(nlIdx + 1)
        job.ec = Number.isFinite(ec) ? ec : 0
        job.stdoutDone = true
        this._tryCompleteJob(job)
        return
      }
    }
    if (this.buf.length > 96) {
      const flushLen = this.buf.length - 96
      const chunk = this.buf.slice(0, flushLen)
      job.stdout = appendCapped(job.stdout, chunk)
      safeEmit(job, chunk, 'stdout')
      this.buf = this.buf.slice(flushLen)
      job.touch()
    }
  }

  _drainStderr() {
    const job = this.activeJob
    if (!job || job.stderrDone) return
    const marker = `__EMBER_PY_ERR_DONE__|${job.nonce}`
    const idx = this.errBuf.indexOf(marker)
    if (idx >= 0) {
      const after = this.errBuf.slice(idx + marker.length)
      const nlIdx = after.indexOf('\n')
      if (nlIdx >= 0) {
        job.stderr = appendCapped(job.stderr, this.errBuf.slice(0, idx))
        this.errBuf = after.slice(nlIdx + 1)
        job.stderrDone = true
        this._tryCompleteJob(job)
        return
      }
    }
    if (this.errBuf.length > 96) {
      const flushLen = this.errBuf.length - 96
      const chunk = this.errBuf.slice(0, flushLen)
      job.stderr = appendCapped(job.stderr, chunk)
      safeEmit(job, chunk, 'stderr')
      this.errBuf = this.errBuf.slice(flushLen)
      job.touch()
    }
  }

  waitReady(timeoutMs = 10_000) {
    if (this.ready) return Promise.resolve()
    if (this.dead) return Promise.reject(new Error('Python worker dead'))
    return new Promise((resolve, reject) => {
      let settled = false
      const onReady = (err) => {
        if (settled) return
        settled = true
        clearTimeout(t)
        if (err) reject(err)
        else resolve()
      }
      const t = setTimeout(() => {
        if (settled) return
        settled = true
        const idx = this.readyWaiters.indexOf(onReady)
        if (idx >= 0) this.readyWaiters.splice(idx, 1)
        this.dispose()
        reject(new Error(`Warm python worker boot timeout (${this.pythonBin})`))
      }, timeoutMs)
      this.readyWaiters.push(onReady)
    })
  }

  async run(code, { cwd = '', timeoutMs = 30_000, idleTimeoutMs = 20_000, maxLines = 100, maxChars = 8000, sessionName = null, onOutput = null, signal = null } = {}) {
    this.busy = true
    const t0 = performance.now()
    try {
      await this.waitReady()
    } catch (err) {
      this.busy = false
      return {
        ok: false,
        lang: 'python',
        warm: true,
        pythonBin: this.pythonBin,
        ...(this.venvDir ? { venv: this.venvDir } : {}),
        ...(sessionName ? { session: sessionName } : {}),
        exitCode: -1,
        error: String(err?.message || err),
        ms: Math.round(performance.now() - t0),
        output: '',
      }
    }
    if (this.dead) {
      this.busy = false
      return {
        ok: false,
        lang: 'python',
        warm: true,
        pythonBin: this.pythonBin,
        exitCode: -1,
        error: 'Python worker dead',
        ms: Math.round(performance.now() - t0),
        output: '',
      }
    }
    this.calls++
    const nonce = crypto.randomBytes(6).toString('hex')

    return new Promise((resolve) => {
      let settled = false
      let totalTimer = null
      let idleTimer = null

      const job = {
        nonce,
        stdout: '',
        stderr: '',
        ec: 0,
        stdoutDone: false,
        stderrDone: false,
        errGraceTimer: null,
        onOutput: typeof onOutput === 'function' ? onOutput : null,
        touch: () => {
          if (idleTimeoutMs > 0) {
            clearTimeout(idleTimer)
            idleTimer = setTimeout(() => onTimeout('idle'), idleTimeoutMs)
          }
        },
        finish: (meta) => {
          if (settled) return
          settled = true
          clearTimeout(totalTimer)
          clearTimeout(idleTimer)
          if (job.errGraceTimer) { clearTimeout(job.errGraceTimer); job.errGraceTimer = null }
          if (signal && onAbort) signal.removeEventListener('abort', onAbort)
          const ms = Math.round(performance.now() - t0)
          stats.totalMs += ms
          const formatted = formatStreams(job.stdout, job.stderr, { maxLines, maxChars, errorText: meta.error })
          resolve({
            ok: Boolean(meta.ok),
            lang: 'python',
            warm: true,
            pythonBin: this.pythonBin,
            ...(this.venvDir ? { venv: this.venvDir } : {}),
            ...(sessionName ? { session: sessionName } : {}),
            ...(this.lastRssMB ? { rssMB: this.lastRssMB } : {}),
            exitCode: meta.exitCode ?? 0,
            ...(meta.error ? { error: meta.error } : {}),
            timedOut: Boolean(meta.timedOut),
            timeoutReason: meta.timeoutReason || null,
            ...(meta.cancelled ? cancelledFields(meta.cancelReason) : {}),
            ms,
            output: formatted.output,
            ...(formatted.stderr ? { stderr: formatted.stderr } : {}),
            truncated: formatted.truncated,
            totalLines: formatted.totalLines,
            fullLogPath: formatted.fullLogPath,
          })
        },
      }

      const onTimeout = (reason) => {
        if (settled) return
        stats.timeoutsKilled++
        this.activeJob = null
        this.busy = false
        this.dead = true
        if (this.buf) { job.stdout = appendCapped(job.stdout, this.buf); this.buf = '' }
        if (this.errBuf) { job.stderr = appendCapped(job.stderr, this.errBuf); this.errBuf = '' }
        killTree(this.proc?.pid)
        job.finish({
          ok: false,
          exitCode: 124,
          timedOut: true,
          timeoutReason: reason === 'idle' ? `无输出空闲超时 (${idleTimeoutMs}ms)` : `总超时 (${timeoutMs}ms)`,
        })
      }

      const onAbort = () => {
        if (settled) return
        stats.cancelled++
        this.activeJob = null
        this.busy = false
        this.dead = true
        if (this.buf) { job.stdout = appendCapped(job.stdout, this.buf); this.buf = '' }
        if (this.errBuf) { job.stderr = appendCapped(job.stderr, this.errBuf); this.errBuf = '' }
        killTree(this.proc?.pid)
        job.finish({ ok: false, exitCode: 130, cancelled: true, cancelReason: abortReasonText(signal) })
      }

      this.activeJob = job
      totalTimer = setTimeout(() => onTimeout('total'), timeoutMs)
      job.touch()

      if (signal) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      const cwdB64 = Buffer.from(String(cwd || ''), 'utf8').toString('base64')
      const codeB64 = Buffer.from(String(code || ''), 'utf8').toString('base64')
      try {
        this.proc.stdin.write(`__EMBER_PY_JOB__|${nonce}|${cwdB64}|${codeB64}\n`)
      } catch (err) {
        this.dead = true
        this.activeJob = null
        this.busy = false
        job.finish({ ok: false, exitCode: -1, error: String(err?.message || err) })
      }
    })
  }

  dispose() {
    this.dead = true
    try { this.proc?.stdin?.destroy() } catch {}
    try { this.proc?.stdout?.destroy() } catch {}
    try { this.proc?.stderr?.destroy() } catch {}
    try { this.proc?.kill('SIGKILL') } catch {}
    try { this.proc?.unref() } catch {}
    if (this.proc?.pid) killTree(this.proc.pid)
  }
}

class WarmPythonPool {
  constructor() {
    this.pools = new Map() // binKey -> WarmPythonWorker[]
    this.disposed = false
    this.gcTimer = null
  }

  _ensureGc() {
    if (this.gcTimer) return
    this.gcTimer = setInterval(() => {
      const now = Date.now()
      let total = 0
      for (const [key, list] of this.pools.entries()) {
        const kept = []
        for (const w of list) {
          if (w.dead) continue
          if (!w.busy && w.lastRssMB >= MAX_WARM_RSS_MB) {
            w.dispose()
            stats.memRecycled++
            continue
          }
          if (!w.busy && now - w.lastUsedAt > PYTHON_POOL_IDLE_TTL_MS) {
            w.dispose()
            continue
          }
          kept.push(w)
        }
        if (kept.length === 0) this.pools.delete(key)
        else { this.pools.set(key, kept); total += kept.length }
      }
      if (total === 0 && this.gcTimer) {
        clearInterval(this.gcTimer)
        this.gcTimer = null
      }
    }, 60_000)
    if (this.gcTimer.unref) this.gcTimer.unref()
  }

  _totalLive() {
    let n = 0
    for (const list of this.pools.values()) {
      for (const w of list) if (!w.dead) n++
    }
    return n
  }

  _evictLruIdle() {
    let oldest = null
    let oldestKey = null
    let oldestTs = Infinity
    for (const [key, list] of this.pools.entries()) {
      for (const w of list) {
        if (!w.dead && !w.busy && w.lastUsedAt < oldestTs) {
          oldestTs = w.lastUsedAt
          oldest = w
          oldestKey = key
        }
      }
    }
    if (oldest && oldestKey) {
      oldest.dispose()
      const next = (this.pools.get(oldestKey) || []).filter((w) => w !== oldest && !w.dead)
      if (next.length === 0) this.pools.delete(oldestKey)
      else this.pools.set(oldestKey, next)
    }
  }

  liveCount() {
    let n = 0
    for (const list of this.pools.values()) {
      for (const w of list) if (!w.dead && w.ready) n++
    }
    return n
  }

  maxRssMB() {
    let m = 0
    for (const list of this.pools.values()) {
      for (const w of list) if (!w.dead && w.lastRssMB > m) m = w.lastRssMB
    }
    return m
  }

  async run(code, opts = {}) {
    pwshPool._installExitHook()
    this.disposed = false
    const pyInfo = resolvePythonBin({ cwd: opts.cwd, pythonBin: opts.pythonBin })
    let list = (this.pools.get(pyInfo.key) || []).filter((w) => !w.dead)
    this.pools.set(pyInfo.key, list)

    let worker = list.find((w) => !w.busy && w.ready)
    let isOverflow = false
    if (worker) {
      worker.busy = true
      stats.warmHits++
      stats.pythonWarmHits++
    } else {
      worker = list.find((w) => !w.busy)
      if (worker) {
        worker.busy = true
      } else if (list.length < MAX_WARM_PYTHON_PER_BIN) {
        if (this._totalLive() >= MAX_WARM_PYTHON_WORKERS) this._evictLruIdle()
        worker = new WarmPythonWorker({
          pythonBin: pyInfo.bin,
          binKey: pyInfo.key,
          venvDir: pyInfo.venvDir,
          stateful: false,
        })
        worker.busy = true
        list.push(worker)
        this._ensureGc()
      } else {
        await new Promise((r) => setTimeout(r, 40))
        list = (this.pools.get(pyInfo.key) || []).filter((w) => !w.dead)
        worker = list.find((w) => !w.busy)
        if (worker) {
          worker.busy = true
          if (worker.ready) { stats.warmHits++; stats.pythonWarmHits++ }
        } else {
          worker = new WarmPythonWorker({
            pythonBin: pyInfo.bin,
            binKey: pyInfo.key,
            venvDir: pyInfo.venvDir,
            stateful: false,
          })
          worker.busy = true
          isOverflow = true
        }
      }
    }

    try {
      return await worker.run(code, opts)
    } finally {
      worker.lastUsedAt = Date.now()
      if (isOverflow) {
        worker.dispose()
      } else if (worker.dead) {
        const cleaned = (this.pools.get(pyInfo.key) || []).filter((w) => !w.dead)
        if (cleaned.length === 0) this.pools.delete(pyInfo.key)
        else this.pools.set(pyInfo.key, cleaned)
      } else if (!worker.busy && worker.lastRssMB >= MAX_WARM_RSS_MB) {
        worker.dispose()
        stats.memRecycled++
        const cleaned = (this.pools.get(pyInfo.key) || []).filter((w) => !w.dead)
        if (cleaned.length === 0) this.pools.delete(pyInfo.key)
        else this.pools.set(pyInfo.key, cleaned)
      }
    }
  }

  dispose() {
    this.disposed = true
    if (this.gcTimer) { clearInterval(this.gcTimer); this.gcTimer = null }
    for (const list of this.pools.values()) {
      for (const w of list) w.dispose()
    }
    this.pools.clear()
  }
}

class PythonSessionManager {
  constructor() {
    this.sessions = new Map() // `${binKey}::${name}` -> entry
    this.gcTimer = null
  }

  _ensureGc() {
    if (this.gcTimer) return
    this.gcTimer = setInterval(() => {
      const now = Date.now()
      for (const [key, entry] of this.sessions.entries()) {
        if (!entry.worker.busy && now - entry.lastUsedAt > SESSION_IDLE_TTL_MS) {
          entry.worker.dispose()
          this.sessions.delete(key)
        }
      }
      if (this.sessions.size === 0 && this.gcTimer) {
        clearInterval(this.gcTimer)
        this.gcTimer = null
      }
    }, 60_000)
    if (this.gcTimer.unref) this.gcTimer.unref()
  }

  _normalize(name) {
    return String(name || '').trim().replace(/[^\w.-]/g, '_').slice(0, 48)
  }

  _evictIfFull() {
    if (this.sessions.size < MAX_PYTHON_SESSIONS) return
    let oldestKey = null
    let oldestTs = Infinity
    for (const [k, v] of this.sessions.entries()) {
      if (!v.worker.busy && v.lastUsedAt < oldestTs) {
        oldestTs = v.lastUsedAt
        oldestKey = k
      }
    }
    if (oldestKey) {
      this.sessions.get(oldestKey)?.worker?.dispose()
      this.sessions.delete(oldestKey)
    }
  }

  _findExistingByName(name) {
    let bestKey = null
    let best = null
    for (const [k, v] of this.sessions.entries()) {
      if (v.name === name && !v.worker.dead) {
        if (!best || v.lastUsedAt > best.lastUsedAt) {
          best = v
          bestKey = k
        }
      }
    }
    return best ? { key: bestKey, entry: best } : null
  }

  async run(rawName, code, opts, { explicitCwd = false, explicitPythonBin = false, reset = false } = {}) {
    pwshPool._installExitHook()
    const name = this._normalize(rawName)
    if (!name) return { ok: false, lang: 'python', error: 'Invalid session name' }

    let pyInfo
    let sessionKey
    if (!explicitCwd && !explicitPythonBin) {
      const existing = this._findExistingByName(name)
      if (existing) {
        pyInfo = {
          bin: existing.entry.worker.pythonBin,
          venvDir: existing.entry.worker.venvDir,
          key: existing.entry.worker.binKey,
        }
        sessionKey = existing.key
      }
    }
    if (!pyInfo) {
      pyInfo = resolvePythonBin({ cwd: opts.cwd, pythonBin: opts.pythonBin })
      sessionKey = `${pyInfo.key}::${name}`
    }

    if (reset && this.sessions.has(sessionKey)) {
      this.sessions.get(sessionKey).worker.dispose()
      this.sessions.delete(sessionKey)
    }

    let entry = this.sessions.get(sessionKey)
    let isNew = false
    if (!entry || entry.worker.dead) {
      if (entry) this.sessions.delete(sessionKey)
      this._evictIfFull()
      entry = {
        name,
        key: sessionKey,
        worker: new WarmPythonWorker({
          pythonBin: pyInfo.bin,
          binKey: pyInfo.key,
          venvDir: pyInfo.venvDir,
          stateful: true,
        }),
        lastUsedAt: Date.now(),
        createdAt: Date.now(),
        calls: 0,
        queue: Promise.resolve(),
      }
      this.sessions.set(sessionKey, entry)
      this._ensureGc()
      isNew = true
    } else {
      stats.sessionHits++
      stats.pythonSessionHits++
    }

    const task = async () => {
      if (entry.worker.dead) {
        entry.worker = new WarmPythonWorker({
          pythonBin: pyInfo.bin,
          binKey: pyInfo.key,
          venvDir: pyInfo.venvDir,
          stateful: true,
        })
        isNew = true
      }
      entry.lastUsedAt = Date.now()
      entry.calls++
      const passCwd = (explicitCwd || isNew) ? (opts.cwd || process.cwd()) : ''
      const res = await entry.worker.run(code, { ...opts, cwd: passCwd, sessionName: name })
      entry.lastUsedAt = Date.now()
      if (entry.worker.dead) this.sessions.delete(sessionKey)
      return res
    }

    const p = entry.queue.then(task, task)
    entry.queue = p.catch(() => {})
    return p
  }

  close(rawName) {
    const name = this._normalize(rawName)
    let closed = 0
    for (const [k, e] of [...this.sessions.entries()]) {
      if (e.name === name) {
        e.worker.dispose()
        this.sessions.delete(k)
        closed++
      }
    }
    return { ok: true, op: 'session_close', lang: 'python', session: name, existed: closed > 0, closed }
  }

  list() {
    const now = Date.now()
    const list = []
    for (const e of this.sessions.values()) {
      list.push({
        session: e.name,
        lang: 'python',
        pythonBin: e.worker.pythonBin,
        venv: e.worker.venvDir || null,
        rssMB: e.worker.lastRssMB || null,
        busy: Boolean(e.worker.busy),
        ready: Boolean(e.worker.ready),
        calls: e.calls,
        idleSec: Math.round((now - e.lastUsedAt) / 1000),
      })
    }
    return { ok: true, op: 'sessions', count: list.length, sessions: list }
  }

  disposeAllSync() {
    if (this.gcTimer) { clearInterval(this.gcTimer); this.gcTimer = null }
    for (const e of this.sessions.values()) {
      try { e.worker.dispose() } catch {}
    }
    this.sessions.clear()
  }
}

// ============================================================================
// 3. Direct & Auto-Detach Background Job Pool (`background` / `poll` / `kill`)
// ============================================================================
function buildSpawnSpec(lang, code, env = null, opts = {}) {
  let bin = ''
  let args = []
  let stdinPayload = null
  let tempFile = null
  const childEnv = { ...process.env, ...(env && typeof env === 'object' ? env : {}) }

  if (lang === 'pwsh' || lang === 'powershell' || lang === 'ps' || lang === 'sh' || lang === 'posix' || lang === 'bash' || lang === 'builtin') {
    bin = PWSH_BIN.bin
    delete childEnv.ELECTRON_RUN_AS_NODE
    const wrapped = [
      'try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}',
      '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      '$ProgressPreference = "SilentlyContinue"',
      code,
    ].join('\n')
    args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(wrapped, 'utf16le').toString('base64')]
  } else if (lang === 'node') {
    bin = process.execPath
    childEnv.ELECTRON_RUN_AS_NODE = '1'
    if (/(?:^|\r?\n)\s*(?:import\s+[\w*{'"`]|export\s+(?:default|const|let|var|function|class|\{|async\s+function)|await\s+)/.test(code)) {
      fs.mkdirSync(TMP_DIR, { recursive: true })
      tempFile = path.join(TMP_DIR, `ember-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.mjs`)
      fs.writeFileSync(tempFile, code, 'utf8')
      args = [tempFile]
    } else {
      args = ['-']
      stdinPayload = code
    }
  } else if (lang === 'python' || lang === 'py') {
    const pyInfo = resolvePythonBin({ cwd: opts.cwd, pythonBin: opts.pythonBin })
    bin = pyInfo.bin
    delete childEnv.ELECTRON_RUN_AS_NODE
    childEnv.PYTHONIOENCODING = 'utf-8'
    childEnv.PYTHONUTF8 = '1'
    args = ['-u', '-X', 'utf8', '-']
    stdinPayload = code
  } else if (lang === 'cmd') {
    bin = 'cmd.exe'
    args = ['/d', '/s', '/c', `chcp 65001 >nul & ${code}`]
  } else {
    throw new Error(`Unsupported lang: ${lang}`)
  }

  return { bin, args, stdinPayload, tempFile, childEnv }
}

class BgJobManager {
  constructor() {
    this.jobs = new Map()
    this.gcTimer = null
  }

  _ensureGc() {
    if (this.gcTimer) return
    this.gcTimer = setInterval(() => {
      const now = Date.now()
      for (const [id, job] of this.jobs.entries()) {
        if (!job.running && job.endedAt && now - job.endedAt > BG_JOB_DONE_TTL_MS) {
          this.jobs.delete(id)
        }
      }
      if (this.jobs.size === 0 && this.gcTimer) {
        clearInterval(this.gcTimer)
        this.gcTimer = null
      }
    }, 60_000)
    if (this.gcTimer.unref) this.gcTimer.unref()
  }

  _pruneFinished() {
    if (this.jobs.size < MAX_BG_JOBS) return
    const finished = [...this.jobs.values()]
      .filter((j) => !j.running)
      .sort((a, b) => (a.endedAt || 0) - (b.endedAt || 0))
    for (const j of finished) {
      this.jobs.delete(j.id)
      if (this.jobs.size < MAX_BG_JOBS) break
    }
  }

  spawnManaged(lang, code, opts = {}) {
    pwshPool._installExitHook()
    this._pruneFinished()
    if ([...this.jobs.values()].filter((j) => j.running).length >= MAX_BG_JOBS) {
      throw new Error(`Too many concurrent background jobs (max ${MAX_BG_JOBS}); kill finished/stale jobs first`)
    }

    const spec = buildSpawnSpec(lang, code, opts.env, opts)
    const id = `job_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`
    const cwd = opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : process.cwd()
    const proc = spawn(spec.bin, spec.args, {
      cwd,
      windowsHide: true,
      env: spec.childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const job = {
      id,
      lang,
      cwd,
      pythonBin: (lang === 'python' || lang === 'py') ? spec.bin : null,
      commandPreview: String(code || '').replace(/\s+/g, ' ').slice(0, 120),
      pid: proc.pid || null,
      proc,
      tempFile: spec.tempFile,
      startedAt: Date.now(),
      t0: performance.now(),
      endedAt: null,
      running: true,
      exitCode: null,
      killed: false,
      stdout: '',
      stderr: '',
      onOutput: typeof opts.onOutput === 'function' ? opts.onOutput : null,
      waiters: new Set(),
      notify() {
        for (const fn of [...this.waiters]) {
          try { fn() } catch {}
        }
      },
    }

    proc.stdout.setEncoding('utf8')
    proc.stderr.setEncoding('utf8')
    proc.stdin.on('error', () => {})
    proc.stdout.on('data', (d) => { job.stdout = appendCapped(job.stdout, d); safeEmit(job, d, 'stdout'); job.notify() })
    proc.stderr.on('data', (d) => { job.stderr = appendCapped(job.stderr, d); safeEmit(job, d, 'stderr'); job.notify() })
    proc.on('error', (err) => {
      job.stderr = appendCapped(job.stderr, String(err?.message || err))
      if (job.running) {
        job.running = false
        job.exitCode = -1
        job.endedAt = Date.now()
        if (job.tempFile) { try { fs.unlinkSync(job.tempFile) } catch {} job.tempFile = null }
        job.notify()
      }
    })
    proc.on('close', (c) => {
      if (job.running) {
        job.running = false
        job.exitCode = typeof c === 'number' ? c : -1
        job.endedAt = Date.now()
        if (job.tempFile) { try { fs.unlinkSync(job.tempFile) } catch {} job.tempFile = null }
        job.notify()
      }
    })

    if (spec.stdinPayload !== null) {
      try { proc.stdin.write(spec.stdinPayload, 'utf8'); proc.stdin.end() } catch {}
    } else {
      try { proc.stdin.end() } catch {}
    }

    this._ensureGc()
    return job
  }

  async runDetachable(lang, code, {
    cwd = process.cwd(),
    timeoutMs = 30_000,
    idleTimeoutMs = 20_000,
    env = null,
    maxLines = 100,
    maxChars = 8000,
    background = false,
    detachOnTimeout = false,
    pythonBin = '',
    onOutput = null,
    signal = null,
  } = {}) {
    let job
    try {
      job = this.spawnManaged(lang, code, { cwd, env, pythonBin, onOutput })
    } catch (err) {
      return { ok: false, lang, error: String(err?.message || err) }
    }

    if (signal && signal.aborted) {
      job.killed = true
      killTree(job.pid)
      const reason = abortReasonText(signal)
      return { ok: false, lang, warm: false, exitCode: 130, ...cancelledFields(reason), ms: 0, output: '' }
    }

    if (background) {
      stats.bgStarted++
      this.jobs.set(job.id, job)
      // Brief 150ms grace window to catch instant syntax errors or ultra-fast completion
      await new Promise((resolve) => {
        if (!job.running) return resolve()
        const t = setTimeout(() => { job.waiters.delete(onDone); resolve() }, 150)
        const onDone = () => {
          if (!job.running) { clearTimeout(t); job.waiters.delete(onDone); resolve() }
        }
        job.waiters.add(onDone)
      })
      const ms = Math.round(performance.now() - job.t0)
      stats.totalMs += ms
      const formatted = formatStreams(job.stdout, job.stderr, { maxLines, maxChars })
      if (!job.running) {
        this.jobs.delete(job.id)
        return {
          ok: job.exitCode === 0,
          lang,
          warm: false,
          detached: false,
          running: false,
          exitCode: job.exitCode ?? -1,
          ms,
          output: formatted.output,
          ...(formatted.stderr ? { stderr: formatted.stderr } : {}),
          truncated: formatted.truncated,
          totalLines: formatted.totalLines,
          fullLogPath: formatted.fullLogPath,
        }
      }
      return {
        ok: true,
        lang,
        warm: false,
        ...(job.pythonBin ? { pythonBin: job.pythonBin } : {}),
        detached: true,
        running: true,
        jobId: job.id,
        pid: job.pid,
        ms,
        stdoutOffset: job.stdout.length,
        stderrOffset: job.stderr.length,
        output: formatted.output,
        ...(formatted.stderr ? { stderr: formatted.stderr } : {}),
        hint: '任务已在后台启动，可用 op="poll"（支持 waitMs）查看进度，或 op="kill" 终止。',
      }
    }

    return new Promise((resolve) => {
      let settled = false
      let totalTimer = null
      let idleTimer = null

      const cleanupTimers = () => {
        clearTimeout(totalTimer)
        clearTimeout(idleTimer)
        job.waiters.delete(onEvent)
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      }

      const finishCompleted = () => {
        if (settled) return
        settled = true
        cleanupTimers()
        const ms = Math.round(performance.now() - job.t0)
        stats.totalMs += ms
        const formatted = formatStreams(job.stdout, job.stderr, { maxLines, maxChars })
        resolve({
          ok: job.exitCode === 0,
          lang,
          warm: false,
          exitCode: job.exitCode ?? -1,
          timedOut: false,
          timeoutReason: null,
          ms,
          output: formatted.output,
          ...(formatted.stderr ? { stderr: formatted.stderr } : {}),
          truncated: formatted.truncated,
          totalLines: formatted.totalLines,
          fullLogPath: formatted.fullLogPath,
        })
      }

      const onTimeout = (reason) => {
        if (settled) return
        settled = true
        cleanupTimers()
        const ms = Math.round(performance.now() - job.t0)
        stats.totalMs += ms
        const formatted = formatStreams(job.stdout, job.stderr, { maxLines, maxChars })

        if (detachOnTimeout && job.running) {
          stats.autoDetached++
          stats.bgStarted++
          this.jobs.set(job.id, job)
          resolve({
            ok: true,
            lang,
            warm: false,
            detached: true,
            running: true,
            jobId: job.id,
            pid: job.pid,
            timedOut: false,
            detachReason: reason === 'idle' ? `等待输出超过 ${idleTimeoutMs}ms，已自动转后台继续执行` : `运行超过 ${timeoutMs}ms，已自动转后台继续执行`,
            ms,
            stdoutOffset: job.stdout.length,
            stderrOffset: job.stderr.length,
            output: formatted.output,
            ...(formatted.stderr ? { stderr: formatted.stderr } : {}),
            truncated: formatted.truncated,
            totalLines: formatted.totalLines,
            fullLogPath: formatted.fullLogPath,
            hint: '进程未被强杀，仍在后台运行；请用 op="poll"（可设 waitMs: 5000）查询进度，或 op="kill" 终止。',
          })
          return
        }

        stats.timeoutsKilled++
        job.killed = true
        killTree(job.pid)
        if (job.tempFile) { try { fs.unlinkSync(job.tempFile) } catch {} job.tempFile = null }
        resolve({
          ok: false,
          lang,
          warm: false,
          exitCode: 124,
          timedOut: true,
          timeoutReason: reason === 'idle' ? `无输出空闲超时 (${idleTimeoutMs}ms)` : `总超时 (${timeoutMs}ms)`,
          ms,
          output: formatted.output,
          ...(formatted.stderr ? { stderr: formatted.stderr } : {}),
          truncated: formatted.truncated,
          totalLines: formatted.totalLines,
          fullLogPath: formatted.fullLogPath,
        })
      }

      const touch = () => {
        if (idleTimeoutMs > 0) {
          clearTimeout(idleTimer)
          idleTimer = setTimeout(() => onTimeout('idle'), idleTimeoutMs)
        }
      }

      const onAbort = () => {
        if (settled) return
        settled = true
        stats.cancelled++
        cleanupTimers()
        job.killed = true
        killTree(job.pid)
        if (job.tempFile) { try { fs.unlinkSync(job.tempFile) } catch {} job.tempFile = null }
        const ms = Math.round(performance.now() - job.t0)
        stats.totalMs += ms
        const formatted = formatStreams(job.stdout, job.stderr, { maxLines, maxChars })
        resolve({
          ok: false,
          lang,
          warm: false,
          exitCode: 130,
          ...cancelledFields(abortReasonText(signal)),
          ms,
          output: formatted.output,
          ...(formatted.stderr ? { stderr: formatted.stderr } : {}),
          truncated: formatted.truncated,
          totalLines: formatted.totalLines,
          fullLogPath: formatted.fullLogPath,
        })
      }

      if (signal) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }

      const onEvent = () => {
        if (!job.running) finishCompleted()
        else touch()
      }

      job.waiters.add(onEvent)
      totalTimer = setTimeout(() => onTimeout('total'), timeoutMs)
      touch()
      if (!job.running) finishCompleted()
    })
  }

  async poll({ jobId = '', waitMs = 0, stdoutOffset, stderrOffset, maxLines = 100, maxChars = 8000 } = {}) {
    stats.nativeOps++
    const job = this.jobs.get(String(jobId || '').trim())
    if (!job) return { ok: false, op: 'poll', error: `Job not found: ${jobId}` }

    const hasExplicitOff = stdoutOffset !== undefined || stderrOffset !== undefined
    const sOff = Math.max(0, Number(stdoutOffset) || 0)
    const eOff = Math.max(0, Number(stderrOffset) || 0)
    const wait = Math.max(0, Math.min(15_000, Number(waitMs) || 0))
    const baseOut = hasExplicitOff ? sOff : job.stdout.length
    const baseErr = hasExplicitOff ? eOff : job.stderr.length

    if (wait > 0 && job.running && job.stdout.length <= baseOut && job.stderr.length <= baseErr) {
      await new Promise((resolve) => {
        const t = setTimeout(() => { job.waiters.delete(onEvt); resolve() }, wait)
        const onEvt = () => {
          if (!job.running || job.stdout.length > baseOut || job.stderr.length > baseErr) {
            clearTimeout(t)
            job.waiters.delete(onEvt)
            resolve()
          }
        }
        job.waiters.add(onEvt)
      })
    }

    const outSlice = job.stdout.slice(sOff)
    const errSlice = job.stderr.slice(eOff)
    const formatted = formatStreams(outSlice, errSlice, { maxLines, maxChars })
    const elapsedMs = (job.endedAt || Date.now()) - job.startedAt
    return {
      ok: job.running ? true : job.exitCode === 0,
      op: 'poll',
      jobId: job.id,
      pid: job.pid,
      lang: job.lang,
      running: job.running,
      exitCode: job.exitCode,
      killed: job.killed,
      elapsedMs,
      stdoutOffset: job.stdout.length,
      stderrOffset: job.stderr.length,
      output: formatted.output,
      ...(formatted.stderr ? { stderr: formatted.stderr } : {}),
      truncated: formatted.truncated,
      fullLogPath: formatted.fullLogPath,
    }
  }

  kill({ jobId = '' } = {}) {
    stats.nativeOps++
    const job = this.jobs.get(String(jobId || '').trim())
    if (!job) return { ok: false, op: 'kill', error: `Job not found: ${jobId}` }
    const wasRunning = job.running
    job.killed = true
    if (wasRunning && job.pid) killTree(job.pid)
    job.running = false
    if (job.exitCode === null) job.exitCode = -1
    if (!job.endedAt) job.endedAt = Date.now()
    if (job.tempFile) { try { fs.unlinkSync(job.tempFile) } catch {} job.tempFile = null }
    job.notify()
    return { ok: true, op: 'kill', jobId: job.id, pid: job.pid, wasRunning }
  }

  list() {
    stats.nativeOps++
    const now = Date.now()
    const jobs = [...this.jobs.values()].map((j) => ({
      jobId: j.id,
      pid: j.pid,
      lang: j.lang,
      running: j.running,
      exitCode: j.exitCode,
      elapsedMs: (j.endedAt || now) - j.startedAt,
      command: j.commandPreview,
    }))
    return { ok: true, op: 'jobs', count: jobs.length, running: jobs.filter((j) => j.running).length, jobs }
  }

  disposeAllSync() {
    if (this.gcTimer) { clearInterval(this.gcTimer); this.gcTimer = null }
    for (const j of this.jobs.values()) {
      if (j.running && j.pid) {
        try { killTree(j.pid) } catch {}
      }
      if (j.tempFile) { try { fs.unlinkSync(j.tempFile) } catch {} }
    }
    this.jobs.clear()
  }
}

const pwshPool = new WarmPwshPool()
const namedSessionManager = new NamedSessionManager()
const pythonPool = new WarmPythonPool()
const pythonSessionManager = new PythonSessionManager()
const bgJobManager = new BgJobManager()

// ============================================================================
// 4. Zero-Shell Native Primitives (`find` / `grep` / `ls` / `tail` / `proc` / `http` / `ports` / `json`)
// ============================================================================
function globToRegex(glob) {
  if (!glob || glob === '*') return null
  const escaped = String(glob)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(escaped, 'i')
}

async function nativeFind({ dir = process.cwd(), pattern = '', ext = '', maxResults = 100, maxDepth = 12, includeIgnored = false } = {}) {
  const t0 = performance.now()
  stats.nativeOps++
  const rx = globToRegex(pattern)
  const extNorm = ext ? (ext.startsWith('.') ? ext.toLowerCase() : '.' + ext.toLowerCase()) : ''
  const files = []
  let scannedDirs = 0
  let ops = 0
  let truncated = false

  const walk = async (cur, depth) => {
    if (depth > maxDepth || files.length >= maxResults) {
      if (files.length >= maxResults) truncated = true
      return
    }
    scannedDirs++
    let entries
    try { entries = await fsp.readdir(cur, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (files.length >= maxResults) { truncated = true; return }
      if (++ops % 32 === 0) await yieldLoop()
      if (e.isDirectory()) {
        if (!includeIgnored && DEFAULT_IGNORE_DIRS.has(e.name)) continue
        await walk(path.join(cur, e.name), depth + 1)
      } else if (e.isFile()) {
        if (extNorm && path.extname(e.name).toLowerCase() !== extNorm) continue
        if (rx && !rx.test(e.name)) continue
        const full = path.join(cur, e.name)
        let sizeKB = 0
        try { sizeKB = +((await fsp.stat(full)).size / 1024).toFixed(1) } catch {}
        files.push({ path: full, sizeKB })
      }
    }
  }
  await walk(dir, 0)
  return { ok: true, op: 'find', dir, count: files.length, scannedDirs, truncated, ms: Math.round(performance.now() - t0), files }
}

async function nativeGrep({ dir = process.cwd(), pattern = '', isRegex = false, caseSensitive = false, ext = '', maxMatches = 80, maxFileKB = 1024, includeIgnored = false } = {}) {
  const t0 = performance.now()
  stats.nativeOps++
  if (!pattern) return { ok: false, op: 'grep', error: 'pattern is required' }
  let rx
  try {
    rx = isRegex
      ? new RegExp(pattern, caseSensitive ? '' : 'i')
      : new RegExp(String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? '' : 'i')
  } catch (err) {
    return { ok: false, op: 'grep', error: `Invalid regex: ${err?.message || err}` }
  }
  const extNorm = ext ? (ext.startsWith('.') ? ext.toLowerCase() : '.' + ext.toLowerCase()) : ''
  const matches = []
  let filesScanned = 0
  let ops = 0
  let truncated = false

  const walk = async (cur, depth) => {
    if (depth > 12 || matches.length >= maxMatches) {
      if (matches.length >= maxMatches) truncated = true
      return
    }
    let entries
    try { entries = await fsp.readdir(cur, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (matches.length >= maxMatches) { truncated = true; return }
      if (++ops % 24 === 0) await yieldLoop()
      const full = path.join(cur, e.name)
      if (e.isDirectory()) {
        if (!includeIgnored && DEFAULT_IGNORE_DIRS.has(e.name)) continue
        await walk(full, depth + 1)
      } else if (e.isFile()) {
        if (extNorm && path.extname(e.name).toLowerCase() !== extNorm) continue
        let st
        try { st = await fsp.stat(full) } catch { continue }
        if (st.size === 0 || st.size > maxFileKB * 1024) continue
        let buf
        try { buf = await fsp.readFile(full) } catch { continue }
        const sniffLen = Math.min(buf.length, 512)
        let isBin = false
        for (let i = 0; i < sniffLen; i++) { if (buf[i] === 0) { isBin = true; break } }
        if (isBin) continue
        filesScanned++
        const text = buf.toString('utf8')
        if (!rx.test(text)) continue
        const lines = text.split('\n')
        for (let i = 0; i < lines.length; i++) {
          if (rx.test(lines[i])) {
            matches.push({ file: full, line: i + 1, text: lines[i].trim().slice(0, 200) })
            if (matches.length >= maxMatches) { truncated = true; return }
          }
        }
      }
    }
  }
  await walk(dir, 0)
  return { ok: true, op: 'grep', dir, pattern, filesScanned, count: matches.length, truncated, ms: Math.round(performance.now() - t0), matches }
}

async function nativeLs({ dir = process.cwd(), sort = 'name', limit = 120, hidden = true } = {}) {
  const t0 = performance.now()
  stats.nativeOps++
  let dirents
  try { dirents = await fsp.readdir(dir, { withFileTypes: true }) } catch (err) {
    return { ok: false, op: 'ls', dir, error: String(err?.message || err) }
  }
  const filtered = hidden ? dirents : dirents.filter((d) => !d.name.startsWith('.'))
  const items = await Promise.all(filtered.map(async (d) => {
    const full = path.join(dir, d.name)
    let size = 0
    let mtimeMs = 0
    try {
      const st = await fsp.stat(full)
      size = st.size
      mtimeMs = st.mtimeMs
    } catch {}
    return {
      name: d.name,
      type: d.isDirectory() ? 'dir' : (d.isSymbolicLink() ? 'link' : 'file'),
      sizeKB: d.isDirectory() ? null : +(size / 1024).toFixed(1),
      mtime: mtimeMs ? new Date(mtimeMs).toISOString().slice(0, 19).replace('T', ' ') : null,
      _size: size,
      _mtimeMs: mtimeMs,
    }
  }))
  const mode = String(sort || 'name').toLowerCase()
  if (mode === 'mtime') items.sort((a, b) => b._mtimeMs - a._mtimeMs)
  else if (mode === 'size') items.sort((a, b) => b._size - a._size)
  else items.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name))

  const cap = Math.max(1, Math.min(500, Number(limit) || 120))
  const truncated = items.length > cap
  const entries = items.slice(0, cap).map(({ _size, _mtimeMs, ...rest }) => rest)
  return { ok: true, op: 'ls', dir, total: items.length, count: entries.length, truncated, ms: Math.round(performance.now() - t0), entries }
}

async function nativeTail({ file = '', lines = 80, head = false, filter = '', caseSensitive = false, maxBytes = 262_144 } = {}) {
  const t0 = performance.now()
  stats.nativeOps++
  if (!file) return { ok: false, op: 'tail', error: 'file is required' }
  let st
  try { st = await fsp.stat(file) } catch (err) {
    return { ok: false, op: 'tail', file, error: String(err?.message || err) }
  }
  const readSize = Math.min(st.size, Math.max(4096, Math.min(2 * 1024 * 1024, Number(maxBytes) || 262_144)))
  const startPos = head ? 0 : Math.max(0, st.size - readSize)
  const buf = Buffer.allocUnsafe(readSize)
  let fh
  try {
    fh = await fsp.open(file, 'r')
    const { bytesRead } = await fh.read(buf, 0, readSize, startPos)
    let text = buf.subarray(0, bytesRead).toString('utf8').replace(/\r\n/g, '\n')
    let arr = text.split('\n')
    // Drop partial first line when seeking into the middle of a large file
    if (!head && startPos > 0 && arr.length > 1) arr.shift()
    if (filter) {
      let rx
      try { rx = new RegExp(String(filter), caseSensitive ? '' : 'i') } catch {
        rx = new RegExp(String(filter).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? '' : 'i')
      }
      arr = arr.filter((l) => rx.test(l))
    }
    const want = Math.max(1, Math.min(500, Number(lines) || 80))
    const sliced = head ? arr.slice(0, want) : arr.slice(-want)
    return {
      ok: true,
      op: 'tail',
      file,
      sizeKB: +(st.size / 1024).toFixed(1),
      linesReturned: sliced.length,
      mode: head ? 'head' : 'tail',
      ms: Math.round(performance.now() - t0),
      output: sliced.join('\n'),
    }
  } catch (err) {
    return { ok: false, op: 'tail', file, error: String(err?.message || err) }
  } finally {
    try { await fh?.close() } catch {}
  }
}

function quickExecCapture(bin, args, timeoutMs = 4000, cwd = undefined) {
  return new Promise((resolve) => {
    const p = spawn(bin, args, {
      ...(cwd ? { cwd } : {}),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    let done = false
    const fin = (code) => {
      if (done) return
      done = true
      clearTimeout(tm)
      resolve({ code, out, err })
    }
    const tm = setTimeout(() => { killTree(p.pid); fin(124) }, timeoutMs)
    p.stdout.setEncoding('utf8')
    p.stderr.setEncoding('utf8')
    p.stdout.on('data', (d) => { out = appendCapped(out, d) })
    p.stderr.on('data', (d) => { err = appendCapped(err, d) })
    p.on('error', (e) => { err = appendCapped(err, String(e?.message || e)); fin(-1) })
    p.on('close', (c) => fin(c))
  })
}

async function nativeProc({ action = 'list', name = '', pid = null, port = null, limit = 40 } = {}) {
  const t0 = performance.now()
  stats.nativeOps++
  const act = String(action || 'list').toLowerCase()

  if (act === 'kill') {
    const targetPid = Number(pid)
    if (!Number.isInteger(targetPid) || targetPid <= 4) {
      return { ok: false, op: 'proc', action: 'kill', error: 'Refused: valid pid > 4 is required' }
    }
    if (targetPid === process.pid) {
      return { ok: false, op: 'proc', action: 'kill', error: 'Refused: cannot kill the engine host process itself' }
    }
    killTree(targetPid)
    return { ok: true, op: 'proc', action: 'kill', pid: targetPid, ms: Math.round(performance.now() - t0) }
  }

  let portPids = null
  const wantPort = port !== null && port !== undefined && port !== '' ? Number(port) : null
  if (Number.isFinite(wantPort) && wantPort > 0) {
    const ns = await quickExecCapture('netstat.exe', ['-ano'], 4000)
    portPids = new Map()
    for (const line of ns.out.split(/\r?\n/)) {
      const m = line.trim().match(/^(TCP|UDP)\s+\S+:(\d+)\s+\S+\s+(?:(LISTENING|ESTABLISHED|TIME_WAIT|CLOSE_WAIT)\s+)?(\d+)$/i)
      if (!m) continue
      if (Number(m[2]) === wantPort) {
        portPids.set(Number(m[4]), { proto: m[1].toUpperCase(), state: m[3] || '' })
      }
    }
  }

  const tl = await quickExecCapture('tasklist.exe', ['/FO', 'CSV', '/NH'], 5000)
  const nameFilter = String(name || '').trim().toLowerCase()
  const wantPid = pid !== null && pid !== undefined && pid !== '' ? Number(pid) : null
  const procs = []
  for (const line of tl.out.split(/\r?\n/)) {
    if (!line.startsWith('"')) continue
    const cols = line.slice(1, -1).split('","')
    if (cols.length < 5) continue
    const pName = cols[0]
    const pPid = Number(cols[1])
    const memKB = Number(String(cols[4]).replace(/[^\d]/g, '')) || 0
    if (nameFilter && !pName.toLowerCase().includes(nameFilter)) continue
    if (Number.isFinite(wantPid) && pPid !== wantPid) continue
    if (portPids && !portPids.has(pPid)) continue
    const row = { pid: pPid, name: pName, memMB: +(memKB / 1024).toFixed(1) }
    if (portPids) {
      const info = portPids.get(pPid)
      row.port = wantPort
      row.proto = info.proto
      row.state = info.state
    }
    procs.push(row)
  }
  procs.sort((a, b) => b.memMB - a.memMB)
  const cap = Math.max(1, Math.min(200, Number(limit) || 40))
  return {
    ok: true,
    op: 'proc',
    action: 'list',
    total: procs.length,
    count: Math.min(procs.length, cap),
    ms: Math.round(performance.now() - t0),
    processes: procs.slice(0, cap),
  }
}

let cachedUndici = undefined
function getUndici() {
  if (cachedUndici !== undefined) return cachedUndici
  const req = createRequire(import.meta.url)
  for (const id of ['undici']) {
    try {
      const m = req(id)
      if (m && typeof m.fetch === 'function' && typeof m.ProxyAgent === 'function') {
        cachedUndici = m
        return m
      }
    } catch {}
  }
  cachedUndici = null
  return null
}

function tcpPortOpen(port, timeoutMs = 120) {
  return new Promise((resolve) => {
    const s = net.createConnection({ host: '127.0.0.1', port })
    let done = false
    const fin = (ok) => { if (!done) { done = true; clearTimeout(tm); try { s.destroy() } catch {}; resolve(ok) } }
    const tm = setTimeout(() => fin(false), timeoutMs)
    s.once('connect', () => fin(true))
    s.once('error', () => fin(false))
  })
}

async function discoverLocalProxyUrl() {
  const candidates = []
  try {
    if (PROXY_CONFIG_PATH && fs.existsSync(PROXY_CONFIG_PATH)) {
      const cfg = JSON.parse(fs.readFileSync(PROXY_CONFIG_PATH, 'utf8'))
      if (Array.isArray(cfg.ports)) {
        for (const p of cfg.ports) {
          if (!p.fixed && Number(p.listenPort) > 1024) candidates.push(Number(p.listenPort))
        }
      }
      if (cfg.proxyUrl) {
        const m = String(cfg.proxyUrl).match(/:(\d{2,5})/)
        if (m) candidates.push(Number(m[1]))
      }
      if (Number(cfg.managedPort) > 1024) candidates.push(Number(cfg.managedPort))
    }
  } catch {}
  const envProxy = process.env.EMBER_PROXY
  if (envProxy) {
    const m = String(envProxy).match(/:(\d{2,5})/)
    if (m) candidates.push(Number(m[1]))
  }
  for (const p of [7890, 7897, 10809]) candidates.push(p)
  const uniq = [...new Set(candidates)]
  for (const port of uniq) {
    if (await tcpPortOpen(port, 120)) return `http://127.0.0.1:${port}`
  }
  return null
}

function normalizeProxyArg(raw) {
  const s = String(raw ?? 'auto').trim()
  if (!s || s.toLowerCase() === 'auto') return 'auto'
  if (s.toLowerCase() === 'direct' || s.toLowerCase() === 'none' || s === 'false') return 'direct'
  if (s.toLowerCase() === 'proxy') return 'proxy'
  if (/^\d{2,5}$/.test(s)) return `http://127.0.0.1:${s}`
  if (/^https?:\/\//i.test(s)) return s
  return `http://${s}`
}

async function nativeHttp({
  url = '',
  method = 'GET',
  headers = null,
  body = undefined,
  timeoutMs = 20_000,
  proxy = 'auto',
  saveTo = '',
  maxChars = 8000,
} = {}) {
  const t0 = performance.now()
  stats.nativeOps++
  const target = String(url || '').trim()
  if (!/^https?:\/\//i.test(target)) {
    return { ok: false, op: 'http', error: 'Valid http(s):// url is required' }
  }
  const undici = getUndici()
  const fetchImpl = undici ? undici.fetch : globalThis.fetch
  const proxyMode = normalizeProxyArg(proxy)
  const reqTimeout = Math.max(1000, Math.min(120_000, Number(timeoutMs) || 20_000))

  const doFetch = async (proxyUrl) => {
    const ac = new AbortController()
    const tm = setTimeout(() => ac.abort(new Error(`HTTP timeout (${reqTimeout}ms)`)), reqTimeout)
    let dispatcher = undefined
    try {
      if (undici && proxyUrl) dispatcher = new undici.ProxyAgent(proxyUrl)
      const init = {
        method: String(method || 'GET').toUpperCase(),
        headers: headers && typeof headers === 'object' ? headers : undefined,
        body: body === undefined || body === null ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
        signal: ac.signal,
        redirect: 'follow',
        ...(dispatcher ? { dispatcher } : {}),
      }
      const res = await fetchImpl(target, init)
      const buf = Buffer.from(await res.arrayBuffer())
      return { res, buf, proxyUrl }
    } finally {
      clearTimeout(tm)
      if (dispatcher && typeof dispatcher.close === 'function') {
        try { await dispatcher.close() } catch {}
      }
    }
  }

  let result = null
  let firstErr = null
  try {
    if (proxyMode === 'direct') {
      result = await doFetch(null)
    } else if (proxyMode === 'proxy') {
      const pUrl = await discoverLocalProxyUrl()
      if (!pUrl) return { ok: false, op: 'http', url: target, error: 'No active local proxy port found (checked local proxy ports)' }
      result = await doFetch(pUrl)
    } else if (proxyMode === 'auto') {
      try {
        result = await doFetch(null)
      } catch (err) {
        firstErr = err
        const pUrl = await discoverLocalProxyUrl()
        if (pUrl && undici) {
          result = await doFetch(pUrl)
        } else {
          throw err
        }
      }
    } else {
      result = await doFetch(proxyMode)
    }
  } catch (err) {
    return {
      ok: false,
      op: 'http',
      url: target,
      ms: Math.round(performance.now() - t0),
      error: String(err?.cause?.message || err?.message || err),
      ...(firstErr && firstErr !== err ? { directError: String(firstErr?.message || firstErr) } : {}),
    }
  }

  const { res, buf, proxyUrl } = result
  const contentType = res.headers.get('content-type') || ''
  if (saveTo) {
    try {
      fs.mkdirSync(path.dirname(saveTo), { recursive: true })
      fs.writeFileSync(saveTo, buf)
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
      return {
        ok: res.ok,
        op: 'http',
        status: res.status,
        url: res.url || target,
        contentType,
        bytes: buf.length,
        sha256,
        saveTo,
        viaProxy: proxyUrl || null,
        ms: Math.round(performance.now() - t0),
      }
    } catch (err) {
      return { ok: false, op: 'http', status: res.status, error: `Failed to save file: ${err?.message || err}` }
    }
  }

  const text = buf.toString('utf8')
  const budgeted = budgetOutput(text, { maxLines: 140, maxChars: Number(maxChars) || 8000, strip: false })
  return {
    ok: res.ok,
    op: 'http',
    status: res.status,
    url: res.url || target,
    contentType,
    bytes: buf.length,
    viaProxy: proxyUrl || null,
    ms: Math.round(performance.now() - t0),
    output: budgeted.text,
    truncated: budgeted.truncated,
    fullLogPath: budgeted.fullLogPath,
  }
}

async function nativePorts({ host = '127.0.0.1', ports = [], timeoutMs = 400 } = {}) {
  const t0 = performance.now()
  stats.nativeOps++
  const list = Array.isArray(ports) ? ports : [ports]
  const results = await Promise.all(list.map((p) => {
    const port = Number(p)
    const pt0 = Date.now()
    return new Promise((resolve) => {
      if (!Number.isFinite(port) || port <= 0) return resolve({ port, open: false, error: 'invalid port' })
      const s = net.createConnection({ host, port })
      let done = false
      const fin = (open) => {
        if (done) return
        done = true
        clearTimeout(tm)
        try { s.destroy() } catch {}
        resolve({ port, open, latencyMs: open ? Date.now() - pt0 : null })
      }
      const tm = setTimeout(() => fin(false), timeoutMs)
      s.once('connect', () => fin(true))
      s.once('error', () => fin(false))
    })
  }))
  return { ok: true, op: 'ports', host, ms: Math.round(performance.now() - t0), results }
}

async function nativeJson({ file = '', query = '' } = {}) {
  const t0 = performance.now()
  stats.nativeOps++
  if (!file || !fs.existsSync(file)) return { ok: false, op: 'json', error: `File not found: ${file}` }
  try {
    let val = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (query) {
      for (const seg of String(query).split('.').filter(Boolean)) {
        if (val == null) { val = undefined; break }
        val = val[seg]
      }
    }
    return { ok: true, op: 'json', file, query: query || null, ms: Math.round(performance.now() - t0), value: val }
  } catch (err) {
    return { ok: false, op: 'json', error: String(err?.message || err) }
  }
}

async function nativeEnv({ cwd = '', dir = '' } = {}) {
  const t0 = performance.now()
  stats.nativeOps++
  let targetDir
  try {
    targetDir = path.resolve(String(cwd || dir || process.cwd()))
  } catch {
    targetDir = process.cwd()
  }
  const rawPath = process.env.PATH || process.env.Path || ''
  const seen = new Set()
  const pathEntries = []
  for (const part of rawPath.split(path.delimiter)) {
    const clean = part.trim().replace(/^"|"$/g, '')
    if (!clean) continue
    const k = normalizeBinKey(clean)
    if (seen.has(k)) continue
    seen.add(k)
    let exists = false
    try { exists = fs.existsSync(clean) } catch {}
    pathEntries.push({ path: clean, exists })
  }
  const venvs = discoverVenvs(targetDir, VENV_WALK_MAX_LEVELS)
  const activePy = resolvePythonBin({ cwd: targetDir })
  const systemPy = resolveBinaryOnPath(['python', 'python3'])
  const proxyEnv = {}
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
    if (process.env[k]) proxyEnv[k] = process.env[k]
  }
  const localProxy = await discoverLocalProxyUrl()

  return {
    ok: true,
    op: 'env',
    cwd: targetDir,
    platform: process.platform,
    arch: process.arch,
    binaries: {
      pwsh: { path: PWSH_BIN.bin, isPwsh7: PWSH_BIN.isPwsh7 },
      node: { path: process.execPath, version: process.version },
      python: { active: activePy.bin, source: activePy.source, system: systemPy },
      git: resolveBinaryOnPath(['git']),
      uv: resolveBinaryOnPath(['uv']),
      npm: resolveBinaryOnPath(['npm']),
      pnpm: resolveBinaryOnPath(['pnpm']),
    },
    venvs,
    proxy: {
      env: proxyEnv,
      localProxy,
    },
    pathTotal: pathEntries.length,
    pathEntries: pathEntries.slice(0, 60),
    ms: Math.round(performance.now() - t0),
  }
}

function computeUnifiedDiff(linesA, linesB, labelA, labelB, contextLines = 3) {
  let prefix = 0
  const minLen = Math.min(linesA.length, linesB.length)
  while (prefix < minLen && linesA[prefix] === linesB[prefix]) prefix++

  let suffix = 0
  while (
    suffix < minLen - prefix &&
    linesA[linesA.length - 1 - suffix] === linesB[linesB.length - 1 - suffix]
  ) {
    suffix++
  }

  if (prefix === linesA.length && prefix === linesB.length) {
    return { identical: true, additions: 0, deletions: 0, hunks: 0, text: '' }
  }

  const midA = linesA.slice(prefix, linesA.length - suffix)
  const midB = linesB.slice(prefix, linesB.length - suffix)
  const ops = []

  for (let i = 0; i < prefix; i++) ops.push({ type: 'eq', line: linesA[i], aIdx: i, bIdx: i })

  const m = midA.length
  const n = midB.length
  if (m * n <= 2_500_000) {
    const stride = n + 1
    const dp = new Uint32Array((m + 1) * stride)
    for (let i = m - 1; i >= 0; i--) {
      const row = i * stride
      const nextRow = (i + 1) * stride
      const aLine = midA[i]
      for (let j = n - 1; j >= 0; j--) {
        if (aLine === midB[j]) dp[row + j] = dp[nextRow + j + 1] + 1
        else {
          const down = dp[nextRow + j]
          const right = dp[row + j + 1]
          dp[row + j] = down >= right ? down : right
        }
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        ops.push({ type: 'eq', line: midA[i], aIdx: prefix + i, bIdx: prefix + j })
        i++
        j++
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
        ops.push({ type: 'del', line: midA[i], aIdx: prefix + i, bIdx: prefix + j })
        i++
      } else {
        ops.push({ type: 'add', line: midB[j], aIdx: prefix + i, bIdx: prefix + j })
        j++
      }
    }
    while (i < m) { ops.push({ type: 'del', line: midA[i], aIdx: prefix + i, bIdx: prefix + j }); i++ }
    while (j < n) { ops.push({ type: 'add', line: midB[j], aIdx: prefix + i, bIdx: prefix + j }); j++ }
  } else {
    for (let i = 0; i < m; i++) ops.push({ type: 'del', line: midA[i], aIdx: prefix + i, bIdx: prefix })
    for (let j = 0; j < n; j++) ops.push({ type: 'add', line: midB[j], aIdx: prefix + m, bIdx: prefix + j })
  }

  const tailStartA = linesA.length - suffix
  const tailStartB = linesB.length - suffix
  for (let k = 0; k < suffix; k++) {
    ops.push({ type: 'eq', line: linesA[tailStartA + k], aIdx: tailStartA + k, bIdx: tailStartB + k })
  }

  let additions = 0
  let deletions = 0
  const changeIndices = []
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].type === 'add') { additions++; changeIndices.push(k) }
    else if (ops[k].type === 'del') { deletions++; changeIndices.push(k) }
  }

  const ranges = []
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines)
    const end = Math.min(ops.length - 1, idx + contextLines)
    if (ranges.length > 0 && start <= ranges[ranges.length - 1][1] + 1) {
      ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], end)
    } else {
      ranges.push([start, end])
    }
  }

  const outLines = [`--- ${labelA}`, `+++ ${labelB}`]
  for (const [start, end] of ranges) {
    let aStart = null
    let bStart = null
    let aCount = 0
    let bCount = 0
    const hunkBody = []
    for (let k = start; k <= end; k++) {
      const op = ops[k]
      if (op.type === 'eq') {
        if (aStart === null) aStart = op.aIdx + 1
        if (bStart === null) bStart = op.bIdx + 1
        aCount++
        bCount++
        hunkBody.push(' ' + op.line)
      } else if (op.type === 'del') {
        if (aStart === null) aStart = op.aIdx + 1
        if (bStart === null) bStart = op.bIdx + 1
        aCount++
        hunkBody.push('-' + op.line)
      } else {
        if (aStart === null) aStart = op.aIdx + 1
        if (bStart === null) bStart = op.bIdx + 1
        bCount++
        hunkBody.push('+' + op.line)
      }
    }
    outLines.push(`@@ -${aStart || 0},${aCount} +${bStart || 0},${bCount} @@`)
    outLines.push(...hunkBody)
  }

  return { identical: false, additions, deletions, hunks: ranges.length, text: outLines.join('\n') }
}

async function nativeDiff(req = {}) {
  const t0 = performance.now()
  stats.nativeOps++
  const fileA = String(req.fileA || req.oldFile || req.from || req.a || '').trim()
  const fileB = String(req.fileB || req.newFile || req.to || req.b || '').trim()
  const maxLines = Number(req.maxLines) || 140
  const maxChars = Number(req.maxChars) || 8000

  if (fileA || fileB) {
    if (!fileA || !fileB) {
      return { ok: false, op: 'diff', mode: 'files', error: 'Both fileA and fileB are required for file diff' }
    }
    let textA, textB
    try { textA = await fsp.readFile(fileA, 'utf8') } catch (err) {
      return { ok: false, op: 'diff', mode: 'files', fileA, error: `Cannot read fileA: ${err?.message || err}` }
    }
    try { textB = await fsp.readFile(fileB, 'utf8') } catch (err) {
      return { ok: false, op: 'diff', mode: 'files', fileB, error: `Cannot read fileB: ${err?.message || err}` }
    }
    const linesA = textA.replace(/\r\n/g, '\n').split('\n')
    const linesB = textB.replace(/\r\n/g, '\n').split('\n')
    const ctxLines = Math.max(0, Math.min(20, Number(req.contextLines ?? 3)))
    const diff = computeUnifiedDiff(linesA, linesB, fileA, fileB, ctxLines)
    const budgeted = budgetOutput(diff.text, { maxLines, maxChars, strip: false })
    return {
      ok: true,
      op: 'diff',
      mode: 'files',
      fileA,
      fileB,
      identical: diff.identical,
      additions: diff.additions,
      deletions: diff.deletions,
      hunks: diff.hunks,
      ms: Math.round(performance.now() - t0),
      output: budgeted.text,
      truncated: budgeted.truncated,
      fullLogPath: budgeted.fullLogPath,
    }
  }

  const gitBin = resolveBinaryOnPath(['git']) || 'git'
  const dir = String(req.dir || req.cwd || process.cwd()).trim()
  const useStat = req.stat === true || (req.stat !== false && !req.patch && !req.file)
  const args = ['diff', '--no-color']
  if (req.staged) args.push('--cached')
  if (useStat) args.push('--stat')
  if (req.ref) args.push(String(req.ref).trim())
  if (req.file) args.push('--', String(req.file).trim())

  const cap = await quickExecCapture(gitBin, args, Math.max(2000, Math.min(30_000, Number(req.timeoutMs) || 8000)), dir)
  const formatted = formatStreams(cap.out, cap.err, { maxLines, maxChars })
  let filesChanged = 0
  let insertions = 0
  let deletions = 0
  const sumMatch = cap.out.match(/(\d+)\s+files?\s+changed(?:,\s+(\d+)\s+insertions?\(\+\))?(?:,\s+(\d+)\s+deletions?\(-\))?/i)
  if (sumMatch) {
    filesChanged = Number(sumMatch[1]) || 0
    insertions = Number(sumMatch[2]) || 0
    deletions = Number(sumMatch[3]) || 0
  }
  return {
    ok: cap.code === 0,
    op: 'diff',
    mode: 'git',
    dir,
    stat: useStat,
    staged: Boolean(req.staged),
    ref: req.ref || null,
    exitCode: cap.code,
    ...(useStat ? { filesChanged, insertions, deletions } : {}),
    ms: Math.round(performance.now() - t0),
    output: formatted.output,
    ...(formatted.stderr ? { stderr: formatted.stderr } : {}),
    truncated: formatted.truncated,
    fullLogPath: formatted.fullLogPath,
  }
}

// ============================================================================
// 4B. Structured High-Confidence Failure Diagnosis (Zero-Noise on ok: true)
// ============================================================================
function diagnoseFailure(res, req = {}) {
  if (!res || res.ok !== false) return null
  const combined = [res.stderr || '', res.error || '', res.output || ''].filter(Boolean).join('\n')

  if (res.timedOut) {
    return {
      code: 'TIMEOUT',
      hint: 'Command timed out; re-run with detachOnTimeout=true or background=true and track via op="poll".',
    }
  }

  const pyMod = combined.match(/ModuleNotFoundError:\s*No module named ['"]([^'"]+)['"]/i)
    || combined.match(/ImportError:\s*No module named '?([A-Za-z0-9_.-]+)'?/i)
  if (pyMod) {
    const mod = pyMod[1]
    const venvs = discoverVenvs(req.cwd || process.cwd(), VENV_WALK_MAX_LEVELS)
    const activeKey = res.pythonBin ? normalizeBinKey(res.pythonBin) : ''
    const altVenv = venvs.find((v) => normalizeBinKey(v.path) !== activeKey)
    if (altVenv) {
      return {
        code: 'MODULE_NOT_FOUND',
        module: mod,
        suggestedPythonBin: altVenv.path,
        hint: `Python module '${mod}' not found in ${res.pythonBin || 'python'}; nearby venv detected at '${altVenv.path}' (pass pythonBin or cwd inside project, or run pip install ${mod}).`,
      }
    }
    return {
      code: 'MODULE_NOT_FOUND',
      module: mod,
      hint: `Python module '${mod}' is not installed in ${res.pythonBin || 'active python'}; install via pip install ${mod} (or uv pip install ${mod}).`,
    }
  }

  if (/EADDRINUSE|address already in use|Only one usage of each socket address/i.test(combined)) {
    const pm = combined.match(/(?:EADDRINUSE[^:\n]*:|port\s+|127\.0\.0\.1:|0\.0\.0\.0:|localhost:)(\d{2,5})\b/i)
    const port = pm ? Number(pm[1]) : null
    return {
      code: 'PORT_IN_USE',
      ...(port ? { port } : {}),
      hint: port
        ? `Port ${port} is already in use; inspect the occupying process with op="proc", port=${port}.`
        : 'Socket address/port is already in use; inspect occupying processes with op="proc", port=<PORT>.',
    }
  }

  if (/The token '(?:&&|\|\|)' is not a valid statement separator|Unexpected token '\?\?'/i.test(combined)) {
    return {
      code: 'PWSH51_SYNTAX',
      hint: 'PowerShell 5.1 does not support &&/||/??; use ";" and check $LASTEXITCODE, or switch to PowerShell 7 / lang="node" / lang="python".',
    }
  }

  if (/\b(?:EBUSY|EPERM|EACCES)\b|WinError 32|being used by another process|PermissionError:|Access is denied/i.test(combined)) {
    return {
      code: 'FILE_LOCKED_OR_DENIED',
      hint: 'File is locked by another process or access was denied; check active processes with op="proc" or verify path permissions.',
    }
  }

  const nodeMod = combined.match(/Cannot find (?:module|package) ['"]([^'"]+)['"]/i)
  if (nodeMod) {
    const mod = nodeMod[1]
    return {
      code: 'NODE_MODULE_NOT_FOUND',
      module: mod,
      hint: `Node module '${mod}' not found; verify cwd/package.json or install dependencies.`,
    }
  }

  const cmdNotFound = combined.match(/The term '([^']+)' is not recognized as/i)
    || combined.match(/'([^']+)' is not recognized as an internal or external command/i)
    || combined.match(/spawn\s+([^\s]+)\s+ENOENT/i)
    || combined.match(/CommandNotFoundException/i)
  if (cmdNotFound) {
    const binary = cmdNotFound[1] || null
    return {
      code: 'COMMAND_NOT_FOUND',
      ...(binary ? { binary } : {}),
      hint: binary
        ? `Command/binary '${binary}' was not found; check PATH and installed tools with op="env" or pass an explicit path.`
        : 'Command or executable was not found; inspect PATH and binaries with op="env".',
    }
  }

  if (/\b(?:ECONNREFUSED|ENOTFOUND|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID)\b/i.test(combined)) {
    return {
      code: 'NETWORK_ERROR',
      hint: 'Network or TLS error; inspect proxy settings with op="env" or use op="http" with proxy="auto".',
    }
  }

  return null
}

function attachDiagnosis(res, req = {}) {
  if (!res || res.ok !== false || res.diagnosis) return res
  const diag = diagnoseFailure(res, req)
  if (diag) res.diagnosis = diag
  return res
}

/** Shape a builtin result into the standard response envelope. */
function builtinResult(builtin, { maxLines = 100, maxChars = 8000 } = {}) {
  // Fast path: a short, plain output needs none of formatStreams' machinery
  // (String() coercion, trimEnd, two budgetOutput passes). This is the shape
  // almost every `echo`/`cat`/`pwd` result has, and it is called once per task
  // in a batch.
  const out = builtin.output
  const err = builtin.stderr
  if (out.length <= maxChars && err.length === 0 && builtin.totalLines <= maxLines
      && out.indexOf('\x1b') < 0 && out.indexOf('\r') < 0) {
    return {
      ok: builtin.ok,
      lang: 'sh',
      builtin: true,
      command: builtin.builtin,
      argv: builtin.argv,
      exitCode: builtin.exitCode,
      ms: builtin.ms,
      output: out,
      truncated: builtin.truncated,
      totalLines: builtin.totalLines,
    }
  }
  const formatted = formatStreams(builtin.output, builtin.stderr, { maxLines, maxChars })
  return {
    ok: builtin.ok,
    lang: 'sh',
    builtin: true,
    command: builtin.builtin,
    argv: builtin.argv,
    exitCode: builtin.exitCode,
    ms: builtin.ms,
    output: formatted.output,
    ...(formatted.stderr ? { stderr: formatted.stderr } : {}),
    truncated: builtin.truncated || formatted.truncated,
    totalLines: builtin.totalLines,
  }
}

function inferAdaptiveTimeouts(code, req) {
  const isHeavy = HEAVY_SILENT_CMD_RE.test(code)
  const hasExplicitTimeout = req.timeoutMs !== undefined && req.timeoutMs !== null && req.timeoutMs !== ''
  const hasExplicitIdle = req.idleTimeoutMs !== undefined && req.idleTimeoutMs !== null && req.idleTimeoutMs !== ''
  const defaultTotal = isHeavy ? 120_000 : 30_000
  const defaultIdle = isHeavy ? 60_000 : 20_000
  const timeoutMs = Math.max(500, Math.min(180_000, hasExplicitTimeout ? Number(req.timeoutMs) || defaultTotal : defaultTotal))
  const idleTimeoutMs = req.idleTimeoutMs === 0
    ? 0
    : Math.max(1000, Math.min(120_000, hasExplicitIdle ? Number(req.idleTimeoutMs) || defaultIdle : defaultIdle))
  return { timeoutMs, idleTimeoutMs, adaptiveHeavy: isHeavy }
}

// ============================================================================
// 5. Unified Dispatcher
// ============================================================================
export async function executeFast(req = {}) {
  stats.calls++
  // ---- ultra-fast path: an in-process builtin --------------------------------
  // A `lang: sh` command whose head is a builtin needs none of the machinery
  // below (no op dispatch, no timeout inference, no shell pool). This is the
  // path that makes a plain `echo` cost a few microseconds instead of ~7 ms.
  if (!req.op) {
    const rawLang = String(req.lang || '').toLowerCase().trim()
    if (rawLang === 'sh' || rawLang === 'posix' || rawLang === 'builtin' || rawLang === 'bash') {
      const c = String(req.code ?? req.command ?? '').trim()
      if (c && !req.session && !req.background && !req.detachOnTimeout) {
        const maxLines = Number(req.maxLines) || 100
        const maxChars = Number(req.maxChars) || 8000
        const bopts = {
          cwd: req.cwd && String(req.cwd).trim() ? String(req.cwd).trim() : process.cwd(),
          maxChars,
        }
        // Blocking builtins (du over a big tree, ls on a huge directory, grep
        // across many files) run in a child process so the host thread — the
        // Electron main process in DSH — is never frozen. Everything else stays
        // inline on the synchronous path, which costs a few microseconds.
        const head = builtinHead(c)
        if (head && HEAVY_BUILTINS.has(head)) {
          const pooled = await getHeavyBuiltinPool()
            .run(c, bopts, Number(req.timeoutMs) || 60_000)
            .catch(() => null)
          if (pooled) {
            stats.builtinHits++
            stats.heavyOffloaded++
            return attachDiagnosis(builtinResult(pooled, { maxLines, maxChars }), req)
          }
        }
        // Try the synchronous path first: it skips the promise machinery for the
        // commands an agent issues thousands of times (echo, cat, grep, ...).
        // File-heavy builtins (ls/du/find/grep) go through the async path, where
        // fs/promises already parallelises the I/O on libuv's thread pool.
        const builtin = runBuiltinSync(c, bopts) ?? (await runBuiltin(c, bopts))
        if (builtin) {
          stats.builtinHits++
          return attachDiagnosis(builtinResult(builtin, { maxLines, maxChars }), req)
        }
      }
    }
  }
  const op = String(req.op || '').toLowerCase().trim()
  if (op === 'find') return attachDiagnosis(await nativeFind(req), req)
  if (op === 'grep') return attachDiagnosis(await nativeGrep(req), req)
  if (op === 'ls') return attachDiagnosis(await nativeLs(req), req)
  if (op === 'tail') return attachDiagnosis(await nativeTail(req), req)
  if (op === 'proc') return attachDiagnosis(await nativeProc(req), req)
  if (op === 'http') return attachDiagnosis(await nativeHttp(req), req)
  if (op === 'ports') return attachDiagnosis(await nativePorts(req), req)
  if (op === 'json') return attachDiagnosis(await nativeJson(req), req)
  if (op === 'env') return attachDiagnosis(await nativeEnv(req), req)
  if (op === 'diff') return attachDiagnosis(await nativeDiff(req), req)
  if (op === 'poll') return attachDiagnosis(await bgJobManager.poll(req), req)
  if (op === 'kill') return bgJobManager.kill(req)
  if (op === 'jobs') return bgJobManager.list()
  if (op === 'sessions') {
    const pwshList = namedSessionManager.list().sessions
    const pyList = pythonSessionManager.list().sessions
    const all = [...pwshList, ...pyList]
    return { ok: true, op: 'sessions', count: all.length, sessions: all }
  }
  if (op === 'session_close') {
    const targetLang = String(req.lang || '').toLowerCase().trim()
    if (targetLang === 'python' || targetLang === 'py') return pythonSessionManager.close(req.session)
    if (targetLang === 'pwsh' || targetLang === 'powershell' || targetLang === 'ps') return namedSessionManager.close(req.session)
    const rPwsh = namedSessionManager.close(req.session)
    const rPy = pythonSessionManager.close(req.session)
    return {
      ok: true,
      op: 'session_close',
      session: rPwsh.session || rPy.session,
      existed: Boolean(rPwsh.existed || rPy.existed),
      closedPwsh: Boolean(rPwsh.existed),
      closedPython: rPy.closed || 0,
    }
  }
  if (op === 'batch' && Array.isArray(req.tasks)) {
    const t0 = performance.now()
    // ---- fast path: every task is an in-process builtin ----------------------
    // Run them synchronously in one pass. This skips N promise allocations and
    // N `Promise.all` hops — the difference between ~8 µs and ~80 µs per 10
    // tasks, which is what makes a batch of 1000 echo commands cost ~1 ms.
    {
      const allSh = req.tasks.length > 0 && req.tasks.every((t) => {
        if (!t || t.session || t.background || t.detachOnTimeout || t.op) return false
        const l = String(t.lang || req.lang || '').toLowerCase().trim()
        return l === 'sh' || l === 'posix' || l === 'builtin' || l === 'bash'
      })
      if (allSh) {
        const maxLines = Number(req.maxLines) || 100
        const maxChars = Number(req.maxChars) || 8000
        const results = []
        let allSync = true
        for (const t of req.tasks) {
          const c = String(t.code ?? t.command ?? '').trim()
          const r = runBuiltinSync(c, {
            cwd: t.cwd && String(t.cwd).trim() ? String(t.cwd).trim() : (req.cwd || process.cwd()),
            maxChars,
          })
          if (!r) { allSync = false; break }
          stats.builtinHits++
          results.push(attachDiagnosis(builtinResult(r, { maxLines, maxChars }), t))
        }
        if (allSync) {
          return {
            ok: results.every((r) => r.ok),
            op: 'batch',
            count: results.length,
            ms: Math.round(performance.now() - t0),
            results,
          }
        }
      }
    }

    // Pre-warm the shell pool to the batch width so concurrent tasks reuse warm
    // workers instead of each paying a cold start. Tasks that cannot use a warm
    // worker simply queue behind it (see WarmPwshPool.run).
    const shellTasks = req.tasks.filter((t) => {
      const l = String((t && t.lang) || req.lang || 'pwsh').toLowerCase()
      // Only explicitly PowerShell tasks justify pre-warming the pool: `sh`
      // tasks are usually served by the in-process builtins and never touch it.
      return l === 'pwsh' || l === 'powershell' || l === 'ps'
    }).length
    if (shellTasks > 0) {
      try { await pwshPool.ensureWarm(Math.min(shellTasks, MAX_WARM_WORKERS)) } catch {}
    }
    const results = await Promise.all(req.tasks.map((t) => executeFast(t)))
    return { ok: results.every((r) => r.ok), op: 'batch', count: results.length, ms: Math.round(performance.now() - t0), results }
  }

  const code = String(req.code ?? req.command ?? '').trim()
  if (!code) {
    return { ok: false, error: 'Missing command/code (or specify op: find | grep | ls | tail | proc | http | ports | json | env | diff | poll | kill | jobs | sessions | session_close | batch)' }
  }
  const lang = String(req.lang || 'pwsh').toLowerCase().trim()
  const isPython = lang === 'python' || lang === 'py'
  const isPosix = lang === 'sh' || lang === 'posix' || lang === 'builtin' || lang === 'bash'
  const { timeoutMs, idleTimeoutMs, adaptiveHeavy } = inferAdaptiveTimeouts(code, req)
  const explicitCwd = Boolean(req.cwd && String(req.cwd).trim())
  const explicitPythonBin = Boolean(req.pythonBin && String(req.pythonBin).trim())
  const opts = {
    cwd: explicitCwd ? String(req.cwd).trim() : process.cwd(),
    timeoutMs,
    idleTimeoutMs,
    env: req.env || null,
    pythonBin: explicitPythonBin ? String(req.pythonBin).trim() : '',
    maxLines: Number(req.maxLines) || 100,
    maxChars: Number(req.maxChars) || 8000,
    onOutput: typeof req.onOutput === 'function' ? req.onOutput : null,
    signal: req.signal || null,
  }

  const wantBg = Boolean(req.background)
  const wantDetach = isPython
    ? req.detachOnTimeout === true
    : (req.detachOnTimeout === true || (req.detachOnTimeout !== false && adaptiveHeavy && !req.session))

  // ---- in-process POSIX builtins (fastsh-style) --------------------------
  // A simple command whose head is a builtin runs right here, with no shell
  // round trip at all (~0.05 ms instead of ~15 ms). A single command that is
  // not a builtin falls through to the warm shell, which can still run an
  // external program. Anything compound (pipe, redirect, variable) is rejected
  // with a clear error instead of silently running under PowerShell rules.
  if (isPosix && !req.session && !wantBg && !wantDetach) {
    // Reached only when the command was not a builtin (the ultra-fast path at
    // the top of executeFast already handled those). Only a plain single
    // command may fall through to the warm shell; compound syntax is rejected
    // so the user never silently gets PowerShell semantics from a POSIX
    // command.
    if (!isSimpleCommand(code)) {
      return {
        ok: false,
        lang: 'sh',
        error: `lang "sh" only supports single builtin commands (${BUILTIN_NAMES.join(', ')}) or a plain external command. ` +
          'Pipes, redirects, variables and multiple statements are not supported — use lang "pwsh" for those.',
      }
    }
  }

  // Background or auto-detachable long commands always run in an isolated managed child process
  if (wantBg || wantDetach) {
    return attachDiagnosis(
      await bgJobManager.runDetachable(lang, code, {
        ...opts,
        background: wantBg,
        detachOnTimeout: wantDetach,
      }),
      req,
    )
  }

  if (isPython) {
    if (req.session) {
      return attachDiagnosis(
        await pythonSessionManager.run(req.session, code, opts, {
          explicitCwd,
          explicitPythonBin,
          reset: Boolean(req.reset),
        }),
        req,
      )
    }
    if (opts.env && typeof opts.env === 'object' && Object.keys(opts.env).length > 0) {
      return attachDiagnosis(
        await bgJobManager.runDetachable('python', code, { ...opts, background: false, detachOnTimeout: false }),
        req,
      )
    }
    return attachDiagnosis(await pythonPool.run(code, opts), req)
  }

  if (lang === 'pwsh' || lang === 'powershell' || lang === 'ps' || isPosix) {
    if (req.session) {
      return attachDiagnosis(
        await namedSessionManager.run(req.session, code, opts, { explicitCwd, reset: Boolean(req.reset) }),
        req,
      )
    }
    if (opts.env && typeof opts.env === 'object' && Object.keys(opts.env).length > 0) {
      return attachDiagnosis(
        await bgJobManager.runDetachable('pwsh', code, { ...opts, background: false, detachOnTimeout: false }),
        req,
      )
    }
    return attachDiagnosis(await pwshPool.run(code, opts), req)
  }

  return attachDiagnosis(
    await bgJobManager.runDetachable(lang, code, { ...opts, background: false, detachOnTimeout: Boolean(req.detachOnTimeout) }),
    req,
  )
}

export function getExecStats() {
  const pwshMaxRss = pwshPool.workers.reduce((m, w) => (!w.dead && w.lastRssMB > m ? w.lastRssMB : m), 0)
  const pyMaxRss = pythonPool.maxRssMB()
  return {
    ...stats,
    version: 3,
    pwshBinary: PWSH_BIN.bin,
    pwsh7: PWSH_BIN.isPwsh7,
    avgMs: stats.calls > 0 ? Math.round(stats.totalMs / stats.calls) : 0,
    liveWarmWorkers: pwshPool.workers.filter((w) => !w.dead && w.ready).length,
    liveWarmPythonWorkers: pythonPool.liveCount(),
    activeNamedSessions: namedSessionManager.sessions.size,
    activePythonSessions: pythonSessionManager.sessions.size,
    runningBgJobs: [...bgJobManager.jobs.values()].filter((j) => j.running).length,
    maxWarmRssMB: Math.max(pwshMaxRss, pyMaxRss),
    memRecycleThresholdMB: MAX_WARM_RSS_MB,
  }
}

export function disposeExecEngine() {
  pwshPool.dispose()
  namedSessionManager.disposeAllSync()
  pythonPool.dispose()
  pythonSessionManager.disposeAllSync()
  bgJobManager.disposeAllSync()
  try { disposeHeavyBuiltinPool() } catch {}
}

// ============================================================================
// 6. Host-agnostic tool definition (wrap it in your own host / MCP server)
// ============================================================================
export const TOOL_NAME = 'ember'

export const TOOL_DESCRIPTION = [
  'Warm exec for agents. Run `code` (alias `command`) with `lang`: pwsh|python|sh, or a native `op`.',
  'ops and their params: ls(dir,limit,sort,detail) find(dir,pattern,ext,maxResults) ',
  'grep(pattern,dir,ext,maxMatches,isRegex) tail(file,lines,head,filter) json(file,query) ',
  'env(name) diff(fileA,fileB) batch(tasks) proc(action,name,pid) ',
  'http(url,method,headers,body,saveTo) ports(ports,host) poll(jobId) kill(jobId) jobs sessions session_close',
  'Also: cwd, session, reset, background, timeoutMs, maxLines, maxChars, verbose.',
  'session=<name> keeps pwsh/python variables and imports across calls (reset:true starts fresh). ',
  'Long jobs: background=true then op=poll. Prefer op=ls/find/grep/tail over shell for file work.',
  'Returns plain text (the output). A trailing [tag] line appears only when something notable ',
  'happened: [exit N], [stderr] ..., [timeout] ..., [+N lines -> path]. No tag means clean success. ',
  'Pass verbose:true to get the full JSON instead.',
].join('')

export const TOOL_PARAMETERS = {
  code: { type: 'string' },
  lang: { type: 'string' },
  op: { type: 'string' },
  cwd: { type: 'string' },
  session: { type: 'string' },
  timeoutMs: { type: 'number' },
  maxLines: { type: 'number' },
  verbose: { type: 'boolean' },
}

/**
 * Warm one shell worker as soon as the engine is imported, so the very first
 * tool call does not pay the pwsh cold start (~400 ms) plus its first-command
 * compile (~350 ms). Set EMBER_NO_PREWARM=1 to skip it (tests, CI).
 */
if (process.env.EMBER_NO_PREWARM !== '1') {
  try {
    pwshPool.ensureWarm(1).catch(() => {})
  } catch {}
}

/** Build a plain tool definition object (name/description/parameters/execute) for any host. */
export function createToolDefinition() {
  return {
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION,
    parameters: TOOL_PARAMETERS,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: compactText(value) }],
    },
    async execute(args) {
      const res = await executeFast(args || {})
      return JSON.parse(JSON.stringify(res ?? { ok: true }))
    },
  }
}

/**
 * Print a path relative to the op's `dir` when it lives inside it — the caller
 * already knows the directory it asked for.
 */
function shortPath(dir, file) {
  if (typeof file !== 'string') return ''
  if (dir && typeof dir === 'string' && file.startsWith(dir)) {
    const rest = file.slice(dir.length).replace(/^[\\/]+/, '')
    if (rest) return rest
  }
  return file
}

/**
 * Render a result as the least text that still tells the agent everything.
 *
 * A JSON envelope costs ~30 tokens of field names even when the payload is one
 * word. We return the output verbatim and append a short `[tag]` line only when
 * something notable happened (non-zero exit, stderr, truncation, timeout).
 * "No tag" means clean success, which is the common case.
 */
export function compactText(v) {
  if (!v || typeof v !== 'object') return String(v)
  if (v.error) return `[error] ${v.error}`

  let s = typeof v.output === 'string' ? v.output : ''

  if (!s) {
    if (Array.isArray(v.entries)) {
      s = v.entries.map((e) => (e.type === 'dir' ? `${e.name}/` : e.name)).join('\n') + '\n'
    } else if (Array.isArray(v.files)) {
      const dir = typeof v.dir === 'string' ? v.dir : ''
      s = v.files.map((f) => shortPath(dir, f.path)).join('\n') + '\n'
    } else if (Array.isArray(v.matches)) {
      // Group by file: print the path once instead of once per match.
      const dir = typeof v.dir === 'string' ? v.dir : ''
      let last = ''
      const parts = []
      for (const m of v.matches) {
        if (m.file !== last) {
          parts.push(shortPath(dir, m.file))
          last = m.file
        }
        parts.push(`${m.line}: ${m.text}`)
      }
      s = parts.join('\n') + '\n'
    } else if (Array.isArray(v.processes)) {
      s = v.processes.map((p) => `${p.pid} ${p.name} ${Math.round(p.memMB || 0)}MB`).join('\n') + '\n'
    } else if (Array.isArray(v.results)) {
      // `results` is shared: op=ports puts {port, open} here, op=batch puts one
      // full result object per task. Distinguish by the port key.
      const isPorts = v.results.length > 0 && v.results[0] && v.results[0].port !== undefined
      if (isPorts) {
        s = v.results.map((r) => `${r.port} ${r.open ? 'open' : 'closed'}`).join('\n') + '\n'
      } else {
        s = v.results
          .map((r) => {
            const sub = compactText(r)
            return sub.endsWith('\n') ? sub : `${sub}\n`
          })
          .join('')
      }
    } else if (v.binaries && typeof v.binaries === 'object') {
      for (const key of ['pwsh', 'node', 'python', 'git', 'uv', 'npm', 'pnpm']) {
        const vv = v.binaries[key]
        if (!vv) continue
        let shown = ''
        if (typeof vv === 'string') shown = vv
        else if (vv && typeof vv === 'object') {
          if (typeof vv.path === 'string') {
            shown = vv.version ? `${vv.path} (${vv.version})` : vv.path
          } else if (typeof vv.active === 'string') {
            shown = vv.active
          } else continue
        } else continue
        s += `${key}: ${shown}\n`
      }
      if (typeof v.cwd === 'string') s += `cwd: ${v.cwd}\n`
    } else if (typeof v.jobId === 'string') {
      s += `jobId: ${v.jobId}\n`
      if (v.detached) s += 'detached: still running\n'
      if (typeof v.pid === 'number') s += `pid: ${v.pid}\n`
      if (typeof v.logPath === 'string') s += `log: ${v.logPath}\n`
    } else if (Array.isArray(v.sessions)) {
      s = v.sessions
        .map((e) => `${e.session} (${e.lang}, ${e.calls || 0} calls)`)
        .join('\n')
      if (s) s += '\n'
    } else if (Array.isArray(v.jobs)) {
      s = v.jobs
        .map((e) => `${e.jobId} (${e.lang}, ${e.running ? 'running' : 'done'})`)
        .join('\n')
      if (s) s += '\n'
    } else if ('value' in v && v.value !== undefined) {
      s = typeof v.value === 'string' ? v.value : JSON.stringify(v.value)
    } else if (typeof v.text === 'string') {
      s = v.text
    }
  }

  const pushTag = (tag) => {
    if (s && !s.endsWith('\n')) s += '\n'
    s += tag + '\n'
  }

  if (v.stderr) pushTag(`[stderr] ${String(v.stderr).trimEnd()}`)

  if (v.op === 'poll') pushTag(v.running ? '[running]' : '[done]')

  if (v.timedOut) {
    pushTag(`[timeout] ${v.timeoutReason || 'timeout'}`)
  } else if (v.exitCode) {
    pushTag(`[exit ${v.exitCode}]`)
  }

  if (v.truncated && !s.includes('lines omitted')) {
    const total = v.totalLines ?? v.total ?? 0
    const shown = v.count ?? 0
    if (v.fullLogPath) pushTag(`[+${total} lines -> ${v.fullLogPath}]`)
    else if (total && shown) pushTag(`[showing ${shown} of ${total}]`)
  }

  if (v.diagnosis && v.diagnosis.hint) pushTag(`[hint] ${v.diagnosis.hint}`)

  // Empty result + isError:false already means "ran fine, produced nothing".
  return s
}

