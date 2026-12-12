---
name: goal-resume
description: Resume a stopped goal from its recorded work and effects.
---

# goal-resume

Resolve the installed package root two directories above this skill. In the user's project cwd, run the package's `scripts/goal.mjs resume <goal-id> --state-root <state-root> --adapters <module> --request <file>` through Node. Preserve the exact state root and adapter module across calls. Read `goal show <goal-id>` through the same executable to inspect durable state.

The request contains reason (resolution evidence) and approval {userInputRef,reason}. Use the same goal ID. Resume preserves failed attempts, uncertain effects and unfinished work; it does not create a replacement goal.

If the recorded blocker is uncertain native thread creation, use `scripts/goal.mjs recover <goal-id> --state-root <state-root> --adapters <module> --request <file>` first. The recovery request contains intentId, threadId, expectedRevision, and approval {userInputRef,reason}. The provider verifies authorization for that exact intent and existing thread, and the runtime proves the thread has no native goal or previous turns before adoption. Recovery preserves the stopped goal; resume it explicitly through the command above. Never create a replacement thread to bypass uncertainty.
