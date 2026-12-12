# ADR 0018: Bind goal criteria to profile-specific evidence

## Status

Accepted. This decision supplements ADR 0016 and ADR 0017 for the existing `ops` and `review` process profiles. Their read-only scope and state subsets remain unchanged. ADR 0019 clarifies historical performance evidence versus current product acceptance.

## Context

An approved overall goal can include an observation or an independent review as well as implementation work. Requiring every unit to reach Accepted and Delivered invents product acceptance for profiles that deliberately have no implementation gates. Excluding those profiles from managed goals leaves valid approved work outside the continuity contract.

## Decision

- Each approved work-to-goal criterion mapping names exactly one evidence type: `acceptanceRef`, `evidenceRef: {kind:"observation",id}`, or `evidenceRef: {kind:"review",targetUnit}`. An acceptance mapping belongs to a change-producing profile, an observation mapping to `ops`, and a review mapping to `review`. Evidence types are not interchangeable.
- An observation is bound to the approved operations request's file list and exact digests. The control plane performs the E0 `file.read`, records its intent and actual result in the ledger, and stores an immutable observation artifact. It verifies the authorized path, actual bytes, and symbolic-link boundary. Arbitrary shell execution cannot declare itself E0 or manufacture an observation.
- Review completion is bound to the validated immutable StageInput and StageOutput, their target unit, head, content fingerprint, attempt, submission identity, verdict, and the receipt showing application to that exact target. The target-first lock order and idempotent submission remain in force.
- A review criterion means that the approved review was performed. Both `ship` and `fix` can fulfill that criterion. Neither proves that the target was accepted, that a product criterion passed, or that a required gate ran. Product acceptance still requires its own current evidence and review policy.
- The control plane stores the result as `profileCompletion`. A managed operations unit stays Scoped and a managed review unit stays InReview until its exact successor is verified or the entire goal's completion proof permits recipient-free closure. The supervisor applies the same immutable seal and unit-end ordering as other profiles. It never fabricates Accepted, Delivered, or gate coverage for these profiles.
- Whole-goal completion verifies every approved typed mapping against its exact original request and immutable performance evidence. Later authorized changes do not invalidate an observation or review that actually occurred on its approved snapshot. A review must match the live target when submitted and applied. Current product claims separately require acceptance evidence on current relevant inputs; historical performance never substitutes for that verification. The original ledger, review, and observation remain immutable.

## Consequences

- Managed goals can continue through legitimate observation and review units without widening their authority or bypassing successor verification.
- A completed review that finds defects can coexist with unfinished implementation work. It cannot cause a false product-complete result.
- Completion artifacts attest only to their declared evidence type and exact target. Independent semantic review remains necessary for broad design claims.
