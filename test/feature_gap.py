"""Feature-gap audit: run the same request through both engines, compare outcomes."""
import json
import os
import subprocess

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RUST = os.path.join(REPO, "rust", "target", "release", "ember-exec.exe")
NODE = ["node", os.path.join(REPO, "bin", "ember-exec.mjs")]

CASES = [
    ("lang=node", {"lang": "node", "code": "console.log(1+1)"}),
    ("lang=cmd", {"lang": "cmd", "code": "echo hi"}),
    ("detachOnTimeout", {"lang": "pwsh", "code": "Start-Sleep 5", "timeoutMs": 800,
                         "idleTimeoutMs": 800, "detachOnTimeout": True}),
    ("pythonBin", {"lang": "python", "code": "print(1)", "pythonBin": "python"}),
    ("maxChars", {"lang": "python", "code": "print('x'*5000)", "maxChars": 50}),
    ("op=proc port", {"op": "proc", "port": 135}),
    ("op=diff git", {"op": "diff", "dir": REPO}),
    ("op=http proxy", {"op": "http", "url": "https://example.com", "proxy": "auto", "timeoutMs": 4000}),
    ("op=poll waitMs", {"op": "poll", "jobId": "nope", "waitMs": 100}),
    ("op=sessions", {"op": "sessions"}),
    ("op=session_close", {"op": "session_close", "session": "x"}),
    ("op=jobs", {"op": "jobs"}),
    ("pwsh session", {"lang": "pwsh", "session": "s", "code": "$x = 7"}),
    ("pwsh session read", {"lang": "pwsh", "session": "s", "code": "$x"}),
    ("python session", {"lang": "python", "session": "p", "code": "y=9"}),
    ("python session read", {"lang": "python", "session": "p", "code": "print(y)"}),
]


def run(argv, req):
    p = subprocess.run(argv, input=json.dumps(req), capture_output=True, text=True,
                       encoding="utf-8", errors="replace", cwd=REPO, timeout=180)
    try:
        return json.loads(p.stdout)
    except Exception:
        return {"_raw": p.stdout[:200]}


def main():
    print(f"  {'case':22s} {'rust ok':>8s} {'node ok':>8s}  note")
    gaps = 0
    for label, req in CASES:
        a, b = run([RUST, "--json"], req), run(NODE + ["--json"], req)
        ao = a.get("ok")
        bo = b.get("ok")
        note = ""
        if ao is not True and bo is True:
            note = "RUST GAP: " + str(a.get("error") or a.get("_raw"))[:70]
            gaps += 1
        elif ao is True and bo is not True:
            note = "rust-only ok"
        print(f"  {label:22s} {str(ao):>8s} {str(bo):>8s}  {note}")
    print(f"\n  gaps: {gaps}")


if __name__ == "__main__":
    main()


