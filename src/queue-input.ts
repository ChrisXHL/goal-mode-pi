import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { DefaultResourceLoader, getAgentDir, type Skill } from "@earendil-works/pi-coding-agent";
import { canonicalProjectCwd } from "./project-path.ts";
import type { SpreadsheetQueueRow } from "./queue-import.ts";
import type { QueueItemInput } from "./queue-types.ts";
import { assertReliableTerminalMessageSize } from "./terminal-input-protocol.ts";

export const TABLE_QUEUE_VARIABLE = "{{表格队列}}";

const SKILL_SEGMENT = "[a-zA-Z0-9](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9])?";
const SKILL_MENTION = new RegExp(
	`(^|[\\s([{（，。；、:：])@(${SKILL_SEGMENT}(?::${SKILL_SEGMENT})*)(?=$|[\\s)\\]}）,.，。；;:：!?！？、])`,
	"g",
);
const catalogCache = new Map<string, { loadedAt: number; skills: Skill[] }>();
const catalogFlights = new Map<string, Promise<Skill[]>>();
const CATALOG_TTL_MS = 15_000;

export interface QueueSkillOption {
	name: string;
	description: string;
}

export function skillNamesInQueuePrompt(prompt: string): string[] {
	return [...new Set([...prompt.matchAll(SKILL_MENTION)].map((match) => match[2]!).filter(Boolean))];
}

async function loadSkillCatalog(cwd: string, refresh = false): Promise<Skill[]> {
	const canonicalCwd = canonicalProjectCwd(cwd);
	const cached = catalogCache.get(canonicalCwd);
	if (!refresh && cached && Date.now() - cached.loadedAt < CATALOG_TTL_MS) return cached.skills;
	const running = catalogFlights.get(canonicalCwd);
	if (running) return running;
	const flight = (async () => {
		const loader = new DefaultResourceLoader({
			cwd: canonicalCwd,
			agentDir: getAgentDir(),
			noExtensions: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		const skills = loader.getSkills().skills.slice().sort((left, right) => left.name.localeCompare(right.name));
		catalogCache.set(canonicalCwd, { loadedAt: Date.now(), skills });
		return skills;
	})().finally(() => catalogFlights.delete(canonicalCwd));
	catalogFlights.set(canonicalCwd, flight);
	return flight;
}

export async function listQueueSkillOptions(cwd: string): Promise<QueueSkillOption[]> {
	return (await loadSkillCatalog(cwd)).map(({ name, description }) => ({ name, description }));
}

function skillBody(filePath: string): string {
	return readFileSync(filePath, "utf8")
		.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "")
		.trim();
}

async function resolveMentionedSkills(cwd: string, names: string[]): Promise<Array<Skill & { instructions: string }>> {
	if (!names.length) return [];
	// 创建时强制刷新一次：队列冻结的必须是点击创建这一刻真实安装的版本。
	const catalog = await loadSkillCatalog(cwd, true);
	const byName = new Map(catalog.map((skill) => [skill.name, skill]));
	return names.map((name) => {
		const skill = byName.get(name);
		if (!skill) throw new Error(`找不到 Skill @${name}；请检查名称或先安装它`);
		const body = skillBody(skill.filePath);
		if (!body) throw new Error(`Skill @${name} 没有可用指令`);
		return {
			...skill,
			instructions: `Skill location: ${skill.filePath}\nReferences are relative to ${dirname(skill.filePath)}.\n\n${body}`,
		};
	});
}

/** 把 prompt、当前行和点名的 Skill 冻结为普通会话的完整首条消息。 */
export async function queueMessagesFromPrompt(
	cwd: string,
	prompt: string,
	rows: SpreadsheetQueueRow[],
): Promise<QueueItemInput[]> {
	const template = prompt.trim();
	if (!template) throw new Error("请写处理 Prompt");
	const variableCount = template.split(TABLE_QUEUE_VARIABLE).length - 1;
	if (variableCount !== 1) {
		throw new Error(`Prompt 中需要且只能有一个 ${TABLE_QUEUE_VARIABLE} 插入位置`);
	}
	if (!rows.length) throw new Error("队列至少需要一条表格记录");
	const mentionedSkills = await resolveMentionedSkills(cwd, skillNamesInQueuePrompt(template));
	const skillEnvelope = mentionedSkills.map((skill) =>
		`<skill name="${skill.name.replace(/["<>]/g, "")}">\n${skill.instructions}\n</skill>`,
	).join("\n\n");

	return rows.map((row, index) => {
		const payload = JSON.stringify(row.payload, null, 2);
		const instruction = template.replaceAll(TABLE_QUEUE_VARIABLE, payload);
		const message = [
			skillEnvelope,
			"边界：只处理本消息里的这一条表格记录；不要读取、等待或汇总队列中的其它记录。",
			instruction,
		].filter(Boolean).join("\n\n");
		assertReliableTerminalMessageSize(message);
		return {
			id: `item-${String(index + 1).padStart(6, "0")}`,
			sourceKey: row.sourceKey,
			message,
		};
	});
}

export function queueTitleFromInput(fileName: string, prompt: string): string {
	const fileTitle = basename(fileName).replace(/\.(xlsx|csv)$/i, "").trim();
	const promptTitle = prompt.replaceAll(TABLE_QUEUE_VARIABLE, "当前行").replace(/\s+/g, " ").trim();
	return [fileTitle, promptTitle].filter(Boolean).join(" · ").slice(0, 64) || "表格会话队列";
}
