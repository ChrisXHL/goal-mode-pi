/**
 * 把完整能力注册表压成可供监督决策使用的轻量目录。
 * 具体 Skill/工具由 search_capabilities 精确搜索后按需激活，避免每轮重复注入全量名称和 schema。
 */
export function capabilityDecisionBrief(
	skillNames: readonly string[],
	activeToolNames: readonly string[],
	registeredToolNames: readonly string[] = activeToolNames,
): string {
	const skills = [...new Set(skillNames)].sort();
	const activeTools = [...new Set(activeToolNames)].sort();
	const registeredTools = [...new Set(registeredToolNames)].sort();
	const matchingSkills = (pattern: RegExp) => skills.filter((name) => pattern.test(name));
	const workflowSkills = matchingSkills(/workflow|subagent|orchestrat/i).slice(0, 12);
	const browserSkills = matchingSkills(/browser|web|search|computer/i).slice(0, 12);
	const computerTools = registeredTools.filter((name) => /ui|browser|navigate|evaluate|computer/i.test(name)).slice(0, 16);
	const activeComputerTools = computerTools.filter((name) => activeTools.includes(name));

	return [
		"【完整能力索引——默认轻量，决策前按需搜索】",
		`已安装 Skill：${skills.length} 个；已注册工具：${registeredTools.length} 个；当前激活工具：${activeTools.length} 个。`,
		"完整能力没有被删除或降权；未激活只表示本轮暂不把 schema 放进模型请求。需要时先调 search_capabilities，再调 activate_capabilities。",
		workflowSkills.length ? `工作流/多 agent 示例：${workflowSkills.join("、")}` : "工作流/多 agent：可用 search_capabilities 继续检索。",
		browserSkills.length ? `浏览与检索 Skill 示例：${browserSkills.join("、")}` : "浏览与检索 Skill：可用 search_capabilities 继续检索。",
		computerTools.length ? `computer use 已注册示例：${computerTools.join("、")}` : "computer use：当前注册表未发现 UI 操作工具。",
		activeComputerTools.length ? `当前已激活 computer use：${activeComputerTools.join("、")}` : "computer use 当前未注入；遇到检索受限时搜索并激活相关工具。",
		"检索 API/Skill 被限流、反爬、登录墙或结果不足时：停止重复同一路径，优先搜索并激活 computer use，用默认浏览器检索公开信息；不得绕过访问控制。",
		"在建议执行路径、否定某个方案或要求人工操作前，先判断现有 Skill/工具能否以更低成本完成或验证；能力存在不等于必须使用，涉及登录、付费、发布或不可逆外部动作仍需按风险处理。",
	].join("\n");
}
