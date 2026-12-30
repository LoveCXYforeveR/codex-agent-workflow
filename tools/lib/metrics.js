"use strict";

const fs = require("fs");
const path = require("path");
const { auditTasks } = require("./task-registry");
const { listLeases, queueTasks } = require("./task-leases");
const { listArtifactLocks } = require("./artifact-locks");

const DEFAULT_SINCE_HOURS = 24;
const CANONICAL_STATUS = new Set(["created", "running", "verified", "failed"]);

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = Math.min(1, Math.max(0, fraction)) * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return round(sorted[lower]);
  return round(sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower));
}

function summarizeDurations(entries) {
  const values = entries.map((entry) => entry.durationMs).filter((value) => Number.isFinite(value) && value >= 0);
  if (!values.length) return { p50: null, p95: null, p99: null, min: null, max: null };
  return {
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    p99: percentile(values, 0.99),
    min: round(Math.min(...values)),
    max: round(Math.max(...values))
  };
}

function safeLabel(value, pattern, fallback) {
  const text = String(value || "");
  return pattern.test(text) ? text : fallback;
}

function readAudit(auditFile, sinceMs, nowMs) {
  const candidates = [auditFile, auditFile + ".1", auditFile + ".2"];
  const files = candidates.filter((file) => fs.existsSync(file));
  let lines = 0;
  let invalidLines = 0;
  let futureEntries = 0;
  let olderThanWindow = 0;
  let unreadableFiles = 0;
  const entries = [];

  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, "utf8"); }
    catch (_) { unreadableFiles++; continue; }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      lines++;
      let entry;
      try { entry = JSON.parse(line); } catch (_) { invalidLines++; continue; }
      const timestamp = Date.parse(entry && entry.timestamp);
      if (!entry || !Number.isFinite(timestamp) || typeof entry.command !== "string"
          || typeof entry.ok !== "boolean" || !Number.isFinite(entry.durationMs) || entry.durationMs < 0) {
        invalidLines++;
        continue;
      }
      if (timestamp > nowMs) { futureEntries++; continue; }
      if (timestamp < sinceMs) { olderThanWindow++; continue; }
      entries.push({
        timestamp,
        command: safeLabel(entry.command, /^[a-z][a-z0-9-]{0,63}$/i, "<invalid>"),
        ok: entry.ok,
        durationMs: entry.durationMs,
        errorCode: entry.errorCode ? safeLabel(entry.errorCode, /^[A-Z][A-Z0-9_]{0,63}$/, "<unknown>") : null
      });
    }
  }

  const byCommand = new Map();
  const errorCounts = new Map();
  for (const entry of entries) {
    if (!byCommand.has(entry.command)) byCommand.set(entry.command, []);
    byCommand.get(entry.command).push(entry);
    if (entry.errorCode) errorCounts.set(entry.errorCode, (errorCounts.get(entry.errorCode) || 0) + 1);
  }
  const succeeded = entries.filter((entry) => entry.ok).length;
  const failed = entries.length - succeeded;
  const commands = [...byCommand.entries()].map(([command, values]) => {
    const success = values.filter((entry) => entry.ok).length;
    const failure = values.length - success;
    return {
      command, count: values.length, success, failure,
      failureRate: values.length ? round(failure / values.length, 4) : 0,
      latencyMs: summarizeDurations(values)
    };
  }).sort((a, b) => b.count - a.count || a.command.localeCompare(b.command));

  return {
    window: { from: new Date(sinceMs).toISOString(), to: new Date(nowMs).toISOString() },
    source: { files: files.length, lines, invalidLines, futureEntries, olderThanWindow, unreadableFiles },
    overall: {
      count: entries.length, success: succeeded, failure: failed,
      failureRate: entries.length ? round(failed / entries.length, 4) : 0,
      latencyMs: summarizeDurations(entries)
    },
    commands,
    topSlowCommands: commands.filter((item) => item.latencyMs.p95 != null)
      .sort((a, b) => b.latencyMs.p95 - a.latencyMs.p95 || a.command.localeCompare(b.command)).slice(0, 5),
    errorCodes: [...errorCounts.entries()].map(([code, count]) => ({ code, count }))
      .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
  };
}

function readManifest(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function collectWorkflow(root) {
  const validation = auditTasks(root);
  const runsRoot = path.join(root, "runs");
  const byStatus = { created: 0, running: 0, verified: 0, failed: 0 };
  const legacyStatuses = {};
  const leadTimes = [];
  let manifests = 0;
  let unreadable = 0;
  let attempts = 0;
  let handoffs = 0;
  let verificationEntries = 0;
  let externalSideEffects = 0;

  if (fs.existsSync(runsRoot)) {
    for (const entry of fs.readdirSync(runsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const manifestPath = path.join(runsRoot, entry.name, "manifest.json");
      if (!fs.existsSync(manifestPath)) continue;
      manifests++;
      let manifest;
      try { manifest = readManifest(manifestPath); } catch (_) { unreadable++; continue; }
      if (CANONICAL_STATUS.has(manifest.status)) byStatus[manifest.status]++;
      else {
        const label = safeLabel(manifest.status, /^[a-z][a-z0-9_-]{0,63}$/i, "<invalid>");
        legacyStatuses[label] = (legacyStatuses[label] || 0) + 1;
      }
      attempts += Number.isFinite(Number(manifest.attempts)) ? Math.max(0, Number(manifest.attempts)) : 0;
      handoffs += Array.isArray(manifest.handoffs) ? manifest.handoffs.length : 0;
      verificationEntries += Array.isArray(manifest.verification) ? manifest.verification.length : 0;
      if (manifest.externalSideEffects === true) externalSideEffects++;
      if ((manifest.status === "verified" || manifest.status === "failed") && manifest.createdAt && manifest.updatedAt) {
        const start = Date.parse(manifest.createdAt);
        const end = Date.parse(manifest.updatedAt);
        if (Number.isFinite(start) && Number.isFinite(end) && end >= start) leadTimes.push((end - start) / 3600000);
      }
    }
  }

  const leases = listLeases(root);
  const artifactLocks = listArtifactLocks(root);
  return {
    tasks: {
      manifests, unreadable, byStatus, legacyStatuses, attempts, handoffs,
      verificationEntries, externalSideEffects,
      validationErrors: validation.summary.errors,
      migrationWarnings: validation.summary.warnings,
      leadTimeHours: {
        count: leadTimes.length,
        p50: percentile(leadTimes, 0.5),
        p95: percentile(leadTimes, 0.95)
      }
    },
    leases: {
      active: leases.filter((lease) => lease.state === "active").length,
      expired: leases.filter((lease) => lease.state === "expired").length
    },
    artifactLocks: {
      active: artifactLocks.filter((lock) => lock.state === "active").length,
      expired: artifactLocks.filter((lock) => lock.state === "expired").length
    },
    queuedTasks: queueTasks(root).length
  };
}

function collectMetrics(root, options = {}) {
  const sinceHours = Number(options.sinceHours || DEFAULT_SINCE_HOURS);
  if (!Number.isFinite(sinceHours) || sinceHours <= 0 || sinceHours > 24 * 365) {
    throw new Error("sinceHours must be greater than 0 and at most 8760");
  }
  const nowMs = options.nowMs == null ? Date.now() : Number(options.nowMs);
  const sinceMs = nowMs - sinceHours * 3600000;
  const auditFile = options.auditFile || path.join(root, "runs", ".tool-runtime", "audit.jsonl");
  const audit = readAudit(auditFile, sinceMs, nowMs);
  return {
    schemaVersion: 1,
    generatedAt: new Date(nowMs).toISOString(),
    sinceHours,
    audit,
    workflow: collectWorkflow(root)
  };
}

module.exports = { DEFAULT_SINCE_HOURS, collectMetrics, percentile, summarizeDurations };
