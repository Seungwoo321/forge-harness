# Transactional work state

SQLite is the authority for the actionable current work snapshot: goal and phase, open issues and blockers, active decisions, current evidence, ownership, and the next gap to the design target. Git commits and PRs carry historical code and review context; do not duplicate that history in the database or inject it into model sessions. Keep only machine events and receipts needed for idempotence, in-flight recovery, and narrow safety audit. Retention and compaction follow the rules below. Larger current evidence can remain in managed immutable storage: SQLite owns its reference and digest. Design documents remain Markdown; generated Markdown and human reports are projections, never required by a receiving session. A repository and its worktrees share one state database. Do not share it over a network filesystem or use it as a cross-machine coordination service.

## Transactions and migration

- Each mutation commits the next record revision and its machine receipt in one SQLite transaction. A transition spanning custody and an effect or receipt commits the related records and receipts together. An explicit expected revision prevents stale writers; retries use a stable operation ID and must match the original input. A bounded busy wait fails without changing ownership. These rules do not replace existing scope, effect, review, or delivery authorization.
- External effects still record intent before execution, then record submission and result. Reconciliation observes uncertainty under the original idempotency key; it never relaunches on elapsed time alone.
- A migration explicitly fences all v1 writers, captures and verifies the source manifest, preserves a recoverable backup, imports data with exact revisions and effect/receipt identities, and validates record and relationship parity before committing the v2 authority. Interrupted migrations are idempotent against the same fingerprint. Neither mode may write the other mode's state. Do not resume file-mode writers against a stale copy after v2 writes; recover from a verified database backup or an explicit reverse export after reconciliation.
- The SQLite backend requires Node 22.15 or later in the Node 22 line, or Node 24 and later, for no-create SQLite URI open semantics. Databases have a format identity and schema version. Unsupported, unreadable, or inconsistent state does not silently create a replacement. Initializing storage is an explicit action, not a side effect of status or a hook. A failed initialization does not grant authority to an incomplete database.

## Session lifecycle and enforcement

After verified close has recorded the completed unit and its proof, compare observable product behavior at the latest authoritative base with the current To-Be snapshot. Select the next unfinished, actionable gap; do not hand off the completed task itself. If no actionable gap remains or the remaining work is genuinely blocked, park or finish the goal with its reason and do not launch an empty session. Recovery of an interrupted, unfinished unit is separate and reconstructs that unit’s current state without reopening completed work.

Before creating a successor, atomically upsert the selected job in SQLite with its stable job ID, canonical To-Be document path and anchor plus revision, baseline ref and exact commit SHA, observable gap and evidence references, authorized scope, acceptance checks, dependencies, and ownership. Bind a stable launch operation ID to that exact job revision and commit the job and launch intent together before invoking the external launcher. Revalidate the authoritative base and To-Be revision immediately before launch; on drift, reread and re-evaluate the gap and update the job under its revision fence before making a new attempt. An unresolved launch is reconciled under its original operation ID before another launch is allowed. A success or retry of the same registration cannot create duplicate jobs or launch duplicate successors.

Start a fresh model session rather than compacting or resuming the previous session. On a fresh launch, the startup hook builds and injects one bounded packet from SQLite, only for the stored job bound to that startup receipt, never an inferred task or an uncommitted selection: repository/worktree and base, goal and chosen unit, current state and revision, authorized scope, actionable open issues and decisions, current evidence or unresolved-effect references, and next gap/action. The packet is a projection of the current snapshot, not an extract of historical events or a predecessor completion summary. A completed dependency may enter only as a required fact or verification reference. Persist a SQLite receipt, inspectable by the operator through a read-only status projection, binding the observed runtime, distinct former and successor session IDs, injected unit ID and revision, rendered packet byte count and digest, and the acknowledgment status. A status view may show a minimal redacted packet preview; it does not store or expose the full prompt, transcript, or secrets. Acknowledgment is explicit and is not task completion. Neither the launcher nor the hook creates Markdown handoff files. The finalizer closes a former owner only under the existing surviving-process and recipient verification rules.

The effective policy can disable enforcement (default), require it across the selected project, or require it under explicit repository-relative scopes. Path matching uses canonical worktree identity and fails closed on ambiguous scope for managed write operations. Loading a hook is not enough: the launcher verifies host support and hook trust before starting a mandatory session, and a supported mutating command is denied unless the work state, active binding, handoff receipt, and scope are valid. Store failure produces an explicit denial, not an empty permissive response.

Host hooks are not a universal sandbox. A host can permit calls after a hook error, and shell continuations or unsupported tools need not fire hooks. A mandatory mode is offered only for an adapter with a verified fail-closed write boundary for its supported paths; unsupported writes are excluded or denied by the managed launcher and sandbox. Read-only diagnostics remain available. Host configuration and consent are not inferred from repository policy.

## Session adapters and rollout

All eligible runtimes use the same SQLite job, ownership, and acknowledgment protocol. An adapter is eligible only when it can independently prove the selected runtime, account, worktree, trusted startup hook, and receipt; one adapter's receipt is not substituted for another.

| Runtime | Startup and acceptance |
| --- | --- |
| cmux / Orca terminal | The terminal adapter starts a fresh model session and records its exact identity and SQLite startup acknowledgment. Observe both real terminal visibility and the receipt. |
| Codex desktop / local | The native adapter uses the official App Server `thread/start`, not resume or fork. Verify that the actual desktop user sees the new thread and that the new thread acknowledges the SQLite packet via its startup hook. Do not assume a separate App Server shares Desktop's process, account, visibility, hooks, or configuration. If this binding cannot be verified, do not transfer ownership. |
| Codex Cloud | Dot's independent orchestration remains separate until a documented, supported Cloud lifecycle and durable state boundary are proven end to end. Do not mount the Mac database over a network filesystem or send it to untrusted endpoints. |

Release only after migration, enforceable adapter behavior, recovery, and the end-to-end acceptance below are verified for every advertised environment. Then update real installations and verify the active version and one actual fresh handoff; remove only identified obsolete versions, after successful verification and without deleting any durable database or rollback input. Use the actual Cotula local development environment as a separate dogfood verification, not as a dependency of the product. Record only confirmed defects with reproducible evidence, fix and revalidate them in the harness, and re-release and reverify the updated installation. Preserve the distinction between a local dogfood observation, a verified fix, and a published and installed release.

## Configuration

Resolve `workState` in the Work Policy, not in ephemeral scratch or a session's chat history. First-major defaults:

| Key | Default | Configurable behavior |
| --- | --- | --- |
| `enforcement.mode` | `off` | `off`, `project`, or `scoped`; direct commands are never treated as managed solely because a plugin is installed. |
| `enforcement.paths` | `[]` | Non-empty canonical repository-relative directory scopes are required for `scoped`; forbidden for `off` or `project`. |
| `startup.maxPacketBytes` | `4096` | UTF-8 bytes. Use compact references before failing; never truncate required identity, revision, scope, or next action. |
| `startup.timeoutMs` | `3000` | Managed startup deadline for reading state, composing the packet, and verifying the handshake; timeout does not admit writes. |
| `storage.busyTimeoutMs` | `750` | Bounded SQLite lock wait, from 0 to 5000 milliseconds. |
| `storage.maxBusyRetries` | `2` | Bounded retries of a verified lock-contention result with the same operation ID; never retry an uncertain external effect. |
| `retention.replayDays` | `30` | Configurable replay window beginning after terminal reconciliation and handoff/ownership verification when applicable. This is a minimum before eligibility, not an expiration for live evidence. |
| `cleanup.afterVerifiedClose` | `true` | Run a bounded retention sweep after verified close. |
| `cleanup.intervalHours` | `24` | Maintenance sweep interval; zero disables periodic sweeps without disabling explicit dry runs. |
| `cleanup.maxRows` | `100` | Positive maximum rows per maintenance or after-close sweep. |

Resolve account defaults, trusted workspace, and project values in increasing precedence, following [Work Policy §5.2](spec.md#52-work-policy-필드); explicitly confirmed user changes update the appropriate persistent policy. Database-wide settings resolve once per repository, not independently per worktree or unit. A unit or transient session cannot turn off an inherited mandatory write gate, shorten retention, or change a bound session's execution rules. Validate field types, finite integer bounds, known keys and modes, and canonical scope paths before activation. Reject conflicting path settings, path escape, malformed values or ambiguous provenance; do not silently fall back to off in a mandatory project. Expose effective values and their provenance through the policy resolver without opening the database for writes. Legacy workspace policies in `.local` are migration inputs only, not a durable v2 destination.

Integrity guarantees are not knobs: atomic transactions, expected revision, receipt identity, proof before writes or ownership transfer, no retired-operation replay, and protection of unresolved or referenced evidence remain mandatory. Setting values controls timing and where mandatory behavior applies, never whether an integrity check can be bypassed.

## Retention and compaction

| Class | Retention rule |
| --- | --- |
| Current actionable state | Upsert issue, goal, revision, decision, and verification evidence by stable identity. Project only the active unit and its current dependencies. |
| Active or referenced inputs | Preserve unresolved effects, active ownership leases, pending handoffs, and pinned evidence. Time alone does not expire them while unresolved or referenced. |
| Terminal replay or deduplication receipt | Keep the minimum receipt through a configurable replay window, and until the effect is reconciled, handoff and owner verification are complete where applicable, and no live record references it. |
| Expired terminal generation | Reclaim only after a durable generation/sequence fence or a compact tombstone makes every retired operation ID ineligible for execution. Absence of a receipt is not permission to run a retired operation again. |

Run eligibility cleanup after successful unit close and in bounded daily or explicit maintenance batches. Provide a dry run, deletion counts by class, and a summary of ineligible records. Do not perform full cleanup at every startup or delete arbitrary filesystem paths. Retention is independent of temporary artifact cleanup.

## Scratch and acceptance

`.local` is discardable, recreatable scratch, not a durable record, handoff, or evidence store. Keep large retained immutable evidence in explicit managed retention outside `.local`, with digest and reference in SQLite. Completion or recovery cleans only finite, known owned temporary output whose success or expiry is verified; never blanket-delete scratch or legacy data. Migration preserves the former authority and any still-needed evidence until verified.

Product acceptance observes two actual independent model sessions with distinct IDs and matches the startup hook injection against the operator-visible SQLite receipt (unit, revision, byte count, digest, and acknowledgment). It verifies no context compression or conversation resume was used and no Markdown handoff or `.local` state was read or written to transfer work. It proves the SQLite job and launch intent exist before any session creation, source drift forces reselection without duplicate registration or launch, an empty or blocked plan never starts a session, and the previous completed task/event marker is absent while a needed prerequisite fact can be linked, and confirms no per-unit `.local` growth after success. Exercise interruption before and after submission, and verify crash-safe retries neither duplicate custody/effects nor erase retained evidence. Prove that unresolved and pinned records survive a retention run, eligible terminal receipts are reclaimed in a bounded batch, replay of a reclaimed operation remains denied, and both prompt size and managed disk use stay bounded.

See [the authority decision](adr/0079-sqlite-work-state.md). The [file-format compatibility contract](spec.md) describes the existing lifecycle semantics, which remain applicable when the storage representation changes.
