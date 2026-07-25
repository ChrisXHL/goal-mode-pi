import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { OrdinarySessionLauncher } from "../src/session-launcher.ts";

const work = mkdtempSync(join(tmpdir(), "gm-ordinary-session-launcher-"));
const runs = new Map();
const seenInputs = new Set();
let connections = 0;
let deliveredInputs = 0;
let receivedInputFrames = 0;
let persistTranscript = true;
let sendAck = true;
const ptySockets = new Map();

const server = createServer((req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  if (url.pathname !== "/run/info") return void res.writeHead(404).end();
  const run = runs.get(url.searchParams.get("run"));
  if (!run) return void res.writeHead(404).end("not ready");
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(run));
});
const wss = new WebSocketServer({ server, path: "/pty" });
wss.on("connection", (ws, req) => {
  connections++;
  const url = new URL(req.url || "/", "http://localhost");
  const cwd = url.searchParams.get("cwd");
  const runToken = url.searchParams.get("run");
  const sessionId = url.searchParams.get("session") || url.searchParams.get("newSession");
  const sessionDir = join(cwd, ".goal-mode-pi", "sessions", sessionId);
  mkdirSync(sessionDir, { recursive: true });
  runs.set(runToken, { cwd, sessionId, connectionGeneration: connections });
  ptySockets.set(sessionId, ws);
  ws.once("close", () => ptySockets.delete(sessionId));
  ws.on("message", (raw) => {
    const frame = JSON.parse(raw.toString());
    if (frame.type === "resize") return;
    if (frame.protocol !== "goal-mode-pi-terminal-v1" || frame.type !== "input") return;
    receivedInputFrames++;
    if (!seenInputs.has(frame.clientInputId)) {
      seenInputs.add(frame.clientInputId);
      deliveredInputs++;
      const text = String(frame.data).replace(/^\x1b\[200~/, "").replace(/\x1b\[201~\r$/, "");
      if (persistTranscript) {
        writeFileSync(join(sessionDir, "session.jsonl"), `${JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text }] } })}\n`);
      }
    }
    if (sendAck) ws.send(JSON.stringify({ protocol: frame.protocol, type: "input-ack", clientInputId: frame.clientInputId }));
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
const base = `http://127.0.0.1:${address.port}`;
const launcher = new OrdinarySessionLauncher({
  httpBaseUrl: base,
  readyTimeoutMs: 2_000,
  ackTimeoutMs: 2_000,
  transcriptTimeoutMs: 2_000,
});

try {
  for (const localOnly of ["/model gpt-test", "/compact", "!sleep 10", "/unknown-extension"]) {
    assert.throws(() => launcher.validateMessage(localOnly), /必须是普通任务/,
      `Queue 不能把本地命令当作永不收口的普通任务：${localOnly}`);
  }
  const request = { cwd: `${work}/.`, correlationId: "queue-a:item-1", message: "核对当前记录\n并给出证据" };
  const first = await launcher.launch(request);
  assert.match(first.sessionId, /^queue-[a-f0-9]{48}$/);
  assert.ok(first.acceptedAt);
  assert.equal(connections, 1);
  assert.equal(deliveredInputs, 1);

  // Queue 只负责可靠提交首消息。确认 transcript 后内部连接必须主动 detach，
  // 不能长期成为一种特殊 session owner；真正 runtime 由 server 按 session 持有。
  for (let retry = 0; retry < 20 && ptySockets.has(first.sessionId); retry++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(ptySockets.has(first.sessionId), false, "派发完成后 Queue launcher 必须释放 WebSocket attachment");
  assert.equal([...runs.values()].some((run) => run.sessionId === first.sessionId), true, "派发证据仍必须绑定同一普通 session");

  const duplicate = await launcher.launch(request);
  assert.deepEqual(duplicate, first);
  assert.equal(connections, 1, "持久回执命中后不得新建第二条普通会话连接");
  assert.equal(deliveredInputs, 1, "同一 correlationId 的首条消息只能落盘一次");

  rmSync(join(work, ".goal-mode-pi", "sessions", first.sessionId), { recursive: true, force: true });
  await assert.rejects(
    launcher.launch(request),
    (error) => error?.ambiguous === true && /消息记录已缺失/.test(error.message),
    "回执不能在会话证据丢失后伪造 dispatched",
  );
  assert.equal(connections, 1, "证据缺失时不得静默创建第二个会话");

  persistTranscript = false;
  const acknowledgedOnly = { cwd: work, correlationId: "queue-a:item-ack-only", message: "只确认终端输入" };
  const acknowledgedReceipt = await launcher.launch(acknowledgedOnly);
  assert.match(acknowledgedReceipt.sessionId, /^queue-[a-f0-9]{48}$/,
    "可靠 ACK 已证明会话启动，不能因为 transcript 延迟显示失败");
  const connectionsAfterAck = connections;
  const inputsAfterAck = deliveredInputs;
  assert.deepEqual(await launcher.launch(acknowledgedOnly), acknowledgedReceipt,
    "ACK 过但 transcript 尚不可见时应复用同一会话回执");
  assert.equal(connections, connectionsAfterAck);
  assert.equal(deliveredInputs, inputsAfterAck, "ACK 回执必须成为禁止重送的持久边界");

  const stillRunning = launcher.reconcileAfterRestart(acknowledgedOnly, () => true);
  assert.equal(stillRunning.status, "ambiguous", "runtime 尚在运行时不能把 ACK 回执降级为可重试");
  const safelyRetryable = launcher.reconcileAfterRestart(acknowledgedOnly, () => false);
  assert.equal(safelyRetryable.status, "retryable", "已停止且没有 JSONL 的空会话应安全释放");
  seenInputs.clear(); // 模拟宿主重启后服务端内存去重墓碑已经消失。
  persistTranscript = true;
  const recoveredAck = await launcher.launch(acknowledgedOnly);
  assert.match(recoveredAck.sessionId, /^queue-[a-f0-9]{48}$/);
  assert.equal(deliveredInputs, inputsAfterAck + 1, "安全对账后应复用同一 identity 重新交付一次");

  // 服务端已经收到并写入，但 ACK 在网络中丢失：即使短期去重墓碑将来过期，
  // 持久 sending 回执也必须阻止人工 retry 再发一帧。
  persistTranscript = false;
  sendAck = false;
  const ackLost = { cwd: work, correlationId: "queue-a:item-ack-lost", message: "ACK 丢失也只能一次" };
  await assert.rejects(
    launcher.launch(ackLost),
    (error) => error?.ambiguous === true && /确认首条消息超时/.test(error.message),
  );
  const framesAfterAckLoss = receivedInputFrames;
  const connectionsAfterAckLoss = connections;
  await assert.rejects(
    launcher.launch(ackLost),
    (error) => error?.ambiguous === true && /已开始发送.*不会重复发送/.test(error.message),
  );
  assert.equal(receivedInputFrames, framesAfterAckLoss, "ACK 丢失后的 retry 不能再次发送同一帧");
  assert.equal(connections, connectionsAfterAckLoss);
  persistTranscript = true;
  sendAck = true;

  await assert.rejects(
    launcher.launch({ ...request, message: "不同消息" }),
    /同一 correlationId 已绑定不同目录或消息/,
  );
  await assert.rejects(
    launcher.launch({ cwd: work, correlationId: "queue-a:item-empty", message: '<skill name="only-control">hidden</skill>' }),
    /没有可见用户任务/,
  );
  await assert.rejects(
    launcher.launch({ cwd: work, correlationId: "queue-a:item-too-large", message: "x".repeat(65_536) }),
    /不能超过 65536 字节/,
  );
  assert.equal(connections, connectionsAfterAckLoss, "不可确认的控制标签或超长消息不能创建会话");

} finally {
  launcher.dispose();
  await new Promise((resolve) => wss.close(resolve));
  await new Promise((resolve) => server.close(resolve));
  rmSync(work, { recursive: true, force: true });
}

console.log("✅ OrdinarySessionLauncher：复用普通 /pty 协议、稳定 sessionId、首消息回读和幂等回执通过");
