import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const renderer = readFileSync(join(root, "renderer/app.js"), "utf8");
const server = readFileSync(join(root, "src/server.ts"), "utf8");

assert.match(renderer, /TERMINAL_INPUT_PROTOCOL = "goal-mode-pi-terminal-v1"/);
assert.match(renderer, /pendingInputFrames\.set\(clientInputId, frame\)[\s\S]*?sendPendingInputFrame\(ws, frame\)/,
  "客户端必须先把输入放进未确认队列，再尝试 WebSocket 发送");
assert.match(renderer, /message\.type === "input-ack"[\s\S]*?pendingInputFrames\.delete\(message\.clientInputId\)/,
  "客户端只能在应用层 ACK 后清除输入");
assert.match(renderer, /socket\.onopen[\s\S]*?flushPendingTerminalInputs\(socket\)/,
  "每次重连都必须补发未确认输入");

const acceptAt = server.indexOf("pendingRunInputs.acceptInput(");
const ackAt = server.indexOf('type: "input-ack"');
const drainAt = server.indexOf("drainReliableInputs();", ackAt);
assert.ok(acceptAt >= 0 && ackAt > acceptAt && drainAt > ackAt,
  "服务端必须先安全记录，再 ACK，最后才尝试交给 PTY");
assert.match(server, /pendingRunInputs\.pendingInputs[\s\S]*?handleSocketMessage\(input\.text\)[\s\S]*?pendingRunInputs\.markDelivered/,
  "交接槽里的输入只能在实际交给 RecoveringPty 后标记已交付");
assert.match(server, /result\.status === "accepted" \|\| result\.status === "duplicate"/,
  "首次输入与丢 ACK 后的重复输入都应得到 ACK");

console.log("✅ 终端输入 ACK：先记录后确认，断线原编号重发且服务端去重");
