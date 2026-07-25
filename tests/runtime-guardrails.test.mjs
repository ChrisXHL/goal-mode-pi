import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSupervisorMemory, sessionMemoryFile } from "../src/supervisor-memory.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const loop = readFileSync(join(root, "src/loop.ts"), "utf8");
const server = readFileSync(join(root, "src/server.ts"), "utf8");
const builder = readFileSync(join(root, "src/queue-builder.ts"), "utf8");
const queueCoordinator = readFileSync(join(root, "src/queue-coordinator.ts"), "utf8");
const sessionLauncher = readFileSync(join(root, "src/session-launcher.ts"), "utf8");
const thinkingChain = readFileSync(join(root, "src/thinking-chain-extension.ts"), "utf8");
const orchestrator = readFileSync(join(root, "src/orchestrator.ts"), "utf8");
const interruptedHandoff = readFileSync(join(root, "src/interrupted-run-handoff.ts"), "utf8");

assert.match(loop, /GOAL_TIMEOUT_MS \?\? 0/, "loop 默认不能有隐藏的五分钟截止时间");
assert.match(server, /GOAL_TIMEOUT_MS \?\? 0/, "GUI loop 默认不能有隐藏截止时间");
assert.match(loop, /finish\("paused"\)/, "显式超时或用户停止必须保留为暂停");
assert.match(loop, /if \(status !== "paused"\) markBacklog/, "暂停不能把 backlog 标成阻塞或完成");
assert.ok(loop.indexOf('watch.start();') < loop.indexOf('void startSupervisorWithRetry('),
  "loop 必须先监听首条用户任务，再异步初始化带重试的监督端");
assert.match(queueCoordinator, /private readonly launcher: SessionLauncher/, "队列必须只依赖可注入的普通会话启动接口");
assert.doesNotMatch(queueCoordinator, /QueueWorker|QueueReviewer|ProviderLimiter|itemTimeoutMs/, "队列不能再拥有第二套运行时");
assert.match(sessionLauncher, /\/pty\?\$\{query\.toString\(\)\}/, "生产适配器必须走普通会话协议");
assert.match(builder, /QueueStore\.create\(cwd, messages/, "Agent builder 必须在队列外准备完整首条消息");
assert.doesNotMatch(thinkingChain, /^import .*queue-builder/m, "普通会话扩展不能静态依赖可选 Queue 模块");
assert.match(thinkingChain, /await import\("\.\/queue-builder\.ts"\)/, "只有调用建队列工具时才加载 Queue 插件");
assert.match(server, /run-token-cwd-conflict/, "同一 runToken 不能跨项目接管会话");
assert.match(server, /run-token-session-conflict/, "同一 runToken 不能把一个会话的在途状态注入另一个会话");
assert.match(server, /const handoffOwner = activeSessionOwner/, "打开后台普通会话时必须继承原 owner 的在途状态");
assert.match(server, /initialTurnInFlight = handoffOwner\?\.isTurnInFlight/, "跨 runToken 接管不能把运行中任务误当空闲");
assert.match(server, /!existingSessionClaim\.takeoverReady/, "ACK 输入尚未真正进入 PTY 时不能跨 runToken 抢走 session");
assert.match(server, /pendingRunInputs\.pendingInputs\(existingSessionClaim\.runToken, existingSessionClaim\.connectionId\)\.length > 0/, "跨 runToken 接管必须实时复核旧 owner 没有待交付帧");
assert.match(server, /connectionClaim\.takeoverReady = false;[\s\S]*?drainReliableInputs\(\)/, "ready owner 收到新可靠帧时必须先关闭接管窗口");
assert.match(server, /connectionClaim\.takeoverReady = pendingRunInputs\.pendingInputs\(runToken, connectionId\)\.length === 0/, "仍有未交付可靠帧时不能允许会话接管");
assert.match(server, /pendingRunInputs\.bindSession\(runToken, cwd, connectionId, intendedSessionId\)/, "换 token 打开同 session 时必须转移旧 owner 未 ACK 的可靠帧");
assert.match(server, /invalid-run-token/, "无有效 runToken 的连接不能绕过单会话写者保护");
assert.match(server, /SAFE_SESSION_ID\.test\(qsess\)/, "sessionId 必须阻断点路径穿越");
assert.match(interruptedHandoff, /ttlMs \?\? 5 \* 60_000/, "断线状态 TTL 必须覆盖前端完整重连退避窗口");
assert.doesNotMatch(orchestrator, /"--no-extensions"/, "旧 CLI 也不能关闭 Skill 和 extension");
assert.doesNotMatch(orchestrator, /excludeTools:\s*\["edit",\s*"write"\]/,
  "监督端是完整代理人，旧 CLI 也不能按角色禁用 edit/write");

const work = mkdtempSync(join(tmpdir(), "gm-memory-full-"));
const memoryPath = sessionMemoryFile(work, "thread-a");
mkdirSync(dirname(memoryPath), { recursive: true });
const first = "FIRST_REQUIREMENT_必须始终保留";
const last = "LAST_REQUIREMENT_必须始终保留";
writeFileSync(memoryPath, `${first}\n${"中间记忆".repeat(3000)}\n${last}\n`);
const oldBudget = process.env.GOAL_MODE_MEMORY_MAX_CHARS;
delete process.env.GOAL_MODE_MEMORY_MAX_CHARS;
const loaded = loadSupervisorMemory(work, "thread-a");
if (oldBudget == null) delete process.env.GOAL_MODE_MEMORY_MAX_CHARS;
else process.env.GOAL_MODE_MEMORY_MAX_CHARS = oldBudget;
assert.match(loaded, new RegExp(first));
assert.match(loaded, new RegExp(last));
assert.equal(loaded.includes("因你显式配置"), false, "默认不能静默截断长期记忆");
rmSync(work, { recursive: true, force: true });

console.log("✅ 运行护栏：默认不限时、暂停可恢复、CLI 能力完整且长期记忆默认全量加载");
