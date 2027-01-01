#!/usr/bin/env node
/**
 * ember-exec MCP server (stdio transport, newline-delimited JSON-RPC 2.0).
 *
 * Exposes a single tool named `ember_exec` whose arguments are passed straight to
 * executeFast(). Long-running state (warm pools, named sessions, background jobs)
 * lives for the lifetime of this server process.
 *
 * Performance notes:
 *   - Requests are handled CONCURRENTLY (no global queue). A serial queue made
 *     N parallel tool calls cost N × latency.
 *   - The stdio line splitter is hand-rolled instead of `readline`, and the
 *     response envelope is assembled with a single JSON.stringify of the payload
 *     (no double escaping).
 *   - The engine is imported LAZILY. `initialize` is answered before the engine
 *     module is parsed, which is what keeps handshake latency low; the import
 *     happens on the first `tools/list` / `tools/call` instead.
 *
 * Example MCP client config:
 *   { "mcpServers": { "ember-exec": { "command": "node", "args": ["/path/to/mcp/server.mjs"] } } }
 */
import fs from 'node:fs'

const SERVER_INFO = { name: 'ember-exec', version: '0.2.0' }
const RESULT_PREFIX = '{"jsonrpc":"2.0","id":'
const RESULT_MID = ',"result":{"content":[{"type":"text","text":'
const RESULT_TAIL = '}],"isError":false}}\n'

// ---- lazy engine -----------------------------------------------------------
let enginePromise = null
function engine() {
  if (!enginePromise) enginePromise = import('../src/exec-engine.js')
  return enginePromise
}

/**
 * Write a response line to stdout.
 *
 * `fs.writeSync(1, …)` is ~25 % faster than `process.stdout.write(…)` for small
 * lines (measured: 0.055 ms vs 0.073 ms per round trip) because it skips the
 * stream's async machinery. Anything larger than a pipe buffer falls back to
 * the stream so a slow reader can never block the event loop.
 */
const SYNC_WRITE_MAX = 8192
function write(line) {
  if (line.length <= SYNC_WRITE_MAX) {
    try { fs.writeSync(1, line); return } catch {}
  }
  process.stdout.write(line)
}

function sendResult(id, text) {
  write(RESULT_PREFIX + JSON.stringify(id) + RESULT_MID + JSON.stringify(text) + RESULT_TAIL)
}


function sendJson(id, obj) {
  write(JSON.stringify(obj) + '\n')
}

async function handle(msg) {
  if (!msg || typeof msg !== 'object') return
  const { id, method, params } = msg

  if (method === 'initialize') {
    sendJson(id, {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: (params && params.protocolVersion) || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    })
    return
  }

  if (typeof method === 'string' && method.startsWith('notifications/')) return

  if (method === 'ping') {
    sendJson(id, { jsonrpc: '2.0', id, result: {} })
    return
  }

  if (method === 'tools/list') {
    const e = await engine()
    sendJson(id, {
      jsonrpc: '2.0',
      id,
      result: {
        tools: [{
          name: e.TOOL_NAME,
          description: e.TOOL_DESCRIPTION,
          inputSchema: { type: 'object', properties: e.TOOL_PARAMETERS, additionalProperties: true },
        }],
      },
    })
    return
  }

  if (method === 'tools/call') {
    const e = await engine()
    const name = params && params.name
    if (name !== e.TOOL_NAME) {
      sendJson(id, { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } })
      return
    }
    try {
      const args = (params && params.arguments) || {}
      const res = await e.executeFast(args)
      sendResult(id, args.verbose ? JSON.stringify(res) : e.compactText(res))
    } catch (err) {
      sendResult(id, String((err && err.message) || err))
    }
    return
  }

  if (id !== undefined && id !== null) {
    sendJson(id, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  }
}

// ---- stdio line splitter (no readline, no per-line object allocation) -------
let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    // Fire and forget: responses are matched by id, so they may finish in any
    // order. This is what makes N parallel tool calls cost 1× latency.
    handle(msg).catch(() => {})
  }
})
process.stdin.on('end', async () => {
  try {
    if (enginePromise) (await enginePromise).disposeExecEngine()
  } catch {}
  process.exit(0)
})
