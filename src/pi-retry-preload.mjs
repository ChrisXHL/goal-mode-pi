/**
 * Pi TUI 进程的运行期重试覆盖。
 *
 * 用 Node --import 在 Pi 入口前加载，只改内存：
 * - 普通 agent 请求最多重试 20 次；
 * - provider/SDK 内层重试为 0，避免乘法放大；
 * - manual/auto compaction 与 branch summary 各自首次 + 最多 20 次；
 * - 不写用户或项目的 settings.json。
 */

const MAX_RETRIES = 20;
const compactionState = Symbol.for("goal-mode-pi.compaction-retry-state");

function classify(error) {
	const message = error instanceof Error
		? [typeof error.code === "string" ? error.code : "", error.message].filter(Boolean).join(": ")
		: String(error ?? "");
	if (/GoUsageLimitError|FreeUsageLimitError|monthly usage limit|available balance|insufficient_quota|out of budget|quota exceeded|billing|余额不足|配额耗尽/i.test(message)) return { retryable: false, category: "quota", message };
	if (/\b401\b|\b403\b|unauthori[sz]ed|forbidden|invalid api key|authentication failed|鉴权失败|未授权/i.test(message)) return { retryable: false, category: "auth", message };
	if (/certificate (?:has )?expired|self[- ]signed certificate|unable to verify|ERR_TLS_CERT|CERT_[A-Z_]+|\bENOENT\b|\bEACCES\b|permission denied|bad cwd|invalid (?:config|configuration|model)|model .{0,30}not found|context (?:window|length)|token limit|\b400\b|bad request/i.test(message)) return { retryable: false, category: "configuration", message };
	if (/queue_result|schema|digest|hash mismatch|validation|验证失败|解析失败/i.test(message)) return { retryable: false, category: "validation", message };
	if (/\bAbortError\b|(?:aborted|cancelled|canceled|terminated).{0,24}(?:by )?user|user.{0,24}(?:abort|cancel)|用户.{0,8}(?:取消|中止)|已由用户取消/i.test(message)) return { retryable: false, category: "cancelled", message };
	if (/\b429\b|requests are too frequent|too many requests|rate.?limit|请求过于频繁|限流/i.test(message)) return { retryable: true, category: "rate_limit", message };
	if (/\b(?:408|425|500|502|503|504)\b|overloaded|provider.?returned.?error|service.?unavailable|server.?error|internal.?error|temporar|\bE(?:CONNRESET|CONNREFUSED|CONNABORTED|HOSTUNREACH|HOSTDOWN|NETUNREACH|NETDOWN|NOTFOUND|AI_AGAIN|TIMEDOUT|PIPE)\b|network.?error|connection.?(?:error|refused|lost|closed|reset)|websocket.?(?:closed|error)|other side closed|fetch failed|upstream.?connect|reset before headers|socket hang up|socket closed|premature|ended without|stream ended before|http2 request did not get a response|retry delay exceeded|timed? out|timeout|terminated|\bTLS\b|SSL_SYSCALL/i.test(message)) return { retryable: true, category: "transient", message };
	if (/retry cancelled|\babort(?:ed)?\b|\bcancel(?:led|ed)?\b|已取消/i.test(message)) return { retryable: false, category: "cancelled", message };
	return { retryable: false, category: "unknown", message };
}

function retryAfterMs(message) {
	const match = /(?:retry[- ]?after|try again in)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)?/i.exec(message);
	if (!match) return 0;
	const value = Number(match[1]);
	const unit = (match[2] || "s").toLowerCase();
	if (unit.startsWith("ms")) return Math.floor(value);
	if (unit.startsWith("m") && !unit.startsWith("ms")) return Math.floor(value * 60_000);
	return Math.floor(value * 1_000);
}

function retryDelay(classified, attempt, options) {
	const rateLimited = classified.category === "rate_limit";
	const base = rateLimited ? (options.rateLimitBaseDelayMs ?? 30_000) : (options.transientBaseDelayMs ?? 2_000);
	const max = rateLimited ? (options.rateLimitMaxDelayMs ?? 600_000) : (options.transientMaxDelayMs ?? 30_000);
	const exponential = base * 2 ** Math.max(0, Math.min(8, attempt - 1));
	return Math.min(Math.max(base, max), rateLimited ? Math.max(exponential, retryAfterMs(classified.message)) : exponential);
}

function cancelledError() {
	const error = new Error("Compaction retry cancelled");
	error.name = "AbortError";
	return error;
}

function cancelledResult() {
	return { stopReason: "aborted", errorMessage: "Compaction retry cancelled", content: [] };
}

function cancelledStream() {
	const result = cancelledResult();
	return {
		result: async () => result,
		async *[Symbol.asyncIterator]() {},
	};
}

function proxyStream(stream, result) {
	const boundMethods = new Map();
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

function wait(delayMs, signal) {
	if (signal?.aborted) return Promise.reject(cancelledError());
	return new Promise((resolve, reject) => {
		let timer = setTimeout(() => {
			timer = undefined;
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, Math.max(0, delayMs));
		const onAbort = () => {
			if (timer) clearTimeout(timer);
			timer = undefined;
			signal?.removeEventListener("abort", onAbort);
			reject(cancelledError());
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function jitterAgentDelay(classified, delayMs) {
	const jittered = Math.max(1, Math.floor(delayMs * (0.8 + Math.random() * 0.2)));
	const retryAfterFloor = classified.category === "rate_limit"
		? Math.min(delayMs, retryAfterMs(classified.message))
		: 0;
	return Math.max(retryAfterFloor, jittered);
}

function patchAgentRetryBackoff(AgentSession) {
	const marker = Symbol.for("goal-mode-pi.retry-backoff-installed");
	if (AgentSession[marker]) return;
	const prototype = AgentSession.prototype;
	const nativePrepareRetry = prototype._prepareRetry;
	if (typeof nativePrepareRetry !== "function") return;
	prototype._prepareRetry = async function goalModePrepareRetry(message) {
		const settings = this.settingsManager?.getRetrySettings?.();
		if (!settings || typeof this._emit !== "function" || !Array.isArray(this.agent?.state?.messages)) {
			return nativePrepareRetry.call(this, message);
		}
		if (!settings.enabled) return false;
		const attempt = Math.max(0, Math.floor(this._retryAttempt || 0)) + 1;
		if (attempt > settings.maxRetries) return false;
		this._retryAttempt = attempt;
		const classified = classify(message?.errorMessage || "Unknown error");
		const computedDelayMs = retryDelay(classified, attempt, {
			transientBaseDelayMs: settings.baseDelayMs,
		});
		const delayMs = jitterAgentDelay(classified, computedDelayMs);
		this._emit({
			type: "auto_retry_start",
			attempt,
			maxAttempts: settings.maxRetries,
			delayMs,
			errorMessage: message?.errorMessage || "Unknown error",
		});
		const messages = this.agent.state.messages;
		if (messages.at(-1)?.role === "assistant") this.agent.state.messages = messages.slice(0, -1);
		const controller = new AbortController();
		this._retryAbortController = controller;
		try {
			await wait(delayMs, controller.signal);
		} catch {
			const cancelledAttempt = this._retryAttempt || attempt;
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
	Object.defineProperty(AgentSession, marker, { value: true });
}

/** 供精确预算测试复用；生产只由下方 AgentSession 包装调用。 */
export function createCompactionRetryStreamFn(original, options = {}) {
	const maxRetries = Number.isFinite(options.maxRetries) && options.maxRetries >= 0
		? Math.floor(options.maxRetries)
		: MAX_RETRIES;
	return async (...args) => {
		const signal = args[2]?.signal;
		let retries = 0;
		const openStream = async () => {
			while (true) {
				if (signal?.aborted) throw cancelledError();
				try {
					return await original(...args);
				} catch (error) {
					const classified = classify(error);
					if (!classified.retryable || retries >= maxRetries) throw error;
					retries++;
					await wait(retryDelay(classified, retries, options), signal);
				}
			}
		};
		let firstStream;
		try {
			firstStream = await openStream();
		} catch (error) {
			if (error?.name === "AbortError") return cancelledStream();
			throw error;
		}
		let resultPromise;
		const run = async () => {
			let stream = firstStream;
			while (true) {
				if (signal?.aborted) return cancelledResult();
				try {
					const result = await stream.result();
					if (result.stopReason !== "error") return result;
					const classified = classify(result.errorMessage || "Summarization failed");
					if (!classified.retryable || retries >= maxRetries) return result;
					retries++;
					try {
						await wait(retryDelay(classified, retries, options), signal);
					} catch (error) {
						if (error?.name === "AbortError") return cancelledResult();
						throw error;
					}
				} catch (error) {
					const classified = classify(error);
					if (!classified.retryable || retries >= maxRetries) throw error;
					retries++;
					try {
						await wait(retryDelay(classified, retries, options), signal);
					} catch (waitError) {
						if (waitError?.name === "AbortError") return cancelledResult();
						throw waitError;
					}
				}
				try {
					stream = await openStream();
				} catch (error) {
					if (error?.name === "AbortError") return cancelledResult();
					throw error;
				}
			}
		};
		return proxyStream(firstStream, () => (resultPromise ??= run()));
	};
}

function runWithCompactionRetry(session, operation) {
	const agent = session.agent;
	if (!agent?.streamFn) return operation();
	let state = session[compactionState];
	if (!state) {
		const original = agent.streamFn;
		state = { depth: 0, original, retrying: createCompactionRetryStreamFn(original) };
		session[compactionState] = state;
	}
	if (state.depth === 0) agent.streamFn = state.retrying;
	state.depth++;
	return Promise.resolve().then(operation).finally(() => {
		state.depth--;
		if (state.depth === 0) {
			if (agent.streamFn === state.retrying) agent.streamFn = state.original;
			delete session[compactionState];
		}
	});
}

function patchCompactionMethods(AgentSession) {
	for (const methodName of ["compact", "_runAutoCompaction", "navigateTree"]) {
		const original = AgentSession.prototype[methodName];
		if (typeof original !== "function") continue;
		AgentSession.prototype[methodName] = function goalModeCompactionRetry(...args) {
			return runWithCompactionRetry(this, () => original.apply(this, args));
		};
	}
}

const enabled = process.env.GOAL_MODE_PI_RETRY_POLICY === "1";
const forcedForTest = process.env.GOAL_MODE_PI_RETRY_POLICY_FORCE === "1";
const queueWorker = process.env.GOAL_MODE_QUEUE_WORKER === "1";
const entry = (process.argv[1] || "").replaceAll("\\", "/");
const isPiEntry = /\/(?:node_modules\/\.bin\/pi|pi-coding-agent\/dist\/(?:cli|main)\.js)$/.test(entry);
const interactiveRetry = (enabled && isPiEntry) || forcedForTest;

if (interactiveRetry || queueWorker) {
	const { AgentSession, SettingsManager } = await import("@earendil-works/pi-coding-agent");
	const providerMarker = Symbol.for("goal-mode-pi.provider-retry-disabled");
	if (!SettingsManager[providerMarker]) {
		const prototype = SettingsManager.prototype;
		const originalProviderRetry = prototype.getProviderRetrySettings;
		prototype.getProviderRetrySettings = function goalModeProviderRetrySettings() {
			const provider = originalProviderRetry.call(this);
			return {
				...(provider.timeoutMs == null ? {} : { timeoutMs: provider.timeoutMs }),
				maxRetries: 0,
				maxRetryDelayMs: provider.maxRetryDelayMs,
			};
		};
		Object.defineProperty(SettingsManager, providerMarker, { value: true });
	}

	if (queueWorker) {
		const queueMarker = Symbol.for("goal-mode-pi.queue-worker-settings-installed");
		if (!SettingsManager[queueMarker]) {
			const prototype = SettingsManager.prototype;
			const originalCompaction = prototype.getCompactionSettings;
			prototype.getRetrySettings = function goalModeQueueRetrySettings() {
				return { enabled: false, maxRetries: 0, baseDelayMs: 2_000 };
			};
			prototype.getRetryEnabled = function goalModeQueueRetryEnabled() { return false; };
			prototype.getCompactionSettings = function goalModeQueueCompactionSettings() {
				return { ...originalCompaction.call(this), enabled: false };
			};
			prototype.getCompactionEnabled = function goalModeQueueCompactionEnabled() { return false; };
			Object.defineProperty(SettingsManager, queueMarker, { value: true });
		}
	}

	const retrySettingsMarker = Symbol.for("goal-mode-pi.retry-settings-installed");
	if (interactiveRetry && !SettingsManager[retrySettingsMarker]) {
		SettingsManager.prototype.getRetrySettings = function goalModeRetrySettings() {
			return { enabled: true, maxRetries: MAX_RETRIES, baseDelayMs: 2_000 };
		};
		Object.defineProperty(SettingsManager, retrySettingsMarker, { value: true });
	}

	const agentMarker = Symbol.for("goal-mode-pi.retry-agent-installed");
	if (interactiveRetry && !AgentSession[agentMarker]) {
		const nativeAgentClassifier = AgentSession.prototype._isRetryableError;
		AgentSession.prototype._isRetryableError = function goalModeAgentRetryClassifier(message) {
			if (message?.stopReason !== "error" || !message.errorMessage) return nativeAgentClassifier.call(this, message);
			const classified = classify(message.errorMessage);
			return classified.category === "unknown" ? nativeAgentClassifier.call(this, message) : classified.retryable;
		};
		patchAgentRetryBackoff(AgentSession);
		patchCompactionMethods(AgentSession);
		Object.defineProperty(AgentSession, agentMarker, { value: true });
	}
}
