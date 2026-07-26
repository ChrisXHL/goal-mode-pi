import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
	ExtensionAPI,
	InputEvent,
	InputEventResult,
	ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	resolveMentionedSkills,
	searchSkillCatalog,
	skillNamesInQueuePrompt,
} from "./queue-input.ts";

export const CAPABILITY_GATEWAY_TOOLS = ["search_capabilities", "activate_capabilities"] as const;
export const BUILTIN_AGENT_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;
export const EXECUTOR_CORE_TOOLS = [
	...BUILTIN_AGENT_TOOLS,
	...CAPABILITY_GATEWAY_TOOLS,
	"set_task_ledger",
	"set_product_requirement_ledger",
	"freeze_product_requirements",
	"link_requirement_implementation",
	"record_task_fact",
	"record_task_hypothesis",
	"record_task_gap",
	"record_task_attempt",
	"verify_task_requirement",
	"set_goal_ledger",
	"plan_work",
	"create_work_queue",
	"focus_step",
	"think_map",
] as const;
export const TOOL_RESULT_OFFLOAD_THRESHOLD = 24_000;

function cleanName(value: unknown): string {
	return String(value ?? "").trim();
}

function tokens(value: string): string[] {
	return [...new Set(value.toLowerCase().split(/[^a-z0-9\u3400-\u9fff]+/).filter((part) => part.length > 1))];
}

function scoreCapability(query: string, name: string, description: string): number {
	const terms = tokens(query);
	if (!terms.length) return 1;
	const lowerName = name.toLowerCase();
	const lowerDescription = description.toLowerCase();
	let score = 0;
	for (const term of terms) {
		if (lowerName === term) score += 20;
		else if (lowerName.includes(term)) score += 10;
		if (lowerDescription.includes(term)) score += 3;
	}
	return score;
}

export function registerCapabilityGateway(pi: ExtensionAPI, cwd: () => string): void {
	pi.registerTool({
		name: "search_capabilities",
		label: "Search Capabilities",
		description: "搜索当前安装但尚未注入上下文的 Skill 和已注册工具。能力没有被删除；需要时先搜索，再激活。",
		promptSnippet: "Search installed skills and registered tools without loading their full definitions.",
		promptGuidelines: [
			"Before claiming that a capability is unavailable, use search_capabilities. Activate only the relevant skill or tool for the current task.",
		],
		parameters: Type.Object({
			query: Type.String({ description: "任务、能力或工具关键词" }),
			kind: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("skill"), Type.Literal("tool")])),
			limit: Type.Optional(Type.Number({ minimum: 1, maximum: 20 })),
		}),
		execute: async (_id, params) => {
			const query = cleanName(params.query);
			const kind = params.kind ?? "all";
			const limit = Math.max(1, Math.min(20, Math.floor(params.limit ?? 8)));
			const lines: string[] = [];
			if (kind !== "tool") {
				const skills = await searchSkillCatalog(cwd(), query, limit);
				lines.push(`Skills (${skills.length}):`);
				lines.push(...skills.map((skill) => `- ${skill.name}: ${skill.description}`));
			}
			if (kind !== "skill") {
				const tools = pi.getAllTools()
					.map((tool) => ({ ...tool, score: scoreCapability(query, tool.name, tool.description) }))
					.filter((tool) => tool.score > 0 && !CAPABILITY_GATEWAY_TOOLS.includes(tool.name as never))
					.sort((left, right) => right.score - left.score || left.name.localeCompare(right.name))
					.slice(0, limit);
				lines.push(`Tools (${tools.length}):`);
				lines.push(...tools.map((tool) => `- ${tool.name}: ${tool.description}`));
			}
			if (!lines.some((line) => line.startsWith("- "))) lines.push("没有匹配项；换更宽的任务关键词再查。");
			return { content: [{ type: "text" as const, text: lines.join("\n") }], details: {} };
		},
	});

	pi.registerTool({
		name: "activate_capabilities",
		label: "Activate Capabilities",
		description: "按名称激活相关工具，或把指定 Skill 的完整指令加载到当前任务。激活只增加能力，不会关闭现有能力。",
		promptSnippet: "Activate relevant registered tools or load exact skill instructions.",
		parameters: Type.Object({
			tools: Type.Optional(Type.Array(Type.String(), { maxItems: 20 })),
			skills: Type.Optional(Type.Array(Type.String(), { maxItems: 8 })),
		}),
		execute: async (_id, params) => {
			const requestedTools = [...new Set((params.tools ?? []).map(cleanName).filter(Boolean))];
			const availableTools = new Set(pi.getAllTools().map((tool) => tool.name));
			const unknownTools = requestedTools.filter((name) => !availableTools.has(name));
			if (unknownTools.length) {
				return {
					content: [{ type: "text" as const, text: `未激活：找不到工具 ${unknownTools.join("、")}。先用 search_capabilities 核对名称。` }],
					details: { unknownTools } as Record<string, unknown>,
					isError: true,
				};
			}
			const nextTools = [...new Set([...pi.getActiveTools(), ...CAPABILITY_GATEWAY_TOOLS, ...requestedTools])];
			pi.setActiveTools(nextTools);

			const skillNames = [...new Set((params.skills ?? []).map(cleanName).filter(Boolean))];
			let skillText = "";
			if (skillNames.length) {
				try {
					const skills = await resolveMentionedSkills(cwd(), skillNames, false);
					skillText = skills.map((skill) =>
						`<skill name="${skill.name.replace(/["<>]/g, "")}">\n${skill.instructions}\n</skill>`,
					).join("\n\n");
				} catch (error) {
					return {
						content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
						details: {} as Record<string, unknown>,
						isError: true,
					};
				}
			}
			const summary = [
				requestedTools.length ? `已激活工具：${requestedTools.join("、")}` : "没有新增工具。",
				skillNames.length ? `已加载 Skill：${skillNames.join("、")}` : "没有加载 Skill。",
				skillText,
			].filter(Boolean).join("\n\n");
			return { content: [{ type: "text" as const, text: summary }], details: { activeTools: nextTools, skillNames } as Record<string, unknown> };
		},
	});
}

function explicitSkillNames(text: string): string[] {
	const slash = [...text.matchAll(/(?:^|\s)\/skill:([a-zA-Z0-9][a-zA-Z0-9_.:-]*[a-zA-Z0-9]|[a-zA-Z0-9])/g)]
		.map((match) => match[1]!)
		.filter(Boolean);
	return [...new Set([...slash, ...skillNamesInQueuePrompt(text)])];
}

/** `--no-skills` 后仍保留 `/skill:name` 与 `@name`：只把当轮明确点名的正文注入。 */
export async function injectExplicitSkills(event: InputEvent, cwd: string): Promise<InputEventResult | void> {
	if (event.text.includes("<skill name=")) return;
	const names = explicitSkillNames(event.text);
	if (!names.length) return;
	try {
		const skills = await resolveMentionedSkills(cwd, names, false);
		const envelope = skills.map((skill) =>
			`<skill name="${skill.name.replace(/["<>]/g, "")}">\n${skill.instructions}\n</skill>`,
		).join("\n\n");
		return { action: "transform", text: `${envelope}\n\n${event.text}`, images: event.images };
	} catch {
		// 普通 @提及也可能是人名；无法解析时保留原输入，让 agent 自己判断。
		return;
	}
}

function safeFilePart(value: string): string {
	return value.replace(/[^a-zA-Z0-9_.-]+/g, "-").slice(0, 80) || "tool";
}

/** 大结果完整落盘，模型只接收可定位摘要；文件仍在本会话工作区，可按需分段读取。 */
export function offloadLargeToolResult(
	event: ToolResultEvent,
	outputDir: string,
	threshold = TOOL_RESULT_OFFLOAD_THRESHOLD,
) {
	const textParts = event.content.filter((item) => item.type === "text").map((item) => item.text);
	const total = textParts.reduce((sum, part) => sum + part.length, 0);
	if (total <= threshold) return;
	try {
		mkdirSync(outputDir, { recursive: true });
		const fileName = `${new Date().toISOString().replace(/[:.]/g, "-")}-${safeFilePart(event.toolName)}-${safeFilePart(event.toolCallId)}.json`;
		const filePath = join(outputDir, fileName);
		writeFileSync(filePath, JSON.stringify({
			toolName: event.toolName,
			toolCallId: event.toolCallId,
			input: event.input,
			isError: event.isError,
			content: event.content,
		}, null, 2));
		const combined = textParts.join("\n");
		const compact = [
			`工具 ${event.toolName} 返回 ${total.toLocaleString()} 字符，完整结果已保存：${filePath}`,
			"下面只保留开头与结尾。需要细节时用 grep 或 read 的 offset/limit 分段读取该文件。",
			"--- 开头 ---",
			combined.slice(0, 6_000),
			"--- 结尾 ---",
			combined.slice(-2_000),
		].join("\n");
		return {
			content: [
				{ type: "text" as const, text: compact },
				...event.content.filter((item) => item.type !== "text"),
			],
			details: event.details,
			isError: event.isError,
			usage: event.usage,
		};
	} catch {
		return;
	}
}
