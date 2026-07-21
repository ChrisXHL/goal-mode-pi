import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueCoordinator } from "../src/queue-coordinator.ts";
import { ProviderLimiter } from "../src/provider-limiter.ts";
import { queueItemIdempotencyKey } from "../src/queue-prompt.ts";
import { QueueStore } from "../src/queue-store.ts";
import { MAX_AGENT_RETRIES } from "../src/retry-policy.ts";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (read, expected, timeout = 3_000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = read();
    if (value === expected) return;
    await delay(10);
  }
  throw new Error(`等待状态 ${expected} 超时，当前 ${read()}`);
};

const contractSpec = (overrides = {}) => ({
  primaryGoal: "逐条验证记录",
  requirements: ["每条隔离", "不可猜测"],
  skills: [{ name: "workflow", instructions: "每次只处理一条" }],
  inputSchema: { type: "object" },
  outputSchema: { type: "object", required: ["itemId", "attemptId", "contractHash", "inputDigest", "skillUsage"] },
  itemPromptTemplate: "核验 {{source_key}}",
  deterministicChecks: [{ id: "no-unresolved", type: "require-no-unresolved" }],
  semanticReviewPolicy: "never",
  maxSemanticRedos: 1,
  maxTransientRetries: MAX_AGENT_RETRIES,
  ...overrides,
});

const validResult = (options) => ({
  itemId: options.item.id,
  attemptId: options.attemptId,
  contractHash: options.contract.hash,
  inputDigest: options.item.inputDigest,
  outcome: "no_change",
  observations: [], changes: [], evidence: [], unresolved: [],
  skillUsage: options.contract.skills.map(({ name, sha256 }) => ({ name, sha256 })),
});

const fastLimiter = () => {
  let inFlight = 0;
  let cooldownUntil = 0;
  return {
    tryAcquire() { if (inFlight || Date.now() < cooldownUntil) return false; inFlight++; return true; },
    release() { inFlight = Math.max(0, inFlight - 1); },
    noteSuccess() { this.release(); },
    noteRateLimit() { this.release(); cooldownUntil = Date.now() + 2; return cooldownUntil; },
    nextAllowedAt() { return cooldownUntil; },
    setConfiguredConcurrency() {},
    getSnapshot() { return { key: "fast", configuredConcurrency: 1, effectiveConcurrency: 1, inFlight, cooldownUntil, consecutiveSuccesses: 0, rateLimitCount: 0 }; },
  };
};

// 40 条并行消费：并发不越界，每条只验证一次。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-coordinator-"));
  const store = QueueStore.create(work, contractSpec(), Array.from({ length: 40 }, (_, i) => ({ sourceKey: `row-${i + 1}`, payload: { id: i + 1 } })), { queueId: "parallel", configuredConcurrency: 4 });
  let active = 0, maxActive = 0;
  const coordinator = new QueueCoordinator({
    cwd: work,
    queueId: "parallel",
    tickMs: 5,
    heartbeatMs: 1_000,
    limiter: new ProviderLimiter("parallel", { configuredConcurrency: 4 }),
    reviewer: { review: async () => { throw new Error("never 模式不应调用 reviewer"); } },
    workerFactory: (options) => ({
      async run() {
        active++; maxActive = Math.max(maxActive, active);
        await delay(3);
        active--;
        return { result: validResult(options), rawText: "", sessionId: options.attemptId, promptHash: `p-${options.item.id}` };
      },
      async abort() {},
    }),
  });
  await coordinator.start();
  const done = await coordinator.waitForSettled(8_000);
  assert.equal(done.state, "completed");
  assert.equal(done.items.every((item) => item.status === "verified"), true);
  assert.equal(done.items.every((item) => item.attempts.length === 1), true);
  assert.ok(maxActive > 1 && maxActive <= 4, `最大并发应在 2-4，实际 ${maxActive}`);
  await coordinator.dispose();
  rmSync(work, { recursive: true, force: true });
}

// 429 与网络/5xx 共用 20 次重试预算：前 20 次失败后，第 21 次成功仍应完成。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-429-"));
  QueueStore.create(work, contractSpec(), [{ sourceKey: "row-1", payload: { id: 1 } }], { queueId: "rate-limit" });
  let calls = 0;
  const idempotencyKeys = [];
  const observedRetryAfter = [];
  const limiter = fastLimiter();
  const noteRateLimit = limiter.noteRateLimit.bind(limiter);
  limiter.noteRateLimit = (retryAfterMs) => { observedRetryAfter.push(retryAfterMs); return noteRateLimit(retryAfterMs); };
  const coordinator = new QueueCoordinator({
    cwd: work,
    queueId: "rate-limit",
    tickMs: 2,
    limiter,
    reviewer: { review: async () => { throw new Error("never 模式不应调用 reviewer"); } },
    workerFactory: (options) => ({
      async run() {
        calls++;
        idempotencyKeys.push(queueItemIdempotencyKey(options.contract, options.item));
        if (calls <= MAX_AGENT_RETRIES) throw new Error(`429 Requests are too frequent. Retry-After: 2s. Request id: req-${calls}`);
        return { result: validResult(options), rawText: "", sessionId: options.attemptId, promptHash: `p-${options.attemptId}` };
      },
      async abort() {},
    }),
  });
  await coordinator.start();
  const done = await coordinator.waitForSettled(5_000);
  assert.equal(done.state, "completed");
  assert.equal(calls, MAX_AGENT_RETRIES + 1);
  assert.equal(done.items[0].attempts.length, MAX_AGENT_RETRIES + 1, "首次执行加 20 次重试应恰好允许 21 次尝试");
  assert.equal(new Set(idempotencyKeys).size, 1, "自动重试期间幂等键不得随 Item.version 漂移");
  assert.deepEqual(observedRetryAfter, Array(MAX_AGENT_RETRIES).fill(2000), "队列限流冷却必须尊重 Retry-After");
  await coordinator.dispose();
  rmSync(work, { recursive: true, force: true });
}

// 第 21 次 429 仍失败时必须停在 needs_attention，不能无限消耗供应端配额。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-429-exhausted-"));
  QueueStore.create(work, contractSpec(), [{ sourceKey: "row-1", payload: { id: 1 } }], { queueId: "rate-limit-exhausted" });
  let calls = 0;
  const coordinator = new QueueCoordinator({
    cwd: work,
    queueId: "rate-limit-exhausted",
    tickMs: 2,
    limiter: fastLimiter(),
    reviewer: { review: async () => { throw new Error("never 模式不应调用 reviewer"); } },
    workerFactory: () => ({
      async run() {
        calls++;
        throw new Error(`429 Requests are too frequent. Request id: exhausted-${calls}`);
      },
      async abort() {},
    }),
  });
  await coordinator.start();
  const done = await coordinator.waitForSettled(5_000);
  assert.equal(done.state, "needs_attention");
  assert.equal(done.items[0].status, "blocked");
  assert.equal(calls, MAX_AGENT_RETRIES + 1);
  assert.equal(done.items[0].attempts.length, MAX_AGENT_RETRIES + 1);
  assert.equal(done.items[0].lastError?.category, "rate_limit");
  assert.equal(done.items[0].lastError?.retryable, true, "人工恢复入口应保留");
  await coordinator.dispose();
  rmSync(work, { recursive: true, force: true });
}

// 普通网络故障也共用 20 次预算，并按新 Attempt 持久续跑。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-transient-success-"));
  QueueStore.create(work, contractSpec(), [{ sourceKey: "row-1", payload: { id: 1 } }], { queueId: "transient-success" });
  let calls = 0;
  const coordinator = new QueueCoordinator({
    cwd: work,
    queueId: "transient-success",
    tickMs: 2,
    transientRetryDelayMs: () => 0,
    limiter: fastLimiter(),
    reviewer: { review: async () => { throw new Error("never 模式不应调用 reviewer"); } },
    workerFactory: (options) => ({
      async run() {
        calls++;
        if (calls <= 3) throw new Error("network timeout");
        return { result: validResult(options), rawText: "", sessionId: options.attemptId, promptHash: `p-${options.attemptId}` };
      },
      async abort() {},
    }),
  });
  await coordinator.start();
  const done = await coordinator.waitForSettled(5_000);
  assert.equal(done.state, "completed");
  assert.equal(calls, 4);
  assert.equal(done.items[0].attempts.length, 4);
  assert.equal(done.items[0].attempts.slice(0, 3).every((attempt) => attempt.status === "failed"), true);
  await coordinator.dispose();
  rmSync(work, { recursive: true, force: true });
}

// 普通网络故障耗尽预算后，第 22 次不得启动。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-transient-exhausted-"));
  QueueStore.create(work, contractSpec(), [{ sourceKey: "row-1", payload: { id: 1 } }], { queueId: "transient-exhausted" });
  let calls = 0;
  const coordinator = new QueueCoordinator({
    cwd: work,
    queueId: "transient-exhausted",
    tickMs: 2,
    transientRetryDelayMs: () => 0,
    limiter: fastLimiter(),
    reviewer: { review: async () => { throw new Error("never 模式不应调用 reviewer"); } },
    workerFactory: () => ({ run: async () => { calls++; throw new Error("503 service unavailable"); }, abort: async () => {} }),
  });
  await coordinator.start();
  const done = await coordinator.waitForSettled(5_000);
  assert.equal(done.state, "needs_attention");
  assert.equal(calls, MAX_AGENT_RETRIES + 1);
  assert.equal(done.items[0].attempts.length, MAX_AGENT_RETRIES + 1);
  assert.equal(done.items[0].attempts.every((attempt) => attempt.status === "failed" && attempt.endedAt), true);
  await coordinator.dispose();
  rmSync(work, { recursive: true, force: true });
}

// 鉴权等确定性错误不应浪费重试预算。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-auth-"));
  QueueStore.create(work, contractSpec(), [{ sourceKey: "row-1", payload: { id: 1 } }], { queueId: "auth" });
  let calls = 0;
  const coordinator = new QueueCoordinator({
    cwd: work,
    queueId: "auth",
    tickMs: 2,
    transientRetryDelayMs: () => 0,
    limiter: fastLimiter(),
    reviewer: { review: async () => { throw new Error("never 模式不应调用 reviewer"); } },
    workerFactory: () => ({ run: async () => { calls++; throw new Error("401 unauthorized"); }, abort: async () => {} }),
  });
  await coordinator.start();
  const done = await coordinator.waitForSettled(5_000);
  assert.equal(done.state, "needs_attention");
  assert.equal(calls, 1);
  assert.equal(done.items[0].attempts.length, 1);
  assert.equal(done.items[0].lastError?.category, "auth");
  assert.equal(done.items[0].lastError?.retryable, false);
  await coordinator.dispose();
  rmSync(work, { recursive: true, force: true });
}

// worker 创建阶段失败也必须创建并结束 Attempt，且受同一 20 次预算约束。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-launch-failure-"));
  QueueStore.create(work, contractSpec(), [{ sourceKey: "row-1", payload: { id: 1 } }], { queueId: "launch-failure" });
  let factoryCalls = 0;
  const coordinator = new QueueCoordinator({
    cwd: work,
    queueId: "launch-failure",
    tickMs: 2,
    transientRetryDelayMs: () => 0,
    limiter: fastLimiter(),
    reviewer: { review: async () => { throw new Error("never 模式不应调用 reviewer"); } },
    workerFactory: () => {
      factoryCalls++;
      throw new Error("network timeout while starting worker");
    },
  });
  await coordinator.start();
  const done = await coordinator.waitForSettled(5_000);
  assert.equal(done.state, "needs_attention");
  assert.equal(factoryCalls, MAX_AGENT_RETRIES + 1);
  assert.equal(done.items[0].attempts.length, MAX_AGENT_RETRIES + 1);
  assert.equal(done.items[0].attempts.every((attempt) => attempt.status === "failed" && attempt.endedAt), true, "启动失败不能留下 running Attempt");
  await coordinator.dispose();
  rmSync(work, { recursive: true, force: true });
}

// reviewer 自身的 20 次模型重试最终失败后，只封存复核阶段，绝不重跑已完成 worker。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-review-failure-"));
  QueueStore.create(work, contractSpec({ semanticReviewPolicy: "always" }), [{ sourceKey: "row-1", payload: { id: 1 } }], { queueId: "review-failure" });
  let workerCalls = 0;
  let reviewerCalls = 0;
  const coordinator = new QueueCoordinator({
    cwd: work,
    queueId: "review-failure",
    tickMs: 2,
    limiter: fastLimiter(),
    reviewer: {
      review: async () => {
        reviewerCalls++;
        if (reviewerCalls === 1) throw new Error("network timeout after reviewer retry exhaustion");
        return { verdict: "approved", reason: "恢复后仅复核已落盘结果，结论与证据一致", evidence: "已重新核对结果产物和确定性校验报告" };
      },
    },
    workerFactory: (options) => ({
      async run() {
        workerCalls++;
        return { result: validResult(options), rawText: "", sessionId: options.attemptId, promptHash: `p-${options.attemptId}` };
      },
      async abort() {},
    }),
  });
  await coordinator.start();
  const done = await coordinator.waitForSettled(5_000);
  const item = done.items[0];
  const attempt = item.attempts[0];
  assert.equal(done.state, "needs_attention");
  assert.equal(workerCalls, 1, "监督失败不能重复执行 worker 的外部动作");
  assert.equal(reviewerCalls, 1, "测试 reviewer 的一次抛错代表生产 reviewer 已耗尽内部 20 次重试");
  assert.equal(item.attempts.length, 1);
  assert.ok(item.resultRef, "Item 必须保留已完成结果");
  assert.ok(attempt.resultRef, "Attempt 必须保留结果引用");
  assert.ok(attempt.validationRef, "Attempt 必须保留确定性验证引用");
  assert.match(item.lastError?.message || "", /监督复核在自动重试后仍失败/);
  assert.equal(item.pendingReviewAttemptId, attempt.id, "必须持久化只待复核阶段");
  assert.equal(item.reviewRecoveryCount, 0);
  const generationBeforeReviewRetry = item.idempotencyGeneration;
  await coordinator.retryItem(item.id);
  const manuallyRetriedReview = coordinator.getSnapshot().items[0];
  assert.equal(manuallyRetriedReview.pendingReviewAttemptId, attempt.id, "retryItem 不得丢失只待复核阶段");
  assert.equal(manuallyRetriedReview.reviewRecoveryCount, 0, "明确人工重试应开启一轮新的审核恢复预算");
  assert.equal(manuallyRetriedReview.idempotencyGeneration, generationBeforeReviewRetry, "只重跑审核时不得轮换 worker 写入幂等键");
  await coordinator.resume();
  const recovered = await coordinator.waitForSettled(5_000);
  assert.equal(recovered.state, "completed");
  assert.equal(workerCalls, 1, "retryItem + resume 只能重跑 reviewer，不得重跑已完成 worker");
  assert.equal(reviewerCalls, 2);
  assert.equal(recovered.items[0].attempts.length, 1);
  assert.equal(recovered.items[0].reviewRecoveryCount, 0, "审核成功应清零审核恢复预算");
  await coordinator.dispose();
  rmSync(work, { recursive: true, force: true });
}

// cancelling 必须真正中止 reviewer；即使测试 reviewer 忽略 signal 后晚返回，也不得标 verified。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-review-cancel-race-"));
  QueueStore.create(work, contractSpec({ semanticReviewPolicy: "always" }), [{ sourceKey: "row-1", payload: { id: 1 } }], { queueId: "review-cancel-race" });
  let workerCalls = 0;
  let reviewSignal;
  let resolveReview;
  const coordinator = new QueueCoordinator({
    cwd: work,
    queueId: "review-cancel-race",
    tickMs: 2,
    limiter: fastLimiter(),
    reviewer: {
      review: (_input, signal) => {
        reviewSignal = signal;
        return new Promise((resolve) => { resolveReview = resolve; });
      },
    },
    workerFactory: (options) => ({
      run: async () => {
        workerCalls++;
        return { result: validResult(options), rawText: "", sessionId: options.attemptId, promptHash: `p-${options.attemptId}` };
      },
      abort: async () => {},
    }),
  });
  await coordinator.start();
  await waitFor(() => coordinator.getSnapshot().items[0].status, "reviewing");
  await coordinator.cancel();
  assert.equal(reviewSignal?.aborted, true, "cancel 必须把 AbortSignal 传到 reviewer");
  resolveReview({ verdict: "approved", reason: "这是一个故意晚到的审批结论", evidence: "此结论在取消之后才返回，不应生效" });
  await waitFor(() => coordinator.getSnapshot().state, "cancelled");
  assert.equal(coordinator.getSnapshot().items[0].status, "cancelled");
  assert.equal(workerCalls, 1);
  await coordinator.dispose();
  rmSync(work, { recursive: true, force: true });
}

// immediate pause 中止 reviewer 后保留已落盘 worker 结果；resume 只重跑 reviewer。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-review-pause-race-"));
  QueueStore.create(work, contractSpec({ semanticReviewPolicy: "always" }), [{ sourceKey: "row-1", payload: { id: 1 } }], { queueId: "review-pause-race" });
  let workerCalls = 0;
  let reviewerCalls = 0;
  let firstSignal;
  let resolveFirstReview;
  const coordinator = new QueueCoordinator({
    cwd: work,
    queueId: "review-pause-race",
    tickMs: 2,
    limiter: fastLimiter(),
    reviewer: {
      review: (_input, signal) => {
        reviewerCalls++;
        if (reviewerCalls === 1) {
          firstSignal = signal;
          return new Promise((resolve) => { resolveFirstReview = resolve; });
        }
        return Promise.resolve({ verdict: "approved", reason: "恢复后复核的结果与合同要求一致", evidence: "只读取已落盘结果与校验报告" });
      },
    },
    workerFactory: (options) => ({
      run: async () => {
        workerCalls++;
        return { result: validResult(options), rawText: "", sessionId: options.attemptId, promptHash: `p-${options.attemptId}` };
      },
      abort: async () => {},
    }),
  });
  await coordinator.start();
  await waitFor(() => coordinator.getSnapshot().items[0].status, "reviewing");
  await coordinator.pause("immediate");
  assert.equal(firstSignal?.aborted, true, "immediate pause 必须中止 reviewer");
  resolveFirstReview({ verdict: "approved", reason: "这是暂停后晚到的结论，必须被丢弃", evidence: "晚到结论不能穿过暂停状态门" });
  await waitFor(() => coordinator.getSnapshot().state, "paused");
  const pausedItem = coordinator.getSnapshot().items[0];
  assert.equal(pausedItem.status, "retry_wait");
  assert.equal(pausedItem.pendingReviewAttemptId, pausedItem.attempts[0].id);
  await coordinator.resume();
  const done = await coordinator.waitForSettled(5_000);
  assert.equal(done.state, "completed");
  assert.equal(workerCalls, 1, "暂停恢复不得重跑 worker");
  assert.equal(reviewerCalls, 2);
  assert.equal(done.items[0].attempts.length, 1);
  await coordinator.dispose();
  rmSync(work, { recursive: true, force: true });
}

// 用户取消 retry_wait 时必须立即终止等待，不得在定时器下一轮悄悄重启。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-cancel-wait-"));
  QueueStore.create(work, contractSpec(), [{ sourceKey: "row-1", payload: { id: 1 } }], { queueId: "cancel-wait" });
  let calls = 0;
  const coordinator = new QueueCoordinator({
    cwd: work,
    queueId: "cancel-wait",
    tickMs: 2,
    transientRetryDelayMs: () => 60_000,
    limiter: fastLimiter(),
    reviewer: { review: async () => { throw new Error("never 模式不应调用 reviewer"); } },
    workerFactory: () => ({ run: async () => { calls++; throw new Error("network timeout"); }, abort: async () => {} }),
  });
  await coordinator.start();
  await waitFor(() => coordinator.getSnapshot().items[0].status, "retry_wait");
  await coordinator.cancel();
  assert.equal(coordinator.getSnapshot().state, "cancelled");
  await delay(20);
  assert.equal(calls, 1);
  assert.equal(coordinator.getSnapshot().items[0].status, "cancelled");
  await coordinator.dispose();
  rmSync(work, { recursive: true, force: true });
}

// 普通可恢复错误耗尽自动预算后进入 needs_attention；用户点“重试可恢复项”必须真正重新入队。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-resume-"));
  QueueStore.create(work, contractSpec({ maxTransientRetries: 0 }), [{ sourceKey: "row-1", payload: { id: 1 } }], { queueId: "resume" });
  let calls = 0;
  const idempotencyKeys = [];
  const coordinator = new QueueCoordinator({
    cwd: work,
    queueId: "resume",
    tickMs: 2,
    limiter: fastLimiter(),
    reviewer: { review: async () => { throw new Error("never 模式不应调用 reviewer"); } },
    workerFactory: (options) => ({
      async run() {
        calls++;
        idempotencyKeys.push(queueItemIdempotencyKey(options.contract, options.item));
        if (calls === 1) throw new Error("network timeout");
        return { result: validResult(options), rawText: "", sessionId: options.attemptId, promptHash: `p-${options.attemptId}` };
      },
      async abort() {},
    }),
  });
  await coordinator.start();
  await waitFor(() => coordinator.getSnapshot().state, "needs_attention");
  assert.equal(coordinator.getSnapshot().items[0].lastError.retryable, true);
  const blockedItem = coordinator.getSnapshot().items[0];
  await coordinator.retryItem(blockedItem.id);
  await coordinator.resume();
  const done = await coordinator.waitForSettled(5_000);
  assert.equal(done.state, "completed");
  assert.equal(done.items[0].attempts.length, 2);
  assert.notEqual(idempotencyKeys[0], idempotencyKeys[1], "用户明确 retryItem 后才轮换幂等键代际");
  await coordinator.dispose();
  rmSync(work, { recursive: true, force: true });
}

// 第一次结构化结果错误，自动生成新 session 重试；第二次通过。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-retry-"));
  QueueStore.create(work, contractSpec(), [{ sourceKey: "row-1", payload: { id: 1 } }], { queueId: "retry" });
  const coordinator = new QueueCoordinator({
    cwd: work,
    queueId: "retry",
    tickMs: 5,
    limiter: new ProviderLimiter("retry", { configuredConcurrency: 1 }),
    reviewer: { review: async () => { throw new Error("never 模式不应调用 reviewer"); } },
    workerFactory: (options) => ({
      async run() {
        const result = validResult(options);
        if (options.item.attempts.length === 1) result.contractHash = "wrong";
        return { result, rawText: "", sessionId: options.attemptId, promptHash: `p-${options.attemptId}` };
      },
      async abort() {},
    }),
  });
  await coordinator.start();
  const done = await coordinator.waitForSettled(5_000);
  assert.equal(done.state, "completed");
  assert.equal(done.items[0].attempts.length, 2);
  assert.match(done.items[0].attempts[0].error.message, /contractHash/);
  await coordinator.dispose();
  rmSync(work, { recursive: true, force: true });
}

// 立即暂停会 abort 当前 Item，并把它放回 retry_wait；恢复后可继续。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-pause-"));
  QueueStore.create(work, contractSpec(), [{ sourceKey: "row-1", payload: { id: 1 } }], { queueId: "pause" });
  let rejectRun;
  const coordinator = new QueueCoordinator({
    cwd: work,
    queueId: "pause",
    tickMs: 5,
    limiter: new ProviderLimiter("pause", { configuredConcurrency: 1 }),
    reviewer: { review: async () => { throw new Error("never 模式不应调用 reviewer"); } },
    workerFactory: () => ({
      run: () => new Promise((_resolve, reject) => { rejectRun = reject; }),
      abort: async () => rejectRun?.(new Error("QueueItem 已取消")),
    }),
  });
  await coordinator.start();
  await waitFor(() => coordinator.getSnapshot().items[0].status, "running");
  await coordinator.pause("immediate");
  await waitFor(() => coordinator.getSnapshot().state, "paused");
  assert.equal(coordinator.getSnapshot().items[0].status, "retry_wait");
  await coordinator.dispose();
  rmSync(work, { recursive: true, force: true });
}

// needs_attention 里的最后一个阻塞项经用户明确放行后，队列必须自动收口，不能永远卡在“需要处理”。
{
  const work = mkdtempSync(join(tmpdir(), "gm-queue-waive-"));
  QueueStore.create(work, contractSpec({ maxTransientRetries: 0 }), [{ sourceKey: "row-1", payload: { id: 1 } }], { queueId: "waive" });
  const coordinator = new QueueCoordinator({
    cwd: work,
    queueId: "waive",
    tickMs: 5,
    limiter: new ProviderLimiter("waive", { configuredConcurrency: 1 }),
    reviewer: { review: async () => { throw new Error("never 模式不应调用 reviewer"); } },
    workerFactory: () => ({ run: async () => { throw new Error("不可恢复的业务错误"); }, abort: async () => {} }),
  });
  await coordinator.start();
  await waitFor(() => coordinator.getSnapshot().state, "needs_attention");
  assert.equal(coordinator.getSnapshot().items[0].status, "blocked");
  await coordinator.waiveItem("item-000001", "用户已人工核对并接受此条缺失");
  assert.equal(coordinator.getSnapshot().state, "completed_with_waivers");
  await coordinator.dispose();
  rmSync(work, { recursive: true, force: true });
}

console.log("✅ QueueCoordinator：20 次统一重试、启动失败落盘、监督隔离、取消等待与状态聚合通过");
