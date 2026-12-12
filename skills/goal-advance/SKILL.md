---
name: goal-advance
description: Reconcile one managed goal transition without inventing a new launch.
---

# Advance a goal

From the project cwd, invoke the installed package's `scripts/goal.mjs advance <goal-id> --state-root <state-root> --adapters <module>` through Node. Preserve the exact roots and adapter module. This operation reconciles a single durable transition and reports the resulting goal state; a successful command does not imply that the overall goal completed. Use `scripts/goal.mjs run` for persistent supervision. Never treat a pending launch, queue acknowledgement, or model final text as successful handoff.
