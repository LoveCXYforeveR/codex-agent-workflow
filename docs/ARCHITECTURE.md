# Architecture

## Layers

1. **Entry layer** — `agent-tools` validates options and returns a versioned JSON envelope.
2. **Control layer** — task registry, leases, artifact locks, handoff routing, scheduler admission, verification and recovery.
3. **Adapter layer** — TRAE HTTP bridge, CDP tools, OpenClaw gateway and local Codex scripts.
4. **Evidence layer** — sanitized audit, metrics, verification files and process-supervised application logs.

## State machine

```text
created → claim → running → finish → verified
                    ├──────────────→ failed
                    ├─ handoff ─────→ created + nextTool
                    └─ release ─────→ created
```

Expired leases and artifact locks are reclaimed lazily. `recover --apply` performs the same cleanup explicitly after reviewing a dry-run plan.

## Concurrency

- One task lease per task: atomic `.lease` directory + millisecond `.lease.guard`.
- One writer per artifact path or parent/child subtree: `runs/.artifact-locks/`.
- Global and per-tool admission: `runs/.scheduler.guard` plus capability registry limits.
- Process starts: per-tool ensure locks and supervised detached process trees.

## Evidence and privacy

- Audit entries contain sanitized arguments and result metadata only.
- Verification files store exit/timeout/duration, output hashes, and redacted tails.
- Handoff packets exclude lease capabilities.
- Logs are redacted in the supervisor process and rotated at a bounded size.

## No external daemon

The platform is intentionally file-backed. It does not require Redis, PostgreSQL, a message broker, a web server, or a resident scheduler.
