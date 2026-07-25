export const UNCONFIRMED_STOP_MARKER = "停止尚未确认";

export const UNCONFIRMED_STOP_BARRIER_NOTE =
	`${UNCONFIRMED_STOP_MARKER}：先前会话仍有执行生命周期未收口；为避免并行写入，该会话继续封锁`;

export function hasUnconfirmedStopBarrier(notes: readonly string[] | undefined): boolean {
	return notes?.some((note) => note.includes(UNCONFIRMED_STOP_MARKER)) === true;
}

/** 状态文案可以更新，但跨进程的安全屏障必须一直随历史记录落盘。 */
export function sessionStatusNotes(note: string, preserveUnconfirmedStop: boolean): string[] {
	const notes = note ? [note] : [];
	if (preserveUnconfirmedStop && !hasUnconfirmedStopBarrier(notes)) notes.push(UNCONFIRMED_STOP_BARRIER_NOTE);
	return notes;
}

export type PersistedSessionStatus = "done" | "blocked" | "open" | "running";

export interface QueueSessionSlotEvidence {
	terminationBarrier?: boolean;
	persistedStatus?: PersistedSessionStatus;
	persistedNotes?: readonly string[];
	/** undefined 表示没有 active runtime；active runtime 自己只返回明确的 true/false。 */
	activeOccupies?: boolean;
	initializing?: boolean;
	interruptedInFlight?: boolean;
}

/**
 * 队列并发只约束当前仍可能执行的 runtime，不约束“任务语义上还没完成”的历史。
 * 真正的停止不确定性由独立硬屏障保存；普通的“上次没跑完”只表示以后可以续聊。
 */
export function resolveQueueSessionSlot(evidence: QueueSessionSlotEvidence): boolean | undefined {
	if (evidence.terminationBarrier || hasUnconfirmedStopBarrier(evidence.persistedNotes)) return true;
	if (evidence.initializing || evidence.interruptedInFlight) return true;
	if (evidence.activeOccupies !== undefined) return evidence.activeOccupies;
	if (evidence.persistedStatus === "running") return true;
	if (evidence.persistedStatus) return false;
	return undefined;
}
