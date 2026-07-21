import { AsyncLocalStorage } from "node:async_hooks";
import {
	classifyRetryError,
	computeRetryDelay,
	MAX_AGENT_RETRIES,
	type RetryControllerOptions,
	type RetryErrorClassification,
} from "./retry-policy.ts";

export type SupervisorStartResult =
	| { ok: true; retries: number }
	| { ok: false; retries: number; reason: "cancelled" | "exhausted" | "not_retryable" | "unsafe_to_retry"; error: RetryErrorClassification };

export interface SupervisorStartRetryOptions extends RetryControllerOptions {
	signal?: AbortSignal;
	/** 单次初始化最长等待；超时视为瞬时故障并占用同一 20 次预算。 */
	attemptTimeoutMs?: number;
	/** 超时取消后，给底层初始化收口的短缓冲期。不收口就禁止叠加新初始化。 */
	abortSettleTimeoutMs?: number;
	onWait?: (delayMs: number, retry: number, error: RetryErrorClassification) => void;
}

export type SupervisorStartAttempt = (signal: AbortSignal) => Promise<void>;

// server/loop 的旧调用形式是 `() => supervisor.start()`，不会转发参数。
// AsyncLocalStorage 让 Supervisor.start() 仍能拿到当前尝试的取消信号，且不会在并发任务间串线。
const supervisorStartSignal = new AsyncLocalStorage<AbortSignal>();

export function currentSupervisorStartSignal(): AbortSignal | undefined {
	return supervisorStartSignal.getStore();
}

function wait(delayMs: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
			timer = undefined;
			signal?.removeEventListener("abort", abort);
			resolve(true);
		}, Math.max(0, delayMs));
		const abort = () => {
			if (timer) clearTimeout(timer);
			timer = undefined;
			signal?.removeEventListener("abort", abort);
			resolve(false);
		};
		signal?.addEventListener("abort", abort, { once: true });
	});
}

type AttemptResult =
	| { kind: "ok" }
	| { kind: "error"; error: unknown; retrySafe: boolean }
	| { kind: "cancelled" };

function runAttempt(
	start: SupervisorStartAttempt,
	signal: AbortSignal | undefined,
	timeoutMs: number,
	abortSettleTimeoutMs: number,
): Promise<AttemptResult> {
	if (signal?.aborted) return Promise.resolve({ kind: "cancelled" });
	return new Promise((resolve) => {
		let settled = false;
		let timedOut = false;
		let timeoutError: Error | undefined;
		let abortSettleTimer: ReturnType<typeof setTimeout> | undefined;
		const attemptController = new AbortController();
		const finish = (result: AttemptResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (abortSettleTimer) clearTimeout(abortSettleTimer);
			signal?.removeEventListener("abort", abort);
			resolve(result);
		};
		const abort = () => {
			attemptController.abort(signal?.reason);
			finish({ kind: "cancelled" });
		};
		const timer = setTimeout(() => {
			timedOut = true;
			timeoutError = Object.assign(new Error(`Supervisor initialization timed out after ${timeoutMs}ms`), { code: "ETIMEDOUT" });
			attemptController.abort(timeoutError);
			// 只有底层对取消作出响应，才能安全开下一次。否则 MAX_AGENT_RETRIES + 1 个永不返回的
			// createAgentSession 会在后台并存，断线后还可能迟到发布旧 session。
			abortSettleTimer = setTimeout(
				() => finish({ kind: "error", error: timeoutError!, retrySafe: false }),
				Math.max(0, abortSettleTimeoutMs),
			);
		}, Math.max(1, timeoutMs));
		signal?.addEventListener("abort", abort, { once: true });
		const task = supervisorStartSignal.run(
			attemptController.signal,
			() => Promise.resolve().then(() => start(attemptController.signal)),
		);
		task.then(
			() => timedOut
				? finish({ kind: "error", error: timeoutError!, retrySafe: true })
				: finish({ kind: "ok" }),
			(error) => timedOut
				? finish({ kind: "error", error: timeoutError!, retrySafe: true })
				: finish({ kind: "error", error, retrySafe: true }),
		);
	});
}

/** 初始化不是模型 turn，Pi 的自动重试覆盖不到；在这里单独执行“首次 + 20 次”。 */
export async function startSupervisorWithRetry(
	start: SupervisorStartAttempt,
	options: SupervisorStartRetryOptions = {},
): Promise<SupervisorStartResult> {
	const maxRetries = Number.isFinite(options.maxRetries) && options.maxRetries! >= 0
		? Math.floor(options.maxRetries!)
		: MAX_AGENT_RETRIES;
	const attemptTimeoutMs = Number.isFinite(options.attemptTimeoutMs) && options.attemptTimeoutMs! > 0
		? Math.floor(options.attemptTimeoutMs!)
		: 30_000;
	const abortSettleTimeoutMs = Number.isFinite(options.abortSettleTimeoutMs) && options.abortSettleTimeoutMs! >= 0
		? Math.floor(options.abortSettleTimeoutMs!)
		: 100;
	let retries = 0;
	while (true) {
		if (options.signal?.aborted) {
			return { ok: false, retries, reason: "cancelled", error: classifyRetryError("用户取消监督初始化") };
		}
		const attempt = await runAttempt(start, options.signal, attemptTimeoutMs, abortSettleTimeoutMs);
		if (attempt.kind === "cancelled") {
			return { ok: false, retries, reason: "cancelled", error: classifyRetryError("用户取消监督初始化") };
		}
		if (attempt.kind === "ok") return { ok: true, retries };
		const error = classifyRetryError(attempt.error);
		if (!error.retryable) return { ok: false, retries, reason: "not_retryable", error };
		// 底层无视 AbortSignal 时不再启动新尝试；这是单航班的安全门，不是放弃重试。
		if (!attempt.retrySafe) return { ok: false, retries, reason: "unsafe_to_retry", error };
		if (retries >= maxRetries) return { ok: false, retries, reason: "exhausted", error };
		retries++;
		const delayMs = computeRetryDelay(error, retries, options);
		options.onWait?.(delayMs, retries, error);
		if (!(await wait(delayMs, options.signal))) {
			return { ok: false, retries, reason: "cancelled", error: classifyRetryError("用户取消监督初始化") };
		}
	}
}
