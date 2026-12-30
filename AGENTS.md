# Repository Rules

This repository implements the local `agent-tools` control plane for coordinating multiple local agents.

## Development workflow

1. Read `README.md`, `TASK_SCHEMA.md`, `TOOL_ROUTING.md`, and `workspace.json`.
2. For changes to tools or workflow behavior, compare at least three credible GitHub implementations first; preserve source, license, version, and adopted/rejected notes when reusing code.
3. Keep state machine transitions atomic and backward-compatible where possible.
4. Run `cd tools && npm test` after changes.
5. Run `node --check` for modified JavaScript files.
6. Do not commit `runs/`, `tasks/`, `deliverables/`, logs, secrets, handoff packets, or user data.
7. Never expose `leaseId`, tokens, private keys, or raw verification output.
8. Preserve the versioned JSON envelope `{schemaVersion, command, ok, data, warnings, meta}` and exit codes `0/1/2`.

## State boundaries

- Active task ownership: `runs/<task-id>/.lease/`.
- Artifact ownership: `runs/.artifact-locks/`.
- Handoff packets: `runs/<task-id>/handoffs/`.
- Verification evidence: `runs/<task-id>/verifications/`.
- Audit and runtime cache: `runs/.tool-runtime/`.
- Tool capabilities: `agents/capabilities.json` is the single source of truth for allowed tools and task slots.
