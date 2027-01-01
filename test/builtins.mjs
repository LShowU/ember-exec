/**
 * Unit tests for the in-process builtins (no shell, no child process).
 * Run with:  node test/builtins.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runBuiltin, tokenize, expandGlob, BUILTIN_NAMES } from '../src/builtins.js'

const results = []
function check(name, cond, extra = '') {
  results.push({ name, pass: Boolean(cond) })
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + name + (extra ? '  -> ' + extra : ''))
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ember-builtins-'))
const write = (name, text) => { const p = path.join(tmp, name); fs.writeFileSync(p, text, 'utf8'); return p }
const fileA = write('a.txt', 'alpha\nbeta\ngamma\nalpha\n')
const fileB = write('b.txt', 'one\ntwo\n')
const fileDup = write('dup.txt', 'alpha\nalpha\nbeta\nbeta\nbeta\n')
fs.mkdirSync(path.join(tmp, 'dir'), { recursive: true })
write(path.join('dir', 'c.txt'), 'gamma\ndelta\n')

// ---- tokenizer ----------------------------------------------------------
check('tokenize splits on spaces', JSON.stringify(tokenize('echo a b c')) === JSON.stringify(['echo', 'a', 'b', 'c']))
check('tokenize honours double quotes', JSON.stringify(tokenize('echo "a b c"')) === JSON.stringify(['echo', 'a b c']))
check('tokenize honours single quotes', JSON.stringify(tokenize("echo 'x y'")) === JSON.stringify(['echo', 'x y']))
check('tokenize rejects pipes', tokenize('echo a | wc -l') === null)
check('tokenize rejects redirects', tokenize('echo a > f') === null)
check('tokenize rejects variables', tokenize('echo $HOME') === null)
check('tokenize rejects command substitution', tokenize('echo `date`') === null)
check('tokenize rejects unterminated quote', tokenize('echo "oops') === null)
check('tokenize rejects semicolons', tokenize('echo a; echo b') === null)

// ---- globs --------------------------------------------------------------
check('glob expands *.txt', expandGlob('*.txt', tmp).length === 3)
check('glob keeps literal when nothing matches', expandGlob('*.nope', tmp)[0] === '*.nope')

// ---- echo / pwd / true / false -----------------------------------------
let r = await runBuiltin('echo hello', { cwd: tmp })
check('echo hello', r.ok && r.output === 'hello', JSON.stringify(r.output))
r = await runBuiltin('echo -n no newline', { cwd: tmp })
check('echo -n', r.ok && r.output === 'no newline', JSON.stringify(r.output))
r = await runBuiltin('pwd', { cwd: tmp })
check('pwd returns cwd', r.ok && r.output === tmp, JSON.stringify(r.output))
r = await runBuiltin('true', { cwd: tmp })
check('true exits 0', r.ok && r.exitCode === 0)
r = await runBuiltin('false', { cwd: tmp })
check('false exits 1', !r.ok && r.exitCode === 1)

// ---- cat ----------------------------------------------------------------
r = await runBuiltin('cat a.txt', { cwd: tmp })
check('cat reads file', r.ok && r.output.includes('alpha'), JSON.stringify(r.output))
r = await runBuiltin('cat nope.txt', { cwd: tmp })
check('cat missing file fails', !r.ok && r.stderr.includes('No such file'), JSON.stringify(r.stderr))

// ---- wc -----------------------------------------------------------------
r = await runBuiltin('wc -l a.txt', { cwd: tmp })
check('wc -l', r.ok && r.output.trim().split(/\s+/)[0] === '4', JSON.stringify(r.output))
r = await runBuiltin('wc -c a.txt', { cwd: tmp })
check('wc -c matches file size', r.ok && Number(r.output.trim().split(/\s+/)[0]) === fs.statSync(fileA).size, JSON.stringify(r.output))

// ---- head / tail --------------------------------------------------------
r = await runBuiltin('head -n 2 a.txt', { cwd: tmp })
check('head -n 2', r.ok && r.output === 'alpha\nbeta', JSON.stringify(r.output))
r = await runBuiltin('tail -n 1 b.txt', { cwd: tmp })
check('tail -n 1', r.ok && r.output === 'two', JSON.stringify(r.output))

// ---- grep ---------------------------------------------------------------
r = await runBuiltin('grep gamma a.txt', { cwd: tmp })
check('grep finds line', r.ok && r.output === 'gamma', JSON.stringify(r.output))
r = await runBuiltin('grep -c alpha a.txt', { cwd: tmp })
check('grep -c counts', r.ok && r.output.trim() === '2', JSON.stringify(r.output))
r = await runBuiltin('grep -n beta a.txt', { cwd: tmp })
check('grep -n numbers', r.ok && r.output === '2:beta', JSON.stringify(r.output))
r = await runBuiltin('grep zzz a.txt', { cwd: tmp })
check('grep no match exits 1', !r.ok && r.exitCode === 1)

// ---- ls -----------------------------------------------------------------
r = await runBuiltin('ls', { cwd: tmp })
check('ls lists entries', r.ok && r.output.includes('a.txt') && r.output.includes('dir'), JSON.stringify(r.output))
r = await runBuiltin('ls -l', { cwd: tmp })
check('ls -l long format', r.ok && /a\.txt/.test(r.output) && /\d{4}-\d{2}-\d{2}/.test(r.output), JSON.stringify(r.output.slice(0, 80)))

// ---- sort / uniq / cut / nl / rev --------------------------------------
r = await runBuiltin('sort a.txt', { cwd: tmp })
check('sort orders lines', r.ok && r.output.split('\n')[0] === 'alpha')
r = await runBuiltin('sort -r a.txt', { cwd: tmp })
check('sort -r reverses', r.ok && r.output.split('\n')[0] === 'gamma')
r = await runBuiltin('uniq dup.txt', { cwd: tmp })
check('uniq collapses adjacent duplicates', r.ok && r.output.split('\n').length === 2, JSON.stringify(r.output))
r = await runBuiltin('uniq -c dup.txt', { cwd: tmp })
check('uniq -c counts', r.ok && r.output.includes('2 alpha') && r.output.includes('3 beta'), JSON.stringify(r.output))
r = await runBuiltin('nl b.txt', { cwd: tmp })
check('nl numbers lines', r.ok && r.output.split('\n')[0].trim().startsWith('1'), JSON.stringify(r.output))
r = await runBuiltin('rev b.txt', { cwd: tmp })
check('rev reverses', r.ok && r.output.split('\n')[0] === 'eno', JSON.stringify(r.output))

// ---- mkdir / rm / cp / mv / touch --------------------------------------
r = await runBuiltin('mkdir -p sub/deep', { cwd: tmp })
check('mkdir -p', r.ok && fs.existsSync(path.join(tmp, 'sub', 'deep')))
r = await runBuiltin('touch newfile.txt', { cwd: tmp })
check('touch creates file', r.ok && fs.existsSync(path.join(tmp, 'newfile.txt')))
r = await runBuiltin('cp a.txt copy.txt', { cwd: tmp })
check('cp copies', r.ok && fs.readFileSync(path.join(tmp, 'copy.txt'), 'utf8') === fs.readFileSync(fileA, 'utf8'))
r = await runBuiltin('mv copy.txt moved.txt', { cwd: tmp })
check('mv renames', r.ok && fs.existsSync(path.join(tmp, 'moved.txt')) && !fs.existsSync(path.join(tmp, 'copy.txt')))
r = await runBuiltin('rm moved.txt', { cwd: tmp })
check('rm deletes', r.ok && !fs.existsSync(path.join(tmp, 'moved.txt')))
r = await runBuiltin('rm -rf sub', { cwd: tmp })
check('rm -rf removes tree', r.ok && !fs.existsSync(path.join(tmp, 'sub')))
r = await runBuiltin('rm -rf nope', { cwd: tmp })
check('rm -rf on missing path succeeds', r.ok)

// ---- misc ---------------------------------------------------------------
r = await runBuiltin('basename /x/y/z.txt', { cwd: tmp })
check('basename', r.ok && r.output === 'z.txt')
r = await runBuiltin('dirname /x/y/z.txt', { cwd: tmp })
check('dirname', r.ok && r.output === '/x/y')
r = await runBuiltin('hostname', { cwd: tmp })
check('hostname', r.ok && r.output.length > 0 && r.output === os.hostname())
r = await runBuiltin('seq 3', { cwd: tmp })
check('seq 3', r.ok && r.output === '1\n2\n3', JSON.stringify(r.output))
r = await runBuiltin('test -f a.txt', { cwd: tmp })
check('test -f existing', r.ok && r.exitCode === 0)
r = await runBuiltin('test -f nope.txt', { cwd: tmp })
check('test -f missing', r.exitCode === 1)
r = await runBuiltin('[ -d dir ]', { cwd: tmp })
check('[ -d dir ]', r.ok && r.exitCode === 0)

// ---- fallback behaviour -------------------------------------------------
r = await runBuiltin('git status', { cwd: tmp })
check('unknown command returns null (fallback)', r === null)
r = await runBuiltin('echo a | cat', { cwd: tmp })
check('metacharacter returns null (fallback)', r === null)
r = await runBuiltin('cat a.txt && echo done', { cwd: tmp })
check('&& returns null (fallback)', r === null)

// ---- truncation ---------------------------------------------------------
const big = write('big.txt', 'x'.repeat(5000) + '\n')
r = await runBuiltin('cat big.txt', { cwd: tmp, maxChars: 100 })
check('output is capped by maxChars', r.ok && r.output.length <= 100 && r.truncated === true, 'len=' + r.output.length)

// ---- builtin coverage ---------------------------------------------------
check('builtins registry has the common commands',
  ['echo', 'cat', 'ls', 'grep', 'wc', 'head', 'tail', 'sort', 'mkdir', 'rm', 'cp', 'mv', 'touch']
    .every((n) => BUILTIN_NAMES.includes(n)),
  'count=' + BUILTIN_NAMES.length)

// ---- speed sanity -------------------------------------------------------
const t0 = performance.now()
for (let i = 0; i < 200; i++) await runBuiltin('echo hi', { cwd: tmp })
const per = (performance.now() - t0) / 200
check('builtin echo is sub-millisecond', per < 1, per.toFixed(3) + ' ms/call')

// ---- file cache invalidation -------------------------------------------
const cachedFile = write('cached.txt', 'one\ntwo\n')
let cr = await runBuiltin('wc -l cached.txt', { cwd: tmp })
check('wc counts before edit', cr.ok && cr.output.trim().split(/\s+/)[0] === '2', JSON.stringify(cr.output))
// rewrite with a different length so (mtime, size) changes
fs.writeFileSync(cachedFile, 'one\ntwo\nthree\nfour\n')
cr = await runBuiltin('wc -l cached.txt', { cwd: tmp })
check('cache invalidates when the file changes', cr.ok && cr.output.trim().split(/\s+/)[0] === '4', JSON.stringify(cr.output))
cr = await runBuiltin('cat cached.txt', { cwd: tmp })
check('cat returns fresh content after edit', cr.ok && cr.output.includes('four'), JSON.stringify(cr.output))

// ---- repeated read should be fast --------------------------------------
const warmFile = write('warm.txt', Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n') + '\n')
await runBuiltin('wc -l warm.txt', { cwd: tmp })   // populate cache
const t1 = performance.now()
for (let i = 0; i < 200; i++) await runBuiltin('wc -l warm.txt', { cwd: tmp })
const perRead = (performance.now() - t1) / 200
check('cached wc -l on 2k lines is sub-millisecond', perRead < 1, perRead.toFixed(4) + ' ms/call')

fs.rmSync(tmp, { recursive: true, force: true })

const failed = results.filter((x) => !x.pass)
console.log('\n==== ' + (results.length - failed.length) + '/' + results.length + ' passed ====')
if (failed.length) {
  console.log('FAILED: ' + failed.map((f) => f.name).join('; '))
  process.exit(1)
}
