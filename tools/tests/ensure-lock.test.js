"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { acquireEnsureLock } = require("../lib/ensure-lock");

test("serializes concurrent ensure callers", async () => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-lock-"));
  const first = await acquireEnsureLock(runtime, "fixture");
  let secondAcquired = false;
  const waiting = acquireEnsureLock(runtime, "fixture", { timeoutMs: 2000 }).then((release) => {
    secondAcquired = true;
    return release;
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(secondAcquired, false);
  first();
  const second = await waiting;
  assert.equal(secondAcquired, true);
  second();
});

test("reclaims a lock whose PID no longer exists", async () => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-lock-"));
  const lock = path.join(runtime, "fixture.ensure.lock");
  fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647, token: "stale", createdAt: new Date().toISOString() }));
  const release = await acquireEnsureLock(runtime, "fixture", { timeoutMs: 1000 });
  assert.equal(fs.existsSync(lock), true);
  release();
  assert.equal(fs.existsSync(lock), false);
});

test("does not steal a freshly-created lock during its write window", async () => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-lock-"));
  const lock = path.join(runtime, "fixture.ensure.lock");
  fs.writeFileSync(lock, "");
  await assert.rejects(
    acquireEnsureLock(runtime, "fixture", { timeoutMs: 120 }),
    (error) => error && error.code === "TOOL_BUSY"
  );
  assert.equal(fs.existsSync(lock), true);
});

test("reclaims an old malformed lock", async () => {
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-lock-"));
  const lock = path.join(runtime, "fixture.ensure.lock");
  fs.writeFileSync(lock, "not-json");
  const old = new Date(Date.now() - 5000);
  fs.utimesSync(lock, old, old);
  const release = await acquireEnsureLock(runtime, "fixture", { timeoutMs: 1000 });
  release();
  assert.equal(fs.existsSync(lock), false);
});
