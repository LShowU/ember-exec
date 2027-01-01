"""Verify the redesigned detach-on-timeout: job exists from the start.

Checks:
  1. background job output is captured and readable via op=poll
  2. detachOnTimeout returns a jobId for a long command instead of killing it
  3. the command runs EXACTLY once (no re-launch) -- counted via a side-effect file
  4. poll eventually reports completion with the output
"""
import json
import os
import subprocess
import time

import os as _os
REPO = _os.path.dirname(_os.path.dirname(_os.path.abspath(__file__)))
RUST = _os.path.join(REPO, "rust", "target", "release", "ember-exec.exe")
REPO = r"E:\tmp\dsh-exec-publish"
COUNT_FILE = r"E:\tmp\detach-count.txt"

if os.path.exists(COUNT_FILE):
    os.remove(COUNT_FILE)

p = subprocess.Popen([RUST, "--mcp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                     stderr=subprocess.PIPE, text=True, encoding="utf-8", cwd=REPO)
n = 0


def call(args):
    global n
    n += 1
    p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": n, "method": "tools/call",
                              "params": {"name": "ember_exec", "arguments": args}}) + "\n")
    p.stdin.flush()
    r = json.loads(p.stdout.readline())
    try:
        return r["result"]["content"][0]["text"]
    except Exception:
        return json.dumps(r)[:200]


p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                          "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                                     "clientInfo": {"name": "d", "version": "0"}}}) + "\n")
p.stdin.flush()
p.stdout.readline()
p.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n")
p.stdin.flush()

print("=== 1. background job output ===")
print("start :", call({"lang": "sh", "code": "echo HELLO_BG", "background": True})[:120])
time.sleep(2)
print("jobs  :", call({"op": "jobs"})[:200])

print()
print("=== 2. detachOnTimeout: long command ===")
cmd = (
    "import time, pathlib; "
    "pathlib.Path(r'E:\\tmp\\detach-count.txt').open('a').write('x'); "
    "time.sleep(3); "
    "print('LONG_DONE')"
)
resp = call({"lang": "python", "code": cmd, "detachOnTimeout": True,
             "timeoutMs": 900, "idleTimeoutMs": 0})
print("resp  :", resp[:200])

job_id = None
toks = resp.replace("\n", " ").split()
for i, tok in enumerate(toks):
    if tok == "jobId:" and i + 1 < len(toks):
        job_id = toks[i + 1]
        break
print("parsed jobId:", job_id)

print()
print("=== 3. side-effect count (must be exactly one x) ===")
time.sleep(1)
if os.path.exists(COUNT_FILE):
    print("count file content:", repr(open(COUNT_FILE).read()))
else:
    print("count file MISSING")

print()
print("=== 4. poll the detached job until it finishes ===")
if job_id:
    for i in range(12):
        out = call({"op": "poll", "jobId": job_id, "waitMs": 700})
        print(f"  poll[{i}]:", out.replace("\n", " | ")[:140])
        if "LONG_DONE" in out:
            break
else:
    print("no jobId in response")

print()
print("=== final side-effect count ===")
if os.path.exists(COUNT_FILE):
    txt = open(COUNT_FILE).read()
    print(repr(txt), "-> runs:", txt.count("x"))

p.stdin.close()
p.wait(timeout=20)

