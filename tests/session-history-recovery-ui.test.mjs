import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const renderer = readFileSync(join(root, "renderer/app.js"), "utf8");

// 真实事故：第一次 /projects 失败时，await loadProjects() 过去会立即返回，
// iframe 因 projects=[] 跳过 cwd/session 路由，后续后台重试成功也无法恢复会话。
const mergeStart = renderer.indexOf("function mergeProjectSnapshots");
const loadStart = renderer.indexOf("async function loadProjects", mergeStart);
const loadEnd = renderer.indexOf("// 相对时间", loadStart);
assert.ok(mergeStart >= 0 && loadStart > mergeStart && loadEnd > loadStart);
const loadHarness = `
let projects = [], projectsLoadState = "loading", projectsRetryTimer = null;
${renderer.slice(mergeStart, loadEnd)}
globalThis.runProjectRecovery = async () => {
  await loadProjects();
  return { projects, projectsLoadState };
};
`;
let projectFetches = 0;
const projectContext = {
  fetch: async () => {
    projectFetches++;
    if (projectFetches === 1) throw new TypeError("Failed to fetch");
    return { ok: true, json: async () => ({ projects: [{ path: "/project", name: "project" }] }) };
  },
  renderSidebar() {},
  clearTimeout() {},
  setTimeout(callback) { callback(); return 1; },
};
vm.runInNewContext(loadHarness, projectContext);
const recoveredProjects = await projectContext.runProjectRecovery();
assert.equal(projectFetches, 2, "第一次项目请求失败后必须在同一 await 链中重试");
assert.equal(recoveredProjects.projectsLoadState, "ready");
assert.equal(recoveredProjects.projects[0].path, "/project", "loadProjects 返回前必须已经拿到重试结果");

const initSource = renderer.slice(renderer.indexOf("(async function init()"), renderer.indexOf("})();", renderer.indexOf("(async function init()")) + 5);
const embeddedBranch = initSource.indexOf("if (embeddedThread && launchCwd)");
const awaitedProjects = initSource.indexOf("await loadProjects()");
assert.ok(embeddedBranch >= 0 && embeddedBranch < awaitedProjects,
  "历史 iframe 必须先按父页面给定的 cwd/session 启动，不能等待项目列表");
assert.match(initSource, /if \(embeddedThread && launchCwd\)[\s\S]*?startLive\(launchSession \|\| undefined,[\s\S]*?void loadProjects\(\)/,
  "iframe 启动会话后仍应异步恢复侧栏项目元数据");

const historyRestore = renderer.slice(
  renderer.indexOf("async function restoreSupervisorHistory"),
  renderer.indexOf("// 思维链不是", renderer.indexOf("async function restoreSupervisorHistory")),
);
assert.match(historyRestore, /for \(const retryDelay of \[0, 200, 600, 1200, 2500\]\)/,
  "监督历史首次读取失败必须做有上限的短重试");
assert.match(historyRestore, /监督记录暂时没加载出来，正在自动重试/,
  "持续失败时不能静默显示空面板");
assert.match(historyRestore, /supervisorHistoryRetryTimer = setTimeout/,
  "监督历史短重试用尽后必须继续后台自愈");

const startLiveSource = renderer.slice(
  renderer.indexOf("function startLive"),
  renderer.indexOf("// 建立/重建 pty", renderer.indexOf("function startLive")),
);
const unknownBranch = startLiveSource.slice(
  startLiveSource.indexOf('if (owner.status === "unknown")'),
  startLiveSource.indexOf('if (owner.status === "active")'),
);
assert.match(unknownBranch, /await restoreSupervisorHistory\(sessId, runToken, runCwd\)/,
  "活动状态暂时未知时仍必须读取磁盘监督历史");
assert.ok(
  unknownBranch.indexOf("await restoreSupervisorHistory") < unknownBranch.indexOf("return;"),
  "不能在恢复历史前提前退出",
);

assert.match(historyRestore, /activeSessionId === sessionId/,
  "监督历史必须绑定稳定的 sessionId");
assert.match(historyRestore, /activeRunToken === runToken/,
  "迟到的旧 runtime 请求仍必须被拒绝；连接换代应显式发起新恢复");

const finishBootSource = renderer.slice(
  renderer.indexOf("function finishBoot"),
  renderer.indexOf("function scheduleFit", renderer.indexOf("function finishBoot")),
);
assert.match(finishBootSource, /executorTranscriptState && !executorTranscriptUserClosed[\s\S]*?setExecutorTranscriptOpen\(true\)/,
  "已有会话启动完成后必须自校正为真实记录视图");

const connectionTurnoverSource = renderer.slice(
  renderer.indexOf('if (event.code === 4410)'),
  renderer.indexOf('if (event.code === 4408)'),
);
assert.match(connectionTurnoverSource, /await restoreSupervisorHistory\(resumeId, nextRunToken, attachCwd\)/,
  "同一会话连接换代后必须重新对账监督历史");
assert.ok(
  connectionTurnoverSource.indexOf("await restoreSupervisorHistory")
    < connectionTurnoverSource.indexOf("connectPty(resumeId, nextRunToken"),
  "历史对账必须先于重新附着，避免空页面再次暴露给用户",
);

console.log("✅ 历史会话恢复：首次请求失败、iframe 启动、连接换代与真实记录自愈通过");
