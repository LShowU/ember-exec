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
 *     N parallel tool calls cost N × latency; fastsh-style batching needs
 *     parallelism.
 *   - The stdio line splitter is hand-rolled instead of `readline`, and the
 *     response envelope is assembled with a single JSON.stringify of the payload
 *     (no double escaping).
 *
 * Example MCP client config:
 *   { "mcpServers": { "ember-exec": { "command": "node", "args": ["/path/to/mcp/server.mjs"] } } }
 */
import fs from 'node:fs'
import {
  executeFast,
  disposeExecEngine,
  TOOL_NAME,
  TOOL_DESCRIPTION,
  TOOL_PARAMETERS,
} from '../src/exec-engine.js'

const SERVER_INFO = { name: 'ember-exec', version: '0.2.0' }
const INPUT_SCHEMA = {
  type: 'object',
  properties: TOOL_PARAMETERS,
  additionalProperties: true,
}
const RESULT_PREFIX = '{"jsonrpc":"2.0","id":'
const RESULT_MID = ',"result":{"content":[{"type":"text","text":'
const RESULT_TAIL = '}],"isError":false}}\n'

function sendResult(id, text) {
  write(RESULT_PREFIX + JSON.stringify(id) + RESULT_MID + JSON.stringify(text) + RESULT_TAIL)
}

function sendJson(id, obj) {
  write(JSON.stringify(obj) + '\n')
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
    sendJson(id, {
      jsonrpc: '2.0',
      id,
      result: {
        tools: [{ name: TOOL_NAME, description: TOOL_DESCRIPTION, inputSchema: INPUT_SCHEMA }],
      },
    })
    return
  }

  if (method === 'tools/call') {
    const name = params && params.name
    if (name !== TOOL_NAME) {
      sendJson(id, { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } })
      return
    }
    try {
      const res = await executeFast((params && params.arguments) || {})
      sendResult(id, JSON.stringify(res))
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
process.stdin.on('end', () => {
  try { disposeExecEngine() } catch {}
  process.exit(0)
})
