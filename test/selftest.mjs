/**
 * Smoke test for ember-exec — exercises the warm pools, named sessions, background
 * jobs, native primitives and failure diagnosis. Run with:  node test/selftest.mjs
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { executeFast, getExecStats, disposeExecEngine } from '../src/exec-engine.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const results = []
function check(name, cond, extra = '') {
  results.push({ name, pass: Boolean(cond) })
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? '  -> ' + extra : ''))
}

// 1. named pwsh session persistence
const a1 = await executeFast({ session: 't', command: '$global:probe = 41; "set"', lang: 'pwsh' })
const a2 = await executeFast({ session: 't', command: '$global:probe + 1', lang: 'pwsh' })
check('pwsh named session persists variables', a1.ok && a2.ok && a2.output.trim() === '42', JSON.stringify(a2.output))

// 2. named python session persistence
const p1 = await executeFast({ session: 'py', command: 'import math\nval = math.sqrt(144)', lang: 'python' })
const p2 = await executeFast({ session: 'py', command: 'print(int(val) + 1)', lang: 'python' })
check('python named session persists globals', p1.ok && p2.ok && p2.output.trim() === '13', JSON.stringify(p2.output))

// 3. warm latency on a repeat call
const w1 = await executeFast({ command: '1+1', lang: 'pwsh' })
check('warm pwsh call under 2s', w1.ok && w1.ms < 2000, 'ms=' + w1.ms)

// 4. native primitives
const ls = await executeFast({ op: 'ls', dir: ROOT })
check('op=ls returns entries', ls.ok && ls.entries.length > 0, 'count=' + ls.count)
const find = await executeFast({ op: 'find', dir: ROOT, pattern: '*.mjs', ext: '.mjs' })
check('op=find matches .mjs files', find.ok && find.count >= 1, 'count=' + find.count)
const grep = await executeFast({ op: 'grep', dir: path.join(ROOT, 'src'), pattern: 'executeFast', ext: '.js' })
check('op=grep finds matches', grep.ok && grep.count >= 1, 'count=' + grep.count)
const jsonOp = await executeFast({ op: 'json', file: path.join(ROOT, 'package.json'), query: 'version' })
check('op=json dot path query', jsonOp.ok && Boolean(jsonOp.value), JSON.stringify(jsonOp.value))
const envOp = await executeFast({ op: 'env', dir: ROOT })
check('op=env reports binaries', envOp.ok && Boolean(envOp.binaries.node.path), String(envOp.binaries.pwsh.path))
const proc = await executeFast({ op: 'proc', limit: 5 })
check('op=proc lists processes', proc.ok && proc.processes.length > 0, 'count=' + proc.count)
const ports = await executeFast({ op: 'ports', ports: [9222, 9333, 7890] })
check('op=ports probes', ports.ok && Array.isArray(ports.results), JSON.stringify(ports.results.map((r) => r.port + ':' + r.open)))
const diff = await executeFast({ op: 'diff', fileA: path.join(ROOT, 'package.json'), fileB: path.join(ROOT, 'package.json') })
check('op=diff identical files', diff.ok && diff.identical === true, JSON.stringify(diff.identical))

// 5. background job + poll + kill
const bg = await executeFast({
  command: "setTimeout(()=>{console.log('bg-done')}, 800)",
  lang: 'node',
  background: true,
})
check('background job starts', bg.ok && Boolean(bg.jobId), String(bg.jobId))
if (bg.jobId) {
  const polled = await executeFast({ op: 'poll', jobId: bg.jobId, waitMs: 4000 })
  check('op=poll sees background output', polled.ok && String(polled.output).includes('bg-done'), JSON.stringify(polled.output).slice(0, 120))
  const jobs = await executeFast({ op: 'jobs' })
  check('op=jobs lists job', jobs.ok && jobs.count >= 1, 'count=' + jobs.count)
  const killed = await executeFast({ op: 'kill', jobId: bg.jobId })
  check('op=kill terminates job', killed.ok === true, JSON.stringify(killed.wasRunning))
}

// 6. failure diagnosis
const bad = await executeFast({ command: 'import definitely_not_a_module_xyz', lang: 'python' })
check('failure carries diagnosis', bad.ok === false && Boolean(bad.diagnosis) && bad.diagnosis.code === 'MODULE_NOT_FOUND', JSON.stringify(bad.diagnosis && bad.diagnosis.code))

// 7. sessions listing + close
const sess = await executeFast({ op: 'sessions' })
check('op=sessions lists active sessions', sess.ok && sess.count >= 2, 'count=' + sess.count)
const closed = await executeFast({ op: 'session_close', session: 't' })
check('op=session_close closes session', closed.ok && closed.existed === true, JSON.stringify(closed.existed))

// 8. batch
const batch = await executeFast({
  op: 'batch',
  tasks: [{ op: 'ports', ports: [9222] }, { op: 'ls', dir: ROOT }],
})
check('op=batch runs tasks', batch.ok && batch.results.length === 2, 'count=' + batch.count)

// 9. stats
const stats = getExecStats()
check('stats available', stats.calls > 0 && stats.version === 3, 'calls=' + stats.calls)

disposeExecEngine()

const failed = results.filter((r) => !r.pass)
console.log('\n==== ' + (results.length - failed.length) + '/' + results.length + ' passed ====')
if (failed.length) {
  console.log('FAILED: ' + failed.map((f) => f.name).join('; '))
  process.exit(1)
}
