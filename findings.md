# Findings & Decisions

## 用户真正要求的边界

- 队列和运行中的会话是两个独立、可插拔模块。
- 队列唯一作用是为每个 Item 创建一个新的普通会话并发送消息。
- 会话接收消息后，运行、监督、完成、失败和恢复都不属于队列。

## 发现的结构性问题

- 旧 QueueCoordinator 直接组合 Worker、Validator、Reviewer、ProviderLimiter 和任务重试策略，本质上是第二套执行系统。
- 旧状态 `running/validating/reviewing/verified/waived` 把任务生命周期复制进队列，造成双重真相源。
- 专用 QueueWorker 会话绕开普通会话入口，无法自然获得普通历史、UI、监督和恢复能力。
- 自动重试一个结果不确定的派发可能重复创建会话或重复发送消息。
- 非规范化 cwd 可能让同一项目出现多个 Coordinator 或同一 session 的多个活跃所有者。
- 创建过程中若后一个 Item 校验失败，旧写法可能留下部分队列目录。
- JSONL 尾部写入中断需要可恢复，但中部损坏不能静默忽略。

## 最终决策

| Decision | Consequence |
|---|---|
| `QueueCoordinator` 只面向 `SessionLauncher` 接口 | 队列不认识 PTY、Supervisor 或任务结果 |
| Launcher 复用普通会话 `/pty` 与输入帧协议 | 队列创建的会话与用户手动创建的会话行为一致 |
| 接口定义独立放在 `session-launcher-contract.ts` | Queue 可替换 Launcher，普通会话也不依赖 Queue |
| `dispatched` 是队列终态 | 只代表首条消息已落入普通会话 transcript |
| 每个 Item 使用稳定 correlation 和 session 标识 | 可在崩溃或重试后对账，避免重复派发 |
| 模糊失败必须人工重试 | 安全优先于自动吞吐 |
| cwd 进入 Store/Coordinator 前规范化 | 同一目录只有一个队列与会话所有权域 |
| v1 数据只读隔离 | 不伪造旧任务完成状态到新派发状态的映射 |

## 交接可靠性修复

- 服务端只在输入真正写入当前 PTY 后 ACK；恢复期帧留在可转移 handoff 中。
- handoff 同时按 runToken 和 `cwd + sessionId` 绑定，换入口打开同一会话不会遗失未 ACK 帧。
- Launcher 在发送前持久化 `sending`，ACK 丢失、超时或崩溃后只能先对账，不能自动重送。
- delivered 输入墓碑覆盖完整浏览器退避窗；断线的 turn、重试预算和监督状态保留 5 分钟。
- 已写入 PTY但尚未按 Enter 的原始编辑序列会随普通会话 owner 一起恢复。

## 修复中的额外回归

全量测试发现首次 `critiqueGoal` 提示未注入已有的 `supervisionAnchorBrief()`，而后续 review 会注入。这会让第一轮监督缺少绑定 `taskId + contractVersion` 的总目标锚点。现已在首次提示中统一注入，并由现有监督代际测试覆盖。

## 当前代码入口

- `src/queue-store.ts`
- `src/queue-coordinator.ts`
- `src/session-launcher.ts`
- `src/server.ts`
- `src/queue-builder.ts`
- `renderer/app.js`
- `renderer/index.html`
