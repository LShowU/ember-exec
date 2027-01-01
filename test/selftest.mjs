/**
 * Smoke test for ember-exec — exercises the warm pools, named sessions, background
 * jobs, native primitives and failure diagnosis. Run with:  node test/selftest.mjs
 */
import path from 'node:path'
import { spawnSync } from 'node:child_process'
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

// 3b. the very first warm call of a *fresh* process must answer too. The prewarm
//     scheduled at import time used to race with it: it ran its own warm-up job on
//     the worker the first caller had already claimed, overwriting activeJob and
//     leaving that caller to time out with empty output (the CLI smoke test path).
{
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'ember-exec.mjs'), '1+1'], { encoding: 'utf8', timeout: 40_000 })
  let j = null
  try { j = JSON.parse(r.stdout) } catch {}
  check('fresh CLI process: first warm call answers', Boolean(j && j.ok && String(j.output).trim() === '2'), 'ms=' + (j && j.ms) + ' ' + String(r.stdout || r.stderr || '').slice(0, 120))
}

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

// 10. streaming output (pwsh + python)
const pwshChunks = []
const pwshStreamed = await executeFast({
  command: 'Write-Output "line1"; Write-Output "line2"',
  lang: 'pwsh',
  onOutput: (chunk, stream) => pwshChunks.push({ chunk, stream }),
})
check(
  'pwsh streams chunks to onOutput',
  pwshStreamed.ok && pwshChunks.length >= 1 && pwshChunks.every((c) => c.stream === 'stdout' || c.stream === 'stderr'),
  'chunks=' + pwshChunks.length,
)
check(
  'pwsh output still complete with streaming',
  String(pwshStreamed.output).includes('line1') && String(pwshStreamed.output).includes('line2'),
)

const pyChunks = []
const pyStreamed = await executeFast({
  command: 'import sys\nprint("py-line1", flush=True)\nprint("py-err", file=sys.stderr, flush=True)',
  lang: 'python',
  onOutput: (chunk, stream) => pyChunks.push({ chunk, stream }),
})
check(
  'python streams chunks to onOutput',
  pyStreamed.ok && pyChunks.length >= 1 && pyChunks.some((c) => c.stream === 'stdout'),
  'chunks=' + pyChunks.length,
)
check(
  'python output still complete with streaming',
  String(pyStreamed.output).includes('py-line1'),
)

// a throwing callback must not break the engine
const safeStreamed = await executeFast({
  command: 'Write-Output "safe"',
  lang: 'pwsh',
  onOutput: () => { throw new Error('callback boom') },
})
check('onOutput throwing does not break execution', safeStreamed.ok === true && String(safeStreamed.output).includes('safe'))

// 11. cancellation via AbortSignal (pwsh warm pool)
const ac = new AbortController()
setTimeout(() => ac.abort('user cancelled'), 400)
const cancelledPwsh = await executeFast({
  command: 'Start-Sleep -Seconds 30',
  lang: 'pwsh',
  signal: ac.signal,
  timeoutMs: 60000,
})
check(
  'pwsh long command can be cancelled',
  cancelledPwsh.ok === false && cancelledPwsh.cancelled === true && cancelledPwsh.cancelReason === 'user cancelled',
  JSON.stringify({ cancelled: cancelledPwsh.cancelled, reason: cancelledPwsh.cancelReason, exitCode: cancelledPwsh.exitCode }),
)

// already-aborted signal returns immediately
const pre = new AbortController()
pre.abort('already done')
const preCancelled = await executeFast({ command: 'Write-Output "never"', lang: 'pwsh', signal: pre.signal })
check('already-aborted signal is honoured', preCancelled.cancelled === true && preCancelled.ok === false)

// cancellation for a detachable/background command
const ac2 = new AbortController()
setTimeout(() => ac2.abort(), 300)
const cancelledBg = await executeFast({
  command: 'Start-Sleep -Seconds 30',
  lang: 'pwsh',
  signal: ac2.signal,
  detachOnTimeout: true,
  timeoutMs: 60000,
})
check('detachable command can be cancelled', cancelledBg.ok === false && cancelledBg.cancelled === true, JSON.stringify(cancelledBg.cancelReason))

// python kernel cancellation
const ac3 = new AbortController()
setTimeout(() => ac3.abort(), 400)
const cancelledPy = await executeFast({
  command: 'import time\ntime.sleep(30)',
  lang: 'python',
  signal: ac3.signal,
  timeoutMs: 60000,
})
check('python kernel command can be cancelled', cancelledPy.ok === false && cancelledPy.cancelled === true)

disposeExecEngine()

const failed = results.filter((r) => !r.pass)
console.log('\n==== ' + (results.length - failed.length) + '/' + results.length + ' passed ====')
if (failed.length) {
  console.log('FAILED: ' + failed.map((f) => f.name).join('; '))
  process.exit(1)
}
