import assert from "node:assert/strict";
import { MAX_AGENT_RETRIES } from "../src/retry-policy.ts";
import { startSupervisorWithRetry } from "../src/supervisor-start-retry.ts";

const fast = { transientBaseDelayMs: 1, transientMaxDelayMs: 1, rateLimitBaseDelayMs: 1, rateLimitMaxDelayMs: 1 };

{
  let calls = 0;
  const result = await startSupervisorWithRetry(async () => {
    calls++;
    if (calls <= MAX_AGENT_RETRIES) throw new Error("ECONNRESET");
  }, fast);
  assert.deepEqual(result, { ok: true, retries: MAX_AGENT_RETRIES });
  assert.equal(calls, MAX_AGENT_RETRIES + 1, "监督初始化应允许首次请求后再重试 20 次");
}

{
  let calls = 0;
  const result = await startSupervisorWithRetry(async () => {
    calls++;
    throw new Error("HTTP 503");
  }, fast);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "exhausted");
  assert.equal(calls, MAX_AGENT_RETRIES + 1, "第 21 次仍失败后必须收口，不能永久等待");
}

{
  let calls = 0;
  const result = await startSupervisorWithRetry(async () => {
    calls++;
    throw new Error("401 unauthorized");
  }, fast);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "not_retryable");
  assert.equal(calls, 1, "鉴权错误不能反复重试");
}

{
  const controller = new AbortController();
  let calls = 0;
  const resultPromise = startSupervisorWithRetry(async () => {
    calls++;
    throw new Error("socket closed");
  }, { ...fast, transientBaseDelayMs: 100, transientMaxDelayMs: 100, signal: controller.signal });
  setTimeout(() => controller.abort(), 5);
  const result = await resultPromise;
  assert.equal(result.ok, false);
  assert.equal(result.reason, "cancelled");
  assert.equal(calls, 1, "暂停期间必须立即取消初始化退避");
}

{
  const controller = new AbortController();
  const resultPromise = startSupervisorWithRetry(() => new Promise(() => {}), {
    ...fast, signal: controller.signal, attemptTimeoutMs: 10_000,
  });
  setTimeout(() => controller.abort(), 5);
  const result = await resultPromise;
  assert.equal(result.ok, false);
  assert.equal(result.reason, "cancelled", "当前 start 永不返回时，AbortSignal 也必须立即释放宿主");
}

{
  let calls = 0;
  let attemptSignal;
  const result = await startSupervisorWithRetry((signal) => {
    calls++;
    attemptSignal = signal;
    return new Promise(() => {});
  }, { ...fast, maxRetries: 1, attemptTimeoutMs: 5, abortSettleTimeoutMs: 5 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "unsafe_to_retry");
  assert.equal(attemptSignal.aborted, true, "单次超时必须向真实初始化传入取消信号");
  assert.equal(calls, 1, "底层无视取消时不得叠加第二个悬挂初始化");
}

{
  let calls = 0;
  const result = await startSupervisorWithRetry((signal) => {
    calls++;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("initialization aborted")), { once: true }));
  }, { ...fast, maxRetries: 1, attemptTimeoutMs: 5, abortSettleTimeoutMs: 20 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "exhausted");
  assert.equal(calls, 2, "底层确认已取消时，超时应继续消耗同一重试预算");
}

console.log("✅ 监督初始化：首次 + 20 次、取消传递与单航班收口通过");
