import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	clearProjectHistoryFiles,
	isSessionHistoryCleared,
} from "../src/project-history-storage.ts";

const sessionId = "queue-history-clear-session";
const makeHistoryProject = (prefix) => {
	const cwd = mkdtempSync(join(tmpdir(), prefix));
	const metadata = join(cwd, ".goal-mode-pi");
	mkdirSync(join(metadata, "sessions", sessionId), { recursive: true });
	mkdirSync(join(metadata, "runs", sessionId, "supervisor"), { recursive: true });
	mkdirSync(join(metadata, "thinking"), { recursive: true });
	mkdirSync(join(metadata, "context"), { recursive: true });
	mkdirSync(join(metadata, "workspaces", sessionId), { recursive: true });
	mkdirSync(join(metadata, "queues", "queue-keep"), { recursive: true });
	mkdirSync(join(metadata, "session-launches"), { recursive: true });
	writeFileSync(join(metadata, "loop-log.md"), `## 2026-07-28T00:00:00.000Z ✅\n目标：已完成任务\n会话：${sessionId}\n- 已验收\n`);
	writeFileSync(join(metadata, "sessions", sessionId, "session.jsonl"), '{"type":"message"}\n');
	writeFileSync(join(metadata, "runs", sessionId, "supervisor", "ui-events.jsonl"), '{"kind":"done"}\n');
	writeFileSync(join(metadata, "thinking", "latest.json"), "{}\n");
	writeFileSync(join(metadata, "context", "latest.json"), "{}\n");
	writeFileSync(join(metadata, "workspaces", sessionId, "用户产出.txt"), "必须保留\n");
	writeFileSync(join(metadata, "queues", "queue-keep", "events.jsonl"), "必须保留\n");
	writeFileSync(join(metadata, "session-launches", "receipt.json"), "{}\n");
	writeFileSync(join(metadata, "backlog.md"), "- [ ] 仍待处理\n");
	return cwd;
};

const direct = makeHistoryProject("gm-history-clear-direct-");
try {
	const result = clearProjectHistoryFiles(direct);
	assert.equal(result.clearedSessions, 1);
	assert.equal(result.clearedRunRecords, 1);
	assert.equal(existsSync(join(direct, ".goal-mode-pi", "loop-log.md")), false);
	assert.equal(existsSync(join(direct, ".goal-mode-pi", "sessions")), false);
	assert.equal(existsSync(join(direct, ".goal-mode-pi", "runs")), false);
	assert.equal(existsSync(join(direct, ".goal-mode-pi", "thinking")), false);
	assert.equal(existsSync(join(direct, ".goal-mode-pi", "context")), false);
	assert.equal(readFileSync(join(direct, ".goal-mode-pi", "workspaces", sessionId, "用户产出.txt"), "utf8"), "必须保留\n");
	assert.equal(readFileSync(join(direct, ".goal-mode-pi", "queues", "queue-keep", "events.jsonl"), "utf8"), "必须保留\n");
	assert.equal(readFileSync(join(direct, ".goal-mode-pi", "session-launches", "receipt.json"), "utf8"), "{}\n");
	assert.equal(readFileSync(join(direct, ".goal-mode-pi", "backlog.md"), "utf8"), "- [ ] 仍待处理\n");
	assert.equal(isSessionHistoryCleared(direct, sessionId), true, "清空墓碑必须让旧队列确认该会话不再占运行槽");
} finally {
	rmSync(direct, { recursive: true, force: true });
}

const unsafe = mkdtempSync(join(tmpdir(), "gm-history-clear-symlink-"));
const outside = mkdtempSync(join(tmpdir(), "gm-history-clear-outside-"));
try {
	mkdirSync(join(unsafe, ".goal-mode-pi"), { recursive: true });
	writeFileSync(join(outside, "不可删除.txt"), "安全\n");
	symlinkSync(outside, join(unsafe, ".goal-mode-pi", "sessions"), "dir");
	assert.throws(() => clearProjectHistoryFiles(unsafe), /不是安全的真实目录/);
	assert.equal(readFileSync(join(outside, "不可删除.txt"), "utf8"), "安全\n");
} finally {
	rmSync(unsafe, { recursive: true, force: true });
	rmSync(outside, { recursive: true, force: true });
}

const freePort = () => new Promise((resolve, reject) => {
	const probe = createServer();
	probe.once("error", reject);
	probe.listen(0, "127.0.0.1", () => {
		const address = probe.address();
		probe.close(() => resolve(address.port));
	});
});
const waitForServer = async (base, child) => {
	for (let attempt = 0; attempt < 80; attempt++) {
		if (child.exitCode != null) throw new Error("server 提前退出");
		try { if ((await fetch(`${base}/defaults`)).ok) return; } catch {}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("等待历史清空 API 启动超时");
};

const root = join(import.meta.dirname, "..");
const apiProject = makeHistoryProject("gm-history-clear-api-");
const home = mkdtempSync(join(tmpdir(), "gm-history-clear-home-"));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ["--experimental-strip-types", "src/server.ts"], {
	cwd: root,
	env: { ...process.env, HOME: home, PORT: String(port), WORKDIR: apiProject },
	stdio: ["ignore", "pipe", "pipe"],
});
let stderr = "";
child.stderr.on("data", (chunk) => { stderr += chunk; });
try {
	await waitForServer(base, child);
	const response = await fetch(`${base}/history/clear`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ cwd: apiProject }),
	});
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.clearedSessions, 1);
	assert.equal(body.preservedWorkspaces, true);
	assert.equal(body.preservedQueues, true);
	const history = await (await fetch(`${base}/history?cwd=${encodeURIComponent(apiProject)}`)).json();
	assert.deepEqual(history.entries, []);
	assert.equal((await fetch(`${base}/transcript?cwd=${encodeURIComponent(apiProject)}&id=${sessionId}`)).status, 404);
	assert.equal(existsSync(join(apiProject, ".goal-mode-pi", "sessions")), false);
	assert.equal(existsSync(join(apiProject, ".goal-mode-pi", "runs")), false);
	assert.equal(existsSync(join(apiProject, ".goal-mode-pi", "workspaces", sessionId, "用户产出.txt")), true);
	assert.equal(existsSync(join(apiProject, ".goal-mode-pi", "queues", "queue-keep", "events.jsonl")), true);
} finally {
	if (child.exitCode == null) {
		child.kill("SIGTERM");
		await new Promise((resolve) => child.once("exit", resolve));
	}
	rmSync(apiProject, { recursive: true, force: true });
	rmSync(home, { recursive: true, force: true });
}
assert.equal(stderr.trim(), "", stderr);

const app = readFileSync(join(root, "renderer", "app.js"), "utf8");
const html = readFileSync(join(root, "renderer", "index.html"), "utf8");
assert.match(app, /function clearProjectHistory\(path, name, button\)/);
assert.match(app, /fetch\("\/history\/clear"/);
assert.match(app, /window\.confirm/);
assert.match(app, /项目源码、队列和会话产出文件会保留/);
assert.match(html, /id="clearHistoryBtn"/);
assert.match(html, /pn-clear/);

console.log("✅ 项目历史清空：真实文件删除、运行资料隔离、产出/队列保留与危险软链接保护通过");
