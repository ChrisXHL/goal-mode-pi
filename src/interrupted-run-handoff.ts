export interface InterruptedRunState {
	runToken: string;
	cwd: string;
	sessionId: string;
	turnInFlight: boolean;
	retryableFailures: number;
	pendingInput?: string;
	pendingEditorInput?: string;
	pendingSupervisorReview?: string;
	expiresAt: number;
}

type RestorableRunState = Omit<InterruptedRunState, "runToken" | "expiresAt">;

/**
 * 普通会话断线状态的短期双索引。
 *
 * runToken 用于浏览器原位重连；cwd+sessionId 用于从历史/队列入口换一个
 * runToken 后继续同一普通会话。两个索引指向同一不可变记录，消费或过期时一起
 * CAS 删除，旧 token 因而不能在新 owner 已经继续后复活过时状态。
 */
export class InterruptedRunHandoff {
	private readonly byRunToken = new Map<string, InterruptedRunState>();
	private readonly bySession = new Map<string, InterruptedRunState>();
	private readonly ttlMs: number;
	private readonly now: () => number;

	constructor(options: { ttlMs?: number; now?: () => number } = {}) {
		// 前端 20 次退避在最坏情况下超过两分钟；会话状态必须覆盖完整重连窗，
		// 否则 frame 墓碑尚在，turn/retry/review 却先消失，恢复会误判为空闲。
		this.ttlMs = Math.max(1, Math.floor(options.ttlMs ?? 5 * 60_000));
		this.now = options.now ?? Date.now;
	}

	remember(runToken: string, state: RestorableRunState): InterruptedRunState {
		const previousRun = this.byRunToken.get(runToken);
		if (previousRun) this.consumeRecord(previousRun);
		const key = this.sessionKey(state.cwd, state.sessionId);
		const previousSession = this.bySession.get(key);
		if (previousSession) this.consumeRecord(previousSession);

		const record: InterruptedRunState = Object.freeze({
			...state,
			runToken,
			expiresAt: this.now() + this.ttlMs,
		});
		this.byRunToken.set(runToken, record);
		this.bySession.set(key, record);
		const timer = setTimeout(() => this.consumeRecord(record), this.ttlMs);
		timer.unref?.();
		return record;
	}

	findByRunToken(runToken: string): InterruptedRunState | undefined {
		return this.live(this.byRunToken.get(runToken));
	}

	findBySession(cwd: string, sessionId: string): InterruptedRunState | undefined {
		return this.live(this.bySession.get(this.sessionKey(cwd, sessionId)));
	}

	hasLiveProject(cwd: string): boolean {
		for (const record of [...this.bySession.values()]) {
			const live = this.live(record);
			if (live?.cwd === cwd) return true;
		}
		return false;
	}

	/** 当前 owner 已成功建起同 session 后，同时消费 token/session 两侧的旧状态。 */
	consumeIdentity(runToken: string, cwd: string, sessionId: string): void {
		const records = new Set<InterruptedRunState>();
		const tokenRecord = this.byRunToken.get(runToken);
		const sessionRecord = this.bySession.get(this.sessionKey(cwd, sessionId));
		if (tokenRecord) records.add(tokenRecord);
		if (sessionRecord) records.add(sessionRecord);
		for (const record of records) this.consumeRecord(record);
	}

	private live(record: InterruptedRunState | undefined): InterruptedRunState | undefined {
		if (!record) return undefined;
		if (record.expiresAt > this.now()) return record;
		this.consumeRecord(record);
		return undefined;
	}

	private consumeRecord(record: InterruptedRunState): void {
		if (this.byRunToken.get(record.runToken) === record) this.byRunToken.delete(record.runToken);
		const key = this.sessionKey(record.cwd, record.sessionId);
		if (this.bySession.get(key) === record) this.bySession.delete(key);
	}

	private sessionKey(cwd: string, sessionId: string): string {
		return `${cwd}\0${sessionId}`;
	}
}
