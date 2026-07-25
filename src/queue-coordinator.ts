import { EventEmitter } from "node:events";
import { QueueStore, queueStats } from "./queue-store.ts";
import type { QueueItem, QueueSnapshot, QueueWireEvent } from "./queue-types.ts";
import type { SessionLauncher } from "./session-launcher-contract.ts";

export interface QueueCoordinatorOptions {
	cwd: string;
	queueId: string;
	launcher: SessionLauncher;
	/** 只核对本队列已经派出的会话是否仍未完成。 */
	sessionOccupiesSlot: (sessionId: string) => boolean | undefined;
	tickMs?: number;
}

const SETTLED_QUEUE_STATES = new Set(["cancelled", "dispatched", "needs_attention"]);

/**
 * 一个薄派发器：claim 消息，调用 SessionLauncher，记录 sessionId/ACK。
 * dispatchConcurrency 只统计本队列自己的在途交接与未完成会话。
 * 手动任务和其它队列不参与本队列计数；已派发会话本身仍独立运行。
 */
export class QueueCoordinator extends EventEmitter {
	readonly store: QueueStore;
	private readonly launcher: SessionLauncher;
	private readonly sessionOccupiesSlot: (sessionId: string) => boolean | undefined;
	private readonly tickMs: number;
	private readonly active = new Map<string, Promise<void>>();
	/** launch 已返回、但 dispatched 回执尚未成功落盘的真实会话。 */
	private readonly acceptedButUnpersisted = new Map<string, string>();
	private timer?: ReturnType<typeof setInterval>;
	private ticking = false;
	private disposed = false;
	private dispatchBlocked = false;

	constructor(options: QueueCoordinatorOptions) {
		super();
		this.store = new QueueStore(options.cwd, options.queueId);
		this.launcher = options.launcher;
		this.sessionOccupiesSlot = options.sessionOccupiesSlot;
		this.tickMs = Math.max(10, options.tickMs ?? 100);
	}

	private emitQueue(event: QueueWireEvent): void {
		this.emit("event", event);
	}

	private publishSnapshot(snapshot = this.store.getSnapshot()): void {
		this.emitQueue({ kind: "queue-snapshot", cwd: snapshot.cwd, queueId: snapshot.id, snapshot, stats: queueStats(snapshot) });
	}

	private publishItem(item: QueueItem): void {
		this.emitQueue({ kind: "queue-item", cwd: this.store.cwd, queueId: this.store.queueId, itemId: item.id, status: item.status });
		this.publishSnapshot();
	}

	private reportBackgroundFailure(error: unknown, itemId = ""): void {
		const reason = `队列后台派发异常：${error instanceof Error ? error.message : String(error)}`;
		try {
			this.emitQueue({ kind: "queue-needs-attention", cwd: this.store.cwd, queueId: this.store.queueId, itemId, reason });
		} catch {
			// 观察端异常也不能掀翻承载普通会话的 server 进程。
		}
	}

	private requestTick(): void {
		void this.tick().catch((error) => this.reportBackgroundFailure(error));
	}

	getSnapshot(): QueueSnapshot {
		return this.store.getSnapshot();
	}

	async recoverAfterRestart(): Promise<number> {
		const recovered = await this.store.recoverAfterRestart();
		this.publishSnapshot();
		return recovered;
	}

	async start(): Promise<void> {
		if (this.disposed) throw new Error("QueueCoordinator 已销毁");
		const snapshot = this.store.getSnapshot();
		if (snapshot.state === "cancelled" || snapshot.state === "dispatched") throw new Error(`终态队列不能继续派发：${snapshot.state}`);
		if (snapshot.items.some((item) => item.status === "dispatch_failed" && item.lastError?.ambiguous)) {
			throw new Error("存在结果不确定的派发；请先逐条核对并重试，不能继续派发其它消息");
		}
		const unknownSession = snapshot.items.find((item) => item.status === "dispatched" && item.sessionId
			&& this.sessionSlotState(item.sessionId) === undefined);
		if (unknownSession) {
			if (["dispatching", "paused"].includes(snapshot.state)) {
				await this.store.patchQueue({ state: "needs_attention", pausedReason: `本队列会话 ${unknownSession.sessionId} 的运行状态尚未确认；请先打开核对` });
				this.publishSnapshot();
			}
			throw new Error(`本队列会话 ${unknownSession.sessionId} 的运行状态尚未确认；不能继续派发本队列后续任务`);
		}
		if (this.dispatchBlocked) throw new Error("队列派发记录未能安全落盘；请重启应用完成恢复后再继续");
		if (!snapshot.items.some((item) => item.status === "pending")) throw new Error("没有待派发消息；派发失败项需先逐条确认重试");
		if (["ready", "paused", "needs_attention"].includes(snapshot.state)) {
			await this.store.patchQueue({ state: "dispatching", pausedReason: undefined });
		} else if (snapshot.state !== "dispatching") {
			throw new Error(`当前队列状态不能开始派发：${snapshot.state}`);
		}
		this.dispatchBlocked = false;
		this.ensureTimer();
		this.publishSnapshot();
		await this.tick();
	}

	/** 停止领取新消息；已经进入 SessionLauncher 的原子交接继续自然收口。 */
	async stopDispatch(): Promise<void> {
		const snapshot = this.store.getSnapshot();
		if (snapshot.state === "paused") return;
		if (snapshot.state !== "dispatching") throw new Error(`当前队列状态不能停止派发：${snapshot.state}`);
		await this.store.patchQueue({ state: "paused", pausedReason: "已停止创建新会话；正在交接的消息不被中止" });
		this.publishSnapshot();
	}

	/** 只取消尚未 claim 的 pending；dispatching/dispatched 会话完全不受队列控制。 */
	async cancelPending(): Promise<void> {
		const snapshot = this.store.getSnapshot();
		const hasAmbiguousFailure = snapshot.items.some((item) => item.status === "dispatch_failed" && item.lastError?.ambiguous);
		if (hasAmbiguousFailure) {
			// 可以按用户意图取消其它 pending，但 ambiguous 本身必须保留一个
			// 可核对/重试的非终态入口，不能落进 cancelled 后永久锁项目槽。
			await this.store.cancelPending();
			await this.store.patchQueue({ state: "needs_attention", pausedReason: "未派发消息已取消；仍有派发结果不确定项需要核对或重试" });
			this.publishSnapshot();
			return;
		}
		if (snapshot.state === "cancelled") return;
		if (snapshot.state === "dispatched") throw new Error("全部消息已派发，没有可取消的未派发项");
		if (snapshot.state !== "cancelling") {
			await this.store.patchQueue({ state: "cancelling", pausedReason: "只取消尚未派发的消息；已创建会话继续独立运行" });
		}
		await this.store.cancelPending();
		await this.finalize();
		this.publishSnapshot();
	}

	/** 用同一 correlationId/sessionId 再做一次交接，不创建第二个会话。 */
	async retryItem(itemId: string): Promise<void> {
		let before = this.store.getSnapshot();
		const target = before.items.find((item) => item.id === itemId);
		if (before.state === "cancelled" && target?.status === "dispatch_failed" && target.lastError?.ambiguous) {
			await this.store.patchQueue({ state: "needs_attention", pausedReason: "发现取消队列中仍有派发结果不确定项；请核对或重试" });
			before = this.store.getSnapshot();
		}
		if (before.state === "cancelled" || before.state === "dispatched") {
			throw new Error(`终态队列不能重试派发：${before.state}`);
		}
		const item = await this.store.retryDispatch(itemId);
		// 用户已经逐条确认并选择重试；后续仍会由 start() 检查是否还有其它 ambiguous 项。
		this.dispatchBlocked = false;
		this.publishItem(item);
		const snapshot = this.store.getSnapshot();
		if (snapshot.state === "needs_attention" || snapshot.state === "paused") await this.start();
		else if (snapshot.state === "dispatching") await this.tick();
	}

	private ensureTimer(): void {
		if (this.timer) return;
		this.timer = setInterval(() => this.requestTick(), this.tickMs);
		this.timer.unref?.();
	}

	private sessionSlotState(sessionId: string): boolean | undefined {
		try {
			return this.sessionOccupiesSlot(sessionId);
		} catch {
			return undefined;
		}
	}

	private sessionStillOccupiesSlot(sessionId: string): boolean {
		return this.sessionSlotState(sessionId) !== false;
	}

	private occupiedSlots(snapshot: QueueSnapshot): number {
		let occupied = this.active.size;
		for (const [itemId, sessionId] of this.acceptedButUnpersisted) {
			if (this.active.has(itemId)) continue;
			if (this.sessionStillOccupiesSlot(sessionId)) occupied++;
			else this.acceptedButUnpersisted.delete(itemId);
		}
		for (const item of snapshot.items) {
			if (item.status !== "dispatched" || !item.sessionId || this.active.has(item.id)) continue;
			if (this.sessionStillOccupiesSlot(item.sessionId)) occupied++;
		}
		return occupied;
	}

	private async tick(): Promise<void> {
		if (this.ticking || this.disposed) return;
		this.ticking = true;
		try {
			let snapshot = this.store.getSnapshot();
			if (snapshot.state !== "dispatching" || this.dispatchBlocked) return;
			while (!this.disposed && this.occupiedSlots(snapshot) < snapshot.dispatchConcurrency) {
				if (snapshot.pausedReason) {
					const updated = await this.store.patchQueueIfState("dispatching", { pausedReason: undefined });
					if (!updated) break;
					snapshot = updated;
					this.publishSnapshot(snapshot);
					if (this.disposed) break;
				}
				const claimed = await this.store.claimNext();
				if (!claimed) break;
				this.launchItem(claimed);
				snapshot = this.store.getSnapshot();
				if (snapshot.state !== "dispatching") break;
			}
			await this.finalize();
		} finally {
			this.ticking = false;
		}
	}

	private launchItem(item: QueueItem): void {
		const operation = (async () => {
			this.publishItem(item);
			let acceptedSessionId = "";
			try {
				const receipt = await this.launcher.launch({
					cwd: this.store.cwd,
					message: this.store.readItemMessage(item.id),
					correlationId: item.correlationId,
				});
				acceptedSessionId = receipt.sessionId;
				this.acceptedButUnpersisted.set(item.id, receipt.sessionId);
				const updated = await this.store.markDispatched(item.id, receipt.sessionId, receipt.acceptedAt);
				this.acceptedButUnpersisted.delete(item.id);
				this.publishItem(updated);
			} catch (error) {
				const occurredAt = new Date().toISOString();
				const ambiguous = !!acceptedSessionId
					|| (!!error && typeof error === "object" && "ambiguous" in error && (error as { ambiguous?: unknown }).ambiguous === true);
				const message = error instanceof Error ? error.message : String(error);
				if (ambiguous) {
					this.dispatchBlocked = true;
				}
				let updated: QueueItem;
				try {
					updated = await this.store.markDispatchFailed(item.id, { message, occurredAt, ambiguous });
				} catch (persistError) {
					// 连“派发失败”都无法持久化时，当前 dispatching 记录的真实结果未知。
					// 立即封锁后续 claim；重启恢复会把遗留 dispatching 转成 ambiguous。
					this.dispatchBlocked = true;
					const current = this.store.getSnapshot();
					if (current.state === "dispatching") {
						try {
							await this.store.patchQueue({ state: "needs_attention", pausedReason: "派发记录落盘失败；已停止继续派发，重启后再核对" });
						} catch {
							// 原始落盘错误更有诊断价值；内存封锁已经先于第二次写入生效。
						}
					}
					throw persistError;
				}
				this.publishItem(updated);
				this.emitQueue({ kind: "queue-needs-attention", cwd: this.store.cwd, queueId: this.store.queueId, itemId: item.id, reason: message });
			} finally {
				this.active.delete(item.id);
				await this.finalize();
				if (!this.disposed) this.requestTick();
			}
		})();
		this.active.set(item.id, operation);
		void operation.catch((error) => this.reportBackgroundFailure(error, item.id));
	}

	private async finalize(): Promise<void> {
		const snapshot = this.store.getSnapshot();
		const stats = queueStats(snapshot);
		if (stats.dispatching || this.active.size) return;
		if (snapshot.state === "cancelling") {
			await this.store.patchQueue({ state: "cancelled", pausedReason: "未派发消息已取消；已创建会话不受影响" });
			this.publishSnapshot();
			return;
		}
		if (!["dispatching", "paused", "needs_attention"].includes(snapshot.state)) return;
		if (stats.pending) return;
		if (stats.dispatchFailed) {
			if (snapshot.state !== "needs_attention") {
				await this.store.patchQueue({ state: "needs_attention", pausedReason: "存在派发失败项；不会自动重发" });
				this.publishSnapshot();
			}
			return;
		}
		await this.store.patchQueue({ state: "dispatched", pausedReason: undefined });
		this.publishSnapshot();
	}

	waitForSettled(timeoutMs = 30_000): Promise<QueueSnapshot> {
		const current = this.store.getSnapshot();
		const isSettled = (snapshot: QueueSnapshot) => SETTLED_QUEUE_STATES.has(snapshot.state)
			&& queueStats(snapshot).dispatching === 0;
		if (isSettled(current)) return Promise.resolve(current);
		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				this.off("event", listener);
				reject(new Error(`等待队列派发收口超时（${timeoutMs}ms）`));
			}, timeoutMs);
			const listener = (event: QueueWireEvent) => {
				if (event.kind !== "queue-snapshot" || !isSettled(event.snapshot)) return;
				clearTimeout(timeout);
				this.off("event", listener);
				resolve(event.snapshot);
			};
			this.on("event", listener);
		});
	}

	/** 宿主关机时等待已经 claim 的原子交接落成 dispatched/ambiguous；不会再领取新消息。 */
	async waitForIdle(): Promise<void> {
		while (this.ticking || this.active.size) {
			if (this.active.size) await Promise.allSettled([...this.active.values()]);
			else await new Promise<void>((resolve) => setImmediate(resolve));
		}
	}

	/** 只停止队列调度计时器；绝不关闭普通会话，也不撤销正在交接的 launch。 */
	async dispose(): Promise<void> {
		this.disposed = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}
}
