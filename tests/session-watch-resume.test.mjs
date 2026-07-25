// 续接会话不能重放旧 user 消息：node --experimental-strip-types tests/session-watch-resume.test.mjs
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionWatch, visibleUserText } from "../src/session-watch.ts";

const work = mkdtempSync(join(tmpdir(), "gm-watch-resume-"));
const dir = join(work, "session");
mkdirSync(dir);
const file = join(dir, "chat.jsonl");
const msg = (role, text, stopReason) => JSON.stringify({ type: "message", message: { role, ...(stopReason ? { stopReason } : {}), content: [{ type: "text", text }] } }) + "\n";
const cleaned = visibleUserText('<skill name="demo">自动注入规则</skill>\n\n这是用户真正的问题');
writeFileSync(file, msg("user", "旧问题") + msg("assistant", "旧回答"));

const watch = new SessionWatch(dir);
const users = [];
const cancellations = [];
const failures = [];
const turns = [];
const bashEvents = [];
watch.on("user-task", (t) => users.push(t));
watch.on("bash-start", (event) => bashEvents.push(["start", event.executionId, event.command]));
watch.on("bash-end", (event) => bashEvents.push(["end", event.executionId, event.command]));
watch.on("bash-recorded", (event) => bashEvents.push(["recorded", event.command]));
watch.on("turn-cancelled", (reason) => cancellations.push(reason));
watch.on("turn-failed", (reason) => failures.push(reason));
watch.on("turn-end", (text) => turns.push(text));
watch.start({ fromEnd: true });
await new Promise((r) => setTimeout(r, 550));
const oldSkipped = users.length === 0;
appendFileSync(file, msg("user", "续接后的新问题"));
await new Promise((r) => setTimeout(r, 650));
watch.stop();

// 取消前即使已有部分文本，也不能再被当作正常 turn-end 交给监督。
watch.handleLine(JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "未完成内容" }] } }));
watch.handleLine(JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "aborted", errorMessage: "用户取消", content: [] } }));
watch.onIdle();
const cancelSeen = cancellations.length === 1 && cancellations[0] === "用户取消" && turns.length === 0;

// 网络错误可能带着半截文本落盘；它只能进入恢复链路，不能被当成交付触发监督验收。
watch.handleLine(JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "网络中断前的半截内容" }] } }));
watch.handleLine(JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "error", errorMessage: "fetch failed", content: [] } }));
watch.onIdle();
const failureSeen = failures.length === 1 && failures[0] === "fetch failed" && turns.length === 0;

watch.handleLine(JSON.stringify({ type: "custom", customType: "goal-mode-bash-start", data: { executionId: "bash-1", command: "sleep 6", at: new Date().toISOString() } }));
watch.handleLine(JSON.stringify({ type: "custom", customType: "goal-mode-bash-end", data: { executionId: "bash-1", command: "sleep 6", outcome: "success", at: new Date().toISOString() } }));
watch.handleLine(JSON.stringify({ type: "message", message: { role: "bashExecution", command: "sleep 6", timestamp: Date.now(), output: "", exitCode: 0, content: [] } }));
const bashLifecycleSeen = JSON.stringify(bashEvents) === JSON.stringify([
  ["start", "bash-1", "sleep 6"],
  ["end", "bash-1", "sleep 6"],
  ["recorded", "sleep 6"],
]);

// toolUse 后的网络/工具停顿不是一轮完成。若 length 后 3 秒内确有续写，
// 最终 stop 作为完整答复交付，不应误报截断。
watch.handleLine(msg("assistant", "工具调用前的中间说明", "toolUse").trim());
watch.onIdle();
watch.handleLine(msg("assistant", "达到上限前的半截说明", "length").trim());
watch.handleLine(msg("assistant", "压缩续跑后的最终答复", "stop").trim());
watch.onIdle();
const finalStopDelivered = turns.length === 1
  && turns[0].includes("压缩续跑后的最终答复")
  && !turns[0].includes("输出被当前模型");

// 若 length 后文件真正静默，Pi 不会自动续跑；必须把“不完整”事实交给监督，
// 否则监督端永远等不到 turn-end。
watch.handleLine(msg("assistant", "第二次达到上限前的进度", "length").trim());
watch.onIdle();
const truncatedDelivered = turns.length === 2
  && turns[1].includes("输出被当前模型的单轮最大输出 token 限制截断")
  && turns[1].includes("第二次达到上限前的进度");

const newSeenOnce = users.length === 1 && users[0] === "续接后的新问题";
const skillStripped = cleaned === "这是用户真正的问题";

// “复用未互动会话”目录起初没有 jsonl；Pi 会在用户首次提交后才创建它。
// 此时 fromEnd 只能跳过启动时已有的历史，不能吞掉这条首个任务。
const emptyDir = join(work, "empty-session");
mkdirSync(emptyDir);
const freshFile = join(emptyDir, "first-turn.jsonl");
const freshWatch = new SessionWatch(emptyDir);
const freshUsers = [];
freshWatch.on("user-task", (t) => freshUsers.push(t));
freshWatch.start({ fromEnd: true });
await new Promise((r) => setTimeout(r, 550));
writeFileSync(freshFile, msg("user", "空会话里的第一个真实任务"));
await new Promise((r) => setTimeout(r, 650));
freshWatch.stop();
const firstTaskSeen = freshUsers.length === 1 && freshUsers[0] === "空会话里的第一个真实任务";

rmSync(work, { recursive: true, force: true });
if (!oldSkipped || !newSeenOnce || !skillStripped || !cancelSeen || !failureSeen || !bashLifecycleSeen || !finalStopDelivered || !truncatedDelivered || !firstTaskSeen) {
	console.error("❌ 续接/取消/压缩监听失败", { oldSkipped, users, skillStripped, cancellations, failures, bashEvents, turns, finalStopDelivered, truncatedDelivered, freshUsers });
  process.exit(1);
}
console.log("✅ 续接监听：旧消息不重放；空会话首任务不会丢；输出截断会明确交给监督续跑");
