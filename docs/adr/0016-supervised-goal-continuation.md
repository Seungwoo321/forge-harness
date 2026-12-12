# ADR 0016: Supervised goal continuation across unit boundaries

## Status

Accepted. This decision supersedes the same-session continuation rules in ADR 0014 and ADR 0015 at a completed unit boundary. ADR 0014's goal binding, durable state, exact receipt, and fail-closed transfer requirements remain in force.

## Context

A unit can be marked complete while the user's overall goal still has approved work. If continuation depends on the model choosing to call another skill, a final response can say that the unit ended and leave the goal unfinished. A prompt or hook alone cannot own or guarantee the next execution.

## Decision

- A persistent goal supervisor outside the model turn owns the managed goal until it is Completed or explicitly Stopped. The public `goal run` entrypoint starts or resumes that supervisor from durable goal state.
- A completed unit is an internal event, not a user-facing terminal outcome. The supervisor records the unit result, derives the next authorized work from the approved goal, and starts a fresh managed context for it without waiting for the finishing model to request continuation.
- The managed runtime withholds a model turn's terminal response while the goal is incomplete. It releases a unit-end/transfer result only after the successor's receipt and work start are verified; otherwise it releases only a genuine goal completion or a recorded blocker/stop.
- Before releasing the prior context or declaring the transition complete, the supervisor verifies the successor's exact native goal, session identity and incarnation, packet receipt, and actual work start. It retains the same idempotency intent across uncertainty and observes before retrying.
- When the supervisor or host process restarts, it resumes from the goal revision, unit record, and effect ledger. It does not infer progress from conversation text or duplicate a possibly submitted launch.
- Only overall goal completion or an explicit blocker, user stop, or external dependency may end the supervisor loop. A blocker records the outstanding work, reason, and objective resume condition. A completed unit alone never emits the session-ending "unit ended" result.
- The supervisor is the enforcement boundary. Skills and prompts describe work; hooks may wake or notify the supervisor but are not the sole continuation mechanism. The host adapter must observe turn completion and control release of the terminal response. A host/runtime without that capability, a verifiable supervisor, and a native session adapter cannot claim continuous managed execution and must stop with a recorded capability blocker.

## Consequences

- Every transition to another unit starts a fresh execution context while retaining the same overall goal and immutable handoff packet. Goal completion and recipient-free stops do not create a successor.
- Unit acceptance and goal completion are separate observable events. User-facing completion is emitted only after the goal's completion criteria and outstanding-work checks pass.
- Interruption between delivered work and verified successor receipt is recoverable by restarting the supervisor; interruption after launch intent is resolved by observing that same intent. Required successor receipt precedes unit closure.
- Automatic continuation remains within the user's approved scope and policy. New product decisions or authority are not invented by the supervisor.
