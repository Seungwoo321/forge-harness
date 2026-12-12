import { effectArgsDigest, verifyApprovalInput } from './approvals.mjs';
import { createLedgerStore } from './ledger.mjs';
import { validatePolicy } from './policy.mjs';
import { transitionRecord } from './unit-state.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code });

export async function changeUnitPolicy({ stateRoot, store, unit, request, userInputRef, adapters }) {
  if (!request || typeof request !== 'object' || Array.isArray(request)
    || Object.keys(request).some(key => !['id', 'expectedRevision', 'reason', 'delivery', 'review'].includes(key))
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(request.id ?? '')
    || !Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 1
    || typeof request.reason !== 'string' || !request.reason.trim()
    || typeof userInputRef !== 'string' || !userInputRef.trim()
    || Object.hasOwn(request, 'delivery') === Object.hasOwn(request, 'review')) {
    throw fail('POLICY_CHANGE_INVALID', 'policy change requires id, expectedRevision, reason, user input and exactly one delivery or review value');
  }
  const field = Object.hasOwn(request, 'delivery') ? 'delivery' : 'review';
  const after = request[field];
  if (field === 'delivery' && !['none', 'commit', 'push', 'pr', 'merge'].includes(after)) {
    throw fail('POLICY_CHANGE_INVALID', 'delivery must name a supported delivery level');
  }
  if (field === 'review' && (!after || Object.keys(after).length !== 3
    || !['mode', 'by', 'triggers'].every(key => Object.hasOwn(after, key)))) {
    throw fail('POLICY_CHANGE_INVALID', 'review changes require the complete mode, by and triggers policy');
  }
  try { validatePolicy({ [field]: after }); }
  catch (error) { throw fail('POLICY_CHANGE_INVALID', error.message); }
  const requestDigest = effectArgsDigest({ request, userInputRef });
  const duplicate = new Error('policy change already recorded');
  let result;
  try {
    await createLedgerStore(stateRoot).withLock(unit, async ledger => {
      const rows = await ledger.read();
      await store.update(unit, async record => {
        const prior = (record.policyChanges ?? []).find(item => item.id === request.id);
        if (prior) {
          if (prior.requestDigest !== requestDigest) throw fail('POLICY_CHANGE_CONFLICT', 'policy change ID already has another request');
          result = { ...prior, duplicate: true };
          throw duplicate;
        }
        if (record.revision !== request.expectedRevision) throw fail('POLICY_CHANGE_STALE', 'policy change revision is stale');
        if (!['SelfGated', 'Accepted'].includes(record.state)) throw fail('INVALID_TRANSITION', 'policy changes require a submitted SelfGated or Accepted unit');
        if ((record.stages ?? []).some(stage => (stage.attempts ?? []).some(attempt => !attempt.endedAt))) {
          throw fail('STAGE_ALREADY_OPEN', 'submit the open stage before changing policy');
        }
        if (record.deliveryPlan || record.sessionFinalization || record.handoffAttempt || record.pendingCompletion || record.terminalProjection) {
          throw fail('POLICY_CHANGE_PENDING', 'an existing delivery or completion plan prevents policy changes');
        }
        if (rows.some(row => row.event === 'intent' && !rows.some(item => item.event === 'result' && item.seq === row.seq && item.key === row.key))) {
          throw fail('EFFECT_UNCERTAIN', 'reconcile uncertain effects before changing policy');
        }
        const before = record.policy?.[field];
        if (effectArgsDigest(before ?? null) === effectArgsDigest(after)) throw fail('POLICY_CHANGE_INVALID', 'policy change must change the selected value');
        const authorization = { unit, effect: 'policy.change', userInputRef, argsDigest: requestDigest, reason: request.reason,
          field, before: field === 'review' ? JSON.stringify(before ?? null) : before ?? 'none',
          after: field === 'review' ? JSON.stringify(after) : after };
        await verifyApprovalInput(adapters.provider, authorization);
        const policy = { ...record.policy, [field]: structuredClone(after) };
        validatePolicy(policy);
        result = { ...request, requestDigest, userInputRef, field, before, after, authorization,
          changedAt: adapters.now(), revision: record.revision + 1,
          previousPolicy: record.policy, previousPolicySources: record.policySources ?? {},
          previousOverrides: { unit: record.policyOverrides ?? {}, user: record.userOverrides ?? {} },
          previousAcceptance: record.accepted ?? null,
          previousReview: { verdict: record.verdict ?? null, reviewedHead: record.reviewedHead ?? null, decision: record.reviewDecision ?? null } };
        const sourceFields = field === 'review' ? ['review.mode', 'review.by', 'review.triggers'] : ['delivery'];
        const updated = { ...record, policy, policyOverrides: { ...record.policyOverrides, [field]: structuredClone(after) },
          userOverrides: { ...record.userOverrides, [field]: structuredClone(after) },
          policySources: { ...record.policySources, ...Object.fromEntries(sourceFields.map(key => [key, 'user'])) },
          accepted: null, verdict: null, reviewedHead: null, reviewDecision: null, deliveryResult: null,
          policyChanges: [...(record.policyChanges ?? []), result] };
        return updated.state === 'SelfGated' ? updated : transitionRecord(updated, 'SelfGated');
      });
    });
  } catch (error) { if (error !== duplicate) throw error; }
  return result;
}
