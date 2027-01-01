"""Measure the tool-schema token cost — paid on EVERY turn, not just per call."""
import json
import os
import subprocess

import tiktoken

enc = tiktoken.get_encoding("cl100k_base")

REPO = r"E:\tmp\dsh-exec-publish"
RUST = os.path.join(REPO, "rust", "target", "release", "ember-exec.exe")
NODE_MCP = ["node", os.path.join(REPO, "mcp", "server.mjs")]
FASTSH = r"E:\tmp\fastsh-bin\fastsh.exe"


def toks(s):
    return len(enc.encode(s))


def list_tools(argv):
    p = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         stderr=subprocess.PIPE, text=True, encoding="utf-8", cwd=REPO)
    p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 0, "method": "initialize",
                              "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                                         "clientInfo": {"name": "s", "version": "0"}}}) + "\n")
    p.stdin.flush()
    p.stdout.readline()
    p.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}) + "\n")
    p.stdin.flush()
    p.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}) + "\n")
    p.stdin.flush()
    line = p.stdout.readline()
    p.stdin.close()
    p.wait(timeout=15)
    return json.loads(line)["result"]["tools"]


def main():
    print("=== tool schema size (tokens) — paid on EVERY turn ===")
    for label, argv in [
        ("ember-exec (rust, --mcp)", [RUST, "--mcp"]),
        ("ember-exec (node, mcp/server.mjs)", NODE_MCP),
        ("fastsh (mcp)", [FASTSH, "mcp"]),
    ]:
        try:
            tools = list_tools(argv)
            total = sum(toks(json.dumps(t, ensure_ascii=False)) for t in tools)
            print(f"  {label:38s} {len(tools)} tool(s), {total:6d} tokens")
            for t in tools:
                n = toks(json.dumps(t, ensure_ascii=False))
                print(f"      {t['name']:16s} {n:6d} tokens")
        except Exception as e:
            print(f"  {label:38s} ERROR {e}")

    print()
    print("=== dsh_exec schema from the DSH plugin (exec-engine.js) ===")
    # pull the schema literal out of the plugin and tokenize it
    src = os.path.join(r"E:\DSH\display\display\dsh-claude-style", "host", "exec-engine.js")
    with open(src, encoding="utf-8") as f:
        text = f.read()
    start = text.find("description: [")
    end = text.find("output: jsonOutput")
    if start > 0 and end > start:
        snippet = text[start:end]
        print(f"  schema+description block: {toks(snippet)} tokens "
              f"({len(snippet)} chars)")
    else:
        print("  could not locate schema block")


if __name__ == "__main__":
    main()
