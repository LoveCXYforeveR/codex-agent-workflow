"use strict";

const { withSchedulerGuard, assertClaimAllowed } = require("../../lib/capabilities");
const { claimTask } = require("../../lib/task-leases");

const [root, taskId, tool, owner] = process.argv.slice(2);
try {
  const result = withSchedulerGuard(root, () => {
    assertClaimAllowed(root, tool);
    return claimTask(root, taskId, { tool, owner, leaseSeconds: 60 });
  });
  console.log(JSON.stringify({ ok: true, leaseId: result.lease.leaseId }));
} catch (error) {
  console.error(JSON.stringify({ ok: false, code: error.code || "UNKNOWN", message: error.message }));
  process.exitCode = 3;
}
