"""Token cost of the tool result — what the model actually reads.

Compares the three engines on the same tasks using tiktoken (real tokenizer),
not a byte estimate.
"""
import json
import os
import subprocess

import tiktoken

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUST = os.path.join(REPO, "rust", "target", "release", "ember-exec.exe")
NODE = ["node", os.path.join(REPO, "bin", "ember-exec.mjs")]
FASTSH = r"E:\tmp\fastsh-bin\fastsh.exe"

enc = tiktoken.get_encoding("cl100k_base")


def toks(s: str) -> int:
    return len(enc.encode(s))


class Mcp:
    def __init__(self, argv):
        self.p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, text=True, encoding="utf-8",
                                  cwd=REPO)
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
        self.p.wait(timeout=15)


def text_of(resp):
    try:
        return resp["result"]["content"][0]["text"]
    except Exception:
        return json.dumps(resp)[:500]


# Fixture paths — create them with `python test/make_fixtures.py` if missing.
FIXTURES = os.path.join(REPO, "..", "scale-test")
FIXTURES_FILES10 = os.path.join(FIXTURES, "files10")
FIXTURES_GREP = os.path.join(FIXTURES, "grep-small")
FIXTURES_GREP_LOG = os.path.join(FIXTURES_GREP, "small.log")

TASKS = [
    ("echo hi", "sh echo",
     {"lang": "sh", "code": "echo hi"},
     {"lang": "sh", "code": "echo hi"},
     {"cmd": "echo hi"}),
    ("ls 10 files", "ls",
     {"op": "ls", "dir": FIXTURES_FILES10, "limit": 10},
     {"op": "ls", "dir": FIXTURES_FILES10, "limit": 10},
     {"cmd": "ls " + FIXTURES_FILES10}),
    ("grep one hit", "grep",
     {"op": "grep", "pattern": "line 42", "dir": FIXTURES_GREP, "maxMatches": 10},
     {"op": "grep", "pattern": "line 42", "dir": FIXTURES_GREP, "maxMatches": 10},
     {"cmd": 'grep "line 42" ' + FIXTURES_GREP_LOG}),
    ("python 10 lines", "python",
     {"lang": "python", "code": "print('\\n'.join(str(i) for i in range(10)))"},
     {"lang": "python", "code": "print('\\n'.join(str(i) for i in range(10)))"},
     {"cmd": 'python -c "print(chr(10).join(str(i) for i in range(10)))"'}),
    ("python 100k lines", "python-big",
     {"lang": "python", "code": "print('\\n'.join(str(i) for i in range(100000)))"},
     {"lang": "python", "code": "print('\\n'.join(str(i) for i in range(100000)))"},
     {"cmd": 'python -c "print(chr(10).join(str(i) for i in range(100000)))"'}),
    ("batch 100 echo", "batch",
     {"op": "batch", "tasks": [{"lang": "sh", "code": f"echo {i}"} for i in range(100)]},
     {"op": "batch", "tasks": [{"lang": "sh", "code": f"echo {i}"} for i in range(100)]},
     {"cmds": [f"echo {i}" for i in range(100)]}),
]


def main():
    mn = Mcp(["node", os.path.join(REPO, "mcp", "server.mjs")])   # what dsh_exec runs today
    mr = Mcp([RUST, "--mcp"])           # candidate
    mf = Mcp([FASTSH, "mcp"])           # reference

    print(f"  {'task':20s} {'node(dsh_exec)':>16s} {'rust':>10s} {'fastsh':>10s}   rust vs node")
    tot_n = tot_r = tot_f = 0
    for label, kind, req_node, req_rust, req_fast in TASKS:
        tn = text_of(mn.call("ember_exec", req_node))
        tr = text_of(mr.call("ember_exec", req_rust))
        tool = "run_batch" if kind == "batch" else "run"
        tf = text_of(mf.call(tool, req_fast))
        cn, cr, cf = toks(tn), toks(tr), toks(tf)
        tot_n += cn
        tot_r += cr
        tot_f += cf
        ratio = f"{cr / cn:.2f}x" if cn else "-"
        print(f"  {label:20s} {cn:>16d} {cr:>10d} {cf:>10d}   {ratio}")
    print()
    print(f"  {'TOTAL':20s} {tot_n:>16d} {tot_r:>10d} {tot_f:>10d}   {tot_r / tot_n:.2f}x")

    mn.close()
    mr.close()
    mf.close()


if __name__ == "__main__":
    main()

