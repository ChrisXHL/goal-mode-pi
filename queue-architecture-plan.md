# 队列化任务与可选子会话并行：推荐实施方案

> 实施状态（2026-07-15）：V1 已按本规划完成，核心、API、项目页、自动建队列工具、重启恢复、429 自适应和规模测试均已落地。

## 1. 结论

推荐新增一层独立的 **Queue Coordinator（队列协调器）**，不要把几百条数据塞进现有长会话，也不要把它们硬塞进 `progressive-plan` 或 `goal-ledger`。

核心模型是：

- 一个大任务生成一个不可变的 `QueueContract`。
- 一条记录生成一个 `QueueItem`；每个 Item 就是一份自包含 prompt。
- 默认只有一个 worker 顺序消费。
- 用户显式打开“并行子会话”后，才启动 2-4 个隔离 worker。
- 每个 Item 都经过“执行 → 确定性校验 → 必要时语义监督 → 验证通过”后才出队。
- 父级只保存全局目标、Skill、验收规则和总进度；子会话绝不依赖上一条记录的上下文。

这不是把现有 loop 简单改成并发，而是把现有能力重新分层：

```mermaid
flowchart LR
  U["用户的大任务"] --> P["父监督：审目标一次"]
  P --> C["冻结 QueueContract"]
  C --> Q["Queue Coordinator"]
  Q --> W1["RPC Worker A：当前一条"]
  Q --> W2["RPC Worker B：当前一条"]
  Q --> W3["RPC Worker C：当前一条"]
  W1 --> D["确定性校验"]
  W2 --> D
  W3 --> D
  D -->|"明确通过"| V["verified"]
  D -->|"需要语义判断"| R["条目监督队列"]
  R -->|"通过"| V
  R -->|"可修正"| W1
  R -->|"需人工"| H["blocked / 人工介入"]
  V --> A["父监督聚合验收"]
```

## 2. 为什么要单独建 Queue 层

现有能力可以复用，但职责不同：

| 现有模块 | 继续负责 | 不应该负责 |
|---|---|---|
| `task-contract.ts` | 保存用户主目标、后续要求、引用 Skill | 保存几百条运行状态 |
| `goal-ledger.ts` | 保存 2-12 个全局完成门 | 每条数据各建一个账本项 |
| `progressive-plan.ts` | 保存 2-8 个有依赖的阶段 | 同构的几百条记录 |
| `SessionWatch` / `Supervisor` | 人机 live 会话的旁观与验收 | 后台批处理的唯一生命周期所有者 |
| `loop.ts` | 继续支持旧的 backlog 自驱动模式 | 直接扩展成生产级并发队列 |
| `rpc-process.ts` | 作为后台 worker 的基础执行通道 | 承担持久化和全局调度 |

尤其不能为每一条数据完整启动一次当前 Supervisor 流程。当前 Supervisor 会重新审目标、建任务树、建账本和认知审计；跑 500 条会制造大量重复调用，更容易触发 429。正确做法是两级监督：

1. 父监督只对整批任务审一次，冻结全局合同。
2. 条目监督只检查当前 Item 的结构化结果，不重复讨论全局目标。

## 3. 数据模型

### 3.1 QueueContract：不可变事实源

创建队列时冻结，后续如规则变化必须生成新版本，不能悄悄覆盖：

```ts
type QueueContract = {
  queueId: string;
  version: number;
  primaryGoal: string;
  requirements: string[];
  skills: Array<{
    name: string;
    instructions: string;
    sha256: string;
  }>;
  inputSchema: object;
  outputSchema: object;
  itemPromptTemplate: string;
  deterministicChecks: CheckSpec[];
  semanticReviewPolicy: "always" | "when_needed" | "never";
  maxSemanticRedos: number;
  maxTransientRetries: number;
  createdAt: string;
};
```

每次 worker 开工都重新注入合同摘要、相关 Skill 正文和哈希。这样压缩、重启或子会话切换都不会丢失用户引用的 Skill。

### 3.2 QueueItem：最小执行、恢复和验收单位

```ts
type QueueItemStatus =
  | "pending"
  | "leased"
  | "running"
  | "validating"
  | "reviewing"
  | "retry_wait"
  | "verified"
  | "blocked"
  | "waived"
  | "cancelled";

type QueueItem = {
  id: string;
  sourceKey: string;
  inputRef: string;
  inputDigest?: string;
  status: QueueItemStatus;
  attempts: number;
  leaseOwner?: string;
  leaseUntil?: string;
  nextAttemptAt?: string;
  activeAttemptId?: string;
  resultRef?: string;
  lastError?: QueueError;
  version: number;
};
```

`leaseOwner + leaseUntil` 防止同一条被两个 worker 同时领取；worker 崩溃后租约到期，Item 才能安全回到待处理状态。

### 3.3 Attempt：每次执行的审计记录

每次尝试保存：

- `itemId / attemptId / workerId / sessionId`
- `contractVersion / contractHash / promptHash`
- 输入快照和版本
- 开始、结束、心跳时间
- 最终结构化结果
- 确定性校验结果
- 条目监督结论与重做指令
- 错误类别、request id、重试时间
- 外部写入的 idempotency key、写前/写后摘要

## 4. 状态机

### 4.1 队列状态

```text
draft → ready → running → pausing → paused → running
                    └──────────────→ needs_attention
ready/running/paused → cancelling → cancelled
running → completed | completed_with_waivers
```

- `completed`：所有 Item 都是 `verified`。
- `completed_with_waivers`：存在用户明确放弃并写明理由的 `waived`。
- 只要还有 `blocked`，就不能显示“全部完成”，只能进入 `needs_attention`。

### 4.2 Item 状态

```text
pending → leased → running → validating → reviewing → verified
                       │          │           │
                       ├──────────┴───────────┤
                       ↓                      ↓
                  retry_wait → pending     blocked
```

状态迁移必须由 Coordinator 的单写者 reducer 完成。worker 只能上报事件，不能直接改队列文件。

## 5. 一条 Item 的 prompt 合同

Item prompt 必须自包含，禁止依赖“上一条你已经知道”：

```text
[QUEUE CONTRACT]
queue_id / contract_version / contract_hash
总目标、范围、禁止事项、验收标准
必须遵循的 Skill 名称、正文和哈希

[CURRENT ITEM]
item_id / attempt_id / source_key / input_version
仅当前记录的数据或当前记录的读取方法

[EXECUTION PROTOCOL]
1. 只处理当前 Item，不讨论或修改其他记录。
2. 先按最小模型确定本条真正影响结果的 1-5 个变量。
3. 需要外部写入时使用 idempotency_key，并做 read-after-write。
4. 不能验证的字段必须进入 unresolved，禁止猜测。
5. 最后只输出符合 schema 的结构化结果；不能宣布整批任务完成。
```

推荐结果结构：

```ts
type ItemResult = {
  itemId: string;
  attemptId: string;
  contractHash: string;
  inputDigest: string;
  outcome: "changed" | "no_change" | "blocked";
  observations: Array<{ field: string; before: unknown; conclusion: string }>;
  changes: Array<{ field: string; before: unknown; after: unknown; reason: string }>;
  evidence: Array<{ field: string; source: string; retrievedAt: string; evidenceHash: string }>;
  unresolved: Array<{ field: string; reason: string; nextAction: string }>;
  writeback?: {
    idempotencyKey: string;
    requestResult: string;
    beforeDigest: string;
    afterDigest: string;
    readAfterWritePassed: boolean;
  };
  skillUsage: Array<{ name: string; sha256: string }>;
};
```

## 6. 渐进式量化建模怎样落到队列里

渐进式量化不应该表现为“每条都重新发明一套大模型”，而是两层最小模型：

### 父级模型：决定如何拆

只保留 1-5 个决定拆分的变量，例如：

- 记录数量
- 每条字段量/预计 token
- 是否有外部写入
- 是否需要语义研究
- 接口频控等级

输出是：Item 粒度、验证模式、并发上限和重试策略。

### Item 模型：决定本条是否通过

例如数据接口验证可以只用：

- schema 完整度
- 必填字段覆盖率
- 一手证据覆盖率
- 写后回读一致率
- 未解决冲突数

输出是 `verified / retry / blocked`。只有真实样本表明这 5 个变量解释不了错误，才增加一个规则。

默认按“一条记录一个 Item”处理。若某一条本身超过上下文预算，再把该记录拆成字段批次子队列；不要一开始就把所有记录 × 所有字段展开成几十万个 Item。

## 7. 执行端：用 RPC 子会话，不用多个 iframe 常驻

项目已有 `RpcProcess`，Pi RPC 原生支持：

- `prompt`：派发一条 Item
- `steer`：同一 Item 的监督重做指令
- `abort`：立即取消当前 Item
- 结构化 agent 事件：判断开始、工具调用、结束和错误

推荐新增 `QueueWorker`，每个并发槽一次只持有一个 Item。V1 为每个 Item 创建一个全新、短生命周期 RPC session，完成后销毁；正确隔离优先于复用进程的冷启动优化。

启动参数必须保留 Skills 和 Extensions，不能沿用旧 `Orchestrator` 的 `--no-extensions`：

```text
pi --mode rpc
  --session-dir <queue/item/attempt/session>
  --offline
  --append-system-prompt <QueueContract + executor policy>
  --extension <thinking-chain-extension>
  --provider <provider>
```

子会话不进入普通“历史会话”列表。UI 只在用户点“查看详情”时读取该 Attempt 的 transcript；不要为每个 worker 创建可见 iframe。

## 8. 两级验收

### 第一层：确定性校验

不调用模型，先检查：

- 输出 JSON/schema 是否正确
- `itemId / contractHash / inputDigest` 是否匹配
- 必填字段和证据是否齐全
- 外部写入是否有 idempotency key
- writeback 是否 read-after-write 通过
- 是否仍有禁止猜测的 unresolved 项

明确失败直接生成机器可读错误，不浪费监督 token。

### 第二层：条目监督

只有以下情况才进入独立 Review Queue：

- 结论需要语义判断
- 多来源冲突
- 执行端修改了数据
- 确定性规则无法判定

条目监督每次只看：QueueContract、当前输入、当前结果、确定性校验报告。它不能读取其他 Item 的聊天历史。

推荐模式：

- `always`：高风险数据写入，每条都语义复核。
- `when_needed`：默认；确定性检查全量，只有变化项/冲突项进入语义监督。
- `never`：纯机械转换且有完整 schema 时才允许。

### 父级完成门

总进度直接计算，不让模型手写百分比：

```text
progress = (verified + waived) / total
```

现有 Goal Ledger 只需要一项聚合门，例如“队列全部记录已 verified，或用户明确 waived 并留理由”。Coordinator 提供计数、失败列表和结果摘要作为证据，父监督最后只验一次整批完成。

## 9. 并行开关与 429 自适应

推荐 UI 默认值：

- “并行子会话”：关闭
- 关闭时：`configuredConcurrency = 1`
- 打开时：默认 2，可选 2-4
- V1 硬上限：4
- 语义重做：最多 2 轮
- 瞬态错误重试：最多 20 次

需要两个并发值：

- `configuredConcurrency`：用户选择的上限。
- `effectiveConcurrency`：系统根据频控动态调整的实际值。

429 处理：

1. 当前 Attempt 进入 `retry_wait`，记录 request id。
2. 有 `Retry-After` 就遵守；否则指数退避 + full jitter，30 秒起步，最多 10 分钟。
3. 进程级 `ProviderLimiter` 按 provider/model 共享冷却，不只暂停单个 worker。
4. 第一次 429 就把 `effectiveConcurrency` 降到 1。
5. 连续 10 个成功 Item 后才增加 1，最多回到用户配置值。
6. 冷却期间 UI 显示“接口限流，X 秒后继续”，不能显示成已停止或反复自动重试。

## 10. 持久化、崩溃恢复和幂等

推荐目录：

```text
.goal-mode-pi/queues/<queueId>/
  contract.json
  snapshot.json
  events.jsonl
  items/<itemId>/input.json
  items/<itemId>/attempts/<attemptId>/
    result.json
    validation.json
    review.json
    session/
```

存储规则：

- Coordinator 是唯一写者，所有 mutation 串行执行。
- `events.jsonl` 是可重放事实源，每条有递增 `seq`。
- 写事件后 `fsync`；`snapshot.json` 用临时文件 + rename 原子替换。
- 启动时读取 snapshot，再重放更高 seq 的事件。
- `leased/running/validating/reviewing` 的租约过期后，恢复为 `retry_wait`，不能直接当成功。
- 应用重启后默认恢复为 `paused`，让用户点“继续”；避免意外继续花费额度或进行外部写入。

外部数据写入：

- 幂等键：`queueId:itemId:operationVersion`，同一逻辑写入重试时不变。
- 写入前保存 `beforeDigest` 和服务端版本/ETag。
- 接口支持时用 `If-Match`；不支持时只提交幂等的目标值 patch。
- 写入后重新 GET，只有回读与目标一致才允许 `verified`。
- 重启后若不确定写入是否成功，先 GET 核对，禁止盲目再写一次。

## 11. UI 方案

项目页增加“批处理队列”，不要挤进普通历史记录：

- 队列标题、合同版本、总数
- `verified / running / retry_wait / blocked / pending`
- 用户配置并发与系统实际并发
- 当前 429 冷却和下次重试时间
- 预计剩余量（只显示数量，不伪造精确时间）

控制按钮：

- 开始 / 暂停（默认让正在执行的 Item 收尾）
- 立即暂停（向 RPC 发送 `abort`，Item 回到 retry_wait）
- 继续
- 取消整批（需确认）
- 重试失败项
- 查看当前 Item / 查看子会话
- 对 blocked 项：重试、编辑输入、明确 waived

几百条 Item 用分页或虚拟列表，默认只展示正在运行、失败和最近完成；不能把几百个 pill 一次全部塞进底栏。

## 12. 服务端接口与事件

建议新增：

```text
POST /queues                         创建草稿/导入 Item
GET  /queues?cwd=                    项目队列列表
GET  /queues/:queueId                快照与统计
POST /queues/:queueId/start
POST /queues/:queueId/pause          { mode: "drain" | "immediate" }
POST /queues/:queueId/resume
POST /queues/:queueId/cancel
POST /queues/:queueId/items/:id/retry
POST /queues/:queueId/items/:id/waive
GET  /queues/:queueId/items/:id/attempts
```

SSE 新增带 `queueId` 的事件，前端只更新对应队列：

```ts
type QueueEvent =
  | { kind: "queue-snapshot"; queueId: string; stats: QueueStats }
  | { kind: "queue-item"; queueId: string; itemId: string; status: QueueItemStatus }
  | { kind: "queue-rate-limit"; queueId: string; retryAt: string; effectiveConcurrency: number }
  | { kind: "queue-needs-attention"; queueId: string; itemId: string; reason: string };
```

服务端用 `Map<queueId, QueueCoordinator>` 管理运行队列，替代当前进程级唯一 `activeLoop` 的做法。浏览器关闭只断开订阅，不能杀掉 worker。

## 13. 文件级实施计划

### 新增

- `src/queue-types.ts`：合同、状态、事件和错误类型。
- `src/queue-store.ts`：事件日志、原子快照、重放和单写 mutation。
- `src/queue-prompt.ts`：合同冻结、Skill 哈希、Item prompt 和结果 schema。
- `src/queue-worker.ts`：基于 `RpcProcess` 的短生命周期执行端。
- `src/queue-validator.ts`：确定性 schema、幂等和回读校验。
- `src/queue-reviewer.ts`：轻量条目监督，不重复全局审目标。
- `src/provider-limiter.ts`：并发上限、429 冷却和 AIMD 恢复。
- `src/queue-coordinator.ts`：领取、租约、心跳、重试、暂停和聚合完成门。
- `tests/queue-*.test.mjs`：状态机、恢复、并发、429、合同和历史隔离。

### 修改

- `src/rpc-process.ts`：补充可靠 dispose、abort 超时、stderr/error 分类和 session 信息读取。
- `src/server.ts`：新增 Queue API、Coordinator registry、启动恢复和 SSE 事件。
- `renderer/index.html`：新增队列详情与控制区。
- `renderer/app.js`：队列加载、虚拟列表、并行开关、暂停/恢复/取消。
- `src/goal-ledger.ts` / `src/supervisor-extension.ts`：允许用 Queue 聚合证据核验一个全局账本项，而不是展开几百项。
- `package.json`：加入队列测试脚本。

### 暂不改

- 现有 live WebSocket + PTY 路径。
- 普通历史记录和空会话复用语义。
- 旧 `BACKLOG.md` loop；等新队列稳定后再考虑用适配器迁移。

## 14. 推荐开发顺序

### Phase A：队列内核，不接模型

- 类型、状态机、单写 store、事件重放、租约和恢复。
- 用 fake worker 跑 500 Item，验证不丢、不重、可暂停恢复。

完成标准：进程在任意状态被 kill 后重启，所有 Item 只有合法状态且没有重复验证。

### Phase B：串行 RPC happy path

- `configuredConcurrency=1`。
- 一条 Item 一个全新 RPC session。
- 合同/Skill 注入、结构化结果、`abort`。

完成标准：10 条 fixture 顺序完成，每条 promptHash/contractHash 可追踪，普通历史无子会话污染。

### Phase C：验收闭环

- 确定性 validator。
- 轻量 item reviewer。
- `steer` 重做、max redo、blocked 和聚合完成门。

完成标准：错误结果不能出队；重做后通过；超过上限进入人工区；父级不会提前宣布完成。

### Phase D：后台控制与 UI

- Queue API、SSE、列表、详情、暂停/恢复/取消。
- 页面刷新或关闭后，服务端继续运行；重新打开能恢复进度。

完成标准：刷新页面不影响 worker；Esc/立即暂停能在限定时间内 abort 当前 Item。

### Phase E：可选并行与限流

- 用户开关和 2-4 并发。
- 原子 claim、ProviderLimiter、429 退避、动态降并发。

完成标准：任何时刻运行数不超过 effectiveConcurrency；模拟 429 后不请求风暴，冷却后可继续。

### Phase F：真实数据小流量试跑

1. 先 5 条真实记录，人工逐条核对。
2. 再 25 条，检查费用、429、误判和恢复。
3. 最后放大到完整批次。

不能直接用几百条真实数据作为第一轮验收。

## 15. 必须通过的验收用例

- 500 个 mock Item 跑到一半杀进程，重启后无丢失、无重复 verified。
- 并行关闭时严格只有 1 个 worker。
- 并行设为 4 时永不超过 4，同一 Item 不会被重复领取。
- 一个 worker 崩溃，租约到期后该 Item 可重试，其他 Item 不受影响。
- 429 后所有同 provider worker 进入共享冷却，实际并发降到 1。
- `contractHash` 或 Skill 哈希不匹配的结果一律拒绝。
- 外部写入没有 read-after-write 证据时不能 verified。
- 普通历史不展示 queue worker，空会话复用也不会选到 worker session。
- 页面刷新不停止队列，重新打开能看到最新进度。
- blocked 项存在时不显示“全部完成”。
- waived 必须记录用户、时间和理由，并显示“带豁免完成”。

## 16. V1 建议边界

V1 只做：

- 一条记录一个 Item
- 默认串行，可选 2-4 并发
- 文件型事件日志 + 原子快照
- RPC 短会话
- 确定性校验 + 条目监督
- 暂停、恢复、取消、重试、人工豁免

V1 不做：

- 跨机器分布式 worker
- 任意 DAG 调度
- 自动无限扩子队列
- 复用同一 agent 长会话连续跑多条
- 自动把所有字段拆成独立 Item

这些边界能先把最关键的问题解决：长期任务不会忘目标、记录之间不会串线、失败后能继续、并行由人控制，而且不会为了“可扩展”先做一套过重的平台。
