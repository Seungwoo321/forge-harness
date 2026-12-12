---
name: goal-run
description: Run the persistent supervisor until the overall goal completes or explicitly stops.
---

# goal-run

Resolve the installed package root two directories above this skill. In the user's project cwd, run the package's `scripts/goal.mjs run <goal-id> --state-root <state-root> --adapters <module>` through Node. Preserve the exact state root and adapter module across calls. Read `goal show <goal-id>` through the same executable to inspect durable state.

The supervisor owns the managed loop outside each worker turn. It observes native goals and starts each next context, confirms receipt and actual work start, and only then publishes the prior unit end. Run in a process that survives worker turns. Use the approved goal's provider/model/effort and configured runtime adapters. Do not turn a unit result or a worker's final text into goal completion; Blocked supervision continues observing recovery. Honor user stop. The captured runtime owns terminal output; direct unmanaged terminal text is not enforcement evidence.
