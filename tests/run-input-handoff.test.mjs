import assert from "node:assert/strict";
import { PendingRunInputHandoff } from "../src/run-input-handoff.ts";

let now = 1_000;
const handoff = new PendingRunInputHandoff({ ttlMs: 100, dedupeTtlMs: 1_000, now: () => now });
const first = Symbol("first");
const second = Symbol("second");
const third = Symbol("third");

assert.equal(handoff.claim("run-a", "/work", first), "");
handoff.append("run-a", "/work", first, "尚未送达");
assert.equal(handoff.claim("run-a", "/work", second), "尚未送达", "下一代连接必须同步接管 ready 前输入");

// 迟到的 loser 无权消费 winner 已接管的文本。
handoff.consume("run-a", first, "尚未送达");
handoff.append("run-a", "/work", second, " + 新输入");
handoff.consume("run-a", second, "尚未送达");
assert.equal(handoff.claim("run-a", "/work", third), " + 新输入", "只能消费已真正交给 PTY 的前缀");
handoff.consume("run-a", third, " + 新输入");
assert.equal(handoff.claim("run-a", "/work", Symbol("fourth")), "");

handoff.append("run-expired", "/work", first, "过期输入");
now += 101;
assert.equal(handoff.claim("run-expired", "/work", second), "过期输入", "活连接的未交付输入不能被 TTL 静默删除");
handoff.release("run-expired", second);
now += 101;
assert.equal(handoff.claim("run-expired", "/work", third), "", "连接断开且超出恢复窗口后才能清理交接输入");

handoff.append("run-cwd", "/work-a", first, "项目 A");
assert.equal(handoff.claim("run-cwd", "/work-b", second), "", "runToken 复用时不得跨项目转移输入");
assert.equal(handoff.hasCwdConflict("run-cwd", "/work-b"), true, "跨项目复用必须可在创建 PTY 前被拒绝");
handoff.append("run-cwd", "/work-b", second, "项目 B");
assert.deepEqual(handoff.acceptInput("run-cwd", "/work-b", second, "cross-cwd", "项目 B"), { status: "rejected", reason: "owner" });
assert.equal(handoff.claim("run-cwd", "/work-a", third), "项目 A", "冲突请求不能删除或覆盖原项目待交接输入");

const longInput = "x".repeat(70_000);
handoff.append("run-long", "/work", first, longInput);
assert.equal(handoff.claim("run-long", "/work", second).length, 65_536, "交接槽必须有内存上限");
handoff.clear("run-long", second);
assert.equal(handoff.claim("run-long", "/work", third), "", "完整批次交付后不得残留截断文本并在下次重复");

// 带客户端编号的输入在 ACK 丢失后会原编号重发：服务端只能交付一次，但仍须再次 ACK。
const reliableFirst = Symbol("reliable-first");
const reliableSecond = Symbol("reliable-second");
const reliableThird = Symbol("reliable-third");
assert.deepEqual(handoff.acceptInput("run-reliable", "/work", reliableFirst, "browser-a-1", "请执行\r"), { status: "accepted" });
assert.deepEqual(handoff.pendingInputs("run-reliable", reliableFirst), [
  { clientInputId: "browser-a-1", text: "请执行\r" },
]);
handoff.claim("run-reliable", "/work", reliableSecond);
assert.deepEqual(
  handoff.acceptInput("run-reliable", "/work", reliableSecond, "browser-a-1", "请执行\r"),
  { status: "duplicate" },
  "ACK 丢失后的重发必须命中同一编号",
);
assert.equal(handoff.pendingInputs("run-reliable", reliableSecond).length, 1, "重发不能产生第二份 PTY 输入");
handoff.markDelivered("run-reliable", reliableSecond, "browser-a-1");
assert.equal(handoff.pendingInputs("run-reliable", reliableSecond).length, 0);
handoff.claim("run-reliable", "/work", reliableThird);
assert.deepEqual(
  handoff.acceptInput("run-reliable", "/work", reliableThird, "browser-a-1", "请执行\r"),
  { status: "duplicate" },
  "输入已交给 PTY 后仍要保留短期墓碑，防止 ACK 丢失造成重复外部写",
);
assert.equal(handoff.pendingInputs("run-reliable", reliableThird).length, 0, "已交付编号重发只能再次确认，不能再次排队");
assert.deepEqual(
  handoff.acceptInput("run-reliable", "/work", reliableThird, "browser-a-1", "被篡改的内容"),
  { status: "rejected", reason: "id_conflict" },
  "同一编号内容冲突时必须拒绝",
);
assert.deepEqual(
  handoff.acceptInput("run-reliable", "/work", reliableSecond, "browser-a-2", "迟到旧连接"),
  { status: "rejected", reason: "owner" },
  "迟到旧连接无权向已接管的 runToken 追加输入",
);

const bounded = new PendingRunInputHandoff({ maxPendingInputBytes: 4 });
assert.deepEqual(bounded.acceptInput("run-cap", "/work", first, "cap-1", "1234"), { status: "accepted" });
assert.deepEqual(bounded.acceptInput("run-cap", "/work", first, "cap-2", "5"), { status: "rejected", reason: "capacity" });

// A 断线后用户从历史用新 token B 打开同一 session：未 ACK 帧和已交付墓碑
// 都必须随 session 转移，不能遗留在 A 的 runToken 槽。
const sessionA = Symbol("session-a");
const sessionB = Symbol("session-b");
const sessionC = Symbol("session-c");
handoff.claim("run-session-a", "/work", sessionA);
assert.deepEqual(handoff.bindSession("run-session-a", "/work", sessionA, "session-shared"), { status: "bound", text: "" });
assert.deepEqual(handoff.acceptInput("run-session-a", "/work", sessionA, "shared-1", "不能丢\r"), { status: "accepted" });
handoff.release("run-session-a", sessionA);
handoff.claim("run-session-b", "/work", sessionB);
assert.deepEqual(handoff.bindSession("run-session-b", "/work", sessionB, "session-shared"), { status: "bound", text: "" });
assert.deepEqual(handoff.pendingInputs("run-session-b", sessionB), [{ clientInputId: "shared-1", text: "不能丢\r" }]);
assert.deepEqual(handoff.pendingInputs("run-session-a", sessionA), [], "旧 token 在 session 转交后不能继续拥有帧");
handoff.markDelivered("run-session-b", sessionB, "shared-1");
handoff.release("run-session-b", sessionB);

now += 101; // 已超过普通断线 TTL，但仍在较长的 delivered 去重窗口内。
handoff.claim("run-session-c", "/work", sessionC);
assert.deepEqual(handoff.bindSession("run-session-c", "/work", sessionC, "session-shared"), { status: "bound", text: "" });
assert.deepEqual(handoff.acceptInput("run-session-c", "/work", sessionC, "shared-1", "不能丢\r"), { status: "duplicate" });
assert.equal(handoff.pendingInputs("run-session-c", sessionC).length, 0, "ACK 丢失后的长退避重连不能再次写入 PTY");

console.log("✅ 冷启动输入交接：ACK 去重、连续断线、owner CAS、部分消费、TTL 与项目隔离通过");
