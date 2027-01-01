"""Create the multi-scale fixtures used by the token and benchmark scripts.

Run once:  python test/make_fixtures.py
Fixtures land in ../scale-test (sibling of the repo).
"""
import json
import os

ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "..", "scale-test")
os.makedirs(ROOT, exist_ok=True)

# directory with N files, for ls / find
for n in (10, 100, 1000):
    d = os.path.join(ROOT, f"files{n}")
    os.makedirs(d, exist_ok=True)
    for i in range(n):
        with open(os.path.join(d, f"f{i:05d}.txt"), "w", encoding="utf-8") as f:
            f.write(f"content {i}\n")

# text files of varying size, for grep / tail
for label, lines in (("small", 100), ("medium", 10_000), ("large", 200_000)):
    p = os.path.join(ROOT, f"{label}.log")
    with open(p, "w", encoding="utf-8") as f:
        for i in range(lines):
            f.write(f"2027-01-01 INFO line {i} payload=abcdefghij\n")

# a single-file directory per log, so grep comparisons stay apples-to-apples
for label in ("small", "medium", "large"):
    d = os.path.join(ROOT, f"grep-{label}")
    os.makedirs(d, exist_ok=True)
    src = os.path.join(ROOT, f"{label}.log")
    dst = os.path.join(d, f"{label}.log")
    if os.path.exists(src):
        with open(src, "rb") as fsrc, open(dst, "wb") as fdst:
            fdst.write(fsrc.read())

# a JSON file of varying size, for op json
for label, n in (("small", 100), ("medium", 10_000), ("large", 100_000)):
    p = os.path.join(ROOT, f"{label}.json")
    with open(p, "w", encoding="utf-8") as f:
        json.dump({"items": [{"id": i, "v": f"x{i}"} for i in range(n)]}, f)

print("fixtures ready in", ROOT)
for name in sorted(os.listdir(ROOT)):
    p = os.path.join(ROOT, name)
    if os.path.isfile(p):
        print(f"  {name:14s} {os.path.getsize(p):>10d} bytes")
    else:
        print(f"  {name:14s} {len(os.listdir(p)):>10d} files")
