import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as pty from "node-pty";
import { envWithLocalPath, findPi } from "./local-env.ts";
import { MAX_AGENT_RETRIES, retryDelayMs } from "./retry-policy.ts";
import { prepareSessionWorkspace, sessionWorkspaceInstruction } from "./session-workspace.ts";
import {
	classifyTerminalSubmission,
	MAX_RELIABLE_TERMINAL_INPUT_BYTES,
	type TerminalSubmissionKind,
} from "./terminal-input-protocol.ts";

/**
 * 用 --ignore-scripts 装 node-pty 时，其 postinstall 被跳过，prebuild 的 spawn-helper
 * 没有可执行位 → posix_spawnp failed。运行时幂等补上 +x。
 */
function ensureSpawnHelperExec(): void {
	if (process.platform === "win32") return;
	try {
		const req = createRequire(import.meta.url);
		const root = dirname(dirname(req.resolve("node-pty"))); // .../node-pty/lib/index.js -> .../node-pty
		const helper = join(root, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper");
		if ((statSync(helper).mode & 0o111) === 0) chmodSync(helper, 0o755);
	} catch {
		/* 不同安装布局或已可执行：忽略 */
	}
}

/**
 * 在伪终端里跑【真实交互式 pi】——执行端保持 100% 原生 TUI 交互。
 * 用一个专属空 session-dir，监督端只需 tail 这个目录里出现的 jsonl 即可旁观，
 * 完全不介入用户 ↔ pi 的交互。
 */
export interface PtyExec {
	pty: pty.IPty;
	sessionDir: string;
	/** 本会话独占的文件产出目录；旧会话无工作区时等于项目 cwd。 */
	workspaceDir: string;
	/** 会话 id（目录名）。历史条目记它，之后点历史能把当时的聊天记录调出来。 */
	sessionId: string;
}

/**
 * A session directory is also the isolation key for supervisor state, history,
 * and task evidence. Time alone collides when two browser tabs create a run in
 * the same millisecond, so keep the readable time prefix but add a UUID.
 */
function createSessionId(): string {
	return `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
}

export function spawnPiPty(opts: {
	cwd: string;
	cols?: number;
	rows?: number;
	provider?: string;
	/** 追加到执行端系统提示（质量纪律——运动员也要带尺子，不能只武装裁判）。 */
	appendSystemPrompt?: string;
	/** 续接旧会话：传历史条目的 session id，pi 会带着当时的完整上下文继续聊。 */
	resumeSessionId?: string;
	/** 由进程恢复器预分配的新会话 id；不表示续接旧会话。 */
	sessionId?: string;
	extraArgs?: string[];
}): PtyExec {
	ensureSpawnHelperExec();
	// 会话落在项目里（不是系统临时目录）——重启不丢，历史才能"点开还在、接着聊"
	const sessionId = opts.resumeSessionId || opts.sessionId || createSessionId();
	const sessionDir = join(opts.cwd, ".goal-mode-pi", "sessions", sessionId);
	mkdirSync(sessionDir, { recursive: true });
	const workspaceDir = prepareSessionWorkspace(opts.cwd, sessionId, {
		resumeExistingSession: !!opts.resumeSessionId,
	});
	// --offline 只关"启动期网络操作"（更新检查横幅），不影响运行时联网工具；让终端一开局更干净
	// Skill 与可选扩展工具仍全部可发现、可激活，但不再把几百个 Skill 正文和
	// 所有可选工具 schema 塞进每次模型请求。思维链扩展提供常驻搜索/激活入口。
	const args = [
		"--session-dir", sessionDir,
		"--offline",
		"--no-skills",
	];
	if (opts.resumeSessionId) args.push("--continue"); // 续接该目录里最近的会话
	const workspaceInstruction = sessionWorkspaceInstruction(opts.cwd, workspaceDir);
	const appendedPrompt = [opts.appendSystemPrompt, workspaceInstruction].filter(Boolean).join("\n\n");
	if (appendedPrompt) args.push("--append-system-prompt", appendedPrompt);
	// 思维链插件：复杂产出前先画图是必然过程（工具层强制），两个执行端入口都自动带上
	const thinkingExt = join(dirname(fileURLToPath(import.meta.url)), "thinking-chain-extension.ts");
	if (existsSync(thinkingExt)) args.push("--extension", thinkingExt);
	if (opts.provider) args.push("--provider", opts.provider);
	if (opts.extraArgs) args.push(...opts.extraArgs);

	const childEnv = envWithLocalPath();
	const retryPreload = join(dirname(fileURLToPath(import.meta.url)), "pi-retry-preload.mjs");
	if (existsSync(retryPreload)) {
		const importOption = `--import=${pathToFileURL(retryPreload).href}`;
		if (!childEnv.NODE_OPTIONS?.includes(importOption)) childEnv.NODE_OPTIONS = [childEnv.NODE_OPTIONS, importOption].filter(Boolean).join(" ");
		childEnv.GOAL_MODE_PI_RETRY_POLICY = "1";
	}
	childEnv.GOAL_MODE_PI_PROJECT_CWD = opts.cwd;
	childEnv.GOAL_MODE_PI_SESSION_WORKSPACE = workspaceDir;
	const proc = pty.spawn(findPi(), args, {
		name: "xterm-256color",
		cols: opts.cols ?? 100,
		rows: opts.rows ?? 30,
		cwd: workspaceDir,
		env: childEnv, // .app 启动时 PATH 精简，还原后 pi 才能找到它的依赖
	});
	return { pty: proc, sessionDir, workspaceDir, sessionId };
}

export interface RecoveringPty {
	/** true 表示文本已写入当前 PTY，或完整进入可恢复缓冲。 */
	write(data: string): boolean;
	/** 可靠协议专用：只有真正写入当前 PTY 才返回 true，绝不复制到另一层内存缓冲。 */
	writeReliable(data: string): boolean;
	resize(cols: number, rows: number): void;
	kill(signal?: string): void;
	onData(listener: (data: string) => void): { dispose(): void };
	onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
	/** 缓冲腾出空间或恢复进程重新可写时通知宿主重试尚未 ACK 的可靠帧。 */
	onWritable(listener: () => void): { dispose(): void };
}

export interface RecoveringPtyExec {
	pty: RecoveringPty;
	sessionDir: string;
	workspaceDir: string;
	sessionId: string;
	hasTurnInFlight(): boolean;
	/** 已真实写入 PTY 的最近提交；空提交和本地命令也计数，供宿主建立分类屏障。 */
	submissionState(): { version: number; kind: TerminalSubmissionKind };
	/** 只返回尚未写入任何 PTY 的输入；可安全转移到新的 WebSocket wrapper。 */
	pendingInput(): string;
	/** 已写入旧 PTY、但尚未按 Enter 提交的原始编辑序列；换 owner 时必须重放到新 PTY。 */
	pendingEditorInput(): string;
	/**
	 * 清除只含终端控制序列、没有真实文字的未知编辑态。
	 * 返回 true 表示已向当前 PTY 写入 Ctrl-U；真实用户文字和 TUI 状态永远不会被清除。
	 */
	clearControlOnlyEditorInput(): boolean;
	/** 终止当前 PTY/进程组并等待退出；false 表示未确认终止，宿主不得启动同 session 新进程。 */
	stopAndWait(timeoutMs?: number): Promise<boolean>;
	/** 一轮真实完成后清零进程级恢复预算。 */
	markStable(): void;
	/** SessionWatch 看到真实 user message 后校正历史导航等无法从按键镜像确认的 turn。 */
	markTurnInFlight(): void;
	/** 仅撤销对应 unknown 提交的推测恢复态；已确认任务和其它提交不受影响。 */
	clearSpeculativeTurn(submissionVersion: number): void;
}

export interface ProcessGroupOps {
	/** 只能向由当前 PTY pid 捕获的进程组发信号。 */
	signal(groupId: number, signal: NodeJS.Signals): void;
	/** true 表示该进程组仍存在；无法确认时应保守返回 true。 */
	isAlive(groupId: number): boolean;
}

export type RecoveringPiPtyOptions = Parameters<typeof spawnPiPty>[0] & {
	/** 测试/宿主可注入进程工厂；生产默认使用 spawnPiPty。 */
	spawnFactory?: (options: Parameters<typeof spawnPiPty>[0]) => PtyExec;
	maxRestarts?: number;
	restartBaseDelayMs?: number;
	restartMaxDelayMs?: number;
	resumeDelayMs?: number;
	resumePrompt?: string;
	/** 宿主连接断线换了新 PTY 时，续接旧连接中确实未完成的 turn。 */
	initialTurnInFlight?: boolean;
	/** 宿主连接换代时转移的、确定尚未写入旧 PTY 的输入。 */
	initialPendingInput?: string;
	/** 测试注入点；生产默认使用 process.kill(-pgid, signal/0)。 */
	processGroupOps?: ProcessGroupOps;
	/** 已退出 leader 的子进程组接收 SIGHUP 后的温和退出窗口。 */
	processGroupGraceMs?: number;
	/** SIGKILL 后确认进程组已消失的等待窗口。 */
	processGroupForceWaitMs?: number;
	onRestartWait?: (delayMs: number, attempt: number, error: string) => void;
	onRestarted?: (attempt: number) => void;
	onRestartsExhausted?: (attempts: number, error: string) => void;
}

/**
 * 给原生 Pi TUI 加一层进程生命周期恢复。
 *
 * 模型请求仍由 Pi 自己和上层终端错误恢复器处理；这里只处理 Pi 进程异常退出。
 * 恢复时始终 --continue 同一 session，且发送“核对后续跑”提示，不重放原始用户输入，
 * 避免在文件/API 写入已经成功但最终回复尚未落盘时制造重复副作用。
 */
export function spawnRecoveringPiPty(opts: RecoveringPiPtyOptions): RecoveringPtyExec {
	const {
		spawnFactory = spawnPiPty,
		maxRestarts = MAX_AGENT_RETRIES,
		restartBaseDelayMs = 1_000,
		restartMaxDelayMs = 16_000,
		resumeDelayMs = 1_000,
		resumePrompt = "【系统故障恢复】执行进程刚刚异常中断。请先核对当前文件、任务账本和外部写入是否已生效，再从尚未完成的位置继续；不要原样重复已经成功的操作。",
		initialTurnInFlight = false,
		initialPendingInput = "",
		processGroupOps,
		processGroupGraceMs = 1_000,
		processGroupForceWaitMs = 1_000,
		onRestartWait,
		onRestarted,
		onRestartsExhausted,
		...spawnOptions
	} = opts;
	if (Buffer.byteLength(initialPendingInput) > MAX_RELIABLE_TERMINAL_INPUT_BYTES) {
		throw new Error(`初始待交接输入超过 ${MAX_RELIABLE_TERMINAL_INPUT_BYTES} 字节，拒绝静默截断`);
	}
	// 先固定会话 id，这样首次 pty.spawn 同步抛错时也能在不改变
	// spawnRecoveringPiPty 同步 API 的前提下，续接同一目录完成后续 20 次尝试。
	const allocatedSessionId = spawnOptions.resumeSessionId || spawnOptions.sessionId || createSessionId();
	const allocatedSessionDir = join(spawnOptions.cwd, ".goal-mode-pi", "sessions", allocatedSessionId);
	const allocatedWorkspaceDir = spawnOptions.resumeSessionId
		? prepareSessionWorkspace(spawnOptions.cwd, allocatedSessionId, { resumeExistingSession: true })
		: prepareSessionWorkspace(spawnOptions.cwd, allocatedSessionId);
	let first: PtyExec | undefined;
	let initialSpawnError: unknown;
	try {
		first = spawnFactory({ ...spawnOptions, sessionId: allocatedSessionId });
	} catch (error) {
		initialSpawnError = error;
	}
	const stableSessionId = first?.sessionId ?? allocatedSessionId;
	const stableSessionDir = first?.sessionDir ?? allocatedSessionDir;
	const stableWorkspaceDir = first?.workspaceDir ?? allocatedWorkspaceDir;
	const dataListeners = new Set<(data: string) => void>();
	const exitListeners = new Set<(event: { exitCode: number; signal?: number }) => void>();
	const writableListeners = new Set<() => void>();
	let current: pty.IPty | undefined = first?.pty;
	let acceptingInput = !!current && !initialTurnInFlight;
	let hasStartedProcess = !!first;
	let currentGeneration = 0;
	let stopped = false;
	let finalized = false;
	let finalEvent: { exitCode: number; signal?: number } | undefined;
	let restartAttempts = 0;
	let restartTimer: ReturnType<typeof setTimeout> | undefined;
	let resumeTimer: ReturnType<typeof setTimeout> | undefined;
	let lastCols = spawnOptions.cols ?? 100;
	let lastRows = spawnOptions.rows ?? 30;
	let pendingInput = String(initialPendingInput);
	let confirmedTurnInFlight = initialTurnInFlight;
	const speculativeTurnVersions = new Set<number>();
	let turnInFlight = initialTurnInFlight;
	let recoveryPending = initialTurnInFlight;
	let deliveredEditorText = "";
	let replayEditorInput = "";
	let bracketedPaste = false;
	let pendingEscapeSequence = "";
	let skipPasteLineFeed = false;
	let deliveredSubmissionVersion = 0;
	let latestSubmissionKind: TerminalSubmissionKind = "empty";
	let editorStateUnknown = false;
	const refreshTurnInFlight = (): void => {
		turnInFlight = confirmedTurnInFlight || speculativeTurnVersions.size > 0;
	};
	const groupOps: ProcessGroupOps = processGroupOps ?? {
		signal(groupId, signal) {
			process.kill(-groupId, signal);
		},
		isAlive(groupId) {
			try {
				process.kill(-groupId, 0);
				return true;
			} catch (error) {
				// ESRCH 是唯一能确认“组已不存在”的结果；EPERM/未知错误均保守视为存活。
				return !error || typeof error !== "object" || (error as NodeJS.ErrnoException).code !== "ESRCH";
			}
		},
	};
	const processGroupId = (proc: pty.IPty | undefined): number | undefined => {
		// Windows 生产没有 POSIX 进程组；显式注入的假实现仍可跨平台验证状态机。
		if ((process.platform === "win32" && !processGroupOps) || !proc || !Number.isSafeInteger(proc.pid) || proc.pid <= 0) return undefined;
		return proc.pid;
	};
	type OwnedProcessGroup = {
		gentleSignaled: boolean;
		forceSignaled: boolean;
		cleanupPromise?: Promise<boolean>;
	};
	const ownedProcessGroups = new Map<number, OwnedProcessGroup>();
	const groupGraceMs = Math.max(0, Number.isFinite(processGroupGraceMs) ? processGroupGraceMs : 1_000);
	const groupForceWaitMs = Math.max(0, Number.isFinite(processGroupForceWaitMs) ? processGroupForceWaitMs : 1_000);
	const registerProcessGroup = (groupId: number | undefined): void => {
		if (groupId !== undefined && !ownedProcessGroups.has(groupId)) {
			ownedProcessGroups.set(groupId, { gentleSignaled: false, forceSignaled: false });
		}
	};
	const groupIsAlive = (groupId: number): boolean => {
		try {
			const alive = groupOps.isAlive(groupId);
			if (!alive) ownedProcessGroups.delete(groupId);
			return alive;
		} catch {
			return true;
		}
	};
	const signalOwnedProcessGroup = (groupId: number, signal: NodeJS.Signals): boolean => {
		const state = ownedProcessGroups.get(groupId);
		if (!state) return false;
		const key = signal === "SIGKILL" ? "forceSignaled" : "gentleSignaled";
		if (state[key]) return true;
		// 先记录再发信号：测试注入/系统回调可能同步触发 leader onExit，不能重入发两次。
		state[key] = true;
		try {
			groupOps.signal(groupId, signal);
			return true;
		} catch {
			return false;
		}
	};
	const signalAllOwnedProcessGroups = (signal: NodeJS.Signals): boolean => {
		let signaled = false;
		for (const groupId of [...ownedProcessGroups.keys()]) {
			if (!groupIsAlive(groupId)) continue;
			signaled = signalOwnedProcessGroup(groupId, signal) || signaled;
		}
		return signaled;
	};
	const waitForProcessGroupGone = async (groupId: number, timeoutMs: number): Promise<boolean> => {
		const timeout = Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 0);
		const deadline = Date.now() + timeout;
		for (;;) {
			if (!groupIsAlive(groupId)) return true;
			const remaining = deadline - Date.now();
			if (remaining <= 0) return false;
			await new Promise<void>((resolve) => setTimeout(resolve, Math.min(25, remaining)));
		}
	};
	const terminateOwnedProcessGroup = (groupId: number): Promise<boolean> => {
		const state = ownedProcessGroups.get(groupId);
		if (!state || !groupIsAlive(groupId)) return Promise.resolve(true);
		if (state.cleanupPromise) return state.cleanupPromise;
		const cleanupPromise = (async () => {
			signalOwnedProcessGroup(groupId, "SIGHUP");
			if (await waitForProcessGroupGone(groupId, groupGraceMs)) return true;
			signalOwnedProcessGroup(groupId, "SIGKILL");
			return waitForProcessGroupGone(groupId, groupForceWaitMs);
		})();
		state.cleanupPromise = cleanupPromise;
		return cleanupPromise;
	};
	const terminateAllOwnedProcessGroups = async (): Promise<boolean> => {
		const groupIds = [...ownedProcessGroups.keys()];
		if (groupIds.length === 0) return true;
		const results = await Promise.all(groupIds.map((groupId) => terminateOwnedProcessGroup(groupId)));
		return results.every(Boolean);
	};
	const allOwnedProcessGroupsGone = (): boolean => {
		for (const groupId of [...ownedProcessGroups.keys()]) {
			if (groupIsAlive(groupId)) return false;
		}
		return true;
	};
	const deleteLastCodePoint = (text: string): string => Array.from(text).slice(0, -1).join("");
	const BRACKETED_PASTE_START = "\x1b[200~";
	const BRACKETED_PASTE_END = "\x1b[201~";
	const consumeEditorCharacter = (char: string): boolean => {
		if (bracketedPaste) {
			if (char === "\r") {
				deliveredEditorText += "\n";
				skipPasteLineFeed = true;
			} else if (char === "\n") {
				if (skipPasteLineFeed) skipPasteLineFeed = false;
				else deliveredEditorText += "\n";
			} else {
				skipPasteLineFeed = false;
				if (char >= " ") deliveredEditorText += char;
			}
			return false;
		}
		skipPasteLineFeed = false;
		if (char === "\r" || char === "\n") {
			latestSubmissionKind = classifyTerminalSubmission(deliveredEditorText, editorStateUnknown);
			deliveredEditorText = "";
			replayEditorInput = "";
			deliveredSubmissionVersion++;
			// 本地 /settings、/model 等可能打开可搜索 overlay；其中的 Enter
			// 只是选择，不是 prompt。保持 unknown，直到 Esc 或真实 user-task
			// 校正，避免把 selector 搜索词永久登记成 ordinary 在途任务。
			editorStateUnknown = latestSubmissionKind === "tui" || latestSubmissionKind === "unknown";
			if (latestSubmissionKind === "ordinary") confirmedTurnInFlight = true;
			else if (latestSubmissionKind === "unknown") speculativeTurnVersions.add(deliveredSubmissionVersion);
			refreshTurnInFlight();
			return latestSubmissionKind === "ordinary" || latestSubmissionKind === "unknown";
		}
		if (char === "\x7f" || char === "\b") {
			deliveredEditorText = deleteLastCodePoint(deliveredEditorText);
		} else if (char === "\x15") {
			replayEditorInput = "";
			deliveredEditorText = ""; // Ctrl-U 只清当前输入；在 selector 中不会退出 overlay
		} else if (char === "\x03") {
			replayEditorInput = "";
			deliveredEditorText = ""; // Ctrl-C 回到主输入流
			editorStateUnknown = false;
		} else if (char === "\x17") {
			deliveredEditorText = deliveredEditorText.replace(/\s*\S+\s*$/, ""); // Ctrl-W
		} else if (char === "\t" || char >= " ") {
			deliveredEditorText += char;
		}
		return false;
	};
	/**
	 * 只在 Pi 真正收到一条普通 prompt 的提交键时返回 true。
	 * 这不是完整的终端编辑器；它只镜像判断空 Enter、Pi 内置命令和普通 prompt 所需的最小状态。
	 * escape 状态必须跨 write 保留：WebSocket/恢复交接可以把 bracketed-paste
	 * 的 6 字节边界拆开，但底层 PTY 仍会把它们视为同一条字节流。
	 */
	const noteDeliveredInput = (data: string): boolean => {
		let startsTurn = false;
		for (const char of data) {
			replayEditorInput += char;
			if (!pendingEscapeSequence) {
				if (char === "\x1b") pendingEscapeSequence = char;
				else if (consumeEditorCharacter(char)) startsTurn = true;
				continue;
			}

			pendingEscapeSequence += char;
			if (bracketedPaste) {
				if (pendingEscapeSequence === BRACKETED_PASTE_END) {
					pendingEscapeSequence = "";
					bracketedPaste = false;
					skipPasteLineFeed = false;
					continue;
				}
				if (BRACKETED_PASTE_END.startsWith(pendingEscapeSequence)) continue;
				// 粘贴正文里的非结束 ESC 序列仍是正文；ESC 本身不可见，
				// 其余字节按普通粘贴内容消费。
				const literal = pendingEscapeSequence.slice(1);
				pendingEscapeSequence = "";
				for (const pendingChar of literal) consumeEditorCharacter(pendingChar);
				continue;
			}

			if (pendingEscapeSequence === BRACKETED_PASTE_START) {
				pendingEscapeSequence = "";
				bracketedPaste = true;
				skipPasteLineFeed = false;
				continue;
			}
			if (pendingEscapeSequence.startsWith("\x1b[") && pendingEscapeSequence.length > 2) {
				// CSI 在最终字节（0x40-0x7e）到达前跨 write 保留。
				if (/[\x40-\x7e]/.test(char)) {
					pendingEscapeSequence = "";
					editorStateUnknown = true; // 光标/历史/Shift+Enter 后镜像文本不再足以分类
				}
				continue;
			}
			if (pendingEscapeSequence.startsWith("\x1bO")) {
				if (pendingEscapeSequence.length >= 3) {
					pendingEscapeSequence = ""; // SS3
					editorStateUnknown = true;
				}
				continue;
			}
			if (pendingEscapeSequence === "\x1b" || pendingEscapeSequence === "\x1b[") continue;
			// Alt+普通字符：ESC 是控制键，后续字符仍按编辑文本处理。
			const literal = pendingEscapeSequence.slice(1);
			pendingEscapeSequence = "";
			editorStateUnknown = true;
			for (const pendingChar of literal) {
				if (consumeEditorCharacter(pendingChar)) startsTurn = true;
			}
		}
		return startsTurn;
	};
	const notify = (callback: (() => void) | undefined): void => {
		try {
			callback?.();
		} catch {
			// 生命周期通知只是观测钩子，绝不能改变进程所有权或打断恢复状态机。
		}
	};
	const notifyWritable = (): void => {
		for (const listener of writableListeners) notify(listener);
	};

	const resumeCurrentTurn = (): void => {
		if (stopped || finalized || !current) return;
		acceptingInput = true;
		const queued = pendingInput;
		pendingInput = "";
		// 恢复指令和断线期用户输入必须是两条有序通道：先单独提交恢复轮，
		// 再把用户输入交给 Pi 的 follow-up 队列。否则一个字符或 Enter 就会取代/篡改恢复指令。
		if (recoveryPending && turnInFlight) current.write(`${resumePrompt}\r`);
		recoveryPending = false;
		if (queued) {
			current.write(queued);
			// 只有真正交给 PTY 的普通 prompt 提交键才代表在途 turn。
			noteDeliveredInput(queued);
		}
		// pendingInput 已完整交给当前 PTY；宿主现在可以继续灌入仍在 handoff
		// 中等待 ACK 的帧，不能要求客户端额外发一帧来“碰醒”恢复。
		notifyWritable();
	};

	const finalExit = (event: { exitCode: number; signal?: number }): void => {
		if (finalized) return;
		finalized = true;
		finalEvent = event;
		if (restartTimer) clearTimeout(restartTimer);
		if (resumeTimer) clearTimeout(resumeTimer);
		for (const listener of exitListeners) {
			try { listener(event); } catch { /* 观察者异常不能阻止其他退出监听器 */ }
		}
	};

	const scheduleRestart = (event: { exitCode: number; signal?: number }, error: string): void => {
		if (stopped) return finalExit(event);
		if (restartAttempts >= Math.max(0, Math.floor(maxRestarts))) {
			notify(() => onRestartsExhausted?.(restartAttempts, error));
			return finalExit(event);
		}
		const attempt = ++restartAttempts;
		const delayMs = retryDelayMs(attempt, "transient", {
			transientBaseDelayMs: restartBaseDelayMs,
			transientMaxDelayMs: restartMaxDelayMs,
		});
		notify(() => onRestartWait?.(delayMs, attempt, error));
		restartTimer = setTimeout(() => {
			restartTimer = undefined;
			if (stopped || finalized) return;
			try {
				const shouldContinue = hasStartedProcess || !!spawnOptions.resumeSessionId;
				const next = spawnFactory({
					...spawnOptions,
					cols: lastCols,
					rows: lastRows,
					// 首次 spawn 根本没成功时，仍是“创建这个预分配 id”；
					// 只有真起过进程或本来就在续接旧会话时才 --continue。
					sessionId: shouldContinue ? undefined : stableSessionId,
					resumeSessionId: shouldContinue ? stableSessionId : undefined,
				});
				current = next.pty;
				hasStartedProcess = true;
				acceptingInput = false;
				attach(next.pty);
				notify(() => onRestarted?.(attempt));
				resumeTimer = setTimeout(() => {
					resumeTimer = undefined;
					resumeCurrentTurn();
				}, Math.max(0, resumeDelayMs));
			} catch (cause) {
				current = undefined;
				scheduleRestart(event, cause instanceof Error ? cause.message : String(cause));
			}
		}, delayMs);
	};

	const attach = (proc: pty.IPty): void => {
		const generation = ++currentGeneration;
		const ownedGroupId = processGroupId(proc);
		registerProcessGroup(ownedGroupId);
		proc.onData((data) => {
			if (generation !== currentGeneration || stopped || finalized) return;
			for (const listener of dataListeners) {
				try { listener(data); } catch { /* 观察者异常不能破坏 PTY 状态机 */ }
			}
		});
		proc.onExit((event) => {
			if (generation !== currentGeneration || finalized) return;
			// 先退休这一代：迟到 data/重复 exit 均无权再广播或安排第二个 timer。
			currentGeneration++;
			if (resumeTimer) clearTimeout(resumeTimer);
			resumeTimer = undefined;
			current = undefined;
			acceptingInput = false;
			deliveredEditorText = "";
			bracketedPaste = false;
			pendingEscapeSequence = "";
			skipPasteLineFeed = false;
			editorStateUnknown = false;
			// PTY 退出会丢掉屏幕里的未提交编辑态。把精确按键序列移回待写缓冲，
			// 新进程续接后重放；它没有 Enter，因此不会重复提交任何任务。
			if (replayEditorInput) {
				pendingInput = `${replayEditorInput}${pendingInput}`;
				replayEditorInput = "";
			}
			recoveryPending = turnInFlight;
			// leader 退出不代表它启动的工具子进程已退出。任何新 Pi spawn
			// 都必须先跨过这个进程组清理屏障，否则同 session 可能双写。
			void (async () => {
				const groupsStopped = await terminateAllOwnedProcessGroups();
				if (!groupsStopped) {
					const detail = `Pi 退出后的工具子进程组未能安全终止（pgid=${ownedGroupId ?? "unknown"}）`;
					notify(() => onRestartsExhausted?.(restartAttempts, detail));
					finalExit(event);
					return;
				}
				if (stopped || event.exitCode === 0) {
					finalExit(event);
					return;
				}
				const detail = `Pi 异常退出（code=${event.exitCode}${event.signal ? `, signal=${event.signal}` : ""}）`;
				scheduleRestart(event, detail);
			})();
		});
	};
	if (first) attach(first.pty);
	if ((turnInFlight || pendingInput) && current) {
		acceptingInput = false;
		resumeTimer = setTimeout(() => {
			resumeTimer = undefined;
			resumeCurrentTurn();
		}, Math.max(0, resumeDelayMs));
	}

	const handle: RecoveringPty = {
		write(data) {
			if (stopped || finalized) return false;
			if (data === "\x1b") {
				// 断线期 Esc 表示用户撤销整个未完成 turn：既不能重启恢复轮，
				// 也不能在新进程上线后偷偷提交之前缓冲的 Enter/文本。
				confirmedTurnInFlight = false;
				speculativeTurnVersions.clear();
				turnInFlight = false;
				recoveryPending = false;
				pendingInput = "";
				deliveredEditorText = "";
				replayEditorInput = "";
				bracketedPaste = false;
				pendingEscapeSequence = "";
				skipPasteLineFeed = false;
				editorStateUnknown = false;
				if (current && acceptingInput) current.write(data);
				notifyWritable();
				return true;
			}
			if (current && acceptingInput) {
				current.write(data);
				noteDeliveredInput(data);
				return true;
			}
			const nextPendingInput = `${pendingInput}${data}`;
			if (Buffer.byteLength(nextPendingInput) > MAX_RELIABLE_TERMINAL_INPUT_BYTES) return false;
			pendingInput = nextPendingInput;
			return true;
		},
		writeReliable(data) {
			if (stopped || finalized) return false;
			if (data === "\x1b") {
				confirmedTurnInFlight = false;
				speculativeTurnVersions.clear();
				turnInFlight = false;
				recoveryPending = false;
				pendingInput = "";
				deliveredEditorText = "";
				replayEditorInput = "";
				bracketedPaste = false;
				pendingEscapeSequence = "";
				skipPasteLineFeed = false;
				editorStateUnknown = false;
				if (current && acceptingInput) current.write(data);
				notifyWritable();
				return true;
			}
			if (!current || !acceptingInput) return false;
			current.write(data);
			noteDeliveredInput(data);
			return true;
		},
		resize(cols, rows) {
			lastCols = Math.max(1, Math.floor(cols));
			lastRows = Math.max(1, Math.floor(rows));
			current?.resize(lastCols, lastRows);
		},
		kill(signal = "SIGHUP") {
			if (stopped || finalized) return;
			stopped = true;
			if (restartTimer) clearTimeout(restartTimer);
			if (resumeTimer) clearTimeout(resumeTimer);
			const proc = current;
			const groupId = processGroupId(proc);
			registerProcessGroup(groupId);
			const signaledCurrentGroup = groupId !== undefined
				&& groupIsAlive(groupId)
				&& signalOwnedProcessGroup(groupId, signal as NodeJS.Signals);
			signalAllOwnedProcessGroups(signal as NodeJS.Signals);
			if (proc) {
				try {
					// forkpty 的子进程通常是自己的进程组；优先连同仍在跑的工具一起终止。
					if (!signaledCurrentGroup) proc.kill(signal);
				} catch {
					try { proc.kill(signal); } catch { /* 等 stopAndWait 的强制终止兜底 */ }
				}
			}
			else if (ownedProcessGroups.size === 0) finalExit({ exitCode: 0, signal: 15 });
			else {
				void terminateAllOwnedProcessGroups().then((groupsStopped) => {
					if (groupsStopped && !finalized) finalExit({ exitCode: 0, signal: 15 });
				});
			}
		},
		onData(listener) {
			dataListeners.add(listener);
			return { dispose: () => dataListeners.delete(listener) };
		},
		onExit(listener) {
			if (finalEvent) {
				queueMicrotask(() => listener(finalEvent!));
				return { dispose: () => undefined };
			}
			exitListeners.add(listener);
			return { dispose: () => exitListeners.delete(listener) };
		},
		onWritable(listener) {
			writableListeners.add(listener);
			return { dispose: () => writableListeners.delete(listener) };
		},
	};

	const waitForTermination = async (timeoutMs: number): Promise<boolean> => {
		const timeout = Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 0);
		const deadline = Date.now() + timeout;
		for (;;) {
			// 组消失但 PTY onExit 尚未到达时也不提前放行；两个条件必须同时成立。
			if (finalized && allOwnedProcessGroupsGone()) return true;
			const remaining = deadline - Date.now();
			if (remaining <= 0) return false;
			await new Promise<void>((resolve) => setTimeout(resolve, Math.min(25, remaining)));
		}
	};
	let stopPromise: Promise<boolean> | undefined;
	const stopAndWait = (timeoutMs = 2_000): Promise<boolean> => {
		if (stopPromise) return stopPromise;
		stopPromise = (async () => {
			// onExit 会清空 current，但 attach 已持久登记每一代 pgid；这里再捕获一次仅作防御。
			const leader = current;
			const groupId = processGroupId(leader);
			registerProcessGroup(groupId);
			// 即使 leader 早已退出/finalized，仍要向所有历史登记的存活组发温和信号。
			signalAllOwnedProcessGroups("SIGHUP");
			handle.kill("SIGHUP");
			if (await waitForTermination(timeoutMs)) return true;
			try {
				const signaledGroups = signalAllOwnedProcessGroups("SIGKILL");
				if (!signaledGroups && !finalized) leader?.kill("SIGKILL");
			} catch {
				try { if (!finalized) leader?.kill("SIGKILL"); } catch { /* report false below */ }
			}
			return waitForTermination(Math.min(1_000, Math.max(100, timeoutMs)));
		})();
		return stopPromise;
	};

	if (initialSpawnError !== undefined) {
		const message = initialSpawnError instanceof Error ? initialSpawnError.message : String(initialSpawnError);
		scheduleRestart({ exitCode: 1 }, message || "Pi 初始进程启动失败");
	}

	return {
		pty: handle,
		sessionDir: stableSessionDir,
		workspaceDir: stableWorkspaceDir,
		sessionId: stableSessionId,
		hasTurnInFlight() {
			return turnInFlight;
		},
		submissionState() {
			return { version: deliveredSubmissionVersion, kind: latestSubmissionKind };
		},
		pendingInput() {
			return pendingInput;
		},
		pendingEditorInput() {
			return replayEditorInput;
		},
		clearControlOnlyEditorInput() {
			if (
				stopped
				|| finalized
				|| !current
				|| !acceptingInput
				|| turnInFlight
				|| !replayEditorInput
				|| deliveredEditorText
				|| !editorStateUnknown
				|| pendingEscapeSequence
				|| bracketedPaste
				|| latestSubmissionKind === "tui"
				|| latestSubmissionKind === "unknown"
			) return false;
			current.write("\x15");
			replayEditorInput = "";
			deliveredEditorText = "";
			bracketedPaste = false;
			pendingEscapeSequence = "";
			skipPasteLineFeed = false;
			editorStateUnknown = false;
			return true;
		},
		stopAndWait,
		markStable() {
			restartAttempts = 0;
			confirmedTurnInFlight = false;
			speculativeTurnVersions.clear();
			refreshTurnInFlight();
			recoveryPending = false;
		},
		markTurnInFlight() {
			confirmedTurnInFlight = true;
			// SessionWatch 已证明这次提交进入了真实 agent turn；此后 Pi 回到
			// 主输入流，不再沿用历史导航/TUI overlay 的不确定编辑态或分类。
			editorStateUnknown = false;
			latestSubmissionKind = "ordinary";
			refreshTurnInFlight();
		},
		clearSpeculativeTurn(submissionVersion) {
			if (!speculativeTurnVersions.delete(submissionVersion)) return;
			refreshTurnInFlight();
			if (!turnInFlight) recoveryPending = false;
		},
	};
}
