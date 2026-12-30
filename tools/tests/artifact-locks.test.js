"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const {
  listArtifactLocks,
  lockArtifact,
  releaseArtifact
} = require("../lib/artifact-locks");
const {
  claimTask,
  finishTask,
  getHeldLease,
  heartbeatTask,
  releaseTask
} = require("../lib/task-leases");

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function addTask(root, taskId) {
  fs.mkdirSync(path.join(root, "tasks"), { recursive: true });
  fs.mkdirSync(path.join(root, "runs", taskId), { recursive: true });
  fs.writeFileSync(path.join(root, "tasks", taskId + ".md"), "# Task\n", "utf8");
  fs.writeFileSync(path.join(root, "runs", taskId, "manifest.json"), JSON.stringify({
    schemaVersion: 2, taskId, createdAt: "2026-12-30T00:00:00.000Z", updatedAt: "2026-12-30T00:00:00.000Z",
    status: "created", primaryTool: null, tools: ["codex"],
    taskBrief: `tasks/${taskId}.md`, runDir: `runs/${taskId}`,
    externalSideEffects: false, verification: [], outputPaths: [], stages: []
  }, null, 2), "utf8");
}

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-artifacts-"));
  addTask(root, "task-a");
  addTask(root, "task-b");
  return root;
}

function runConcurrentLock(root, taskId, leaseId, artifactPath) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [
      path.join(__dirname, "fixtures", "lock-artifact.js"), root, taskId, leaseId, artifactPath
    ], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("concurrent locks on one artifact grant exactly one writer", async () => {
  const root = workspace();
  const a = claimTask(root, "task-a", { tool: "codex", owner: "agent-a", leaseSeconds: 60 }).lease;
  const b = claimTask(root, "task-b", { tool: "codex", owner: "agent-b", leaseSeconds: 60 }).lease;
  const results = await Promise.all([
    runConcurrentLock(root, "task-a", a.leaseId, "deliverables/result.md"),
    runConcurrentLock(root, "task-b", b.leaseId, "deliverables/result.md")
  ]);
  assert.deepEqual(results.map((result) => result.code).sort(), [0, 3]);
  assert.match(results.find((result) => result.code === 3).stderr, /ARTIFACT_LOCKED/);
  const locks = listArtifactLocks(root, "deliverables/result.md");
  assert.equal(locks.length, 1);
  assert.equal(Object.hasOwn(locks[0], "leaseId"), false);
});

test("parent and child artifact paths conflict while unrelated paths coexist", () => {
  const root = workspace();
  const a = claimTask(root, "task-a", { tool: "codex", owner: "agent-a", leaseSeconds: 60 }).lease;
  const b = claimTask(root, "task-b", { tool: "codex", owner: "agent-b", leaseSeconds: 60 }).lease;
  lockArtifact(root, "deliverables", a);
  assert.throws(() => lockArtifact(root, "deliverables/result.md", b), (error) => error.code === "ARTIFACT_LOCKED");
  assert.equal(lockArtifact(root, "work/report.md", b).reused, false);
});

test("expired artifact ownership is reclaimed lazily", async () => {
  const root = workspace();
  const a = claimTask(root, "task-a", { tool: "codex", owner: "agent-a", leaseSeconds: 0.03 }).lease;
  const b = claimTask(root, "task-b", { tool: "codex", owner: "agent-b", leaseSeconds: 60 }).lease;
  lockArtifact(root, "deliverables/result.md", a);
  await wait(50);
  const locked = lockArtifact(root, "deliverables/result.md", b);
  assert.equal(locked.lock.taskId, "task-b");
  assert.equal(listArtifactLocks(root).length, 1);
});

test("task heartbeat renews artifact expiry", async () => {
  const root = workspace();
  const a = claimTask(root, "task-a", { tool: "codex", owner: "agent-a", leaseSeconds: 0.15 }).lease;
  const b = claimTask(root, "task-b", { tool: "codex", owner: "agent-b", leaseSeconds: 60 }).lease;
  lockArtifact(root, "deliverables/result.md", a);
  const before = listArtifactLocks(root)[0].expiresAt;
  await wait(60);
  heartbeatTask(root, "task-a", a.leaseId, 1);
  const after = listArtifactLocks(root)[0].expiresAt;
  assert.ok(Date.parse(after) > Date.parse(before));
  await wait(100);
  assert.throws(() => lockArtifact(root, "deliverables/result.md", b), (error) => error.code === "ARTIFACT_LOCKED");
});

test("task release and finish automatically remove related artifact locks", () => {
  const root = workspace();
  const a = claimTask(root, "task-a", { tool: "codex", owner: "agent-a", leaseSeconds: 60 }).lease;
  const heldA = getHeldLease(root, "task-a", a.leaseId);
  lockArtifact(root, "deliverables/result.md", heldA);
  releaseTask(root, "task-a", a.leaseId);
  assert.equal(listArtifactLocks(root).length, 0);

  const again = claimTask(root, "task-a", { tool: "codex", owner: "agent-a", leaseSeconds: 60 }).lease;
  lockArtifact(root, "deliverables/result.md", getHeldLease(root, "task-a", again.leaseId));
  finishTask(root, "task-a", again.leaseId, { status: "verified", evidence: "artifact validated" });
  assert.equal(listArtifactLocks(root).length, 0);
});

test("manual release requires the matching lease and paths cannot escape the workspace", () => {
  const root = workspace();
  const a = claimTask(root, "task-a", { tool: "codex", owner: "agent-a", leaseSeconds: 60 }).lease;
  const b = claimTask(root, "task-b", { tool: "codex", owner: "agent-b", leaseSeconds: 60 }).lease;
  lockArtifact(root, "deliverables/result.md", a);
  assert.throws(() => releaseArtifact(root, "deliverables/result.md", "task-b", b.leaseId), (error) => error.code === "ARTIFACT_LOCK_MISMATCH");
  assert.equal(releaseArtifact(root, "deliverables/result.md", "task-a", a.leaseId).released, true);
  for (const candidate of ["../outside.txt", ".lease/lease.json", "runs/.tool-runtime/audit.jsonl", "tasks/task-a.md"]) {
    assert.throws(() => lockArtifact(root, candidate, a), (error) => ["ARTIFACT_PATH_OUTSIDE_WORKSPACE", "ARTIFACT_PATH_RESERVED"].includes(error.code));
  }
});
