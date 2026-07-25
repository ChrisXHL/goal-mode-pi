import assert from "node:assert/strict";
import { modelCompactionPolicy } from "../src/compaction-policy.ts";

const short = modelCompactionPolicy(
	{ id: "short-32k", contextWindow: 32_000, maxTokens: 8_192 },
	{ tokens: 16_000, contextWindow: 32_000, percent: 50 },
	65,
);
assert.ok(short);
assert.equal(short.triggerTokens, 15_616, "短窗口必须为单轮输出和安全余量提前留位，不能机械等到 65%");
assert.equal(short.shouldCompact, true);

const ark = modelCompactionPolicy(
	{ id: "ark-code-latest", contextWindow: 128_000, maxTokens: 16_384 },
	{ tokens: 86_239, contextWindow: 128_000, percent: 67.374 },
	65,
);
assert.ok(ark);
assert.equal(ark.triggerTokens, 83_200);
assert.equal(ark.shouldCompact, true, "截图中的 128K 模型在 86K 时就应进入安全压缩流程");

const long = modelCompactionPolicy(
	{ id: "long-1m", contextWindow: 1_000_000, maxTokens: 32_768 },
	{ tokens: 500_000, contextWindow: 1_000_000, percent: 50 },
	65,
);
assert.ok(long);
assert.equal(long.triggerTokens, 650_000, "长窗口模型仍按自身窗口比例工作，不能套短模型绝对 token 阈值");
assert.equal(long.shouldCompact, false);

const switched = modelCompactionPolicy(
	{ id: "switched-128k", contextWindow: 128_000, maxTokens: 16_384 },
	{ tokens: 90_000, contextWindow: 1_000_000, percent: 9 },
	65,
);
assert.equal(switched?.contextWindow, 128_000, "模型切换后以当前模型元数据为准，不能沿用旧 usage 窗口");
assert.equal(switched?.shouldCompact, true);

console.log("✅ 模型上下文策略：短/长窗口、输出预留与运行时切模均使用当前模型预算");
