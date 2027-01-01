# Support

Need a hand with **ember-exec**? Here is where to go.

| What you need | Where |
| --- | --- |
| Setup help, usage questions, ideas | [Discussions](https://github.com/LShowU/ember-exec/discussions) |
| Reproducible bugs | [Issues](https://github.com/LShowU/ember-exec/issues) (bug report template) |
| Feature requests | [Issues](https://github.com/LShowU/ember-exec/issues) (feature request template) |
| Security reports | [SECURITY.md](SECURITY.md) — private advisories only |
| How to contribute | [CONTRIBUTING.md](CONTRIBUTING.md) |

## Before you ask

1. Run `npm test` — the selftest (20/20) tells you whether the environment itself is healthy.
2. Check `ember-exec --help` and the [README](README.md) API table.
3. Paste the **exact** `executeFast()` request or CLI command plus the JSON result
   (`ok`, `exitCode`, `output`, `diagnosis`). That usually makes a bug obvious in one reply.

## What we can and cannot help with

✅ ember-exec itself: the warm pools, sessions, background jobs, native primitives, CLI, MCP server.

❌ Your own script's logic, your machine's shell/Python installation, or how your host
application wires up the tool. We can point you at the right `lang` / `pythonBin` / `cwd`,
but the code inside `command` is yours.
