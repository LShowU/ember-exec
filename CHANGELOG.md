# Changelog

All notable changes to **ember-exec** are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[Semantic Versioning](https://semver.org/).

## [0.2.0] — 2027-01-01

### Added

- **In-process POSIX builtins (`lang: "sh"`)** — 34 commands (echo / pwd / cat / ls / grep / wc /
  head / tail / sort / uniq / cut / tr / nl / rev / mkdir / rm / cp / mv / touch / basename /
  dirname / hostname / whoami / date / sleep / seq / stat / du / which / test …) executed in Node
  with **no child shell at all**. ~0.05 ms per call, i.e. 200–300× faster than a warm pwsh round
  trip. Quoting, globs and exit codes are POSIX; pipes / redirects / variables are rejected with a
  clear message instead of silently running under PowerShell semantics.
- **Batch pool pre-warm** — `op: "batch"` now spawns the shell workers up front and queues tasks
  behind them, instead of paying a cold start per overflow task. A batch of 10 PowerShell tasks
  went from ~720 ms to ~70 ms steady state (first batch still pays the one-time warm-up).
- **First-command warm-up** — a freshly spawned worker absorbs the ~350 ms first-command compile
  during `ensureWarm`, and one worker is pre-warmed at import, so the first real tool call is fast.
- **`stats.builtinHits`** — how many calls were served without touching a shell.

### Changed

- `lang: "sh"` / `"posix"` / `"bash"` / `"builtin"` are now recognised aliases.

## [0.1.0] — 2026-12-31

First public release.

### Added

- **Warm PowerShell worker pool** — persistent `pwsh` / `powershell` workers, Base64-framed
  UTF-8 stdin/stdout, stdout/stderr separated, ms-level round trips (~16 ms median, 41× faster
  than one-shot PowerShell).
- **Warm Python kernel pool** — persistent kernels keyed by `(pythonBin, session)` with automatic
  `.venv` / `venv` discovery, hot `sys.modules`, ~600 MB idle RSS recycling, and a stateless pool
  for one-shot calls (~7 ms median, 32× faster than `python -c`).
- **Named stateful sessions** — `session: "name"` persists cwd, venv, environment and variables
  for both pwsh and python; `reset: true` and `op: "session_close"` to manage them; 10 min idle GC.
- **Background jobs** — `background: true` / `detachOnTimeout: true` return a `jobId`; manage with
  `op: "poll"` (with `waitMs`), `"kill"` and `"jobs"`.
- **Structured failure diagnosis** — one-line `diagnosis` on failures (missing module, port in use,
  command not found, file lock, PS 5.1 syntax, network errors); `ok: true` payloads stay noise-free.
- **Zero-shell native primitives** — `ls`, `tail`, `find`, `grep`, `proc`, `http`, `ports`, `json`,
  `env`, `diff`, and `batch` for concurrent probes, all returning structured JSON.
- **Multi-language runner** — `pwsh`, `python`, `node`, `cmd`, with `cwd`, `timeoutMs` and
  `idleTimeoutMs`.
- **CLI** — `ember-exec [options] <code...>`, plus `--json` (full request via stdin) and `--stats`.
- **MCP server** — stdio transport exposing the `ember_exec` tool with the full argument schema.
- **Tool definition export** — `createToolDefinition()` for any host that wants to register the
  engine as a native tool.
- **Docs & community** — landing page with benchmarks and architecture, `CONTRIBUTING.md`,
  `CODE_OF_CONDUCT.md`, `SECURITY.md`, `SUPPORT.md`, issue/PR templates, CI workflow and benchmark suite.

[0.1.0]: https://github.com/LShowU/ember-exec/releases/tag/v0.1.0
