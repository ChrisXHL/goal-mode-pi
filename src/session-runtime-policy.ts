const QUEUE_RUN_TOKEN = /^queue-run-[a-f0-9]{48}$/;
const QUEUE_SESSION_ID = /^queue-[a-f0-9]{48}$/;

/**
 * Queue 只负责创建普通会话；不过由 Queue 启动的那一代 runtime 在监督形成终态后
 * 已没有继续驻留的工作。及时收口可避免完成或明确暂停的会话长期占用 Pi/PTY/回放缓冲。
 *
 * 用户从历史手动重开同一 session 时会使用新的普通 runToken，因此仍可继续对话，
 * 不会被这条自动收口策略影响。
 */
export function shouldAutoStopSettledQueueRuntime(
	runToken: string,
	sessionId: string,
	objectiveStatus: "reached" | "halted",
): boolean {
	return (objectiveStatus === "reached" || objectiveStatus === "halted")
		&& QUEUE_RUN_TOKEN.test(runToken)
		&& QUEUE_SESSION_ID.test(sessionId);
}
