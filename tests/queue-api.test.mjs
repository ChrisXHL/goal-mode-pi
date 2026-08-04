import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueStore, listQueueIds } from "../src/queue-store.ts";

const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once("error", reject);
  probe.listen(0, "127.0.0.1", () => {
    const address = probe.address();
    probe.close(() => resolve(address.port));
  });
});
const waitForServer = async (base, child) => {
  for (let i = 0; i < 80; i++) {
    if (child.exitCode != null) throw new Error("server 提前退出");
    try { if ((await fetch(`${base}/defaults`)).ok) return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("等待 queue API 启动超时");
};
const writeSendingReceipt = (cwd, item, message) => {
  const canonicalCwd = realpathSync(cwd);
  const stableDigest = createHash("sha256")
    .update(`${canonicalCwd}\0${item.correlationId}`)
    .digest("hex");
  const launchDir = join(canonicalCwd, ".goal-mode-pi", "session-launches");
  mkdirSync(launchDir, { recursive: true });
  writeFileSync(join(launchDir, `${stableDigest}.json`), `${JSON.stringify({
    schemaVersion: 1,
    correlationId: item.correlationId,
    cwd: canonicalCwd,
    messageDigest: createHash("sha256").update(message).digest("hex"),
    runToken: `queue-run-${stableDigest.slice(0, 48)}`,
    clientInputId: `queue-input-${stableDigest.slice(0, 48)}`,
    sessionId: `queue-${stableDigest.slice(0, 48)}`,
    phase: "sending",
    createdAt: new Date().toISOString(),
    deliveryAttemptedAt: new Date().toISOString(),
  }, null, 2)}\n`);
};

const root = join(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "gm-queue-api-v2-work-"));
const home = mkdtempSync(join(tmpdir(), "gm-queue-api-v2-home-"));
const workAlias = `${work}-alias`;
symlinkSync(work, workAlias, "dir");
const queueSkillDir = join(work, ".pi", "skills", "api-lookup");
mkdirSync(queueSkillDir, { recursive: true });
writeFileSync(join(queueSkillDir, "SKILL.md"), `---
name: api-lookup
description: API queue test skill.
---

每个会话必须保留当前行的来源证据。
`);

// 模拟上次应用在普通会话交接中崩溃；首次读取应停住且不自动重发。
const interrupted = QueueStore.create(work, [{ sourceKey: "stale", message: "stale message" }], { queueId: "interrupted" });
await interrupted.patchQueue({ state: "dispatching" });
const interruptedItem = await interrupted.claimNext();
// 持久回执已经进入 sending，但没有任何 session 生命周期证据：这仍然必须
// fail closed。完全没有回执的 claim 才能证明尚未触碰会话并安全释放。
writeSendingReceipt(work, interruptedItem, "stale message");
// 另一个旧队列只进入 dispatching、尚未 claim；直接启动新队列时仍会一起恢复，
// 但旧队列的异常只能停住它自己，不能限制新队列。
const stalePending = QueueStore.create(work, [{ sourceKey: "pending", message: "pending message" }], { queueId: "stale-pending" });
await stalePending.patchQueue({ state: "dispatching" });
QueueStore.create(work, [{ sourceKey: "target", message: "target message" }], { queueId: "direct-start-target" });

const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ["--experimental-strip-types", "src/server.ts"], {
  cwd: root,
  env: { ...process.env, HOME: home, PORT: String(port), WORKDIR: work },
  stdio: ["ignore", "pipe", "pipe"],
});
let stderr = "";
child.stderr.on("data", (chunk) => { stderr += chunk; });
try {
  await waitForServer(base, child);
  const directStart = await fetch(`${base}/queues/direct-start-target/start?cwd=${encodeURIComponent(work)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  assert.equal(directStart.status, 200);
  const directStartBody = await directStart.json();
  assert.equal(new QueueStore(work, "interrupted").getSnapshot().items[0].lastError?.ambiguous, true,
    "直接点开始前必须恢复同项目旧的在途派发");
  assert.equal(new QueueStore(work, "stale-pending").getSnapshot().state, "paused",
    "没有在途 Item 的旧 dispatching 队列也必须恢复成可继续状态");
  assert.equal(directStartBody.snapshot.state, "dispatching");
  assert.equal(directStartBody.snapshot.items[0].status, "dispatching",
    "旧队列派发结果不确定时，新队列仍应开始自己的首消息交接");
  assert.doesNotMatch(directStartBody.snapshot.pausedReason || "", /旧队列|运行状态|并发/,
    "旧队列和已派发会话不得限制新队列");

  const addedAlias = await fetch(`${base}/projects/add`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: workAlias }),
  });
  assert.equal(addedAlias.status, 200);
  assert.equal((await addedAlias.json()).path, realpathSync(work), "添加项目必须把 canonical identity 返回前端");
  const skillsResponse = await fetch(`${base}/queues/skills?cwd=${encodeURIComponent(work)}`);
  assert.equal(skillsResponse.status, 200);
  assert.ok((await skillsResponse.json()).skills.some((skill) => skill.name === "api-lookup"), "@Skill 菜单必须来自真实 Pi Skill 目录");
  let listed = await (await fetch(`${base}/queues?cwd=${encodeURIComponent(`${work}/.`)}`)).json();
  assert.equal(listed.queues.find((queue) => queue.id === "interrupted").state, "needs_attention");
  assert.equal(new QueueStore(work, "interrupted").getSnapshot().items[0].status, "dispatch_failed");

  // 两个首次动作同时到达时只能创建一个 Coordinator/QueueStore 写者。
  const singleflight = QueueStore.create(work, [{ sourceKey: "one", message: "one" }], { queueId: "singleflight" });
  const concurrentCancel = await Promise.all([1, 2].map(() => fetch(`${base}/queues/singleflight/cancel-pending?cwd=${encodeURIComponent(work)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  })));
  assert.equal(concurrentCancel.every((response) => response.ok), true);
  const eventSeqs = readFileSync(join(singleflight.dir, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line).seq);
  assert.equal(new Set(eventSeqs).size, eventSeqs.length, "并发首次动作不能追加重复 seq 事件");

  const originStore = QueueStore.create(work, [{ sourceKey: "origin-row", message: "origin message" }], { queueId: "origin-lookup", title: "来源队列" });
  await originStore.patchQueue({ state: "dispatching" });
  const originItem = await originStore.claimNext();
  await originStore.markDispatched(originItem.id, "queue-origin-session", "2026-07-22T00:00:00.000Z");
  const originResponse = await fetch(`${base}/queues/origin?cwd=${encodeURIComponent(work)}&session=queue-origin-session`);
  assert.equal(originResponse.status, 200);
  assert.deepEqual((await originResponse.json()).origin, {
    queueId: "origin-lookup",
    queueTitle: "来源队列",
    queueState: "dispatching",
    itemId: originItem.id,
    sourceKey: "origin-row",
  });
  const originItemResponse = await fetch(`${base}/queues/origin-lookup/items/${encodeURIComponent(originItem.id)}?cwd=${encodeURIComponent(work)}`);
  assert.equal(originItemResponse.status, 200);
  assert.equal((await originItemResponse.json()).item.sessionId, "queue-origin-session", "队列控制页必须能精确读取创建当前会话的条目");
  assert.equal((await fetch(`${base}/queues/origin?cwd=${encodeURIComponent(work)}&session=manual-session`)).status, 404,
    "普通手动会话不能伪造返回队列入口");

  // 损坏的 v2 队列只影响自身恢复，不得限制同项目的新队列。
  const corruptWork = join(work, "corrupt-project");
  mkdirSync(corruptWork, { recursive: true });
  const corrupt = QueueStore.create(corruptWork, [{ sourceKey: "bad", message: "bad" }], { queueId: "a-corrupt-v2" });
  const corruptEvents = join(corrupt.dir, "events.jsonl");
  writeFileSync(corruptEvents, `${readFileSync(corruptEvents, "utf8")}{not-json}\n`);
  QueueStore.create(corruptWork, [{ sourceKey: "safe", message: "safe" }], { queueId: "z-target" });
  const corruptSiblingStart = await fetch(`${base}/queues/z-target/start?cwd=${encodeURIComponent(corruptWork)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  assert.equal(corruptSiblingStart.status, 200);
  const corruptSiblingBody = await corruptSiblingStart.json();
  assert.equal(corruptSiblingBody.snapshot.state, "dispatching");
  assert.equal(corruptSiblingBody.snapshot.items[0].status, "dispatching",
    "损坏的旧队列不得阻止新队列领取自己的消息");

  // 明确的 legacy v1 只读队列不参与 v2 容量核算；请求应到达目标队列自己的安全校验。
  const legacyWork = join(work, "legacy-project");
  const legacyDir = join(legacyWork, ".goal-mode-pi", "queues", "a-legacy-v1");
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, "snapshot.json"), JSON.stringify({ schemaVersion: 1, id: "a-legacy-v1" }));
  const legacySentinel = QueueStore.create(legacyWork, [{ sourceKey: "sentinel", message: "sentinel" }], { queueId: "z-sentinel" });
  await legacySentinel.patchQueue({ state: "dispatching" });
  const legacySentinelItem = await legacySentinel.claimNext();
  await legacySentinel.markDispatchFailed(legacySentinelItem.id, {
    message: "sentinel ambiguous", occurredAt: new Date().toISOString(), ambiguous: true,
  });
  writeSendingReceipt(legacyWork, legacySentinelItem, "sentinel");
  const legacyStart = await fetch(`${base}/queues/z-sentinel/start?cwd=${encodeURIComponent(legacyWork)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  assert.equal(legacyStart.status, 400, "legacy 队列不能把目标请求变成 409");
  assert.match((await legacyStart.json()).error, /存在结果不确定的派发/);

  const importedResponse = await fetch(`${base}/queues/import`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      cwd: work,
      fileName: "robots.csv",
      fileBase64: Buffer.from("id,name\nr1,Robot A\nr2,Robot B\n").toString("base64"),
      prompt: "使用 @api-lookup 逐项核对 {{表格队列}}",
      dispatchConcurrency: 9,
      startImmediately: false,
    }),
  });
  assert.equal(importedResponse.status, 201);
  const importedBody = await importedResponse.json();
  assert.equal(importedBody.imported.count, 2);
  assert.equal(importedBody.snapshot.state, "ready");
  assert.equal(importedBody.snapshot.dispatchConcurrency, 9);
  const importedStore = new QueueStore(work, importedBody.snapshot.id);
  const importedItems = importedStore.getSnapshot().items;
  assert.match(importedStore.readItemMessage(importedItems[0].id), /Robot A/);
  assert.match(importedStore.readItemMessage(importedItems[0].id), /<skill name="api-lookup">/);
  assert.match(importedStore.readItemMessage(importedItems[0].id), /保留当前行的来源证据/);
  assert.doesNotMatch(importedStore.readItemMessage(importedItems[0].id), /Robot B/, "每个普通会话只能收到自己的当前行");

  const editedQueueResponse = await fetch(`${base}/queues/${importedBody.snapshot.id}?cwd=${encodeURIComponent(work)}`, {
    method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "机器人核对（已编辑）", dispatchConcurrency: 10, appendPrompt: "公共补充：写明证据等级。" }),
  });
  assert.equal(editedQueueResponse.status, 200);
  const editedQueueBody = await editedQueueResponse.json();
  assert.equal(editedQueueBody.snapshot.title, "机器人核对（已编辑）");
  assert.equal(editedQueueBody.snapshot.dispatchConcurrency, 10);
  assert.equal(editedQueueBody.appendedTo, 2);
  const afterBulkEdit = new QueueStore(work, importedBody.snapshot.id);
  assert.match(afterBulkEdit.readItemMessage(importedItems[0].id), /公共补充：写明证据等级。$/);
  assert.match(afterBulkEdit.readItemMessage(importedItems[1].id), /公共补充：写明证据等级。$/);

  const editableItemResponse = await fetch(
    `${base}/queues/${importedBody.snapshot.id}/items/${importedItems[0].id}?cwd=${encodeURIComponent(work)}`,
  );
  const editableItem = await editableItemResponse.json();
  const editedItemResponse = await fetch(
    `${base}/queues/${importedBody.snapshot.id}/items/${importedItems[0].id}?cwd=${encodeURIComponent(work)}`,
    {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: `${editableItem.message}\n\n单条补充：只核对 Robot A。`, expectedVersion: editableItem.item.version }),
    },
  );
  assert.equal(editedItemResponse.status, 200);
  assert.match(new QueueStore(work, importedBody.snapshot.id).readItemMessage(importedItems[0].id), /单条补充：只核对 Robot A。$/);

  const inFlightEditStore = new QueueStore(work, importedBody.snapshot.id);
  await inFlightEditStore.patchQueue({ state: "dispatching" });
  const inFlightEditItem = await inFlightEditStore.claimNext();
  const rejectedInFlightEdit = await fetch(
    `${base}/queues/${importedBody.snapshot.id}/items/${inFlightEditItem.id}?cwd=${encodeURIComponent(work)}`,
    {
      method: "PATCH", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "不应写入", expectedVersion: inFlightEditItem.version }),
    },
  );
  assert.equal(rejectedInFlightEdit.status, 400);
  assert.match((await rejectedInFlightEdit.json()).error, /先停止派发|仍在创建会话/);

  const beforeBadImport = listQueueIds(work);
  const badImportResponse = await fetch(`${base}/queues/import`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      cwd: work,
      fileName: "robots.csv",
      fileBase64: Buffer.from("id,name\nr1,Robot A\n").toString("base64"),
      prompt: "逐项核对当前记录",
      startImmediately: false,
    }),
  });
  assert.equal(badImportResponse.status, 400);
  assert.match((await badImportResponse.json()).error, /表格队列/);
  assert.deepEqual(listQueueIds(work), beforeBadImport, "缺少当前行占位符时不能留下半成品队列");

  const apiItems = Array.from({ length: 250 }, (_, index) => ({ sourceKey: `row-${index + 1}`, message: `message ${index + 1}` }));
  const createdResponse = await fetch(`${base}/queues`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd: `${work}/.`, title: "API v2 smoke", items: apiItems, dispatchConcurrency: 3 }),
  });
  assert.equal(createdResponse.status, 201);
  const created = await createdResponse.json();
  const id = created.snapshot.id;
  assert.equal(created.snapshot.cwd, realpathSync(work));
  assert.equal(created.snapshot.dispatchConcurrency, 3);
  const projects = (await (await fetch(`${base}/projects`)).json()).projects;
  assert.equal(projects.filter((project) => project.path === realpathSync(work)).length, 1,
    "symlink 与 canonical cwd 不能在侧栏形成两个项目");
  assert.equal(projects.some((project) => project.path === workAlias), false,
    "侧栏不得保留 symlink 别名");
  listed = await (await fetch(`${base}/queues?cwd=${encodeURIComponent(work)}`)).json();
  assert.equal(listed.queues.find((queue) => queue.id === id).stats.total, 250);

  const firstPage = await (await fetch(`${base}/queues/${id}?cwd=${encodeURIComponent(work)}&offset=0&limit=200`)).json();
  const secondPage = await (await fetch(`${base}/queues/${id}?cwd=${encodeURIComponent(work)}&offset=200&limit=200`)).json();
  assert.equal(firstPage.snapshot.items.length, 200);
  assert.equal(secondPage.snapshot.items.length, 50);
  assert.equal(secondPage.page.filteredTotal, 250);

  const invalidConcurrencyPatch = await fetch(`${base}/queues/${id}?cwd=${encodeURIComponent(work)}`, {
    method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ dispatchConcurrency: 11 }),
  });
  assert.equal(invalidConcurrencyPatch.status, 400, "已有队列不能把并发上限改到 10 以上");
  assert.match((await invalidConcurrencyPatch.json()).error, /1-10 的整数/);
  assert.equal(new QueueStore(work, id).getSnapshot().dispatchConcurrency, 3);

  const invalidPage = await fetch(`${base}/queues/${id}?cwd=${encodeURIComponent(work)}&offset=-1&limit=201`);
  assert.equal(invalidPage.status, 400);
  const invalidStatus = await fetch(`${base}/queues/${id}?cwd=${encodeURIComponent(work)}&status=verified`);
  assert.equal(invalidStatus.status, 400);

  // stop 只改变派发闸门；取消只落到 pending。
  await new QueueStore(work, id).patchQueue({ state: "dispatching" });
  const stopped = await fetch(`${base}/queues/${id}/stop-dispatch?cwd=${encodeURIComponent(work)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  assert.equal((await stopped.json()).snapshot.state, "paused");
  const cancelled = await fetch(`${base}/queues/${id}/cancel-pending?cwd=${encodeURIComponent(work)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  const cancelledBody = await cancelled.json();
  assert.equal(cancelledBody.snapshot.state, "cancelled");
  assert.equal(cancelledBody.stats.cancelled, 250);

  const removedAction = await fetch(`${base}/queues/${id}/pause?cwd=${encodeURIComponent(work)}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  assert.equal(removedAction.status, 404, "旧 worker pause API 不得继续伪装可用");

  const deleted = await fetch(`${base}/queues/${id}?cwd=${encodeURIComponent(work)}`, { method: "DELETE" });
  assert.equal(deleted.status, 200);
  const deletedBody = await deleted.json();
  assert.equal(deletedBody.deleted, true);
  assert.equal(deletedBody.recoverable, true);
  assert.equal(listQueueIds(work).includes(id), false, "删除后旧队列不能再参与列表、恢复或新队列并发核算");
  assert.equal(readdirSync(join(work, ".goal-mode-pi", "queues", ".deleted")).some((name) => name.startsWith(`${id}-`)), true,
    "删除必须保留本地可恢复归档");
  assert.equal((await fetch(`${base}/queues/${id}?cwd=${encodeURIComponent(work)}`)).status, 404);

  const activeDeleteStore = QueueStore.create(work, [{ sourceKey: "active-delete", message: "active delete" }], { queueId: "active-delete" });
  await activeDeleteStore.patchQueue({ state: "dispatching" });
  const activeDelete = await fetch(`${base}/queues/active-delete?cwd=${encodeURIComponent(work)}`, { method: "DELETE" });
  assert.equal(activeDelete.status, 400, "派发中的队列不能靠删除绕过原子交接");
  assert.match((await activeDelete.json()).error, /暂不能删除/);
  await activeDeleteStore.patchQueue({ state: "paused" });
  assert.equal((await fetch(`${base}/queues/active-delete?cwd=${encodeURIComponent(work)}`, { method: "DELETE" })).status, 200,
    "停止派发并收口后应可删除");

  const badId = "invalid-concurrency";
  const beforeInvalidCreate = listQueueIds(work);
  const invalidCreate = await fetch(`${base}/queues`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd: work, title: badId, items: [{ sourceKey: "x", message: "x" }], dispatchConcurrency: 2.5 }),
  });
  assert.equal(invalidCreate.status, 400);
  assert.deepEqual(listQueueIds(work), beforeInvalidCreate, "非法创建不能留下随机 queueId 的半成品");
  assert.equal(readdirSync(join(work, ".goal-mode-pi", "queues")).some((name) => name.startsWith(".pending-")), false);

  const tooLargeCreate = await fetch(`${base}/queues`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd: work, items: [{ sourceKey: "too-large", message: "x".repeat(65_536) }] }),
  });
  assert.equal(tooLargeCreate.status, 400, "超出可靠输入槽上限的消息必须在创建前拒绝");
  assert.deepEqual(listQueueIds(work), beforeInvalidCreate);
} finally {
  if (child.exitCode == null) {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
  }
  unlinkSync(workAlias);
  rmSync(work, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}
assert.equal(stderr.trim(), "", stderr);
console.log("✅ Queue API v2：恢复、分页、停止/取消、可恢复删除与新队列隔离通过");
