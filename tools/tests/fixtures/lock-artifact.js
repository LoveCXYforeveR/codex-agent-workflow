"use strict";

const { lockArtifact } = require("../../lib/artifact-locks");
const { getHeldLease } = require("../../lib/task-leases");

const [root, taskId, leaseId, artifactPath] = process.argv.slice(2);
try {
  const lease = getHeldLease(root, taskId, leaseId);
  const result = lockArtifact(root, artifactPath, lease);
  console.log(JSON.stringify({ ok: true, lock: result.lock }));
} catch (error) {
  console.error(JSON.stringify({ ok: false, code: error.code || "UNKNOWN", message: error.message }));
  process.exitCode = 3;
}
