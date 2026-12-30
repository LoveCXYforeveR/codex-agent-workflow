#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { spawn } = require("child_process");

function value(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : "";
}

const name = value("--name");
const exe = path.resolve(value("--exe"));
const log = path.resolve(value("--log"));
const args = [];
for (let index = 0; index < process.argv.length; index++) {
  if (process.argv[index] === "--arg" && process.argv[index + 1]) args.push(process.argv[++index]);
}

if (!name || !exe || !log || !fs.existsSync(exe)) {
  console.error("Usage: node launch-gui-tool.js --name <name> --exe <path> --log <path> [--arg <value>]...");
  process.exit(2);
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

(async () => {
  const runtimeDir = path.join(__dirname, "..", "runs", ".tool-runtime");
  const statePath = path.join(runtimeDir, name + ".json");
  const launchId = randomUUID();
  fs.mkdirSync(runtimeDir, { recursive: true });

  const supervisorArgs = [
    path.join(__dirname, "run-supervised.js"),
    "--name", name, "--exe", exe, "--log", log,
    "--state", statePath, "--launch-id", launchId
  ];
  for (const argument of args) supervisorArgs.push("--arg", argument);

  const supervisor = spawn(process.execPath, supervisorArgs, {
    detached: true,
    windowsHide: true,
    stdio: "ignore"
  });
  await new Promise((resolve, reject) => {
    supervisor.once("spawn", resolve);
    supervisor.once("error", reject);
  });
  supervisor.unref();

  const deadline = Date.now() + 5000;
  let state = null;
  while (Date.now() < deadline) {
    try {
      state = JSON.parse(fs.readFileSync(statePath, "utf8"));
      if (state.launchId === launchId) break;
    } catch (_) {}
    await sleep(100);
  }
  if (!state || state.launchId !== launchId) throw new Error("Supervisor did not publish launch state");
  if (state.status === "failed") throw new Error(state.error || "Supervised application failed to start");

  console.log(JSON.stringify({
    name,
    supervisorPid: state.supervisorPid,
    pid: state.pid,
    exe,
    args,
    log
  }));
})().catch((error) => {
  console.error(JSON.stringify({ ok: false, error: String(error && error.message || error), exe, args }));
  process.exitCode = 1;
});
