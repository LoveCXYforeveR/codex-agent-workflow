"use strict";

const { claimTask } = require("../../lib/task-leases");

const [root, taskId, owner] = process.argv.slice(2);
try {
  const result = claimTask(root, taskId, { tool: "codex", owner, leaseSeconds: 60 });
  console.log(JSON.stringify({ ok: true, lease: result.lease }));
} catch (error) {
  console.error(JSON.stringify({ ok: false, code: error.code || "UNKNOWN", message: error.message }));
  process.exitCode = 3;
}
