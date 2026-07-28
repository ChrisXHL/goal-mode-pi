import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_AUTOMATED_REDO_SAFETY_LIMIT,
  MAX_UNCHANGED_ACCEPTANCE_ROUNDS,
  Supervisor,
} from "../src/supervisor.ts";

function preparedSupervisor(maxRedos) {
  const work = mkdtempSync(join(tmpdir(), "gm-supervisor-redo-"));
  const supervisor = new Supervisor({ workdir: work, testCmd: "", maxRedos });
  const events = [];
  supervisor.on("ui", (event) => events.push(event));
  supervisor.onUserTask("持续修正直到真正达到验收标准", { deferCritique: true });
  supervisor.agent = {
    prompt: async () => { supervisor.directives.push("继续根据最新证据修正当前未达标点"); },
  };
  return { work, supervisor, events };
}

// 默认不再沿用“4 轮强制停止”：第 6 轮仍会继续派发。
{
  const { work, supervisor, events } = preparedSupervisor(0);
  for (let round = 0; round < 6; round++) await supervisor.review(`第 ${round + 1} 轮产出`);
  const drives = events.filter((event) => event.kind === "drive");
  assert.equal(drives.length, 6);
  assert.equal(drives.at(-1).round, 6);
  assert.equal(events.some((event) => event.kind === "objective" && event.status === "halted"), false);
  assert.equal(events.some((event) => event.kind === "log" && /4 轮|停手等你介入/.test(event.text)), false);
  rmSync(work, { recursive: true, force: true });
}

// 模型即使每轮都换一句 inject_directive，只要完成门没有变化，也不能形成无限循环。
{
  const { work, supervisor, events } = preparedSupervisor(0);
  const firstBatch = 6;
  for (let round = 0; round < firstBatch; round++) await supervisor.review(`表面变化 ${round + 1}`);
  assert.equal(events.filter((event) => event.kind === "drive").length, firstBatch,
    "正常的前几轮自主修正仍应允许继续");

  const resumed = new Supervisor({ workdir: work, testCmd: "", maxRedos: 0 });
  const resumedEvents = [];
  resumed.on("ui", (event) => resumedEvents.push(event));
  resumed.agent = {
    prompt: async () => { resumed.directives.push(`换一种措辞继续，但验收状态不变 ${Date.now()}`); },
  };
  for (let round = firstBatch; round < MAX_UNCHANGED_ACCEPTANCE_ROUNDS; round++) {
    await resumed.review(`重启后的表面变化 ${round + 1}`);
  }
  assert.equal(
    events.filter((event) => event.kind === "drive").length
      + resumedEvents.filter((event) => event.kind === "drive").length,
    MAX_UNCHANGED_ACCEPTANCE_ROUNDS - 1,
    "达到无进展阈值的这一轮必须在派发前熔断",
  );
  const halted = resumedEvents.find((event) => event.kind === "objective" && event.status === "halted");
  assert.match(halted?.reason ?? "", /无进展熔断/);
  assert.deepEqual(resumed.currentStatus(), { phase: "halted", busy: false });
  const saved = JSON.parse(readFileSync(join(work, ".goal-mode-pi", "state.json"), "utf8"));
  assert.equal(saved.supervisorRuntime.unchangedAcceptanceRounds, MAX_UNCHANGED_ACCEPTANCE_ROUNDS,
    "无进展计数必须跨应用重启持久化，不能通过重连绕过");
  rmSync(work, { recursive: true, force: true });
}

// 即使未来语义检测再次漏掉某种新写法，宿主绝对保险丝也不能被模型绕过。
{
  const work = mkdtempSync(join(tmpdir(), "gm-supervisor-absolute-fuse-"));
  const first = new Supervisor({ workdir: work, testCmd: "", maxRedos: 0 });
  first.onUserTask("验证单任务自动重做绝不会再次跑到数百或数千轮", { deferCritique: true });
  first.redoCount = MAX_AUTOMATED_REDO_SAFETY_LIMIT;
  first.saveSupervisorState();

  const resumed = new Supervisor({ workdir: work, testCmd: "", maxRedos: 0 });
  const events = [];
  resumed.on("ui", (event) => events.push(event));
  let prompts = 0;
  resumed.agent = { prompt: async () => { prompts++; resumed.directives.push("不得执行"); } };
  await resumed.start();
  assert.equal(prompts, 0, "达到绝对上限的持久化会话必须在启动模型前立即收口");
  assert.equal(events.some((event) => event.kind === "drive"), false);
  assert.match(events.find((event) => event.kind === "objective")?.reason ?? "", /不可绕过的防失控保险丝/);
  assert.deepEqual(resumed.currentStatus(), { phase: "halted", busy: false });
  rmSync(work, { recursive: true, force: true });
}

// 首条输入会同时落在 primaryGoal 与 requirements[0]；重做指令只能保留一份
// 完整主目标，同时仍完整携带后续新增要求和本轮增量命令。
{
  const work = mkdtempSync(join(tmpdir(), "gm-supervisor-redo-dedupe-"));
  const supervisor = new Supervisor({ workdir: work, testCmd: "" });
  const goal = "只处理 AEON，并完成字段核验、数据库写入和写后回读";
  const followup = "还要保证中文、英文和日文分别填写";
  const increment = "现在只补齐尚未验收的字段证据，不要重复已经完成的查询";
  supervisor.onUserTask(goal, { deferCritique: true });
  supervisor.onUserTask(followup, { deferCritique: true });
  supervisor.noteExecutorTurnSettled();
  supervisor.agent = {
    prompt: async () => { supervisor.directives.push(increment); },
  };
  await supervisor.review("执行端完成了第一阶段");
  const text = supervisor.pendingDirectiveCommand().text;
  assert.equal(text.split(goal).length - 1, 1, "完整主目标在重做指令中只能出现一次");
  assert.equal(text.split(followup).length - 1, 1, "真正新增的用户要求必须保留一次");
  assert.equal(text.split(increment).length - 1, 1, "本轮增量命令必须保留一次");
  assert.doesNotMatch(text, /^目标：/m, "锚点已有主目标时不应再额外拼一份目标");
  rmSync(work, { recursive: true, force: true });
}

// 用户明确设置预算时仍可暂停，并说明这是用户配置，不冒充任务本身的阻塞。
{
  const { work, supervisor, events } = preparedSupervisor(2);
  for (let round = 0; round < 3; round++) await supervisor.review(`预算测试 ${round + 1}`);
  assert.equal(events.filter((event) => event.kind === "drive").length, 2);
  const halted = events.find((event) => event.kind === "objective" && event.status === "halted");
  assert.match(halted.reason, /配置的自动重做预算/);
  rmSync(work, { recursive: true, force: true });
}

// 断线重建 Supervisor 不能洗掉 redoCount/halted，否则反复重连可无限绕过用户配置预算。
{
  const work = mkdtempSync(join(tmpdir(), "gm-supervisor-redo-resume-"));
  const first = new Supervisor({ workdir: work, testCmd: "", maxRedos: 2 });
  first.onUserTask("用真实证据验收这个持久化任务");
  first.pendingCritique = undefined;
  first.agent = {
    prompt: async () => { first.directives.push("继续修正未达标点"); },
  };
  await first.review("第一轮产出");
  await first.review("第二轮产出");
  const savedAfterTwo = JSON.parse(readFileSync(join(work, ".goal-mode-pi", "state.json"), "utf8"));
  assert.equal(savedAfterTwo.supervisorRuntime.redoCount, 2);
  assert.equal(savedAfterTwo.supervisorRuntime.halted, false);

  const resumed = new Supervisor({ workdir: work, testCmd: "", maxRedos: 2 });
  const resumedEvents = [];
  resumed.on("ui", (event) => resumedEvents.push(event));
  let resumedPrompts = 0;
  resumed.agent = {
    prompt: async () => {
      resumedPrompts++;
      resumed.directives.push("第三轮仍未达标");
    },
  };
  await resumed.review("断线前待验收产出");
  assert.equal(resumedPrompts, 1);
  assert.equal(resumedEvents.some((event) => event.kind === "drive"), false, "重连后不得多发第 3 轮重做");
  assert.equal(resumedEvents.some((event) => event.kind === "objective" && event.status === "halted"), true);

  const haltedAgain = new Supervisor({ workdir: work, testCmd: "", maxRedos: 2 });
  let promptsAfterSecondReconnect = 0;
  haltedAgain.agent = { prompt: async () => { promptsAfterSecondReconnect++; } };
  await haltedAgain.review("再次重连时的旧产出");
  assert.equal(promptsAfterSecondReconnect, 0, "已持久化的 halted 不能被 review() 自动激活");
  assert.equal(haltedAgain.active, false);

  haltedAgain.onUserTask("我提供了新证据，请再试一轮");
  assert.equal(haltedAgain.active, true, "用户真实新指令可明确重开预算");
  assert.equal(haltedAgain.redoCount, 0);
  assert.equal(haltedAgain.halted, false);
  rmSync(work, { recursive: true, force: true });
}

console.log("✅ 监督持续推进：显式预算的轮数与 halted 状态可跨断线恢复");

const renderer = readFileSync(join(import.meta.dirname, "..", "renderer", "app.js"), "utf8");
assert.match(renderer, /已自动重做\\s\*4\\s\*轮仍未达标，停手等你介入/, "恢复旧会话时不应再显示已废弃的固定 4 轮警告");
