# goal-mode-pi

**面向长时运行编码 Agent 的独立监督与事实验收层。**

[![CI](https://github.com/ChrisXHL/goal-mode-pi/actions/workflows/ci.yml/badge.svg)](https://github.com/ChrisXHL/goal-mode-pi/actions/workflows/ci.yml)
[![CodeQL](https://github.com/ChrisXHL/goal-mode-pi/actions/workflows/codeql.yml/badge.svg)](https://github.com/ChrisXHL/goal-mode-pi/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) · [简体中文](README.zh-CN.md)

> 当前为公开 Alpha：已经可以运行，但在 1.0 之前接口和打包方式仍可能变化。

## 为什么做它

编码 Agent 能快速产出代码，但长任务会暴露另一类问题：最新目标是否仍被遵守？测试是不是真的通过？“完成”是模型自己说的，还是有独立证据？中断或重启后，队列会不会重复执行？

`goal-mode-pi` 将真实交互式编码 Agent 与独立监督 Agent 配对。执行端保留原生终端体验；监督端读取结构化会话事件，使用自己的工具检查 Git 改动和测试结果，在证据不足时阻止任务被标记为完成。

## 核心能力

- 保留原生 `pi` 交互终端，不依赖截图识别或模拟键盘控制。
- 独立监督端检查 Git 状态、差异和用户声明的测试命令。
- 将测试通过等事实门写进完成语义，降低“口头完成”。
- 管理目标演进、长会话压缩、可恢复队列和中断交接。
- 本地状态与操作历史可检查，用户继续掌握终端、仓库和最终提交。
- 支持浏览器 UI、macOS Electron 外壳和无头 CLI。

## 架构

```text
┌──────────────────────── 本地 Node 服务 ────────────────────────┐
│                                                                │
│  xterm ── WebSocket/PTY ──► 原生 pi 执行端                     │
│                                  │ 结构化会话事件               │
│                                  ▼                             │
│  监督面板 ◄── SSE ── 独立监督 Agent                            │
│                       ├─ 检查 Git 改动                          │
│                       ├─ 运行指定测试                           │
│                       ├─ 记录发现与进度                         │
│                       └─ 允许或阻止完成                         │
└────────────────────────────────────────────────────────────────┘
```

## 快速开始

要求：Node.js 22.19 或更高版本；本机 `PATH` 中存在已鉴权、兼容的 `pi` CLI。当前 Electron 打包路径主要面向 macOS。

```bash
git clone https://github.com/ChrisXHL/goal-mode-pi.git
cd goal-mode-pi
npm ci --ignore-scripts
npm rebuild node-pty
npm run typecheck
npm test
```

先体验不消耗模型额度的演示界面：

```bash
npm run ui:demo
# 打开 http://localhost:5780
```

启动真实交互界面：

```bash
npm run ui
# 打开 http://localhost:5780
```

无头运行示例：

```bash
PI_PROVIDER=anthropic \
WORKDIR=/path/to/project \
TEST_CMD="npm test" \
node --experimental-strip-types src/main.ts \
  "完成目标，并让全部测试通过"
```

## 事实验收流程

1. 执行端在用户选择的项目里工作。
2. 监督端收到结构化的回合结束事件。
3. 监督端独立读取 Git 状态和差异。
4. 监督端运行用户声明的测试命令。
5. 只有配置的事实门通过，任务才允许完成。

仓库现有 53 个测试入口文件，覆盖队列恢复、并发运行、会话交接、上下文协调、任务契约、完成门、取消与历史恢复等可靠性行为。

## 安全边界

本项目可以启动本地 Agent 进程、读取指定工作目录，并执行用户声明的测试命令。因此应将它视为具有本地开发权限的工具：

- 启动前检查工作目录和测试命令；
- 只处理可信项目与依赖；
- 不要提交 `.goal-mode-pi/`、本地会话、凭据和构建产物；
- 应用不会自动替你提交或推送 Git 改动；
- 当前 macOS 应用尚未签名和公证。

安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 参与贡献

```bash
npm ci --ignore-scripts
npm rebuild node-pty
npm run typecheck
npm test
```

提交 Issue 或 PR 前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。使用者也欢迎提交简短的真实使用反馈或可复现问题。

## 许可证

MIT © goal-mode-pi contributors.
