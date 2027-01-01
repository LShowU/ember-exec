/**
 * heavy-worker.mjs — a persistent child process that runs the blocking builtins.
 *
 * Why a subprocess instead of a worker thread or inline:
 *   The engine runs inside the Electron main process (DSH's host). A synchronous
 *   builtin like `du` over a large tree blocks that process for hundreds of
 *   milliseconds and freezes the UI. Pushing the file-heavy commands into a
 *   child process keeps the main thread free, and the child can be killed
 *   outright if it runs away (a blocked inline call cannot be interrupted).
 *
 *   It is persistent rather than spawn-per-command because a Node start-up
 *   costs 50-90 ms — more than most of these commands take.
 *
 * Protocol: one JSON object per line on stdin/stdout.
 *   in : { "id": 1, "cmd": "du E:/x", "opts": { "cwd": "...", "maxChars": 8000 } }
 *   out: { "id": 1, "result": { ...runBuiltin result... } }
 *        { "id": 1, "error": "message" }
 */
import { runBuiltin } from './builtins.js'

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx)
    buf = buf.slice(idx + 1)
    if (!line.trim()) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    Promise.resolve()
      .then(() => runBuiltin(msg.cmd, msg.opts || {}))
      .then((result) => {
        process.stdout.write(JSON.stringify({ id: msg.id, result }) + '\n')
      })
      .catch((err) => {
        process.stdout.write(JSON.stringify({ id: msg.id, error: String((err && err.message) || err) }) + '\n')
      })
  }
})
process.stdin.on('end', () => process.exit(0))
