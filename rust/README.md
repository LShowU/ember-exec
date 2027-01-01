# ember-exec — Rust 引擎

同一套协议的 Rust 实现：单一原生二进制，覆盖 Node 版的全部能力。

## 为什么有它

Node 版的全部延迟都压在 **进程启动** 上：

| | Node 版 | Rust 版 |
|---|---|---|
| CLI 冷启动（一次调用，中位数） | ~125 ms | **~15 ms**（8×） |
| 温热 MCP 调用 `echo` | ~0.35 ms | **~0.11 ms**（3×） |
| 温热 MCP 调用 python | ~5.9 ms | **~4.7 ms** |
| 温热 MCP 调用 pwsh | ~12 ms | ~15 ms（持平，取决于 pwsh 本身） |
| 温热 MCP 调用 `op ls` | ~1.2 ms | ~1.6 ms（持平） |
| 温热 MCP 调用 `op find` | ~2.3 ms | **~1.4 ms** |
| 二进制体积 | 需要 Node ≥18 | 单文件 ~4 MB，无运行时依赖 |

> 数据来自 `bench/rust_bench.py`，同机同负载，20 次取中位数。
> 温热池的语义完全一致，所以 pwsh/python 这类「真正的开销在子进程」的操作两者打平是预期结果；
> Rust 的优势在启动、内建命令和原生 ops。

## 用法

CLI 与 Node 版**接口一致**（`--json` 从 stdin 读请求、`--op`/`--lang`/`--session` 等参数名相同）：

```bash
# 一次性执行
ember-exec '1+1'
ember-exec --lang python 'print(1+1)'
ember-exec --lang sh 'echo hi'

# 原生 op（无需起 shell）
ember-exec --op ls --dir . --raw
ember-exec --op find --dir . --pattern '*.json' --raw
ember-exec --op grep --pattern TODO --dir src --raw
ember-exec --op env --raw

# MCP 服务器（stdio，JSON-RPC）
ember-exec --mcp

# 从 stdin 读完整请求（与 Node 版一致）
echo '{"lang":"python","code":"print(42)"}' | ember-exec --json
```

选项：

| 选项 | 说明 |
|---|---|
| `--lang <pwsh\|python\|sh>` | 语言，默认 `pwsh` |
| `--op <op>` | 原生 op：`ls` `tail` `find` `grep` `proc` `http` `ports` `json` `env` `diff` `batch` |
| `--cwd <dir>` | 工作目录 |
| `--dir` / `--file` / `--pattern` / `--ext` / `--lines` | op 参数 |
| `--session <name>` | 命名会话（有状态） |
| `--timeoutMs` / `--idleTimeoutMs` | 超时控制 |
| `--background` | 后台执行 |
| `--raw` | 输出原始 JSON 结果（否则打印 `output`） |
| `--json` | 从 stdin 读请求 JSON 并输出 JSON |
| `--stats` | 打印引擎统计 |
| `--mcp` | 启动 MCP stdio 服务器 |

## 能力清单

与 Node 版一一对应：

- **温热 pwsh 池**（最多 3 个 worker，常驻，`__EMBER_JOB__` / `__EMBER_DONE__` 帧协议）
- **温热 python 内核池**（自动发现 `.venv`，`__EMBER_PY_JOB__` / `__EMBER_PY_DONE__` 帧协议）
- **命名会话**（pwsh + python，10 分钟空闲回收，最多 8 个）
- **后台作业**（`background: true` → `jobId`，配合 `op: "poll"` / `"kill"` / `"jobs"`）
- **11 个 native ops**：`ls` `tail` `find` `grep` `proc` `http` `ports` `json` `env` `diff` `batch`
- **POSIX 内建命令**（34 个，进程内执行，不起子进程）
- **MCP stdio 服务器**（`initialize` / `tools/list` / `tools/call` / `ping`）
- **失败诊断**（`diagnose`：超时、缺模块、端口占用、pwsh5.1 语法、命令缺失等）

## 构建

```bash
cd rust
cargo build --release
# 产物：rust/target/release/ember-exec(.exe)
```

依赖：`serde` `serde_json` `tokio` `regex` `base64` `sha2` `hex` `memchr` `reqwest`。
首次构建约 1–2 分钟（reqwest + tokio），之后增量编译几秒。

## 一致性测试

`test/parity.py` 会把同一批请求分别发给 Rust 版和 Node 版，逐字段比对
（忽略 `ms` / `rssMB` / `latencyMs` 这类计时字段）：

```bash
python test/parity.py      # 17 项基础用例
python test/parity2.py     # 15 项扩展用例（op 变体、超时、错误路径）
```

当前结果：**32/32 一致**。

## 与 Node 版的差异

- 没有 Node 运行时依赖（`binaries.node` 字段仍会探测本机 node，保持 `op env` 的输出形状一致）。
- `op http` 用 `reqwest`，代理走系统环境变量。
- 诊断文案与 Node 版保持同一套 `code` / `hint` 字段。
