import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const RESEARCH_SOURCE_KINDS = ["official_page", "official_attachment", "official_ai", "official_api", "independent", "community"] as const;
export const RESEARCH_ACCESS_VALUES = ["read", "blocked", "no_new_data", "not_relevant"] as const;
export const RESEARCH_EVIDENCE_POLICIES = ["official_or_two_independent", "official_and_independent", "two_independent"] as const;

export type ResearchSourceKind = typeof RESEARCH_SOURCE_KINDS[number];
export type ResearchAccess = typeof RESEARCH_ACCESS_VALUES[number];
export type ResearchEvidencePolicy = typeof RESEARCH_EVIDENCE_POLICIES[number];

const sourceKindAliases: Record<string, ResearchSourceKind> = {
	official: "official_page",
	official_site: "official_page",
	official_website: "official_page",
	official_webpage: "official_page",
	official_home: "official_page",
	official_root: "official_page",
	official_document: "official_attachment",
	official_doc: "official_attachment",
	official_pdf: "official_attachment",
	documentation: "official_attachment",
	third_party: "independent",
	thirdparty: "independent",
	external: "independent",
	independent_source: "independent",
};

const accessAliases: Record<string, ResearchAccess> = {
	ok: "read",
	success: "read",
	full: "read",
	granted: "read",
	allowed: "read",
	open: "read",
	accessed: "read",
	html: "read",
	available: "read",
	no_new_evidence: "no_new_data",
	no_data: "no_new_data",
	empty: "no_new_data",
	irrelevant: "not_relevant",
};

const evidencePolicyAliases: Record<string, ResearchEvidencePolicy> = {
	official_first: "official_or_two_independent",
	official_sufficient: "official_or_two_independent",
	official_or_two_sources: "official_or_two_independent",
	strict: "official_and_independent",
	official_plus_independent: "official_and_independent",
	two_sources: "two_independent",
};

function enumToken(value: unknown): string {
	return String(value ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
}

export function normalizeResearchSourceKind(value: unknown): ResearchSourceKind | undefined {
	const token = enumToken(value);
	if (RESEARCH_SOURCE_KINDS.includes(token as ResearchSourceKind)) return token as ResearchSourceKind;
	return sourceKindAliases[token];
}

export function normalizeResearchAccess(value: unknown): ResearchAccess | undefined {
	const token = enumToken(value);
	if (RESEARCH_ACCESS_VALUES.includes(token as ResearchAccess)) return token as ResearchAccess;
	return accessAliases[token];
}

export function normalizeResearchEvidencePolicy(value: unknown): ResearchEvidencePolicy | undefined {
	const token = enumToken(value);
	if (RESEARCH_EVIDENCE_POLICIES.includes(token as ResearchEvidencePolicy)) return token as ResearchEvidencePolicy;
	return evidencePolicyAliases[token];
}

/** 普通数据处理和数据库操作不是研究；只有明确的资料取证意图才建立研究证据合同。 */
export function needsResearchEvidenceContract(task: string): boolean {
	return /(?:调研|研究报告|资料(?:采集|收集|搜集|挖掘)|事实核查|交叉.{0,8}验证|多信源|来源.{0,6}(?:核验|验证)|市场(?:分析|研究|报告)|竞品(?:分析|研究|对比)|可行性(?:分析|研究|评估)|research\b|cross[- ]source|fact[- ]check|market research|competitive analysis|feasibility study)/i.test(String(task || ""));
}

export interface ResearchField {
	id: string;
	label: string;
	critical: boolean;
	/**
	 * 旧账本没有该字段时沿用原来的严格规则，避免升级后静默降低既有门槛。
	 * 新研究合同必须显式指定。
	 */
	evidencePolicy?: ResearchEvidencePolicy;
}

export interface ResearchEvidence {
	fieldId: string;
	value: string;
	url: string;
	sourceKind: ResearchSourceKind;
	independentKey: string;
	observedAt: string;
	note: string;
}

export interface ResearchVisit {
	url: string;
	sourceKind: ResearchSourceKind;
	access: ResearchAccess;
	note: string;
	visitedAt: string;
}

export interface ResearchLedger {
	taskId: string;
	contractVersion: number;
	goal: string;
	officialDomains: string[];
	fields: ResearchField[];
	visits: ResearchVisit[];
	evidence: ResearchEvidence[];
}

const empty = (): ResearchLedger => ({ taskId: "", contractVersion: 0, goal: "", officialDomains: [], fields: [], visits: [], evidence: [] });

function file(workdir: string, scopeId?: string): string {
	return scopeId ? join(workdir, ".goal-mode-pi", "runs", scopeId, "research-ledger.json") : join(workdir, ".goal-mode-pi", "research-ledger.json");
}

export function loadResearchLedger(workdir: string, scopeId?: string): ResearchLedger {
	try {
		return { ...empty(), ...JSON.parse(readFileSync(file(workdir, scopeId), "utf8")) } as ResearchLedger;
	} catch {
		return empty();
	}
}

export function saveResearchLedger(workdir: string, ledger: ResearchLedger, scopeId?: string): ResearchLedger {
	const target = file(workdir, scopeId);
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, JSON.stringify(ledger, null, 2));
	return ledger;
}

export function isCurrentResearchLedger(ledger: ResearchLedger, taskId: string, contractVersion: number): boolean {
	return !!ledger.fields.length && ledger.taskId === taskId && ledger.contractVersion === contractVersion;
}

export function validateResearchFields(fields: ResearchField[]): string | undefined {
	if (!fields.length) return "至少定义一个要核实的字段。";
	if (fields.some((f) => !f.id || !f.label)) return "每个字段都需要 id 和 label。";
	if (new Set(fields.map((f) => f.id)).size !== fields.length) return "字段 id 不能重复。";
	if (fields.some((f) => f.evidencePolicy && !RESEARCH_EVIDENCE_POLICIES.includes(f.evidencePolicy))) return "字段 evidencePolicy 非法。";
	return undefined;
}

/** WAF/反爬页面不是“资料未公开”；调用方必须切换浏览器通道。 */
export function isTextFetchBlocked(body: string): boolean {
	return /请求已被.*拦截|restricted access|edgeone|security policy.*blocked/i.test(body);
}

export type ResearchCoverageState = "missing" | "single" | "verified" | "conflict";

export interface ResearchCoverage {
	field: ResearchField;
	policy: ResearchEvidencePolicy;
	state: ResearchCoverageState;
	values: string[];
	warning?: string;
}

function distinctValues(items: ResearchEvidence[]): string[] {
	return [...new Set(items.map((item) => item.value.trim()).filter(Boolean))];
}

function independentKeysForValue(items: ResearchEvidence[], value: string): Set<string> {
	return new Set(
		items
			.filter((item) => item.value.trim() === value)
			.map((item) => item.independentKey.trim())
			.filter(Boolean),
	);
}

export function coverage(ledger: ResearchLedger): ResearchCoverage[] {
	return ledger.fields.map((field) => {
		const items = ledger.evidence.filter((item) => item.fieldId === field.id);
		const values = distinctValues(items);
		const policy = field.evidencePolicy ?? "official_and_independent";
		if (!values.length) return { field, policy, state: "missing", values };
		if (!field.critical) {
			return { field, policy, state: values.length > 1 ? "conflict" : "verified", values };
		}

		const official = items.filter((item) => item.sourceKind.startsWith("official_"));
		const independent = items.filter((item) => item.sourceKind === "independent");
		const officialValues = distinctValues(official);
		const independentValues = distinctValues(independent);

		if (officialValues.length > 1) return { field, policy, state: "conflict", values };

		if (policy === "official_or_two_independent") {
			if (officialValues.length === 1) {
				const outsideConflict = independentValues.some((value) => value !== officialValues[0]);
				return {
					field,
					policy,
					state: "verified",
					values,
					...(outsideConflict ? { warning: `官方值 ${officialValues[0]} 与外部来源冲突；按合同采用官方值。` } : {}),
				};
			}
			if (independentValues.length > 1) return { field, policy, state: "conflict", values };
			const value = independentValues[0] ?? "";
			return {
				field,
				policy,
				state: value && independentKeysForValue(independent, value).size >= 2 ? "verified" : "single",
				values,
			};
		}

		if (policy === "two_independent") {
			if (independentValues.length > 1) return { field, policy, state: "conflict", values };
			const value = independentValues[0] ?? "";
			return {
				field,
				policy,
				state: value && independentKeysForValue(independent, value).size >= 2 ? "verified" : "single",
				values,
			};
		}

		if (officialValues.length !== 1 || independentValues.length !== 1) {
			return { field, policy, state: independentValues.length > 1 ? "conflict" : "single", values };
		}
		if (officialValues[0] !== independentValues[0]) return { field, policy, state: "conflict", values };
		const officialKeys = new Set(official.map((item) => item.independentKey.trim()).filter(Boolean));
		const distinctExternalKeys = [...independentKeysForValue(independent, independentValues[0])]
			.filter((key) => !officialKeys.has(key));
		return {
			field,
			policy,
			state: distinctExternalKeys.length >= 1 ? "verified" : "single",
			values,
		};
	});
}

export function researchCompletionProblem(ledger: ResearchLedger, taskId: string, contractVersion: number): string | undefined {
	if (!isCurrentResearchLedger(ledger, taskId, contractVersion)) return "研究任务尚未建立当前版本的资料采集合同（字段、官方域名和证据账本）。";
	const rows = coverage(ledger);
	const bad = rows.filter((row) => row.field.critical && row.state !== "verified");
	if (bad.length) return `关键字段未达到合同证据规则：${bad.map((row) => `${row.field.id}=${row.state}(${row.policy})`).join("、")}。`;
	return undefined;
}
