import assert from "node:assert/strict";
import { InterruptedRunHandoff } from "../src/interrupted-run-handoff.ts";

let now = 1_000;
const handoff = new InterruptedRunHandoff({ ttlMs: 100, now: () => now });
const state = {
  cwd: "/work",
  sessionId: "session-a",
  turnInFlight: true,
  retryableFailures: 3,
  pendingInput: "follow-up",
  pendingEditorInput: "尚未回车",
  pendingSupervisorReview: "review",
};

const fromA = handoff.remember("run-a", state);
assert.equal(handoff.findByRunToken("run-a"), fromA);
assert.equal(handoff.findBySession("/work", "session-a"), fromA, "换 token 从历史打开也必须找到同一在途状态");

const fromB = handoff.remember("run-b", { ...state, retryableFailures: 4 });
assert.equal(handoff.findByRunToken("run-a"), undefined, "状态转交新 token 后旧 token 不能复活旧快照");
assert.equal(handoff.findBySession("/work", "session-a"), fromB);
handoff.consumeIdentity("run-b", "/work", "session-a");
assert.equal(handoff.findByRunToken("run-b"), undefined);
assert.equal(handoff.findBySession("/work", "session-a"), undefined, "新 owner 启动成功后两个索引必须原子消费");

handoff.remember("run-expired", { ...state, sessionId: "session-expired" });
now += 101;
assert.equal(handoff.findByRunToken("run-expired"), undefined);
assert.equal(handoff.findBySession("/work", "session-expired"), undefined, "过期状态不能从任一索引恢复");

console.log("✅ 会话断线交接：runToken/session 双索引、跨入口转交、CAS 消费与 TTL 通过");
