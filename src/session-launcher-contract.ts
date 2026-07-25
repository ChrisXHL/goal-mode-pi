export interface SessionLaunchRequest {
	cwd: string;
	message: string;
	correlationId: string;
}

export interface SessionLaunchReceipt {
	sessionId: string;
	acceptedAt: string;
}

export type SessionLaunchReconciliation =
	| { status: "accepted"; sessionId: string; acceptedAt: string }
	| { status: "retryable"; reason: string; sessionId?: string }
	| { status: "ambiguous"; reason: string };

/** QueueCoordinator 唯一认识的会话插件合同。 */
export interface SessionLauncher {
	launch(request: SessionLaunchRequest): Promise<SessionLaunchReceipt>;
}

/** 重启恢复额外需要的证据核对合同；普通派发过程仍只依赖 SessionLauncher。 */
export interface SessionLaunchReconciler extends SessionLauncher {
	reconcileAfterRestart(
		request: SessionLaunchRequest,
		sessionOccupiesSlot: (sessionId: string) => boolean | undefined,
	): SessionLaunchReconciliation;
}
