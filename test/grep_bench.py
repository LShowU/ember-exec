"""Fair grep benchmark: rust's op=grep with maxFileKB raised, vs fastsh grep.

The defaults skip files > 1MB (both engines), so the previous numbers had rust
skipping the file entirely. This measures the case where both really scan.
"""
import json
import os
import statistics
import subprocess
import time

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUST = os.path.join(REPO, "rust", "target", "release", "ember-exec.exe")
FASTSH = r"E:\tmp\fastsh-bin\fastsh.exe"
ROOT = r"E:\tmp\scale-test"


class Mcp:
    def __init__(self, argv):
        self.p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, text=True, encoding="utf-8", cwd=REPO)
        self.n = 0
        self.send({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                   "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                              "clientInfo": {"name": "g", "version": "0"}}})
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
        return json.dumps(r)[:200]


def bench(fn, n=5):
    ts = []
    out = None
    for _ in range(n):
        t0 = time.perf_counter()
        out = fn()
        ts.append((time.perf_counter() - t0) * 1000)
    return statistics.median(ts), out


def main():
    m_rust = Mcp([RUST, "--mcp"])
    m_fast = Mcp([FASTSH, "mcp"])

    print("=== grep, both actually scanning (maxFileKB raised) ===")
    print(f"  {'lines':>8s} {'rust ms':>9s} {'fastsh ms':>10s}   rust hits / fastsh hits")
    for label, n in (("small", 100), ("medium", 10_000), ("large", 200_000)):
        d = os.path.join(ROOT, f"grep-{label}")
        log = os.path.join(d, f"{label}.log")

        def run_rust():
            return m_rust.call("ember_exec", {"op": "grep", "pattern": "line 12345",
                                              "dir": d, "maxMatches": 10, "maxFileKB": 100000})

        def run_fast():
            return m_fast.call("run", {"cmd": f'grep "line 12345" {log}'})

        r, rr = bench(run_rust)
        f, ff = bench(run_fast)
        rtxt, ftxt = text_of(rr), text_of(ff)
        rh = rtxt.count("line 12345")
        fh = ftxt.count("line 12345")
        print(f"  {n:>8d} {r:>9.2f} {f:>10.2f}   {rh} / {fh}")

    m_rust.close()
    m_fast.close()


if __name__ == "__main__":
    main()

