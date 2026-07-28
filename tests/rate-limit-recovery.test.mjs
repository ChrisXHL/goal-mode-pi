import assert from "node:assert/strict";
import {
  EXECUTOR_RECOVERY_PROMPT,
  RateLimitRecovery,
  RATE_LIMIT_RESUME_PROMPT,
} from "../src/rate-limit-recovery.ts";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, message) => {
  const deadline = Date.now() + 500;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(message);
    await delay(2);
  }
};
const waits = [];
const retries = [];
const recovery = new RateLimitRecovery({
  onWait: (delayMs, attempt, requestId, error) =>
    waits.push({ delayMs, attempt, requestId, category: error.category }),
  onRetry: (attempt) => retries.push(attempt),
}, {
  baseDelayMs: 5,
  maxDelayMs: 20,
  transientBaseDelayMs: 2,
  transientMaxDelayMs: 8,
});

recovery.observeTerminal("Error: 429 Requests are too frequent. Request id: req-123\r\n");
assert.equal(waits.length, 0, "Pi 自带重试尚未结束时不能抢着重复提交");
recovery.observeTerminal("Error: Retry failed after 1 attempts: Retry cancelled\r\n");
assert.deepEqual(waits, [{ delayMs: 5, attempt: 1, requestId: "req-123", category: "rate_limit" }]);
await waitFor(() => retries.length === 1, "429 恢复未执行");
assert.deepEqual(retries, [1]);

recovery.observeTerminal("429 rate limit\nRetry failed after 3 attempts\n");
assert.equal(waits.at(-1).delayMs, 10, "连续限流应指数退避");
recovery.cancel();
await delay(12);
assert.deepEqual(retries, [1], "用户 Esc 后计划中的自动恢复必须取消");
recovery.observeTerminal("429 rate limit\nRetry failed after 3 attempts\n");
await delay(8);
assert.deepEqual(retries, [1], "取消后不能被迟到的终端错误重新唤醒");

recovery.reset();
recovery.observeTerminal("\u001b[31m429 too many requests\u001b[0m\nRetry failed after 3 attempts\n");
await waitFor(() => retries.length === 2, "reset 后的 429 恢复未执行");
assert.deepEqual(retries, [1, 1], "下一条真实用户任务应重新允许恢复，且退避代际重置");
recovery.reset();
recovery.observeTerminal("Auto-compaction failed: Summarization failed: 429 Requests are too frequent\n");
await waitFor(() => retries.length === 3, "压缩阶段的 429 恢复未执行");
assert.deepEqual(retries, [1, 1, 1], "429 导致的压缩失败也必须从原任务断点恢复");

recovery.reset();
recovery.observeTerminal("HTTP 503 Service unavailable: socket closed\n");
assert.equal(waits.at(-1).category, "rate_limit", "普通错误也必须等待最终失败，不能在内层重试时抢跑");
recovery.observeTerminal("Retry failed after 2 attempts: Retry cancelled\n");
assert.equal(waits.at(-1).category, "transient");
assert.equal(waits.at(-1).delayMs, 2, "5xx/network/socket 应采用较短退避");
await waitFor(() => retries.length === 4, "503 恢复未执行");

recovery.reset();
const waitsBeforeNormalOutput = waits.length;
assert.equal(
  recovery.observeTerminal("已停止后续写入，保留失败信息，未重试失败请求。\nrecord_task_fact\n"),
  false,
  "执行端正常汇报中的“重试失败”不能被当成 Pi 最终失败",
);
assert.equal(
  recovery.observeTerminal("当前压缩失败的旧日志仅供说明，任务仍由监督端继续核对。\n"),
  false,
  "自然语言中的“压缩失败”不能触发终端恢复",
);
assert.equal(waits.length, waitsBeforeNormalOutput, "普通任务输出不得创建恢复计时器");

recovery.reset();
assert.equal(
  recovery.observeTerminal("Error: Retry failed after 2 attempts: an unclassified provider failure\n"),
  false,
  "PTY 中没有可证明网络根因的 unknown 最终失败不得终止会话",
);
assert.equal(waits.length, waitsBeforeNormalOutput);

recovery.reset();
assert.equal(recovery.observeError(new Error("TLS handshake timeout")), true);
assert.equal(waits.at(-1).category, "transient");
await waitFor(() => retries.length === 5, "结构化 TLS 错误恢复未执行");

const exhaustedRetries = [];
const exhaustedWaits = [];
const giveUps = [];
// 显式缩小为 5 次，快速验证“自定义预算也会精确收口”；生产默认由统一常量设为 20。
const bounded = new RateLimitRecovery(
  {
    onWait: (delayMs, attempt, _requestId, error) =>
      exhaustedWaits.push({ delayMs, attempt, category: error.category }),
    onRetry: (attempt) => exhaustedRetries.push(attempt),
    onGiveUp: (attempts, error, reason) => giveUps.push({ attempts, category: error.category, reason }),
  },
  { maxRetries: 5, transientBaseDelayMs: 1, transientMaxDelayMs: 1 },
);
for (let attempt = 1; attempt <= 5; attempt++) {
  assert.equal(bounded.observeError(Object.assign(new Error("socket disconnected"), { code: "ECONNRESET" })), true);
  await waitFor(() => exhaustedRetries.length === attempt, `第 ${attempt} 次外层恢复未执行`);
}
assert.deepEqual(exhaustedRetries, [1, 2, 3, 4, 5]);
assert.equal(exhaustedWaits.length, 5);
assert.equal(bounded.observeError(new Error("HTTP 503 Service unavailable")), false);
assert.deepEqual(giveUps, [{ attempts: 5, category: "transient", reason: "exhausted" }]);

assert.match(RATE_LIMIT_RESUME_PROMPT, /继续上一条尚未完成的用户任务/);
assert.equal(RATE_LIMIT_RESUME_PROMPT, EXECUTOR_RECOVERY_PROMPT, "旧导出必须保持兼容");
assert.match(RATE_LIMIT_RESUME_PROMPT, /避免重复已完成动作/);
console.log("✅ 外层恢复：429/5xx/network/TLS/socket、可配置预算、断点续跑与 Esc 取消通过");
