# 开发与验证

## 开发约定

- Node.js ≥ 22，使用内置模块；入口固定为根目录 server.mjs。
- 改实现前先确定验收方式，优先验证正常功能链路。
- 对外字段保持一致：agentId、text、lastQuestion；列表使用 textPreview，旧别名继续兼容。
- 不提供取消、放弃或停止跟踪运行中任务的入口。单次等待超时后继续跟进到结果、提问或明确异常。
- 测试使用临时 DOUBAO_MCP_HOME，不修改真实配置和任务记录。
- 修改完成判定时先通过 settle 测试，再以真实多步骤任务验证；模拟测试不证明桌面 UI 行为。

## 测试命令

```bash
npm test
node test/normal-flow.mjs
```

默认测试命令共 15 套。regressions 在线分支会向真实豆包发送测试任务；只做离线验证时使用：

```powershell
$env:DOUBAO_TEST_OFFLINE='1'
npm test
```

在线用例可能被客户端验证挑战或网络错误挡住（会返回 `client-verification-required` / `client-network-error`，不会伪装成功）；遇到时先手动恢复客户端，再重跑。

| 测试文件 | 覆盖内容 |
|---|---|
| normal-flow.mjs | 正常同步/异步派发、统一字段、提问和回答续接、只读恢复与幂等键、独立 Agent 客户端及重新连接。 |
| detach.mjs | 长任务超过 syncWaitMs 后自动转后台、运行中最新回复可见、最终结果可收取。 |
| send.mjs | 执行实际注入脚本，验证富文本多行内容只填写并发送一次、原文不被改写。 |
| dispatch.mjs | 单次点击、计数滞后不重发、验证/网络拦截、无活动看门狗、local_ 会话 ID、未决轮次防重派。 |
| conformance.mjs | stdio 初始化、工具发现和协议响应。 |
| needs-input.mjs | 提问标记解析与提问状态回传。 |
| tracking.mjs | 无取消入口、等待超时不放弃任务、终态收取。 |
| settle.mjs | 完成判断纯函数。 |
| hardening.mjs | 写锁、轮次隔离、完整结果和会话 ID 持久化。 |
| review-fixes.mjs | worker 恢复、过期写入、锁等待和并发写入完整性。 |
| reliability.mjs | 结果回执、模式/会话校验、路径及清理。 |
| review-round2.mjs | 草稿替换、ID 宽限期、状态结构和清理竞态。 |
| features.mjs | 项目隔离、参数检查、轮次等待和配置快照。 |
| p1-results.mjs | 长任务结果保留、断线部分正文与会话上下文。 |
| regressions.mjs | 离线状态库/CDP 检查；在线双任务、真实结果收取和 worker 退出。 |

## 验证范围

normal-flow 在临时副本模拟外部豆包适配层，实际运行 stdio 服务、提示词构造、独立 worker、状态库和提问解析。它验证通用 Agent 按工具契约调用的正常闭环，不代表真实桌面 UI 已完成验收。

真实客户端验收覆盖 status、简单任务返回、原会话续接、提问后回答、双任务各自返回结果。连接需要重启时先取得用户许可；每个测试任务都要跟踪到结果、提问或明确异常。

报告分别说明离线/模拟验证与真实客户端验证。在线用例未执行或被跳过时，不能计为真实功能通过。
