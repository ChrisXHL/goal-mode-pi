import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { coverage, isTextFetchBlocked, loadResearchLedger, needsResearchEvidenceContract, researchCompletionProblem, saveResearchLedger } = await import(join(root, "src/research-ledger.ts"));
const {
  createSupervisorExtension,
  directiveRequestsExternalMutation,
} = await import(join(root, "src/supervisor-extension.ts"));
const { loadState } = await import(join(root, "src/state.ts"));
const { classifyTask } = await import(join(root, "src/policy.ts"));

const work = mkdtempSync(join(tmpdir(), "gm-research-"));
let ok = 0, bad = 0;
const t = (name, pass) => pass ? ok++ : (bad++, console.log("❌", name));

const base = {
  taskId: "r1", contractVersion: 1, goal: "研究 Unitree G1 参数", officialDomains: ["support.unitree.com"],
  fields: [
    { id: "weight", label: "重量", critical: true, evidencePolicy: "official_and_independent" },
    { id: "sdk", label: "SDK 文档", critical: false, evidencePolicy: "official_or_two_independent" },
  ],
  visits: [], evidence: [],
};

saveResearchLedger(work, base);
t("缺失关键字段不能完成", researchCompletionProblem(base, "r1", 1).includes("weight=missing"));
const one = { ...base, evidence: [{ fieldId: "weight", value: "35 kg", url: "https://support.unitree.com/g1", sourceKind: "official_page", independentKey: "unitree-g1-doc", observedAt: "2026-07-15", note: "规格页" }] };
t("单一官方来源仍需交叉验证", coverage(one)[0].state === "single");
const verified = { ...one, evidence: [...one.evidence, { fieldId: "weight", value: "35 kg", url: "https://independent.example/g1", sourceKind: "independent", independentKey: "independent-lab", observedAt: "2026-07-15", note: "独立资料" }] };
t("官方加独立一致数值通过", coverage(verified)[0].state === "verified" && !researchCompletionProblem(verified, "r1", 1));
const copied = { ...one, evidence: [...one.evidence, { fieldId: "weight", value: "35 kg", url: "https://copy.example/g1", sourceKind: "independent", independentKey: "unitree-g1-doc", observedAt: "2026-07-15", note: "转载同一公告" }] };
t("同源转载不伪装成交叉验证", coverage(copied)[0].state === "single");
const conflict = { ...verified, evidence: [...verified.evidence, { fieldId: "weight", value: "47 kg", url: "https://other.example/g1", sourceKind: "independent", independentKey: "other", observedAt: "2026-07-15", note: "版本待确认" }] };
t("冲突数值必须暴露", coverage(conflict)[0].state === "conflict");

const officialFirst = {
  ...base,
  fields: [{ id: "weight", label: "重量", critical: true, evidencePolicy: "official_or_two_independent" }],
  evidence: one.evidence,
};
t("合同声明官方即可时单一官方来源通过", coverage(officialFirst)[0].state === "verified" && !researchCompletionProblem(officialFirst, "r1", 1));
const officialWithOutsideConflict = {
  ...officialFirst,
  evidence: [...officialFirst.evidence, { fieldId: "weight", value: "47 kg", url: "https://other.example/g1", sourceKind: "independent", independentKey: "other", observedAt: "2026-07-15", note: "第三方旧版本" }],
};
t("官方优先合同保留外部冲突警告但采用唯一官方值", coverage(officialWithOutsideConflict)[0].state === "verified"
  && coverage(officialWithOutsideConflict)[0].warning.includes("外部来源冲突"));
const fallbackOne = {
  ...officialFirst,
  evidence: [{ fieldId: "weight", value: "35 kg", url: "https://a.example/g1", sourceKind: "independent", independentKey: "a", observedAt: "2026-07-15", note: "独立资料 A" }],
};
t("官方缺失时一家独立来源不能通过", coverage(fallbackOne)[0].state === "single");
const fallbackTwo = {
  ...fallbackOne,
  evidence: [...fallbackOne.evidence, { fieldId: "weight", value: "35 kg", url: "https://b.example/g1", sourceKind: "independent", independentKey: "b", observedAt: "2026-07-15", note: "独立资料 B" }],
};
t("官方缺失时两家独立来源一致通过", coverage(fallbackTwo)[0].state === "verified");
const fallbackConflict = {
  ...fallbackTwo,
  evidence: [...fallbackTwo.evidence, { fieldId: "weight", value: "47 kg", url: "https://c.example/g1", sourceKind: "independent", independentKey: "c", observedAt: "2026-07-15", note: "独立资料 C" }],
};
t("官方缺失时第三方冲突阻止通过", coverage(fallbackConflict)[0].state === "conflict");
const legacyStrict = { ...one, fields: [{ id: "weight", label: "重量", critical: true }] };
t("旧账本缺少 evidencePolicy 时保持原严格规则", coverage(legacyStrict)[0].policy === "official_and_independent" && coverage(legacyStrict)[0].state === "single");

const state = loadState({ taskId: "r1", contractVersion: 1, goal: "研究 Unitree G1 参数", latestRequest: "", workdir: work, testCmd: "" });
const tools = new Map();
createSupervisorExtension(state, () => {})({ registerTool: (tool) => tools.set(tool.name, tool) });
const text = (r) => r.content[0].text;
t("研究账本工具已注册", tools.has("set_research_contract") && tools.has("record_research_evidence") && tools.has("assess_research_coverage"));
t("普通数据库数据任务不因“数据”二字误判研究", !needsResearchEvidenceContract("把这批数据库数据导入并生成 CSV"));
t("普通数据任务不会注入研究领域规则", !classifyTask("把这批数据库数据导入并生成 CSV", work).includes("research"));
t("多信源交叉验证会建立研究证据门", needsResearchEvidenceContract("交叉多信源验证产品规格后写回数据库"));
t("多信源任务会注入研究领域规则", classifyTask("交叉多信源验证产品规格后写回数据库", work).includes("research"));
t("真实 PUT 写入命令会被识别", directiveRequestsExternalMutation("1. 执行 `PUT /api/admin/products/1`，带 --confirm-write。"));
t("明确禁止写入的 schema 审查不被误识别", !directiveRequestsExternalMutation("只校验 PUT schema，不执行任何写入。"));
t("WAF 拦截被可靠识别", isTextFetchBlocked("请求已被站点的安全策略拦截。由 Tencent Cloud EdgeOne 提供防护"));

const visitTool = tools.get("record_research_visit");
t("访问工具把枚举交给内部归一化，避免通用校验器提前拒绝", visitTool.parameters.properties.source_kind.type === "string" && visitTool.parameters.properties.access.type === "string");
const liveFailureReplay = await visitTool.execute("visit-1", {
  url: "https://support.unitree.com/g1",
  source_kind: "official_page",
  access: "ok",
  note: "复现现场首个失败调用",
});
t("现场的 access=ok 会自动归一化为 read", /已记录访问：read/.test(text(liveFailureReplay)));
const aliasReplay = await visitTool.execute("visit-2", {
  url: "https://independent.example/g1",
  source_kind: "third_party",
  access: "success",
  note: "第三方来源",
});
const normalizedLedger = loadResearchLedger(work);
t("常见来源与访问别名写入规范枚举", text(aliasReplay).includes("source_kind=independent")
  && normalizedLedger.visits[0].sourceKind === "official_page"
  && normalizedLedger.visits[0].access === "read"
  && normalizedLedger.visits[1].sourceKind === "independent"
  && normalizedLedger.visits[1].access === "read");
const invalidVisit = await visitTool.execute("visit-3", {
  url: "https://support.unitree.com/g1",
  source_kind: "mystery",
  access: "mystery",
  note: "非法枚举",
});
t("未知枚举明确返回全部合法 source_kind", /official_page.*official_attachment.*independent/.test(text(invalidVisit)));
const invalidAccess = await visitTool.execute("visit-4", {
  url: "https://support.unitree.com/g1",
  source_kind: "official_page",
  access: "mystery",
  note: "非法访问状态",
});
t("未知 access 明确返回全部合法值", /read.*blocked.*no_new_data.*not_relevant/.test(text(invalidAccess)));

const evidenceTool = tools.get("record_research_evidence");
const aliasedEvidence = await evidenceTool.execute("evidence-1", {
  field_id: "weight",
  value: "35 kg",
  url: "https://independent.example/g1",
  source_kind: "third_party",
  independent_key: "independent-lab",
  note: "独立资料",
});
t("证据工具同样接受 third_party 别名", /已记录证据/.test(text(aliasedEvidence))
  && loadResearchLedger(work).evidence.at(-1).sourceKind === "independent");

const writeWork = mkdtempSync(join(tmpdir(), "gm-research-write-gate-"));
const writeState = loadState({
  taskId: "write1",
  contractVersion: 1,
  goal: "交叉多信源验证产品规格后写回数据库",
  latestRequest: "有官方数据可以忽略第三方数据；没有官方数据时用两家独立来源。",
  workdir: writeWork,
  testCmd: "",
});
const writeTools = new Map();
const suggestions = [];
createSupervisorExtension(writeState, (message) => suggestions.push(message))({ registerTool: (tool) => writeTools.set(tool.name, tool) });
const writeInject = writeTools.get("inject_directive");
t("缺少研究合同时外部写入在下达前被拒绝", text(await writeInject.execute("w1", {
  message: "1. 执行 `PUT /api/admin/products/1`，带 --confirm-write。",
})).includes("外部写入前证据门未通过") && suggestions.length === 0);
t("证据审查命令仍可下达给执行端", text(await writeInject.execute("w2", {
  message: "1. 只校验 PUT schema，不执行任何写入。",
})).includes("已向执行端下达") && suggestions.length === 1);
const writeContract = writeTools.get("set_research_contract");
t("新研究合同必须显式提供 evidence_policy", text(await writeContract.execute("w3", {
  official_domains: ["official.example"],
  fields: [{ id: "weight", label: "重量", critical: true, evidence_policy: "" }],
})).startsWith("拒绝"));
t("建立官方优先字段合同", text(await writeContract.execute("w4", {
  official_domains: ["official.example"],
  fields: [{ id: "weight", label: "重量", critical: true, evidence_policy: "official_or_two_independent" }],
})).includes("official_or_two_independent"));
const writeEvidence = writeTools.get("record_research_evidence");
await writeEvidence.execute("w5", {
  field_id: "weight",
  value: "35 kg",
  url: "https://official.example/product",
  source_kind: "official_page",
  independent_key: "official-product-page",
  note: "具体型号官方规格页",
});
t("合同证据通过后才允许下达真实外部写入", text(await writeInject.execute("w6", {
  message: "1. 执行 `PUT /api/admin/products/1`，带 --confirm-write。",
})).includes("已向执行端下达") && suggestions.length === 2);

const genericWork = mkdtempSync(join(tmpdir(), "gm-generic-data-write-"));
const genericState = loadState({ taskId: "generic1", contractVersion: 1, goal: "把数据库数据导入并生成 CSV", latestRequest: "", workdir: genericWork, testCmd: "" });
const genericTools = new Map();
const genericSuggestions = [];
createSupervisorExtension(genericState, (message) => genericSuggestions.push(message))({ registerTool: (tool) => genericTools.set(tool.name, tool) });
t("普通数据导入不会被研究证据门阻断", text(await genericTools.get("inject_directive").execute("g1", {
  message: "1. 执行 `POST /api/import`，带 --confirm-write。",
})).includes("已向执行端下达") && genericSuggestions.length === 1);

rmSync(work, { recursive: true, force: true });
rmSync(writeWork, { recursive: true, force: true });
rmSync(genericWork, { recursive: true, force: true });
console.log(bad ? `❌ ${bad} 项失败` : `✅ 研究证据账本：全部 ${ok} 项通过`);
process.exit(bad ? 1 : 0);
