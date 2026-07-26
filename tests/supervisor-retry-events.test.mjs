import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_AGENT_RETRIES } from "../src/retry-policy.ts";
import { isSupervisorContextBoundaryError, Supervisor } from "../src/supervisor.ts";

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

// length 后紧跟 context-window error 时必须保留边界信号，并进入恢复而不是报普通失败。
{
  const boundaryWork = mkdtempSync(join(tmpdir(), "gm-supervisor-context-boundary-"));
  const boundary = new Supervisor({ workdir: boundaryWork, testCmd: "" });
  const boundaryEvents = [];
  boundary.on("ui", (event) => boundaryEvents.push(event));
  boundary.agent = {
    isStreaming: false,
    getContextUsage: () => ({ tokens: 127_370, contextWindow: 128_000, percent: 99.5 }),
    sessionManager: { getBranch: () => [] },
    dispose: () => {},
  };
  boundary.onAgentEvent({ type: "message_end", message: { role: "assistant", stopReason: "length" } });
  boundary.onAgentEvent({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "error",
      errorMessage: "Codex error: Your input exceeds the context window of this model. Please adjust your input and try again.",
    },
  });
  assert.equal(boundary.promptOutputTruncated, true, "后续 error 不得覆盖已经观察到的 length 边界");
  assert.equal(isSupervisorContextBoundaryError(boundary.lastPromptError), true);
  boundary.onAgentEvent({ type: "agent_end", willRetry: false });
  assert.equal(boundaryEvents.some((event) => event.kind === "log" && /没跑成/.test(event.text)), false,
    "可恢复的上下文边界不得显示为普通监督失败");
  assert.equal(boundaryEvents.some((event) => event.kind === "log" && /自动压缩并恢复/.test(event.text)), true);
  rmSync(boundaryWork, { recursive: true, force: true });
}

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
// 同一持久化证据快照只允许生成一次兜底，连续网络故障不能把相同任务无限派给执行端。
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
  assert.equal(closureEvents.some((event) => event.kind === "objective"), false);
  const firstFallback = closureEvents.find((event) => event.kind === "drive");
  assert.ok(firstFallback, "监督网络最终失败也必须继续驱动，不能回 idle");
  assert.match(firstFallback.text, /503 service unavailable/);
  assert.match(firstFallback.text, /验收网络恢复实现/);
  assert.equal(closure.pendingDirectiveCommand().status, "queued");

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
  assert.equal(closureEvents.filter((event) => event.kind === "drive").length, 1,
    "连续监督故障且证据未变化时不得重复生成同一持久化推进命令");
  assert.equal(closureEvents.some((event) => event.kind === "log" && /停止重复派发相同任务/.test(event.text)), true);
  assert.equal(closure.pendingDirectiveCommand(), undefined,
    "第二次同证据失败必须清掉伪待执行状态，而不是继续显示执行中");
  rmSync(closureWork, { recursive: true, force: true });
}

// 上下文超限必须在监督端压缩后用短 prompt 恢复；不能把模型故障变成执行端返工。
{
  const recoveryWork = mkdtempSync(join(tmpdir(), "gm-supervisor-context-recovery-"));
  const recovery = new Supervisor({ workdir: recoveryWork, testCmd: "" });
  const recoveryEvents = [];
  recovery.on("ui", (event) => recoveryEvents.push(event));
  recovery.primeGoal("核验一项已经完成的数据库修正");
  let prompts = 0;
  let compactions = 0;
  recovery.agent = {
    model: { id: "gpt-5.3-codex-spark", contextWindow: 128_000, maxTokens: 128_000 },
    getContextUsage: () => ({ tokens: 1_000, contextWindow: 128_000, percent: 0.8 }),
    sessionManager: { getBranch: () => [] },
    prompt: async () => {
      prompts++;
      if (prompts === 1) {
        recovery.onAgentEvent({ type: "message_end", message: { role: "assistant", stopReason: "length" } });
        recovery.onAgentEvent({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "error",
            errorMessage: "Codex error: Your input exceeds the context window of this model.",
          },
        });
        return;
      }
      recovery.directives.push("只核对尚未闭环的数据库回读证据");
    },
  };
  recovery.compactSupervisorAfterTruncation = async () => {
    compactions++;
    return true;
  };
  await recovery.performReview("执行端提交了回读结果", recovery.runGeneration);
  assert.equal(prompts, 2, "压缩后必须使用短收口 prompt 恢复同一轮裁决");
  assert.equal(compactions, 1);
  const drive = recoveryEvents.find((event) => event.kind === "drive");
  assert.match(drive?.text ?? "", /只核对尚未闭环的数据库回读证据/);
  assert.equal(recoveryEvents.some((event) => event.kind === "log" && /依据持久化任务账本继续驱动/.test(event.text)), false,
    "上下文故障本身不得触发宿主兜底返工");
  rmSync(recoveryWork, { recursive: true, force: true });
}

// 自动压缩也失败时保留待核对结果，不派发任何可能重复产生副作用的执行命令。
{
  const failedWork = mkdtempSync(join(tmpdir(), "gm-supervisor-context-recovery-failed-"));
  const failed = new Supervisor({ workdir: failedWork, testCmd: "" });
  const failedEvents = [];
  failed.on("ui", (event) => failedEvents.push(event));
  failed.primeGoal("保留待核对的外部写入结果");
  failed.noteExecutorTurnSettled();
  failed.agent = {
    model: { id: "gpt-5.3-codex-spark", contextWindow: 128_000, maxTokens: 128_000 },
    getContextUsage: () => ({ tokens: 1_000, contextWindow: 128_000, percent: 0.8 }),
    sessionManager: { getBranch: () => [] },
    prompt: async () => {
      failed.onAgentEvent({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "Codex error: Your input exceeds the context window of this model.",
        },
      });
    },
  };
  failed.compactSupervisorAfterTruncation = async () => false;
  await failed.review("执行端可能已经完成写入，等待监督回读");
  assert.equal(failedEvents.some((event) => event.kind === "drive"), false,
    "监督上下文无法恢复时不得命令执行端重做");
  assert.equal(failed.pendingDirectiveCommand(), undefined);
  assert.deepEqual(failed.currentStatus(), { phase: "queued", busy: true },
    "原始待核对结果必须继续保留，不能伪装完成或丢失");
  assert.equal(failedEvents.some((event) => event.kind === "log" && /不会据此要求执行端重做/.test(event.text)), true);
  rmSync(failedWork, { recursive: true, force: true });
}

// 跨轮次追加 prompt 前必须按当前模型元数据预检；128K 模型到安全线先压缩再请求。
{
  const preflightWork = mkdtempSync(join(tmpdir(), "gm-supervisor-context-preflight-"));
  const preflight = new Supervisor({ workdir: preflightWork, testCmd: "" });
  preflight.primeGoal("在短上下文模型中继续监督");
  const order = [];
  const branch = Array.from({ length: 20 }, (_, index) => ({
    type: "message",
    id: String(index),
    parentId: index ? String(index - 1) : null,
    timestamp: new Date().toISOString(),
    message: {
      role: index % 2 ? "assistant" : "user",
      content: "x".repeat(10_000),
      ...(index % 2 ? { stopReason: "stop" } : {}),
    },
  }));
  preflight.agent = {
    model: { id: "gpt-5.3-codex-spark", contextWindow: 128_000, maxTokens: 128_000 },
    getContextUsage: () => ({ tokens: 86_000, contextWindow: 128_000, percent: 67.2 }),
    sessionManager: { getBranch: () => branch },
    prompt: async () => {
      order.push("prompt");
      preflight.directives.push("继续当前唯一未完成验收点");
    },
  };
  preflight.compactSupervisorAfterTruncation = async () => {
    order.push("compact");
    return true;
  };
  await preflight.performReview("执行端提交阶段结果", preflight.runGeneration);
  assert.deepEqual(order.slice(0, 2), ["compact", "prompt"],
    "达到动态安全线后必须先压缩，再追加下一份监督 prompt");
  rmSync(preflightWork, { recursive: true, force: true });
}

// inject_directive 是一轮监督的正式控制结果：工具成功后必须立即结束监督
// prompt 并派发执行端，不能继续运行后续 bash/read 让历史永久停在 reviewing。
{
  const directiveWork = mkdtempSync(join(tmpdir(), "gm-supervisor-directive-close-"));
  const directive = new Supervisor({ workdir: directiveWork, testCmd: "" });
  const directiveEvents = [];
  directive.on("ui", (event) => directiveEvents.push(event));
  directive.primeGoal("监督后继续修正当前任务");
  let aborts = 0;
  let rejectPrompt;
  directive.agent = {
    prompt: () => new Promise((_resolve, reject) => {
      rejectPrompt = reject;
      directive.noteDirectiveControlResult("只修正尚未达标的字段并重新验证", false);
    }),
    abort: async () => {
      aborts++;
      rejectPrompt?.(new Error("Supervisor directive control result"));
    },
  };
  await directive.performReview("执行端这一轮仍有字段错误", directive.runGeneration);
  assert.equal(aborts, 1, "正式代理命令落盘后必须主动结束当前监督 turn");
  assert.equal(directiveEvents.filter((event) => event.kind === "drive").length, 1,
    "主动收口必须立即形成一条可持久化、可派发的执行端命令");
  assert.match(directive.pendingDirectiveCommand().text, /只修正尚未达标的字段并重新验证/);
  assert.equal(directive.currentStatus().phase, "queued", "裁决后应进入等待执行端，而不是继续 reviewing");
  rmSync(directiveWork, { recursive: true, force: true });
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
  assert.equal(prompts, 2, "首次核对无裁决后必须追加一次协议校正 prompt");
  assert.equal(resolved, true);
  rmSync(queuedWork, { recursive: true, force: true });
}

// 新 Supervisor 必须从持久化 state 恢复未完成任务和待验收结果；硬重启后不依赖服务端内存重放。
{
  const resumeWork = mkdtempSync(join(tmpdir(), "gm-supervisor-review-resume-"));
  const scopeId = "resume-session";
  const before = new Supervisor({ workdir: resumeWork, testCmd: "", scopeId });
  before.onUserTask("重连后继续验收");
  before.noteExecutorTurnSettled();
  before.drainingPending = true;
  void before.review("断线前已经完成、但尚未核对的执行端产出");
  await new Promise((resolve) => setImmediate(resolve));
  const resumed = new Supervisor({ workdir: resumeWork, testCmd: "", scopeId });
  let prompts = 0;
  resumed.agent = { prompt: async () => { prompts++; } };
  assert.equal(resumed.resumePendingReview(), true, "落盘 review job 必须可在新 Supervisor 恢复");
  for (let i = 0; i < 10 && !resumed.pendingDirectiveCommand(); i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(prompts, 2, "重连后的 pending review 必须真正进入监督模型，并在无裁决时自动追问");
  assert.ok(resumed.pendingDirectiveCommand(), "恢复验收仍未通过时必须形成持久化推进命令");
  rmSync(resumeWork, { recursive: true, force: true });
}

rmSync(work, { recursive: true, force: true });
console.log("✅ 监督 retry 事件：中间失败不误报，取消摘要，最终失败不提前收口");
