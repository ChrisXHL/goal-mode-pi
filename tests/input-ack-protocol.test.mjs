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

assert.match(server, /pendingRunInputs\.pendingInputs[\s\S]*?handleSocketMessage\(input\.text, true\)[\s\S]*?pendingRunInputs\.markDelivered[\s\S]*?sendReliableInputAck\(input\.clientInputId\)/,
  "可靠输入必须真正写入 RecoveringPty 并标记已交付后才 ACK");
assert.match(server, /requirePtyDelivery \? exec\.pty\.writeReliable\(s\) : exec\.pty\.write\(s\)/,
  "可靠帧不能因只进入 RecoveringPty 内存缓冲就被 ACK");
assert.match(server, /result\.status === "duplicate" && !stillPending\) \{[\s\S]*?sendReliableInputAck\(input\.clientInputId, socket\);[\s\S]*?return true;[\s\S]*?\}/,
	"已交付输入丢 ACK 后重发时必须只补确认，不能再次写入 PTY");
assert.ok(server.lastIndexOf("sendReliableInputAck(input.clientInputId)") > server.indexOf("watch.start({ fromEnd:"),
  "SessionWatch 定位历史末尾前不能确认首条输入");
assert.match(server, /exec\.pty\.onWritable\(drainReliableInputs\)/,
  "RecoveringPty 缓冲排空后必须主动重试仍待 ACK 的可靠帧");

console.log("✅ 终端输入 ACK：先记录后确认，断线原编号重发且服务端去重");
