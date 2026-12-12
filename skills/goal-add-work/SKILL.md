---
name: goal-add-work
description: Append approved work without replacing the active goal or history.
---

# goal-add-work

Resolve the installed package root two directories above this skill. In the user's project cwd, run the package's `scripts/goal.mjs add-work <goal-id> --state-root <state-root> --adapters <module> --request <file>` through Node. Preserve the exact state root and adapter module across calls. Read `goal show <goal-id>` through the same executable to inspect durable state.

The request contains expectedRevision, additional work entries, and approval {userInputRef,reason}. New unit IDs are distinct; dependencies and criterion mappings refer to the approved goal. Preserve failures, existing work, and uncertain launch intent. Do not shrink the goal or edit stored records.
