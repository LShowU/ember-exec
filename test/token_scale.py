"""Multi-scale token benchmark: what the model actually pays per call.

Compares rust ember-exec / node ember-exec / fastsh on the same tasks across
scales, using tiktoken (cl100k_base) on the tool result text.
"""
import json
import os
import subprocess
import statistics

import tiktoken

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUST = os.path.join(REPO, "rust", "target", "release", "ember-exec.exe")
NODE = ["node", os.path.join(REPO, "mcp", "server.mjs")]
FASTSH = r"E:\tmp\fastsh-bin\fastsh.exe"
ROOT = r"E:\tmp\scale-test"

enc = tiktoken.get_encoding("cl100k_base")


def toks(s):
    return len(enc.encode(s))


class Mcp:
    def __init__(self, argv):
        self.p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, text=True, encoding="utf-8", cwd=REPO)
        self.n = 0
        self.send({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                   "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                              "clientInfo": {"name": "t", "version": "0"}}})
        self.recv()
        self.send({"jsonrpc": "2.0", "method": "notifications/initialized"})

    def send(self, o):
        self.p.stdin.write(json.dumps(o) + "\n")
        self.p.stdin.flush()

    def recv(self):
        line = self.p.stdout.readline()
        return json.loads(line) if line.strip() else {}

    def call(self, name, args):
        self.n += 1
        self.send({"jsonrpc": "2.0", "id": self.n, "method": "tools/call",
                   "params": {"name": name, "arguments": args}})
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
        return json.dumps(r)[:300]


def main():
    mr = Mcp([RUST, "--mcp"])
    mn = Mcp(NODE)
    mf = Mcp([FASTSH, "mcp"])

    rows = []

    print("=== ls over N files (tokens) ===")
    print(f"  {'N':>6s} {'rust':>7s} {'node':>7s} {'fastsh':>8s}")
    for n in (10, 100, 1000):
        d = os.path.join(ROOT, f"files{n}")
        tr = toks(text_of(mr.call("ember_exec", {"op": "ls", "dir": d, "limit": 10})))
        tn = toks(text_of(mn.call("ember_exec", {"op": "ls", "dir": d, "limit": 10})))
        tf = toks(text_of(mf.call("run", {"cmd": f"ls {d}"})))
        rows.append((f"ls {n}", tr, tn, tf))
        print(f"  {n:>6d} {tr:>7d} {tn:>7d} {tf:>8d}")

    print()
    print("=== grep over N lines (10 matches max) ===")
    print(f"  {'lines':>8s} {'rust':>7s} {'node':>7s} {'fastsh':>8s}")
    for label, n in (("small", 100), ("medium", 10_000), ("large", 200_000)):
        d = os.path.join(ROOT, f"grep-{label}")
        log = os.path.join(d, f"{label}.log")
        tr = toks(text_of(mr.call("ember_exec", {"op": "grep", "pattern": "line 12345",
                                                  "dir": d, "maxMatches": 10, "maxFileKB": 100000})))
        tn = toks(text_of(mn.call("ember_exec", {"op": "grep", "pattern": "line 12345",
                                                  "dir": d, "maxMatches": 10, "maxFileKB": 100000})))
        tf = toks(text_of(mf.call("run", {"cmd": f'grep "line 12345" {log}'})))
        rows.append((f"grep {n}", tr, tn, tf))
        print(f"  {n:>8d} {tr:>7d} {tn:>7d} {tf:>8d}")

    print()
    print("=== tail N lines (20 requested) ===")
    print(f"  {'lines':>8s} {'rust':>7s} {'node':>7s} {'fastsh':>8s}")
    for label, n in (("small", 100), ("medium", 10_000), ("large", 200_000)):
        log = os.path.join(ROOT, f"{label}.log")
        tr = toks(text_of(mr.call("ember_exec", {"op": "tail", "file": log, "lines": 20})))
        tn = toks(text_of(mn.call("ember_exec", {"op": "tail", "file": log, "lines": 20})))
        tf = toks(text_of(mf.call("run", {"cmd": f"tail -n 20 {log}"})))
        rows.append((f"tail {n}", tr, tn, tf))
        print(f"  {n:>8d} {tr:>7d} {tn:>7d} {tf:>8d}")

    print()
    print("=== batch of N echo (tokens) ===")
    print(f"  {'N':>6s} {'rust':>7s} {'node':>7s} {'fastsh':>8s}")
    for n in (1, 10, 100):
        tr = toks(text_of(mr.call("ember_exec", {"op": "batch",
                                                  "tasks": [{"lang": "sh", "code": f"echo {i}"} for i in range(n)]})))
        tn = toks(text_of(mn.call("ember_exec", {"op": "batch",
                                                 "tasks": [{"lang": "sh", "code": f"echo {i}"} for i in range(n)]})))
        tf = toks(text_of(mf.call("run_batch", {"cmds": [f"echo {i}" for i in range(n)]})))
        rows.append((f"batch {n}", tr, tn, tf))
        print(f"  {n:>6d} {tr:>7d} {tn:>7d} {tf:>8d}")

    print()
    print("=== python printing N lines ===")
    print(f"  {'N':>8s} {'rust':>7s} {'node':>7s} {'fastsh':>8s}")
    for n in (10, 1000, 100_000):
        code = f"print('\\n'.join(str(i) for i in range({n})))"
        tr = toks(text_of(mr.call("ember_exec", {"lang": "python", "code": code})))
        tn = toks(text_of(mn.call("ember_exec", {"lang": "python", "code": code})))
        tf = toks(text_of(mf.call("run", {"cmd": f'python -c "print(chr(10).join(str(i) for i in range({n})))"'})))
        rows.append((f"python {n}", tr, tn, tf))
        print(f"  {n:>8d} {tr:>7d} {tn:>7d} {tf:>8d}")

    print()
    r_tot = sum(r[1] for r in rows)
    n_tot = sum(r[2] for r in rows)
    f_tot = sum(r[3] for r in rows)
    print(f"  TOTAL rust={r_tot}  node={n_tot}  fastsh={f_tot}")
    wins = sum(1 for r in rows if r[1] <= min(r[2], r[3]))
    print(f"  rust wins/ties {wins}/{len(rows)} scale points")

    mr.close()
    mn.close()
    mf.close()


if __name__ == "__main__":
    main()

