---
name: unit
description: Start or resume one work unit through the control plane.
---

# Unit driver

Resolve this skill's installed directory first. The package root is two directories above it. In the **user's project cwd**, call `node "<package-root>/scripts/unit.mjs" unit ...`; `unit` below is that full prefix, not a PATH executable. Keep the package root separate from the project/state roots. Pass the same explicit roots and `--adapters <module>` on later calls when supplied. Show the CLI output unchanged.

## Start

1. Run `unit start <unit> --request <file>` with the request file and policy roots for this unit.
2. If the result is `POLICY_UNSET`, load `policy-setup` in `init` mode. Use the configured provider question tool for its questions and let the policy CLI validate and save the confirmed draft.
3. After policy confirmation, rerun the exact same `unit start` command and request file. The CLI resolves policy and creates the Unit Record atomically; it does not infer `goal.class` from repository clues.
4. Follow the returned profile. For changing kinds, open `unit stage open <unit> scope`. For `review`, open `unit stage open <unit> review` and submit the independent review of its target. For `ops`, run each approved observation using `unit effect <unit> --effect file.read --args <file>`; the args file contains only its approved `{id}`.

The request JSON contains `kind` and `request: {text, userInputRef}`; optional `canon` entries are `{path,digest}`. An `ops` request declares `observations: [{id,path,digest}]` with canonical absolute file paths and approved SHA-256 bytes. A `review` request identifies `targetUnit`. See the packaged `docs/getting-started.md` for a runnable first stage and adapter requirements. Do not fabricate a user-input reference or infer confirmation.

For non-interactive starts, pass `--non-interactive`. The CLI uses the configured policy or the conservative `task` default with `unconfirmed-default` provenance and does not load `policy-setup`.

## Resume

Use the Unit Record and effect ledger through the unit CLI. Do not recreate a unit with a different request under the same ID.

If a command leaves the unit `Blocked`, keep this owning session active and do not write a terminal result. Supervise the bounded resolver path, wait for its completed root-cause submission, then run `unit resume` and continue at the returned original stage in this same session.

## Managed goal delivery

When the Unit Record has `managedGoal`, complete this unit's authorized stages and call `unit finish <unit> --request <file>` with the result fields and requested delivery. Keep the exact state root and adapter module supplied by the goal supervisor. Do not supply a successor or claim whole-goal completion: the supervisor derives those from the approved goal and evidence.

The `ops` and `review` profiles finish from their verified observation or applied review results. They do not run acceptance gates or deliver changes. Their records stay Scoped or InReview until the supervisor verifies continuation and closes them. A review `fix` verdict completes the review while leaving the reviewed product unaccepted.

Submitting a handoff StageOutput saves a draft and leaves the unit Delivered. A successful delivery response can still mean that continuation is pending. Only the control plane's verified transfer result establishes unit termination; do not append a self-authored unit-end or handoff-success footer. The supervisor starts the next context, verifies receipt and work start, and publishes the result.
