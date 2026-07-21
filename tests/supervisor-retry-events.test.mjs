import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_AGENT_RETRIES } from "../src/retry-policy.ts";
import { Supervisor } from "../src/supervisor.ts";

const work = mkdtempSync(join(tmpdir(), "gm-supervisor-retry-events-"));
const supervisor = new Supervisor({ workdir: work, testCmd: "" });
const events = [];
let contextReads = 0;
supervisor.on("ui", (event) => events.push(event));
supervisor.agent = {
	isStreaming: false,
	getContextUsage: () => {
		contextReads++;
		return undefined;
	},
	sessionManager: { getBranch: () => [] },
	dispose: () => {},
};

// message_end/error 只是一次尝试；agent_end 明确 willRetry 时不能误报或抢先压缩。
supervisor.onAgentEvent({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "WebSocket error" } });
assert.equal(events.some((event) => event.kind === "log" && /没跑成|用尽/.test(event.text)), false);
supervisor.onAgentEvent({ type: "agent_end", willRetry: true });
assert.equal(contextReads, 0);

supervisor.onAgentEvent({ type: "auto_retry_start", attempt: 1, maxAttempts: MAX_AGENT_RETRIES, delayMs: 2_000, errorMessage: "WebSocket error" });
assert.equal(events.filter((event) => event.kind === "log" && /第 1\/20 次重试/.test(event.text)).length, 1);

// 最后一次 agent_end 发生在 auto_retry_end 前；只由 auto_retry_end 报一次最终失败。
supervisor.onAgentEvent({ type: "agent_end", willRetry: false });
assert.equal(events.filter((event) => event.kind === "log" && /自动重试已用尽/.test(event.text)).length, 0);
supervisor.onAgentEvent({ type: "auto_retry_end", success: false, attempt: MAX_AGENT_RETRIES, finalError: "WebSocket error" });
assert.equal(events.filter((event) => event.kind === "log" && /自动重试已用尽/.test(event.text)).length, 1);

// 不可重试的首次错误没有 auto_retry_end，应在 agent_end 报一次。
supervisor.onAgentEvent({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "401 unauthorized" } });
supervisor.onAgentEvent({ type: "agent_end", willRetry: false });
assert.equal(events.filter((event) => event.kind === "log" && /401 unauthorized/.test(event.text)).length, 1);

// 用户主动取消 retry sleep 是控制流，不得伪装成重试耗尽。
const exhaustedBeforeCancel = events.filter((event) => event.kind === "log" && /自动重试已用尽/.test(event.text)).length;
supervisor.onAgentEvent({ type: "auto_retry_start", attempt: 1, maxAttempts: MAX_AGENT_RETRIES, delayMs: 2_000, errorMessage: "503 service unavailable" });
supervisor.onAgentEvent({ type: "auto_retry_end", success: false, attempt: 1, finalError: "Retry cancelled" });
assert.equal(events.filter((event) => event.kind === "log" && /自动重试已用尽/.test(event.text)).length, exhaustedBeforeCancel);

// 新输入、明确取消和 stop 都必须同时打断模型、压缩和分支摘要。
{
  const lifecycleWork = mkdtempSync(join(tmpdir(), "gm-supervisor-retry-lifecycle-"));
  const lifecycle = new Supervisor({ workdir: lifecycleWork, testCmd: "" });
  const aborts = { agent: 0, compaction: 0, branch: 0, disposed: 0 };
  lifecycle.agent = {
    abort: async () => { aborts.agent++; },
    abortCompaction: () => { aborts.compaction++; },
    abortBranchSummary: () => { aborts.branch++; },
    prompt: async () => {},
    dispose: () => { aborts.disposed++; },
  };
  lifecycle.onUserTask("实现新的网络恢复验收");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual({ agent: aborts.agent, compaction: aborts.compaction, branch: aborts.branch }, { agent: 1, compaction: 1, branch: 1 });
  lifecycle.cancelCurrent("测试取消");
  assert.deepEqual({ agent: aborts.agent, compaction: aborts.compaction, branch: aborts.branch }, { agent: 2, compaction: 2, branch: 2 });
  await lifecycle.stopAndWait();
  assert.deepEqual({ agent: aborts.agent, compaction: aborts.compaction, branch: aborts.branch }, { agent: 3, compaction: 3, branch: 3 });
  assert.equal(aborts.disposed, 1);
  rmSync(lifecycleWork, { recursive: true, force: true });
}

// AgentSession 在最终 error 时会 resolve prompt；失败前产生的 partial directive/mark_complete 不得收口。
{
  const closureWork = mkdtempSync(join(tmpdir(), "gm-supervisor-retry-closure-"));
  const closure = new Supervisor({ workdir: closureWork, testCmd: "" });
  const closureEvents = [];
  closure.on("ui", (event) => closureEvents.push(event));
  closure.primeGoal("验收网络恢复实现");
  const findingsBefore = [...closure.state.findings];
  closure.agent = {
    prompt: async () => {
      closure.directives.push("这是失败请求留下的局部指令");
      closure.state.completed = true;
      closure.state.progress = 100;
      closure.state.findings.push("这是失败请求留下的局部完成证据");
      closure.lastPromptError = "503 service unavailable after retry exhaustion";
    },
  };
  await closure.performReview("执行端声称已完成", closure.runGeneration);
  assert.equal(closure.state.completed, false);
  assert.equal(closure.state.progress, 0);
  assert.deepEqual(closure.state.findings, findingsBefore);
  assert.deepEqual(closure.directives, []);
  assert.equal(closureEvents.some((event) => event.kind === "drive" || event.kind === "objective"), false);

  // 即使失败请求没有碰 completed，只写了局部进度/发现，也必须完整回滚。
  closure.agent.prompt = async () => {
    closure.state.progress = 73;
    closure.state.findings.push("未完成请求留下的局部发现");
    closure.lastPromptError = "socket closed after retry exhaustion";
  };
  await closure.performReview("第二次失败产出", closure.runGeneration);
  assert.equal(closure.state.completed, false);
  assert.equal(closure.state.progress, 0);
  assert.deepEqual(closure.state.findings, findingsBefore);
  rmSync(closureWork, { recursive: true, force: true });
}

// review() 的 Promise 必须代表“真正验收结束”，不能只代表放进内部队列。
{
  const queuedWork = mkdtempSync(join(tmpdir(), "gm-supervisor-review-ack-"));
  const queued = new Supervisor({ workdir: queuedWork, testCmd: "" });
  queued.primeGoal("等待监督真实完成");
  queued.noteExecutorTurnSettled();
  queued.drainingPending = true;
  let resolved = false;
  const review = queued.review("待验收产出").then(() => { resolved = true; });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(resolved, false, "内部 drain 忙碌时 review 不得提前确认完成");
  let prompts = 0;
  queued.agent = { prompt: async () => { prompts++; } };
  queued.drainingPending = false;
  await queued.drainPendingWork();
  await review;
  assert.equal(prompts, 1);
  assert.equal(resolved, true);
  rmSync(queuedWork, { recursive: true, force: true });
}

// 新 Supervisor 必须从持久化 state 恢复未完成任务的 active 状态，重连 review 不能空跑。
{
  const resumeWork = mkdtempSync(join(tmpdir(), "gm-supervisor-review-resume-"));
  const scopeId = "resume-session";
  const before = new Supervisor({ workdir: resumeWork, testCmd: "", scopeId });
  before.onUserTask("重连后继续验收");
  before.noteExecutorTurnSettled();
  const resumed = new Supervisor({ workdir: resumeWork, testCmd: "", scopeId });
  let prompts = 0;
  resumed.agent = { prompt: async () => { prompts++; } };
  await resumed.review("断线前已经完成的执行端产出");
  assert.equal(prompts, 1, "重连后的 pending review 必须真正进入监督模型");
  rmSync(resumeWork, { recursive: true, force: true });
}

rmSync(work, { recursive: true, force: true });
console.log("✅ 监督 retry 事件：中间失败不误报，取消摘要，最终失败不提前收口");
