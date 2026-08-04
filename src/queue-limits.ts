export const QUEUE_DISPATCH_CONCURRENCY_MIN = 1;
export const QUEUE_DISPATCH_CONCURRENCY_MAX = 10;

export function assertQueueDispatchConcurrency(value: number): number {
	if (!Number.isInteger(value)
		|| value < QUEUE_DISPATCH_CONCURRENCY_MIN
		|| value > QUEUE_DISPATCH_CONCURRENCY_MAX) {
		throw new Error(`同时创建会话数必须是 ${QUEUE_DISPATCH_CONCURRENCY_MIN}-${QUEUE_DISPATCH_CONCURRENCY_MAX} 的整数`);
	}
	return value;
}
