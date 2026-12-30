"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { auditTasks } = require("../lib/task-registry");

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-tasks-"));
  fs.mkdirSync(path.join(root, "tasks"), { recursive: true });
  fs.mkdirSync(path.join(root, "runs"), { recursive: true });
  return root;
}

function writeTask(root, id, manifest, brief = "# Task\n") {
  fs.mkdirSync(path.join(root, "runs", id), { recursive: true });
  fs.writeFileSync(path.join(root, "tasks", id + ".md"), brief, "utf8");
  fs.writeFileSync(path.join(root, "runs", id, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
}

test("accepts a complete v2 task", () => {
  const root = workspace();
  writeTask(root, "valid-task", {
    schemaVersion: 2,
    taskId: "valid-task",
    status: "verified",
    primaryTool: "trae",
    tools: ["trae"],
    taskBrief: "tasks/valid-task.md",
    runDir: "runs/valid-task",
    verification: [{ method: "node --test", result: "pass" }],
    outputPaths: ["deliverables/result.md"],
    externalSideEffects: false,
    stages: [{ name: "done", at: new Date().toISOString() }]
  });
  const report = auditTasks(root);
  assert.equal(report.ok, true);
  assert.equal(report.summary.errors, 0);
  assert.equal(report.tasks[0].ok, true);
});

test("keeps legacy manifests compatible with migration warnings", () => {
  const root = workspace();
  writeTask(root, "legacy-task", {
    taskId: "legacy-task",
    status: "verified_human_pending",
    tools: ["workbuddy"],
    taskBrief: path.join(root, "tasks", "legacy-task.md"),
    runDir: path.join(root, "runs", "legacy-task"),
    stages: []
  });
  const report = auditTasks(root);
  assert.equal(report.ok, true);
  assert.equal(report.tasks[0].legacy, true);
  assert.ok(report.tasks[0].warnings.some((item) => item.code === "status-not-canonical"));
  assert.ok(report.tasks[0].warnings.some((item) => item.code === "primary-tool-missing"));
});

test("treats missing evidence in a legacy verified task as a migration warning", () => {
  const root = workspace();
  writeTask(root, "legacy-verified", {
    taskId: "legacy-verified",
    status: "verified",
    primaryTool: "openclaw",
    tools: ["trae"],
    taskBrief: path.join(root, "tasks", "legacy-verified.md"),
    runDir: path.join(root, "runs", "legacy-verified"),
    stages: []
  });
  const report = auditTasks(root);
  assert.equal(report.ok, true);
  const codes = report.tasks[0].warnings.map((item) => item.code);
  assert.ok(codes.includes("verification-evidence-missing"));
  assert.ok(codes.includes("primary-tool-not-allowed"));
});

test("rejects a verified v2 task without evidence and with non-portable paths", () => {
  const root = workspace();
  writeTask(root, "invalid-task", {
    schemaVersion: 2,
    taskId: "wrong-id",
    status: "verified",
    primaryTool: "trae",
    tools: ["trae"],
    taskBrief: path.join(root, "tasks", "invalid-task.md"),
    runDir: path.join(root, "runs", "invalid-task"),
    verification: [],
    outputPaths: [],
    externalSideEffects: false,
    stages: []
  });
  const report = auditTasks(root, "invalid-task");
  assert.equal(report.ok, false);
  const codes = report.tasks[0].errors.map((item) => item.code);
  assert.ok(codes.includes("task-id-mismatch"));
  assert.ok(codes.includes("verification-evidence-missing"));
  assert.ok(codes.includes("task-brief-not-portable"));
});

test("rejects a verified v2 task whose evidence contains no passing entry", () => {
  const root = workspace();
  writeTask(root, "failed-evidence", {
    schemaVersion: 2,
    taskId: "failed-evidence",
    status: "verified",
    primaryTool: "codex",
    tools: ["codex"],
    taskBrief: "tasks/failed-evidence.md",
    runDir: "runs/failed-evidence",
    verification: [{ method: "shell-command", result: "fail" }],
    outputPaths: [],
    externalSideEffects: false,
    stages: []
  });
  const report = auditTasks(root, "failed-evidence");
  assert.equal(report.ok, false);
  assert.ok(report.tasks[0].errors.some((error) => error.code === "verification-pass-missing"));
});
