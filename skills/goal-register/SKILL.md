---
name: goal-register
description: Register an approved overall goal through the public control plane.
---

# goal-register

Resolve the installed package root two directories above this skill. In the user's project cwd, run the package's `scripts/goal.mjs create <goal-id> --state-root <state-root> --adapters <module> --request <file>` through Node. Preserve the exact state root and adapter module across calls. Read `goal show <goal-id>` through the same executable to inspect durable state.

The request contains id, objective, criteria [{id,text}], work [{unit,cwd,request:{path,digest},packet:{path,digest},criteria,dependsOn:[]}], policy, and approval {userInputRef,reason}. Each work criterion has goalCriterion and exactly one of acceptanceRef, evidenceRef:{kind:'observation',id}, or evidenceRef:{kind:'review',targetUnit}. Review evidence proves the independent review; it does not replace product acceptance. Every file reference is immutable. The configured provider verifies the exact user authorization. Do not infer approval or modify goal state files.
