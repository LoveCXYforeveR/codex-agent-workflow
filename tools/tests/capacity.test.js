"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  DEFAULT_GPU_CACHE_MS,
  MIN_LAUNCH_FREE_GIB,
  computePlan,
  gpuSnapshot,
  readGpuCache,
  writeGpuCache
} = require("../lib/capacity");

const gpu = (name = "fixture-gpu") => ({
  name, memoryTotalMiB: 8192, memoryUsedMiB: 100, utilizationPercent: 10,
  powerWatts: 20, temperatureC: 45
});

test("scales CPU workers to free memory and reserves one core", () => {
  const plan = computePlan({ cpuCount: 18, memory: { freeGiB: 8 }, disk: { systemFreeGiB: 20 } });
  assert.equal(plan.status, "ready");
  assert.equal(plan.recommended.cpuScriptWorkers, 17);
  assert.equal(plan.recommended.concurrentHeavyGuiLaunches, 2);
  assert.equal(plan.safeToLaunchGui, true);
});

test("reduces concurrency as memory headroom shrinks", () => {
  const plan = computePlan({ cpuCount: 18, memory: { freeGiB: 2.2 }, disk: { systemFreeGiB: 20 } });
  assert.equal(plan.status, "constrained");
  assert.equal(plan.recommended.cpuScriptWorkers, 6);
  assert.equal(plan.recommended.browserWorkers, 2);
  assert.equal(plan.recommended.concurrentHeavyGuiLaunches, 1);
});

test("blocks new GUI launches below the safety threshold", () => {
  const plan = computePlan({ cpuCount: 18, memory: { freeGiB: MIN_LAUNCH_FREE_GIB - 0.1 }, disk: { systemFreeGiB: 20 } });
  assert.equal(plan.status, "critical");
  assert.equal(plan.safeToLaunchGui, false);
  assert.equal(plan.recommended.concurrentHeavyGuiLaunches, 0);
});

test("GPU snapshots hit a short TTL cache and expire into a live probe", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-gpu-cache-"));
  const now = Date.parse("2026-12-30T00:00:00.000Z");
  let calls = 0;
  const probe = () => { calls++; return gpu("probe-" + calls); };
  const first = gpuSnapshot({ root, gpuProbe: probe, nowMs: now, gpuCacheMs: 15000 });
  assert.equal(first.cache.hit, false);
  assert.equal(first.cache.stale, false);
  assert.equal(calls, 1);
  const warm = gpuSnapshot({ root, gpuProbe: probe, nowMs: now + 1000, gpuCacheMs: 15000 });
  assert.equal(warm.cache.hit, true);
  assert.equal(warm.name, "probe-1");
  assert.equal(calls, 1);
  const expired = gpuSnapshot({ root, gpuProbe: probe, nowMs: now + 20000, gpuCacheMs: 15000 });
  assert.equal(expired.cache.hit, false);
  assert.equal(expired.name, "probe-2");
  assert.equal(calls, 2);
  const refreshed = gpuSnapshot({ root, gpuProbe: probe, refresh: true, nowMs: now + 21000, gpuCacheMs: 15000 });
  assert.equal(refreshed.name, "probe-3");
  assert.equal(calls, 3);
  assert.equal(readGpuCache(root).data.name, "probe-3");
});

test("failed live GPU probes return stale cache explicitly marked", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-gpu-stale-"));
  const now = Date.parse("2026-12-30T00:00:00.000Z");
  writeGpuCache(root, gpu(), { nowMs: now, gpuCacheMs: 1000 });
  const stale = gpuSnapshot({ root, gpuProbe: () => null, nowMs: now + 5000, gpuCacheMs: 1000 });
  assert.equal(stale.cache.hit, true);
  assert.equal(stale.cache.stale, true);
  assert.equal(stale.cache.probeFailed, true);
  assert.equal(stale.name, "fixture-gpu");
});

test("corrupt GPU cache is ignored and invalid TTL falls back to default", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-gpu-corrupt-"));
  const cacheFile = path.join(root, "runs", ".tool-runtime", "gpu-snapshot.json");
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  fs.writeFileSync(cacheFile, "{broken", "utf8");
  const live = gpuSnapshot({ root, gpuProbe: () => gpu("recovered"), nowMs: 1000, gpuCacheMs: 100 });
  assert.equal(live.cache.hit, false);
  assert.equal(live.name, "recovered");
  assert.equal(readGpuCache(root).ttlMs, DEFAULT_GPU_CACHE_MS);
});
