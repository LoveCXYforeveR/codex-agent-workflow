"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { lockArtifact, listArtifactLocks } = require("../lib/artifact-locks");
const {
  claimTask,
  handoffTask,
  listHandoffs,
  queueTasks
} = require("../lib/task-leases");

function workspace(tools = ["codex", "trae"]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-handoff-"));
  const taskId = "handoff-test";
  fs.mkdirSync(path.join(root, "tasks"), { recursive: true });
  fs.mkdirSync(path.join(root, "runs", taskId), { recursive: true });
  fs.writeFileSync(path.join(root, "tasks", taskId + ".md"), "# Task\n", "utf8");
  fs.writeFileSync(path.join(root, "runs", taskId, "manifest.json"), JSON.stringify({
    schemaVersion: 2, taskId, createdAt: "2026-12-30T00:00:00.000Z", updatedAt: "2026-12-30T00:00:00.000Z",
    status: "created", primaryTool: null, tools,
    taskBrief: `tasks/${taskId}.md`, runDir: `runs/${taskId}`,
    externalSideEffects: false, verification: [], outputPaths: [], stages: []
  }, null, 2), "utf8");
  return { root, taskId };
}

test("handoff writes a packet, routes the task, and releases lease and artifacts", () => {
  const { root, taskId } = workspace();
  const lease = claimTask(root, taskId, { tool: "codex", owner: "agent-a", leaseSeconds: 60 }).lease;
  lockArtifact(root, "deliverables/result.md", lease);
  const result = handoffTask(root, taskId, lease.leaseId, {
    toTool: "trae", summary: "Implementation complete", nextAction: "Run tests and verify",
    question: "Are production paths expected?", artifact: "deliverables/result.md"
  });
  assert.equal(result.task.status, "created");
  assert.equal(result.task.primaryTool, null);
  assert.equal(result.task.nextTool, "trae");
  assert.equal(result.task.handoffs.length, 1);
  assert.equal(result.task.stages.at(-1).type, "handoff");
  assert.equal(result.handoff.from.tool, "codex");
  assert.equal(result.handoff.toTool, "trae");
  assert.equal(Object.hasOwn(result.handoff, "leaseId"), false);
  assert.equal(fs.existsSync(path.join(root, result.packetPath)), true);
  assert.equal(listArtifactLocks(root).length, 0);
  assert.equal(fs.existsSync(path.join(root, "runs", taskId, ".lease")), false);
});

test("nextTool routes the queue and rejects wrong-tool claims", () => {
  const { root, taskId } = workspace();
  const lease = claimTask(root, taskId, { tool: "codex", owner: "agent-a", leaseSeconds: 60 }).lease;
  handoffTask(root, taskId, lease.leaseId, { toTool: "trae", summary: "Ready", nextAction: "Implement" });
  assert.equal(queueTasks(root, "codex").length, 0);
  const queued = queueTasks(root, "trae");
  assert.equal(queued.length, 1);
  assert.equal(queued[0].nextTool, "trae");
  assert.throws(() => claimTask(root, taskId, { tool: "codex", owner: "agent-b", leaseSeconds: 60 }), (error) => error.code === "TASK_ROUTED");
  const routedLease = claimTask(root, taskId, { tool: "trae", owner: "agent-b", leaseSeconds: 60 }).lease;
  assert.equal(listHandoffs(root, taskId)[0].available, true);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "runs", taskId, "manifest.json"), "utf8"));
  assert.equal(manifest.nextTool, undefined);
  assert.equal(routedLease.tool, "trae");
});

test("handoff validates fields and allowed different target", () => {
  const { root, taskId } = workspace(["codex"]);
  const lease = claimTask(root, taskId, { tool: "codex", owner: "agent-a", leaseSeconds: 60 }).lease;
  assert.throws(() => handoffTask(root, taskId, lease.leaseId, { toTool: "trae", summary: "Ready", nextAction: "Go" }), (error) => error.code === "HANDOFF_TARGET_NOT_ALLOWED");
  assert.throws(() => handoffTask(root, taskId, lease.leaseId, { toTool: "codex", summary: "Ready", nextAction: "Go" }), (error) => error.code === "HANDOFF_SAME_TOOL");
  assert.throws(() => handoffTask(root, taskId, lease.leaseId, { toTool: "codex", nextAction: "Go" }), (error) => error.code === "HANDOFF_SUMMARY_REQUIRED");
  assert.throws(() => handoffTask(root, taskId, lease.leaseId, { toTool: "codex", summary: "Ready" }), (error) => error.code === "HANDOFF_NEXT_ACTION_REQUIRED");
});

test("handoff rejects artifact paths outside the workspace", () => {
  const { root, taskId } = workspace();
  const lease = claimTask(root, taskId, { tool: "codex", owner: "agent-a", leaseSeconds: 60 }).lease;
  assert.throws(() => handoffTask(root, taskId, lease.leaseId, {
    toTool: "trae", summary: "Ready", nextAction: "Go", artifact: "../outside.txt"
  }), (error) => error.code === "HANDOFF_ARTIFACT_INVALID");
});
