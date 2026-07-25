# 队列与普通会话解耦架构

> 当前实现：队列只负责把一条消息交给一个新建的普通会话。消息被普通会话可靠接收后，队列职责即结束。

## 1. 模块边界

```mermaid
flowchart LR
  U["队列中的消息"] --> Q["QueueStore / QueueCoordinator"]
  Q -->|"SessionLauncher.launch"| L["普通会话启动器"]
  L --> S["新的普通会话"]
  S --> R["会话自身的执行、监督与恢复"]
```

| 模块 | 负责 | 不负责 |
|---|---|---|
| `QueueStore` | 队列和条目持久化、状态迁移、事件日志 | 执行任务、检查结果、管理会话生命周期 |
| `QueueCoordinator` | 按并发领取待派发条目并调用 `SessionLauncher` | 理解消息、监督执行、自动重试任务 |
| `SessionLauncher` contract | Queue 唯一依赖的可替换创建/发送接口 | PTY、监督或 Queue 状态 |
| 普通会话 Launcher 实现 | 创建普通会话、发送首条用户消息、确认会话已接收 | 判断任务是否完成 |
| 普通会话 | 像用户手动新建的会话一样独立运行 | 向队列回传任务完成状态 |
| UI / API | 创建、启动、停止派发、取消待派发、手动重试、打开会话 | 展示虚假的任务执行进度 |

`SessionLauncher` 是队列与会话之间唯一的接口，因此两边可以独立替换实现。

## 2. 派发流程

1. 创建队列时，每个 Item 保存一条完整且自包含的普通用户消息。
2. Coordinator 将 `pending` Item 原子领取为 `dispatching`。
3. Launcher 预分配稳定 `sessionId`，连接普通 `/pty` 会话协议。
4. Launcher 使用稳定 `runToken`、`clientInputId` 和 `correlationId` 发送原始消息。
5. 发送前持久化 `sending` 边界；收到输入 ACK 后，再从普通会话 JSONL 中确认该用户消息确实落盘。
6. QueueStore 记录 `sessionId`，把 Item 标记为 `dispatched`。
7. 普通会话继续独立运行；它成功、失败或等待用户，都不再改变队列状态。

因此：`dispatched` 仅表示“新会话已收到消息”，不表示“任务完成”。

## 3. 状态模型

Item 状态：

- `pending`：等待创建会话。
- `dispatching`：正在完成会话交接。
- `dispatched`：普通会话已经持久化首条用户消息。
- `dispatch_failed`：无法确认交接，需要人工重试。
- `cancelled`：在派发前被取消。

Queue 状态：

- `ready`：尚未派发或已停止继续派发。
- `dispatching`：正在派发。
- `paused`：用户要求停止领取新 Item；已在交接的 Item 不会被强杀。
- `needs_attention`：存在派发失败或恢复时无法确定的交接。
- `cancelling` / `cancelled`：取消尚未派发的 Item。
- `dispatched`：所有非取消 Item 都已交给普通会话。

## 4. 幂等和恢复

- 每个 Item 使用稳定 `correlationId = queueId:itemId`。
- 同一交接的 `sessionId`、`runToken` 和 `clientInputId` 可重复计算，不随重试变化。
- Launcher 在 `.goal-mode-pi/session-launches/` 保存交接回执。
- `sending`、`acknowledged` 或 `accepted` 回执缺少 transcript 时只允许继续对账，绝不再次发送。
- 重试前先检查回执和普通会话 transcript；已经接收过的消息不会再次发送。
- ACK 后连接中断属于不确定结果，队列进入 `dispatch_failed`，不会自动盲重试。
- 人工重试复用原 correlation，仍先对账再发送。
- 可靠帧只有真正写入当前 PTY 后才 ACK；恢复期帧按 session 跨 token 转移。
- 未提交的终端编辑序列、在途轮次、重试预算和待监督状态都属于普通会话恢复，不属于 Queue。
- 队列 JSONL 尾部半条事件可修复；中部损坏直接报错，禁止猜测状态。
- schema v1 队列只读显示为需处理，不静默迁移；应按新语义重新创建。

## 5. 控制语义

- “停止派发”只阻止领取新的 Item，不中断已创建的普通会话。
- “取消待派发”只取消 `pending` Item，不终止 `dispatching` 或 `dispatched` 会话。
- “重试派发”只适用于 `dispatch_failed`，且使用原有幂等标识。
- “打开会话”直接进入该 Item 创建的普通会话。
- 并发数限制同一队列中尚未明确结束的普通会话数量。首消息交接成功后会话仍占用槽位；只有监督完成、阻塞、执行失败、取消或明确停止后才释放一个槽位并派发下一条。

## 6. 明确删除的旧职责

队列不再包含以下能力：

- Queue Worker 或专用 worker 会话类型
- 条目 validator / reviewer
- 任务结果 `verified`、`blocked`、`waived` 状态
- ProviderLimiter、429 冷却或任务级自动重试
- QueueContract、结果 schema、read-after-write 验收
- 对普通会话执行过程的镜像或聚合完成门

这些能力如果需要，应由普通会话模块或它加载的插件实现，不能反向耦合到队列。

## 7. 对外接口

- `POST /queues`
- `GET /queues`
- `GET /queues/:queueId`（含分页条目）
- `GET /queues/:queueId/items/:itemId`（单条消息）
- `POST /queues/:queueId/start`
- `POST /queues/:queueId/stop-dispatch`
- `POST /queues/:queueId/cancel-pending`
- `POST /queues/:queueId/items/:itemId/retry-dispatch`

旧 pause/resume/cancel/parallel/retry/waive 路由不再提供。

## 8. 验收标准

- 队列模块只依赖 `SessionLauncher` 接口，不导入普通会话执行/监督实现。
- 每个 Item 创建一个可在历史中正常打开的普通会话。
- `dispatched` 前必须同时得到输入 ACK 和 transcript 落盘证据。
- 同一 Item 重试不会重复发送首条消息。
- 页面关闭不会终止已派发的普通会话。
- TypeScript、队列专项和全量测试全部通过。

当前验证：Queue 6/6、全量 45/45。真实 Pi 提供商故障注入端到端未执行，属于剩余验证边界，不是已发现缺陷。
