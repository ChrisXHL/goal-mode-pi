import { createHash } from "node:crypto";

export interface PendingRunInputRecord {
	cwd: string;
	owner: symbol;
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
	private readonly ttlMs: number;
	private readonly maxPendingInputBytes: number;
	private readonly maxSeenInputIds: number;
	private readonly now: () => number;

	constructor(options: {
		ttlMs?: number;
		maxPendingInputBytes?: number;
		maxSeenInputIds?: number;
		now?: () => number;
	} = {}) {
		this.ttlMs = Math.max(1, Math.floor(options.ttlMs ?? 60_000));
		this.maxPendingInputBytes = Math.max(1, Math.floor(options.maxPendingInputBytes ?? 1024 * 1024));
		this.maxSeenInputIds = Math.max(1, Math.floor(options.maxSeenInputIds ?? 8192));
		this.now = options.now ?? Date.now;
	}

	claim(runToken: string, cwd: string, owner: symbol): string {
		if (!runToken) return "";
		const previous = this.records.get(runToken);
		if (!previous || previous.cwd !== cwd || previous.expiresAt <= this.now()) {
			this.records.delete(runToken);
			return "";
		}
		this.set(runToken, { ...previous, owner, expiresAt: this.now() + this.ttlMs });
		return previous.text;
	}

	append(runToken: string, cwd: string, owner: symbol, text: string): void {
		if (!runToken || !text) return;
		const previous = this.records.get(runToken);
		const current = previous && previous.cwd === cwd && previous.expiresAt > this.now() ? previous : undefined;
		if (current && current.owner !== owner) return;
		const base = current ?? this.emptyRecord(cwd, owner);
		this.set(runToken, {
			...base,
			text: `${base.text}${text}`.slice(-65_536),
			expiresAt: this.now() + this.ttlMs,
		});
	}

	/**
	 * 先把带编号的客户端输入放进 runToken 级交接槽，调用方随后才可回 ACK。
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
		const current = previous && previous.cwd === cwd && previous.expiresAt > this.now() ? previous : undefined;
		if (current && current.owner !== owner) return { status: "rejected", reason: "owner" };
		const base = current ?? this.emptyRecord(cwd, owner);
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
		if (!pending || pending.owner !== owner || pending.expiresAt <= this.now()) return [];
		return pending.inputs.map((input) => ({ ...input }));
	}

	/** 成功交给 RecoveringPty 后移出待交付队列，但保留编号墓碑以拦截丢 ACK 后的重发。 */
	markDelivered(runToken: string, owner: symbol, clientInputId: string): void {
		const pending = this.records.get(runToken);
		if (!pending || pending.owner !== owner || pending.expiresAt <= this.now()) return;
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
		if (!remainder && !pending.inputs.length && !pending.seenInputs.size) this.records.delete(runToken);
		else this.set(runToken, { ...pending, text: remainder, expiresAt: this.now() + this.ttlMs });
	}

	/** 当前 owner 已把旧版无编号早期帧交给 RecoveringPty 后使用；可靠输入的去重墓碑不清除。 */
	clear(runToken: string, owner: symbol): void {
		const pending = this.records.get(runToken);
		if (pending?.owner !== owner) return;
		if (!pending.inputs.length && !pending.seenInputs.size) this.records.delete(runToken);
		else this.set(runToken, { ...pending, text: "", expiresAt: this.now() + this.ttlMs });
	}

	private emptyRecord(cwd: string, owner: symbol): PendingRunInputRecord {
		return {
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
		this.records.set(runToken, record);
		const timer = setTimeout(() => {
			if (this.records.get(runToken) === record) this.records.delete(runToken);
		}, this.ttlMs);
		timer.unref?.();
	}
}
