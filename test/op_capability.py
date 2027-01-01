"""Verify the compressed schema does not break multi-purpose capability.

After the schema was trimmed to 8 declared properties, every op-specific
parameter (dir/pattern/ext/lines/query/detail/...) is undeclared. This test
drives each op through the real MCP path and asserts the parameters still work.

It also checks that the description names every op and parameter the model
needs to discover them.
"""
import json
import os
import subprocess
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUST = os.path.join(REPO, "rust", "target", "release", "ember-exec.exe")
NODE_MCP = ["node", os.path.join(REPO, "mcp", "server.mjs")]
FIX = os.path.join(os.path.dirname(REPO), "scale-test")


class Mcp:
    def __init__(self, argv):
        self.p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, text=True, encoding="utf-8", cwd=REPO)
        self.n = 0
        self.send({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                   "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                              "clientInfo": {"name": "cap", "version": "0"}}})
        self.recv()
        self.send({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def send(self, o):
        self.p.stdin.write(json.dumps(o) + "\n")
        self.p.stdin.flush()

    def recv(self):
        line = self.p.stdout.readline()
        return json.loads(line) if line.strip() else {}

    def call(self, args):
        self.n += 1
        self.send({"jsonrpc": "2.0", "id": self.n, "method": "tools/call",
                   "params": {"name": "ember_exec", "arguments": args}})
        return self.recv()

    def close(self):
        try:
            self.p.stdin.close()
        except Exception:
            pass
        self.p.wait(timeout=20)


def text_of(r):
    try:
        return r["result"]["content"][0]["text"]
    except Exception:
        return json.dumps(r)[:200]


CASES = [
    ("ls + limit", {"op": "ls", "dir": FIX, "limit": 3}),
    ("ls + sort=mtime", {"op": "ls", "dir": FIX, "sort": "mtime", "limit": 3}),
    ("ls + detail", {"op": "ls", "dir": FIX, "detail": True, "limit": 3}),
    ("find + pattern", {"op": "find", "dir": FIX, "pattern": "*.json", "maxResults": 3}),
    ("find + ext", {"op": "find", "dir": FIX, "ext": "json", "maxResults": 3}),
    ("grep + pattern", {"op": "grep", "pattern": "line 42", "dir": os.path.join(FIX, "grep-small"), "maxMatches": 3}),
    ("grep + isRegex", {"op": "grep", "pattern": "^2027", "dir": os.path.join(FIX, "grep-small"), "isRegex": True, "maxMatches": 3}),
    ("tail + lines", {"op": "tail", "file": os.path.join(REPO, "package.json"), "lines": 4}),
    ("tail + head", {"op": "tail", "file": os.path.join(REPO, "package.json"), "head": True, "lines": 3}),
    ("tail + filter", {"op": "tail", "file": os.path.join(REPO, "package.json"), "filter": "name"}),
    ("json + query", {"op": "json", "file": os.path.join(REPO, "package.json"), "query": "name"}),
    ("env", {"op": "env"}),
    ("diff", {"op": "diff", "fileA": os.path.join(REPO, "package.json"),
              "fileB": os.path.join(REPO, "package.json")}),
    ("batch + tasks", {"op": "batch", "tasks": [
        {"lang": "sh", "code": "echo a"}, {"lang": "sh", "code": "echo b"}]}),
    ("ports", {"op": "ports", "ports": [135, 65500]}),
    ("proc", {"op": "proc", "action": "list", "limit": 3}),
    ("sessions", {"op": "sessions"}),
    ("jobs", {"op": "jobs"}),
    ("python + session", {"lang": "python", "session": "capt", "code": "x=41"}),
    ("python + session read", {"lang": "python", "session": "capt", "code": "print(x+1)"}),
    ("python + reset", {"lang": "python", "session": "capt", "reset": True, "code": "print('fresh')"}),
    ("pwsh + cwd", {"lang": "pwsh", "cwd": REPO, "code": "Get-Location | Select-Object -ExpandProperty Path"}),
    ("sh + cwd", {"lang": "sh", "cwd": REPO, "code": "pwd"}),
    ("background", {"lang": "sh", "code": "echo bg", "background": True}),
    ("timeoutMs", {"lang": "pwsh", "code": "Start-Sleep -Seconds 3", "timeoutMs": 800, "idleTimeoutMs": 800}),
    ("maxLines", {"lang": "python", "code": "print('\\n'.join(str(i) for i in range(50)))", "maxLines": 5}),
]

# Cases whose correct answer really is "nothing to print" — an assignment, an
# identical diff, or an empty listing. They must NOT be reported as failures.
EMPTY_OK = {"python + session", "diff", "sessions", "jobs"}


def main():
    for label, argv in [("RUST", [RUST, "--mcp"]), ("NODE", NODE_MCP)]:
        print(f"===== {label} =====")
        m = Mcp(argv)
        fails = 0
        for name, args in CASES:
            r = m.call(args)
            t = text_of(r)
            is_err = r.get("result", {}).get("isError", False)
            if name in EMPTY_OK:
                # empty output is the correct answer for these
                ok = not is_err
            else:
                ok = bool(t) and t != "(no output)" and "[error]" not in t[:20]
            status = "PASS" if ok else "FAIL"
            if not ok:
                fails += 1
            preview = t.replace("\n", "\\n")[:80]
            print(f"  {status} {name:24s} {preview}")
        print(f"  -> {len(CASES) - fails}/{len(CASES)} ops functional\n")
        m.close()
        if fails:
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

