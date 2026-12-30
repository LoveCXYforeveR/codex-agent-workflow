"use strict";

const fs = require("fs");
const path = require("path");
const capabilityRegistry = require("../../agents/capabilities.json");

const ALLOWED_TOOLS = new Set(Object.keys(capabilityRegistry.tools));
const CANONICAL_STATUS = new Set(["created", "running", "verified", "failed"]);
const TASK_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/;

function issue(code, message) {
  return { code, message };
}

function readManifest(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function evaluateTask(root, runDirectory) {
  const directoryName = path.basename(runDirectory);
  const manifestPath = path.join(runDirectory, "manifest.json");
  const errors = [];
  const warnings = [];
  let manifest;
  try {
    manifest = readManifest(manifestPath);
  } catch (error) {
    errors.push(issue("manifest-unreadable", String(error.message || error)));
    return {
      taskId: directoryName, schemaVersion: null, legacy: false, status: null,
      primaryTool: null, ok: false, errors, warnings
    };
  }

  const schemaVersion = Number(manifest.schemaVersion || 0);
  const legacy = schemaVersion < 2;
  const report = (code, message) => (legacy ? warnings : errors).push(issue(code, message));

  if (manifest.taskId !== directoryName) {
    report("task-id-mismatch", `manifest taskId '${manifest.taskId || ""}' does not match directory '${directoryName}'`);
  }
  if (!CANONICAL_STATUS.has(manifest.status)) {
    report("status-not-canonical", `status '${manifest.status || ""}' is not one of ${[...CANONICAL_STATUS].join(", ")}`);
  }
  if (!Array.isArray(manifest.tools) || manifest.tools.length === 0) {
    errors.push(issue("tools-missing", "tools must be a non-empty array"));
  } else {
    const unknown = manifest.tools.filter((tool) => !ALLOWED_TOOLS.has(tool));
    if (unknown.length) errors.push(issue("tools-unknown", `unsupported tools: ${unknown.join(", ")}`));
  }

  const needsPrimary = manifest.status !== "created";
  if (needsPrimary && !manifest.primaryTool) {
    report("primary-tool-missing", "non-created tasks must name a primaryTool");
  }
  if (manifest.primaryTool && !ALLOWED_TOOLS.has(manifest.primaryTool)) {
    errors.push(issue("primary-tool-unknown", `unsupported primaryTool: ${manifest.primaryTool}`));
  }
  if (manifest.primaryTool && Array.isArray(manifest.tools) && !manifest.tools.includes(manifest.primaryTool)) {
    report("primary-tool-not-allowed", "primaryTool must also appear in tools");
  }

  if (!manifest.taskBrief || typeof manifest.taskBrief !== "string") {
    errors.push(issue("task-brief-missing", "taskBrief is required"));
  } else {
    const briefPath = path.isAbsolute(manifest.taskBrief)
      ? manifest.taskBrief
      : path.resolve(root, manifest.taskBrief);
    if (!fs.existsSync(briefPath)) {
      errors.push(issue("task-brief-not-found", `task brief does not exist: ${manifest.taskBrief}`));
    }
    if (!legacy && manifest.taskBrief !== `tasks/${directoryName}.md`) {
      errors.push(issue("task-brief-not-portable", "schema v2 taskBrief must be tasks/<task-id>.md"));
    }
  }

  if (!legacy && manifest.runDir !== `runs/${directoryName}`) {
    errors.push(issue("run-dir-not-portable", "schema v2 runDir must be runs/<task-id>"));
  }

  if (!legacy) {
    if (!Array.isArray(manifest.verification)) {
      errors.push(issue("verification-not-array", "schema v2 verification must be an array"));
    }
    if (!Array.isArray(manifest.outputPaths)) {
      errors.push(issue("output-paths-not-array", "schema v2 outputPaths must be an array"));
    }
    if (typeof manifest.externalSideEffects !== "boolean") {
      errors.push(issue("external-side-effects-not-boolean", "schema v2 externalSideEffects must be boolean"));
    }
    if (!Array.isArray(manifest.stages)) {
      errors.push(issue("stages-not-array", "schema v2 stages must be an array"));
    }
  } else {
    if (manifest.externalSideEffects == null) {
      warnings.push(issue("legacy-side-effects-missing", "legacy manifest does not declare externalSideEffects"));
    }
    if (typeof manifest.taskBrief === "string" && path.isAbsolute(manifest.taskBrief)) {
      warnings.push(issue("legacy-absolute-paths", "legacy manifest stores absolute paths; v2 uses workspace-relative paths"));
    }
  }

  if (manifest.status === "verified") {
    const hasArrayEvidence = Array.isArray(manifest.verification) && manifest.verification.length > 0;
    const hasPassingEvidence = hasArrayEvidence && manifest.verification.some((entry) => entry && entry.result === "pass");
    const hasLegacyEvidence = manifest.verification && !Array.isArray(manifest.verification)
      && typeof manifest.verification === "object" && Object.keys(manifest.verification).length > 0;
    if (hasLegacyEvidence && legacy) {
      warnings.push(issue("legacy-verification-shape", "legacy verification is an object; v2 uses an evidence array"));
    } else if (!hasArrayEvidence) {
      report("verification-evidence-missing", "verified tasks require non-empty verification evidence");
    }
    if (!legacy && hasArrayEvidence && !hasPassingEvidence) {
      errors.push(issue("verification-pass-missing", "verified v2 tasks require at least one passing verification entry"));
    }
    if (Array.isArray(manifest.stages) && manifest.stages.length === 0 && legacy) {
      warnings.push(issue("legacy-no-stages", "verified legacy task has no recorded stages"));
    }
  }

  return {
    taskId: directoryName,
    schemaVersion: schemaVersion || null,
    legacy,
    status: manifest.status || null,
    primaryTool: manifest.primaryTool || null,
    ok: errors.length === 0,
    errors,
    warnings
  };
}

function auditTasks(root, filterId = "") {
  if (filterId && !TASK_ID.test(filterId)) throw new Error("Invalid task id: " + filterId);
  const runsRoot = path.join(root, "runs");
  const directories = filterId
    ? [path.join(runsRoot, filterId)]
    : (fs.existsSync(runsRoot) ? fs.readdirSync(runsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => path.join(runsRoot, entry.name)) : []);

  const tasks = [];
  for (const directory of directories) {
    const manifestPath = path.join(directory, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      if (filterId) tasks.push({
        taskId: filterId, schemaVersion: null, legacy: false, status: null, primaryTool: null, ok: false,
        errors: [issue("manifest-missing", "runs/<task-id>/manifest.json does not exist")], warnings: []
      });
      continue;
    }
    tasks.push(evaluateTask(root, directory));
  }

  const summary = {
    tasks: tasks.length,
    ok: tasks.filter((task) => task.ok).length,
    legacy: tasks.filter((task) => task.legacy).length,
    errors: tasks.reduce((sum, task) => sum + task.errors.length, 0),
    warnings: tasks.reduce((sum, task) => sum + task.warnings.length, 0)
  };
  return { ok: summary.errors === 0, checkedAt: new Date().toISOString(), summary, tasks: tasks.sort((a, b) => a.taskId.localeCompare(b.taskId)) };
}

module.exports = { ALLOWED_TOOLS, CANONICAL_STATUS, auditTasks };
