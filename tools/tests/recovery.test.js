"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { recover } = require("../lib/recovery");
const { listLeases, claimTask } = require("../lib/task-leases");
const { listArtifactLocks, lockArtifact } = require("../lib/artifact-locks");

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function workspace(taskId = "recovery-task") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-recovery-"));
  fs.mkdirSync(path.join(root, "tasks"), { recursive: true });
  fs.mkdirSync(path.join(root, "runs", taskId), { recursive: true });
  fs.mkdirSync(path.join(root, "runs", ".tool-runtime"), { recursive: true });
  fs.writeFileSync(path.join(root, "tasks", taskId + ".md"), "# Task\n", "utf8");
  fs.writeFileSync(path.join(root, "runs", taskId, "manifest.json"), JSON.stringify({
    schemaVersion: 2, taskId, createdAt: "2026-12-30T00:00:00.000Z", updatedAt: "2026-12-30T00:00:00.000Z",
    status: "created", primaryTool: null, tools: ["codex"],
    taskBrief: `tasks/${taskId}.md`, runDir: `runs/${taskId}`,
    externalSideEffects: false, verification: [], outputPaths: [], stages: []
  }, null, 2), "utf8");
  return root;
}

function manifest(root, taskId) {
  return JSON.parse(fs.readFileSync(path.join(root, "runs", taskId, "manifest.json"), "utf8"));
}

test("dry-run reports expired work and apply requeues it once", async () => {
  const root = workspace();
  const lease = claimTask(root, "recovery-task", { tool: "codex", owner: "dead-agent", leaseSeconds: 0.02 }).lease;
  lockArtifact(root, "deliverables/result.md", lease);
  await wait(40);
  const dry = recover(root);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.actionCount, 2);
  assert.deepEqual(new Set(dry.actions.map((action) => action.type)), new Set(["expired-task-lease", "expired-artifact-lock"]));
  assert.equal(listLeases(root)[0].state, "expired");
  assert.equal(manifest(root, "recovery-task").status, "running");

  const applied = recover(root, { apply: true });
  assert.equal(applied.appliedCount, 2);
  assert.equal(applied.failedCount, 0);
  assert.equal(manifest(root, "recovery-task").status, "created");
  assert.equal(manifest(root, "recovery-task").stages.at(-1).type, "lease-recovered");
  assert.equal(listLeases(root).length, 0);
  assert.equal(listArtifactLocks(root).length, 0);
  assert.equal(recover(root).actionCount, 0);
});

test("apply preserves active leases and active artifact locks", () => {
  const root = workspace();
  const lease = claimTask(root, "recovery-task", { tool: "codex", owner: "live-agent", leaseSeconds: 60 }).lease;
  lockArtifact(root, "deliverables/result.md", lease);
  const result = recover(root, { apply: true });
  assert.equal(result.actionCount, 0);
  assert.equal(manifest(root, "recovery-task").status, "running");
  assert.equal(listLeases(root)[0].state, "active");
  assert.equal(listArtifactLocks(root)[0].state, "active");
});

test("stale operation guards are removed while fresh guards survive", () => {
  const root = workspace();
  const old = new Date(Date.now() - 30000);
  const names = ["runs/.scheduler.guard", "runs/.artifact-locks/.guard", "runs/recovery-task/.lease.guard"];
  for (const name of names) {
    const target = path.join(root, name);
    fs.mkdirSync(target, { recursive: true });
    fs.utimesSync(target, old, old);
  }
  const fresh = path.join(root, "runs", "fresh.guard");
  fs.mkdirSync(fresh);
  const dry = recover(root);
  assert.equal(dry.actions.filter((action) => action.type === "stale-guard").length, 3);
  const result = recover(root, { apply: true });
  assert.equal(result.failedCount, 0);
  for (const name of names) assert.equal(fs.existsSync(path.join(root, name)), false);
  assert.equal(fs.existsSync(fresh), true);
});

test("dead or aged ensure locks and old atomic temp files are removed selectively", () => {
  const root = workspace();
  const runtime = path.join(root, "runs", ".tool-runtime");
  const old = new Date(Date.now() - 130000);
  const dead = path.join(runtime, "dead.ensure.lock");
  const live = path.join(runtime, "live.ensure.lock");
  fs.writeFileSync(dead, JSON.stringify({ pid: 2147483647, createdAt: new Date().toISOString() }), "utf8");
  fs.writeFileSync(live, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), "utf8");
  fs.utimesSync(dead, old, old);

  const orphan = path.join(runtime, "state.json.123.456.abcdef12.tmp");
  const freshTemp = path.join(runtime, "state.json.123.457.abcdef12.tmp");
  const unrelated = path.join(runtime, "user.tmp");
  fs.writeFileSync(orphan, "x", "utf8");
  fs.writeFileSync(freshTemp, "x", "utf8");
  fs.writeFileSync(unrelated, "x", "utf8");
  const veryOld = new Date(Date.now() - 2 * 3600000);
  fs.utimesSync(orphan, veryOld, veryOld);
  fs.utimesSync(unrelated, veryOld, veryOld);

  const dry = recover(root);
  assert.ok(dry.actions.some((action) => action.type === "stale-ensure-lock" && action.target.endsWith("dead.ensure.lock")));
  assert.equal(dry.actions.some((action) => action.target.endsWith("live.ensure.lock")), false);
  assert.ok(dry.actions.some((action) => action.type === "orphan-temp" && action.target.endsWith("abcdef12.tmp")));
  assert.equal(dry.actions.some((action) => action.target.endsWith("user.tmp")), false);

  recover(root, { apply: true });
  assert.equal(fs.existsSync(dead), false);
  assert.equal(fs.existsSync(live), true);
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.existsSync(freshTemp), true);
  assert.equal(fs.existsSync(unrelated), true);
});
