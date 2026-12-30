#!/usr/bin/env node
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const {
  appendJsonLine,
  atomicWriteJson,
  redactText,
  sanitizeArgs,
  sanitizeValue
} = require("./lib/secure-log");
const { auditTasks } = require("./lib/task-registry");
const { acquireEnsureLock } = require("./lib/ensure-lock");
const { collectCapacity, evaluateLaunchCapacity } = require("./lib/capacity");
const { resolveCommand } = require("./lib/command-resolver");
const {
  TaskLeaseError,
  claimTask,
  finishTask,
  getHeldLease,
  handoffTask,
  heartbeatTask,
  listHandoffs,
  listLeases,
  queueTasks,
  releaseTask,
  verifyTask
} = require("./lib/task-leases");
const {
  ArtifactLockError,
  listArtifactLocks,
  lockArtifact,
  releaseArtifact
} = require("./lib/artifact-locks");
const {
  SchedulerError,
  assertClaimAllowed,
  getCapabilities,
  snapshot: schedulerSnapshot,
  withSchedulerGuard
} = require("./lib/capabilities");
const { collectMetrics } = require("./lib/metrics");
const { recover } = require("./lib/recovery");

const VERSION = "1.8.0";
const root = path.resolve(__dirname, "..");
const runtimeDir = path.join(root, "runs", ".tool-runtime");
const auditFile = path.join(runtimeDir, "audit.jsonl");
const launcher = path.join(__dirname, "launch-gui-tool.js");
const cdpEval = path.join(__dirname, "cdp-eval.js");
const openclawBin = path.join(process.env.APPDATA, "npm", "node_modules", "openclaw", "openclaw.mjs");

class CliError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = options.exitCode || 1;
    this.details = options.details || null;
    this.next = options.next || null;
  }
}

function usageError(message) {
  return new CliError("USAGE_ERROR", message, { exitCode: 2 });
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function validateArguments(args, spec = {}) {
  const positionals = [];
  const flags = new Set();
  const values = {};
  const allowedFlags = new Set(spec.flags || []);
  const allowedValues = new Set(spec.values || []);
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (!argument.startsWith("--")) {
      positionals.push(argument);
      continue;
    }
    if (allowedFlags.has(argument)) {
      flags.add(argument);
      continue;
    }
    if (allowedValues.has(argument)) {
      if (args[index + 1] == null) throw usageError(`${argument} requires a value`);
      values[argument] = args[++index];
      continue;
    }
    throw usageError(`Unknown option '${argument}'`);
  }
  const minimum = spec.minPositionals == null ? 0 : spec.minPositionals;
  const maximum = spec.maxPositionals == null ? minimum : spec.maxPositionals;
  if (positionals.length < minimum || positionals.length > maximum) {
    throw usageError(positionals.length < minimum
      ? `Expected at least ${minimum} positional argument(s)`
      : `Expected at most ${maximum} positional argument(s)`);
  }
  for (const required of spec.required || []) {
    if (values[required] == null) throw usageError(`${required} is required`);
  }
  return { positionals, flags, values };
}

function latestVersionDirectory(base, expression = /^\d+(?:\.\d+)+$/) {
  if (!fs.existsSync(base)) return "";
  const versions = fs.readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && expression.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return versions.length ? path.join(base, versions[versions.length - 1]) : "";
}

function latestWorkBuddyExe() {
  const directory = latestVersionDirectory(path.join(process.env.LOCALAPPDATA, "Programs", "WorkBuddy", "versions"));
  if (!directory) throw new CliError("APP_NOT_INSTALLED", "No WorkBuddy version directory found");
  return path.join(directory, "WorkBuddy-app.exe");
}

function latestMarvisExe() {
  const base = process.env.MARVIS_INSTALL_DIR || "D:\\Program Files\\Tencent\\Marvis\\Application";
  const directory = latestVersionDirectory(base);
  if (!directory) throw new CliError("APP_NOT_INSTALLED", "No Marvis version directory found");
  return path.join(directory, "Marvis.exe");
}

const tools = {
  workbuddy: {
    kind: "cdp", port: 9223, log: path.join(runtimeDir, "workbuddy.log"),
    get exe() { return latestWorkBuddyExe(); },
    args: ["--remote-debugging-port=9223", "--remote-allow-origins=*"]
  },
  dsh: {
    kind: "cdp", port: 9224, log: path.join(runtimeDir, "dsh.log"),
    exe: path.join(process.env.LOCALAPPDATA, "Programs", "DeepSeek Harness", "DeepSeek Harness.exe"),
    args: ["--remote-debugging-port=9224", "--remote-allow-origins=*"]
  },
  marvis: {
    kind: "cdp", port: 9225, log: path.join(runtimeDir, "marvis.log"),
    get exe() { return latestMarvisExe(); },
    args: ["--remote-debugging-port=9225", "--remote-allow-origins=*"]
  },
  openclaw: { kind: "openclaw", port: 18789, agent: "codex-ops" },
  trae: {
    kind: "http", port: 19321, ping: "/ping",
    exe: process.env.TRAE_EXE || "D:\\Trae CN\\Trae CN.exe",
    log: path.join(runtimeDir, "trae.log"),
    args: [
      "--extensionDevelopmentPath=" + path.join(__dirname, "trae-supervisor-extension"),
      root
    ]
  }
};

function requireTool(name, allowedKinds = null) {
  const tool = tools[name];
  if (!tool) throw usageError(`Unknown tool '${name || ""}'. Expected one of: ${Object.keys(tools).join(", ")}`);
  if (allowedKinds && !allowedKinds.includes(tool.kind)) {
    throw usageError(`Tool '${name}' does not support this command`);
  }
  return tool;
}

function localRequest(port, pathname, method = "GET", body = null, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(JSON.stringify(body), "utf8");
    const request = http.request({
      host: "127.0.0.1",
      port,
      path: pathname,
      method,
      timeout,
      headers: payload ? { "Content-Type": "application/json; charset=utf-8", "Content-Length": payload.length } : {}
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        if (response.statusCode < 200 || response.statusCode >= 300) {
          return reject(new Error(`HTTP ${response.statusCode}: ${redactText(text).slice(0, 160)}`));
        }
        resolve(json == null ? text : json);
      });
    });
    request.on("timeout", () => request.destroy(new Error("timeout")));
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

async function checkTool(tool) {
  try {
    if (tool.kind === "cdp") {
      const info = await localRequest(tool.port, "/json/version");
      return {
        ok: Boolean(info.webSocketDebuggerUrl), port: tool.port, surface: "cdp",
        details: info.Browser || info.UserAgent || ""
      };
    }
    if (tool.kind === "openclaw") {
      if (!fs.existsSync(openclawBin)) throw new Error(`OpenClaw binary not found: ${openclawBin}`);
      const probe = spawnSync(process.execPath, [openclawBin, "gateway", "probe", "--json"], {
        encoding: "utf8", timeout: 10000, maxBuffer: 4 * 1024 * 1024, windowsHide: true
      });
      const info = JSON.parse(probe.stdout || "{}");
      return {
        ok: Boolean(info.ok), port: tool.port, surface: "openclaw-gateway",
        details: `${info.capability || "unknown"}${info.degraded ? " (diagnostics degraded)" : ""}`
      };
    }
    const info = await localRequest(tool.port, tool.ping || "/ping");
    return {
      ok: Boolean(info && info.ok !== false), port: tool.port, surface: "http",
      details: info.chatCommandAvailable ? "chatCommandAvailable" : ""
    };
  } catch (error) {
    return {
      ok: false, port: tool.port, surface: tool.kind,
      details: redactText(error && error.message ? error.message : error)
    };
  }
}

async function collectStatus(target = "") {
  const names = target ? [target] : Object.keys(tools);
  if (target) requireTool(target);
  return Promise.all(names.map(async (name) => ({ name, ...(await checkTool(tools[name])) })));
}

function commandCheck(name, versionArgs, required) {
  const executable = resolveCommand(name);
  if (!executable) {
    return { name, status: required ? "fail" : "warn", required, detail: "not found on PATH" };
  }
  const commandScript = process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);
  const result = commandScript
    ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/c", executable, ...versionArgs], {
        encoding: "utf8", timeout: 5000, windowsHide: true
      })
    : spawnSync(executable, versionArgs, { encoding: "utf8", timeout: 5000, windowsHide: true });
  const output = String(result.stdout || result.stderr || "").trim().split(/\r?\n/)[0];
  return {
    name,
    status: result.status === 0 ? "ok" : (required ? "fail" : "warn"),
    required,
    detail: result.error ? redactText(result.error.message) : redactText(output || executable)
  };
}

function gitCheck(executable) {
  if (!executable) return [{ name: "git-identity", status: "warn", detail: "git unavailable" }];
  const read = (key) => String(spawnSync(executable, ["config", "--global", "--get", key], {
    encoding: "utf8", timeout: 5000, windowsHide: true
  }).stdout || "").trim();
  const missing = ["user.name", "user.email"].filter((key) => !read(key));
  const safeDirectories = String(spawnSync(executable, ["config", "--global", "--get-all", "safe.directory"], {
    encoding: "utf8", timeout: 5000, windowsHide: true
  }).stdout || "").split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
  return [
    {
      name: "git-identity", status: missing.length ? "warn" : "ok",
      detail: missing.length ? `missing: ${missing.join(", ")}` : "configured"
    },
    {
      name: "git-safe-directory", status: safeDirectories.includes("*") ? "warn" : "ok",
      detail: safeDirectories.includes("*") ? "wildcard '*' disables ownership checks" : `${safeDirectories.length} explicit entries`
    }
  ];
}

async function doctor(options = {}) {
  const requiredCommands = [
    ["node", ["--version"]], ["npm", ["--version"]], ["git", ["--version"]],
    ["python", ["--version"]], ["pwsh", ["--version"]], ["rg", ["--version"]]
  ];
  const optionalCommands = [
    ["uv", ["--version"]], ["codex", ["--version"]], ["gh", ["--version"]],
    ["pandoc", ["--version"]], ["ffmpeg", ["-version"]], ["latexmk", ["--version"]]
  ];
  const checks = [
    ...requiredCommands.map(([name, args]) => commandCheck(name, args, true)),
    ...optionalCommands.map(([name, args]) => commandCheck(name, args, false))
  ];

  for (const directory of ["tasks", "runs", "deliverables", "tools"]) {
    const target = path.join(root, directory);
    checks.push({ name: `workspace/${directory}`, status: fs.existsSync(target) ? "ok" : "fail", detail: target });
  }

  try {
    const stats = fs.statfsSync("C:\\");
    const freeGiB = Number(stats.bavail) * Number(stats.bsize) / 1024 ** 3;
    checks.push({
      name: "disk/C", status: freeGiB >= 10 ? "ok" : (freeGiB >= 3 ? "warn" : "fail"),
      detail: `${freeGiB.toFixed(2)} GiB free`
    });
  } catch (error) {
    checks.push({ name: "disk/C", status: "warn", detail: redactText(error && error.message || error) });
  }

  const totalGiB = os.totalmem() / 1024 ** 3;
  const freeGiB = os.freemem() / 1024 ** 3;
  checks.push({
    name: "memory/headroom", status: freeGiB >= 3 ? "ok" : (freeGiB >= 1.5 ? "warn" : "fail"),
    detail: `${freeGiB.toFixed(2)} GiB free of ${totalGiB.toFixed(2)} GiB`
  });

  checks.push(...gitCheck(resolveCommand("git")));
  const taskReport = auditTasks(root);
  checks.push({
    name: "tasks/schema", status: taskReport.ok ? "ok" : "fail",
    detail: `${taskReport.summary.tasks} manifests; ${taskReport.summary.errors} errors; ${taskReport.summary.warnings} legacy advisories`
  });

  const all = [...checks];
  if (options.surfaces !== false) {
    const surfaces = await collectStatus();
    all.push(...surfaces.map((item) => ({
      name: `surface/${item.name}`, status: item.ok ? "ok" : "warn",
      detail: `${item.surface}:${item.port} ${item.details}`
    })));
  } else {
    all.push({ name: "surfaces", status: "warn", detail: "skipped by --no-surfaces" });
  }

  let guard;
  try {
    await localRequest(19445, "/readyz", "GET", null, 1000);
    guard = { name: "codex-guard", status: "ok", detail: "127.0.0.1:19445 ready" };
  } catch (_) {
    guard = { name: "codex-guard", status: "warn", detail: "optional guard is not running" };
  }
  all.push(guard);

  const count = (status) => all.filter((item) => item.status === status).length;
  const failed = count("fail");
  return {
    ok: failed === 0,
    data: {
      workspaceRoot: root,
      summary: { ok: count("ok"), warn: count("warn"), fail: failed },
      checks: all,
      next: failed
        ? "Fix failed checks before starting a tool task."
        : "Create or validate the task record, then ensure only the selected tool if its surface is down."
    },
    warnings: all.filter((item) => item.status === "warn").map((item) => ({ code: item.name, message: item.detail }))
  };
}

async function waitFor(tool, seconds = 20) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const result = await checkTool(tool);
    if (result.ok) return result;
    await sleep(500);
  }
  throw new CliError("TOOL_NOT_READY", `${tool.port} did not become ready within ${seconds} seconds`, {
    next: "Inspect runs/.tool-runtime/<tool>.log and <tool>.json, then close conflicting instances and retry."
  });
}

function launchThroughSupervisor(name, tool) {
  const executable = tool.exe;
  if (!executable || !fs.existsSync(executable)) {
    throw new CliError("APP_NOT_INSTALLED", `${name} executable not found: ${executable || "<empty>"}`);
  }
  const args = [launcher, "--name", name, "--exe", executable, "--log", tool.log];
  for (const argument of tool.args) args.push("--arg", argument);
  const result = spawnSync(process.execPath, args, {
    encoding: "utf8", timeout: 12000, windowsHide: true, maxBuffer: 4 * 1024 * 1024
  });
  if (result.status !== 0) {
    throw new CliError("LAUNCH_FAILED", redactText(result.stderr || result.stdout || "Supervisor launch failed"));
  }
  try { return JSON.parse(result.stdout); }
  catch (_) { return { raw: redactText(result.stdout) }; }
}

async function ensure(name, options = {}) {
  const tool = requireTool(name, ["cdp", "http"]);
  if (tool.kind === "http" && name !== "trae") throw usageError(`ensure is not supported for ${name}`);
  const existing = await checkTool(tool);
  if (existing.ok) return { name, reused: true, ...existing };

  let release;
  try { release = await acquireEnsureLock(runtimeDir, name); }
  catch (error) {
    if (error && error.code === "TOOL_BUSY") {
      throw new CliError("TOOL_BUSY", error.message, {
        next: "Inspect the running ensure process and remove the stale lock only if its PID is gone."
      });
    }
    throw error;
  }
  try {
    const raced = await checkTool(tool);
    if (raced.ok) return { name, reused: true, ...raced };
    const capacity = evaluateLaunchCapacity();
    if (!capacity.allowed && !options.overrideResources) {
      throw new CliError("INSUFFICIENT_MEMORY", `Only ${capacity.freeGiB} GiB RAM is free; GUI launch requires ${capacity.minimumFreeGiB} GiB`, {
        details: capacity,
        next: "Close or restart an unused heavy application, then retry. Use --override-resources only when you accept paging risk."
      });
    }
    const launched = launchThroughSupervisor(name, tool);
    let ready;
    try { ready = await waitFor(tool); }
    catch (error) {
      if (name === "marvis") {
        throw new CliError("MARVIS_MODE_CONFLICT", "Marvis may already be running without CDP", {
          details: redactText(error.message),
          next: "Exit Marvis from its tray menu, then run agent-tools ensure marvis again."
        });
      }
      throw error;
    }
    return {
      name, reused: false, launched: true, supervisorPid: launched.supervisorPid || null,
      resourceCheck: capacity, ...ready
    };
  } finally {
    release();
  }
}

function runCdp(name, expressionFile) {
  const tool = requireTool(name, ["cdp"]);
  const args = [cdpEval, "--port", String(tool.port)];
  if (expressionFile) args.push("--expr-file", path.resolve(expressionFile));
  const result = spawnSync(process.execPath, args, {
    encoding: "utf8", timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true
  });
  if (result.status !== 0) {
    throw new CliError("CDP_EVALUATION_FAILED", redactText(result.stderr || result.stdout || "CDP evaluation failed"));
  }
  const text = String(result.stdout || "").trim();
  try { return JSON.parse(text); }
  catch (_) { return redactText(text); }
}

async function stop(name) {
  const tool = requireTool(name, ["cdp"]);
  const result = spawnSync(process.execPath, [path.join(__dirname, "cdp-close.js"), String(tool.port)], {
    encoding: "utf8", timeout: 15000, windowsHide: true
  });
  await sleep(2000);
  const state = await checkTool(tool);
  return { name, closeCommand: result.status, running: state.ok };
}

async function sendTrae(promptFile, newChat) {
  if (!promptFile) throw usageError("trae-send requires --file <prompt-file>");
  const resolved = path.resolve(promptFile);
  if (!fs.existsSync(resolved)) throw new CliError("INPUT_NOT_FOUND", `Prompt file not found: ${resolved}`);
  const query = fs.readFileSync(resolved, "utf8").trim();
  if (!query) throw new CliError("INPUT_EMPTY", `Prompt file is empty: ${resolved}`);
  const result = await localRequest(19321, "/send", "POST", { query, newChat: Boolean(newChat) }, 15000);
  return sanitizeValue(result);
}

function runOpenClaw(promptFile, options = {}) {
  if (!promptFile) throw usageError("openclaw-run requires --file <prompt-file>");
  if (!fs.existsSync(openclawBin)) throw new CliError("APP_NOT_INSTALLED", `OpenClaw binary not found: ${openclawBin}`);
  const resolved = path.resolve(promptFile);
  if (!fs.existsSync(resolved)) throw new CliError("INPUT_NOT_FOUND", `Prompt file not found: ${resolved}`);
  const agent = options["--agent"] || "codex-ops";
  const thinking = options["--thinking"] || "low";
  const timeout = Number(options["--timeout"] || 600);
  if (!Number.isFinite(timeout) || timeout < 1 || timeout > 3600) {
    throw usageError("--timeout must be between 1 and 3600 seconds");
  }
  const message = fs.readFileSync(resolved, "utf8").trim();
  if (!message) throw new CliError("INPUT_EMPTY", `Prompt file is empty: ${resolved}`);
  const args = [openclawBin, "agent", "--agent", agent, "--message", message, "--json", "--thinking", thinking, "--timeout", String(timeout)];
  const result = spawnSync(process.execPath, args, {
    encoding: "utf8", timeout: (timeout + 30) * 1000, maxBuffer: 64 * 1024 * 1024, windowsHide: true
  });
  if (result.error) throw new CliError("OPENCLAW_EXECUTION_FAILED", redactText(result.error.message));
  let parsed;
  try { parsed = JSON.parse(result.stdout || "{}"); }
  catch (_) { throw new CliError("OPENCLAW_INVALID_RESPONSE", redactText(result.stderr || result.stdout || "OpenClaw did not return JSON")); }
  if (!parsed || typeof parsed !== "object") throw new CliError("OPENCLAW_INVALID_RESPONSE", "OpenClaw response is not an object");
  const outFile = options["--out"] ? path.resolve(options["--out"]) : path.join(runtimeDir, "openclaw-last.json");
  const sanitized = sanitizeValue(parsed);
  atomicWriteJson(outFile, sanitized);
  const text = sanitized.result && sanitized.result.payloads && sanitized.result.payloads[0]
    ? sanitized.result.payloads[0].text : "";
  return {
    ok: sanitized.status === "ok", agent, runId: sanitized.runId || null,
    status: sanitized.status || "unknown", summary: sanitized.summary || null, text, outputFile: outFile
  };
}

async function tasksCheck(filterId = "") {
  let report;
  try { report = auditTasks(root, filterId); }
  catch (error) { throw new CliError("TASK_ID_INVALID", redactText(error.message || error), { exitCode: 2 }); }
  return {
    ok: report.ok,
    data: { checkedAt: report.checkedAt, summary: report.summary, tasks: report.tasks },
    warnings: report.tasks.flatMap((task) => task.warnings.map((warning) => ({ code: warning.code, taskId: task.taskId, message: warning.message })))
  };
}

function runTaskLease(operation) {
  try {
    return operation();
  } catch (error) {
    if (error instanceof TaskLeaseError) {
      throw new CliError(error.code, error.message, { details: error.details, next: error.next });
    }
    throw error;
  }
}

function runArtifactLock(operation) {
  try {
    return operation();
  } catch (error) {
    if (error instanceof ArtifactLockError) {
      throw new CliError(error.code, error.message, { details: error.details, next: error.next });
    }
    throw error;
  }
}

function runScheduler(operation) {
  try {
    return operation();
  } catch (error) {
    if (error instanceof SchedulerError) {
      throw new CliError(error.code, error.message, { details: error.details, next: error.next });
    }
    throw error;
  }
}

function scheduledClaim(tool, operation) {
  return runTaskLease(() => runScheduler(() => withSchedulerGuard(root, () => {
    assertClaimAllowed(root, tool);
    return operation();
  })));
}

function leaseSecondsOption(rawValue) {
  if (rawValue == null) return undefined;
  const value = Number(rawValue);
  if (!Number.isInteger(value) || value < 1 || value > 86400) {
    throw usageError("--lease-seconds must be an integer from 1 to 86400");
  }
  return value;
}

function claimNextTask(tool, owner, leaseSeconds) {
  return scheduledClaim(tool, () => {
    const candidates = queueTasks(root, tool);
    for (const candidate of candidates) {
      try {
        return claimTask(root, candidate.taskId, { tool, owner, leaseSeconds });
      } catch (error) {
        if (error instanceof TaskLeaseError && ["TASK_BUSY", "TASK_NOT_CLAIMABLE"].includes(error.code)) continue;
        throw error;
      }
    }
    throw new TaskLeaseError("TASK_QUEUE_EMPTY", `No claimable task is available for ${tool}`, "Create or release a task for this tool, or check tasks queue.");
  });
}

function helpText() {
  return `agent-tools ${VERSION}

JSON commands return a versioned envelope: {schemaVersion, command, ok, data, warnings, meta}.
Exit codes: 0 success, 1 runtime/check failure, 2 usage error.

Commands:
  doctor [--no-surfaces]                  只读检查 CLI、Git、磁盘、任务 schema 和工具通道
  capacity [--refresh]                    读取 CPU、内存、磁盘与缓存 GPU，并给出并发预算
  capabilities [tool]                     查看机器可读工具职责、控制面和任务容量
  scheduler [--refresh]                   查看全局/工具槽位、活动租约、产物锁和待领取队列
  metrics [--since-hours N]               聚合脱敏审计、任务、租约和产物锁指标
  recover [--apply]                       诊断过期租约/锁/guard 和孤立临时文件；默认 dry-run
  tasks check [task-id]                   校验任务 manifest；历史格式给出兼容警告
  tasks queue [tool]                      列出可领取或租约已过期的任务
  tasks claim [task-id] --tool <tool> --owner <owner> [--lease-seconds N] 原子领取任务
  tasks heartbeat <task-id> --lease <id> [--lease-seconds N] 续期当前租约
  tasks release <task-id> --lease <id>    释放租约并退回 created
  tasks finish <task-id> --lease <id> --status <verified|failed> [--evidence text] [--reason text]
  tasks verify <task-id> --command <command> [--cwd path] [--timeout 300] [--label text]
  tasks handoff <task-id> --lease <id> --to <tool> --summary text --next-action text [--question text] [--artifact path]
  tasks handoffs <task-id>             读取不可变交接包和路由历史
  tasks leases                           列出活动与过期租约
  artifacts lock <path> --task <id> --lease <id> 为工作区产物登记单写者锁
  artifacts release <path> --task <id> --lease <id> 释放当前任务持有的产物锁
  artifacts status [path]                查看活动或过期产物锁，不返回可解锁凭据
  status [tool]                           检查全部或单个实时通道
  ensure <trae|workbuddy|dsh|marvis> [--override-resources] 内存检查后加锁启动并等待就绪
  probe <workbuddy|dsh|marvis>            读取页面标题、文本和可交互控件
  eval <name> --expr-file <file>          在页面执行 JS 表达式
  stop <workbuddy|dsh|marvis>             通过 CDP 正常关闭应用
  trae-send --file <file> [--new-chat]    向 TRAE CN 当前会话发送任务
  openclaw-run --file <file> [--agent codex-ops] [--out <json>] 执行 OpenClaw agent 回合
  help | --version`;
}

function successEnvelope(command, result, startedAt) {
  return {
    schemaVersion: 1,
    command,
    ok: result.ok !== false,
    data: result.data === undefined ? result : result.data,
    warnings: result.warnings || [],
    meta: {
      version: VERSION,
      timestamp: new Date().toISOString(),
      durationMs: Date.now() - startedAt
    }
  };
}

function errorEnvelope(command, error, startedAt) {
  const normalized = error instanceof CliError
    ? error
    : new CliError("UNEXPECTED_ERROR", error && error.message ? error.message : String(error));
  return {
    schemaVersion: 1,
    command,
    ok: false,
    error: {
      code: normalized.code,
      message: redactText(normalized.message),
      details: normalized.details ? sanitizeValue(normalized.details) : null,
      next: normalized.next ? redactText(normalized.next) : null
    },
    meta: {
      version: VERSION,
      timestamp: new Date().toISOString(),
      durationMs: Date.now() - startedAt
    }
  };
}

async function dispatch(command, args) {
  if (command === "doctor") {
    const parsed = validateArguments(args, { flags: ["--no-surfaces"] });
    return doctor({ surfaces: !parsed.flags.has("--no-surfaces") });
  }
  if (command === "status") {
    const parsed = validateArguments(args, { minPositionals: 0, maxPositionals: 1 });
    return { data: await collectStatus(parsed.positionals[0] || "") };
  }
  if (command === "capacity") {
    const parsed = validateArguments(args, { flags: ["--refresh"] });
    const data = await collectCapacity({ root, refresh: parsed.flags.has("--refresh") });
    return {
      ok: data.plan.status !== "critical",
      data,
      warnings: data.plan.status === "ready" ? [] : [{
        code: `CAPACITY_${data.plan.status.toUpperCase()}`,
        message: "Current resource headroom is constrained; follow the recommended concurrency budget."
      }]
    };
  }
  if (command === "capabilities") {
    const parsed = validateArguments(args, { minPositionals: 0, maxPositionals: 1 });
    return { data: runScheduler(() => getCapabilities(root, parsed.positionals[0] || "")) };
  }
  if (command === "scheduler") {
    const parsed = validateArguments(args, { flags: ["--refresh"] });
    const capacity = await collectCapacity({ root, refresh: parsed.flags.has("--refresh") });
    const data = runScheduler(() => schedulerSnapshot(root, capacity));
    return {
      data,
      warnings: data.global.saturated ? [{ code: "SCHEDULER_SATURATED", message: "Global active lease limit is currently reached." }] : []
    };
  }
  if (command === "metrics") {
    const parsed = validateArguments(args, { values: ["--since-hours"] });
    let sinceHours;
    if (parsed.values["--since-hours"] != null) {
      sinceHours = Number(parsed.values["--since-hours"]);
      if (!Number.isFinite(sinceHours) || sinceHours <= 0 || sinceHours > 8760) {
        throw usageError("--since-hours must be greater than 0 and at most 8760");
      }
    }
    return { data: collectMetrics(root, { sinceHours }) };
  }
  if (command === "recover") {
    const parsed = validateArguments(args, { flags: ["--apply"] });
    return { data: recover(root, { apply: parsed.flags.has("--apply") }) };
  }
  if (command === "ensure") {
    const parsed = validateArguments(args, { minPositionals: 1, flags: ["--override-resources"] });
    return { data: await ensure(parsed.positionals[0], { overrideResources: parsed.flags.has("--override-resources") }) };
  }
  if (command === "probe") {
    const parsed = validateArguments(args, { minPositionals: 1 });
    return { data: runCdp(parsed.positionals[0]) };
  }
  if (command === "eval") {
    const parsed = validateArguments(args, {
      minPositionals: 1, values: ["--expr-file"], required: ["--expr-file"]
    });
    return { data: runCdp(parsed.positionals[0], parsed.values["--expr-file"]) };
  }
  if (command === "stop") {
    const parsed = validateArguments(args, { minPositionals: 1 });
    return { data: await stop(parsed.positionals[0]) };
  }
  if (command === "trae-send") {
    const parsed = validateArguments(args, {
      flags: ["--new-chat"], values: ["--file"], required: ["--file"]
    });
    return { data: await sendTrae(parsed.values["--file"], parsed.flags.has("--new-chat")) };
  }
  if (command === "openclaw-run") {
    const parsed = validateArguments(args, {
      values: ["--file", "--agent", "--thinking", "--timeout", "--out"], required: ["--file"]
    });
    const result = runOpenClaw(parsed.values["--file"], parsed.values);
    return { ok: result.ok, data: result };
  }
  if (command === "artifacts") {
    const action = args[0];
    if (action === "status" || action === "list") {
      const parsed = validateArguments(args, { minPositionals: 1, maxPositionals: 2 });
      return { data: { locks: listArtifactLocks(root, parsed.positionals[1] || "") } };
    }
    if (action === "lock") {
      const parsed = validateArguments(args, {
        minPositionals: 2, maxPositionals: 2,
        values: ["--task", "--lease"], required: ["--task", "--lease"]
      });
      const taskId = parsed.values["--task"];
      const leaseId = parsed.values["--lease"];
      const lease = runTaskLease(() => getHeldLease(root, taskId, leaseId));
      return { data: runArtifactLock(() => lockArtifact(root, parsed.positionals[1], lease)) };
    }
    if (action === "release") {
      const parsed = validateArguments(args, {
        minPositionals: 2, maxPositionals: 2,
        values: ["--task", "--lease"], required: ["--task", "--lease"]
      });
      return { data: runArtifactLock(() => releaseArtifact(root, parsed.positionals[1], parsed.values["--task"], parsed.values["--lease"])) };
    }
    throw usageError("artifacts supports: lock, release, status");
  }
  if (command === "tasks") {
    const action = args[0];
    if (action === "check") {
      const parsed = validateArguments(args, { minPositionals: 1, maxPositionals: 2 });
      return tasksCheck(parsed.positionals[1] || "");
    }
    if (action === "queue") {
      const parsed = validateArguments(args, { minPositionals: 1, maxPositionals: 2 });
      return { data: { tasks: queueTasks(root, parsed.positionals[1] || "") } };
    }
    if (action === "leases") {
      validateArguments(args, { minPositionals: 1, maxPositionals: 1 });
      return { data: { leases: listLeases(root) } };
    }
    if (action === "claim") {
      const parsed = validateArguments(args, {
        minPositionals: 1, maxPositionals: 2,
        values: ["--tool", "--owner", "--lease-seconds"], required: ["--tool", "--owner"]
      });
      const leaseSeconds = leaseSecondsOption(parsed.values["--lease-seconds"]);
      const result = parsed.positionals[1]
        ? scheduledClaim(parsed.values["--tool"], () => claimTask(root, parsed.positionals[1], {
            tool: parsed.values["--tool"], owner: parsed.values["--owner"], leaseSeconds
          }))
        : claimNextTask(parsed.values["--tool"], parsed.values["--owner"], leaseSeconds);
      return { data: result };
    }
    if (action === "heartbeat") {
      const parsed = validateArguments(args, {
        minPositionals: 2, maxPositionals: 2,
        values: ["--lease", "--lease-seconds"], required: ["--lease"]
      });
      return { data: runTaskLease(() => heartbeatTask(root, parsed.positionals[1], parsed.values["--lease"], leaseSecondsOption(parsed.values["--lease-seconds"]))) };
    }
    if (action === "release") {
      const parsed = validateArguments(args, {
        minPositionals: 2, maxPositionals: 2, values: ["--lease"], required: ["--lease"]
      });
      return { data: runTaskLease(() => releaseTask(root, parsed.positionals[1], parsed.values["--lease"])) };
    }
    if (action === "finish") {
      const parsed = validateArguments(args, {
        minPositionals: 2, maxPositionals: 2,
        values: ["--lease", "--status", "--evidence", "--reason"], required: ["--lease", "--status"]
      });
      return { data: runTaskLease(() => finishTask(root, parsed.positionals[1], parsed.values["--lease"], {
        status: parsed.values["--status"], evidence: parsed.values["--evidence"], reason: parsed.values["--reason"]
      })) };
    }
    if (action === "verify") {
      const parsed = validateArguments(args, {
        minPositionals: 2, maxPositionals: 2,
        values: ["--command", "--cwd", "--timeout", "--label"], required: ["--command"]
      });
      const result = runTaskLease(() => verifyTask(root, parsed.positionals[1], {
        command: parsed.values["--command"], cwd: parsed.values["--cwd"],
        timeoutSeconds: parsed.values["--timeout"], label: parsed.values["--label"]
      }));
      return {
        ok: result.passed,
        data: result,
        warnings: result.passed ? [] : [{
          code: result.timedOut ? "VERIFICATION_TIMEOUT" : "VERIFICATION_FAILED",
          message: "Verification evidence was recorded, but the command did not pass."
        }]
      };
    }
    if (action === "handoff") {
      const parsed = validateArguments(args, {
        minPositionals: 2, maxPositionals: 2,
        values: ["--lease", "--to", "--summary", "--next-action", "--question", "--artifact"],
        required: ["--lease", "--to", "--summary", "--next-action"]
      });
      return { data: runTaskLease(() => handoffTask(root, parsed.positionals[1], parsed.values["--lease"], {
        toTool: parsed.values["--to"], summary: parsed.values["--summary"],
        nextAction: parsed.values["--next-action"], question: parsed.values["--question"], artifact: parsed.values["--artifact"]
      })) };
    }
    if (action === "handoffs") {
      const parsed = validateArguments(args, { minPositionals: 2, maxPositionals: 2 });
      return { data: { taskId: parsed.positionals[1], handoffs: runTaskLease(() => listHandoffs(root, parsed.positionals[1])) } };
    }
    throw usageError("tasks supports: check, queue, claim, heartbeat, release, finish, verify, handoff, handoffs, leases");
  }
  throw usageError(`Unknown command '${command}'. Run agent-tools help.`);
}

(async () => {
  const rawArgs = process.argv.slice(2);
  const command = rawArgs[0] || "help";
  if (command === "help" || command === "--help") {
    console.log(helpText());
    return;
  }
  if (command === "--version" || command === "version") {
    console.log(VERSION);
    return;
  }

  const startedAt = Date.now();
  let exitCode = 0;
  let errorCode = null;
  try {
    const result = await dispatch(command, rawArgs.slice(1));
    const envelope = successEnvelope(command, result, startedAt);
    console.log(JSON.stringify(envelope, null, 2));
    if (!envelope.ok) exitCode = 1;
  } catch (error) {
    const normalized = error instanceof CliError ? error : new CliError("UNEXPECTED_ERROR", error && error.message ? error.message : String(error));
    console.error(JSON.stringify(errorEnvelope(command, normalized, startedAt), null, 2));
    exitCode = normalized.exitCode;
    errorCode = normalized.code;
  } finally {
    try {
      appendJsonLine(auditFile, {
        timestamp: new Date().toISOString(),
        command,
        args: sanitizeArgs(rawArgs.slice(1)),
        ok: exitCode === 0,
        exitCode,
        errorCode,
        durationMs: Date.now() - startedAt,
        pid: process.pid
      });
    } catch (_) {}
  }
  process.exitCode = exitCode;
})();
