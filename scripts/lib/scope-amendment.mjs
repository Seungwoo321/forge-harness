import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { effectArgsDigest, verifyApprovalInput } from './approvals.mjs';
import { scopeGuard } from './checkpoint.mjs';

function reject(message, code = 'SCOPE_AMENDMENT_INVALID') {
  throw Object.assign(new Error(message), { code });
}

async function validatePaths(paths, cwd) {
  const root = await realpath(cwd);
  for (const value of paths) {
    if (typeof value !== 'string' || !value || value.includes('\\') || value.includes('\0')
      || path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || /^[A-Za-z]:/.test(value)
      || value.split('/').some(part => !part || part === '.' || part === '..')) {
      reject('scope paths must be normalized repository-relative paths or globs');
    }
    let current = root;
    for (const part of value.split('/')) {
      if (/[*?]/.test(part)) break;
      current = path.join(current, part);
      try {
        if ((await lstat(current)).isSymbolicLink()) reject('scope paths cannot traverse symlinks');
      } catch (error) {
        if (error.code === 'ENOENT') break;
        throw error;
      }
    }
  }
}

export function scopeReviewChange(record, inputRevision) {
  const amendment = (record.scopeAmendments ?? []).find(item => item.revision > inputRevision);
  if (amendment) return { scopeAmendment: amendment.id };
  const supplement = (record.scopeAmendmentSupplements ?? []).find(item => item.revision > inputRevision);
  return supplement ? { scopeAmendmentSupplement: supplement.id } : null;
}

export function assertScopeReviewFresh(record, input) {
  if (scopeReviewChange(record, input.inputRevision)) {
    reject('review input predates a scope amendment or supplement; open a fresh review', 'STAGE_STALE');
  }
}

function assertScopeChangeAllowed(record, invalidCode = 'SCOPE_AMENDMENT_INVALID') {
  if (!['Implementing', 'SelfGated', 'InReview'].includes(record.state) || record.kind === 'review') {
    reject('scope changes require an ongoing implementation unit', 'INVALID_TRANSITION');
  }
  if ((record.stages ?? []).some(stage => (stage.attempts ?? []).some(attempt => !attempt.endedAt))) {
    reject('scope changes require all original-unit stages to be submitted', 'STAGE_ALREADY_OPEN');
  }
  if (record.policy?.goal?.class === 'product-prelaunch') reject('prelaunch scope uses product ownership, not unit scope', invalidCode);
}

export async function amendScope({ store, unit, request, userInputRef, adapters, cwd }) {
  if (!request || Object.keys(request).some(key => !['id', 'expectedRevision', 'addPaths', 'reason'].includes(key))
    || typeof request.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(request.id)
    || !Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 1
    || !Array.isArray(request.addPaths) || request.addPaths.length === 0
    || new Set(request.addPaths).size !== request.addPaths.length
    || typeof request.reason !== 'string' || !request.reason.trim()
    || typeof userInputRef !== 'string' || !userInputRef.trim()) reject('scope amendment requires id, expectedRevision, addPaths, reason and user input');
  await validatePaths(request.addPaths, cwd);
  const requestDigest = effectArgsDigest({ request, userInputRef });
  const duplicate = new Error('scope amendment already recorded');
  let result;
  try { await store.update(unit, async record => {
    const previous = (record.scopeAmendments ?? []).find(item => item.id === request.id);
    if (previous) {
      if (previous.requestDigest !== requestDigest) reject('scope amendment ID already has another payload', 'SCOPE_AMENDMENT_CONFLICT');
      result = { ...previous, duplicate: true };
      throw duplicate;
    }
    if (record.revision !== request.expectedRevision) reject('scope amendment revision is stale', 'SCOPE_AMENDMENT_STALE');
    assertScopeChangeAllowed(record);
    const before = record.scopePaths ?? [];
    const after = [...new Set([...before, ...request.addPaths])];
    if (after.length === before.length) reject('scope amendment must add an authorized path');
    const authorization = { unit, userInputRef, effect: 'scope.amend', argsDigest: requestDigest, reason: request.reason };
    await verifyApprovalInput(adapters.provider, authorization);
    await validatePaths(request.addPaths, cwd);
    await validatePaths(record.changedPaths ?? [], cwd);
    for (const finding of record.findings ?? []) {
      if (finding.kind === 'scope-guard' && Array.isArray(finding.paths)) await validatePaths(finding.paths, cwd);
    }
    const resolved = [];
    const amendedAt = adapters.now();
    const findings = (record.findings ?? []).map((finding, index) => {
      if (finding.kind !== 'scope-guard' || finding.severity !== 'must-fix' || finding.resolvedAt != null
        || Object.keys(finding).some(key => !['kind', 'severity', 'paths', 'resolvedAt'].includes(key))
        || !Array.isArray(finding.paths) || finding.paths.length === 0) return finding;
      const old = scopeGuard({ goalClass: record.policy.goal.class,
        scopePaths: record.scopeAmendments?.[0]?.before ?? before, changedPaths: finding.paths });
      const checked = scopeGuard({ goalClass: record.policy.goal.class, scopePaths: after, changedPaths: finding.paths });
      if (old.finding?.paths.length !== finding.paths.length || !checked.ok) return finding;
      resolved.push({ index, digest: effectArgsDigest(finding) });
      return { ...finding, resolvedAt: amendedAt, resolutionRef: request.id };
    });
    result = { ...request, requestDigest, userInputRef, amendedAt, revision: record.revision + 1,
      before, after, resolved,
      previousReview: { verdict: record.verdict, reviewedHead: record.reviewedHead,
        reviewDecision: record.reviewDecision, accepted: record.accepted } };
    return { ...record, scopePaths: after, findings, verdict: null, reviewedHead: null, accepted: null,
      reviewDecision: record.reviewDecision ? { ...record.reviewDecision, submissionId: null } : null,
      scopeAmendments: [...(record.scopeAmendments ?? []), result] };
  }); } catch (error) { if (error !== duplicate) throw error; }
  return result;
}

export async function supplementScope({ store, unit, request, userInputRef, adapters }) {
  if (!request || Object.keys(request).some(key => !['id', 'expectedRevision', 'amendmentId', 'amendmentDigest', 'reason'].includes(key))
    || typeof request.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(request.id)
    || !Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 1
    || typeof request.amendmentId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(request.amendmentId)
    || typeof request.amendmentDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(request.amendmentDigest)
    || typeof request.reason !== 'string' || !request.reason.trim()
    || typeof userInputRef !== 'string' || !userInputRef.trim()) {
    reject('scope supplement requires id, expectedRevision, amendmentId, amendmentDigest, reason and user input', 'SCOPE_SUPPLEMENT_INVALID');
  }
  const requestDigest = effectArgsDigest({ request, userInputRef });
  const duplicate = new Error('scope supplement already recorded');
  let result;
  try { await store.update(unit, async record => {
    const amendment = (record.scopeAmendments ?? []).find(item => item.id === request.amendmentId);
    if (!amendment || effectArgsDigest(amendment) !== request.amendmentDigest) {
      reject('scope supplement target does not match the original amendment', 'SCOPE_SUPPLEMENT_TARGET_MISMATCH');
    }
    const previous = (record.scopeAmendmentSupplements ?? []).find(item => item.id === request.id);
    if (previous) {
      if (previous.requestDigest !== requestDigest) reject('scope supplement ID already has another payload', 'SCOPE_SUPPLEMENT_CONFLICT');
      result = { ...previous, duplicate: true };
      throw duplicate;
    }
    if (record.revision !== request.expectedRevision) reject('scope supplement revision is stale', 'SCOPE_SUPPLEMENT_STALE');
    assertScopeChangeAllowed(record, 'SCOPE_SUPPLEMENT_INVALID');
    await verifyApprovalInput(adapters.provider, { unit, userInputRef, effect: 'scope.supplement', argsDigest: requestDigest, reason: request.reason });
    result = { ...request, requestDigest, userInputRef, supplementedAt: adapters.now(), revision: record.revision + 1,
      previousReview: { verdict: record.verdict, reviewedHead: record.reviewedHead,
        reviewDecision: record.reviewDecision, accepted: record.accepted } };
    return { ...record, verdict: null, reviewedHead: null, accepted: null,
      reviewDecision: record.reviewDecision ? { ...record.reviewDecision, submissionId: null } : null,
      scopeAmendmentSupplements: [...(record.scopeAmendmentSupplements ?? []), result] };
  }); } catch (error) { if (error !== duplicate) throw error; }
  return result;
}
