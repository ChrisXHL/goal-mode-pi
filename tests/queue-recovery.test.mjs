import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconcileQueueAfterRestart } from "../src/queue-recovery.ts";
import { QueueStore } from "../src/queue-store.ts";

const work = mkdtempSync(join(tmpdir(), "gm-queue-reconcile-"));

try {
  const empty = QueueStore.create(work, [{ sourceKey: "empty", message: "empty handoff" }], { queueId: "empty" });
  await empty.patchQueue({ state: "dispatching" });
  await empty.claimNext();
  let emptyCalls = 0;
  const emptyResult = await reconcileQueueAfterRestart({
    store: empty,
    sessionOccupiesSlot: () => false,
    launcher: {
      launch: async () => { throw new Error("not used"); },
      reconcileAfterRestart() {
        emptyCalls++;
        return { status: "retryable", reason: "stopped and empty" };
      },
    },
  });
  assert.equal(emptyCalls, 1);
  assert.deepEqual(emptyResult, { interrupted: 1, accepted: 0, retryable: 1, ambiguous: 0 });
  assert.equal(empty.getSnapshot().state, "paused");
  assert.equal(empty.getSnapshot().items[0].status, "pending");

  const persisted = QueueStore.create(work, [{ sourceKey: "persisted", message: "persisted handoff" }], { queueId: "persisted" });
  await persisted.patchQueue({ state: "dispatching" });
  await persisted.claimNext();
  const acceptedAt = "2026-07-23T00:00:00.000Z";
  const persistedResult = await reconcileQueueAfterRestart({
    store: persisted,
    sessionOccupiesSlot: () => false,
    launcher: {
      launch: async () => { throw new Error("not used"); },
      reconcileAfterRestart: () => ({ status: "accepted", sessionId: "existing-session", acceptedAt }),
    },
  });
  assert.deepEqual(persistedResult, { interrupted: 1, accepted: 1, retryable: 0, ambiguous: 0 });
  assert.equal(persisted.getSnapshot().state, "dispatched");
  assert.equal(persisted.getSnapshot().items[0].sessionId, "existing-session");

  const acknowledged = QueueStore.create(work, [{ sourceKey: "ack", message: "acknowledged handoff" }], { queueId: "acknowledged" });
  await acknowledged.patchQueue({ state: "dispatching" });
  const acknowledgedItem = await acknowledged.claimNext();
  await acknowledged.markDispatched(acknowledgedItem.id, "ack-session", "2026-07-23T00:00:00.000Z");
  await acknowledged.patchQueue({ state: "dispatched" });
  const acknowledgedResult = await reconcileQueueAfterRestart({
    store: acknowledged,
    sessionOccupiesSlot: () => false,
    launcher: {
      launch: async () => { throw new Error("not used"); },
      reconcileAfterRestart: () => ({ status: "retryable", reason: "stopped before transcript", sessionId: "ack-session" }),
    },
  });
  assert.equal(acknowledgedResult.retryable, 1);
  assert.equal(acknowledged.getSnapshot().state, "paused");
  assert.equal(acknowledged.getSnapshot().items[0].status, "pending",
    "ACK 后若重启证明确实没有 transcript，仍应安全恢复而非永久伪成功");

  const unknown = QueueStore.create(work, [{ sourceKey: "unknown", message: "unknown handoff" }], { queueId: "unknown" });
  await unknown.patchQueue({ state: "dispatching" });
  await unknown.claimNext();
  const unknownResult = await reconcileQueueAfterRestart({
    store: unknown,
    sessionOccupiesSlot: () => undefined,
    launcher: {
      launch: async () => { throw new Error("not used"); },
      reconcileAfterRestart: () => ({ status: "ambiguous", reason: "still unknown" }),
    },
  });
  assert.deepEqual(unknownResult, { interrupted: 1, accepted: 0, retryable: 0, ambiguous: 1 });
  assert.equal(unknown.getSnapshot().state, "needs_attention");
  assert.equal(unknown.getSnapshot().items[0].lastError?.ambiguous, true);

  // 已经落成 ambiguous 的旧队列也必须在新版本首次恢复时参与对账。
  const legacy = QueueStore.create(work, [{ sourceKey: "legacy", message: "legacy ambiguous" }], { queueId: "legacy" });
  await legacy.patchQueue({ state: "dispatching" });
  const legacyItem = await legacy.claimNext();
  await legacy.markDispatchFailed(legacyItem.id, {
    message: "old acknowledged-only failure",
    occurredAt: new Date().toISOString(),
    ambiguous: true,
  });
  const legacyResult = await reconcileQueueAfterRestart({
    store: legacy,
    sessionOccupiesSlot: () => false,
    launcher: {
      launch: async () => { throw new Error("not used"); },
      reconcileAfterRestart: () => ({ status: "retryable", reason: "empty after restart" }),
    },
  });
  assert.deepEqual(legacyResult, { interrupted: 0, accepted: 0, retryable: 1, ambiguous: 0 });
  assert.equal(legacy.getSnapshot().state, "paused");
  assert.equal(legacy.getSnapshot().items[0].status, "pending");
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log("✅ Queue restart reconciliation：空会话释放、真实 transcript 认领与未知状态防重通过");
