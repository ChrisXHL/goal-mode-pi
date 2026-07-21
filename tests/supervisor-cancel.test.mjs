import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Supervisor } from "../src/supervisor.ts";

const work = mkdtempSync(join(tmpdir(), "gm-supervisor-cancel-"));
const supervisor = new Supervisor({ workdir: work, testCmd: "" });
let aborted = 0;
let disposed = 0;
// Pi 在 auto-retry 退避 sleep 期间可能 isStreaming=false；用户取消仍必须调 abortRetry。
supervisor.agent = {
	isStreaming: false,
	isRetrying: true,
	abort: async () => { aborted++; },
	dispose: () => { disposed++; },
};
const logs = [];
supervisor.on("ui", (e) => logs.push(e));
supervisor.cancelCurrent("用户按下取消");
await new Promise((resolve) => setTimeout(resolve, 0));
if (aborted !== 1 || !logs.some((e) => e.kind === "log" && e.text.includes("同步停止"))) throw new Error("监督没有随执行端取消");
const stopped = supervisor.stopAndWait();
if (stopped !== supervisor.stopAndWait()) throw new Error("stopAndWait 必须幂等并复用同一个清理 Promise");
assert.equal(await stopped, true);
if (aborted !== 2 || disposed !== 1) throw new Error("监督 stop 没有中止 retry sleep 并释放 session");
rmSync(work, { recursive: true, force: true });

// 新会话接管前，必须等 agent.abort、压缩和初始化清理全部收口，才能 dispose 旧会话。
{
	const barrierWork = mkdtempSync(join(tmpdir(), "gm-supervisor-stop-barrier-"));
	const barrier = new Supervisor({ workdir: barrierWork, testCmd: "" });
	let releaseAbort;
	let releaseCompaction;
	let barrierDisposed = 0;
	barrier.agent = {
		abort: () => new Promise((resolve) => { releaseAbort = resolve; }),
		abortCompaction: () => {},
		abortBranchSummary: () => {},
		dispose: () => { barrierDisposed++; },
	};
	barrier.compactionRun = new Promise((resolve) => { releaseCompaction = resolve; });
	const initController = new AbortController();
	const initPromise = new Promise((_, reject) => initController.signal.addEventListener("abort", () => reject(
		Object.assign(new Error("Supervisor stopped"), { name: "AbortError", code: "ABORT_ERR" }),
	), { once: true }));
	barrier.initializationRequest = { taskId: "task-test", kind: "start", controller: initController, promise: initPromise };

	const cleanup = barrier.stopAndWait();
	assert.equal(barrier.retired, true, "stopAndWait 必须在第一个 await 前同步退休旧代际");
	assert.equal(barrier.agent, undefined, "退休后不得再向旧 agent 排队新工作");
	assert.equal(initController.signal.aborted, true, "正在初始化的请求必须同步收到取消");
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(barrierDisposed, 0, "abort/压缩未收口前不能提前 dispose");
	releaseAbort();
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(barrierDisposed, 0, "压缩未收口时接管屏障仍须保持");
	releaseCompaction();
	assert.equal(await cleanup, true);
	assert.equal(barrierDisposed, 1);
	barrier.stop();
	assert.equal(barrier.stopAndWait(), cleanup, "旧 stop() 调用也必须复用已完成的幂等清理");
	rmSync(barrierWork, { recursive: true, force: true });
}

// abort/工具清理拒绝或永久不返回时，接管必须有界且 fail-closed：返回 false，不能误放行双写。
{
	const unsafeWork = mkdtempSync(join(tmpdir(), "gm-supervisor-stop-unsafe-"));
	const hanging = new Supervisor({ workdir: unsafeWork, testCmd: "", stopTimeoutMs: 10 });
	let hangingDisposed = 0;
	let releaseHangingAbort;
	hanging.agent = {
		abort: () => new Promise((resolve) => { releaseHangingAbort = resolve; }),
		dispose: () => { hangingDisposed++; },
	};
	assert.equal(await hanging.stopAndWait(), false, "无法确认 abort 收口时必须拒绝接管，而不是永久等待或误报成功");
	assert.equal(hangingDisposed, 1);
	const eventuallyStopped = hanging.whenFullyStopped();
	releaseHangingAbort();
	assert.equal(await eventuallyStopped, true, "超时后真实清理若稍后收口，session 封锁必须能够自动解除");

	const rejected = new Supervisor({ workdir: unsafeWork, testCmd: "", stopTimeoutMs: 50 });
	rejected.agent = {
		abort: async () => { throw new Error("abort failed"); },
		dispose: () => {},
	};
	assert.equal(await rejected.stopAndWait(), false, "abort 明确失败时不得把旧监督视为安全退出");
	assert.equal(await rejected.whenFullyStopped(), false, "明确 abort 失败不能被迟到清理误报为安全");
	rmSync(unsafeWork, { recursive: true, force: true });
}

// Pi 底层若永不响应取消，接管不能永久卡住；但迟到 session 也绝不能发布。
{
	const lateWork = mkdtempSync(join(tmpdir(), "gm-supervisor-late-init-"));
	const late = new Supervisor({ workdir: lateWork, testCmd: "" });
	late.started = true;
	late.state.taskId = "late-task";
	const serial = ++late.agentInitializationSerial;
	late.initializationBarrier = new Promise(() => {});
	const released = await Promise.race([
		late.stopAndWait().then(() => true),
		new Promise((resolve) => setTimeout(() => resolve(false), 50)),
	]);
	assert.equal(released, true, "不响应取消的底层初始化不得永久阻塞新会话接管");
	let lateDisposed = 0;
	const accepted = late.acceptInitializedSession(
		{ dispose: () => { lateDisposed++; } },
		"late-task",
		serial,
		new AbortController().signal,
	);
	assert.equal(accepted, false);
	assert.equal(lateDisposed, 1, "退休后迟到的 session 必须在 subscribe/发布前释放");
	assert.equal(late.agent, undefined);
	rmSync(lateWork, { recursive: true, force: true });
}

console.log("✅ 监督取消联动：取消、幂等 stopAndWait 与接管屏障通过");
