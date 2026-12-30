"use strict";

const fs = require("fs");
const path = require("path");
const { listArtifactLocks } = require("./artifact-locks");
const { listLeases, queueTasks } = require("./task-leases");

const GUARD_STALE_MILLISECONDS = 10000;

class SchedulerError extends Error {
  constructor(code, message, next = null, details = null) {
    super(message);
    this.name = "SchedulerError";
    this.code = code;
    this.next = next;
    this.details = details;
  }
}

const sleepSync = (milliseconds) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);

function loadRegistry(root) {
  const file = path.join(root, "agents", "capabilities.json");
  let registry;
  try { registry = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
  catch (error) { throw new SchedulerError("CAPABILITY_REGISTRY_INVALID", `Cannot read capability registry: ${error.message || error}`); }
  if (registry.schemaVersion !== 1 || !registry.tools || typeof registry.tools !== "object"
      || !Number.isInteger(registry.scheduler && registry.scheduler.maxActiveLeases)
      || registry.scheduler.maxActiveLeases < 1) {
    throw new SchedulerError("CAPABILITY_REGISTRY_INVALID", "Capability registry has invalid schema or scheduler limit");
  }
  for (const [name, tool] of Object.entries(registry.tools)) {
    if (!tool || typeof tool !== "object" || !tool.displayName || !Array.isArray(tool.roles)
        || !Array.isArray(tool.capabilities) || typeof tool.controlSurface !== "string"
        || typeof tool.startable !== "boolean" || typeof tool.resourceClass !== "string"
        || !Number.isInteger(tool.maxConcurrentTasks) || tool.maxConcurrentTasks < 1) {
      throw new SchedulerError("CAPABILITY_REGISTRY_INVALID", `Invalid capability entry for ${name}`);
    }
  }
  return registry;
}

function getCapabilities(root, tool = "") {
  const registry = loadRegistry(root);
  if (!tool) return registry;
  if (!registry.tools[tool]) throw new SchedulerError("TOOL_UNKNOWN", `Tool is not registered: ${tool}`);
  return { schemaVersion: registry.schemaVersion, scheduler: registry.scheduler, tool, capability: registry.tools[tool] };
}

function withSchedulerGuard(root, operation) {
  const guard = path.join(root, "runs", ".scheduler.guard");
  fs.mkdirSync(path.dirname(guard), { recursive: true });
  const deadline = Date.now() + 5000;
  while (true) {
    try {
      fs.mkdirSync(guard);
      break;
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
      let age = Number.POSITIVE_INFINITY;
      try { age = Date.now() - fs.statSync(guard).mtimeMs; } catch (_) {}
      if (age > GUARD_STALE_MILLISECONDS) {
        fs.rmSync(guard, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new SchedulerError("SCHEDULER_BUSY", "Timed out waiting for scheduler admission guard");
      sleepSync(25);
    }
  }
  try { return operation(); }
  finally { fs.rmSync(guard, { recursive: true, force: true }); }
}

function snapshot(root, capacity = null) {
  const registry = loadRegistry(root);
  const leases = listLeases(root);
  const activeLeases = leases.filter((lease) => lease.state === "active");
  const queued = queueTasks(root);
  const activeLocks = listArtifactLocks(root).filter((lock) => lock.state === "active");
  const perTool = {};
  for (const [name, tool] of Object.entries(registry.tools)) {
    const active = activeLeases.filter((lease) => lease.tool === name).length;
    perTool[name] = {
      active, max: tool.maxConcurrentTasks, remaining: Math.max(0, tool.maxConcurrentTasks - active),
      eligible: active < tool.maxConcurrentTasks,
      queued: queued.filter((task) => Array.isArray(task.tools) && task.tools.includes(name)
        && (!task.nextTool || task.nextTool === name)).length
    };
  }
  const max = registry.scheduler.maxActiveLeases;
  const active = activeLeases.length;
  return {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    global: { active, max, remaining: Math.max(0, max - active), saturated: active >= max },
    tools: perTool,
    queuedTasks: queued,
    activeLeases: activeLeases.map(({ leaseId: _capability, ...lease }) => lease),
    artifactLocks: activeLocks,
    capacity
  };
}

function assertClaimAllowed(root, tool) {
  const state = snapshot(root);
  if (!state.tools[tool]) throw new SchedulerError("TOOL_UNKNOWN", `Tool is not registered: ${tool}`);
  if (state.global.saturated) {
    throw new SchedulerError("SCHEDULER_LIMIT", `Global active lease limit reached (${state.global.active}/${state.global.max})`, "Wait for a task to finish/release or let an expired lease be reclaimed.", state.global);
  }
  if (!state.tools[tool].eligible) {
    throw new SchedulerError("TOOL_CAPACITY", `${tool} task capacity reached (${state.tools[tool].active}/${state.tools[tool].max})`, "Wait for this tool's active task to finish/release, or route the task to another eligible tool.", state.tools[tool]);
  }
  return state.tools[tool];
}

module.exports = { SchedulerError, assertClaimAllowed, getCapabilities, loadRegistry, snapshot, withSchedulerGuard };
