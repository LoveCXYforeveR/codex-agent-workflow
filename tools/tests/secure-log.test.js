"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { atomicWriteJson, createSanitizedLogWriter, redactText, rotateFile, sanitizeArgs, sanitizeExistingLog, sanitizeValue } = require("../lib/secure-log");

test("redacts common credential forms", () => {
  const source = "Bearer abcdefgh12345678 sk-abcdefghijklmnop api_key=value123456 password:secret123";
  const output = redactText(source);
  assert.doesNotMatch(output, /abcdefgh12345678|sk-abcdefghijklmnop|value123456|secret123/);
  assert.match(output, /REDACTED_TOKEN/);
});

test("sanitizes nested structured values", () => {
  const output = sanitizeValue({ token: "anything", nested: [{ note: "Bearer abcdefgh12345678" }] });
  assert.equal(output.token, "<REDACTED_TOKEN>");
  assert.doesNotMatch(output.nested[0].note, /abcdefgh12345678/);
});

test("atomic JSON writes retry transient Windows rename contention", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-atomic-"));
  const file = path.join(directory, "state.json");
  fs.writeFileSync(file, JSON.stringify({ old: true }), "utf8");
  const originalRename = fs.renameSync;
  let attempts = 0;
  fs.renameSync = (...args) => {
    attempts++;
    if (attempts < 3) {
      const error = new Error("simulated sharing violation");
      error.code = "EPERM";
      throw error;
    }
    return originalRename(...args);
  };
  try {
    atomicWriteJson(file, { current: true });
  } finally {
    fs.renameSync = originalRename;
  }
  assert.equal(attempts, 3);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { current: true });
});

test("redacts lease capabilities from audit arguments", () => {
  const output = sanitizeArgs(["tasks", "heartbeat", "demo-task", "--lease", "secret-lease-id"]);
  assert.equal(output[4], "<REDACTED_TOKEN>");
  assert.equal(output.includes("secret-lease-id"), false);
});

test("redacts free-text handoff and evidence arguments from audit", () => {
  const output = sanitizeArgs([
    "tasks", "handoff", "demo", "--summary", "secret summary", "--next-action", "secret next",
    "--question", "secret question"
  ]);
  const rendered = JSON.stringify(output);
  assert.doesNotMatch(rendered, /secret summary|secret next|secret question/);
  assert.match(rendered, /REDACTED_TOKEN/);
});

test("redacts verification commands and labels from audit", () => {
  const output = sanitizeArgs(["tasks", "verify", "demo", "--command", "secret command", "--label", "secret label"]);
  const rendered = JSON.stringify(output);
  assert.doesNotMatch(rendered, /secret command|secret label/);
});

test("sanitizes an existing closed log atomically", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-existing-log-"));
  const file = path.join(directory, "old.log");
  fs.writeFileSync(file, "token=old-secret-value sk-oldexisting123456789\n", "utf8");
  assert.equal(sanitizeExistingLog(file), true);
  const output = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(output, /old-secret-value|sk-oldexisting123456789/);
  assert.match(output, /REDACTED_TOKEN/);
});

test("rotates oversized logs and retains the previous copy", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-rotation-"));
  const file = path.join(directory, "app.log");
  fs.writeFileSync(file, "x".repeat(20), "utf8");
  assert.equal(rotateFile(file, 10, 2), true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(file + ".1", "utf8").length, 20);
});

test("sanitized writer handles secrets split across chunks", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-log-"));
  const file = path.join(directory, "output.log");
  const writer = createSanitizedLogWriter(file);
  writer.write(Buffer.from("start sk-abcdefgh", "utf8"));
  writer.write(Buffer.from("ijklmnop end\n", "utf8"));
  writer.end();
  const output = fs.readFileSync(file, "utf8");
  assert.match(output, /start /);
  assert.match(output, / end/);
  assert.doesNotMatch(output, /sk-abcdefghijklmnop/);
});

test("supervisor captures and redacts child output", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-supervisor-"));
  const log = path.join(directory, "fixture.log");
  const state = path.join(directory, "state.json");
  const fixture = path.join(__dirname, "fixtures", "emit-secrets.js");
  const result = spawnSync(process.execPath, [
    path.join(__dirname, "..", "run-supervised.js"),
    "--name", "fixture", "--exe", process.execPath, "--log", log, "--state", state,
    "--launch-id", "test-launch", "--arg", fixture
  ], { encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  const output = fs.readFileSync(log, "utf8");
  assert.match(output, /before /);
  assert.match(output, / after/);
  assert.doesNotMatch(output, /fixture1234567890abcdef|fixtureBearer1234567890|fixture-api-key-value/);
  assert.match(output, /REDACTED_TOKEN/);
  const persisted = JSON.parse(fs.readFileSync(state, "utf8"));
  assert.equal(persisted.status, "exited");
  assert.equal(persisted.exitCode, 0);
});
