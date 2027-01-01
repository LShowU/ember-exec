/**
 * heavy-pool.mjs — runs the blocking builtins in a persistent child process.
 *
 * The engine is embedded in a long-lived host (DSH's Electron main process, or
 * an MCP server). A synchronous `du` over a large tree blocks that host for
 * hundreds of milliseconds, so the file-heavy builtins are pushed into a child
 * process instead:
 *
 *   - the host thread stays free (no UI freeze);
 *   - a runaway command can be killed outright (a blocked inline call cannot);
 *   - it is persistent, because a Node start-up (50–90 ms) costs more than most
 *     of these commands take.
 *
 * The child speaks line-delimited JSON (see heavy-worker.mjs). If the child
 * cannot be started, `run()` resolves to null and the caller falls back to the
 * inline path — the pool is an optimisation, never a hard dependency.
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const WORKER_PATH = path.join(HERE, 'heavy-worker.mjs')

/** Builtins that walk the filesystem and can block for a long time. */
export const HEAVY_BUILTINS = new Set(['du', 'grep', 'ls', 'find'])

const DEFAULT_TIMEOUT_MS = 60_000

class HeavyBuiltinPool {
  constructor() {
    this.child = null
    this.pending = new Map()
    this.seq = 0
    this.buf = ''
    this.disposed = false
  }

  _spawn() {
    // `process.execPath` is electron.exe when this engine runs inside Electron
    // (DSH's host). Spawning it without ELECTRON_RUN_AS_NODE launches a full
    // Electron app — which pops up a window on every heavy command. Force the
    // child to behave as plain Node. Harmless when the host is real node.exe.
    const child = spawn(process.execPath, [WORKER_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    child.stdout.setEncoding('utf8')
    child.stderr.on('data', () => {})
    child.stdout.on('data', (chunk) => {
      this.buf += chunk
      let idx
      while ((idx = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, idx)
        this.buf = this.buf.slice(idx + 1)
        if (!line.trim()) continue
        let msg
        try { msg = JSON.parse(line) } catch { continue }
        const entry = this.pending.get(msg.id)
        if (!entry) continue
        this.pending.delete(msg.id)
        clearTimeout(entry.timer)
        if (msg.error) entry.reject(new Error(msg.error))
        else entry.resolve(msg.result)
      }
    })
    child.on('exit', () => {
      if (this.child === child) this.child = null
      for (const [id, entry] of [...this.pending]) {
        if (entry.child === child) {
          this.pending.delete(id)
          clearTimeout(entry.timer)
          entry.reject(new Error('heavy worker exited'))
        }
      }
    })
    child.on('error', () => { if (this.child === child) this.child = null })
    this.child = child
    return child
  }

  _ensureChild() {
    if (this.disposed) return null
    if (this.child && this.child.exitCode === null) return this.child
    this.buf = ''
    try {
      return this._spawn()
    } catch {
      return null
    }
  }

  /**
   * Run one command in the child process.
   * @returns {Promise<object|null>} the runBuiltin result, or null when the pool
   *          is unavailable and the caller should run inline.
   */
  run(cmd, opts, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (this.disposed) return Promise.resolve(null)
    const child = this._ensureChild()
    if (!child) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      const id = ++this.seq
      const timer = setTimeout(() => {
        this.pending.delete(id)
        // A blocked child cannot be interrupted from the inside — kill it.
        try { child.kill() } catch {}
        reject(new Error(`heavy worker timed out after ${timeoutMs} ms`))
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      this.pending.set(id, { resolve, reject, timer, child })
      try {
        child.stdin.write(JSON.stringify({ id, cmd, opts }) + '\n')
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(err)
      }
    })
  }

  dispose() {
    this.disposed = true
    if (this.child) {
      try { this.child.kill() } catch {}
      this.child = null
    }
    for (const [id, entry] of [...this.pending]) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(new Error('pool disposed'))
    }
  }

  get running() { return Boolean(this.child && this.child.exitCode === null) }
}

let pool = null

export function getHeavyBuiltinPool() {
  if (!pool) pool = new HeavyBuiltinPool()
  return pool
}

export function disposeHeavyBuiltinPool() {
  if (pool) { pool.dispose(); pool = null }
}
