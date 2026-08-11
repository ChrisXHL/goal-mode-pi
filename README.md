# goal-mode-pi

**Independent supervision and evidence gates for long-running coding-agent work.**

[![CI](https://github.com/ChrisXHL/goal-mode-pi/actions/workflows/ci.yml/badge.svg)](https://github.com/ChrisXHL/goal-mode-pi/actions/workflows/ci.yml)
[![CodeQL](https://github.com/ChrisXHL/goal-mode-pi/actions/workflows/codeql.yml/badge.svg)](https://github.com/ChrisXHL/goal-mode-pi/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![GitHub release](https://img.shields.io/github/v/release/ChrisXHL/goal-mode-pi)](https://github.com/ChrisXHL/goal-mode-pi/releases)

[English](README.md) · [简体中文](README.zh-CN.md)

> Public alpha. The project is usable today, but its interfaces and packaging may still change before 1.0.

## Why this exists

Coding agents are good at producing changes, but long-running work introduces a different problem: how do you know that the latest goal is still in scope, the evidence is real, and a task is actually complete?

`goal-mode-pi` pairs an interactive coding agent with an independent supervisor. The executor keeps its native terminal experience. The supervisor observes structured session events, checks the working tree and test results with its own tools, and blocks completion when the required evidence is missing.

The result is a local, reviewable workflow for reducing false completion, context drift, and fragile queue recovery.

## What it does

- Keeps the executor's native interactive `pi` terminal instead of driving it through screenshots or synthetic keystrokes.
- Runs an independent supervisor that reads structured session events and validates work with Git and test evidence.
- Makes completion depend on explicit gates such as a passing test command, rather than on an agent's claim.
- Preserves evolving goals, long-session context, resumable queues, and interrupted-run handoffs.
- Keeps local state and operation history inspectable by the user.
- Supports a browser UI, a macOS Electron shell, and a headless CLI workflow.

## Architecture

```text
┌──────────────────────── Local Node service ────────────────────────┐
│                                                                    │
│  xterm UI ── WebSocket/PTY ──► native pi executor                  │
│                                      │ structured session events   │
│                                      ▼                             │
│  review panel ◄── SSE ── independent supervisor                    │
│                           ├─ inspect Git changes                    │
│                           ├─ run the declared test command          │
│                           ├─ record findings and progress           │
│                           └─ allow or block completion              │
└────────────────────────────────────────────────────────────────────┘
```

The supervisor does not replace the executor and does not treat model output as proof. The user remains in control of the terminal, repository, and final commit.

## Quick start

### Requirements

- Node.js 22.19 or newer
- macOS for the current Electron packaging path; the browser and CLI paths use Node.js
- A compatible, authenticated `pi` CLI available in `PATH`

### Install and verify

```bash
git clone https://github.com/ChrisXHL/goal-mode-pi.git
cd goal-mode-pi
npm ci --ignore-scripts
npm rebuild node-pty
npm run typecheck
npm test
```

### Try the UI without an agent call

```bash
npm run ui:demo
# Open http://localhost:5780
```

### Run the interactive UI

```bash
npm run ui
# Open http://localhost:5780
```

Choose a working directory and test command in the UI, then start a run. The left pane is the native executor terminal; the right pane shows supervision evidence, findings, and completion state.

### Run headlessly

```bash
PI_PROVIDER=anthropic \
WORKDIR=/path/to/project \
TEST_CMD="npm test" \
node --experimental-strip-types src/main.ts \
  "Implement the requested change and make every test pass"
```

Provider authentication is handled by the compatible local `pi` installation. Do not commit API keys or local session data.

## Evidence and reliability model

The main completion path is deliberately evidence-bound:

1. The executor works in the selected project.
2. The supervisor receives structured end-of-turn events.
3. The supervisor independently inspects Git status and diff.
4. The supervisor runs the user-declared test command.
5. Completion is accepted only when the configured gates pass.

The repository currently contains 53 test entry files covering queue recovery, concurrent runs, session handoff, context coordination, task contracts, test gates, cancellation, transcript recovery, and related reliability behavior.

## Security boundaries

`goal-mode-pi` can launch a local agent process, read a selected workspace, and execute a user-declared test command. Treat those capabilities as privileged local development access.

- Review the working directory and test command before starting a run.
- Use trusted projects and dependencies.
- Keep `.goal-mode-pi/`, local sessions, credentials, and build outputs out of commits.
- The app does not automatically commit or push repository changes.
- The current macOS app is unsigned and not notarized.

Please report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Development

```bash
npm ci --ignore-scripts
npm rebuild node-pty
npm run typecheck
npm test
```

Useful commands:

| Command | Purpose |
|---|---|
| `npm run ui:demo` | Run the browser UI with synthetic events and no model usage |
| `npm run ui` | Run the interactive browser UI |
| `npm run app` | Open the Electron shell |
| `npm run loop` | Run the autonomous backlog loop |
| `npm run eval` | Run the evaluation fixtures |
| `npm run dist` | Build an unsigned macOS app directory |

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## Project status and roadmap

The v0.1 line focuses on reliability primitives and a maintainable public baseline. Near-term work includes:

- signed and notarized macOS distribution;
- clearer provider compatibility and setup diagnostics;
- finer-grained real-time supervision during tool calls;
- more external integration examples and contributor-reported workflows;
- continued hardening of terminal, path, session, and dependency boundaries.

Issues and pull requests are welcome. If you are using the project, opening a short usage report or reproducible issue is especially valuable.

## License

MIT © goal-mode-pi contributors.
