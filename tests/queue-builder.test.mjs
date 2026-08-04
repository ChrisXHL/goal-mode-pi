import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentQueue, queueMessagesFromTask } from "../src/queue-builder.ts";

const task = {
  schemaVersion: 2,
  taskId: "task-a",
  version: 3,
  primaryGoal: "逐条核对接口里的全部产品记录",
  latestRequest: "写回后必须重新读取验证",
  requirements: ["不得猜测", "写回后必须重新读取验证"],
  referencedSkills: [{ name: "workflow-skill", instructions: "按证据逐字段核对" }],
  updatedAt: new Date().toISOString(),
};
const spec = {
  title: "产品核对队列",
  itemPromptTemplate: "只核对 {{source_key}} 当前记录并给出逐字段证据，输入是 {{item}}。",
  items: [
    { sourceKey: "robot-a", payload: { id: "robot-a", fields: { name: "A" } } },
    { sourceKey: "robot-b", payload: { id: "robot-b", fields: { name: "B" } } },
  ],
  parallelEnabled: true,
  concurrency: 10,
};

const messages = queueMessagesFromTask(task, spec);
assert.equal(messages.length, 2);
assert.match(messages[0].message, /主目标：逐条核对接口里的全部产品记录/);
assert.match(messages[0].message, /写回后必须重新读取验证/);
assert.match(messages[0].message, /<skill name="workflow-skill">/);
assert.match(messages[0].message, /只核对 robot-a/);
assert.match(messages[0].message, /"id": "robot-a"/);
assert.doesNotMatch(messages[0].message, /robot-b/);
assert.equal("contract" in messages[0], false, "队列输入必须已经是普通会话消息，而不是执行合同");

const cwd = mkdtempSync(join(tmpdir(), "gm-queue-builder-v2-"));
try {
  const store = createAgentQueue(cwd, task, spec);
  const snapshot = store.getSnapshot();
  assert.equal(snapshot.items.length, 2);
  assert.equal(snapshot.dispatchConcurrency, 10);
  assert.equal(store.readItemMessage(snapshot.items[0].id), messages[0].message);

  const defaultParallel = createAgentQueue(cwd, task, {
    ...spec,
    title: "默认并发队列",
    parallelEnabled: undefined,
    concurrency: undefined,
  });
  assert.equal(defaultParallel.getSnapshot().dispatchConcurrency, 2,
    "Agent 队列未提供 parallelEnabled 时必须默认并发 2 个会话");

  const explicitSerial = createAgentQueue(cwd, task, {
    ...spec,
    title: "显式串行队列",
    parallelEnabled: false,
    concurrency: 10,
  });
  assert.equal(explicitSerial.getSnapshot().dispatchConcurrency, 1,
    "只有显式 parallelEnabled=false 时才应串行创建会话");

  assert.throws(() => queueMessagesFromTask(task, { ...spec, items: [...spec.items, spec.items[0]] }), /sourceKey 重复/);
  assert.throws(() => queueMessagesFromTask(task, {
    ...spec,
    items: [{ sourceKey: "oversized", payload: { value: "x".repeat(65_536) } }],
  }), /不能超过 65536 字节/);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}

const thinkingChainSource = readFileSync(join(import.meta.dirname, "..", "src", "thinking-chain-extension.ts"), "utf8");
assert.match(thinkingChainSource, /parallelEnabled: p\.parallel_enabled \?\? true/,
  "create_work_queue 工具的 parallel_enabled 缺省值必须是 true");
assert.match(thinkingChainSource, /parallel_enabled:[^\n]*默认开启且并发数为 2/,
  "create_work_queue 工具参数说明必须告知默认并发 2 个会话");

console.log("✅ 队列构建 v2：任务/Skill 冻结、默认并发 2 与显式串行语义通过");
