import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	truncateSync,
	writeSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import {
	QUEUE_SCHEMA_VERSION,
	type QueueCreateOptions,
	type QueueDispatchError,
	type QueueEvent,
	type QueueItem,
	type QueueItemInput,
	type QueueItemPatch,
	type QueueItemStatus,
	type QueueMutablePatch,
	type QueueSnapshot,
	type QueueState,
	type QueueStats,
} from "./queue-types.ts";
import { canonicalProjectCwd } from "./project-path.ts";

export { canonicalProjectCwd as canonicalQueueCwd } from "./project-path.ts";

const SAFE_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/;

const QUEUE_TRANSITIONS: Record<QueueState, ReadonlySet<QueueState>> = {
	ready: new Set(["dispatching", "cancelling", "cancelled"]),
	dispatching: new Set(["paused", "needs_attention", "cancelling", "dispatched"]),
	paused: new Set(["dispatching", "needs_attention", "cancelling", "cancelled", "dispatched"]),
	needs_attention: new Set(["dispatching", "paused", "cancelling", "cancelled", "dispatched"]),
	// needs_attention 只用于修复“取消过程中派发结果变得不确定”的事实：
	// 此时不能进入终态，否则 ambiguous Item 将既占项目槽又无法重试。
	cancelling: new Set(["cancelled", "needs_attention"]),
	// 兼容旧版本已经落盘的 cancelled + ambiguous；恢复时重新开放核对入口。
	cancelled: new Set(["needs_attention"]),
	dispatched: new Set(["paused", "needs_attention"]),
};

const ITEM_TRANSITIONS: Record<QueueItemStatus, ReadonlySet<QueueItemStatus>> = {
	pending: new Set(["dispatching", "cancelled"]),
	dispatching: new Set(["dispatched", "dispatch_failed"]),
	// ACK 后先记“会话已启动”；若应用重启时能证明该 session 已停止且从未
	// 形成 transcript，允许恢复为 pending。其它路径无权回退。
	dispatched: new Set(["pending"]),
	// 重启对账若在 session transcript 中找到原消息，可以直接把 ambiguous
	// 失败认领为已派发；普通失败仍由 markDispatched 的前置条件挡住。
	dispatch_failed: new Set(["pending", "dispatched"]),
	cancelled: new Set(),
};
const CLEARABLE_QUEUE_FIELDS = new Set(["pausedReason"]);
const CLEARABLE_ITEM_FIELDS = new Set(["dispatchStartedAt", "sessionId", "acceptedAt", "lastError"]);

export class LegacyQueueError extends Error {
	readonly queueId: string;
	constructor(queueId: string) {
		super(`队列 ${queueId} 是旧版执行型队列，只能查看旧文件；请重新创建为普通会话派发队列`);
		this.name = "LegacyQueueError";
		this.queueId = queueId;
	}
}

function assertSafeId(id: string, label: string): void {
	if (!SAFE_ID.test(id)) throw new Error(`${label} 非法：${id}`);
}

function stableValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stableValue);
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([key, entry]) => [key, stableValue(entry)]),
		);
	}
	return value;
}

export function stableJson(value: unknown): string {
	return JSON.stringify(stableValue(value));
}

export function sha256(value: unknown): string {
	return createHash("sha256").update(typeof value === "string" ? value : stableJson(value)).digest("hex");
}

function atomicWriteJson(file: string, value: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
	const fd = openSync(tmp, "w", 0o600);
	try {
		writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, file);
}

function durableWriteText(file: string, value: string): void {
	mkdirSync(dirname(file), { recursive: true });
	const fd = openSync(file, "wx", 0o600);
	try {
		writeSync(fd, value);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function durableAppend(file: string, line: string): void {
	mkdirSync(dirname(file), { recursive: true });
	const fd = openSync(file, "a", 0o600);
	try {
		writeSync(fd, line);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function clone<T>(value: T): T {
	return structuredClone(value);
}

function assertQueueTransition(from: QueueState, to: QueueState): void {
	if (from !== to && !QUEUE_TRANSITIONS[from].has(to)) throw new Error(`非法队列状态迁移：${from} -> ${to}`);
}

function assertItemTransition(from: QueueItemStatus, to: QueueItemStatus): void {
	if (from !== to && !ITEM_TRANSITIONS[from].has(to)) throw new Error(`非法 Item 状态迁移：${from} -> ${to}`);
}

function applyEvent(current: QueueSnapshot | undefined, event: QueueEvent): QueueSnapshot {
	if (event.type === "queue-created") {
		if (current) throw new Error("队列已经创建，不能重复应用 queue-created");
		if (event.snapshot.schemaVersion !== QUEUE_SCHEMA_VERSION) throw new LegacyQueueError(event.snapshot.id);
		return { ...clone(event.snapshot), seq: event.seq, updatedAt: event.at };
	}
	if (!current) throw new Error(`缺少 queue-created，无法应用 ${event.type}`);
	if (event.seq <= current.seq) return current;
	if (event.seq !== current.seq + 1) throw new Error(`队列事件 seq 不连续：当前 ${current.seq}，收到 ${event.seq}`);

	const next = clone(current);
	if (event.type === "queue-patched") {
		if (event.patch.state) assertQueueTransition(next.state, event.patch.state);
		Object.assign(next, event.patch);
		for (const field of event.cleared ?? []) {
			if (!CLEARABLE_QUEUE_FIELDS.has(field)) throw new Error(`队列事件尝试清除非法字段：${field}`);
			delete (next as unknown as Record<string, unknown>)[field];
		}
	} else if (event.type === "pending-messages-replaced") {
		const seen = new Set<string>();
		for (const replacement of event.replacements) {
			if (seen.has(replacement.itemId)) throw new Error(`Item ${replacement.itemId} 在同一次编辑中重复`);
			seen.add(replacement.itemId);
			const item = next.items.find((entry) => entry.id === replacement.itemId);
			if (!item) throw new Error(`找不到 Item：${replacement.itemId}`);
			if (item.status !== "pending") throw new Error(`Item ${item.id} 已经开始派发，不能再改写消息`);
			if (item.version !== replacement.expectedVersion) {
				throw new Error(`Item ${item.id} 版本冲突：期望 ${replacement.expectedVersion}，实际 ${item.version}`);
			}
		}
		for (const replacement of event.replacements) {
			const item = next.items.find((entry) => entry.id === replacement.itemId)!;
			item.messageRef = replacement.messageRef;
			item.messageDigest = replacement.messageDigest;
			item.version++;
		}
	} else if (event.type === "dispatch-failed") {
		const item = next.items.find((entry) => entry.id === event.itemId);
		if (!item) throw new Error(`找不到 Item：${event.itemId}`);
		if (item.version !== event.expectedVersion) throw new Error(`Item ${item.id} 版本冲突：期望 ${event.expectedVersion}，实际 ${item.version}`);
		assertItemTransition(item.status, "dispatch_failed");
		item.status = "dispatch_failed";
		item.lastError = clone(event.error);
		item.version++;
		if (event.blockQueue) {
			assertQueueTransition(next.state, event.blockQueue.state);
			next.state = event.blockQueue.state;
			next.pausedReason = event.blockQueue.pausedReason;
		}
	} else {
		const item = next.items.find((entry) => entry.id === event.itemId);
		if (!item) throw new Error(`找不到 Item：${event.itemId}`);
		if (item.version !== event.expectedVersion) throw new Error(`Item ${item.id} 版本冲突：期望 ${event.expectedVersion}，实际 ${item.version}`);
		if (event.patch.status) assertItemTransition(item.status, event.patch.status);
		Object.assign(item, event.patch);
		for (const field of event.cleared ?? []) {
			if (!CLEARABLE_ITEM_FIELDS.has(field)) throw new Error(`Item 事件尝试清除非法字段：${field}`);
			delete (item as unknown as Record<string, unknown>)[field];
		}
		item.version++;
	}
	next.seq = event.seq;
	next.updatedAt = event.at;
	return next;
}

/** JSON 不保存 undefined；写事件前把它变成显式 cleared，保证丢 snapshot 后可确定重放。 */
function durableEvent(event: QueueEvent): QueueEvent {
	if (event.type === "queue-created" || event.type === "dispatch-failed" || event.type === "pending-messages-replaced") return event;
	const patch = { ...event.patch } as Record<string, unknown>;
	const cleared = new Set<string>(event.cleared ?? []);
	for (const [field, value] of Object.entries(patch)) {
		if (value !== undefined) continue;
		delete patch[field];
		cleared.add(field);
	}
	if (event.type === "queue-patched") {
		for (const field of cleared) if (!CLEARABLE_QUEUE_FIELDS.has(field)) throw new Error(`队列 patch 不能清除字段：${field}`);
		return {
			...event,
			patch: patch as QueueMutablePatch,
			...(cleared.size ? { cleared: [...cleared] as Array<"pausedReason"> } : {}),
		};
	}
	for (const field of cleared) if (!CLEARABLE_ITEM_FIELDS.has(field)) throw new Error(`Item patch 不能清除字段：${field}`);
	return {
		...event,
		patch: patch as QueueItemPatch,
		...(cleared.size ? { cleared: [...cleared] as Array<"dispatchStartedAt" | "sessionId" | "acceptedAt" | "lastError"> } : {}),
	};
}

/**
 * 只修复进程中断留下的最后半行；中间任何坏行都明确报错。修复后再 append
 * 不会把半行和下一条事件粘成永久损坏的 JSONL。
 */
function parseEvents(file: string): QueueEvent[] {
	if (!existsSync(file)) return [];
	const raw = readFileSync(file);
	const lastNewline = raw.lastIndexOf(0x0a);
	const completeEnd = lastNewline >= 0 ? lastNewline + 1 : 0;
	const completeText = raw.subarray(0, completeEnd).toString("utf8");
	const fragment = raw.subarray(completeEnd).toString("utf8").trim();
	const events: QueueEvent[] = [];
	let lineNumber = 0;
	for (const row of completeText.split("\n")) {
		lineNumber++;
		const line = row.trim();
		if (!line) continue;
		try {
			events.push(JSON.parse(line) as QueueEvent);
		} catch (error) {
			throw new Error(`队列事件日志第 ${lineNumber} 行损坏：${String(error)}`);
		}
	}
	if (fragment) {
		try {
			events.push(JSON.parse(fragment) as QueueEvent);
			// 完整 JSON 可能在写入换行前崩溃；补上分隔符，否则下一次 append
			// 会与这一条直接粘连，制造永久损坏的中间行。
			durableAppend(file, "\n");
		} catch {
			truncateSync(file, completeEnd);
		}
	}
	return events;
}

export function queueRoot(cwd: string): string {
	return join(canonicalProjectCwd(cwd), ".goal-mode-pi", "queues");
}

export function queueDir(cwd: string, queueId: string): string {
	assertSafeId(queueId, "queueId");
	return join(queueRoot(cwd), queueId);
}

function deletedQueueRoot(cwd: string): string {
	return join(queueRoot(cwd), ".deleted");
}

export function listQueueIds(cwd: string): string[] {
	try {
		return readdirSync(queueRoot(cwd), { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && SAFE_ID.test(entry.name))
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

/**
 * 删除只允许发生在没有原子派发在途、没有不确定交接的队列上。
 * 已创建的普通会话是独立资源，不属于队列删除范围。
 */
export function queueDeletionProblem(snapshot: QueueSnapshot): string {
	if (snapshot.state === "dispatching" || snapshot.state === "cancelling") {
		return "队列仍在派发或取消中；请先停止派发并等待在途消息收口";
	}
	const dispatching = snapshot.items.find((item) => item.status === "dispatching");
	if (dispatching) return `条目 ${dispatching.sourceKey} 仍在创建会话；请等待交接完成`;
	const ambiguous = snapshot.items.find((item) => item.status === "dispatch_failed" && item.lastError?.ambiguous);
	if (ambiguous) return `条目 ${ambiguous.sourceKey} 的派发结果尚未确认；请先核对或重试，避免删除后重复创建会话`;
	return "";
}

/** 编辑只作用于尚未交给普通会话的消息，不能与派发状态机并行写入。 */
export function queueEditingProblem(snapshot: QueueSnapshot): string {
	if (snapshot.state === "dispatching" || snapshot.state === "cancelling") {
		return "队列仍在派发或取消中；请先停止派发并等待在途消息收口";
	}
	const dispatching = snapshot.items.find((item) => item.status === "dispatching");
	if (dispatching) return `条目 ${dispatching.sourceKey} 仍在创建会话；请等待交接完成`;
	if (snapshot.state === "cancelled" || snapshot.state === "dispatched") {
		return "队列已经收口；已创建或已取消的条目不会被重新改写";
	}
	if (!snapshot.items.some((item) => item.status === "pending")) return "队列没有可编辑的待派发条目";
	return "";
}

/**
 * 从活动队列目录原子移出，保留本地可恢复副本。
 * `.deleted` 不符合 queueId 规则，因此不会参与列表、恢复或项目并发核算。
 */
export function archiveQueue(cwd: string, queueId: string): string {
	const canonicalCwd = canonicalProjectCwd(cwd);
	assertSafeId(queueId, "queueId");
	const source = queueDir(canonicalCwd, queueId);
	if (!existsSync(source)) throw new Error(`队列不存在：${queueId}`);
	const archiveRoot = deletedQueueRoot(canonicalCwd);
	mkdirSync(archiveRoot, { recursive: true });
	const archivedAt = new Date().toISOString().replace(/[:.]/g, "-");
	const target = join(archiveRoot, `${queueId}-${archivedAt}-${randomUUID().slice(0, 8)}`);
	renameSync(source, target);
	return target;
}

function queueIdNow(): string {
	return `q-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
}

function dispatchConcurrency(value: number | undefined): number {
	const requested = value ?? 1;
	if (!Number.isInteger(requested) || requested < 1 || requested > 4) throw new Error("同时创建会话数必须是 1-4 的整数");
	return requested;
}

export function queueStats(snapshot: QueueSnapshot): QueueStats {
	const stats: QueueStats = {
		total: snapshot.items.length,
		pending: 0,
		dispatching: 0,
		dispatched: 0,
		dispatchFailed: 0,
		cancelled: 0,
		progress: 0,
	};
	for (const item of snapshot.items) {
		if (item.status === "pending") stats.pending++;
		else if (item.status === "dispatching") stats.dispatching++;
		else if (item.status === "dispatched") stats.dispatched++;
		else if (item.status === "dispatch_failed") stats.dispatchFailed++;
		else stats.cancelled++;
	}
	stats.progress = stats.total ? Math.round((stats.dispatched / stats.total) * 10_000) / 100 : 0;
	return stats;
}

export class QueueStore {
	readonly cwd: string;
	readonly queueId: string;
	readonly dir: string;
	private snapshot?: QueueSnapshot;
	private writeChain: Promise<void> = Promise.resolve();

	constructor(cwd: string, queueId: string) {
		assertSafeId(queueId, "queueId");
		this.cwd = canonicalProjectCwd(cwd);
		this.queueId = queueId;
		this.dir = queueDir(this.cwd, queueId);
		this.hydrate();
	}

	static create(cwd: string, inputs: QueueItemInput[], options: QueueCreateOptions = {}): QueueStore {
		const canonicalCwd = canonicalProjectCwd(cwd);
		if (!Array.isArray(inputs) || !inputs.length) throw new Error("队列至少需要一条消息");
		if (inputs.length > 10_000) throw new Error("单个队列最多 10000 条消息，请拆批");
		const queueId = options.queueId || queueIdNow();
		assertSafeId(queueId, "queueId");
		const concurrency = dispatchConcurrency(options.dispatchConcurrency);
		const seenIds = new Set<string>();
		const seenSourceKeys = new Set<string>();
		const prepared = inputs.map((input, index) => {
			const id = input.id || `item-${String(index + 1).padStart(6, "0")}`;
			assertSafeId(id, "itemId");
			if (seenIds.has(id)) throw new Error(`Item id 重复：${id}`);
			seenIds.add(id);
			const sourceKey = String(input.sourceKey || "").trim();
			if (!sourceKey) throw new Error(`Item ${id} 缺少 sourceKey`);
			if (seenSourceKeys.has(sourceKey)) throw new Error(`sourceKey 重复：${sourceKey}`);
			seenSourceKeys.add(sourceKey);
			const message = String(input.message ?? "");
			if (!message.trim()) throw new Error(`Item ${id} 缺少要发送的消息`);
			return { id, sourceKey, message };
		});

		const root = queueRoot(canonicalCwd);
		const dir = join(root, queueId);
		if (existsSync(dir)) throw new Error(`队列目录已存在：${queueId}`);
		mkdirSync(root, { recursive: true });
		const tempDir = join(root, `.pending-${queueId}-${randomUUID()}`);
		mkdirSync(tempDir, { recursive: false });
		try {
			const now = new Date().toISOString();
			const items: QueueItem[] = prepared.map(({ id, sourceKey, message }) => {
				const messageRef = join("items", id, "message.txt");
				const messageFile = join(tempDir, messageRef);
				mkdirSync(dirname(messageFile), { recursive: true });
				const fd = openSync(messageFile, "w", 0o600);
				try {
					writeSync(fd, message);
					fsyncSync(fd);
				} finally {
					closeSync(fd);
				}
				return {
					id,
					sourceKey,
					messageRef,
					messageDigest: sha256(message),
					correlationId: `${queueId}:${id}`,
					status: "pending",
					dispatchAttempts: 0,
					version: 0,
				};
			});
			const initial: Omit<QueueSnapshot, "seq" | "updatedAt"> = {
				schemaVersion: QUEUE_SCHEMA_VERSION,
				id: queueId,
				cwd: canonicalCwd,
				title: options.title?.trim() || prepared[0]!.message.replace(/\s+/g, " ").slice(0, 80) || "会话派发队列",
				state: "ready",
				dispatchConcurrency: concurrency,
				items,
				createdAt: now,
			};
			const event: QueueEvent = { seq: 1, at: now, type: "queue-created", snapshot: initial };
			const snapshot = applyEvent(undefined, event);
			durableAppend(join(tempDir, "events.jsonl"), `${JSON.stringify(event)}\n`);
			atomicWriteJson(join(tempDir, "snapshot.json"), snapshot);
			renameSync(tempDir, dir);
		} catch (error) {
			rmSync(tempDir, { recursive: true, force: true });
			throw error;
		}
		return new QueueStore(canonicalCwd, queueId);
	}

	private hydrate(): void {
		let current: QueueSnapshot | undefined;
		try {
			const saved = JSON.parse(readFileSync(join(this.dir, "snapshot.json"), "utf8")) as QueueSnapshot;
			if (saved.schemaVersion !== QUEUE_SCHEMA_VERSION) throw new LegacyQueueError(this.queueId);
			if (saved.id === this.queueId) current = saved;
		} catch (error) {
			if (error instanceof LegacyQueueError) throw error;
			current = undefined;
		}
		for (const event of parseEvents(join(this.dir, "events.jsonl"))) {
			if (event.type === "queue-created" && event.snapshot.schemaVersion !== QUEUE_SCHEMA_VERSION) throw new LegacyQueueError(this.queueId);
			if (current && event.seq <= current.seq) continue;
			current = applyEvent(current, event);
		}
		this.snapshot = current;
	}

	private requireSnapshot(): QueueSnapshot {
		if (!this.snapshot) throw new Error(`队列不存在或未初始化：${this.queueId}`);
		return this.snapshot;
	}

	private commitSync(event: QueueEvent): QueueSnapshot {
		const persisted = durableEvent(event);
		const next = applyEvent(this.snapshot, persisted);
		durableAppend(join(this.dir, "events.jsonl"), `${JSON.stringify(persisted)}\n`);
		this.snapshot = next;
		atomicWriteJson(join(this.dir, "snapshot.json"), next);
		return clone(next);
	}

	private enqueue<T>(operation: () => T): Promise<T> {
		const result = this.writeChain.then(operation, operation);
		this.writeChain = result.then(() => undefined, () => undefined);
		return result;
	}

	getSnapshot(): QueueSnapshot {
		return clone(this.requireSnapshot());
	}

	readItemMessage(itemId: string): string {
		assertSafeId(itemId, "itemId");
		const item = this.requireSnapshot().items.find((entry) => entry.id === itemId);
		if (!item) throw new Error(`找不到 Item：${itemId}`);
		const message = readFileSync(join(this.dir, item.messageRef), "utf8");
		if (sha256(message) !== item.messageDigest) throw new Error(`Item ${itemId} 消息摘要不一致`);
		return message;
	}

	/**
	 * 原子记录一批待派发消息的新版本。先把所有新内容落盘，再用单条 WAL
	 * 事件切换引用；进程中断最多留下不会被读取的孤立版本文件。
	 */
	replacePendingMessages(
		replacements: Array<{ itemId: string; message: string; expectedVersion?: number }>,
	): Promise<QueueSnapshot> {
		if (!Array.isArray(replacements) || !replacements.length) throw new Error("至少需要修改一条待派发消息");
		for (const replacement of replacements) assertSafeId(replacement.itemId, "itemId");
		return this.enqueue(() => {
			const current = this.requireSnapshot();
			const editingProblem = queueEditingProblem(current);
			if (editingProblem) throw new Error(editingProblem);
			const seen = new Set<string>();
			const prepared = replacements.map((replacement) => {
				if (seen.has(replacement.itemId)) throw new Error(`Item ${replacement.itemId} 在同一次编辑中重复`);
				seen.add(replacement.itemId);
				const item = current.items.find((entry) => entry.id === replacement.itemId);
				if (!item) throw new Error(`找不到 Item：${replacement.itemId}`);
				if (item.status !== "pending") throw new Error(`Item ${item.id} 已经开始派发，不能再改写消息`);
				const message = String(replacement.message ?? "");
				if (!message.trim()) throw new Error(`Item ${item.id} 的消息不能为空`);
				const messageDigest = sha256(message);
				const expectedVersion = replacement.expectedVersion ?? item.version;
				// PATCH 的响应若在网络途中丢失，前端会用旧 expectedVersion
				// 重发完全相同的正文；摘要一致即可把它视为已经成功。
				if (item.version !== expectedVersion && item.messageDigest !== messageDigest) {
					throw new Error(`Item ${item.id} 版本冲突：期望 ${expectedVersion}，实际 ${item.version}`);
				}
				return { item, expectedVersion, message, messageDigest };
			});
			const changed = prepared.filter(({ item, messageDigest }) => item.messageDigest !== messageDigest);
			if (!changed.length) return clone(current);
			const eventReplacements = changed.map(({ item, expectedVersion, message, messageDigest }) => {
				const messageRef = join("items", item.id, `message-v${String(item.version + 1).padStart(6, "0")}-${randomUUID().slice(0, 8)}.txt`);
				durableWriteText(join(this.dir, messageRef), message);
				return { itemId: item.id, expectedVersion, messageRef, messageDigest };
			});
			return this.commitSync({
				seq: current.seq + 1,
				at: new Date().toISOString(),
				type: "pending-messages-replaced",
				replacements: eventReplacements,
			});
		});
	}

	patchQueue(patch: QueueMutablePatch): Promise<QueueSnapshot> {
		return this.enqueue(() => {
			if (patch.dispatchConcurrency !== undefined) dispatchConcurrency(patch.dispatchConcurrency);
			const current = this.requireSnapshot();
			return this.commitSync({ seq: current.seq + 1, at: new Date().toISOString(), type: "queue-patched", patch });
		});
	}

	/** 只在状态仍与观察时一致时写入；后台 tick 不能覆盖用户刚提交的暂停/取消原因。 */
	patchQueueIfState(expectedState: QueueState, patch: QueueMutablePatch): Promise<QueueSnapshot | undefined> {
		return this.enqueue(() => {
			if (patch.dispatchConcurrency !== undefined) dispatchConcurrency(patch.dispatchConcurrency);
			const current = this.requireSnapshot();
			if (current.state !== expectedState) return undefined;
			return this.commitSync({ seq: current.seq + 1, at: new Date().toISOString(), type: "queue-patched", patch });
		});
	}

	patchItem(itemId: string, patch: QueueItemPatch, expectedVersion?: number): Promise<QueueItem> {
		assertSafeId(itemId, "itemId");
		return this.enqueue(() => {
			const current = this.requireSnapshot();
			const item = current.items.find((entry) => entry.id === itemId);
			if (!item) throw new Error(`找不到 Item：${itemId}`);
			const event: QueueEvent = {
				seq: current.seq + 1,
				at: new Date().toISOString(),
				type: "item-patched",
				itemId,
				expectedVersion: expectedVersion ?? item.version,
				patch,
			};
			return this.commitSync(event).items.find((entry) => entry.id === itemId)!;
		});
	}

	claimNext(now = new Date().toISOString()): Promise<QueueItem | undefined> {
		return this.enqueue(() => {
			const current = this.requireSnapshot();
			if (current.state !== "dispatching") return undefined;
			const item = current.items.find((entry) => entry.status === "pending");
			if (!item) return undefined;
			const event: QueueEvent = {
				seq: current.seq + 1,
				at: now,
				type: "item-patched",
				itemId: item.id,
				expectedVersion: item.version,
				patch: {
					status: "dispatching",
					dispatchAttempts: item.dispatchAttempts + 1,
					dispatchStartedAt: now,
					lastError: undefined,
				},
			};
			return this.commitSync(event).items.find((entry) => entry.id === item.id);
		});
	}

	markDispatched(itemId: string, sessionId: string, acceptedAt: string): Promise<QueueItem> {
		assertSafeId(sessionId, "sessionId");
		return this.enqueue(() => {
			const current = this.requireSnapshot();
			const item = current.items.find((entry) => entry.id === itemId);
			if (!item) throw new Error(`找不到 Item：${itemId}`);
			if (item.status === "dispatched" && item.sessionId === sessionId) return clone(item);
			const reconciledAmbiguous = item.status === "dispatch_failed" && item.lastError?.ambiguous === true;
			if (item.status !== "dispatching" && !reconciledAmbiguous) {
				throw new Error(`Item ${itemId} 当前不能确认派发：${item.status}`);
			}
			return this.commitSync({
				seq: current.seq + 1,
				at: acceptedAt,
				type: "item-patched",
				itemId,
				expectedVersion: item.version,
				patch: { status: "dispatched", sessionId, acceptedAt, lastError: undefined },
			}).items.find((entry) => entry.id === itemId)!;
		});
	}

	markDispatchFailed(itemId: string, error: QueueDispatchError): Promise<QueueItem> {
		return this.enqueue(() => {
			const current = this.requireSnapshot();
			const item = current.items.find((entry) => entry.id === itemId);
			if (!item) throw new Error(`找不到 Item：${itemId}`);
			if (item.status !== "dispatching") return clone(item);
			// 结果不确定时，无论用户是否恰好正在取消 pending，都必须保留
			// 一个可人工重试的 needs_attention 状态；进入 cancelled 会让
			// ambiguous 永久无解，并可能在重试时重复发送同一条消息。
			const shouldBlockQueue = error.ambiguous === true;
			return this.commitSync({
				seq: current.seq + 1,
				at: error.occurredAt,
				type: "dispatch-failed",
				itemId,
				expectedVersion: item.version,
				error,
				...(shouldBlockQueue ? {
					blockQueue: {
						state: "needs_attention" as const,
						pausedReason: "派发结果不确定；已停止本队列继续派发，防止重复发送同一条消息",
					},
				} : {}),
			}).items.find((entry) => entry.id === itemId)!;
		});
	}

	retryDispatch(itemId: string): Promise<QueueItem> {
		return this.enqueue(() => {
			const current = this.requireSnapshot();
			const item = current.items.find((entry) => entry.id === itemId);
			if (!item || item.status !== "dispatch_failed") throw new Error("只有派发失败的消息可以重试派发");
			return this.commitSync({
				seq: current.seq + 1,
				at: new Date().toISOString(),
				type: "item-patched",
				itemId,
				expectedVersion: item.version,
				patch: { status: "pending", lastError: undefined, dispatchStartedAt: undefined },
			}).items.find((entry) => entry.id === itemId)!;
		});
	}

	/** 仅供重启证据对账：原 session 已明确停止且没有形成任何 transcript。 */
	reopenDispatchedAfterRestart(itemId: string, sessionId: string): Promise<QueueItem> {
		assertSafeId(sessionId, "sessionId");
		return this.enqueue(() => {
			const current = this.requireSnapshot();
			const item = current.items.find((entry) => entry.id === itemId);
			if (!item || item.status !== "dispatched" || item.sessionId !== sessionId) {
				throw new Error("只有证据匹配的已派发会话可以在重启后恢复");
			}
			return this.commitSync({
				seq: current.seq + 1,
				at: new Date().toISOString(),
				type: "item-patched",
				itemId,
				expectedVersion: item.version,
				patch: {
					status: "pending",
					sessionId: undefined,
					acceptedAt: undefined,
					dispatchStartedAt: undefined,
					lastError: undefined,
				},
			}).items.find((entry) => entry.id === itemId)!;
		});
	}

	cancelPending(): Promise<number> {
		return this.enqueue(() => {
			let cancelled = 0;
			for (const itemId of this.requireSnapshot().items.filter((item) => item.status === "pending").map((item) => item.id)) {
				const current = this.requireSnapshot();
				const item = current.items.find((entry) => entry.id === itemId)!;
				this.commitSync({
					seq: current.seq + 1,
					at: new Date().toISOString(),
					type: "item-patched",
					itemId,
					expectedVersion: item.version,
					patch: { status: "cancelled" },
				});
				cancelled++;
			}
			return cancelled;
		});
	}

	/** 应用重启后不猜测半途派发结果；保留同一 correlationId 供人工安全重试。 */
	recoverAfterRestart(): Promise<number> {
		return this.enqueue(() => {
			let recovered = 0;
			const wasCancelling = this.requireSnapshot().state === "cancelling";
			for (const itemId of this.requireSnapshot().items.filter((item) => item.status === "dispatching").map((item) => item.id)) {
				const current = this.requireSnapshot();
				const item = current.items.find((entry) => entry.id === itemId)!;
				const occurredAt = new Date().toISOString();
				this.commitSync({
					seq: current.seq + 1,
					at: occurredAt,
					type: "dispatch-failed",
					itemId,
					expectedVersion: item.version,
					error: {
						message: "应用在派发确认落盘前中断；请用同一关联键重试，普通会话模块会先核对既有会话",
						occurredAt,
						ambiguous: true,
					},
					blockQueue: {
						state: "needs_attention" as const,
						pausedReason: "应用曾在派发确认落盘前中断；已停止自动重发",
					},
				});
				recovered++;
			}
			let snapshot = this.requireSnapshot();
			if (wasCancelling) {
				for (const itemId of this.requireSnapshot().items.filter((item) => item.status === "pending").map((item) => item.id)) {
					snapshot = this.requireSnapshot();
					const item = snapshot.items.find((entry) => entry.id === itemId)!;
					this.commitSync({
						seq: snapshot.seq + 1,
						at: new Date().toISOString(),
						type: "item-patched",
						itemId,
						expectedVersion: item.version,
						patch: { status: "cancelled" },
					});
				}
				snapshot = this.requireSnapshot();
				const hasAmbiguousFailure = snapshot.items.some((item) => item.status === "dispatch_failed" && item.lastError?.ambiguous);
				this.commitSync({
					seq: snapshot.seq + 1,
					at: new Date().toISOString(),
					type: "queue-patched",
					patch: hasAmbiguousFailure
						? { state: "needs_attention", pausedReason: "未派发消息已取消；仍有派发结果不确定项需要核对或重试" }
						: { state: "cancelled", pausedReason: "未派发消息已取消；已创建的会话不受影响" },
				});
			} else {
				snapshot = this.requireSnapshot();
				const legacyCancelledAmbiguous = snapshot.state === "cancelled"
					&& snapshot.items.some((item) => item.status === "dispatch_failed" && item.lastError?.ambiguous);
				if (legacyCancelledAmbiguous) {
					this.commitSync({
						seq: snapshot.seq + 1,
						at: new Date().toISOString(),
						type: "queue-patched",
						patch: { state: "needs_attention", pausedReason: "发现旧版取消队列中仍有派发结果不确定项；请核对或重试" },
					});
					snapshot = this.requireSnapshot();
				}
				const dispatchedWithRecoveredPending = snapshot.state === "dispatched"
					&& snapshot.items.some((item) => item.status === "pending");
				if (!["dispatching", "paused", "needs_attention"].includes(snapshot.state) && !dispatchedWithRecoveredPending) return recovered;
				const stats = queueStats(snapshot);
				const hasAmbiguousFailure = snapshot.items.some((item) => item.status === "dispatch_failed" && item.lastError?.ambiguous);
				const state: QueueState = hasAmbiguousFailure
					? "needs_attention"
					: stats.pending > 0
						? "paused"
						: stats.dispatchFailed > 0
							? "needs_attention"
						: "dispatched";
				if (state !== snapshot.state) {
					this.commitSync({
						seq: snapshot.seq + 1,
						at: new Date().toISOString(),
						type: "queue-patched",
						patch: {
							state,
							pausedReason: state === "paused"
								? "应用曾中断；未确认的派发已停止自动重发"
								: state === "needs_attention"
									? "存在派发失败项；不会自动重发"
									: undefined,
						},
					});
				}
			}
			return recovered;
		});
	}

	/** 测试和明确删除草稿时使用；运行中的队列不应调用。 */
	destroy(): void {
		rmSync(this.dir, { recursive: true, force: true });
		this.snapshot = undefined;
	}
}
