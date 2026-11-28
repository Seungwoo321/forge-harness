# 0079 — One transactional work-state authority

Fresh sessions keep model context small. A human-readable result projection does not reliably tell a successor which goal, unit, worktree, revision, owner, and effect receipts still govern it. The v1 authority is JSON and NDJSON, not Markdown; v1 also writes Markdown result projections and sends handoff packets.

## Decision

Use one local SQLite database per repository state root for v2 the current actionable state and minimum retry, safety and handoff receipts. Git commits and PRs retain the historical code trail. Reuse the existing transition and authority rules; preserve the v1 source until a verified one-writer migration and reconciliation exist. The Node runtime supplies SQLite. Do not add a daemon, a Markdown index, or another work-state authority. The target is specified in [the work-state contract](../work-state.md).

The database is not an access-control boundary against the operator or arbitrary processes. Mandatory behavior is opt-in per project or path, and requires a managed launch, a supported gateable operation surface, and runtime receipts. An installed hook is not proof that it ran or that arbitrary shell effects are blocked.

## Delivery boundary

The initial storage primitive couples one record revision to an idempotency event containing a digest, not a chronological work record. Do not route live work through it until compound transitions, bounded receipt retention, and verified storage cutover can preserve the existing retry and safety semantics.
