# ADR 0017: Seal the predecessor before starting its successor

## Status

Accepted. This decision supplements ADR 0016. A verified successor receipt and actual work start still precede predecessor closure and its user-facing unit-end result.

## Context

A successor can start work in the same checkout as its predecessor. The required observation of actual successor work can therefore occur after that successor changes the checkout or advances its branch. Rechecking the predecessor against the checkout at closure mistakes legitimate successor work for an unverified predecessor change. Closing before successor start would avoid that race by violating the required handoff ordering.

## Decision

- Before successor launch, the control plane verifies the predecessor's accepted target, required gate evidence, review, acceptance criteria, and completed delivery against the current inputs. It seals the exact predecessor result before allowing the successor to mutate the checkout.
- The immutable seal contains `unit`, `accepted`, `acceptance`, `evidence`, `reviewDecision`, `delivery`, `managedGoal`, and `resultFields`. Evidence retains its original report digests, input fingerprints, and snapshot references. The managed goal release references the content-addressed unit result; a standalone handoff stores the sealed payload and digest in its handoff attempt.
- After verifying the exact successor's native goal, packet receipt, and actual work start, closure compares the predecessor record with that seal and the exact authorized goal release. It does not reinterpret the successor's current checkout as the predecessor's accepted target. Deferred criteria, final tracker projection, immutable result publication, and exact recipient guards remain required.
- A missing seal, altered sealed payload, mismatched release, or uncertain receipt prevents closure. Recovery reuses the same seal and launch intent; it never creates a replacement predecessor seal from successor-modified inputs or treats launch uncertainty as permission to launch again.
- The seal proves the predecessor's historical result. Overall goal completion separately verifies current source, configuration, commands, tool versions, and report integrity for every mapped product acceptance criterion. A later branch head alone does not invalidate a sealed historical result when its relevant verified inputs are unchanged. Changed relevant product inputs require a new verification run and new evidence before they can support completion. ADR 0019 distinguishes these current product claims from the typed historical performance evidence introduced by ADR 0018.
- Existing evidence and fingerprints are immutable. Neither closure nor goal completion rewrites old evidence to make it match current inputs.

## Consequences

- Successor work can advance the shared checkout between launch and receipt without stranding a valid predecessor. The predecessor's unit-end result still follows verified receipt and actual work start.
- A later successor change to an earlier criterion's verified inputs prevents whole-goal completion until that criterion has fresh verification. Historical unit closure cannot conceal an outstanding regression.
- Sealing adds a durable boundary before launch, not a new user-visible completion state or a weaker acceptance standard.
