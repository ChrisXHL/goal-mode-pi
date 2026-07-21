import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueStore, queueStats, sha256 } from "../src/queue-store.ts";
import { MAX_AGENT_RETRIES } from "../src/retry-policy.ts";

const work = mkdtempSync(join(tmpdir(), "gm-queue-store-"));
const contract = {
  primaryGoal: "逐条核验记录",
  requirements: ["每条独立处理", "不可猜测"],
  skills: [{ name: "workflow", instructions: "逐条执行并验证" }],
  inputSchema: { type: "object" },
  outputSchema: { type: "object" },
  itemPromptTemplate: "处理 {{item}}",
  deterministicChecks: [{ id: "shape", type: "schema" }],
  semanticReviewPolicy: "when_needed",
  maxSemanticRedos: 2,
  maxTransientRetries: 99,
};

const inputs = Array.from({ length: 500 }, (_, index) => ({ sourceKey: `row-${index + 1}`, payload: { id: index + 1, value: `v${index + 1}` } }));
const store = QueueStore.create(work, contract, inputs, { queueId: "queue-a", configuredConcurrency: 4 });
let snapshot = store.getSnapshot();
assert.equal(snapshot.items.length, 500);
assert.equal(snapshot.state, "ready");
assert.equal(snapshot.configuredConcurrency, 4);
assert.equal(store.getContract().skills[0].sha256, sha256("逐条执行并验证"));
assert.equal(store.getContract().maxTransientRetries, MAX_AGENT_RETRIES, "持久化合同也必须把重试预算限制为 20");
assert.deepEqual(store.readItemInput("item-000001"), { id: 1, value: "v1" });

const first = await store.claimNext("worker-a", 60_000, 1_000);
const second = await store.claimNext("worker-b", 60_000, 1_000);
assert.equal(first?.id, "item-000001");
assert.equal(second?.id, "item-000002");
assert.notEqual(first?.id, second?.id, "并发领取不能拿到同一 Item");

await store.patchItem(first.id, { status: "running" });
await store.addAttempt(first.id, {
  id: "attempt-1",
  number: 1,
  workerId: "worker-a",
  sessionId: "session-1",
  contractHash: snapshot.contractHash,
  promptHash: "prompt-hash",
  status: "running",
  startedAt: new Date(1_000).toISOString(),
});
await store.patchItem(first.id, { status: "validating" });
await store.patchAttempt(first.id, "attempt-1", { status: "validating" });
await store.patchItem(first.id, { status: "verified", leaseOwner: undefined, leaseUntil: undefined });
await store.patchAttempt(first.id, "attempt-1", { status: "verified", endedAt: new Date(2_000).toISOString() });

await store.patchItem(second.id, { status: "running", leaseUntil: new Date(500).toISOString() });
await store.addAttempt(second.id, {
  id: "attempt-1",
  number: 1,
  workerId: "worker-b",
  sessionId: "session-2",
  contractHash: snapshot.contractHash,
  promptHash: "prompt-hash",
  status: "running",
  startedAt: new Date(1_000).toISOString(),
});
assert.equal(await store.recoverExpired(1_000), 1);
snapshot = store.getSnapshot();
assert.equal(snapshot.items[1].status, "retry_wait");
assert.equal(snapshot.items[1].lastError?.category, "worker_crash");
assert.equal(snapshot.items[1].attempts[0].status, "failed", "崩溃恢复不能留下 running Attempt");
assert.equal(snapshot.items[1].attempts[0].error?.category, "worker_crash");
assert.ok(snapshot.items[1].attempts[0].endedAt, "崩溃 Attempt 必须记录结束时间");
assert.equal(queueStats(snapshot).verified, 1);

const persistedSeq = snapshot.seq;
const reloaded = new QueueStore(work, "queue-a");
assert.equal(reloaded.getSnapshot().seq, persistedSeq);
assert.equal(reloaded.getSnapshot().items[0].status, "verified");

// 快照损坏/丢失时，完整事件日志仍能重放恢复。
unlinkSync(join(work, ".goal-mode-pi", "queues", "queue-a", "snapshot.json"));
const replayed = new QueueStore(work, "queue-a");
assert.equal(replayed.getSnapshot().seq, persistedSeq);
assert.equal(replayed.getSnapshot().items[1].status, "retry_wait");

// 尾部半行模拟突然断电：忽略未完成尾行，之前事件仍然有效。
const eventsFile = join(work, ".goal-mode-pi", "queues", "queue-a", "events.jsonl");
writeFileSync(eventsFile, readFileSync(eventsFile, "utf8") + '{"seq":999');
const tailRecovered = new QueueStore(work, "queue-a");
assert.equal(tailRecovered.getSnapshot().seq, persistedSeq);

await assert.rejects(() => store.patchItem(first.id, { status: "pending" }), /非法 Item 状态迁移/);

// 显式设置较小预算时，第 6 次执行（首次 + 5 次重试）中崩溃应直接封口，不得启动第 7 次。
const exhaustedWork = mkdtempSync(join(tmpdir(), "gm-queue-store-exhausted-"));
const exhaustedStore = QueueStore.create(
  exhaustedWork,
  { ...contract, maxTransientRetries: 5 },
  [{ sourceKey: "row-1", payload: { id: 1 } }],
  { queueId: "queue-exhausted" },
);
const exhaustedItem = await exhaustedStore.claimNext("worker-crash", 60_000, 1_000);
await exhaustedStore.patchItem(exhaustedItem.id, { status: "running", leaseUntil: new Date(500).toISOString() });
for (let attempt = 1; attempt <= 6; attempt++) {
  const attemptId = `attempt-${attempt}`;
  await exhaustedStore.addAttempt(exhaustedItem.id, {
    id: attemptId,
    number: attempt,
    workerId: "worker-crash",
    sessionId: attemptId,
    contractHash: exhaustedStore.getSnapshot().contractHash,
    promptHash: "prompt-hash",
    status: "running",
    startedAt: new Date(attempt).toISOString(),
  });
  if (attempt < 6) await exhaustedStore.patchAttempt(exhaustedItem.id, attemptId, { status: "failed", endedAt: new Date(attempt + 1).toISOString() });
}
assert.equal(await exhaustedStore.recoverAfterRestart(1_000), 1);
const exhaustedRecovered = exhaustedStore.getSnapshot().items[0];
assert.equal(exhaustedRecovered.status, "blocked");
assert.equal(exhaustedRecovered.attempts.length, 6);
assert.equal(exhaustedRecovered.nextAttemptAt, undefined);
assert.match(exhaustedRecovered.lastError?.message || "", /5 次自动重试已用尽/);
rmSync(exhaustedWork, { recursive: true, force: true });

// 旧快照在 reviewing 阶段崩溃时，必须从已落盘产物推断“只待复核”，禁止恢复后重跑 worker；
// 这里显式使用 5 次小预算以快速覆盖收口分支。
const reviewRecoveryWork = mkdtempSync(join(tmpdir(), "gm-queue-store-review-recovery-"));
let reviewRecoveryStore = QueueStore.create(
  reviewRecoveryWork,
  { ...contract, semanticReviewPolicy: "always", maxTransientRetries: 5 },
  [{ sourceKey: "row-1", payload: { id: 1 } }],
  { queueId: "queue-review-recovery" },
);
const reviewItem = await reviewRecoveryStore.claimNext("worker-review", 60_000, 1_000);
await reviewRecoveryStore.patchItem(reviewItem.id, { status: "running" });
await reviewRecoveryStore.addAttempt(reviewItem.id, {
  id: "attempt-review",
  number: 1,
  workerId: "worker-review",
  sessionId: "session-review",
  contractHash: reviewRecoveryStore.getSnapshot().contractHash,
  promptHash: "prompt-review",
  status: "running",
  startedAt: new Date(1_000).toISOString(),
});
const resultRef = reviewRecoveryStore.writeAttemptArtifact(reviewItem.id, "attempt-review", "result", { ok: true });
const validationRef = reviewRecoveryStore.writeAttemptArtifact(reviewItem.id, "attempt-review", "validation", { passed: true });
await reviewRecoveryStore.patchAttempt(reviewItem.id, "attempt-review", { status: "reviewing", resultRef, validationRef });
await reviewRecoveryStore.patchItem(reviewItem.id, { status: "validating", resultRef });
await reviewRecoveryStore.patchItem(reviewItem.id, { status: "reviewing" }); // 模拟旧版：尚无 pendingReviewAttemptId
for (let crash = 1; crash <= 6; crash++) {
  if (crash > 1) {
    const claimedReview = await reviewRecoveryStore.claimNext(`reviewer-${crash}`, 60_000, crash * 100_000);
    assert.equal(claimedReview?.id, reviewItem.id);
    await reviewRecoveryStore.patchItem(reviewItem.id, { status: "reviewing" });
    await reviewRecoveryStore.patchAttempt(reviewItem.id, "attempt-review", { status: "reviewing", endedAt: undefined, error: undefined });
  }
  assert.equal(await reviewRecoveryStore.recoverAfterRestart(crash * 100_000 + 1_000), 1);
  const recoveredReviewItem = reviewRecoveryStore.getSnapshot().items[0];
  assert.equal(recoveredReviewItem.status, crash <= 5 ? "retry_wait" : "blocked");
  assert.equal(recoveredReviewItem.pendingReviewAttemptId, "attempt-review");
  assert.equal(recoveredReviewItem.reviewRecoveryCount, crash, "每次跨进程审核恢复都必须持久消耗一次预算");
  assert.equal(recoveredReviewItem.attempts.length, 1, "只待复核的恢复不得新建或重跑 worker Attempt");
  assert.equal(recoveredReviewItem.idempotencyGeneration, 0, "自动审核恢复不得轮换 worker 幂等键");
  reviewRecoveryStore = new QueueStore(reviewRecoveryWork, "queue-review-recovery");
}
assert.match(reviewRecoveryStore.getSnapshot().items[0].lastError?.message || "", /首次复核和 5 次自动恢复已全部失败/);
rmSync(reviewRecoveryWork, { recursive: true, force: true });

rmSync(work, { recursive: true, force: true });
console.log("✅ QueueStore：500 Item、原子事件重放、领取隔离、租约恢复、崩溃预算与状态门通过");
