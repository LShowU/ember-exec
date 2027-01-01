"""Extended consistency test: sessions, background jobs, more ops, edge cases."""
import json
import subprocess
import sys

import os
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUST = [os.path.join(REPO, "rust", "target", "release", "ember-exec.exe")]
NODE = ["node", os.path.join(REPO, "bin", "ember-exec.mjs")]
CWD = REPO

SKIP = {"ms", "warm", "fullLogPath", "session", "builtin", "argv", "command",
        "count", "path", "rssMB", "pid", "jobId", "started", "logPath", "background", "latencyMs"}


def run(cmd, req):
    p = subprocess.run(cmd, input=json.dumps(req), capture_output=True, text=True,
                       encoding="utf-8", errors="replace", cwd=CWD, timeout=180)
    try:
        return json.loads(p.stdout.strip())
    except Exception:
        return {"_raw": p.stdout[:300], "_err": p.stderr[:300]}


# The Rust build omits fields that carry no information (null values, and
# timedOut/truncated when false). Fill those defaults back in so "absent" and
# "present-but-default" compare as the same thing.
DEFAULTS = {
    "timedOut": False,
    "timeoutReason": None,
    "truncated": False,
    "fullLogPath": None,
    "stderr": None,
    "session": None,
    "warm": False,
    "builtin": False,
    "diagnosis": None,
}


def norm(d):
    if isinstance(d, list):
        return [norm(x) for x in d]
    if not isinstance(d, dict):
        return {"_v": d}
    filled = dict(d)
    for k, v in DEFAULTS.items():
        filled.setdefault(k, v)
    return {k: norm(v) for k, v in filled.items() if k not in SKIP}


CASES = [
    ("op ports", {"op": "ports", "ports": [135, 445, 65500]}),
    ("op diff same", {"op": "diff", "fileA": CWD + r"\package.json", "fileB": CWD + r"\package.json"}),
    ("op json query", {"op": "json", "file": CWD + r"\package.json", "query": "name"}),
    ("op ls sort=size", {"op": "ls", "dir": CWD, "sort": "size", "limit": 5, "detail": True}),
    ("op find ext", {"op": "find", "dir": CWD, "ext": "json", "maxResults": 5}),
    ("op grep regex", {"op": "grep", "pattern": "^import", "dir": CWD + r"\src", "isRegex": True, "maxMatches": 5}),
    ("op tail head", {"op": "tail", "file": CWD + r"\package.json", "head": True, "lines": 3}),
    ("pwsh pipeline", {"lang": "pwsh", "code": "1..5 | Measure-Object -Sum | Select-Object -ExpandProperty Sum"}),
    ("pwsh stderr+exit", {"lang": "pwsh", "code": "Write-Error 'x'; exit 3"}),
    ("python stderr+exit", {"lang": "python", "code": "import sys; sys.stderr.write('e\\n'); sys.exit(4)"}),
    ("sh cat missing", {"lang": "sh", "code": "cat ZZZ_nope.txt"}),
    ("sh echo -n", {"lang": "sh", "code": "echo -n hi"}),
    ("sh grep file", {"lang": "sh", "code": "grep name package.json"}),
    ("pwsh timeout", {"lang": "pwsh", "code": "Start-Sleep -Seconds 5", "timeoutMs": 1200, "idleTimeoutMs": 1200}),
    ("python timeout", {"lang": "python", "code": "import time; time.sleep(5)", "timeoutMs": 1200, "idleTimeoutMs": 1200}),
]


def main():
    fails = 0
    for label, req in CASES:
        a, b = run(RUST + ["--json"], req), run(NODE + ["--json"], req)
        na, nb = norm(a), norm(b)
        same = na == nb
        if not same:
            fails += 1
        print(("PASS " if same else "FAIL ") + label)
        if not same:
            print("   rust:", json.dumps(na, ensure_ascii=False)[:400])
            print("   node:", json.dumps(nb, ensure_ascii=False)[:400])
    print(f"\n{len(CASES)-fails}/{len(CASES)} identical")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())




