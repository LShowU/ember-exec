/**
 * Bridge to the Rust execution engine (`ember-exec --server`).
 *
 * The Rust binary keeps the warm pwsh/python pools alive, which is where the
 * latency win lives — so it runs as ONE long-lived process for the lifetime of
 * the DSH host, not one spawn per call.
 *
 * Protocol: newline-delimited JSON on stdio.
 *   -> {"id":N,"args":{...}}
 *   <- {"id":N,"result":{...}}
 *   -> {"id":N,"ping":1}          (handshake / liveness)
 *   <- {"id":N,"result":{"ok":true,"pong":true}}
 *
 * Design notes — this path is meant to be the ONLY path, so it must not fail:
 *
 *  - The child is spawned and pinged before the first call is served; a dead
 *    or missing binary throws at startup instead of degrading silently.
 *  - stderr is always drained (an undrained pipe would block the child once
 *    the buffer fills).
 *  - If the child dies, it is respawned immediately and any in-flight request
 *    is re-sent (up to MAX_RETRIES) so the caller still gets a result.
 *  - Concurrent calls are correlated by id, so responses may arrive out of
 *    order and nothing is serialised behind a single queue.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BIN = process.env.EMBER_EXEC_BIN ||
  path.join(HERE, 'bin', process.platform === 'win32' ? 'ember-exec.exe' : 'ember-exec')

const MAX_RETRIES = 2
const PING_TIMEOUT_MS = 30_000

let child = null
let ready = null
let seq = 0
let buf = ''
let stderrTail = ''
const pending = new Map()

export function rustExecBin() {
  return BIN
}

export function rustExecStats() {
  return {
    alive: !!child && child.exitCode === null,
    pid: child ? child.pid : null,
    inflight: pending.size,
    calls: seq,
    stderrTail: stderrTail.trim(),
  }
}

function splitLines(chunk) {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx)
    buf = buf.slice(idx + 1)
    if (!line.trim()) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    const entry = pending.get(msg.id)
    if (!entry) continue
    pending.delete(msg.id)
    entry.resolve(msg.result)
  }
}

function handleExit(code, signal) {
  const wasChild = child
  child = null
  ready = null
  const entries = [...pending.values()]
  pending.clear()
  const reason = `ember-exec server exited (code=${code} signal=${signal || '-'})`

  // Bring a fresh child up first: retries (and the next call) must send to it,
  // not to the dead pipe.
  if (!disposed && wasChild) {
    start().catch(() => {})
  }

  for (const entry of entries) {
    if (entry.args && entry.attempt < MAX_RETRIES) {
      // Re-issue once the new child is up, so the caller still gets a result.
      start()
        .then(() => request(entry.args, entry.attempt + 1))
        .then(entry.resolve, entry.reject)
    } else {
      entry.reject(new Error(
        `${reason}; in-flight request lost after ${entry.attempt} retries` +
        (stderrTail.trim() ? `; stderr: ${stderrTail.trim()}` : ''),
      ))
    }
  }
}

let disposed = false

function start() {
  if (disposed) return Promise.reject(new Error('ember-exec bridge disposed'))
  if (ready) return ready
  if (!fs.existsSync(BIN)) {
    return Promise.reject(new Error(
      `ember-exec binary not found at ${BIN} (set EMBER_EXEC_BIN or place it in host/bin/)`,
    ))
  }

  ready = new Promise((resolve, reject) => {
    let settled = false
    const c = spawn(BIN, ['--server'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env },
    })
    child = c
    stderrTail = ''

    c.stdout.setEncoding('utf8')
    c.stderr.setEncoding('utf8')
    c.stdout.on('data', splitLines)
    c.stderr.on('data', (d) => { stderrTail = (stderrTail + d).slice(-2000) })
    c.on('error', (err) => {
      if (!settled) { settled = true; reject(err) }
      handleExit(-1, String(err?.message || err))
    })
    c.on('exit', (code, signal) => {
      if (!settled) { settled = true; reject(new Error(`ember-exec server exited early (code=${code})`)) }
      handleExit(code, signal)
    })

    // Handshake: prove the process answers before anyone calls it.
    const id = ++seq
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error('ember-exec server did not answer ping in time'))
    }, PING_TIMEOUT_MS)
    pending.set(id, {
      args: null,
      attempt: 0,
      resolve: () => {
        clearTimeout(timer)
        if (!settled) { settled = true; resolve() }
      },
      reject: (e) => {
        clearTimeout(timer)
        if (!settled) { settled = true; reject(e) }
      },
    })
    try {
      c.stdin.write(JSON.stringify({ id, ping: 1 }) + '\n')
    } catch (err) {
      clearTimeout(timer)
      if (!settled) { settled = true; reject(err) }
    }
  })

  return ready
}

function request(args, attempt) {
  return new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { args, attempt, resolve, reject })
    try {
      child.stdin.write(JSON.stringify({ id, args }) + '\n')
    } catch (err) {
      pending.delete(id)
      reject(err)
    }
  })
}

/**
 * Run one request through the Rust engine and resolve with its result object.
 * Retries across child restarts; throws only if the binary is missing or the
 * child keeps dying.
 */
export async function rustExec(args) {
  await start()
  return request(args && typeof args === 'object' ? args : {}, 0)
}

/** Kill the child; used when the plugin unloads. */
export function disposeRustExec() {
  disposed = true
  const c = child
  child = null
  ready = null
  if (c && c.exitCode === null) {
    try { c.stdin.end() } catch {}
    try { c.kill() } catch {}
  }
  for (const entry of pending.values()) {
    entry.reject(new Error('ember-exec bridge disposed'))
  }
  pending.clear()
}

/** Restore after a dispose (mainly for tests). */
export function _resetRustExecForTests() {
  disposed = false
}

export async function rustExecWarm() {
  await start()
}
