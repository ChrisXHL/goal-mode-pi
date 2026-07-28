import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { isTerminalStopAction, Supervisor } from "../src/supervisor.ts";
import { saveTaskLedger } from "../src/task-ledger.ts";

const work = mkdtempSync(join(tmpdir(), "gm-supervisor-status-"));
try {
  const supervisor = new Supervisor({ workdir: work, testCmd: "" });
  const statuses = [];
  const ui = [];
  supervisor.on("status", (status) => statuses.push(status));
  supervisor.on("ui", (event) => ui.push(event));
  supervisor.primeGoal("确认监督后台核对状态");
  supervisor.noteExecutorTurnSettled();
  saveTaskLedger(work, {
    taskId: supervisor.state.taskId,
    contractVersion: supervisor.state.contractVersion,
    goal: supervisor.state.goal,
    requirements: [{ id: "runtime", description: "监督必须持续推进直到任务真正完成", evidence: "" }],
    facts: [],
    hypotheses: [],
    gaps: [{ id: "delivery", question: "监督指令是否被执行端真实接收", critical: true, status: "open", resolution: "" }],
    attempts: [],
    nextAction: "验证持久化监督指令的可靠写入与会话确认",
  });

  let finishPrompt;
  let promptCalls = 0;
  supervisor.agent = {
    prompt: () => {
      promptCalls++;
      if (promptCalls === 1) return new Promise((resolve) => { finishPrompt = resolve; });
      return Promise.resolve(); // 协议校正仍无动作，必须触发宿主兜底。
    },
  };

  const review = supervisor.review("执行端已经交付，等待监督验收");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(statuses.at(-1), { phase: "reviewing", busy: true });
  assert.equal(statuses.some((status) => status.phase === "idle"), false,
    "监督 prompt 未结束时绝不能提前发布 idle");

  finishPrompt();
  await review;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(promptCalls, 2, "模型无裁决时必须先自动追问一次");
  assert.deepEqual(statuses.at(-1), { phase: "queued", busy: true },
    "任务未完成且指令未被执行端确认时不得回到 idle");
  const fallbackDrive = ui.find((event) => event.kind === "drive");
  assert.ok(fallbackDrive, "模型两次都未裁决时必须生成宿主兜底 drive");
  assert.match(fallbackDrive.text, /指令 ID：[a-f0-9-]{36}/i);
  assert.match(fallbackDrive.text, /验证持久化监督指令的可靠写入与会话确认/,
    "兜底指令必须使用 task ledger 的具体 nextAction，不能只说继续");
  assert.match(fallbackDrive.text, /监督指令是否被执行端真实接收/,
    "兜底指令必须保留关键缺口");

  const queued = supervisor.pendingDirectiveCommand();
  assert.equal(queued.status, "queued");
  assert.equal(supervisor.noteDirectiveDelivery(queued.commandId, false), false);
  assert.equal(supervisor.pendingDirectiveCommand().status, "queued", "PTY 拒写后命令必须留在队列");
  assert.equal(supervisor.supersedeQueuedDirective("wrong-command"), false,
    "不能用错误 commandId 废弃待投递命令");
  assert.equal(supervisor.noteDirectiveDelivery(queued.commandId, true), true);
  assert.equal(supervisor.pendingDirectiveCommand().status, "delivered", "可靠写入后仍要等待 SessionWatch ACK");

  const resumed = new Supervisor({ workdir: work, testCmd: "" });
  const replayed = [];
  resumed.on("ui", (event) => replayed.push(event));
  assert.equal(resumed.pendingDirectiveCommand().status, "delivered");
  assert.equal(resumed.replayPendingDirective(), true, "重启后未 ACK 指令必须用同一 ID 重放");
  assert.equal(resumed.pendingDirectiveCommand().commandId, queued.commandId);
  assert.match(replayed.find((event) => event.kind === "drive").text, new RegExp(queued.commandId));
  assert.equal(resumed.acknowledgeDirective(queued.commandId), true);
  assert.equal(resumed.pendingDirectiveCommand().status, "accepted");
  assert.equal(supervisor.acknowledgeDirective(queued.commandId), true);
  assert.equal(supervisor.state.executorTurnSettled, false,
    "SessionWatch ACK 只表示执行开始，最终 stop 前不得把命令视为已结束");
  assert.deepEqual(statuses.at(-1), { phase: "queued", busy: true },
    "已 ACK 但尚无最终回复的监督命令必须保持忙碌，不能落回 idle");

  statuses.length = 0;
  supervisor.noteExecutorTurnSettled();
  supervisor.skipNextReview = true;
  await supervisor.review("这一轮由监督明确跳过");
  assert.deepEqual(statuses.at(-1), { phase: "idle", busy: false },
    "跳过排队 review 时也必须强制回送权威 idle，清掉服务端 queued 快照");

  const ackedResume = new Supervisor({ workdir: work, testCmd: "" });
  assert.equal(ackedResume.replayPendingDirective(), false, "已被真实 session ACK 的指令重启后不得重复执行");

  const interruptedWork = mkdtempSync(join(tmpdir(), "gm-supervisor-interrupted-command-"));
  try {
    const interrupted = new Supervisor({ workdir: interruptedWork, testCmd: "" });
    interrupted.primeGoal("硬重启后继续完成原任务");
    const oldCommandId = "11111111-1111-4111-8111-111111111111";
    assert.equal(interrupted.recoverInterruptedExecution(oldCommandId), true);
    const recovery = interrupted.pendingDirectiveCommand();
    assert.notEqual(recovery.commandId, oldCommandId, "恢复必须使用新命令 ID，不能原样重放可能已有副作用的旧命令");
    assert.equal(recovery.status, "queued");
    assert.match(recovery.text, new RegExp(oldCommandId));
    assert.match(recovery.text, /先核对当前文件、任务账本和外部写入是否已经生效/);
    assert.match(recovery.text, /不得原样重复已经成功的操作/);
    assert.equal(interrupted.supersedeQueuedDirective(recovery.commandId), true,
      "从未写入 PTY 的 queued 命令必须允许被更新的执行结果安全取代");
    assert.equal(interrupted.pendingDirectiveCommand(), undefined);
  } finally {
    rmSync(interruptedWork, { recursive: true, force: true });
  }

  const unchangedWork = mkdtempSync(join(tmpdir(), "gm-supervisor-unchanged-fallback-"));
  try {
    const unchanged = new Supervisor({ workdir: unchangedWork, testCmd: "" });
    const unchangedUi = [];
    unchanged.on("ui", (event) => unchangedUi.push(event));
    unchanged.primeGoal("根据真实证据完成同一个验收目标");
    unchanged.noteExecutorTurnSettled();
    const unchangedLedger = {
      taskId: unchanged.state.taskId,
      contractVersion: unchanged.state.contractVersion,
      goal: unchanged.state.goal,
      requirements: [{ id: "proof", description: "留下可复查证据", evidence: "" }],
      facts: [],
      hypotheses: [],
      gaps: [],
      attempts: [],
      nextAction: "补齐可复查证据",
    };
    saveTaskLedger(unchangedWork, unchangedLedger);
    unchanged.agent = { prompt: async () => undefined };
    await unchanged.review("第一次没有形成监督裁决");
    unchangedLedger.attempts.push({
      action: "再次描述同一失败路径",
      outcome: "no_new_evidence",
      blocker: "none",
      learned: "没有新证据",
      nextAction: "补齐可复查证据",
      at: new Date().toISOString(),
    });
    saveTaskLedger(unchangedWork, unchangedLedger);
    await unchanged.review("第二次只是换一种说法，账本没有任何变化");
    assert.equal(unchangedUi.filter((event) => event.kind === "drive").length, 1,
      "追加 no_new_evidence 尝试日志不能伪装成实质进展并形成无限重做循环");
    assert.equal(unchanged.pendingDirectiveCommand(), undefined,
      "发现同证据重复时不得留下新的伪待执行命令");
    assert.equal(unchangedUi.some((event) => event.kind === "log" && /停止重复派发相同任务/.test(event.text)), true);
    assert.equal(unchangedUi.some((event) => event.kind === "objective" && event.status === "halted"), true,
      "没有新证据也没有新执行动作时必须形成明确暂停终态，不能让历史永久显示进行中");
    assert.deepEqual(unchanged.currentStatus(), { phase: "halted", busy: false },
      "没有新执行动作时应明确暂停，不能假装仍在执行");

    const unchangedResumed = new Supervisor({ workdir: unchangedWork, testCmd: "" });
    const resumedUi = [];
    unchangedResumed.on("ui", (event) => resumedUi.push(event));
    unchangedResumed.agent = { prompt: async () => undefined };
    await unchangedResumed.review("应用重启后证据仍未变化");
    assert.equal(resumedUi.some((event) => event.kind === "drive"), false,
      "重复抑制指纹必须持久化，应用重启不能重新开始无限派发");
  } finally {
    rmSync(unchangedWork, { recursive: true, force: true });
  }

  assert.equal(isTerminalStopAction("停止本任务，不再执行任何读写或扩展"), true);
  assert.equal(isTerminalStopAction("用纯状态与禁止写入条件重新下达收口命令"), true);
  assert.equal(isTerminalStopAction("缺口解除前保持冻结，不查询、不等待、不写入；两项证据同时出现后才重开关系审查"), true,
    "冻结当前结果并明确禁止后续动作时必须形成未完成终态，不能继续重复派发");
  assert.equal(isTerminalStopAction("仅在OpenAPI明确迁移语义且官方资料完整后重开关系审查；此前不查询或写入"), true,
    "仅允许未来新证据触发重开的条件式冻结也必须释放当前运行槽位");
  assert.equal(isTerminalStopAction("blocked_no_authorized_alternative"), true,
    "结构化账本的“没有获授权替代路径”必须是终态，不能被重新包装成第 1000 轮指令");
  assert.equal(isTerminalStopAction("await_new_evidence"), true,
    "等待未来新证据的机器状态必须释放当前自动执行");
  assert.equal(isTerminalStopAction("停止旧的失败路径，然后改用浏览器验证"), false,
    "停止局部路径并切换方案不是任务终态，不能限制代理继续行动");
  const terminalWork = mkdtempSync(join(tmpdir(), "gm-supervisor-terminal-stop-"));
  try {
    const terminal = new Supervisor({ workdir: terminalWork, testCmd: "" });
    const terminalUi = [];
    terminal.on("ui", (event) => terminalUi.push(event));
    terminal.primeGoal("完成一项需要真实验收的任务");
    saveTaskLedger(terminalWork, {
      taskId: terminal.state.taskId,
      contractVersion: terminal.state.contractVersion,
      goal: terminal.state.goal,
      requirements: [{ id: "proof", description: "必须形成真实验收", evidence: "" }],
      facts: [],
      hypotheses: [],
      gaps: [{ id: "blocked", question: "当前路径不可继续", critical: true, status: "blocked", resolution: "" }],
      attempts: [{
        action: "安全收口",
        outcome: "blocked",
        blocker: "conflict",
        learned: "当前路径不能继续",
        nextAction: "停止本任务，不再执行任何读写或扩展",
        at: new Date().toISOString(),
      }],
      nextAction: "停止本任务，不再执行任何读写或扩展",
    });
    await terminal.start();
    assert.equal(terminalUi.some((event) => event.kind === "drive"), false,
      "恢复旧会话时不能把终止动作再次包装成继续推进命令");
    assert.equal(terminalUi.some((event) => event.kind === "objective" && event.status === "halted"), true,
      "恢复旧会话时应立即把终止动作收口为暂停终态");
    assert.deepEqual(terminal.currentStatus(), { phase: "halted", busy: false });
  } finally {
    rmSync(terminalWork, { recursive: true, force: true });
  }

  const queueTerminalWork = mkdtempSync(join(tmpdir(), "gm-supervisor-queue-skip-"));
  try {
    const queueScope = `queue-${"b".repeat(48)}`;
    const terminal = new Supervisor({ workdir: queueTerminalWork, testCmd: "", scopeId: queueScope });
    const terminalUi = [];
    terminal.on("ui", (event) => terminalUi.push(event));
    terminal.primeGoal("队列中无法继续的条目应自动跳过");
    saveTaskLedger(queueTerminalWork, {
      taskId: terminal.state.taskId,
      contractVersion: terminal.state.contractVersion,
      goal: terminal.state.goal,
      requirements: [{ id: "proof", description: "完成当前队列条目", evidence: "" }],
      facts: [],
      hypotheses: [],
      gaps: [{ id: "blocked", question: "没有合法替代路径", critical: true, status: "blocked", resolution: "" }],
      attempts: [],
      nextAction: "blocked_no_authorized_alternative",
    }, queueScope);
    await terminal.start();
    const halted = terminalUi.find((event) => event.kind === "objective" && event.status === "halted");
    assert.match(halted?.reason ?? "", /队列条目无法继续，已标记为未成功并跳过/);
    assert.equal(terminalUi.some((event) => event.kind === "drive"), false);
    assert.deepEqual(terminal.currentStatus(), { phase: "halted", busy: false },
      "跳过后监督必须成为不占槽终态，让队列继续下一条");
  } finally {
    rmSync(queueTerminalWork, { recursive: true, force: true });
  }

  supervisor.onAgentEvent({ type: "tool_execution_start", toolName: "bash" });
  supervisor.onAgentEvent({ type: "tool_execution_end", toolName: "bash" });
  assert.equal(ui.some((event) => event.kind === "supervisor" && event.sub === "tool" && event.text === "bash"), true,
    "Pi 的真实 tool_execution_start 必须成为可见活动事件");
  assert.equal(ui.some((event) => event.kind === "supervisor" && event.sub === "tool-result" && event.text === "bash"), true,
    "Pi 的真实 tool_execution_end 必须成为可见活动事件");

  const userGateWork = mkdtempSync(join(tmpdir(), "gm-supervisor-user-gate-"));
  try {
    const gated = new Supervisor({ workdir: userGateWork, testCmd: "" });
    const gatedUi = [];
    const gatedStatuses = [];
    gated.on("ui", (event) => gatedUi.push(event));
    gated.on("status", (status) => gatedStatuses.push(status));
    gated.primeGoal("完成后台核验并修正配置");
    gated.noteExecutorTurnSettled();
    const userRequest = "【必须用户参与｜私密访问】\n关联未完成要求：admin-fix｜核验并修正配置\n阻塞：登录页要求账户持有者完成短信验证\n只需要你做：请在登录页自行完成短信验证并回复已登录\n你完成后，执行端将继续：读取后台现状、修正配置并回读验证";
    gated.agent = { prompt: async () => { assert.equal(gated.noteUserParticipationRequest(userRequest), true); } };
    await gated.review("请你先登录后台，然后我再继续");
    assert.equal(gatedUi.some((event) => event.kind === "drive"), false,
      "专用用户参与请求不得降级成执行端指令");
    const haltedEvent = gatedUi.find((event) => event.kind === "objective" && event.status === "halted");
    assert.equal(haltedEvent?.reason, userRequest, "暂停时必须保留最小用户请求的完整原因");
    assert.deepEqual(gatedStatuses.at(-1), { phase: "halted", busy: false });
    assert.equal(gated.pendingUserParticipationRequest(), userRequest);

    const gatedResume = new Supervisor({ workdir: userGateWork, testCmd: "" });
    assert.equal(gatedResume.pendingUserParticipationRequest(), userRequest,
      "应用重启后仍必须恢复用户参与原因，不能变成无原因静默");
    gatedResume.onUserTask("我已在登录页完成验证");
    assert.equal(gatedResume.pendingUserParticipationRequest(), undefined,
      "用户完成最小动作后必须自动恢复原任务");
    assert.equal(gatedResume.active, true);
    assert.equal(gatedResume.halted, false);
  } finally {
    rmSync(userGateWork, { recursive: true, force: true });
  }

  const throwbackWork = mkdtempSync(join(tmpdir(), "gm-supervisor-user-throwback-"));
  try {
    const throwback = new Supervisor({ workdir: throwbackWork, testCmd: "" });
    const throwbackUi = [];
    throwback.on("ui", (event) => throwbackUi.push(event));
    throwback.primeGoal("自主核验并修正后台配置");
    throwback.noteExecutorTurnSettled();
    saveTaskLedger(throwbackWork, {
      taskId: throwback.state.taskId,
      contractVersion: throwback.state.contractVersion,
      goal: throwback.state.goal,
      requirements: [{ id: "autonomous-fix", description: "自主检查并修正后台配置", evidence: "" }],
      facts: [], hypotheses: [], gaps: [], attempts: [],
      // 模拟旧版已持久化的污染账本；新宿主不得盲信。
      nextAction: "等待用户登录后再继续",
    });
    let throwbackPrompts = 0;
    throwback.agent = { prompt: async () => { throwbackPrompts++; throwback.state.completed = true; } };
    await throwback.review("请你先登录后台并修改配置，我再继续");
    assert.equal(throwbackPrompts, 2, "执行端把步骤交给用户时，错误完成裁决必须被撤销并校正");
    assert.equal(throwback.state.completed, false);
    assert.equal(throwbackUi.some((event) => event.kind === "objective" && event.status === "reached"), false);
    const autonomousDrive = throwbackUi.find((event) => event.kind === "drive");
    assert.ok(autonomousDrive, "监督仍无合法决策时必须由宿主自主续跑");
    assert.match(autonomousDrive.text, /自主检查并修正后台配置/);
    assert.doesNotMatch(autonomousDrive.text, /等待用户登录/,
      "宿主兜底不得回灌旧账本中把问题抛给用户的 nextAction");
  } finally {
    rmSync(throwbackWork, { recursive: true, force: true });
  }

  const renderer = readFileSync(new URL("../renderer/app.js", import.meta.url), "utf8");
  const versionSource = renderer.match(/function acceptSupervisorSnapshotVersion\(version\) \{[\s\S]*?\n\}/)?.[0];
  const statusTextSource = renderer.match(/function supervisorStatusText\(status\) \{[\s\S]*?\n\}/)?.[0];
  const gatePresentationSource = renderer.match(/function gatePresentation\(state, status, activity, now = Date\.now\(\)\) \{[\s\S]*?\n\}/)?.[0];
	const objectivePresentationSource = renderer.match(/function objectivePresentation\(event\) \{[\s\S]*?\n\}/)?.[0];
  assert.ok(versionSource, "renderer 应拒绝乱序的旧 HTTP/SSE snapshot");
  assert.ok(statusTextSource, "renderer 应保留可独立验证的监督状态文案映射");
  assert.ok(gatePresentationSource, "renderer 应保留可用假时钟验证的 gate 展示模型");
	assert.ok(objectivePresentationSource, "renderer 应按真实原因区分用户参与与预算暂停");
  const statusText = vm.runInNewContext(`(${statusTextSource})`);
  const gatePresentation = vm.runInNewContext(`(() => { ${statusTextSource}\n${gatePresentationSource}\nreturn gatePresentation; })()`);
	const objectivePresentation = vm.runInNewContext(`(${objectivePresentationSource})`);
  const present = (...args) => JSON.parse(JSON.stringify(gatePresentation(...args)));
  const versionContext = { supervisorSnapshotVersion: -1 };
  vm.runInNewContext(versionSource, versionContext);
  assert.equal(versionContext.acceptSupervisorSnapshotVersion(2), true);
  assert.equal(versionContext.acceptSupervisorSnapshotVersion(1), false,
    "更新的 SSE 已应用后，较旧 HTTP snapshot 不得让 UI 回退");
  assert.equal(versionContext.supervisorSnapshotVersion, 2);
  assert.equal(statusText({ phase: "reviewing", busy: true }), "核对进行中 · 暂无新输出");
  assert.equal(statusText({ phase: "queued", busy: true }), "监督已接手 · 等待当前会话推进");
  assert.equal(statusText({ phase: "idle", busy: false }), "等待下一轮核对");
  assert.equal(statusText({ phase: "halted", busy: false }), "监督已暂停 · 查看具体原因");
  assert.equal(statusText(null), "尚未收到核对状态");
  assert.deepEqual(
    present({}, { phase: "reviewing", busy: true }, { kind: "checking", until: 4_500 }, 4_501),
    { className: "gate", text: "核对进行中 · 暂无新输出" },
    "真实输出脉冲过期后必须停止转圈，但后台 review 未结束时仍显示核对中",
  );
	assert.deepEqual(
	  JSON.parse(JSON.stringify(objectivePresentation({ status: "halted", reason: "【必须用户参与｜私密访问】\n只需要你做：在登录页完成验证" }))),
	  { life: "确实需要你参与", title: "确实需要你参与", message: "【必须用户参与｜私密访问】\n只需要你做：在登录页完成验证" },
	);
	const budgetPresentation = objectivePresentation({ status: "halted", reason: "已达到你配置的自动重做预算（2 轮），任务进度已保留" });
	assert.equal(budgetPresentation.life, "已按你的重做预算暂停");
	assert.doesNotMatch(`${budgetPresentation.life} ${budgetPresentation.title}`, /需要你参与|等你|卡住/,
	  "用户显式预算暂停不得伪装成任务需要人工解决");
  assert.deepEqual(
    present({}, { phase: "reviewing", busy: true }, { kind: "checking", until: 4_500 }, 4_500),
    { className: "gate", text: "核对进行中 · 暂无新输出" },
    "TTL 边界本身已经过期，不能多转一拍",
  );
  assert.deepEqual(
    present({}, { phase: "reviewing", busy: true }, { kind: "checking", until: 4_500 }, 4_499),
    { className: "gate active", text: "正在核对 · 有新输出" },
  );
  assert.deepEqual(
    present({ completed: true }, { phase: "reviewing", busy: true }, { kind: "checking", until: 4_500 }, 4_499),
    { className: "gate pass", text: "搞定" },
    "明确完成必须压过迟到的状态和活动脉冲",
  );
  assert.deepEqual(
    present({ lastTestPassed: true }, { phase: "reviewing", busy: true }, { kind: "checking", until: 4_500 }, 4_499),
    { className: "gate pass", text: "测过了 ✓" },
  );
  assert.deepEqual(
    present({}, { phase: "stopped", busy: false }, null, 4_501),
    { className: "gate", text: "监督已停止" },
  );
  assert.doesNotMatch(renderer, /核对已静默/, "输出 TTL 过期不能再冒充监督生命周期结论");
	assert.doesNotMatch(renderer, /卡住了，等你看看|监督已暂停 · 等你确认/,
	  "UI 不得再把所有暂停泛化成等用户处理");
	assert.match(renderer, /request_user_participation: "确认是否必须由你参与"/);
	assert.match(renderer, /case "objective":[\s\S]*?showSuggestion\(presentation\.title, presentation\.message\)/,
	  "暂停 UI 必须展示完整原因和最小用户动作");
  assert.match(renderer, /else if \(e\.sub === "turn"\) \{\s*noteGateActivity\("checking", fromHistory\)/,
    "监督明确开始一轮核对也应形成一次真实可见脉冲");
  assert.match(renderer, /!replayingTerminal && hasVisibleTerminalOutput\(output\)/,
    "重新附着时的旧终端回放不能冒充当前真实输出");
  assert.match(renderer, /e\.data instanceof ArrayBuffer[\s\S]*?handleTerminalReplayControl/,
    "回放控制只能走服务端保留的二进制帧，PTY 文本不能伪造 replay-start");
  assert.match(renderer, /case "done":[\s\S]*?phase: "stopped"[\s\S]*?clearGateActivity\(\)/,
    "done 必须清掉旧活动脉冲并落为 stopped");
  assert.match(renderer, /case "state": if \(!fromHistory \|\| mode === "history"\) renderState/,
    "历史回放只能更新只读历史视图，不能覆盖 active run 的当前 state 快照");
  assert.doesNotMatch(renderer, /let restoringSupervisorHistory =/,
    "历史抑制必须属于单个历史事件，不能用全局布尔吞掉另一会话的实时状态");
  assert.match(renderer, /event\.code === 4410[\s\S]*?resetSupervisorSnapshotView\(\)[\s\S]*?activeRunToken = nextRunToken/,
    "runtime 接管必须重置旧版本基线，接受新 runtime 从 0 开始的 snapshot");
  assert.match(renderer, /generation === supervisorHistoryRestoreGeneration[\s\S]*?activeRunToken === runToken/,
    "旧历史请求即使切回同一 runToken 也不能复活并覆盖新一轮恢复");
  assert.match(renderer, /async function resyncSupervisorAfterEventReconnect\(\)[\s\S]*?discoverActiveSessionRun\(expectedCwd, expectedSessionId\)[\s\S]*?owner\.runToken !== expectedRunToken[\s\S]*?kind: "supervisor-status"[\s\S]*?kind: "state"/,
    "SSE 重连必须从 active-run 补回断线期间遗漏的监督 status/state，并拒绝迟到的旧会话快照");
  assert.match(renderer, /function resyncVisibleProjectAfterEventReconnect\(\)[\s\S]*?if \(embeddedThread\) return;[\s\S]*?threadCwd\(\)[\s\S]*?loadHistory\(path\)[\s\S]*?loadQueues\(path\)/,
	"SSE 重连必须补拉当前可见项目的历史和队列，且并行 iframe 不能重复发起请求");
  assert.match(renderer, /function startSupervisorEventStream\(\)[\s\S]*?new EventSource\("\/events"\)[\s\S]*?source\.onopen = \(\) => \{[\s\S]*?resyncSupervisorAfterEventReconnect\(\)[\s\S]*?resyncVisibleProjectAfterEventReconnect\(\)/,
	"可见会话的 EventSource 自动重连成功时必须同时同步监督快照、历史和队列");

  const server = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  assert.match(server, /supervisorStatus: run\.supervisorStatus\(\)/,
    "重新进入后台会话时必须返回当前监督状态快照");
  assert.match(server, /supervisorState: run\.supervisorState\(\)/,
    "重入时必须用当前 state 覆盖历史里的旧完成结论");
  assert.match(server, /supervisorSnapshotVersion: run\.supervisorSnapshotVersion\(\)/,
    "HTTP snapshot 必须带单调版本，不能覆盖更新的 SSE 状态");
  assert.match(server, /supervisor\.on\("status", \(status: SupervisorStatus\)/,
    "服务端必须持续接收监督生命周期事件");
  assert.match(server, /if \(status\.phase === "failed"\) supervisorUnavailable = true;/,
    "监督初始化最终失败必须成为可收口的权威状态");
  assert.match(server, /if \(!supervisorUnavailable \|\| !executorTaskTurnSettled\) return;[\s\S]*?settleSessionFailure\("监督初始化失败/,
    "只能在执行轮结束后把监督不可用收口为阻塞，不能提前释放并发槽");
  assert.match(server, /exec\.pty\.writeReliable\(`\$\{command\.text\}\\r`\)/,
    "监督指令必须使用拒写可观测的可靠 PTY 通道");
  assert.match(server, /supervisor\.noteDirectiveDelivery\(command\.commandId, delivered\)/,
    "服务端必须把真实 PTY 写入结果回报给持久化命令状态机");
  assert.match(server, /const supervisorDirectiveBlockReason[\s\S]*?executorCompactionPending\(\)[\s\S]*?queueInputAwaitingClassification[\s\S]*?activeBashCommands\.size > 0[\s\S]*?exec\.hasTurnInFlight\(\)[\s\S]*?exec\.pendingEditorInput\(\)/,
    "监督派发必须集中识别压缩、输入分类、命令、执行轮和编辑态屏障");
  assert.match(server, /if \(exec\.pendingEditorInput\(\)\) \{[\s\S]*?exec\.clearControlOnlyEditorInput\(\)[\s\S]*?return "用户仍有未提交的编辑内容"/,
    "不可见的纯控制序列必须自动清除，真实编辑文字仍应阻止监督指令覆盖");
  assert.match(server, /const blockReason = supervisorDirectiveBlockReason\(\);[\s\S]*?scheduleSupervisorDirectiveRetry\(command\.commandId, blockReason\)/,
    "任何瞬时派发屏障都必须安排自动重试，不能一次 return 后永久 queued");
  assert.match(server, /if \(supervisorDirectiveRetryTimer\) return;[\s\S]*?setTimeout\(\(\) => \{[\s\S]*?drainPendingSupervisorDirective\(\);[\s\S]*?\}, 300\)/,
    "自动重试必须复用单个有界 timer，避免重复定时器和派发风暴");
  assert.match(server, /if \(delivered\)[\s\S]*?else \{[\s\S]*?scheduleSupervisorDirectiveRetry\(command\.commandId, "执行终端暂时不可写"\)/,
    "PTY 拒写也必须自行重试，不能只依赖可能不再发生的 writable 事件");
  assert.match(server, /command\.status === "queued" && outcome\.newerAssistantText[\s\S]*?supervisor\.supersedeQueuedDirective\(command\.commandId\)[\s\S]*?state: "reviewing"/,
    "硬重启后必须用较新的 transcript 最终答复取代从未投递的旧命令");
  assert.match(server, /waitingDirective\?\.status === "queued"[\s\S]*?supervisor\.supersedeQueuedDirective\(waitingDirective\.commandId\)[\s\S]*?waitingDirective = undefined[\s\S]*?supervisor\.noteExecutorTurnSettled\(\)/,
    "实时 turn-end 必须先废弃未投递旧命令，再把最新结果交给监督验收");
  assert.match(server, /isSupervisorDirective\(t\)[\s\S]*?supervisorDirectiveCommandId\(t\)[\s\S]*?supervisor\.acknowledgeDirective\(commandId\)/,
    "只有 SessionWatch 读到带 ID 的真实 user message 后才能 ACK 监督指令");
  assert.match(server, /supervisorDirectiveBlockReason[\s\S]*?shellClassificationTransferInProgress[\s\S]*?queueInputAwaitingClassification[\s\S]*?watch\.on\("bash-start"[\s\S]*?shellClassificationTransferInProgress = true[\s\S]*?consumePendingInputClassification\("shell"\)[\s\S]*?activeBashCommands\.set\([\s\S]*?finally[\s\S]*?shellClassificationTransferInProgress = false/,
    "bash-start 分类屏障必须在原子移交期间阻止监督投递，避免指令抢进 shell");
  assert.match(server, /reconcilePendingDirectiveFromTranscript[\s\S]*?return \{ state: "reviewing", assistantText: outcome\.assistantText \}[\s\S]*?function queueSupervisorReview/,
    "重启对账必须返回结果给统一串行调度器，不能旁路直接启动第二次 review");
  assert.match(server, /reconciledTurnEndKey = reviewTextKey\([\s\S]*?duplicateRecoveredTurn[\s\S]*?runPendingSupervisorReview\(\)/,
    "重启恢复的验收必须吞掉同一份迟到 turn-end，避免重复返工");
  assert.match(server, /directiveRecovery\.state === "waiting"[\s\S]*?!initialTurnInFlight[\s\S]*?supervisor\.recoverInterruptedExecution\(directiveRecovery\.commandId\)/,
    "硬重启发现已 ACK 但无 final stop 时必须主动发送核对后续跑指令，不能永久 waiting");
  assert.doesNotMatch(server, /e\.kind === "drive"[\s\S]{0,120}?exec\.pty\.write\(/,
    "drive 不能再忽略普通 PTY.write 的失败结果");
  assert.doesNotMatch(server, /currentSupervisorStatus\.phase\)\)\s*\{\s*publishSupervisorStatus\(\{ phase: "idle"/,
    "旧 review 的 finally 不得推导 idle 并覆盖新一轮 reviewing");
  assert.match(server, /type: "replay-start"/);
  assert.match(server, /type: "replay-end"/);
  assert.match(server, /Buffer\.from\(replayStart\), true/);
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log("✅ 监督状态：后台核对未结束不报静默，动画仍只认真实输出");
