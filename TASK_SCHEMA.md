# Task manifest schema v2

`scripts/New-ToolTask.ps1` writes `runs/<task-id>/manifest.json` with schema v2. New tasks must pass `agent-tools tasks check <task-id>` before work starts and again before delivery.

## Required fields

| Field | Rule |
|---|---|
| `schemaVersion` | Integer `2` |
| `taskId` | Matches the run directory and `^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$` |
| `status` | `created`, `running`, `verified`, or `failed` |
| `primaryTool` | `null` while created; otherwise one of `trae`, `workbuddy`, `dsh`, `marvis`, `openclaw`, `codex` and present in `tools` |
| `tools` | Non-empty array of supported tools |
| `taskBrief` | `tasks/<task-id>.md` |
| `runDir` | `runs/<task-id>` |
| `externalSideEffects` | Boolean |
| `verification` | Array; non-empty before status becomes `verified` |
| `outputPaths` | Array of workspace-relative result paths |
| `stages` | Array of stage records |

## Lifecycle

- `created`: the brief and acceptance criteria exist; no writer has started.
- `running`: `primaryTool` is fixed; only that tool writes the target artifact.
- `verified`: independent verification entries exist with method, result, timestamp, and evidence path or command.
- `failed`: record the failure and recovery pointer in `stages`.

Use `currentStage` and `statusScope` for extra nuance. Keep business qualification inside these fields or `verification`; do not replace the canonical `status` with a free-form phrase.

## Lease layer

`agent-tools tasks claim` creates `runs/<task-id>/.lease/lease.json` by atomically creating the directory. One task has at most one active lease. The lease contains `leaseId`, `tool`, `owner`, `claimedAt`, `heartbeatAt`, `expiresAt`, and `attempt`.

- `tasks claim [task-id] --tool <tool> --owner <owner> [--lease-seconds N]` sets the manifest to `running`, fixes `primaryTool`, increments `attempts`, and returns the capability `leaseId`.
- `tasks heartbeat <task-id> --lease <id>` extends only an unexpired lease with a matching id.
- `tasks release <task-id> --lease <id>` removes the lease and returns the task to `created`.
- `tasks finish ... --status verified --evidence <text>` appends verification evidence and marks the task verified.
- `tasks finish ... --status failed --reason <text>` records the failure and marks the task failed.

Expired leases are reclaimed lazily by the next claim. The previous lease id, owner, tool, and expiry are appended to `stages` as `lease-reclaimed`. `tasks leases` never returns the capability `leaseId`; audit arguments under `--lease` are redacted.

`tasks finish --status verified` records agent-supplied evidence. It does not replace the independent verification required by `AGENTS.md`.

## Artifact ownership

Before writing a shared artifact, the lease holder registers it with:

```powershell
agent-tools artifacts lock <workspace-relative-path> --task <task-id> --lease <lease-id>
```

Artifact locks are stored under `runs/.artifact-locks/`. A lock requires an active schema v2 task lease and expires with it. `tasks heartbeat` renews related artifact locks; `tasks release` and `tasks finish` remove them.

- Paths are normalized inside the workspace. Parent/child paths conflict: locking `deliverables` also blocks `deliverables/result.md`.
- `.git`, `.lease`, `.tool-runtime`, `.artifact-locks`, `tasks/`, and traversal outside the workspace are rejected.
- `artifacts status [path]` reports owners and expiry without returning the lease capability.
- `artifacts release` requires the same task id and lease id; force-breaking an active owner is not supported.
- Expired locks remain visible as `state: expired` in read-only status and are removed lazily before the next lock attempt.

## Structured handoff

When another tool should continue the task, the current lease holder runs:

```powershell
agent-tools tasks handoff <task-id> --lease <lease-id> --to <tool> --summary "..." --next-action "..." [--question "..."] [--artifact <path>]
```

Handoff writes an immutable schema-versioned packet under `runs/<task-id>/handoffs/`, appends a manifest history entry, sets `nextTool`, changes status to `created`, clears `primaryTool`, releases the current task lease and artifact locks, and records the transfer in stages.

- Target must differ from the current tool and be present in `tools`.
- Wrong-tool claims return `TASK_ROUTED`; the routed tool claims normally and clears `nextTool`.
- The packet contains source tool/owner/attempt, target, summary, next action, optional question/artifact, timestamp, and schema version.
- The packet never contains `leaseId`. Audit arguments for summary, next action, question, evidence, and reason are redacted.
- `tasks handoffs <task-id>` reads packet history. Handoff is an audit checkpoint, not a replacement for independent verification.

## Capability registry and admission

`agents/capabilities.json` is the single source of truth for allowed task tools. Each tool entry declares roles, capabilities, control surface, startability, resource class, and `maxConcurrentTasks`. `tools/lib/task-registry.js` derives its allowed-tool set from this registry.

`agent-tools scheduler` reports active global and per-tool slots, queued tasks, active leases, artifact locks, and current machine capacity. `tasks claim` runs inside a scheduler guard and checks the global `scheduler.maxActiveLeases` plus the target tool's `maxConcurrentTasks` before creating a lease. Saturated admission returns `SCHEDULER_LIMIT` or `TOOL_CAPACITY`; expired leases do not consume slots.

## Metrics snapshot

`agent-tools metrics [--since-hours N]` is a read-only aggregation over `runs/.tool-runtime/audit.jsonl` (including rotated `.1` and `.2`) and current task manifests, leases, and artifact locks. Audit metrics report count, success/failure, failure rate, error-code counts, and p50/p95/p99 durations. Workflow metrics report canonical and legacy statuses, attempts, handoffs, verification entries, side effects, lead time where timestamps permit, active/expired leases and locks, and queued tasks.

Metrics deliberately exclude arguments, paths, prompts, evidence text, handoff content, lease ids, and other high-cardinality or sensitive fields. Missing files, corrupt lines, future timestamps, and entries outside the window are counted separately.

## GPU snapshot cache

`capacity` and `scheduler` cache only the `nvidia-smi` observation in `runs/.tool-runtime/gpu-snapshot.json`. CPU, memory, disk, leases, artifact locks, and queue state are read live. The default TTL is 15 seconds and each GPU object includes `cache.hit`, `cache.stale`, `cache.probeFailed`, `sampledAt`, `expiresAt`, `ageSeconds`, and TTL. `--refresh` bypasses a fresh entry. A failed refresh may return an expired snapshot only when marked stale.

## Recovery and maintenance

`agent-tools recover` is read-only and returns a plan with type, target, and reason. It detects expired task leases and artifact locks, operation guards older than 10 seconds, ensure locks held by dead PIDs or older than 120 seconds, and platform atomic temp files older than one hour.

`recover --apply` runs inside the scheduler admission guard. Expired task leases are changed to `created`, their own artifact locks are released, and a `lease-recovered` stage is appended. Expired artifact locks, stale guards/ensure locks, and old atomic temp files are removed. Active leases/locks, handoff packets, audit logs, valid manifests, and user artifacts are excluded. A second scan after successful recovery should report zero actions.

## Machine verification evidence

`agent-tools tasks verify <task-id> --command <command> [--cwd path] [--timeout seconds] [--label text]` runs a shell command in a workspace-contained cwd with a 1–3600 second timeout.

- Every run writes `runs/<task-id>/verifications/<timestamp>-<id>.json` and appends a `method: shell-command` entry with pass/fail, exit code, timeout, duration, and evidence path.
- Evidence separates result metadata from output: raw output is hashed, only redacted tails are stored, and command/label are redacted.
- Passing `tasks verify` returns `ok=true`; failed or timed-out verification still persists evidence and returns `ok=false`.
- A latest failed machine verification blocks `tasks finish --status verified`.
- A failed verification against an already verified task changes status to `failed`; a later passing verification restores `verified` when the failure was the machine-verification invalidation.
- Verified schema v2 tasks must contain at least one passing verification entry.

Legacy manifests without `schemaVersion: 2` remain readable. `agent-tools tasks check` reports their free-form statuses, absolute paths, missing owners, and legacy verification shapes as warnings. It does not rewrite historical evidence.
