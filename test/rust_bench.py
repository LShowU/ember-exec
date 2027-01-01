"""Performance comparison: Rust ember-exec vs Node ember-exec.

Measures (a) cold start of the CLI, (b) warm in-process call latency through the
MCP server (the real usage shape: one long-lived server, many calls).
"""
import json
import statistics
import subprocess
import sys
import time

import os
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUST = os.path.join(REPO, "rust", "target", "release", "ember-exec.exe")
NODE = ["node", os.path.join(REPO, "bin", "ember-exec.mjs")]
CWD = REPO


def time_cli(cmd, req, n=5):
    times = []
    for _ in range(n):
        t0 = time.perf_counter()
        subprocess.run(cmd, input=json.dumps(req), capture_output=True, text=True,
                       encoding="utf-8", errors="replace", cwd=CWD, timeout=180)
        times.append((time.perf_counter() - t0) * 1000)
    return times


def mcp_bench(exe, calls, label):
    p = subprocess.Popen(exe, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, text=True, encoding="utf-8",
                         cwd=CWD)
    def send(o):
        p.stdin.write(json.dumps(o) + "\n")
        p.stdin.flush()
    def recv():
        return json.loads(p.stdout.readline())

    send({"jsonrpc": "2.0", "id": 1, "method": "initialize",
          "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                     "clientInfo": {"name": "b", "version": "0"}}})
    recv()

    results = {}
    for req in calls:
        times = []
        for i in range(20):
            t0 = time.perf_counter()
            send({"jsonrpc": "2.0", "id": 100 + i, "method": "tools/call",
                  "params": {"name": "ember_exec", "arguments": req}})
            recv()
            times.append((time.perf_counter() - t0) * 1000)
        results[req["_label"]] = times
    p.stdin.close()
    p.wait(timeout=30)
    return results


def fmt(times):
    return f"median {statistics.median(times):.2f}ms  mean {statistics.mean(times):.2f}ms"


def main():
    print("=== cold start (CLI one-shot, median of 5) ===")
    req = {"lang": "sh", "code": "echo hi"}
    rt = time_cli([RUST, "--json"], req)
    nt = time_cli(NODE + ["--json"], req)
    print(f"  rust  {fmt(rt)}")
    print(f"  node  {fmt(nt)}")

    print()
    print("=== warm MCP call latency (20 calls each) ===")
    calls = [
        {"_label": "echo (builtin)", "lang": "sh", "code": "echo hi"},
        {"_label": "pwsh 1+1", "lang": "pwsh", "code": "1+1"},
        {"_label": "python print", "lang": "python", "code": "print(1+1)"},
        {"_label": "op ls", "op": "ls", "dir": CWD, "limit": 10},
        {"_label": "op find", "op": "find", "dir": CWD, "maxResults": 10},
        {"_label": "op json", "op": "json", "file": CWD + r"\package.json", "query": "name"},
    ]
    a = mcp_bench([RUST, "--mcp"], calls, "rust")
    b = mcp_bench(["node", "mcp/server.mjs"], calls, "node")
    for c in calls:
        lab = c["_label"]
        print(f"  {lab:20s} rust {fmt(a[lab])}")
        print(f"  {'':20s} node {fmt(b[lab])}")


if __name__ == "__main__":
    main()

