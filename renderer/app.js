// 壳：项目侧栏 + 每个项目的历史（像 Claude/ChatGPT）。运行时左=真实 pi 终端，右=把关面板。

const $ = (id) => document.getElementById(id);
const launchParams = new URLSearchParams(location.search);
const embeddedThread = launchParams.get("embedded") === "1";
let mainThreadSession = "";
let mainThreadQueueOrigin = null;
let threadSeq = 1;
let activeThreadView = "main";
let threadViewActive = !embeddedThread;
let threadViewUseSeq = 0;
const MAX_RETAINED_THREAD_FRAMES = 4;
const openingThreadByPath = new Map();
let activeQueueContext = null;
let queueContextReturnView = "main";
let queueContextRequestVersion = 0;
let queueContextRefreshTimer = null;
const queueOriginLookupFlights = new Map();

function normalizeQueueOrigin(origin, fallbackCwd = "") {
  if (!origin || typeof origin !== "object") return null;
  const cwd = typeof origin.cwd === "string" && origin.cwd ? origin.cwd : fallbackCwd;
  const queueId = typeof origin.queueId === "string" ? origin.queueId : "";
  const itemId = typeof origin.itemId === "string" ? origin.itemId : "";
  if (!cwd || !queueId || !itemId) return null;
  return {
    cwd, queueId, itemId,
    queueTitle: typeof origin.queueTitle === "string" ? origin.queueTitle : "",
    queueState: typeof origin.queueState === "string" ? origin.queueState : "",
    sourceKey: typeof origin.sourceKey === "string" ? origin.sourceKey : "",
  };
}
function setFrameQueueOrigin(frame, origin) {
  const normalized = normalizeQueueOrigin(origin, frame?.dataset.cwd || "");
  if (!frame || !normalized) return;
  frame.dataset.queueCwd = normalized.cwd;
  frame.dataset.queueId = normalized.queueId;
  frame.dataset.queueItemId = normalized.itemId;
  frame.dataset.queueTitle = normalized.queueTitle;
  frame.dataset.queueState = normalized.queueState;
  frame.dataset.queueSourceKey = normalized.sourceKey;
}
function queueOriginForView(id = activeThreadView) {
  if (id === "main") return mainThreadQueueOrigin;
  const frame = $(id);
  if (!frame?.dataset.queueId) return null;
  return normalizeQueueOrigin({
    cwd: frame.dataset.queueCwd || frame.dataset.cwd,
    queueId: frame.dataset.queueId,
    itemId: frame.dataset.queueItemId,
    queueTitle: frame.dataset.queueTitle,
    queueState: frame.dataset.queueState,
    sourceKey: frame.dataset.queueSourceKey,
  });
}
function setQueueOriginForView(id, origin) {
  const normalized = normalizeQueueOrigin(origin, id === "main" ? current : $(id)?.dataset.cwd || "");
  if (!normalized) return;
  if (id === "main") mainThreadQueueOrigin = normalized;
  else setFrameQueueOrigin($(id), normalized);
  updateQueueReturnEntry();
}
function updateQueueReturnEntry() {
  const button = $("queueReturn");
  if (!button) return;
  const origin = queueOriginForView();
  button.hidden = embeddedThread || !!activeQueueContext || !origin;
  button.setAttribute("aria-expanded", activeQueueContext ? "true" : "false");
  button.title = origin?.queueTitle ? `返回来源队列：${origin.queueTitle}` : "返回来源队列";
}
function queueOriginTargetMatches(viewId, path, session) {
  if (viewId === "main") return mainThreadSession === session && current === path;
  const frame = $(viewId);
  return !!frame?.isConnected && frame.dataset.cwd === path && frame.dataset.session === session;
}
async function discoverQueueOrigin(viewId, path, session) {
  if (!path || !session || queueOriginForView(viewId) || !queueOriginTargetMatches(viewId, path, session)) return;
  const lookupKey = `${viewId}\0${path}\0${session}`;
  const existing = queueOriginLookupFlights.get(lookupKey);
  if (existing) return existing;
  const lookup = (async () => {
    try {
      for (const retryDelay of [0, 200, 600]) {
        if (retryDelay) await new Promise((resolve) => setTimeout(resolve, retryDelay));
        if (queueOriginForView(viewId) || !queueOriginTargetMatches(viewId, path, session)) return;
        const r = await fetch(`/queues/origin?cwd=${encodeURIComponent(path)}&session=${encodeURIComponent(session)}`, { cache: "no-store" });
        if (!r.ok) {
          if (r.status === 404 && retryDelay < 600) continue;
          return;
        }
        const body = await r.json();
        const origin = normalizeQueueOrigin({ cwd: body.cwd || path, ...body.origin });
        if (!origin || !queueOriginTargetMatches(viewId, path, session)) return;
        setQueueOriginForView(viewId, origin);
        return;
      }
    } catch {}
  })();
  queueOriginLookupFlights.set(lookupKey, lookup);
  try { return await lookup; }
  finally { if (queueOriginLookupFlights.get(lookupKey) === lookup) queueOriginLookupFlights.delete(lookupKey); }
}

function threadCwd() {
  if (activeThreadView === "main") return current;
  return $(activeThreadView)?.dataset.cwd || current;
}
function activeThreadSession() {
  return activeThreadView === "main" ? mainThreadSession : ($(activeThreadView)?.dataset.session || "");
}
function pruneInactiveThreadViews() {
  const frames = [...document.querySelectorAll(".thread-frame")];
  let excess = frames.length - MAX_RETAINED_THREAD_FRAMES;
  if (excess <= 0) return;
  const candidates = frames
    .filter((frame) => frame.id !== activeThreadView && !!frame.dataset.session)
    .sort((a, b) => Number(a.dataset.lastUsed || 0) - Number(b.dataset.lastUsed || 0));
  for (const frame of candidates) {
    if (excess-- <= 0) break;
    // 这里只回收浏览器附件；服务端 runtime 继续持有 Pi、SessionWatch 与监督状态。
    // 用户再次点开同一会话时会按 sessionId 重新 attach，不会停止或重跑任务。
    frame.remove();
  }
}
function activateThreadView(id) {
  activeQueueContext = null;
  queueContextRequestVersion++;
  clearTimeout(queueContextRefreshTimer);
  queueContextRefreshTimer = null;
  $("queueContextView").hidden = true;
  activeThreadView = id;
  $("mainContent").hidden = id !== "main";
  $("threadFrames").classList.toggle("active", id !== "main");
  setThreadViewActive(id === "main");
  if (id !== "main" && $(id)) $(id).dataset.lastUsed = String(++threadViewUseSeq);
  for (const frame of document.querySelectorAll(".thread-frame")) {
    frame.classList.toggle("active", frame.id === id);
    frame.contentWindow?.postMessage({ type: "thread-visibility", active: frame.id === id }, location.origin);
  }
  $("rechoose").hidden = id === "main" ? !mode : false;
  updateQueueReturnEntry();
  renderSidebar();
  if (id !== "main") $(id)?.contentWindow?.postMessage({ type: "thread-activated" }, location.origin);
  else if (mode === "live") {
    scheduleFit();
    requestAnimationFrame(() => { try { term?.focus(); } catch {} });
  }
  queueMicrotask(pruneInactiveThreadViews);
}
async function stopSessionRuntime(path, session, knownRunToken = "") {
  if (!path || !knownRunToken) return false;
  const runToken = knownRunToken;
  try {
    const sessionQuery = session ? `&session=${encodeURIComponent(session)}` : "";
    const stopUrl = `/sessions/stop?cwd=${encodeURIComponent(path)}${sessionQuery}&run=${encodeURIComponent(runToken)}`;
    const response = await fetch(stopUrl, { method: "POST", cache: "no-store" });
    return response.ok || response.status === 404;
  } catch {
    // 显式结束请求失败时不伪称后台已停；服务端 runtime 仍可从历史重新附着。
    return false;
  }
}
function showRuntimeStopFailure() {
  try { term && term.write("\r\n\x1b[31m[后台进程尚未确认停止。为避免丢失任务，会话仍保持打开；请稍后再试。]\x1b[0m\r\n"); } catch {}
  if ($("life")) $("life").textContent = "停止未确认 · 会话仍保持打开";
}
async function closeThreadView(id) {
  const frame = $(id); if (!frame) return;
  const runToken = frame.dataset.runToken || "";
  const stopped = frame.dataset.viewMode === "history"
    ? true
    : await stopSessionRuntime(frame.dataset.cwd || "", frame.dataset.session || "", runToken);
  if (!frame.isConnected || (frame.dataset.runToken || "") !== runToken) return;
  if (!stopped) {
    frame.contentWindow?.postMessage({ type: "thread-stop-failed" }, location.origin);
    return;
  }
  frame.remove();
  if (activeThreadView === id) activateThreadView("main");
}
function requestThread(path, session = "", { forceNew = false, queueOrigin = null } = {}) {
  if (!path) return;
  if (embeddedThread) {
    parent.postMessage({ type: "open-thread", path, session, queueOrigin }, location.origin);
    return;
  }
  // “新会话”若尚未输入过，就继续使用它。这样连续点新建不会留下空白会话。
  if (!session && !forceNew) {
    // 新 iframe 还没把 session id 回传时，同一路径只能有一个正在启动的空会话。
    const starting = [...document.querySelectorAll(".thread-frame")].find((frame) => frame.dataset.cwd === path && !frame.dataset.session);
    if (starting) return activateThreadView(starting.id);
    // 只能复用同一项目的主空会话。否则点击其他项目时会被错误留在当前会话，
    // 表现为项目打不开，也无法在目标项目创建新任务。
    if (mode === "live" && activeThreadView === "main" && !mainThreadSession && current === path) {
      return activateThreadView("main");
    }
    if (openingThreadByPath.has(path)) return;
    const opening = reusableSession(path)
      .then((id) => openThread(path, id, false, queueOrigin))
      .finally(() => openingThreadByPath.delete(path));
    openingThreadByPath.set(path, opening);
    return;
  }
  openThread(path, session, forceNew, queueOrigin);
}
async function reusableSession(path) {
  try {
    const r = await fetch(`/sessions/reusable?cwd=${encodeURIComponent(path)}`, { cache: "no-store" });
    if (r.ok) return (await r.json()).session || "";
  } catch {}
  return "";
}
function openThread(path, session = "", forceNew = false, queueOrigin = null) {
  if (session && session === mainThreadSession && current === path) {
    if (queueOrigin) setQueueOriginForView("main", queueOrigin);
    else void discoverQueueOrigin("main", path, session);
    return activateThreadView("main");
  }
  for (const frame of document.querySelectorAll(".thread-frame")) {
    if (session && frame.dataset.session === session && frame.dataset.cwd === path) {
      if (queueOrigin) setQueueOriginForView(frame.id, queueOrigin);
      else void discoverQueueOrigin(frame.id, path, session);
      return activateThreadView(frame.id);
    }
  }
  const id = `threadFrame${++threadSeq}`;
  const frame = document.createElement("iframe");
  frame.id = id; frame.className = "thread-frame"; frame.dataset.cwd = path; frame.dataset.session = session;
  frame.dataset.lastUsed = String(++threadViewUseSeq);
  if (queueOrigin) setFrameQueueOrigin(frame, queueOrigin);
  frame.src = `/?embedded=1&cwd=${encodeURIComponent(path)}${session ? `&session=${encodeURIComponent(session)}` : ""}${forceNew ? "&new=1" : ""}`;
  $("threadFrames").appendChild(frame);
  activateThreadView(id);
  if (session && !queueOrigin) void discoverQueueOrigin(id, path, session);
}
addEventListener("message", (event) => {
  if (event.origin !== location.origin || !event.data) return;
  if (event.data.type === "open-thread") requestThread(event.data.path, event.data.session || "", { queueOrigin: event.data.queueOrigin || null });
  if (event.data.type === "thread-runtime") {
    for (const frame of document.querySelectorAll(".thread-frame")) {
      if (frame.contentWindow === event.source) {
        frame.dataset.runToken = event.data.runToken || frame.dataset.runToken || "";
        frame.contentWindow?.postMessage({ type: "thread-visibility", active: frame.id === activeThreadView }, location.origin);
      }
    }
  }
  if (event.data.type === "thread-view-mode") {
    for (const frame of document.querySelectorAll(".thread-frame")) {
      if (frame.contentWindow === event.source) {
        frame.dataset.viewMode = event.data.mode === "history" ? "history" : "live";
        frame.contentWindow?.postMessage({ type: "thread-visibility", active: frame.id === activeThreadView }, location.origin);
        if (event.data.mode === "history" && frame.dataset.cwd) void loadHistory(frame.dataset.cwd);
        queueMicrotask(pruneInactiveThreadViews);
      }
    }
  }
  if (event.data.type === "thread-history-changed" && typeof event.data.cwd === "string") {
    onHistoryChanged(event.data.cwd);
  }
  if (event.data.type === "thread-stop-failed" && embeddedThread) showRuntimeStopFailure();
  if (event.data.type === "thread-session") {
    for (const frame of document.querySelectorAll(".thread-frame")) {
      if (frame.contentWindow === event.source) {
        frame.dataset.session = event.data.session || "";
        frame.dataset.runToken = event.data.runToken || frame.dataset.runToken || "";
        frame.contentWindow?.postMessage({ type: "thread-visibility", active: frame.id === activeThreadView }, location.origin);
        if (frame.dataset.session && !frame.dataset.queueId) void discoverQueueOrigin(frame.id, frame.dataset.cwd, frame.dataset.session);
        renderSidebar();
        queueMicrotask(pruneInactiveThreadViews);
      }
    }
  }
});
addEventListener("message", (event) => {
  if (event.origin !== location.origin || event.data?.type !== "thread-activated") return;
  scheduleFit();
  void refreshActivatedLiveSession();
  try { term?.focus(); } catch {}
});
addEventListener("message", (event) => {
  if (event.origin !== location.origin || event.data?.type !== "thread-visibility") return;
  setThreadViewActive(!!event.data.active);
});

// ============ 右栏：把关面板（SSE 常驻）============
const supFeed = $("supFeed");
let supMsg = null;
let activeRunToken = "";
// 右下角的活动态只消费已经到达浏览器的真实事件：不能因为任务尚未完成就假装在转。
const GATE_ACTIVITY_TTL_MS = 4500;
let latestGateState = null;
let supervisorStatus = null;
let supervisorSnapshotVersion = -1;
let gateActivity = null;
let gateActivityTimer = null;
let restoringSupervisorRunToken = "";
let supervisorHistoryRestoreGeneration = 0;
let supervisorHistoryRetryTimer = null;
let supervisorHistoryAbortController = null;
let bufferedSupervisorLiveEvents = [];
function atBottom(el) { return el.scrollHeight - el.scrollTop - el.clientHeight < 60; }
function add(node) { const stick = atBottom(supFeed); supFeed.appendChild(node); if (stick) supFeed.scrollTop = supFeed.scrollHeight; }
function clearEmpty() { const e = supFeed.querySelector(".empty"); if (e) e.remove(); }
function el(cls, text) { clearEmpty(); const d = document.createElement("div"); d.className = cls; if (text != null) d.textContent = text; add(d); return d; }

// 把工具函数名说成人话（用户看的是"AI 在做什么"，不是函数名）
const TOOL_CN = {
	read: "读文件", bash: "运行命令", edit: "修改文件", write: "写文件",
	git_diff: "看改了哪些文件", run_tests: "跑一遍测试", web_search: "上网查", web_fetch: "打开链接看",
	mark_complete: "确认搞定", inject_directive: "下令执行端", set_progress: "更新进度", log_finding: "记一笔",
	set_focus_contract: "只选当前一个点", verify_focus_contract: "核实这个点是否闭环",
	set_reasoning_audit: "检查思考盲区", set_true_intent: "确认真正要解决什么",
	request_user_participation: "确认是否必须由你参与",
	get_executor_transcript: "看它说了啥", remember: "记住项目经验", remember_user: "记住用户偏好",
};
const toolCN = (n) => TOOL_CN[n] || "调用扩展工具";

function clearGateActivity() {
  gateActivity = null;
  clearTimeout(gateActivityTimer);
  gateActivityTimer = null;
  renderGate();
}
function resetSupervisorSnapshotView() {
  supervisorHistoryRestoreGeneration++;
  supervisorHistoryAbortController?.abort();
  supervisorHistoryAbortController = null;
  clearTimeout(supervisorHistoryRetryTimer);
  supervisorHistoryRetryTimer = null;
  restoringSupervisorRunToken = "";
  bufferedSupervisorLiveEvents = [];
  latestGateState = null;
  supervisorStatus = null;
  supervisorSnapshotVersion = -1;
  clearGateActivity();
}
function noteGateActivity(kind, fromHistory = false) {
  // 恢复历史不是新的执行证据；否则刚打开旧会话也会误亮转圈。
  if (fromHistory) return;
  gateActivity = { kind, until: Date.now() + GATE_ACTIVITY_TTL_MS };
  clearTimeout(gateActivityTimer);
  gateActivityTimer = setTimeout(() => {
    gateActivity = null;
    gateActivityTimer = null;
    renderGate();
  }, GATE_ACTIVITY_TTL_MS);
  renderGate();
}
function acceptSupervisorSnapshotVersion(version) {
  if (version == null) return true;
  if (!Number.isSafeInteger(version) || version < 0 || version < supervisorSnapshotVersion) return false;
  supervisorSnapshotVersion = version;
  return true;
}
function setSupervisorStatus(status, snapshotVersion = status?.snapshotVersion) {
  const phases = new Set(["initializing", "queued", "reviewing", "retrying", "compacting", "idle", "halted", "stopped", "failed"]);
  if (!status || !phases.has(status.phase) || typeof status.busy !== "boolean") return;
  if (!acceptSupervisorSnapshotVersion(snapshotVersion)) return;
  supervisorStatus = { phase: status.phase, busy: status.busy };
  renderGate();
}
function supervisorStatusText(status) {
  if (!status) return "尚未收到核对状态";
  if (status.phase === "initializing") return "监督正在准备";
  if (status.phase === "queued") return "监督已接手 · 等待当前会话推进";
  if (status.phase === "reviewing") return "核对进行中 · 暂无新输出";
  if (status.phase === "retrying") return "监督重试中 · 暂无新输出";
  if (status.phase === "compacting") return "监督正在整理上下文 · 暂无新输出";
  if (status.phase === "failed") return "监督暂时不可用";
  if (status.phase === "halted") return "监督已暂停 · 查看具体原因";
  if (status.phase === "stopped") return "监督已停止";
  return "等待下一轮核对";
}
function gatePresentation(state, status, activity, now = Date.now()) {
  const s = state || {};
  const pass = s.completed || s.lastTestPassed;
  const active = !pass && activity && activity.until > now;
  return {
    className: "gate" + (pass ? " pass" : active ? " active" : ""),
    text: s.completed ? "搞定" : s.lastTestPassed ? "测过了 ✓" : active
      ? (activity.kind === "checking" ? "正在核对 · 有新输出" : "正在执行 · 有输出")
      : supervisorStatusText(status),
  };
}
function renderGate() {
  const gate = $("gate");
  const gateText = $("gateText");
  const presentation = gatePresentation(latestGateState, supervisorStatus, gateActivity);
  gate.className = presentation.className;
  gateText.textContent = presentation.text;
}
function hasVisibleTerminalOutput(data) {
  // 仅有光标移动/颜色控制符不算新输出，避免 TUI 的无意义重绘一直点亮状态。
  return String(data || "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\r\n]/g, "").trim().length > 0;
}

function showSuggestion(title, message) {
  const card = el("suggest");
  card.replaceChildren();
  const heading = document.createElement("b");
  heading.textContent = title;
  card.append(heading);

  // 监督端偶尔会把“1) … 2) …”写成一个长段落。无论模型是否遵守换行，
  // 都把按序编号的动作拆开，保证右侧面板按执行顺序可扫读。
  const content = String(message || "").trim()
    .replace(/\s+(?=(?:\d{1,2}[.、)）])\s+)/g, "\n");
  for (const line of content.split(/\n+/).map((item) => item.trim()).filter(Boolean)) {
    const row = document.createElement("div");
    row.className = /^(?:\d{1,2}[.、)）])\s+/.test(line) ? "suggest-step" : "suggest-line";
    row.textContent = line;
    card.append(row);
  }
}

function objectivePresentation(event) {
  if (event?.status === "reached") return { life: "搞定，可以接着来", title: "", message: "" };
  const reason = String(event?.reason || "").trim();
  if (reason.startsWith("【必须用户参与｜")) {
    return { life: "确实需要你参与", title: "确实需要你参与", message: reason };
  }
  if (/已达到你配置的自动重做预算/.test(reason)) {
    return { life: "已按你的重做预算暂停", title: "已按你的设置暂停", message: reason };
  }
  return {
    life: "监督已暂停 · 查看原因",
    title: "监督已暂停",
    message: reason || "监督已暂停，任务进度已保留。",
  };
}

function handle(e, { fromHistory = false } = {}) {
  // SSE 是全局通道；旧会话关闭时迟到的监督事件不能污染刚创建的新会话。
  // /supervisor-history 已由 cwd + session 精确限定；历史事件保存的是当时的
  // runToken，查看时不能拿新的只读 view token 把它们全部过滤掉。
  if (!fromHistory && e.runToken && e.runToken !== activeRunToken) return;
  switch (e.kind) {
    case "supervisor":
      if (e.sub === "text") {
        const text = typeof e.text === "string" ? e.text : "";
        if (!text) break; // 空增量不能被 += 隐式转成 "null" / "undefined"
        noteGateActivity("checking", fromHistory);
        (supMsg ||= el("msg")).textContent += text;
        if (atBottom(supFeed)) supFeed.scrollTop = supFeed.scrollHeight;
      }
      else if (e.sub === "tool") { noteGateActivity("checking", fromHistory); supMsg = null; el("act", toolCN(e.text)); }
      else if (e.sub === "tool-result") { noteGateActivity("checking", fromHistory); supMsg = null; el("act", toolCN(e.text) + " · 查过了"); }
      else if (e.sub === "turn") {
        noteGateActivity("checking", fromHistory);
        supMsg = null; el("rule"); el("act", e.text);
        if ((e.text || "").startsWith("要做的：") && !embeddedThread) document.title = `${e.text.slice(4, 28)} · goal-mode-pi`;
      }
      else if (e.sub === "suggest") { supMsg = null; showSuggestion("代理命令", e.text); }
      break;
    case "supervisor-status": setSupervisorStatus(e, e.snapshotVersion); break;
    case "drive": { supMsg = null; el("rule"); showSuggestion(e.round === 0 ? "开工前先把方向对齐" : `继续推进（第 ${e.round} 次）`, e.text); break; }
    case "state": if (!fromHistory || mode === "history") renderState(e.state, e.snapshotVersion); break;
	case "objective": {
	  const presentation = objectivePresentation(e);
      if ((!fromHistory || mode === "history") && renderState(e.state, e.snapshotVersion)) {
		$("life").textContent = presentation.life;
      }
      el("rule");
	  if (e.status !== "reached") showSuggestion(presentation.title, presentation.message);
      break;
	}
    case "done":
      if (!fromHistory && renderState(e.state, e.snapshotVersion)) {
        $("life").textContent = "停了";
        setSupervisorStatus({ phase: "stopped", busy: false });
        clearGateActivity();
      }
      break;
    case "log":
      // 旧版会话历史里可能保存了“固定 4 轮后停手”。该机制已废弃，恢复历史时不能继续把它显示成当前规则。
      if (e.level === "warn" && !/已自动重做\s*4\s*轮仍未达标，停手等你介入/.test(e.text || "")) { supMsg = null; el("act", "⚠ " + (e.text || "")); }
      break;
    case "history-changed": onHistoryChanged(e.cwd); break;
    case "queue-snapshot": onQueueChanged(e.cwd, e.queueId, e.snapshot, e.stats); break;
    case "queue-item":
    case "queue-needs-attention": onQueueChanged(e.cwd, e.queueId); break;
    case "queue-deleted": onQueueDeleted(e.cwd, e.queueId); break;
    case "term": if (term) { term.write(e.data || ""); if (hasVisibleTerminalOutput(e.data)) noteGateActivity("executing", fromHistory); noteTermActivity(); } break;
    case "term-reset": if (term) term.reset(); break;
    case "loop": handleLoop(e); break;
    case "queue": renderQueue(e.items || []); break;
  }
}
function handleLoop(e) {
  supMsg = null;
  if (e.sub === "discover-start") { el("rule"); el("act", "在看这个项目里有什么活要干…"); }
  else if (e.sub === "discovered") el("act", `找到 ${e.added} 件要干的（一共 ${e.pending} 件待办）`);
  else if (e.sub === "goal-start") { el("rule"); showSuggestion(`第 ${e.index}/${e.total} 件`, e.goal); $("life").textContent = `干活中 · 第 ${e.index}/${e.total} 件`; }
  else if (e.sub === "goal-done") el("act", e.status === "done" ? "搞定 ✓" : "卡住了，先放收件箱");
  else if (e.sub === "round-done") { el("rule"); el("act", `这批结束：搞定 ${e.done} 件，卡住 ${e.blocked} 件，保留待办 ${e.paused || 0} 件。我没帮你提交，你过一眼。`); $("life").textContent = "这批结束了"; }
}
function renderQueue(items) {
  const box = $("qitems");
  box.innerHTML = "";
  for (const it of items) {
    const s = document.createElement("span");
    s.className = "qitem " + it.status;
    s.textContent = (it.status === "done" ? "✓ " : it.status === "blocked" ? "⚠ " : "○ ") + it.goal;
    s.title = it.goal;
    box.appendChild(s);
  }
}
function renderState(s, snapshotVersion) {
  if (!acceptSupervisorSnapshotVersion(snapshotVersion)) return false;
  latestGateState = s;
  const p = s.progress ?? 0;
  $("progress").textContent = p + "%";
  $("barfill").style.width = p + "%";
  renderGate();
  return true;
}
function handleLiveEvent(event) {
  if (restoringSupervisorRunToken && event?.runToken === restoringSupervisorRunToken) {
    bufferedSupervisorLiveEvents.push(event);
    return;
  }
  handle(event);
}
async function resyncSupervisorAfterEventReconnect() {
  // SSE 会自动重连，但断线期间的 status/state 事件不会重放。以 active-run 的
  // 权威快照补齐缺口；捕获四元组避免迟到 HTTP 响应污染已切换的项目/会话。
  const expectedMode = mode;
  const expectedCwd = current;
  const expectedSessionId = activeSessionId;
  const expectedRunToken = activeRunToken;
  if (expectedMode !== "live" || !expectedCwd || !expectedSessionId || !expectedRunToken) return;
  // 重连成功不代表快照请求也必然成功；generation 切换会短暂返回 503。
  // 复用现成的有界重试，避免一次瞬时失败让旧 idle 状态永久留在界面。
  const owner = await discoverActiveSessionRun(expectedCwd, expectedSessionId);
  if (mode !== expectedMode || current !== expectedCwd || activeSessionId !== expectedSessionId
    || activeRunToken !== expectedRunToken || owner.status !== "active" || owner.runToken !== expectedRunToken) return;
  if (owner.supervisorStatus) {
    handleLiveEvent({
      kind: "supervisor-status",
      ...owner.supervisorStatus,
      snapshotVersion: owner.supervisorSnapshotVersion,
      runToken: expectedRunToken,
    });
  }
  if (owner.supervisorState) {
    handleLiveEvent({
      kind: "state",
      state: owner.supervisorState,
      snapshotVersion: owner.supervisorSnapshotVersion,
      runToken: expectedRunToken,
    });
  }
}
function resyncVisibleProjectAfterEventReconnect() {
  if (embeddedThread) return;
  const path = threadCwd();
  if (!path || !projects.some((project) => project.path === path)) return;
  void loadHistory(path);
  void loadQueues(path);
}
let supervisorEventSource = null;
function stopSupervisorEventStream() {
  if (!supervisorEventSource) return;
  supervisorEventSource.onmessage = null;
  supervisorEventSource.onopen = null;
  supervisorEventSource.close();
  supervisorEventSource = null;
}
function startSupervisorEventStream() {
  if (!threadViewActive || supervisorEventSource) return;
  const source = new EventSource("/events");
  supervisorEventSource = source;
  source.onmessage = (m) => {
    if (supervisorEventSource !== source || !threadViewActive) return;
    try { handleLiveEvent(JSON.parse(m.data)); } catch {}
  };
  source.onopen = () => {
    if (supervisorEventSource !== source || !threadViewActive) return;
    void resyncSupervisorAfterEventReconnect();
    resyncVisibleProjectAfterEventReconnect();
  };
}
startSupervisorEventStream();

async function restoreSupervisorHistory(sessionId, runToken, expectedCwd) {
  clearTimeout(supervisorHistoryRetryTimer);
  supervisorHistoryRetryTimer = null;
  supervisorHistoryAbortController?.abort();
  supervisorHistoryAbortController = null;
  if (!expectedCwd || !sessionId || !threadViewActive) return;
  const requestController = new AbortController();
  supervisorHistoryAbortController = requestController;
  const generation = ++supervisorHistoryRestoreGeneration;
  // 历史内容属于 cwd + session，但一次请求仍要绑定发起它的 runtime generation：
  // 旧请求即使稍后“切回”同一 token 也不能覆盖新恢复。连接换代由 4410 分支
  // 使用新 token 显式重发本函数，而不是放宽迟到响应的写入条件。
  const stillCurrent = () => generation === supervisorHistoryRestoreGeneration
    && threadViewActive && supervisorHistoryAbortController === requestController
    && (mode === "live" || mode === "history") && activeSessionId === sessionId
    && activeRunToken === runToken && current === expectedCwd;
  if (!stillCurrent()) {
    if (supervisorHistoryAbortController === requestController) supervisorHistoryAbortController = null;
    return;
  }
  restoringSupervisorRunToken = runToken;
  bufferedSupervisorLiveEvents = [];
  let replayedHistoryEvents = [];
  try {
    let history;
    let lastError;
    for (const retryDelay of [0, 200, 600, 1200, 2500]) {
      if (retryDelay) await new Promise((resolve) => setTimeout(resolve, retryDelay));
      if (!stillCurrent()) return;
      try {
        const r = await fetch(`/supervisor-history?cwd=${encodeURIComponent(expectedCwd)}&id=${encodeURIComponent(sessionId)}`, {
          cache: "no-store",
          signal: supervisorHistoryAbortController.signal,
        });
        if (!r.ok) throw new Error(`supervisor history ${r.status}`);
        history = await r.json();
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (!history) throw lastError || new Error("supervisor history unavailable");
    if (!stillCurrent()) return;
    replayedHistoryEvents = Array.isArray(history.events) ? history.events : [];
    supFeed.innerHTML = "";
    supMsg = null;
    if (history.truncated) el("act", `监督历史较长，先显示最近 ${history.events.length} 条`);
    for (const event of replayedHistoryEvents) {
      if (!stillCurrent()) return;
      handle(event, { fromHistory: true });
    }
    if (!stillCurrent()) return;
    supMsg = null;
    el("rule");
    el("act", mode === "history" ? "监督记录已恢复 · 这是只读历史" : "监督记录已恢复 · 下面继续跟进");
  } catch {
    if (stillCurrent()) {
      supFeed.innerHTML = "";
      supMsg = null;
      el("act", "监督记录暂时没加载出来，正在自动重试…");
      supervisorHistoryRetryTimer = setTimeout(() => {
        supervisorHistoryRetryTimer = null;
        if (stillCurrent()) void restoreSupervisorHistory(sessionId, runToken, expectedCwd);
      }, 3000);
    }
  }
  finally {
    const releaseRequest = () => {
      if (supervisorHistoryAbortController === requestController) supervisorHistoryAbortController = null;
    };
    if (generation !== supervisorHistoryRestoreGeneration) {
      releaseRequest();
      return;
    }
    // 没有稳定 event cursor 时绝不按内容猜测去重。相同文本可能是两次真实核查；
    // 宁可极窄竞态下重复一条，也不能把刚到的监督事件静默删掉。
    const liveEvents = bufferedSupervisorLiveEvents;
    bufferedSupervisorLiveEvents = [];
    restoringSupervisorRunToken = "";
    if (!stillCurrent()) {
      releaseRequest();
      return;
    }
    for (const event of liveEvents) handle(event);
    releaseRequest();
  }
}

// 思维链不是“信我就行”的绿灯：轮询执行端落下的结构化决策轨迹，在右栏可展开审计。
let thinkingTimer = null, thinkingSeen = "", thinkingEpoch = 0, snapshotSince = 0;
function snapshotIsCurrent(updatedAt) {
  const time = Date.parse(updatedAt || "");
  return Number.isFinite(time) && time >= snapshotSince;
}
function textRow(label, value, cls = "") {
  if (!value) return null;
  const row = document.createElement("div"); row.className = "tc-row " + cls;
  const b = document.createElement("b"); b.textContent = label;
  const v = document.createElement("div"); v.textContent = value;
  row.append(b, v); return row;
}
function renderThinkingTrace(d) {
  if (!d || d.updatedAt === thinkingSeen) return;
  thinkingSeen = d.updatedAt || JSON.stringify(d);
  clearEmpty();
  let card = $("thinkingCard");
  if (!card) { card = document.createElement("details"); card.id = "thinkingCard"; card.open = true; supFeed.prepend(card); }
  card.className = `thinking-card ${d.status || "pending"}`;
  card.innerHTML = "";
  const names = { pending: "正在形成思考依据", focused: "单点边界已锁定", blocked: "思考门已拦截", rejected: "思维图未通过", approved: "思考依据已通过" };
  const sum = document.createElement("summary"); sum.textContent = `思考轨迹 · ${names[d.status] || d.status}`;
  const body = document.createElement("div"); body.className = "tc-body";
  if (d.reason) body.append(textRow("为什么", d.reason, "tc-reason"));
  if (d.focus) {
    body.append(textRow("这轮只做", d.focus.point));
    body.append(textRow("第一性原理", d.focus.firstPrinciple));
    body.append(textRow("最少变量", Array.isArray(d.focus.variables) ? d.focus.variables.join(" · ") : ""));
    body.append(textRow("计算 / 判定", d.focus.calculation));
    body.append(textRow("输出", d.focus.output));
    body.append(textRow("基线", d.focus.baseline));
    body.append(textRow("闭环标准", d.focus.doneWhen));
    body.append(textRow("明确不做", Array.isArray(d.focus.notDoing) ? d.focus.notDoing.join("；") : ""));
    body.append(textRow("扩张触发", d.focus.nextTrigger));
  }
  body.append(textRow("中心问题", d.central || d.task));
  body.append(textRow("当前结论", d.conclusion));
  body.append(textRow("选用框架", d.framework));
  if (Array.isArray(d.branches) && d.branches.length) {
    const wrap = document.createElement("div"); wrap.className = "tc-row";
    const b = document.createElement("b"); b.textContent = "拆解维度";
    const ul = document.createElement("ul"); ul.className = "tc-list";
    for (const x of d.branches) { const li = document.createElement("li"); li.textContent = x.dimension + (x.unknowns ? ` · 未知：${x.unknowns}` : ""); ul.appendChild(li); }
    wrap.append(b, ul); body.appendChild(wrap);
  }
  if (Array.isArray(d.verification) && d.verification.length) {
    const wrap = document.createElement("div"); wrap.className = "tc-row";
    const b = document.createElement("b"); b.textContent = "假设怎么验的";
    const ul = document.createElement("ul"); ul.className = "tc-list";
    for (const x of d.verification) { const li = document.createElement("li"); li.textContent = `${x.assumption} → ${x.result}`; li.title = x.method || ""; ul.appendChild(li); }
    wrap.append(b, ul); body.appendChild(wrap);
  }
  if (d.checks) body.append(textRow("自动校验", `${d.checks.supportingEdges} 条结论支撑 · ${d.checks.assumptions} 条假设 · ${d.checks.contradictions} 个矛盾`));
  card.append(sum, body);
}
async function pollThinking(epoch) {
  if (!threadViewActive || !current || !mode || epoch !== thinkingEpoch) return;
  try {
    const r = await fetch(`/thinking/latest?cwd=${encodeURIComponent(current)}&run=${encodeURIComponent(activeRunToken)}`, { cache: "no-store" });
    if (r.ok) {
      const d = await r.json();
      // latest.json 属于项目，不天然属于当前会话。新运行开始前的快照一律不能显示。
      if (epoch === thinkingEpoch && snapshotIsCurrent(d.updatedAt)) renderThinkingTrace(d);
    }
  } catch {}
  try {
    const r = await fetch(`/context/latest?cwd=${encodeURIComponent(current)}&run=${encodeURIComponent(activeRunToken)}`, { cache: "no-store" });
    if (r.ok) {
      const c = await r.json();
      if (epoch !== thinkingEpoch || !snapshotIsCurrent(c.updatedAt)) return;
      const label = c.status === "compacting" ? "上下文压缩中…" : c.status === "compacted" ? "上下文已压缩" : c.status === "error" ? "压缩失败" : c.percent != null ? `上下文 ${Math.round(c.percent)}%` : "";
      $("contextUsage").textContent = label;
      $("contextUsage").title = c.message || (c.tokens != null ? `${c.tokens} / ${c.contextWindow} tokens` : "");
    }
  } catch {}
}
function startThinkingTrace() {
  clearInterval(thinkingTimer);
  thinkingTimer = null;
  thinkingSeen = "";
  snapshotSince = Date.now();
  const epoch = ++thinkingEpoch;
  if (!threadViewActive) return;
  pollThinking(epoch);
  thinkingTimer = setInterval(() => pollThinking(epoch), 1200);
}

function setThreadViewActive(active) {
  const next = !!active;
  if (threadViewActive === next) {
    if (next) startSupervisorEventStream();
    return;
  }
  threadViewActive = next;
  if (!next) {
    supervisorHistoryRestoreGeneration++;
    supervisorHistoryAbortController?.abort();
    supervisorHistoryAbortController = null;
    clearTimeout(supervisorHistoryRetryTimer);
    supervisorHistoryRetryTimer = null;
    clearInterval(thinkingTimer);
    thinkingTimer = null;
    thinkingEpoch++;
    stopExecutorTranscriptRefresh();
    stopSupervisorEventStream();
    return;
  }
  startSupervisorEventStream();
  if (mode === "live" || mode === "loop") startThinkingTrace();
  if (executorTranscriptState && !$("executorTranscript").hidden) setExecutorTranscriptOpen(true);
  if (mode === "live") void refreshActivatedLiveSession();
  else if (mode === "history" && current && activeSessionId && activeRunToken) {
    void restoreSupervisorHistory(activeSessionId, activeRunToken, current);
  }
}

// 拖文件到窗口别处时，别让 Electron 导航到 file:// 把 app 冲掉
addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", (e) => e.preventDefault());

// ============ 终端 ============
let term = null, fit = null, ws = null, ro = null, mode = null;
let fitPending = false, lastW = 0, lastH = 0;
let executorTranscriptState = null;
let executorTranscriptRequestVersion = 0;
let executorTranscriptRefreshTimer = null;
let executorTranscriptUserClosed = false;
let terminalReplayFinished = false;
let terminalFallbackShown = false;
let activatedLiveSessionRefresh = null;

function terminalScreenHasVisibleText() {
  const buffer = term?.buffer?.active;
  if (!buffer) return false;
  const start = Math.max(0, Number(buffer.viewportY || 0));
  const rows = Math.max(1, Number(term?.rows || 1));
  const end = Math.min(buffer.length, start + rows);
  for (let row = start; row < end; row++) {
    if (buffer.getLine(row)?.translateToString(true).trim()) return true;
  }
  return false;
}

function ensureVisibleSessionEvidence() {
  if (mode !== "live" || !term || !terminalReplayFinished || !$("executorTranscript").hidden) return;
  requestAnimationFrame(() => {
    if (mode !== "live" || !term || !$("executorTranscript").hidden || terminalScreenHasVisibleText()) return;
    if (executorTranscriptState && !executorTranscriptUserClosed) {
      setExecutorTranscriptOpen(true);
      return;
    }
    if (terminalFallbackShown) return;
    terminalFallbackShown = true;
    term.write("\r\n\x1b[90m[实时终端当前没有可回放画面；真实消息记录仍已保留，可点右上角“真实记录”查看。]\x1b[0m\r\n");
  });
}

async function refreshActivatedLiveSession() {
  if (mode !== "live" || !current || !activeSessionId || !activeRunToken) return;
  const cwd = current;
  const sessionId = activeSessionId;
  const startingRunToken = activeRunToken;
  const key = `${cwd}\0${sessionId}`;
  if (activatedLiveSessionRefresh?.key === key) return activatedLiveSessionRefresh.promise;
  const promise = (async () => {
    if (executorTranscriptState?.cwd === cwd && executorTranscriptState?.sessionId === sessionId) {
      await loadExecutorTranscriptPage({ refresh: true });
    }
    if (mode !== "live" || current !== cwd || activeSessionId !== sessionId) return;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      await restoreSupervisorHistory(sessionId, activeRunToken, cwd);
      ensureVisibleSessionEvidence();
      return;
    }
    const owner = await discoverActiveSessionRun(cwd, sessionId);
    if (mode !== "live" || current !== cwd || activeSessionId !== sessionId) return;
    if (owner.status !== "active") {
      const historyRunToken = activeRunToken;
      if (!enterHistoryView(sessionId, historyRunToken, cwd)) return;
      await restoreSupervisorHistory(sessionId, historyRunToken, cwd);
      return;
    }
    if (owner.runToken !== startingRunToken) resetSupervisorSnapshotView();
    activeRunToken = owner.runToken;
    setSupervisorStatus(owner.supervisorStatus, owner.supervisorSnapshotVersion);
    if (owner.supervisorState) renderState(owner.supervisorState, owner.supervisorSnapshotVersion);
    if (embeddedThread) parent.postMessage({ type: "thread-runtime", runToken: owner.runToken }, location.origin);
    await restoreSupervisorHistory(sessionId, owner.runToken, cwd);
    if (mode !== "live" || current !== cwd || activeSessionId !== sessionId || activeRunToken !== owner.runToken) return;
    connectPty(sessionId, owner.runToken, false, true);
    startThinkingTrace();
  })().finally(() => {
    if (activatedLiveSessionRefresh?.promise === promise) activatedLiveSessionRefresh = null;
  });
  activatedLiveSessionRefresh = { key, promise };
  return promise;
}

function stopExecutorTranscriptRefresh() {
  clearInterval(executorTranscriptRefreshTimer);
  executorTranscriptRefreshTimer = null;
}

function setExecutorTranscriptOpen(open, { userInitiated = false } = {}) {
  const panel = $("executorTranscript");
  const toggle = $("executorTranscriptToggle");
  if (!panel || !toggle || !executorTranscriptState) return;
  if (userInitiated) executorTranscriptUserClosed = !open;
  panel.hidden = !open;
  toggle.textContent = open ? "实时终端" : "真实记录";
  stopExecutorTranscriptRefresh();
  if (open && !executorTranscriptState.loadedOlder) {
    executorTranscriptRefreshTimer = setInterval(() => {
      if (threadViewActive && !$("executorTranscript").hidden) void loadExecutorTranscriptPage({ refresh: true });
    }, 3000);
  }
  if (!open) {
    scheduleFit();
    ensureVisibleSessionEvidence();
    try { term && term.focus(); } catch {}
  }
}

function resetExecutorTranscript() {
  executorTranscriptRequestVersion++;
  stopExecutorTranscriptRefresh();
  executorTranscriptState = null;
  executorTranscriptUserClosed = false;
  $("executorTranscript").hidden = true;
  $("executorTranscriptToggle").hidden = true;
  $("executorTranscriptToggle").textContent = "真实记录";
  $("executorTranscriptTitle").textContent = "真实会话记录";
  $("executorTranscriptBody").replaceChildren();
  $("executorTranscriptEarlier").hidden = true;
}

function executorMessageNode(message) {
  const article = document.createElement("article");
  article.className = `executor-message ${message.role || ""}`;
  const role = document.createElement("div");
  role.className = "executor-message-role";
  role.textContent = message.role === "user" ? "用户消息" : "执行端消息";
  const text = document.createElement("div");
  text.className = "executor-message-text";
  text.textContent = message.text || (message.tools ? "执行端调用了工具" : "空消息");
  article.append(role, text);
  if (message.tools) {
    const tools = document.createElement("div");
    tools.className = "executor-message-tools";
    tools.textContent = `真实工具调用 ${message.tools} 次`;
    article.appendChild(tools);
  }
  return article;
}

async function loadExecutorTranscriptPage({ before, prepend = false, refresh = false } = {}) {
  const state = executorTranscriptState;
  if (!state || state.loading || (refresh && state.loadedOlder)) return;
  state.loading = true;
  const requestVersion = ++executorTranscriptRequestVersion;
  try {
    const cursor = Number.isInteger(before) ? `&before=${before}` : "";
    const response = await fetch(`/transcript?cwd=${encodeURIComponent(state.cwd)}&id=${encodeURIComponent(state.sessionId)}${cursor}`, {
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`transcript ${response.status}`);
    const page = await response.json();
    if (executorTranscriptState !== state || requestVersion !== executorTranscriptRequestVersion) return;
    const messages = Array.isArray(page.messages) ? page.messages : [];
    const fingerprint = JSON.stringify(messages);
    if (!prepend && refresh && fingerprint === state.fingerprint) return;
    const body = $("executorTranscriptBody");
    const fragment = document.createDocumentFragment();
    for (const message of messages) fragment.appendChild(executorMessageNode(message));
    if (prepend) {
      const previousHeight = body.scrollHeight;
      body.prepend(fragment);
      body.scrollTop += body.scrollHeight - previousHeight;
      state.loadedOlder = true;
      stopExecutorTranscriptRefresh();
    } else {
      body.replaceChildren(fragment);
      if (!messages.length) {
        const empty = document.createElement("div");
        empty.className = "executor-transcript-empty";
        empty.textContent = "会话文件已经建立，正在等待第一条真实消息落盘…";
        body.appendChild(empty);
      }
      body.scrollTop = body.scrollHeight;
      state.fingerprint = fingerprint;
    }
    state.before = page.before;
    state.total = Number(page.total || messages.length);
    $("executorTranscriptTitle").textContent = `真实会话记录 · ${state.total} 条`;
    $("executorTranscriptEarlier").hidden = state.before == null;
  } catch {
    if (executorTranscriptState !== state || requestVersion !== executorTranscriptRequestVersion) return;
    const body = $("executorTranscriptBody");
    if (!body.children.length) {
      const empty = document.createElement("div");
      empty.className = "executor-transcript-empty";
      empty.textContent = "真实记录暂时没加载出来，实时终端和后台任务不受影响。";
      body.appendChild(empty);
    }
  } finally {
    if (executorTranscriptState === state) state.loading = false;
  }
}

async function restoreExecutorTranscript(cwd, sessionId) {
  resetExecutorTranscript();
  executorTranscriptState = { cwd, sessionId, before: null, total: 0, fingerprint: "", loadedOlder: false, loading: false };
  $("executorTranscriptToggle").hidden = false;
  const loading = document.createElement("div");
  loading.className = "executor-transcript-empty";
  loading.textContent = "正在读取真实会话记录…";
  $("executorTranscriptBody").appendChild(loading);
  setExecutorTranscriptOpen(true);
  await loadExecutorTranscriptPage();
}

$("executorTranscriptToggle").onclick = () => setExecutorTranscriptOpen($("executorTranscript").hidden, { userInitiated: true });
$("executorTranscriptClose").onclick = () => {
  if (mode === "history") {
    continueHistorySession();
    return;
  }
  setExecutorTranscriptOpen(false, { userInitiated: true });
};
$("executorTranscriptEarlier").onclick = () => {
  const before = executorTranscriptState?.before;
  if (Number.isInteger(before)) void loadExecutorTranscriptPage({ before, prepend: true });
};

// —— 启动遮罩：pi 冷启动那坨噪音藏在优雅加载态后面，输出稳定后淡出并清屏，露出干净提示符 ——
let booting = false, bootTimer = null, bootHardTimer = null;
function startBoot(resume) {
  booting = true;
  const b = $("termBoot");
  $("bootSub").textContent = current || "";
  b.hidden = false; b.classList.remove("fading");
  clearTimeout(bootHardTimer);
  // 续接会话：--continue 会立刻回放整段历史，终端持续刷屏，静默判定会被一直推迟。
  // 用更短的硬兜底放行，别让遮罩挂到 8s（那正是"接着聊后打不了字"的观感来源）。
  bootHardTimer = setTimeout(finishBoot, resume ? 2500 : 8000);
}
function noteTermActivity() {
  if (!booting) return;
  clearTimeout(bootTimer);
  bootTimer = setTimeout(finishBoot, 1000); // 输出静默 1s = 启动完成
}
function finishBoot() {
  if (!booting) return;
  booting = false;
  clearTimeout(bootTimer); clearTimeout(bootHardTimer);
  // 别 clear！那会连 pi 自己画的 TUI（banner/输入框）一起抹掉，而 pi 不会自动重画 → 一片空白。
  // 只强制重新适配尺寸：pi 收到 resize 会重排它的界面，如实显示。噪音已被遮罩挡过视觉冲击期。
  lastW = lastH = 0;
  scheduleFit();
  try { term && term.scrollToBottom(); } catch {}
  const b = $("termBoot");
  b.classList.add("fading");
  setTimeout(() => { b.hidden = true; b.classList.remove("fading"); }, 240);
  // 已有会话的真实记录是详情页的默认内容。启动/接管期间即使发生过一次迟到的
  // 终端状态更新，也不能让用户最后只看到没有回放能力的空 PTY；用户主动选择
  // “看实时终端”后则尊重这个选择。
  if (executorTranscriptState && !executorTranscriptUserClosed) setExecutorTranscriptOpen(true);
  if (!executorTranscriptState || executorTranscriptUserClosed) {
    try { term && term.focus(); } catch {} // 遮罩散去立刻把焦点交给终端，否则续接后要手点一下才能打字
  }
}
function scheduleFit() {
  if (fitPending || !fit || !term) return;
  fitPending = true;
  requestAnimationFrame(() => {
    fitPending = false;
    const t = $("term");
    const w = t.clientWidth, h = t.clientHeight;
    if (w < 24 || h < 24) return;
    if (w === lastW && h === lastH) return;
    lastW = w; lastH = h;
    try { fit.fit(); } catch {}
    sendResize();
  });
}
// 终端主题跟随当前设计令牌（明暗切换时也用它更新已开的终端）
function termTheme() {
  const cs = getComputedStyle(document.body);
  const v = (n, fb) => (cs.getPropertyValue(n).trim() || fb);
  const isLight = (v("--bg", "#212121").toLowerCase().startsWith("#ff"));
  return {
    background: v("--bg", "#212121"),
    foreground: v("--t1", "#ffffff"),
    cursor: v("--t1", "#ffffff"),
    selectionBackground: isLight ? "rgba(0,0,0,0.10)" : "rgba(255,255,255,0.16)",
  };
}
function makeTerminal(resume) {
  $("term").hidden = false;
  lastW = lastH = 0;
  terminalReplayFinished = false;
  terminalFallbackShown = false;
  term = new Terminal({
    fontFamily: '"SF Mono", ui-monospace, monospace', fontSize: 12, cursorBlink: true,
    theme: termTheme(),
  });
  fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open($("term"));
  // Electron 的 iframe 焦点链偶尔会把 Escape 留在浏览器层；Pi 原生用 Esc 取消，
  // 因此这里直接把控制字符送入同一条 PTY 通道，不能依赖 xterm 的默认键盘分发。
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown") return true;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      sendTerminalInput("\x1b");
      return false; // 已手动发送，避免 xterm 再发送一次
    }
    // 浏览器/xterm 常把 Shift+Enter 降级成普通 \r，Pi 就会误提交。
    // Pi 原生约定用 Kitty 键盘序列区分它：\x1b[13;2u = Shift+Enter，插入换行。
    if (e.key === "Enter" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      sendTerminalInput("\x1b[13;2u");
      return false;
    }
    return true;
  });
  scheduleFit();
  ro = new ResizeObserver(scheduleFit);
  ro.observe($("term").parentElement || $("term"));
  addEventListener("resize", scheduleFit);
  startBoot(resume);
  const t = $("term");
  t.addEventListener("dragover", (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; });
  t.addEventListener("drop", onTermDrop);
}
function fileBridge() {
  // 历史会话在 iframe 内。新版 preload 会注入子 frame；若某个 Chromium
  // 时序下尚未注入，仍可复用同源父窗口的桥接，不让一个历史页卡死拖放。
  return window.gmapi || (window.parent !== window ? window.parent.gmapi : null);
}
async function droppedPath(file) {
  const bridge = fileBridge();
  if (bridge?.pathForFile) { const p = bridge.pathForFile(file); if (p) return { path: p, copied: false }; }
  // Electron 新版已删除 File.path。拿不到绝对路径时不能用 file.name 冒充，否则相对路径会悄悄指向错误文件。
  if (file.path) return { path: file.path, copied: false };
  // 兜底保留文件内容。Pi 要的是可读的绝对路径；给临时副本比直接阻断历史会话更可靠。
  if (bridge?.materializeDroppedFile && file.size <= 128 * 1024 * 1024) {
    try {
      const p = await bridge.materializeDroppedFile(file.name, await file.arrayBuffer());
      if (p) return { path: p, copied: true };
    } catch {}
  }
  return { path: "", copied: false };
}
async function onTermDrop(e) {
  e.preventDefault(); e.stopPropagation();
  if (mode !== "live") return;
  const files = [...(e.dataTransfer?.files || [])];
  if (!files.length) return;
  const resolved = await Promise.all(files.map(droppedPath));
  const paths = resolved.map((item) => item.path).filter(Boolean);
  if (paths.length !== files.length) {
    term && term.write("\r\n\x1b[33m[没能读取拖入文件的完整路径，请重启新版应用后再试]\x1b[0m\r\n");
    term && term.focus();
    return;
  }
  const text = paths.map((p) => /\s/.test(p) ? `'${p.replace(/'/g, "'\\''")}'` : p).join(" ");
  if (resolved.some((item) => item.copied)) term && term.write("\r\n\x1b[90m[原路径不可用，已使用安全临时副本]\x1b[0m\r\n");
  // 历史会话会先恢复监督记录，PTY 可能还没接通。和键盘输入走同一缓冲，连接后按原顺序补发，不能静默丢路径。
  if (text) { sendTerminalInput(text + " "); term && term.focus(); }
}
function sendResize() { if (mode === "live" && ws && ws.readyState === 1 && term) ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows })); }

// ============ 项目侧栏 + 历史 ============
let projects = [], current = null;
let projectsLoadState = "loading";
let projectsRetryTimer = null;

// /projects 只返回轻量项目元数据。添加、移除或刷新项目时，不能用它直接
// 覆盖前端数组，否则其他项目已加载的历史、待办和队列会在页面上瞬间消失。
function mergeProjectSnapshots(nextProjects, previousProjects = projects) {
  const previous = new Map(previousProjects.map((p) => [p.path, p]));
  return nextProjects.map((p) => ({
    ...p,
    history: previous.get(p.path)?.history || [],
    pending: previous.get(p.path)?.pending || 0,
    queues: previous.get(p.path)?.queues || [],
  }));
}

// 服务刚重启、窗口刚恢复时，首次请求可能比本地服务的项目接口早一点到达。
// 此时不能把“暂时没读到”伪装成“没有项目”，更不能清掉内存中的已加载列表。
async function loadProjects(attempt = 0) {
  projectsLoadState = attempt ? "retrying" : "loading";
  renderSidebar();
  try {
    const r = await fetch("/projects", { cache: "no-store" });
    if (!r.ok) throw new Error(`projects ${r.status}`);
    const body = await r.json();
    if (!Array.isArray(body.projects)) throw new Error("invalid projects response");
    // /projects 是首屏轻量接口；已展开项目的历史继续留在内存，不因刷新而闪回空白。
    projects = mergeProjectSnapshots(body.projects);
    projectsLoadState = "ready";
    if (projectsRetryTimer) clearTimeout(projectsRetryTimer);
    projectsRetryTimer = null;
    renderSidebar();
  } catch {
    if (attempt < 4) {
      projectsLoadState = "retrying";
      renderSidebar();
      const delay = [200, 500, 1000, 2000][attempt];
      await new Promise((resolve) => setTimeout(resolve, delay));
      return loadProjects(attempt + 1);
    }
    projectsLoadState = "error";
    renderSidebar();
    // 后端升级/重启时间超过首轮退避时也不能永远停在“项目消失”。保留现有列表并后台自愈。
    if (!projectsRetryTimer) projectsRetryTimer = setTimeout(() => {
      projectsRetryTimer = null;
      void loadProjects(4);
    }, 10000);
  }
}
// 相对时间："7 分 / 17 小时 / 2 天 / 1 周"（像 Claude 侧栏）
function fmtRel(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const s = (Date.now() - d.getTime()) / 1000;
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))} 分`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)} 天`;
  return `${Math.floor(s / (7 * 86400))} 周`;
}

const SIDE_SHOW = 5;
const SIDE_HISTORY_PAGE_SIZE = 30;
const sidebarHistoryLimits = new Map();
const HOME_HISTORY_PAGE_SIZE = 40;
const homeHistoryLimits = new Map();

function renderSidebar() {
  const box = $("projList");
  box.innerHTML = "";
  if (!projects.length) {
    const d = document.createElement("div");
    d.className = "side-empty";
    if (projectsLoadState === "ready") d.innerHTML = "还没有项目。<br>点上面的 ＋，把一个文件夹加进来就能开工。";
    else if (projectsLoadState === "error") d.innerHTML = "项目列表暂时没加载出来。<br>正在保留本地数据，请稍后重新打开应用。";
    else d.textContent = "正在恢复项目列表…";
    box.appendChild(d);
    return;
  }
  const visibleCwd = threadCwd();
  const visibleSession = activeThreadSession();
  for (const p of projects) {
    const g = document.createElement("div");
    g.className = "pgroup";
    // 项目名 = 分组标题，点开项目主页；右侧图标明确新建一场独立会话。
    const h = document.createElement("div");
    h.className = "pname" + (visibleCwd === p.path ? " sel" : "");
    h.title = p.path + "\n点击查看项目";
    const nm = document.createElement("span");
    nm.className = "pn-label";
    nm.textContent = p.name;
    nm.onclick = () => selectProject(p.path);
    const fresh = document.createElement("button");
    fresh.className = "pn-new";
    fresh.type = "button";
    fresh.title = "新建会话";
    fresh.setAttribute("aria-label", `${p.name}：新建会话`);
    fresh.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L9 17l-4 1 1-4Z"/></svg>';
    fresh.onclick = (ev) => { ev.stopPropagation(); requestThread(p.path, "", { forceNew: true }); };
    const clear = document.createElement("button");
    clear.className = "pn-clear";
    clear.type = "button";
    clear.title = "清空该项目历史";
    clear.setAttribute("aria-label", `${p.name}：清空历史`);
    clear.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/><path d="M9 9l6 6"/><path d="m15 9-6 6"/></svg>';
    clear.onclick = (ev) => { ev.stopPropagation(); void clearProjectHistory(p.path, p.name, clear); };
    const rm = document.createElement("span");
    rm.className = "pn-remove";
    rm.textContent = "×";
    rm.title = "从列表移除（不删项目文件）";
    rm.onclick = (ev) => { ev.stopPropagation(); removeProject(p.path); };
    h.append(nm, fresh, clear, rm);
    g.appendChild(h);
    // 项目下嵌套历史
    const hist = p.history || [];
    const visibleCount = Math.min(hist.length, Math.max(SIDE_SHOW, sidebarHistoryLimits.get(p.path) || SIDE_SHOW));
    const show = hist.slice(0, visibleCount);
    for (const it of show) {
      const r = document.createElement("div");
      r.className = "hrow " + it.status + (it.session && it.session === visibleSession && p.path === visibleCwd ? " active" : "");
      r.innerHTML = `<span class="g"></span><span class="t"></span>`;
      r.querySelector(".g").textContent = (it.status === "running" ? "● " : it.status === "blocked" ? "⚠ " : "") + it.goal;
      r.querySelector(".t").textContent = it.status === "running" ? "进行中" : fmtRel(it.time);
      r.title = (it.notes || []).join("\n") || it.goal;
      r.onclick = () => openHistoryItem(p.path, it);
      g.appendChild(r);
    }
    if (hist.length > SIDE_SHOW) {
      const controls = document.createElement("div");
      controls.className = "history-controls";
      if (visibleCount < hist.length) {
        const more = document.createElement("button");
        more.className = "expand";
        more.type = "button";
        const nextCount = Math.min(hist.length, visibleCount + SIDE_HISTORY_PAGE_SIZE);
        more.textContent = visibleCount === SIDE_SHOW
          ? `展开 ${nextCount - visibleCount} 条`
          : `再显示 ${nextCount - visibleCount} 条 · ${visibleCount}/${hist.length}`;
        more.onclick = () => {
          sidebarHistoryLimits.set(p.path, nextCount);
          renderSidebar();
        };
        controls.appendChild(more);
      }
      if (visibleCount > SIDE_SHOW) {
        const collapse = document.createElement("button");
        collapse.className = "expand";
        collapse.type = "button";
        collapse.textContent = "收起";
        collapse.onclick = () => {
          sidebarHistoryLimits.delete(p.path);
          renderSidebar();
        };
        controls.appendChild(collapse);
      }
      g.appendChild(controls);
    }
    box.appendChild(g);
  }
}
const fmtT = (iso) => {
  const d = new Date(iso); if (isNaN(d)) return "";
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const yest = new Date(now); yest.setDate(now.getDate() - 1);
  const day = sameDay ? "今天" : d.toDateString() === yest.toDateString() ? "昨天" : `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${day} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
// 点侧栏项目先进入轻量项目主页，避免打开应用时自动拉起昂贵的 pi 进程。
function selectProject(path) {
  if (mode || activeThreadView !== "main") {
    return requestThread(path);
  }
  showHome(path);
}
// 项目主页（历史 + 两个开跑按钮）。走"结束，回项目"或添加新项目时进。
function showHome(path) {
  if (mode) stopRun();
  activeQueueContext = null;
  $("queueContextView").hidden = true;
  current = path;
  localStorage.setItem("gm.proj", path);
  renderSidebar();
  const p = projects.find((x) => x.path === path);
  $("welcome").hidden = true;
  $("projHome").hidden = false;
  $("home").hidden = false;
  $("runView").hidden = true;
  $("queue").hidden = true;
  $("statusBar").hidden = true;
  $("rechoose").hidden = true;
  updateQueueReturnEntry();
  $("cwd").textContent = "";
  $("life").classList.remove("on");
  $("projName").textContent = p ? p.name : path.split("/").pop();
  $("projPath").textContent = path;
  $("life").textContent = "看看想干啥";
  loadHistory(path);
  loadQueues(path);
}
async function loadHistory(path) {
  const requestVersion = (historyRequestVersion.get(path) || 0) + 1;
  historyRequestVersion.set(path, requestVersion);
  try {
    const r = await fetch(`/history?cwd=${encodeURIComponent(path)}`, { cache: "no-store" });
    if (!r.ok) throw new Error(`history ${r.status}`);
    const h = await r.json();
    if (historyRequestVersion.get(path) !== requestVersion) return; // 旧请求晚回来，不能覆盖更新状态
    // 只有进入该项目后才把历史填进侧栏；其它项目保持首屏轻量状态。
    const project = projects.find((p) => p.path === path);
    if (project) { project.history = h.entries || []; project.pending = h.pending || 0; renderSidebar(); }
    if (path !== current || $("projHome").hidden) return;
    $("pendCount").textContent = h.pending ? `还有 ${h.pending} 件等着干` : "";
    renderProjectHistoryList(path, h.entries || []);
  } catch {
    if (path === current && !$("projHome").hidden) $("pendCount").textContent = "";
  }
}
function renderProjectHistoryList(path, entries) {
  if (path !== current || $("projHome").hidden) return;
  const list = $("histList");
  const next = document.createDocumentFragment();
  if (!entries.length) {
    const d = document.createElement("div");
    d.className = "hist-empty";
    d.textContent = "这个项目还没干过活。点上面开始。";
    next.appendChild(d);
  } else {
    const visibleCount = Math.min(entries.length, Math.max(HOME_HISTORY_PAGE_SIZE, homeHistoryLimits.get(path) || HOME_HISTORY_PAGE_SIZE));
    for (const it of entries.slice(0, visibleCount)) {
      const d = document.createElement("div");
      d.className = "h-item" + (it.status === "blocked" ? " blocked" : it.status === "open" ? " open" : it.status === "running" ? " running" : "");
      d.innerHTML = `<span class="st"></span><span class="g"></span><span class="t"></span>`;
      d.querySelector(".st").textContent = it.status === "done" ? "✓" : it.status === "blocked" ? "⚠" : it.status === "running" ? "●" : "○";
      d.querySelector(".g").textContent = it.goal;
      d.querySelector(".t").textContent = it.status === "running" ? "进行中" : fmtT(it.time);
      d.title = (it.notes || []).join("\n") || it.goal;
      d.style.cursor = "pointer";
      d.onclick = () => openHistoryItem(path, it);
      next.appendChild(d);
    }
    if (visibleCount < entries.length) {
      const more = document.createElement("button");
      more.className = "hist-more";
      more.type = "button";
      const nextCount = Math.min(entries.length, visibleCount + HOME_HISTORY_PAGE_SIZE);
      more.textContent = `再显示 ${nextCount - visibleCount} 条 · 已显示 ${visibleCount}/${entries.length}`;
      more.onclick = () => {
        homeHistoryLimits.set(path, nextCount);
        renderProjectHistoryList(path, entries);
      };
      next.appendChild(more);
    }
    if (visibleCount > HOME_HISTORY_PAGE_SIZE) {
      const collapse = document.createElement("button");
      collapse.className = "hist-more";
      collapse.type = "button";
      collapse.textContent = "收起历史";
      collapse.onclick = () => {
        homeHistoryLimits.delete(path);
        renderProjectHistoryList(path, entries);
        $("home").scrollTop = 0;
      };
      next.appendChild(collapse);
    }
  }
  // 新数据完整到位后一次替换，避免状态更新时先清空再闪回。
  list.replaceChildren(next);
}
const historyRefreshTimers = new Map();
const historyRequestVersion = new Map();
// 历史变了直接读该项目：不再先绕行 /projects。高频状态事件合并为一次刷新。
function onHistoryChanged(cwd) {
  if (embeddedThread) {
    parent.postMessage({ type: "thread-history-changed", cwd }, location.origin);
    return;
  }
  const project = projects.find((p) => p.path === cwd);
  const visibleCwd = threadCwd();
  if (cwd !== current && cwd !== visibleCwd && !project?.history?.length) return; // 真正后台且从未展开的项目继续懒加载
  if (historyRefreshTimers.has(cwd)) return;
  historyRefreshTimers.set(cwd, setTimeout(() => {
    historyRefreshTimers.delete(cwd);
    void loadHistory(cwd);
  }, 50));
}

// ============ 普通会话派发队列 ============
const queueRefreshTimers = new Map();
const queueRequestVersion = new Map();
const queueProjectCwds = new Map();
const expandedQueues = new Set();
const editingQueues = new Set();
const QUEUE_TRANSPORT_RETRY_DELAYS = [0, 250, 900];
const QUEUE_TRANSPORT_ERROR = "本地队列服务暂时没有响应，已自动重试；队列数据不会丢失，请稍后再试";

const QUEUE_STATE_CN = {
  ready: "等待启动", dispatching: "按并发上限启动中", paused: "已暂停启动", needs_attention: "启动失败",
  cancelling: "正在取消未启动项", cancelled: "未启动项已取消", dispatched: "全部会话已启动",
};
const ITEM_STATE_CN = {
  pending: "等待启动", dispatching: "正在启动会话", dispatched: "会话已启动", dispatch_failed: "启动失败", cancelled: "已取消",
};
const QUEUE_TERMINAL = new Set(["cancelled", "dispatched"]);

function queueCanEdit(queue) {
  return !queue.legacy
    && queue.editable !== false
    && ["ready", "paused", "needs_attention"].includes(queue.state)
    && Number(queue.stats?.pending || 0) > 0
    && Number(queue.stats?.dispatching || 0) === 0;
}

function isQueueTransportError(error) {
  return error instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(String(error?.message || error || ""));
}

async function fetchQueueWithRetry(url, options = {}) {
  let lastError;
  for (const delay of QUEUE_TRANSPORT_RETRY_DELAYS) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      return await fetch(url, options);
    } catch (error) {
      if (!isQueueTransportError(error)) throw error;
      lastError = error;
    }
  }
  throw Object.assign(new Error(QUEUE_TRANSPORT_ERROR), { cause: lastError });
}

async function loadQueues(path) {
  const version = (queueRequestVersion.get(path) || 0) + 1;
  queueRequestVersion.set(path, version);
  try {
    const r = await fetchQueueWithRetry(`/queues?cwd=${encodeURIComponent(path)}`, { cache: "no-store" });
    if (!r.ok) throw new Error(`queues ${r.status}`);
    const body = await r.json();
    if (queueRequestVersion.get(path) !== version) return;
    if (body.cwd) queueProjectCwds.set(path, body.cwd);
    const project = projects.find((p) => p.path === path);
    if (project) project.queues = Array.isArray(body.queues) ? body.queues : [];
    if (path === current && !$("projHome").hidden) renderProjectQueues();
  } catch (error) {
    if (path === current && !$("projHome").hidden) showQueueError("队列暂时没加载出来，请稍后再试");
  }
}

function onQueueChanged(eventCwd, queueId, snapshot, stats) {
  if (embeddedThread) return;
  if (activeQueueContext && activeQueueContext.queueId === queueId
    && (!eventCwd || eventCwd === activeQueueContext.cwd)) {
    if (snapshot?.state) activeQueueContext.queueState = snapshot.state;
    clearTimeout(queueContextRefreshTimer);
    queueContextRefreshTimer = setTimeout(() => {
      queueContextRefreshTimer = null;
      void loadQueueContextView();
    }, 80);
  }
  let path = projects.find((p) => p.path === eventCwd
    || queueProjectCwds.get(p.path) === eventCwd
    || (p.queues || []).some((q) => q.id === queueId && (!eventCwd || q.cwd === eventCwd)))?.path;
  // v2 事件都有 cwd；仅为旧事件保留当前项目兜底，不能把其它项目的事件
  // 因为“当前页面恰好打开”而错误写进当前项目。
  if (!path && !eventCwd && current && !$("projHome").hidden) path = current;
  if (!path) return;
  const project = projects.find((p) => p.path === path);
  const old = (project?.queues || []).find((q) => q.id === queueId);
  const previousDispatched = Number(old?.stats?.dispatched || 0);
  const nextStats = stats || old?.stats || {};
  if (snapshot && project) {
    const summary = { ...snapshot, items: undefined, stats: nextStats };
    project.queues = [summary, ...(project.queues || []).filter((q) => q.id !== queueId)];
    if (Number(nextStats.dispatched || 0) > previousDispatched) onHistoryChanged(path);
    if (path === current) renderProjectQueues();
  }
  if (queueRefreshTimers.has(path)) return;
  queueRefreshTimers.set(path, setTimeout(() => {
    queueRefreshTimers.delete(path);
    void loadQueues(path);
  }, 80));
}

function onQueueDeleted(eventCwd, queueId) {
  if (embeddedThread) return;
  expandedQueues.delete(queueId);
  const path = projects.find((p) => p.path === eventCwd
    || queueProjectCwds.get(p.path) === eventCwd
    || (p.queues || []).some((queue) => queue.id === queueId))?.path;
  if (path) {
    const project = projects.find((p) => p.path === path);
    if (project) project.queues = (project.queues || []).filter((queue) => queue.id !== queueId);
    if (path === current && !$("projHome").hidden) renderProjectQueues();
  }
  if (activeQueueContext?.queueId === queueId
    && (!eventCwd || activeQueueContext.cwd === eventCwd)) {
    clearTimeout(queueContextRefreshTimer);
    queueContextRefreshTimer = null;
    showQueueContextError("来源队列已删除；当前普通会话仍然保留，不受影响。");
  }
}

function showQueueError(message) {
  const box = $("projectQueues");
  if (!box) return;
  let d = box.querySelector(".batch-error");
  if (!d) { d = document.createElement("div"); d.className = "batch-error"; box.prepend(d); }
  d.textContent = message;
}

function queueButton(text, action, cls = "") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `batch-btn${cls ? ` ${cls}` : ""}`;
  button.textContent = text;
  button.onclick = (event) => { event.stopPropagation(); void action(button); };
  return button;
}

function sameQueueOrigin(left, right) {
  return !!left && !!right && left.cwd === right.cwd && left.queueId === right.queueId && left.itemId === right.itemId;
}

function openQueueContextView(origin) {
  const normalized = normalizeQueueOrigin(origin);
  if (!normalized) return;
  queueContextReturnView = activeThreadView;
  activeQueueContext = normalized;
  $("mainContent").hidden = true;
  $("threadFrames").classList.remove("active");
  $("queueContextView").hidden = false;
  $("queueReturn").hidden = true;
  $("rechoose").hidden = true;
  $("queueContextTitle").textContent = normalized.queueTitle || "来源队列";
  $("queueContextState").textContent = QUEUE_STATE_CN[normalized.queueState] || normalized.queueState || "读取中";
  renderSidebar();
  $("queueContextBack").focus();
  void loadQueueContextView();
}

function closeQueueContextView() {
  const returnView = queueContextReturnView !== "main" && !$(queueContextReturnView) ? "main" : queueContextReturnView;
  activateThreadView(returnView);
}

function showQueueContextError(error) {
  if (!activeQueueContext) return;
  let node = $("queueContextBody").querySelector(".queue-context-error");
  if (!node) {
    node = document.createElement("div");
    node.className = "queue-context-error";
    $("queueContextBody").prepend(node);
  }
  node.textContent = error instanceof Error ? error.message : String(error);
}

async function runQueueContextAction(action, body = {}) {
  const origin = activeQueueContext;
  if (!origin) return;
  try {
    await queueActionAt(origin.cwd, origin.queueId, action, body);
    if (sameQueueOrigin(activeQueueContext, origin)) await loadQueueContextView();
  } catch (error) {
    if (sameQueueOrigin(activeQueueContext, origin)) showQueueContextError(error);
  }
}

async function loadQueueContextView() {
  const origin = activeQueueContext;
  if (!origin) return;
  clearTimeout(queueContextRefreshTimer);
  queueContextRefreshTimer = null;
  const version = ++queueContextRequestVersion;
  const bodyNode = $("queueContextBody");
  const loading = document.createElement("div");
  loading.className = "queue-context-note";
  loading.textContent = "正在读取队列状态…";
  bodyNode.replaceChildren(loading);
  try {
    const queueUrl = `/queues/${encodeURIComponent(origin.queueId)}?cwd=${encodeURIComponent(origin.cwd)}&offset=0&limit=1`;
    const itemUrl = `/queues/${encodeURIComponent(origin.queueId)}/items/${encodeURIComponent(origin.itemId)}?cwd=${encodeURIComponent(origin.cwd)}`;
    const [queueResponse, itemResponse] = await Promise.all([
      fetch(queueUrl, { cache: "no-store" }),
      fetch(itemUrl, { cache: "no-store" }),
    ]);
    const [queueBody, itemBody] = await Promise.all([
      queueResponse.json().catch(() => ({})),
      itemResponse.json().catch(() => ({})),
    ]);
    if (!queueResponse.ok) throw new Error(queueBody.error || `队列读取失败 ${queueResponse.status}`);
    if (!itemResponse.ok) throw new Error(itemBody.error || `来源条目读取失败 ${itemResponse.status}`);
    if (queueContextRequestVersion !== version || !sameQueueOrigin(activeQueueContext, origin)) return;

    const snapshot = queueBody.snapshot || {};
    const stats = queueBody.stats || {};
    const item = itemBody.item || {};
    const enriched = normalizeQueueOrigin({
      ...origin,
      queueTitle: snapshot.title || origin.queueTitle,
      queueState: snapshot.state || origin.queueState,
      sourceKey: item.sourceKey || origin.sourceKey,
    });
    if (!enriched) throw new Error("来源队列信息不完整");
    activeQueueContext = enriched;
    setQueueOriginForView(queueContextReturnView, enriched);
    $("queueContextTitle").textContent = enriched.queueTitle || "来源队列";
    $("queueContextState").textContent = QUEUE_STATE_CN[snapshot.state] || snapshot.state || "未知状态";

    const card = document.createElement("article");
    card.className = "queue-context-card";
    const meta = document.createElement("div");
    meta.className = "queue-context-meta";
    for (const text of [
      `本队列并发上限 ${snapshot.dispatchConcurrency || 1}`,
      `累计启动 ${stats.dispatched || 0}/${stats.total || 0}`,
      `正在启动 ${stats.dispatching || 0}`,
      `等待启动 ${stats.pending || 0}`,
      `启动失败 ${stats.dispatchFailed || 0}`,
      `取消 ${stats.cancelled || 0}`,
    ]) {
      const span = document.createElement("span");
      span.textContent = text;
      meta.appendChild(span);
    }
    const progress = document.createElement("div");
    progress.className = "batch-progress";
    progress.title = "会话累计启动进度，不代表任务完成进度";
    const fill = document.createElement("i");
    fill.style.width = `${Math.max(0, Math.min(100, Number(stats.progress || 0)))}%`;
    progress.appendChild(fill);

    const reasonNode = document.createElement("div");
    reasonNode.className = "batch-reason";
    reasonNode.hidden = !snapshot.pausedReason;
    reasonNode.textContent = snapshot.pausedReason || "";

    const controls = document.createElement("div");
    controls.className = "queue-context-controls";
    const state = snapshot.state || "";
    if (state === "ready" || (["paused", "needs_attention"].includes(state) && (stats.pending || 0) > 0)) {
      controls.appendChild(queueButton(state === "ready" ? "开始派发" : "继续派发", () => runQueueContextAction("start")));
    }
    if (state === "dispatching") controls.appendChild(queueButton("停止继续派发", () => runQueueContextAction("stop-dispatch")));
    if (!QUEUE_TERMINAL.has(state) && state !== "cancelling" && (stats.pending || 0) > 0) {
      controls.appendChild(queueButton("取消未派发项", async () => {
        if (confirm("只会取消尚未派发的消息；正在创建及已经创建的普通会话会继续独立运行。确认继续？")) {
          await runQueueContextAction("cancel-pending");
        }
      }, "danger"));
    }
    if (item.status === "dispatch_failed" && !QUEUE_TERMINAL.has(state)) {
      controls.appendChild(queueButton("重试这个条目", () => runQueueContextAction(`items/${item.id}/retry-dispatch`)));
    }
    controls.appendChild(queueButton("刷新状态", () => loadQueueContextView()));

    const itemNode = document.createElement("section");
    itemNode.className = "queue-origin-item";
    const itemText = document.createElement("div");
    const itemLabel = document.createElement("div");
    itemLabel.className = "queue-origin-label";
    itemLabel.textContent = "创建当前会话的条目";
    const itemKey = document.createElement("div");
    itemKey.className = "queue-origin-key";
    itemKey.textContent = item.sourceKey || item.id || origin.itemId;
    itemText.append(itemLabel, itemKey);
    const itemStatus = document.createElement("span");
    itemStatus.className = "queue-origin-status";
    itemStatus.textContent = ITEM_STATE_CN[item.status] || item.status || "未知状态";
    itemNode.append(itemText, itemStatus);
    if (item.lastError?.message) {
      const itemError = document.createElement("div");
      itemError.className = "queue-origin-error";
      itemError.textContent = item.lastError.message;
      itemNode.appendChild(itemError);
    }

    const note = document.createElement("p");
    note.className = "queue-context-note";
    note.textContent = "查看和控制队列不会停止当前会话；返回后仍是同一个会话。停止或取消队列也不会终止已经创建的会话。";
    card.append(meta, reasonNode, progress, controls, itemNode, note);
    bodyNode.replaceChildren(card);
  } catch (error) {
    if (queueContextRequestVersion !== version || !sameQueueOrigin(activeQueueContext, origin)) return;
    bodyNode.replaceChildren();
    showQueueContextError(error);
  }
}

function renderProjectQueues() {
  const box = $("projectQueues");
  box.replaceChildren();
  const project = projects.find((p) => p.path === current);
  const queues = [...(project?.queues || [])].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  if (!queues.length) {
    const d = document.createElement("div"); d.className = "batch-empty";
    d.textContent = "把多条消息排进来；每条都会创建一个普通新会话。";
    box.appendChild(d); return;
  }
  for (const queue of queues) {
    const stats = queue.stats || {};
    const card = document.createElement("article");
    card.className = `batch-card ${queue.state || ""}`;
    const top = document.createElement("div"); top.className = "batch-top";
    const title = document.createElement("div"); title.className = "batch-title"; title.textContent = queue.title || "未命名队列"; title.title = queue.error || queue.id;
    const state = document.createElement("span"); state.className = `batch-state ${queue.state || ""}`; state.textContent = QUEUE_STATE_CN[queue.state] || queue.state;
    top.append(title, state);

    const meta = document.createElement("div"); meta.className = "batch-meta";
    const pieces = queue.legacy
      ? ["旧版执行型队列（只读）", queue.error || "请重新创建"]
      : [`本队列并发上限 ${queue.dispatchConcurrency || 1}`, `累计启动 ${stats.dispatched || 0}/${stats.total || 0}`, `正在启动 ${stats.dispatching || 0}`, `等待启动 ${stats.pending || 0}`, `启动失败 ${stats.dispatchFailed || 0}`, `取消 ${stats.cancelled || 0}`];
    for (const text of pieces) { const span = document.createElement("span"); span.textContent = text; meta.appendChild(span); }
    const progress = document.createElement("div"); progress.className = "batch-progress"; progress.title = "会话累计启动进度，不代表任务完成进度";
    const fill = document.createElement("i"); fill.style.width = `${Math.max(0, Math.min(100, Number(stats.progress || 0)))}%`; progress.appendChild(fill);
    const reasonNode = document.createElement("div"); reasonNode.className = "batch-reason"; reasonNode.hidden = !queue.pausedReason; reasonNode.textContent = queue.pausedReason || "";
    const controls = document.createElement("div"); controls.className = "batch-controls";
    if (!queue.legacy) {
      if (queue.state === "ready" || (["paused", "needs_attention"].includes(queue.state) && (stats.pending || 0) > 0)) {
        controls.appendChild(queueButton(queue.state === "ready" ? "开始派发" : "继续派发", () => queueAction(queue.id, "start")));
      }
      if (queue.state === "dispatching") controls.appendChild(queueButton("停止继续派发", () => queueAction(queue.id, "stop-dispatch")));
      if (!QUEUE_TERMINAL.has(queue.state) && queue.state !== "cancelling" && (stats.pending || 0) > 0) {
        controls.appendChild(queueButton("取消未派发项", async () => {
          if (confirm("只会取消尚未派发的消息；正在创建及已经创建的普通会话会继续独立运行。确认继续？")) {
            await queueAction(queue.id, "cancel-pending");
          }
        }, "danger"));
      }
      if (queueCanEdit(queue)) controls.appendChild(queueButton(editingQueues.has(queue.id) ? "收起编辑" : "编辑队列", () => {
        if (editingQueues.has(queue.id)) editingQueues.delete(queue.id);
        else {
          editingQueues.add(queue.id);
          expandedQueues.add(queue.id);
        }
        renderProjectQueues();
      }));
    }
    controls.appendChild(queueButton(expandedQueues.has(queue.id) ? "收起条目" : "查看条目", () => {
      expandedQueues.has(queue.id) ? expandedQueues.delete(queue.id) : expandedQueues.add(queue.id);
      renderProjectQueues();
    }));
    if (queue.deletable) controls.appendChild(queueButton("删除队列", () => deleteQueue(queue), "danger"));
    card.append(top, meta, reasonNode, progress, controls);
    if (editingQueues.has(queue.id) && queueCanEdit(queue)) card.appendChild(renderQueueEditor(queue));
    box.appendChild(card);
    if (expandedQueues.has(queue.id)) void renderQueueDetails(queue.id, card, queue.state, queue.title);
  }
}

function renderQueueEditor(queue) {
  const path = current;
  const editor = document.createElement("section");
  editor.className = "batch-editor";
  const grid = document.createElement("div"); grid.className = "batch-editor-grid";
  const titleLabel = document.createElement("label"); titleLabel.className = "batch-editor-field"; titleLabel.textContent = "队列标题";
  const titleInput = document.createElement("input"); titleInput.value = queue.title || ""; titleInput.maxLength = 160; titleLabel.appendChild(titleInput);
  const concurrencyLabel = document.createElement("label"); concurrencyLabel.className = "batch-editor-field"; concurrencyLabel.textContent = "本队列并发上限";
  const concurrency = document.createElement("select");
  for (let value = 1; value <= 4; value++) {
    const option = document.createElement("option"); option.value = String(value); option.textContent = String(value);
    option.selected = value === Number(queue.dispatchConcurrency || 1); concurrency.appendChild(option);
  }
  concurrencyLabel.appendChild(concurrency); grid.append(titleLabel, concurrencyLabel);
  const appendLabel = document.createElement("label"); appendLabel.className = "batch-editor-field";
  appendLabel.textContent = "公共 Prompt 补充（可选）";
  const appendPrompt = document.createElement("textarea");
  appendPrompt.placeholder = "这里的内容会追加到每一条尚未派发的消息末尾；留空则只修改标题和并发数。";
  appendLabel.appendChild(appendPrompt);
  const note = document.createElement("div"); note.className = "batch-editor-note";
  note.textContent = `只会修改 ${Number(queue.stats?.pending || 0)} 条待派发消息。已经启动、正在启动、失败或取消的条目保持原样；单条内容可在下方条目中编辑。`;
  const error = document.createElement("div"); error.className = "batch-editor-error";
  const actions = document.createElement("div"); actions.className = "batch-editor-actions";
  actions.append(
    queueButton("取消", () => { editingQueues.delete(queue.id); renderProjectQueues(); }),
    queueButton("保存修改", async () => {
      const title = titleInput.value.trim();
      const supplement = appendPrompt.value.trim();
      if (!title) { error.textContent = "队列标题不能为空"; titleInput.focus(); return; }
      if (supplement && !confirm(`确认把这段公共 Prompt 追加到 ${Number(queue.stats?.pending || 0)} 条待派发消息？\n\n已经启动的会话不会改变。`)) return;
      for (const control of editor.querySelectorAll("button, input, select, textarea")) control.disabled = true;
      error.textContent = "正在保存…";
      try {
        await patchQueueAt(path, queue.id, {
          title,
          dispatchConcurrency: Number(concurrency.value),
          ...(supplement ? { appendPrompt: supplement } : {}),
        });
        editingQueues.delete(queue.id);
        if (path === current) renderProjectQueues();
      } catch (saveError) {
        for (const control of editor.querySelectorAll("button, input, select, textarea")) control.disabled = false;
        error.textContent = saveError instanceof Error ? saveError.message : String(saveError);
      }
    }),
  );
  editor.append(grid, appendLabel, note, error, actions);
  return editor;
}

async function renderQueueDetails(queueId, card, knownQueueState, knownQueueTitle = "") {
  const path = current;
  const detail = document.createElement("div"); detail.className = "batch-detail"; detail.textContent = "正在读取条目…"; card.appendChild(detail);
  let offset = 0;
  const limit = 100;
  const loadPage = async () => {
    try {
      const r = await fetch(`/queues/${encodeURIComponent(queueId)}?cwd=${encodeURIComponent(path)}&offset=${offset}&limit=${limit}`, { cache: "no-store" });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.error || `queue ${r.status}`);
      if (!expandedQueues.has(queueId) || !card.isConnected || path !== current) return;
      if (offset === 0) detail.replaceChildren();
      detail.querySelector(".batch-more")?.remove();
      for (const item of body.snapshot?.items || []) {
        const row = document.createElement("div"); row.className = `batch-item ${item.status}`;
        const key = document.createElement("span"); key.className = "item-key"; key.textContent = item.sourceKey || item.id; key.title = item.lastError?.message || item.sourceKey || item.id;
        const status = document.createElement("span"); status.className = "item-status"; status.textContent = ITEM_STATE_CN[item.status] || item.status;
        row.append(key, status);
        const queueState = body.snapshot?.state || knownQueueState;
        if (item.status === "pending" && ["ready", "paused", "needs_attention"].includes(queueState)) {
          row.appendChild(queueButton("编辑内容", () => openQueueItemEditor(path, queueId, item, row)));
        }
        if (item.status === "dispatch_failed" && !QUEUE_TERMINAL.has(queueState)) row.appendChild(queueButton("重试派发", () => queueAction(queueId, `items/${item.id}/retry-dispatch`)));
        if (item.status === "dispatched" && item.sessionId) row.appendChild(queueButton("打开会话", () => requestThread(path, item.sessionId, {
          queueOrigin: { cwd: path, queueId, itemId: item.id, queueTitle: body.snapshot?.title || knownQueueTitle, queueState, sourceKey: item.sourceKey },
        })));
        detail.appendChild(row);
      }
      offset += body.page?.returned || 0;
      if (offset < (body.page?.filteredTotal || 0)) {
        const more = queueButton(`加载更多（还有 ${(body.page.filteredTotal || 0) - offset} 条）`, loadPage);
        more.classList.add("batch-more");
        detail.appendChild(more);
      }
    } catch (error) {
      detail.textContent = error instanceof Error ? error.message : "条目读取失败，稍后再展开。";
    }
  };
  await loadPage();
}

async function openQueueItemEditor(path, queueId, item, row) {
  const detail = row.parentElement;
  if (!detail) return;
  const loading = document.createElement("div"); loading.className = "batch-item-editor"; loading.textContent = "正在读取完整消息…";
  row.replaceWith(loading);
  try {
    const response = await fetchQueueWithRetry(`/queues/${encodeURIComponent(queueId)}/items/${encodeURIComponent(item.id)}?cwd=${encodeURIComponent(path)}`, { cache: "no-store" });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `读取失败 ${response.status}`);
    const editor = document.createElement("div"); editor.className = "batch-item-editor";
    const head = document.createElement("div"); head.className = "batch-item-editor-head";
    const key = document.createElement("strong"); key.textContent = result.item?.sourceKey || item.sourceKey || item.id;
    const state = document.createElement("span"); state.textContent = "仅修改这条待派发消息";
    head.append(key, state);
    const message = document.createElement("textarea"); message.value = result.message || "";
    const error = document.createElement("div"); error.className = "batch-editor-error";
    const actions = document.createElement("div"); actions.className = "batch-item-editor-actions";
    actions.append(
      queueButton("取消", () => editor.replaceWith(row)),
      queueButton("保存内容", async () => {
        if (!message.value.trim()) { error.textContent = "消息不能为空"; message.focus(); return; }
        for (const control of editor.querySelectorAll("button, textarea")) control.disabled = true;
        error.textContent = "正在保存…";
        try {
          await patchQueueItemAt(path, queueId, item.id, message.value, Number(result.item?.version));
        } catch (saveError) {
          for (const control of editor.querySelectorAll("button, textarea")) control.disabled = false;
          error.textContent = saveError instanceof Error ? saveError.message : String(saveError);
        }
      }),
    );
    editor.append(head, message, error, actions);
    loading.replaceWith(editor);
    message.focus();
  } catch (error) {
    loading.textContent = error instanceof Error ? error.message : "完整消息读取失败";
    loading.appendChild(queueButton("返回", () => loading.replaceWith(row)));
  }
}

async function patchQueueAt(path, queueId, patch) {
  const response = await fetchQueueWithRetry(`/queues/${encodeURIComponent(queueId)}?cwd=${encodeURIComponent(path)}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd: path, ...patch }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `保存失败 ${response.status}`);
  onQueueChanged(result.snapshot?.cwd || path, queueId, result.snapshot, result.stats);
  return result;
}

async function patchQueueItemAt(path, queueId, itemId, message, expectedVersion) {
  const response = await fetchQueueWithRetry(
    `/queues/${encodeURIComponent(queueId)}/items/${encodeURIComponent(itemId)}?cwd=${encodeURIComponent(path)}`,
    {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: path, message, expectedVersion }),
    },
  );
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `保存失败 ${response.status}`);
  onQueueChanged(result.snapshot?.cwd || path, queueId, result.snapshot, result.stats);
  return result;
}

async function queueActionAt(path, queueId, action, body = {}) {
  const actionUrl = `/queues/${encodeURIComponent(queueId)}/${action}?cwd=${encodeURIComponent(path)}`;
  let r;
  let hadAmbiguousTransport = false;
  try {
    r = await fetch(actionUrl, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd: path, ...body }),
    });
  } catch (error) {
    if (!isQueueTransportError(error)) throw error;
    hadAmbiguousTransport = true;
    // 控制请求可能已经到达服务端，只是响应途中断开。先读回真实状态，
    // 不盲目重复 POST；只有 GET 确认仍未生效时才补发一次。
    const reconciled = await reconcileQueueAction(path, queueId, action);
    if (reconciled) {
      onQueueChanged(reconciled.snapshot?.cwd || path, queueId, reconciled.snapshot, reconciled.stats);
      return reconciled;
    }
    try {
      r = await fetchQueueWithRetry(actionUrl, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd: path, ...body }),
      });
    } catch (retryError) {
      const afterRetry = await reconcileQueueAction(path, queueId, action);
      if (afterRetry) {
        onQueueChanged(afterRetry.snapshot?.cwd || path, queueId, afterRetry.snapshot, afterRetry.stats);
        return afterRetry;
      }
      throw retryError;
    }
  }
  const result = await r.json().catch(() => ({}));
  if (!r.ok) {
    const reconciled = hadAmbiguousTransport ? await reconcileQueueAction(path, queueId, action) : null;
    if (reconciled) {
      onQueueChanged(reconciled.snapshot?.cwd || path, queueId, reconciled.snapshot, reconciled.stats);
      return reconciled;
    }
    throw new Error(result.error || `请求失败 ${r.status}`);
  }
  onQueueChanged(result.snapshot?.cwd || path, queueId, result.snapshot, result.stats);
  return result;
}

async function reconcileQueueAction(path, queueId, action) {
  try {
    const response = await fetchQueueWithRetry(
      `/queues/${encodeURIComponent(queueId)}?cwd=${encodeURIComponent(path)}&offset=0&limit=200`,
      { cache: "no-store" },
    );
    if (!response.ok) return null;
    const result = await response.json();
    const snapshot = result.snapshot || {};
    const stats = result.stats || {};
    const retryMatch = /^items\/([^/]+)\/retry-dispatch$/.exec(action);
    const applied = action === "start"
      ? ["dispatching", "dispatched"].includes(snapshot.state)
      : action === "stop-dispatch"
        ? ["paused", "needs_attention", "cancelled", "dispatched"].includes(snapshot.state)
        : action === "cancel-pending"
          ? Number(stats.pending || 0) === 0
          : retryMatch
            ? snapshot.items?.some((item) => item.id === retryMatch[1] && item.status !== "dispatch_failed")
            : false;
    return applied ? result : null;
  } catch {
    return null;
  }
}

async function queueAction(queueId, action, body = {}) {
  try { await queueActionAt(current, queueId, action, body); }
  catch (error) { showQueueError(error instanceof Error ? error.message : String(error)); }
}

async function deleteQueue(queue) {
  const path = current;
  const title = queue.title || queue.id;
  if (!confirm(
    `确认删除队列“${title}”？\n\n`
    + "删除后，它不会再恢复、派发或影响新队列；尚未派发的消息不会再启动。"
    + "已经创建的普通会话会继续保留且不会被停止。\n\n"
    + "队列记录会移到本地可恢复备份。"
  )) return;
  try {
    const response = await fetchQueueWithRetry(`/queues/${encodeURIComponent(queue.id)}?cwd=${encodeURIComponent(path)}`, {
      method: "DELETE",
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `删除失败 ${response.status}`);
    onQueueDeleted(result.cwd || path, queue.id);
  } catch (error) {
    showQueueError(error instanceof Error ? error.message : String(error));
  }
}

const TABLE_QUEUE_PLACEHOLDER = "{{表格队列}}";
const QUEUE_FILE_HINT = "未选择表格 · .xlsx / .csv";
let queueSkillRequestVersion = 0;
let queueSkillCatalog = [];
let queueSkillCatalogCwd = "";
let queueSkillCatalogFlight = null;
let queueSkillMentionRange = null;

function closeQueueSkillMenu() {
  queueSkillRequestVersion++;
  queueSkillMentionRange = null;
  $("queueSkillMenu").hidden = true;
  $("queueSkillSearch").value = "";
  $("queueMentionSkill").setAttribute("aria-expanded", "false");
}

function insertQueuePromptText(text, range = null) {
  const field = $("queuePrompt");
  const start = range?.start ?? (Number.isInteger(field.selectionStart) ? field.selectionStart : field.value.length);
  const end = range?.end ?? (Number.isInteger(field.selectionEnd) ? field.selectionEnd : start);
  const left = field.value.slice(0, start);
  const right = field.value.slice(end);
  const value = `${left && !/[\s([{（，。；、:：]$/.test(left) ? " " : ""}${text}${right && !/^[\s)\]}）,.，。；;:：!?！？、]/.test(right) ? " " : ""}`;
  field.setRangeText(value, start, end, "end");
  field.focus();
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

function insertTableQueuePlaceholder() {
  const field = $("queuePrompt");
  const existing = field.value.indexOf(TABLE_QUEUE_PLACEHOLDER);
  if (existing >= 0) {
    field.focus();
    field.setSelectionRange(existing, existing + TABLE_QUEUE_PLACEHOLDER.length);
    $("queueCreateError").textContent = "Prompt 中只需要一个“当前行”插入位置";
    return;
  }
  $("queueCreateError").textContent = "";
  insertQueuePromptText(TABLE_QUEUE_PLACEHOLDER);
}

function queueSkillQueryAtCursor() {
  const field = $("queuePrompt");
  const cursor = Number.isInteger(field.selectionStart) ? field.selectionStart : field.value.length;
  const match = /(^|[\s([{（，。；、:：])@([a-zA-Z0-9_.:-]*)$/.exec(field.value.slice(0, cursor));
  if (!match) return null;
  const query = match[2] || "";
  return { start: cursor - query.length - 1, end: cursor, query };
}

async function loadQueueSkillCatalog() {
  const path = current;
  if (!path) return [];
  if (queueSkillCatalogCwd === path && queueSkillCatalog.length) return queueSkillCatalog;
  if (queueSkillCatalogFlight?.cwd === path) return queueSkillCatalogFlight.promise;
  const promise = (async () => {
    const response = await fetch(`/queues/skills?cwd=${encodeURIComponent(path)}`, { cache: "no-store" });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || `Skill 读取失败 ${response.status}`);
    const skills = Array.isArray(body.skills) ? body.skills : [];
    if (current === path) {
      queueSkillCatalogCwd = path;
      queueSkillCatalog = skills;
    }
    return skills;
  })().finally(() => {
    if (queueSkillCatalogFlight?.promise === promise) queueSkillCatalogFlight = null;
  });
  queueSkillCatalogFlight = { cwd: path, promise };
  return promise;
}

function queueSkillOption(skill, range) {
  const option = document.createElement("button");
  option.type = "button";
  option.className = "queue-skill-option";
  option.setAttribute("role", "option");
  const name = document.createElement("strong");
  name.textContent = `@${skill.name || "skill"}`;
  const description = document.createElement("span");
  description.textContent = skill.description || "";
  option.append(name, description);
  option.onmousedown = (event) => event.preventDefault();
  option.onclick = () => {
    insertQueuePromptText(`@${skill.name}`, range);
    closeQueueSkillMenu();
  };
  return option;
}

async function showQueueSkillMenu(range = null, { toggle = false, searchQuery } = {}) {
  const menu = $("queueSkillMenu");
  const results = $("queueSkillResults");
  const search = $("queueSkillSearch");
  const button = $("queueMentionSkill");
  if (toggle && !menu.hidden) return closeQueueSkillMenu();
  const requestVersion = ++queueSkillRequestVersion;
  queueSkillMentionRange = range;
  menu.hidden = false;
  button.setAttribute("aria-expanded", "true");
  const query = String(searchQuery ?? range?.query ?? "").trim().toLowerCase();
  if (search.value !== String(searchQuery ?? range?.query ?? "")) search.value = String(searchQuery ?? range?.query ?? "");
  const loading = document.createElement("div");
  loading.className = "queue-skill-empty";
  loading.textContent = "正在读取可用 Skill…";
  results.replaceChildren(loading);
  if (toggle && !range) requestAnimationFrame(() => search.focus());
  try {
    const skills = (await loadQueueSkillCatalog())
      .filter((skill) => !query || `${skill.name || ""} ${skill.description || ""}`.toLowerCase().includes(query))
      .sort((left, right) => {
        const leftPrefix = String(left.name || "").toLowerCase().startsWith(query) ? 0 : 1;
        const rightPrefix = String(right.name || "").toLowerCase().startsWith(query) ? 0 : 1;
        return leftPrefix - rightPrefix || String(left.name || "").localeCompare(String(right.name || ""));
      })
      .slice(0, 40);
    if (menu.hidden || requestVersion !== queueSkillRequestVersion || queueSkillMentionRange !== range) return;
    if (!skills.length) {
      loading.textContent = query ? `没有匹配“${query}”的 Skill` : "这个项目暂时没有可用 Skill";
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const skill of skills) fragment.appendChild(queueSkillOption(skill, range));
    results.replaceChildren(fragment);
  } catch (cause) {
    if (menu.hidden || requestVersion !== queueSkillRequestVersion || queueSkillMentionRange !== range) return;
    loading.textContent = cause instanceof Error ? cause.message : String(cause);
  }
}

function queueFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("表格文件读取失败，请重新选择"));
    reader.onload = () => {
      const encoded = String(reader.result || "");
      const comma = encoded.indexOf(",");
      if (comma < 0) reject(new Error("表格文件读取失败，请重新选择"));
      else resolve(encoded.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

function resetQueueCreateForm() {
  $("queueSpreadsheet").value = "";
  $("queueSpreadsheetHint").textContent = QUEUE_FILE_HINT;
  $("queuePrompt").value = "";
  $("queueConcurrency").value = "2";
  $("queueConcurrencyValue").textContent = "2";
  closeQueueSkillMenu();
}

async function createQueueFromForm() {
  const error = $("queueCreateError"); error.textContent = "";
  const submit = $("queueCreateSubmit"); submit.disabled = true;
  const originalSubmitText = submit.textContent;
  submit.textContent = "正在创建…";
  const path = current;
  try {
    const file = $("queueSpreadsheet").files?.[0];
    if (!file) throw new Error("请先选择 Excel 或 CSV 文件");
    if (!/\.(xlsx|csv)$/i.test(file.name)) throw new Error("只支持 .xlsx 或 .csv 文件");
    if (file.size > 20 * 1024 * 1024) throw new Error("表格文件超过 20 MB；请拆分后导入");
    const prompt = $("queuePrompt").value.trim();
    if (!prompt) throw new Error("请写处理 Prompt");
    if (prompt.split(TABLE_QUEUE_PLACEHOLDER).length - 1 !== 1) throw new Error("请在 Prompt 中插入一次“当前行”");
    const dispatchConcurrency = Number($("queueConcurrency").value);
    const fileBase64 = await queueFileAsBase64(file);
    const r = await fetch("/queues/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      cwd: path, fileName: file.name, fileBase64, prompt, dispatchConcurrency, startImmediately: true,
    }) });
    const result = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(result.error || `创建失败 ${r.status}`);
    if (path === current) {
      $("queueCreate").hidden = true;
      resetQueueCreateForm();
    }
    await loadQueues(path);
    if (path === current && result.startError) showQueueError(`队列已创建，但自动开始失败：${result.startError}`);
  } catch (cause) {
    if (path === current) error.textContent = cause instanceof Error ? cause.message : String(cause);
  }
  finally { submit.disabled = false; submit.textContent = originalSubmitText; }
}

function openHistoryItem(path, it) {
  if (!it.session) {
    // 旧版/loop 记录没有可恢复的真实会话；也不制造详情中间页，直接开新会话继续处理。
    if (mode || activeThreadView !== "main") return requestThread(path);
    current = path; localStorage.setItem("gm.proj", path); renderSidebar(); startLive(); return;
  }
  // 当前已有任务，或目标会话正在后台运行：新建/聚焦内部会话容器，绝不先 stop 当前任务。
  if (mode || activeThreadView !== "main" || it.status === "running") {
    return requestThread(path, it.session);
  }
  current = path;
  localStorage.setItem("gm.proj", path);
  renderSidebar();
  startLive(it.session); // 无运行任务时直接进入，不再经过详情中间页
}
function showWelcome() {
  activeQueueContext = null;
  mainThreadQueueOrigin = null;
  $("queueContextView").hidden = true;
  current = null;
  $("home").hidden = false;
  $("welcome").hidden = false;
  $("projHome").hidden = true;
  $("runView").hidden = true;
  $("queue").hidden = true;
  $("statusBar").hidden = true;
  $("rechoose").hidden = true;
  updateQueueReturnEntry();
  $("cwd").textContent = "";
  $("life").classList.remove("on");
  $("life").textContent = "选个项目开始";
}
async function addProjectPath(path) {
  if (!path) return;
  try {
    const r = await fetch("/projects/add", { method: "POST", body: JSON.stringify({ path }) });
    if (!r.ok) { $("addPath").placeholder = "这个路径不是文件夹，再试试"; $("addPath").value = ""; return; }
    const body = await r.json();
    projects = mergeProjectSnapshots(body.projects || []);
    $("addRow").hidden = true;
    renderSidebar();
    // 后端以 realpath 作为项目身份；软链接或 /path/. 添加成功后也必须选择
    // 响应中的 canonical 路径，否则侧栏虽有项目，主页却找不到它的状态对象。
    const selectedPath = typeof body.path === "string" && projects.some((project) => project.path === body.path)
      ? body.path
      : path;
    selectProject(selectedPath);
  } catch {}
}
async function removeProject(path) {
  try {
    const r = await fetch("/projects/remove", { method: "POST", body: JSON.stringify({ path }) });
    if (!r.ok) throw new Error(`remove project ${r.status}`);
    const body = await r.json();
    projects = mergeProjectSnapshots(body.projects || []);
    if (current === path) { current = null; localStorage.removeItem("gm.proj"); showWelcome(); }
    renderSidebar();
  } catch {}
}
async function clearProjectHistory(path, name, button) {
  const confirmed = window.confirm(
    `确定清空“${name || path.split("/").pop()}”的全部历史记录吗？\n\n`
    + "会话文本、监督记录和运行痕迹会从磁盘删除；项目源码、队列和会话产出文件会保留。此操作不可撤销。"
  );
  if (!confirmed) return;
  const originalText = button?.textContent;
  if (button) { button.disabled = true; if (button.id === "clearHistoryBtn") button.textContent = "清空中…"; }
  try {
    const r = await fetch("/history/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: path }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || `清空失败 ${r.status}`);
    const project = projects.find((item) => item.path === path);
    if (project) project.history = [];
    sidebarHistoryLimits.delete(path);
    homeHistoryLimits.delete(path);
    historyRequestVersion.set(path, (historyRequestVersion.get(path) || 0) + 1);
    for (const frame of [...document.querySelectorAll(".thread-frame")]) {
      if (frame.dataset.cwd === path) frame.remove();
    }
    if (activeThreadView !== "main" && !$(activeThreadView)) activateThreadView("main");
    if (current === path && mode) stopRun();
    renderSidebar();
    if (current === path) showHome(path);
    window.alert(`已清空 ${Number(body.clearedSessions || 0)} 个会话的历史记录。项目文件、会话产出和队列均已保留。`);
  } catch (error) {
    window.alert(error instanceof Error ? error.message : String(error));
  } finally {
    if (button?.isConnected) {
      button.disabled = false;
      if (button.id === "clearHistoryBtn") button.textContent = originalText || "清空历史";
    }
  }
}
async function onAddProj() {
  if (window.gmapi?.pickFolder) {
    const p = await window.gmapi.pickFolder();
    if (p) addProjectPath(p);
  } else {
    $("addRow").hidden = !$("addRow").hidden;
    if (!$("addRow").hidden) $("addPath").focus();
  }
}

// ============ 开跑 / 收工 ============
function enterRun(lifeText) {
  // 切换到新会话时，旧会话留下的最后一条输出不能让新会话误显示为运行中。
  resetSupervisorSnapshotView();
  $("home").hidden = true;
  $("runView").hidden = false;
  $("statusBar").hidden = false;
  $("cwd").textContent = current;
  $("rechoose").hidden = false;
  $("life").textContent = lifeText;
  $("life").classList.add("on");
  supFeed.innerHTML = "";
  supMsg = null;
}
async function activeSessionRun(path, sessionId) {
  try {
    const r = await fetch(`/sessions/active-run?cwd=${encodeURIComponent(path)}&session=${encodeURIComponent(sessionId)}`, { cache: "no-store" });
    if (r.status === 404) return { status: "inactive", runToken: "" };
    if (!r.ok) return { status: "unknown", runToken: "" };
    const body = await r.json();
    const runToken = String(body.runToken || "");
    return /^[\w.-]{1,100}$/.test(runToken)
      ? {
          status: "active",
          runToken,
          supervisorStatus: body.supervisorStatus || null,
          supervisorState: body.supervisorState || null,
          supervisorSnapshotVersion: body.supervisorSnapshotVersion,
        }
      : { status: "unknown", runToken: "", supervisorStatus: null, supervisorState: null };
  } catch {
    return { status: "unknown", runToken: "", supervisorStatus: null };
  }
}
async function discoverActiveSessionRun(path, sessionId) {
  let result = { status: "unknown", runToken: "" };
  for (const delayMs of [0, 150, 400, 800, 1600]) {
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    result = await activeSessionRun(path, sessionId);
    if (result.status !== "unknown") return result;
  }
  return result;
}
function freshRunToken() {
  return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
}

function enterHistoryView(sessionId, runToken, runCwd) {
  if (mode !== "live" || current !== runCwd || activeSessionId !== sessionId || activeRunToken !== runToken) return false;
  if (ws) { try { ws.onclose = null; ws.close(); } catch {} ws = null; }
  try { ro && ro.disconnect(); } catch {}
  removeEventListener("resize", scheduleFit);
  if (term) { term.dispose(); term = null; }
  fit = null;
  ro = null;
  clearTimeout(bootTimer);
  clearTimeout(bootHardTimer);
  booting = false;
  $("termBoot").hidden = true;
  $("termBoot").classList.remove("fading");
  $("term").hidden = true;
  $("term").innerHTML = "";
  mode = "history";
  if (embeddedThread) parent.postMessage({ type: "thread-view-mode", mode: "history" }, location.origin);
  $("life").textContent = "历史记录 · 未启动执行";
  $("life").classList.remove("on");
  $("rechoose").textContent = "返回项目";
  $("execLabel").textContent = "已保存的真实会话记录";
  $("executorTranscriptToggle").hidden = true;
  $("executorTranscriptClose").textContent = "继续会话";
  setExecutorTranscriptOpen(true);
  if (!embeddedThread) {
    mainThreadSession = sessionId;
    renderSidebar();
    updateQueueReturnEntry();
    void discoverQueueOrigin("main", runCwd, sessionId);
  }
  return true;
}

function continueHistorySession() {
  if (mode !== "history" || !current || !activeSessionId) return;
  const runCwd = current;
  const sessionId = activeSessionId;
  stopRun();
  current = runCwd;
  startLive(sessionId, { resumeInactive: true });
}

function startLive(resumeSession, { forceNew = false, resumeInactive = false } = {}) {
  if (!current) return;
  const sessId = typeof resumeSession === "string" ? resumeSession : ""; // 按钮 onclick 会传 MouseEvent，归一化
  resetExecutorTranscript();
  $("executorTranscriptClose").textContent = "看实时终端";
  $("rechoose").textContent = "结束，回项目";
  if (!embeddedThread && sessId !== mainThreadSession) mainThreadQueueOrigin = null;
  // 防住快速切换历史/重复点击造成的双连接。旧 onclose 先解绑，服务端仍会收到
  // close 并按旧 generation 清理，但浏览器不会再为它安排重连。
  if (ws) { try { ws.onclose = null; ws.close(); } catch {} ws = null; }
  resetPendingTerminalInputs();
  reconnectAttempts = 0;
  clearTimeout(reconnectStableTimer);
  reconnectStableTimer = null;
  activeSessionId = sessId;
  mode = "live";
  if (embeddedThread) parent.postMessage({ type: "thread-view-mode", mode: "live" }, location.origin);
  const provisionalRunToken = freshRunToken();
  activeRunToken = provisionalRunToken;
  if (embeddedThread) parent.postMessage({ type: "thread-runtime", runToken: provisionalRunToken }, location.origin);
  enterRun(sessId ? "接着上次聊" : "把关中");
  supFeed.innerHTML = '<div class="empty">代理负责判断、下令和验收，<br>执行端负责把命令做完。</div>';
  $("execLabel").textContent = "AI 在干活 · 你随时能插手";
  makeTerminal(!!sessId);
  if (sessId) void restoreExecutorTranscript(current, sessId);
  const runCwd = current;
  void (async () => {
    let runToken = provisionalRunToken;
    let attachExisting = false;
    if (sessId) {
      const owner = await discoverActiveSessionRun(runCwd, sessId);
      if (mode !== "live" || activeRunToken !== provisionalRunToken || current !== runCwd) return;
      if (owner.status === "unknown") {
        // 活动状态查询失败只意味着不能安全重启 PTY，不代表磁盘历史不可读。
        // 先恢复已有记录，避免一次瞬时断线把已完成会话显示成空页面。
        await restoreSupervisorHistory(sessId, runToken, runCwd);
        try { term && term.write("\r\n\x1b[31m[暂时无法确认后台会话是否仍在运行。为避免中断任务，本次没有重启；请稍后重新打开会话。]\x1b[0m\r\n"); } catch {}
        $("life").textContent = "暂时没接上 · 后台任务未被重启";
        return;
      }
      if (owner.status === "active") {
        runToken = owner.runToken;
        activeRunToken = owner.runToken;
        setSupervisorStatus(owner.supervisorStatus, owner.supervisorSnapshotVersion);
        if (owner.supervisorState) renderState(owner.supervisorState, owner.supervisorSnapshotVersion);
        if (embeddedThread) parent.postMessage({ type: "thread-runtime", runToken: owner.runToken }, location.origin);
        attachExisting = true;
      } else if (!resumeInactive) {
        if (!enterHistoryView(sessId, runToken, runCwd)) return;
        await restoreSupervisorHistory(sessId, runToken, runCwd);
        return;
      }
    }
    if (sessId) await restoreSupervisorHistory(sessId, runToken, runCwd);
    if (mode !== "live" || activeRunToken !== runToken) return;
    if (sessId) $("life").textContent = "接着上次聊";
    connectPty(sessId, runToken, forceNew, attachExisting);
    startThinkingTrace();
  })();
  // onData 只绑一次；断线期间的键入不再被静默吞掉——存起来，等重连成功再补发（否则表现为"能聚焦却打不了字"）
  term.onData(sendTerminalInput);
}
// 建立/重建 pty 连接。传输层最多恢复 20 次；成功稳定一段时间后才清零预算，避免“刚连上又断”形成无限循环。
const TERMINAL_INPUT_PROTOCOL = "goal-mode-pi-terminal-v1";
const pendingInputFrames = new Map();
let inputClientNonce = "";
let nextClientInputSequence = 0;
const MAX_PTY_RECONNECTS = 20;
const MAX_RUN_INFO_RETRIES = 20;
let reconnectAttempts = 0;
let reconnectStableTimer = null;
let activeSessionId = "";
const waitForRunInfo = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs));
async function resolveActiveRunSession(runToken, socket) {
  // WebSocket 握手会早于后端 Pi/session 初始化完成；/run/info 的 404 表示“还没
  // 准备好”，不是“没有这场会话”。首次查询之外再轮询 20 次。
  for (let retry = 0; retry <= MAX_RUN_INFO_RETRIES; retry++) {
    if (mode !== "live" || runToken !== activeRunToken || ws !== socket || socket.readyState !== 1) return false;
    try {
      const r = await fetch(`/run/info?run=${encodeURIComponent(runToken)}`, { cache: "no-store" });
      if (r.ok) {
        const body = await r.json();
        const sessionId = body.sessionId || "";
        if (!sessionId || mode !== "live" || runToken !== activeRunToken || ws !== socket) return false;
        setSupervisorStatus(body.supervisorStatus, body.supervisorSnapshotVersion);
        if (body.supervisorState) renderState(body.supervisorState, body.supervisorSnapshotVersion);
        activeSessionId = sessionId;
        if (embeddedThread) parent.postMessage({ type: "thread-session", session: activeSessionId, runToken }, location.origin);
        else {
          mainThreadSession = activeSessionId;
          renderSidebar();
          updateQueueReturnEntry();
          void discoverQueueOrigin("main", current, activeSessionId);
        }
        return true;
      }
    } catch {}
    if (retry < MAX_RUN_INFO_RETRIES) await waitForRunInfo(Math.min(2000, 100 * 2 ** retry));
  }
  return false;
}
function resetPendingTerminalInputs() {
  pendingInputFrames.clear();
  inputClientNonce = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  nextClientInputSequence = 0;
}
function sendPendingInputFrame(socket, frame) {
  if (!socket || socket.readyState !== 1) return false;
  try {
    socket.send(JSON.stringify({
      protocol: TERMINAL_INPUT_PROTOCOL,
      type: "input",
      clientInputId: frame.clientInputId,
      data: frame.data,
    }));
    return true;
  } catch {
    return false;
  }
}
function flushPendingTerminalInputs(socket) {
  for (const frame of pendingInputFrames.values()) {
    if (!sendPendingInputFrame(socket, frame)) break;
  }
}
function sendTerminalInput(text) {
  if (!text) return;
  const clientInputId = `${inputClientNonce}-${++nextClientInputSequence}`;
  const frame = { clientInputId, data: text, nackShown: false };
  pendingInputFrames.set(clientInputId, frame);
  // send() 成功不等于服务端已收到；只有 input-ack 才会从 pendingInputFrames 删除。
  sendPendingInputFrame(ws, frame);
}
function handleTerminalInputControl(data) {
  if (typeof data !== "string" || !data.startsWith("{")) return false;
  try {
    const message = JSON.parse(data);
    if (message.protocol !== TERMINAL_INPUT_PROTOCOL) return false;
    if (typeof message.clientInputId !== "string") return false;
    if (message.type === "input-ack") {
      pendingInputFrames.delete(message.clientInputId);
      return "handled";
    }
    if (message.type === "input-nack") {
      const frame = pendingInputFrames.get(message.clientInputId);
      if (frame && !frame.nackShown) {
        frame.nackShown = true;
        try { term && term.write("\r\n\x1b[31m[这段输入尚未被安全接收，已保留并会在重连后继续发送。]\x1b[0m\r\n"); } catch {}
      }
      return "handled";
    }
  } catch {}
  return false;
}
function handleTerminalReplayControl(data) {
  try {
    const message = JSON.parse(data);
    if (message.protocol !== TERMINAL_INPUT_PROTOCOL) return false;
    return message.type === "replay-start" || message.type === "replay-end" ? message.type : false;
  } catch {
    return false;
  }
}
function connectPty(sessId, runToken, forceNew = false, attachExisting = false) {
  const dec = new TextDecoder();
  const attachQuery = attachExisting ? "&attach=1" : "";
  const socket = new WebSocket(`ws://${location.host}/pty?cwd=${encodeURIComponent(current)}&run=${encodeURIComponent(runToken)}${sessId ? `&session=${encodeURIComponent(sessId)}` : ""}${forceNew && !sessId ? "&new=1" : ""}${attachQuery}`);
  let socketStableTimer = null;
  let replayingTerminal = false;
  ws = socket;
  socket.binaryType = "arraybuffer";
  socket.onmessage = (e) => {
    if (ws !== socket || runToken !== activeRunToken) return;
    const binaryData = e.data instanceof ArrayBuffer ? dec.decode(e.data) : "";
    const control = binaryData ? handleTerminalReplayControl(binaryData) : handleTerminalInputControl(e.data);
    if (control) {
      if (control === "replay-start") replayingTerminal = true;
      else if (control === "replay-end") {
        replayingTerminal = false;
        terminalReplayFinished = true;
        // xterm 的 write 是异步解析队列。用空 write 的回调等前面所有 ANSI
        // 回放真正落到 buffer 后再判断，避免大段回放尚未解析完就误报空屏。
        if (term) term.write("", ensureVisibleSessionEvidence);
        else ensureVisibleSessionEvidence();
      }
      return;
    }
    const output = typeof e.data === "string" ? e.data : binaryData;
    term && term.write(output);
    if (!replayingTerminal && hasVisibleTerminalOutput(output)) noteGateActivity("executing");
    noteTermActivity();
  };
  socket.onopen = async () => {
    if (ws !== socket || mode !== "live" || runToken !== activeRunToken) {
      try { socket.close(); } catch {}
      return;
    }
    sendResize();
    // 重连时原编号补发；服务端按 runToken + clientInputId 去重，不会重复写入 PTY。
    flushPendingTerminalInputs(socket);
    try { term && term.focus(); } catch {}
    const ready = await resolveActiveRunSession(runToken, socket);
    if (!ready) {
      if (ws === socket && mode === "live" && runToken === activeRunToken && socket.readyState === 1) {
        try { socket.close(1013, "run-not-ready"); } catch {}
      }
      return;
    }
    // TCP/WS open 不代表应用可用；只有后端已登记真实 session 后才开始稳定窗口。
    clearTimeout(reconnectStableTimer);
    socketStableTimer = setTimeout(() => {
      if (ws === socket && mode === "live" && runToken === activeRunToken) reconnectAttempts = 0;
    }, 10_000);
    reconnectStableTimer = socketStableTimer;
  };
  socket.onclose = (event) => {
    if (ws !== socket) return; // 迟到的旧 socket 关闭事件不能再创建一条竞争连接
    clearTimeout(socketStableTimer);
    if (reconnectStableTimer === socketStableTimer) reconnectStableTimer = null;
    if (mode !== "live") return; // 用户主动结束，正常
    if (event.code === 4410) {
      const resumeId = activeSessionId || sessId;
      const attachCwd = current;
      try { term && term.write("\r\n\x1b[33m[后台连接刚刚结束，正在确认后安全续接…]\x1b[0m\r\n"); } catch {}
      setTimeout(async () => {
        if (mode !== "live" || activeRunToken !== runToken || current !== attachCwd || !resumeId) return;
        const owner = await discoverActiveSessionRun(attachCwd, resumeId);
        if (mode !== "live" || activeRunToken !== runToken || current !== attachCwd) return;
        if (owner.status === "unknown") {
          try { term && term.write("\r\n\x1b[31m[仍无法确认后台任务状态；已停止接管，没有重启执行进程。请稍后重新打开会话。]\x1b[0m\r\n"); } catch {}
          $("life").textContent = "接管已停住 · 后台任务未被重启";
          return;
        }
        const nextRunToken = owner.status === "active" ? owner.runToken : freshRunToken();
        // 4410 代表 runtime identity/connection generation 已切换；snapshotVersion 只在单个
        // runtime 内单调，必须先清旧基线，否则新 runtime 从 0 开始的状态会被永久拒绝。
        resetSupervisorSnapshotView();
        activeRunToken = nextRunToken;
        if (owner.status === "active") {
          setSupervisorStatus(owner.supervisorStatus, owner.supervisorSnapshotVersion);
          if (owner.supervisorState) renderState(owner.supervisorState, owner.supervisorSnapshotVersion);
        }
        if (embeddedThread) parent.postMessage({ type: "thread-runtime", runToken: nextRunToken }, location.origin);
        // 连接代际切换会清掉旧 runtime 的状态版本基线；同一个 session 的磁盘历史
        // 必须在重新附着前再对账一次，否则详情页可能只剩一块空终端和空监督栏。
        await restoreSupervisorHistory(resumeId, nextRunToken, attachCwd);
        if (mode !== "live" || activeRunToken !== nextRunToken || current !== attachCwd || activeSessionId !== resumeId) return;
        if (executorTranscriptState?.cwd === attachCwd
          && executorTranscriptState?.sessionId === resumeId
          && !executorTranscriptUserClosed) {
          setExecutorTranscriptOpen(true);
        }
        connectPty(resumeId, nextRunToken, false, owner.status === "active");
      }, 200);
      return;
    }
    if (event.code === 4408) {
      try { term && term.write(`\r\n\x1b[31m[执行进程已用尽 ${MAX_PTY_RECONNECTS} 次恢复，已停止自动重连。可从历史中手动续接。]\x1b[0m\r\n`); } catch {}
      return;
    }
    if (event.code === 4409) {
      try { term && term.write("\r\n\x1b[33m[这条连接已被新连接接管。]\x1b[0m\r\n"); } catch {}
      return;
    }
    if (event.code === 1000) {
      try { term && term.write("\r\n\x1b[33m[执行进程已结束，不再自动重启。]\x1b[0m\r\n"); } catch {}
      return;
    }
    // 优先续接后端实际创建的 session；初次进入时 sessId 为空，不能因此在重连时丢掉上下文。
    if (reconnectAttempts < MAX_PTY_RECONNECTS) {
      const attempt = ++reconnectAttempts;
      const delayMs = Math.min(8_000, 600 * 2 ** (attempt - 1));
      const resumeId = activeSessionId || sessId;
      try { term && term.write(`\r\n\x1b[33m[连接断开，${Math.ceil(delayMs / 1000)} 秒后重连（${attempt}/${MAX_PTY_RECONNECTS}）…]\x1b[0m\r\n`); } catch {}
      setTimeout(() => mode === "live" && runToken === activeRunToken && connectPty(resumeId, runToken, forceNew && !resumeId, attachExisting), delayMs);
    } else {
      try { term && term.write(`\r\n\x1b[31m[连续 ${MAX_PTY_RECONNECTS} 次都没接上，已停止自动重连。点顶部\"结束，回项目\"后可从历史续接。]\x1b[0m\r\n`); } catch {}
    }
  };
}
async function startLoop() {
  if (!current) return;
  resetExecutorTranscript();
  mode = "loop";
  enterRun("干活中");
  supFeed.innerHTML = '<div class="empty">AI 会自己找活、做、检查、记录。<br>你在这儿看着、拍板就行。</div>';
  $("queue").hidden = false;
  $("execLabel").textContent = "AI 自己在干 · 你看着就好";
  makeTerminal();
  startThinkingTrace();
  await fetch("/loop/start", { method: "POST", body: JSON.stringify({ cwd: current }) });
}
// 拆掉正在跑的（终端/循环/ws），不做导航。
function stopRun() {
  resetExecutorTranscript();
  if (mode === "loop") fetch("/loop/stop", { method: "POST" }).catch(() => {});
  // 先解绑 onclose 再关，否则会被误当成"意外断开"触发自动重连
  if (ws) { try { ws.onclose = null; ws.close(); } catch {} }
  try { ro && ro.disconnect(); } catch {}
  removeEventListener("resize", scheduleFit);
  if (term) { term.dispose(); term = null; }
  ws = null; mode = null;
  activeRunToken = "";
  activeSessionId = "";
  if (!embeddedThread) {
    mainThreadSession = "";
    mainThreadQueueOrigin = null;
    updateQueueReturnEntry();
  }
  clearInterval(thinkingTimer); thinkingTimer = null; thinkingSeen = "";
  thinkingEpoch++; snapshotSince = 0;
  $("contextUsage").textContent = "";
  resetPendingTerminalInputs(); reconnectAttempts = 0; clearTimeout(reconnectStableTimer); reconnectStableTimer = null;
  booting = false; clearTimeout(bootTimer); clearTimeout(bootHardTimer);
  $("termBoot").hidden = true; $("termBoot").classList.remove("fading");
  $("term").hidden = true; $("term").innerHTML = "";
}
// 顶栏"结束，回项目"：收掉当前运行，回项目主页看历史，并刷新侧栏（这单可能刚记进历史）。
async function endRun() {
  const c = current;
  const session = activeSessionId;
  const runToken = activeRunToken;
  if (mode === "live") {
    const stopped = await stopSessionRuntime(c, session, runToken);
    if (mode !== "live" || current !== c || activeRunToken !== runToken) return;
    if (!stopped) {
      showRuntimeStopFailure();
      return;
    }
  }
  stopRun();
  if (c) showHome(c); else showWelcome();
  loadProjects();
}

// 中间分隔条：拖动调整"把关"栏宽度，记住偏好
(function setupPaneDrag() {
  const rv = $("runView"), drag = $("paneDrag");
  const saved = parseFloat(localStorage.getItem("gm.supW"));
  if (saved >= 15 && saved <= 70) rv.style.setProperty("--sup-w", saved + "%");
  let dragging = false;
  drag.addEventListener("mousedown", (e) => {
    dragging = true; e.preventDefault();
    drag.classList.add("dragging");
    document.body.classList.add("resizing-panes");
  });
  addEventListener("mousemove", (e) => {
    if (!dragging) return;
    const r = rv.getBoundingClientRect();
    let pct = ((r.right - e.clientX) / r.width) * 100; // 把关栏在右侧
    pct = Math.max(18, Math.min(66, pct)); // 夹住，别拖没
    rv.style.setProperty("--sup-w", pct.toFixed(1) + "%");
    scheduleFit(); // 终端跟着重排
  });
  addEventListener("mouseup", () => {
    if (!dragging) return;
    dragging = false;
    drag.classList.remove("dragging");
    document.body.classList.remove("resizing-panes");
    const cur = rv.style.getPropertyValue("--sup-w");
    if (cur) localStorage.setItem("gm.supW", parseFloat(cur));
    scheduleFit();
  });
})();

// —— 主题：跟随系统 / 亮 / 暗，三态循环，记住选择 ——
const THEMES = ["auto", "light", "dark"];
const THEME_ICON = { auto: "◐", light: "☀", dark: "☾" };
const THEME_NAME = { auto: "跟随系统", light: "白天模式", dark: "黑暗模式" };
function applyTheme(t) {
  const root = document.documentElement;
  if (t === "auto") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", t);
  const btn = $("themeBtn");
  btn.textContent = THEME_ICON[t];
  btn.title = `主题：${THEME_NAME[t]}（点击切换）`;
  if (term) term.options.theme = termTheme(); // 已开的终端跟着换
}
function cycleTheme() {
  const cur = localStorage.getItem("gm.theme") || "auto";
  const next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length];
  localStorage.setItem("gm.theme", next);
  applyTheme(next);
}
$("themeBtn").onclick = cycleTheme;
applyTheme(localStorage.getItem("gm.theme") || "auto");

$("addProj").onclick = onAddProj;
$("addPath").addEventListener("keydown", (e) => { if (e.key === "Enter") addProjectPath($("addPath").value.trim()); });
$("btnLoop").onclick = startLoop;
$("btnLive").onclick = startLive;
$("clearHistoryBtn").onclick = () => {
  const project = projects.find((item) => item.path === current);
  if (current) void clearProjectHistory(current, project?.name || "", $("clearHistoryBtn"));
};
$("newQueueBtn").onclick = () => {
  $("queueCreate").hidden = !$("queueCreate").hidden;
  $("queueCreateError").textContent = "";
  closeQueueSkillMenu();
  if (!$("queueCreate").hidden) {
    $("queuePrompt").focus();
    void loadQueueSkillCatalog().catch(() => {});
  }
};
$("queueSpreadsheet").onchange = () => {
  const file = $("queueSpreadsheet").files?.[0];
  $("queueSpreadsheetHint").textContent = file ? `${file.name} · 将逐行创建会话` : QUEUE_FILE_HINT;
};
$("queueConcurrency").oninput = () => { $("queueConcurrencyValue").textContent = $("queueConcurrency").value; };
$("insertTableQueue").onclick = insertTableQueuePlaceholder;
$("queueMentionSkill").onclick = () => void showQueueSkillMenu(null, { toggle: true });
$("queueSkillSearch").oninput = () => void showQueueSkillMenu(queueSkillMentionRange, { searchQuery: $("queueSkillSearch").value });
$("queueSkillSearch").onkeydown = (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    closeQueueSkillMenu();
    $("queueMentionSkill").focus();
  } else if (event.key === "ArrowDown" || event.key === "Enter") {
    const first = $("queueSkillResults").querySelector(".queue-skill-option");
    if (first) {
      event.preventDefault();
      event.key === "Enter" ? first.click() : first.focus();
    }
  }
};
$("queuePrompt").oninput = () => {
  const range = queueSkillQueryAtCursor();
  if (range) void showQueueSkillMenu(range, { searchQuery: range.query });
  else closeQueueSkillMenu();
};
$("queuePrompt").onkeydown = (event) => {
  if (event.key === "Escape" && !$("queueSkillMenu").hidden) {
    event.preventDefault();
    closeQueueSkillMenu();
  }
};
document.addEventListener("mousedown", (event) => {
  if (!$("queueSkillMenu").hidden && !$("queueSkillMenu").contains(event.target) && event.target !== $("queueMentionSkill") && event.target !== $("queuePrompt")) {
    closeQueueSkillMenu();
  }
});
$("queueCreateCancel").onclick = () => {
  $("queueCreate").hidden = true;
  $("queueCreateError").textContent = "";
  closeQueueSkillMenu();
};
$("queueCreateSubmit").onclick = () => void createQueueFromForm();
$("queueReturn").onclick = () => {
  const origin = queueOriginForView();
  if (origin) openQueueContextView(origin);
};
$("queueContextBack").onclick = closeQueueContextView;
$("rechoose").onclick = () => activeThreadView === "main" ? endRun() : closeThreadView(activeThreadView);

(async function init() {
  if (embeddedThread) document.body.classList.add("embedded");
  else activateThreadView("main");
  if (window.gmapi) document.body.classList.add("electron");
  const launch = launchParams;
  const launchCwd = launch.get("cwd"), launchSession = launch.get("session"), freshSession = launch.get("new") === "1";
  // 历史 iframe 的 cwd/session 已由父页面明确给出。项目列表只是侧栏元数据，
  // 不能让它的一次瞬时失败阻断真实会话恢复；服务端仍会独立校验 cwd。
  if (embeddedThread && launchCwd) {
    current = launchCwd;
    localStorage.setItem("gm.proj", launchCwd);
    renderSidebar();
    startLive(launchSession || undefined, { forceNew: freshSession });
    void loadProjects();
    return;
  }
  await loadProjects();
  if (launchCwd && launchSession && projects.some((p) => p.path === launchCwd)) {
    if (!embeddedThread) history.replaceState(null, "", "/");
    current = launchCwd;
    localStorage.setItem("gm.proj", launchCwd);
    renderSidebar();
    startLive(launchSession);
    return;
  }
  if (launchCwd && projects.some((p) => p.path === launchCwd)) {
    if (!embeddedThread) history.replaceState(null, "", "/");
    current = launchCwd;
    localStorage.setItem("gm.proj", launchCwd);
    renderSidebar();
    startLive(undefined, { forceNew: freshSession });
    return;
  }
  const last = localStorage.getItem("gm.proj");
  if (last && projects.some((p) => p.path === last)) showHome(last); // 打开即恢复项目壳，不自动启动 pi
  else if (projects.length) showHome(projects[0].path);
  else showWelcome();
})();
