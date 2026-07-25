import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  prepareSessionWorkspace,
  sessionWorkspaceDir,
  sessionWorkspaceInstruction,
} from "../src/session-workspace.ts";

test("new sessions receive different project-local workspaces", () => {
  const project = mkdtempSync(join(tmpdir(), "goal-mode-workspaces-"));
  try {
    const first = prepareSessionWorkspace(project, "session-a");
    const second = prepareSessionWorkspace(project, "session-b");
    assert.equal(first, join(project, ".goal-mode-pi", "workspaces", "session-a"));
    assert.equal(second, join(project, ".goal-mode-pi", "workspaces", "session-b"));
    assert.notEqual(first, second);

    writeFileSync(join(first, "result.json"), "{\"session\":\"a\"}");
    writeFileSync(join(second, "result.json"), "{\"session\":\"b\"}");
    assert.equal(readFileSync(join(first, "result.json"), "utf8"), "{\"session\":\"a\"}");
    assert.equal(readFileSync(join(second, "result.json"), "utf8"), "{\"session\":\"b\"}");

    const manifest = JSON.parse(readFileSync(join(first, ".goal-mode-pi-workspace.json"), "utf8"));
    assert.equal(manifest.sessionId, "session-a");
    assert.equal(manifest.projectCwd, project);
    assert.equal(manifest.workspaceCwd, first);
    assert.match(readFileSync(join(first, "WORKSPACE.md"), "utf8"), new RegExp(project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("resume reuses a new workspace but keeps legacy sessions on their old cwd", () => {
  const project = mkdtempSync(join(tmpdir(), "goal-mode-workspace-resume-"));
  try {
    const workspace = prepareSessionWorkspace(project, "new-session");
    assert.equal(prepareSessionWorkspace(project, "new-session", { resumeExistingSession: true }), workspace);

    mkdirSync(join(project, ".goal-mode-pi", "sessions", "legacy-session"), { recursive: true });
    assert.equal(
      prepareSessionWorkspace(project, "legacy-session", { resumeExistingSession: true }),
      project,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("workspace identity is validated and its prompt preserves access to the project", () => {
  const project = mkdtempSync(join(tmpdir(), "goal-mode-workspace-safety-"));
  try {
    assert.throws(() => sessionWorkspaceDir(project, "../escape"), /非法会话 ID/);
    const workspace = prepareSessionWorkspace(project, "safe-session");
    const instruction = sessionWorkspaceInstruction(project, workspace);
    assert.match(instruction, new RegExp(workspace.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(instruction, new RegExp(project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(instruction, /避免与其他会话互相覆盖/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("runtime keeps transcript state in the project while executing inside the workspace", () => {
  const source = readFileSync(new URL("../src/pty-exec.ts", import.meta.url), "utf8");
  const thinkingExtension = readFileSync(new URL("../src/thinking-chain-extension.ts", import.meta.url), "utf8");
  assert.match(source, /const sessionDir = join\(opts\.cwd, "\.goal-mode-pi", "sessions", sessionId\)/);
  assert.match(source, /cwd: workspaceDir/);
  assert.match(source, /GOAL_MODE_PI_PROJECT_CWD = opts\.cwd/);
  assert.match(source, /GOAL_MODE_PI_SESSION_WORKSPACE = workspaceDir/);
  assert.match(thinkingExtension, /const projectCwd = process\.env\.GOAL_MODE_PI_PROJECT_CWD/);
  assert.match(thinkingExtension, /if \(!projectCwd && e\?\.cwd\) cwd = e\.cwd/);
});
