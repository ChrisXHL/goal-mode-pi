import { QueueStore } from "./queue-store.ts";
import type { SessionLaunchReconciler } from "./session-launcher-contract.ts";

export interface QueueRecoveryResult {
	interrupted: number;
	accepted: number;
	retryable: number;
	ambiguous: number;
}

/**
 * 把 Queue WAL 与 session-launch receipt 一起对账。
 *
 * 顺序不能反：
 * 1. 先把崩溃遗留的 dispatching 落成 ambiguous，封住并发入口；
 * 2. 再由 launcher 用 transcript、runtime 状态和空 session 目录核对；
 * 3. launcher 先持久重置 receipt，Queue Item 才能恢复 pending。
 * 任一步再次中断，都只会回到可重复核对的 fail-closed 状态。
 */
export async function reconcileQueueAfterRestart(options: {
	store: QueueStore;
	launcher: SessionLaunchReconciler;
	sessionOccupiesSlot: (sessionId: string) => boolean | undefined;
}): Promise<QueueRecoveryResult> {
	const { store, launcher, sessionOccupiesSlot } = options;
	const result: QueueRecoveryResult = {
		interrupted: await store.recoverAfterRestart(),
		accepted: 0,
		retryable: 0,
		ambiguous: 0,
	};
	const initialSnapshot = store.getSnapshot();
	const ambiguousItems = initialSnapshot.items.filter(
		(item) => item.status === "dispatch_failed" && item.lastError?.ambiguous,
	);
	const acknowledgedDispatchedItems = initialSnapshot.items.filter(
		(item) => item.status === "dispatched" && item.sessionId,
	);
	for (const item of ambiguousItems) {
		const reconciliation = launcher.reconcileAfterRestart({
			cwd: store.cwd,
			correlationId: item.correlationId,
			message: store.readItemMessage(item.id),
		}, sessionOccupiesSlot);
		if (reconciliation.status === "accepted") {
			await store.markDispatched(item.id, reconciliation.sessionId, reconciliation.acceptedAt);
			result.accepted++;
		} else if (reconciliation.status === "retryable") {
			await store.retryDispatch(item.id);
			result.retryable++;
		} else {
			result.ambiguous++;
		}
	}
	for (const item of acknowledgedDispatchedItems) {
		const reconciliation = launcher.reconcileAfterRestart({
			cwd: store.cwd,
			correlationId: item.correlationId,
			message: store.readItemMessage(item.id),
		}, sessionOccupiesSlot);
		if (reconciliation.status === "retryable" && reconciliation.sessionId === item.sessionId) {
			await store.reopenDispatchedAfterRestart(item.id, item.sessionId!);
			result.retryable++;
		}
	}
	// 前两步可能清掉最后一个 ambiguous；复用 QueueStore 的状态归一逻辑，
	// 把 needs_attention 降为 paused/dispatched，但绝不自动开始派发。
	await store.recoverAfterRestart();
	return result;
}
