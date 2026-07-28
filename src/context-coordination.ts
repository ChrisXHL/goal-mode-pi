import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadGoalLedger } from "./goal-ledger.ts";
import { loadProgressivePlan } from "./progressive-plan.ts";
import { loadTaskContract } from "./task-contract.ts";
import { loadTaskLedger } from "./task-ledger.ts";

export type CompactionParticipant = "executor" | "supervisor";
export type CompactionParticipantStatus =
	| "requested"
	| "waiting"
	| "compacting"
	| "compacted"
	| "synchronized"
	| "skipped"
	| "error";

export interface SharedCompactionCheckpoint {
	version: string;
	createdAt: string;
	initiator: CompactionParticipant;
	taskId: string;
	contractVersion: number;
	goal: string;
	latestRequest: string;
	trueIntent: string;
	reasoningAudit: unknown;
	focusContract: unknown;
	progress: number;
	findings: unknown[];
	executorFocus: unknown;
	/** 压缩后仍必须推动最终目标的不可丢失锚点。 */
	goalAnchor: {
		primaryGoal: string;
		requirements: string[];
		unverifiedGoalItems: Array<{ id: string; requirement: string; doneWhen: string }>;
		activeWorkItem?: { id: string; objective: string; doneWhen: string };
		openCriticalGaps: Array<{ id: string; question: string }>;
		nextAction: string;
	};
}

const readJson = (file: string): Record<string, any> => {
	try { return JSON.parse(readFileSync(file, "utf8")); } catch { return {}; }
};

const atomicWriteJson = (file: string, value: unknown): void => {
	const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
	writeFileSync(temporary, JSON.stringify(value, null, 2));
	renameSync(temporary, file);
};

/**
 * executor 与 supervisor 是两个进程，coordination.json 的 read-modify-write
 * 必须串行化；否则双方同时更新时会互相覆盖 participant 状态。
 */
const withCoordinationLock = (dir: string, update: () => void): void => {
	const lock = join(dir, "coordination.lock");
	const deadline = Date.now() + 750;
	let descriptor: number | undefined;
	while (descriptor == null) {
		try {
			descriptor = openSync(lock, "wx");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			try {
				if (Date.now() - statSync(lock).mtimeMs > 10_000) unlinkSync(lock);
			} catch {
				// 另一进程可能刚好释放锁，直接进入下一次尝试。
			}
			if (Date.now() >= deadline) throw new Error("共享上下文协调锁超时");
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		}
	}
	try {
		update();
	} finally {
		closeSync(descriptor);
		try { unlinkSync(lock); } catch { /* 已由陈旧锁恢复路径清理 */ }
	}
};

const contextDir = (workdir: string, scopeId?: string) => scopeId
	? join(workdir, ".goal-mode-pi", "runs", scopeId, "context")
	: join(workdir, ".goal-mode-pi", "context");
const statePath = (workdir: string, scopeId?: string) => scopeId
	? join(workdir, ".goal-mode-pi", "runs", scopeId, "state.json")
	: join(workdir, ".goal-mode-pi", "state.json");
const thinkingPath = (workdir: string, scopeId?: string) => scopeId
	? join(workdir, ".goal-mode-pi", "runs", scopeId, "thinking", "latest.json")
	: join(workdir, ".goal-mode-pi", "thinking", "latest.json");

export function createSharedCompactionCheckpoint(workdir: string, initiator: CompactionParticipant, scopeId?: string): SharedCompactionCheckpoint {
	const dir = contextDir(workdir, scopeId);
	mkdirSync(dir, { recursive: true });
	const state = readJson(statePath(workdir, scopeId));
	const thinking = readJson(thinkingPath(workdir, scopeId));
	const contract = loadTaskContract(workdir, scopeId);
	const goalLedger = loadGoalLedger(workdir, scopeId);
	const workPlan = loadProgressivePlan(workdir, scopeId);
	const taskLedger = loadTaskLedger(workdir, scopeId);
	const createdAt = new Date().toISOString();
	const checkpoint: SharedCompactionCheckpoint = {
		version: `${Date.now()}-${initiator}`,
		createdAt,
		initiator,
		taskId: String(state.taskId ?? ""),
		contractVersion: Number(state.contractVersion ?? 0),
		goal: String(state.goal ?? ""),
		latestRequest: String(state.latestRequest ?? ""),
		trueIntent: String(state.trueIntent ?? ""),
		reasoningAudit: state.reasoningAudit ?? {},
		focusContract: state.focusContract ?? thinking.focus ?? {},
		progress: Number(state.progress ?? 0),
		findings: Array.isArray(state.findings) ? state.findings : [],
		executorFocus: thinking.focus ?? {},
		goalAnchor: {
			primaryGoal: contract.primaryGoal || String(state.goal ?? ""),
			requirements: contract.requirements,
			unverifiedGoalItems: goalLedger.taskId === String(state.taskId ?? "") && goalLedger.contractVersion === Number(state.contractVersion ?? 0)
				? goalLedger.items.filter((item) => item.status !== "verified").map((item) => ({ id: item.id, requirement: item.requirement, doneWhen: item.doneWhen })) : [],
			activeWorkItem: workPlan.taskId === String(state.taskId ?? "") && workPlan.contractVersion === Number(state.contractVersion ?? 0)
				? (() => { const item = workPlan.items.find((candidate) => candidate.id === workPlan.currentId); return item ? { id: item.id, objective: item.objective, doneWhen: item.doneWhen } : undefined; })() : undefined,
			openCriticalGaps: taskLedger.taskId === String(state.taskId ?? "") && taskLedger.contractVersion === Number(state.contractVersion ?? 0)
				? taskLedger.gaps.filter((gap) => gap.critical && gap.status !== "resolved").map((gap) => ({ id: gap.id, question: gap.question })) : [],
			nextAction: taskLedger.taskId === String(state.taskId ?? "") && taskLedger.contractVersion === Number(state.contractVersion ?? 0) ? taskLedger.nextAction : "",
		},
	};
	atomicWriteJson(join(dir, "checkpoint.json"), checkpoint);
	return checkpoint;
}

export function pendingSharedCompaction(workdir: string, participant: CompactionParticipant, scopeId?: string): SharedCompactionCheckpoint | undefined {
	const dir = contextDir(workdir, scopeId);
	const coordination = readJson(join(dir, "coordination.json"));
	if (coordination.participants?.[participant]?.status !== "requested") return undefined;
	const checkpoint = readJson(join(dir, "checkpoint.json")) as Partial<SharedCompactionCheckpoint>;
	if (!checkpoint.version || checkpoint.version !== coordination.checkpointVersion) return undefined;
	const state = readJson(statePath(workdir, scopeId));
	// 新任务不能消费上一任务遗留的压缩请求，否则旧摘要会重新注入新目标。
	if (String(checkpoint.taskId ?? "") !== String(state.taskId ?? "")) return undefined;
	if (Number(checkpoint.contractVersion ?? 0) !== Number(state.contractVersion ?? 0)) return undefined;
	return checkpoint as SharedCompactionCheckpoint;
}

export type SharedCompactionAction = "compact" | "synchronize" | "none";

/**
 * 共享的是事实检查点，不是强迫双方同时做昂贵的物理压缩。
 * 每一侧只按自己的模型窗口决定是否 compact；未到线时确认同步即可。
 */
export function sharedCompactionAction(
	localShouldCompact: boolean,
	request: SharedCompactionCheckpoint | undefined,
): SharedCompactionAction {
	if (localShouldCompact) return "compact";
	return request ? "synchronize" : "none";
}

export function markCompactionParticipant(
	workdir: string,
	participant: CompactionParticipant,
	status: CompactionParticipantStatus,
	checkpoint: SharedCompactionCheckpoint,
	message = "",
	scopeId?: string,
): void {
	const dir = contextDir(workdir, scopeId);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "coordination.json");
	withCoordinationLock(dir, () => {
		const current = readJson(file);
		const sameVersion = current.checkpointVersion === checkpoint.version;
		atomicWriteJson(file, {
			checkpointVersion: checkpoint.version,
			initiator: checkpoint.initiator,
			updatedAt: new Date().toISOString(),
			participants: {
				...(sameVersion ? current.participants : {}),
				[participant]: { status, message, updatedAt: new Date().toISOString() },
			},
		});
	});
}
