# DSH 接入

`dsh_exec` 现在直接由 Rust 引擎执行，不再走 Node 引擎，也没有回退路径。

## 接入方式

1. 把 `rust/target/release/ember-exec.exe` 放到插件的 `host/bin/`（可用 `EMBER_EXEC_BIN` 覆盖路径）。
2. 把 `rust-exec.js` 放到插件的 `host/`。
3. 插件里把 `executeFast(...)` 的调用换成 `rustExec(...)`：

```js
import { rustExec } from './rust-exec.js'

async execute(args) {
  return (await rustExec(args || {})) ?? { ok: true }
}
```

## 进程模型

插件启动时 spawn 一个常驻的 `ember-exec --server`，之后每次工具调用就是把
args 写成一行 JSON 给它，按 id 取回结果。温热池住在那个进程里，所以不能改成
每次调用 spawn 一次（那样 pwsh/python 每次都要冷启动 300ms+）。

协议（stdio，行分隔）：

```
-> {"id":1,"args":{"lang":"pwsh","code":"1+1"}}
<- {"id":1,"result":{"ok":true,"output":"2",...}}
-> {"id":2,"ping":1}                     握手 / 存活检查
<- {"id":2,"result":{"ok":true,"pong":true}}
```

请求并发处理、响应按 id 关联，因此可以乱序返回。

## 可靠性

这条路径是唯一路径，所以做到不失败：

- 启动时先 ping 一次，进程活着且能应答才开始服务；二进制不存在会在注册时显式报错。
- 子进程 stderr 始终被排空（否则管道写满会把子进程堵死）。
- 子进程崩溃会被立即重启；**在飞请求会等新进程起来后重发**（最多 2 次）。
- `disposeRustExec()` 在插件卸载时结束子进程。

## 池

pwsh 温热池上限 6 个 worker（每个约 90–120MB），空闲超过 60 秒的多余 worker 会被回收，只保留一个。
