import { QueueStore } from "./queue-store.ts";
import { QUEUE_DISPATCH_CONCURRENCY_MAX } from "./queue-limits.ts";
import type { TaskContract } from "./task-contract.ts";
import type { QueueItemInput } from "./queue-types.ts";
import { assertReliableTerminalMessageSize } from "./terminal-input-protocol.ts";

export interface AgentQueueItem {
	sourceKey: string;
	payload: unknown;
}

export interface AgentQueueSpec {
	title: string;
	itemPromptTemplate: string;
	items: AgentQueueItem[];
	parallelEnabled?: boolean;
	concurrency?: number;
}

function validateSpec(spec: AgentQueueSpec): void {
	if (spec.itemPromptTemplate.trim().length < 12) throw new Error("每个会话的任务说明过短，必须写清动作和完成标准");
	if (!spec.items.length) throw new Error("队列至少需要一个 Item");
	if (spec.items.length > 10_000) throw new Error("单个队列最多 10000 个 Item，请拆批");
	const sourceKeys = new Set<string>();
	for (const item of spec.items) {
		const sourceKey = item.sourceKey.trim();
		if (!sourceKey) throw new Error("每个 Item 都必须有稳定 sourceKey");
		if (sourceKeys.has(sourceKey)) throw new Error(`sourceKey 重复：${sourceKey}`);
		sourceKeys.add(sourceKey);
	}
}

/**
 * 在队列之外把任务合同冻结成每个普通会话的完整首条消息。QueueStore 收到后
 * 只把这段文本交给 SessionLauncher，不再理解目标、Skill 或验收规则。
 */
export function queueMessagesFromTask(task: TaskContract, spec: AgentQueueSpec): QueueItemInput[] {
	validateSpec(spec);
	const primaryGoal = task.primaryGoal.trim() || task.latestRequest.trim();
	if (!primaryGoal) throw new Error("任务契约还没有主目标，不能创建队列");
	const requirements = task.requirements.map((requirement) => requirement.trim()).filter(Boolean);
	const skillText = task.referencedSkills
		.map((skill) => `<skill name="${skill.name.replace(/["<>]/g, "")}">\n${skill.instructions}\n</skill>`)
		.join("\n\n");

	return spec.items.map((item, index) => {
		const sourceKey = item.sourceKey.trim();
		const itemId = `item-${String(index + 1).padStart(6, "0")}`;
		const payload = JSON.stringify(item.payload, null, 2);
		const instruction = spec.itemPromptTemplate.trim()
			.replaceAll("{{source_key}}", sourceKey)
			.replaceAll("{{item_id}}", itemId)
			.replaceAll("{{item}}", payload);
		const sections = [
			`主目标：${primaryGoal}`,
			task.latestRequest.trim() && task.latestRequest.trim() !== primaryGoal ? `用户最新要求：${task.latestRequest.trim()}` : "",
			requirements.length ? `必须满足：\n${requirements.map((requirement) => `- ${requirement}`).join("\n")}` : "",
			"边界：这个普通会话只处理下面这一条记录。不要读取、等待或汇总队列中的其它记录；完成状态由本会话自己的监督与验收负责。",
			skillText,
			`本条任务：\n${instruction}`,
			`记录键：${sourceKey}\n当前记录完整输入：\n${payload}`,
		].filter(Boolean);
		const message = sections.join("\n\n");
		assertReliableTerminalMessageSize(message);
		return { id: itemId, sourceKey, message };
	});
}

export function createAgentQueue(cwd: string, task: TaskContract, spec: AgentQueueSpec): QueueStore {
	const messages = queueMessagesFromTask(task, spec);
	const dispatchConcurrency = (spec.parallelEnabled ?? true)
		? Math.max(2, Math.min(QUEUE_DISPATCH_CONCURRENCY_MAX, Math.floor(spec.concurrency ?? 2)))
		: 1;
	return QueueStore.create(cwd, messages, {
		title: spec.title.trim() || primaryTitle(task),
		dispatchConcurrency,
	});
}

function primaryTitle(task: TaskContract): string {
	return (task.primaryGoal || task.latestRequest || "会话派发队列").replace(/\s+/g, " ").trim().slice(0, 48);
}
