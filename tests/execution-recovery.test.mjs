import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnRecoveringPiPty } from "../src/pty-exec.ts";
import { MAX_AGENT_RETRIES } from "../src/retry-policy.ts";
import { RpcProcess } from "../src/rpc-process.ts";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class FakePty {
  events = new EventEmitter();
  writes = [];
  write(data) { this.writes.push(data); }
  resize() {}
  kill() { this.exit(0, 15); }
  onData(listener) { this.events.on("data", listener); return { dispose: () => this.events.off("data", listener) }; }
  onExit(listener) { this.events.on("exit", listener); return { dispose: () => this.events.off("exit", listener) }; }
  exit(exitCode, signal = 0) { this.events.emit("exit", { exitCode, signal }); }
}

// session id 同时是监督上下文、任务账本和面板历史的隔离键；两个新会话
// 即使紧挨着创建，也绝不能复用一个目录。
{
  const created = [];
  const create = () => spawnRecoveringPiPty({
    cwd: "/tmp/recovery-session-id-isolation-test",
    spawnFactory: (input) => {
      const pty = new FakePty();
      created.push(input.sessionId);
      return { pty, sessionDir: `/tmp/recovery-session-id-isolation-test/${input.sessionId}`, sessionId: input.sessionId };
    },
  });
  const first = create();
  const second = create();
  assert.notEqual(first.sessionId, second.sessionId, "并发新会话不能复用同一监督隔离目录");
  assert.equal(new Set(created).size, 2, "每个首次启动必须拿到独立 session id");
  first.pty.kill();
  second.pty.kill();
}

// 初始进程之外恰好允许 20 次恢复；每次都必须 --continue 同一个 session。
{
  const ptys = [];
  const options = [];
  let exhausted = 0;
  let finalExit;
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-test",
    maxRestarts: MAX_AGENT_RETRIES,
    restartBaseDelayMs: 1,
    restartMaxDelayMs: 1,
    resumeDelayMs: 0,
    spawnFactory: (input) => {
      options.push(input);
      const pty = new FakePty();
      ptys.push(pty);
      return { pty, sessionDir: "/tmp/recovery-test/session", sessionId: input.resumeSessionId || "stable-session" };
    },
    onRestartsExhausted: (attempts) => { exhausted = attempts; },
  });
  exec.pty.onExit((event) => { finalExit = event; });

  for (let processIndex = 0; processIndex < MAX_AGENT_RETRIES + 1; processIndex++) {
    ptys[processIndex].exit(9);
    await delay(6);
  }
  assert.equal(ptys.length, MAX_AGENT_RETRIES + 1, "首次执行 + 20 次恢复后不得再创建第 22 个进程");
  assert.equal(exhausted, MAX_AGENT_RETRIES);
  assert.equal(finalExit.exitCode, 9);
  assert.equal(options.slice(1).every((input) => input.resumeSessionId === "stable-session"), true, "进程恢复必须续接同一 session");
}

// spawn 本身失败也必须拒绝 pending/通知监听器，不能成为无人处理的 error 事件。
{
  const rpc = new RpcProcess({ cwd: "/tmp", piBin: `missing-pi-${Date.now()}` });
  const error = await new Promise((resolve) => rpc.onExit(resolve));
  assert.match(String(error), /ENOENT|spawn/i);
  let lateError;
  rpc.onExit((cause) => { lateError = cause; });
  await delay(0);
  assert.match(String(lateError), /ENOENT|spawn/i, "晚注册的生命周期监听器也必须收到最终错误");
  assert.throws(() => rpc.send({ type: "get_state" }), /ENOENT|spawn/i);
}

// 用户主动关闭不是故障，不得复活。
{
  const ptys = [];
  let lateExit;
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-cancel-test",
    restartBaseDelayMs: 1,
    restartMaxDelayMs: 1,
    spawnFactory: () => {
      const pty = new FakePty();
      ptys.push(pty);
      return { pty, sessionDir: "/tmp/recovery-cancel-test/session", sessionId: "cancel-session" };
    },
  });
  exec.pty.kill();
  exec.pty.onExit((event) => { lateExit = event; });
  await delay(6);
  assert.equal(ptys.length, 1, "主动 kill 不能触发进程恢复");
  assert.equal(lateExit?.exitCode, 0, "终态后注册的监听器也必须收到退出事件");
}

// 一轮已经完成后的空闲进程崩溃只恢复 TUI，不能再发“续跑旧任务”造成重复写入。
{
  const ptys = [];
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-in-flight-test",
    restartBaseDelayMs: 1,
    restartMaxDelayMs: 1,
    resumeDelayMs: 0,
    spawnFactory: () => {
      const pty = new FakePty();
      ptys.push(pty);
      return { pty, sessionDir: "/tmp/recovery-in-flight-test/session", sessionId: "in-flight-session" };
    },
  });
  exec.pty.write("do work\r");
  ptys[0].exit(9);
  await delay(6);
  assert.equal(ptys[1].writes.some((text) => text.includes("系统故障恢复")), true, "未完成 turn 必须从断点续跑");
  exec.markStable();
  ptys[1].exit(9);
  await delay(6);
  assert.deepEqual(ptys[2].writes, [], "已完成 turn 后崩溃不得重放旧任务");
  exec.pty.kill();
}

// WebSocket 断线换了新 wrapper 时，宿主转移的 in-flight 状态必须在同 session 中自动续跑。
{
  const ptys = [];
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-transferred-turn-test",
    initialTurnInFlight: true,
    resumeDelayMs: 0,
    spawnFactory: () => {
      const pty = new FakePty();
      ptys.push(pty);
      return { pty, sessionDir: "/tmp/recovery-transferred-turn-test/session", sessionId: "transferred-session" };
    },
  });
  await delay(2);
  assert.equal(ptys[0].writes.some((text) => text.includes("系统故障恢复")), true);
  exec.markStable();
  exec.pty.kill();
}

// 进程中断期的用户输入不得取代恢复指令：先单独提交恢复轮，再进入 Pi follow-up 队列。
{
  const ptys = [];
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-buffered-input-test",
    restartBaseDelayMs: 1,
    restartMaxDelayMs: 1,
    resumeDelayMs: 0,
    spawnFactory: (input) => {
      const pty = new FakePty();
      ptys.push(pty);
      return { pty, sessionDir: "/tmp/recovery-buffered-input-test/session", sessionId: input.resumeSessionId || input.sessionId || "buffered-session" };
    },
  });
  exec.pty.write("original task\r");
  ptys[0].exit(9);
  exec.pty.write("follow-up typed while down\r");
  await delay(6);
  assert.equal(ptys.length, 2);
  assert.equal(ptys[1].writes.length, 2, "每个新进程只能提交一次恢复指令，缓冲输入必须是独立的第二次写入");
  assert.match(ptys[1].writes[0], /系统故障恢复/);
  assert.equal(ptys[1].writes[1], "follow-up typed while down\r", "用户 Enter 只能提交 follow-up，不能篡改恢复轮");
  exec.pty.kill();
}

// 断线期 Esc 取消未完成 turn：不恢活恢复指令，也不补发 Esc 前的危险输入。
{
  const ptys = [];
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-buffered-cancel-test",
    restartBaseDelayMs: 1,
    restartMaxDelayMs: 1,
    resumeDelayMs: 0,
    spawnFactory: (input) => {
      const pty = new FakePty();
      ptys.push(pty);
      return { pty, sessionDir: "/tmp/recovery-buffered-cancel-test/session", sessionId: input.resumeSessionId || input.sessionId || "buffered-cancel-session" };
    },
  });
  exec.pty.write("original task\r");
  ptys[0].exit(9);
  exec.pty.write("must not submit\r");
  exec.pty.write("\x1b");
  await delay(6);
  assert.deepEqual(ptys[1].writes, [], "Esc 后新进程不得恢活旧 turn 或补发旧缓冲输入");
  assert.equal(exec.hasTurnInFlight(), false);
  exec.pty.kill();
}

// 首次 pty.spawn 同步失败也属于“首次 + 20 次”预算，且不改变同步返回 API。
{
  const options = [];
  const ptys = [];
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-initial-spawn-test",
    restartBaseDelayMs: 1,
    restartMaxDelayMs: 1,
    resumeDelayMs: 0,
    spawnFactory: (input) => {
      options.push(input);
      if (options.length < 3) throw new Error(`temporary spawn failure ${options.length}`);
      const pty = new FakePty();
      ptys.push(pty);
      return { pty, sessionDir: `/tmp/recovery-initial-spawn-test/${input.sessionId}`, sessionId: input.sessionId };
    },
  });
  assert.equal(typeof exec.sessionId, "string", "首次 spawn 失败时仍必须立即返回稳定 session id");
  await delay(10);
  assert.equal(options.length, 3);
  assert.equal(options.every((input) => input.sessionId === exec.sessionId && input.resumeSessionId === undefined), true, "从未启动成功时应继续创建同一预分配 session，不能假装 --continue");
  assert.equal(ptys.length, 1);
  exec.pty.kill();
}

// 显式缩小为 5 次时，首次启动与后续 5 次全部失败后必须收口，不得创建第 7 次。
{
  let spawnCalls = 0;
  let exhausted = 0;
  let finalExit;
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-initial-exhausted-test",
    maxRestarts: 5,
    restartBaseDelayMs: 1,
    restartMaxDelayMs: 1,
    spawnFactory: () => {
      spawnCalls++;
      throw new Error(`spawn unavailable ${spawnCalls}`);
    },
    onRestartsExhausted: (attempts) => { exhausted = attempts; },
  });
  exec.pty.onExit((event) => { finalExit = event; });
  await delay(16);
  assert.equal(spawnCalls, 6, "首次启动 + 5 次恢复后必须停止");
  assert.equal(exhausted, 5);
  assert.equal(finalExit?.exitCode, 1);
}

// 宿主通知回调是观察者；即使它们抛错也不能打断状态机或留下同 session 孤儿进程。
{
  const ptys = [];
  let finalExit;
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-notify-isolation-test",
    maxRestarts: 1,
    restartBaseDelayMs: 1,
    restartMaxDelayMs: 1,
    resumeDelayMs: 0,
    spawnFactory: () => {
      const pty = new FakePty();
      ptys.push(pty);
      return { pty, sessionDir: "/tmp/recovery-notify-isolation-test/session", sessionId: "notify-session" };
    },
    onRestartWait: () => { throw new Error("observer wait failed"); },
    onRestarted: () => { throw new Error("observer restarted failed"); },
    onRestartsExhausted: () => { throw new Error("observer exhausted failed"); },
  });
  exec.pty.onExit((event) => { finalExit = event; });
  ptys[0].exit(9);
  await delay(6);
  assert.equal(ptys.length, 2, "onRestarted 抛错后不得再创建孤儿进程");
  ptys[1].exit(9);
  await delay(1);
  assert.equal(ptys.length, 2);
  assert.equal(finalExit?.exitCode, 9, "onRestartsExhausted 抛错也必须送达最终退出");
}

// 尚在退避缓冲区、从未写进 PTY 的 Enter 不能冒充已经执行的 turn。
{
  const ptys = [];
  let calls = 0;
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-undelivered-input-test",
    restartBaseDelayMs: 1,
    restartMaxDelayMs: 1,
    resumeDelayMs: 15,
    spawnFactory: (input) => {
      calls++;
      if (calls === 1) throw new Error("initial unavailable");
      const pty = new FakePty();
      ptys.push(pty);
      return { pty, sessionDir: "/tmp/recovery-undelivered-input-test/session", sessionId: input.sessionId };
    },
  });
  exec.pty.write("original task\r");
  assert.equal(exec.hasTurnInFlight(), false, "只在内存缓冲的输入不算已提交");
  await delay(6);
  assert.equal(exec.hasTurnInFlight(), false, "进程已起但尚未补发时仍不算已提交");
  await delay(18);
  assert.deepEqual(ptys[0].writes, ["original task\r"]);
  assert.equal(exec.hasTurnInFlight(), true, "真正写入 PTY 后才进入在途状态");
  exec.pty.kill();
}

// 空 Enter / Pi 内置斜杠命令不是 agent turn；普通 prompt 和 /skill 请求仍要恢复。
{
  const ptys = [];
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-turn-classification-test",
    restartBaseDelayMs: 1,
    restartMaxDelayMs: 1,
    resumeDelayMs: 0,
    spawnFactory: () => {
      const pty = new FakePty();
      ptys.push(pty);
      return { pty, sessionDir: "/tmp/recovery-turn-classification-test/session", sessionId: "turn-classification-session" };
    },
  });
  exec.pty.write("\r");
  exec.pty.write("/settings\r");
  exec.pty.write("/model gpt-test\r");
  assert.equal(exec.hasTurnInFlight(), false, "空提交和内置 TUI 命令不能制造假的在途 turn");
  ptys[0].exit(9);
  await delay(6);
  assert.deepEqual(ptys[1].writes, [], "仅执行 TUI 命令后的空闲崩溃不得发恢复 prompt");
  exec.pty.write("/skill:review 请审查当前项目\r");
  assert.equal(exec.hasTurnInFlight(), true, "/skill 类真实请求必须保留崩溃恢复能力");
  exec.markStable();
  exec.pty.write("\x1b[200~line one\nline two\x1b[201~");
  assert.equal(exec.hasTurnInFlight(), false, "括号粘贴内的换行只是编辑内容");
  exec.pty.write("\r");
  assert.equal(exec.hasTurnInFlight(), true, "粘贴内容最终提交后应识别为真实 prompt");
  exec.pty.kill();
}

// 一代进程只接受一次 exit；迟到 data 和重复 exit 都不能广播或并行安排重启。
{
  const ptys = [];
  const seen = [];
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-stale-generation-test",
    restartBaseDelayMs: 1,
    restartMaxDelayMs: 1,
    resumeDelayMs: 0,
    spawnFactory: () => {
      const pty = new FakePty();
      ptys.push(pty);
      return { pty, sessionDir: "/tmp/recovery-stale-generation-test/session", sessionId: "stale-session" };
    },
  });
  exec.pty.onData((data) => seen.push(data));
  ptys[0].exit(9);
  ptys[0].events.emit("data", "late output");
  ptys[0].exit(9);
  await delay(6);
  assert.equal(ptys.length, 2, "重复 exit 只能安排一次恢复");
  assert.deepEqual(seen, [], "退出代际的迟到输出必须静默");
  exec.pty.kill();
}

// 用户在退避期间结束任务后，timer 不能再复活进程。
{
  const ptys = [];
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-kill-backoff-test",
    restartBaseDelayMs: 30,
    restartMaxDelayMs: 30,
    spawnFactory: () => {
      const pty = new FakePty();
      ptys.push(pty);
      return { pty, sessionDir: "/tmp/recovery-kill-backoff-test/session", sessionId: "kill-backoff-session" };
    },
  });
  ptys[0].exit(9);
  exec.pty.kill();
  await delay(40);
  assert.equal(ptys.length, 1, "退避期间主动结束不得复活进程");
}

// 只转移确定未送达 PTY 的输入；新 wrapper 上线后按原样补发一次。
{
  const ptys = [];
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-transferred-input-test",
    initialPendingInput: "typed during old restart\r",
    resumeDelayMs: 5,
    spawnFactory: () => {
      const pty = new FakePty();
      ptys.push(pty);
      return { pty, sessionDir: "/tmp/recovery-transferred-input-test/session", sessionId: "transferred-input-session" };
    },
  });
  assert.equal(exec.pendingInput(), "typed during old restart\r");
  await delay(8);
  assert.deepEqual(ptys[0].writes, ["typed during old restart\r"]);
  assert.equal(exec.pendingInput(), "");
  exec.pty.kill();
}

// 先温和终止并等待；若不退出则强制终止。宿主只有收到 true 才能启动同 session 新进程。
{
  class StubbornPty extends FakePty {
    signals = [];
    kill(signal) {
      this.signals.push(signal);
      if (signal === "SIGKILL") this.exit(137, 9);
    }
  }
  const pty = new StubbornPty();
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-stop-wait-test",
    spawnFactory: () => ({ pty, sessionDir: "/tmp/recovery-stop-wait-test/session", sessionId: "stop-wait-session" }),
  });
  assert.equal(await exec.stopAndWait(5), true);
  assert.deepEqual(pty.signals, ["SIGHUP", "SIGKILL"]);
}

// leader 退出不等于进程组退出；必须继续探测并清理存活的工具子进程。
// 全部信号都走注入点，测试绝不会向本机真实进程组发信号。
{
  const safeFakeGroupId = 424_242;
  const leader = new FakePty();
  leader.pid = safeFakeGroupId;
  let groupAlive = true;
  let probes = 0;
  const signals = [];
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-process-group-test",
    spawnFactory: () => ({ pty: leader, sessionDir: "/tmp/recovery-process-group-test/session", sessionId: "process-group-session" }),
    processGroupGraceMs: 1,
    processGroupForceWaitMs: 1,
    processGroupOps: {
      signal(groupId, signal) {
        assert.equal(groupId, safeFakeGroupId, "只能操作从当前 PTY 捕获的进程组");
        signals.push(signal);
        if (signal === "SIGHUP") leader.exit(0, 1); // leader 退出，但模拟工具子进程继续存活
        if (signal === "SIGKILL") groupAlive = false;
      },
      isAlive(groupId) {
        assert.equal(groupId, safeFakeGroupId);
        probes++;
        return groupAlive;
      },
    },
  });
  assert.equal(await exec.stopAndWait(5), true, "只有 leader 和整个进程组都退出才能放行");
  assert.deepEqual(signals, ["SIGHUP", "SIGKILL"]);
  assert.ok(probes >= 2, "leader 退出后仍必须持续探测进程组");
  assert.equal(groupAlive, false);
}

// 强制信号后仍无法确认进程组消失时，必须返回 false 阻止同 session 新进程。
{
  const safeFakeGroupId = 434_343;
  const leader = new FakePty();
  leader.pid = safeFakeGroupId;
  const signals = [];
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-live-process-group-test",
    spawnFactory: () => ({ pty: leader, sessionDir: "/tmp/recovery-live-process-group-test/session", sessionId: "live-process-group-session" }),
    processGroupGraceMs: 1,
    processGroupForceWaitMs: 1,
    processGroupOps: {
      signal(groupId, signal) {
        assert.equal(groupId, safeFakeGroupId);
        signals.push(signal);
        if (signal === "SIGHUP") leader.exit(0, 1);
        // 模拟不可终止/无法确认终止的子进程组：SIGKILL 后探测仍为存活。
      },
      isAlive(groupId) {
        assert.equal(groupId, safeFakeGroupId);
        return true;
      },
    },
  });
  assert.equal(await exec.stopAndWait(1), false, "进程组未确认消失时不得放行");
  assert.deepEqual(signals, ["SIGHUP", "SIGKILL"]);
}

// leader 已先异常退出、current 已清空时，退避期 stopAndWait 仍必须找到这一代登记的 pgid。
{
  const safeFakeGroupId = 444_444;
  const leader = new FakePty();
  leader.pid = safeFakeGroupId;
  let groupAlive = true;
  const signals = [];
  const ptys = [leader];
  let spawnCalls = 0;
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-exited-leader-stop-test",
    restartBaseDelayMs: 30,
    restartMaxDelayMs: 30,
    processGroupGraceMs: 50,
    processGroupForceWaitMs: 5,
    spawnFactory: () => {
      spawnCalls++;
      if (spawnCalls === 1) return { pty: leader, sessionDir: "/tmp/recovery-exited-leader-stop-test/session", sessionId: "exited-leader-stop-session" };
      const next = new FakePty();
      ptys.push(next);
      return { pty: next, sessionDir: "/tmp/recovery-exited-leader-stop-test/session", sessionId: "exited-leader-stop-session" };
    },
    processGroupOps: {
      signal(groupId, signal) {
        assert.equal(groupId, safeFakeGroupId);
        signals.push(signal);
        if (signal === "SIGKILL") groupAlive = false;
      },
      isAlive(groupId) {
        assert.equal(groupId, safeFakeGroupId);
        return groupAlive;
      },
    },
  });
  leader.exit(9);
  assert.equal(await exec.stopAndWait(1), true, "current 清空后仍必须终止已登记的旧进程组");
  await delay(35);
  assert.deepEqual(signals, ["SIGHUP", "SIGKILL"]);
  assert.equal(ptys.length, 1, "退避期 stop 后不得复活新 Pi");
  assert.equal(spawnCalls, 1);
}

// 异常 leader 退出后，只有 orphan child group 已确认消失才能 spawn 下一代 Pi。
{
  const safeFakeGroupId = 454_545;
  const leader = new FakePty();
  leader.pid = safeFakeGroupId;
  let groupAlive = true;
  let spawnObservedGroupAlive = null;
  const signals = [];
  const ptys = [];
  let calls = 0;
  const exec = spawnRecoveringPiPty({
    cwd: "/tmp/recovery-orphan-before-restart-test",
    restartBaseDelayMs: 1,
    restartMaxDelayMs: 1,
    resumeDelayMs: 0,
    processGroupGraceMs: 1,
    processGroupForceWaitMs: 1,
    spawnFactory: () => {
      calls++;
      if (calls === 1) {
        ptys.push(leader);
        return { pty: leader, sessionDir: "/tmp/recovery-orphan-before-restart-test/session", sessionId: "orphan-before-restart-session" };
      }
      spawnObservedGroupAlive = groupAlive;
      const next = new FakePty();
      ptys.push(next);
      return { pty: next, sessionDir: "/tmp/recovery-orphan-before-restart-test/session", sessionId: "orphan-before-restart-session" };
    },
    processGroupOps: {
      signal(groupId, signal) {
        assert.equal(groupId, safeFakeGroupId);
        signals.push(signal);
        if (signal === "SIGKILL") groupAlive = false;
      },
      isAlive(groupId) {
        assert.equal(groupId, safeFakeGroupId);
        return groupAlive;
      },
    },
  });
  leader.exit(9);
  await delay(15);
  assert.deepEqual(signals, ["SIGHUP", "SIGKILL"]);
  assert.equal(ptys.length, 2, "orphan 进程组清理后应恢复一个新 Pi");
  assert.equal(spawnObservedGroupAlive, false, "新 Pi spawn 时旧子进程组必须已消失");
  exec.pty.kill();
}

const root = join(import.meta.dirname, "..");
const renderer = readFileSync(join(root, "renderer/app.js"), "utf8");
assert.match(renderer, /MAX_PTY_RECONNECTS = 20/);
assert.match(renderer, /activeSessionId \|\| sessId/, "传输层重连必须续接后端实际创建的 session");
assert.match(renderer, /event\.code === 4408/, "进程恢复已耗尽时不能又启动一套 WebSocket 重连预算");
assert.match(renderer, /ws !== socket/, "迟到的旧 socket 事件不能创建竞争连接");
assert.match(renderer, /MAX_RUN_INFO_RETRIES = 20/);
assert.match(renderer, /async function resolveActiveRunSession[\s\S]*?retry <= MAX_RUN_INFO_RETRIES/, "run\/info 必须等待后端异步创建 session，不能把首次 404 当成永久缺失");
assert.match(renderer, /ws !== socket \|\| runToken !== activeRunToken/, "迟到的旧 socket 输出不能写入新终端");
assert.match(renderer, /if \(ws\) \{ try \{ ws\.onclose = null; ws\.close\(\); \}/, "快速切换会话前必须先关闭旧连接且禁止旧连接再重连");
assert.doesNotMatch(renderer, /reconnectTried/, "一次性重连开关不能冒充二十次预算");

const server = readFileSync(join(root, "src/server.ts"), "utf8");
const loop = readFileSync(join(root, "src/loop.ts"), "utf8");
assert.match(server, /spawnRecoveringPiPty/);
assert.match(server, /if \(previousRun\) pendingTerminations\.push\(previousRun\.stop\(\)\)/,
  "同一 runToken 只能保留一个执行进程，且接管前必须请求旧进程退出");
assert.match(server, /const stopped = \(await Promise\.all\(pendingTerminations\)\)\.every\(Boolean\)/,
  "新进程启动前必须等待旧进程和同 session 终止屏障全部完成");
assert.match(server, /if \(!stopped\)[\s\S]*?previous-process-still-running/,
  "无法确认旧进程退出时必须拒绝创建会并行双写的新进程");
assert.match(server, /ws\.close\(4408, "retry-exhausted"\)/);
assert.match(server, /maxRetries: 0/, "Pi 原生 20 次之后不得再叠加一套模型请求重试");
assert.ok(server.indexOf("await Promise.all(pendingTerminations)") < server.indexOf("exec = runtime.spawnRecoveringPiPty"),
  "旧 Pi 必须在新 Pi 启动前停止，不得重叠写同一 session");
assert.match(server, /initialTurnInFlight/, "WebSocket 换连接必须转移未完成 turn 状态");
assert.match(server, /initialPendingInput:\s*inheritedPendingInput/, "只在旧 PTY 中缓冲的输入必须跨 wrapper 转移");
assert.match(server, /const sessionTerminationBarriers = new Map/,
  "active run 已删除但进程仍在退出时，必须用 session 级屏障阻止第三条连接抢跑");
assert.match(server, /const executorStop = exec\.stopAndWait\(\)[\s\S]*?const supervisorStop = stopSupervisorAndWait\(\)/,
  "接管屏障必须同时等待执行进程组和旧监督会话退出");
assert.match(server, /stopSupervisorAndWait = \(\) => supervisor\.stopAndWait\(\)/,
	"旧监督的模型、压缩和工具调用必须在新监督启动前收口");
assert.match(server, /supervisor\.status === "fulfilled" && supervisor\.value === true/,
	"旧监督只有明确确认安全退出，接管屏障才能放行新监督");
assert.match(server, /const supervisorFullyStopped = waitSupervisorFullyStopped\(\)[\s\S]*?void eventual\.then/,
	"首次安全等待超时后仍须观察最终清理，成功时自动解除 session 封锁");
assert.match(server, /supervisor\.on\("ready"[\s\S]*?supervisorReady = true;[\s\S]*?runPendingSupervisorReview\(\)/,
	"任一当前任务监督会话真正发布后，都必须恢复待验收内容");
assert.match(server, /new PendingRunInputHandoff\(\)/,
  "首次尚无 sessionId 时，ready 前输入也必须按 runToken 跨连续断线交接");
assert.match(server, /pendingRunInputs\.append[\s\S]*?runtime = await loadLiveRuntime\(\)/,
  "冷启动首个 await 之前收到的终端输入必须先进入可交接槽");
assert.ok(server.indexOf('ws.on("message"') < server.indexOf("runtime = await loadLiveRuntime()"), "冷启动首个 await 前必须先接住 WebSocket 输入");
const claimAt = server.indexOf("runConnectionClaims.set(runToken, connectionClaim)");
const closeFlagAt = server.indexOf('ws.once("close"');
const runtimeAwaitAt = server.indexOf("runtime = await loadLiveRuntime()");
const spawnAt = server.indexOf("exec = runtime.spawnRecoveringPiPty");
assert.ok(claimAt >= 0 && closeFlagAt > claimAt && runtimeAwaitAt > closeFlagAt && spawnAt > runtimeAwaitAt,
  "runToken 必须在首个 await 前同步抢占，并在异步初始化前安装 close flag");
assert.match(server, /if \(socketClosed \|\| !ownsConnectionClaim\(\)\)[\s\S]*?superseded-before-spawn/, "await 返回后必须 CAS，旧 generation 不得 spawn");
assert.match(server, /superseded-after-spawn/, "spawn 后仍须二次 CAS，loser 必须杀掉自己的 Pi");
assert.match(server, /const broadcastRun[\s\S]*?if \(ownsConnectionClaim\(\)\) broadcast/, "旧 generation 的 SSE 必须静默");
assert.match(server, /pendingSupervisorReview/, "重连状态必须携带尚未完成的监督验收");
assert.match(server, /supervisorStartupAbort\.abort\(\)/, "断线或被接管必须取消监督初始化退避");
assert.match(renderer, /const ready = await resolveActiveRunSession[\s\S]*?if \(!ready\)[\s\S]*?socket\.close\(1013/, "应用层未 ready 必须占用重连预算，不能保持假在线");
assert.match(loop, /spawnRecoveringPiPty/);
assert.match(loop, /maxRetries: 0/);
assert.match(loop, /exec\.pty\.onExit/, "Loop 的执行进程退出后必须收口，不能永久 pending");

// 真实 Pi CLI 的设置覆盖在内存中生效，且 provider 内层不会把 20 次放大。
{
  const agentDir = mkdtempSync(join(tmpdir(), "goal-mode-preload-agent-"));
  const preload = pathToFileURL(join(root, "src/pi-retry-preload.mjs")).href;
const program = `import { AgentSession, SettingsManager } from "@earendil-works/pi-coding-agent";
const { createCompactionRetryStreamFn } = await import(process.env.TEST_PRELOAD);
const manager = SettingsManager.create(process.cwd(), process.env.TEST_AGENT_DIR);
manager.setProjectTrusted(false);
await manager.reload();
manager.setProjectTrusted(true);
await manager.reload();
const fakeSession = Object.create(AgentSession.prototype);
fakeSession.agent = { state: { model: undefined, messages: [{ role: "assistant" }] } };
fakeSession.settingsManager = manager;
fakeSession._retryAttempt = 19;
const agentRetryEvents = [];
fakeSession._emit = (event) => agentRetryEvents.push(event);
const cappedRetryPromise = fakeSession._prepareRetry({ errorMessage: "WebSocket error" });
await new Promise((resolve) => setTimeout(resolve, 0));
fakeSession.abortRetry();
const cappedRetryResult = await cappedRetryPromise;
const expandedErrors = ["WebSocket error", "ECONNRESET", "EAI_AGAIN", "ENOTFOUND", "ECONNABORTED", "ENETDOWN", "EHOSTDOWN", "TLS handshake failed", "socket closed", "connection reset by peer"];
let compactionCalls = 0;
const compactionStream = createCompactionRetryStreamFn(async () => ({ result: async () => {
  compactionCalls++;
  return { stopReason: "error", errorMessage: "ECONNRESET", content: [] };
} }), { transientBaseDelayMs: 1, transientMaxDelayMs: 1 });
await (await compactionStream({}, {}, {})).result();
let cancelledCalls = 0;
const controller = new AbortController();
const cancelledStream = createCompactionRetryStreamFn(async () => ({ result: async () => {
  cancelledCalls++;
  return { stopReason: "error", errorMessage: "socket closed", content: [] };
} }), { transientBaseDelayMs: 100, transientMaxDelayMs: 100 });
const cancelledPromise = (await cancelledStream({}, {}, { signal: controller.signal })).result();
setTimeout(() => controller.abort(), 5);
const cancelledResult = await cancelledPromise;
const source = {
  marker: "preload-stream",
  boundMethod() { return this === source; },
  async *[Symbol.asyncIterator]() { yield { type: "start" }; yield { type: "done" }; },
  result: async () => ({ stopReason: "stop", content: [] }),
};
const interfaceStream = await createCompactionRetryStreamFn(async () => source)({}, {}, {});
const interfaceEvents = [];
for await (const event of interfaceStream) interfaceEvents.push(event.type);
console.log(JSON.stringify({
  retry: manager.getRetrySettings(),
  provider: manager.getProviderRetrySettings(),
  agentRetryDelay: agentRetryEvents[0]?.delayMs,
  agentRetryEnd: agentRetryEvents.at(-1)?.type,
  cappedRetryResult,
  expanded: expandedErrors.map((errorMessage) => fakeSession._isRetryableError({ stopReason: "error", errorMessage })),
  auth: fakeSession._isRetryableError({ stopReason: "error", errorMessage: "401 unauthorized" }),
  cancelled: fakeSession._isRetryableError({ stopReason: "error", errorMessage: "request terminated after user cancelled" }),
  compactionCalls,
  cancelledCalls,
  cancelledStopReason: cancelledResult.stopReason,
  retryDelayExceeded: fakeSession._isRetryableError({ stopReason: "error", errorMessage: "provider retry delay exceeded" }),
  interfaceMarker: interfaceStream.marker,
  interfaceMethodBound: interfaceStream.boundMethod(),
  interfaceEvents,
  compactionPatched: AgentSession.prototype.compact.name === "goalModeCompactionRetry",
  autoCompactionPatched: AgentSession.prototype._runAutoCompaction.name === "goalModeCompactionRetry",
  agentBackoffPatched: AgentSession.prototype._prepareRetry.name === "goalModePrepareRetry",
}));`;
  const child = spawnSync(process.execPath, ["--import", preload, "--input-type=module", "-e", program], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, GOAL_MODE_PI_RETRY_POLICY_FORCE: "1", TEST_AGENT_DIR: agentDir, TEST_PRELOAD: preload },
  });
  try {
    assert.equal(child.status, 0, child.stderr);
    const settings = JSON.parse(child.stdout.trim());
    assert.deepEqual(settings.retry, { enabled: true, maxRetries: MAX_AGENT_RETRIES, baseDelayMs: 2_000 });
    assert.equal(settings.provider.maxRetries, 0);
    assert.ok(settings.agentRetryDelay >= 24_000 && settings.agentRetryDelay <= 30_000, "TUI 第 20 次网络退避必须在 30 秒内抖动，不能增长到数天");
    assert.equal(settings.agentRetryEnd, "auto_retry_end");
    assert.equal(settings.cappedRetryResult, false, "取消 TUI 退避必须立即停止续请求");
    assert.deepEqual(settings.expanded, Array(10).fill(true));
    assert.equal(settings.auth, false);
    assert.equal(settings.cancelled, false);
    assert.equal(settings.compactionCalls, MAX_AGENT_RETRIES + 1, "TUI 压缩请求不得超过首次 + 20 次");
    assert.equal(settings.cancelledCalls, 1, "TUI 压缩退避取消后不得再请求");
    assert.equal(settings.cancelledStopReason, "aborted");
    assert.equal(settings.retryDelayExceeded, true);
    assert.equal(settings.interfaceMarker, "preload-stream");
    assert.equal(settings.interfaceMethodBound, true);
    assert.deepEqual(settings.interfaceEvents, ["start", "done"]);
    assert.equal(settings.compactionPatched, true, "TUI 手动压缩入口必须安装独立重试");
    assert.equal(settings.autoCompactionPatched, true, "TUI 自动压缩入口必须安装独立重试");
    assert.equal(settings.agentBackoffPatched, true, "TUI 普通模型请求必须安装封顶退避");
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
}

// Queue RPC worker 只能在自己的进程内关闭 agent/provider 重试和自动压缩；不能写用户设置，
// 也不能让“一个持久化 Attempt”在 SDK 内部悄悄放大成多次请求。
{
  const agentDir = mkdtempSync(join(tmpdir(), "goal-mode-queue-preload-agent-"));
  const preload = pathToFileURL(join(root, "src/pi-retry-preload.mjs")).href;
  const program = `import { SettingsManager } from "@earendil-works/pi-coding-agent";
const manager = SettingsManager.create(process.cwd(), process.env.TEST_AGENT_DIR);
console.log(JSON.stringify({
  retry: manager.getRetrySettings(),
  provider: manager.getProviderRetrySettings(),
  compaction: manager.getCompactionSettings(),
}));`;
  const child = spawnSync(process.execPath, ["--import", preload, "--input-type=module", "-e", program], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, GOAL_MODE_QUEUE_WORKER: "1", TEST_AGENT_DIR: agentDir },
  });
  try {
    assert.equal(child.status, 0, child.stderr);
    const settings = JSON.parse(child.stdout.trim());
    assert.deepEqual(settings.retry, { enabled: false, maxRetries: 0, baseDelayMs: 2_000 });
    assert.equal(settings.provider.maxRetries, 0);
    assert.equal(settings.compaction.enabled, false);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
}

console.log("✅ 执行进程恢复：同 session 最多 20 次、主动取消不复活、WebSocket 续接通过");
