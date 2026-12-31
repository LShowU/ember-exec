#!/usr/bin/env node
/**
 * ember-exec CLI — one-shot runner around the Ember warm execution engine.
 *
 * Usage:
 *   ember-exec "Get-ChildItem | Select-Object -First 5"
 *   ember-exec --lang python "import sys; print(sys.version)"
 *   ember-exec --cwd . --lang node "console.log(process.version)"
 *   ember-exec --op find --dir . --pattern "*.js" --ext ".js"
 *   ember-exec --json            # read a full request object from stdin
 *   ember-exec --stats           # print engine statistics
 *
 * Note: background jobs (background/detachOnTimeout, op=poll/kill/jobs) live in the
 * engine process, so the one-shot CLI cannot poll them across invocations. Use the
 * library API or `mcp/server.mjs` for long-running work.
 */
import fs from 'node:fs'
import { executeFast, getExecStats, disposeExecEngine } from '../src/exec-engine.js'

const HELP = `ember-exec — always-warm execution engine (one-shot CLI)

Usage:
  ember-exec [options] <code...>          Run code (default lang: pwsh)
  ember-exec --json                       Read a full JSON request object from stdin
  ember-exec --stats                      Print engine statistics
  ember-exec --help                       Show this help

Options:
  --lang <pwsh|python|node|cmd>           Language to run (default: pwsh)
  --cwd <dir>                             Working directory
  --op <op>                               Native primitive: ls|tail|find|grep|proc|http|ports|json|env|diff|batch
  --dir <dir>                             op=ls/find/grep/env/diff target directory
  --file <path>                           op=tail/json/diff target file
  --pattern <glob|text>                   op=find pattern / op=grep search text
  --ext <ext>                             op=find/grep extension filter
  --lines <n>                             op=tail line count
  --session <name>                        Named stateful session (library/MCP use only)
  --timeoutMs <n>                         Total timeout in ms
  --idleTimeoutMs <n>                     No-output idle timeout in ms
  --background                            Start in background and print the jobId (library/MCP use only)

Environment:
  EMBER_TMP               Temp directory for logs/scripts (default: <os.tmpdir()>/ember)
  EMBER_PROXY             Local proxy URL/port for op=http "proxy" mode
  EMBER_PROXY_CONFIG      Optional JSON file describing local proxy ports
`

function parseArgs(argv) {
  const flags = {}
  const rest = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--') { rest.push(...argv.slice(i + 1)); break }
    if (a === '--json') { flags.json = true; continue }
    if (a === '--help' || a === '-h') { flags.help = true; continue }
    if (a === '--stats') { flags.stats = true; continue }
    if (a === '--background') { flags.background = true; continue }
    if (a.startsWith('--') && a.includes('=')) {
      const [k, ...v] = a.slice(2).split('=')
      flags[k] = v.join('=')
      continue
    }
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const val = argv[i + 1]
      if (val === undefined || (val.startsWith('--') && val !== '--')) flags[key] = true
      else { flags[key] = val; i++ }
      continue
    }
    rest.push(a)
  }
  return { flags, rest }
}

const NUMERIC = new Set(['timeoutMs', 'idleTimeoutMs', 'lines', 'head', 'maxLines', 'maxChars', 'waitMs', 'limit', 'pid', 'port', 'maxResults', 'maxMatches', 'contextLines'])

function toReq(flags, rest) {
  const req = {}
  for (const [k, v] of Object.entries(flags)) {
    if (['json', 'help', 'stats'].includes(k)) continue
    req[k] = NUMERIC.has(k) && typeof v === 'string' && !Number.isNaN(Number(v)) ? Number(v) : v
  }
  if (rest.length) req.code = rest.join(' ')
  return req
}

const { flags, rest } = parseArgs(process.argv.slice(2))

if (flags.help) {
  console.log(HELP)
  process.exit(0)
}

if (flags.stats) {
  console.log(JSON.stringify(getExecStats(), null, 2))
  disposeExecEngine()
  process.exit(0)
}

let req
try {
  if (flags.json) {
    const raw = fs.readFileSync(0, 'utf8')
    req = JSON.parse(raw || '{}')
  } else {
    req = toReq(flags, rest)
    if (!req.code && !req.op) {
      console.error(HELP)
      process.exit(2)
    }
  }
} catch (err) {
  console.error('ember-exec: ' + (err?.message || err))
  process.exit(2)
}

const res = await executeFast(req)
console.log(JSON.stringify(res, null, 2))
disposeExecEngine()
process.exit(res && res.ok ? 0 : 1)
