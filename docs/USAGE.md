# 使用指南

面向调用本服务的使用者与 Agent：工具参数、返回字段、状态含义和示例。实现原理见 [实现说明](IMPLEMENTATION.md)。

## 接入约定

入口固定为 `server.mjs`，使用 stdio JSON-RPC，各 Agent 客户端挂载同一启动命令。挂载示例见 [README](../README.md)。

- **owner 是项目隔离标识**：创建、续接、等待、查询时必须保持一致。省略时只使用 `default` 命名空间，不会按 agentId 跨项目查找。它不是鉴权机制，客户端名称也不代替 owner。
- **子代理看不到父 Agent 的聊天上下文**，也几乎不继承你的指令。服务端只提供一层极薄的固定外壳（工作目录、你的工具不可用、不得无证据声称完成、提问标记）。**其余全部要在 task / message 里写清**：目标、工作范围与约束（只读就明说只读）、如何验证，以及回复要包含什么。没写的部分，子代理会自己决定。
- **服务端不规定回复格式。** 需要固定格式（如"全文返回报告"、"只输出 JSON"）必须在 task / message 里明确提出。
- **cwd 必须是已存在的绝对目录**，否则派发直接失败，不会产生轮次。

## 工具

| 工具 | 参数与作用 |
|---|---|
| `spawn` | 必填 `owner`、`task`、`cwd`；新建子代理。可选 `label`、`async`、`timeoutMs`、`idempotencyKey`。 |
| `send_message` | 必填 `message`，并提供 `agentId` 或 `label`（沿用原 owner）。可选 `cwd`、`async`、`timeoutMs`、`idempotencyKey`、`force`。续接原会话或回答提问。 |
| `wait_for_agent` | 用 `owner` + `agentId` 或 `label` 阻塞等待本轮。可选 `turnId`、`waitMs`。运行中 `text` / `partialReply` 即最新完整回复。 |
| `read_result` | 用 `owner` + `agentId` 或 `label`；**只读**重读既有会话的最后回复，绝不发送任何内容。可选 `waitMs`。 |
| `agent_status` | 用 `owner` + `agentId` 或 `label` 查询完整状态与存活字段。非阻塞。 |
| `list_agents` | 必填 `owner`；批量列出本项目任务，正文只给预览。 |
| `status` | 无参数；只读检查连接、页面和当前模式。 |
| `connect` | 启动或重启豆包以开启调试端口。**重启会关闭用户窗口，必须先取得许可**；`restart: false` 表示拒绝必要的重启。 |
| `get_config` | 无参数；读取配置及配置/状态文件路径。 |
| `configure` | 修改 `executablePath`、`cdpPort`、`turnTimeoutMs`、`syncWaitMs`、`syncWaitMaxMs`、`waitMaxMs`、`stallMs`、`askParentTag`。 |

### 同步与异步

`async` 默认 `false`。同步调用并非等待任务跑完：最多等 `syncWaitMs`（默认 30 秒，硬上限 `syncWaitMaxMs` 55 秒），到期即返回 `status: working` 与 `turnId`，本轮继续在独立 worker 中运行、不会被取消。用 `wait_for_agent` / `agent_status` 继续跟进。

同步等待有上限，是为了不触发 MCP 客户端自身的请求超时——那会让调用方拿不到任何回执。

### 超时相关参数

- `timeoutMs`：单轮**观察**的安全上限，不终止子代理。省略时用 `turnTimeoutMs`（默认 0 = 不设上限）。
- `waitMs`：`wait_for_agent` 的单次阻塞时长，范围 0–600000，0 表示立即查询。实际阻塞会被 `waitMaxMs`（默认 55000）截断并返回 `timedOut: true`，按需再次调用即可。
- `idempotencyKey`：调用方重试用。相同 key 再次派发返回已存在的轮次，不会重复发送。
- `force`：仅当 `read_result` 证明上一条消息确实没送达时才可使用。

## 返回字段

`spawn`、`send_message` 的成功响应，以及 `wait_for_agent`、`agent_status` 的任务对象共用以下字段：

| 字段 | 含义 |
|---|---|
| `agentId` | 子代理标识；后续调用优先使用它。 |
| `turnId` | 响应所属轮次；每次派发新消息产生新轮次。 |
| `owner` | 所属项目标识。 |
| `status` | 本轮状态，见下表。 |
| `text` | 已返回的完整正文；尚无结果时为 `null`。运行中为**当前最新**正文。 |
| `lastQuestion` | 需要父 Agent 回答的问题；无则 `null`。 |
| `conversationId` | 豆包会话 ID；为本轮续接依据。 |
| `workerAlive` | worker 进程是否真的活着（PID + 心跳）。非运行轮次为 `null`。 |
| `heartbeatAgeMs` | 距最近心跳的毫秒数。 |
| `turnActive` | 豆包客户端此刻是否在生成。`null` 表示尚未观测。 |
| `lastObservedAt` | 最后一次观测到页面的时间。 |
| `elapsedMs` | 本轮已运行时长。 |
| `stateKnown` | `false` 表示 worker 还没观测到页面——这时不要当成"已完成"，应理解为"暂无证据"。 |
| `dispatch` | 发送回执：是否已送达及判定依据。 |
| `mayHaveBeenSent` | 任务是否可能已提交到豆包。 |

`agent_status` 额外返回完整状态记录（`task`、`cwd`、`worker`、`pageTargetId`、`metadata` 等）。

`list_agents` 的列表项使用 `textPreview`（最多 200 字符）；需要完整正文时调用 `agent_status`。

## 状态含义

| status | 调用方该做什么 |
|---|---|
| `working` | 仍在运行。`text` 是当前最新完整回复。用 `turnActive`、`workerAlive`、`lastObservedAt`、`stateKnown` 判断是真在跑还是 worker 已异常。继续等待或查询，**不要重复派发**。 |
| `idle` | 本轮完成，读 `text`。 |
| `needs_input` | 读 `lastQuestion`，用 `send_message` 回答后继续跟进。 |
| `pending_result` | 任务已发出，但观察在回复稳定前结束。**不是失败**：调用 `read_result` 收回迟到结果，不要重发。触发原因包括无活动看门狗、会话页被切走、观测上限耗尽。 |
| `unconfirmed` | 发送点击已发生但客户端未确认，可能已提交也可能没有。**绝不重发**：先 `read_result` 核实；确认没送达后才可 `force: true`。 |
| `error` | 读 `lastError`。`partialReply`（若有）是异常前已观察到的部分正文。 |
| `superseded` | 仅等待响应会出现：请求的轮次已被后续轮次替换，`currentTurnId` 标明当前轮次；不会混入新轮次的正文。 |

`wait_for_agent` 还返回 `done` 与 `timedOut`。`timedOut: true` 只表示本次等待结束，任务仍是 `working`，必须继续跟进，不能重复派发。

## 异常与阻塞

- **验证挑战或网络错误**：客户端弹出"请点击所有符合上文描述的图片"或显示 `[5110]` 时，工具立即返回 `client-verification-required` / `client-network-error`，不会替用户完成验证，也不会无限等待。需在客户端里手动处理后重试。
- **工具调用失败**：先检查 `isError` 或 JSON-RPC `error`，不要按成功任务对象解析。观察异常不代表豆包侧没有产生实际影响。

## 调用示例

以下均为 `tools/call` 的参数对象。

先检查连接：

```json
{"name":"status","arguments":{}}
```

`ready: true` 后派发。若需重启才能连接，取得用户许可后才调用 `connect`。

```json
{
  "name": "spawn",
  "arguments": {
    "owner": "my-project",
    "cwd": "C:/work/my-project",
    "task": "读取 package.json，报告项目使用的框架和启动命令。",
    "label": "project-reader",
    "async": true
  }
}
```

返回 `agentId`、`turnId`、`status`，`text` 与 `lastQuestion` 暂为 `null`。保存句柄并等待：

```json
{
  "name": "wait_for_agent",
  "arguments": {
    "owner": "my-project",
    "agentId": "<派发返回的 agentId>",
    "turnId": "<派发返回的 turnId>",
    "waitMs": 55000
  }
}
```

按 `status` 处理：`working` 继续等待，`idle` 读 `text`，`needs_input` 回答问题，`error` 报告原因和已有部分结果。

```json
{
  "name": "send_message",
  "arguments": {
    "owner": "my-project",
    "agentId": "<同一个 agentId>",
    "message": "按你提议的方案继续。",
    "async": true
  }
}
```

保存新的 `turnId` 继续等待。后续指令同样走 `send_message`，不需要重新创建子代理。

## 配置

| 参数 | 默认值 | 说明 |
|---|---|---|
| `executablePath` | 空字符串 | 豆包可执行文件路径；空串表示自动定位。 |
| `cdpPort` | 9223 | 本地 CDP 调试端口。 |
| `turnTimeoutMs` | 0 | 单轮观察的安全上限；0 表示不设上限。不是执行上限，到点也不会终止子代理。 |
| `syncWaitMs` | 30000 | 同步 `spawn` / `send_message` 的等待上限，到期返回 `working`。默认值刻意小于常见 MCP 客户端请求超时。 |
| `syncWaitMaxMs` | 55000 | 同步等待硬上限；即使 `syncWaitMs` 更大也不会超过它，保证总能拿到 `working` 回执。 |
| `waitMaxMs` | 55000 | `wait_for_agent` 单次阻塞硬上限，超过即返回 `timedOut: true`。 |
| `stallMs` | 120000 | 已发送但客户端既无生成活动、也无新回复时的停机窗口。可见的生成活动会重置它，因此不是任务时限；命中后记为 `pending_result`。 |
| `askParentTag` | ASK_PARENT | 子代理提问标记名。 |

配置保存在 `~/.doubao-mcp/config.json`，任务记录在同目录 `agents.json`；可用 `DOUBAO_MCP_HOME` 指定其他目录。

没有独立 node 时，可使用支持 Node 模式的 Electron 可执行文件并设置 `ELECTRON_RUN_AS_NODE=1`。调试端口仅供本机使用；端口开放时本机程序可控制豆包。

## 已知限制

- **不提供取消**：任务一旦派发必须跑完。因为无法终止，所以也不设总时限。
- **结果需主动收取**：通过等待或查询获取，没有完成推送。
- **不截断**：完整正文与部分正文都不截断，记录也不按数量淘汰，`agents.json` 会随任务数量增长。
- **只保留当前轮**：每个子代理只保存当前轮信息，开启新轮次会替换上一轮正文与诊断，没有完整轮次历史接口。
- **必须通过本服务取结果**：不要自己写 CDP 脚本操作豆包，否则可能把会话切走并导致回复归属错误。
