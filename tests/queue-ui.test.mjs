import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "renderer/index.html"), "utf8");
const renderer = readFileSync(join(root, "renderer/app.js"), "utf8");
const server = readFileSync(join(root, "src/server.ts"), "utf8");
const launcher = readFileSync(join(root, "src/session-launcher.ts"), "utf8");
const coordinator = readFileSync(join(root, "src/queue-coordinator.ts"), "utf8");
const policy = readFileSync(join(root, "src/policy.ts"), "utf8");
execFileSync(process.execPath, ["--check", join(root, "renderer/app.js")], { stdio: "pipe" });

for (const id of [
  "newQueueBtn", "queueSpreadsheet", "queueSpreadsheetHint", "queuePrompt", "insertTableQueue", "queueMentionSkill",
  "queueSkillMenu", "queueSkillSearch", "queueSkillResults", "queueConcurrency", "queueConcurrencyValue", "projectQueues",
  "queueReturn", "queueContextView", "queueContextBack", "queueContextTitle", "queueContextState", "queueContextBody",
  "executorTranscriptToggle", "executorTranscript", "executorTranscriptTitle", "executorTranscriptBody", "executorTranscriptEarlier",
]) {
  assert.match(html, new RegExp(`id="${id}"`), `项目页缺少 ${id}`);
}
for (const removed of ["queueTitle", "queueItems", "queueGoal", "queueReview", "queueSemanticRedos", "queueTransientRetries", "queueItemTimeoutMinutes", "queueParallel"]) {
  assert.doesNotMatch(html, new RegExp(`id="${removed}"`), `旧执行型队列控件仍在：${removed}`);
}
assert.match(html, /id="queueConcurrency"[^>]*value="2"/, "新建队列的默认并行会话数必须是 2");
assert.match(html, /id="queueConcurrency"[^>]*min="1"[^>]*max="10"/, "新建队列必须允许选择 1-10 个并行会话");
assert.match(renderer, /queueConcurrency"\)\.value = "2"/, "重置新建表单后默认并行会话数必须恢复为 2");
assert.match(html, /每一行会创建一个普通会话/);
assert.match(html, /本队列并发上限/);
assert.match(html, /并发只统计本队列的未完成任务，手动任务和其他队列不计入/);
assert.match(html, /其中一条明确收口后再派发下一条/);
assert.match(html, /创建并开始/);
assert.match(renderer, /fetch\("\/queues\/import"/);
assert.match(renderer, /function queueFileAsBase64\(file\)/);
assert.match(renderer, /TABLE_QUEUE_PLACEHOLDER = "\{\{表格队列\}\}"/);
assert.match(renderer, /function insertTableQueuePlaceholder\(\)/, "当前行变量必须在光标位置插入");
assert.match(renderer, /field\.setRangeText\(value, start, end, "end"\)/, "Prompt 快捷内容必须替换选区并恢复光标");
assert.match(renderer, /field\.value\.indexOf\(TABLE_QUEUE_PLACEHOLDER\)/, "当前行按钮不能重复插入第二个位置");
assert.match(renderer, /\/queues\/skills\?cwd=/);
assert.match(renderer, /function queueSkillQueryAtCursor\(\)/, "键入 @ 后必须按当前光标过滤 Skill");
assert.match(renderer, /queueSkillQueryAtCursor\(\)/);
assert.match(renderer, /queueSkillSearch"\)\.oninput/, "Skill 面板必须提供实时搜索");
assert.match(renderer, /skill\.description \|\| ""/, "Skill 搜索必须同时覆盖名称和用途说明");
assert.match(renderer, /slice\(0, 40\)/, "Skill 菜单必须限制渲染数量");
assert.match(renderer, /queueConcurrencyValue"\)\.textContent = \$\("queueConcurrency"\)\.value/, "并发滑杆必须同步显示数值");
const createQueueSource = renderer.slice(
  renderer.indexOf("async function createQueueFromForm"),
  renderer.indexOf("function openHistoryItem"),
);
assert.match(createQueueSource, /fileName: file\.name, fileBase64, prompt, dispatchConcurrency, startImmediately: true/,
  "表格队列创建必须把文件、Prompt、并发和立即开始意图完整发给导入 API");
assert.doesNotMatch(createQueueSource, /fetch\("\/queues"\s*,/, "新表格表单不能再误走旧的手工 items API");
assert.match(createQueueSource, /if \(path === current\) error\.textContent/, "上传期间切项目后不能把旧项目错误写到新项目表单");
assert.match(renderer, /requestVersion !== queueSkillRequestVersion/, "Skill 菜单必须防止旧请求覆盖重新打开后的结果");
assert.match(server, /url\.pathname === "\/queues\/import"/);
assert.match(server, /url\.pathname === "\/queues\/skills"/);
assert.match(renderer, /dispatching: "正在启动会话"/);
assert.match(renderer, /dispatched: "会话已启动"/);
assert.match(renderer, /dispatch_failed: "启动失败"/);
assert.match(renderer, /`本队列并发上限 \$\{queue\.dispatchConcurrency \|\| 1\}`/);
assert.match(renderer, /`累计启动 \$\{stats\.dispatched \|\| 0\}\/\$\{stats\.total \|\| 0\}`/);
assert.match(renderer, /会话累计启动进度，不代表任务完成进度/);
assert.doesNotMatch(renderer, /\$\{stats\.dispatched \|\| 0\}\/\$\{stats\.total \|\| 0\} 已派发/,
  "累计启动数不能再显示成同时执行数或任务完成数");
assert.match(renderer, /stop-dispatch/);
assert.match(renderer, /cancel-pending/);
assert.match(renderer, /retry-dispatch/);
assert.match(renderer, /QUEUE_TRANSPORT_RETRY_DELAYS = \[0, 250, 900\]/,
  "队列读取遇到瞬时断线时必须做有上限的短重试");
assert.match(renderer, /本地队列服务暂时没有响应，已自动重试；队列数据不会丢失/,
  "界面不能把浏览器原始 Failed to fetch 直接暴露给用户");
const queueActionSource = renderer.slice(
  renderer.indexOf("async function queueActionAt"),
  renderer.indexOf("async function queueAction(queueId"),
);
assert.match(queueActionSource, /const reconciled = await reconcileQueueAction\(path, queueId, action\)/,
  "控制请求断线后必须先读回真实队列状态，不能立即重复 POST");
assert.ok(
  queueActionSource.indexOf("await reconcileQueueAction(path, queueId, action)")
    < queueActionSource.indexOf("r = await fetchQueueWithRetry(actionUrl"),
  "结果不确定时必须先核对，再决定是否补发控制请求",
);
assert.match(renderer, /if \(queue\.deletable\)[\s\S]*?queueButton\("删除队列"/,
  "只有服务端判定安全的队列才显示删除入口");
assert.match(renderer, /queueButton\(editingQueues\.has\(queue\.id\) \? "收起编辑" : "编辑队列"/,
  "安全可编辑的队列必须提供重新编辑入口");
assert.match(renderer, /公共 Prompt 补充（可选）/, "队列编辑器必须能向全部待派发项追加公共 Prompt");
assert.match(renderer, /只会修改 \$\{Number\(queue\.stats\?\.pending \|\| 0\)\} 条待派发消息/,
  "编辑器必须明确已创建会话不会被改写");
assert.match(renderer, /item\.status === "pending"[\s\S]*?queueButton\("编辑内容"/,
  "只有待派发条目显示单条消息编辑入口");
assert.match(renderer, /method: "PATCH"/, "队列编辑必须走独立的 PATCH API");
assert.match(server, /queueEditingProblem\(before\)/, "服务端必须在保存前复核队列是否仍可编辑");
assert.match(server, /replacePendingMessages/, "服务端必须通过持久化消息版本接口保存编辑");
assert.match(renderer, /method: "DELETE"/, "删除队列必须使用独立 DELETE API");
assert.match(renderer, /不会再恢复、派发或影响新队列/, "删除确认必须说明与新队列隔离");
assert.match(renderer, /已经创建的普通会话会继续保留且不会被停止/, "删除确认必须保护已创建会话");
assert.match(renderer, /case "queue-deleted": onQueueDeleted/, "其它窗口删除后 UI 必须立即移除旧队列");
assert.match(renderer, /打开会话/);
assert.match(renderer, /requestThread\(path, item\.sessionId, \{\s*queueOrigin: \{ cwd: path, queueId, itemId: item\.id/,
  "从队列打开会话时必须保留 queueId/itemId 来源");
assert.match(renderer, /fetch\(`\/transcript\?cwd=\$\{encodeURIComponent\(state\.cwd\)\}&id=\$\{encodeURIComponent\(state\.sessionId\)\}\$\{cursor\}`/,
  "详情页必须读取持久化 JSONL 的真实执行端消息，不能只依赖有限 PTY 缓存");
assert.match(renderer, /if \(sessId\) void restoreExecutorTranscript\(current, sessId\)/,
  "打开已有或 Queue 会话时必须立即恢复真实消息记录");
assert.match(renderer, /setExecutorTranscriptOpen\(true\)[\s\S]*?await loadExecutorTranscriptPage\(\)/,
  "已有会话详情应默认展示真实记录，而不是先给用户一块空终端");
assert.match(renderer, /text\.textContent = message\.text/,
  "真实记录必须通过 textContent 安全渲染原始消息");
assert.match(renderer, /setInterval\([\s\S]*?loadExecutorTranscriptPage\(\{ refresh: true \}\)[\s\S]*?, 3000\)/,
  "真实记录打开时必须持续刷新，展示后续真实消息");
assert.match(renderer, /item\.status === "dispatch_failed" && !QUEUE_TERMINAL\.has\(queueState\)/, "终态队列不能显示无效的重试按钮");
assert.match(renderer, /queueProjectCwds\.get\(p\.path\) === eventCwd/, "canonical cwd 事件必须路由回正确项目");
assert.match(renderer, /function onQueueChanged\(eventCwd, queueId, snapshot, stats\) \{\s*if \(embeddedThread\) return;/,
  "并行 iframe 不得为每条全局队列事件重复请求和渲染");
assert.match(renderer, /Number\(nextStats\.dispatched \|\| 0\) > previousDispatched\) onHistoryChanged\(path\)/,
  "队列确认创建会话后必须强制对账历史列表");
assert.equal((renderer.match(/reasonNode\.textContent = (?:snapshot|queue)\.pausedReason \|\| ""/g) || []).length, 2,
  "项目队列卡和来源队列详情都必须显示等待或阻塞原因");
assert.match(coordinator, /item\.status !== "dispatched"[\s\S]*?this\.sessionStillOccupiesSlot\(item\.sessionId\)/,
  "队列并发必须持续统计本队列尚未完成的已派发会话");
assert.match(coordinator, /sessionOccupiesSlot/,
  "队列 Coordinator 必须核对本队列会话生命周期");
assert.doesNotMatch(server, /projectQueueClaimReservations|acquireProjectQueueSlot|acquireProjectSlot/,
  "不得存在跨队列或影响手动任务的项目级并发限制");
assert.match(html, /\.batch-card\.dispatching, \.batch-card\.needs_attention/,
  "v2 dispatching 队列必须使用真实状态名高亮");
assert.match(html, /\.batch-list > \.batch-error/,
  "项目队列加载错误必须在列表区域有可见样式");
assert.doesNotMatch(renderer, /snapshot\?\.cwd === eventCwd.*path = current/, "其它项目的 SSE 不能落入当前项目");
assert.match(renderer, /确认继续/);
assert.match(renderer, /offset=\$\{offset\}&limit=\$\{limit\}/, "条目详情必须走真实分页");
const discoverOriginSource = renderer.slice(
  renderer.indexOf("async function discoverQueueOrigin"),
  renderer.indexOf("function threadCwd"),
);
assert.match(discoverOriginSource, /\/queues\/origin\?cwd=\$\{encodeURIComponent\(path\)\}&session=\$\{encodeURIComponent\(session\)\}/,
  "历史或重启后的会话必须能反查来源队列");
const nonOkGuard = discoverOriginSource.indexOf("if (!r.ok) {");
const originWrite = discoverOriginSource.indexOf("setQueueOriginForView");
assert.ok(nonOkGuard >= 0 && originWrite > nonOkGuard, "来源反查 404/非 2xx 时不能记录队列来源");
assert.match(discoverOriginSource, /for \(const retryDelay of \[0, 200, 600\]\)/, "来源落盘竞态只能做有上限的短重试");
assert.match(discoverOriginSource, /queueOriginLookupFlights/, "同一会话的来源反查必须合并并发请求");
assert.match(renderer, /button\.hidden = embeddedThread \|\| !!activeQueueContext \|\| !origin/,
  "无来源的普通会话不能显示返回队列入口");
assert.match(renderer, /查看和控制队列不会停止当前会话/);
const openQueueContextSource = renderer.slice(
  renderer.indexOf("function openQueueContextView"),
  renderer.indexOf("function closeQueueContextView"),
);
assert.match(openQueueContextSource, /threadFrames"\)\.classList\.remove\("active"\)/, "返回队列应只隐藏会话容器");
assert.doesNotMatch(openQueueContextSource, /frame\.remove|closeThreadView|stopRun/, "返回队列不能关闭 iframe 或停止当前会话");
const closeQueueContextSource = renderer.slice(
  renderer.indexOf("function closeQueueContextView"),
  renderer.indexOf("function showQueueContextError"),
);
assert.match(closeQueueContextSource, /activateThreadView\(returnView\)/, "返回后必须恢复原来的 main/iframe 会话视图");
const runQueueContextActionSource = renderer.slice(
  renderer.indexOf("async function runQueueContextAction"),
  renderer.indexOf("async function loadQueueContextView"),
);
assert.match(runQueueContextActionSource, /queueActionAt\(origin\.cwd, origin\.queueId, action, body\)/,
  "返回队列后的控制动作必须使用来源 cwd");
assert.doesNotMatch(runQueueContextActionSource, /queueActionAt\(current/, "来源队列控制不能误用当前项目 cwd");
const loadQueueContextSource = renderer.slice(
  renderer.indexOf("async function loadQueueContextView"),
  renderer.indexOf("function renderProjectQueues"),
);
assert.match(loadQueueContextSource,
  /const itemUrl = `\/queues\/\$\{encodeURIComponent\(origin\.queueId\)\}\/items\/\$\{encodeURIComponent\(origin\.itemId\)\}\?cwd=\$\{encodeURIComponent\(origin\.cwd\)\}`;/,
  "必须以 queueId、itemId 和来源 cwd 精确读取来源条目");
const queueReturnHandlerSource = renderer.slice(
  renderer.indexOf('$("queueReturn").onclick'),
  renderer.indexOf('$("queueContextBack").onclick'),
);
assert.match(queueReturnHandlerSource, /openQueueContextView\(origin\)/);
assert.doesNotMatch(queueReturnHandlerSource, /frame\.remove|closeThreadView|stopRun|endRun/, "返回队列入口不能关闭或停止当前会话");
assert.doesNotMatch(renderer, /queue-rate-limit|retryWait|configuredConcurrency|effectiveConcurrency/);

assert.match(server, /OrdinarySessionLauncher/);
assert.match(server, /launcher: ordinarySessionLauncher/);
assert.match(server, /newSession/);
assert.match(server, /sessionConnectionClaims/);
assert.match(server, /url\.pathname === "\/sessions\/active-run"/, "打开会话前必须发现同 session 的通用运行时");
assert.match(server, /activeRunForSession\(cwd, sessionId\)/, "活动会话查询不能依赖创建来源");
assert.doesNotMatch(server, /ordinarySessionLauncher\.(?:activeRunToken|attachViewer)/,
  "手动会话与 Queue 会话不能再走不同的 owner/viewer 实现");
assert.match(launcher, /queue-launch-complete/, "Queue 首消息确认后必须 detach，不能长期持有特殊 owner");
assert.match(renderer, /fetch\(`\/sessions\/active-run\?cwd=/, "续接会话前必须先查询可附着的后台 run");
assert.match(renderer, /attachExisting \? "&attach=1" : ""/, "浏览器必须显式使用只附着连接");
assert.ok(server.indexOf("if (wantsAttach)") < server.indexOf("const previousRun ="),
  "通用 runtime attach 必须发生在旧进程恢复逻辑之前");
const attachBranch = server.slice(
  server.indexOf("if (wantsAttach)"),
  server.indexOf("const previousRun ="),
);
assert.match(attachBranch, /activeRuns\.get\(runToken\)/, "attach 必须在 WS 时刻复核 active run，而不能只信查询结果");
assert.match(attachBranch, /runConnectionClaims\.get\(runToken\)/, "attach 必须复核同代 connection claim");
assert.match(attachBranch, /attachedRun\.attach\(ws\)/, "任意来源的活动 session 都必须附着同一个 server runtime");
assert.match(attachBranch, /ws\.close\(4410, "active-run-ended"\)/, "显式 attach 失效必须关闭并返回，不能落入普通 takeover");
assert.match(renderer, /event\.code === 4410/, "attach 查询与连接之间 owner 结束时，前端必须走专用恢复分支");
assert.match(renderer, /bufferedSupervisorLiveEvents/, "监督历史恢复期间必须缓存实时 SSE，不能清掉新事件");
assert.doesNotMatch(renderer, /supervisorEventFingerprint|liveEventsAfterHistory/, "没有稳定 cursor 时不能按内容猜测并删除实时监督事件");
assert.match(renderer, /const liveEvents = bufferedSupervisorLiveEvents/, "历史恢复后必须原样补回期间到达的实时监督事件");
assert.match(renderer, /if \(r\.status === 404\) return \{ status: "inactive"/, "只有权威 404 才能判定后台 owner 已结束");
assert.match(renderer, /status: "unknown"/, "网络或 5xx 必须保持未知并 fail closed");
assert.match(server, /active session runtime is changing generation/, "runtime 存在但代际暂不一致时不能伪装成 404");
assert.match(server, /url\.pathname === "\/sessions\/stop"/, "只有显式结束动作才能停止通用 session runtime");
assert.match(renderer, /function stopSessionRuntime\(/, "手动和 Queue 会话必须共用显式停止入口");
assert.match(renderer, /const stopped = frame\.dataset\.viewMode === "history"[\s\S]*?: await stopSessionRuntime\(frame\.dataset\.cwd/,
  "运行中的内部会话必须等待显式停止确认；只读历史没有 runtime，不应伪造停止请求");
assert.match(renderer, /if \(!path \|\| !knownRunToken\) return false;/,
  "初始化期还没有 sessionId 时，也必须能凭 cwd + runToken 显式停止");
assert.match(renderer, /const sessionQuery = session \? `&session=/,
  "停止请求只能在 sessionId 已知时附带 session 参数");
assert.match(renderer, /return response\.ok \|\| response\.status === 404;/,
  "只有 2xx 或已不存在的 404 才能确认停止；409、503 和网络失败必须保留会话");
assert.doesNotMatch(renderer, /stopSessionRuntime[\s\S]{0,700}discoverActiveSessionRun/,
  "显式停止不能重新发现并误停更新代的 runtime");
assert.match(renderer, /parent\.postMessage\(\{ type: "thread-runtime", runToken: provisionalRunToken \}/,
  "嵌入会话必须立即把初始化期 runToken 交给父页面");
assert.match(renderer, /event\.data\.type === "thread-runtime"[\s\S]{0,300}frame\.dataset\.runToken = event\.data\.runToken/,
  "父页面必须在 sessionId 产生前保存 provisional runToken");
assert.match(renderer, /runToken: owner\.runToken/,
  "发现既有 active owner 后必须立即把更新后的 token 交给父页面");
assert.match(renderer, /runToken: nextRunToken/,
  "4410 重新确认 owner 后必须立即把更新后的 token 交给父页面");
assert.match(renderer, /if \(!stopped\) \{[\s\S]{0,150}thread-stop-failed/,
  "内部会话停止未确认时必须保留 iframe 并显示失败提示");
assert.match(renderer, /async function endRun\(\)[\s\S]{0,500}if \(!stopped\)[\s\S]{0,120}showRuntimeStopFailure\(\);[\s\S]{0,80}return;/,
  "主会话停止未确认时必须留在当前会话并显示失败提示");
assert.equal((server.match(/body\.dispatchConcurrency == null \? 2/g) || []).length, 2,
  "表格导入和普通创建 API 的缺省并行数都必须是 2");
assert.match(server, /queueCoordinatorFlights/, "首次并发操作必须复用同一个 QueueCoordinator 创建流程");
assert.match(server, /req\.method === "DELETE" && parts\.length === 2/, "服务端必须提供精确队列删除 API");
assert.match(server, /queueDeletionProblem\(snapshot\)/, "删除前必须拒绝在途或不确定派发");
assert.match(server, /archiveQueue\(canonicalCwd, queueId\)/, "删除必须原子移出活动队列目录");
assert.match(server, /kind: "queue-deleted"/, "删除后必须向其它窗口广播");
assert.match(server, /snapshot: \{ \.\.\.event\.snapshot, items: \[\] \}/, "SSE 只能推队列摘要");
assert.match(server, /url\.pathname === "\/queues\/origin"/);
assert.match(server, /next\.set\(item\.sessionId/, "Queue 反向索引必须按真实 sessionId 缓存来源条目");
assert.match(server, /dirtyQueueOriginIndexes\.add/, "队列变化后必须让来源反向索引失效");
assert.match(server, /if \(!origin\) return sendJson\(res, 404,/, "找不到会话来源时 API 必须返回 404");
assert.doesNotMatch(coordinator, /QueueWorker|QueueReviewer|ProviderLimiter|validateQueueRunResult/);
assert.match(policy, /Queue 只负责“创建普通会话 \+ 发送首条消息”/);
assert.match(policy, /“已派发”只表示普通会话已经真实记录首条消息/);

console.log("✅ 队列 UI v2：单 Prompt、当前行插入、@Skill、并发调节与派发状态通过");
