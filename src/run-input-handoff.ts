import { createHash } from "node:crypto";
import { MAX_RELIABLE_TERMINAL_INPUT_BYTES } from "./terminal-input-protocol.ts";

export interface PendingRunInputRecord {
	runToken: string;
	cwd: string;
	/** undefined 表示连接已断开，记录进入有限重连保留期。 */
	owner?: symbol;
	sessionId?: string;
	text: string;
	inputs: PendingRunInputFrame[];
	seenInputs: Map<string, string>;
	deliveredInputIds: string[];
	expiresAt: number;
}

export interface PendingRunInputFrame {
	clientInputId: string;
	text: string;
}

export type AcceptPendingRunInputResult =
	| { status: "accepted" }
	| { status: "duplicate" }
	| { status: "rejected"; reason: "invalid" | "owner" | "id_conflict" | "capacity" };

export type BindPendingRunSessionResult =
	| { status: "bound"; text: string }
	| { status: "conflict" };

function inputFingerprint(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/**
 * 保存 WebSocket 已收到、但尚未交给 RecoveringPty 的输入。
 *
 * 记录按 runToken 交接而不依赖 sessionId，所以首次冷启动还没创建 session 时连续
 * 断线也能恢复。owner 比较让迟到的旧连接无法消费新连接已经接管的文本。
 */
export class PendingRunInputHandoff {
	private readonly records = new Map<string, PendingRunInputRecord>();
	private readonly sessionRecords = new Map<string, PendingRunInputRecord>();
	private readonly ttlMs: number;
	private readonly dedupeTtlMs: number;
	private readonly maxPendingInputBytes: number;
	private readonly maxSeenInputIds: number;
	private readonly now: () => number;

	constructor(options: {
		ttlMs?: number;
		dedupeTtlMs?: number;
		maxPendingInputBytes?: number;
		maxSeenInputIds?: number;
		now?: () => number;
	} = {}) {
		this.ttlMs = Math.max(1, Math.floor(options.ttlMs ?? 60_000));
		// 覆盖浏览器完整退避/休眠重连窗口；Queue 另有持久 sending 回执，
		// 即使服务重启也不会依赖这份内存墓碑自动重送。
		this.dedupeTtlMs = Math.max(this.ttlMs, Math.floor(options.dedupeTtlMs ?? 24 * 60 * 60 * 1_000));
		this.maxPendingInputBytes = Math.max(1, Math.floor(options.maxPendingInputBytes ?? MAX_RELIABLE_TERMINAL_INPUT_BYTES));
		this.maxSeenInputIds = Math.max(1, Math.floor(options.maxSeenInputIds ?? 8192));
		this.now = options.now ?? Date.now;
	}

	claim(runToken: string, cwd: string, owner: symbol): string {
		if (!runToken) return "";
		const previous = this.records.get(runToken);
		if (!previous || !this.isLive(previous)) {
			if (previous) this.deleteRecord(previous);
			return "";
		}
		if (previous.cwd !== cwd) return "";
		this.set(runToken, { ...previous, owner, expiresAt: this.now() + this.ttlMs });
		return previous.text;
	}

	/** 将 runToken 槽绑定到普通 session；换 token 打开历史会话时连同未 ACK 帧一起转交。 */
	bindSession(runToken: string, cwd: string, owner: symbol, sessionId: string): BindPendingRunSessionResult {
		if (!runToken || !sessionId) return { status: "conflict" };
		let tokenRecord = this.liveRecord(this.records.get(runToken));
		if (tokenRecord && (tokenRecord.cwd !== cwd || tokenRecord.owner !== owner || (tokenRecord.sessionId && tokenRecord.sessionId !== sessionId))) {
			return { status: "conflict" };
		}
		const key = this.sessionKey(cwd, sessionId);
		const sessionRecord = this.liveRecord(this.sessionRecords.get(key));
		if (sessionRecord && sessionRecord !== tokenRecord) {
			const tokenHasState = !!tokenRecord && !!(tokenRecord.text || tokenRecord.inputs.length || tokenRecord.seenInputs.size);
			if (tokenHasState) return { status: "conflict" };
			if (tokenRecord) this.deleteRecord(tokenRecord);
			this.deleteRecord(sessionRecord);
			tokenRecord = { ...sessionRecord, runToken, owner, sessionId, expiresAt: this.now() + this.ttlMs };
			this.set(runToken, tokenRecord);
			return { status: "bound", text: tokenRecord.text };
		}
		const bound = { ...(tokenRecord ?? this.emptyRecord(runToken, cwd, owner)), sessionId, expiresAt: this.now() + this.ttlMs };
		this.set(runToken, bound);
		return { status: "bound", text: bound.text };
	}

	hasCwdConflict(runToken: string, cwd: string): boolean {
		if (!runToken) return false;
		const previous = this.records.get(runToken);
		if (!previous) return false;
		if (!this.isLive(previous)) {
			this.deleteRecord(previous);
			return false;
		}
		return previous.cwd !== cwd;
	}

	append(runToken: string, cwd: string, owner: symbol, text: string): void {
		if (!runToken || !text) return;
		const previous = this.records.get(runToken);
		if (previous && previous.cwd !== cwd && this.isLive(previous)) return;
		const current = previous && previous.cwd === cwd && this.isLive(previous) ? previous : undefined;
		if (current && current.owner !== owner) return;
		const base = current ?? this.emptyRecord(runToken, cwd, owner);
		this.set(runToken, {
			...base,
			text: `${base.text}${text}`.slice(-65_536),
			expiresAt: this.now() + this.ttlMs,
		});
	}

	/**
	 * 先把带编号的客户端输入放进 runToken 级交接槽；只有真正交给 RecoveringPty
	 * 或命中已交付墓碑后，调用方才可回 ACK。
	 * 同一编号的重发只返回 duplicate；编号内容冲突时拒绝，绝不猜测哪份是真的。
	 */
	acceptInput(
		runToken: string,
		cwd: string,
		owner: symbol,
		clientInputId: string,
		text: string,
	): AcceptPendingRunInputResult {
		if (!runToken || !/^[\w.-]{1,160}$/.test(clientInputId) || !text) return { status: "rejected", reason: "invalid" };
		const previous = this.records.get(runToken);
		if (previous && previous.cwd !== cwd && this.isLive(previous)) return { status: "rejected", reason: "owner" };
		const current = previous && previous.cwd === cwd && this.isLive(previous) ? previous : undefined;
		if (current && current.owner !== owner) return { status: "rejected", reason: "owner" };
		const base = current ?? this.emptyRecord(runToken, cwd, owner);
		const fingerprint = inputFingerprint(text);
		const seenFingerprint = base.seenInputs.get(clientInputId);
		if (seenFingerprint !== undefined) {
			if (seenFingerprint !== fingerprint) return { status: "rejected", reason: "id_conflict" };
			this.set(runToken, { ...base, expiresAt: this.now() + this.ttlMs });
			return { status: "duplicate" };
		}
		const pendingBytes = base.inputs.reduce((total, input) => total + Buffer.byteLength(input.text), 0);
		if (pendingBytes + Buffer.byteLength(text) > this.maxPendingInputBytes) return { status: "rejected", reason: "capacity" };
		const seenInputs = new Map(base.seenInputs);
		const deliveredInputIds = [...base.deliveredInputIds];
		while (seenInputs.size >= this.maxSeenInputIds && deliveredInputIds.length) {
			seenInputs.delete(deliveredInputIds.shift()!);
		}
		if (seenInputs.size >= this.maxSeenInputIds) return { status: "rejected", reason: "capacity" };
		// 去重墓碑只保留定长摘要，不能让已交付的大段粘贴长期占用等量内存。
		seenInputs.set(clientInputId, fingerprint);
		this.set(runToken, {
			...base,
			inputs: [...base.inputs, { clientInputId, text }],
			seenInputs,
			deliveredInputIds,
			expiresAt: this.now() + this.ttlMs,
		});
		return { status: "accepted" };
	}

	pendingInputs(runToken: string, owner: symbol): PendingRunInputFrame[] {
		const pending = this.records.get(runToken);
		if (!pending || pending.owner !== owner) return [];
		return pending.inputs.map((input) => ({ ...input }));
	}

	/** 成功交给 RecoveringPty 后移出待交付队列，但保留编号墓碑以拦截丢 ACK 后的重发。 */
	markDelivered(runToken: string, owner: symbol, clientInputId: string): void {
		const pending = this.records.get(runToken);
		if (!pending || pending.owner !== owner) return;
		const index = pending.inputs.findIndex((input) => input.clientInputId === clientInputId);
		if (index < 0) return;
		const inputs = [...pending.inputs];
		inputs.splice(index, 1);
		const deliveredInputIds = [...pending.deliveredInputIds, clientInputId];
		const seenInputs = new Map(pending.seenInputs);
		while (seenInputs.size > this.maxSeenInputIds && deliveredInputIds.length) {
			seenInputs.delete(deliveredInputIds.shift()!);
		}
		this.set(runToken, {
			...pending,
			inputs,
			seenInputs,
			deliveredInputIds,
			expiresAt: this.now() + this.ttlMs,
		});
	}

	consume(runToken: string, owner: symbol, delivered: string): void {
		if (!runToken || !delivered) return;
		const pending = this.records.get(runToken);
		if (!pending || pending.owner !== owner || !pending.text.startsWith(delivered)) return;
		const remainder = pending.text.slice(delivered.length);
		if (!remainder && !pending.inputs.length && !pending.seenInputs.size && !pending.sessionId) this.deleteRecord(pending);
		else this.set(runToken, { ...pending, text: remainder, expiresAt: this.now() + this.ttlMs });
	}

	/** 当前 owner 已把旧版无编号早期帧交给 RecoveringPty 后使用；可靠输入的去重墓碑不清除。 */
	clear(runToken: string, owner: symbol): void {
		const pending = this.records.get(runToken);
		if (pending?.owner !== owner) return;
		if (!pending.inputs.length && !pending.seenInputs.size && !pending.sessionId) this.deleteRecord(pending);
		else this.set(runToken, { ...pending, text: "", expiresAt: this.now() + this.ttlMs });
	}

	/** 活连接期间未交付帧绝不按 TTL 消失；断开后才启动有限重连保留期。 */
	release(runToken: string, owner: symbol): void {
		if (!runToken) return;
		const pending = this.records.get(runToken);
		if (!pending || pending.owner !== owner) return;
		const retentionMs = pending.seenInputs.size ? this.dedupeTtlMs : this.ttlMs;
		this.set(runToken, { ...pending, owner: undefined, expiresAt: this.now() + retentionMs });
	}

	private emptyRecord(runToken: string, cwd: string, owner: symbol): PendingRunInputRecord {
		return {
			runToken,
			cwd,
			owner,
			text: "",
			inputs: [],
			seenInputs: new Map(),
			deliveredInputIds: [],
			expiresAt: this.now() + this.ttlMs,
		};
	}

	private set(runToken: string, record: PendingRunInputRecord): void {
		const previous = this.records.get(runToken);
		if (previous && previous !== record && previous.sessionId && this.sessionRecords.get(this.sessionKey(previous.cwd, previous.sessionId)) === previous) {
			this.sessionRecords.delete(this.sessionKey(previous.cwd, previous.sessionId));
		}
		this.records.set(runToken, record);
		if (record.sessionId) this.sessionRecords.set(this.sessionKey(record.cwd, record.sessionId), record);
		// owner 存活期间不能让计时器吞掉未 ACK 的可靠帧。close/release 后才
		// 开始重连 TTL；旧 timer 依靠对象 CAS 也无权删除新 owner 的记录。
		if (record.owner !== undefined) return;
		const timer = setTimeout(() => this.deleteRecord(record), Math.max(1, record.expiresAt - this.now()));
		timer.unref?.();
	}

	private isLive(record: PendingRunInputRecord): boolean {
		return record.owner !== undefined || record.expiresAt > this.now();
	}

	private liveRecord(record: PendingRunInputRecord | undefined): PendingRunInputRecord | undefined {
		if (!record) return undefined;
		if (this.isLive(record)) return record;
		this.deleteRecord(record);
		return undefined;
	}

	private deleteRecord(record: PendingRunInputRecord): void {
		if (this.records.get(record.runToken) === record) this.records.delete(record.runToken);
		if (record.sessionId) {
			const key = this.sessionKey(record.cwd, record.sessionId);
			if (this.sessionRecords.get(key) === record) this.sessionRecords.delete(key);
		}
	}

	private sessionKey(cwd: string, sessionId: string): string {
		return `${cwd}\0${sessionId}`;
	}
}
