import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { classifyTask, corePolicy, domainBlock, humanVoicePolicy, outcomeFirstPolicy, responseLanguageInstruction, searchFallbackPolicy, userParticipationPolicy } from "./policy.ts";
import { loadState, saveState } from "./state.ts";
import { createSupervisorExtension, directiveDelegatesToUser, executorRequestsUserParticipation, isUserParticipationDirective } from "./supervisor-extension.ts";
import { loadSupervisorMemory, loadUserMemory } from "./supervisor-memory.ts";
import { supervisorSessionManager } from "./supervisor-history.ts";
import type { SupervisorStatus, SupervisorStatusPhase, UIEvent } from "./ui-events.ts";
import { createSharedCompactionCheckpoint, markCompactionParticipant, pendingSharedCompaction, sharedCompactionAction, type SharedCompactionCheckpoint } from "./context-coordination.ts";
import { capabilityDecisionBrief } from "./capability-catalog.ts";
import { experiencePackText, retrieveExperiencePack } from "./experience-engine.ts";
import { captureTaskContract, isContinuationOnly, isStatusOnlyFollowup, isSupervisorDirective, loadTaskContract, normalizeUserTaskText, repairLegacyTaskBoundary, shouldStartNewTask, taskContractBrief, taskContractText } from "./task-contract.ts";
import { loadProgressivePlan, needsWorkBreakdown, progressivePlanBrief } from "./progressive-plan.ts";
import { goalLedgerBrief, loadGoalLedger, needsGoalLedger } from "./goal-ledger.ts";
import { isCurrentTaskLedger, loadTaskLedger } from "./task-ledger.ts";
import { createAgentRetrySettingsManager, installAgentRetryBackoff, installAgentRetryClassifier, installCompactionRetry, MAX_AGENT_RETRIES } from "./retry-policy.ts";
import { currentSupervisorStartSignal, startSupervisorWithRetry, type SupervisorStartRetryOptions } from "./supervisor-start-retry.ts";
import { prepareCompaction } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js";
import { modelCompactionPolicy } from "./compaction-policy.ts";
import { BUILTIN_AGENT_TOOLS } from "./capability-runtime.ts";
import { listQueueSkillOptions } from "./queue-input.ts";

type SupervisorRuntimeState = {
	taskId: string;
	contractVersion: number;
	redoCount: number;
	halted: boolean;
	lastFallbackEvidenceKey?: string;
	lastAcceptanceTopologyKey?: string;
	unchangedAcceptanceRounds?: number;
	userParticipationRequest?: string;
	pendingDirective?: PendingDirectiveCommand;
	reviewJob?: PendingReviewJob;
};

type PendingReviewJob = {
	taskId: string;
	contractVersion: number;
	text: string;
	createdAt: string;
};

type PendingDirectiveCommand = {
	commandId: string;
	taskId: string;
	contractVersion: number;
	revision: number;
	text: string;
	round: number;
	status: "queued" | "delivered" | "accepted";
	attempts: number;
	createdAt: string;
	deliveredAt?: string;
	acceptedAt?: string;
};

type SupervisorRuntimeCarrier = {
	supervisorRuntime?: SupervisorRuntimeState;
};

type InitializationRequest = {
	taskId: string;
	kind: "start" | "replace";
	controller: AbortController;
	promise: Promise<void>;
};

const UNSAFE_SUPERVISOR_CLEANUP = "SUPERVISOR_ABORT_FAILED";
const MAX_SUPERVISOR_CONTEXT_RECOVERIES = 2;
/** 最终宿主保险丝：任何模型、指令或账本写法都不得把单任务自动重做推到无限。 */
export const MAX_AUTOMATED_REDO_SAFETY_LIMIT = 50;
/** 完成门连续多轮没有任何状态变化时，禁止用新措辞、新文件名伪装成推进。 */
export const MAX_UNCHANGED_ACCEPTANCE_ROUNDS = 12;
const TERMINAL_MACHINE_ACTIONS = new Set([
	"blocked_no_authorized_alternative",
	"blocked_until_new_evidence",
	"await_new_evidence",
	"wait_for_new_evidence",
	"no_authorized_alternative",
	"no_safe_alternative",
	"no_actionable_path",
]);

/** 上下文边界属于监督自身的可恢复故障，不能据此要求执行端返工。 */
export function isSupervisorContextBoundaryError(error: unknown): boolean {
	const message = String(error ?? "");
	return /input exceeds the context window|context(?:_| )length(?:_| )exceeded|maximum context length|context window.{0,40}(?:exceed|limit|full)|prompt.{0,30}(?:too long|too large)|too many (?:input )?tokens/i.test(message);
}

/**
 * “停止本任务/只做安全收口”已经是一个终态决定，不是下一条执行路径。
 * 这里只识别明确终止整项任务的表达；“停止旧路径，然后改用新路径”仍允许继续。
 */
export function isTerminalStopAction(value: unknown): boolean {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	if (!text) return false;
	const machineTokens = text.toLowerCase().replace(/[\s-]+/g, "_").split(/[^a-z0-9_]+/).filter(Boolean);
	if (machineTokens.some((token) => TERMINAL_MACHINE_ACTIONS.has(token))) return true;
	if (/(?:然后|随后|后再|转而|转向|切换|改用|继续推进|恢复执行|then|after that|switch to|resume)/i.test(text))
		return false;
	const frozenUntilNewEvidence = (
		/(?:保持|维持|进入|最终).{0,24}(?:冻结|封存)/.test(text)
			&& /不(?:查询|等待|写入|读写|执行|操作)/.test(text)
	) || (
		/(?:只有|仅在).{4,180}后(?:才)?(?:重开|恢复).{0,40}(?:此前|之前|否则).{0,24}不(?:查询|等待|写入|读写|执行|操作)/.test(text)
	);
	return /(?:停止|终止|结束)(?:当前|本)?(?:项)?(?:任务|执行|后续工作)/
		.test(text)
		|| /不再(?:进行|执行|继续|重试|读写|写入|扩展)/
			.test(text)
		|| /(?:下达|给出|执行|保持).{0,16}(?:安全)?(?:收口|停止|终止)(?:命令|状态|决定)?/
			.test(text)
		|| /(?:纯状态|禁止写入).{0,16}(?:收口|停止|终止)/
			.test(text)
		|| /(?:stop|terminate|end)\s+(?:this|the|current)?\s*(?:task|execution|work)\b/i
			.test(text)
		|| /\bdo not (?:continue|retry|perform any further work)\b/i.test(text)
		|| frozenUntilNewEvidence;
}

function unsafeSupervisorCleanupError(error: unknown): Error {
	return Object.assign(new Error(`Supervisor agent abort failed: ${String(error)}`), {
		code: UNSAFE_SUPERVISOR_CLEANUP,
		cause: error,
	});
}

function isUnsafeSupervisorCleanup(error: unknown): boolean {
	return !!error && typeof error === "object"
		&& (error as { code?: unknown }).code === UNSAFE_SUPERVISOR_CLEANUP;
}

function supervisorAbortError(message = "Supervisor initialization cancelled"): Error {
	return Object.assign(new Error(message), { name: "AbortError", code: "ABORT_ERR" });
}

/** 只取消当前等待者；底层 promise 仍有完整的 resolve/reject 处理，不会产生 unhandled rejection。 */
function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(supervisorAbortError());
	return new Promise<T>((resolve, reject) => {
		const abort = () => {
			signal.removeEventListener("abort", abort);
			reject(supervisorAbortError());
		};
		signal.addEventListener("abort", abort, { once: true });
		promise.then(
			(value) => {
				signal.removeEventListener("abort", abort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", abort);
				reject(error);
			},
		);
	});
}

const piHasCompactionWork = (entries: unknown[]): boolean => {
	try {
		return !!prepareCompaction(entries as never[], { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 });
	} catch {
		return false;
	}
};

/**
 * 旁挂监督：自己是一个真 pi agent（带核查工具），只读地观察用户驱动的执行端。
 * 每当执行端结束一轮（由 SessionWatch 告知），review 一次；目标随用户对话进化。
 * inject_directive 会形成持久化命令，并由宿主可靠地回灌给执行端。
 */
export class Supervisor extends EventEmitter {
	private agent?: AgentSession;
	private agentTaskId?: string;
	private state;
	private readonly provider: string;
	private active = false;
	private reviewing = false;
	// inject_directive 已经是本轮监督的正式控制结果。记录对应代际后主动结束
	// 模型 turn，避免模型在裁决之后继续跑 bash/read，导致 executor 空闲而
	// Supervisor 永久保持 reviewing。
	private directiveAbortGeneration = -1;
	private directives: string[] = []; // 本轮监督要回灌给执行端的重做指令
	private pendingDirective?: PendingDirectiveCommand;
	private pendingUserParticipation?: string;
	private redoCount = 0;
	private halted = false;
	private compacting = false;
	private compactionTimer?: ReturnType<typeof setTimeout>;
	private compactionRun?: Promise<void>;
	private lastCompactionAttemptEntries = 0;
	private runGeneration = 0;
	private promptGeneration = -1;
	private pendingCritique?: { text: string; generation: number };
	private pendingReview?: { text: string; generation: number; resolve: () => void };
	private reviewJob?: PendingReviewJob;
	private drainingPending = false;
	private drainRun?: Promise<void>;
	private skipNextReview = false;
	private started = false;
	private retired = false;
	private agentInitializationSerial = 0;
	private initializationRequest?: InitializationRequest;
	/** 真正进入 Pi resource/session 初始化的单航班；当底层不支持取消时也绝不叠加第二个。 */
	private initializationBarrier?: Promise<void>;
	private stopPromise?: Promise<boolean>;
	private fullStopPromise?: Promise<boolean>;
	private unsafeAgentCleanup = false;
	private unsafeCleanupReported = false;
	private initializationFailure = "";
	private retrying = false;
	private lastPromptError = "";
	private promptOutputTruncated = false;
	private lastFallbackEvidenceKey = "";
	private lastAcceptanceTopologyKey = "";
	private unchangedAcceptanceRounds = 0;
	private statusPhase?: SupervisorStatusPhase;
	private capabilityBrief = "";
	private experienceBrief = "";
	private taskContractBrief(): string {
		return taskContractBrief(loadTaskContract(this.state.workdir, this.state.scopeId));
	}
	private workPlanBrief(): string {
		const plan = loadProgressivePlan(this.state.workdir, this.state.scopeId);
		if (plan.taskId !== this.state.taskId || plan.contractVersion !== this.state.contractVersion)
			return "【渐进任务拆分】当前任务尚未建立任务树；旧任务树已隔离，不得引用。";
		return progressivePlanBrief(plan);
	}
	private goalLedgerBrief(): string {
		const ledger = loadGoalLedger(this.state.workdir, this.state.scopeId);
		if (ledger.taskId !== this.state.taskId || ledger.contractVersion !== this.state.contractVersion)
			return "【目标账本】当前任务尚未建立账本；旧任务账本已隔离，不得引用。";
		return goalLedgerBrief(ledger);
	}
	/** 每轮回灌的短锚点：局部重做意见必须始终从最终目标和未完成项出发。 */
	private supervisionAnchorBrief(): string {
		const contract = loadTaskContract(this.state.workdir, this.state.scopeId);
		const ledger = loadGoalLedger(this.state.workdir, this.state.scopeId);
		const plan = loadProgressivePlan(this.state.workdir, this.state.scopeId);
		const taskLedger = loadTaskLedger(this.state.workdir, this.state.scopeId);
		const primaryGoal = contract.primaryGoal || this.state.goal;
		// 首条用户输入同时会成为 primaryGoal 和 requirements[0]。锚点中主目标
		// 已完整保留，补充要求只列真正新增的内容，避免把整段 Prompt 再复制一遍。
		const additionalRequirements = contract.requirements.filter((item) => item !== primaryGoal);
		const requirements = additionalRequirements.map((item, index) => `${index + 1}. ${item}`).join("\n");
		const pendingGoals = ledger.taskId === this.state.taskId && ledger.contractVersion === this.state.contractVersion
			? ledger.items.filter((item) => item.status !== "verified").map((item) => `${item.id}：${item.requirement}`).join("；") : "";
		const activeWork = plan.taskId === this.state.taskId && plan.contractVersion === this.state.contractVersion
			? plan.items.find((item) => item.id === plan.currentId) : undefined;
		const currentTaskLedger = isCurrentTaskLedger(taskLedger, this.state.taskId, this.state.contractVersion) ? taskLedger : undefined;
		const criticalGaps = currentTaskLedger?.gaps.filter((item) => item.critical && item.status !== "resolved")
			.map((item) => `${item.id}：${item.question}`).join("；") ?? "";
		const nextAction = [currentTaskLedger?.nextAction, currentTaskLedger?.attempts.at(-1)?.nextAction]
			.map((candidate) => candidate?.trim() ?? "")
			.find((candidate) => candidate && !directiveDelegatesToUser(candidate) && !isUserParticipationDirective(candidate)) ?? "";
		return `【总目标锚点｜不得因轮次、压缩或局部问题而遗忘】\n主目标：${primaryGoal}\n${requirements ? `全部补充要求：\n${requirements}\n` : ""}${pendingGoals ? `尚未验收：${pendingGoals}\n` : ""}${activeWork ? `当前唯一阶段：${activeWork.id}｜${activeWork.objective}｜完成=${activeWork.doneWhen}\n` : ""}${criticalGaps ? `关键缺口：${criticalGaps}\n` : ""}${nextAction ? `唯一下一步：${nextAction}\n` : ""}任何局部修复都必须服务于以上总目标；若当前路径未推进它，必须换一条可验证路径，而不是只点评上一轮。`;
	}
	/** 0 = 不按轮数停；用户可用 GOAL_MODE_MAX_REDOS 显式设置预算断路器。 */
	private readonly maxRedos: number;
	private readonly initializationRetryOptions: Omit<SupervisorStartRetryOptions, "signal" | "onWait">;
	private readonly stopTimeoutMs: number;

	constructor(opts: {
		workdir: string;
		testCmd: string;
		provider?: string;
		scopeId?: string;
		maxRedos?: number;
		/** 仅用于确定性测试/嵌入式运行调整；默认仍是生产退避。 */
		initializationRetryOptions?: Omit<SupervisorStartRetryOptions, "signal" | "onWait">;
		/** 旧监督清理的安全等待上限；超时后返回 false，让接管端拒绝并发启动。 */
		stopTimeoutMs?: number;
	}) {
		super();
		this.provider = opts.provider ?? "anthropic";
		const configuredMax = opts.maxRedos ?? Number(process.env.GOAL_MODE_MAX_REDOS ?? 0);
		this.maxRedos = Number.isFinite(configuredMax) ? Math.max(0, Math.floor(configuredMax)) : 0;
		this.initializationRetryOptions = opts.initializationRetryOptions ?? {};
		const configuredStopTimeout = opts.stopTimeoutMs ?? Number(process.env.GOAL_MODE_SUPERVISOR_STOP_TIMEOUT_MS ?? 10_000);
		this.stopTimeoutMs = Number.isFinite(configuredStopTimeout) && configuredStopTimeout > 0
			? Math.floor(configuredStopTimeout)
			: 10_000;
		this.state = loadState({ goal: "", workdir: opts.workdir, testCmd: opts.testCmd, scopeId: opts.scopeId });
		const previousTaskId = this.state.taskId;
		const contract = repairLegacyTaskBoundary(opts.workdir, opts.scopeId, {
			completed: this.state.completed,
			previousTurnSettled: this.state.executorTurnSettled,
			progress: this.state.progress,
		});
		if (contract.primaryGoal) {
			this.state.taskId = contract.taskId;
			this.state.contractVersion = contract.version;
			this.state.goal = contract.primaryGoal;
			this.state.latestRequest = contract.latestRequest;
			if (previousTaskId !== contract.taskId) {
				this.resetTaskScopedState(contract.taskId);
				this.state.workRevision = (this.state.workRevision ?? 0) + 1;
				this.state.lastTestPassed = false;
				this.state.lastTestRevision = -1;
			}
		}
		const persisted = (this.state as typeof this.state & SupervisorRuntimeCarrier).supervisorRuntime;
		if (persisted && persisted.taskId === this.state.taskId && persisted.contractVersion === this.state.contractVersion) {
			this.redoCount = Number.isFinite(persisted.redoCount) ? Math.max(0, Math.floor(persisted.redoCount)) : 0;
			this.halted = !!persisted.halted;
			this.lastFallbackEvidenceKey = persisted.lastFallbackEvidenceKey?.trim() ?? "";
			this.lastAcceptanceTopologyKey = persisted.lastAcceptanceTopologyKey?.trim() ?? "";
			this.unchangedAcceptanceRounds = Number.isFinite(persisted.unchangedAcceptanceRounds)
				? Math.max(0, Math.floor(persisted.unchangedAcceptanceRounds!))
				: 0;
			if (!this.state.completed && isUserParticipationDirective(persisted.userParticipationRequest ?? "")) {
				this.pendingUserParticipation = persisted.userParticipationRequest!.trim();
				this.halted = true;
			}
			const pending = persisted.pendingDirective;
			if (pending && !this.state.completed && pending.taskId === this.state.taskId
				&& pending.contractVersion === this.state.contractVersion && pending.commandId && pending.text) {
				this.pendingDirective = {
					...pending,
					attempts: Number.isFinite(pending.attempts) ? Math.max(0, Math.floor(pending.attempts)) : 0,
					status: pending.status === "accepted" ? "accepted" : pending.status === "delivered" ? "delivered" : "queued",
				};
				// 兼容修复前已落盘的无限兜底会话：旧 state 没有指纹，但指令正文
				// 能证明它来自宿主 fallback。启动时以当前账本补建指纹，避免用户
				// 换到修复包后还要再承受一轮相同重做。
				if (!this.lastFallbackEvidenceKey && /系统已阻止静默收尾|未完成不得静默/.test(pending.text))
					this.lastFallbackEvidenceKey = this.fallbackEvidenceKey();
			}
			const reviewJob = persisted.reviewJob;
			if (reviewJob && !this.state.completed && reviewJob.taskId === this.state.taskId
				&& reviewJob.contractVersion === this.state.contractVersion && reviewJob.text) {
				this.reviewJob = { ...reviewJob };
			}
		}
		this.syncSupervisorRuntime();
		// 重连会从磁盘恢复 state，但 SessionWatch 会从文件末尾续读，不会再发旧 user-task。
		// 显式预算断路也属于任务状态；断线不能把 halted 重置成 active。
		this.active = !!this.state.goal && !this.state.completed && !this.halted;
	}

	private syncSupervisorRuntime(): void {
		(this.state as typeof this.state & SupervisorRuntimeCarrier).supervisorRuntime = {
			taskId: this.state.taskId,
			contractVersion: this.state.contractVersion,
			redoCount: this.redoCount,
			halted: this.halted,
			...(this.lastFallbackEvidenceKey ? { lastFallbackEvidenceKey: this.lastFallbackEvidenceKey } : {}),
			...(this.lastAcceptanceTopologyKey ? { lastAcceptanceTopologyKey: this.lastAcceptanceTopologyKey } : {}),
			...(this.unchangedAcceptanceRounds > 0 ? { unchangedAcceptanceRounds: this.unchangedAcceptanceRounds } : {}),
			...(this.pendingUserParticipation ? { userParticipationRequest: this.pendingUserParticipation } : {}),
			...(this.pendingDirective ? { pendingDirective: { ...this.pendingDirective } } : {}),
			...(this.reviewJob ? { reviewJob: { ...this.reviewJob } } : {}),
		};
	}

	private saveSupervisorState(): void {
		this.syncSupervisorRuntime();
		saveState(this.state);
	}

	private ui(e: UIEvent) {
		this.emit("ui", e);
	}
	private currentStatus(): SupervisorStatus {
		if (this.retired) return { phase: "stopped", busy: false };
		if (this.retrying) return { phase: "retrying", busy: true };
		if (this.compacting) return { phase: "compacting", busy: true };
		if (this.reviewing || this.promptGeneration >= 0) return { phase: "reviewing", busy: true };
		if (this.halted) return { phase: "halted", busy: false };
		if (this.initializationFailure) return { phase: "failed", busy: this.unsafeAgentCleanup };
		if (this.pendingDirective && (this.pendingDirective.status !== "accepted" || !this.state.executorTurnSettled))
			return { phase: "queued", busy: true };
		if (this.pendingCritique || this.pendingReview || this.reviewJob) return { phase: "queued", busy: true };
		if (this.initializationRequest || !this.agent) return { phase: "initializing", busy: true };
		if (this.drainingPending) return { phase: "reviewing", busy: true };
		return { phase: "idle", busy: false };
	}
	private emitStatus(force = false): void {
		const status = this.currentStatus();
		if (!force && this.statusPhase === status.phase) return;
		this.statusPhase = status.phase;
		this.emit("status", status);
	}
	private emitState() {
		this.ui({ kind: "state", state: { ...this.state } });
	}
	private requestAgentAbort(agent?: AgentSession): Promise<void> {
		if (!agent) return Promise.resolve();
		try {
			const abort = (agent as AgentSession & { abort?: () => Promise<void> | void }).abort;
			if (typeof abort !== "function") return Promise.resolve();
			return Promise.resolve(abort.call(agent));
		} catch (error) {
			return Promise.reject(error);
		}
	}
	private noteDirectiveControlResult(message: string, urgent: boolean): void {
		if (directiveDelegatesToUser(message)) {
			this.ui({ kind: "log", level: "warn", text: "监督指令试图把可自主完成的工作交给用户，宿主已拒绝并要求改换路径" });
			return;
		}
		this.ui({ kind: "supervisor", sub: "suggest", text: (urgent ? "⚠ " : "") + message });
		this.directives.push(message);
		if (!this.reviewing || !this.agent || this.promptGeneration !== this.runGeneration) return;
		const generation = this.runGeneration;
		const expectedAgent = this.agent;
		this.directiveAbortGeneration = generation;
		// 先让 inject_directive 的 tool result 完整写入会话，再在下一事件循环
		// 中中止余下模型输出。performReview 会把这次主动 abort 识别为成功
		// 控制结果并立即 dispatch，而不是当成失败或丢弃局部裁决。
		setImmediate(() => {
			if (this.directiveAbortGeneration !== generation || this.promptGeneration !== generation
				|| !this.reviewing || this.agent !== expectedAgent) return;
			void this.requestAgentAbort(expectedAgent).catch((error) => {
				if (this.directiveAbortGeneration !== generation) return;
				this.ui({ kind: "log", level: "warn", text: `监督裁决后的自动收口失败，等待本轮自然结束：${String(error).slice(0, 120)}` });
			});
		});
	}
	private abortAgentOperations(agent = this.agent): void {
		if (this.compactionTimer) clearTimeout(this.compactionTimer);
		this.compactionTimer = undefined;
		agent?.abortCompaction?.();
		agent?.abortBranchSummary?.();
		if (agent) void this.requestAgentAbort(agent).catch(() => undefined);
		// 已启动的压缩要由 compactionRun.finally 收口；定时器还没启动则可立即释放状态。
		if (!this.compactionRun) this.compacting = false;
		this.emitStatus();
	}
	private clearPendingReview(): void {
		const pending = this.pendingReview;
		this.pendingReview = undefined;
		pending?.resolve();
	}
	private promptClosureSnapshot(): { completed: boolean; progress: number; findings: string[] } {
		return { completed: this.state.completed, progress: this.state.progress, findings: [...this.state.findings] };
	}
	private discardPartialPromptClosure(snapshot: { completed: boolean; progress: number; findings: string[] }): void {
		this.directives = [];
		const changed = this.state.completed !== snapshot.completed
			|| this.state.progress !== snapshot.progress
			|| this.state.findings.length !== snapshot.findings.length
			|| this.state.findings.some((finding, index) => finding !== snapshot.findings[index]);
		this.state.completed = snapshot.completed;
		this.state.progress = snapshot.progress;
		this.state.findings = snapshot.findings;
		if (changed) saveState(this.state);
	}

	/** 宿主读取当前尚未被执行端会话确认的命令；返回副本，避免越权改状态。 */
	pendingDirectiveCommand(): PendingDirectiveCommand | undefined {
		return this.pendingDirective ? { ...this.pendingDirective } : undefined;
	}

	/** 宿主只读获取硬重启前已经落盘的待验收文本，用来和 SessionWatch 的迟到 turn-end 去重。 */
	pendingReviewJobText(): string | undefined {
		return this.reviewJob?.text;
	}

	/** 专用工具确认的用户不可替代参与点；普通 inject_directive 无权进入此状态。 */
	noteUserParticipationRequest(message: string): boolean {
		const request = message.trim();
		if (!isUserParticipationDirective(request)) return false;
		if (this.pendingUserParticipation) return this.pendingUserParticipation === request;
		this.pendingUserParticipation = request;
		this.saveSupervisorState();
		this.emitStatus(true);
		return true;
	}

	/** UI/恢复测试只读获取当前最小用户请求。 */
	pendingUserParticipationRequest(): string | undefined {
		return this.pendingUserParticipation;
	}

	/** PTY 可靠写入结果。失败仍保持 queued，等待 onWritable 或进程恢复后重试。 */
	noteDirectiveDelivery(commandId: string, delivered: boolean): boolean {
		const pending = this.pendingDirective;
		if (!pending || pending.commandId !== commandId || pending.status === "accepted") return false;
		pending.attempts++;
		if (delivered) {
			pending.status = "delivered";
			pending.deliveredAt = new Date().toISOString();
		} else {
			pending.status = "queued";
		}
		this.saveSupervisorState();
		this.emitStatus(true);
		return delivered;
	}

	/** SessionWatch 真正看到这条 user message 后才算 accepted；仅 PTY.write 成功不算。 */
	acknowledgeDirective(commandId: string): boolean {
		const pending = this.pendingDirective;
		if (!pending || pending.commandId !== commandId) return false;
		pending.status = "accepted";
		pending.acceptedAt = new Date().toISOString();
		// ACK 只证明命令进入了真实会话，不证明执行已经结束；在 final stop 前必须保持忙碌。
		this.state.executorTurnSettled = false;
		this.saveSupervisorState();
		this.emitStatus(true);
		return true;
	}

	/** 进程或应用重启时以同一 commandId 重放未 ACK 命令，提供至少一次交付语义。 */
	replayPendingDirective(): boolean {
		const pending = this.pendingDirective;
		if (!pending || pending.status === "accepted" || this.state.completed || this.halted) return false;
		pending.status = "queued";
		this.saveSupervisorState();
		this.ui({ kind: "drive", text: pending.text, round: pending.round });
		this.emitStatus(true);
		return true;
	}

	/**
	 * 执行端在一条尚未投递的监督命令之前已经完成了更新的一轮时，旧命令不再
	 * 能代表当前增量动作。只有 queued（从未可靠写入 PTY）的命令可以安全废弃；
	 * delivered/accepted 可能已经产生副作用，必须继续按原 commandId 对账。
	 */
	supersedeQueuedDirective(commandId: string): boolean {
		const pending = this.pendingDirective;
		if (!pending || pending.commandId !== commandId || pending.status !== "queued") return false;
		this.pendingDirective = undefined;
		this.saveSupervisorState();
		this.emitStatus(true);
		return true;
	}

	/** 应用硬重启后把落盘的待验收结果重新放回监督队列，且只恢复当前 task/合同。 */
	resumePendingReview(): boolean {
		const job = this.reviewJob;
		if (!job || this.pendingReview || this.reviewing || !this.agent || this.retired || this.state.completed) return false;
		this.pendingReview = { text: job.text, generation: this.runGeneration, resolve: () => undefined };
		this.emitStatus(true);
		void this.drainPendingWork();
		return true;
	}

	/**
	 * 整个应用硬重启后，transcript 可能只有已 ACK 的监督命令、没有最终 stop。
	 * 不能原样重放可能已经产生副作用的旧命令；改发新 ID 的核对后续跑指令。
	 */
	recoverInterruptedExecution(interruptedCommandId: string): boolean {
		if (!interruptedCommandId || this.retired || this.state.completed || this.halted || !this.state.goal) return false;
		const previousRound = this.pendingDirective?.round ?? this.redoCount;
		this.pendingDirective = undefined;
		this.reviewJob = undefined;
		this.pendingCritique = undefined;
		this.directives = [];
		this.active = true;
		const body =
			`【系统故障恢复｜原指令 ${interruptedCommandId} 尚无最终答复】\n` +
			`执行进程曾接收上条监督命令，但应用在最终回复落盘前中断。先核对当前文件、任务账本和外部写入是否已经生效，再从尚未完成的位置继续；不得原样重复已经成功的操作。\n` +
			this.supervisionAnchorBrief() + "\n\n" +
			`恢复后必须继续完成用户任务并给出可复查证据；若发现外部写入状态不明确，先读取现状再决定是否重试。`;
		this.queueDirective(body, previousRound);
		return true;
	}

	private queueDirective(body: string, round: number): void {
		const commandId = randomUUID();
		const text = round === 0
			? `【监督开工提醒｜指令 ID：${commandId}】\n${body}`
			: `【监督要求重做｜第 ${round} 轮｜指令 ID：${commandId}】\n${body}`;
		this.pendingDirective = {
			commandId,
			taskId: this.state.taskId,
			contractVersion: this.state.contractVersion,
			revision: this.state.workRevision ?? 0,
			text,
			round,
			status: "queued",
			attempts: 0,
			createdAt: new Date().toISOString(),
		};
		this.saveSupervisorState();
		this.ui({ kind: "drive", text, round });
		this.emitStatus(true);
	}

	/**
	 * 只用真正会改变验收判断的持久化事实生成指纹。
	 * assistant 文本和 workRevision 都不能参与：否则执行端每次换一种说法、宿主每次
	 * 自增 revision，都会把同一个未同步账本伪装成“新进展”，重新触发相同派发。
	 */
	private fallbackEvidenceKey(): string {
		const taskLedger = loadTaskLedger(this.state.workdir, this.state.scopeId);
		const goalLedger = loadGoalLedger(this.state.workdir, this.state.scopeId);
		const plan = loadProgressivePlan(this.state.workdir, this.state.scopeId);
		const payload = {
			taskId: this.state.taskId,
			contractVersion: this.state.contractVersion,
			taskLedger: isCurrentTaskLedger(taskLedger, this.state.taskId, this.state.contractVersion) ? {
				requirements: taskLedger.requirements,
				facts: taskLedger.facts,
				hypotheses: taskLedger.hypotheses,
				gaps: taskLedger.gaps,
				nextAction: taskLedger.nextAction,
			} : null,
			goalLedger: goalLedger.taskId === this.state.taskId && goalLedger.contractVersion === this.state.contractVersion
				? goalLedger.items : null,
			plan: plan.taskId === this.state.taskId && plan.contractVersion === this.state.contractVersion
				? { currentId: plan.currentId, items: plan.items } : null,
			focus: {
				status: this.state.focusContract.status,
				evidence: this.state.focusContract.evidence,
				decision: this.state.focusContract.decision,
			},
		};
		return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
	}

	/**
	 * 只记录“距离完成还差什么”的结构状态，不记录日志数量、事实正文、文件名、时间戳
	 * 或 workRevision。执行端即使每轮改写一个控制文件，也不能重置这个熔断器。
	 */
	private acceptanceTopologyKey(): string {
		const taskLedger = loadTaskLedger(this.state.workdir, this.state.scopeId);
		const goalLedger = loadGoalLedger(this.state.workdir, this.state.scopeId);
		const plan = loadProgressivePlan(this.state.workdir, this.state.scopeId);
		const payload = {
			taskId: this.state.taskId,
			contractVersion: this.state.contractVersion,
			taskLedger: isCurrentTaskLedger(taskLedger, this.state.taskId, this.state.contractVersion) ? {
				requirements: taskLedger.requirements.map((item) => ({
					id: item.id,
					satisfied: item.evidence.trim().length >= 12,
				})),
				hypotheses: taskLedger.hypotheses.map((item) => ({ id: item.id, status: item.status })),
				gaps: taskLedger.gaps.map((item) => ({
					id: item.id,
					critical: item.critical,
					status: item.status,
				})),
			} : null,
			goalLedger: goalLedger.taskId === this.state.taskId && goalLedger.contractVersion === this.state.contractVersion
				? goalLedger.items.map((item) => ({ id: item.id, status: item.status }))
				: null,
			plan: plan.taskId === this.state.taskId && plan.contractVersion === this.state.contractVersion
				? {
					currentId: plan.currentId,
					items: plan.items.map((item) => ({ id: item.id, status: item.status ?? "pending" })),
				}
				: null,
			focus: this.state.focusContract.taskId === this.state.taskId
				&& this.state.focusContract.contractVersion === this.state.contractVersion
				? {
					status: this.state.focusContract.status,
					decision: this.state.focusContract.decision,
				}
				: null,
		};
		return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
	}

	private acceptanceStallReason(): string {
		const key = this.acceptanceTopologyKey();
		if (key === this.lastAcceptanceTopologyKey) this.unchangedAcceptanceRounds++;
		else {
			this.lastAcceptanceTopologyKey = key;
			this.unchangedAcceptanceRounds = 1;
		}
		this.saveSupervisorState();
		return this.unchangedAcceptanceRounds >= MAX_UNCHANGED_ACCEPTANCE_ROUNDS
			? `连续 ${this.unchangedAcceptanceRounds} 轮监督后，要求证据、关键缺口、假设、阶段和单点决策均未发生实质变化；已触发无进展熔断，禁止继续用新措辞或新文件重复派发`
			: "";
	}

	private absoluteSafetyStopReason(): string {
		return this.redoCount >= MAX_AUTOMATED_REDO_SAFETY_LIMIT
			? `已触发不可绕过的防失控保险丝：单个任务自动重做已达 ${this.redoCount} 轮；系统已停止继续派发，必须由用户提供真实新信息后才能重开`
			: "";
	}

	private terminalStopReason(): string {
		const ledger = loadTaskLedger(this.state.workdir, this.state.scopeId);
		if (!isCurrentTaskLedger(ledger, this.state.taskId, this.state.contractVersion)) return "";
		const action = [ledger.nextAction, ledger.attempts.at(-1)?.nextAction]
			.map((candidate) => candidate?.trim() ?? "")
			.find((candidate) => isTerminalStopAction(candidate));
		return action
			? `执行端已把“${action}”记录为当前终态；监督已停止重复下发同一收口命令，任务保留为未完成`
			: "";
	}

	private haltIncomplete(reason: string): void {
		const finalReason = /^queue-[a-f0-9]{48}$/.test(this.state.scopeId ?? "")
			? `队列条目无法继续，已标记为未成功并跳过，后续条目可继续派发。原因：${reason}`
			: reason;
		this.pendingDirective = undefined;
		this.pendingUserParticipation = undefined;
		this.reviewJob = undefined;
		this.directives = [];
		this.active = false;
		this.halted = true;
		this.state.completed = false;
		this.state.progress = Math.min(this.state.progress, 99);
		this.saveSupervisorState();
		this.emitState();
		this.ui({ kind: "log", level: "warn", text: finalReason });
		this.ui({ kind: "objective", status: "halted", reason: finalReason, state: { ...this.state } });
		this.emitStatus(true);
	}

	/** 模型漏做控制决策时，依据持久化账本生成具体下一步，而不是泛泛说“继续”。 */
	private fallbackContinuationDirective(reviewFailure = ""): string {
		const contract = loadTaskContract(this.state.workdir, this.state.scopeId);
		const ledger = loadTaskLedger(this.state.workdir, this.state.scopeId);
		const currentLedger = isCurrentTaskLedger(ledger, this.state.taskId, this.state.contractVersion) ? ledger : undefined;
		const plan = loadProgressivePlan(this.state.workdir, this.state.scopeId);
		const currentPlan = plan.taskId === this.state.taskId && plan.contractVersion === this.state.contractVersion
			? plan.items.find((item) => item.id === plan.currentId && item.status !== "verified") : undefined;
		const goalLedger = loadGoalLedger(this.state.workdir, this.state.scopeId);
		const pendingGoal = goalLedger.taskId === this.state.taskId && goalLedger.contractVersion === this.state.contractVersion
			? goalLedger.items.find((item) => item.status !== "verified") : undefined;
		const criticalGap = currentLedger?.gaps.find((item) => item.critical && item.status !== "resolved");
		const openHypothesis = currentLedger?.hypotheses.find((item) => item.status === "open");
		const missingRequirement = currentLedger?.requirements.find((item) => item.evidence.trim().length < 12);
		const nextAction = [
			currentLedger?.nextAction,
			currentLedger?.attempts.at(-1)?.nextAction,
			currentPlan?.objective,
			pendingGoal?.requirement,
			criticalGap?.question,
			missingRequirement?.description,
			this.state.focusContract.point,
			contract.latestRequest,
			this.state.latestRequest,
			this.state.goal,
		]
			.map((candidate) => candidate?.trim() ?? "")
			.find((candidate) => candidate && !directiveDelegatesToUser(candidate) && !isUserParticipationDirective(candidate))
			?? "继续围绕总目标检查当前文件、运行结果和可用工具，选择一条可验证的自主路径";
		const doneWhen = currentPlan?.doneWhen?.trim()
			|| pendingGoal?.doneWhen?.trim()
			|| this.state.focusContract.doneWhen?.trim()
			|| (missingRequirement ? `为要求“${missingRequirement.description}”留下可复查的文件、命令输出或来源证据` : "产出可直接交付，并提供可复查的事实与验证结果");
		const unresolved = [
			criticalGap ? `关键缺口：${criticalGap.question}` : "",
			openHypothesis ? `未验证假设：${openHypothesis.statement}` : "",
			pendingGoal ? `未验收目标：${pendingGoal.requirement}` : "",
			missingRequirement ? `缺少证据：${missingRequirement.description}` : "",
		].filter(Boolean).join("；") || "监督尚未拿到足以放行的完整证据";
		return `${reviewFailure ? `监督核对暂时失败（${reviewFailure.slice(0, 120)}），但任务不能因此停住。` : "监督本轮没有形成有效控制决策，系统已阻止静默收尾。"}\n` +
			`总目标：${contract.primaryGoal || this.state.goal}\n` +
			`当前未闭环：${unresolved}\n` +
			`1. 立即推进：${nextAction}\n` +
			`2. 达标标准：${doneWhen}\n` +
			`3. 如果上一条路径失败，先读取既有失败证据，改用不同的信息源、工具或实现路径；不得原样重试。\n` +
			`4. 不得要求用户代替你排查、找资料、运行命令、修改文件或做一般选择；只有系统已确认的【必须用户参与】请求例外。\n` +
			`5. 完成后逐条给出实际文件、命令输出、URL 或运行结果，并明确仍未解决的项；不要只汇报“已完成”。`;
	}

	private ensureContinuationDirective(reviewFailure = ""): boolean {
		if (this.state.completed || this.directives.length > 0) return this.directives.length > 0;
		const evidenceKey = this.fallbackEvidenceKey();
		if (evidenceKey === this.lastFallbackEvidenceKey) {
			this.ui({
				kind: "log",
				level: "warn",
				text: "执行证据与验收账本均无新增变化；已停止重复派发相同任务，保留在监督端重新核对",
			});
			return false;
		}
		this.lastFallbackEvidenceKey = evidenceKey;
		this.state.workRevision = (this.state.workRevision ?? 0) + 1;
		this.state.lastTestPassed = false;
		this.state.lastTestRevision = -1;
		const fallback = this.fallbackContinuationDirective(reviewFailure);
		this.directives.push(fallback);
		this.ui({ kind: "log", level: "warn", text: reviewFailure
			? "监督核对未能完成，已依据持久化任务账本继续驱动执行端"
			: "监督未给出完成或返工裁决，已触发“未完成不得静默”兜底" });
		return true;
	}
	private resetTaskScopedState(taskId: string): void {
		this.state.trueIntent = "";
		this.state.reasoningAudit = {
			taskId,
			contractVersion: 0,
			goal: "",
			userValueFunction: "",
			hiddenAssumptions: "",
			blindSpots: "",
			disconfirmingEvidence: "",
			alternativePaths: "",
			failurePremortem: "",
			recommendation: "",
			verdict: "reframe",
		};
		this.state.focusContract = {
			taskId,
			contractVersion: 0,
			goal: "", point: "", firstPrinciple: "", variables: [], calculation: "", output: "", baseline: "",
			doneWhen: "", deferred: [], nextTrigger: "",
			status: "unset", evidence: "", decision: "unset",
		};
		this.state.progress = 0;
		this.state.findings = [];
		this.state.completed = false;
		this.state.executorTurnSettled = false;
		this.pendingUserParticipation = undefined;
		this.lastFallbackEvidenceKey = "";
		this.lastAcceptanceTopologyKey = "";
		this.unchangedAcceptanceRounds = 0;
	}

	async start(signal = currentSupervisorStartSignal()): Promise<void> {
		if (this.retired) throw supervisorAbortError("Supervisor has already stopped");
		this.started = true;
		if (this.pendingUserParticipation) {
			this.haltForUserParticipation();
			return;
		}
		const safetyStopReason = this.absoluteSafetyStopReason();
		if (!this.state.completed && safetyStopReason) {
			this.haltIncomplete(safetyStopReason);
			return;
		}
		const terminalStopReason = this.terminalStopReason();
		if (!this.state.completed && terminalStopReason) {
			this.haltIncomplete(terminalStopReason);
			return;
		}
		this.emitStatus(true);
		this.saveSupervisorState();
		this.emitState();
		const taskId = this.state.taskId;
		if (this.agent && this.agentTaskId === taskId) return;
		const current = this.initializationRequest;
		if (current?.taskId === taskId) {
			// 任务切换可能已经在启动独立会话；外层 start 只等同一个请求，不覆盖它。
			await waitWithSignal(current.promise, signal);
			return;
		}
		if (current) current.controller.abort(supervisorAbortError("Task changed during supervisor initialization"));
		const request = this.createInitializationRequest(taskId, "start", false, signal);
		await waitWithSignal(request.promise, signal);
	}

	private createInitializationRequest(
		taskId: string,
		kind: InitializationRequest["kind"],
		replacing: boolean,
		ownerSignal?: AbortSignal,
	): InitializationRequest {
		const controller = new AbortController();
		const abortFromOwner = () => controller.abort(ownerSignal?.reason);
		if (ownerSignal?.aborted) abortFromOwner();
		else ownerSignal?.addEventListener("abort", abortFromOwner, { once: true });

		let request!: InitializationRequest;
		const run = kind === "replace"
			? this.initializeReplacementWithRetry(taskId, controller.signal)
			: this.runInitializationAttempt(taskId, replacing, controller.signal);
		const promise = run.finally(() => {
			ownerSignal?.removeEventListener("abort", abortFromOwner);
			if (this.initializationRequest === request) {
				this.initializationRequest = undefined;
				this.emitStatus();
			}
		});
		request = { taskId, kind, controller, promise };
		this.initializationRequest = request;
		this.emitStatus();
		return request;
	}

	private async initializeReplacementWithRetry(taskId: string, signal: AbortSignal): Promise<void> {
		await this.disposeCurrentAgentForReplacement();
		if (signal.aborted || this.retired || !this.started || taskId !== this.state.taskId) throw supervisorAbortError();
		const result = await startSupervisorWithRetry(
			(attemptSignal) => this.runInitializationAttempt(taskId, true, attemptSignal),
			{
				...this.initializationRetryOptions,
				signal,
				onWait: (delayMs, retry, error) => this.ui({
					kind: "log",
					level: "warn",
					text: `新任务监督初始化中断，${Math.ceil(delayMs / 1000)} 秒后进行第 ${retry}/${MAX_AGENT_RETRIES} 次重试：${error.message.slice(0, 100)}`,
				}),
			},
		);
		if (result.ok) return;
		if (result.reason === "cancelled") throw supervisorAbortError();
		if (result.reason === "unsafe_to_retry")
			throw new Error(`当前监督初始化未能安全终止，为避免叠加悬挂会话已停止：${result.error.message}`);
		throw new Error(`Supervisor initialization ${result.reason}: ${result.error.message}`);
	}

	private async disposeCurrentAgentForReplacement(): Promise<void> {
		const previous = this.agent;
		if (!previous) return;
		this.agent = undefined;
		this.agentTaskId = undefined;
		previous.abortCompaction?.();
		previous.abortBranchSummary?.();
		try {
			await this.requestAgentAbort(previous);
		} catch (error) {
			this.unsafeAgentCleanup = true;
			throw unsafeSupervisorCleanupError(error);
		} finally {
			previous.dispose();
		}
	}

	/**
	 * 一个时刻只允许一个真正的 resource/session 初始化。如果底层无视 AbortSignal，
	 * 后续 20 次逻辑尝试只等这个航班收口，不会再叠加悬挂的 createAgentSession。
	 */
	private async runInitializationAttempt(expectedTaskId: string, replacing: boolean, signal: AbortSignal): Promise<void> {
		const previous = this.initializationBarrier;
		if (previous) {
			try {
				await waitWithSignal(previous, signal);
			} catch (error) {
				if (signal.aborted) throw supervisorAbortError();
				// 前一次的真实错误已记入前一次预算；收口后才能开新尝试。
			}
		}
		if (signal.aborted || this.retired || !this.started || expectedTaskId !== this.state.taskId)
			throw supervisorAbortError();

		const serial = ++this.agentInitializationSerial;
		let tracked!: Promise<void>;
		tracked = this.initializeAgentForTask(expectedTaskId, serial, replacing, signal).finally(() => {
			if (this.initializationBarrier === tracked) this.initializationBarrier = undefined;
		});
		this.initializationBarrier = tracked;
		await waitWithSignal(tracked, signal);
	}

	/** 每个 taskId 使用独立的监督模型会话与任务记忆；同一可见会话内换任务也不会继承旧监督推理。 */
	private async initializeAgentForTask(expectedTaskId: string, serial: number, replacing: boolean, signal: AbortSignal): Promise<void> {
		if (signal.aborted || this.retired || !this.started || serial !== this.agentInitializationSerial)
			throw supervisorAbortError();
		const onSuggest = (message: string, urgent: boolean) => this.noteDirectiveControlResult(message, urgent);
		// 任务记忆按执行 session + taskId 双重隔离；同一聊天里的上一个任务也不能污染新任务。
		const memory = loadSupervisorMemory(this.state.workdir, this.state.scopeId, expectedTaskId);
		const userMemory = loadUserMemory();
		const settingsManager = createAgentRetrySettingsManager(this.state.workdir);
		const skillCatalogPromise = listQueueSkillOptions(this.state.workdir).catch(() => []);
		const resourceLoader = new DefaultResourceLoader({
			cwd: this.state.workdir,
			agentDir: getAgentDir(),
			settingsManager,
			// Skill 正文由能力搜索/激活工具按需加载；不再把全部安装目录重复塞进每轮监督请求。
			noSkills: true,
			// 不覆盖 pi 默认系统提示——那才是让它"成为一个能干 agent"的大脑；
			// 只在其后【追加】监督角色。这样监督端是完整的 pi agent + 监督职责，而不是被换成一段便利贴。
			// 系统提示只放 core（人格与纪律）；领域规则按任务类型在每轮验收时现注入，遵循率更高
			appendSystemPromptOverride: (base) => [
				...base,
				corePolicy(),
				...(userMemory ? [`【关于这个用户的跨项目长期记忆——优先用于理解其利益函数、偏好和底线】\n${userMemory}`] : []),
				...(memory ? [`【当前会话已验证的记忆——仅限本任务，判断时直接用】\n${memory}`] : []),
			],
			extensionFactories: [createSupervisorExtension(
				this.state,
				onSuggest,
				() => this.promptGeneration === this.runGeneration,
				(message) => this.noteUserParticipationRequest(message),
			)],
		});
		await resourceLoader.reload();
		if (signal.aborted || this.retired || !this.started || serial !== this.agentInitializationSerial || expectedTaskId !== this.state.taskId)
			throw supervisorAbortError();
		const { session } = await createAgentSession({
			cwd: this.state.workdir,
			resourceLoader,
			settingsManager,
			// 监督是【完整的 pi】，拥有 pi 全部能力：read/bash/edit/write + 发现到的所有 skill + extension + memory。
			// 不设置 excludeTools；完整能力用于取证、决策和验收，产出动作通过代理命令交给执行端。
			sessionManager: supervisorSessionManager(this.state.workdir, this.state.scopeId, expectedTaskId),
		});
		// 内联监督工具与内置施工工具保持立即可用；全局扩展工具仍完整注册，
		// 需要时由 search_capabilities → activate_capabilities 加入下一轮 schema。
		const allTools = session.getAllTools();
		const supervisorTools = allTools
			.filter((tool) => tool.sourceInfo.path === "<inline:1>")
			.map((tool) => tool.name);
		session.setActiveToolsByName([...new Set([...BUILTIN_AGENT_TOOLS, ...supervisorTools])]);
		const skillCatalog = await skillCatalogPromise;
		if (!this.acceptInitializedSession(session, expectedTaskId, serial, signal)) throw supervisorAbortError();
		if (this.agent) {
			// 同任务的其他航班已发布会话时，迟到结果只能释放，绝不能覆盖。
			if (this.agentTaskId === expectedTaskId) {
				session.dispose();
				return;
			}
			const previous = this.agent;
			this.agent = undefined;
			this.agentTaskId = undefined;
			previous.abortCompaction?.();
			previous.abortBranchSummary?.();
			try {
				await this.requestAgentAbort(previous);
			} catch (error) {
				this.unsafeAgentCleanup = true;
				previous.dispose();
				session.dispose();
				throw unsafeSupervisorCleanupError(error);
			}
			previous.dispose();
			if (!this.acceptInitializedSession(session, expectedTaskId, serial, signal)) throw supervisorAbortError();
		}
		installAgentRetryClassifier(session);
		installAgentRetryBackoff(session);
		installCompactionRetry(session);
		this.initializationFailure = "";
		this.agent = session;
		this.agentTaskId = expectedTaskId;
		// 不只让 Pi 在系统提示中静态列出能力；把本次真正已激活的工具和关键 skill
		// 摘要带进每次决策提示，迫使监督在选择路径时把 workflow/computer use 纳入比较。
		this.capabilityBrief = capabilityDecisionBrief(
			skillCatalog.map((skill) => skill.name),
			session.getActiveToolNames(),
			allTools.map((tool) => tool.name),
		);
		this.experienceBrief = experiencePackText(retrieveExperiencePack(this.state.workdir, `${this.state.goal}\n${this.state.latestRequest}`));
		this.agent.subscribe((event) => this.onAgentEvent(event));
		this.emitStatus();
		// 服务端不能只依赖最初 start() 的返回值：慢启动期间切换任务会主动取消
		// 旧请求，replacement 成功才是监督真正恢复可用的事实。
		this.emit("ready", { taskId: expectedTaskId });
		this.ui({
			kind: "log",
			level: "info",
			text:
				replacing
					? "已切换到独立监督上下文，旧任务计划、记忆和指令均已隔离"
					: userMemory || memory
					? `监督已就绪，带着${userMemory ? "用户长期记忆" : ""}${userMemory && memory ? "和" : ""}${memory ? "项目记忆" : ""}`
					: "监督已就绪，旁挂在执行端旁边",
		});
		void this.drainPendingWork();
	}

	/** 未发布的迟到 session 没有任何工具写权；退休/换任务后只能就地释放。 */
	private acceptInitializedSession(session: AgentSession, expectedTaskId: string, serial: number, signal: AbortSignal): boolean {
		if (!signal.aborted && !this.retired && this.started && serial === this.agentInitializationSerial && expectedTaskId === this.state.taskId)
			return true;
		session.dispose();
		return false;
	}

	private replaceAgentForTask(taskId: string): Promise<void> {
		if (this.retired || !this.started) return Promise.resolve();
		if (this.unsafeAgentCleanup) {
			this.initializationFailure = "旧监督未能确认安全退出";
			this.clearPendingReview();
			this.pendingCritique = undefined;
			this.emitStatus(true);
			if (!this.unsafeCleanupReported) {
				this.unsafeCleanupReported = true;
				this.ui({ kind: "log", level: "warn", text: "旧监督未能确认安全退出；本连接不再启动新监督，避免并行修改项目" });
			}
			return Promise.resolve();
		}
		const current = this.initializationRequest;
		if (current?.taskId === taskId && current.kind === "replace") return current.promise;
		this.initializationFailure = "";
		this.emit("initializing", { taskId });
		if (current) current.controller.abort(supervisorAbortError("Supervisor task changed"));
		const request = this.createInitializationRequest(taskId, "replace", true);
		return request.promise.catch((error) => {
			if (!this.retired && taskId === this.state.taskId && !/abort|cancel/i.test(String(error))) {
				const message = String(error);
				if (this.initializationBarrier || /未能安全终止|unsafe/i.test(message)) this.unsafeAgentCleanup = true;
				this.initializationFailure = message.slice(0, 300);
				this.clearPendingReview();
				this.pendingCritique = undefined;
				this.emitStatus(true);
				this.ui({ kind: "log", level: "warn", text: `新任务监督上下文初始化失败，执行端仍可继续：${message.slice(0, 160)}` });
			}
		});
	}

	private onAgentEvent(event: unknown) {
		const e = event as {
			type: string;
			toolName?: string;
			attempt?: number;
			maxAttempts?: number;
			delayMs?: number;
			success?: boolean;
			finalError?: string;
			willRetry?: boolean;
			assistantMessageEvent?: { type: string; delta?: string };
			message?: { role?: string; stopReason?: string; errorMessage?: string };
		};
		if (e.type === "auto_retry_start") {
			this.retrying = true;
			this.emitStatus();
			this.ui({
				kind: "log",
				level: "warn",
				text: `监督网络请求中断，${Math.ceil((e.delayMs ?? 0) / 1000)} 秒后进行第 ${e.attempt ?? "?"}/${e.maxAttempts ?? MAX_AGENT_RETRIES} 次重试`,
			});
		} else if (e.type === "auto_retry_end") {
			this.retrying = false;
			this.emitStatus();
			if (e.success) {
				this.lastPromptError = "";
				this.ui({ kind: "log", level: "info", text: `监督网络已恢复，第 ${e.attempt ?? "?"} 次重试成功` });
			} else if (/retry cancelled|abort|cancel/i.test(e.finalError ?? "")) {
				// 新输入、用户取消和 stop 都会主动中止退避；这是控制流，不是 20 次重试耗尽。
				this.lastPromptError = "";
			} else {
				this.lastPromptError = e.finalError || this.lastPromptError || "模型调用出错";
				if (isSupervisorContextBoundaryError(this.lastPromptError)) {
					this.promptOutputTruncated = true;
					this.ui({ kind: "log", level: "info", text: "监督上下文达到模型边界，正在自动压缩并恢复本轮核对" });
				} else {
					this.ui({ kind: "log", level: "warn", text: `监督自动重试已用尽：${this.lastPromptError.slice(0, 160)}` });
				}
			}
		} else if (e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta") {
			this.ui({ kind: "supervisor", sub: "text", text: e.assistantMessageEvent.delta ?? "" });
		} else if ((e.type === "tool_execution_start" || e.type.includes("tool_call")) && e.toolName) {
			this.ui({ kind: "supervisor", sub: "tool", text: e.toolName });
		} else if (e.type === "tool_execution_end" || e.type.includes("tool_result")) {
			this.ui({ kind: "supervisor", sub: "tool-result", text: e.toolName ?? "" });
			this.emitState();
		} else if (e.type === "message_end" && e.message?.role === "assistant") {
			// message_end/error 可能只是 Pi 内建重试的一次中间尝试，这里只记录，不逐次误报给用户。
			if (e.message.stopReason === "length") {
				// length 后 Pi 可能立即续跑并得到 context-window error。这个边界信号必须
				// 保持到当前 prompt 收口，不能被后一个 error 事件覆盖。
				this.promptOutputTruncated = true;
				this.lastPromptError = "监督输出达到模型实际长度上限";
			} else if (e.message.stopReason === "error") {
				this.lastPromptError = e.message.errorMessage || "模型调用出错";
				if (isSupervisorContextBoundaryError(this.lastPromptError)) this.promptOutputTruncated = true;
			} else if (!this.promptOutputTruncated) {
				// 普通重试最终成功时清掉中间尝试留下的错误；已经观察到的 length
				// 仍保持到宿主完成压缩恢复。
				this.lastPromptError = "";
			}
		} else if (e.type === "agent_end" && this.agent && !this.compacting) {
			// 同一 prompt 马上会 continue；此时压缩或报最终失败都会和 retry 抢状态。
			if (e.willRetry) return;
			if (this.lastPromptError) {
				if (this.promptOutputTruncated || isSupervisorContextBoundaryError(this.lastPromptError)) {
					this.ui({ kind: "log", level: "info", text: "监督上下文达到模型边界，正在自动压缩并恢复本轮核对" });
					return;
				}
				// 经历过 retry 的最终失败由 auto_retry_end 统一报告；不可重试错误在这里只报一次。
				if (!this.retrying)
					this.ui({ kind: "log", level: "warn", text: `监督这轮没跑成：${this.lastPromptError.slice(0, 160)}` });
				return;
			}
			const usage = this.agent.getContextUsage();
				const policy = modelCompactionPolicy(
					this.agent.model,
					usage,
					Number(process.env.GOAL_MODE_SUPERVISOR_COMPACT_PERCENT ?? 65),
				);
				// 必须和 Pi 的实际压缩范围一致：只看当前分支。getEntries 包含被放弃的
				// 历史分支，会造成“看起来很长、实际没有可压缩内容”的假触发。
				const entries = this.agent.sessionManager.getBranch();
				// contextUsage 包含不可压缩的系统提示/工具 schema。只有消息历史本身足够大且比上次尝试多出一批，才 compact。
				const historyChars = JSON.stringify(entries).length;
				const hasCompressibleHistory = entries.length >= 12 && historyChars >= 80_000 && entries.length >= this.lastCompactionAttemptEntries + 8;
				const coordinatedRequest = pendingSharedCompaction(this.state.workdir, "supervisor", this.state.scopeId);
				const piCanCompact = piHasCompactionWork(entries);
				const compactionAction = policy
					? sharedCompactionAction(policy.shouldCompact, coordinatedRequest)
					: "none";
				if (usage?.percent != null && policy && compactionAction === "synchronize" && coordinatedRequest) {
					markCompactionParticipant(
						this.state.workdir,
						"supervisor",
						"synchronized",
						coordinatedRequest,
						`已接收共享检查点；当前 ${usage.percent.toFixed(0)}% 未到本模型 ${policy.triggerPercent.toFixed(0)}% 压缩线`,
						this.state.scopeId,
					);
					this.ui({ kind: "log", level: "info", text: "监督已同步执行端检查点；当前上下文未到本模型压缩线，不重复压缩" });
				} else if (usage?.percent != null && policy && compactionAction === "compact" && hasCompressibleHistory && piCanCompact) {
					this.compacting = true;
					this.emitStatus();
					this.lastCompactionAttemptEntries = entries.length;
					this.ui({
						kind: "log",
						level: "info",
						text: `监督上下文 ${usage.percent.toFixed(0)}%，已到 ${policy.modelId} 的动态安全线 ${policy.triggerPercent.toFixed(0)}%，等待空闲后压缩旧信息`,
					});
					const checkpoint = coordinatedRequest ?? createSharedCompactionCheckpoint(this.state.workdir, "supervisor", this.state.scopeId);
					markCompactionParticipant(this.state.workdir, "supervisor", "waiting", checkpoint, "", this.state.scopeId);
					if (!coordinatedRequest) markCompactionParticipant(this.state.workdir, "executor", "requested", checkpoint, "监督端达到压缩阈值，请使用同一检查点同步上下文", this.state.scopeId);
					this.compactSupervisorWhenIdle(usage.percent, checkpoint);
				}
		}
	}

	/**
	 * 有些自定义模型的声明窗口大于网关实际窗口：百分比尚未到线，服务端已经只
	 * 返回 1 个 token 并以 length 结束。这个运行时信号比静态 catalog 更可信。
	 * 在协议校正前立即压缩一次，避免再塞一份 prompt 后继续得到单字输出。
	 */
	private async compactSupervisorAfterTruncation(generation: number, reason = "模型返回 length，按实际边界紧急压缩"): Promise<boolean> {
		const agent = this.agent;
		if (!agent || generation !== this.runGeneration) return false;
		if (this.compactionTimer) clearTimeout(this.compactionTimer);
		this.compactionTimer = undefined;
		if (this.compactionRun) {
			await this.compactionRun.catch(() => undefined);
			return generation === this.runGeneration && this.agent === agent;
		}
		const entries = agent.sessionManager.getBranch();
		if (!piHasCompactionWork(entries)) return false;
		this.compacting = true;
		this.lastCompactionAttemptEntries = entries.length;
		this.emitStatus(true);
		this.ui({ kind: "log", level: "info", text: "监督上下文接近或达到模型边界，先压缩旧信息再继续裁决" });
		const checkpoint = createSharedCompactionCheckpoint(this.state.workdir, "supervisor", this.state.scopeId);
		markCompactionParticipant(this.state.workdir, "supervisor", "compacting", checkpoint, reason, this.state.scopeId);
		markCompactionParticipant(this.state.workdir, "executor", "requested", checkpoint, "监督端触及实际输出边界，请在空闲时同步检查点", this.state.scopeId);
		let tracked!: Promise<void>;
		tracked = agent.compact(
			`这是监督端因模型实际输出边界触发的紧急压缩。与执行端共享检查点：${JSON.stringify(checkpoint)}。` +
			`完整保留主目标、全部用户补充、当前合同、未验收目标、持久化账本状态、已经核实的证据、` +
			`仍需由监督亲自完成的验收动作和唯一下一步。删除重复核查提示、重复工具输出、旧轮次全文和已被替代的草稿。`,
		).then(() => {
			if (generation !== this.runGeneration || this.agent !== agent) return;
			markCompactionParticipant(this.state.workdir, "supervisor", "compacted", checkpoint, "", this.state.scopeId);
			this.ui({ kind: "log", level: "info", text: "监督上下文已压缩，继续完成原来的本轮裁决" });
		}).finally(() => {
			if (this.compactionRun === tracked) this.compactionRun = undefined;
			this.compacting = false;
			this.emitStatus(true);
		});
		this.compactionRun = tracked;
		try {
			await tracked;
			return generation === this.runGeneration && this.agent === agent;
		} catch (error) {
			if (generation === this.runGeneration && this.agent === agent) {
				const message = String(error);
				markCompactionParticipant(this.state.workdir, "supervisor", "error", checkpoint, message.slice(0, 200), this.state.scopeId);
				this.ui({ kind: "log", level: "warn", text: `监督紧急压缩失败：${message.slice(0, 120)}` });
			}
			return false;
		}
	}

	/** 在追加下一份监督 prompt 前按当前模型窗口预检，避免跨轮次时明知超线仍继续堆内容。 */
	private async ensureSupervisorPromptBudget(generation: number, phase: string): Promise<boolean> {
		const agent = this.agent;
		if (!agent || generation !== this.runGeneration) return false;
		if (this.compactionRun) {
			await this.compactionRun.catch(() => undefined);
			if (generation !== this.runGeneration || this.agent !== agent) return false;
		}
		const usage = agent.getContextUsage?.();
		const policy = modelCompactionPolicy(
			agent.model,
			usage,
			Number(process.env.GOAL_MODE_SUPERVISOR_COMPACT_PERCENT ?? 65),
		);
		if (!policy?.shouldCompact) return true;
		const entries = agent.sessionManager?.getBranch?.() ?? [];
		if (!piHasCompactionWork(entries)) return true;
		this.ui({
			kind: "log",
			level: "info",
			text: `${phase}前检测到监督上下文 ${usage?.percent?.toFixed(0) ?? "高"}%，先按 ${policy.modelId} 的窗口压缩`,
		});
		return this.compactSupervisorAfterTruncation(generation, `${phase}前达到动态安全线，预先压缩`);
	}

	/**
	 * 上下文超限不是任务裁决。先压缩，再用只依赖持久化账本的短 prompt 恢复；
	 * 最多尝试固定次数，失败时把待核对结果留在监督端，绝不生成执行端返工。
	 */
	private async promptWithContextRecovery(
		prompt: string,
		recoveryPrompt: string,
		generation: number,
		phase: string,
		onBoundary: () => void,
	): Promise<boolean> {
		if (!(await this.ensureSupervisorPromptBudget(generation, phase))) return false;
		let nextPrompt = prompt;
		for (let recovery = 0; recovery <= MAX_SUPERVISOR_CONTEXT_RECOVERIES; recovery++) {
			if (!this.agent || generation !== this.runGeneration) return false;
			this.lastPromptError = "";
			this.promptOutputTruncated = false;
			try {
				await this.agent.prompt(nextPrompt);
			} catch (error) {
				if (!isSupervisorContextBoundaryError(error)) throw error;
				this.lastPromptError = String(error);
				this.promptOutputTruncated = true;
			}
			if (!this.promptOutputTruncated && !isSupervisorContextBoundaryError(this.lastPromptError)) return true;
			onBoundary();
			if (recovery >= MAX_SUPERVISOR_CONTEXT_RECOVERIES) break;
			const reason = this.lastPromptError || "监督输出达到模型实际长度上限";
			const compacted = await this.compactSupervisorAfterTruncation(generation, `${phase}触及上下文边界：${reason.slice(0, 120)}`);
			if (!compacted) break;
			nextPrompt = recoveryPrompt;
		}
		this.ui({
			kind: "log",
			level: "warn",
			text: `${phase}的监督上下文自动恢复失败；已保留原任务和待核对结果，不会据此要求执行端重做`,
		});
		return false;
	}

	private compactSupervisorWhenIdle(
		percent: number,
		checkpoint: SharedCompactionCheckpoint,
		attempt = 0,
		generation = this.runGeneration,
		expectedAgent = this.agent,
	): void {
		this.compactionTimer = setTimeout(() => {
			this.compactionTimer = undefined;
			if (!expectedAgent || this.agent !== expectedAgent || generation !== this.runGeneration) {
				this.compacting = false;
				this.emitStatus();
				return;
			}
			// agent_end 发布时 session 可能仍在收尾；退出事件栈并确认停止 streaming 后才 compact。
			if (expectedAgent.isStreaming || this.reviewing) {
				if (attempt < 20) this.compactSupervisorWhenIdle(percent, checkpoint, attempt + 1, generation, expectedAgent);
				else {
					this.compacting = false;
					this.emitStatus();
				}
				return;
			}
			markCompactionParticipant(this.state.workdir, "supervisor", "compacting", checkpoint, "", this.state.scopeId);
			let tracked!: Promise<void>;
			tracked = expectedAgent
					.compact(
						`监督端与执行端必须以这个共享检查点为同一事实源：${JSON.stringify(checkpoint)}。尤其完整保留 goalAnchor：主目标、全部用户要求、未验收项、当前唯一阶段、关键缺口和下一步；它们是压缩后继续监督的硬约束。保留：用户真实意图；用户长期偏好；当前认知审计；当前 Minimum Viable Model/单点契约 ${JSON.stringify(this.state.focusContract)}；` +
						`已核实事实、反证、关键决策、改动文件、测试证据、未解决问题和唯一下一步。删除重复工具输出、skill 正文、已过期草稿和重复讨论。`,
					)
					.then(() => {
						if (generation !== this.runGeneration || this.agent !== expectedAgent) return;
						markCompactionParticipant(this.state.workdir, "supervisor", "compacted", checkpoint, "", this.state.scopeId);
						this.ui({ kind: "log", level: "info", text: "监督旧上下文已压缩，已与执行端共享检查点对齐" });
					})
					.catch((err) => {
						if (generation !== this.runGeneration || this.agent !== expectedAgent) return;
						const message = String(err);
						// 固定系统提示占比高、消息历史仍太小时是正常状态，不应吓用户或每轮重试。
						if (!/Nothing to compact|session too small/i.test(message))
							this.ui({ kind: "log", level: "warn", text: `监督上下文压缩失败：${message.slice(0, 120)}` });
						markCompactionParticipant(this.state.workdir, "supervisor", /Nothing to compact|session too small/i.test(message) ? "skipped" : "error", checkpoint, message.slice(0, 200), this.state.scopeId);
					})
					.finally(() => {
						if (this.compactionRun !== tracked) return;
						this.compactionRun = undefined;
						this.compacting = false;
						this.emitStatus();
					});
			this.compactionRun = tracked;
			void tracked;
		}, 150);
	}

	/** 真用户输入更新合同；普通补充强化同一主目标，只有显式“新任务”才切 taskId。 */
	onUserTask(text: string, options: { deferCritique?: boolean } = {}): void {
		if (this.retired) return;
		const t = text.trim();
		if (!t || isSupervisorDirective(t)) return;
		const normalized = normalizeUserTaskText(t);
		const statusOnly = isStatusOnlyFollowup(t);

		const previousTaskId = this.state.taskId;
		const previousVersion = this.state.contractVersion;
		const beforeCapture = loadTaskContract(this.state.workdir, this.state.scopeId);
		// 执行端 extension 通常会先记录同一条输入；若已记录就直接复用，不能再生成第二个 taskId。
		const capturedUpstream = beforeCapture.latestRequest === normalized &&
			(beforeCapture.taskId !== previousTaskId || beforeCapture.version !== previousVersion);
		const shouldStartFresh = beforeCapture.taskId === previousTaskId && shouldStartNewTask(
			{ ...beforeCapture, primaryGoal: this.state.goal || beforeCapture.primaryGoal, latestRequest: this.state.latestRequest },
			t,
			{ completed: this.state.completed, previousTurnSettled: this.state.executorTurnSettled, progress: this.state.progress },
		);
		const contract = captureTaskContract(this.state.workdir, t, this.state.scopeId, {
			source: "user",
			// 若执行端 extension 已正确切到新 taskId，直接复用；若它只追加了旧合同，监督在这里兜底纠正。
			forceNewTask: shouldStartFresh && (!capturedUpstream || beforeCapture.taskId === previousTaskId),
			forceRevision: this.state.completed && isContinuationOnly(t),
		});
		const taskChanged = previousTaskId !== contract.taskId;
		const contractChanged = taskChanged || previousVersion !== contract.version;

		// 每次真用户输入都开启新的监督代际。旧 critique/review 即使稍后返回，也没有权限修改新状态。
		this.clearPendingReview();
		this.runGeneration++;
		this.promptGeneration = -1;
		this.directives = [];
		this.pendingDirective = undefined;
		this.reviewJob = undefined;
		this.abortAgentOperations();

		this.state.taskId = contract.taskId;
		this.state.contractVersion = contract.version;
		this.state.goal = contract.primaryGoal || normalized;
		this.state.latestRequest = normalized;
		this.state.executorTurnSettled = false;
		if (statusOnly) {
			// 状态询问由执行端直接回答；不重开审目标、不让监督拿旧计划评价这条回答。
			this.skipNextReview = true;
			this.saveSupervisorState();
			this.emitState();
			this.ui({ kind: "supervisor", sub: "turn", text: `状态询问：${normalized.slice(0, 40)}（不改变当前任务）` });
			return;
		}
		// 只有真实补充/新任务可以重开自动执行。纯状态询问不能清空防重复状态，
		// 否则问一句“现在怎么样”就能让旧循环重新开始。
		this.lastFallbackEvidenceKey = "";
		this.lastAcceptanceTopologyKey = "";
		this.unchangedAcceptanceRounds = 0;
		// 只有真实的后续输入才解除“必须用户参与”门；纯状态询问不能丢失原请求。
		this.pendingUserParticipation = undefined;
		this.skipNextReview = false;
		if (taskChanged) {
			this.resetTaskScopedState(contract.taskId);
		}
		this.state.completed = false;
		if (contractChanged) {
			this.state.workRevision = (this.state.workRevision ?? 0) + 1;
			this.state.lastTestPassed = false;
			this.state.lastTestRevision = -1;
			this.redoCount = 0;
			this.halted = false;
		} else if (this.halted) {
			// 断线本身不恢复预算；但用户真正发来新指令时，视为明确授权新一轮。
			this.redoCount = 0;
			this.halted = false;
		}
		this.active = true;
		this.saveSupervisorState();
		this.emitState();
		this.ui({ kind: "supervisor", sub: "turn", text: `主目标：${this.state.goal.slice(0, 40)}${t !== this.state.goal ? `｜补充：${t.slice(0, 32)}` : ""}` });
		this.pendingCritique = options.deferCritique ? undefined : { text: t, generation: this.runGeneration };
		this.emitStatus();
		// replacement 用尽 20 次后不会留下半成品 agent；用户下一条真指令应能重新
		// 拉起当前任务的监督，而不是永久卡在“未就绪”。
		if (this.started && (taskChanged || !this.agent || this.agentTaskId !== contract.taskId))
			void this.replaceAgentForTask(contract.taskId);
		else if (!options.deferCritique) void this.drainPendingWork();
	}

	/** SessionWatch/测试在执行端交付最终回复后标记；新动作不再依赖 mark_complete 才能切任务。 */
	noteExecutorTurnSettled(): void {
		this.state.executorTurnSettled = true;
		saveState(this.state);
	}

	/** 执行端被用户取消时，监督必须中止同一轮，且取消后的结果/指令一律作废。 */
	cancelCurrent(reason = "执行端已取消生成"): void {
		this.runGeneration++;
		this.promptGeneration = -1;
		this.directives = [];
		this.pendingDirective = undefined;
		this.pendingUserParticipation = undefined;
		this.reviewJob = undefined;
		this.pendingCritique = undefined;
		this.clearPendingReview();
		this.abortAgentOperations();
		this.state.executorTurnSettled = true;
		saveState(this.state);
		this.ui({ kind: "log", level: "info", text: `执行端已取消，监督同步停止：${reason}` });
		this.emitStatus();
	}

	/** 评估/测试用：直接设定目标与真实意图，不触发目标审查（critiqueGoal），只测验收环节。 */
	primeGoal(goal: string, trueIntent = ""): void {
		this.state.taskId = this.state.taskId || "task-test";
		this.state.contractVersion = this.state.contractVersion || 1;
		this.state.goal = goal;
		this.state.latestRequest = goal;
		this.state.trueIntent = trueIntent;
		this.state.reasoningAudit = {
			taskId: this.state.taskId,
			contractVersion: 0,
			goal: "",
			userValueFunction: "",
			hiddenAssumptions: "",
			blindSpots: "",
			disconfirmingEvidence: "",
			alternativePaths: "",
			failurePremortem: "",
			recommendation: "",
			verdict: "reframe",
		};
		this.state.focusContract = {
			taskId: this.state.taskId,
			contractVersion: 0,
			goal: "", point: "", firstPrinciple: "", variables: [], calculation: "", output: "", baseline: "",
			doneWhen: "", deferred: [], nextTrigger: "",
			status: "unset", evidence: "", decision: "unset",
		};
		this.state.completed = false;
		this.state.executorTurnSettled = false;
		this.state.lastTestPassed = false;
		this.state.lastTestRevision = -1;
		this.active = true;
		this.redoCount = 0;
		this.halted = false;
		this.directives = [];
		this.pendingDirective = undefined;
		this.pendingUserParticipation = undefined;
		this.reviewJob = undefined;
		this.lastFallbackEvidenceKey = "";
		this.lastAcceptanceTopologyKey = "";
		this.unchangedAcceptanceRounds = 0;
		this.saveSupervisorState();
	}

	/** 串行消费监督工作：启动未就绪、上一轮仍在退出时都先排队，绝不丢首轮或并发串线。 */
	private drainPendingWork(): Promise<void> {
		if (this.drainRun) return this.drainRun;
		if (this.drainingPending || !this.agent || this.retired) return Promise.resolve();
		let tracked!: Promise<void>;
		tracked = (async () => {
			this.drainingPending = true;
			this.emitStatus();
			try {
				while (this.agent && !this.retired) {
					const compaction = this.compactionRun;
					if (compaction) {
						await compaction.catch(() => undefined);
						continue;
					}
					if (this.pendingCritique) {
						const pending = this.pendingCritique;
						this.pendingCritique = undefined;
						if (pending.generation !== this.runGeneration) continue;
						await this.critiqueGoal(pending.text, pending.generation);
						continue;
					}
					if (this.pendingReview) {
						const pending = this.pendingReview;
						this.pendingReview = undefined;
						try {
							if (pending.generation === this.runGeneration) await this.performReview(pending.text, pending.generation);
						} finally {
							pending.resolve();
						}
						continue;
					}
					break;
				}
			} finally {
				this.drainingPending = false;
				this.emitStatus();
			}
		})().finally(() => {
			if (this.drainRun === tracked) this.drainRun = undefined;
			if (!this.retired && (this.pendingCritique || this.pendingReview) && this.agent) void this.drainPendingWork();
		});
		this.drainRun = tracked;
		return tracked;
	}

	/** 目标一到先审目标——目标错了，后面验收再严都是帮用户高效地走错路。 */
	private async critiqueGoal(latestRequest: string, generation: number): Promise<void> {
		if (!this.agent || generation !== this.runGeneration) return;
		this.promptGeneration = generation;
		this.emitStatus();
		this.lastPromptError = "";
		this.ui({ kind: "supervisor", sub: "turn", text: "先看看这目标靠不靠谱" });
		const block = domainBlock(classifyTask(`${this.state.goal}\n${latestRequest}`, this.state.workdir));
		const currentContract = loadTaskContract(this.state.workdir, this.state.scopeId);
		const fullTask = taskContractText(currentContract, this.state.goal);
		const closureBeforePrompt = this.promptClosureSnapshot();
		try {
			const contextRecovered = await this.promptWithContextRecovery(
					`[稳定主目标] ${this.state.goal}\n[用户本轮补充] ${latestRequest}\n` +
					this.supervisionAnchorBrief() + "\n\n" +
					this.taskContractBrief() + "\n\n" +
					this.workPlanBrief() + "\n\n" +
					this.goalLedgerBrief() + "\n\n" +
					this.capabilityBrief + "\n\n" +
					`【当前任务可用经验包——只作先验，必须按边界重新取证】\n${this.experienceBrief}\n\n` +
					block +
						`\n` +
						`执行端刚开始干，先别验收。你现在不是需求复述器：要搞清真实意图，并主动找出用户自己可能没发现的思考漏洞。\n` +
						outcomeFirstPolicy("supervisor") + "\n\n" +
						searchFallbackPolicy("supervisor") + "\n\n" +
						userParticipationPolicy("supervisor") + "\n\n" +
						`第一步——推断真实意图（他说的话是表面，你要挖下面那层）：\n` +
						`- 他为什么现在提这个？拿到结果他要干什么？什么样的结果他会说"对，就是这个"？\n` +
						`- 他要的 X 是不是更大问题的一个表面症状（XY 问题）？\n` +
						`- 不了解项目就去看：读 README、代码、git log、.goal-mode-pi/loop-log.md。\n` +
						`- 上面若有【专项】模块，审目标时就按它调研（比如产品类先找 2-3 个标杆真拆，把标配清单+及格线写进真实意图）。\n` +
						`推断完【必须调 set_true_intent 写下来】——之后所有验收都对照它，不对照字面目标。\n` +
						`紧接着必须调 set_task_ledger：把最终要证明的要求拆开，定义当前最小行动。之后把已证实事实、未验证假设、关键缺口、每次失败的阻塞和不同下一步、每项要求的完成证据持续记入账本。它是跨上下文的真实工作记忆，不是形式化清单。\n` +
						`第二步——做【认知红队】，而不是顺着用户论证：\n` +
						`- 先定义用户利益函数：这单真正要最大化什么？哪些底线不能拿去交换？把时间、钱、风险、可逆性、机会成本、长期复利都算进去。\n` +
						`- 隐藏假设：这件事成立依赖哪些没有被证明的前提？哪个最脆弱？\n` +
						`- 盲区：遗漏了谁、什么约束、二阶影响、机会成本或指标被做假的可能？\n` +
						`- 反证：主动找什么事实会证明用户的方向是错的；不要只搜支持材料。\n` +
						`- 替代路径：至少提出一条机制不同的做法，比较成本、可逆性和失败代价。\n` +
						`- 失败预演：假设三个月后失败了，最可能不是执行问题，而是哪项判断今天就错了？\n` +
						`- 明确拍板：站在用户一边选净收益最高的方案，写清“建议做什么/不做什么/为什么”。禁止用“各有利弊、取决于你”逃避判断。\n` +
						`完成后【必须调 set_reasoning_audit】留下结构化审计。没有实质发现也要写清查了什么，禁止用套话凑数。\n` +
						`第三步——判方向：proceed 才继续原目标；reframe/stop 只表示停止错误路径。你代表用户拍板，再用 inject_directive 命令执行端换路继续。不要复述用户原 prompt，只下达当前未闭环的增量动作。只有专用门禁证明用户不可替代时才能调 request_user_participation。\n` +
						`${needsGoalLedger(currentContract, this.state.goal) ? "第四步——这是多流程目标：先调 set_goal_ledger，把每个用户目标/流程写成独立验收项；后续必须逐项 verify_goal_item，未核验项绝不能 mark_complete。\n" : ""}${needsWorkBreakdown(fullTask) ? "第五步——这是大任务：必须先调 set_work_plan，把目标拆成 2-8 个有依赖和验收条件的子任务，只选 current_id 的第一项；每阶段闭环后由监督调 verify_work_item 留证并推进，所有阶段通过前不可完成。\n" : ""}建立 Minimum Viable Model：调 set_focus_contract，只选本轮唯一交付点；从第一性原理找 1-5 个真正决定结果的变量，写出最简单的计算/判定规则、输出和基线。再定义闭环证据、明确暂不做的范围，以及什么新数据证明模型不够用时才允许增加一个变量或扩一个相邻点。然后用 inject_directive 向执行端下达开工命令。第一版追求可算、可解释、能解决核心判断，不追求完美。\n\n` +
						humanVoicePolicy("supervisor") + "\n\n" +
						responseLanguageInstruction(latestRequest || this.state.goal),
					`【上下文恢复后的目标审查】不要复述原始需求。读取持久化任务合同和账本，` +
						`只完成目标审查尚缺的控制结果：更新真实意图/认知审计/当前单点，` +
						`然后通过 inject_directive 给执行端一条明确开工命令。`,
					generation,
					"监督目标审查",
					() => this.discardPartialPromptClosure(closureBeforePrompt),
				);
			if (!contextRecovered) {
				this.discardPartialPromptClosure(closureBeforePrompt);
				return;
			}
			if (this.lastPromptError) {
				this.discardPartialPromptClosure(closureBeforePrompt);
				return;
			}
		} catch (error) {
			if (generation === this.runGeneration) {
				this.discardPartialPromptClosure(closureBeforePrompt);
				if (!/abort|cancel/i.test(String(error)))
					this.ui({ kind: "log", level: "warn", text: `监督目标审查失败，已保留待后续验收：${String(error).slice(0, 160)}` });
			}
		} finally {
			if (this.promptGeneration === generation) this.promptGeneration = -1;
			this.emitStatus();
		}
		if (generation === this.runGeneration) {
			if (this.haltForUserParticipation()) return;
			// 审目标就发现方向不对 → 开工前立刻回灌修正，别等第一轮 token 烧完
			if (this.directives.length > 0 && !this.state.completed) {
				const body = this.directives.join("\n");
				this.directives = [];
				this.queueDirective(body, 0);
			}
		}
	}

	/** 执行端结束一轮 → 核查一次；不达标就继续回灌，直到达成、用户停止或命中显式预算。 */
	async review(assistantText: string): Promise<void> {
		if (this.retired) return;
		if (this.skipNextReview) {
			this.skipNextReview = false;
			// 服务端刚发布过 queued；明确回送当前权威状态，不能让跳过的一轮永久卡在排队中。
			this.emitStatus(true);
			return;
		}
		if (this.initializationFailure) {
			this.emitStatus(true);
			return;
		}
		// 断线恢复时构造器从 state 恢复 goal，但不会重放旧 user-task；这次待验收
		// 本身就是继续未完成监督链路的授权。即使 mark_complete 已落盘，也要完成收口事件。
		if (!this.active && !this.halted && this.state.goal && this.state.executorTurnSettled) this.active = true;
		this.clearPendingReview();
		this.reviewJob = {
			taskId: this.state.taskId,
			contractVersion: this.state.contractVersion,
			text: assistantText,
			createdAt: new Date().toISOString(),
		};
		this.saveSupervisorState();
		await new Promise<void>((resolve) => {
			this.pendingReview = { text: assistantText, generation: this.runGeneration, resolve };
			// 服务端可能刚从“等待监督就绪”切进来；强制用当前综合状态覆盖其排队快照。
			this.emitStatus(true);
			void this.drainPendingWork();
		});
	}

	private haltForUserParticipation(): boolean {
		const reason = this.pendingUserParticipation?.trim();
		if (!reason) return false;
		this.pendingDirective = undefined;
		this.reviewJob = undefined;
		this.directives = [];
		this.active = false;
		this.halted = true;
		this.state.completed = false;
		this.state.progress = Math.min(this.state.progress, 99);
		this.saveSupervisorState();
		this.emitState();
		this.ui({ kind: "log", level: "info", text: "监督已确认这是用户不可替代的参与点；系统只提出最小请求，用户响应后自动续跑原任务" });
		this.ui({ kind: "objective", status: "halted", reason, state: { ...this.state } });
		this.emitStatus(true);
		return true;
	}

	private dispatchReviewOutcome(): void {
		this.reviewJob = undefined;
		if (this.haltForUserParticipation()) return;
		this.emitState();
		if (this.state.completed) {
			this.pendingDirective = undefined;
			this.pendingUserParticipation = undefined;
			this.active = false;
			this.halted = false;
			this.saveSupervisorState();
			this.ui({ kind: "objective", status: "reached", state: { ...this.state } });
			return;
		}
		const terminalStopReason = this.terminalStopReason();
		if (terminalStopReason) {
			this.haltIncomplete(terminalStopReason);
			return;
		}
		const safetyStopReason = this.absoluteSafetyStopReason();
		if (safetyStopReason) {
			this.haltIncomplete(safetyStopReason);
			return;
		}
		if (!this.ensureContinuationDirective()) {
			// 无新证据且没有合法控制动作就是一个真实的“未完成但已停止”终态。
			// 若只回到 idle，历史会永久显示进行中，Queue 槽位和 runtime 也无法收口。
			this.haltIncomplete("监督连续核对未发现能改变验收结论的新证据；已停止重复派发，任务保留为未完成");
			return;
		}
		const acceptanceStallReason = this.acceptanceStallReason();
		if (acceptanceStallReason) {
			this.haltIncomplete(acceptanceStallReason);
			return;
		}
		if (this.maxRedos > 0 && this.redoCount >= this.maxRedos) {
			this.haltIncomplete(`已达到你配置的自动重做预算（${this.maxRedos} 轮），任务进度已保留`);
			return;
		}
		this.redoCount++;
		const body =
			this.supervisionAnchorBrief() + "\n\n" +
			this.directives.join("\n") +
			`\n请据此继续推进，不要重复上一版的问题；任务未通过监督验收前不得自行收尾。`;
		this.directives = [];
		this.queueDirective(body, this.redoCount);
	}

	private async performReview(assistantText: string, generation: number): Promise<void> {
		if (!this.active || this.reviewing || !this.agent || !this.state.goal || generation !== this.runGeneration) return;
		// 走到下一轮验收本身就证明上一条监督命令已进入执行轮；清掉旧命令，后续结果由本轮接管。
		this.pendingDirective = undefined;
		this.reviewing = true;
		this.promptGeneration = generation;
		this.emitStatus();
		this.lastPromptError = "";
		this.promptOutputTruncated = false;
		this.directives = [];
		const executorAskedUser = executorRequestsUserParticipation(assistantText);
		const closureBeforePrompt = this.promptClosureSnapshot();
		let reviewFailure = "";
		let outcomeSettled = false;
		let allowFallback = true;
		try {
			this.ui({ kind: "supervisor", sub: "turn", text: "看看这轮做得咋样" });
			const block = domainBlock(classifyTask(`${this.state.goal}\n${this.state.latestRequest}`, this.state.workdir));
			const contextRecovered = await this.promptWithContextRecovery(
				`[稳定主目标] ${this.state.goal}\n[最近用户补充] ${this.state.latestRequest || "（无）"}\n` +
				this.supervisionAnchorBrief() + "\n\n" +
				this.taskContractBrief() + "\n\n" +
				this.workPlanBrief() + "\n\n" +
				this.goalLedgerBrief() + "\n\n" +
				this.capabilityBrief + "\n\n" +
				`【当前任务可用经验包——只作先验，必须按边界重新取证】\n${experiencePackText(retrieveExperiencePack(this.state.workdir, `${this.state.goal}\n${this.state.latestRequest}`))}\n\n` +
				`[你推断的用户真实意图] ${this.state.trueIntent || "（还没推断——先想清楚他真正要什么，调 set_true_intent 写下来）"}\n` +
					`[认知审计] ${this.state.reasoningAudit.goal === this.state.goal && this.state.reasoningAudit.taskId === this.state.taskId && this.state.reasoningAudit.contractVersion === this.state.contractVersion ? JSON.stringify(this.state.reasoningAudit) : "（旧版或尚未覆盖当前合同——完成前必须重新调 set_reasoning_audit）"}\n` +
					`[当前单点契约] ${this.state.focusContract.goal === this.state.goal && this.state.focusContract.taskId === this.state.taskId && this.state.focusContract.contractVersion === this.state.contractVersion ? JSON.stringify(this.state.focusContract) : "（旧版或尚未覆盖当前合同——先调 set_focus_contract，只选一个点）"}\n` +
					`[进度] ${this.state.progress}%\n` +
					`[执行端这一轮屏幕上说的话]\n${assistantText.slice(0, 16000) || "(本轮无可见文本，可能还在干活)"}\n\n` +
					outcomeFirstPolicy("supervisor") + "\n\n" +
					searchFallbackPolicy("supervisor") + "\n\n" +
					userParticipationPolicy("supervisor") + "\n\n" +
					(executorAskedUser
						? `【执行端试图把下一步交给用户】本轮回复包含请用户提供、确认、登录、操作或选择的表述。这不能当作任务完成：你必须作为用户代理，用 inject_directive 命令执行端自主换路继续；只有经 request_user_participation 的证据门证明用户确实不可替代时才可停下。未闭环前禁止 mark_complete。\n\n`
						: "") +
					`【核查协议——你是审稿人不是听汇报的，必须亲自去看、亲自挑毛病。验收的尺子是真实意图，不是字面目标】\n\n` +
					`第零步：真实意图还对吗\n` +
					`- 用户后续说的话有没有透露新信息，需要修正你推断的真实意图？有就更新 set_true_intent。\n` +
					`- 如果你审目标时已判断方向该修正，这轮坚持你的判断，别被执行端带回字面目标。\n\n` +
					`第一步：亲自去看产出（上面是它"说"了什么，不是它"做"了什么——说的不算数）\n` +
					`- 先调 inspect_task_ledger：检查事实是否带证据、假设是否被错误当作结论、关键缺口是否关闭、失败后是否真正换了路径。缺任何一项就补记录，再用 inject_directive 向执行端下达增量命令，不可放行。\n` +
					`- 用 git_diff 看它实际改了哪些文件\n` +
					`- 用 bash/read 打开那些文件，逐段读它真正写出来的内容——代码、文章、分析报告、whatever\n` +
					`- 如果是生成内容（文章/分析/报告），把全文读进来，一段一段看\n\n` +
					`第一点五步：查范围有没有膨胀\n` +
					`- 所有改动都必须服务于【当前单点契约】，不服务的内容即使做得好也属于过度建设，要求撤回或放入 deferred。\n` +
					`- 当前点没达到 doneWhen 前，不讨论第二个点；达到后调 verify_focus_contract 留证据，只能 stop 或 expand 一个相邻点。\n` +
					`- decision=expand 时，马上为唯一的下一个点重设 set_focus_contract，再用 inject_directive 命令执行端推进；不能一次扩多个。\n\n` +
					`- 检查最小模型：变量是否超过 5 个？每个变量是否真的改变输出？计算规则能否由人复算？基线是否明确？如果删掉一个变量仍不影响当前核心判断，就删掉。\n` +
					`- 复杂度只能由数据触发：必须指出现有模型解释不了的真实样本/误差，才能新增一个变量或规则；“以后可能需要”不是升级理由。\n\n` +
					`第二步：挑毛病（带着"这里面一定有问题"的心态去找）\n` +
					`- 逻辑漏洞：论证链条断了没？前后矛盾没？因果关系站得住吗？结论是不是证据撑不起来的？\n` +
					`- 事实硬伤：数据对不对？用 web_search/web_fetch 抽查关键事实，去一手来源验证\n` +
					`- 遗漏：目标要求的维度都覆盖了没？有没有偷懒跳过的部分？有没有该深入但被一笔带过的？\n` +
					`- 可用性：用户能直接拿这个产出用吗？还是需要他自己再改一遍？如果他还得改，那就是没做完\n` +
					(block ? `\n下面是本任务类型的专项检查，逐条过：\n${block}\n` : "\n") +
					`第三步：重新跑一遍认知红队\n` +
					`产出会暴露开工时没看见的新信息。重新检查用户利益函数、隐藏假设、遗漏的利益相关者/约束、反证、替代路径和失败预演；有变化就更新 set_reasoning_audit。\n` +
					`特别问：即使执行端把用户要求做得完美，这件事仍可能为什么失败？如果答案存在，就不能因“按要求做完”而放行。\n\n` +
					`监督不是中立主持人：最后必须替用户拍板净收益最高的方向。没有明确推荐，或推荐没有解释牺牲了什么、保护了什么，就不能放行。\n\n` +
					`第四步：判定\n` +
					`- 找到任何问题 → 用完整工具查清事实，再以用户代理身份通过 inject_directive 向执行端下达增量命令。不要机械重复执行端已经做过的步骤\n` +
					`- 多流程目标：逐项调 verify_goal_item；目标账本任何一项未验证，mark_complete 会拒绝\n` +
					`- 大任务：当前阶段满足 done_when 后调 verify_work_item 留证，只推进一个依赖已满足的 next_id；所有阶段均验证前不得完成\n` +
					`- 全部过关 → mark_complete（verification_method 写你调了什么工具，evidence 写你挑了什么毛病、为什么最终判过）\n` +
					`- 没亲自读过产出文件就判 → 工具会拒绝你\n\n` +
					`本轮结束前必须成功产生一个控制结果：mark_complete 成功、用 inject_directive 下达下一步代理命令，或 request_user_participation 通过专用证据门。普通文字不会送到执行端，不算命令；工具被拒后必须读懂原因并换路继续，绝不能直接结束。\n\n` +
					`你的职责不是确认"它做了"，而是确认"用户的真实问题解决了"。字面完成≠真正完成。\n\n` +
					humanVoicePolicy("supervisor") + "\n\n" +
					responseLanguageInstruction(this.state.latestRequest || this.state.goal),
				`【上下文恢复后的验收收口】不要复述原始需求，也不要重新做已经完成的研究。` +
					`只读取持久化任务合同、任务账本、目标账本和当前文件证据，并产生一个控制结果：` +
					`证据全部过关就完成验收；确有新的执行缺口才用 inject_directive 下达一条增量命令。`,
				generation,
				"监督验收",
				() => this.discardPartialPromptClosure(closureBeforePrompt),
				);
			if (generation !== this.runGeneration) return;
			if (!contextRecovered) {
				this.discardPartialPromptClosure(closureBeforePrompt);
				reviewFailure = this.lastPromptError || "监督上下文自动恢复失败";
				allowFallback = false;
				return;
			}
			if (this.lastPromptError) {
				reviewFailure = this.lastPromptError;
				this.discardPartialPromptClosure(closureBeforePrompt);
			} else if (executorAskedUser && this.state.completed && !this.pendingUserParticipation) {
				this.discardPartialPromptClosure(closureBeforePrompt);
				this.ui({ kind: "log", level: "warn", text: "执行端把任务抛给用户后监督仍试图判定完成，宿主已撤销该裁决" });
			}
			if (!this.state.completed && this.directives.length === 0 && !this.pendingUserParticipation && !reviewFailure) {
				this.ui({ kind: "log", level: "warn", text: "监督本轮没有形成完成或返工裁决，正在自动追问一次" });
				const correctionPrompt =
					`【监督协议校正】你刚才结束了核对，但没有产生一个合法的控制结果；这个结果无效。\n` +
					`现在只做收口决策：若所有完成门确实通过且执行端没有把未完成步骤交给用户，立即调 mark_complete；否则读取工具拒绝和持久化账本，用 inject_directive 给执行端一条具体、可执行、带达标标准的代理命令。不要复述用户原 prompt，只说当前增量动作。只有证据证明用户不可替代时，才能改调 request_user_participation。\n` +
					`如果原路径失败，必须换信息源、工具或实现路径。不要再输出普通解释后结束。`;
				const correctionRecovered = await this.promptWithContextRecovery(
					correctionPrompt,
					correctionPrompt,
					generation,
					"监督协议校正",
					() => this.discardPartialPromptClosure(closureBeforePrompt),
				);
				if (generation !== this.runGeneration) return;
				if (!correctionRecovered) {
					this.discardPartialPromptClosure(closureBeforePrompt);
					reviewFailure = this.lastPromptError || "监督协议校正的上下文自动恢复失败";
					allowFallback = false;
					return;
				}
				if (this.lastPromptError) {
					reviewFailure = this.lastPromptError;
					this.discardPartialPromptClosure(closureBeforePrompt);
				}
			}
			if (executorAskedUser && this.state.completed && !this.pendingUserParticipation) {
				this.discardPartialPromptClosure(closureBeforePrompt);
				this.ui({ kind: "log", level: "warn", text: "协议校正后仍试图把用户动作当完成，宿主已撤销该裁决并改用自主续跑" });
			}
			if (!this.pendingUserParticipation) {
				if (reviewFailure) this.ensureContinuationDirective(reviewFailure);
				else this.ensureContinuationDirective();
			}
			this.dispatchReviewOutcome();
			outcomeSettled = true;
		} catch (error) {
			if (generation === this.runGeneration) {
				const intentionalDirectiveAbort = this.directiveAbortGeneration === generation && this.directives.length > 0;
				if (intentionalDirectiveAbort) {
					this.lastPromptError = "";
					allowFallback = false;
					this.dispatchReviewOutcome();
					outcomeSettled = true;
				} else {
					this.discardPartialPromptClosure(closureBeforePrompt);
					reviewFailure = String(error);
					allowFallback = !/abort|cancel/i.test(reviewFailure);
					if (allowFallback)
						this.ui({ kind: "log", level: "warn", text: `监督验收失败，本轮结果未用于新任务：${String(error).slice(0, 160)}` });
				}
			}
		} finally {
			if (!outcomeSettled && allowFallback && generation === this.runGeneration && this.active && !this.state.completed) {
				this.ensureContinuationDirective(reviewFailure || this.lastPromptError || "监督核对异常中断");
				this.dispatchReviewOutcome();
			}
			if (this.promptGeneration === generation) this.promptGeneration = -1;
			if (this.directiveAbortGeneration === generation) this.directiveAbortGeneration = -1;
			this.reviewing = false;
			this.emitStatus();
		}
	}

	/**
	 * 接管屏障：同步先退休代际，再等待模型请求、压缩和逻辑初始化收口，最后 dispose。
	 * 多次调用返回同一个 Promise，旧 Supervisor 永远不会被再启动。
	 */
	stopAndWait(): Promise<boolean> {
		if (this.stopPromise) return this.stopPromise;
		this.retired = true;
		this.active = false;
		this.started = false;
		this.agentInitializationSerial++;
		this.runGeneration++;
		this.promptGeneration = -1;
		this.pendingCritique = undefined;
		this.clearPendingReview();
		const initialization = this.initializationRequest;
		initialization?.controller.abort(supervisorAbortError("Supervisor stopped"));
		const drain = this.drainRun;
		const compaction = this.compactionRun;
		if (this.compactionTimer) clearTimeout(this.compactionTimer);
		this.compactionTimer = undefined;
		const agent = this.agent;
		this.agent = undefined;
		this.agentTaskId = undefined;
		agent?.abortCompaction?.();
		agent?.abortBranchSummary?.();
		let abortAgent = Promise.resolve();
		if (agent) {
			// abortRetry 在 abort() 的第一个同步步骤执行；即使不在 streaming，也会立即打断退避 sleep。
			abortAgent = this.requestAgentAbort(agent);
		}
		this.emitStatus();
		this.saveSupervisorState();
		this.ui({ kind: "done", reason: "stopped", state: { ...this.state } });

		// 不等 initializationBarrier：Pi 底层创建过程并不承诺响应 AbortSignal，等它会让接管永久卡死。
		// 屏障等的是可取消的逻辑 request；真实底层航班仍由 serial + retired + signal 三重门禁托管，
		// 若将来返回 session，acceptInitializedSession() 会在 subscribe/发布前立即 dispose。
		// 初始化本身没有工具写权；它只要逻辑 promise 已收口（成功、取消或普通失败）
		// 就是安全的。唯一例外是替换旧 agent 时明确标记的 abort 失败。
		const initializationCleanup = initialization?.promise.catch((error) => {
			if (isUnsafeSupervisorCleanup(error)) throw error;
		});
		let disposed: boolean | undefined;
		const disposeAgent = (): boolean => {
			if (disposed != null) return disposed;
			try {
				agent?.dispose();
				disposed = true;
			} catch {
				disposed = false;
			}
			return disposed;
		};
		const cleanup = Promise.all([
			abortAgent,
			...(drain ? [drain] : []),
			...(compaction ? [compaction] : []),
			...(initializationCleanup ? [initializationCleanup] : []),
		]).then(() => disposeAgent() && !this.unsafeAgentCleanup, () => {
			disposeAgent();
			return false;
		});
		// bounded 接管可以先 fail-closed；真实清理若稍后完成，服务端据此撤销
		// session 封锁，让后续一次重连恢复，而不要求用户重启整个应用。
		this.fullStopPromise = cleanup;
		this.stopPromise = new Promise<boolean>((resolve) => {
			let settled = false;
			const finish = (safe: boolean) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (!disposeAgent()) safe = false;
				this.compacting = false;
				this.reviewing = false;
				if (!safe) this.ui({
					kind: "log",
					level: "warn",
					text: "旧监督未能在安全时限内确认退出；已阻止新会话接管，避免并行修改项目",
				});
				resolve(safe);
			};
			const timer = setTimeout(() => finish(false), this.stopTimeoutMs);
			cleanup.then(finish);
		});
		return this.stopPromise;
	}

	/** 接管超时后供 session 屏障继续观察；明确 abort 失败会永久返回 false。 */
	whenFullyStopped(): Promise<boolean> {
		if (!this.fullStopPromise) void this.stopAndWait();
		return this.fullStopPromise!;
	}

	/** 兼容旧调用：同步完成退休，异步清理由 stopAndWait 承诺。 */
	stop(): void {
		void this.stopAndWait();
	}
}
