"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { collectMetrics, percentile, summarizeDurations } = require("../lib/metrics");
const { lockArtifact } = require("../lib/artifact-locks");
const { claimTask } = require("../lib/task-leases");

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-metrics-"));
  fs.mkdirSync(path.join(root, "tasks"), { recursive: true });
  fs.mkdirSync(path.join(root, "runs", ".tool-runtime"), { recursive: true });
  return root;
}

function addTask(root, manifest) {
  const taskId = manifest.taskId;
  fs.mkdirSync(path.join(root, "runs", taskId), { recursive: true });
  fs.writeFileSync(path.join(root, "tasks", taskId + ".md"), "# Task\n", "utf8");
  fs.writeFileSync(path.join(root, "runs", taskId, "manifest.json"), JSON.stringify({
    schemaVersion: 2, taskId, primaryTool: null, tools: ["codex"],
    taskBrief: `tasks/${taskId}.md`, runDir: `runs/${taskId}`,
    externalSideEffects: false, verification: [], outputPaths: [], stages: [], ...manifest
  }, null, 2), "utf8");
}

test("percentiles interpolate and ignore empty distributions", () => {
  assert.equal(percentile([], 0.95), null);
  assert.equal(percentile([10, 20, 30, 40], 0.5), 25);
  assert.equal(percentile([10, 20, 30, 40], 0.95), 38.5);
  assert.deepEqual(summarizeDurations([{ durationMs: 10 }, { durationMs: 30 }]), {
    p50: 20, p95: 29, p99: 29.8, min: 10, max: 30
  });
});

test("audit metrics apply the time window, include rotations, and tolerate corrupt lines", () => {
  const root = workspace();
  const now = Date.parse("2026-12-30T00:00:00.000Z");
  const auditFile = path.join(root, "runs", ".tool-runtime", "audit.jsonl");
  const line = (timestamp, command, ok, durationMs, errorCode = null) => JSON.stringify({
    timestamp, command, args: ["--secret", "do-not-expose"], ok, durationMs, errorCode
  });
  fs.writeFileSync(auditFile, [
    line(new Date(now - 10 * 60000).toISOString(), "doctor", true, 100),
    line(new Date(now - 20 * 60000).toISOString(), "tasks", false, 300, "SCHEDULER_LIMIT"),
    "not-json",
    line(new Date(now + 10 * 60000).toISOString(), "status", true, 50)
  ].join("\n"), "utf8");
  fs.writeFileSync(auditFile + ".1", [
    line(new Date(now - 2 * 3600000).toISOString(), "ensure", true, 500),
    line(new Date(now - 30 * 60000).toISOString(), "ensure", true, 200)
  ].join("\n"), "utf8");
  fs.writeFileSync(auditFile + ".2", line(new Date(now - 40 * 60000).toISOString(), "metrics", true, 400), "utf8");
  const result = collectMetrics(root, { auditFile, sinceHours: 1, nowMs: now });
  assert.equal(result.audit.source.files, 3);
  assert.equal(result.audit.source.invalidLines, 1);
  assert.equal(result.audit.source.futureEntries, 1);
  assert.equal(result.audit.source.olderThanWindow, 1);
  assert.deepEqual(result.audit.overall, {
    count: 4, success: 3, failure: 1, failureRate: 0.25,
    latencyMs: { p50: 250, p95: 385, p99: 397, min: 100, max: 400 }
  });
  assert.deepEqual(result.audit.errorCodes, [{ code: "SCHEDULER_LIMIT", count: 1 }]);
  assert.doesNotMatch(JSON.stringify(result), /do-not-expose|--secret/);
});

test("workflow metrics summarize statuses, attempts, handoffs, leases, locks, and lead time", () => {
  const root = workspace();
  addTask(root, {
    taskId: "verified-task", status: "verified", createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T03:00:00.000Z", attempts: 2, handoffs: [{ packet: "x" }],
    verification: [{ evidence: "pass" }], externalSideEffects: true
  });
  addTask(root, {
    taskId: "running-task", status: "created", createdAt: "2026-12-30T01:00:00.000Z",
    updatedAt: "2026-12-30T01:00:00.000Z", attempts: 1
  });
  const lease = claimTask(root, "running-task", { tool: "codex", owner: "agent-a", leaseSeconds: 60 }).lease;
  lockArtifact(root, "deliverables/output.md", lease);
  const result = collectMetrics(root, { sinceHours: 24, nowMs: Date.parse("2026-12-30T04:00:00.000Z") });
  assert.equal(result.workflow.tasks.manifests, 2);
  assert.equal(result.workflow.tasks.byStatus.verified, 1);
  assert.equal(result.workflow.tasks.byStatus.running, 1);
  assert.equal(result.workflow.tasks.attempts, 4);
  assert.equal(result.workflow.tasks.handoffs, 1);
  assert.equal(result.workflow.tasks.verificationEntries, 1);
  assert.equal(result.workflow.tasks.externalSideEffects, 1);
  assert.equal(result.workflow.tasks.leadTimeHours.count, 1);
  assert.equal(result.workflow.tasks.leadTimeHours.p50, 3);
  assert.equal(result.workflow.leases.active, 1);
  assert.equal(result.workflow.artifactLocks.active, 1);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(lease.leaseId));
});

test("workflow metrics tolerate unreadable manifests and default audit dates", () => {
  const root = workspace();
  fs.mkdirSync(path.join(root, "runs", "broken"), { recursive: true });
  fs.writeFileSync(path.join(root, "runs", "broken", "manifest.json"), "{broken", "utf8");
  const result = collectMetrics(root, { sinceHours: 24, nowMs: Date.parse("2026-12-31T00:00:00.000Z") });
  assert.equal(result.workflow.tasks.manifests, 1);
  assert.equal(result.workflow.tasks.unreadable, 1);
  assert.equal(result.audit.overall.count, 0);
});
