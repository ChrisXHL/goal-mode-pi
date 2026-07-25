import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  listQueueSkillOptions,
  queueMessagesFromPrompt,
  queueTitleFromInput,
  skillNamesInQueuePrompt,
} from "../src/queue-input.ts";

const work = mkdtempSync(join(tmpdir(), "gm-queue-input-"));
const skillDir = join(work, ".pi", "skills", "lookup");
mkdirSync(skillDir, { recursive: true });
writeFileSync(join(skillDir, "SKILL.md"), `---
name: lookup
description: Verify facts with primary sources.
---

只使用可追溯的一手来源，并逐字段保留证据。
`);

try {
  assert.deepEqual(
    skillNamesInQueuePrompt("使用 @lookup. 再交给 @github:gh-fix-ci:；联系 test@example.com"),
    ["lookup", "github:gh-fix-ci"],
    "Skill 名不能吞掉句末标点或误识别邮箱",
  );
  const options = await listQueueSkillOptions(work);
  assert.ok(options.some((skill) => skill.name === "lookup" && /primary sources/i.test(skill.description)));

  const rows = [
    { sourceKey: "Excel 第 2 行 · A-01", payload: { 编号: "A-01", 名称: "Alpha" } },
    { sourceKey: "Excel 第 3 行 · B-02", payload: { 编号: "B-02", 名称: "Beta" } },
  ];
  const messages = await queueMessagesFromPrompt(work, "请用 @lookup 核对 {{表格队列}} 并给出结论。", rows);
  assert.equal(messages.length, 2);
  assert.match(messages[0].message, /<skill name="lookup">/);
  assert.match(messages[0].message, /逐字段保留证据/);
  assert.match(messages[0].message, /"编号": "A-01"/);
  assert.doesNotMatch(messages[0].message, /B-02|Beta/, "一个会话不能收到另一行数据");
  assert.doesNotMatch(messages[0].message, /\{\{表格队列\}\}/);
  assert.match(messages[0].message, /不要读取、等待或汇总队列中的其它记录/);

  await assert.rejects(() => queueMessagesFromPrompt(work, "直接处理当前行", rows), /需要且只能有一个/);
  await assert.rejects(() => queueMessagesFromPrompt(work, "比较 {{表格队列}} 和 {{表格队列}}", rows), /需要且只能有一个/);
  await assert.rejects(() => queueMessagesFromPrompt(work, "请用 @missing 核对 {{表格队列}}", rows), /找不到 Skill @missing/);
  await assert.rejects(() => queueMessagesFromPrompt(work, "处理 {{表格队列}}", [
    { sourceKey: "oversized", payload: { value: "x".repeat(65_536) } },
  ]), /不能超过 65536 字节/);
  assert.equal(queueTitleFromInput("产品清单.xlsx", "请用 @lookup 处理 {{表格队列}}"), "产品清单 · 请用 @lookup 处理 当前行");
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log("✅ 队列 Prompt：唯一当前行、@Skill 冻结、逐行隔离和消息上限通过");
