# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x (current) | ✅ |
| anything older | ❌ |

Ember is a pre-1.0 project; only the latest release receives security fixes.

## Reporting a vulnerability

Please **do not** open a public issue for security problems.
Report privately through
[GitHub Security Advisories](https://github.com/LShowU/ember-exec/security/advisories/new),
or e-mail the maintainer at the address on the GitHub profile.

Include:

- a description of the problem and its impact,
- the smallest `executeFast()` request / CLI command that reproduces it,
- your OS, Node version and ember-exec version.

You can expect an acknowledgement within a few days and a fix or mitigation plan
before any public disclosure.

## Scope and threat model

Ember **executes arbitrary commands** — that is its job. It does not try to sandbox them.
By design it ships **no authentication or authorisation layer**: the caller is trusted.

Treat it accordingly:

- Run it only for local, trusted callers.
- Do not expose the MCP server or CLI to untrusted input or to the public network.
- `op: "proc"` with `action: "kill"` terminates processes, and `op: "http"` can reach
  whatever the host can reach. Review those requests before running them.

Reports that are in scope include: command injection *into a fixed command* that should not
have been user-controlled, protocol/framing confusion between workers, path traversal in
native primitives, and crashes triggered by malformed requests.

Out of scope: the fact that a caller can run arbitrary commands, or denial of service
caused by a deliberately huge workload from a trusted caller.
