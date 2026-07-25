export interface ContextBudgetModel {
	id?: string;
	contextWindow?: number;
	maxTokens?: number;
}

export interface ContextBudgetUsage {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}

export interface ModelCompactionPolicy {
	modelId: string;
	contextWindow: number;
	maxOutputTokens: number;
	reserveTokens: number;
	triggerTokens: number;
	triggerPercent: number;
	currentTokens: number | null;
	shouldCompact: boolean;
}

const finitePositive = (value: unknown): number | undefined => {
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

/**
 * 把“提前到某个百分比”与模型自己的输出预算合并成真正的安全线。
 *
 * - 百分比让长上下文模型不过早丢历史；
 * - maxTokens + safety margin 保证短上下文模型仍给下一次回复留得下空间；
 * - 两条线取更早者，模型切换后无需重启或改全局设置。
 */
export function modelCompactionPolicy(
	model: ContextBudgetModel | undefined,
	usage: ContextBudgetUsage | undefined,
	configuredPercent = 65,
): ModelCompactionPolicy | undefined {
	const contextWindow = finitePositive(model?.contextWindow) ?? finitePositive(usage?.contextWindow);
	if (!contextWindow) return undefined;
	const maxOutputTokens = Math.min(
		Math.floor(contextWindow * 0.5),
		finitePositive(model?.maxTokens) ?? 16_384,
	);
	const safetyTokens = Math.max(4_096, Math.min(16_384, Math.ceil(contextWindow * 0.08)));
	const reserveTokens = Math.min(
		Math.floor(contextWindow * 0.6),
		Math.max(16_384, maxOutputTokens + safetyTokens),
	);
	const percent = Math.max(40, Math.min(85, finitePositive(configuredPercent) ?? 65));
	const percentTrigger = Math.floor(contextWindow * (percent / 100));
	const reserveTrigger = Math.max(1, Math.floor(contextWindow - reserveTokens));
	const triggerTokens = Math.min(percentTrigger, reserveTrigger);
	const currentTokens = usage?.tokens == null ? null : Math.max(0, usage.tokens);
	return {
		modelId: model?.id?.trim() || "unknown",
		contextWindow,
		maxOutputTokens,
		reserveTokens,
		triggerTokens,
		triggerPercent: (triggerTokens / contextWindow) * 100,
		currentTokens,
		shouldCompact: currentTokens != null && currentTokens >= triggerTokens,
	};
}
