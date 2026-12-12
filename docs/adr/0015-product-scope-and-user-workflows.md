# ADR 0015: Forge Harness product scope and user workflows

## Status

Accepted. This decision records the product direction reflected in `docs/goals/forge-harness.md` and `docs/spec.md`. ADR 0016 supersedes the same-session continuation rule at completed unit boundaries.

## Context

Forge Harness needs one complete product target that explains who uses it, what work it owns, how a goal moves through implementation and verification, and when a session continues or transfers custody. A collection of stage and adapter contracts alone does not describe that product. External application architecture and a particular storage implementation do not define Forge's product boundary.

## Decision

- Forge is a developer-workflow plugin for Codex and Claude Code. Its primary interaction surfaces are provider skills and the public CLI; the selected host supplies model access and native goal capabilities.
- Forge owns the lifecycle of an approved development goal and its work units: scope, implementation, verification, independent review when policy requires it, acceptance, authorized delivery, recovery, progress reporting, and session custody.
- The user owns product meaning, goal approval, policy, authority, and decisions reserved for a human. Forge records approved project canon as references and does not replace project design documents or infer approval from an agent's output.
- A managed session owns an agreed scope and may complete multiple units while that scope, authority, and implementation responsibility remain unchanged. A verified handoff occurs only when custody actually changes. Goal completion and recipient-free stops do not invent a successor.
- Git, gates, trackers, repositories, and session runtimes connect through explicit adapters. Forge uses host-supported goal and session capabilities and fails closed when a requested capability cannot be verified.
- No external application, plugin-selection service, or particular database is a Forge requirement or source of product authority.

## Consequences

- The product specification describes complete user journeys and their normal, blocked, stopped, recovery, continuation, and handoff outcomes before detailing the control-plane contracts.
- Product-level acceptance is based on observable user outcomes and evidence. A structural document check cannot by itself establish behavioral completeness.
- Implementation choices remain subordinate to the approved product specification and require a separately recorded decision when they change user-visible behavior or authority.
