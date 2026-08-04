import { createReadStream, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { visibleUserText } from "./session-watch.ts";

export type TranscriptMessage = { role: "user" | "assistant"; text: string; tools: number };
export type TranscriptPage = { messages: TranscriptMessage[]; before: number | null; total: number };
type TranscriptCacheEntry = { signature: string; messages: TranscriptMessage[]; bytes: number };

export function sessionFiles(cwd: string, id: string): string[] | null {
	if (!/^[\w.-]+$/.test(id)) return null;
	const dir = join(cwd, ".goal-mode-pi", "sessions", id);
	if (!existsSync(dir)) return null;
	return readdirSync(dir)
		.filter((f) => f.endsWith(".jsonl"))
		.map((f) => join(dir, f))
		.sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);
}

function appendTranscriptLine(line: string, msgs: TranscriptMessage[]): void {
	if (!line.trim()) return;
	let o: { type?: string; message?: { role?: string; content?: Array<{ type?: string; text?: string }> } };
	try { o = JSON.parse(line); } catch { return; }
	if (o.type !== "message" || !o.message) return;
	const { role, content = [] } = o.message;
	if (role !== "user" && role !== "assistant") return;
	const rawText = content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
	const text = role === "user" ? visibleUserText(rawText) : rawText.trim();
	const tools = content.filter((c) => c.type === "toolCall").length;
	if (!text && !tools) return;
	const last = msgs[msgs.length - 1];
	if (last && last.role === role && role === "assistant") {
		last.text += text ? (last.text ? "\n" : "") + text : "";
		last.tools += tools;
	} else msgs.push({ role, text, tools });
}

function appendTranscriptLines(lines: string[], msgs: TranscriptMessage[]): void {
	for (const line of lines) appendTranscriptLine(line, msgs);
}

export function parseTranscriptLines(lines: string[]): TranscriptMessage[] {
	const msgs: TranscriptMessage[] = [];
	appendTranscriptLines(lines, msgs);
	return msgs;
}

const TRANSCRIPT_CACHE_MAX_SESSIONS = 6;
const TRANSCRIPT_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const TRANSCRIPT_PARSE_YIELD_LINES = 250;
const cache = new Map<string, TranscriptCacheEntry>();
const cacheFlights = new Map<string, Promise<TranscriptMessage[]>>();
let cacheBytes = 0;

function estimateMessagesBytes(messages: TranscriptMessage[]): number {
	return messages.reduce((total, message) => total + message.text.length * 2 + 64, 0);
}

function deleteCachedTranscript(key: string): void {
	const existing = cache.get(key);
	if (!existing) return;
	cache.delete(key);
	cacheBytes = Math.max(0, cacheBytes - existing.bytes);
}

function cacheTranscript(key: string, signature: string, messages: TranscriptMessage[]): void {
	deleteCachedTranscript(key);
	const entry = { signature, messages, bytes: estimateMessagesBytes(messages) };
	cache.set(key, entry);
	cacheBytes += entry.bytes;
	while ((cache.size > TRANSCRIPT_CACHE_MAX_SESSIONS || cacheBytes > TRANSCRIPT_CACHE_MAX_BYTES) && cache.size > 1) {
		const oldest = cache.keys().next().value as string | undefined;
		if (!oldest) break;
		deleteCachedTranscript(oldest);
	}
}

async function loadTranscriptMessages(files: string[]): Promise<TranscriptMessage[]> {
	const messages: TranscriptMessage[] = [];
	for (const file of files) {
		const fileMessages: TranscriptMessage[] = [];
		const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
		let lineCount = 0;
		for await (const line of lines) {
			appendTranscriptLine(line, fileMessages);
			if (++lineCount % TRANSCRIPT_PARSE_YIELD_LINES === 0) await new Promise<void>((resolve) => setImmediate(resolve));
		}
		messages.push(...fileMessages);
	}
	return messages;
}

export function transcriptCacheStats(): { sessions: number; bytes: number } {
	return { sessions: cache.size, bytes: cacheBytes };
}

export function clearTranscriptCacheForProject(cwd: string): void {
	const prefix = `${cwd}\0`;
	for (const key of [...cache.keys()]) {
		if (key.startsWith(prefix)) deleteCachedTranscript(key);
	}
	for (const key of [...cacheFlights.keys()]) {
		if (key.startsWith(prefix)) cacheFlights.delete(key);
	}
}

/** 跨该 session 的所有 JSONL 建完整可见消息索引；分页只限制渲染量，不再丢历史。 */
export async function readTranscriptPage(cwd: string, id: string, before?: number, limit = 100): Promise<TranscriptPage | null> {
	const files = sessionFiles(cwd, id);
	if (!files?.length) return null;
	const signature = files.map((f) => { const s = statSync(f); return `${f}:${s.size}:${s.mtimeMs}`; }).join("|");
	const key = `${cwd}\0${id}`;
	const cached = cache.get(key);
	let messages: TranscriptMessage[] | undefined;
	if (cached?.signature === signature) {
		cache.delete(key);
		cache.set(key, cached);
		messages = cached.messages;
	} else if (cached) deleteCachedTranscript(key);
	if (!messages) {
		const flightKey = `${key}\0${signature}`;
		let flight = cacheFlights.get(flightKey);
		if (!flight) {
			flight = loadTranscriptMessages(files);
			cacheFlights.set(flightKey, flight);
		}
		try {
			messages = await flight;
			if (cache.get(key)?.signature !== signature) cacheTranscript(key, signature, messages);
		} finally {
			if (cacheFlights.get(flightKey) === flight) cacheFlights.delete(flightKey);
		}
	}
	const end = Math.max(0, Math.min(Number.isFinite(before) ? Number(before) : messages.length, messages.length));
	const start = Math.max(0, end - Math.max(1, Math.min(limit, 200)));
	return { messages: messages.slice(start, end), before: start > 0 ? start : null, total: messages.length };
}
