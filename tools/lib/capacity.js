"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { resolveCommand } = require("./command-resolver");
const { atomicWriteJson } = require("./secure-log");

const GIB = 1024 ** 3;
const MIN_LAUNCH_FREE_GIB = 1.5;
const DEFAULT_GPU_CACHE_MS = 15000;
const MIN_GPU_CACHE_MS = 1000;
const MAX_GPU_CACHE_MS = 300000;

function computePlan(snapshot) {
  const cores = snapshot.cpuCount;
  const freeGiB = snapshot.memory.freeGiB;
  const cpuWorkers = Math.max(1, Math.min(Math.max(1, cores - 1), Math.floor(freeGiB * 3)));
  const browserWorkers = Math.max(1, Math.min(4, Math.floor(cores / 6), Math.floor(freeGiB)));
  const guiBudget = freeGiB >= 5 ? 2 : (freeGiB >= 2 ? 1 : 0);
  let status = "ready";
  if (freeGiB < MIN_LAUNCH_FREE_GIB) status = "critical";
  else if (freeGiB < 3 || snapshot.disk.systemFreeGiB < 10) status = "constrained";
  return {
    status,
    safeToLaunchGui: freeGiB >= MIN_LAUNCH_FREE_GIB,
    recommended: { cpuScriptWorkers: cpuWorkers, browserWorkers, concurrentHeavyGuiLaunches: guiBudget },
    minimumFreeGiBForGuiLaunch: MIN_LAUNCH_FREE_GIB
  };
}

function evaluateLaunchCapacity() {
  const totalGiB = os.totalmem() / GIB;
  const freeGiB = os.freemem() / GIB;
  return {
    allowed: freeGiB >= MIN_LAUNCH_FREE_GIB,
    freeGiB: Number(freeGiB.toFixed(2)),
    totalGiB: Number(totalGiB.toFixed(2)),
    minimumFreeGiB: MIN_LAUNCH_FREE_GIB
  };
}

async function sampleCpuUsage(milliseconds = 250) {
  const snapshot = () => os.cpus().reduce((sum, cpu) => {
    const total = Object.values(cpu.times).reduce((value, time) => value + time, 0);
    return { total: sum.total + total, idle: sum.idle + cpu.times.idle };
  }, { total: 0, idle: 0 });
  const first = snapshot();
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
  const second = snapshot();
  const total = second.total - first.total;
  const idle = second.idle - first.idle;
  return total > 0 ? Number((((total - idle) / total) * 100).toFixed(1)) : 0;
}

function diskSnapshot(drive) {
  try {
    const stats = fs.statfsSync(drive + ":\\");
    return {
      freeGiB: Number((Number(stats.bavail) * Number(stats.bsize) / GIB).toFixed(2)),
      totalGiB: Number((Number(stats.blocks) * Number(stats.bsize) / GIB).toFixed(2))
    };
  } catch (_) {
    return { freeGiB: null, totalGiB: null };
  }
}

function probeGpu() {
  const executable = resolveCommand("nvidia-smi");
  if (!executable) return null;
  const result = spawnSync(executable, [
    "--query-gpu=name,memory.total,memory.used,utilization.gpu,power.draw,temperature.gpu",
    "--format=csv,noheader,nounits"
  ], { encoding: "utf8", timeout: 5000, windowsHide: true });
  if (result.status !== 0 || !String(result.stdout || "").trim()) return null;
  const values = String(result.stdout).trim().split(/\r?\n/)[0].split(",").map((item) => item.trim());
  return {
    name: values[0], memoryTotalMiB: Number(values[1]), memoryUsedMiB: Number(values[2]),
    utilizationPercent: Number(values[3]), powerWatts: values[4] === "[N/A]" ? null : Number(values[4]),
    temperatureC: values[5] === "[N/A]" ? null : Number(values[5])
  };
}

function gpuCacheFile(root) {
  return path.join(root, "runs", ".tool-runtime", "gpu-snapshot.json");
}

function readGpuCache(root) {
  try {
    const record = JSON.parse(fs.readFileSync(gpuCacheFile(root), "utf8").replace(/^\uFEFF/, ""));
    if (record.schemaVersion !== 1 || !record.sampledAt || !record.expiresAt || !record.data || typeof record.data !== "object") return null;
    if (!Number.isFinite(Date.parse(record.sampledAt)) || !Number.isFinite(Date.parse(record.expiresAt))) return null;
    return record;
  } catch (_) {
    return null;
  }
}

function writeGpuCache(root, data, options = {}) {
  const now = options.nowMs == null ? Date.now() : Number(options.nowMs);
  const ttlMs = normalizeGpuCacheMs(options.gpuCacheMs);
  const record = {
    schemaVersion: 1,
    sampledAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
    ttlMs,
    data
  };
  atomicWriteJson(gpuCacheFile(root), record);
  return record;
}

function normalizeGpuCacheMs(value) {
  if (value == null) return DEFAULT_GPU_CACHE_MS;
  const ttlMs = Number(value);
  if (!Number.isFinite(ttlMs) || ttlMs < MIN_GPU_CACHE_MS || ttlMs > MAX_GPU_CACHE_MS) {
    return DEFAULT_GPU_CACHE_MS;
  }
  return ttlMs;
}

function cacheMeta(record, now, stale = false, probeFailed = false) {
  const sampledAtMs = Date.parse(record.sampledAt);
  return {
    hit: true,
    stale,
    probeFailed,
    sampledAt: record.sampledAt,
    expiresAt: record.expiresAt,
    ageSeconds: Number(Math.max(0, (now - sampledAtMs) / 1000).toFixed(1)),
    ttlSeconds: Number((record.ttlMs / 1000).toFixed(1))
  };
}

function gpuSnapshot(options = {}) {
  const root = options.root || path.resolve(__dirname, "..", "..");
  const now = options.nowMs == null ? Date.now() : Number(options.nowMs);
  const cached = readGpuCache(root);
  if (!options.refresh && cached && Date.parse(cached.expiresAt) > now) {
    return { ...cached.data, cache: cacheMeta(cached, now) };
  }
  let live = null;
  try { live = (options.gpuProbe || probeGpu)(); }
  catch (_) { live = null; }
  if (live) {
    const record = writeGpuCache(root, live, options);
    return { ...live, cache: { ...cacheMeta(record, now), hit: false } };
  }
  if (cached) return { ...cached.data, cache: cacheMeta(cached, now, true, true) };
  return null;
}

async function collectCapacity(options = {}) {
  const root = options.root || path.resolve(__dirname, "..", "..");
  const memory = {
    totalGiB: Number((os.totalmem() / GIB).toFixed(2)),
    freeGiB: Number((os.freemem() / GIB).toFixed(2)),
    usedPercent: Number((((os.totalmem() - os.freemem()) / os.totalmem()) * 100).toFixed(1))
  };
  const disk = { systemFreeGiB: diskSnapshot("C").freeGiB, dataFreeGiB: diskSnapshot("D").freeGiB };
  const snapshot = {
    timestamp: new Date().toISOString(),
    cpu: { logicalProcessors: os.cpus().length, model: (os.cpus()[0] || {}).model || "unknown", usagePercent: await sampleCpuUsage(options.cpuSampleMs) },
    memory,
    disk: { C: diskSnapshot("C"), D: diskSnapshot("D") },
    gpu: gpuSnapshot({ ...options, root })
  };
  snapshot.plan = computePlan({
    cpuCount: snapshot.cpu.logicalProcessors,
    memory,
    disk
  });
  return snapshot;
}

module.exports = {
  DEFAULT_GPU_CACHE_MS,
  MIN_LAUNCH_FREE_GIB,
  collectCapacity,
  computePlan,
  evaluateLaunchCapacity,
  gpuSnapshot,
  readGpuCache,
  writeGpuCache
};
