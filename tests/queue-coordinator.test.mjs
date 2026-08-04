import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueCoordinator } from "../src/queue-coordinator.ts";
import { QueueStore } from "../src/queue-store.ts";
import {
  hasUnconfirmedStopBarrier,
  resolveQueueSessionSlot,
  sessionStatusNotes,
} from "../src/session-termination-barrier.ts";
import { isStatusOnlyFollowup } from "../src/task-contract.ts";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(read, expected, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (read() === expected) return;
    await delay(5);
  }
  assert.equal(read(), expected);
}

function messages(count) {
  return Array.from({ length: count }, (_, index) => ({ sourceKey: `row-${index + 1}`, message: `message ${index + 1}` }));
}

// 重开 blocked 会话后，普通任务/完成文案也不能覆盖跨进程终止屏障；
// 模拟随后服务硬重启，磁盘 notes 仍必须能恢复为占槽状态。
{
  const reopenedNotes = sessionStatusNotes("继续对话中…", true);
  assert.equal(hasUnconfirmedStopBarrier(reopenedNotes), true);
  const completedNotes = sessionStatusNotes("监督验过，放行", hasUnconfirmedStopBarrier(reopenedNotes));
  assert.equal(hasUnconfirmedStopBarrier(completedNotes), true,
    "重开→新任务完成→服务硬重启后，停止未确认 marker 仍必须留在历史中");
}

assert.equal(isStatusOnlyFollowup("当前进度怎么样？"), true);
assert.equal(isStatusOnlyFollowup("\x1b[200~当前进度怎么样？\x1b[201~\r"), false,
  "终端粘贴包络不能在单个传输帧上识别为状态询问，必须等 SessionWatch 的完整文本再恢复槽位");

// “任务没跑完”不等于“进程还活着”；真正的不确定执行由独立硬屏障负责。
assert.equal(resolveQueueSessionSlot({ persistedStatus: "open", persistedNotes: ["上次没跑完（可能中途关了）"] }), false);
assert.equal(resolveQueueSessionSlot({ persistedStatus: "running" }), true);
assert.equal(resolveQueueSessionSlot({ persistedStatus: "open", activeOccupies: true }), true);
assert.equal(resolveQueueSessionSlot({ persistedStatus: "running", activeOccupies: false }), false);
assert.equal(resolveQueueSessionSlot({ persistedStatus: "open", initializing: true }), true);
assert.equal(resolveQueueSessionSlot({ persistedStatus: "open", interruptedInFlight: true }), true);
assert.equal(resolveQueueSessionSlot({ persistedStatus: "open", activeOccupies: false, initializing: true }), true,
  "接管窗口的新 runtime 初始化必须优先于旧 active 的空闲快照占槽");
assert.equal(resolveQueueSessionSlot({ persistedStatus: "open", activeOccupies: false, interruptedInFlight: true }), true,
  "仍有待交接输入/验收时不能被旧 active 的空闲快照释放");
assert.equal(resolveQueueSessionSlot({ persistedStatus: "open", activeOccupies: false, persistedNotes: sessionStatusNotes("会话结束", true) }), true);
assert.equal(resolveQueueSessionSlot({}), undefined);

// 不确定派发的 Item 失败与整队停止必须是一条 WAL 事实；snapshot 丢失后重放也不能撕裂。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-ambiguous-wal-"));
  try {
    const store = QueueStore.create(work, messages(2), { queueId: "ambiguous-wal" });
    await store.patchQueue({ state: "dispatching" });
    const claimed = await store.claimNext("2026-07-22T00:00:00.000Z");
    const beforeSeq = store.getSnapshot().seq;
    await store.markDispatchFailed(claimed.id, {
      message: "ACK 状态不明",
      occurredAt: "2026-07-22T00:00:01.000Z",
      ambiguous: true,
    });
    const committed = store.getSnapshot();
    assert.equal(committed.seq, beforeSeq + 1, "Item 失败与整队停止只能提交一条 WAL 事件");
    assert.equal(committed.state, "needs_attention");
    assert.equal(committed.items[0].status, "dispatch_failed");

    rmSync(join(work, ".goal-mode-pi", "queues", "ambiguous-wal", "snapshot.json"));
    const replayed = new QueueStore(work, "ambiguous-wal").getSnapshot();
    assert.equal(replayed.state, "needs_attention");
    assert.equal(replayed.items[0].status, "dispatch_failed");
    assert.equal(replayed.items[0].lastError?.ambiguous, true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 重启恢复时 pending 不能盖过 ambiguous：未知的两个旧派发必须整批停住等待核对。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-restart-ambiguous-"));
  try {
    const store = QueueStore.create(work, messages(3), { queueId: "restart-ambiguous", dispatchConcurrency: 2 });
    await store.patchQueue({ state: "dispatching" });
    await store.claimNext();
    await store.claimNext();
    assert.equal(await store.recoverAfterRestart(), 2);
    const recovered = store.getSnapshot();
    assert.equal(recovered.state, "needs_attention");
    assert.equal(recovered.items.filter((item) => item.status === "dispatch_failed" && item.lastError?.ambiguous).length, 2);
    assert.equal(recovered.items.filter((item) => item.status === "pending").length, 1);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 取消意图与重启恢复交错时，ambiguous 必须保留可核对/重试入口，不能落入 cancelled 死局。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-cancelling-ambiguous-recovery-"));
  try {
    const store = QueueStore.create(work, messages(2), { queueId: "cancelling-ambiguous", dispatchConcurrency: 1 });
    await store.patchQueue({ state: "dispatching" });
    await store.claimNext();
    await store.patchQueue({ state: "cancelling" });
    assert.equal(await store.recoverAfterRestart(), 1);
    const recovered = store.getSnapshot();
    assert.equal(recovered.state, "needs_attention");
    assert.equal(recovered.items.filter((item) => item.status === "dispatch_failed" && item.lastError?.ambiguous).length, 1);
    assert.equal(recovered.items.filter((item) => item.status === "cancelled").length, 1,
      "用户原本要取消的 pending 仍应取消，但 ambiguous 本身必须可重试");

    // 旧版本可能已经写出 cancelled+ambiguous；新恢复必须自动修复为可操作状态。
    await store.patchQueue({ state: "cancelled" });
    await store.recoverAfterRestart();
    assert.equal(store.getSnapshot().state, "needs_attention");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 本队列已 dispatched 会话状态未知时必须停住本队列，不能超发；不影响手动任务和其它队列。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-unknown-session-"));
  try {
    const store = QueueStore.create(work, messages(2), { queueId: "unknown-session", dispatchConcurrency: 1 });
    await store.patchQueue({ state: "dispatching" });
    const first = await store.claimNext();
    await store.markDispatched(first.id, "old-session", new Date().toISOString());
    await store.patchQueue({ state: "paused" });
    let lifecycle;
    let launches = 0;
    const coordinator = new QueueCoordinator({
      cwd: work,
      queueId: "unknown-session",
      sessionOccupiesSlot: () => lifecycle,
      launcher: { launch: async () => { launches++; return { sessionId: "next-session", acceptedAt: new Date().toISOString() }; } },
    });
    await assert.rejects(coordinator.start(), /本队列会话.*运行状态尚未确认/);
    assert.equal(coordinator.getSnapshot().state, "needs_attention");
    assert.equal(launches, 0);
    lifecycle = false;
    await coordinator.start();
    await waitFor(() => launches, 1);
    await coordinator.dispose();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 本队列并发必须覆盖本队列会话的完整任务生命周期。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-runtime-concurrency-"));
  try {
    QueueStore.create(work, messages(12), { queueId: "runtime-concurrency", dispatchConcurrency: 10 });
    const occupiedSessions = new Set();
    const calls = [];
    let maxOccupied = 0;
    const coordinator = new QueueCoordinator({
      cwd: work,
      queueId: "runtime-concurrency",
      tickMs: 10,
      sessionOccupiesSlot: (sessionId) => occupiedSessions.has(sessionId),
      launcher: {
        async launch(request) {
          const sessionId = `session-${calls.length + 1}`;
          calls.push({ request, sessionId });
          occupiedSessions.add(sessionId);
          maxOccupied = Math.max(maxOccupied, occupiedSessions.size);
          return { sessionId, acceptedAt: new Date().toISOString() };
        },
      },
    });
    await coordinator.start();
    await waitFor(() => calls.length, 10);
    await delay(40);
    assert.equal(calls.length, 10, "本队列前 10 个任务未结束时，不能派发第 11/12 条");
    assert.equal(coordinator.getSnapshot().items.filter((item) => item.status === "pending").length, 2);

    occupiedSessions.delete("session-1");
    await waitFor(() => calls.length, 11);
    await delay(30);
    assert.equal(calls.length, 11, "本队列只结束一个任务时只能补一个名额");
    assert.equal(coordinator.getSnapshot().items.filter((item) => item.status === "pending").length, 1);

    occupiedSessions.delete("session-2");
    await waitFor(() => calls.length, 12);
    assert.equal(maxOccupied, 10, "本队列实际未完成任务数不能超过配置并发 10");
    assert.equal((await coordinator.waitForSettled()).state, "dispatched");
    await coordinator.dispose();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 同项目的其它队列不计入本队列并发；各队列只管理自己的任务。
{
  const work = mkdtempSync(join(tmpdir(), "gm-project-queue-concurrency-"));
  try {
    QueueStore.create(work, messages(2), { queueId: "project-a", dispatchConcurrency: 2 });
    QueueStore.create(work, messages(2), { queueId: "project-b", dispatchConcurrency: 2 });
    const occupiedSessions = new Set();
    const launches = [];
    const makeCoordinator = (queueId) => new QueueCoordinator({
      cwd: work,
      queueId,
      tickMs: 10,
      sessionOccupiesSlot: (sessionId) => occupiedSessions.has(sessionId),
      launcher: {
        async launch() {
          const sessionId = `${queueId}-session-${launches.length + 1}`;
          launches.push(sessionId);
          occupiedSessions.add(sessionId);
          return { sessionId, acceptedAt: new Date().toISOString() };
        },
      },
    });
    const first = makeCoordinator("project-a");
    const second = makeCoordinator("project-b");
    await Promise.all([first.start(), second.start()]);
    await waitFor(() => launches.length, 4);
    await delay(40);
    assert.equal(launches.length, 4, "两张并发 2 的队列可各自运行 2 条，互不占用名额");
    await Promise.all([first.dispose(), second.dispose()]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 会话已经启动、但 dispatched 回执落盘失败时，必须停止本队列，避免重复发送。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-receipt-write-failure-"));
  try {
    QueueStore.create(work, messages(4), { queueId: "receipt-write-failure", dispatchConcurrency: 2 });
    const occupiedSessions = new Set();
    const calls = [];
    const coordinator = new QueueCoordinator({
      cwd: work,
      queueId: "receipt-write-failure",
      tickMs: 10,
      sessionOccupiesSlot: (sessionId) => occupiedSessions.has(sessionId),
      launcher: {
        async launch() {
          const sessionId = `receipt-session-${calls.length + 1}`;
          calls.push(sessionId);
          occupiedSessions.add(sessionId);
          return { sessionId, acceptedAt: new Date().toISOString() };
        },
      },
    });
    const persistReceipt = coordinator.store.markDispatched.bind(coordinator.store);
    let failFirstReceipt = true;
    coordinator.store.markDispatched = async (...args) => {
      if (failFirstReceipt) {
        failFirstReceipt = false;
        throw new Error("receipt disk write failed");
      }
      return persistReceipt(...args);
    };

    await coordinator.start();
    await waitFor(() => coordinator.getSnapshot().state, "needs_attention");
    await delay(40);
    const snapshot = coordinator.getSnapshot();
    assert.equal(calls.length, 2, "回执落盘失败后必须封锁后续派发");
    assert.equal(snapshot.items.filter((item) => item.status === "pending").length, 2);
    assert.equal(snapshot.items.some((item) => item.status === "dispatch_failed" && item.lastError?.ambiguous === true), true);
    await assert.rejects(coordinator.start(), /存在结果不确定的派发/);
    await coordinator.dispose();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// Launcher 报告结果不确定时可能已经有会话在后台运行；队列必须整批停住核对。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-ambiguous-launch-"));
  try {
    QueueStore.create(work, messages(3), { queueId: "ambiguous-launch", dispatchConcurrency: 2 });
    let calls = 0;
    let resolveSecond;
    const coordinator = new QueueCoordinator({
      cwd: work,
      queueId: "ambiguous-launch",
      tickMs: 10,
      sessionOccupiesSlot: () => true,
      launcher: {
        async launch() {
          calls++;
          if (calls === 1) throw Object.assign(new Error("ACK 状态不明"), { ambiguous: true });
          return new Promise((resolve) => { resolveSecond = resolve; });
        },
      },
    });
    await coordinator.start();
    await waitFor(() => coordinator.getSnapshot().state, "needs_attention");
    await delay(40);
    assert.equal(calls, 2, "不确定派发后不能继续启动第 3 条");
    assert.equal(coordinator.getSnapshot().items.filter((item) => item.status === "pending").length, 1);
    let settledResolved = false;
    const settledPromise = coordinator.waitForSettled().then((snapshot) => {
      settledResolved = true;
      return snapshot;
    });
    await delay(30);
    assert.equal(settledResolved, false, "needs_attention 下仍有交接在途时不能提前宣称派发已收口");
    resolveSecond({ sessionId: "known-session-2", acceptedAt: new Date().toISOString() });
    const settled = await settledPromise;
    assert.equal(settled.items.filter((item) => item.status === "dispatching").length, 0);
    await coordinator.dispose();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// stop 只停止新 claim；已经交给 SessionLauncher 的两个原子交接自然完成。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-dispatch-stop-"));
  try {
    QueueStore.create(work, messages(4), { queueId: "stop", dispatchConcurrency: 2 });
    const calls = [];
    const resolvers = [];
    const launcher = {
      launch(request) {
        calls.push(request);
        return new Promise((resolve) => resolvers.push(() => resolve({ sessionId: `session-${calls.indexOf(request) + 1}`, acceptedAt: new Date().toISOString() })));
      },
    };
    const coordinator = new QueueCoordinator({ cwd: work, queueId: "stop", launcher, sessionOccupiesSlot: () => false, tickMs: 10 });
    await coordinator.start();
    await waitFor(() => calls.length, 2);
    await coordinator.stopDispatch();
    assert.equal(coordinator.getSnapshot().state, "paused");
    assert.equal(coordinator.getSnapshot().items.filter((item) => item.status === "pending").length, 2);
    resolvers.splice(0).forEach((resolve) => resolve());
    await waitFor(() => coordinator.getSnapshot().items.filter((item) => item.status === "dispatched").length, 2);
    assert.equal(calls.length, 2, "停止派发后不能继续 claim");
    await coordinator.start();
    await waitFor(() => calls.length, 4);
    resolvers.splice(0).forEach((resolve) => resolve());
    const settled = await coordinator.waitForSettled();
    assert.equal(settled.state, "dispatched");
    assert.equal(settled.items.every((item) => item.status === "dispatched"), true);
    await coordinator.dispose();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// cancelPending 不触碰 dispatching；两场已创建会话仍能完成交接。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-cancel-pending-"));
  try {
    QueueStore.create(work, messages(3), { queueId: "cancel", dispatchConcurrency: 2 });
    const resolvers = [];
    let calls = 0;
    const coordinator = new QueueCoordinator({
      cwd: work,
      queueId: "cancel",
      tickMs: 10,
      sessionOccupiesSlot: () => false,
      launcher: {
        launch() {
          calls++;
          return new Promise((resolve) => resolvers.push(() => resolve({ sessionId: `session-${calls}`, acceptedAt: new Date().toISOString() })));
        },
      },
    });
    await coordinator.start();
    await waitFor(() => calls, 2);
    await coordinator.cancelPending();
    assert.equal(coordinator.getSnapshot().items.filter((item) => item.status === "cancelled").length, 1);
    assert.equal(coordinator.getSnapshot().items.filter((item) => item.status === "dispatching").length, 2);
    resolvers.forEach((resolve) => resolve());
    await waitFor(() => coordinator.getSnapshot().state, "cancelled");
    assert.equal(coordinator.getSnapshot().items.filter((item) => item.status === "dispatched").length, 2);
    assert.equal(calls, 2);
    await coordinator.dispose();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 派发失败不自动重试；人工重试仍使用完全相同的 correlationId。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-retry-dispatch-"));
  try {
    QueueStore.create(work, messages(1), { queueId: "retry" });
    const correlations = [];
    let fail = true;
    const coordinator = new QueueCoordinator({
      cwd: work,
      queueId: "retry",
      tickMs: 10,
      sessionOccupiesSlot: () => false,
      launcher: {
        async launch(request) {
          correlations.push(request.correlationId);
          if (fail) throw Object.assign(new Error("ACK 状态不明"), { ambiguous: true });
          return { sessionId: "stable-session", acceptedAt: new Date().toISOString() };
        },
      },
    });
    await coordinator.start();
    let settled = await coordinator.waitForSettled();
    assert.equal(settled.state, "needs_attention");
    assert.equal(settled.items[0].status, "dispatch_failed");
    assert.equal(settled.items[0].lastError.ambiguous, true);
    assert.equal(correlations.length, 1, "失败后禁止自动重发");
    await coordinator.cancelPending();
    assert.equal(coordinator.getSnapshot().state, "needs_attention",
      "取消其它 pending 不能把 unresolved ambiguous 变成不可重试的 cancelled");
    fail = false;
    await coordinator.retryItem(settled.items[0].id);
    settled = await coordinator.waitForSettled();
    assert.equal(settled.state, "dispatched");
    assert.deepEqual(correlations, ["retry:item-000001", "retry:item-000001"]);
    await coordinator.dispose();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// dispose 只销毁队列定时器，不能 abort 或丢弃已经开始的普通会话交接。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-dispose-"));
  try {
    QueueStore.create(work, messages(1), { queueId: "dispose" });
    let resolveLaunch;
    const coordinator = new QueueCoordinator({
      cwd: work,
      queueId: "dispose",
      sessionOccupiesSlot: () => false,
      launcher: { launch: () => new Promise((resolve) => { resolveLaunch = resolve; }) },
    });
    await coordinator.start();
    await waitFor(() => coordinator.getSnapshot().items[0].status, "dispatching");
    await coordinator.dispose();
    resolveLaunch({ sessionId: "still-running", acceptedAt: new Date().toISOString() });
    await waitFor(() => coordinator.getSnapshot().items[0].status, "dispatched");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// dispose 与正在进入 claim 的 tick 交错时，关机等待不能提前返回；已 claim 的
// 唯一条目仍要完成回执收口，但不得再领取下一条。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-shutdown-tick-race-"));
  try {
    QueueStore.create(work, messages(2), { queueId: "shutdown-tick-race", dispatchConcurrency: 1 });
    let releaseClaim;
    let claimEntered = false;
    let launches = 0;
    const coordinator = new QueueCoordinator({
      cwd: work,
      queueId: "shutdown-tick-race",
      tickMs: 10,
      sessionOccupiesSlot: () => false,
      launcher: { launch: async () => ({ sessionId: `shutdown-session-${++launches}`, acceptedAt: new Date().toISOString() }) },
    });
    const originalClaim = coordinator.store.claimNext.bind(coordinator.store);
    coordinator.store.claimNext = async (...args) => {
      claimEntered = true;
      await new Promise((resolve) => { releaseClaim = resolve; });
      return originalClaim(...args);
    };
    const starting = coordinator.start();
    await waitFor(() => claimEntered, true);
    await coordinator.dispose();
    let idle = false;
    const waiting = coordinator.waitForIdle().then(() => { idle = true; });
    await delay(20);
    assert.equal(idle, false, "waitForIdle 必须等待已进入的 tick，不能只看 active map");
    releaseClaim();
    await Promise.all([starting, waiting]);
    assert.equal(launches, 1, "关机前已经 claim 的条目必须完成原子交接");
    assert.equal(coordinator.getSnapshot().items.filter((item) => item.status === "pending").length, 1,
      "dispose 后不得继续领取下一条");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 取消期间若在途交接失败，队列仍按用户的取消决定收口，不能把 Item 改回 pending。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-cancelled-retry-"));
  try {
    QueueStore.create(work, messages(2), { queueId: "cancelled-retry" });
    let rejectLaunch;
    const coordinator = new QueueCoordinator({
      cwd: work,
      queueId: "cancelled-retry",
      tickMs: 10,
      sessionOccupiesSlot: () => false,
      launcher: { launch: () => new Promise((_resolve, reject) => { rejectLaunch = reject; }) },
    });
    await coordinator.start();
    await waitFor(() => coordinator.getSnapshot().items[0].status, "dispatching");
    await coordinator.cancelPending();
    rejectLaunch(new Error("handoff failed during cancellation"));
    await waitFor(() => coordinator.getSnapshot().state, "cancelled");
    const failed = coordinator.getSnapshot().items.find((item) => item.status === "dispatch_failed");
    assert.ok(failed);
    await assert.rejects(coordinator.retryItem(failed.id), /终态队列不能重试派发/);
    assert.equal(coordinator.getSnapshot().items.find((item) => item.id === failed.id).status, "dispatch_failed");
    await coordinator.dispose();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 取消与 ACK 不明同时发生时不能进入 cancelled：真实会话可能已经创建，
// 必须保留核对/同关联键重试入口，并继续占住项目级并发槽。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-cancel-ambiguous-race-"));
  try {
    QueueStore.create(work, messages(2), { queueId: "cancel-ambiguous-race" });
    let rejectLaunch;
    const coordinator = new QueueCoordinator({
      cwd: work,
      queueId: "cancel-ambiguous-race",
      tickMs: 10,
      sessionOccupiesSlot: () => false,
      launcher: { launch: () => new Promise((_resolve, reject) => { rejectLaunch = reject; }) },
    });
    await coordinator.start();
    await waitFor(() => coordinator.getSnapshot().items[0].status, "dispatching");
    await coordinator.cancelPending();
    rejectLaunch(Object.assign(new Error("ACK lost during cancellation"), { ambiguous: true }));
    await waitFor(() => coordinator.getSnapshot().state, "needs_attention");
    const snapshot = coordinator.getSnapshot();
    assert.equal(snapshot.items.filter((item) => item.status === "cancelled").length, 1);
    assert.equal(snapshot.items.filter((item) => item.status === "dispatch_failed" && item.lastError?.ambiguous).length, 1);
    await coordinator.dispose();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// 队列自己的落盘故障只能上报，不能形成未处理 Promise 并掀翻普通会话宿主。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-background-failure-"));
  try {
    QueueStore.create(work, messages(3), { queueId: "background-failure", dispatchConcurrency: 2 });
    const reported = [];
    let launchCalls = 0;
    const coordinator = new QueueCoordinator({
      cwd: work,
      queueId: "background-failure",
      tickMs: 10,
      sessionOccupiesSlot: () => false,
      launcher: { launch: async () => { launchCalls++; throw new Error("launcher failed"); } },
    });
    coordinator.on("event", (event) => {
      if (event.kind === "queue-needs-attention") reported.push(event.reason);
    });
    coordinator.store.markDispatchFailed = async () => { throw new Error("disk failed while recording failure"); };
    await coordinator.start();
    await waitFor(() => reported.some((reason) => reason.includes("disk failed")), true);
    await delay(40);
    assert.equal(launchCalls, 2, "失败事实无法落盘时必须封锁队列，不能继续启动第 3 条");
    assert.equal(coordinator.getSnapshot().items.filter((item) => item.status === "pending").length, 1);
    await assert.rejects(coordinator.start(), /派发记录未能安全落盘/);
    await coordinator.dispose();
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const serverSource = readFileSync(join(import.meta.dirname, "..", "src", "server.ts"), "utf8");
const executorExtensionSource = readFileSync(join(import.meta.dirname, "..", "src", "thinking-chain-extension.ts"), "utf8");
const coordinatorCreationSource = serverSource.slice(
  serverSource.indexOf("async function ensureQueueCoordinator"),
  serverSource.indexOf("const sendJson"),
);
assert.match(coordinatorCreationSource, /sessionOccupiesSlot: \(sessionId\) => queueSessionOccupiesSlot\(canonicalCwd, sessionId\)/,
  "生产 Coordinator 必须只核对本队列已派发会话的权威生命周期");
assert.doesNotMatch(serverSource, /projectQueueClaimReservations|acquireProjectQueueSlot|acquireProjectSlot/,
  "队列之间不得共享项目级名额，手动任务也不得被队列限制");
assert.match(serverSource, /recoverPersistedProjectQueues\(canonicalCwd\)[\s\S]*?new QueueCoordinator/,
  "直接启动任意队列前必须先恢复同项目所有遗留队列，不能依赖列表页副作用");
const queueSessionSlotSource = serverSource.slice(
  serverSource.indexOf("const queueSessionOccupiesSlot"),
  serverSource.indexOf("const currentRunStopIntent"),
);
assert.match(queueSessionSlotSource, /queueSlotHistory\(cwd\)\.get\(sessionId\)/,
  "重启交接核对只能读取轻量生命周期缓存");
assert.doesNotMatch(queueSessionSlotSource, /projectHistory\(/,
  "重启交接核对不能同步解析完整项目历史");
assert.match(serverSource, /occupiesQueueSlot: \(\) => queueSlotOccupied \|\| queueInputAwaitingClassification \|\| activeBashCommands\.size > 0 \|\| shellTerminationUnconfirmed/,
	"ActiveRun 必须覆盖权威任务、输入分类窗口和独立 bash 生命周期");
assert.match(serverSource, /const submission = exec\.submissionState\(\);[\s\S]*?handleSocketMessage\(input\.text, true\)[\s\S]*?const deliveredSubmission = exec\.submissionState\(\);[\s\S]*?deliveredSubmission\.version !== submission\.version[\s\S]*?reserveQueueInputClassification\([\s\S]*?input\.clientInputId\.startsWith\("queue-input-"\)[\s\S]*?deliveredSubmission\.kind === "shell"[\s\S]*?markDelivered[\s\S]*?sendReliableInputAck/,
	"提交分类屏障必须在唯一输入真正写入 PTY 后、ACK 前建立，并让普通任务和 !bash 等真实活动等待权威事件");
assert.match(serverSource, /QUEUE_INPUT_CLASSIFICATION_TIMEOUT_MS = 5_000/,
	"只有无法从光标/历史按键确认类别的提交使用有界分类窗口，不能永久吃掉并发槽");
assert.match(serverSource, /watch\.on\("bash-start"[\s\S]*?consumePendingInputClassification\("shell"[\s\S]*?activeBashCommands\.set[\s\S]*?watch\.on\("bash-end"[\s\S]*?activeBashCommands\.delete/,
	"长时间 !bash 必须把分类屏障移交给独立、带 executionId 的真实生命周期");
assert.match(serverSource, /completedBashAwaitingNativeRecord[\s\S]*?watch\.on\("bash-recorded"[\s\S]*?completedIndex[\s\S]*?return;/,
	"streaming 延迟写出的旧 bashExecution 必须只消费自己的 tombstone，不能结束后来的同名 shell");
assert.doesNotMatch(serverSource, /onRestartWait:[\s\S]{0,500}activeBashCommands\.clear\(\)/,
	"Pi 崩溃不能证明 detached shell 已退出；进程恢复时必须 fail closed 保留 bash 槽");
assert.match(serverSource, /captureUnconfirmedShellTermination[\s\S]*?activeBashCommands\.size > 0[\s\S]*?pendingInputClassifications[\s\S]*?shellTerminationUnconfirmed = true/,
	"runtime 收口前必须把未配对 shell 固化成停止未确认事实");
assert.match(serverSource, /stopRuntimeResources = \(\) => \{[\s\S]*?captureUnconfirmedShellTermination\(\);[\s\S]*?clearQueueInputClassificationReservations\(\);/,
	"清空输入分类前必须先捕获 shell 未收口，避免最终 teardown 误释放项目槽");
assert.match(serverSource, /if \(shellTerminationUnconfirmed\) \{[\s\S]*?停止尚未确认：执行进程结束时仍有 shell 生命周期未收口[\s\S]*?true\);/,
	"最终执行进程退出后必须把 shell 不确定性持久化，并继续占槽");
assert.match(executorExtensionSource, /pi\.on\("user_bash"[\s\S]*?pi\.appendEntry\("goal-mode-bash-start"[\s\S]*?finally[\s\S]*?pi\.appendEntry\("goal-mode-bash-end"/,
	"Pi 必须在 !bash 前后写严格配对事件，异常路径也由 finally 收口");
assert.match(serverSource, /currentTurnStatusOnly = !placeholderGoal && isStatusOnlyFollowup\(t\);[\s\S]*?if \(currentTurnStatusOnly\) \{[\s\S]*?return;/,
	"完整状态询问不能打断原监督，也不能拿状态回答替代原任务验收");
assert.match(serverSource, /result\.status === "duplicate" && !stillPending\) \{[\s\S]*?sendReliableInputAck\(input\.clientInputId, socket\);[\s\S]*?return true;/,
	"已交付墓碑只能补 ACK，不能重复写入 PTY 或制造第二个 turn");
assert.match(serverSource, /terminationBarrier: sessionTerminationBarriers\.has\(sessionTerminationKey\(cwd, sessionId\)\)/,
	"进程停止尚未确认时，终止屏障必须作为独立证据参与占槽判定");
assert.match(serverSource, /void promise\.then\(\(stopped\) => \{[\s\S]*?active\?\.connectionId !== connectionId[\s\S]*?persistUnconfirmedShutdownBarrier\(\{ cwd, sessionId: exec\.sessionId \}\)/,
	"尚未登记成 ActiveRun 的 initializer 若停止未确认，也必须把硬屏障写入历史");
assert.match(serverSource, /return resolveQueueSessionSlot\(\{[\s\S]*?persistedStatus: persisted\?\.status[\s\S]*?persistedNotes: persisted\?\.notes[\s\S]*?activeOccupies: active\?\.occupiesQueueSlot\(\)/,
	"服务重启后必须统一核对持久化状态、硬屏障和当前 runtime");
assert.match(serverSource, /const oldSession = projectHistory\(cwd\)[\s\S]*?hasUnconfirmedStopBarrier\(oldSession\?\.notes\)[\s\S]*?shellTerminationUnconfirmed = true/,
	"历史会话的新 runtime 必须继承未确认 shell 屏障，后续状态文案更新也不能解锁");
assert.match(serverSource, /upsertSessionHistory\([\s\S]*?sessionStatusNotes\(note, shellTerminationUnconfirmed\)/,
	"任意后续状态更新都必须把跨进程终止屏障继续写回磁盘，防止服务硬重启后解锁");
assert.doesNotMatch(serverSource, /notes\.some\(\(note\) => note\.includes\("上次没跑完"\)\)\) return undefined/,
	"普通的未完成历史不能再永久占用项目并发槽");
assert.match(serverSource, /releaseQueueSlotAfterSupervisorSettles\(\);/,
  "完成、取消和失败都必须等监督权威收口后再释放槽位");
assert.match(serverSource, /setSessionStatus\("⚠", "停止尚未确认；为避免并行修改，该会话仍保持封锁", true\)/,
  "进程停止未确认时必须继续占槽，不能冒险超发");
const shutdownSource = serverSource.slice(
  serverSource.indexOf("function gracefulShutdown"),
  serverSource.indexOf('process.on("SIGTERM"'),
);
const coordinatorDisposeAt = shutdownSource.indexOf("coordinator.dispose()");
const runtimeStopAt = shutdownSource.indexOf("run.stop()");
assert.ok(coordinatorDisposeAt >= 0 && runtimeStopAt >= 0 && coordinatorDisposeAt < runtimeStopAt,
  "关机必须先封住 Queue Coordinator，再停止普通会话 runtime");
assert.match(shutdownSource, /queueCoordinatorFlights\.values\(\)[\s\S]*?coordinator\.dispose\(\)[\s\S]*?ordinarySessionLauncher\.dispose\(\)[\s\S]*?coordinator\.waitForIdle\(\)/,
  "关机必须收口 coordinator 创建竞态和已 claim 的原子交接");
assert.match(serverSource, /setTimeout\(\(\) => \{[\s\S]*?persistUnconfirmedShutdownBarrier\(run\)[\s\S]*?process\.exit\(1\)/,
  "强制退出前也必须同步固化停止未确认屏障");

console.log("✅ QueueCoordinator v2：本队列任务并发、跨队列/手动任务隔离、幂等派发与会话独立通过");
