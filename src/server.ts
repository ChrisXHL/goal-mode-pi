import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, type Dirent } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import { SessionWatch, visibleUserText } from "./session-watch.ts";
import { readSupervisorHistory, SupervisorHistoryWriter } from "./supervisor-history.ts";
import type { SupervisorStatus, UIEvent } from "./ui-events.ts";
import type { LoopEvent } from "./loop.ts";
import { clearTranscriptCacheForProject, parseTranscriptLines, readTranscriptPage, sessionFiles } from "./transcript.ts";
import { sessionHasUserInteraction } from "./session-reuse.ts";
import { automaticSessionTitle } from "./session-title.ts";
import { archiveQueue, LegacyQueueError, listQueueIds, queueDeletionProblem, queueEditingProblem, QueueStore, queueStats } from "./queue-store.ts";
import { assertQueueDispatchConcurrency } from "./queue-limits.ts";
import { listQueueSkillOptions, queueMessagesFromPrompt, queueTitleFromInput } from "./queue-input.ts";
import { spreadsheetToQueueRows } from "./queue-import.ts";
import { canonicalProjectCwd } from "./project-path.ts";
import type { QueueItemInput, QueueMutablePatch, QueueWireEvent } from "./queue-types.ts";
import { OrdinarySessionLauncher } from "./session-launcher.ts";
import { reconcileQueueAfterRestart } from "./queue-recovery.ts";
import { TERMINAL_INPUT_PROTOCOL, type TerminalSubmissionKind } from "./terminal-input-protocol.ts";
import { RateLimitRecovery } from "./rate-limit-recovery.ts";
import { classifyRetryError, MAX_AGENT_RETRIES, RetryFailureBudget } from "./retry-policy.ts";
import { PendingRunInputHandoff } from "./run-input-handoff.ts";
import { InterruptedRunHandoff } from "./interrupted-run-handoff.ts";
import { startSupervisorWithRetry } from "./supervisor-start-retry.ts";
import { isStatusOnlyFollowup, isSupervisorDirective } from "./task-contract.ts";
import type { GoalModeState } from "./state.ts";
import { shouldAutoStopSettledQueueRuntime } from "./session-runtime-policy.ts";
import {
	hasUnconfirmedStopBarrier,
	resolveQueueSessionSlot,
	sessionStatusNotes,
	type PersistedSessionStatus,
} from "./session-termination-barrier.ts";
import { clearProjectHistoryFiles, isSessionHistoryCleared } from "./project-history-storage.ts";

/**
 * GUI 服务：
 *   左窗格 = 真实交互式 pi（node-pty）经 WS /pty 接到浏览器 xterm —— 执行交互 100% 原生
 *   右窗格 = 监督面板，监督只读 tail 执行端 session 后把核查结果经 SSE /events 推来
 *   DEMO=1 → 不起 pi，回放假监督事件，纯验证面板
 */
const __dir = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dir, "..");
const RENDERER = join(ROOT, "renderer");
const XTERM = join(ROOT, "node_modules", "@xterm");
const PORT = Number(process.env.PORT ?? 5780);
const DEMO = process.env.DEMO === "1";
const PROVIDER = process.env.PI_PROVIDER;
const WORKDIR = process.env.WORKDIR || process.cwd();

const clients = new Set<ServerResponse>();
type WireEvent = (UIEvent & { runToken?: string }) | LoopEvent | QueueWireEvent;
type QueueSessionOrigin = {
	queueId: string;
	queueTitle: string;
	queueState: string;
	itemId: string;
	sourceKey: string;
};
const queueOriginIndexes = new Map<string, Map<string, QueueSessionOrigin>>();
const dirtyQueueOriginIndexes = new Set<string>();

function broadcast(e: WireEvent) {
	const line = `data: ${JSON.stringify(e)}\n\n`;
	for (const res of clients) res.write(line);
}

// SSE 只推队列摘要。几百个 Item 的完整快照若在每个状态变化时广播，会形成 O(n²) 数据量；
// 明细由分页 API 按需读取，worker 文本则保留在 attempt/session 文件里。
function compactQueueEvent(event: QueueWireEvent): QueueWireEvent | undefined {
	if (event.kind !== "queue-snapshot") return event;
	return { ...event, snapshot: { ...event.snapshot, items: [] } };
}

function broadcastQueue(event: QueueWireEvent): void {
	try { dirtyQueueOriginIndexes.add(canonicalProjectCwd(event.cwd)); } catch { /* 非法事件不会污染反向索引。 */ }
	const compact = compactQueueEvent(event);
	if (compact) broadcast(compact);
}

type ActiveLoop = {
	stop(): void;
	on(event: "event", listener: (event: LoopEvent) => void): unknown;
	runOnce(): Promise<unknown>;
};
let activeLoop: ActiveLoop | undefined;
let activeLoopCwd = "";
type ActiveRun = {
	cwd: string;
	sessionId: string;
	runToken: string;
	connectionId: symbol;
	connectionGeneration: number;
	isTurnInFlight(): boolean;
	retryableFailures(): number;
	pendingInput(): string;
	pendingEditorInput(): string;
	pendingSupervisorReview(): string | undefined;
	supervisorStatus(): SupervisorStatus;
	supervisorState(): GoalModeState | undefined;
	supervisorSnapshotVersion(): number;
	occupiesQueueSlot(): boolean;
	attach(socket: WebSocket): boolean;
	stop(): Promise<boolean>;
};
type InitializingRun = {
	cwd: string;
	runToken: string;
	sessionId?: string;
	connectionId: symbol;
	connectionGeneration: number;
	cancel(): Promise<boolean>;
};
type RunConnectionClaim = {
	cwd: string;
	runToken: string;
	connectionId: symbol;
	generation: number;
	closed: boolean;
	/** true 后，ACK 过的可靠输入才已进入 RecoveringPty，可安全跨 runToken 接管。 */
	takeoverReady: boolean;
	sessionId?: string;
};
const activeRuns = new Map<string, ActiveRun>();
const initializingRuns = new Map<string, InitializingRun>();
type RunStopIntent = { cwd: string; sessionId?: string; expiresAt: number };
const runStopIntents = new Map<string, RunStopIntent>();
const RUN_STOP_INTENT_TTL_MS = 5 * 60_000;
const interruptedRuns = new InterruptedRunHandoff();
const runConnectionClaims = new Map<string, RunConnectionClaim>();
// runToken 解决同一浏览器任务重连；session claim 解决不同入口（队列/浏览器）
// 同时打开同一普通会话时的单写者问题。
const sessionConnectionClaims = new Map<string, RunConnectionClaim>();
// WebSocket 已收到、但尚未来得及交给 RecoveringPty 的终端输入。它独立于 session，
// 因此首次冷启动尚未分配 sessionId 时连续断线也能交给下一代 connection。
const pendingRunInputs = new PendingRunInputHandoff();
type SessionTerminationBarrier = { owner: symbol; cwd: string; sessionId: string; promise: Promise<boolean> };
const sessionTerminationBarriers = new Map<string, SessionTerminationBarrier>();
const sessionTerminationKey = (cwd: string, sessionId: string) => `${cwd}\0${sessionId}`;
let nextRunConnectionGeneration = 0;
const MAX_SESSION_REPLAY_BYTES = 512 * 1024;
const MAX_SESSION_REPLAY_CHUNKS = 1_024;
const MAX_SESSION_SOCKET_BUFFERED_BYTES = 4 * 1024 * 1024;
// SessionWatch 每 400ms 读取一次真实 user message。浏览器提交后先封锁，
// 给空 Enter / Pi 本地命令一个有界分类窗口；Queue 首消息则必须等真实记录。
const QUEUE_INPUT_CLASSIFICATION_TIMEOUT_MS = 5_000;
const supervisorDirectiveCommandId = (text: string): string | undefined =>
	/指令\s*ID\s*[:：]\s*([a-z0-9-]{8,})/i.exec(text)?.[1];

const activeRunForSession = (cwd: string, sessionId: string): ActiveRun | undefined =>
	[...activeRuns.values()]
		.filter((run) => run.cwd === cwd && run.sessionId === sessionId)
		.sort((a, b) => b.connectionGeneration - a.connectionGeneration)[0];
const initializingRunForSession = (cwd: string, sessionId: string): InitializingRun | undefined =>
	[...initializingRuns.values()]
		.filter((run) => run.cwd === cwd && run.sessionId === sessionId)
		.sort((a, b) => b.connectionGeneration - a.connectionGeneration)[0];
type QueueSlotHistoryEntry = { status: PersistedSessionStatus; notes: string[] };
const queueSlotHistoryCache = new Map<string, { expiresAt: number; entries: Map<string, QueueSlotHistoryEntry> }>();
const invalidateQueueSlotHistory = (cwd: string): void => {
	try { queueSlotHistoryCache.delete(canonicalProjectCwd(cwd)); } catch { /* 非法路径没有缓存。 */ }
};
const queueSlotHistory = (cwd: string): Map<string, QueueSlotHistoryEntry> => {
	const canonicalCwd = canonicalProjectCwd(cwd);
	const cached = queueSlotHistoryCache.get(canonicalCwd);
	if (cached && cached.expiresAt > Date.now()) return cached.entries;
	const entries = new Map<string, QueueSlotHistoryEntry>();
	try {
		const raw = readFileSync(join(canonicalCwd, ".goal-mode-pi", "loop-log.md"), "utf8");
		for (const block of raw.split(/\n(?=## )/)) {
			const marker = block.match(/^## \S+ (✅|⚠|○|●)/)?.[1];
			const session = block.match(/^会话：(\S+)$/m)?.[1];
			if (!marker || !session) continue;
			entries.set(session, {
				status: marker === "✅" ? "done" : marker === "⚠" ? "blocked" : marker === "●" ? "running" : "open",
				notes: [...block.matchAll(/^- (.+)$/gm)].map((match) => match[1]),
			});
		}
	} catch {
		/* 没有历史时由 undefined 生命周期继续 fail closed。 */
	}
	queueSlotHistoryCache.set(canonicalCwd, { expiresAt: Date.now() + 100, entries });
	return entries;
};
const queueSessionOccupiesSlot = (cwd: string, sessionId: string): boolean | undefined => {
	const persisted = queueSlotHistory(cwd).get(sessionId);
	const active = activeRunForSession(cwd, sessionId);
	const interrupted = interruptedRuns.findBySession(cwd, sessionId);
	return resolveQueueSessionSlot({
		terminationBarrier: sessionTerminationBarriers.has(sessionTerminationKey(cwd, sessionId)),
		persistedStatus: persisted?.status,
		persistedNotes: persisted?.notes,
		activeOccupies: active?.occupiesQueueSlot(),
		initializing: !!initializingRunForSession(cwd, sessionId),
		interruptedInFlight: !!interrupted && !!(
			interrupted.turnInFlight
			|| interrupted.pendingInput
			|| interrupted.pendingEditorInput
			|| interrupted.pendingSupervisorReview
		),
	}) ?? (isSessionHistoryCleared(cwd, sessionId) ? false : undefined);
};
const currentRunStopIntent = (runToken: string): RunStopIntent | undefined => {
	const intent = runStopIntents.get(runToken);
	if (!intent) return undefined;
	if (intent.expiresAt > Date.now()) return intent;
	runStopIntents.delete(runToken);
	return undefined;
};
const rememberRunStopIntent = (runToken: string, cwd: string, sessionId = ""): boolean => {
	const existing = currentRunStopIntent(runToken);
	if (existing && (existing.cwd !== cwd || (existing.sessionId && sessionId && existing.sessionId !== sessionId))) return false;
	runStopIntents.set(runToken, {
		cwd,
		...(sessionId || existing?.sessionId ? { sessionId: sessionId || existing!.sessionId } : {}),
		expiresAt: Date.now() + RUN_STOP_INTENT_TTL_MS,
	});
	return true;
};

/**
 * 断线状态必须在新连接真正接管前就有可恢复副本。条件删除让旧 TTL 不会删掉
 * 后来写入的更新记录。
 */
const rememberInterruptedRun = interruptedRuns.remember.bind(interruptedRuns);

const SAFE_RUN_TOKEN = /^[\w.-]{1,100}$/;
const SAFE_SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/;

function terminalInputFromSocketMessage(message: string): string {
	if (message.startsWith("{")) {
		try {
			const parsed = JSON.parse(message) as { type?: unknown; protocol?: unknown };
			if (parsed.type === "resize" || (parsed.type === "input" && parsed.protocol === TERMINAL_INPUT_PROTOCOL)) return "";
		} catch {
			// 不是控制帧的普通输入照常交给终端。
		}
	}
	return message;
}

function reliableTerminalInputFromSocketMessage(message: string): { clientInputId: string; text: string } | undefined {
	if (!message.startsWith("{")) return undefined;
	try {
		const parsed = JSON.parse(message) as { type?: unknown; protocol?: unknown; clientInputId?: unknown; data?: unknown };
		if (parsed.type !== "input" || parsed.protocol !== TERMINAL_INPUT_PROTOCOL) return undefined;
		return {
			clientInputId: typeof parsed.clientInputId === "string" ? parsed.clientInputId : "",
			text: typeof parsed.data === "string" ? parsed.data : "",
		};
	} catch {
		return undefined;
	}
}

type ActiveQueueCoordinator = {
	store: QueueStore;
	on(event: "event", listener: (event: QueueWireEvent) => void): unknown;
	start(): Promise<void>;
	stopDispatch(): Promise<void>;
	cancelPending(): Promise<void>;
	retryItem(itemId: string): Promise<void>;
	getSnapshot(): ReturnType<QueueStore["getSnapshot"]>;
	waitForIdle(): Promise<void>;
	dispose(): Promise<void>;
};
const activeQueues = new Map<string, ActiveQueueCoordinator>();
const queueKey = (cwd: string, queueId: string) => `${canonicalProjectCwd(cwd)}\0${queueId}`;
const deletingQueues = new Set<string>();
let serverShuttingDown = false;
const recoveredQueues = new Set<string>();
const queueRecoveries = new Map<string, Promise<void>>();
const projectQueueRecoveryFlights = new Map<string, Promise<void>>();
const queueCoordinatorFlights = new Map<string, Promise<ActiveQueueCoordinator>>();
const ordinarySessionLauncher = new OrdinarySessionLauncher({
	httpBaseUrl: `http://127.0.0.1:${PORT}`,
	wsBaseUrl: `ws://127.0.0.1:${PORT}`,
});

/** 队列恢复按项目懒执行；先核对原会话证据，确认空且停止才释放为可重试。 */
async function recoverPersistedQueue(cwd: string, queueId: string): Promise<void> {
	const canonicalCwd = canonicalProjectCwd(cwd);
	const key = queueKey(canonicalCwd, queueId);
	if (deletingQueues.has(key)) return;
	if (recoveredQueues.has(key)) return;
	const pending = queueRecoveries.get(key);
	if (pending) return pending;
	const recovery = (async () => {
		try {
			const store = new QueueStore(canonicalCwd, queueId);
			const reconciliation = await reconcileQueueAfterRestart({
				store,
				launcher: ordinarySessionLauncher,
				sessionOccupiesSlot: (sessionId) => queueSessionOccupiesSlot(canonicalCwd, sessionId),
			});
			const snapshot = store.getSnapshot();
			if (reconciliation.interrupted || reconciliation.accepted || reconciliation.retryable || snapshot.state === "cancelled") {
				broadcastQueue({ kind: "queue-snapshot", cwd: canonicalCwd, queueId, snapshot, stats: queueStats(snapshot) });
			}
			recoveredQueues.add(key);
		} catch (error) {
			if (error instanceof LegacyQueueError) {
				// 旧执行型队列只读展示，不参与 v2 项目并发核算。
				recoveredQueues.add(key);
				return;
			}
			// 损坏/暂时不可读的 v2 队列保留为未恢复，让后续请求能够重试；
			// 项目容量扫描会 fail closed，并把原因呈现在当前队列卡上。
			broadcastQueue({
				kind: "queue-needs-attention",
				cwd: canonicalCwd,
				queueId,
				itemId: "",
				reason: `队列恢复失败：${error instanceof Error ? error.message : String(error)}`,
			});
		}
	})().finally(() => queueRecoveries.delete(key));
	queueRecoveries.set(key, recovery);
	return recovery;
}

/** 任意队列开始派发前先恢复同项目的遗留交接，避免同一条消息被重复发送。 */
async function recoverPersistedProjectQueues(cwd: string): Promise<void> {
	const canonicalCwd = canonicalProjectCwd(cwd);
	const pending = projectQueueRecoveryFlights.get(canonicalCwd);
	if (pending) return pending;
	const recovery = Promise.all(listQueueIds(canonicalCwd).map((queueId) => recoverPersistedQueue(canonicalCwd, queueId)))
		.then(() => undefined)
		.finally(() => {
			if (projectQueueRecoveryFlights.get(canonicalCwd) === recovery) projectQueueRecoveryFlights.delete(canonicalCwd);
		});
	projectQueueRecoveryFlights.set(canonicalCwd, recovery);
	return recovery;
}

async function ensureQueueCoordinator(cwd: string, queueId: string): Promise<ActiveQueueCoordinator> {
	const canonicalCwd = canonicalProjectCwd(cwd);
	if (serverShuttingDown) throw new Error("应用正在关闭，不能再创建队列会话");
	const key = queueKey(canonicalCwd, queueId);
	if (deletingQueues.has(key)) throw new Error("队列正在删除，不能再开始派发");
	const existing = activeQueues.get(key);
	if (existing) return existing;
	const pending = queueCoordinatorFlights.get(key);
	if (pending) return pending;
	const creation = (async () => {
		await recoverPersistedProjectQueues(canonicalCwd);
		if (deletingQueues.has(key)) throw new Error("队列正在删除，不能再开始派发");
		if (serverShuttingDown) throw new Error("应用正在关闭，不能再创建队列会话");
		const recoveredExisting = activeQueues.get(key);
		if (recoveredExisting) return recoveredExisting;
		const { QueueCoordinator } = await import("./queue-coordinator.ts");
		if (deletingQueues.has(key)) throw new Error("队列正在删除，不能再开始派发");
		if (serverShuttingDown) throw new Error("应用正在关闭，不能再创建队列会话");
		// dynamic import 会让出事件循环；即使未来 single-flight 边界调整，也要在
		// 构造第二个 QueueStore 写者前再做一次 CAS。
		const racedExisting = activeQueues.get(key);
		if (racedExisting) return racedExisting;
		const coordinator = new QueueCoordinator({
			cwd: canonicalCwd,
			queueId,
			launcher: ordinarySessionLauncher,
			sessionOccupiesSlot: (sessionId) => queueSessionOccupiesSlot(canonicalCwd, sessionId),
		}) as ActiveQueueCoordinator;
		coordinator.on("event", (event) => {
			broadcastQueue(event);
			if (event.kind === "queue-snapshot" && ["cancelled", "dispatched"].includes(event.snapshot.state)) {
				setTimeout(() => {
					if (activeQueues.get(key) !== coordinator) return;
					activeQueues.delete(key);
					void coordinator.dispose();
				}, 100);
			}
		});
		activeQueues.set(key, coordinator);
		return coordinator;
	})();
	queueCoordinatorFlights.set(key, creation);
	try {
		return await creation;
	} finally {
		if (queueCoordinatorFlights.get(key) === creation) queueCoordinatorFlights.delete(key);
	}
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
	res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(value));
}

function readJsonBody(req: IncomingMessage, limit = 16 * 1024 * 1024): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk;
			if (Buffer.byteLength(raw) > limit) reject(new Error("request body too large"));
		});
		req.on("end", () => {
			try { resolve(JSON.parse(raw || "{}") as Record<string, unknown>); }
			catch (error) { reject(error); }
		});
		req.on("error", reject);
	});
}

function assertProjectDir(cwd: string): string {
	if (!cwd || !existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error("bad cwd");
	return realpathSync(cwd);
}

function queueSummary(store: QueueStore) {
	const snapshot = store.getSnapshot();
	const deletionProblem = queueDeletionProblem(snapshot);
	const editingProblem = queueEditingProblem(snapshot);
	return {
		...snapshot,
		items: undefined,
		stats: queueStats(snapshot),
		deletable: !deletionProblem,
		editable: !editingProblem,
		...(deletionProblem ? { deletionProblem } : {}),
		...(editingProblem ? { editingProblem } : {}),
	};
}

function queueSummaryForId(cwd: string, queueId: string): unknown {
	try {
		return queueSummary(new QueueStore(cwd, queueId));
	} catch (error) {
		return {
			id: queueId,
			title: queueId,
			cwd,
			state: "needs_attention",
			legacy: error instanceof LegacyQueueError,
			invalid: !(error instanceof LegacyQueueError),
			deletable: error instanceof LegacyQueueError,
			editable: false,
			...(!(error instanceof LegacyQueueError) ? { deletionProblem: "队列记录无法核对，不能安全删除" } : {}),
			error: error instanceof Error ? error.message : String(error),
			updatedAt: "",
			stats: { total: 0, pending: 0, dispatching: 0, dispatched: 0, dispatchFailed: 0, cancelled: 0, progress: 0 },
		};
	}
}

async function deletePersistedQueue(cwd: string, queueId: string): Promise<void> {
	const canonicalCwd = canonicalProjectCwd(cwd);
	const key = queueKey(canonicalCwd, queueId);
	if (deletingQueues.has(key)) throw new Error("队列正在删除");
	if (queueCoordinatorFlights.has(key) || queueRecoveries.has(key)) throw new Error("队列状态正在更新，请稍后重试删除");
	deletingQueues.add(key);
	try {
		const coordinator = activeQueues.get(key);
		let snapshot;
		try {
			snapshot = coordinator?.getSnapshot() ?? new QueueStore(canonicalCwd, queueId).getSnapshot();
		} catch (error) {
			// 旧版队列不参与当前普通会话派发，可直接归档；损坏的 v2 记录
			// 不能凭删除绕过不确定派发保护。
			if (!(error instanceof LegacyQueueError)) throw error;
		}
		if (snapshot) {
			const problem = queueDeletionProblem(snapshot);
			if (problem) throw new Error(`暂不能删除：${problem}`);
		}
		if (coordinator) {
			await coordinator.dispose();
			await coordinator.waitForIdle();
			const latest = coordinator.getSnapshot();
			const problem = queueDeletionProblem(latest);
			activeQueues.delete(key);
			if (problem) throw new Error(`暂不能删除：${problem}`);
		}
		archiveQueue(canonicalCwd, queueId);
		activeQueues.delete(key);
		recoveredQueues.delete(key);
		queueOriginIndexes.delete(canonicalCwd);
		dirtyQueueOriginIndexes.delete(canonicalCwd);
		broadcastQueue({ kind: "queue-deleted", cwd: canonicalCwd, queueId });
	} finally {
		deletingQueues.delete(key);
	}
}

/** Queue 提供的可选反向索引；普通会话模块本身不需要知道 Queue 存在。 */
function queueOriginForSession(cwd: string, sessionId: string): QueueSessionOrigin | undefined {
	const canonicalCwd = canonicalProjectCwd(cwd);
	const cached = queueOriginIndexes.get(canonicalCwd);
	if (cached && !dirtyQueueOriginIndexes.has(canonicalCwd)) return cached.get(sessionId);
	const next = new Map<string, QueueSessionOrigin>();
	for (const queueId of listQueueIds(cwd)) {
		try {
			const snapshot = new QueueStore(cwd, queueId).getSnapshot();
			for (const item of snapshot.items) {
				if (!item.sessionId || next.has(item.sessionId)) continue;
				next.set(item.sessionId, {
					queueId,
					queueTitle: snapshot.title,
					queueState: snapshot.state,
					itemId: item.id,
					sourceKey: item.sourceKey,
				});
			}
		} catch {
			// 旧版或损坏队列不阻断普通会话；它们没有可依赖的 v2 session 反向关系。
		}
	}
	queueOriginIndexes.set(canonicalCwd, next);
	dirtyQueueOriginIndexes.delete(canonicalCwd);
	return next.get(sessionId);
}

async function handleQueueRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
	try {
		if (url.pathname === "/queues/skills" && req.method === "GET") {
			const cwd = assertProjectDir(url.searchParams.get("cwd") || "");
			return sendJson(res, 200, { cwd, skills: await listQueueSkillOptions(cwd) });
		}
		if (url.pathname === "/queues/import" && req.method === "POST") {
			const body = await readJsonBody(req, 30 * 1024 * 1024);
			const cwd = assertProjectDir(String(body.cwd || ""));
			const prompt = String(body.prompt || "").trim();
			const fileName = String(body.fileName || "");
			const imported = await spreadsheetToQueueRows({ fileName, fileBase64: String(body.fileBase64 || "") });
			const items = await queueMessagesFromPrompt(cwd, prompt, imported.items);
			for (const item of items) ordinarySessionLauncher.validateMessage(item.message);
			const store = QueueStore.create(cwd, items, {
				title: queueTitleFromInput(fileName, prompt),
				dispatchConcurrency: body.dispatchConcurrency == null ? 2 : Number(body.dispatchConcurrency),
			});
			recoveredQueues.add(queueKey(cwd, store.queueId));
			touchProject(cwd);
			broadcastQueue({ kind: "queue-snapshot", cwd, queueId: store.queueId, snapshot: store.getSnapshot(), stats: queueStats(store.getSnapshot()) });

			let startError: string | undefined;
			if (body.startImmediately !== false) {
				try {
					const coordinator = await ensureQueueCoordinator(cwd, store.queueId);
					await coordinator.start();
				} catch (error) {
					startError = error instanceof Error ? error.message : String(error);
				}
			}
			const snapshot = activeQueues.get(queueKey(cwd, store.queueId))?.getSnapshot() ?? store.getSnapshot();
			return sendJson(res, 201, {
				snapshot,
				stats: queueStats(snapshot),
				imported: {
					sheetName: imported.sheetName,
					sheetNames: imported.sheetNames,
					headers: imported.headers,
					count: imported.items.length,
				},
				...(startError ? { startError } : {}),
			});
		}
		if (url.pathname === "/queues/origin" && req.method === "GET") {
			const cwd = assertProjectDir(url.searchParams.get("cwd") || "");
			const sessionId = url.searchParams.get("session") || "";
			if (!SAFE_SESSION_ID.test(sessionId)) throw new Error("sessionId 非法");
			const origin = queueOriginForSession(cwd, sessionId);
			if (!origin) return sendJson(res, 404, { error: "session has no queue origin" });
			return sendJson(res, 200, { cwd, sessionId, origin });
		}
		if (url.pathname === "/queues" && req.method === "GET") {
			const cwd = assertProjectDir(url.searchParams.get("cwd") || "");
			const ids = listQueueIds(cwd);
			await recoverPersistedProjectQueues(cwd);
			return sendJson(res, 200, { cwd, queues: ids.map((id) => queueSummaryForId(cwd, id)) });
		}
		if (url.pathname === "/queues" && req.method === "POST") {
			const body = await readJsonBody(req);
			const cwd = assertProjectDir(String(body.cwd || ""));
			const items = body.items as QueueItemInput[];
			if (!Array.isArray(items) || !items.length) throw new Error("items 必填");
			for (const item of items) ordinarySessionLauncher.validateMessage(String(item?.message ?? ""));
			const store = QueueStore.create(cwd, items, {
				title: String(body.title || ""),
				dispatchConcurrency: body.dispatchConcurrency == null ? 2 : Number(body.dispatchConcurrency),
			});
			recoveredQueues.add(queueKey(cwd, store.queueId));
			touchProject(cwd);
			broadcastQueue({ kind: "queue-snapshot", cwd, queueId: store.queueId, snapshot: store.getSnapshot(), stats: queueStats(store.getSnapshot()) });
			return sendJson(res, 201, { snapshot: store.getSnapshot(), stats: queueStats(store.getSnapshot()) });
		}

		const parts = url.pathname.split("/").filter(Boolean);
		if (parts[0] !== "queues" || !parts[1]) return sendJson(res, 404, { error: "queue route not found" });
		const queueId = parts[1];
		const actionBody = req.method === "POST" || req.method === "PATCH" ? await readJsonBody(req) : {};
		const cwd = assertProjectDir(url.searchParams.get("cwd") || String(actionBody.cwd || ""));
		if (req.method === "DELETE" && parts.length === 2) {
			await deletePersistedQueue(cwd, queueId);
			return sendJson(res, 200, {
				cwd,
				queueId,
				deleted: true,
				recoverable: true,
				message: "队列记录已移出活动目录；已创建的普通会话不受影响",
			});
		}
		await recoverPersistedQueue(cwd, queueId);
		const store = new QueueStore(cwd, queueId);

		if (req.method === "PATCH" && parts.length === 2) {
			const before = store.getSnapshot();
			const editingProblem = queueEditingProblem(before);
			if (editingProblem) throw new Error(editingProblem);
			const patch: QueueMutablePatch = {};
			if (Object.hasOwn(actionBody, "title")) {
				const title = String(actionBody.title || "").trim();
				if (!title) throw new Error("队列标题不能为空");
				if (title.length > 160) throw new Error("队列标题最多 160 个字符");
				patch.title = title;
			}
			if (Object.hasOwn(actionBody, "dispatchConcurrency")) {
				patch.dispatchConcurrency = assertQueueDispatchConcurrency(Number(actionBody.dispatchConcurrency));
			}
			const appendPrompt = Object.hasOwn(actionBody, "appendPrompt") ? String(actionBody.appendPrompt || "").trim() : "";
			if (!Object.keys(patch).length && !appendPrompt) throw new Error("没有可保存的队列修改");
			if (appendPrompt) {
				const replacements = before.items
					.filter((item) => item.status === "pending")
					.map((item) => {
						const original = store.readItemMessage(item.id);
						const message = original.trimEnd().endsWith(appendPrompt)
							? original
							: `${original.trimEnd()}\n\n${appendPrompt}`;
						ordinarySessionLauncher.validateMessage(message);
						return { itemId: item.id, expectedVersion: item.version, message };
					});
				if (replacements.length) await store.replacePendingMessages(replacements);
			}
			if (Object.keys(patch).length) await store.patchQueue(patch);
			const snapshot = store.getSnapshot();
			const stats = queueStats(snapshot);
			broadcastQueue({ kind: "queue-snapshot", cwd, queueId, snapshot, stats });
			return sendJson(res, 200, { snapshot, stats, appendedTo: appendPrompt ? before.items.filter((item) => item.status === "pending").length : 0 });
		}

		if (req.method === "PATCH" && parts[2] === "items" && parts[3] && parts.length === 4) {
			const message = String(actionBody.message ?? "");
			ordinarySessionLauncher.validateMessage(message);
			const expectedVersion = Number(actionBody.expectedVersion);
			if (!Number.isInteger(expectedVersion) || expectedVersion < 0) throw new Error("expectedVersion 必须是非负整数");
			await store.replacePendingMessages([{ itemId: parts[3], message, expectedVersion }]);
			const snapshot = store.getSnapshot();
			const item = snapshot.items.find((entry) => entry.id === parts[3]);
			const stats = queueStats(snapshot);
			broadcastQueue({ kind: "queue-snapshot", cwd, queueId, snapshot, stats });
			return sendJson(res, 200, { snapshot, stats, item, message: store.readItemMessage(parts[3]) });
		}

		if (req.method === "GET" && parts.length === 2) {
			const snapshot = store.getSnapshot();
			const offset = Number(url.searchParams.get("offset") || 0);
			const limit = Number(url.searchParams.get("limit") || 100);
			if (!Number.isInteger(offset) || offset < 0) throw new Error("offset 必须是非负整数");
			if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error("limit 必须是 1-200 的整数");
			const status = url.searchParams.get("status");
			if (status && !["pending", "dispatching", "dispatched", "dispatch_failed", "cancelled"].includes(status)) throw new Error("status 非法");
			const filtered = status ? snapshot.items.filter((item) => item.status === status) : snapshot.items;
			const pageItems = filtered.slice(offset, offset + limit);
			return sendJson(res, 200, {
				snapshot: { ...snapshot, items: pageItems },
				stats: queueStats(snapshot),
				page: { offset, limit, returned: pageItems.length, filteredTotal: filtered.length },
			});
		}

		if (req.method === "GET" && parts[2] === "items" && parts[3]) {
			const item = store.getSnapshot().items.find((entry) => entry.id === parts[3]);
			if (!item) return sendJson(res, 404, { error: "item not found" });
			return sendJson(res, 200, { item, message: store.readItemMessage(item.id) });
		}

		if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
		const action = parts[2];
		const validAction = action === "start" || action === "stop-dispatch" || action === "cancel-pending"
			|| (action === "items" && !!parts[3] && parts[4] === "retry-dispatch");
		if (!validAction) return sendJson(res, 404, { error: "unknown queue action" });
		const coordinator = await ensureQueueCoordinator(cwd, queueId);
		if (action === "start") await coordinator.start();
		else if (action === "stop-dispatch") await coordinator.stopDispatch();
		else if (action === "cancel-pending") await coordinator.cancelPending();
		else await coordinator.retryItem(parts[3]!);
		const snapshot = coordinator.getSnapshot();
		return sendJson(res, 200, { snapshot, stats: queueStats(snapshot) });
	} catch (error) {
		const status = error instanceof LegacyQueueError ? 409 : /not found|不存在/i.test(String(error)) ? 404 : 400;
		return sendJson(res, status, { error: String(error instanceof Error ? error.message : error) });
	}
}

// pi 的执行器和监督器会连带加载大批 agent 依赖。项目壳启动不需要它们，真正打开会话时再加载。
async function loadLiveRuntime() {
	const [ptyExec, supervisor, policy] = await Promise.all([
		import("./pty-exec.ts"),
		import("./supervisor.ts"),
		import("./policy.ts"),
	]);
	return { spawnRecoveringPiPty: ptyExec.spawnRecoveringPiPty, Supervisor: supervisor.Supervisor, executorBrief: policy.executorBrief };
}

// —— 项目列表（全局，跨项目）+ 每个项目的历史（读它自己的 .goal-mode-pi/loop-log.md）——
const GLOBAL_DIR = join(homedir(), ".goal-mode-pi");
const PROJ_FILE = join(GLOBAL_DIR, "projects.json");
interface ProjEntry {
	path: string;
	addedAt: number;
	lastOpenedAt: number;
}
function loadProjects(): ProjEntry[] {
	try {
		const raw = (JSON.parse(readFileSync(PROJ_FILE, "utf8")).projects as ProjEntry[]) || [];
		const unique = new Map<string, ProjEntry>();
		for (const entry of raw) {
			if (!entry || typeof entry.path !== "string") continue;
			let identity = entry.path;
			try { identity = canonicalProjectCwd(entry.path); } catch { /* 已移走的项目仍保留，方便用户从侧栏删除。 */ }
			const previous = unique.get(identity);
			if (!previous) unique.set(identity, { ...entry, path: identity });
			else {
				previous.addedAt = Math.min(previous.addedAt, entry.addedAt);
				previous.lastOpenedAt = Math.max(previous.lastOpenedAt, entry.lastOpenedAt);
			}
		}
		return [...unique.values()].sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
	} catch {
		return [];
	}
}
function saveProjects(p: ProjEntry[]) {
	// 写失败（权限/磁盘满）不能抛：这函数在 ws 连接回调里被同步调用，抛出会掀翻整个 server → 所有 pty 断连
	try {
		mkdirSync(GLOBAL_DIR, { recursive: true });
		writeFileSync(PROJ_FILE, JSON.stringify({ projects: p }, null, 2));
	} catch (err) {
		console.error("saveProjects 失败（已忽略，不影响会话）:", String(err));
	}
}
function touchProject(path: string) {
	const identity = canonicalProjectCwd(path);
	const p = loadProjects();
	const e = p.find((x) => x.path === identity);
	if (e) e.lastOpenedAt = Date.now();
	else p.unshift({ path: identity, addedAt: Date.now(), lastOpenedAt: Date.now() });
	p.sort((a, b) => b.lastOpenedAt - a.lastOpenedAt);
	saveProjects(p);
}
function projectList() {
	// 首屏只需要项目名；历史在用户选中项目后才读，不能让一个长项目拖住整个应用启动。
	return loadProjects().map((e) => ({ ...e, name: basename(e.path), exists: existsSync(e.path) }));
}

function projectHistoryClearProblem(cwd: string): string | undefined {
	if (activeLoopCwd === cwd) return "这个项目的自驱动任务仍在运行，请先结束任务再清空历史";
	if ([...activeRuns.values()].some((run) => run.cwd === cwd)) return "这个项目仍有执行中的会话，请先结束任务再清空历史";
	if ([...initializingRuns.values()].some((run) => run.cwd === cwd)) return "这个项目仍有正在启动的会话，请稍后再清空历史";
	if ([...sessionTerminationBarriers.values()].some((barrier) => barrier.cwd === cwd)) {
		return "这个项目仍有尚未确认停止的会话，暂不能清空历史";
	}
	if (interruptedRuns.hasLiveProject(cwd)) return "这个项目仍有等待恢复的会话，暂不能清空历史";
	const queueBusy = [...activeQueues.values()].some((coordinator) => {
		const snapshot = coordinator.getSnapshot();
		return snapshot.cwd === cwd
			&& (snapshot.state === "dispatching" || snapshot.state === "cancelling"
				|| snapshot.items.some((item) => item.status === "dispatching"));
	});
	if (queueBusy) return "这个项目的队列仍在派发会话，请先暂停队列再清空历史";
	const queuePrefix = `${cwd}\0`;
	if ([...queueCoordinatorFlights.keys()].some((key) => key.startsWith(queuePrefix))
		|| [...queueRecoveries.keys()].some((key) => key.startsWith(queuePrefix))
		|| projectQueueRecoveryFlights.has(cwd)) {
		return "这个项目的队列状态正在核对，请稍后再清空历史";
	}
	return undefined;
}

/** 历史 = 解析该项目 loop-log.md 的分节（## <iso> <状态>\n目标：…\n- 笔记…）。✅=验过 ⚠=卡住 ○=没验完。 */
function projectHistory(cwd: string, opts: { includeEmptySessions?: boolean } = {}) {
	const f = join(cwd, ".goal-mode-pi", "loop-log.md");
	type HistoryEntry = { time: string; status: "done" | "blocked" | "open" | "running"; goal: string; notes: string[]; session?: string };
	const entries: HistoryEntry[] = [];
	const sessions = new Map<string, HistoryEntry>();
	if (existsSync(f)) {
		for (const block of readFileSync(f, "utf8").split(/\n(?=## )/)) {
			const m = block.match(/^## (\S+) (✅|⚠|○|●)/);
			if (!m) continue;
			const goal = (block.match(/^目标：(.+)$/m)?.[1] ?? "").trim();
			const session = block.match(/^会话：(\S+)$/m)?.[1];
			const notes = [...block.matchAll(/^- (.+)$/gm)].map((x) => x[1]);
			const status: HistoryEntry["status"] = m[2] === "✅" ? "done" : m[2] === "⚠" ? "blocked" : m[2] === "●" ? "running" : "open";
			const entry = { time: m[1], status, goal, notes, session };
			if (!session) entries.push(entry); // loop/老记录没有 session，仍按独立任务展示
			else {
				const old = sessions.get(session);
				if (!old) sessions.set(session, entry);
				else {
					// 一个 session 只是一场对话：首条用户消息当标题，最新块提供状态/活动时间/核查笔记。
					old.time = entry.time;
					old.status = entry.status;
					old.notes = entry.notes;
				}
			}
		}
	}
	// 标题以首条真实用户输入为准。旧记录即使当时未写成功，也会在读取时自动修复。
	for (const entry of sessions.values()) {
		if (entry.goal === "新会话" || /^<skill\b/i.test(entry.goal)) {
			const firstUser = readSessionTitle(cwd, entry.session!);
			if (firstUser) entry.goal = firstUser;
			else if (!opts.includeEmptySessions) continue; // 从未输入的空壳不应占一条历史
		}
		entries.push(entry);
	}
	entries.sort((a, b) => b.time.localeCompare(a.time)); // 最新活动在前
	let pending = 0;
	try {
		const bl = readFileSync(join(cwd, ".goal-mode-pi", "backlog.md"), "utf8");
		pending = (bl.match(/^\s*-\s*\[\s\]/gm) || []).length;
	} catch {
		/* 没有 backlog */
	}
	return { entries, pending };
}

/** 最近创建、但用户从未输入过的 live 会话可以安全复用。 */
function reusableEmptySession(cwd: string): string | undefined {
	return projectHistory(cwd, { includeEmptySessions: true }).entries.find((entry) =>
		entry.session && entry.goal === "新会话" && !sessionHasUserInteraction(cwd, entry.session),
	)?.session;
}

/** 一条历史分节的文本（●=进行中 ✅=验过 ⚠=卡住 ○=没验完）。 */
function historyBlock(time: string, status: "●" | "✅" | "⚠" | "○", goal: string, notes: string[], session?: string) {
	const g = goal.replace(/\s*\n+\s*/g, " ").trim().slice(0, 300);
	const lines = notes
		.filter(Boolean)
		.map((n) => `- ${n.replace(/\s*\n+\s*/g, " ").slice(0, 200)}`)
		.join("\n");
	const sess = session ? `会话：${session}\n` : "";
	return `## ${time} ${status}\n目标：${g}\n${sess}${lines ? `${lines}\n` : ""}\n`;
}

/** live 对话历史以 session 为唯一键：整场会话永远只有一条，后续消息只更新它。 */
function upsertSessionHistory(cwd: string, session: string, goal: string, status: "●" | "✅" | "⚠" | "○", notes: string[]) {
	if (!session || !goal.trim()) return;
	const dir = join(cwd, ".goal-mode-pi");
	const f = join(dir, "loop-log.md");
	mkdirSync(dir, { recursive: true });
	const now = new Date().toISOString();
	const replacement = historyBlock(now, status, goal, notes, session).trimEnd();
	let raw = "";
	try {
		raw = readFileSync(f, "utf8");
	} catch {
		/* 首场会话 */
	}
	const blocks = raw ? raw.split(/\n(?=## )/) : [];
	let first = -1;
	const kept: string[] = [];
	for (const block of blocks) {
		if (block.match(/^会话：(\S+)$/m)?.[1] === session) {
			if (first < 0) first = kept.length;
			continue; // 顺手折叠这个 session 过去已产生的重复块
		}
		kept.push(block.trimEnd());
	}
	if (first < 0) kept.push(replacement);
	else kept.splice(first, 0, replacement);
	writeFileSync(f, `${kept.filter(Boolean).join("\n")}\n`);
	invalidateQueueSlotHistory(cwd);
}

const sessionTitleCache = new Map<string, string>();

function clearProjectHistoryCaches(cwd: string): void {
	invalidateQueueSlotHistory(cwd);
	clearTranscriptCacheForProject(cwd);
	const prefix = `${cwd}\0`;
	for (const key of [...sessionTitleCache.keys()]) {
		if (key.startsWith(prefix)) sessionTitleCache.delete(key);
	}
}

/** 标题从首条真实用户输入生成；空会话不缓存，下一次输入后仍可被自动命名。 */
function readSessionTitle(cwd: string, id: string): string {
	const key = `${cwd}\0${id}`;
	if (sessionTitleCache.has(key)) return sessionTitleCache.get(key) ?? "";
	const files = sessionFiles(cwd, id) ?? [];
	for (const f of files) {
		for (const msg of parseTranscriptLines(readFileSync(f, "utf8").split("\n"))) {
			if (msg.role === "user" && msg.text) {
				const title = automaticSessionTitle(msg.text);
				if (title) sessionTitleCache.set(key, title);
				return title;
			}
		}
	}
	return "";
}


const VENDOR: Record<string, string> = {
	"/vendor/xterm.js": join(XTERM, "xterm", "lib", "xterm.js"),
	"/vendor/xterm.css": join(XTERM, "xterm", "css", "xterm.css"),
	"/vendor/addon-fit.js": join(XTERM, "addon-fit", "lib", "addon-fit.js"),
};

const server = createServer((req, res) => {
	const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);

	if (url.pathname === "/events") {
		res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
		res.write(`data: ${JSON.stringify({ kind: "log", level: "info", text: DEMO ? "演示模式" : "已连接" })}\n\n`);
		clients.add(res);
		req.on("close", () => clients.delete(res));
		if (DEMO) runDemo();
		return;
	}

	if (url.pathname === "/defaults") {
		res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ home: homedir() }));
		return;
	}

	if (url.pathname === "/queues" || url.pathname.startsWith("/queues/")) {
		void handleQueueRequest(req, res, url);
		return;
	}

	// 新会话不是一次性资源：若上一次只是打开终端却还没输入，前端应继续用它。
	if (url.pathname === "/sessions/reusable" && req.method === "GET") {
		const cwd = url.searchParams.get("cwd") || "";
		if (!cwd || !existsSync(cwd) || !statSync(cwd).isDirectory()) return void res.writeHead(400).end("bad cwd");
		res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ session: reusableEmptySession(cwd) || "" }));
		return;
	}

	// —— 项目与历史 ——
	if (url.pathname === "/projects" && req.method === "GET") {
		res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ projects: projectList() }));
		return;
	}
	if ((url.pathname === "/projects/add" || url.pathname === "/projects/remove") && req.method === "POST") {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", async () => {
			try {
				const p = (JSON.parse(raw || "{}").path as string) || "";
				let selectedPath: string | undefined;
				if (url.pathname === "/projects/add") {
					selectedPath = assertProjectDir(p);
					touchProject(selectedPath);
				} else {
					let identity = p;
					try { identity = canonicalProjectCwd(p); } catch { /* 不存在的旧项目按原路径移除。 */ }
					saveProjects(loadProjects().filter((x) => x.path !== identity));
				}
				res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ projects: projectList(), ...(selectedPath ? { path: selectedPath } : {}) }));
			} catch (err) {
				res.writeHead(400).end(String(err));
			}
		});
		return;
	}
	if (url.pathname === "/history" && req.method === "GET") {
		const cwd = url.searchParams.get("cwd") || "";
		if (!cwd || !existsSync(cwd)) return void res.writeHead(400).end("bad cwd");
		res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(projectHistory(cwd)));
		return;
	}
	if (url.pathname === "/history/clear" && req.method === "POST") {
		void readJsonBody(req).then((body) => {
			const cwd = assertProjectDir(String(body.cwd || ""));
			const problem = projectHistoryClearProblem(cwd);
			if (problem) return sendJson(res, 409, { error: problem });
			const result = clearProjectHistoryFiles(cwd);
			clearProjectHistoryCaches(cwd);
			broadcast({ kind: "history-changed", cwd });
			return sendJson(res, 200, result);
		}).catch((error) => {
			if (!res.headersSent) sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
		});
		return;
	}
	if (url.pathname === "/transcript" && req.method === "GET") {
		const cwd = url.searchParams.get("cwd") || "";
		const id = url.searchParams.get("id") || "";
		const beforeRaw = url.searchParams.get("before");
		const before = beforeRaw == null ? undefined : Number(beforeRaw);
		if (!cwd || !existsSync(cwd)) return void res.writeHead(400).end("bad cwd");
		if (beforeRaw != null && (!Number.isInteger(before) || before! < 0)) return void res.writeHead(400).end("bad cursor");
		void readTranscriptPage(cwd, id, before).then((transcript) => {
			if (!transcript) return void res.writeHead(404).end("no transcript");
			res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(transcript));
		}).catch(() => {
			if (!res.headersSent) res.writeHead(500).end("transcript unavailable");
		});
		return;
	}
	if (url.pathname === "/supervisor-history" && req.method === "GET") {
		const cwd = url.searchParams.get("cwd") || "";
		const id = url.searchParams.get("id") || "";
		if (!cwd || !existsSync(cwd) || !statSync(cwd).isDirectory()) return void res.writeHead(400).end("bad cwd");
		const history = readSupervisorHistory(cwd, id);
		if (!history) return void res.writeHead(404).end("no supervisor history");
		res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(history));
		return;
	}
	if (url.pathname === "/thinking/latest" && req.method === "GET") {
		const cwd = url.searchParams.get("cwd") || "";
		const run = activeRuns.get(url.searchParams.get("run") || "");
		if (!cwd || !existsSync(cwd) || !statSync(cwd).isDirectory()) return void res.writeHead(400).end("bad cwd");
		try {
			const file = run?.cwd === cwd
				? join(cwd, ".goal-mode-pi", "runs", run.sessionId, "thinking", "latest.json")
				: join(cwd, ".goal-mode-pi", "thinking", "latest.json");
			const body = readFileSync(file);
			res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(body);
		} catch {
			res.writeHead(404).end("no thinking trace");
		}
		return;
	}
	if (url.pathname === "/context/latest" && req.method === "GET") {
		const cwd = url.searchParams.get("cwd") || "";
		const run = activeRuns.get(url.searchParams.get("run") || "");
		if (!cwd || !existsSync(cwd) || !statSync(cwd).isDirectory()) return void res.writeHead(400).end("bad cwd");
		try {
			const file = run?.cwd === cwd
				? join(cwd, ".goal-mode-pi", "runs", run.sessionId, "context", "latest.json")
				: join(cwd, ".goal-mode-pi", "context", "latest.json");
			const body = readFileSync(file);
			res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(body);
		} catch {
			res.writeHead(404).end("no context status");
		}
		return;
	}
	if (url.pathname === "/sessions/active-run" && req.method === "GET") {
		try {
			const cwd = assertProjectDir(url.searchParams.get("cwd") || "");
			const sessionId = url.searchParams.get("session") || "";
			if (!SAFE_SESSION_ID.test(sessionId)) throw new Error("sessionId 非法");
			const run = activeRunForSession(cwd, sessionId);
			if (!run) {
				// 初始化中的 runtime 不是 inactive。前端必须 fail closed 并稍后
				// 重试，不能因为 Pi 还没分配完会话就启动第二个进程。
				if (initializingRunForSession(cwd, sessionId)) {
					return void res.writeHead(503, { "Cache-Control": "no-store" }).end("session runtime is initializing");
				}
				return void res.writeHead(404, { "Cache-Control": "no-store" }).end("session has no active runtime");
			}
			const { runToken } = run;
			const claim = runConnectionClaims.get(runToken);
			const sessionClaim = sessionConnectionClaims.get(sessionTerminationKey(cwd, sessionId));
			if (!run || !claim || !sessionClaim || claim.closed
				|| run.connectionId !== claim.connectionId || run.connectionId !== sessionClaim.connectionId
				|| sessionClaim.runToken !== runToken || run.cwd !== cwd || run.sessionId !== sessionId) {
				return void res.writeHead(503, { "Cache-Control": "no-store" }).end("active session runtime is changing generation");
			}
			res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify({
				cwd,
				sessionId,
				runToken,
				supervisorStatus: run.supervisorStatus(),
				supervisorState: run.supervisorState(),
				supervisorSnapshotVersion: run.supervisorSnapshotVersion(),
			}));
		} catch (error) {
			res.writeHead(400, { "Cache-Control": "no-store" }).end(error instanceof Error ? error.message : String(error));
		}
		return;
	}
	if (url.pathname === "/sessions/stop" && req.method === "POST") {
		try {
			const cwd = assertProjectDir(url.searchParams.get("cwd") || "");
			const sessionId = url.searchParams.get("session") || "";
			const runToken = url.searchParams.get("run") || "";
			if (sessionId && !SAFE_SESSION_ID.test(sessionId)) throw new Error("sessionId 非法");
			if (!SAFE_RUN_TOKEN.test(runToken)) throw new Error("runToken 非法");
			const finishStop = (stopping: Promise<boolean>): void => {
				void stopping.then((stopped) => {
					if (res.writableEnded || res.destroyed) return;
					if (stopped) res.writeHead(200, { "Cache-Control": "no-store" }).end("stopped");
					else res.writeHead(503, { "Cache-Control": "no-store" }).end("runtime termination not confirmed");
				}).catch((error) => {
					if (!res.writableEnded && !res.destroyed) {
						res.writeHead(500, { "Cache-Control": "no-store" }).end(error instanceof Error ? error.message : String(error));
					}
				});
			};
			const run = activeRuns.get(runToken);
			if (run) {
				if (run.cwd !== cwd || (sessionId && run.sessionId !== sessionId)) {
					return void res.writeHead(409, { "Cache-Control": "no-store" }).end("runtime generation changed");
				}
				if (!rememberRunStopIntent(runToken, cwd, run.sessionId)) {
					return void res.writeHead(409, { "Cache-Control": "no-store" }).end("runtime stop intent conflicts");
				}
				finishStop(run.stop());
				return;
			}
			const initializing = initializingRuns.get(runToken);
			if (initializing) {
				if (initializing.cwd !== cwd || (sessionId && initializing.sessionId && initializing.sessionId !== sessionId)) {
					return void res.writeHead(409, { "Cache-Control": "no-store" }).end("runtime generation changed");
				}
				if (!rememberRunStopIntent(runToken, cwd, initializing.sessionId || sessionId)) {
					return void res.writeHead(409, { "Cache-Control": "no-store" }).end("runtime stop intent conflicts");
				}
				finishStop(initializing.cancel());
				return;
			}
			// 旧 iframe 的迟到 stop 绝不能按 session 杀掉后来的新代。
			if (sessionId && (activeRunForSession(cwd, sessionId) || initializingRunForSession(cwd, sessionId))) {
				return void res.writeHead(409, { "Cache-Control": "no-store" }).end("runtime generation changed");
			}
			// stop 可能比刚创建 iframe 的 WS upgrade 更早到达。保留短期
			// 取消意图，让迟到的 /pty 在 spawn 前被拒绝，不能返回 404 后又暗中启动。
			if (!rememberRunStopIntent(runToken, cwd, sessionId)) {
				return void res.writeHead(409, { "Cache-Control": "no-store" }).end("runtime stop intent conflicts");
			}
			res.writeHead(200, { "Cache-Control": "no-store" }).end("stopped-before-start");
		} catch (error) {
			res.writeHead(400, { "Cache-Control": "no-store" }).end(error instanceof Error ? error.message : String(error));
		}
		return;
	}
	if (url.pathname === "/run/info" && req.method === "GET") {
		const runToken = url.searchParams.get("run") || "";
		const run = activeRuns.get(runToken);
		const claim = runConnectionClaims.get(runToken);
		// claim 只表示“这条连接赢得初始化权”，不是应用层 ready。必须等同代际的
		// ActiveRun 已建好，前端才可启动稳定计时并清零重连预算。
		if (!run || !claim || claim.closed || run.connectionId !== claim.connectionId)
			return void res.writeHead(404, { "Cache-Control": "no-store" }).end("run not ready");
		res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify({
			cwd: run.cwd,
			sessionId: run.sessionId,
			connectionGeneration: run.connectionGeneration,
			supervisorStatus: run.supervisorStatus(),
			supervisorState: run.supervisorState(),
			supervisorSnapshotVersion: run.supervisorSnapshotVersion(),
		}));
		return;
	}

	// —— 循环模式：跑一轮自驱动 loop，所有事件经 SSE 推到看板 ——
	if (url.pathname === "/loop/start" && req.method === "POST") {
		let raw = "";
		req.on("data", (c) => (raw += c));
		req.on("end", async () => {
			try {
				const requestedCwd = JSON.parse(raw || "{}").cwd as string;
				if (!requestedCwd || !existsSync(requestedCwd) || !statSync(requestedCwd).isDirectory()) {
					return void res.writeHead(400).end("bad cwd");
				}
				const cwd = assertProjectDir(requestedCwd);
				touchProject(cwd);
				if (DEMO) {
					runLoopDemo();
					return void res.writeHead(200).end("ok");
				}
				activeLoop?.stop();
				const { Loop } = await import("./loop.ts");
				const loop = new Loop({
					workdir: cwd,
					provider: PROVIDER,
					maxGoalsPerRun: Number(process.env.MAX_GOALS ?? 3),
					perGoalTimeoutMs: Number(process.env.GOAL_TIMEOUT_MS ?? 0),
				});
				activeLoop = loop;
				activeLoopCwd = cwd;
				loop.on("event", (e: LoopEvent) => {
					broadcast(e);
					// loop 每完成一件活就落了历史 → 侧栏/项目页立刻刷
					if (e.kind === "loop" && (e.sub === "goal-done" || e.sub === "round-done")) {
						broadcast({ kind: "history-changed", cwd });
					}
				});
				loop.runOnce()
					.catch((err) => broadcast({ kind: "log", level: "warn", text: `loop 出错: ${String(err)}` }))
					.finally(() => {
						if (activeLoop === loop) activeLoopCwd = "";
					});
				res.writeHead(200).end("ok");
			} catch (err) {
				res.writeHead(400).end(String(err));
			}
		});
		return;
	}
	if (url.pathname === "/loop/stop" && req.method === "POST") {
		activeLoop?.stop();
		activeLoopCwd = "";
		res.writeHead(200).end("ok");
		return;
	}

	if (VENDOR[url.pathname]) {
		const ct = url.pathname.endsWith(".css") ? "text/css" : "text/javascript";
		// 先读文件再发头：writeHead 后 readFileSync 若抛错，catch 里再 writeHead 会 ERR_HTTP_HEADERS_SENT 把整个进程干崩
		try {
			const body = readFileSync(VENDOR[url.pathname]);
			res.writeHead(200, { "Content-Type": ct }).end(body);
		} catch {
			res.writeHead(404).end("vendor missing");
		}
		return;
	}

	const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
	// 同上：必须先把文件读出来（可能抛），再发响应头，否则 favicon.ico 等不存在的请求会击垮 server → pty ws 断开 → 终端能聚焦却打不了字
	try {
		const ext = file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "text/html";
		const body = readFileSync(join(RENDERER, file));
		res.writeHead(200, { "Content-Type": `${ext}; charset=utf-8` }).end(body);
	} catch {
		res.writeHead(404).end("not found");
	}
});

// —— 左窗格：真实 pi 终端经 WS ——
const wss = new WebSocketServer({ server, path: "/pty" });
wss.on("connection", async (ws, req) => {
	if (serverShuttingDown) {
		ws.close(1001, "server-shutdown");
		return;
	}
	if (DEMO) {
		ws.send("\x1b[90m[DEMO] 这里在真实模式下是一个内嵌的交互式 pi 终端\x1b[0m\r\n");
		return;
	}
	// 用户选的项目文件夹经 ?cwd= 传来；校验是真实目录
	const requestUrl = new URL(req.url ?? "/", "http://localhost");
	const qcwd = requestUrl.searchParams.get("cwd");
	let cwd: string;
	try {
		cwd = assertProjectDir(qcwd || WORKDIR);
	} catch {
		ws.send(`\x1b[31m目录不存在：${qcwd || WORKDIR}\x1b[0m\r\n`);
		ws.close();
		return;
	}
	touchProject(cwd);
	// ?session=<id> → 续接那场会话（点历史"接着聊"）；校验 id 且目录真实存在才续
	const qsess = requestUrl.searchParams.get("session") || "";
	const requestedRunToken = requestUrl.searchParams.get("run") || "";
	if (!SAFE_RUN_TOKEN.test(requestedRunToken)) {
		ws.close(1008, "invalid-run-token");
		return;
	}
	const runToken = requestedRunToken;
	// 用户明确选择“新建会话”时，绝不能把尚未输入的旧空会话塞回去。
	const forceNewSession = requestUrl.searchParams.get("new") === "1";
	const requestedAllocatedSessionId = requestUrl.searchParams.get("newSession") || "";
	if (requestedAllocatedSessionId && (!forceNewSession || !SAFE_SESSION_ID.test(requestedAllocatedSessionId))) {
		ws.close(1008, "invalid-new-session-id");
		return;
	}
	const allocatedSessionId = requestedAllocatedSessionId && !existsSync(join(cwd, ".goal-mode-pi", "sessions", requestedAllocatedSessionId))
		? requestedAllocatedSessionId
		: undefined;
	if (requestedAllocatedSessionId && !allocatedSessionId) {
		ws.close(1008, "allocated-session-already-exists");
		return;
	}
	const requestedSessionId = SAFE_SESSION_ID.test(qsess) && existsSync(join(cwd, ".goal-mode-pi", "sessions", qsess)) ? qsess : undefined;
	if (qsess && !requestedSessionId) {
		ws.close(1008, "requested-session-not-found");
		return;
	}
	const stopIntent = currentRunStopIntent(runToken);
	if (stopIntent) {
		const intendedStoppedSession = requestedSessionId || allocatedSessionId || "";
		if (stopIntent.cwd !== cwd || (stopIntent.sessionId && intendedStoppedSession && stopIntent.sessionId !== intendedStoppedSession)) {
			ws.close(1008, "run-stop-intent-conflict");
		} else {
			// HTTP stop 可以比另一条 TCP 上的 WS upgrade 先到。取消意图
			// 命中时在任何 claim、动态 import 或 spawn 之前结束。
			ws.close(1000, "run-cancelled-before-start");
		}
		return;
	}
	// 所有活动会话都由 server runtime 持有。无论它最初来自手动新建还是 Queue，
	// 再次打开都只能 attach/detach，不能把查看动作变成 stop + --continue。
	const requestedActiveRun = requestedSessionId
		? activeRunForSession(cwd, requestedSessionId)
		: activeRuns.get(runToken);
	const wantsAttach = requestUrl.searchParams.get("attach") === "1"
		|| (!!requestedActiveRun && requestedActiveRun.runToken === runToken);
	if (wantsAttach) {
		if (requestedActiveRun && requestedActiveRun.runToken !== runToken) {
			ws.close(4410, "active-run-token-changed");
			return;
		}
		// active-run 查询和 WS 建立之间仍有时间窗；在真正附着时再次验证同一代
		// owner/claim。任何失效都 fail closed，绝不掉进下面会 stop 进程的 takeover。
		const attachedRun = requestedActiveRun ?? activeRuns.get(runToken);
		const attachedSessionId = requestedSessionId || attachedRun?.sessionId || "";
		const attachedClaim = runConnectionClaims.get(runToken);
		const attachedSessionClaim = attachedSessionId
			? sessionConnectionClaims.get(sessionTerminationKey(cwd, attachedSessionId))
			: undefined;
		if (!attachedRun || !attachedClaim || !attachedSessionClaim || attachedClaim.closed
			|| attachedRun.connectionId !== attachedClaim.connectionId
			|| attachedRun.connectionId !== attachedSessionClaim.connectionId
			|| attachedSessionClaim.runToken !== runToken
			|| attachedRun.cwd !== cwd || attachedRun.sessionId !== attachedSessionId
			|| attachedClaim.cwd !== cwd || attachedClaim.sessionId !== attachedSessionId) {
			ws.close(4410, "active-run-ended");
			return;
		}
		if (attachedRun.attach(ws)) return;
		ws.close(1013, "active-run-attach-not-ready");
		return;
	}
	if (requestedActiveRun) {
		// 同一 session 已有 runtime，但调用方拿着另一枚 token。让它重新发现并
		// attach；这里绝不隐式终止旧 runtime。
		ws.close(4410, "active-run-token-changed");
		return;
	}
	const previousRun = runToken ? activeRuns.get(runToken) : undefined;
	const interruptedRun = runToken ? interruptedRuns.findByRunToken(runToken) : undefined;
	const previousClaim = runToken ? runConnectionClaims.get(runToken) : undefined;
	if (runToken && (
		(previousRun && previousRun.cwd !== cwd)
		|| (interruptedRun && interruptedRun.cwd !== cwd)
		|| (previousClaim && previousClaim.cwd !== cwd)
		|| pendingRunInputs.hasCwdConflict(runToken, cwd)
	)) {
		ws.close(1008, "run-token-cwd-conflict");
		return;
	}
	const resumableInterruptedSession = interruptedRun && interruptedRun.expiresAt > Date.now() && interruptedRun.cwd === cwd && existsSync(join(cwd, ".goal-mode-pi", "sessions", interruptedRun.sessionId))
		? interruptedRun.sessionId
		: undefined;
	// 断线恢复与旧版页面仍可复用空会话；用户明确新建时则必须生成独立会话。
	const resumeSessionId = requestedSessionId || previousRun?.sessionId || resumableInterruptedSession || (forceNewSession ? undefined : reusableEmptySession(cwd));
	const explicitSessionId = requestedSessionId || allocatedSessionId;
	if (runToken && explicitSessionId && (
		(previousRun && previousRun.sessionId !== explicitSessionId)
		|| (resumableInterruptedSession && resumableInterruptedSession !== explicitSessionId)
		|| (previousClaim?.sessionId && previousClaim.sessionId !== explicitSessionId)
	)) {
		ws.close(1008, "run-token-session-conflict");
		return;
	}
	const canResumeInterrupted = !!interruptedRun && interruptedRun.expiresAt > Date.now() && interruptedRun.cwd === cwd && interruptedRun.sessionId === resumeSessionId;
	const interruptedSessionRun = resumeSessionId
		? interruptedRuns.findBySession(cwd, resumeSessionId)
		: undefined;
	const resumableRunState = canResumeInterrupted ? interruptedRun : interruptedSessionRun;
	// 打开一个仍在后台运行的普通会话会更换 runToken，但不能丢掉它的在途轮次。
	// 先复制运行状态，再经过单写者屏障停旧 owner，最后在同一 session 续跑。
	const activeSessionOwner = resumeSessionId
		? [...activeRuns.values()]
			.filter((run) => run.cwd === cwd && run.sessionId === resumeSessionId)
			.sort((a, b) => b.connectionGeneration - a.connectionGeneration)[0]
		: undefined;
	const sameTokenSessionOwner = previousRun?.sessionId === resumeSessionId ? previousRun : undefined;
	const handoffOwner = activeSessionOwner ?? sameTokenSessionOwner;
	const intendedSessionId = resumeSessionId || allocatedSessionId;
	const existingSessionClaim = intendedSessionId
		? sessionConnectionClaims.get(sessionTerminationKey(cwd, intendedSessionId))
		: undefined;
	if (existingSessionClaim && !existingSessionClaim.closed && existingSessionClaim.runToken !== runToken) {
		const readyOwner = activeRuns.get(existingSessionClaim.runToken);
		if (!existingSessionClaim.takeoverReady
			|| pendingRunInputs.pendingInputs(existingSessionClaim.runToken, existingSessionClaim.connectionId).length > 0
			|| !readyOwner
			|| readyOwner.connectionId !== existingSessionClaim.connectionId
			|| readyOwner.sessionId !== intendedSessionId) {
			// 不覆盖尚在初始化的 owner。它可能已经缓存了首条消息，输入仍绑定原
			// runToken；让新入口稍后重连，避免消息困在旧交接槽。
			ws.close(1013, "session-owner-initializing");
			return;
		}
	}
	const initialTurnInFlight = handoffOwner?.isTurnInFlight() ?? resumableRunState?.turnInFlight ?? false;
	const retryFailureBudget = new RetryFailureBudget(handoffOwner?.retryableFailures() ?? resumableRunState?.retryableFailures ?? 0);
	const inheritedSupervisorReview = handoffOwner?.pendingSupervisorReview() ?? resumableRunState?.pendingSupervisorReview;

	// 同步抢占 runToken，必须发生在第一个 await 之前。两个重连即使同时进入，只有
	// 最新 generation 能越过后面的 CAS 并创建 Pi；旧 generation 的广播也从此静默。
	const connectionId = Symbol(runToken || "anonymous-run");
	const connectionGeneration = ++nextRunConnectionGeneration;
	// 上一代 connection 可能还停在 runtime/旧进程终止等待阶段，尚未拥有 session。
	// 先同步接管它已收到的终端输入，再替换 claim，连续重连也不会把键入留在 loser 中。
	let connectionPendingInput = pendingRunInputs.claim(runToken, cwd, connectionId);
	if (intendedSessionId) {
		const bound = pendingRunInputs.bindSession(runToken, cwd, connectionId, intendedSessionId);
		if (bound.status === "conflict") {
			pendingRunInputs.release(runToken, connectionId);
			ws.close(1008, "run-input-session-conflict");
			return;
		}
		// 换 token 打开同一 session 时，旧 owner 尚未交付的普通输入与可靠帧
		// 已一起迁到本 connection；legacy 文本也必须进入同一初始恢复缓冲。
		connectionPendingInput = bound.text;
	}
	const statePendingInput = handoffOwner ? handoffOwner.pendingInput() : (resumableRunState?.pendingInput ?? "");
	const statePendingEditorInput = handoffOwner ? handoffOwner.pendingEditorInput() : (resumableRunState?.pendingEditorInput ?? "");
	// 两段都是尚未交给任何 PTY 的真实输入，不能按 UTF-16 截尾后冒充完整交接。
	// 超过共享字节上限时由 RecoveringPty 明确拒绝，本轮保持两份恢复证据供重连对账。
	const inheritedPendingInput = `${statePendingEditorInput}${statePendingInput}${connectionPendingInput}`;
	const connectionClaim: RunConnectionClaim = {
		cwd,
		runToken,
		connectionId,
		generation: connectionGeneration,
		closed: false,
		takeoverReady: false,
		...(resumeSessionId || allocatedSessionId ? { sessionId: resumeSessionId || allocatedSessionId } : {}),
	};
	if (runToken) runConnectionClaims.set(runToken, connectionClaim);
	let claimedSessionKey = resumeSessionId || allocatedSessionId ? sessionTerminationKey(cwd, resumeSessionId || allocatedSessionId!) : "";
	if (claimedSessionKey) sessionConnectionClaims.set(claimedSessionKey, connectionClaim);
	const ownsConnectionClaim = () => (!runToken || runConnectionClaims.get(runToken)?.connectionId === connectionId)
		&& (!claimedSessionKey || sessionConnectionClaims.get(claimedSessionKey)?.connectionId === connectionId);
	const broadcastRun = (e: UIEvent) => {
		if (ownsConnectionClaim()) broadcast({ ...e, runToken });
	};
	let runtimeStopping = false;
	let requestRuntimeStop: ((preserveInterruptedState: boolean, socketCode?: number, socketReason?: string) => Promise<boolean>) | undefined;
	let cancelSpawnedRuntime: (() => Promise<boolean>) | undefined;
	// WebSocket 握手早于动态 runtime 初始化。首个 await 前先接住所有帧，等 PTY、
	// retry controller 和 Supervisor 都建好后再按原顺序消费，冷启动输入不能落地即丢。
	let socketMessageHandler: ((message: string) => void) | undefined;
	let drainReliableInputs = (): void => undefined;
	let notifySupervisorAfterExecutorRestart = (): void => undefined;
	let writableSubscription: { dispose(): void } | undefined;
	let earlySocketMessages: string[] = [];
	let earlySocketBytes = 0;
	const runtimeSockets = new Set<WebSocket>();
	const socketBindings = new Map<WebSocket, { message(raw: WebSocket.RawData): void; detach(): void }>();
	const reliableInputReplySockets = new Map<string, Set<WebSocket>>();
	const terminalReplay: Array<{ data: Buffer; isBinary: boolean }> = [];
	let terminalReplayBytes = 0;
	const sendSocketFrame = (socket: WebSocket, data: string | Buffer, isBinary = false): boolean => {
		if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > MAX_SESSION_SOCKET_BUFFERED_BYTES) return false;
		try {
			socket.send(data, { binary: isBinary });
			return true;
		} catch {
			return false;
		}
	};
	const sendReliableInputAck = (clientInputId: string, immediateSocket?: WebSocket): void => {
		if (!ownsConnectionClaim()) return;
		const targets = reliableInputReplySockets.get(clientInputId) ?? (immediateSocket ? new Set([immediateSocket]) : new Set<WebSocket>());
		const frame = JSON.stringify({ protocol: TERMINAL_INPUT_PROTOCOL, type: "input-ack", clientInputId });
		for (const target of targets) {
			if (sendSocketFrame(target, frame)) continue;
			// 输入已进 PTY 却没发出 ACK 时，不能让客户端留在一条
			// 看似正常的连接上永久等待。主动断开会促使它按同一
			// clientInputId 重发，session 级 tombstone 只会补 ACK，不会重复写 PTY。
			try { if (target.readyState === WebSocket.OPEN) target.close(1013, "input-ack-backpressure"); } catch { /* ignore */ }
		}
		reliableInputReplySockets.delete(clientInputId);
	};
	const sendReliableInputNack = (clientInputId: string, reason: string, socket: WebSocket): void => {
		if (!ownsConnectionClaim()) return;
		if (sendSocketFrame(socket, JSON.stringify({ protocol: TERMINAL_INPUT_PROTOCOL, type: "input-nack", clientInputId, reason }))) return;
		// NACK 也是可靠输入协议的终态回复。发送失败时必须打断
		// 连接，让客户端重连/对账，不能让它在假健康连接上永久等待。
		try { if (socket.readyState === WebSocket.OPEN) socket.close(1013, "input-nack-backpressure"); } catch { /* ignore */ }
	};
	const rememberReliableInputReply = (clientInputId: string, socket: WebSocket): void => {
		let targets = reliableInputReplySockets.get(clientInputId);
		if (!targets) {
			targets = new Set<WebSocket>();
			reliableInputReplySockets.set(clientInputId, targets);
		}
		targets.add(socket);
	};
	const acceptReliableInput = (message: string, socket: WebSocket): boolean => {
		const input = reliableTerminalInputFromSocketMessage(message);
		if (!input) return false;
		const result = pendingRunInputs.acceptInput(runToken, cwd, connectionId, input.clientInputId, input.text);
		if (result.status === "rejected") {
			sendReliableInputNack(input.clientInputId, result.reason, socket);
			return true;
		}
		const stillPending = pendingRunInputs.pendingInputs(runToken, connectionId)
			.some((frame) => frame.clientInputId === input.clientInputId);
		if (result.status === "duplicate" && !stillPending) {
			// 已交付墓碑只补 ACK；任务可能早已收口，不能把终态槽位重新复活。
			sendReliableInputAck(input.clientInputId, socket);
			return true;
		}
		rememberReliableInputReply(input.clientInputId, socket);
		// 一个已 ready 的 owner 也可能在此刻新收到了可靠帧。先关闭跨
		// runToken 接管窗口，只有 drain 真正写进 RecoveringPty 后再打开。
		connectionClaim.takeoverReady = false;
		drainReliableInputs();
		return true;
	};
	const receiveSocketMessage = (socket: WebSocket, raw: WebSocket.RawData): void => {
		if (!ownsConnectionClaim()) return;
		const message = raw.toString();
		if (acceptReliableInput(message, socket)) return;
		if (socketMessageHandler) return void socketMessageHandler(message);
		pendingRunInputs.append(runToken, cwd, connectionId, terminalInputFromSocketMessage(message));
		earlySocketMessages.push(message);
		earlySocketBytes += Buffer.byteLength(message);
		while (earlySocketBytes > 65_536 && earlySocketMessages.length > 1) {
			earlySocketBytes -= Buffer.byteLength(earlySocketMessages.shift()!);
		}
	};
	const detachRuntimeSocket = (socket: WebSocket): void => {
		const binding = socketBindings.get(socket);
		if (!binding) return;
		socketBindings.delete(socket);
		runtimeSockets.delete(socket);
		socket.off("message", binding.message);
		socket.off("close", binding.detach);
		socket.off("error", binding.detach);
		for (const targets of reliableInputReplySockets.values()) targets.delete(socket);
	};
	const bindRuntimeSocket = (socket: WebSocket): boolean => {
		if (runtimeStopping || !ownsConnectionClaim() || socket.readyState !== WebSocket.OPEN) return false;
		if (socketBindings.has(socket)) return true;
		const message = (raw: WebSocket.RawData) => receiveSocketMessage(socket, raw);
		const detach = () => detachRuntimeSocket(socket);
		socketBindings.set(socket, { message, detach });
		runtimeSockets.add(socket);
		socket.on("message", message);
		socket.once("close", detach);
		socket.once("error", detach);
		return true;
	};
	const attachRuntimeSocket = (socket: WebSocket): boolean => {
		// 一个 session 只保留一个可写 attachment。替换连接只关闭界面通道，
		// runtime、Pi、SessionWatch 和 Supervisor 的 identity 都不变化。
		for (const previous of [...runtimeSockets]) {
			if (previous === socket) continue;
			detachRuntimeSocket(previous);
			try { if (previous.readyState === WebSocket.OPEN) previous.close(4409, "session-viewer-superseded"); } catch { /* ignore */ }
			}
			if (!bindRuntimeSocket(socket)) return false;
			// PTY 输出始终走文本帧；二进制帧专用于服务端回放边界，终端里打印同样的 JSON 也不会伪造控制状态。
			const replayStart = JSON.stringify({ protocol: TERMINAL_INPUT_PROTOCOL, type: "replay-start" });
			if (!sendSocketFrame(socket, Buffer.from(replayStart), true)) {
				detachRuntimeSocket(socket);
				try { socket.close(1013, "session-replay-backpressure"); } catch { /* ignore */ }
				return false;
			}
			for (const chunk of terminalReplay) {
				if (!sendSocketFrame(socket, chunk.data, chunk.isBinary)) {
				detachRuntimeSocket(socket);
				try { socket.close(1013, "session-replay-backpressure"); } catch { /* ignore */ }
				return false;
				}
			}
			const replayEnd = JSON.stringify({ protocol: TERMINAL_INPUT_PROTOCOL, type: "replay-end" });
			if (!sendSocketFrame(socket, Buffer.from(replayEnd), true)) {
				detachRuntimeSocket(socket);
				try { socket.close(1013, "session-replay-backpressure"); } catch { /* ignore */ }
				return false;
			}
			return true;
	};
	const closeRuntimeSockets = (code: number, reason: string): void => {
		for (const socket of [...runtimeSockets]) {
			detachRuntimeSocket(socket);
			try { if (socket.readyState === WebSocket.OPEN) socket.close(code, reason); } catch { /* ignore */ }
		}
	};
	const abandonRuntimeInitialization = (code: number, reason: string, terminalMessage = ""): void => {
		if (runtimeStopping) return;
		runtimeStopping = true;
		connectionClaim.closed = true;
		if (terminalMessage) {
			for (const socket of runtimeSockets) sendSocketFrame(socket, terminalMessage);
		}
		closeRuntimeSockets(code, reason);
		pendingRunInputs.release(runToken, connectionId);
		if (runToken && initializingRuns.get(runToken)?.connectionId === connectionId) initializingRuns.delete(runToken);
		if (runToken && runConnectionClaims.get(runToken)?.connectionId === connectionId) runConnectionClaims.delete(runToken);
		if (claimedSessionKey && sessionConnectionClaims.get(claimedSessionKey)?.connectionId === connectionId) sessionConnectionClaims.delete(claimedSessionKey);
	};
	bindRuntimeSocket(ws);
	// 必须在第一个 await 之前登记。这样 iframe 刚创建就关闭时，
	// /sessions/stop 仅凭 provisional runToken 也能取消冷启动，不会留下孤儿 Pi。
	const initializingRun: InitializingRun = {
		cwd,
		runToken,
		...(intendedSessionId ? { sessionId: intendedSessionId } : {}),
		connectionId,
		connectionGeneration,
		cancel: async () => {
			if (!runtimeStopping) abandonRuntimeInitialization(1000, "initialization-cancelled");
			return cancelSpawnedRuntime ? cancelSpawnedRuntime() : true;
		},
	};
	if (runToken) initializingRuns.set(runToken, initializingRun);

	// 先写一份可恢复交接记录再停止旧进程。即使新连接在动态加载期间也断了，
	// 下一条连接仍能拿到 session、同轮失败预算和待监督验收。
	if (runToken && resumeSessionId) {
		rememberInterruptedRun(runToken, {
			cwd,
			sessionId: resumeSessionId,
			turnInFlight: initialTurnInFlight,
			retryableFailures: retryFailureBudget.failures,
			// connectionPendingInput 仍由 runToken 交接槽持有；这里仅快照旧 PTY 的
			// 未送达输入，避免下一次重连从两个所有者各取一份而重复提交。
			...(statePendingInput ? { pendingInput: statePendingInput } : {}),
			...(statePendingEditorInput ? { pendingEditorInput: statePendingEditorInput } : {}),
			...(inheritedSupervisorReview ? { pendingSupervisorReview: inheritedSupervisorReview } : {}),
		});
	}
	// 必须先停旧进程再打开同一 session；新 claim 已生效，所以旧 generation 的
	// supervisor.stop()/迟到事件不会污染新连接。
	const pendingTerminations: Promise<boolean>[] = [];
	const claimedSessionId = resumeSessionId || allocatedSessionId;
	if (claimedSessionId) {
		const barrier = sessionTerminationBarriers.get(sessionTerminationKey(cwd, claimedSessionId));
		if (barrier) pendingTerminations.push(barrier.promise);
		if (activeSessionOwner && activeSessionOwner !== previousRun) pendingTerminations.push(activeSessionOwner.stop());
	}
	if (previousRun) pendingTerminations.push(previousRun.stop());
	if (pendingTerminations.length) {
		const stopped = (await Promise.all(pendingTerminations)).every(Boolean);
		if (!ownsConnectionClaim()) {
			abandonRuntimeInitialization(4409, "superseded-while-stopping");
			return;
		}
		if (!stopped) {
			abandonRuntimeInitialization(1011, "previous-process-still-running", "\x1b[31m旧执行进程未能安全退出；为避免同一任务并行双写，本次不启动新进程。\x1b[0m\r\n");
			return;
		}
	}

	// 直到用户明确进入会话才加载 pi 与监督器；首屏项目列表不为它们付冷启动成本。
	let runtime: Awaited<ReturnType<typeof loadLiveRuntime>>;
	try {
		runtime = await loadLiveRuntime();
	} catch (err) {
		abandonRuntimeInitialization(1011, "runtime-load-failed", `\x1b[31m加载执行环境失败：${String(err)}\x1b[0m\r\n`);
		return;
	}
	if (serverShuttingDown || !ownsConnectionClaim()) {
		abandonRuntimeInitialization(4409, "superseded-before-spawn");
		return;
	}
	// pi 起不来（权限/依赖缺失等）→ 明确告知并关闭，让前端重连/提示，而不是留一个能聚焦却打不了字的死终端
	let exec: ReturnType<typeof runtime.spawnRecoveringPiPty>;
	let processRecoveryExhausted = false;
	try {
			exec = runtime.spawnRecoveringPiPty({
				cwd,
				provider: PROVIDER,
				appendSystemPrompt: runtime.executorBrief(),
				resumeSessionId,
				sessionId: allocatedSessionId,
				initialTurnInFlight,
				initialPendingInput: inheritedPendingInput,
				onRestartWait: (delayMs, attempt, error) => {
					broadcastRun({
						kind: "log",
						level: "warn",
						text: `执行进程异常中断：${error}。${Math.ceil(delayMs / 1000)} 秒后续接同一会话（第 ${attempt}/${MAX_AGENT_RETRIES} 次）`,
					});
				},
			onRestarted: (attempt) => {
				broadcastRun({ kind: "log", level: "info", text: `执行进程已恢复，正在从中断点继续（第 ${attempt}/${MAX_AGENT_RETRIES} 次）` });
				notifySupervisorAfterExecutorRestart();
			},
			onRestartsExhausted: (_attempts, error) => {
				processRecoveryExhausted = true;
				broadcastRun({ kind: "log", level: "warn", text: `执行进程连续 ${MAX_AGENT_RETRIES} 次恢复失败，已停止自动重试：${error}` });
			},
		});
	} catch (err) {
		abandonRuntimeInitialization(1011, "pi-spawn-failed", `\x1b[31m启动 pi 失败：${String(err)}\x1b[0m\r\n`);
		return;
	}
	initializingRun.sessionId = exec.sessionId;
	const terminationKey = sessionTerminationKey(cwd, exec.sessionId);
	let terminationBarrier: SessionTerminationBarrier | undefined;
	let terminationEventual: Promise<boolean> | undefined;
	let stopSupervisorAndWait: () => Promise<boolean> = async () => true;
	let waitSupervisorFullyStopped: () => Promise<boolean> = async () => true;
	const beginTermination = (): Promise<boolean> => {
		if (terminationBarrier) return terminationBarrier.promise;
		// 执行端和监督端共享同一个接管屏障。只等 PTY 会让旧监督仍可运行
		// bash/edit/write，与新代监督并行修改同一项目。
		const executorStop = exec.stopAndWait();
		const supervisorStop = stopSupervisorAndWait();
		const supervisorFullyStopped = waitSupervisorFullyStopped();
		const promise = Promise.allSettled([executorStop, supervisorStop]).then(([executor, supervisor]) =>
			executor.status === "fulfilled" && executor.value === true
				&& supervisor.status === "fulfilled" && supervisor.value === true,
		);
		// spawn 后尚未登记成 ActiveRun 的两个冲突/取消分支没有 requestRuntimeStop
		// 包装层；它们一旦明确返回 false，必须在离开 initializer 前持久化硬屏障。
		void promise.then((stopped) => {
			const active = runToken ? activeRuns.get(runToken) : undefined;
			if (!stopped && active?.connectionId !== connectionId) {
				persistUnconfirmedShutdownBarrier({ cwd, sessionId: exec.sessionId });
			}
		});
		// PTY leader 退出不等于它启动的工具进程组已清理。
		// executorStop=false 时必须继续封锁，不能用 onExit 替代安全确认。
		terminationEventual = Promise.allSettled([executorStop, supervisorFullyStopped]).then(([executor, supervisor]) =>
			executor.status === "fulfilled" && executor.value === true
				&& supervisor.status === "fulfilled" && supervisor.value === true,
		);
		terminationBarrier = { owner: connectionId, cwd, sessionId: exec.sessionId, promise };
		sessionTerminationBarriers.set(terminationKey, terminationBarrier);
		void terminationEventual.then((stopped) => {
			if (stopped && terminationBarrier && sessionTerminationBarriers.get(terminationKey) === terminationBarrier) {
				sessionTerminationBarriers.delete(terminationKey);
				shutdownTerminationCandidates.delete(terminationKey);
			}
		});
		return promise;
	};
	cancelSpawnedRuntime = beginTermination;
	// spawn 当前是同步的，但仍做一次 CAS：未来实现若在内部引入异步初始化，旧
	// generation 也只能杀掉自己，不能覆盖最新 owner。
	if (!ownsConnectionClaim()) {
		await beginTermination();
		abandonRuntimeInitialization(4409, "superseded-after-spawn");
		return;
	}
	if (!intendedSessionId) {
		const bound = pendingRunInputs.bindSession(runToken, cwd, connectionId, exec.sessionId);
		if (bound.status === "conflict") {
			pendingRunInputs.release(runToken, connectionId);
			await beginTermination();
			abandonRuntimeInitialization(1008, "run-input-session-conflict");
			return;
		}
	}
	// 初始交接文本已经由 RecoveringPty 持有（尚未写入时也可从 exec.pendingInput 取回）；
	// 这里只消费上一代前缀。本连接在初始化 await 期间新收到的帧仍留在全局交接槽。
	pendingRunInputs.consume(runToken, connectionId, connectionPendingInput);
	connectionClaim.sessionId = exec.sessionId;
	if (!claimedSessionKey) {
		claimedSessionKey = sessionTerminationKey(cwd, exec.sessionId);
		sessionConnectionClaims.set(claimedSessionKey, connectionClaim);
	}
	let pendingSupervisorReview = inheritedSupervisorReview;
	let supervisorReviewGeneration = inheritedSupervisorReview ? 1 : 0;
	let reconciledTurnEndKey = "";
	function reviewTextKey(text: string): string {
		return text.replace(/\s+/g, " ").trim();
	}
	let currentSupervisorStatus: SupervisorStatus = inheritedSupervisorReview
		? { phase: "queued", busy: true }
		: { phase: "initializing", busy: true };
	let currentSupervisorState: GoalModeState | undefined;
	let currentSupervisorSnapshotVersion = 0;
	let supervisorUnavailable = false;
	let executorTaskTurnSettled = false;
	let currentTurnStatusOnly = false;
	let settleSupervisorUnavailable = (): void => undefined;
	// Queue 只观察这个权威布尔值来限流，不接管普通会话生命周期。
	// 冷启动先 fail closed；读到旧会话状态后再收窄。
	let queueSlotOccupied = true;
	let releaseQueueSlotWhenSupervisorSettles = false;
	let queueInputAwaitingClassification = false;
	let drainPendingSupervisorDirective = (): void => undefined;
	// user_bash 与普通 agent turn 可以交错：例如模型仍在生成时，用户直接
	// 输入 !sleep 60。它有自己的 Pi 生命周期，不能让原 turn-end 顺手释放。
	// Pi 的本地 shell 使用独立进程组；Pi 自身崩溃不能证明 shell 已退出。
	// 因此进程恢复时绝不清这个 Map：缺少配对 end 就 fail closed，避免旧 shell
	// 仍在写项目时 Queue 又启动下一项。
	const activeBashCommands = new Map<string, { command: string; startedAt: number }>();
	let shellClassificationTransferInProgress = false;
	// 成功的 custom end 后，Pi 还会稍后（streaming 时可能延迟很久）写一条
	// 原生 bashExecution。tombstone 让旧记录只确认自己的旧 lifecycle，
	// 绝不按同名 command 删除后来新开的长 shell。
	const completedBashAwaitingNativeRecord: Array<{ executionId: string; command: string; endedAt: number }> = [];
	type PendingInputClassification = {
		version: number;
		kind: Exclude<TerminalSubmissionKind, "empty" | "tui">;
		persistent: boolean;
		deliveredAt: number;
		timer?: ReturnType<typeof setTimeout>;
	};
	const pendingInputClassifications = new Map<number, PendingInputClassification>();
	let shellTerminationUnconfirmed = false;
	const captureUnconfirmedShellTermination = (): void => {
		if (activeBashCommands.size > 0
			|| [...pendingInputClassifications.values()].some((item) => item.kind === "shell")) {
			shellTerminationUnconfirmed = true;
		}
	};
	const refreshQueueInputClassification = (): void => {
		queueInputAwaitingClassification = pendingInputClassifications.size > 0;
	};
	const removePendingInputClassification = (version: number): PendingInputClassification | undefined => {
		const pending = pendingInputClassifications.get(version);
		if (!pending) return undefined;
		if (pending.timer) clearTimeout(pending.timer);
		pendingInputClassifications.delete(version);
		if (pending.kind === "unknown") exec.clearSpeculativeTurn(version);
		refreshQueueInputClassification();
		drainPendingSupervisorDirective();
		return pending;
	};
	const clearQueueInputClassificationReservations = (): void => {
		for (const version of [...pendingInputClassifications.keys()]) removePendingInputClassification(version);
	};
	const reserveQueueInputClassification = (
		submission: { version: number; kind: Exclude<TerminalSubmissionKind, "empty" | "tui"> },
		persistent: boolean,
	): void => {
		const existing = pendingInputClassifications.get(submission.version);
		if (existing) {
			existing.persistent ||= persistent;
			if (existing.persistent && existing.timer) {
				clearTimeout(existing.timer);
				existing.timer = undefined;
			}
			return;
		}
		const pending: PendingInputClassification = { ...submission, persistent, deliveredAt: Date.now() };
		pendingInputClassifications.set(submission.version, pending);
		refreshQueueInputClassification();
		// Queue 首消息、普通 prompt 与 typed shell 都必须等 Pi 的真实事件。
		// 只有光标/历史造成的 unknown 可在无事件时按版本有界回收。
		if (persistent) return;
		pending.timer = setTimeout(() => {
			removePendingInputClassification(submission.version);
		}, QUEUE_INPUT_CLASSIFICATION_TIMEOUT_MS);
		pending.timer.unref?.();
	};
	const consumePendingInputClassification = (
		expected: "ordinary" | "shell",
		allowUnknown = true,
		notAfter = Number.POSITIVE_INFINITY,
	): PendingInputClassification | undefined => {
		const pending = [...pendingInputClassifications.values()].filter((item) => item.deliveredAt <= notAfter);
		const match = pending.find((item) => item.kind === expected)
			?? (allowUnknown ? pending.find((item) => item.kind === "unknown") : undefined);
		return match ? removePendingInputClassification(match.version) : undefined;
	};
	const maybeReleaseQueueSlot = (): void => {
		if (!releaseQueueSlotWhenSupervisorSettles || currentSupervisorStatus.busy) return;
		releaseQueueSlotWhenSupervisorSettles = false;
		queueSlotOccupied = false;
	};
	const releaseQueueSlotAfterSupervisorSettles = (): void => {
		releaseQueueSlotWhenSupervisorSettles = true;
		maybeReleaseQueueSlot();
	};
	const publishSupervisorStatus = (status: SupervisorStatus): void => {
		if (status.phase === "failed") supervisorUnavailable = true;
		else if (status.phase === "initializing") supervisorUnavailable = false;
		if (currentSupervisorStatus.phase === status.phase && currentSupervisorStatus.busy === status.busy) {
			maybeReleaseQueueSlot();
			settleSupervisorUnavailable();
			return;
		}
		currentSupervisorStatus = { ...status };
		currentSupervisorSnapshotVersion++;
		maybeReleaseQueueSlot();
		broadcastRun({ kind: "supervisor-status", ...currentSupervisorStatus, snapshotVersion: currentSupervisorSnapshotVersion });
		settleSupervisorUnavailable();
	};
	const supervisorStartupAbort = new AbortController();
	let stopRuntimeResources = (): void => undefined;
	let closeRuntimeHistory = (): void => undefined;
	let updateRuntimeStopStatus = (_state: "stopped" | "failed" | "unconfirmed"): void => undefined;
	let runtimeFinalized = false;
	let runtimeStopStarted = false;
	let runtimeStopPromise: Promise<boolean> | undefined;
	let preserveInterruptedState = false;
	let terminationWasUnconfirmed = false;
	const finalizeRuntime = (): void => {
		if (runtimeFinalized) return;
		runtimeFinalized = true;
		const ownsActiveRun = !!runToken && activeRuns.get(runToken)?.connectionId === connectionId;
		const ownsClaim = ownsConnectionClaim();
		if (ownsActiveRun && preserveInterruptedState) {
			rememberInterruptedRun(runToken, {
				cwd,
				sessionId: exec.sessionId,
				turnInFlight: exec.hasTurnInFlight(),
				retryableFailures: retryFailureBudget.failures,
				...(exec.pendingInput() ? { pendingInput: exec.pendingInput() } : {}),
				...(exec.pendingEditorInput() ? { pendingEditorInput: exec.pendingEditorInput() } : {}),
				...(pendingSupervisorReview ? { pendingSupervisorReview } : {}),
			});
		}
		if (ownsActiveRun && ownsClaim) updateRuntimeStopStatus(preserveInterruptedState ? "failed" : "stopped");
		if (ownsActiveRun) activeRuns.delete(runToken);
		if (runToken && initializingRuns.get(runToken)?.connectionId === connectionId) initializingRuns.delete(runToken);
		pendingRunInputs.release(runToken, connectionId);
		reliableInputReplySockets.clear();
		terminalReplay.length = 0;
		terminalReplayBytes = 0;
		if (runToken && runConnectionClaims.get(runToken)?.connectionId === connectionId) runConnectionClaims.delete(runToken);
		if (claimedSessionKey && sessionConnectionClaims.get(claimedSessionKey)?.connectionId === connectionId) sessionConnectionClaims.delete(claimedSessionKey);
		closeRuntimeHistory();
	};
	requestRuntimeStop = (preserve, socketCode = 1000, socketReason = "session-runtime-stopped"): Promise<boolean> => {
		if (!runtimeStopStarted) preserveInterruptedState = preserve;
		else if (!preserve) preserveInterruptedState = false;
		if (runtimeStopPromise) return runtimeStopPromise;
		if (runtimeStopStarted) return beginTermination();
		runtimeStopStarted = true;
		runtimeStopping = true;
		connectionClaim.closed = true;
		supervisorStartupAbort.abort();
		closeRuntimeSockets(socketCode, socketReason);
		stopRuntimeResources();
		const immediate = beginTermination();
		const eventual = terminationEventual;
		if (eventual) {
			void eventual.then((stopped) => {
				if (stopped) finalizeRuntime();
			});
		}
		runtimeStopPromise = immediate.then((stopped) => {
			if (stopped) finalizeRuntime();
			else {
				terminationWasUnconfirmed = true;
				updateRuntimeStopStatus("unconfirmed");
			}
			return stopped;
		}, () => {
			terminationWasUnconfirmed = true;
			updateRuntimeStopStatus("unconfirmed");
			return false;
		});
		return runtimeStopPromise;
	};
	const stopRuntime = (): Promise<boolean> => requestRuntimeStop!(false);
	// 浏览器网络断线后可能在服务端尚未感知旧 socket 时重连。同一 runToken 只保留
	// 一个执行进程，避免两个 Pi 同时续跑同一 session 并重复外部写入。
	if (runToken) {
		activeRuns.set(runToken, {
			cwd,
			sessionId: exec.sessionId,
			runToken,
			connectionId,
			connectionGeneration,
			isTurnInFlight: () => exec.hasTurnInFlight(),
			retryableFailures: () => retryFailureBudget.failures,
			pendingInput: () => exec.pendingInput(),
			pendingEditorInput: () => exec.pendingEditorInput(),
			pendingSupervisorReview: () => pendingSupervisorReview,
			supervisorStatus: () => ({ ...currentSupervisorStatus }),
			supervisorState: () => currentSupervisorState ? { ...currentSupervisorState } : undefined,
			supervisorSnapshotVersion: () => currentSupervisorSnapshotVersion,
			// 权威生命周期覆盖完整执行+监督；提交分类屏障只覆盖 Enter 已交给
			// PTY、SessionWatch 尚未确认它是普通任务还是本地命令的短窗口。
			occupiesQueueSlot: () => queueSlotOccupied || queueInputAwaitingClassification || activeBashCommands.size > 0 || shellTerminationUnconfirmed,
			attach: attachRuntimeSocket,
			stop: () => stopRuntime(),
		});
		if (initializingRuns.get(runToken)?.connectionId === connectionId) initializingRuns.delete(runToken);
		interruptedRuns.consumeIdentity(runToken, cwd, exec.sessionId);
	}

	// 【关键】先接通【输入↔pty】这条命脉——它绝不能因为下面历史/监督初始化抛错而绑不上。
	// （历史上正是：spawnPiPty 之后某步同步抛异常 → ws.on('message') 没绑上 → 终端能聚焦却打不了字）
	let settleSessionFailure = (_reason: string): void => undefined;
	const rateLimitRecovery = new RateLimitRecovery({
		onWait: (delayMs, attempt, requestId, error) => broadcastRun({
			kind: "log",
			level: "warn",
			text: `${error?.category === "rate_limit" ? "服务限流" : "网络或服务暂时中断"}，Pi 自带重试已用尽；${Math.ceil(delayMs / 1000)} 秒后自动从断点恢复（第 ${attempt}/${MAX_AGENT_RETRIES} 次${requestId ? `，${requestId}` : ""}）`,
		}),
		// Pi TUI 本身已由运行期覆盖统一为 20 次；此层只识别最终失败并收口，不再叠加第二套请求预算。
		onRetry: () => undefined,
		onGiveUp: (_attempts, error, reason) => {
			exec.markStable();
			settleSessionFailure(`${reason === "exhausted" ? `执行端连续 ${MAX_AGENT_RETRIES} 次恢复仍失败` : "执行端遇到不可自动重试的错误"}：${error.message.slice(0, 160)}`);
		},
	}, { maxRetries: 0 });
	exec.pty.onData((d) => {
		if (runtimeStopping || !ownsConnectionClaim()) return;
		rateLimitRecovery.observeTerminal(d);
		const raw = Buffer.from(d);
		const copy = raw.byteLength > MAX_SESSION_REPLAY_BYTES
			? Buffer.from(raw.subarray(raw.byteLength - MAX_SESSION_REPLAY_BYTES))
			: raw;
		terminalReplay.push({ data: copy, isBinary: false });
		terminalReplayBytes += copy.byteLength;
		while ((terminalReplayBytes > MAX_SESSION_REPLAY_BYTES || terminalReplay.length > MAX_SESSION_REPLAY_CHUNKS)
			&& terminalReplay.length > 1) {
			terminalReplayBytes -= terminalReplay.shift()!.data.byteLength;
		}
		for (const socket of [...runtimeSockets]) {
			if (sendSocketFrame(socket, d)) continue;
			detachRuntimeSocket(socket);
			try { socket.close(1013, "session-viewer-too-slow"); } catch { /* ignore */ }
		}
	});
	exec.pty.onExit((event) => {
		const code = processRecoveryExhausted ? 4408 : 1000;
		const reason = processRecoveryExhausted ? "retry-exhausted" : event.exitCode === 0 ? "process-ended" : "process-failed";
		const preserve = processRecoveryExhausted || event.exitCode !== 0;
		void requestRuntimeStop!(preserve, code, reason);
	});
	const handleSocketMessage = (s: string, requirePtyDelivery = false): boolean => {
		if (!ownsConnectionClaim()) return false;
		if (s.startsWith("{")) {
			try {
				const m = JSON.parse(s);
				if (m.type === "resize") {
					exec.pty.resize(m.cols, m.rows);
					return true;
				}
			} catch {
				/* 普通输入 */
			}
		}
		// Esc 是 Pi 原生的“停止当前生成”。终端照常收到控制字符；同时立刻撤销
		// 监督端正在进行的验收/审目标，不能等 session jsonl 异步落盘后才停止。
		if (s === "\x1b") {
			rateLimitRecovery.cancel();
			supervisor.cancelCurrent("用户按 Esc 取消");
		}
		return requirePtyDelivery ? exec.pty.writeReliable(s) : exec.pty.write(s);
	};

	const watch = new SessionWatch(exec.sessionDir);
	// 后续 Supervisor/历史初始化若同步抛错，进程退出回调仍能
	// 立即停掉已创建的 SessionWatch，不依赖函数末尾才赋值。
	stopRuntimeResources = () => {
		rateLimitRecovery.cancel();
		captureUnconfirmedShellTermination();
		clearQueueInputClassificationReservations();
		watch.stop();
		writableSubscription?.dispose();
	};
	const supervisor = new runtime.Supervisor({ workdir: cwd, testCmd: process.env.TEST_CMD || "", provider: PROVIDER, scopeId: exec.sessionId });
	const runtimeSessionJsonlFiles = (dir: string, out: string[] = []): string[] => {
		let entries: Dirent<string>[];
		try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) runtimeSessionJsonlFiles(path, out);
			else if (entry.name.endsWith(".jsonl")) out.push(path);
		}
		return out;
	};
	const directiveOutcomeFromTranscript = (
		commandId: string,
		queuedAt = "",
	): { recorded: boolean; subsequentUsers: string[]; assistantText?: string; newerAssistantText?: string } => {
		let recorded = false;
		const subsequentUsers: string[] = [];
		let assistantParts: string[] = [];
		let terminalText = "";
		let collectingSubstantiveTurn = false;
		let latestTurnParts: string[] = [];
		let newerAssistantText = "";
		const queuedAtMs = Date.parse(queuedAt);
		const files = runtimeSessionJsonlFiles(exec.sessionDir).sort((left, right) => {
			try { return statSync(left).mtimeMs - statSync(right).mtimeMs; } catch { return 0; }
		});
		for (const file of files) {
			let lines: string[];
			try { lines = readFileSync(file, "utf8").split("\n"); } catch { continue; }
			for (const line of lines) {
				if (!line.trim()) continue;
				let entry: {
					type?: string;
					timestamp?: string;
					message?: { role?: string; stopReason?: string; content?: Array<{ type?: string; text?: string }> };
				};
				try { entry = JSON.parse(line); } catch { continue; }
				if (entry.type !== "message" || !entry.message) continue;
				const text = (entry.message.content ?? []).filter((item) => item.type === "text").map((item) => item.text ?? "").join("");
				if (entry.message.role === "user") {
					latestTurnParts = [];
					const visible = visibleUserText(text);
					if (visible.includes(commandId)) {
						recorded = true;
						collectingSubstantiveTurn = true;
						assistantParts = [];
						terminalText = "";
					} else if (recorded && visible && !isSupervisorDirective(visible)) {
						if (isStatusOnlyFollowup(visible)) {
							collectingSubstantiveTurn = false;
						} else {
							subsequentUsers.push(visible);
							collectingSubstantiveTurn = true;
							assistantParts = [];
							terminalText = "";
						}
					} else if (recorded) {
						collectingSubstantiveTurn = false;
					}
				} else if (entry.message.role === "assistant") {
					if (text.trim()) latestTurnParts.push(text.trim());
					const entryAt = Date.parse(entry.timestamp ?? "");
					if (entry.message.stopReason === "stop"
						&& Number.isFinite(queuedAtMs) && Number.isFinite(entryAt) && entryAt >= queuedAtMs
						&& latestTurnParts.join("\n").trim()) {
						newerAssistantText = latestTurnParts.join("\n").trim();
					}
					if (recorded && collectingSubstantiveTurn) {
						if (text.trim()) assistantParts.push(text.trim());
						if (entry.message.stopReason === "stop" && assistantParts.join("\n").trim()) terminalText = assistantParts.join("\n").trim();
					}
				}
			}
		}
		return {
			recorded,
			subsequentUsers,
			...(terminalText ? { assistantText: terminalText } : {}),
			...(newerAssistantText ? { newerAssistantText } : {}),
		};
	};
	type DirectiveRecovery = { state: "none" | "waiting" | "reviewing"; commandId?: string; assistantText?: string };
	const reconcilePendingDirectiveFromTranscript = (): DirectiveRecovery => {
		const command = supervisor.pendingDirectiveCommand();
		if (!command) return { state: "none" };
		const outcome = directiveOutcomeFromTranscript(command.commandId, command.createdAt);
		if (!outcome.recorded) {
			// queued 表示该命令从未可靠写进 PTY。若 transcript 已有创建时间之后的
			// 最终答复，说明执行端独立完成了更新一轮；旧命令必须让位给真实结果。
			if (command.status === "queued" && outcome.newerAssistantText
				&& supervisor.supersedeQueuedDirective(command.commandId)) {
				supervisor.noteExecutorTurnSettled();
				return { state: "reviewing", assistantText: outcome.newerAssistantText };
			}
			return command.status === "accepted"
				? { state: "waiting", commandId: command.commandId }
				: { state: "none" };
		}
		supervisor.acknowledgeDirective(command.commandId);
		for (const userText of outcome.subsequentUsers) supervisor.onUserTask(userText, { deferCritique: true });
		if (!outcome.assistantText) return { state: "waiting", commandId: command.commandId };
		supervisor.noteExecutorTurnSettled();
		return { state: "reviewing", assistantText: outcome.assistantText };
	};
	let supervisorDirectiveDrainRunning = false;
	let supervisorDirectiveRetryTimer: ReturnType<typeof setTimeout> | undefined;
	let supervisorDirectiveWaitNoticeKey = "";
	const executorCompactionPending = (): boolean => {
		try {
			const file = join(cwd, ".goal-mode-pi", "runs", exec.sessionId, "context", "latest.json");
			const status = JSON.parse(readFileSync(file, "utf8")) as { status?: string; updatedAt?: string };
			if (status.status !== "checkpoint-requested" && status.status !== "compacting") return false;
			const updatedAt = Date.parse(status.updatedAt ?? "");
			// 崩溃遗留的旧状态不能永久挡住派发；真实压缩会持续在五分钟内收口。
			return Number.isFinite(updatedAt) && Date.now() - updatedAt < 5 * 60_000;
		} catch {
			return false;
		}
	};
	const scheduleSupervisorDirectiveRetry = (commandId: string, reason: string) => {
		const noticeKey = `${commandId}:${reason}`;
		if (supervisorDirectiveWaitNoticeKey !== noticeKey) {
			supervisorDirectiveWaitNoticeKey = noticeKey;
			broadcastRun({
				kind: "log",
				level: "info",
				text: `监督指令 ${commandId.slice(0, 8)} 正在等待派发：${reason}；屏障释放后会自动发送`,
			});
		}
		if (supervisorDirectiveRetryTimer) return;
		supervisorDirectiveRetryTimer = setTimeout(() => {
			supervisorDirectiveRetryTimer = undefined;
			drainPendingSupervisorDirective();
		}, 300);
		supervisorDirectiveRetryTimer.unref?.();
	};
	const supervisorDirectiveBlockReason = (): string | undefined => {
		if (executorCompactionPending()) return "执行端正在压缩上下文";
		if (shellClassificationTransferInProgress) return "正在确认刚提交的是任务还是本地命令";
		if (queueInputAwaitingClassification) return "刚提交的输入尚未被真实会话确认";
		if (activeBashCommands.size > 0) return "执行端仍有本地命令在运行";
		if (exec.hasTurnInFlight()) return "执行端当前一轮尚未结束";
		if (pendingRunInputs.pendingInputs(runToken, connectionId).length > 0) return "用户输入仍在可靠交接";
		if (exec.pendingInput()) return "执行端恢复输入尚未写入";
		if (exec.pendingEditorInput()) {
			if (exec.clearControlOnlyEditorInput()) return undefined;
			return "用户仍有未提交的编辑内容";
		}
		return undefined;
	};
	drainPendingSupervisorDirective = () => {
		if (supervisorDirectiveDrainRunning || runtimeStopping || !ownsConnectionClaim()) return;
		const command = supervisor.pendingDirectiveCommand();
		if (!command || command.status !== "queued") {
			supervisorDirectiveWaitNoticeKey = "";
			return;
		}
		// Pi 在 compact 期间收到新 user message 会显示 “Queued message for after
		// compaction”；用户再输入或控制端抢占时会把压缩取消并留下 Operation
		// aborted。所有瞬时屏障都只延后、不丢失，并由同一个定时器持续重试。
		// 旧实现只对 compaction 重试，其它分支一次 return 后可能再也没有事件唤醒，
		// 造成 attempts=0 永久 queued。
		const blockReason = supervisorDirectiveBlockReason();
		if (blockReason) {
			scheduleSupervisorDirectiveRetry(command.commandId, blockReason);
			return;
		}
		supervisorDirectiveWaitNoticeKey = "";
		supervisorDirectiveDrainRunning = true;
		try {
			const delivered = exec.pty.writeReliable(`${command.text}\r`);
			supervisor.noteDirectiveDelivery(command.commandId, delivered);
			if (delivered) {
				pendingSupervisorReview = undefined;
				setSessionStatus("●", `监督指令 ${command.commandId.slice(0, 8)} 已可靠写入，等待执行端会话确认`);
			} else {
				scheduleSupervisorDirectiveRetry(command.commandId, "执行终端暂时不可写");
			}
		} catch {
			supervisor.noteDirectiveDelivery(command.commandId, false);
			scheduleSupervisorDirectiveRetry(command.commandId, "执行终端写入暂时失败");
		} finally {
			supervisorDirectiveDrainRunning = false;
		}
	};
	notifySupervisorAfterExecutorRestart = () => {
		if (runtimeStopping || !ownsConnectionClaim()) return;
		// delivered 但尚未被 SessionWatch ACK 的命令必须以同一 ID 重放，不能在进程重启窗口丢失。
		const recovery = reconcilePendingDirectiveFromTranscript();
		if (recovery.state === "reviewing" && recovery.assistantText) {
			reconciledTurnEndKey = reviewTextKey(recovery.assistantText);
			queueSupervisorReview(recovery.assistantText);
		} else if (recovery.state === "none") {
			supervisor.replayPendingDirective();
		}
	};
	stopSupervisorAndWait = () => supervisor.stopAndWait();
	waitSupervisorFullyStopped = () => supervisor.whenFullyStopped();
	const supervisorHistory = new SupervisorHistoryWriter(cwd, exec.sessionId);
	closeRuntimeHistory = () => supervisorHistory.close();
	// live 模式的历史：一个 pi session 就是一场对话，只维护一条记录。
	const oldSession = projectHistory(cwd).entries.find((e) => e.session === exec.sessionId);
	// 重开会话不等于旧 detached shell 已经终止。把持久化屏障恢复进本次
	// runtime；即使用户继续发消息或 Supervisor 更新了历史说明，也不能
	// 在没有终止证据时把这个项目槽释放掉。
	if (hasUnconfirmedStopBarrier(oldSession?.notes)) shellTerminationUnconfirmed = true;
	let sessionGoal = oldSession?.goal ?? "新会话"; // 新建后立即可从历史切回；首条用户消息再替换成稳定标题
	let placeholderGoal = !oldSession;
	let sessionStatus: "●" | "✅" | "⚠" | "○" = oldSession?.status === "done" ? "✅"
		: oldSession?.status === "blocked" ? "⚠"
			: oldSession?.status === "running" ? "●" : "○";
	if (oldSession) queueSlotOccupied = sessionStatus === "●";
	let executionFailureSettled = false;
	const setSessionStatus = (status: "●" | "✅" | "⚠" | "○", note: string, occupiesQueueSlot = status === "●") => {
		if (!ownsConnectionClaim()) return;
		sessionStatus = status;
		if (occupiesQueueSlot) releaseQueueSlotWhenSupervisorSettles = false;
		queueSlotOccupied = occupiesQueueSlot;
		// 一旦上一代 runtime 的终止缺少证据，后续“继续对话/监督完成”等普通
		// 状态更新也必须携带硬 marker。否则此刻服务进程硬崩会只留下新的普通
		// note，下一次启动便错误释放仍可能在运行的旧 shell。
		upsertSessionHistory(cwd, exec.sessionId, sessionGoal, status, sessionStatusNotes(note, shellTerminationUnconfirmed));
		broadcast({ kind: "history-changed", cwd });
	};
	updateRuntimeStopStatus = (state) => {
		if (shellTerminationUnconfirmed) {
			setSessionStatus("⚠", "停止尚未确认：执行进程结束时仍有 shell 生命周期未收口；为避免并行写入，该会话继续封锁", true);
			return;
		}
		if (state === "unconfirmed") {
			setSessionStatus("⚠", "停止尚未确认；为避免并行修改，该会话仍保持封锁", true);
			return;
		}
		if (state === "failed") {
			if (sessionStatus === "●" || terminationWasUnconfirmed) {
				setSessionStatus("⚠", "执行进程已确认异常结束，可从历史重新打开继续");
			}
			terminationWasUnconfirmed = false;
			return;
		}
		if (sessionStatus === "●" || terminationWasUnconfirmed) {
			setSessionStatus("○", terminationWasUnconfirmed ? "会话已确认完全结束" : "会话结束，这场对话尚未验完");
		}
	};
	settleSessionFailure = (reason) => {
		if (executionFailureSettled) return;
		executionFailureSettled = true;
		broadcastRun({ kind: "log", level: "warn", text: `${reason}，已停止自动重试` });
		supervisor.cancelCurrent(reason);
		setSessionStatus("⚠", reason, true);
		releaseQueueSlotAfterSupervisorSettles();
	};
	settleSupervisorUnavailable = () => {
		if (!supervisorUnavailable || !executorTaskTurnSettled) return;
		settleSessionFailure("监督初始化失败，当前执行结果未能完成核对");
	};
	if (placeholderGoal) setSessionStatus("●", "等待输入…");
	else if (initialTurnInFlight) setSessionStatus("●", "连接中断后正在从原会话续跑…");
	else if (inheritedSupervisorReview) setSessionStatus("●", "连接中断后正在恢复监督验收…");

	let supervisorReady = false;
	let supervisorReviewRunning = false;
	const runPendingSupervisorReview = () => {
		if (!supervisorReady || supervisorReviewRunning || !pendingSupervisorReview || runtimeStopping || !ownsConnectionClaim()) return;
		const pendingCommand = supervisor.pendingDirectiveCommand();
		if (pendingCommand && pendingCommand.status !== "accepted") return;
		const text = pendingSupervisorReview;
		const generation = supervisorReviewGeneration;
		supervisorReviewRunning = true;
		void supervisor.review(text).then(() => {
			if (generation === supervisorReviewGeneration && pendingSupervisorReview === text) pendingSupervisorReview = undefined;
		}).catch((error) => {
			broadcastRun({ kind: "log", level: "warn", text: `监督验收调度失败：${String(error).slice(0, 160)}` });
		}).finally(() => {
			supervisorReviewRunning = false;
			if (pendingSupervisorReview && generation !== supervisorReviewGeneration) {
				publishSupervisorStatus({ phase: "queued", busy: true });
				runPendingSupervisorReview();
			}
		});
	};
	function queueSupervisorReview(text: string): void {
		if (!reviewTextKey(text)) return;
		// 硬重启对账与 SessionWatch 可能同时发现同一个终态；按规范化文本只排一次。
		if (pendingSupervisorReview && reviewTextKey(pendingSupervisorReview) === reviewTextKey(text)) {
			runPendingSupervisorReview();
			return;
		}
		pendingSupervisorReview = text;
		supervisorReviewGeneration++;
		// 未就绪时只能由服务端说明“已排队”；已就绪后必须让 Supervisor 的
		// 综合状态决定 reviewing/queued，避免覆盖仍在运行的目标审查。
		if (!supervisorReady) publishSupervisorStatus({ phase: "queued", busy: true });
		runPendingSupervisorReview();
	}
	supervisor.on("initializing", () => {
		if (!ownsConnectionClaim()) return;
		supervisorReady = false;
		publishSupervisorStatus(pendingSupervisorReview
			? { phase: "queued", busy: true }
			: { phase: "initializing", busy: true });
	});
	supervisor.on("ready", () => {
		if (runtimeStopping || !ownsConnectionClaim()) return;
		supervisorReady = true;
		const durableReviewText = supervisor.pendingReviewJobText();
		if (supervisor.resumePendingReview()) {
			if (durableReviewText) reconciledTurnEndKey = reviewTextKey(durableReviewText);
			pendingSupervisorReview = undefined;
		}
		else {
			const directiveRecovery = reconcilePendingDirectiveFromTranscript();
			if (directiveRecovery.state === "reviewing" && directiveRecovery.assistantText) {
				reconciledTurnEndKey = reviewTextKey(directiveRecovery.assistantText);
				queueSupervisorReview(directiveRecovery.assistantText);
			} else if (directiveRecovery.state === "waiting") {
				pendingSupervisorReview = undefined;
				// 同一 RecoveringPty 内部重启会自己发送 resumePrompt；全新应用进程没有这份内存，
				// 必须依据 transcript 主动发一条“核对后续跑”，否则 accepted 命令会永久等待。
				if (!initialTurnInFlight && directiveRecovery.commandId) {
					supervisor.recoverInterruptedExecution(directiveRecovery.commandId);
				}
			} else if (supervisor.replayPendingDirective()) {
				pendingSupervisorReview = undefined;
			} else runPendingSupervisorReview();
		}
	});
	supervisor.on("status", (status: SupervisorStatus) => {
		if (!ownsConnectionClaim()) return;
		publishSupervisorStatus(status);
	});
	supervisor.on("ui", (e) => {
		if (!ownsConnectionClaim()) return;
		let wireEvent: UIEvent = e;
		if (e.kind === "state" || e.kind === "objective" || e.kind === "done") {
			currentSupervisorState = { ...e.state };
			currentSupervisorSnapshotVersion++;
			wireEvent = { ...e, snapshotVersion: currentSupervisorSnapshotVersion };
		}
		supervisorHistory.append(e);
		broadcastRun(wireEvent);
		// 自动回灌必须经过持久化 commandId、可靠 PTY 写入和 SessionWatch ACK；不能把 write(false) 当成功。
		if (e.kind === "drive") drainPendingSupervisorDirective();
		if (e.kind === "objective") {
			pendingSupervisorReview = undefined;
			setSessionStatus(e.status === "reached" ? "✅" : "⚠", e.status === "reached" ? "监督验过，放行" : (e.reason || "监督已暂停，任务进度已保留"), true);
			releaseQueueSlotAfterSupervisorSettles();
			if (shouldAutoStopSettledQueueRuntime(runToken, exec.sessionId, e.status)) {
				// 先让 objective/history/status 事件完整落盘并返回当前监听器，再停止
				// executor + supervisor。历史查看不再启动 runtime；用户显式继续会话
				// 使用普通 runToken，也不会被 Queue 生命周期策略误停。
				setImmediate(() => {
					if (runtimeStopping || !ownsConnectionClaim()) return;
					void requestRuntimeStop!(false, 1000, "queue-session-settled");
				});
			}
		}
	});
	void startSupervisorWithRetry(() => supervisor.start(), {
		signal: supervisorStartupAbort.signal,
		onWait: (delayMs, retry, error) => broadcastRun({
			kind: "log",
			level: "warn",
			text: `监督初始化暂时失败：${error.message.slice(0, 120)}。${Math.ceil(delayMs / 1000)} 秒后重试（第 ${retry}/${MAX_AGENT_RETRIES} 次）`,
		}),
	}).then((result) => {
		if (runtimeStopping || !ownsConnectionClaim()) return;
		// 可用性只认 Supervisor 发布当前 task session 时发出的 ready 事件；旧 start()
		// 的迟到成功不能覆盖随后 task replacement 发出的 initializing 状态。
		if (result.ok) return;
		if (result.reason === "cancelled") return;
		const reason = result.reason === "exhausted"
			? `监督初始化连续 ${MAX_AGENT_RETRIES} 次重试仍失败：${result.error.message.slice(0, 160)}`
			: result.reason === "unsafe_to_retry"
				? "当前监督初始化未能安全终止，为避免叠加悬挂会话已停止"
				: `监督初始化遇到不可重试错误：${result.error.message.slice(0, 160)}`;
		publishSupervisorStatus({ phase: "failed", busy: result.reason === "unsafe_to_retry" });
		broadcastRun({ kind: "log", level: "warn", text: `${reason}。执行端仍可继续使用` });
	});

	// 历史粒度是【session】，不是 user message。所有后续追问/反馈都归入同一场对话。
	watch.on("user-task", (t) => {
		if (!ownsConnectionClaim()) return;
		if (isSupervisorDirective(t)) {
			// 自动控制消息不是用户的新任务；但必须用真实 session 记录确认投递，不能只信 PTY.write。
			const commandId = supervisorDirectiveCommandId(t);
			if (commandId && supervisor.acknowledgeDirective(commandId)) {
				exec.markTurnInFlight();
				setSessionStatus("●", `执行端已接收监督指令 ${commandId.slice(0, 8)}，正在落实`);
			}
			return;
		}
		consumePendingInputClassification("ordinary");
		exec.markTurnInFlight();
		rateLimitRecovery.reset();
		retryFailureBudget.reset();
		currentTurnStatusOnly = !placeholderGoal && isStatusOnlyFollowup(t);
		if (currentTurnStatusOnly) {
			return; // 只问进度：既不打断原监督，也不拿状态回答替代原任务验收。
		}
		executionFailureSettled = false;
		executorTaskTurnSettled = false;
		pendingSupervisorReview = undefined;
		supervisorReviewGeneration++;
		if (placeholderGoal) { sessionGoal = automaticSessionTitle(t) || "新会话"; placeholderGoal = false; }
		setSessionStatus("●", oldSession ? "继续对话中…" : "进行中…");
		supervisor.onUserTask(t);
	});
	watch.on("bash-start", (event) => {
		if (!ownsConnectionClaim()) return;
		// 把“刚按下 Enter、尚待分类”的屏障原子地移交给真实 bash 生命周期。
		// executionId 去重后可安全处理重复 tail；turn-end/cancel 也无权清掉它。
		shellClassificationTransferInProgress = true;
		try {
			consumePendingInputClassification("shell");
			activeBashCommands.set(event.executionId, { command: event.command, startedAt: event.at });
		} finally {
			shellClassificationTransferInProgress = false;
		}
	});
	watch.on("bash-end", (event) => {
		if (!ownsConnectionClaim()) return;
		const hadStart = activeBashCommands.delete(event.executionId);
		// append start 失败但 finally end 成功时，只兜底释放明确 typed shell；
		// unknown 仍交给自己的版本 timer，不能误吃另一条历史任务。
		if (!hadStart) consumePendingInputClassification("shell", false);
		if (event.outcome === "success") {
			completedBashAwaitingNativeRecord.push({
				executionId: event.executionId,
				command: event.command,
				endedAt: event.at,
			});
		}
		if (activeBashCommands.size === 0 && completedBashAwaitingNativeRecord.length === 0) drainPendingSupervisorDirective();
	});
	watch.on("bash-recorded", (event) => {
		if (!ownsConnectionClaim()) return;
		// 正常 custom end 的原生记录只消费自己的 tombstone。尤其 streaming
		// 会延迟写 bashExecution，绝不能按同名 command 删除后来新开的 shell。
		const completedIndex = completedBashAwaitingNativeRecord.findIndex((item) =>
			item.command === event.command && item.endedAt <= event.at,
		);
		if (completedIndex >= 0) {
			completedBashAwaitingNativeRecord.splice(completedIndex, 1);
			if (activeBashCommands.size === 0 && completedBashAwaitingNativeRecord.length === 0) drainPendingSupervisorDirective();
			return;
		}
		// 兼容旧 extension 或 custom end 写盘失败；时间边界保证旧记录
		// 只能结束在自己记录时间之前已经开始的 lifecycle / typed shell。
		const legacy = [...activeBashCommands].find(([, active]) =>
			active.command === event.command && active.startedAt <= event.at,
		);
		if (legacy) activeBashCommands.delete(legacy[0]);
		consumePendingInputClassification("shell", false, event.at);
		if (activeBashCommands.size === 0 && completedBashAwaitingNativeRecord.length === 0) drainPendingSupervisorDirective();
	});
	watch.on("turn-end", (t) => {
		if (!ownsConnectionClaim()) return;
		rateLimitRecovery.reset();
		retryFailureBudget.reset();
		if (currentTurnStatusOnly) {
			currentTurnStatusOnly = false;
			exec.markStable();
			drainPendingSupervisorDirective();
			return;
		}
		executionFailureSettled = false;
		exec.markStable();
		if (reconciledTurnEndKey) {
			const duplicateRecoveredTurn = reviewTextKey(t) === reconciledTurnEndKey;
			reconciledTurnEndKey = "";
			if (duplicateRecoveredTurn) {
				// 恢复验收已经排入同一串行调度器；迟到的 tail 事件只负责稳定执行端，不能再验一次。
				supervisor.noteExecutorTurnSettled();
				executorTaskTurnSettled = true;
				if (supervisorUnavailable) settleSupervisorUnavailable();
				else runPendingSupervisorReview();
				return;
			}
		}
		let waitingDirective = supervisor.pendingDirectiveCommand();
		if (waitingDirective?.status === "queued"
			&& supervisor.supersedeQueuedDirective(waitingDirective.commandId)) {
			// 这条命令从未进入执行端；当前 final stop 是更新事实，必须先交给监督
			// 验收。否则旧开工提醒会永久挡住“请给明确命令”之类的最新请求。
			waitingDirective = undefined;
			broadcastRun({ kind: "log", level: "info", text: "已废弃未投递的过期监督指令，正在核对执行端最新结果" });
		}
		if (waitingDirective && waitingDirective.status !== "accepted") {
			drainPendingSupervisorDirective();
			return;
		}
		supervisor.noteExecutorTurnSettled();
		executorTaskTurnSettled = true;
		if (supervisorUnavailable) {
			settleSupervisorUnavailable();
			return;
		}
		queueSupervisorReview(t);
	});
	watch.on("turn-cancelled", (reason) => {
		if (!ownsConnectionClaim()) return;
		retryFailureBudget.reset();
		if (currentTurnStatusOnly) {
			currentTurnStatusOnly = false;
			exec.markStable();
			return;
		}
		exec.markStable();
		pendingSupervisorReview = undefined;
		supervisorReviewGeneration++;
		supervisor.cancelCurrent(reason);
		setSessionStatus("○", "当前执行已取消，任务尚未验完", true);
		releaseQueueSlotAfterSupervisorSettles();
	});
	watch.on("turn-failed", (reason) => {
		if (!ownsConnectionClaim()) return;
		if (currentTurnStatusOnly) {
			currentTurnStatusOnly = false;
			exec.markStable();
			return;
		}
		const classified = classifyRetryError(reason);
		if (classified.retryable) {
			if (!retryFailureBudget.noteFailure()) return;
			// 新 WebSocket 中的 Pi 可能还认为自己有本地预算；主机累计到
			// MAX_AGENT_RETRIES + 1 条 error 时必须立即中止。
			exec.pty.write("\x1b");
			exec.markStable();
			settleSessionFailure(`执行端 ${MAX_AGENT_RETRIES} 次重试已用尽：${classified.message.slice(0, 160)}`);
			return;
		}
		exec.markStable();
		settleSessionFailure(`执行端遇到不可重试错误：${classified.message.slice(0, 160)}`);
	});
	watch.start({ fromEnd: !!resumeSessionId });
	// 必须等 SessionWatch 已定位旧文件末尾再交付冷启动输入；否则续接会话的新 user
	// message 可能先落盘，随后被 fromEnd 当成“旧历史”跳过，监督仍会漏掉这一轮。
	socketMessageHandler = handleSocketMessage;
	let reliableInputDrainRunning = false;
	drainReliableInputs = () => {
		if (reliableInputDrainRunning || runtimeStopping || !ownsConnectionClaim()) return;
		reliableInputDrainRunning = true;
		try {
			for (const input of pendingRunInputs.pendingInputs(runToken, connectionId)) {
				try {
					const submission = exec.submissionState();
					if (!handleSocketMessage(input.text, true)) break;
					const deliveredSubmission = exec.submissionState();
					if (deliveredSubmission.version !== submission.version
						&& deliveredSubmission.kind !== "empty" && deliveredSubmission.kind !== "tui") {
						reserveQueueInputClassification(
							{ version: deliveredSubmission.version, kind: deliveredSubmission.kind },
							input.clientInputId.startsWith("queue-input-")
							|| deliveredSubmission.kind === "ordinary"
							|| deliveredSubmission.kind === "shell",
						);
					}
					pendingRunInputs.markDelivered(runToken, connectionId, input.clientInputId);
					sendReliableInputAck(input.clientInputId);
				} catch {
					// RecoveringPty 暂时不可写时保留该编号；下一帧或重连会从同一位置继续。
					break;
				}
			}
		} finally {
			reliableInputDrainRunning = false;
			connectionClaim.takeoverReady = pendingRunInputs.pendingInputs(runToken, connectionId).length === 0;
		}
		drainPendingSupervisorDirective();
	};
	writableSubscription = exec.pty.onWritable(drainReliableInputs);
	const bufferedSocketMessages = earlySocketMessages;
	earlySocketMessages = [];
	earlySocketBytes = 0;
	if (!runtimeStopping && ownsConnectionClaim()) {
		drainReliableInputs();
		drainPendingSupervisorDirective();
		for (const message of bufferedSocketMessages) {
			handleSocketMessage(message);
			pendingRunInputs.consume(runToken, connectionId, terminalInputFromSocketMessage(message));
		}
		// earlySocketMessages 与交接槽都只保留有限窗口；完整批次已按原顺序交给
		// RecoveringPty 后按 owner 清空，避免超长粘贴的截断前缀残留并在下次重复。
		pendingRunInputs.clear(runToken, connectionId);
		connectionClaim.takeoverReady = pendingRunInputs.pendingInputs(runToken, connectionId).length === 0;
	}

	stopRuntimeResources = () => {
		rateLimitRecovery.cancel();
		if (supervisorDirectiveRetryTimer) clearTimeout(supervisorDirectiveRetryTimer);
		supervisorDirectiveRetryTimer = undefined;
		captureUnconfirmedShellTermination();
		clearQueueInputClassificationReservations();
		watch.stop();
		writableSubscription?.dispose();
		supervisorReady = false;
	};
	// attachment 关闭只 detach；runtime 继续由 session registry 持有。
});

// 启动清僵尸：上次进程若崩在半路，会留下永远"进行中"的 ● 条目。开机把它们改成 ○（没验完）。
function sweepZombies() {
	for (const e of loadProjects()) {
		const f = join(e.path, ".goal-mode-pi", "loop-log.md");
		try {
			const raw = readFileSync(f, "utf8");
			if (!raw.includes(" ●")) continue;
			const fixed = raw.replace(/^(## \S+) ●$/gm, "$1 ○").replace(/^- 进行中…$/gm, "- 上次没跑完（可能中途关了）");
			if (fixed !== raw) {
				writeFileSync(f, fixed);
				invalidateQueueSlotHistory(e.path);
			}
		} catch {
			/* 没日志或读不了：跳过 */
		}
	}
}

server.listen(PORT, () => {
	if (!DEMO) {
		sweepZombies();
	}
	console.log(`goal-mode-pi: http://localhost:${PORT}${DEMO ? "  (DEMO)" : ""}`);
});

function persistUnconfirmedShutdownBarrier(run: { cwd: string; sessionId?: string }): void {
	if (!run.sessionId) return;
	try {
		const previous = projectHistory(run.cwd).entries.find((entry) => entry.session === run.sessionId);
		upsertSessionHistory(
			run.cwd,
			run.sessionId,
			previous?.goal || "会话停止未确认",
			"⚠",
			sessionStatusNotes("停止尚未确认；为避免并行修改，该会话仍保持封锁", true),
		);
	} catch {
		/* 最后兜底只能尽力落盘；非零退出会保留异常信号。 */
	}
}

const shutdownTerminationCandidates = new Map<string, { cwd: string; sessionId: string }>();
const rememberShutdownTerminationCandidate = (run: { cwd: string; sessionId?: string }): void => {
	if (run.sessionId) shutdownTerminationCandidates.set(sessionTerminationKey(run.cwd, run.sessionId), { cwd: run.cwd, sessionId: run.sessionId });
};
const forgetShutdownTerminationCandidate = (run: { cwd: string; sessionId?: string }): void => {
	if (run.sessionId) shutdownTerminationCandidates.delete(sessionTerminationKey(run.cwd, run.sessionId));
};

let gracefulShutdownPromise: Promise<void> | undefined;
function gracefulShutdown(signal: NodeJS.Signals): Promise<void> {
	if (gracefulShutdownPromise) return gracefulShutdownPromise;
	gracefulShutdownPromise = (async () => {
		serverShuttingDown = true;
		const forceExit = setTimeout(() => {
			for (const run of [
				...shutdownTerminationCandidates.values(),
				...sessionTerminationBarriers.values(),
				...activeRuns.values(),
				...initializingRuns.values(),
			]) persistUnconfirmedShutdownBarrier(run);
			process.exit(1);
		}, 10_000);
		forceExit.unref();
		try { activeLoop?.stop(); } catch { /* 已停止 */ }
		const closeServer = new Promise<void>((resolve) => {
			try { server.close(() => resolve()); }
			catch { resolve(); }
		});
		for (const client of clients) {
			try { client.end(); } catch { /* 已关闭 */ }
		}
		clients.clear();

		// 先封住所有 Queue tick，再打断内部 launcher 连接。已经 claim 的交接会
		// 自然落成 dispatched 或 ambiguous；之后才允许停止普通会话 runtime。
		await Promise.allSettled([...queueCoordinatorFlights.values()]);
		const coordinators = [...activeQueues.values()];
		await Promise.allSettled(coordinators.map((coordinator) => coordinator.dispose()));
		ordinarySessionLauncher.dispose();
		let queueHandoffsSettled = coordinators.length === 0;
		const queueIdle = Promise.all(coordinators.map((coordinator) => coordinator.waitForIdle())).then(
			() => { queueHandoffsSettled = true; },
			() => { queueHandoffsSettled = false; },
		);
		await Promise.race([
			queueIdle,
			new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
		]);

		// close() 已停止接收新连接；持续核对 map，覆盖 initializing→active 的
		// 交界，而不是只猜测固定两轮已经足够。
		const drainDeadline = Date.now() + 6_000;
		while ((activeRuns.size || initializingRuns.size || sessionTerminationBarriers.size) && Date.now() < drainDeadline) {
			const owners = [...activeRuns.values()];
			const initializers = [...initializingRuns.values()];
			const barriers = [...sessionTerminationBarriers.values()];
			for (const run of [...owners, ...initializers, ...barriers]) rememberShutdownTerminationCandidate(run);
			const ownerResults = await Promise.all(owners.map(async (run) => ({ run, stopped: await run.stop().catch(() => false) })));
			const initializerResults = await Promise.all(initializers.map(async (run) => ({ run, stopped: await run.cancel().catch(() => false) })));
			const barrierResults = await Promise.all(barriers.map(async (run) => ({ run, stopped: await run.promise.catch(() => false) })));
			const terminationResults = [...ownerResults, ...initializerResults, ...barrierResults];
			for (const { run, stopped } of terminationResults) {
				if (stopped) forgetShutdownTerminationCandidate(run);
			}
			await new Promise<void>((resolve) => setTimeout(resolve, 25));
		}
		for (const socket of wss.clients) {
			try { socket.close(1001, "server-shutdown"); } catch { /* 已关闭 */ }
		}
		const closeWebSockets = new Promise<void>((resolve) => {
			try { wss.close(() => resolve()); }
			catch { resolve(); }
		});
		await Promise.race([
			Promise.all([closeServer, closeWebSockets]).then(() => undefined),
			new Promise<void>((resolve) => setTimeout(resolve, 500)),
		]);
		if (!queueHandoffsSettled || activeRuns.size || initializingRuns.size || sessionTerminationBarriers.size || shutdownTerminationCandidates.size) {
			for (const run of [
				...shutdownTerminationCandidates.values(),
				...sessionTerminationBarriers.values(),
				...activeRuns.values(),
				...initializingRuns.values(),
			]) persistUnconfirmedShutdownBarrier(run);
			clearTimeout(forceExit);
			console.error(`[shutdown ${signal}] 部分执行进程未能确认停止；已保留停止屏障`);
			process.exit(1);
		}
		clearTimeout(forceExit);
		process.exit(0);
	})();
	return gracefulShutdownPromise;
}
process.on("SIGTERM", () => { void gracefulShutdown("SIGTERM"); });
process.on("SIGINT", () => { void gracefulShutdown("SIGINT"); });

// 进程级兜底：单个请求/ws 连接里漏网的同步异常不该掀翻整个 server（否则所有正在跑的 pty 会话都断连，
// 终端能聚焦却打不了字——这正是"接着聊后没法输入"的根因之一）。记录后继续存活。
process.on("uncaughtException", (err) => console.error("[uncaughtException 已兜住，server 继续存活]", err));
process.on("unhandledRejection", (err) => console.error("[unhandledRejection 已兜住]", err));

// —— 监督面板演示回放（不起 pi）——
let demoRan = false;
function runDemo() {
	if (demoRan) return;
	demoRan = true;
	const goal = "给 utils.py 增加 slugify 并让全部测试通过";
	const st = (p: number, gate: boolean, done: boolean, f: string[]) => ({
		goal,
		taskId: "demo-task",
		contractVersion: 1,
		latestRequest: goal,
		executorTurnSettled: done,
		trueIntent: "",
		reasoningAudit: {
			goal,
			userValueFunction: "最大化功能可靠性与交付速度，同时不牺牲现有调用兼容性",
			hiddenAssumptions: "slugify 的输入边界与现有调用方约定一致",
			blindSpots: "需要覆盖空字符串、Unicode 与重复分隔符",
			disconfirmingEvidence: "若现有调用依赖保留 Unicode，纯 ASCII 转换会推翻当前方案",
			alternativePaths: "可用成熟依赖替代自写，并比较依赖成本与边界正确性",
			failurePremortem: "最可能因只覆盖正常输入、遗漏真实数据边界而失败",
			recommendation: "建议先按现有接口实现最小版本并补齐边界测试，不引入额外依赖",
			verdict: "proceed" as const,
		},
		focusContract: {
			goal,
			point: "先实现 slugify 的最小正确函数并覆盖空字符串边界",
			firstPrinciple: "slugify 的核心是把一个输入字符串稳定映射为可用路径片段",
			variables: ["输入字符串", "允许字符规则"],
			calculation: "小写化 → 非允许字符替换为连字符 → 合并并裁掉首尾连字符",
			output: "确定性的 slug 字符串",
			baseline: "hello world 应输出 hello-world，空字符串应输出空字符串",
			doneWhen: "新增测试通过，且现有测试无回归",
			deferred: ["暂不增加批量处理", "暂不设计配置系统"],
			nextTrigger: "只有真实调用方提出批量需求时才扩展",
			status: "verified" as const,
			evidence: "相关新增与现有测试全部通过",
			decision: "stop" as const,
		},
		workdir: WORKDIR, testCmd: "pytest -q", plan: "", progress: p, lastTestPassed: gate,
		workRevision: 1, lastTestRevision: gate ? 1 : -1, findings: f, completed: done,
	});
	const seq: Array<[number, UIEvent]> = [
		[300, { kind: "supervisor", sub: "turn", text: `要做的：${goal.slice(0, 40)}` }],
		[500, { kind: "state", state: st(0, false, false, []) }],
		[800, { kind: "supervisor", sub: "turn", text: "看看这轮做得咋样" }],
		[1000, { kind: "supervisor", sub: "text", text: "我会按目标直接处理，也会核对现有事实。" }],
		[1300, { kind: "supervisor", sub: "tool", text: "git_diff" }],
		[1700, { kind: "supervisor", sub: "tool-result", text: "git_diff" }],
		[2000, { kind: "supervisor", sub: "tool", text: "run_tests" }],
		[2700, { kind: "supervisor", sub: "tool-result", text: "run_tests" }],
		[2800, { kind: "state", state: st(60, false, false, ["run_tests: 5/6，未达 100%"]) }],
		[3000, { kind: "supervisor", sub: "text", text: "6 个里过了 5 个，还差一个边界情况。" }],
		[3300, { kind: "supervisor", sub: "suggest", text: "让 pi 补一个空字符串的测试并修复。" }],
		[4200, { kind: "supervisor", sub: "turn", text: "看看这轮做得咋样" }],
		[4500, { kind: "supervisor", sub: "tool", text: "run_tests" }],
		[5200, { kind: "supervisor", sub: "tool-result", text: "run_tests" }],
		[5300, { kind: "state", state: st(100, true, true, ["run_tests: 6/6 全部通过 ✓"]) }],
		[5500, { kind: "supervisor", sub: "text", text: "都过了，可以放心。" }],
		[5700, { kind: "supervisor", sub: "tool", text: "mark_complete" }],
		[5900, { kind: "objective", status: "reached", state: st(100, true, true, ["run_tests: 6/6 全部通过 ✓"]) }],
	];
	for (const [t, e] of seq) setTimeout(() => broadcast(e), t);
}

// —— 循环模式演示回放（不起 pi）：发现→执行→验证→持久化 一轮 ——
let loopDemoRan = false;
function runLoopDemo() {
	if (loopDemoRan) return;
	loopDemoRan = true;
	const g1 = "实现 greet(name) 返回 hello, <name>";
	const g2 = "修复 parseConfig 空字符串处理";
	const q = (s1: "done" | "blocked" | "pending", s2: "done" | "blocked" | "pending") =>
		({ kind: "queue", items: [{ goal: g1, status: s1 }, { goal: g2, status: s2 }] }) as LoopEvent;
	const seq: Array<[number, LoopEvent]> = [
		[200, { kind: "loop", sub: "discover-start" }],
		[1200, { kind: "loop", sub: "discovered", added: 2, pending: 2 }],
		[1300, q("pending", "pending")],
		[1600, { kind: "term-reset" }],
		[1700, { kind: "loop", sub: "goal-start", goal: g1, index: 1, total: 2 }],
		[1900, { kind: "term", data: "\x1b[90m$ pi 正在实现 greet…\x1b[0m\r\n" }],
		[2200, { kind: "term", data: "编辑 src/app.js，写入 greet 实现。\r\n" }],
		[2600, { kind: "supervisor", sub: "turn", text: "看看这轮做得咋样" }],
		[2900, { kind: "supervisor", sub: "tool", text: "git_diff" }],
		[3200, { kind: "supervisor", sub: "tool-result", text: "git_diff" }],
		[3500, { kind: "supervisor", sub: "text", text: "改得对，greet 没问题。" }],
		[3700, { kind: "supervisor", sub: "tool", text: "mark_complete" }],
		[3900, { kind: "loop", sub: "goal-done", goal: g1, status: "done" }],
		[4000, q("done", "pending")],
		[4300, { kind: "term-reset" }],
		[4400, { kind: "loop", sub: "goal-start", goal: g2, index: 2, total: 2 }],
		[4700, { kind: "term", data: "\x1b[90m$ pi 正在修复 parseConfig…\x1b[0m\r\n" }],
		[5200, { kind: "supervisor", sub: "turn", text: "看看这轮做得咋样" }],
		[5500, { kind: "supervisor", sub: "tool", text: "run_tests" }],
		[5900, { kind: "supervisor", sub: "tool-result", text: "run_tests" }],
		[6100, { kind: "supervisor", sub: "text", text: "空字符串会返回 {} 了，修好了。" }],
		[6300, { kind: "supervisor", sub: "tool", text: "mark_complete" }],
		[6500, { kind: "loop", sub: "goal-done", goal: g2, status: "done" }],
		[6600, q("done", "done")],
		[6800, { kind: "loop", sub: "round-done", done: 2, blocked: 0, paused: 0 }],
	];
	for (const [t, e] of seq) setTimeout(() => broadcast(e), t);
}
