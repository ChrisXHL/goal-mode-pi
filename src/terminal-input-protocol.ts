export const TERMINAL_INPUT_PROTOCOL = "goal-mode-pi-terminal-v1";
// RecoveringPty、跨连接 handoff 与旧版未编号缓冲都以 64 KiB 为原子输入上限。
export const MAX_RELIABLE_TERMINAL_INPUT_BYTES = 65_536;

export type TerminalSubmissionKind = "ordinary" | "shell" | "tui" | "empty" | "unknown";

const TUI_ONLY_COMMANDS = new Set([
	"/settings", "/scoped-models", "/model", "/export", "/import", "/share", "/copy", "/name",
	"/session", "/changelog", "/hotkeys", "/fork", "/clone", "/tree", "/trust", "/login", "/logout",
	"/new", "/compact", "/reload", "/debug", "/arminsayshi", "/dementedelves", "/resume", "/quit",
]);

/** 与 Pi interactive-mode 的提交分流保持一致；unknown 表示光标/历史键令镜像文本不再可靠。 */
export function classifyTerminalSubmission(text: string, editorStateUnknown = false): TerminalSubmissionKind {
	if (editorStateUnknown) return "unknown";
	const submitted = text.trim();
	if (!submitted) return "empty";
	if (submitted.startsWith("!")) return "shell";
	const command = submitted.split(/\s+/, 1)[0] ?? "";
	if (TUI_ONLY_COMMANDS.has(command)) return "tui";
	// 其它 /command 可能是 Skill/扩展（会触发 agent），也可能只在 TUI
	// 本地处理；必须等 Pi 的真实 session 事件分类，不能从按键镜像猜。
	if (command.startsWith("/")) return "unknown";
	return "ordinary";
}

export function assertReliableTerminalInputSize(value: string): void {
	const bytes = Buffer.byteLength(value);
	if (bytes > MAX_RELIABLE_TERMINAL_INPUT_BYTES) {
		throw new Error(`单条普通会话消息不能超过 ${MAX_RELIABLE_TERMINAL_INPUT_BYTES} 字节（当前 ${bytes} 字节）`);
	}
}

/** bracketed-paste 起止序列各 6 字节，提交回车 1 字节。 */
export function assertReliableTerminalMessageSize(message: string): void {
	assertReliableTerminalInputSize(message + "x".repeat(13));
}
