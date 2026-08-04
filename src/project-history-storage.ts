import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { canonicalProjectCwd } from "./project-path.ts";

const SAFE_SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/;
const TOMBSTONE_FILE = "cleared-sessions.json";
const HISTORY_DIRECTORIES = ["sessions", "runs", "thinking", "context"] as const;
const clearedSessionCache = new Map<string, Set<string>>();

type ClearedSessionsFile = {
	schemaVersion: 1;
	updatedAt: string;
	sessionIds: string[];
};

export type ProjectHistoryClearResult = {
	cwd: string;
	clearedSessions: number;
	clearedRunRecords: number;
	removedTargets: string[];
	preservedWorkspaces: boolean;
	preservedQueues: boolean;
};

function metadataDir(cwd: string): string {
	return join(canonicalProjectCwd(cwd), ".goal-mode-pi");
}

function tombstonePath(cwd: string): string {
	return join(metadataDir(cwd), TOMBSTONE_FILE);
}

function readClearedSessions(cwd: string): Set<string> {
	const canonicalCwd = canonicalProjectCwd(cwd);
	const cached = clearedSessionCache.get(canonicalCwd);
	if (cached) return new Set(cached);
	try {
		const parsed = JSON.parse(readFileSync(tombstonePath(canonicalCwd), "utf8")) as Partial<ClearedSessionsFile>;
		if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.sessionIds)) return new Set();
		const sessionIds = new Set(parsed.sessionIds.filter((id): id is string => typeof id === "string" && SAFE_SESSION_ID.test(id)));
		clearedSessionCache.set(canonicalCwd, sessionIds);
		return new Set(sessionIds);
	} catch {
		clearedSessionCache.set(canonicalCwd, new Set());
		return new Set();
	}
}

function writeClearedSessions(cwd: string, sessionIds: Set<string>): void {
	if (!sessionIds.size) return;
	const dir = metadataDir(cwd);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, TOMBSTONE_FILE);
	const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
	const value: ClearedSessionsFile = {
		schemaVersion: 1,
		updatedAt: new Date().toISOString(),
		sessionIds: [...sessionIds].sort(),
	};
	writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
	renameSync(temp, file);
	clearedSessionCache.set(canonicalProjectCwd(cwd), new Set(sessionIds));
}

function safeChildNames(path: string): string[] {
	if (!existsSync(path)) return [];
	const stat = lstatSync(path);
	if (!stat.isDirectory() || stat.isSymbolicLink()) {
		throw new Error(`历史目录不是安全的真实目录：${path}`);
	}
	return readdirSync(path).filter((name) => SAFE_SESSION_ID.test(name));
}

function loopLogSessionIds(path: string): string[] {
	try {
		return [...readFileSync(path, "utf8").matchAll(/^会话：(\S+)$/gm)]
			.map((match) => match[1])
			.filter((id) => SAFE_SESSION_ID.test(id));
	} catch {
		return [];
	}
}

/**
 * 清除的只是 UI 历史及其会话/监督运行记录。会话工作区是用户产出，
 * queues 是可继续的派发定义，session-launches 是队列幂等回执，三者均保留。
 */
export function clearProjectHistoryFiles(cwd: string): ProjectHistoryClearResult {
	const canonicalCwd = canonicalProjectCwd(cwd);
	const dir = metadataDir(canonicalCwd);
	const loopLog = join(dir, "loop-log.md");
	const sessionDir = join(dir, "sessions");
	const runsDir = join(dir, "runs");
	const sessionIds = readClearedSessions(canonicalCwd);
	for (const id of loopLogSessionIds(loopLog)) sessionIds.add(id);
	for (const id of safeChildNames(sessionDir)) sessionIds.add(id);
	for (const id of safeChildNames(runsDir)) sessionIds.add(id);

	const clearedSessions = safeChildNames(sessionDir).length;
	const clearedRunRecords = safeChildNames(runsDir).length;
	const removedTargets: string[] = [];
	// 先持久化队列生命周期墓碑，再删除 transcript；即使删除中途失败，
	// 也不会让已派发的旧 session 因“证据突然不存在”而重新占槽或被误重发。
	writeClearedSessions(canonicalCwd, sessionIds);
	if (existsSync(loopLog)) {
		const stat = lstatSync(loopLog);
		if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`历史文件不是安全的真实文件：${loopLog}`);
		rmSync(loopLog);
		removedTargets.push("loop-log.md");
	}
	for (const name of HISTORY_DIRECTORIES) {
		const target = join(dir, name);
		if (!existsSync(target)) continue;
		const stat = lstatSync(target);
		if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`历史目录不是安全的真实目录：${target}`);
		rmSync(target, { recursive: true, force: true });
		removedTargets.push(`${name}/`);
	}
	return {
		cwd: canonicalCwd,
		clearedSessions,
		clearedRunRecords,
		removedTargets,
		preservedWorkspaces: true,
		preservedQueues: true,
	};
}

/** 被用户明确清空的旧 session 已不再占队列运行槽；它也不会因此被重新派发。 */
export function isSessionHistoryCleared(cwd: string, sessionId: string): boolean {
	if (!SAFE_SESSION_ID.test(sessionId)) return false;
	return readClearedSessions(cwd).has(sessionId);
}
