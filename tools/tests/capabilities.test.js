"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const {
  assertClaimAllowed,
  getCapabilities,
  loadRegistry,
  snapshot,
  withSchedulerGuard
} = require("../lib/capabilities");
const { ALLOWED_TOOLS } = require("../lib/task-registry");
const { claimTask } = require("../lib/task-leases");

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function addTask(root, taskId, tools) {
  fs.mkdirSync(path.join(root, "tasks"), { recursive: true });
  fs.mkdirSync(path.join(root, "runs", taskId), { recursive: true });
  fs.writeFileSync(path.join(root, "tasks", taskId + ".md"), "# Task\n", "utf8");
  fs.writeFileSync(path.join(root, "runs", taskId, "manifest.json"), JSON.stringify({
    schemaVersion: 2, taskId, createdAt: "2026-12-30T00:00:00.000Z", updatedAt: "2026-12-30T00:00:00.000Z",
    status: "created", primaryTool: null, tools,
    taskBrief: `tasks/${taskId}.md`, runDir: `runs/${taskId}`,
    externalSideEffects: false, verification: [], outputPaths: [], stages: []
  }, null, 2), "utf8");
}

function workspace(globalMax, codexMax = 2, traeMax = 1, taskTools = [["codex"], ["trae"]]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-capabilities-"));
  fs.mkdirSync(path.join(root, "agents"), { recursive: true });
  fs.writeFileSync(path.join(root, "agents", "capabilities.json"), JSON.stringify({
    schemaVersion: 1,
    scheduler: { maxActiveLeases: globalMax },
    tools: {
      codex: { displayName: "Codex", roles: ["local"], capabilities: ["scripts"], controlSurface: "local-cli", startable: false, resourceClass: "local", maxConcurrentTasks: codexMax },
      trae: { displayName: "TRAE", roles: ["code"], capabilities: ["code"], controlSurface: "http", startable: true, resourceClass: "gui", maxConcurrentTasks: traeMax }
    }
  }, null, 2), "utf8");
  taskTools.forEach((tools, index) => addTask(root, `task-${index}`, tools));
  return root;
}

test("actual capability registry is the task-validation source of truth", () => {
  const root = path.resolve(__dirname, "..", "..");
  const registry = loadRegistry(root);
  assert.deepEqual([...ALLOWED_TOOLS].sort(), Object.keys(registry.tools).sort());
  assert.ok(registry.tools.codex);
  assert.ok(registry.tools.trae);
  assert.equal(getCapabilities(root, "dsh").capability.displayName, "DeepSeek Harness");
});

test("snapshot reports global slots, per-tool slots, leases, locks, and queued tasks", () => {
  const root = workspace(3, 2, 1);
  claimTask(root, "task-0", { tool: "codex", owner: "agent-a", leaseSeconds: 60 });
  const state = snapshot(root);
  assert.equal(state.global.active, 1);
  assert.equal(state.global.remaining, 2);
  assert.equal(state.tools.codex.active, 1);
  assert.equal(state.tools.codex.remaining, 1);
  assert.equal(state.tools.trae.queued, 1);
  assert.equal(Object.hasOwn(state.activeLeases[0], "leaseId"), false);
});

test("per-tool capacity rejects a second active task for the same tool", () => {
  const root = workspace(3, 1, 1, [["codex"], ["codex"]]);
  claimTask(root, "task-0", { tool: "codex", owner: "agent-a", leaseSeconds: 60 });
  assert.throws(() => withSchedulerGuard(root, () => assertClaimAllowed(root, "codex")), (error) => error.code === "TOOL_CAPACITY");
});

test("global capacity rejects a claim before another tool can exceed the machine limit", () => {
  const root = workspace(2, 2, 2, [["codex"], ["trae"], ["codex"]]);
  claimTask(root, "task-0", { tool: "codex", owner: "agent-a", leaseSeconds: 60 });
  claimTask(root, "task-1", { tool: "trae", owner: "agent-b", leaseSeconds: 60 });
  assert.throws(() => withSchedulerGuard(root, () => assertClaimAllowed(root, "codex")), (error) => error.code === "SCHEDULER_LIMIT");
});

test("expired leases do not consume capacity", async () => {
  const root = workspace(1, 1, 1, [["codex"], ["codex"]]);
  claimTask(root, "task-0", { tool: "codex", owner: "agent-a", leaseSeconds: 0.02 });
  await wait(40);
  const state = snapshot(root);
  assert.equal(state.global.active, 0);
  assert.equal(state.tools.codex.remaining, 1);
  assert.doesNotThrow(() => assertClaimAllowed(root, "codex"));
});

function runScheduledClaim(root, taskId, tool, owner) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [
      path.join(__dirname, "fixtures", "scheduled-claim.js"), root, taskId, tool, owner
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("scheduler guard prevents concurrent processes from exceeding the global limit", async () => {
  const root = workspace(1, 2, 2, [["codex"], ["trae"]]);
  const results = await Promise.all([
    runScheduledClaim(root, "task-0", "codex", "agent-a"),
    runScheduledClaim(root, "task-1", "trae", "agent-b")
  ]);
  assert.deepEqual(results.map((result) => result.code).sort(), [0, 3]);
  assert.match(results.find((result) => result.code === 3).stderr, /SCHEDULER_LIMIT/);
  assert.equal(snapshot(root).global.active, 1);
});
