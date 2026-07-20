# goal-mode-pi

把 goal-Mode (Wiggum) 的「分屏抓屏 + 键盘注入」重写成 **执行端原生 + 监督端旁挂插件**：
你照常用**真实交互式 pi**（左窗格，原生 TUI 100% 不变），监督 agent 像插件一样在右边**只读旁观**——
读执行端的 session、自己跑 git/测试核查事实，给**建议**（不替你操作）。

## 架构（GUI = 推荐形态）

```
   ┌────────────── Node 服务 (src/server.ts) ──────────────┐
   │                                                       │
   │  左窗格(xterm) ──WS /pty── node-pty → 真实 pi (原生TUI)│  ← 你直接操作
   │                              │ 写 session jsonl        │
   │                              ▼                         │
   │  右窗格(面板) ──SSE /events── Supervisor(真 pi agent)  │
   │                      ▲        └ SessionWatch 只读 tail │
   │                      └ run_tests/git_diff/mark_complete│
   │                        inject_directive=面板里给建议   │
   └───────────────────────────────────────────────────────┘
```

监督端**不抓屏、不驱动执行端**：靠 tail 执行端 session jsonl 感知"一轮结束"，再用真工具核查事实。
`mark_complete` 内部强制 `state.lastTestPassed`，模型无法靠"说做完了"绕过 —— 事实门写进工具语义。
目标随你的对话进化（最新 user 消息即当前目标）。

## 文件

GUI 形态（推荐，option C）：
- `src/server.ts` — Node 服务：WS `/pty` 接真实 pi 终端，SSE `/events` 推监督面板，serve xterm 资源
- `src/pty-exec.ts` — node-pty 跑真实交互式 pi（含 spawn-helper 权限自愈 + pi 绝对路径解析）
- `src/session-watch.ts` — 只读 tail 执行端 session jsonl，发 `user-task` / `turn-end`
- `src/supervisor.ts` — 监督端（真 pi agent），按 turn-end 核查，建议走面板，目标随对话进化
- `src/supervisor-extension.ts` — 监督工具：git_diff / run_tests / set_progress / log_finding / mark_complete / inject_directive(建议)
- `src/state.ts` — 世界模型，落盘 **`<workdir>/.goal-mode-pi/state.json`**（刻意不碰 `~/.pi/goal-mode`）
- `src/supervisor-memory.ts` — 两层持久记忆：项目记忆 `<workdir>/.goal-mode-pi/supervisor-memory.md` + 跨项目用户记忆 `~/.goal-mode-pi/user-memory.md`
- `src/local-env.ts` — 还原登录 shell 的 PATH + 定位本地 pi（解决 Finder 启动 .app 的精简 PATH）
- `renderer/` — 左 xterm 终端 + 右监督面板（黑白灰极简）
- `electron/main.cjs` — Mac 应用外壳：用 **Electron 自带 Node** 跑本地服务（零系统 node 依赖），只**链接本地安装的 pi**

> 应用 = 链接本地 pi：不打包 pi，直接用你机器上 `command -v pi` 的那个。谁装了 pi，`npm run app` 就能用。
> 已验证：Electron-as-node 起服务(200)、精简 PATH 下仍定位到 `/opt/homebrew/bin/pi`、`electron electron/main.cjs` 窗口加载成功。

CLI 形态（早期，executor 由 agent 自动驱动，非用户原生交互）：
- `src/orchestrator.ts` + `src/rpc-process.ts` + `src/main.ts` —— `pi --mode rpc` 驱动版，保留作无人值守跑批

外壳：
- `src/main.ts` — 薄 CLI，把 UIEvent 打到终端
- `src/server.ts` — 零依赖 SSE 服务，serve 渲染页 + 流式推 UIEvent；`DEMO=1` 回放假事件
- `renderer/index.html` + `renderer/app.js` — 双窗格可视化（左执行/右监督，进度条 + 测试事实门徽章 + findings）
- `electron/main.cjs` — Mac .app 外壳：原生窗口包住本地服务
- `src/smoke.ts` — 只验证 RPC 接缝的冒烟脚本

## 三种用法

```bash
npm install --ignore-scripts

# 1) Mac 应用（Electron 原生窗口，最直观）
npm run app

# 2) 浏览器 UI（同一套渲染页，本地服务）
npm run ui          # 然后开 http://localhost:5780
npm run ui:demo     # 回放演示，验证 UI 不烧 token

# 3) 纯命令行
PI_PROVIDER=anthropic WORKDIR=/path/to/project TEST_CMD="pytest -q" \
  node --experimental-strip-types src/main.ts "把 X 做到全部测试通过"
```

UI 里填目标 / 工作目录 / 测试命令，点「启动」即可；左窗格看执行 agent 干活，右窗格看监督 agent 调
`git_diff`/`run_tests`（绿色=拿事实）和 `inject_directive`/`mark_complete`（琥珀=行动），顶部测试事实门徽章。

## 运行（✅ 已端到端跑通）

```bash
cd goal-mode-pi
npm install --ignore-scripts
# 需 pi 已鉴权（pi /login 或 ANTHROPIC_API_KEY 等）；默认 provider 是 google，按需指定
PI_PROVIDER=anthropic \
WORKDIR=/path/to/target-project TEST_CMD="pytest -q" \
  node --experimental-strip-types src/main.ts "把 X 功能做到全部测试通过"

# 只有明确需要轮数预算时才加；默认不按轮数中止
MAX_CYCLES=8 PI_PROVIDER=anthropic WORKDIR=/path/to/target-project \
  node --experimental-strip-types src/main.ts "把 X 功能做到全部测试通过"

# 只测 RPC 接缝（不跑监督 loop、不改文件）：
PI_PROVIDER=anthropic node --experimental-strip-types src/smoke.ts
```

## 已验证（2026-06-28 实跑）

- **RPC 接缝**：`smoke.ts` 实测 `get_state` / `prompt` / `get_last_assistant_text` 往返成功，
  收到真实事件流 `agent_start/turn_start/message_update(text_delta)/turn_end/agent_end`。
  `get_last_assistant_text` 返回 `{"text":"二"}` —— 结构化「提取执行结果」成立，无抓屏。
- **完整双 agent loop**：在 throwaway git 仓库给目标"创建 hello.txt=hello world"，
  executor 建文件 → supervisor `git_diff` 看到 + `run_tests` PASS → `mark_complete` 事实门通过
  → `completed:true` 自动停。state：`progress:100, lastTestPassed:true`。
- `tsc --noEmit` 对 pi 0.80.2 真实类型 0 错误。

## 真实复盘踩到的坑（已修）

1. **`git diff` 不显示未跟踪新文件** → 首跑监督者误判"无改动"。已改用 `git status --porcelain`。
2. **state 文件碰撞**：最初写 `~/.pi/goal-mode/state.json`，与用户已有 goal-mode 系统同文件，
   污染了原文件。已改为 workdir 本地路径，并外科式还原了原文件。
3. **旧版 executor 会冒 `extension_ui_request`**（headless 下会卡）→ 当前 RPC 路径保留完整 extension/Skill，交互请求由结构化事件层处理；不再用 `--no-extensions` 牺牲能力。
4. **`tools` 白名单会连自定义工具一起禁** → 监督端改用 `excludeTools: ["edit","write"]`。

## 长会话治理

- pi 原生 auto-compaction 保持开启；goal-mode 的执行端与监督端在上下文约 65% 时提前压缩，避免接近窗口上限才处理。
- 压缩摘要强制保留最新目标、用户纠正、Minimum Viable Model/单点契约、关键决策、文件改动、测试证据与唯一下一步；重复 skill 正文、工具长输出和过期草稿不保留。
- 原始 session JSONL 不删除。历史详情为流畅性只读取末尾 4 MB、最多展示最近 100 条；会话标题进程内缓存，避免侧栏刷新反复解析超大文件。
- 状态栏显示上下文百分比及“压缩中/已压缩”。阈值可用 `GOAL_MODE_COMPACT_PERCENT`、`GOAL_MODE_SUPERVISOR_COMPACT_PERCENT` 调整。

## 打包成可双击 .app

```bash
npm run dist        # → dist/mac-arm64/goal-mode-pi.app（约 400M，pi SDK 依赖大）
npm run dist:dmg    # 可选：打成 .dmg
```

打包关键配置（package.json `build`，缺一不可）：
- **`asar: false`** —— 服务是子进程跑 `src/server.ts`(ELECTRON_RUN_AS_NODE)，读不了 asar 内文件，必须平铺。
- **`npmRebuild: false`** —— node-pty 由该 node 子进程加载（Node ABI，非 Electron），保留 N-API 预编译别重编。
- `mac.identity: null` —— 不签名（首次打开需右键→打开过 Gatekeeper）。

已验证（实跑打包产物）：`.app` 启动 → 服务用包内 Electron-as-node 起(200) → xterm 资源 200 → `/defaults` 返回 home；
包内 node-pty 在 Electron Node v24 下加载成功并 spawn 真实 pi(24KB ANSI)。链接本地 pi 靠 `local-env` 还原 PATH。

## 自驱动循环（loop engineering）

把"人在旁边逐条喂任务"进化成自驱动循环——五个动作齐备：

```
发现   ① 分诊 agent 读项目信号(失败测试/tsc/TODO/git status)自己挖出目标，写进 backlog
       ② 也读 backlog 里你手写的目标（两个来源合一个队列）
交接   起一个无人值守的真实 pi 去做
验证   复用监督(独立怀疑评估器)：核查 + 自动回灌，持续到达标或真实阻塞
持久化 backlog 勾 [x]/[⚠] + loop-log.md 累积时间戳记忆
调度   可选 INTERVAL_MS 定时自醒
```

```bash
# 首次跑会生成 backlog 模板；填好目标(每行 - [ ] xxx)后再跑
WORKDIR=/path/to/project PI_PROVIDER=anthropic MAX_GOALS=3 npm run loop
INTERVAL_MS=1800000 ... npm run loop   # 每 30 分钟自醒一次
```

人工门与可选预算：loop **从不自动 git commit**；默认不再因固定重做轮数或固定时长停手，只有目标达成、用户取消或真实阻塞才结束。无人值守场景仍可用 `MAX_GOALS` 控制一轮范围，也可显式设置 `GOAL_TIMEOUT_MS`、`GOAL_MODE_MAX_REDOS`（GUI/live）或 `MAX_CYCLES`（旧 CLI）；不设置或设为 `0` 表示无限。显式超时只会把工作暂停并保留在队列中，不会误标为失败或阻塞。
已端到端验证：2 目标 backlog → 自动发现执行 → 评估器 git_diff+读文件取证 → 勾掉+写 loop-log → 没自动提交。

## 仍可改进

- 事件桥接现按 `agent_end` 触发一次观测；tool_call 级别的实时 steer（打断纠正）还没接。
- 监督端 model 走 pi settings 默认；多 provider/模型策略未做。
- 没有持久 session（用 `SessionManager.inMemory`），跨重启续跑未接。
- `.app` 未签名/未公证；分发给别人需 `xattr -dr com.apple.quarantine` 或右键打开。应用图标用的是 Electron 默认。
