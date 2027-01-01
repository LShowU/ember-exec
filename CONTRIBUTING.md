# Contributing to ember-exec

Thanks for wanting to make **Ember** faster, steadier and friendlier for AI agents.
This page is everything you need to go from clone to merged pull request.

## 1. Get set up

```bash
git clone https://github.com/LShowU/ember-exec.git
cd ember-exec
node --version        # Node.js >= 18
```

No dependencies to install — Ember ships with zero third-party packages.
On Windows you also need PowerShell (5.1 or 7+); for `lang: "python"` you need a Python 3 interpreter
(`python` or `python3` on `PATH`, or a `.venv` / `venv` in the working directory).

## 2. Make sure it is green before you change anything

```bash
npm run check         # syntax check every entry point
npm test              # functional selftest (expects 20/20)
npm run bench         # performance baseline (prints the README table)
```

## 3. Working on the engine

| Area | Where |
| --- | --- |
| Tool schema & public API | `src/exec-engine.js` → `TOOL_PARAMETERS`, `executeFast`, `createToolDefinition` |
| PowerShell worker / protocol | `src/exec-engine.js` → pwsh worker script + `__EMBER_READY__` / `__EMBER_JOB__` / `__EMBER_DONE__` framing |
| Python kernel / protocol | `src/exec-engine.js` → python worker script + `__EMBER_PY_*` framing |
| Native primitives | `src/exec-engine.js` → the `op === '…'` branches (`ls`, `tail`, `find`, `grep`, `proc`, `http`, `ports`, `json`, `env`, `diff`, `batch`) |
| CLI | `bin/ember-exec.mjs` |
| MCP server | `mcp/server.mjs` |
| Tests / benchmark | `test/selftest.mjs`, `bench/bench.mjs` |

A few rules that keep the engine honest:

- **No dependencies.** The engine must keep working with a bare `node` install.
- **Never leak escaping.** Commands travel as Base64 frames; do not reintroduce string interpolation into shell snippets.
- **Keep `ok: true` noise-free.** Extra keys in the success payload are fine; a new failure path must carry a one-line `diagnosis`.
- **Protocol markers stay paired.** If you touch a `__EMBER_*` marker, update the worker script *and* the parser that reads it.
- **Backwards compatible args.** New request fields are optional; unknown fields must be ignored, never rejected.

## 4. Commit style

We use short, imperative subjects, optionally with a scope:

```
feat(python): keep matplotlib figures alive across session calls
fix(http): honour no_proxy for localhost requests
docs: add MCP client snippet for Claude Desktop
perf(pwsh): reuse the encoded command buffer
test: cover op=diff two-file mode
```

## 5. Pull requests

1. Fork, branch off `main` (`feat/…`, `fix/…`, `docs/…`).
2. Keep the diff focused; add a selftest assertion for anything behavioural.
3. Make sure `npm run check` and `npm test` pass.
4. If you changed the hot path, include before/after numbers from `npm run bench`.
5. Fill in the PR template, and link the issue it closes.

## 6. Reporting issues

- **Bugs / features** → [Issues](https://github.com/LShowU/ember-exec/issues) (the templates ask for your OS, Node version and the exact `executeFast()` request).
- **Questions & ideas** → [Discussions](https://github.com/LShowU/ember-exec/discussions).
- **Security problems** → follow [SECURITY.md](SECURITY.md); please do not open a public issue.

By contributing you agree that your work is released under the [MIT License](LICENSE), and that everyone behaves according to the [Code of Conduct](CODE_OF_CONDUCT.md).
