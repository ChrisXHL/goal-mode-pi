import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	renameSync,
	statSync,
	writeSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import WebSocket from "ws";
import { canonicalProjectCwd } from "./project-path.ts";
import type {
	SessionLaunchReceipt,
	SessionLaunchReconciler,
	SessionLaunchReconciliation,
	SessionLaunchRequest,
} from "./session-launcher-contract.ts";
import { visibleUserText } from "./session-watch.ts";
import {
	assertReliableTerminalInputSize,
	classifyTerminalSubmission,
	TERMINAL_INPUT_PROTOCOL,
} from "./terminal-input-protocol.ts";

export type {
	SessionLaunchReceipt,
	SessionLaunchReconciler,
	SessionLaunchReconciliation,
	SessionLaunchRequest,
	SessionLauncher,
} from "./session-launcher-contract.ts";

export class SessionLaunchError extends Error {
	readonly ambiguous: boolean;
	constructor(message: string, options: { ambiguous?: boolean; cause?: unknown } = {}) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.name = "SessionLaunchError";
		this.ambiguous = options.ambiguous ?? false;
	}
}

type LaunchPhase = "allocated" | "sending" | "acknowledged" | "accepted";
type PersistedLaunch = {
	schemaVersion: 1;
	correlationId: string;
	cwd: string;
	messageDigest: string;
	runToken: string;
	clientInputId: string;
	sessionId: string;
	phase: LaunchPhase;
	createdAt: string;
	deliveryAttemptedAt?: string;
	acknowledgedAt?: string;
	acceptedAt?: string;
};

type OwnedSocket = {
	ws: WebSocket;
	runToken: string;
	sessionId: string;
};

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function atomicWriteJson(file: string, value: unknown): void {
	mkdirSync(dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
	const fd = openSync(temp, "w", 0o600);
	try {
		writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(temp, file);
}

function wait(delayMs: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function findJsonl(dir: string, output: string[] = []): string[] {
	if (!existsSync(dir)) return output;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) findJsonl(path, output);
		else if (entry.name.endsWith(".jsonl")) output.push(path);
	}
	return output;
}

function userMessages(cwd: string, sessionId: string): string[] {
	const dir = join(cwd, ".goal-mode-pi", "sessions", sessionId);
	const messages: string[] = [];
	for (const file of findJsonl(dir).sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs)) {
		for (const line of readFileSync(file, "utf8").split("\n")) {
			if (!line.trim()) continue;
			try {
				const row = JSON.parse(line) as { type?: string; message?: { role?: string; content?: Array<{ type?: string; text?: string }> } };
				if (row.type !== "message" || row.message?.role !== "user") continue;
				const raw = (row.message.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
				const visible = visibleUserText(raw);
				if (visible) messages.push(visible);
			} catch {
				/* 正在追加的尾行稍后再读。 */
			}
		}
	}
	return messages;
}

function normalizedVisibleMessage(message: string): string {
	return visibleUserText(message.replace(/\r\n?/g, "\n")).trim();
}

function terminalSubmission(message: string): string {
	const normalized = message.replace(/\r\n?/g, "\n");
	if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(normalized)) throw new SessionLaunchError("消息含有不能安全发送到终端的控制字符");
	return `\x1b[200~${normalized}\x1b[201~\r`;
}

export interface OrdinarySessionLauncherOptions {
	httpBaseUrl: string;
	wsBaseUrl?: string;
	readyTimeoutMs?: number;
	ackTimeoutMs?: number;
	transcriptTimeoutMs?: number;
}

/**
 * 普通会话协议的内部客户端。它复用和浏览器完全相同的 /pty、/run/info、
 * SessionWatch、Supervisor 与历史链路；这里不包含任何队列执行逻辑。
 */
export class OrdinarySessionLauncher implements SessionLaunchReconciler {
	private readonly httpBaseUrl: string;
	private readonly wsBaseUrl: string;
	private readonly readyTimeoutMs: number;
	private readonly ackTimeoutMs: number;
	private readonly transcriptTimeoutMs: number;
	private readonly launches = new Map<string, Promise<SessionLaunchReceipt>>();
	private readonly sockets = new Map<string, OwnedSocket>();
	private readonly socketFlights = new Map<string, Promise<OwnedSocket>>();
	private readonly connectingSockets = new Set<WebSocket>();
	private disposed = false;

	constructor(options: OrdinarySessionLauncherOptions) {
		this.httpBaseUrl = options.httpBaseUrl.replace(/\/$/, "");
		this.wsBaseUrl = (options.wsBaseUrl ?? this.httpBaseUrl.replace(/^http/, "ws")).replace(/\/$/, "");
		this.readyTimeoutMs = Math.max(1_000, options.readyTimeoutMs ?? 30_000);
		this.ackTimeoutMs = Math.max(1_000, options.ackTimeoutMs ?? 30_000);
		// transcript 是异步审计证据，不再阻塞“会话已启动”的 ACK。
		// Pi 可能直到首次模型输出时才创建 JSONL，真实环境曾超过 30 秒。
		this.transcriptTimeoutMs = Math.max(1_000, options.transcriptTimeoutMs ?? 120_000);
	}

	launch(request: SessionLaunchRequest): Promise<SessionLaunchReceipt> {
		if (this.disposed) return Promise.reject(new SessionLaunchError("应用正在关闭，不能创建新会话"));
		const cwd = canonicalProjectCwd(request.cwd);
		const correlationId = String(request.correlationId || "").trim();
		const message = String(request.message ?? "");
		if (!correlationId) return Promise.reject(new SessionLaunchError("缺少会话派发 correlationId"));
		try {
			this.validateMessage(message);
		} catch (error) {
			return Promise.reject(error);
		}
		const key = `${cwd}\0${correlationId}`;
		const existing = this.launches.get(key);
		if (existing) return existing;
		const pending = this.launchOnce({ cwd, correlationId, message }).finally(() => {
			if (this.launches.get(key) === pending) this.launches.delete(key);
		});
		this.launches.set(key, pending);
		return pending;
	}

	validateMessage(message: string): void {
		if (!message.trim()) throw new SessionLaunchError("不能向新会话发送空消息");
		if (!normalizedVisibleMessage(message)) throw new SessionLaunchError("消息过滤控制标签后没有可见用户任务");
		const kind = classifyTerminalSubmission(message);
		if (kind !== "ordinary") {
			throw new SessionLaunchError("队列条目必须是普通任务，不能使用 Pi 本地命令、扩展命令或 !shell 命令");
		}
		const submission = terminalSubmission(message);
		try {
			assertReliableTerminalInputSize(submission);
		} catch (error) {
			throw new SessionLaunchError(error instanceof Error ? error.message : String(error), { cause: error });
		}
	}

	/**
	 * 只在宿主重启后核对持久交接。
	 *
	 * ACK/sending 本身不能证明任务已经进入 Pi 会话；反过来，也不能仅凭
	 * transcript 暂时不可见就重发。只有“runtime 已明确停止 + session 目录里
	 * 连一份 JSONL 都没有”才能证明执行端没有形成可继续的会话，允许把同一
	 * correlationId/sessionId 回执退回 allocated。这样下一次派发复用原 identity，
	 * 不会创建第二个未知会话。
	 */
	reconcileAfterRestart(
		request: SessionLaunchRequest,
		sessionOccupiesSlot: (sessionId: string) => boolean | undefined,
	): SessionLaunchReconciliation {
		this.validateMessage(request.message);
		const cwd = canonicalProjectCwd(request.cwd);
		const correlationId = String(request.correlationId || "").trim();
		if (!correlationId) return { status: "ambiguous", reason: "缺少会话派发 correlationId，无法核对" };
		const stable = digest(`${cwd}\0${correlationId}`);
		const receiptFile = join(cwd, ".goal-mode-pi", "session-launches", `${stable}.json`);
		const receipt = this.readReceipt(receiptFile);
		if (!receipt) return { status: "retryable", reason: "尚未形成会话派发回执，可安全重新派发" };
		if (receipt.cwd !== cwd || receipt.correlationId !== correlationId || receipt.messageDigest !== digest(request.message)) {
			return { status: "ambiguous", reason: "持久派发回执与当前队列消息不一致，不能自动重发" };
		}

		const expected = normalizedVisibleMessage(request.message);
		if (this.hasExpectedMessage(cwd, receipt.sessionId, expected)) {
			const acceptedAt = receipt.acceptedAt || receipt.acknowledgedAt || new Date().toISOString();
			if (receipt.phase !== "accepted" || !receipt.acceptedAt) {
				atomicWriteJson(receiptFile, { ...receipt, phase: "accepted", acceptedAt });
			}
			return { status: "accepted", sessionId: receipt.sessionId, acceptedAt };
		}
		const existingUserMessages = userMessages(cwd, receipt.sessionId);
		if (existingUserMessages.length) {
			return { status: "ambiguous", reason: `会话 ${receipt.sessionId} 已有不同的用户消息，不能自动覆盖或重发` };
		}
		if (receipt.phase === "accepted") {
			return { status: "ambiguous", reason: `会话 ${receipt.sessionId} 曾确认写入，但当前消息记录缺失，必须人工核对` };
		}
		if (receipt.phase === "allocated") {
			return { status: "retryable", reason: "回执仍在分配阶段，尚未尝试发送", sessionId: receipt.sessionId };
		}

		const slot = sessionOccupiesSlot(receipt.sessionId);
		if (slot !== false) {
			return {
				status: "ambiguous",
				reason: slot
					? `会话 ${receipt.sessionId} 仍在运行，不能自动重发`
					: `会话 ${receipt.sessionId} 的运行状态无法确认，不能自动重发`,
			};
		}
		const sessionDir = join(cwd, ".goal-mode-pi", "sessions", receipt.sessionId);
		if (findJsonl(sessionDir).length) {
			return { status: "ambiguous", reason: `会话 ${receipt.sessionId} 已产生会话记录，不能自动重发` };
		}

		const reset: PersistedLaunch = {
			schemaVersion: receipt.schemaVersion,
			correlationId: receipt.correlationId,
			cwd: receipt.cwd,
			messageDigest: receipt.messageDigest,
			runToken: receipt.runToken,
			clientInputId: receipt.clientInputId,
			sessionId: receipt.sessionId,
			phase: "allocated",
			createdAt: receipt.createdAt,
		};
		atomicWriteJson(receiptFile, reset);
		return {
			status: "retryable",
			reason: `会话 ${receipt.sessionId} 已停止且未产生会话记录；已安全释放为可重试`,
			sessionId: receipt.sessionId,
		};
	}

	private async launchOnce(request: { cwd: string; correlationId: string; message: string }): Promise<SessionLaunchReceipt> {
		const stable = digest(`${request.cwd}\0${request.correlationId}`);
		const messageDigest = digest(request.message);
		const receiptFile = join(request.cwd, ".goal-mode-pi", "session-launches", `${stable}.json`);
		let receipt = this.readReceipt(receiptFile);
		if (receipt && (receipt.cwd !== request.cwd || receipt.correlationId !== request.correlationId || receipt.messageDigest !== messageDigest)) {
			throw new SessionLaunchError("同一 correlationId 已绑定不同目录或消息；为防止误投递已拒绝");
		}
		if (!receipt) {
			const now = new Date().toISOString();
			receipt = {
				schemaVersion: 1,
				correlationId: request.correlationId,
				cwd: request.cwd,
				messageDigest,
				runToken: `queue-run-${stable.slice(0, 48)}`,
				clientInputId: `queue-input-${stable.slice(0, 48)}`,
				sessionId: `queue-${stable.slice(0, 48)}`,
				phase: "allocated",
				createdAt: now,
			};
			atomicWriteJson(receiptFile, receipt);
		}

		const expected = normalizedVisibleMessage(request.message);
		if (this.hasExpectedMessage(request.cwd, receipt.sessionId, expected)) {
			const acceptedAt = receipt.acceptedAt || new Date().toISOString();
			if (receipt.phase !== "accepted" || !receipt.acceptedAt) {
				receipt = { ...receipt, phase: "accepted", acceptedAt };
				atomicWriteJson(receiptFile, receipt);
			}
			return { sessionId: receipt.sessionId, acceptedAt };
		}
		const existingUserMessages = userMessages(request.cwd, receipt.sessionId);
		if (existingUserMessages.length) {
			throw new SessionLaunchError("预分配会话中已有不同的首条消息，无法安全覆盖", { ambiguous: true });
		}
		if (receipt.phase === "accepted" && receipt.acceptedAt) {
			throw new SessionLaunchError(
				`会话派发回执显示已接收，但普通会话 ${receipt.sessionId} 的消息记录已缺失；不会重复发送`,
				{ ambiguous: true },
			);
		}
		if (receipt.phase === "acknowledged") {
			this.promoteReceiptWhenTranscriptAppears(request, receiptFile, receipt);
			return { sessionId: receipt.sessionId, acceptedAt: receipt.acknowledgedAt || receipt.deliveryAttemptedAt || receipt.createdAt };
		}
		if (receipt.phase === "sending") {
			throw new SessionLaunchError(
				`普通会话 ${receipt.sessionId} 的首条消息已开始发送，但 ACK 未能持久确认；只允许继续对账，不会重复发送`,
				{ ambiguous: true },
			);
		}

		const owned = await this.openOrReuseSocket(receipt, request.cwd);
		try {
			await this.awaitRunInfo(receipt.runToken, receipt.sessionId, request.cwd);
		// 先落“已尝试发送”再碰网络。这样即使服务端已写入 PTY 而 ACK 丢失、
		// 进程又在此刻崩溃，后续人工 retry 也只会对账，不会重放首条消息。
		const deliveryAttemptedAt = new Date().toISOString();
		receipt = { ...receipt, phase: "sending", deliveryAttemptedAt };
		atomicWriteJson(receiptFile, receipt);
		try {
			await this.sendReliableInput(owned.ws, receipt.clientInputId, terminalSubmission(request.message));
		} catch (error) {
			// NACK 明确表示服务端拒绝且没有交给 PTY，只有这种确定失败才可退回
			// allocated；超时、断线等不确定结果永远保留 sending 边界。
			if (error instanceof SessionLaunchError && !error.ambiguous) {
				receipt = { ...receipt, phase: "allocated" };
				atomicWriteJson(receiptFile, receipt);
			}
			throw error;
		}
		const acknowledgedAt = new Date().toISOString();
		receipt = { ...receipt, phase: "acknowledged", acknowledgedAt };
		atomicWriteJson(receiptFile, receipt);

		// reliable input ACK 只会在完整首条消息已经写进该 session 的 PTY 后返回。
		// Queue 展示的是“会话是否启动”，不能再等待 Pi 何时把 JSONL flush 到磁盘；
		// 否则慢首轮响应会把已经运行的会话误报成启动失败。
		if (!this.hasExpectedMessage(request.cwd, receipt.sessionId, expected)) {
			this.promoteReceiptWhenTranscriptAppears(request, receiptFile, receipt);
			return { sessionId: receipt.sessionId, acceptedAt: acknowledgedAt };
		}
		const acceptedAt = new Date().toISOString();
		receipt = { ...receipt, phase: "accepted", acceptedAt };
		atomicWriteJson(receiptFile, receipt);
			return { sessionId: receipt.sessionId, acceptedAt };
		} finally {
			// Queue 只负责创建普通会话并提交首条消息。运行时由 server 按 session
			// 持有；派发连接完成后立即 detach，不能再成为另一类长期 owner。
			const key = `${request.cwd}\0${receipt.sessionId}`;
			if (this.sockets.get(key)?.ws === owned.ws) this.sockets.delete(key);
			try { if (owned.ws.readyState === WebSocket.OPEN) owned.ws.close(1000, "queue-launch-complete"); } catch { /* ignore */ }
		}
	}

	private readReceipt(file: string): PersistedLaunch | undefined {
		try {
			const receipt = JSON.parse(readFileSync(file, "utf8")) as PersistedLaunch;
			if (receipt.schemaVersion !== 1) throw new Error("unsupported receipt schema");
			return receipt;
		} catch (error) {
			if (!existsSync(file)) return undefined;
			throw new SessionLaunchError(`会话派发回执损坏：${String(error)}`, { ambiguous: true, cause: error });
		}
	}

	private hasExpectedMessage(cwd: string, sessionId: string, expected: string): boolean {
		return userMessages(cwd, sessionId).some((message) => normalizedVisibleMessage(message) === expected);
	}

	private async waitForExpectedMessage(cwd: string, sessionId: string, expected: string): Promise<boolean> {
		const deadline = Date.now() + this.transcriptTimeoutMs;
		do {
			if (this.hasExpectedMessage(cwd, sessionId, expected)) return true;
			if (this.disposed) return false;
			await wait(100);
		} while (Date.now() < deadline);
		return false;
	}

	private promoteReceiptWhenTranscriptAppears(
		request: { cwd: string; correlationId: string; message: string },
		receiptFile: string,
		receipt: PersistedLaunch,
	): void {
		const expected = normalizedVisibleMessage(request.message);
		void this.waitForExpectedMessage(request.cwd, receipt.sessionId, expected).then((found) => {
			if (!found) return;
			const current = this.readReceipt(receiptFile);
			if (!current || current.phase !== "acknowledged"
				|| current.correlationId !== request.correlationId
				|| current.messageDigest !== receipt.messageDigest) return;
			atomicWriteJson(receiptFile, {
				...current,
				phase: "accepted",
				acceptedAt: new Date().toISOString(),
			});
		}).catch(() => undefined);
	}

	private openOrReuseSocket(receipt: PersistedLaunch, cwd: string): Promise<OwnedSocket> {
		const key = `${cwd}\0${receipt.sessionId}`;
		const active = this.sockets.get(key);
		if (active?.ws.readyState === WebSocket.OPEN && active.runToken === receipt.runToken) return Promise.resolve(active);
		const pending = this.socketFlights.get(key);
		if (pending) return pending;
		const flight = this.openSocket(receipt, cwd).finally(() => {
			if (this.socketFlights.get(key) === flight) this.socketFlights.delete(key);
		});
		this.socketFlights.set(key, flight);
		return flight;
	}

	private openSocket(receipt: PersistedLaunch, cwd: string): Promise<OwnedSocket> {
		if (this.disposed) return Promise.reject(new SessionLaunchError("应用正在关闭，不能建立会话连接"));
		const sessionDir = join(cwd, ".goal-mode-pi", "sessions", receipt.sessionId);
		const query = new URLSearchParams({ cwd, run: receipt.runToken });
		if (existsSync(sessionDir)) query.set("session", receipt.sessionId);
		else {
			query.set("new", "1");
			query.set("newSession", receipt.sessionId);
		}
		const ws = new WebSocket(`${this.wsBaseUrl}/pty?${query.toString()}`);
		this.connectingSockets.add(ws);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				cleanup();
				try { ws.close(); } catch { /* ignore */ }
				reject(new SessionLaunchError("等待普通会话 WebSocket 建立超时"));
			}, this.readyTimeoutMs);
			const cleanup = () => {
				clearTimeout(timer);
				this.connectingSockets.delete(ws);
				ws.off("open", open);
				ws.off("error", error);
				ws.off("close", closeBeforeOpen);
			};
			const error = (cause: Error) => {
				cleanup();
				reject(new SessionLaunchError(`普通会话连接失败：${cause.message}`, { cause }));
			};
			const closeBeforeOpen = (code: number, reason: Buffer) => {
				cleanup();
				reject(new SessionLaunchError(`普通会话在就绪前关闭（${code} ${reason.toString()}）`));
			};
				const open = () => {
					if (this.disposed) {
						cleanup();
						try { ws.close(1001, "server-shutdown"); } catch { /* ignore */ }
						reject(new SessionLaunchError("应用正在关闭，会话连接已取消"));
						return;
					}
					cleanup();
					// ws 在打开后仍可能异步报错；保留兜底监听，单个后台会话不能掀翻 server。
					ws.on("error", () => undefined);
					const owned: OwnedSocket = {
						ws,
						runToken: receipt.runToken,
						sessionId: receipt.sessionId,
					};
					const key = `${cwd}\0${receipt.sessionId}`;
					this.sockets.set(key, owned);
					ws.once("close", () => {
						if (this.sockets.get(key)?.ws === ws) this.sockets.delete(key);
					});
					resolve(owned);
			};
			ws.once("open", open);
			ws.once("error", error);
			ws.once("close", closeBeforeOpen);
		});
	}

	private async awaitRunInfo(runToken: string, expectedSessionId: string, cwd: string): Promise<void> {
		const deadline = Date.now() + this.readyTimeoutMs;
		let retry = 0;
		do {
			if (this.disposed) throw new SessionLaunchError("应用正在关闭，等待会话就绪已取消");
			try {
				const controller = new AbortController();
				const timeout = setTimeout(() => controller.abort(), Math.min(2_000, Math.max(250, deadline - Date.now())));
				try {
					const response = await fetch(`${this.httpBaseUrl}/run/info?run=${encodeURIComponent(runToken)}`, { cache: "no-store", signal: controller.signal });
					if (response.ok) {
						const info = await response.json() as { cwd?: string; sessionId?: string };
						if (info.sessionId !== expectedSessionId || canonicalProjectCwd(String(info.cwd || "")) !== cwd) {
							throw new SessionLaunchError("普通会话就绪信息与预分配会话不一致", { ambiguous: true });
						}
						return;
					}
				} finally {
					clearTimeout(timeout);
				}
			} catch (error) {
				if (error instanceof SessionLaunchError) throw error;
			}
			await wait(Math.min(2_000, 100 * 2 ** Math.min(retry++, 5)));
		} while (Date.now() < deadline);
		throw new SessionLaunchError(`等待普通会话 ${expectedSessionId} 就绪超时`);
	}

	private sendReliableInput(ws: WebSocket, clientInputId: string, data: string): Promise<void> {
		if (ws.readyState !== WebSocket.OPEN) return Promise.reject(new SessionLaunchError("普通会话连接尚未打开"));
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				cleanup();
				reject(new SessionLaunchError("等待普通会话确认首条消息超时", { ambiguous: true }));
			}, this.ackTimeoutMs);
			const cleanup = () => {
				clearTimeout(timer);
				ws.off("message", message);
				ws.off("close", close);
				ws.off("error", error);
			};
			const message = (raw: WebSocket.RawData) => {
				try {
					const control = JSON.parse(raw.toString()) as { protocol?: string; type?: string; clientInputId?: string; reason?: string };
					if (control.protocol !== TERMINAL_INPUT_PROTOCOL || control.clientInputId !== clientInputId) return;
					if (control.type === "input-ack") {
						cleanup();
						resolve();
					} else if (control.type === "input-nack") {
						cleanup();
						reject(new SessionLaunchError(`普通会话拒绝首条消息：${control.reason || "unknown"}`));
					}
				} catch {
					/* 普通 PTY 输出不是控制帧。 */
				}
			};
			const close = () => {
				cleanup();
				reject(new SessionLaunchError("首条消息确认前普通会话连接已关闭", { ambiguous: true }));
			};
			const error = (cause: Error) => {
				cleanup();
				reject(new SessionLaunchError(`发送首条消息失败：${cause.message}`, { ambiguous: true, cause }));
			};
			ws.on("message", message);
			ws.once("close", close);
			ws.once("error", error);
			ws.send(JSON.stringify({ protocol: TERMINAL_INPUT_PROTOCOL, type: "input", clientInputId, data }), (cause) => {
				if (cause) error(cause);
			});
		});
	}

	dispose(): void {
		this.disposed = true;
		for (const ws of this.connectingSockets) {
			try { ws.close(1001, "server-shutdown"); } catch { /* ignore */ }
		}
		this.connectingSockets.clear();
		for (const { ws } of this.sockets.values()) {
			try { ws.close(1001, "server-shutdown"); } catch { /* ignore */ }
		}
		this.sockets.clear();
	}
}
