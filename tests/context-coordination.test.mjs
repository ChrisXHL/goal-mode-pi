import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { createSharedCompactionCheckpoint, markCompactionParticipant, pendingSharedCompaction, sharedCompactionAction } =
  await import(join(root, "src/context-coordination.ts"));
const work = mkdtempSync(join(tmpdir(), "gm-context-"));
mkdirSync(join(work, ".goal-mode-pi", "thinking"), { recursive: true });
writeFileSync(join(work, ".goal-mode-pi", "state.json"), JSON.stringify({
  taskId: "t1", contractVersion: 3, goal: "修复压缩联动", trueIntent: "双方不能失去共同目标",
  reasoningAudit: { userValueFunction: "稳定优先" },
  focusContract: { point: "共享一个检查点" }, progress: 60, findings: ["已定位竞态"],
}));
writeFileSync(join(work, ".goal-mode-pi", "thinking", "latest.json"), JSON.stringify({ focus: { point: "执行端当前点" } }));
writeFileSync(join(work, ".goal-mode-pi", "task-contract.json"), JSON.stringify({ taskId: "t1", version: 3, primaryGoal: "完成可回读的数据写入", requirements: ["先核验来源", "写入后必须读回"], latestRequest: "写入后必须读回" }));
writeFileSync(join(work, ".goal-mode-pi", "goal-ledger.json"), JSON.stringify({ taskId: "t1", contractVersion: 3, items: [{ id: "source", requirement: "先核验来源", doneWhen: "来源可追溯", status: "verified", evidence: "已核验" }, { id: "readback", requirement: "写入后必须读回", doneWhen: "读取与预期一致", status: "active", evidence: "" }] }));
writeFileSync(join(work, ".goal-mode-pi", "progressive-plan.json"), JSON.stringify({ taskId: "t1", contractVersion: 3, currentId: "write", items: [{ id: "write", objective: "提交写入并读回", doneWhen: "回读一致", status: "active" }] }));
writeFileSync(join(work, ".goal-mode-pi", "task-ledger.json"), JSON.stringify({ taskId: "t1", contractVersion: 3, gaps: [{ id: "api", question: "接口是否已生效", critical: true, status: "open" }], nextAction: "读取接口返回后再决定是否重试" }));

const checkpoint = createSharedCompactionCheckpoint(work, "executor");
markCompactionParticipant(work, "executor", "waiting", checkpoint);
markCompactionParticipant(work, "supervisor", "requested", checkpoint);
const merged = JSON.parse(readFileSync(join(work, ".goal-mode-pi", "context", "coordination.json"), "utf8"));
if (merged.participants.executor?.status !== "waiting" || merged.participants.supervisor?.status !== "requested") throw new Error("跨进程协调状态发生覆盖");
const received = pendingSharedCompaction(work, "supervisor");
if (received?.version !== checkpoint.version || received.trueIntent !== "双方不能失去共同目标") throw new Error("监督端没有收到同版本检查点");
if (checkpoint.goalAnchor.primaryGoal !== "完成可回读的数据写入" || checkpoint.goalAnchor.unverifiedGoalItems[0]?.id !== "readback" || checkpoint.goalAnchor.activeWorkItem?.id !== "write" || checkpoint.goalAnchor.openCriticalGaps[0]?.id !== "api" || checkpoint.goalAnchor.nextAction !== "读取接口返回后再决定是否重试") throw new Error("压缩检查点没有保留最终目标、未完成项与下一步");
if (sharedCompactionAction(false, received) !== "synchronize") throw new Error("低于本模型阈值时不应被共享请求强迫压缩");
if (sharedCompactionAction(true, received) !== "compact") throw new Error("本侧达到动态安全线时应正常压缩");
if (sharedCompactionAction(false, undefined) !== "none") throw new Error("无请求且未到线时不应动作");
markCompactionParticipant(work, "supervisor", "synchronized", checkpoint);
if (pendingSharedCompaction(work, "supervisor")) throw new Error("已完成请求不应重复消费");
console.log("✅ 上下文联动协议：共享检查点、请求消费与状态合并通过");
