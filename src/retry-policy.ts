import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";

/** 首次请求之外，执行端和监督端统一允许的额外恢复次数。 */
export const MAX_AGENT_RETRIES = 20;
/** @deprecated 新代码使用 MAX_AGENT_RETRIES；保留别名方便独立复用。 */
export const DEFAULT_MAX_RETRIES = MAX_AGENT_RETRIES;

const AGENT_RETRY_SETTINGS_RELOAD_PATCHED = Symbol("goal-mode-agent-retry-settings-reload-patched");

type PersistentRetrySettingsManager = SettingsManager & {
	[AGENT_RETRY_SETTINGS_RELOAD_PATCHED]?: true;
};

/**
 * 跨进程/连接保留的单轮失败计数。首次失败 + 20 次重试均失败时，
 * 第 21 条 error 使预算耗尽。
 */
export class RetryFailureBudget {
	private failureCount: number;
	readonly maxRetries: number;
	constructor(failures = 0, maxRetries = MAX_AGENT_RETRIES) {
		this.failureCount = Math.max(0, Math.floor(failures));
		this.maxRetries = Math.max(0, Math.floor(maxRetries));
	}
	get failures(): number {
		return this.failureCount;
	}
	noteFailure(): boolean {
		this.failureCount++;
		return this.failureCount > this.maxRetries;
	}
	reset(): void {
		this.failureCount = 0;
	}
}

export type RetryErrorCategory =
	| "rate_limit"
	| "transient"
	| "cancelled"
	| "auth"
	| "quota"
	| "configuration"
	| "validation"
	| "unknown";

export interface RetryErrorClassification {
	category: RetryErrorCategory;
	retryable: boolean;
	message: string;
	requestId?: string;
	retryAfterMs?: number;
}

export interface RetryAttempt {
	attempt: number;
	maxRetries: number;
	delayMs: number;
	error: RetryErrorClassification;
}

export interface RetryGiveUp {
	attempts: number;
	maxRetries: number;
	reason: "exhausted" | "not_retryable";
	error: RetryErrorClassification;
}

export interface RetryControllerCallbacks {
	onWait?: (attempt: RetryAttempt) => void;
	onRetry: (attempt: RetryAttempt) => void | Promise<void>;
	onGiveUp?: (result: RetryGiveUp) => void;
}

export interface RetryControllerOptions {
	/** 首次执行不计入预算；失败后最多再执行多少次。 */
	maxRetries?: number;
	transientBaseDelayMs?: number;
	transientMaxDelayMs?: number;
	rateLimitBaseDelayMs?: number;
	rateLimitMaxDelayMs?: number;
}

export interface RetryDelayOptions extends RetryControllerOptions {
	retryAfterMs?: number;
}

export interface AgentRetryBackoffOptions extends RetryControllerOptions {
	/** 仅向下抖动，避免多个执行/监督会话在同一秒回冲；默认 20%。 */
	jitterRatio?: number;
	random?: () => number;
}

/**
 * 给 Supervisor/Reviewer 创建同一份 Pi 设置覆盖，不写回用户的 settings.json。
 * ResourceLoader 与 createAgentSession 必须共用返回的实例。
 */
export function createAgentRetrySettingsManager(
	cwd: string,
	options: { agentDir?: string; maxRetries?: number; baseDelayMs?: number } = {},
): SettingsManager {
	const settingsManager = SettingsManager.create(cwd, options.agentDir ?? getAgentDir()) as PersistentRetrySettingsManager;
	const maxRetries = asNonNegativeInt(options.maxRetries, MAX_AGENT_RETRIES);
	const baseDelayMs = asPositiveInt(options.baseDelayMs, 2_000);
	const applyRetryOverrides = () => {
		// 每次都先读取刚从磁盘加载的 provider 超时设置，只接管重试次数，
		// 避免覆盖用户对超时/最大等待时间的选择。
		const providerRetry = settingsManager.getProviderRetrySettings();
		settingsManager.applyOverrides({
			retry: {
				enabled: true,
				maxRetries,
				baseDelayMs,
				// AgentSession 外层统一管理 20 次预算；禁用 provider 内层重试，
				// 防止一次外层尝试被 SDK 悄悄放大为多次请求。
				provider: {
					...(providerRetry.timeoutMs == null ? {} : { timeoutMs: providerRetry.timeoutMs }),
					maxRetries: 0,
					maxRetryDelayMs: providerRetry.maxRetryDelayMs,
				},
			},
		});
	};

	// Pi 的 ResourceLoader.reload()/AgentSession.reload() 都会重新读取 settings.json，
	// 从而清除 applyOverrides()。把运行期覆盖绑定到 reload 生命周期，才能保证
	// 全局 retry.enabled=false 时监督端和 Reviewer 仍然执行约定的 20 次恢复。
	if (!settingsManager[AGENT_RETRY_SETTINGS_RELOAD_PATCHED]) {
		const reloadFromDisk = settingsManager.reload.bind(settingsManager);
		settingsManager.reload = async () => {
			await reloadFromDisk();
			applyRetryOverrides();
		};
		settingsManager[AGENT_RETRY_SETTINGS_RELOAD_PATCHED] = true;
	}
	applyRetryOverrides();
	return settingsManager;
}

const AGENT_CLASSIFIER_INSTALLED = Symbol("goal-mode-agent-retry-classifier");
const AGENT_RETRY_BACKOFF_INSTALLED = Symbol("goal-mode-agent-retry-backoff");
const COMPACTION_RETRY_INSTALLED = Symbol("goal-mode-compaction-retry-installed");
const COMPACTION_RETRY_STATE = Symbol("goal-mode-compaction-retry-state");

type SummaryResult = {
	stopReason?: string;
	errorMessage?: string;
	[key: string]: unknown;
};

type SummaryStream = {
	result(): Promise<SummaryResult>;
	[Symbol.asyncIterator]?: () => AsyncIterator<unknown>;
	[key: PropertyKey]: unknown;
};

type SummaryStreamFn = (...args: unknown[]) => SummaryStream | Promise<SummaryStream>;

type CompactionRetrySession = {
	agent?: { streamFn?: SummaryStreamFn };
	compact?: (...args: unknown[]) => Promise<unknown>;
	_runAutoCompaction?: (...args: unknown[]) => Promise<unknown>;
	navigateTree?: (...args: unknown[]) => Promise<unknown>;
	[COMPACTION_RETRY_INSTALLED]?: boolean;
	[COMPACTION_RETRY_STATE]?: {
		depth: number;
		original: SummaryStreamFn;
		retrying: SummaryStreamFn;
	};
};

export interface CompactionRetryOptions extends RetryControllerOptions {
	maxRetries?: number;
}

function abortError(): Error {
	const error = new Error("Compaction retry cancelled");
	error.name = "AbortError";
	return error;
}

function abortedSummaryResult(): SummaryResult {
	return { stopReason: "aborted", errorMessage: "Compaction retry cancelled", content: [] };
}

function abortedSummaryStream(): SummaryStream {
	const result = abortedSummaryResult();
	return {
		result: async () => result,
		async *[Symbol.asyncIterator]() {
			// 压缩调用只消费 result() ；保留完整 StreamFn 形状，避免并发调用拿到不可迭代对象。
		},
	};
}

/**
 * 以真实的 provider stream 为代理目标，保留它的异步迭代、实例属性和其他方法；
 * 仅替换 result() 以便在摘要请求失败后换一条新 stream 重试。
 */
function proxySummaryStream(stream: SummaryStream, result: () => Promise<SummaryResult>): SummaryStream {
	const boundMethods = new Map<PropertyKey, { original: Function; bound: Function }>();
	return new Proxy(stream, {
		get(target, property) {
			if (property === "result") return result;
			const value = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			const cached = boundMethods.get(property);
			if (cached?.original === value) return cached.bound;
			const bound = value.bind(target);
			boundMethods.set(property, { original: value, bound });
			return bound;
		},
	});
}

function waitForCompactionRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(abortError());
	return new Promise((resolve, reject) => {
		let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
			timer = undefined;
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, Math.max(0, delayMs));
		const onAbort = () => {
			if (timer) clearTimeout(timer);
			timer = undefined;
			signal?.removeEventListener("abort", onAbort);
			reject(abortError());
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * 给 compact/generateBranchSummary 的直接模型请求加独立预算。
 *
 * Pi 的压缩调用绕过普通 AgentSession 自动重试；这里仅包住压缩期间的 streamFn，
 * 每个摘要请求首次失败后最多再发 20 次。普通 prompt 仍只走 Pi 自己的一层重试，
 * provider 内层则由 createAgentRetrySettingsManager 固定为 0，因而不会乘法放大。
 */
export function createCompactionRetryStreamFn(
	original: SummaryStreamFn,
	options: CompactionRetryOptions = {},
): SummaryStreamFn {
	const maxRetries = asNonNegativeInt(options.maxRetries, MAX_AGENT_RETRIES);
	return async (...args: unknown[]) => {
		const requestOptions = args[2] as { signal?: AbortSignal } | undefined;
		const signal = requestOptions?.signal;
		let retries = 0;

		const openStream = async (): Promise<SummaryStream> => {
			while (true) {
				if (signal?.aborted) throw abortError();
				try {
					return await original(...args);
				} catch (error) {
					const classified = classifyRetryError(error);
					if (!classified.retryable || retries >= maxRetries) throw error;
					retries++;
					await waitForCompactionRetry(computeRetryDelay(classified, retries, options), signal);
				}
			}
		};

		let firstStream: SummaryStream;
		try {
			firstStream = await openStream();
		} catch (error) {
			if ((error as Error)?.name === "AbortError") return abortedSummaryStream();
			throw error;
		}

		let resultPromise: Promise<SummaryResult> | undefined;
		const run = async (): Promise<SummaryResult> => {
			let stream = firstStream;
			while (true) {
				if (signal?.aborted) return abortedSummaryResult();
				try {
					const result = await stream.result();
					if (result.stopReason !== "error") return result;
					const classified = classifyRetryError(result.errorMessage || "Summarization failed");
					if (!classified.retryable || retries >= maxRetries) return result;
					retries++;
					try {
						await waitForCompactionRetry(computeRetryDelay(classified, retries, options), signal);
					} catch (error) {
						if ((error as Error)?.name === "AbortError") return abortedSummaryResult();
						throw error;
					}
				} catch (error) {
					const classified = classifyRetryError(error);
					if (!classified.retryable || retries >= maxRetries) throw error;
					retries++;
					try {
						await waitForCompactionRetry(computeRetryDelay(classified, retries, options), signal);
					} catch (waitError) {
						if ((waitError as Error)?.name === "AbortError") return abortedSummaryResult();
						throw waitError;
					}
				}
				try {
					stream = await openStream();
				} catch (error) {
					if ((error as Error)?.name === "AbortError") return abortedSummaryResult();
					throw error;
				}
			}
		};
		return proxySummaryStream(firstStream, () => (resultPromise ??= run()));
	};
}

function runWithCompactionRetry<T>(session: CompactionRetrySession, operation: () => Promise<T>, options: CompactionRetryOptions): Promise<T> {
	const agent = session.agent;
	if (!agent?.streamFn) return operation();
	let state = session[COMPACTION_RETRY_STATE];
	if (!state) {
		const original = agent.streamFn;
		state = { depth: 0, original, retrying: createCompactionRetryStreamFn(original, options) };
		session[COMPACTION_RETRY_STATE] = state;
	}
	if (state.depth === 0) agent.streamFn = state.retrying;
	state.depth++;
	return Promise.resolve().then(operation).finally(() => {
		state!.depth--;
		if (state!.depth === 0) {
			if (agent.streamFn === state!.retrying) agent.streamFn = state!.original;
			delete session[COMPACTION_RETRY_STATE];
		}
	});
}

/**
 * 只改当前 in-process Supervisor/QueueReviewer session 的压缩相关入口。
 * compact 覆盖手动与 extension 压缩，_runAutoCompaction 覆盖自动压缩，
 * navigateTree 覆盖分支摘要；同一调用栈只安装一层 stream 包装。
 */
export function installCompactionRetry<T extends object>(session: T, options: CompactionRetryOptions = {}): T {
	const target = session as T & CompactionRetrySession;
	if (target[COMPACTION_RETRY_INSTALLED]) return session;
	for (const methodName of ["compact", "_runAutoCompaction", "navigateTree"] as const) {
		const original = target[methodName];
		if (typeof original !== "function") continue;
		target[methodName] = function goalModeCompactionRetry(this: CompactionRetrySession, ...args: unknown[]) {
			return runWithCompactionRetry(this, () => original.apply(this, args), options);
		};
	}
	Object.defineProperty(target, COMPACTION_RETRY_INSTALLED, { value: true });
	return session;
}

/**
 * Pi 0.80.2 的原生判断未覆盖部分常见网络原始错误（如 ECONNRESET/EAI_AGAIN/TLS）。
 * 保留原生判断，再用项目统一分类器补齐；只改当前 Supervisor/Reviewer session。
 */
export function installAgentRetryClassifier<T extends object>(session: T): T {
	const target = session as T & {
		[AGENT_CLASSIFIER_INSTALLED]?: boolean;
		_isRetryableError?: (message: { stopReason?: string; errorMessage?: string }) => boolean;
	};
	if (target[AGENT_CLASSIFIER_INSTALLED] || typeof target._isRetryableError !== "function") return session;
	const nativeClassifier = target._isRetryableError.bind(session);
	target._isRetryableError = (message) => {
		if (message.stopReason !== "error") return nativeClassifier(message);
		const classified = classifyRetryError(message.errorMessage || "");
		// 项目分类已识别时它是唯一真相，尤其取消/鉴权/配置错误不能被 Pi 宽正则复活。
		if (classified.category !== "unknown") return classified.retryable;
		return nativeClassifier(message);
	};
	Object.defineProperty(target, AGENT_CLASSIFIER_INSTALLED, { value: true });
	return session;
}

type AgentRetryBackoffSession = {
	[AGENT_RETRY_BACKOFF_INSTALLED]?: boolean;
	_prepareRetry?: (message: { errorMessage?: string }) => Promise<boolean>;
	settingsManager?: {
		getRetrySettings(): { enabled: boolean; maxRetries: number; baseDelayMs: number };
	};
	_retryAttempt?: number;
	_retryAbortController?: AbortController;
	_emit?: (event: Record<string, unknown>) => void;
	agent?: { state?: { messages?: Array<{ role?: string }> } };
};

function jitterAgentRetryDelay(
	error: RetryErrorClassification,
	delayMs: number,
	options: AgentRetryBackoffOptions,
): number {
	const ratio = Math.max(0, Math.min(0.5, options.jitterRatio ?? 0.2));
	const sample = Math.max(0, Math.min(1, (options.random ?? Math.random)()));
	const jittered = Math.max(1, Math.floor(delayMs * (1 - ratio + sample * ratio)));
	// 服务明确给出 Retry-After 时不能因为抖动提前；超出本地上限的值已由 computeRetryDelay 截断。
	const retryAfterFloor = error.category === "rate_limit"
		? Math.min(delayMs, error.retryAfterMs ?? 0)
		: 0;
	return Math.max(retryAfterFloor, jittered);
}

/**
 * Pi 0.80.2 的 AgentSession 退避没有上限；20 次时最后一次会等待约 12 天。
 * 保留它的 continue/消息状态机，只把等待改为统一的封顶退避：普通网络最长
 * 30 秒，限流遵循 Retry-After 且最长 10 分钟，二者都可被 abortRetry() 立即取消。
 */
export function installAgentRetryBackoff<T extends object>(
	session: T,
	options: AgentRetryBackoffOptions = {},
): T {
	const target = session as T & AgentRetryBackoffSession;
	if (target[AGENT_RETRY_BACKOFF_INSTALLED] || typeof target._prepareRetry !== "function") return session;
	const nativePrepareRetry = target._prepareRetry;
	target._prepareRetry = async function goalModePrepareRetry(
		this: AgentRetryBackoffSession,
		message: { errorMessage?: string },
	): Promise<boolean> {
		if (
			typeof this.settingsManager?.getRetrySettings !== "function" ||
			typeof this._emit !== "function" ||
			!this.agent?.state ||
			!Array.isArray(this.agent.state.messages)
		) {
			return nativePrepareRetry.call(this, message);
		}
		const settings = this.settingsManager.getRetrySettings();
		if (!settings.enabled) return false;
		const attempt = Math.max(0, Math.floor(this._retryAttempt ?? 0)) + 1;
		if (attempt > settings.maxRetries) return false;
		this._retryAttempt = attempt;
		const classified = classifyRetryError(message.errorMessage || "Unknown error");
		const computedDelayMs = computeRetryDelay(classified, attempt, {
			...options,
			transientBaseDelayMs: options.transientBaseDelayMs ?? settings.baseDelayMs,
		});
		const delayMs = jitterAgentRetryDelay(classified, computedDelayMs, options);
		this._emit({
			type: "auto_retry_start",
			attempt,
			maxAttempts: settings.maxRetries,
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
		});
		const messages = this.agent.state.messages;
		if (messages.at(-1)?.role === "assistant") this.agent.state.messages = messages.slice(0, -1);

		const controller = new AbortController();
		this._retryAbortController = controller;
		try {
			await waitForCompactionRetry(delayMs, controller.signal);
		} catch {
			const cancelledAttempt = this._retryAttempt ?? attempt;
			this._retryAttempt = 0;
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt: cancelledAttempt,
				finalError: "Retry cancelled",
			});
			return false;
		} finally {
			if (this._retryAbortController === controller) this._retryAbortController = undefined;
		}
		return true;
	};
	Object.defineProperty(target, AGENT_RETRY_BACKOFF_INSTALLED, { value: true });
	return session;
}

const asPositiveInt = (value: number | undefined, fallback: number): number =>
	Number.isFinite(value) && value! > 0 ? Math.floor(value!) : fallback;

const asNonNegativeInt = (value: number | undefined, fallback: number): number =>
	Number.isFinite(value) && value! >= 0 ? Math.floor(value!) : fallback;

function errorMessage(error: unknown): string {
	if (error instanceof Error) {
		const code = (error as Error & { code?: unknown }).code;
		return [typeof code === "string" ? code : "", error.message].filter(Boolean).join(": ") || error.name;
	}
	if (typeof error === "string") return error;
	if (error && typeof error === "object") {
		const value = error as Record<string, unknown>;
		const parts = [value.code, value.status, value.statusCode, value.message, value.error]
			.filter((part): part is string | number => typeof part === "string" || typeof part === "number")
			.map(String);
		if (parts.length) return parts.join(": ");
		try {
			return JSON.stringify(error);
		} catch {
			return String(error);
		}
	}
	return String(error);
}

function retryAfterFrom(error: unknown, message: string): number | undefined {
	const retryAfterValue = (raw: unknown, unit: "milliseconds" | "seconds" = "seconds"): number | undefined => {
		if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0)
			return Math.floor(unit === "milliseconds" ? raw : raw * 1_000);
		if (typeof raw !== "string" || !raw.trim()) return undefined;
		const numeric = Number(raw);
		if (Number.isFinite(numeric) && numeric >= 0)
			return Math.floor(unit === "milliseconds" ? numeric : numeric * 1_000);
		if (unit === "seconds") {
			const date = Date.parse(raw);
			if (Number.isFinite(date)) return Math.max(0, date - Date.now());
		}
		return undefined;
	};
	const fromHeaders = (headers: unknown): number | undefined => {
		if (!headers || typeof headers !== "object") return undefined;
		const getter = (headers as { get?: (name: string) => unknown }).get;
		if (typeof getter === "function") {
			const milliseconds = retryAfterValue(getter.call(headers, "retry-after-ms"), "milliseconds");
			if (milliseconds != null) return milliseconds;
			return retryAfterValue(getter.call(headers, "retry-after"));
		}
		const record = headers as Record<string, unknown>;
		const milliseconds = retryAfterValue(record["retry-after-ms"] ?? record["Retry-After-Ms"], "milliseconds");
		if (milliseconds != null) return milliseconds;
		return retryAfterValue(record["retry-after"] ?? record["Retry-After"]);
	};
	if (error && typeof error === "object") {
		const value = error as Record<string, unknown>;
		for (const key of ["retryAfterMs", "retry_after_ms"]) {
			const milliseconds = retryAfterValue(value[key], "milliseconds");
			if (milliseconds != null) return milliseconds;
		}
		for (const key of ["retryAfter", "retry_after"]) {
			const seconds = retryAfterValue(value[key]);
			if (seconds != null) return seconds;
		}
		const directHeaders = fromHeaders(value.headers);
		if (directHeaders != null) return directHeaders;
		const responseHeaders = value.response && typeof value.response === "object"
			? fromHeaders((value.response as Record<string, unknown>).headers)
			: undefined;
		if (responseHeaders != null) return responseHeaders;
	}
	const match = /(?:retry[- ]?after|try again in)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)?/i.exec(message);
	if (!match) return undefined;
	const amount = Number(match[1]);
	if (!Number.isFinite(amount) || amount < 0) return undefined;
	const unit = (match[2] ?? "s").toLowerCase();
	if (unit.startsWith("ms")) return Math.floor(amount);
	if (unit.startsWith("m") && !unit.startsWith("ms")) return Math.floor(amount * 60_000);
	return Math.floor(amount * 1_000);
}

/**
 * 所有入口共用同一分类，避免 GUI、Loop、RPC 各自维护一套互相冲突的正则。
 * 强非重试错误优先；若“Retry cancelled”前已有 429/网络根因，仍按根因恢复。
 */
export function classifyRetryError(error: unknown): RetryErrorClassification {
	const message = errorMessage(error);
	const requestId = /request\s*(?:id|identifier)\s*[:：=]\s*([\w.-]+)/i.exec(message)?.[1];
	const retryAfterMs = retryAfterFrom(error, message);
	const result = (category: RetryErrorCategory, retryable: boolean): RetryErrorClassification => ({
		category,
		retryable,
		message,
		...(requestId ? { requestId } : {}),
		...(retryAfterMs == null ? {} : { retryAfterMs }),
	});

	if (/GoUsageLimitError|FreeUsageLimitError|monthly usage limit|available balance|insufficient_quota|out of budget|quota exceeded|billing|余额不足|配额耗尽/i.test(message))
		return result("quota", false);
	if (/\b401\b|\b403\b|unauthori[sz]ed|forbidden|invalid api key|authentication failed|鉴权失败|未授权/i.test(message))
		return result("auth", false);
	if (/certificate (?:has )?expired|self[- ]signed certificate|unable to verify|ERR_TLS_CERT|CERT_[A-Z_]+|\bENOENT\b|\bEACCES\b|permission denied|bad cwd|invalid (?:config|configuration|model)|model .{0,30}not found|context (?:window|length)|token limit|\b400\b|bad request/i.test(message))
		return result("configuration", false);
	if (/queue_result|schema|digest|hash mismatch|validation|验证失败|解析失败/i.test(message))
		return result("validation", false);
	if (/\bAbortError\b|\bABORT_ERR\b|(?:aborted|cancelled|canceled|terminated).{0,24}(?:by )?user|user.{0,24}(?:abort|cancel)|用户.{0,8}(?:取消|中止)|已由用户取消/i.test(message))
		return result("cancelled", false);
	if (/\b429\b|requests are too frequent|too many requests|rate.?limit|请求过于频繁|限流/i.test(message))
		return result("rate_limit", true);
	if (/\b(?:408|425|500|502|503|504)\b|overloaded|provider.?returned.?error|service.?unavailable|server.?error|internal.?error|temporar|\bE(?:CONNRESET|CONNREFUSED|CONNABORTED|HOSTUNREACH|HOSTDOWN|NETUNREACH|NETDOWN|NOTFOUND|AI_AGAIN|TIMEDOUT|PIPE)\b|network.?error|connection.?(?:error|refused|lost|closed|reset)|websocket.?(?:closed|error)|other side closed|fetch failed|upstream.?connect|reset before headers|socket hang up|socket closed|premature|ended without|stream ended before|http2 request did not get a response|retry delay exceeded|timed? out|timeout|terminated|\bTLS\b|SSL_SYSCALL/i.test(message))
		return result("transient", true);
	if (/retry cancelled|\babort(?:ed)?\b|\bcancel(?:led|ed)?\b|已取消/i.test(message))
		return result("cancelled", false);
	return result("unknown", false);
}

export function computeRetryDelay(
	error: RetryErrorClassification,
	attempt: number,
	options: RetryControllerOptions = {},
): number {
	const exponent = Math.max(0, Math.min(8, Math.floor(attempt) - 1));
	const rateLimited = error.category === "rate_limit";
	const base = rateLimited
		? asPositiveInt(options.rateLimitBaseDelayMs, 30_000)
		: asPositiveInt(options.transientBaseDelayMs, 2_000);
	const configuredMax = rateLimited
		? asPositiveInt(options.rateLimitMaxDelayMs, 600_000)
		: asPositiveInt(options.transientMaxDelayMs, 30_000);
	const max = Math.max(base, configuredMax);
	const exponential = base * 2 ** exponent;
	const requested = rateLimited ? Math.max(exponential, error.retryAfterMs ?? 0) : exponential;
	return Math.min(max, requested);
}

/** 进程层只知道“第几次 + 错误分类”时使用的轻量退避接口。 */
export function retryDelayMs(
	attempt: number,
	category: RetryErrorCategory,
	options: RetryDelayOptions = {},
): number {
	return computeRetryDelay(
		{
			category,
			retryable: category === "rate_limit" || category === "transient",
			message: category,
			...(options.retryAfterMs == null ? {} : { retryAfterMs: options.retryAfterMs }),
		},
		attempt,
		options,
	);
}

function isClassification(value: unknown): value is RetryErrorClassification {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Partial<RetryErrorClassification>;
	return typeof candidate.category === "string" && typeof candidate.retryable === "boolean" && typeof candidate.message === "string";
}

/**
 * 一次任务代际的可取消重试预算。reset 表示新任务/成功轮，cancel 表示用户明确停止。
 */
export class RetryController {
	private readonly callbacks: RetryControllerCallbacks;
	private readonly options: Required<Pick<RetryControllerOptions, "maxRetries">> & RetryControllerOptions;
	private timer?: ReturnType<typeof setTimeout>;
	private generation = 0;
	private attemptCount = 0;
	private disabled = false;
	private gaveUp = false;

	constructor(callbacks: RetryControllerCallbacks, options: RetryControllerOptions = {}) {
		this.callbacks = callbacks;
		this.options = {
			...options,
			maxRetries: asNonNegativeInt(options.maxRetries, DEFAULT_MAX_RETRIES),
		};
	}

	get attempts(): number {
		return this.attemptCount;
	}

	get waiting(): boolean {
		return this.timer !== undefined;
	}

	get cancelled(): boolean {
		return this.disabled;
	}

	schedule(error: unknown | RetryErrorClassification): boolean {
		if (this.disabled || this.timer || this.gaveUp) return false;
		const classified = isClassification(error) ? error : classifyRetryError(error);
		if (classified.category === "cancelled") return false;
		if (!classified.retryable) {
			this.giveUp(classified, "not_retryable");
			return false;
		}
		if (this.attemptCount >= this.options.maxRetries) {
			this.giveUp(classified, "exhausted");
			return false;
		}

		this.attemptCount++;
		const attempt: RetryAttempt = {
			attempt: this.attemptCount,
			maxRetries: this.options.maxRetries,
			delayMs: computeRetryDelay(classified, this.attemptCount, this.options),
			error: classified,
		};
		const generation = this.generation;
		this.callbacks.onWait?.(attempt);
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (this.disabled || generation !== this.generation) return;
			try {
				const result = this.callbacks.onRetry(attempt);
				if (result && typeof result.then === "function") {
					void result.catch((retryError) => {
						if (!this.disabled && generation === this.generation) this.schedule(retryError);
					});
				}
			} catch (retryError) {
				this.schedule(retryError);
			}
		}, attempt.delayMs);
		return true;
	}

	reset(): void {
		this.clearPending();
		this.attemptCount = 0;
		this.disabled = false;
		this.gaveUp = false;
	}

	cancel(): void {
		this.clearPending();
		this.attemptCount = 0;
		this.disabled = true;
		this.gaveUp = false;
	}

	private clearPending(): void {
		this.generation++;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}

	private giveUp(error: RetryErrorClassification, reason: RetryGiveUp["reason"]): void {
		if (this.gaveUp) return;
		this.gaveUp = true;
		this.callbacks.onGiveUp?.({
			attempts: this.attemptCount,
			maxRetries: this.options.maxRetries,
			reason,
			error,
		});
	}
}
