import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const SAFE_SESSION_ID = /^[\w.-]+$/;
const MANIFEST_FILE = ".goal-mode-pi-workspace.json";
const GUIDE_FILE = "WORKSPACE.md";

export interface SessionWorkspaceManifest {
	schemaVersion: 1;
	sessionId: string;
	projectCwd: string;
	workspaceCwd: string;
	createdAt: string;
}

export function sessionWorkspaceDir(projectCwd: string, sessionId: string): string {
	if (!SAFE_SESSION_ID.test(sessionId)) throw new Error("非法会话 ID，无法创建独立工作区");
	return join(projectCwd, ".goal-mode-pi", "workspaces", sessionId);
}

function assertWorkspaceDirectory(path: string, root: string): void {
	const stat = lstatSync(path);
	if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`会话工作区不是安全的真实目录：${path}`);
	const child = relative(resolve(root), resolve(path));
	if (!child || child.startsWith("..") || resolve(root, child) !== resolve(path)) {
		throw new Error(`会话工作区越出项目范围：${path}`);
	}
}

function writeManifest(path: string, manifest: SessionWorkspaceManifest): void {
	const file = join(path, MANIFEST_FILE);
	if (existsSync(file)) {
		const existing = JSON.parse(readFileSync(file, "utf8")) as Partial<SessionWorkspaceManifest>;
		if (existing.schemaVersion !== 1
			|| existing.sessionId !== manifest.sessionId
			|| resolve(String(existing.projectCwd || "")) !== resolve(manifest.projectCwd)
			|| resolve(String(existing.workspaceCwd || "")) !== resolve(manifest.workspaceCwd)) {
			throw new Error(`会话工作区元数据冲突：${path}`);
		}
		return;
	}
	writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
}

/**
 * 新会话始终获得项目内的独立工作目录。旧会话在这项能力上线前没有工作区，
 * 续接时保持原 cwd，避免突然看不到它过去写在项目根目录里的文件。
 */
export function prepareSessionWorkspace(
	projectCwd: string,
	sessionId: string,
	options: { resumeExistingSession?: boolean } = {},
): string {
	const root = join(projectCwd, ".goal-mode-pi", "workspaces");
	const workspaceCwd = sessionWorkspaceDir(projectCwd, sessionId);
	if (options.resumeExistingSession && !existsSync(workspaceCwd)) return projectCwd;

	mkdirSync(root, { recursive: true });
	if (!existsSync(workspaceCwd)) mkdirSync(workspaceCwd);
	assertWorkspaceDirectory(workspaceCwd, root);
	writeManifest(workspaceCwd, {
		schemaVersion: 1,
		sessionId,
		projectCwd,
		workspaceCwd,
		createdAt: new Date().toISOString(),
	});
	const guide = join(workspaceCwd, GUIDE_FILE);
	if (!existsSync(guide)) {
		writeFileSync(guide, [
			"# Session workspace",
			"",
			"此目录只属于当前会话，默认把本会话的中间文件和最终产物放在这里。",
			"",
			`原项目目录：${projectCwd}`,
			"",
			"需要公共资料时读取原项目；不要读取其他会话的工作区。",
			"",
		].join("\n"), { flag: "wx" });
	}
	return workspaceCwd;
}

export function sessionWorkspaceInstruction(projectCwd: string, workspaceCwd: string): string {
	if (resolve(projectCwd) === resolve(workspaceCwd)) return "";
	return [
		"【当前会话的独立工作区】",
		`本会话工作目录：${workspaceCwd}`,
		`原项目目录：${projectCwd}`,
		"默认把本会话新建的中间文件和最终产物放在当前工作目录，避免与其他会话互相覆盖。",
		"需要项目资料时可读取原项目目录；如果用户明确要求直接修改原项目，则按该要求执行。",
		"不要把其他会话工作区里的文件当作本会话输入。",
	].join("\n");
}
