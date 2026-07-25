import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queueEditingProblem, QueueStore } from "../src/queue-store.ts";

const work = mkdtempSync(join(tmpdir(), "gm-queue-edit-"));

try {
  const store = QueueStore.create(work, [
    { sourceKey: "row-1", message: "原消息 1" },
    { sourceKey: "row-2", message: "原消息 2" },
  ], { queueId: "editable", title: "原队列", dispatchConcurrency: 2 });
  const before = store.getSnapshot();
  assert.equal(queueEditingProblem(before), "");

  const edited = await store.replacePendingMessages([
    { itemId: before.items[0].id, expectedVersion: before.items[0].version, message: "修改后的消息 1" },
    { itemId: before.items[1].id, expectedVersion: before.items[1].version, message: "修改后的消息 2" },
  ]);
  assert.equal(edited.items[0].version, 1);
  assert.notEqual(edited.items[0].messageRef, before.items[0].messageRef);
  assert.notEqual(edited.items[0].messageDigest, before.items[0].messageDigest);
  assert.equal(store.readItemMessage(before.items[0].id), "修改后的消息 1");

  const reloaded = new QueueStore(work, "editable");
  assert.equal(reloaded.readItemMessage(before.items[1].id), "修改后的消息 2", "编辑后的消息必须能从 WAL 和快照恢复");
  const beforeNoop = reloaded.getSnapshot();
  const afterNoop = await reloaded.replacePendingMessages([{
    itemId: beforeNoop.items[0].id,
    expectedVersion: beforeNoop.items[0].version,
    message: "修改后的消息 1",
  }]);
  assert.equal(afterNoop.seq, beforeNoop.seq, "相同内容的网络重试必须幂等，不能制造新版本");
  const staleRetry = await reloaded.replacePendingMessages([{
    itemId: beforeNoop.items[0].id,
    expectedVersion: 0,
    message: "修改后的消息 1",
  }]);
  assert.equal(staleRetry.seq, beforeNoop.seq, "响应丢失后的旧版本号重试也必须被识别为同一修改");

  await reloaded.patchQueue({ title: "新队列", dispatchConcurrency: 3 });
  assert.equal(reloaded.getSnapshot().title, "新队列");
  assert.equal(reloaded.getSnapshot().dispatchConcurrency, 3);

  await reloaded.patchQueue({ state: "dispatching" });
  assert.match(queueEditingProblem(reloaded.getSnapshot()), /仍在派发/);
  await assert.rejects(
    reloaded.replacePendingMessages([{ itemId: before.items[0].id, message: "不能并行改写" }]),
    /先停止派发/,
  );
  const claimed = await reloaded.claimNext();
  await reloaded.patchQueue({ state: "paused" });
  assert.match(queueEditingProblem(reloaded.getSnapshot()), new RegExp(claimed.sourceKey));
  await assert.rejects(
    reloaded.replacePendingMessages([{ itemId: claimed.id, message: "不能改写在途消息" }]),
    /仍在创建会话/,
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log("✅ 队列重新编辑：待派发消息持久化、幂等与在途保护通过");
