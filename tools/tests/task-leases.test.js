"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const {
  claimTask,
  finishTask,
  heartbeatTask,
  listLeases,
  queueTasks,
  releaseTask
} = require("../lib/task-leases");

function workspace(taskId = "lease-test", tools = ["codex"]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-lease-"));
  fs.mkdirSync(path.join(root, "tasks"), { recursive: true });
  fs.mkdirSync(path.join(root, "runs", taskId), { recursive: true });
  fs.writeFileSync(path.join(root, "tasks", taskId + ".md"), "# Task\n", "utf8");
  fs.writeFileSync(path.join(root, "runs", taskId, "manifest.json"), JSON.stringify({
    schemaVersion: 2, taskId, createdAt: "2026-12-30T00:00:00.000Z", updatedAt: "2026-12-30T00:00:00.000Z",
    status: "created", primaryTool: null, tools,
    taskBrief: `tasks/${taskId}.md`, runDir: `runs/${taskId}`,
    externalSideEffects: false, verification: [], outputPaths: [], stages: []
  }, null, 2), "utf8");
  return root;
}

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function runClaim(root, taskId, owner) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [
      path.join(__dirname, "fixtures", "claim-task.js"), root, taskId, owner
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("concurrent claims grant one lease and reject the competitor", async () => {
  const root = workspace();
  const results = await Promise.all([
    runClaim(root, "lease-test", "agent-a"),
    runClaim(root, "lease-test", "agent-b")
  ]);
  assert.deepEqual(results.map((result) => result.code).sort(), [0, 3]);
  const failed = results.find((result) => result.code === 3);
  assert.match(failed.stderr, /TASK_BUSY/);
  assert.equal(listLeases(root).length, 1);
  assert.equal(Object.hasOwn(listLeases(root)[0], "leaseId"), false);
});

test("expired leases are reclaimed and previous ownership is retained in history", async () => {
  const root = workspace();
  const first = claimTask(root, "lease-test", { tool: "codex", owner: "agent-a", leaseSeconds: 0.03 });
  await wait(50);
  const second = claimTask(root, "lease-test", { tool: "codex", owner: "agent-b", leaseSeconds: 60 });
  assert.notEqual(first.lease.leaseId, second.lease.leaseId);
  assert.equal(second.lease.attempt, 2);
  assert.ok(second.task.stages.some((stage) => stage.type === "lease-reclaimed" && stage.previousOwner === "agent-a"));
});

test("heartbeat extends an active lease but cannot revive an expired one", async () => {
  const root = workspace();
  const claimed = claimTask(root, "lease-test", { tool: "codex", owner: "agent-a", leaseSeconds: 0.12 });
  await wait(50);
  const renewed = heartbeatTask(root, "lease-test", claimed.lease.leaseId, 1);
  assert.ok(Date.parse(renewed.lease.expiresAt) > Date.parse(claimed.lease.expiresAt));
  await wait(60);
  assert.throws(() => claimTask(root, "lease-test", { tool: "codex", owner: "agent-b", leaseSeconds: 1 }), /active lease/);
  const short = workspace("expired-test", ["codex"]).replace(/lease-test/g, "expired-test");
  const expiring = claimTask(short, "expired-test", { tool: "codex", owner: "agent-c", leaseSeconds: 0.02 });
  await wait(40);
  assert.throws(() => heartbeatTask(short, "expired-test", expiring.lease.leaseId, 60), (error) => error.code === "LEASE_EXPIRED");
});

test("release returns the task to the queue and removes the lease", () => {
  const root = workspace();
  const claimed = claimTask(root, "lease-test", { tool: "codex", owner: "agent-a", leaseSeconds: 60 });
  const released = releaseTask(root, "lease-test", claimed.lease.leaseId);
  assert.equal(released.task.status, "created");
  assert.equal(released.task.primaryTool, null);
  assert.equal(listLeases(root).length, 0);
  assert.equal(queueTasks(root, "codex")[0].claimState, "queued");
});

test("verified completion requires evidence and records it", () => {
  const root = workspace();
  const claimed = claimTask(root, "lease-test", { tool: "codex", owner: "agent-a", leaseSeconds: 60 });
  assert.throws(() => finishTask(root, "lease-test", claimed.lease.leaseId, { status: "verified" }), (error) => error.code === "EVIDENCE_REQUIRED");
  const finished = finishTask(root, "lease-test", claimed.lease.leaseId, { status: "verified", evidence: "node --test passed" });
  assert.equal(finished.task.status, "verified");
  assert.equal(finished.task.verification.length, 1);
  assert.equal(finished.task.verification[0].evidence, "node --test passed");
  assert.equal(listLeases(root).length, 0);
});

test("failed completion records a reason and queue exposes expired work", async () => {
  const root = workspace();
  const claimed = claimTask(root, "lease-test", { tool: "codex", owner: "agent-a", leaseSeconds: 60 });
  assert.throws(() => finishTask(root, "lease-test", claimed.lease.leaseId, { status: "failed" }), (error) => error.code === "FAILURE_REASON_REQUIRED");
  const failed = finishTask(root, "lease-test", claimed.lease.leaseId, { status: "failed", reason: "tool crashed" });
  assert.equal(failed.task.status, "failed");
  assert.ok(failed.task.stages.some((stage) => stage.type === "failure" && stage.reason === "tool crashed"));

  const expiredRoot = workspace("expired-queue", ["codex"]);
  claimTask(expiredRoot, "expired-queue", { tool: "codex", owner: "agent-b", leaseSeconds: 0.02 });
  await wait(40);
  const queued = queueTasks(expiredRoot, "codex");
  assert.equal(queued.length, 1);
  assert.equal(queued[0].claimState, "expired-lease");
});
