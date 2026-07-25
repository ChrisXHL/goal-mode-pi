import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "renderer/index.html"), "utf8");
const renderer = readFileSync(join(root, "renderer/app.js"), "utf8");
const server = readFileSync(join(root, "src/server.ts"), "utf8");
execFileSync(process.execPath, ["--check", join(root, "renderer/app.js")], { stdio: "pipe" });

assert.doesNotMatch(html, /id="newThreadBtn"/, "顶栏不应再保留独立的新会话按钮");
assert.match(renderer, /fresh\.className = "pn-new"/, "项目行必须提供悬停出现的新建会话图标");
assert.match(renderer, /requestThread\(p\.path, "", \{ forceNew: true \}\)/, "点击图标必须明确请求全新会话");
assert.match(
  renderer,
  /mode === "live" && activeThreadView === "main" && !mainThreadSession && current === path/,
  "主空会话只能被同一项目复用，切换到其他项目时必须创建独立会话",
);
assert.match(renderer, /forceNew \? "&new=1" : ""/, "新建意图必须传给内嵌会话");
assert.match(renderer, /forceNew && !sessId \? "&new=1" : ""/, "新建意图必须传给 PTY 服务端");
assert.match(server, /const forceNewSession = .*get\("new"\) === "1"/, "服务端必须识别明确的新建意图");
assert.match(server, /forceNewSession \? undefined : reusableEmptySession\(cwd\)/, "明确新建时不可复用空会话");

console.log("✅ 新建会话入口：项目行图标、强制新建意图和服务端隔离均已接通");
