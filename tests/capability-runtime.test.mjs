import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAPABILITY_GATEWAY_TOOLS,
  EXECUTOR_CORE_TOOLS,
  injectExplicitSkills,
  offloadLargeToolResult,
  registerCapabilityGateway,
} from "../src/capability-runtime.ts";

const work = mkdtempSync(join(tmpdir(), "gm-capability-runtime-"));
const skillDir = join(work, ".pi", "skills", "lookup");
mkdirSync(skillDir, { recursive: true });
writeFileSync(join(skillDir, "SKILL.md"), `---
name: lookup
description: Verify facts with primary sources.
---

只使用一手来源，并保留逐字段证据。
`);

try {
  const explicit = await injectExplicitSkills({
    type: "input",
    text: "请用 @lookup 核对这一条记录",
    source: "interactive",
  }, work);
  assert.equal(explicit?.action, "transform");
  assert.match(explicit.text, /<skill name="lookup">/);
  assert.match(explicit.text, /只使用一手来源/);

  const registered = new Map();
  let active = ["read", ...CAPABILITY_GATEWAY_TOOLS];
  const allTools = [
    { name: "read", description: "Read files", parameters: {}, promptGuidelines: [], sourceInfo: { path: "builtin" } },
    { name: "observe_ui", description: "Inspect browser UI", parameters: {}, promptGuidelines: [], sourceInfo: { path: "computer" } },
  ];
  const pi = {
    registerTool(tool) { registered.set(tool.name, tool); allTools.push({ ...tool, sourceInfo: { path: "<inline:1>" } }); },
    getAllTools() { return allTools; },
    getActiveTools() { return active; },
    setActiveTools(names) { active = names; },
  };
  registerCapabilityGateway(pi, () => work);
  assert.deepEqual([...registered.keys()], [...CAPABILITY_GATEWAY_TOOLS]);

  const search = await registered.get("search_capabilities").execute("search-1", {
    query: "browser",
    kind: "tool",
    limit: 8,
  });
  assert.match(search.content[0].text, /observe_ui/);

  const activate = await registered.get("activate_capabilities").execute("activate-1", {
    tools: ["observe_ui"],
    skills: ["lookup"],
  });
  assert.ok(active.includes("observe_ui"));
  assert.ok(CAPABILITY_GATEWAY_TOOLS.every((name) => active.includes(name)));
  assert.match(activate.content[0].text, /<skill name="lookup">/);
  assert.match(activate.content[0].text, /只使用一手来源/);

  const outputDir = join(work, "tool-results");
  const fullText = `BEGIN\n${"x".repeat(30_000)}\nEND`;
  const offloaded = offloadLargeToolResult({
    type: "tool_result",
    toolCallId: "call-1",
    toolName: "observe_ui",
    input: { target: "main" },
    content: [{ type: "text", text: fullText }],
    details: {},
    isError: false,
  }, outputDir);
  assert.ok(offloaded);
  assert.ok(offloaded.content[0].text.length < 10_000);
  const match = offloaded.content[0].text.match(/完整结果已保存：([^\n]+)/);
  assert.ok(match && existsSync(match[1]));
  assert.match(readFileSync(match[1], "utf8"), /BEGIN/);
  assert.match(readFileSync(match[1], "utf8"), /END/);

  assert.ok(EXECUTOR_CORE_TOOLS.includes("read"));
  assert.ok(EXECUTOR_CORE_TOOLS.includes("search_capabilities"));
  assert.ok(EXECUTOR_CORE_TOOLS.includes("activate_capabilities"));
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log("✅ 能力运行时：Skill 点名/搜索/激活、工具动态激活与大结果落盘通过");
