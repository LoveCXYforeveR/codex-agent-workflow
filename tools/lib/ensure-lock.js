"use strict";

const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { isPidAlive } = require("./secure-log");

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function acquireEnsureLock(runtimeDir, name, options = {}) {
  const timeoutMs = options.timeoutMs || 30000;
  const staleMs = options.staleMs || 120000;
  const lockPath = path.join(runtimeDir, `${name}.ensure.lock`);
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  fs.mkdirSync(runtimeDir, { recursive: true });

  while (Date.now() < deadline) {
    try {
      const descriptor = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() }), "utf8");
      } finally {
        fs.closeSync(descriptor);
      }
      return () => {
        try {
          const current = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          if (current.token === token) fs.unlinkSync(lockPath);
        } catch (_) {}
      };
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
      try {
        const current = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        const age = Date.now() - Date.parse(current.createdAt || 0);
        if (!isPidAlive(current.pid) || age > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (_) {
        try {
          if (Date.now() - fs.statSync(lockPath).mtimeMs > 2000) fs.unlinkSync(lockPath);
        } catch (_) {}
      }
      await sleep(50);
    }
  }
  const error = new Error(`Timed out waiting for ${name} launch lock`);
  error.code = "TOOL_BUSY";
  throw error;
}

module.exports = { acquireEnsureLock };
