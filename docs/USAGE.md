# 使用指南

## Agent 接入约定

入口固定为 `server.mjs`，使用 stdio JSON-RPC。各 Agent 客户端挂载相同的启动命令，不需要 Codex 专属接口。挂载示例见 [README](../README.md)。

每个项目使用稳定的 `owner`，在创建、续接、等待和查询时保持一致。省略时只使用 default 命名空间，不会按 agentId 跨项目查找。owner 是项目隔离标识，不是鉴权机制；客户端名称不代替 owner。

子代理看不到父 Agent 的聊天上下文，task/message 应写清目标、文件范围、约束和验收方式。cwd 必须是已存在的绝对目录。

## 工具

| 工具 | 参数与作用 |
|---|---|
| `spawn` | 必填 owner、task、cwd；新建子代理。可选 label、async、timeoutMs、idempotencyKey。 |
| `send_message` | 必填 message，并提供 agentId 或 label；使用原 owner。可选 cwd、async、timeoutMs、idempotencyKey、force。续接原会话或回答提问。 |
| `wait_for_agent` | 使用 owner 和 agentId 或 label 等待本轮。可选 turnId、waitMs。工作中时 text / partialReply 返回最新完整回复。 |
| `agent_status` | 使用 owner 和 agentId 或 label 查询状态、最新完整正文、会话信息与存活字段（turnActive、workerAlive、lastObservedAt、elapsedMs）。非阻塞。 |
| `read_result` | 使用 owner 和 agentId 或 label；只读重读既有会话的最后回复，绝不发送任何内容。用于 pending_result / unconfirmed 的恢复。可选 waitMs。 |
| `list_agents` | 必填 owner；批量查询本项目任务，正文只返回预览。 |
| `status` | 无参数；只读检查连接、页面和当前模式。 |
| `connect` | 启动或重启豆包以开启调试端口，重启前必须取得用户许可；restart: false 拒绝必要的重启。 |
| `get_config` | 无参数；读取配置及配置/状态文件路径。 |
| `configure` | 修改 executablePath、cdpPort、turnTimeoutMs、syncWaitMs、stallMs 或 askParentTag。 |

async 默认 false。同步调用的等待也有上限（syncWaitMs，默认 180 秒）：超过后返回 status: working 与 turnId，本轮继续在独立 worker 中运行，不会被取消；随后用 wait_for_agent / agent_status 继续跟进。任务没有总时限，必须等它跑完。

timeoutMs 只是观察的安全上限，不终止子代理；省略时使用 turnTimeoutMs（默认 0，表示不设上限）。

idempotencyKey 用于调用方重试：相同 key 再次派发会返回已存在的轮次，不会重复发送。force 仅在 read_result 证明上一条消息确实没送达后使用。

waitMs 默认 120000，范围 0–600000 毫秒；0 表示立即查询。等待时可传入派发返回的 turnId，不传则固定等待调用开始时的轮次。

## 统一返回字段

spawn、send_message 的成功响应，以及 wait_for_agent、agent_status 的任务对象使用以下字段：

| 字段 | 含义 |
|---|---|
| `agentId` | 子代理标识；后续调用优先使用它。 |
| `turnId` | 响应所属轮次；派发新消息会产生新轮次。 |
| `owner` | 所属项目标识。 |
| `status` | 本轮状态，见下表。 |
| `text` | 已返回的完整正文；尚无结果时为 null。 |
| `lastQuestion` | 需要父 Agent 回答的问题；无问题时为 null。 |

list_agents 的列表项使用 `textPreview`，最多 200 个字符；需要完整正文时调用 agent_status。列表项同时包含 agentId、turnId、status 和 lastQuestion。

旧字段继续兼容：agent_status 的 id / lastReply 对应 agentId / text；同步提问响应的 needsInput.question 对应 lastQuestion；列表项的 lastReplyPreview 对应 textPreview。新调用方统一使用上表字段。

| status | 调用方下一步 |
|---|---|
| `working` | 本轮仍在运行。text / partialReply 是到目前为止的最新完整回复；用 turnActive、workerAlive、lastObservedAt、stateKnown 判断它是真在跑还是 worker 已异常。继续等待或查询，不要重复派发。 |
| `idle` | 本轮完成，读取 text。 |
| `needs_input` | 读取 lastQuestion，用 send_message 回答后继续跟进。 |
| `pending_result` | 任务已发出，但观察在回复稳定前结束（仅在设置了非零安全上限时可能出现）。不是失败：调用 read_result 收回迟到结果，不要重发。 |
| `unconfirmed` | 发送点击已发生但客户端未确认，可能已提交也可能没有。绝不重发：先用 read_result 查看；确认没送达后才可 force: true。 |
| `error` | 读取 lastError；partialReply 如存在，是异常前观察到的部分正文。 |
| `superseded` | 仅等待响应使用：请求轮次已被后续轮次替换，currentTurnId 标明当前轮次；不会混入新轮次的正文。 |

wait_for_agent 还返回 done 和 timedOut。timedOut: true 只表示本次等待结束，任务仍为 working，必须继续跟进，不能重复派发。异步/长任务的 text 在完成前就是当前已产生的最新完整消息。

豆包客户端被验证挑战或网络错误挡住时（例如弹出“请点击所有符合上文描述的图片”并显示“[5110]”），工具会立即返回 client-verification-required / client-network-error 类错误，不会替用户完成验证，也不会无限等待。此时需要在客户端里手动完成验证或恢复网络，再重试。

工具调用失败时，先检查 MCP 响应的 isError 或 JSON-RPC error，不要按成功任务对象读取。观察异常不代表豆包侧没有产生实际影响。

## 完整调用示例

以下是 tools/call 的参数对象，后续调用沿用创建时的 owner。

先检查连接：

```json
{"name":"status","arguments":{}}
```

ready 为 true 后派发。如需重启才能连接，取得用户许可后才调用 connect。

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

派发返回 agentId、turnId、status，以及暂为 null 的 text 和 lastQuestion。保存句柄并等待：

```json
{
  "name": "wait_for_agent",
  "arguments": {
    "owner": "my-project",
    "agentId": "<派发返回的 agentId>",
    "turnId": "<派发返回的 turnId>",
    "waitMs": 60000
  }
}
```

根据 status 处理：working 继续等待，idle 读取 text，needs_input 回答问题，error 报告原因和已有部分结果。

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

保存新的 turnId 并继续等待。后续指令也通过 send_message 发送，无需重新创建子代理。

## 配置与命令行

```bash
node cli.mjs doctor
node cli.mjs call status '{}'
node cli.mjs call spawn @args.json
```

复杂参数建议通过 @文件.json 传入，避免 shell 引号规则影响 JSON。

| configure 参数 | 默认值 | 说明 |
|---|---|---|
| executablePath | 空字符串 | 豆包可执行文件路径；空字符串使用自动定位。 |
| cdpPort | 9223 | 本地 CDP 调试端口。 |
| turnTimeoutMs | 0 | 单轮观察的安全上限；0 表示不设上限，子代理必须跑完。它不是执行上限，到点也不会终止子代理。 |
| syncWaitMs | 180000 | 同步 spawn / send_message 的等待上限；超过后返回 status: working，本轮继续在后台 worker 运行。 |
| stallMs | 120000 | 已发送但客户端既无生成活动、也无新回复时的停机窗口。可见的生成活动会重置它，因此不是任务时限；命中后记为 pending_result，提示恢复而非重发。 |
| askParentTag | ASK_PARENT | 子代理提问标记名。 |

派发时可用 timeoutMs 覆盖观察上限（仍是安全上限，不终止任务）。配置保存在 ~/.doubao-mcp/config.json，任务记录保存在同目录的 agents.json；DOUBAO_MCP_HOME 可指定其他目录。

没有独立 node 时，可使用支持 Node 模式的 Electron 可执行文件，并设置 ELECTRON_RUN_AS_NODE=1。调试端口仅供本机使用；端口开放时本机程序可控制豆包。

## 使用范围

每个任务必须跟踪到结果、提问或明确异常，不提供取消工具。因为没有终止能力，任务没有总时限，必须等它跑完；超过同步等待上限后自动转入后台 worker，调用方通过 agent_status / wait_for_agent 查看最新完整回复与存活状态。结果通过主动等待或查询收取，没有完成推送。

完整结果与部分正文均不截断；记录不按数量自动淘汰，文件会随任务数量增长。每个子代理保存当前轮信息，开启新轮次会替换上一轮结果，没有完整轮次历史接口。

完成检测依赖 UI 和静默窗口，通常额外观察约 10 秒，前置语气形式约 20 秒。适配和验证范围见 [实现说明](IMPLEMENTATION.md) 和 [开发与验证](DEV-WORKFLOW.md)。
