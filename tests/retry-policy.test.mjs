import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import {
  MAX_AGENT_RETRIES,
  RetryFailureBudget,
  RetryController,
  classifyRetryError,
  createCompactionRetryStreamFn,
  createAgentRetrySettingsManager,
  installAgentRetryBackoff,
  installAgentRetryClassifier,
  installCompactionRetry,
  retryDelayMs,
} from "../src/retry-policy.ts";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, message) => {
  const deadline = Date.now() + 500;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(message);
    await delay(2);
  }
};

assert.equal(MAX_AGENT_RETRIES, 20);

// 预算必须能跨 WebSocket/进程转移：旧连接已失败 18 次，新连接只剩 3 次请求（第 21 条 error 收口）。
{
  const beforeDisconnect = new RetryFailureBudget();
  assert.deepEqual(Array.from({ length: 18 }, () => beforeDisconnect.noteFailure()), Array(18).fill(false));
  const afterReconnect = new RetryFailureBudget(beforeDisconnect.failures);
  assert.deepEqual([1, 2, 3].map(() => afterReconnect.noteFailure()), [false, false, true]);
  assert.equal(afterReconnect.failures, 21);
  afterReconnect.reset();
  assert.equal(afterReconnect.failures, 0);
}

// 依赖包 0.80.2 原生正则漏掉的裸网络错误，监督/Reviewer 仍必须进入同一 20 次重试。
{
  const session = {
    _isRetryableError: () => false,
  };
  installAgentRetryClassifier(session);
  for (const errorMessage of [
    "WebSocket error",
    "ECONNRESET",
    "EAI_AGAIN",
    "ENOTFOUND",
    "ECONNABORTED",
    "ENETDOWN",
    "EHOSTDOWN",
    "TLS handshake failed",
    "socket closed",
    "connection reset by peer",
  ]) {
    assert.equal(session._isRetryableError({ stopReason: "error", errorMessage }), true, errorMessage);
  }
  assert.equal(session._isRetryableError({ stopReason: "error", errorMessage: "401 unauthorized" }), false);
  const installed = session._isRetryableError;
  installAgentRetryClassifier(session);
  assert.equal(session._isRetryableError, installed, "同一 session 不得重复包装分类器");

  const broadNative = { _isRetryableError: () => true };
  installAgentRetryClassifier(broadNative);
  assert.equal(
    broadNative._isRetryableError({ stopReason: "error", errorMessage: "request terminated after user cancelled" }),
    false,
    "用户取消必须压过 Pi 原生宽泛 terminated 重试规则",
  );
}

// Pi 原生 20 次指数退避会延长到数天；项目包装必须封顶，并保留取消事件语义。
{
  const events = [];
  const session = {
    _prepareRetry: async () => assert.fail("具备完整 AgentSession 形状时不得回退到无上限的原生退避"),
    settingsManager: { getRetrySettings: () => ({ enabled: true, maxRetries: MAX_AGENT_RETRIES, baseDelayMs: 2_000 }) },
    _retryAttempt: 19,
    _emit: (event) => events.push(event),
    agent: { state: { messages: [{ role: "assistant" }] } },
  };
  installAgentRetryBackoff(session, { random: () => 1 });
  const preparing = session._prepareRetry({ errorMessage: "WebSocket error" });
  await waitFor(() => !!session._retryAbortController, "第 20 次退避没有进入可取消等待");
  assert.equal(events[0].attempt, 20);
  assert.equal(events[0].maxAttempts, MAX_AGENT_RETRIES);
  assert.equal(events[0].delayMs, 30_000, "普通网络退避必须在 30 秒封顶，不能增长到数天");
  session._retryAbortController.abort();
  assert.equal(await preparing, false);
  assert.equal(session._retryAttempt, 0);
  assert.deepEqual(events.at(-1), {
    type: "auto_retry_end",
    success: false,
    attempt: 20,
    finalError: "Retry cancelled",
  });
  const installed = session._prepareRetry;
  installAgentRetryBackoff(session);
  assert.equal(session._prepareRetry, installed, "同一 session 不得叠加退避包装");
}

// Pi 0.80.2 的 compact/_runAutoCompaction/navigateTree 都直接调用 streamFn，
// 必须各自获得首次 + 20 次请求，且 operation 结束后不能污染普通 prompt 的 streamFn。
{
  let calls = 0;
  const originalStream = async () => {
    const stream = {
      transportName: "provider-stream",
      boundMethod() { return this === stream; },
      async *[Symbol.asyncIterator]() { yield { type: "start" }; },
      result: async () => {
        calls++;
        return { stopReason: "error", errorMessage: "ECONNRESET during summarization", content: [] };
      },
    };
    return stream;
  };
  const invokeSummary = async function (signal) {
    const stream = await this.agent.streamFn({}, {}, { signal });
    return stream.result();
  };
  const session = {
    agent: { streamFn: originalStream },
    compact: invokeSummary,
    _runAutoCompaction: invokeSummary,
    navigateTree: invokeSummary,
  };
  installCompactionRetry(session, {
    transientBaseDelayMs: 1,
    transientMaxDelayMs: 1,
    rateLimitBaseDelayMs: 1,
    rateLimitMaxDelayMs: 1,
  });

  const manualResult = await session.compact();
  assert.equal(manualResult.stopReason, "error");
  assert.equal(calls, MAX_AGENT_RETRIES + 1, "手动压缩首次失败后只能额外请求 20 次，不得出现第 22 次");
  assert.equal(session.agent.streamFn, originalStream, "压缩结束必须恢复普通模型 streamFn");

  calls = 0;
  await session._runAutoCompaction();
  assert.equal(calls, MAX_AGENT_RETRIES + 1, "自动压缩也必须是首次 + 20 次");

  calls = 0;
  await session.navigateTree();
  assert.equal(calls, MAX_AGENT_RETRIES + 1, "分支摘要也必须是首次 + 20 次");

  const installedCompact = session.compact;
  installCompactionRetry(session, { transientBaseDelayMs: 1, transientMaxDelayMs: 1 });
  assert.equal(session.compact, installedCompact, "同一 session 不得叠加压缩重试包装");
}

// 重试包装不能把真实 StreamFn 降级成仅 result()；属性、方法绑定和 AsyncIterable 都必须保留。
{
  const source = {
    transportName: "stream-shape",
    boundMethod() { return this === source; },
    async *[Symbol.asyncIterator]() { yield { type: "start" }; yield { type: "done" }; },
    result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "ok" }] }),
  };
  const wrapped = await createCompactionRetryStreamFn(async () => source)({}, {}, {});
  assert.equal(wrapped.transportName, "stream-shape");
  assert.equal(wrapped.boundMethod(), true, "provider stream 方法必须仍绑定原实例");
  const events = [];
  for await (const event of wrapped) events.push(event.type);
  assert.deepEqual(events, ["start", "done"], "包装后必须仍是可异步迭代的真实 stream");
  assert.equal((await wrapped.result()).stopReason, "stop");
}

// 鉴权/配置错误不重试；AbortSignal 必须在退避中立即截止，不得发迟到请求。
{
  let authCalls = 0;
  const authStream = createCompactionRetryStreamFn(
    async () => ({
      result: async () => {
        authCalls++;
        return { stopReason: "error", errorMessage: "401 invalid API key", content: [] };
      },
    }),
    { transientBaseDelayMs: 1, transientMaxDelayMs: 1 },
  );
  await (await authStream({}, {}, {})).result();
  assert.equal(authCalls, 1, "鉴权错误不得重试摘要请求");

  let cancelledCalls = 0;
  const controller = new AbortController();
  const cancellableStream = createCompactionRetryStreamFn(
    async () => ({
      result: async () => {
        cancelledCalls++;
        return { stopReason: "error", errorMessage: "socket closed", content: [] };
      },
    }),
    { transientBaseDelayMs: 100, transientMaxDelayMs: 100 },
  );
  const cancelled = (await cancellableStream({}, {}, { signal: controller.signal })).result();
  await waitFor(() => cancelledCalls === 1, "取消测试的首次摘要请求没有执行");
  controller.abort();
  assert.equal((await cancelled).stopReason, "aborted");
  await delay(120);
  assert.equal(cancelledCalls, 1, "取消退避后不得再发摘要请求");
}

const rateLimited = classifyRetryError(
  "HTTP 429 Too many requests. Retry-After: 2s. Request id: req-rate-1",
);
assert.deepEqual(
  {
    category: rateLimited.category,
    retryable: rateLimited.retryable,
    retryAfterMs: rateLimited.retryAfterMs,
    requestId: rateLimited.requestId,
  },
  { category: "rate_limit", retryable: true, retryAfterMs: 2_000, requestId: "req-rate-1" },
);
assert.equal(
  classifyRetryError({ status: 429, message: "Too many requests", response: { headers: { "retry-after": "3" } } }).retryAfterMs,
  3_000,
  "结构化 HTTP response headers 中的 Retry-After 也必须生效",
);
assert.equal(
  classifyRetryError({ status: 429, message: "Too many requests", headers: new Headers({ "retry-after-ms": "1250" }) }).retryAfterMs,
  1_250,
  "Headers 对象中的毫秒退避也必须生效",
);

for (const error of [
  { status: 503, message: "Service unavailable" },
  Object.assign(new Error("socket disconnected"), { code: "ECONNRESET" }),
  new Error("TLS handshake timeout"),
  new Error("fetch failed: other side closed"),
  new Error("provider retry delay exceeded"),
]) {
  const classified = classifyRetryError(error);
  assert.equal(classified.category, "transient", classified.message);
  assert.equal(classified.retryable, true, classified.message);
}

for (const [error, expectedCategory] of [
  [new Error("401 invalid API key"), "auth"],
  [new Error("insufficient_quota: billing balance exhausted"), "quota"],
  [Object.assign(new Error("missing config"), { code: "ENOENT" }), "configuration"],
  [new Error("AbortError: request aborted by user"), "cancelled"],
	[Object.assign(new Error("Supervisor task changed"), { code: "ABORT_ERR" }), "cancelled"],
  [new Error("business rule rejected the request"), "unknown"],
]) {
  const classified = classifyRetryError(error);
  assert.equal(classified.category, expectedCategory, classified.message);
  assert.equal(classified.retryable, false, classified.message);
}

assert.deepEqual(
  [1, 2, 3, 4].map((attempt) =>
    retryDelayMs(attempt, "transient", {
      transientBaseDelayMs: 2,
      transientMaxDelayMs: 8,
    }),
  ),
  [2, 4, 8, 8],
  "普通网络/服务错误使用短指数退避并封顶",
);
assert.equal(
  retryDelayMs(1, "rate_limit", {
    rateLimitBaseDelayMs: 10,
    rateLimitMaxDelayMs: 100,
    retryAfterMs: 75,
  }),
  75,
  "429 应尊重服务端给出的更长 Retry-After",
);

const waits = [];
const retries = [];
const giveUps = [];
const controller = new RetryController(
  {
    onWait: (attempt) => waits.push(attempt),
    onRetry: (attempt) => retries.push(attempt.attempt),
    onGiveUp: (result) => giveUps.push(result),
  },
  {
    maxRetries: MAX_AGENT_RETRIES,
    transientBaseDelayMs: 1,
    transientMaxDelayMs: 1,
  },
);

for (let attempt = 1; attempt <= MAX_AGENT_RETRIES; attempt++) {
  assert.equal(controller.schedule(new Error("ECONNRESET")), true);
  await waitFor(() => retries.length === attempt, `第 ${attempt} 次重试没有执行`);
}
assert.deepEqual(retries, Array.from({ length: MAX_AGENT_RETRIES }, (_, index) => index + 1));
assert.equal(waits.length, MAX_AGENT_RETRIES);
assert.equal(controller.schedule(new Error("HTTP 503")), false, "不得出现第 21 次外层重试");
assert.equal(giveUps.length, 1);
assert.equal(giveUps[0].reason, "exhausted");
assert.equal(giveUps[0].attempts, MAX_AGENT_RETRIES);

const cancelledRetries = [];
const cancellable = new RetryController(
  { onRetry: ({ attempt }) => cancelledRetries.push(attempt) },
  { transientBaseDelayMs: 10, transientMaxDelayMs: 10 },
);
cancellable.schedule(new Error("socket hang up"));
cancellable.cancel();
await delay(20);
assert.deepEqual(cancelledRetries, [], "取消后迟到的计时器不得重新唤醒任务");
cancellable.reset();
assert.equal(cancellable.schedule(new Error("socket hang up")), true);
await waitFor(() => cancelledRetries.length === 1, "reset 后应恢复重试能力");
assert.deepEqual(cancelledRetries, [1]);

const settingsWork = mkdtempSync(join(tmpdir(), "goal-mode-retry-settings-"));
try {
  const agentDir = join(settingsWork, "agent");
  mkdirSync(agentDir, { recursive: true });
  const settingsPath = join(agentDir, "settings.json");
  writeFileSync(
    settingsPath,
    JSON.stringify({
      retry: {
        enabled: false,
        maxRetries: 9,
        baseDelayMs: 99,
        provider: { timeoutMs: 12_345, maxRetries: 4, maxRetryDelayMs: 54_321 },
      },
    }),
  );
  const manager = createAgentRetrySettingsManager(settingsWork, { agentDir });
  assert.deepEqual(manager.getRetrySettings(), {
    enabled: true,
    maxRetries: MAX_AGENT_RETRIES,
    baseDelayMs: 2_000,
  });
  assert.deepEqual(manager.getProviderRetrySettings(), {
    timeoutMs: 12_345,
    maxRetries: 0,
    maxRetryDelayMs: 54_321,
  });

  // 真实创建链路会先由 ResourceLoader 重新加载磁盘配置；运行期的 20 次预算
  // 必须跨过这一步，也必须能跨过后续 AgentSession.reload() 使用的同一入口。
  const resourceLoader = new DefaultResourceLoader({
	cwd: settingsWork,
	agentDir,
	settingsManager: manager,
	noExtensions: true,
	noSkills: true,
	noPromptTemplates: true,
	noThemes: true,
	noContextFiles: true,
  });
  await resourceLoader.reload();
  assert.deepEqual(manager.getRetrySettings(), {
	enabled: true,
	maxRetries: MAX_AGENT_RETRIES,
	baseDelayMs: 2_000,
  });
  assert.deepEqual(manager.getProviderRetrySettings(), {
	timeoutMs: 12_345,
	maxRetries: 0,
	maxRetryDelayMs: 54_321,
  });

  await manager.reload();
  assert.deepEqual(manager.getRetrySettings(), {
	enabled: true,
	maxRetries: MAX_AGENT_RETRIES,
	baseDelayMs: 2_000,
  });
  assert.deepEqual(manager.getProviderRetrySettings(), {
	timeoutMs: 12_345,
	maxRetries: 0,
	maxRetryDelayMs: 54_321,
  });
  assert.equal(
    JSON.parse(readFileSync(settingsPath, "utf8")).retry.provider.maxRetries,
    4,
    "运行期覆盖不能污染用户 settings.json",
  );
} finally {
  rmSync(settingsWork, { recursive: true, force: true });
}

console.log("✅ 统一重试策略：错误分类、封顶退避、20 次预算、取消/reset 与 SDK 去重通过");
