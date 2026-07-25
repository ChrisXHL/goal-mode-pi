export const QUEUE_SCHEMA_VERSION = 2;

/** 队列只描述“是否已把消息派发给普通会话”，不镜像会话运行状态。 */
export type QueueState =
	| "ready"
	| "dispatching"
	| "paused"
	| "needs_attention"
	| "cancelling"
	| "cancelled"
	| "dispatched";

export type QueueItemStatus =
	| "pending"
	| "dispatching"
	| "dispatched"
	| "dispatch_failed"
	| "cancelled";

export interface QueueDispatchError {
	message: string;
	occurredAt: string;
	/** true 表示会话可能已经收到消息；自动重发会有重复风险。 */
	ambiguous?: boolean;
}

export interface QueueItem {
	id: string;
	sourceKey: string;
	messageRef: string;
	messageDigest: string;
	/** 跨重试保持稳定，由普通会话模块负责幂等。 */
	correlationId: string;
	status: QueueItemStatus;
	dispatchAttempts: number;
	dispatchStartedAt?: string;
	sessionId?: string;
	acceptedAt?: string;
	lastError?: QueueDispatchError;
	version: number;
}

export interface QueueSnapshot {
	schemaVersion: typeof QUEUE_SCHEMA_VERSION;
	id: string;
	cwd: string;
	title: string;
	state: QueueState;
	dispatchConcurrency: number;
	items: QueueItem[];
	seq: number;
	createdAt: string;
	updatedAt: string;
	pausedReason?: string;
}

export interface QueueStats {
	total: number;
	pending: number;
	dispatching: number;
	dispatched: number;
	dispatchFailed: number;
	cancelled: number;
	/** 只计算已成功交给普通会话的比例；取消和失败不冒充完成。 */
	progress: number;
}

export interface QueueItemInput {
	id?: string;
	sourceKey: string;
	/** 已经准备好的完整首条消息；队列不解释模板或业务合同。 */
	message: string;
}

export interface QueueCreateOptions {
	queueId?: string;
	title?: string;
	dispatchConcurrency?: number;
}

export type QueueMutablePatch = Partial<Pick<QueueSnapshot, "title" | "state" | "pausedReason" | "dispatchConcurrency">>;
export type QueueItemPatch = Partial<Omit<QueueItem, "id" | "sourceKey" | "messageRef" | "messageDigest" | "correlationId" | "version">>;

export type QueueEvent =
	| { seq: number; at: string; type: "queue-created"; snapshot: Omit<QueueSnapshot, "seq" | "updatedAt"> }
	| { seq: number; at: string; type: "queue-patched"; patch: QueueMutablePatch; cleared?: Array<"pausedReason"> }
	| {
		seq: number;
		at: string;
		type: "pending-messages-replaced";
		replacements: Array<{
			itemId: string;
			expectedVersion: number;
			messageRef: string;
			messageDigest: string;
		}>;
	}
	| {
		seq: number;
		at: string;
		type: "dispatch-failed";
		itemId: string;
		expectedVersion: number;
		error: QueueDispatchError;
		/** 不确定派发必须和 Item 失败在同一条 WAL 事件里停止整条队列。 */
		blockQueue?: { state: "needs_attention"; pausedReason: string };
	}
	| {
		seq: number;
		at: string;
		type: "item-patched";
		itemId: string;
		expectedVersion: number;
		patch: QueueItemPatch;
		cleared?: Array<"dispatchStartedAt" | "sessionId" | "acceptedAt" | "lastError">;
	};

export type QueueWireEvent =
	| { kind: "queue-snapshot"; cwd: string; queueId: string; snapshot: QueueSnapshot; stats: QueueStats }
	| { kind: "queue-item"; cwd: string; queueId: string; itemId: string; status: QueueItemStatus }
	| { kind: "queue-needs-attention"; cwd: string; queueId: string; itemId: string; reason: string }
	| { kind: "queue-deleted"; cwd: string; queueId: string };
