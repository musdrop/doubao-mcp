# doubao-mcp

把豆包桌面客户端变成持久子代理，通过 stdio MCP 供 Codex、Claude Code、Cursor 等 Agent 客户端调用。任务在豆包的「工作 / 本地电脑」模式执行，支持并发派发、提问回传和原会话续接。

An MCP server that drives the Doubao desktop client over CDP, exposing it to any MCP client as persistent, resumable child agents.

## 环境要求

- Node.js ≥ 22
- 已登录的豆包 Windows 桌面客户端

项目没有第三方运行时依赖，`npm install` 仅用于可选的本地工具链。

## 接入

把 `args` 换成克隆后的实际路径：

```json
{
  "mcpServers": {
    "doubao": {
      "command": "node",
      "args": ["C:/path/to/doubao-mcp/server.mjs"]
    }
  }
}
```

## 快速开始

```bash
git clone https://github.com/musdrop/doubao-mcp.git
cd doubao-mcp
node cli.mjs doctor          # 环境自检
node cli.mjs call status '{}'  # 只读检查客户端连接
```

首次使用先调用 `status`。客户端未监听调试端口时需调用 `connect` 重启客户端，**这会关闭用户当前打开的窗口，必须先取得用户许可**。

## 最小使用流程

1. `spawn`：传入完整指令、已存在的绝对目录 `cwd` 和项目标识 `owner`，保存返回的 `agentId` 与 `turnId`。
2. `wait_for_agent` / `agent_status`：跟进本轮。运行中也能读到已产生的最新正文。
3. 读 `text` 取结果；`needs_input` 时读 `lastQuestion`，用 `send_message` 回答并续接同一子代理。

后续调用始终使用同一个 `owner`。每个任务都必须跟踪到结果、提问或明确异常——**没有取消工具**，任务一旦派发就必须跑完。

## 三条容易踩坑的约定

- **等待要短、可重复。** `wait_for_agent` 的单次阻塞会被 `waitMaxMs`（默认 55 秒）截断并返回 `timedOut: true`，这是正常的：继续调用即可。不要用一次 `waitMs: 300000`，那会让 MCP 客户端先超时、什么也拿不到。
- **不要自己写 CDP 脚本操作豆包。** 每个子代理拥有独立页面；在共享窗口里点击会话标题会切走 worker 正在读取的 transcript，导致回复归错子代理。结果一律通过 `wait_for_agent` / `agent_status` / `read_result` 获取。
- **`unconfirmed` / `pending_result` 不是失败，不要重发。** 先用只读的 `read_result` 收回结果；只有确认指令没送达时才可 `force: true`。

## 工具一览（共 10 个）

`spawn`、`send_message`、`wait_for_agent`、`read_result`、`list_agents`、`agent_status`、`status`、`connect`、`get_config`、`configure`

参数、返回字段与完整示例见 [使用指南](docs/USAGE.md)。

## 文档

| 文档 | 只讲什么 |
|---|---|
| [使用指南](docs/USAGE.md) | 工具参数、返回字段、状态含义、调用示例、配置项。使用者视角。 |
| [实现说明](docs/IMPLEMENTATION.md) | 模块职责、任务生命周期、并发与续接、完成判定、状态持久化。维护者视角。 |
| [开发与验证](docs/DEV-WORKFLOW.md) | 开发约定、测试套件清单、验证范围与局限。贡献者视角。 |

## 项目结构

```
server.mjs        stdio MCP 入口与 10 个工具分发
cli.mjs           doctor 自检与 stdio 工具调用
run-turn.mjs      单轮执行器（分离的后台 worker）
src/
  cdp-doubao.mjs      豆包页面驱动：发送、观察、完成判定、只读回读
  cdp.mjs             最小 CDP 客户端（独立超时 + 统一失败）
  agent-store.mjs     子代理状态库（跨进程文件锁、存活判定、结果重放）
  client-locator.mjs  定位并启动豆包客户端
  config.mjs          配置默认值、校验与持久化
  provider-doubao.mjs 子代理提示词契约、提问标记解析
  files.mjs           原子写、跨进程文件锁、进程存活检测
  result-journal.mjs  结果落盘回执
  result-metadata.mjs 结果诊断字段
  stdio-client.mjs    CLI 与测试共用的 stdio MCP 客户端
test/             18 套验证，由 test/run-all.mjs 自动发现
docs/             上述三份文档
```

## 测试

```bash
node test/run-all.mjs              # 全部套件
node test/run-all.mjs --offline    # 跳过需要真实客户端的套件
node test/run-all.mjs settle       # 只跑指定套件
```

## 许可

[MIT](LICENSE) © 2026 Mussy Hu
