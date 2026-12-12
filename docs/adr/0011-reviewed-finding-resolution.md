# Reviewed finding resolution

## Context

Review submissions append findings. A later ship verdict does not prove which historical findings were repaired, so unresolved must-fix findings correctly continue to block acceptance. Scope corrections own only generated scope findings; they cannot resolve reviewer-authored product defects.

## Decision

`unit finding resolve` resolves an explicit batch of reviewer-authored review or product coverage findings. The request binds the target revision, original finding indexes and full digests, current head and content fingerprint, completed ship review input/output, reviewer identity and independent verification report bytes. The existing trusted `provider.verifyUserInput` must verify the exact request authorization, actual reviewer identity, independence from every implementation author, and evidence demonstrating every requested fix. A declared reviewer, user-role relay or report alone is not authority.

Both same-unit and separate review stages use their actual stored attempts and input plus the original digest-matching output. No historical actor identity is synthesized. Scope freshness checks still apply, including when acceptance rewrites reviewDecision without a submission ID. Resolution requires no open target or review stages and a current ship verdict; the review submission ID is checked when present.

The atomic Unit Record update adds resolvedAt/resolutionRef and an append-only findingResolutions receipt. It preserves original finding bodies, stages, evidence, failures and budgets. Exact replay returns the original receipt without another mutation or approval; conflicting replay and stale revision fail. All requested findings validate before any write. Live source and review/report digests are checked again after authorization. Acceptance remains a separate public operation with its existing checks.

## Alternatives

Ignoring historical findings, replacing them or treating ship as implicit resolution loses the exact repair and authority boundary. A general finding editor or a new authorization framework adds unnecessary scope. Generated scope/coverage/shared-path blockers retain their existing owners.
