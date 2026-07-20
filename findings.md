# Findings & Decisions

## Requirements
- 大型任务要先拆成可量化、可逐条验收的队列项。
- 每个队列项相当于一个独立 prompt，只接收当前条目的数据和固定任务合同，避免上一条内容污染下一条。
- 默认串行处理；用户可通过开关决定是否启动子会话并行，并可控制并发量。
- 监督端也应按同一套渐进式量化模型工作，逐条验收、失败重试、通过后推进。
- 长时间运行时必须持续保留原始目标、流程约束、引用的 Skill 和验收标准。
- 运行过程要能暂停、恢复、取消；应用重启或会话异常后能从未完成项继续。
- 避免 429、compaction 失败、空会话复用和历史记录串线影响队列运行。
- 适用于“几百条记录，每条几百字段”的数据接口验证任务。

## Research Findings
- 项目已有 `progressive-plan.ts`、`goal-ledger.ts`、`task-contract.ts`、`session-watch.ts` 和 `supervisor.ts`，可以作为控制面基础。
- `server.ts` 已维护 `activeRuns`，并按 session 隔离监督端状态；`renderer/app.js` 已能在多个 iframe 中打开不同会话。
- `loop.ts` 存在一个基于 `BACKLOG.md` 的简单串行目标队列，但它的状态只有 `pending/done/blocked`，还不是面向单条数据、可并发和可恢复的生产队列。
- 当前 live 历史以 session 为唯一键，并已有空会话复用逻辑；未来工作子会话必须加显式类型，避免进入用户历史或被当作可复用空会话。
- 当前目录不是 Git 仓库，本轮保持只读核对业务文件，避免覆盖无法追踪的用户改动。
- `progressive-plan.ts` 强制大任务拆成 2-8 项，适合“阶段树”，但不适合几百条同构记录；队列必须是独立层，不能硬塞进现有 plan。
- `goal-ledger.ts` 只允许 2-12 个完成门，适合保存全局流程要求；队列完成度应作为账本中一个可复算证据，而不是每条记录各建一个账本项。
- `task-contract.ts` 已按 session 保存主目标、最近要求、24 条用户约束和 12 个 Skill；队列创建时应冻结一个合同版本/哈希，每个工作项派发时重新注入，不能只依赖子会话历史。
- 现有 `loop.ts` 每个 goal 创建一个 Pi 与 Supervisor，顺序执行并以超时结束；可借用其“派发—旁观—监督—回灌”链路，但 `BACKLOG.md` 行号写回、简单状态和无 session scope 的做法不能直接扩展到并发。
- `server.ts` 的 live 会话已经按 `runToken -> sessionId` 隔离 UI 事件，`SessionWatch` 能监听用户输入、正常结束和 aborted；这些接口可下沉为通用 `WorkerRun` 生命周期。
- WebSocket 关闭会停止 watcher、Supervisor 并 kill PTY；队列执行不能依赖浏览器 WebSocket 存活，必须由服务端协调器拥有 worker，UI 只订阅状态，否则关页面就会把批处理杀掉。
- 当前唯一 `activeLoop` 是进程级单例，新队列必须改成按 `queueId` 管理的运行表，至少允许不同项目/队列互不覆盖。
- 当前 `writeFileSync` 直接覆盖 JSON/Markdown，没有临时文件 + rename；队列核心状态需要原子快照和追加事件日志，防止进程中断时文件半写。
- 现有 Esc 路径能同时取消 PTY 和监督请求；队列 UI 应把“取消当前项”和“暂停整个队列”拆成两个明确动作，不能把暂停误记为失败。
- 当前依赖没有 SQLite；几百条规模不需要引入原生数据库。由主进程单写，配合内存串行 mutation、原子 JSON 快照和 JSONL 事件日志即可满足规模与打包稳定性。
- 现有 UI 已有简单队列条和进度条，但只显示 backlog 的三态；需要升级成队列汇总 + 虚拟化/分页项表，不能把几百条 pill 全渲染出来。
- `package.json` 已有并发隔离、会话复用、取消、目标账本、计划和任务合同测试；新队列应延续“模块级状态机测试 + 源码交互冒烟 + 少量集成测试”的风格。
- 项目已有 `rpc-process.ts`，Pi RPC 协议确认支持 `prompt`、`steer`、`abort`、`get_state`、`get_last_assistant_text` 等命令；它比后台 PTY 更适合 Queue Worker。
- 旧 `Orchestrator` 启动 RPC 时传了 `--no-extensions`；新 worker 不能照搬，否则会丢失用户关心的 Skill、workflow 和 computer use 能力。
- `thinking-chain-extension.ts` 已把任务合同和 Skill 保持写入执行端 session scope；Queue Worker 仍应把冻结合同直接放入 append system prompt，并给每个 Item 独立 session scope。
- 当前父监督的完成门很重，包含全局账本、单点契约、认知审计和文件检查；它应保留在整批任务层，条目层新增轻量 reviewer，避免每条重复全局审计。

## Technical Decisions
| Decision | Rationale |
|----------|-----------|
| 采用“父队列协调器 + 短生命周期工作会话” | 父级保存全局真相，工作会话只处理一项，最大限度避免记忆串线 |
| 先确定性校验，再由监督端做语义验收 | 减少不必要模型调用，同时保留复杂判断能力 |
| 队列状态由主进程单写 | 避免多个子会话直接争写状态，降低锁和损坏风险 |
| 使用不可变任务合同快照 | 每次派发都重新注入目标、Skill、字段规则和完成标准，抵抗长上下文遗忘 |
| worker 由服务端拥有，UI 只控制/订阅 | 页面刷新或 iframe 关闭不应终止长任务 |
| 不新增 SQLite/native 依赖 | 当前规模可用单写者文件存储；避免 Electron 打包和 ABI 风险 |
| 后台 worker 使用 RPC 而非 PTY | RPC 有结构化完成/错误/取消协议，不需要通过终端静默或启动延迟猜状态 |
| 每个 Item 使用新 session | 阻断不同记录、不同 Skill 和压缩摘要之间的上下文污染 |

## Issues Encountered
| Issue | Resolution |
|-------|------------|
| 尚未发现 | - |
| `git status` 返回“not a git repository” | 不使用 Git 差异作为依据，仅创建规划文档并只读分析源码 |
| `needs_attention` 中最后一个 blocked Item waive 后不结束 | 放宽合法收口状态并让 `finalizeIfIdle` 在人工处理状态重新聚合 |
| 启动时扫描全部项目队列会抵消冷启动优化 | 改为首次进入项目/操作队列时按 queueId 懒恢复 |
| 每个 Item 变化广播完整队列快照形成 O(n²) 流量 | SSE 只推摘要，明细通过分页 API 读取；worker 文本不广播 |
| Queue worker 也加载思维扩展，可能再次拆队列 | 用 `GOAL_MODE_QUEUE_WORKER=1` 禁止递归工具，并跳过整批任务门，只保留当前 Item 单点模型 |

## Resources
- `src/server.ts`
- `src/pty-exec.ts`
- `src/session-watch.ts`
- `src/supervisor.ts`
- `src/supervisor-extension.ts`
- `src/progressive-plan.ts`
- `src/goal-ledger.ts`
- `src/task-contract.ts`
- `renderer/app.js`

## Visual/Browser Findings
- 用户描述的核心交互是：一条记录进入一个独立执行输入；可选开启多个子会话并行消费队列。
