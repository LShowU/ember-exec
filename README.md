<p align="center">
  <img src="docs/banner.svg" alt="ember — always-warm execution engine for AI agents" width="100%">
</p>

<p align="center">
  <a href="https://github.com/LShowU/ember-exec/actions/workflows/ci.yml"><img src="https://github.com/LShowU/ember-exec/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-ff7a1a?style=flat-square" alt="license"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D18-2f9e44?style=flat-square" alt="node">
  <img src="https://img.shields.io/badge/platform-windows%20%7C%20linux%20%7C%20macos-3b82f6?style=flat-square" alt="platform">
  <img src="https://img.shields.io/badge/dependencies-0-ffd166?style=flat-square" alt="zero dependencies">
  <img src="https://img.shields.io/badge/speedup-41%C3%97-ff5f1f?style=flat-square" alt="41x speedup">
</p>

<h3 align="center">给 AI Agent 用的执行引擎 —— 进程不再冷启动，命令不再转义，状态不再丢失。</h3>

<p align="center">
  <b>PowerShell 668 ms → 16 ms</b> ｜ <b>Python 221 ms → 7 ms</b> ｜ <b>numpy 导入 471 ms → 1 ms</b>
</p>

<details>
<summary>📑 目录</summary>

- [性能：为什么是 Ember](#性能为什么是-ember)
- [怎么做到的](#怎么做到的)
- [三种用法](#三种用法)
- [API 速查](#api-速查)
- [环境变量](#环境变量)
- [要求](#要求)
- [安全提示](#安全提示)
- [基准复现](#基准复现)
- [常见问题](#常见问题)
- [路线图](#路线图)
- [社区与贡献](#社区与贡献)
- [License](#license)

</details>

---

## 性能：为什么是 Ember

AI Agent 最慢的地方不是模型思考，是**每一次工具调用都在冷启动一个 shell**。
一次 `powershell -Command` 要 0.7 秒，一次 `python -c` 要 0.2 秒 —— 一个跑 50 条命令的任务，光点火就烧掉半分钟。

Ember 把进程留着不关。**你只为命令本身付费，不再为启动付费。**

### 实测数据

> 环境：Windows 11 · Node 24.19 · PowerShell 7.5 / 5.1 · Python 3.12 · 每项 N=9 取中位数（`bench/bench.mjs` 可复现）

| 场景 | 一次性调用 | Ember 温热池 | 提升 |
| --- | ---: | ---: | ---: |
| PowerShell 5.1 | 668 ms | **16 ms** | **41.5×** |
| PowerShell 7 | 781 ms | **16 ms** | **48×** |
| Python 解释器 | 221 ms | **7 ms** | **32.6×** |
| `import numpy` 后复用 | 471 ms | **1 ms** | **471×** |
| 命名会话续跑 | — | **11 ms** | — |
| Node 一次性 | 107 ms | 107 ms（不做池化） | — |

**50 条 PowerShell 命令**：`33.4 s` → `0.8 s`。**20 轮 numpy 会话**：`9.4 s` → `0.02 s`。

### 三个关键指标

| | 数字 | 含义 |
| --- | --- | --- |
| 往返延迟 | **16 ms** | 温热 pwsh 调用（p95 19 ms） |
| 内建命令 | **0.05 ms** | `lang: "sh"` 进程内执行（echo/pwd/cat/ls/grep…） |
| Python 内核 | **7 ms** | 温热内核调用（p95 11 ms） |
| 内存占用 | **≤ 96 MB** | 常驻池实际 RSS，空闲 600 MB 自动回收 |

## 怎么做到的

```
                        ┌──────────────────────────────────────┐
                        │             Ember Engine             │
   Agent / MCP client   │                                      │
        │               │   ┌────────────┐   ┌─────────────┐   │
        └──────────────▶│   │ pwsh pool  │   │ Python pool │   │
            one call    │   │ (warm)     │   │ (warm kernel)│  │
                        │   └─────┬──────┘   └──────┬──────┘   │
                        │         │ Base64 framed   │ keyed by │
                        │         │ UTF-8 stdin     │ (bin,sess│
                        │         ▼                 ▼          │
                        │   persistent workers, sessions, jobs │
                        └──────────────────────────────────────┘
```

1. **温热进程池** — 启动后常驻。每次调用只是往已存在的 stdin 写一段 Base64 帧，进程不再重启。
2. **零转义协议** — 命令走 Base64 帧，引号、`$`、换行、UTF-8 全部原样传输，没有转义地狱。
3. **持久 Python 内核** — 轻量 Jupyter 式内核，自动向上 4 级发现 `.venv` / `venv`，`sys.modules` 保留；命名会话保留 globals、DataFrame、模型对象。
4. **状态延续** — `session: "项目名"` 让 cwd、venv、环境变量、变量跨调用存活；空闲 10 分钟自动回收。
5. **后台作业** — 长安装/编译/下载传 `background: true` 或超时自动转后台，返回 `jobId`，用 `op: poll|kill|jobs` 管理。
6. **流式输出与取消** — 传 `onOutput` 实时拿到分块输出（pwsh / python / 后台作业都支持）；传 `signal` 可随时中止命令，返回 `cancelled: true`。
6. **结构化判错** — 失败时附带一行高置信度 `diagnosis`（缺模块、端口冲突、命令不存在、文件锁、PS 5.1 语法、网络错误），成功时零噪声。
7. **零 Shell 原生原语** — `ls | tail | find | grep | proc | http | ports | json | env | diff | batch` 直接返回结构化 JSON，只读探测可用 `batch` 一次并发完成。
8. **进程内建命令（fastsh 风格）** — `lang: "sh"` 时，`echo` / `pwd` / `cat` / `ls` / `grep` / `wc` / `head` / `tail` / `sort` / `uniq` / `cut` / `tr` / `nl` / `mkdir` / `rm` / `cp` / `mv` / `touch` / `basename` / `dirname` / `stat` / `du` / `which` / `test` 等 34 个命令直接在 Node 里执行，**不启动任何 shell**，耗时约 0.05 ms（比温热 pwsh 快 200-300 倍）。管道、重定向、变量等复合语法会被明确拒绝并提示改用 `lang: "pwsh"`，绝不会静默按 PowerShell 语义执行。

## 三种用法

### 1. CLI

```bash
ember-exec "Get-ChildItem | Select-Object -First 5"
ember-exec --lang python "import sys; print(sys.version)"
ember-exec --lang node "console.log(process.version)"
ember-exec --op find --dir . --pattern "*.js" --ext ".js"
ember-exec --op proc --port 9222
ember-exec --json            # 完整请求对象走 stdin
```

### 2. 作为库

```js
import { executeFast, getExecStats, disposeExecEngine } from 'ember-exec'

const res = await executeFast({ command: 'echo hello', lang: 'pwsh' })

// 命名会话：变量 / 工作目录 / venv 跨调用存活
await executeFast({ session: 'dbg', command: '$x = 41', lang: 'pwsh' })
const r2 = await executeFast({ session: 'dbg', command: '$x + 1', lang: 'pwsh' }) // 42

// 后台作业
const job = await executeFast({ command: 'npm run build', background: true })
await executeFast({ op: 'poll', jobId: job.jobId, waitMs: 5000 })

disposeExecEngine()
```

### 3. MCP 服务器（stdio）

```json
{
  "mcpServers": {
    "ember-exec": {
      "command": "node",
      "args": ["/path/to/ember-exec/mcp/server.mjs"]
    }
  }
}
```

只暴露一个工具 `ember_exec`，参数与库 API 一致。温热池、命名会话、后台作业的生命周期 = 该服务器进程的生命周期。

### 4. Rust 引擎（原生二进制）

同一套协议的 Rust 实现，**不需要 Node**：单文件二进制，冷启动 ~15 ms（Node 版 ~125 ms）。

```bash
cd rust && cargo build --release
./target/release/ember-exec '1+1'
./target/release/ember-exec --lang python 'print(1+1)'
./target/release/ember-exec --op find --dir . --pattern '*.json' --raw
./target/release/ember-exec --mcp          # MCP stdio 服务器
```

CLI 参数名与 Node 版完全一致（`--lang` / `--op` / `--cwd` / `--session` / `--json` 等），
`executeFast` 的返回字段也逐一对齐。详见 [rust/README.md](rust/README.md)。

一致性测试：`python test/parity.py` + `python test/parity2.py` → 32/32 与 Node 版逐字段一致。

## API 速查

`executeFast(req)` 返回 JSON：`ok`、`exitCode`、`ms`、`output`、`stderr`、`truncated`、`totalLines`、`fullLogPath`、`diagnosis`。

| 字段 | 说明 |
| --- | --- |
| `command` / `code` | 要执行的命令或完整多行脚本 |
| `lang` | `pwsh`（默认）\| `sh`（内建 POSIX 命令，零进程）\| `python` \| `node` \| `cmd` |
| `cwd` | 工作目录（命名会话省略则延续上次目录） |
| `pythonBin` | 显式指定 python 路径，覆盖 `.venv` 自动发现 |
| `session` / `reset` | 命名会话 / 重置会话 |
| `background` / `detachOnTimeout` | 后台启动 / 超时自动转后台 |
| `timeoutMs` / `idleTimeoutMs` | 总超时（默认 30s，重型 120s，上限 180s）/ 无输出空闲超时（默认 20s） |
| `onOutput` | 可选流式回调 `(chunk, stream) => void`，stdout/stderr 分块实时推送 |
| `signal` | 可选 `AbortSignal`：中止时终止命令，返回 `cancelled: true` 与 `cancelReason` |
| `op` | `ls` `tail` `find` `grep` `proc` `http` `ports` `json` `env` `diff` `poll` `kill` `jobs` `sessions` `session_close` `batch` |

完整参数见 `src/exec-engine.js` 顶部的 `TOOL_PARAMETERS`，或 `ember-exec --help`。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `EMBER_TMP` | 日志与临时脚本目录（默认 `<系统临时目录>/ember`） |
| `EMBER_PROXY` | `op=http` 的 `proxy` 模式使用的本地代理地址/端口 |
| `EMBER_PROXY_CONFIG` | 可选：描述本地代理端口的 JSON 文件路径 |

## 要求

- Node.js ≥ 18（零第三方依赖；`undici` 可选，用于 `op=http` 的代理支持）
- PowerShell 5.1 或 7+（Windows；7 可选）
- Python（可选，`lang=python` 时需要）

## 安全提示

本工具**执行任意命令**，不包含身份认证或授权逻辑。请只在本机、可信调用方下使用；不要直接暴露在公网。`op: proc` 的 `kill` 可以结束进程。

## 基准复现

```bash
node test/selftest.mjs      # 功能自检（20/20）
node bench/bench.mjs        # 性能基准（生成上面的表格）
```

## 常见问题

**和 `child_process.exec` 直接跑命令有什么区别？**
`exec` 每次都要冷启动一个进程（PowerShell 668 ms、Python 221 ms），还要自己处理引号转义和
UTF-8 乱码。Ember 把进程留着不关，调用只是往已存在的 stdin 写一个 Base64 帧 —— 往返 16 ms，
零转义，并且变量、工作目录、venv 在命名会话里跨调用存活。

**为什么 Node 不做池化？**
Node 冷启动本身只有 ~107 ms，常驻一个 Node REPL 收益有限、还引入额外的进程管理复杂度，
所以 `lang: "node"` 走一次性执行。我们宁愿把表格写实话。

**能在 Linux / macOS 上用吗？**
引擎本身是跨平台的（`pwsh` 在 PATH 上、`python3` 可用即可），Windows 是一等公民。
CI 在 `ubuntu-latest` 和 `windows-latest` 上都会跑语法检查与 pwsh 冒烟测试。

**会吃多少内存？**
常驻池实测 RSS ≤ 96 MB（`getExecStats().maxWarmRssMB`），空闲超过 600 MB 的 Python 内核
会被自动回收，命名会话空闲 10 分钟 GC。

**会话卡住 / 状态脏了怎么办？**
`executeFast({ op: 'session_close', session: '名字' })` 关掉重来，或传 `reset: true` 重置。
`op: 'sessions'` 可以看到当前所有会话。

**后台任务跑完了怎么拿结果？**
`op: 'poll'` 会返回 `running: false` 和最终 `exitCode` / `output`，支持 `waitMs` 阻塞等待，
也可以用 `stdoutOffset` 做增量读取。

## 路线图

- [x] v0.1.0 — 温热 pwsh / Python 池、命名会话、后台作业、原生原语、CLI、MCP
- [ ] 发布到 npm（`ember-exec` 名字已占用，准备改用 scoped 包）
- [ ] TypeScript 类型声明（`.d.ts`）
- [ ] 更多原生原语（压缩包、文件监听、端口转发）
- [ ] POSIX 一等公民（macOS / Linux 默认 shell 探测）
- [ ] 可选的沙箱 / 命令白名单模式

有想法？开个 [issue](https://github.com/LShowU/ember-exec/issues) 或用 [Discussions](https://github.com/LShowU/ember-exec/discussions) 聊。

## 社区与贡献

| | |
| --- | --- |
| 🤝 参与贡献 | [CONTRIBUTING.md](CONTRIBUTING.md) |
| 📜 行为准则 | [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) |
| 🔒 安全策略 | [SECURITY.md](SECURITY.md) |
| 💬 提问与讨论 | [Discussions](https://github.com/LShowU/ember-exec/discussions) |
| 🐛 问题反馈 | [Issues](https://github.com/LShowU/ember-exec/issues) |
| 📝 更新日志 | [CHANGELOG.md](CHANGELOG.md) |
| 📖 引用本项目 | [CITATION.cff](CITATION.cff) |

## License

[MIT](LICENSE) © 2026 LShowU
