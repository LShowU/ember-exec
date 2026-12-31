#!/usr/bin/env node
/**
 * ember-exec MCP server (stdio transport, newline-delimited JSON-RPC 2.0).
 *
 * Exposes a single tool named `ember_exec` whose arguments are passed straight to
 * executeFast(). Long-running state (warm pools, named sessions, background jobs)
 * lives for the lifetime of this server process.
 *
 * Example MCP client config:
 *   { "mcpServers": { "ember-exec": { "command": "node", "args": ["/path/to/mcp/server.mjs"] } } }
 */
import readline from 'node:readline'
import {
  executeFast,
  disposeExecEngine,
  TOOL_NAME,
  TOOL_DESCRIPTION,
  TOOL_PARAMETERS,
} from '../src/exec-engine.js'

const SERVER_INFO = { name: 'ember-exec', version: '0.1.0' }
const INPUT_SCHEMA = {
  type: 'object',
  properties: TOOL_PARAMETERS,
  additionalProperties: true,
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

let queue = Promise.resolve()

async function handle(msg) {
  if (!msg || typeof msg !== 'object') return
  const { id, method, params } = msg

  if (method === 'initialize') {
    send({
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
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }

  if (method === 'tools/list') {
    send({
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
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } })
      return
    }
    try {
      const res = await executeFast((params && params.arguments) || {})
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(res) }], isError: false },
      })
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: String((err && err.message) || err) }], isError: true },
      })
    }
    return
  }

  if (id !== undefined && id !== null) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  const t = line.trim()
  if (!t) return
  let msg
  try { msg = JSON.parse(t) } catch { return }
  queue = queue.then(() => handle(msg)).catch(() => {})
})
rl.on('close', () => {
  queue.finally(() => {
    try { disposeExecEngine() } catch {}
    process.exit(0)
  })
})
