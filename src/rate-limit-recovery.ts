import {
	classifyRetryError,
	MAX_AGENT_RETRIES,
	RetryController,
	type RetryErrorCategory,
	type RetryErrorClassification,
	type RetryGiveUp,
} from "./retry-policy.ts";

export interface RateLimitRecoveryCallbacks {
	/** 前三个参数保持旧接口；第四个参数让新 UI 能展示普通网络错误。 */
	onWait: (delayMs: number, attempt: number, requestId?: string, error?: RetryErrorClassification) => void;
	onRetry: (attempt: number, error?: RetryErrorClassification) => void | Promise<void>;
	onGiveUp?: (attempts: number, error: RetryErrorClassification, reason: RetryGiveUp["reason"]) => void;
}

export interface RateLimitRecoveryOptions {
	/** 首次请求不计入预算；默认再恢复 20 次。 */
	maxRetries?: number;
	/** 兼容旧配置：429 的长退避。 */
	baseDelayMs?: number;
	maxDelayMs?: number;
	/** 5xx、网络、TLS、socket 的短退避。 */
	transientBaseDelayMs?: number;
	transientMaxDelayMs?: number;
}

const configuredNumber = (value: number | undefined, envName: string, fallback: number): number => {
	const candidate = value ?? Number(process.env[envName] ?? fallback);
	return Number.isFinite(candidate) && candidate > 0 ? Math.floor(candidate) : fallback;
};

const FINAL_FAILURE_LINE =
	/^(?:error:\s*)?(?:retry failed after\b|auto[- ]?retry\b.{0,80}\b(?:failed|cancelled)|retry cancelled\b|auto[- ]?compaction failed\b|summarization failed\b)/i;

const stripTerminalControl = (data: string): string =>
	data
		.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, "")
		.replace(/\r/g, "\n");

/**
 * 只认 Pi 自己输出的最终失败行，并只带上紧邻的根因上下文。
 *
 * 不能在整块 PTY 历史上搜索“重试失败/压缩失败”：执行端可能只是在自然语言里
 * 汇报“未重试失败请求”，或者展示旧日志；把这种正文交给 unknown 分类会错误
 * 触发 onGiveUp，进而把仍可继续的会话标成失败。
 */
const terminalFailureContext = (tail: string): string | undefined => {
	const lines = tail.split("\n");
	let failureLine = -1;
	for (let index = lines.length - 1; index >= 0; index--) {
		if (FINAL_FAILURE_LINE.test(lines[index].trim())) {
			failureLine = index;
			break;
		}
	}
	if (failureLine < 0) return undefined;
	return lines
		.slice(Math.max(0, failureLine - 6), Math.min(lines.length, failureLine + 2))
		.join("\n")
		.trim();
};

/**
 * 原生 Pi 先完成自己的同轮短重试；只有终端明确报告最终失败后，本层才恢复。
 * 外层同时覆盖 429、5xx、network/TLS/socket，并统一限制为最多 20 次。
 */
export class RateLimitRecovery {
	private tail = "";
	private readonly controller: RetryController;

	constructor(callbacks: RateLimitRecoveryCallbacks, options: RateLimitRecoveryOptions = {}) {
		const rateLimitBaseDelayMs = configuredNumber(options.baseDelayMs, "GOAL_MODE_RATE_LIMIT_BASE_MS", 30_000);
		const rateLimitMaxDelayMs = Math.max(
			rateLimitBaseDelayMs,
			configuredNumber(options.maxDelayMs, "GOAL_MODE_RATE_LIMIT_MAX_MS", 600_000),
		);
		const transientBaseDelayMs = configuredNumber(
			options.transientBaseDelayMs,
			"GOAL_MODE_TRANSIENT_RETRY_BASE_MS",
			2_000,
		);
		const transientMaxDelayMs = Math.max(
			transientBaseDelayMs,
			configuredNumber(options.transientMaxDelayMs, "GOAL_MODE_TRANSIENT_RETRY_MAX_MS", 30_000),
		);

		this.controller = new RetryController(
			{
				onWait: ({ delayMs, attempt, error }) => callbacks.onWait(delayMs, attempt, error.requestId, error),
				onRetry: ({ attempt, error }) => callbacks.onRetry(attempt, error),
				onGiveUp: ({ attempts, error, reason }) => callbacks.onGiveUp?.(attempts, error, reason),
			},
			{
				maxRetries: options.maxRetries ?? MAX_AGENT_RETRIES,
				rateLimitBaseDelayMs,
				rateLimitMaxDelayMs,
				transientBaseDelayMs,
				transientMaxDelayMs,
			},
		);
	}

	get attempts(): number {
		return this.controller.attempts;
	}

	get waiting(): boolean {
		return this.controller.waiting;
	}

	/**
	 * PTY 路径只能看到终端文本。不能在 Pi 原生重试中途抢跑，必须等待最终失败标记。
	 */
	observeTerminal(data: string): boolean {
		if (this.controller.cancelled) return false;
		this.tail = `${this.tail}${stripTerminalControl(data)}`.slice(-12_000);
		const failure = terminalFailureContext(this.tail);
		if (!failure) return false;
		this.tail = "";
		const classified = classifyRetryError(failure);
		// PTY 文本不是结构化错误源。这里只恢复能被明确证明为限流或瞬时网络
		// 中断的最终失败；validation/unknown 等普通工具输出交给执行端和监督端处理。
		if (!classified.retryable) return false;
		return this.controller.schedule(classified);
	}

	/** RPC/进程层已有结构化错误时无需伪造终端文本。 */
	observeError(error: unknown): boolean {
		return this.controller.schedule(error);
	}

	/** 真用户开始新输入或一轮成功后，旧错误预算与退避代际作废。 */
	reset(): void {
		this.tail = "";
		this.controller.reset();
	}

	/** 用户 Esc、关闭连接或停止 Loop 后，迟到错误不能再唤醒执行端。 */
	cancel(): void {
		this.tail = "";
		this.controller.cancel();
	}
}

/**
 * 前缀沿用“系统限流恢复”，确保 task-contract 把它识别为控制消息而非用户新要求。
 * 正文已扩展为所有可恢复的网络/服务中断。
 */
export const EXECUTOR_RECOVERY_PROMPT =
	"【系统限流恢复】检测到可恢复的网络或服务中断。请继续上一条尚未完成的用户任务；不要改变主目标。先核对当前文件、任务账本和外部写入状态，避免重复已完成动作，再从中断点恢复。";

/** 旧调用方兼容导出。 */
export const RATE_LIMIT_RESUME_PROMPT = EXECUTOR_RECOVERY_PROMPT;

/** 新调用方可用这个轻量类型生成不同文案。 */
export type RecoveryErrorCategory = RetryErrorCategory;
