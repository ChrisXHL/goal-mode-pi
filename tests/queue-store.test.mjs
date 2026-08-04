import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveQueue, QueueStore, listQueueIds, queueDeletionProblem, queueStats } from "../src/queue-store.ts";

const work = mkdtempSync(join(tmpdir(), "gm-queue-store-v2-"));

try {
  const inputs = Array.from({ length: 500 }, (_, index) => ({
    sourceKey: `row-${index + 1}`,
    message: `只处理第 ${index + 1} 条记录`,
  }));
  const store = QueueStore.create(`${work}/.`, inputs, { queueId: "queue-a", dispatchConcurrency: 10 });
  let snapshot = store.getSnapshot();
  assert.equal(snapshot.schemaVersion, 2);
  assert.equal(snapshot.cwd, realpathSync(work), "等价 cwd 必须归一到同一队列根目录");
  assert.equal(snapshot.items.length, 500);
  assert.equal(snapshot.state, "ready");
  assert.equal(snapshot.dispatchConcurrency, 10);
  assert.equal(store.readItemMessage("item-000001"), "只处理第 1 条记录");
  assert.deepEqual(listQueueIds(work), ["queue-a"]);

  await store.patchQueue({ state: "dispatching" });
  const first = await store.claimNext("2026-01-01T00:00:00.000Z");
  const second = await store.claimNext("2026-01-01T00:00:01.000Z");
  assert.equal(first.id, "item-000001");
  assert.equal(second.id, "item-000002");
  assert.equal(first.correlationId, "queue-a:item-000001");
  await store.markDispatched(first.id, "session-1", "2026-01-01T00:00:02.000Z");
  await store.markDispatchFailed(second.id, { message: "handoff failed", occurredAt: "2026-01-01T00:00:03.000Z" });
  await store.retryDispatch(second.id);
  snapshot = store.getSnapshot();
  assert.equal(snapshot.items[0].status, "dispatched");
  assert.equal(snapshot.items[0].sessionId, "session-1");
  assert.equal(snapshot.items[1].status, "pending");
  assert.deepEqual(queueStats(snapshot), {
    total: 500, pending: 499, dispatching: 0, dispatched: 1, dispatchFailed: 0, cancelled: 0, progress: 0.2,
  });

  // cancelPending 只能取消尚未 claim 的项，已经 dispatching 的交接不受影响。
  const inFlight = await store.claimNext("2026-01-01T00:00:04.000Z");
  const cancelled = await store.cancelPending();
  assert.equal(cancelled, 498);
  assert.equal(store.getSnapshot().items.find((item) => item.id === inFlight.id).status, "dispatching");

  // 应用中断后 dispatching 进入明确失败，不会自动新建第二个会话。
  await store.patchQueue({ state: "paused" });
  await store.patchQueue({ state: "dispatching" });
  const recovered = await store.recoverAfterRestart();
  assert.equal(recovered, 1);
  snapshot = store.getSnapshot();
  assert.equal(snapshot.state, "needs_attention");
  assert.equal(snapshot.items.find((item) => item.id === inFlight.id).status, "dispatch_failed");
  assert.equal(snapshot.items.find((item) => item.id === inFlight.id).lastError.ambiguous, true);

  // 重启对账若找到真实 transcript，可把 ambiguous 直接认领为 dispatched；
  // 普通明确失败不能借此越过状态机。
  await store.markDispatched(inFlight.id, "reconciled-session", "2026-01-01T00:00:04.500Z");
  assert.equal(store.getSnapshot().items.find((item) => item.id === inFlight.id).status, "dispatched");

  // 尾部半行会先截断；下一次 append 后日志仍可重放。
  const eventsFile = join(store.dir, "events.jsonl");
  writeFileSync(eventsFile, `${readFileSync(eventsFile, "utf8")}{\"seq\":`);
  const repaired = new QueueStore(work, "queue-a");
  assert.equal(new QueueStore(work, "queue-a").getSnapshot().items.find((item) => item.id === inFlight.id).status, "dispatched");

  // 完整事件若恰好缺少最后一个换行，也要先补分隔符，不能和下次事件粘连。
  const beforeTail = repaired.getSnapshot();
  writeFileSync(eventsFile, `${readFileSync(eventsFile, "utf8")}${JSON.stringify({
    seq: beforeTail.seq + 1,
    at: "2026-01-01T00:00:05.000Z",
    type: "queue-patched",
    patch: { title: "valid tail without newline" },
  })}`);
  const validTail = new QueueStore(work, "queue-a");
  assert.equal(validTail.getSnapshot().title, "valid tail without newline");
  await validTail.patchQueue({ title: "append after repaired tail" });
  assert.equal(new QueueStore(work, "queue-a").getSnapshot().title, "append after repaired tail");

  // 最后一项已派发、只差 queue 终态事件时崩溃，恢复必须直接收口而非卡在 paused。
  const almostDone = QueueStore.create(work, [{ sourceKey: "last", message: "last message" }], { queueId: "almost-done" });
  await almostDone.patchQueue({ state: "dispatching" });
  const last = await almostDone.claimNext();
  await almostDone.markDispatched(last.id, "last-session", new Date().toISOString());
  assert.equal(almostDone.getSnapshot().state, "dispatching");
  await new QueueStore(work, "almost-done").recoverAfterRestart();
  assert.equal(new QueueStore(work, "almost-done").getSnapshot().state, "dispatched");

  // undefined 必须作为显式 clear 写入事件；snapshot 丢失后重放不能复活旧错误。
  const replay = QueueStore.create(work, [{ sourceKey: "clear", message: "clear fields" }], { queueId: "replay-clear" });
  await replay.patchQueue({ state: "dispatching" });
  const replayItem = await replay.claimNext("2026-01-01T00:00:06.000Z");
  await replay.markDispatchFailed(replayItem.id, { message: "old error", occurredAt: "2026-01-01T00:00:07.000Z" });
  await replay.retryDispatch(replayItem.id);
  await replay.patchQueue({ state: "paused", pausedReason: "old pause" });
  await replay.patchQueue({ state: "dispatching", pausedReason: undefined });
  rmSync(join(replay.dir, "snapshot.json"));
  const replayed = new QueueStore(work, "replay-clear").getSnapshot();
  assert.equal(replayed.items[0].status, "pending");
  assert.equal(replayed.items[0].lastError, undefined);
  assert.equal(replayed.items[0].dispatchStartedAt, undefined);
  assert.equal(replayed.pausedReason, undefined);

  // 后台调度的迟到状态只能在仍为 dispatching 时写入，不能覆盖用户刚提交的暂停原因。
  const conditional = QueueStore.create(work, [{ sourceKey: "conditional", message: "conditional patch" }], { queueId: "conditional-patch" });
  await conditional.patchQueue({ state: "dispatching" });
  await conditional.patchQueue({ state: "paused", pausedReason: "用户已停止继续派发" });
  assert.equal(await conditional.patchQueueIfState("dispatching", { pausedReason: "并发已满，自动等待" }), undefined);
  assert.equal(conditional.getSnapshot().state, "paused");
  assert.equal(conditional.getSnapshot().pausedReason, "用户已停止继续派发");

  // 人工 retry 事件已落盘、尚未来得及 start 时崩溃，恢复为 paused 后仍可继续。
  const retryCrash = QueueStore.create(work, [{ sourceKey: "retry", message: "retry after restart" }], { queueId: "retry-crash" });
  await retryCrash.patchQueue({ state: "dispatching" });
  const retryCrashItem = await retryCrash.claimNext();
  await retryCrash.markDispatchFailed(retryCrashItem.id, { message: "first failure", occurredAt: new Date().toISOString() });
  await retryCrash.patchQueue({ state: "needs_attention", pausedReason: "manual retry required" });
  await retryCrash.retryDispatch(retryCrashItem.id);
  await new QueueStore(work, "retry-crash").recoverAfterRestart();
  const retryCrashRecovered = new QueueStore(work, "retry-crash").getSnapshot();
  assert.equal(retryCrashRecovered.state, "paused");
  assert.equal(retryCrashRecovered.items[0].status, "pending");

  // 所有输入先校验，再创建目录；重复 sourceKey 不能留下孤儿队列。
  assert.throws(() => QueueStore.create(work, [
    { sourceKey: "dup", message: "消息 A" },
    { sourceKey: "dup", message: "消息 B" },
  ], { queueId: "invalid" }), /sourceKey 重复/);
  assert.equal(existsSync(join(work, ".goal-mode-pi", "queues", "invalid")), false);
  assert.throws(() => QueueStore.create(work, [{ sourceKey: "x", message: "x" }], { queueId: "bad-concurrency", dispatchConcurrency: 1.5 }), /1-10 的整数/);
  assert.throws(() => QueueStore.create(work, [{ sourceKey: "x", message: "x" }], { queueId: "too-much-concurrency", dispatchConcurrency: 11 }), /1-10 的整数/);

  // 删除采用原子归档：活动列表与新队列完全隔离，但本地仍有可恢复副本。
  const removable = QueueStore.create(work, [{ sourceKey: "remove", message: "remove me" }], { queueId: "removable" });
  assert.equal(queueDeletionProblem(removable.getSnapshot()), "");
  const archived = archiveQueue(work, "removable");
  assert.equal(existsSync(join(work, ".goal-mode-pi", "queues", "removable")), false);
  assert.equal(existsSync(archived), true);
  assert.equal(listQueueIds(work).includes("removable"), false);
  assert.equal(readdirSync(join(work, ".goal-mode-pi", "queues", ".deleted")).some((name) => name.startsWith("removable-")), true);
  const recreated = QueueStore.create(work, [{ sourceKey: "new", message: "new queue" }], { queueId: "removable" });
  assert.equal(recreated.getSnapshot().items[0].messageDigest === removable.getSnapshot().items[0].messageDigest, false,
    "同名新队列必须是全新状态，不能继承已删除队列");

  const activeDelete = QueueStore.create(work, [{ sourceKey: "active", message: "active" }], { queueId: "active-delete" });
  await activeDelete.patchQueue({ state: "dispatching" });
  assert.match(queueDeletionProblem(activeDelete.getSnapshot()), /仍在派发/);

  const ambiguousDelete = QueueStore.create(work, [{ sourceKey: "ambiguous", message: "ambiguous" }], { queueId: "ambiguous-delete" });
  await ambiguousDelete.patchQueue({ state: "dispatching" });
  const ambiguousItem = await ambiguousDelete.claimNext();
  await ambiguousDelete.markDispatchFailed(ambiguousItem.id, {
    message: "unknown handoff",
    occurredAt: new Date().toISOString(),
    ambiguous: true,
  });
  await ambiguousDelete.patchQueue({ state: "needs_attention" });
  assert.match(queueDeletionProblem(ambiguousDelete.getSnapshot()), /尚未确认/);
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log("✅ QueueStore v2：派发恢复、删除归档、新队列隔离与 JSONL 尾部修复通过");
