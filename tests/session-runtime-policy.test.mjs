import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { shouldAutoStopSettledQueueRuntime } from "../src/session-runtime-policy.ts";

const queueHash = "a".repeat(48);

test("监督确认完成后只自动收口 Queue 启动的原始 runtime", () => {
	assert.equal(shouldAutoStopSettledQueueRuntime(
		`queue-run-${queueHash}`,
		`queue-${queueHash}`,
		"reached",
	), true);
	assert.equal(shouldAutoStopSettledQueueRuntime(
		`queue-run-${queueHash}`,
		`queue-${queueHash}`,
		"halted",
	), true, "监督已形成明确暂停终态时也必须释放 Queue runtime");
	assert.equal(shouldAutoStopSettledQueueRuntime(
		"82be86e7-f732-4605-822c-df73e707aa76",
		`queue-${queueHash}`,
		"reached",
	), false, "用户从历史重开的 Queue session 使用普通 runToken，应允许继续对话");
	assert.equal(shouldAutoStopSettledQueueRuntime(
		`queue-run-${queueHash}`,
		"82be86e7-f732-4605-822c-df73e707aa76",
		"reached",
	), false, "普通会话不能被 Queue 生命周期策略停止");
});

test("服务端先持久化完成态，再异步收口 Queue runtime", () => {
	const source = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
	const start = source.indexOf('if (e.kind === "objective")');
	const end = source.indexOf("\n\t});", start);
	assert.ok(start >= 0 && end > start, "应存在 objective 收口处理器");
	const handler = source.slice(start, end);
	const persistedAt = handler.indexOf("setSessionStatus(");
	const releaseAt = handler.indexOf("releaseQueueSlotAfterSupervisorSettles()");
	const policyAt = handler.indexOf("shouldAutoStopSettledQueueRuntime(");
	const deferredAt = handler.indexOf("setImmediate(");
	const stopAt = handler.indexOf('requestRuntimeStop!(false, 1000, "queue-session-settled")');
	assert.ok(
		persistedAt >= 0
			&& releaseAt > persistedAt
			&& policyAt > releaseAt
			&& deferredAt > policyAt
			&& stopAt > deferredAt,
		"必须先落完成历史并释放监督槽，再在监听器返回后停止 Queue runtime",
	);
});
