"""Consistency test: Rust ember-exec vs Node ember-exec.

Runs the same request against both CLIs and compares the semantic fields
(ok / exitCode / output / totalLines / truncated). Timing fields are ignored.
"""
import json
import subprocess
import sys

import os
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUST = os.path.join(REPO, "rust", "target", "release", "ember-exec.exe")
NODE = ["node", os.path.join(REPO, "bin", "ember-exec.mjs")]
CWD = REPO

CASES = [
    # (label, request object)
    ("pwsh basic", {"lang": "pwsh", "code": "1+1"}),
    ("pwsh string", {"lang": "pwsh", "code": "'hello'"}),
    ("pwsh error", {"lang": "pwsh", "code": "throw 'boom'"}),
    ("pwsh multi-line", {"lang": "pwsh", "code": "1..3 | ForEach-Object { $_ * 2 }"}),
    ("python basic", {"lang": "python", "code": "print(2+3)"}),
    ("python error", {"lang": "python", "code": "raise ValueError('nope')"}),
    ("sh echo", {"lang": "sh", "code": "echo hello"}),
    ("sh pwd", {"lang": "sh", "code": "pwd"}),
    ("sh true", {"lang": "sh", "code": "true"}),
    ("sh false", {"lang": "sh", "code": "false"}),
    ("sh basename", {"lang": "sh", "code": "basename C:\\tmp\\a.txt"}),
    ("op env", {"op": "env", "name": "PATH"}),
    ("op json", {"op": "json", "code": '{"a":1,"b":[1,2]}'}),
    ("op ls", {"op": "ls", "path": CWD, "maxResults": 5, "detail": True}),
    ("op find", {"op": "find", "path": CWD, "pattern": "*.json", "maxResults": 5}),
    ("op grep", {"op": "grep", "pattern": "ember", "path": CWD, "maxResults": 5}),
    ("op tail", {"op": "tail", "file": r"E:\\tmp\\dsh-exec-publish\\package.json", "lines": 5}),
]

SKIP_KEYS = {"ms", "warm", "fullLogPath", "session", "builtin", "argv", "command", "count", "path", "rssMB"}


def run(cmd, request):
    if isinstance(cmd, str):
        cmd = [cmd]
    proc = subprocess.run(
        cmd,
        input=json.dumps(request),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        cwd=CWD,
        timeout=120,
    )
    out = proc.stdout.strip()
    try:
        return json.loads(out)
    except Exception:
        return {"_raw": out[:400], "_stderr": proc.stderr[:400], "_rc": proc.returncode}


def norm(d):
    if not isinstance(d, dict):
        return {"_value": d}
    return {k: v for k, v in d.items() if k not in SKIP_KEYS}


# The Rust build omits fields that carry no information (null values, and
# timedOut/truncated when false) to keep the response small. Fill those
# defaults back in before comparing, so "absent" and "present-but-default"
# are treated as the same thing.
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


def fill_defaults(d):
    if not isinstance(d, dict):
        return d
    out = dict(d)
    for k, v in DEFAULTS.items():
        out.setdefault(k, v)
    return out


def norm_rust(d):
    return norm(fill_defaults(d))


def norm_node(d):
    return norm(fill_defaults(d))


def main():
    fails = 0
    for label, req in CASES:
        a = run([RUST, "--json"], req)
        b = run(NODE + ["--json"], req)
        na, nb = norm_rust(a), norm_node(b)
        same = na == nb
        if not same:
            fails += 1
        print(("PASS " if same else "FAIL ") + label)
        if not same:
            print("   rust:", json.dumps(na, ensure_ascii=False)[:400])
            print("   node:", json.dumps(nb, ensure_ascii=False)[:400])
    print(f"\n{len(CASES) - fails}/{len(CASES)} cases identical")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())





