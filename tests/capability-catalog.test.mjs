import assert from "node:assert/strict";
import { capabilityDecisionBrief } from "../src/capability-catalog.ts";

const skills = [
  "workflow-automator",
  "workflow-orchestrator",
  "browser-use",
  "research-powerhouse",
  ...Array.from({ length: 280 }, (_, i) => `unrelated-skill-${i + 1}`),
];
const brief = capabilityDecisionBrief(
  skills,
  ["read", "bash", "search_capabilities", "activate_capabilities"],
  ["read", "bash", "search_capabilities", "activate_capabilities", "observe_ui", "act_ui", "launch_browser"],
);

assert.match(brief, /已安装 Skill：284 个/);
assert.match(brief, /已注册工具：7 个/);
assert.match(brief, /workflow-automator/);
assert.match(brief, /workflow-orchestrator/);
assert.match(brief, /observe_ui/);
assert.match(brief, /activate_capabilities/);
assert.match(brief, /完整能力没有被删除或降权/);
assert.match(brief, /默认浏览器检索/);
assert.doesNotMatch(brief, /unrelated-skill-280/, "每轮决策提示不能重复注入全部 Skill 名称");
assert.ok(brief.length < 3_000, `能力索引必须保持轻量，实际 ${brief.length} 字符`);
console.log("✅ 监督能力索引：完整能力可搜索激活，决策提示不再重复注入全量目录");
