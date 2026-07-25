# Task Plan：队列与普通会话解耦

## Goal

把队列收缩为可插拔的消息派发模块：每个 Item 只创建一个新的普通会话并发送一条消息，之后的执行、监督和恢复全部归普通会话模块。

## Status

实施与回归全部完成。

## Work

- [x] 盘点旧队列、普通会话协议和状态耦合点
- [x] 将 QueueStore 收缩为消息与派发状态持久化
- [x] 定义可替换的 `SessionLauncher` 接口
- [x] 用普通 `/pty` 协议实现可靠的会话创建与首条消息交接
- [x] 用稳定 correlation、会话 ID、输入 ID、回执和 transcript 对账保证幂等
- [x] 将 Coordinator 收缩为领取 Item 和调用 Launcher
- [x] 删除 QueueWorker、Reviewer、Validator 和 ProviderLimiter
- [x] 重写 Queue API、SSE、项目页状态与操作
- [x] 旧 schema v1 队列只读隔离，不做有损迁移
- [x] 增加 Store、Coordinator、Launcher、API、Builder 和 UI 回归测试
- [x] 修复首次监督提示缺失总目标锚点的全量回归
- [x] 完成最后一次全量测试与差异检查

## Key decisions

| Decision | Reason |
|---|---|
| 队列终点是 `dispatched` | 队列只证明消息已交给普通会话，不判断任务结果 |
| `SessionLauncher` 是唯一连接面 | 队列和会话可分别替换、测试和演进 |
| ACK 后还要核对 transcript | 避免把只到达传输层的消息误报为成功 |
| 发送前持久化 `sending` 边界 | ACK 丢失或进程崩溃后只对账，不冒险重送 |
| 不确定交接不自动重试 | 防止同一消息创建或发送两次 |
| 停止/取消不杀普通会话 | 会话一旦接管，就脱离队列生命周期 |
| v1 队列不自动迁移 | 旧状态代表任务执行，新状态只代表消息派发，两者不可等价转换 |

## Verification

- `npm run typecheck`
- `npm run test:queue`
- `npm test`
- `node --check renderer/app.js`
- `git diff --check`

结果：typecheck 通过，Queue 6/6，全量 45/45，JS 语法与 diff 检查通过。
