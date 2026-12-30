#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const {
  atomicWriteJson,
  createSanitizedLogWriter,
  rotateFile,
  sanitizeExistingLog,
  sanitizeArgs
} = require("./lib/secure-log");

function values(flag) {
  const output = [];
  for (let index = 0; index < process.argv.length; index++) {
    if (process.argv[index] === flag && process.argv[index + 1]) output.push(process.argv[++index]);
  }
  return output;
}

function value(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : "";
}

const name = value("--name");
const exe = path.resolve(value("--exe"));
const log = path.resolve(value("--log"));
const statePath = path.resolve(value("--state"));
const launchId = value("--launch-id");
const args = values("--arg");

if (!name || !exe || !log || !statePath || !launchId || !fs.existsSync(exe)) {
  console.error("Usage: node run-supervised.js --name <name> --exe <path> --log <path> --state <json> --launch-id <id> [--arg <value>]...");
  process.exit(2);
}

fs.mkdirSync(path.dirname(log), { recursive: true });
sanitizeExistingLog(log);
rotateFile(log);
const stdoutWriter = createSanitizedLogWriter(log);
const stderrWriter = createSanitizedLogWriter(log);
const startedAt = new Date().toISOString();
let childExited = false;
let exitInfo = {};
let streamsOpen = 2;

function writeState(extra = {}) {
  atomicWriteJson(statePath, {
    schemaVersion: 1,
    name,
    launchId,
    supervisorPid: process.pid,
    pid: child.pid || null,
    exe,
    args: sanitizeArgs(args),
    log,
    startedAt,
    ...exitInfo,
    ...extra
  });
}

const child = spawn(exe, args, {
  detached: false,
  windowsHide: false,
  stdio: ["ignore", "pipe", "pipe"]
});

child.once("spawn", () => writeState({ status: "running" }));
child.once("error", (error) => {
  childExited = true;
  exitInfo = { status: "failed", error: String(error.message || error), exitedAt: new Date().toISOString() };
  try { writeState(); } catch (_) {}
  process.exitCode = 1;
});

child.stdout.on("data", (chunk) => stdoutWriter.write(chunk));
child.stderr.on("data", (chunk) => stderrWriter.write(chunk));
child.stdout.on("end", () => {
  stdoutWriter.end();
  streamsOpen--;
  if (childExited && streamsOpen === 0) writeState();
});
child.stderr.on("end", () => {
  stderrWriter.end();
  streamsOpen--;
  if (childExited && streamsOpen === 0) writeState();
});

child.on("close", (code, signal) => {
  childExited = true;
  exitInfo = {
    status: code === 0 ? "exited" : "failed",
    exitCode: code,
    signal: signal || null,
    exitedAt: new Date().toISOString()
  };
  process.exitCode = code == null ? 1 : code;
  if (streamsOpen === 0) writeState();
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    try { child.kill(signal); } catch (_) {}
  });
}
