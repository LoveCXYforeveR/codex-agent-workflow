"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { claimTask, finishTask, verifyTask } = require("../lib/task-leases");

function workspace(taskId = "verify-task", status = "created") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-verify-"));
  fs.mkdirSync(path.join(root, "tasks"), { recursive: true });
  fs.mkdirSync(path.join(root, "runs", taskId), { recursive: true });
  fs.writeFileSync(path.join(root, "tasks", taskId + ".md"), "# Task\n", "utf8");
  fs.writeFileSync(path.join(root, "runs", taskId, "manifest.json"), JSON.stringify({
    schemaVersion: 2, taskId, createdAt: "2026-12-30T00:00:00.000Z", updatedAt: "2026-12-30T00:00:00.000Z",
    status, primaryTool: status === "running" ? "codex" : null, tools: ["codex"],
    taskBrief: `tasks/${taskId}.md`, runDir: `runs/${taskId}`,
    externalSideEffects: false, verification: [], outputPaths: [], stages: []
  }, null, 2), "utf8");
  return root;
}

function command(script, extra = "") {
  const quote = (value) => process.platform === "win32" ? `"${value}"` : `'${value.replace(/'/g, "'\\''")}'`;
  return `${quote(process.execPath)} ${quote(path.join(__dirname, "fixtures", script))}${extra ? " " + extra : ""}`;
}

function manifest(root, taskId) {
  return JSON.parse(fs.readFileSync(path.join(root, "runs", taskId, "manifest.json"), "utf8"));
}

test("passing verification stores redacted evidence and appends a passing manifest entry", () => {
  const root = workspace();
  const result = verifyTask(root, "verify-task", {
    command: command("verify-pass.js", "--token verify-command-secret-123456"),
    cwd: ".", timeoutSeconds: 10, label: "pass label password=labelsecret123456"
  });
  assert.equal(result.passed, true);
  assert.equal(result.exitCode, 0);
  const evidenceFile = path.join(root, result.evidencePath);
  const evidence = JSON.parse(fs.readFileSync(evidenceFile, "utf8"));
  const rendered = JSON.stringify(evidence);
  assert.equal(evidence.passed, true);
  assert.match(evidence.output.stdoutSha256, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(rendered, /verifyBearerSecret123456|verify-output-secret-123456|verify-command-secret-123456|labelsecret123456/);
  assert.match(rendered, /REDACTED_TOKEN/);
  const task = manifest(root, "verify-task");
  assert.equal(task.verification.length, 1);
  assert.equal(task.verification[0].result, "pass");
  assert.equal(task.verification[0].evidence, result.evidencePath);
  assert.equal(task.stages.at(-1).type, "verification");
});

test("failed verification blocks verified finish until a later verification passes", () => {
  const root = workspace();
  const lease = claimTask(root, "verify-task", { tool: "codex", owner: "agent-a", leaseSeconds: 60 }).lease;
  const failed = verifyTask(root, "verify-task", { command: command("verify-fail.js"), timeoutSeconds: 10 });
  assert.equal(failed.passed, false);
  assert.equal(failed.exitCode, 7);
  assert.equal(manifest(root, "verify-task").verification.at(-1).result, "fail");
  assert.throws(() => finishTask(root, "verify-task", lease.leaseId, {
    status: "verified", evidence: "manual assertion"
  }), (error) => error.code === "VERIFICATION_FAILED");
  const passed = verifyTask(root, "verify-task", { command: command("verify-pass.js"), timeoutSeconds: 10 });
  assert.equal(passed.passed, true);
  const finished = finishTask(root, "verify-task", lease.leaseId, { status: "verified", evidence: "manual assertion" });
  assert.equal(finished.task.status, "verified");
});

test("timed out verification is recorded as failed evidence", () => {
  const root = workspace("slow-task");
  const result = verifyTask(root, "slow-task", { command: command("verify-slow.js"), timeoutSeconds: 1 });
  assert.equal(result.passed, false);
  assert.equal(result.timedOut, true);
  assert.ok(result.durationMs >= 900);
  assert.equal(manifest(root, "slow-task").verification.at(-1).timedOut, true);
});

test("verification rejects cwd outside the workspace", () => {
  const root = workspace();
  assert.throws(() => verifyTask(root, "verify-task", { command: command("verify-pass.js"), cwd: ".." }), (error) => error.code === "VERIFICATION_CWD_INVALID");
});

test("a later failed verification invalidates verified status and a pass restores it", () => {
  const root = workspace();
  const lease = claimTask(root, "verify-task", { tool: "codex", owner: "agent-a", leaseSeconds: 60 }).lease;
  finishTask(root, "verify-task", lease.leaseId, { status: "verified", evidence: "initial check" });
  assert.equal(manifest(root, "verify-task").status, "verified");
  verifyTask(root, "verify-task", { command: command("verify-fail.js"), timeoutSeconds: 10 });
  assert.equal(manifest(root, "verify-task").status, "failed");
  verifyTask(root, "verify-task", { command: command("verify-pass.js"), timeoutSeconds: 10 });
  assert.equal(manifest(root, "verify-task").status, "verified");
});
