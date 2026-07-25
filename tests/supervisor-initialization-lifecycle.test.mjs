import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_AGENT_RETRIES } from "../src/retry-policy.ts";
import { Supervisor } from "../src/supervisor.ts";

const fastInitialization = {
	maxRetries: MAX_AGENT_RETRIES,
	transientBaseDelayMs: 1,
	transientMaxDelayMs: 1,
	rateLimitBaseDelayMs: 1,
	rateLimitMaxDelayMs: 1,
	attemptTimeoutMs: 50,
	abortSettleTimeoutMs: 10,
};

// 首次/新任务的独立监督会话，对瞬时故障必须完整执行“首次 + 20 次”。
{
	const work = mkdtempSync(join(tmpdir(), "gm-supervisor-replace-retry-"));
	const supervisor = new Supervisor({
		workdir: work,
		testCmd: "",
		initializationRetryOptions: fastInitialization,
	});
	supervisor.started = true;
	supervisor.state.taskId = "task-retry";
	let calls = 0;
	let concurrent = 0;
	let maxConcurrent = 0;
	supervisor.initializeAgentForTask = async () => {
		calls++;
		concurrent++;
		maxConcurrent = Math.max(maxConcurrent, concurrent);
		await new Promise((resolve) => setTimeout(resolve, 0));
		concurrent--;
		if (calls <= MAX_AGENT_RETRIES) throw new Error("ECONNRESET");
	};
	await supervisor.replaceAgentForTask("task-retry");
	assert.equal(calls, MAX_AGENT_RETRIES + 1);
	assert.equal(maxConcurrent, 1, "20 次重试也必须串行，不能同时创建多个监督会话");
	await supervisor.stopAndWait();
	rmSync(work, { recursive: true, force: true });
}

// replaceAgentForTask 已启动同一任务时，并发 start() 只等这个请求，不可覆盖或泄漏会话。
{
	const work = mkdtempSync(join(tmpdir(), "gm-supervisor-start-serialize-"));
	const supervisor = new Supervisor({
		workdir: work,
		testCmd: "",
		initializationRetryOptions: fastInitialization,
	});
	supervisor.started = true;
	supervisor.state.taskId = "task-shared";
	let release;
	let calls = 0;
	supervisor.initializeAgentForTask = async () => {
		calls++;
		await new Promise((resolve) => { release = resolve; });
	};
	const replacing = supervisor.replaceAgentForTask("task-shared");
	await new Promise((resolve) => setTimeout(resolve, 0));
	const starting = supervisor.start();
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(calls, 1, "start() 必须复用同 taskId 的任务切换初始化");
	release();
	await Promise.all([replacing, starting]);
	assert.equal(calls, 1);
	await supervisor.stopAndWait();
	rmSync(work, { recursive: true, force: true });
}

// 底层完全不响应取消时，逻辑重试可收口，但真正的底层初始化始终只有一个。
{
	const work = mkdtempSync(join(tmpdir(), "gm-supervisor-init-hang-"));
	const supervisor = new Supervisor({
		workdir: work,
		testCmd: "",
		initializationRetryOptions: {
			...fastInitialization,
			attemptTimeoutMs: 5,
			abortSettleTimeoutMs: 10,
		},
	});
	supervisor.started = true;
	supervisor.state.taskId = "task-hang";
	const statuses = [];
	supervisor.on("status", (status) => statuses.push(status));
	let underlyingCalls = 0;
	supervisor.initializeAgentForTask = async () => {
		underlyingCalls++;
		await new Promise(() => {});
	};
	await supervisor.replaceAgentForTask("task-hang");
	assert.equal(underlyingCalls, 1, "不能在后台累积 21 个永不返回的底层初始化");
	assert.deepEqual(statuses.at(-1), { phase: "failed", busy: true },
		"底层监督未确认停止时必须继续封锁并发槽，不能把 failed 当作安全终态");
	await supervisor.stopAndWait();
	rmSync(work, { recursive: true, force: true });
}

// replacement 最终失败必须发布可收口的 failed，而不是永久 initializing/queued。
{
	const work = mkdtempSync(join(tmpdir(), "gm-supervisor-init-failed-status-"));
	const supervisor = new Supervisor({
		workdir: work,
		testCmd: "",
		initializationRetryOptions: { ...fastInitialization, maxRetries: 0 },
	});
	supervisor.started = true;
	supervisor.state.taskId = "task-failed-status";
	const statuses = [];
	supervisor.on("status", (status) => statuses.push(status));
	supervisor.initializeAgentForTask = async () => { throw new Error("permanent initialization failure"); };
	await supervisor.replaceAgentForTask("task-failed-status");
	assert.deepEqual(statuses.at(-1), { phase: "failed", busy: false });
	await supervisor.review("执行端已经结束，监督不可用时也不能让 review Promise 永久悬挂");
	assert.deepEqual(statuses.at(-1), { phase: "failed", busy: false });
	await supervisor.stopAndWait();
	rmSync(work, { recursive: true, force: true });
}

console.log("✅ 监督任务切换：首次 + 20 次、start 串行与单航班初始化通过");
