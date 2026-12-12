---
name: goal-block
description: Record an authorized stop and an objective resume condition.
---

# goal-block

Resolve the installed package root two directories above this skill. In the user's project cwd, run the package's `scripts/goal.mjs stop <goal-id> --state-root <state-root> --adapters <module> --request <file>` through Node. Preserve the exact state root and adapter module across calls. Read `goal show <goal-id>` through the same executable to inspect durable state.

The request contains reason, resumeCondition and approval {userInputRef,reason}. Preserve the goal and unresolved launch intent. Do not invent a successor for an external blocker or user stop. Technical unit blockers are recorded through the unit control plane so independent work may continue.
