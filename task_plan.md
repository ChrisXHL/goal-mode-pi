# Task Plan: 队列化任务与可选子会话并行

## Goal
把大型同构任务拆成彼此隔离的单条 prompt，默认顺序执行，用户可显式开启 2-4 个子会话并行；目标、要求、Skill、验收证据和重启进度均不丢失。

## Current Phase
Phase 7（实施与验证完成）

## Phases

### Phase 1: 架构与状态机
- [x] 定义 QueueContract、QueueItem、Attempt、租约和合法状态迁移
- [x] 采用 JSONL 事件日志 + 原子快照 + Item 独立输入/产物目录
- [x] progressive plan 管阶段，Queue 管同构记录

### Phase 2: 隔离 Worker 与验收
- [x] 每个 Item 使用全新 Pi RPC session，只注入当前输入和不可变合同
- [x] 保留正常 Skill/extension/computer use，禁止 worker 递归创建队列
- [x] 结构化结果、合同/输入/Skill 哈希、确定性校验和轻量语义复核

### Phase 3: 调度、恢复与限流
- [x] 服务端拥有 coordinator，页面关闭不终止任务
- [x] 默认串行，用户开关控制 2-4 并发
- [x] 429 全局冷却、降并发到 1、指数退避和渐进恢复
- [x] 暂停（收尾/立即）、恢复、取消、重试、人工放行
- [x] 应用重启按项目懒恢复，避免冷启动扫描所有队列

### Phase 4: 自动队列决策
- [x] 执行端注册 `create_work_queue`
- [x] 自动冻结用户主目标、全部要求和引用 Skill
- [x] 监督端区分“阶段”和“记录”，不能抽样后宣布整批完成

### Phase 5: API 与界面
- [x] 队列创建、列表、分页详情和全部控制 API
- [x] 项目页创建表单、进度、配置/实际并发、冷却提示、条目处理
- [x] SSE 只广播摘要；完整明细按需分页，避免 O(n²) 页面流量

### Phase 6: 自动化验证
- [x] 500 Item 事件重放、领取隔离、租约恢复
- [x] 40 Item 受控并发、自动重试、立即暂停、waive 收口
- [x] Queue Worker 合同/Skill/结构化结果验证
- [x] Queue API 懒恢复、创建、分页、并发切换和取消
- [x] 真实浏览器创建与展开队列

### Phase 7: 回归交付
- [x] TypeScript 类型检查
- [x] 统一 `npm test`，覆盖全部既有和新增回归
- [x] 空会话复用、历史命名、Esc、Shift+Enter、文件拖入和上下文合同仍通过
- [x] 废弃固定“监督重做 4 轮后停手”；默认持续推进，仅保留显式预算开关

## Decisions

| Decision | Rationale |
|---|---|
| 一条记录 = 一个 Item = 一个新 session | 从结构上阻断记忆串线 |
| QueueContract 不可变并带哈希 | 长时间运行、压缩和重试后仍遵守原目标/Skill |
| 并发由用户显式开启 | 控制费用、429 和外部写冲突风险 |
| 服务端协调器 + 租约 | 页面刷新、应用中断后可恢复 |
| 确定性校验先于语义监督 | 少一次不必要模型调用，仍保留复杂判断 |
| SSE 摘要 + 明细分页 | 几百条运行时不拖慢历史/项目页刷新 |

## Verification
- `npm run typecheck`
- `npm test`
- `npm run test:queue`
- Queue API 集成冒烟
- Playwright/Chrome 项目页真实交互
