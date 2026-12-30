"use strict";

const fs = require("fs");
const path = require("path");
const { isPidAlive } = require("./secure-log");
const { listArtifactLocks, removeExpiredArtifactLocks } = require("./artifact-locks");
const { listLeases, recoverExpiredLease } = require("./task-leases");
const { withSchedulerGuard } = require("./capabilities");

const GUARD_STALE_MS = 10000;
const ENSURE_LOCK_STALE_MS = 120000;
const ORPHAN_TEMP_STALE_MS = 3600000;
const ATOMIC_TEMP = /\.\d+\.\d+\.[0-9a-f]{8}\.tmp$/i;

function ageMs(target, nowMs) {
  try { return nowMs - fs.statSync(target).mtimeMs; }
  catch (_) { return -1; }
}

function relative(root, target) {
  return path.relative(root, target).replace(/\\/g, "/");
}

function addStaleGuard(root, target, nowMs, actions) {
  if (!fs.existsSync(target)) return;
  const age = ageMs(target, nowMs);
  if (age <= GUARD_STALE_MS) return;
  actions.push({
    type: "stale-guard",
    target: relative(root, target),
    reason: `operation guard is ${Math.round(age / 1000)} seconds old`,
    handledByAdmissionGuard: target === path.join(root, "runs", ".scheduler.guard"),
    apply: () => fs.rmSync(target, { recursive: true, force: true })
  });
}

function addOrphanTemps(root, directory, nowMs, actions) {
  if (!fs.existsSync(directory)) return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !ATOMIC_TEMP.test(entry.name)) continue;
    const target = path.join(directory, entry.name);
    const age = ageMs(target, nowMs);
    if (age <= ORPHAN_TEMP_STALE_MS) continue;
    actions.push({
      type: "orphan-temp",
      target: relative(root, target),
      reason: `atomic temp file is ${Math.round(age / 60000)} minutes old`,
      apply: () => fs.rmSync(target, { force: true })
    });
  }
}

function buildPlan(root, options = {}) {
  const nowMs = options.nowMs == null ? Date.now() : Number(options.nowMs);
  const actions = [];
  const runsRoot = path.join(root, "runs");
  const leases = listLeases(root);
  const expiredLeases = leases.filter((lease) => lease.state === "expired");
  for (const lease of expiredLeases) {
    actions.push({
      type: "expired-task-lease",
      target: `runs/${lease.taskId}`,
      reason: `${lease.tool}/${lease.owner} expired at ${lease.expiresAt}`,
      apply: () => recoverExpiredLease(root, lease.taskId)
    });
  }

  const expiredLocks = listArtifactLocks(root).filter((lock) => lock.state === "expired");
  for (const lock of expiredLocks) {
    actions.push({
      type: "expired-artifact-lock",
      target: lock.artifactPath,
      reason: `${lock.taskId}/${lock.tool} expired at ${lock.expiresAt}`,
      apply: null
    });
  }

  addStaleGuard(root, path.join(runsRoot, ".scheduler.guard"), nowMs, actions);
  addStaleGuard(root, path.join(runsRoot, ".artifact-locks", ".guard"), nowMs, actions);

  const runtimeDir = path.join(runsRoot, ".tool-runtime");
  if (fs.existsSync(runtimeDir)) {
    addOrphanTemps(root, runtimeDir, nowMs, actions);
    for (const entry of fs.readdirSync(runtimeDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ensure.lock")) continue;
      const target = path.join(runtimeDir, entry.name);
      let pid = null;
      try { pid = JSON.parse(fs.readFileSync(target, "utf8")).pid; } catch (_) {}
      const age = ageMs(target, nowMs);
      const dead = pid != null && !isPidAlive(pid);
      const expired = age > ENSURE_LOCK_STALE_MS || age < 0;
      if (!dead && !expired) continue;
      actions.push({
        type: "stale-ensure-lock",
        target: relative(root, target),
        reason: dead ? `holder PID ${pid} is not alive` : `lock is ${Math.round(age / 1000)} seconds old`,
        apply: () => fs.rmSync(target, { force: true })
      });
    }
  }

  if (fs.existsSync(runsRoot)) {
    for (const entry of fs.readdirSync(runsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const runDir = path.join(runsRoot, entry.name);
      addStaleGuard(root, path.join(runDir, ".lease.guard"), nowMs, actions);
      addOrphanTemps(root, runDir, nowMs, actions);
      addOrphanTemps(root, path.join(runDir, ".lease"), nowMs, actions);
      addOrphanTemps(root, path.join(runDir, "handoffs"), nowMs, actions);
    }
  }

  const artifactRoot = path.join(runsRoot, ".artifact-locks");
  if (fs.existsSync(artifactRoot)) {
    for (const entry of fs.readdirSync(artifactRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.endsWith(".lock")) {
        addOrphanTemps(root, path.join(artifactRoot, entry.name), nowMs, actions);
      }
    }
  }

  return {
    nowMs,
    actions,
    active: {
      leases: leases.filter((lease) => lease.state === "active").length,
      artifactLocks: listArtifactLocks(root).filter((lock) => lock.state === "active").length
    }
  };
}

function publicAction(action) {
  return { type: action.type, target: action.target, reason: action.reason };
}

function recover(root, options = {}) {
  const plan = buildPlan(root, options);
  const publicPlan = plan.actions.map(publicAction);
  if (!options.apply) {
    return {
      schemaVersion: 1,
      dryRun: true,
      applied: false,
      active: plan.active,
      actionCount: publicPlan.length,
      actions: publicPlan
    };
  }

  return withSchedulerGuard(root, () => {
    const results = [];
    let artifactSweepDone = false;
    for (const action of plan.actions) {
      let applied = false;
      let error = null;
      try {
        if (action.type === "expired-artifact-lock") {
          if (!artifactSweepDone) {
            removeExpiredArtifactLocks(root);
            artifactSweepDone = true;
          }
          applied = true;
        } else if (action.handledByAdmissionGuard) {
          applied = true;
        } else {
          const result = action.apply();
          applied = result !== null;
        }
      } catch (caught) {
        error = String(caught && caught.message || caught);
      }
      results.push({ ...publicAction(action), applied, ...(error ? { error } : {}) });
    }
    return {
      schemaVersion: 1,
      dryRun: false,
      applied: true,
      activeBefore: plan.active,
      actionCount: results.length,
      appliedCount: results.filter((result) => result.applied).length,
      failedCount: results.filter((result) => result.error).length,
      actions: results
    };
  });
}

module.exports = { buildPlan, recover };
