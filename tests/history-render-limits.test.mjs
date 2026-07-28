import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const renderer = readFileSync(join(root, "renderer/app.js"), "utf8");

const sidebarSource = renderer.slice(
  renderer.indexOf("const SIDE_SHOW"),
  renderer.indexOf("const fmtT"),
);
assert.match(sidebarSource, /SIDE_HISTORY_PAGE_SIZE = 30/,
  "侧栏历史必须按固定批次展开");
assert.match(sidebarSource, /hist\.slice\(0, visibleCount\)/,
  "侧栏不能在一次展开后渲染全部历史");
assert.match(sidebarSource, /sidebarHistoryLimits\.set\(p\.path, nextCount\)/,
  "用户继续展开时只能增加一页");
assert.match(sidebarSource, /sidebarHistoryLimits\.delete\(p\.path\)/,
  "侧栏历史必须能立即收起释放 DOM");

const homeSource = renderer.slice(
  renderer.indexOf("function renderProjectHistoryList"),
  renderer.indexOf("const historyRefreshTimers"),
);
assert.match(homeSource, /HOME_HISTORY_PAGE_SIZE/,
  "项目主页历史必须使用分批上限");
assert.match(homeSource, /entries\.slice\(0, visibleCount\)/,
  "项目主页不能一次渲染全部历史");
assert.match(homeSource, /再显示/,
  "项目主页必须允许用户继续读取后续历史");

console.log("✅ 历史渲染上限：侧栏与项目主页均按批次展示");
