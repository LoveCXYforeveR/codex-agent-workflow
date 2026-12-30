"use strict";

const fs = require("fs");
const path = require("path");
const { createHash, randomUUID } = require("crypto");
const { atomicWriteJson } = require("./secure-log");

const GUARD_STALE_MILLISECONDS = 10000;

class ArtifactLockError extends Error {
  constructor(code, message, next = null, details = null) {
    super(message);
    this.name = "ArtifactLockError";
    this.code = code;
    this.next = next;
    this.details = details;
  }
}

const sleepSync = (milliseconds) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);

function locksRoot(root) {
  return path.join(root, "runs", ".artifact-locks");
}

function normalizeArtifactPath(root, input) {
  if (typeof input !== "string" || !input.trim()) {
    throw new ArtifactLockError("ARTIFACT_PATH_INVALID", "artifact path must be non-empty");
  }
  const absoluteRoot = path.resolve(root);
  const absolute = path.resolve(absoluteRoot, input);
  const relativeNative = path.relative(absoluteRoot, absolute);
  if (!relativeNative || relativeNative.startsWith("..") || path.isAbsolute(relativeNative)) {
    throw new ArtifactLockError("ARTIFACT_PATH_OUTSIDE_WORKSPACE", `Artifact must be inside the workspace: ${input}`);
  }
  const relative = relativeNative.replace(/\\/g, "/");
  const lower = relative.toLowerCase();
  if (/(^|\/)(\.git|\.lease|\.lease\.guard|\.artifact-locks|\.tool-runtime|\..*stale)(\/|$)/i.test(lower)
      || lower === "tasks" || lower.startsWith("tasks/")) {
    throw new ArtifactLockError("ARTIFACT_PATH_RESERVED", `Artifact path is reserved for orchestration state: ${relative}`);
  }
  return { absolute, relative, key: process.platform === "win32" ? relative.toLowerCase() : relative };
}

function lockDirectory(root, artifact) {
  const hash = createHash("sha256").update(artifact.key).digest("hex").slice(0, 32);
  return path.join(locksRoot(root), hash + ".lock");
}

function removeDirectory(directory) {
  fs.rmSync(directory, { recursive: true, force: true });
}

function ageMilliseconds(target) {
  try { return Date.now() - fs.statSync(target).mtimeMs; }
  catch (_) { return Number.POSITIVE_INFINITY; }
}

function withGuard(root, operation) {
  const storage = locksRoot(root);
  const guard = path.join(storage, ".guard");
  fs.mkdirSync(storage, { recursive: true });
  const deadline = Date.now() + 5000;
  while (true) {
    try {
      fs.mkdirSync(guard);
      break;
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
      if (ageMilliseconds(guard) > GUARD_STALE_MILLISECONDS) {
        removeDirectory(guard);
        continue;
      }
      if (Date.now() >= deadline) throw new ArtifactLockError("ARTIFACT_LOCK_BUSY", "Timed out waiting for artifact lock guard");
      sleepSync(25);
    }
  }
  try { return operation(storage); }
  finally { removeDirectory(guard); }
}

function readLock(lockDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(lockDir, "lock.json"), "utf8").replace(/^\uFEFF/, ""));
  } catch (_) {
    return null;
  }
}

function expired(lock, now = Date.now()) {
  return !lock || !lock.expiresAt || Date.parse(lock.expiresAt) <= now;
}

function pathsOverlap(left, right) {
  const a = process.platform === "win32" ? left.toLowerCase() : left;
  const b = process.platform === "win32" ? right.toLowerCase() : right;
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

function publicLock(lock, state = "active") {
  return {
    state,
    artifactPath: lock.artifactPath,
    taskId: lock.taskId,
    tool: lock.tool,
    owner: lock.owner,
    lockedAt: lock.lockedAt,
    heartbeatAt: lock.heartbeatAt,
    expiresAt: lock.expiresAt
  };
}

function sweepExpired(storage) {
  if (!fs.existsSync(storage)) return;
  for (const entry of fs.readdirSync(storage, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith(".lock")) continue;
    const directory = path.join(storage, entry.name);
    const lock = readLock(directory);
    if ((lock && expired(lock)) || (!lock && ageMilliseconds(directory) > 5000)) removeDirectory(directory);
  }
}

function currentLocks(storage) {
  if (!fs.existsSync(storage)) return [];
  const rows = [];
  for (const entry of fs.readdirSync(storage, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith(".lock")) continue;
    const directory = path.join(storage, entry.name);
    const lock = readLock(directory);
    if (lock) rows.push({ directory, lock });
  }
  return rows;
}

function lockArtifact(root, artifactInput, lease) {
  if (!lease || !lease.taskId || !lease.tool || !lease.owner || !lease.leaseId || !lease.expiresAt) {
    throw new ArtifactLockError("LEASE_INVALID", "An active task lease is required to lock an artifact");
  }
  if (expired(lease)) throw new ArtifactLockError("LEASE_EXPIRED", "Task lease is expired");
  const artifact = normalizeArtifactPath(root, artifactInput);
  return withGuard(root, (storage) => {
    sweepExpired(storage);
    const existing = currentLocks(storage).find(({ lock }) => pathsOverlap(lock.artifactPath, artifact.relative));
    if (existing) {
      const sameOwner = existing.lock.taskId === lease.taskId && existing.lock.leaseId === lease.leaseId
        && existing.lock.tool === lease.tool && existing.lock.artifactPath === artifact.relative;
      if (sameOwner) return { reused: true, lock: publicLock(existing.lock) };
      throw new ArtifactLockError("ARTIFACT_LOCKED", `Artifact is already locked: ${existing.lock.artifactPath}`, "Wait for release/expiry or choose a different artifact path.", publicLock(existing.lock));
    }
    const directory = lockDirectory(root, artifact);
    const now = new Date();
    const record = {
      schemaVersion: 1,
      artifactPath: artifact.relative,
      taskId: lease.taskId,
      tool: lease.tool,
      owner: lease.owner,
      leaseId: lease.leaseId,
      lockedAt: now.toISOString(),
      heartbeatAt: now.toISOString(),
      expiresAt: lease.expiresAt
    };
    try {
      fs.mkdirSync(directory);
      atomicWriteJson(path.join(directory, "lock.json"), record);
    } catch (error) {
      if (fs.existsSync(directory)) removeDirectory(directory);
      throw error;
    }
    return { reused: false, lock: publicLock(record) };
  });
}

function releaseArtifact(root, artifactInput, taskId, leaseId) {
  const artifact = normalizeArtifactPath(root, artifactInput);
  return withGuard(root, (storage) => {
    const existing = currentLocks(storage).find(({ lock }) => lock.artifactPath === artifact.relative);
    if (!existing) throw new ArtifactLockError("ARTIFACT_LOCK_NOT_FOUND", `Artifact is not locked: ${artifact.relative}`);
    if (existing.lock.taskId !== taskId || existing.lock.leaseId !== leaseId) {
      throw new ArtifactLockError("ARTIFACT_LOCK_MISMATCH", "Task lease does not own this artifact lock");
    }
    removeDirectory(existing.directory);
    return { released: true, artifactPath: artifact.relative };
  });
}

function listArtifactLocks(root, filterInput = "") {
  const filter = filterInput ? normalizeArtifactPath(root, filterInput).relative : "";
  const storage = locksRoot(root);
  if (!fs.existsSync(storage)) return [];
  return currentLocks(storage)
    .filter(({ lock }) => !filter || pathsOverlap(lock.artifactPath, filter))
    .map(({ lock }) => publicLock(lock, expired(lock) ? "expired" : "active"))
    .sort((a, b) => a.artifactPath.localeCompare(b.artifactPath));
}

function renewLocksForLease(root, taskId, leaseId, expiresAt) {
  const storage = locksRoot(root);
  if (!fs.existsSync(storage)) return 0;
  return withGuard(root, () => {
    let renewed = 0;
    const now = new Date().toISOString();
    for (const { directory, lock } of currentLocks(storage)) {
      if (lock.taskId === taskId && lock.leaseId === leaseId) {
        lock.heartbeatAt = now;
        lock.expiresAt = expiresAt;
        atomicWriteJson(path.join(directory, "lock.json"), lock);
        renewed++;
      }
    }
    return renewed;
  });
}

function releaseLocksForLease(root, taskId, leaseId) {
  const storage = locksRoot(root);
  if (!fs.existsSync(storage)) return 0;
  return withGuard(root, () => {
    let released = 0;
    for (const { directory, lock } of currentLocks(storage)) {
      if (lock.taskId === taskId && lock.leaseId === leaseId) {
        removeDirectory(directory);
        released++;
      }
    }
    return released;
  });
}

function removeExpiredArtifactLocks(root) {
  const storage = locksRoot(root);
  if (!fs.existsSync(storage)) return [];
  return withGuard(root, () => {
    const removed = [];
    for (const { directory, lock } of currentLocks(storage)) {
      if (expired(lock)) {
        removeDirectory(directory);
        removed.push(publicLock(lock, "expired"));
      }
    }
    return removed.sort((a, b) => a.artifactPath.localeCompare(b.artifactPath));
  });
}

module.exports = {
  ArtifactLockError,
  listArtifactLocks,
  lockArtifact,
  normalizeArtifactPath,
  pathsOverlap,
  removeExpiredArtifactLocks,
  releaseArtifact,
  releaseLocksForLease,
  renewLocksForLease
};
