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
assert.match(renderer, /case "drive":[\s\S]{0,180}?showSuggestion\([\s\S]{0,120}?, e\.text\)/,
  "监督 drive 卡片必须显示真实命令正文，不能只留下轮次标题");
assert.match(historyRestore, /for \(const retryDelay of \[0, 200, 600, 1200, 2500\]\)/,
  "监督历史首次读取失败必须做有上限的短重试");
assert.match(historyRestore, /监督记录暂时没加载出来，正在自动重试/,
  "持续失败时不能静默显示空面板");
assert.match(historyRestore, /supervisorHistoryRetryTimer = setTimeout/,
  "监督历史短重试用尽后必须继续后台自愈");
assert.match(historyRestore, /threadViewActive/,
  "隐藏会话不得继续恢复或重试监督历史");
assert.match(historyRestore, /signal: supervisorHistoryAbortController\.signal/,
  "切换会话时必须能取消已经失去归属的历史请求");

const threadActivationSource = renderer.slice(
  renderer.indexOf("function activateThreadView"),
  renderer.indexOf("async function stopSessionRuntime"),
);
assert.match(threadActivationSource, /setThreadViewActive\(id === "main"\)/,
  "主页面被 iframe 覆盖时必须暂停自己的后台轮询");
assert.match(threadActivationSource, /postMessage\(\{ type: "thread-visibility", active: frame\.id === id \}/,
  "切换会话时必须同时激活当前 iframe 并暂停其它隐藏 iframe");
assert.match(renderer, /event\.data\?\.type !== "thread-visibility"[\s\S]*?setThreadViewActive\(!!event\.data\.active\)/,
  "嵌入式会话必须消费父页面发送的可见性状态");
assert.match(renderer, /event\.data\.type === "thread-history-changed"[\s\S]*?onHistoryChanged\(event\.data\.cwd\)/,
  "嵌入式会话完成后必须通知父页面刷新侧栏历史");
assert.match(renderer, /event\.data\.type === "thread-view-mode"[\s\S]*?event\.data\.mode === "history"[\s\S]*?loadHistory\(frame\.dataset\.cwd\)/,
  "缓存会话切为历史模式时父页面必须立即校正其完成状态");
assert.match(renderer, /function stopSupervisorEventStream\(\)[\s\S]*?supervisorEventSource\.close\(\)/,
  "隐藏会话必须关闭自己的 SSE，避免会话越多连接越多");
assert.match(threadActivationSource, /queueMicrotask\(pruneInactiveThreadViews\)/,
  "切换会话后必须回收超出上限的隐藏 iframe");
const threadPruneSource = renderer.slice(
  renderer.indexOf("function pruneInactiveThreadViews"),
  renderer.indexOf("function activateThreadView"),
);
assert.match(threadPruneSource, /MAX_RETAINED_THREAD_FRAMES/,
  "会话附件必须有固定保留上限");
assert.match(threadPruneSource, /frame\.id !== activeThreadView/,
  "回收隐藏附件时不能移除当前可见会话");
assert.match(threadPruneSource, /frame\.remove\(\)/,
  "超过上限的隐藏附件必须从 DOM 卸载");
assert.doesNotMatch(threadPruneSource, /stopSessionRuntime|closeThreadView/,
  "LRU 回收只能 detach 界面，不能停止后台任务");
assert.match(renderer, /function setThreadViewActive\(active\)[\s\S]*?clearInterval\(thinkingTimer\)[\s\S]*?stopExecutorTranscriptRefresh\(\)[\s\S]*?stopSupervisorEventStream\(\)/,
  "隐藏会话必须同时停止上下文、真实记录和监督事件请求");

const thinkingPollSource = renderer.slice(
  renderer.indexOf("async function pollThinking"),
  renderer.indexOf("// 拖文件到窗口别处时"),
);
assert.match(thinkingPollSource, /if \(!threadViewActive \|\| !current \|\| !mode/,
  "隐藏会话的上下文定时器即使发生竞态也不能发起请求");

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
assert.match(startLiveSource, /else if \(!resumeInactive\)[\s\S]*?enterHistoryView\(sessId, runToken, runCwd\)[\s\S]*?restoreSupervisorHistory\(sessId, runToken, runCwd\)[\s\S]*?return/,
  "已结束会话默认只能进入只读历史，不能仅因点击详情就重新创建 PTY");
assert.match(startLiveSource, /connectPty\(sessId, runToken, forceNew, attachExisting\)/,
  "活动会话和用户明确继续的会话仍必须保留真实 PTY 能力");

const historyViewSource = renderer.slice(
  renderer.indexOf("function enterHistoryView"),
  renderer.indexOf("function startLive", renderer.indexOf("function enterHistoryView")),
);
assert.match(historyViewSource, /mode = "history"/,
  "历史查看必须拥有独立模式，不能伪装成正在运行");
assert.match(historyViewSource, /历史记录 · 未启动执行/,
  "只读历史必须明确告诉用户没有启动执行端");
assert.match(historyViewSource, /startLive\(sessionId, \{ resumeInactive: true \}\)/,
  "只有用户点击继续会话后，才允许从已结束历史显式恢复执行");
assert.match(historyViewSource, /thread-view-mode", mode: "history"/,
  "嵌入式历史页必须把只读模式回报父页面");
assert.match(renderer, /frame\.dataset\.viewMode === "history"[\s\S]*?\? true[\s\S]*?: await stopSessionRuntime/,
  "关闭只读历史不能依赖不存在的 runtime 停止请求");

assert.match(historyRestore, /activeSessionId === sessionId/,
  "监督历史必须绑定稳定的 sessionId");
assert.match(historyRestore, /activeRunToken === runToken/,
  "迟到的旧 runtime 请求仍必须被拒绝；连接换代应显式发起新恢复");
assert.match(historyRestore, /mode === "live" \|\| mode === "history"/,
  "只读历史也必须恢复监督记录，不能只显示空白右栏");

const finishBootSource = renderer.slice(
  renderer.indexOf("function finishBoot"),
  renderer.indexOf("function scheduleFit", renderer.indexOf("function finishBoot")),
);
assert.match(finishBootSource, /executorTranscriptState && !executorTranscriptUserClosed[\s\S]*?setExecutorTranscriptOpen\(true\)/,
  "已有会话启动完成后必须自校正为真实记录视图");

const activatedRefreshSource = renderer.slice(
  renderer.indexOf("async function refreshActivatedLiveSession"),
  renderer.indexOf("function stopExecutorTranscriptRefresh"),
);
assert.match(activatedRefreshSource, /loadExecutorTranscriptPage\(\{ refresh: true \}\)/,
  "重新点回缓存会话时必须刷新真实执行记录");
assert.match(activatedRefreshSource, /await restoreSupervisorHistory\(sessionId,[\s\S]*?cwd\)/,
  "重新点回缓存会话时必须刷新监督历史");
assert.match(activatedRefreshSource, /discoverActiveSessionRun\(cwd, sessionId\)/,
  "缓存 iframe 的旧连接已断开时必须重新发现后台 owner");
assert.match(activatedRefreshSource, /owner\.status !== "active"[\s\S]*?enterHistoryView\(sessionId,[\s\S]*?cwd\)[\s\S]*?restoreSupervisorHistory\(sessionId,[\s\S]*?cwd\)/,
  "重新点回已结束会话时必须先进入历史模式，再恢复监督记录");
assert.match(activatedRefreshSource, /connectPty\(sessionId, owner\.runToken, false, true\)/,
  "后台 owner 仍在运行时必须重新附着，不能只聚焦一块旧空终端");
assert.match(renderer, /event\.data\?\.type !== "thread-activated"[\s\S]*?refreshActivatedLiveSession\(\)/,
  "父页面重新激活 iframe 时必须触发完整会话恢复");
const historyChangedSource = renderer.slice(
  renderer.indexOf("function onHistoryChanged"),
  renderer.indexOf("// ============ 普通会话派发队列"),
);
assert.match(historyChangedSource, /embeddedThread[\s\S]*?postMessage\(\{ type: "thread-history-changed", cwd \}/,
  "嵌入式会话不能吞掉历史变化事件，必须转交父页面");

const terminalEvidenceStart = renderer.indexOf("function terminalScreenHasVisibleText");
const terminalEvidenceEnd = renderer.indexOf("async function refreshActivatedLiveSession", terminalEvidenceStart);
assert.ok(terminalEvidenceStart >= 0 && terminalEvidenceEnd > terminalEvidenceStart);
const terminalEvidenceHarness = `
let term, mode = "live", terminalReplayFinished = true, terminalFallbackShown = false;
let executorTranscriptState = null, executorTranscriptUserClosed = true;
const transcript = { hidden: true };
const $ = () => transcript;
const requestAnimationFrame = (callback) => callback();
const setExecutorTranscriptOpen = () => {};
${renderer.slice(terminalEvidenceStart, terminalEvidenceEnd)}
globalThis.checkEmptyTerminal = (line) => {
  const writes = [];
  term = {
    rows: 1,
    buffer: { active: { viewportY: 0, length: 1, getLine: () => ({ translateToString: () => line }) } },
    write: (text) => writes.push(text),
  };
  terminalFallbackShown = false;
  ensureVisibleSessionEvidence();
  return writes;
};
`;
const terminalEvidenceContext = {};
vm.runInNewContext(terminalEvidenceHarness, terminalEvidenceContext);
assert.equal(terminalEvidenceContext.checkEmptyTerminal("已有真实画面").length, 0,
  "有真实终端内容时不能覆盖提示");
assert.match(terminalEvidenceContext.checkEmptyTerminal("")[0], /真实消息记录仍已保留/,
  "截断后的 ANSI 回放形成空屏时必须显示持久记录入口，不能继续整块空白");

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

console.log("✅ 历史会话恢复：首次请求失败、iframe 重新激活、空回放兜底与连接换代通过");
