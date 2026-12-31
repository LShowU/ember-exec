/**
 * Ember benchmark — one-shot shells vs the warm engine.
 *
 *   node bench/bench.mjs
 *
 * Prints the markdown table quoted in README.md. Numbers depend on your machine;
 * the ratios are what matter. Each scenario is the median of N=9 runs.
 */
import { spawnSync } from 'node:child_process'
import { executeFast, getExecStats, disposeExecEngine } from '../src/exec-engine.js'

const N = Number(process.env.BENCH_N || 9)

function timeSync(cmd, args) {
  const t0 = process.hrtime.bigint()
  spawnSync(cmd, args, { stdio: 'ignore', windowsHide: true })
  const t1 = process.hrtime.bigint()
  return Number(t1 - t0) / 1e6
}

async function timeWarm(req) {
  const t0 = process.hrtime.bigint()
  const r = await executeFast(req)
  const t1 = process.hrtime.bigint()
  if (!r.ok) throw new Error('warm call failed: ' + JSON.stringify(r).slice(0, 200))
  return Number(t1 - t0) / 1e6
}

function stats(arr) {
  const s = [...arr].sort((a, b) => a - b)
  const sum = s.reduce((a, b) => a + b, 0)
  return {
    median: s[Math.floor(s.length / 2)],
    p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))],
    min: s[0],
    max: s[s.length - 1],
    mean: sum / s.length,
  }
}

const fmt = (n) => (n >= 1000 ? (n / 1000).toFixed(2) + ' s' : n.toFixed(0) + ' ms')

// warm up the pools (not measured)
await executeFast({ command: '1+1', lang: 'pwsh' })
await executeFast({ command: '1+1', lang: 'python' })

const coldPwsh51 = []
for (let i = 0; i < N; i++) coldPwsh51.push(timeSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '1+1']))
const coldPwsh7 = []
for (let i = 0; i < N; i++) coldPwsh7.push(timeSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', '1+1']))
const warmPwsh = []
for (let i = 0; i < N; i++) warmPwsh.push(await timeWarm({ command: '1+1', lang: 'pwsh' }))

const coldPy = []
for (let i = 0; i < N; i++) coldPy.push(timeSync('python.exe', ['-c', 'print(1+1)']))
const warmPy = []
for (let i = 0; i < N; i++) warmPy.push(await timeWarm({ command: 'print(1+1)', lang: 'python' }))

const coldNode = []
for (let i = 0; i < N; i++) coldNode.push(timeSync('node.exe', ['-e', 'console.log(1+1)']))

// named session continuation
await executeFast({ session: 'bench', command: '$global:acc = 1', lang: 'pwsh' })
const warmSteps = []
for (let i = 0; i < N; i++) warmSteps.push(await timeWarm({ session: 'bench', command: '$global:acc = $global:acc + 1; $global:acc', lang: 'pwsh' }))
await executeFast({ op: 'session_close', session: 'bench' })

// heavy import: numpy cold vs warm session
const heavyCold = []
for (let i = 0; i < Math.max(3, Math.ceil(N / 3)); i++) heavyCold.push(timeSync('python.exe', ['-c', 'import numpy as np; print(np.arange(1000).sum())']))
await executeFast({ session: 'np', command: 'import numpy as np', lang: 'python' })
const heavyWarm = []
for (let i = 0; i < N; i++) heavyWarm.push(await timeWarm({ session: 'np', command: 'print(np.arange(1000).sum())', lang: 'python' }))
await executeFast({ op: 'session_close', session: 'np' })

const rows = [
  ['PowerShell 5.1 一次性调用', coldPwsh51],
  ['PowerShell 7 一次性调用', coldPwsh7],
  ['Ember 温热 pwsh 池', warmPwsh],
  ['Python 一次性调用', coldPy],
  ['Ember 温热 Python 内核', warmPy],
  ['Node 一次性调用', coldNode],
  ['Ember 命名会话续跑', warmSteps],
  ['Python 导入 numpy（冷）', heavyCold],
  ['Python 导入 numpy（热，会话）', heavyWarm],
]

console.log('| 场景 | 中位数 | p95 | 最小 | 最大 |')
console.log('| --- | ---: | ---: | ---: | ---: |')
for (const [label, arr] of rows) {
  const s = stats(arr)
  console.log(`| ${label} | ${fmt(s.median)} | ${fmt(s.p95)} | ${fmt(s.min)} | ${fmt(s.max)} |`)
}

const sCold = stats(coldPwsh51)
const sWarm = stats(warmPwsh)
const sColdPy = stats(coldPy)
const sWarmPy = stats(warmPy)
const sColdNp = stats(heavyCold)
const sWarmNp = stats(heavyWarm)

console.log('\nspeedup pwsh   : ' + (sCold.median / sWarm.median).toFixed(1) + 'x')
console.log('speedup python : ' + (sColdPy.median / sWarmPy.median).toFixed(1) + 'x')
console.log('speedup numpy  : ' + (sColdNp.median / sWarmNp.median).toFixed(1) + 'x')
console.log('50 pwsh calls  : ' + fmt(sCold.median * 50) + ' -> ' + fmt(sWarm.median * 50))
console.log('\nengine stats   : ' + JSON.stringify(getExecStats()))

disposeExecEngine()
