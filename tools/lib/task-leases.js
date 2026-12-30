"use strict";

const fs = require("fs");
const path = require("path");
const { createHash, randomUUID } = require("crypto");
const { spawnSync } = require("child_process");
const { atomicWriteJson, redactText } = require("./secure-log");
const { ALLOWED_TOOLS } = require("./task-registry");
const { normalizeArtifactPath, releaseLocksForLease, renewLocksForLease } = require("./artifact-locks");

const TASK_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/;
const DEFAULT_LEASE_SECONDS = 900;
const GUARD_STALE_MILLISECONDS = 10000;

class TaskLeaseError extends Error {
  constructor(code, message, next = null, details = null) {
    super(message);
    this.name = "TaskLeaseError";
    this.code = code;
    this.next = next;
    this.details = details;
  }
}

function validateTaskId(taskId) {
  if (!TASK_ID.test(taskId || "")) throw new TaskLeaseError("TASK_ID_INVALID", `Invalid task id: ${taskId || ""}`);
}

function validateTool(tool) {
  if (!ALLOWED_TOOLS.has(tool)) {
    throw new TaskLeaseError("TOOL_INVALID", `Unsupported task tool: ${tool || ""}`);
  }
}

function validateOwner(owner) {
  if (typeof owner !== "string" || !owner.trim() || owner.length > 128 || /[\x00-\x1f\x7f]/.test(owner)) {
    throw new TaskLeaseError("OWNER_INVALID", "owner must be a non-empty printable string up to 128 characters");
  }
}

function validateLeaseSeconds(value) {
  const leaseSeconds = value == null ? DEFAULT_LEASE_SECONDS : Number(value);
  if (!Number.isFinite(leaseSeconds) || leaseSeconds <= 0 || leaseSeconds > 86400) {
    throw new TaskLeaseError("LEASE_DURATION_INVALID", "lease duration must be greater than 0 and at most 86400 seconds");
  }
  return leaseSeconds;
}

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function withLeaseGuard(paths, operation) {
  const guardDir = path.join(paths.runDir, ".lease.guard");
  const deadline = Date.now() + 5000;
  while (true) {
    try {
      fs.mkdirSync(guardDir);
      break;
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
      if (leaseAgeMilliseconds(guardDir) > GUARD_STALE_MILLISECONDS) {
        removeLeaseDirectory(guardDir);
        continue;
      }
      if (Date.now() >= deadline) {
        throw new TaskLeaseError("LEASE_OPERATION_BUSY", "Timed out waiting for another lease operation");
      }
      sleepSync(25);
    }
  }
  try {
    return operation();
  } finally {
    removeLeaseDirectory(guardDir);
  }
}

function taskPaths(root, taskId) {
  validateTaskId(taskId);
  const runDir = path.join(root, "runs", taskId);
  const manifestPath = path.join(runDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new TaskLeaseError("TASK_NOT_FOUND", `Task manifest not found: ${taskId}`);
  }
  return { runDir, manifestPath, leaseDir: path.join(runDir, ".lease"), leasePath: path.join(runDir, ".lease", "lease.json") };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function readManifest(paths) {
  const manifest = readJson(paths.manifestPath);
  if (manifest.schemaVersion !== 2) {
    throw new TaskLeaseError("TASK_SCHEMA_UNSUPPORTED", "Leases require a schemaVersion 2 task manifest");
  }
  return manifest;
}

function readLease(paths, { missingOk = false } = {}) {
  try {
    return readJson(paths.leasePath);
  } catch (error) {
    if (missingOk) return null;
    throw new TaskLeaseError("LEASE_NOT_FOUND", `No active lease for task ${path.basename(paths.runDir)}`, null, { cause: String(error.message || error) });
  }
}

function leaseExpired(lease, now = Date.now()) {
  return !lease || !lease.expiresAt || Date.parse(lease.expiresAt) <= now;
}

function leaseAgeMilliseconds(leaseDir) {
  try { return Date.now() - fs.statSync(leaseDir).mtimeMs; }
  catch (_) { return Number.POSITIVE_INFINITY; }
}

function removeLeaseDirectory(leaseDir) {
  fs.rmSync(leaseDir, { recursive: true, force: true });
}

function reclaimLeaseIfExpired(paths) {
  let lease = null;
  try { lease = readLease(paths); } catch (_) {}
  const initializing = !lease && fs.existsSync(paths.leaseDir) && leaseAgeMilliseconds(paths.leaseDir) < 5000;
  if (initializing || (lease && !leaseExpired(lease))) return null;
  const stale = path.join(paths.runDir, `.lease.stale.${Date.now()}.${randomUUID()}`);
  try {
    fs.renameSync(paths.leaseDir, stale);
  } catch (_) {
    return null;
  }
  removeLeaseDirectory(stale);
  return lease;
}

function appendStage(manifest, stage) {
  if (!Array.isArray(manifest.stages)) manifest.stages = [];
  manifest.stages.push(stage);
  manifest.updatedAt = stage.at;
}

function markRunning(manifest, lease) {
  manifest.status = "running";
  manifest.primaryTool = lease.tool;
  delete manifest.nextTool;
  manifest.attempts = Number(manifest.attempts || 0) + 1;
  manifest.leaseOwner = lease.owner;
  manifest.leaseExpiresAt = lease.expiresAt;
  appendStage(manifest, {
    type: "claimed", at: lease.claimedAt, tool: lease.tool, owner: lease.owner,
    leaseId: lease.leaseId, expiresAt: lease.expiresAt, attempt: manifest.attempts
  });
}

function claimTask(root, taskId, options = {}) {
  validateTool(options.tool);
  validateOwner(options.owner);
  const leaseSeconds = validateLeaseSeconds(options.leaseSeconds);
  const paths = taskPaths(root, taskId);
  return withLeaseGuard(paths, () => claimTaskLocked(paths, options, leaseSeconds));
}

function claimTaskLocked(paths, options, leaseSeconds) {
  const taskId = path.basename(paths.runDir);
  const manifest = readManifest(paths);
  if (!Array.isArray(manifest.tools) || !manifest.tools.includes(options.tool)) {
    throw new TaskLeaseError("TOOL_NOT_ALLOWED", `Tool ${options.tool} is not allowed for task ${taskId}`);
  }
  if (manifest.nextTool && manifest.nextTool !== options.tool) {
    throw new TaskLeaseError("TASK_ROUTED", `Task ${taskId} is routed to ${manifest.nextTool}`, "Claim it with the routed tool or inspect tasks handoffs for context.");
  }
  if (!["created", "running"].includes(manifest.status)) {
    throw new TaskLeaseError("TASK_NOT_CLAIMABLE", `Task ${taskId} is ${manifest.status}`);
  }

  let reclaimed = null;
  let acquired = false;
  for (let attempt = 0; attempt < 3 && !acquired; attempt++) {
    try {
      fs.mkdirSync(paths.leaseDir);
      acquired = true;
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
      reclaimed = reclaimLeaseIfExpired(paths) || reclaimed;
      if (!reclaimed) {
        const lease = (() => { try { return readLease(paths); } catch (_) { return null; } })();
        throw new TaskLeaseError("TASK_BUSY", `Task ${taskId} already has an active lease`, "Wait for the owner to release it or retry after the lease expires.", lease ? {
          owner: lease.owner, tool: lease.tool, claimedAt: lease.claimedAt, expiresAt: lease.expiresAt
        } : null);
      }
    }
  }
  if (!acquired) throw new TaskLeaseError("TASK_BUSY", `Task ${taskId} could not be claimed after reclaim`, "Retry claim.");

  const now = new Date();
  const lease = {
    schemaVersion: 1,
    leaseId: randomUUID(),
    taskId,
    tool: options.tool,
    owner: options.owner,
    claimedAt: now.toISOString(),
    heartbeatAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + leaseSeconds * 1000).toISOString(),
    attempt: Number(manifest.attempts || 0) + 1
  };
  try {
    atomicWriteJson(paths.leasePath, lease);
    if (reclaimed) {
      appendStage(manifest, {
        type: "lease-reclaimed", at: now.toISOString(), previousLeaseId: reclaimed.leaseId || null,
        previousOwner: reclaimed.owner || null, previousTool: reclaimed.tool || null,
        previousExpiresAt: reclaimed.expiresAt || null
      });
    }
    markRunning(manifest, lease);
    atomicWriteJson(paths.manifestPath, manifest);
  } catch (error) {
    if (acquired) removeLeaseDirectory(paths.leaseDir);
    throw error;
  }
  return { lease, task: manifest };
}

function matchingLease(root, taskId, leaseId) {
  const paths = taskPaths(root, taskId);
  const manifest = readManifest(paths);
  const lease = readLease(paths);
  if (!leaseId || lease.leaseId !== leaseId) {
    throw new TaskLeaseError("LEASE_MISMATCH", `Lease id does not own task ${taskId}`);
  }
  if (leaseExpired(lease)) {
    throw new TaskLeaseError("LEASE_EXPIRED", `Lease for task ${taskId} expired at ${lease.expiresAt}`, "The task must be claimed again before it can continue.");
  }
  if (manifest.status !== "running" || manifest.primaryTool !== lease.tool) {
    throw new TaskLeaseError("TASK_STATE_CONFLICT", `Manifest state conflicts with the lease for ${taskId}`);
  }
  return { paths, manifest, lease };
}

function heartbeatTask(root, taskId, leaseId, leaseSecondsValue) {
  const leaseSeconds = validateLeaseSeconds(leaseSecondsValue);
  const initialPaths = taskPaths(root, taskId);
  return withLeaseGuard(initialPaths, () => {
    const { paths, manifest, lease } = matchingLease(root, taskId, leaseId);
    const now = new Date();
    lease.heartbeatAt = now.toISOString();
    lease.expiresAt = new Date(now.getTime() + leaseSeconds * 1000).toISOString();
    atomicWriteJson(paths.leasePath, lease);
    renewLocksForLease(root, taskId, leaseId, lease.expiresAt);
    manifest.leaseExpiresAt = lease.expiresAt;
    manifest.updatedAt = now.toISOString();
    atomicWriteJson(paths.manifestPath, manifest);
    return { lease, task: manifest };
  });
}

function clearLeaseFields(manifest) {
  delete manifest.leaseOwner;
  delete manifest.leaseExpiresAt;
}

function releaseTask(root, taskId, leaseId) {
  const initialPaths = taskPaths(root, taskId);
  return withLeaseGuard(initialPaths, () => {
    const { paths, manifest, lease } = matchingLease(root, taskId, leaseId);
    const at = new Date().toISOString();
    manifest.status = "created";
    manifest.primaryTool = null;
    delete manifest.nextTool;
    clearLeaseFields(manifest);
    appendStage(manifest, { type: "released", at, tool: lease.tool, owner: lease.owner, leaseId: lease.leaseId });
    releaseLocksForLease(root, taskId, leaseId);
    atomicWriteJson(paths.manifestPath, manifest);
    removeLeaseDirectory(paths.leaseDir);
    return { task: manifest };
  });
}

function finishTask(root, taskId, leaseId, options = {}) {
  if (!["verified", "failed"].includes(options.status)) {
    throw new TaskLeaseError("FINISH_STATUS_INVALID", "finish status must be verified or failed");
  }
  const initialPaths = taskPaths(root, taskId);
  return withLeaseGuard(initialPaths, () => {
    const { paths, manifest, lease } = matchingLease(root, taskId, leaseId);
    const at = new Date().toISOString();
    if (options.status === "verified") {
      const machineVerification = Array.isArray(manifest.verification)
        ? manifest.verification.filter((entry) => entry && entry.method === "shell-command") : [];
      if (machineVerification.length && machineVerification[machineVerification.length - 1].result === "fail") {
        throw new TaskLeaseError("VERIFICATION_FAILED", "Task has a failed machine verification; fix it and rerun verification before finishing");
      }
      const evidence = String(options.evidence || "").trim();
      if (!evidence) throw new TaskLeaseError("EVIDENCE_REQUIRED", "verified completion requires --evidence");
      if (!Array.isArray(manifest.verification)) manifest.verification = [];
      manifest.verification.push({ method: "agent-tools tasks finish", result: "pass", evidence, tool: lease.tool, owner: lease.owner, recordedAt: at });
    } else {
      const reason = String(options.reason || "").trim();
      if (!reason) throw new TaskLeaseError("FAILURE_REASON_REQUIRED", "failed completion requires --reason");
      appendStage(manifest, { type: "failure", at, tool: lease.tool, owner: lease.owner, leaseId: lease.leaseId, reason });
    }
    manifest.status = options.status;
    delete manifest.nextTool;
    clearLeaseFields(manifest);
    appendStage(manifest, { type: "finished", at, status: options.status, tool: lease.tool, owner: lease.owner, leaseId: lease.leaseId });
    releaseLocksForLease(root, taskId, leaseId);
    atomicWriteJson(paths.manifestPath, manifest);
    removeLeaseDirectory(paths.leaseDir);
    return { task: manifest };
  });
}

function inspectRun(root, entry) {
  if (!entry.isDirectory() || entry.name.startsWith(".")) return null;
  const paths = { runDir: path.join(root, "runs", entry.name), manifestPath: path.join(root, "runs", entry.name, "manifest.json") };
  if (!fs.existsSync(paths.manifestPath)) return null;
  let manifest;
  try { manifest = readJson(paths.manifestPath); } catch (_) { return null; }
  if (manifest.schemaVersion !== 2) return null;
  let lease = null;
  try { lease = readJson(path.join(paths.runDir, ".lease", "lease.json")); } catch (_) {}
  return { manifest, lease, leaseState: !lease ? "none" : (leaseExpired(lease) ? "expired" : "active") };
}

function queueTasks(root, tool = "") {
  if (tool) validateTool(tool);
  const runsRoot = path.join(root, "runs");
  if (!fs.existsSync(runsRoot)) return [];
  const rows = [];
  for (const entry of fs.readdirSync(runsRoot, { withFileTypes: true })) {
    const inspected = inspectRun(root, entry);
    if (!inspected) continue;
    const { manifest, lease, leaseState } = inspected;
    if (tool && (!Array.isArray(manifest.tools) || !manifest.tools.includes(tool))) continue;
    if (tool && manifest.nextTool && manifest.nextTool !== tool) continue;
    if (manifest.status === "created" || (manifest.status === "running" && leaseState === "expired")) {
      rows.push({
        taskId: manifest.taskId, status: manifest.status,
        claimState: manifest.status === "created" ? "queued" : "expired-lease",
        tools: manifest.tools, primaryTool: manifest.primaryTool || null,
        nextTool: manifest.nextTool || null,
        leaseOwner: lease && lease.owner || null, expiresAt: lease && lease.expiresAt || null,
        createdAt: manifest.createdAt || ""
      });
    }
  }
  return rows.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.taskId.localeCompare(b.taskId));
}

function listLeases(root) {
  const runsRoot = path.join(root, "runs");
  if (!fs.existsSync(runsRoot)) return [];
  const rows = [];
  for (const entry of fs.readdirSync(runsRoot, { withFileTypes: true })) {
    const inspected = inspectRun(root, entry);
    if (!inspected || inspected.leaseState === "none") continue;
    const { leaseId: _capability, ...visibleLease } = inspected.lease;
    rows.push({ taskId: inspected.manifest.taskId, state: inspected.leaseState, ...visibleLease });
  }
  return rows.sort((a, b) => a.taskId.localeCompare(b.taskId));
}

function requiredText(value, code, label) {
  const text = String(value || "").trim();
  if (!text) throw new TaskLeaseError(code, `${label} is required`);
  return text;
}

function handoffTask(root, taskId, leaseId, options = {}) {
  validateTool(options.toTool);
  const summary = requiredText(options.summary, "HANDOFF_SUMMARY_REQUIRED", "handoff summary");
  const nextAction = requiredText(options.nextAction, "HANDOFF_NEXT_ACTION_REQUIRED", "handoff next action");
  const question = options.question ? String(options.question).trim() : null;
  const initialPaths = taskPaths(root, taskId);
  return withLeaseGuard(initialPaths, () => {
    const { paths, manifest, lease } = matchingLease(root, taskId, leaseId);
    if (options.toTool === lease.tool) {
      throw new TaskLeaseError("HANDOFF_SAME_TOOL", "Handoff target must differ from the current primary tool");
    }
    if (!Array.isArray(manifest.tools) || !manifest.tools.includes(options.toTool)) {
      throw new TaskLeaseError("HANDOFF_TARGET_NOT_ALLOWED", `Target tool ${options.toTool} is not allowed for task ${taskId}`);
    }
    let artifact = null;
    if (options.artifact) {
      try { artifact = normalizeArtifactPath(root, options.artifact).relative; }
      catch (error) { throw new TaskLeaseError("HANDOFF_ARTIFACT_INVALID", error.message); }
    }

    const at = new Date().toISOString();
    const handoffId = randomUUID();
    const handoffDirectory = path.join(paths.runDir, "handoffs");
    const packetFile = `${Date.now()}-${handoffId}.json`;
    const packetPath = path.join(handoffDirectory, packetFile);
    const packetRelative = `runs/${taskId}/handoffs/${packetFile}`;
    const packet = {
      schemaVersion: 1,
      handoffId,
      taskId,
      createdAt: at,
      from: { tool: lease.tool, owner: lease.owner, attempt: lease.attempt },
      toTool: options.toTool,
      summary,
      nextAction,
      question: question || null,
      artifact,
      verificationCount: Array.isArray(manifest.verification) ? manifest.verification.length : 0
    };
    fs.mkdirSync(handoffDirectory, { recursive: true });
    atomicWriteJson(packetPath, packet);
    try {
      if (!Array.isArray(manifest.handoffs)) manifest.handoffs = [];
      manifest.handoffs.push({ handoffId, packet: packetRelative, fromTool: lease.tool, toTool: options.toTool, createdAt: at });
      manifest.status = "created";
      manifest.primaryTool = null;
      manifest.nextTool = options.toTool;
      clearLeaseFields(manifest);
      appendStage(manifest, {
        type: "handoff", at, handoffId, fromTool: lease.tool, fromOwner: lease.owner,
        toTool: options.toTool, packet: packetRelative
      });
      releaseLocksForLease(root, taskId, leaseId);
      atomicWriteJson(paths.manifestPath, manifest);
      removeLeaseDirectory(paths.leaseDir);
      return { task: manifest, handoff: packet, packetPath: packetRelative };
    } catch (error) {
      fs.rmSync(packetPath, { force: true });
      throw error;
    }
  });
}

function listHandoffs(root, taskId) {
  const paths = taskPaths(root, taskId);
  const manifest = readManifest(paths);
  return (Array.isArray(manifest.handoffs) ? manifest.handoffs : []).map((entry) => {
    const packetPath = path.resolve(root, entry.packet || "");
    let packet = null;
    try { packet = readJson(packetPath); } catch (_) {}
    return { ...entry, available: Boolean(packet), packet };
  });
}

function sha256(value) {
  return createHash("sha256").update(value || "", "utf8").digest("hex");
}

function verificationCwd(root, requested) {
  const absoluteRoot = path.resolve(root);
  const cwd = path.resolve(absoluteRoot, requested || ".");
  const relativeCwd = path.relative(absoluteRoot, cwd);
  if (relativeCwd.startsWith("..") || path.isAbsolute(relativeCwd)) {
    throw new TaskLeaseError("VERIFICATION_CWD_INVALID", `Verification cwd must be inside the workspace: ${requested}`);
  }
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new TaskLeaseError("VERIFICATION_CWD_INVALID", `Verification cwd does not exist: ${cwd}`);
  }
  return { cwd, relative: relativeCwd ? relativeCwd.replace(/\\/g, "/") : "." };
}

function verifyTask(root, taskId, options = {}) {
  const command = String(options.command || "").trim();
  if (!command) throw new TaskLeaseError("VERIFICATION_COMMAND_REQUIRED", "Verification command is required");
  const timeoutSeconds = options.timeoutSeconds == null ? 300 : Number(options.timeoutSeconds);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600) {
    throw new TaskLeaseError("VERIFICATION_TIMEOUT_INVALID", "Verification timeout must be an integer from 1 to 3600 seconds");
  }
  const paths = taskPaths(root, taskId);
  readManifest(paths);
  const working = verificationCwd(root, options.cwd);
  const startedMs = Date.now();
  const startedAt = new Date(startedMs).toISOString();
  let execution;
  try {
    execution = spawnSync(command, {
      cwd: working.cwd, env: process.env, encoding: "utf8",
      timeout: timeoutSeconds * 1000, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
      shell: true
    });
  } catch (error) {
    execution = { status: null, signal: null, stdout: "", stderr: String(error.message || error), error };
  }
  const endedMs = Date.now();
  const endedAt = new Date(endedMs).toISOString();
  const stdoutRaw = String(execution.stdout || "");
  const stderrRaw = String(execution.stderr || "");
  const errorCode = execution.error && execution.error.code ? execution.error.code : null;
  const timedOut = errorCode === "ETIMEDOUT";
  const passed = !execution.error && execution.status === 0 && !execution.signal;
  const verificationId = randomUUID();
  const label = redactText(String(options.label || "shell verification").trim()).slice(0, 200);
  const outputLimit = 16000;
  const packet = {
    schemaVersion: 1,
    verificationId,
    taskId,
    label,
    command: redactText(command).slice(0, 4000),
    cwd: working.relative,
    startedAt,
    endedAt,
    durationMs: endedMs - startedMs,
    timeoutSeconds,
    exitCode: Number.isInteger(execution.status) ? execution.status : null,
    signal: execution.signal || null,
    timedOut,
    passed,
    errorCode,
    errorMessage: execution.error ? redactText(String(execution.error.message || execution.error)).slice(0, 1000) : null,
    output: {
      stdoutChars: stdoutRaw.length,
      stderrChars: stderrRaw.length,
      stdoutSha256: sha256(stdoutRaw),
      stderrSha256: sha256(stderrRaw),
      stdoutTail: redactText(stdoutRaw).slice(-outputLimit),
      stderrTail: redactText(stderrRaw).slice(-outputLimit),
      truncated: stdoutRaw.length > outputLimit || stderrRaw.length > outputLimit
    }
  };
  const verificationDirectory = path.join(paths.runDir, "verifications");
  const filename = `${startedMs}-${verificationId}.json`;
  const packetFile = path.join(verificationDirectory, filename);
  const packetRelative = `runs/${taskId}/verifications/${filename}`;
  fs.mkdirSync(verificationDirectory, { recursive: true });
  atomicWriteJson(packetFile, packet);
  try {
    withLeaseGuard(paths, () => {
      const manifest = readManifest(paths);
      if (!Array.isArray(manifest.verification)) manifest.verification = [];
      manifest.verification.push({
        method: "shell-command", result: passed ? "pass" : "fail",
        evidence: packetRelative, verificationId, label, exitCode: packet.exitCode,
        timedOut, recordedAt: endedAt, durationMs: packet.durationMs
      });
      const priorVerificationStage = [...(manifest.stages || [])].reverse().find((stage) => stage.type === "verification");
      const restoreVerified = passed && manifest.status === "failed" && priorVerificationStage && priorVerificationStage.invalidatedVerified;
      appendStage(manifest, {
        type: "verification", at: endedAt, verificationId, result: passed ? "pass" : "fail",
        exitCode: packet.exitCode, timedOut,
        invalidatedVerified: !passed && manifest.status === "verified"
      });
      if (!passed && manifest.status === "verified") {
        manifest.status = "failed";
      } else if (restoreVerified) manifest.status = "verified";
      atomicWriteJson(paths.manifestPath, manifest);
    });
  } catch (error) {
    fs.rmSync(packetFile, { force: true });
    throw error;
  }
  return {
    taskId, verificationId, label, passed, exitCode: packet.exitCode, signal: packet.signal,
    timedOut, durationMs: packet.durationMs, evidencePath: packetRelative
  };
}

function recoverExpiredLease(root, taskId) {
  const paths = taskPaths(root, taskId);
  return withLeaseGuard(paths, () => {
    if (!fs.existsSync(paths.leaseDir)) return null;
    let lease;
    try { lease = readLease(paths); }
    catch (_) { return null; }
    if (!leaseExpired(lease)) return null;
    const manifest = readManifest(paths);
    const at = new Date().toISOString();
    const requeued = manifest.status === "running";
    if (requeued) {
      manifest.status = "created";
      manifest.primaryTool = null;
      clearLeaseFields(manifest);
      appendStage(manifest, {
        type: "lease-recovered", at, tool: lease.tool, owner: lease.owner,
        expiredAt: lease.expiresAt, attempt: lease.attempt
      });
      releaseLocksForLease(root, taskId, lease.leaseId);
      atomicWriteJson(paths.manifestPath, manifest);
    } else {
      releaseLocksForLease(root, taskId, lease.leaseId);
    }
    removeLeaseDirectory(paths.leaseDir);
    return { taskId, requeued, tool: lease.tool, owner: lease.owner, expiredAt: lease.expiresAt };
  });
}

function getHeldLease(root, taskId, leaseId) {
  return matchingLease(root, taskId, leaseId).lease;
}

module.exports = {
  DEFAULT_LEASE_SECONDS,
  TaskLeaseError,
  claimTask,
  finishTask,
  getHeldLease,
  handoffTask,
  heartbeatTask,
  leaseExpired,
  listHandoffs,
  listLeases,
  queueTasks,
  recoverExpiredLease,
  releaseTask,
  verifyTask
};
