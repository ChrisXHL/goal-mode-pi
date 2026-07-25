# Progress Log

## 2026-07-22：队列/会话解耦修复

### 完成

- 确认旧实现把队列、专用 Worker、结果校验、语义审核、限流和任务重试绑成一个执行系统，不符合“队列只创建普通会话并发送消息”的边界。
- 重写 `queue-types.ts` 和 `queue-store.ts`，状态只描述消息派发。
- 新增 `session-launcher.ts`，通过普通会话协议完成创建、发送、ACK 和 transcript 落盘确认。
- 新增独立 `session-launcher-contract.ts`；QueueCoordinator 不再反向导入普通会话实现。
- 重写 `queue-coordinator.ts`，它现在只依赖可注入的 `SessionLauncher`。
- 删除旧 QueueWorker、QueueReviewer、QueueValidator、QueuePrompt 和 ProviderLimiter。
- 重写服务器 Queue API、重启恢复、SSE 摘要和普通会话单写者保护。
- 重写自动建队列工具：在队列创建前生成每条完整普通消息，队列内部不再解释任务合同。
- 重写项目页创建表单、状态、操作和明细分页；派发成功后可直接打开普通会话。
- 增加并重写队列专项测试，覆盖原子创建、JSONL 恢复、幂等交接、失败重试、API 和 UI。
- 全量回归发现首次监督提示缺少总目标锚点；补齐与后续监督轮一致的锚点注入，并通过隔离测试。
- 修复普通会话交接竞态：跨 token/session 转移未 ACK 帧、真实 PTY 写入后才 ACK、ACK 丢失持久防重、未提交编辑态恢复和完整重连窗状态保留。
- 统一项目 canonical identity，软链接与 `/path/.` 不再生成重复侧栏项目，添加后也能正确选中。

### 当前验证结果

- `npm run typecheck`：通过。
- `npm run test:queue`：6/6 通过。
- `npm test`：45/45 通过。
- `node --check renderer/app.js`：通过。
- `git diff --check`：通过。

未执行真实 Pi 提供商故障注入端到端；当前证据覆盖类型检查、模块测试和本地协议/API 集成测试。

### 兼容性说明

- schema v1 队列的 `verified/waived/blocked` 等执行语义无法无损映射到 v2 派发语义。
- 服务端会将旧队列只读标记为 `needs_attention`，不会自动改写；需要按新格式重新创建。
