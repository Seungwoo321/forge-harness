# ADR 0019: Clarify authorization and evidence meaning

## Status

Accepted. This decision clarifies the existing restoration and finding-resolution rules and the typed evidence contract in ADR 0018. It does not grant additional authority or weaken current product acceptance.

## Context

Independent review found three ambiguous contracts: mentioning Git could be mistaken for restoration authority; historical findings could prevent the new ship review required to resolve them; and a normal successor change could invalidate proof that an earlier observation or review actually occurred.

## Decision

- Restoration requires explicit user approval of the exact target, reference state, and scope of discarded changes. A mention of Git is not approval. Read-only historical inspection grants no authority to discard current work.
- A review submission containing its own unresolved must-fix finding cannot declare ship. Unresolved findings from earlier submissions instead block acceptance until their explicit, verified resolution. A new matching ship review is preserved so that it can supply the resolution evidence; ship alone does not resolve historical findings.
- An observation or review `evidenceRef` proves performance on the exact approved historical snapshot. The original request digest and actual E0 ledger/observation, or the validated review input/output and target-application receipt, remain immutable and verifiable. A later authorized successor change does not erase that historical fact.
- A review must still match the live target when submitted and applied. The historical proof exemption cannot admit a stale submission or an unverified application.
- Claims about the current product use `acceptanceRef` and current gate inputs. Historical observation or review performance cannot replace those claims, even when the review verdict is ship. Changed relevant product inputs require fresh verification.

## Consequences

An approved observation followed by implementation can complete without pretending the initial observation describes the final product. Finding repair can obtain a new ship review while historical acceptance blockers remain enforced. Every destructive recovery retains an explicit authorization boundary.
