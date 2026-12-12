import { link, mkdir, open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { createLedgerStore, executeEffect } from './ledger.mjs';
import { goalDigest, readGoalReference } from './goal-store.mjs';
import { authorizeEffect, prepareEffect, resolvePolicy } from './policy.mjs';

const fail = message => Object.assign(new Error(message), { code: 'PROFILE_EVIDENCE_INVALID' });
let sequence = 0;
export const readOnlyProfile = record => ['ops', 'review'].includes(record?.kind);
export const readyToClose = record => record?.state === 'Delivered'
  || record?.kind === 'ops' && record.state === 'Scoped' && record.profileCompletion?.kind === 'observation'
  || record?.kind === 'review' && record.state === 'InReview' && record.profileCompletion?.kind === 'review';

export function validateObservations(observations) {
  if (!Array.isArray(observations) || !observations.length || observations.some(item => !item
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(item.id ?? '') || ['.', '..'].includes(item.id)
    || !path.isAbsolute(item.path ?? '') || path.resolve(item.path) !== item.path
    || !/^sha256:[a-f0-9]{64}$/.test(item.digest ?? '')
    || Object.keys(item).some(key => !['id', 'path', 'digest'].includes(key)))
    || new Set(observations.map(item => item.id)).size !== observations.length) {
    throw fail('ops requires distinct approved observation IDs, canonical absolute paths and SHA-256 digests');
  }
  return observations;
}

async function persist(stateRoot, unit, value) {
  const content = JSON.stringify(value);
  const digest = goalDigest(content);
  const directory = path.join(stateRoot, 'units', unit, 'observations');
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `${digest.slice(7)}.json`);
  const temporary = `${file}.${process.pid}.${++sequence}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(content); await handle.sync();
    try { await link(temporary, file); }
    catch (error) { if (error.code !== 'EEXIST' || await readFile(file, 'utf8') !== content) throw error; }
    const parent = await open(directory, 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  } finally { await handle.close(); await rm(temporary, { force: true }); }
  return { path: file, digest };
}

export async function runObservation({ stateRoot, store, unit, id, adapters, policy }) {
  const record = await store.read(unit);
  if (record?.kind !== 'ops' || record.state !== 'Scoped' || record.managedResultFields || record.handoffAttempt) throw fail('file.read requires an unfinished Scoped ops unit');
  const source = validateObservations(record.observations).find(item => item.id === id);
  if (!source) throw fail('observation ID is outside the approved request');
  const read = async () => {
    const bytes = await adapters.observation.read(source);
    if (!Buffer.isBuffer(bytes) || goalDigest(bytes) !== source.digest) throw fail('observation adapter returned different bytes');
    const evidence = await persist(stateRoot, unit, { schema: 'harness.observation/1', unit, id,
      source: { path: source.path, digest: source.digest }, value: bytes.toString('base64') });
    return { evidence };
  };
  const ledgerStore = createLedgerStore(stateRoot);
  const result = await executeEffect({ unit, effect: 'file.read', args: source, policy,
    store: { withLock: (id, action) => ledgerStore.withLock(id, ledger => store.withLock(id, async current => {
      if (current.kind !== 'ops' || current.state !== 'Scoped' || current.managedResultFields || current.handoffAttempt
        || goalDigest(current.observations) !== goalDigest(record.observations)) throw fail('observation request changed before the read');
      const resolved = resolvePolicy({ unit: current.policyOverrides ?? {}, project: current.policy ?? {} }, { nonInteractive: true });
      const authorization = authorizeEffect(resolved.policy, 'file.read');
      if (!authorization.allowed) throw Object.assign(new Error(authorization.reason), { code: 'EFFECT_DENIED' });
      return action(ledger);
    })) }, adapter: { now: adapters.now, execute: read,
      async verify() { try { return { status: 'completed', result: await read() }; } catch { return { status: 'unknown' }; } } } });
  if (!['completed', 'duplicate', 'reconciled'].includes(result.status)) return result;
  await store.update(unit, current => {
    if (current.kind !== 'ops' || current.state !== 'Scoped' || goalDigest(current.observations) !== goalDigest(record.observations)) throw fail('observation request changed during the read');
    const observations = [...(current.observationResults ?? []).filter(item => item.id !== id),
      { id, seq: result.seq, key: result.key, evidence: result.result.evidence }].sort((a, b) => a.id.localeCompare(b.id));
    return { ...current, observationResults: observations,
      profileCompletion: observations.length === current.observations.length ? { kind: 'observation', observations } : null };
  });
  return result;
}

export async function verifyProfileCompletion({ stateRoot, record }) {
  if (!readOnlyProfile(record) || !record.profileCompletion || (record.openDecisions ?? []).some(item => !item.answer)) throw fail('profile completion is missing or blocked');
  const completion = record.profileCompletion;
  if (record.kind === 'ops') {
    const approved = validateObservations(record.observations);
    if (completion.kind !== 'observation' || completion.observations?.length !== approved.length
      || new Set(completion.observations.map(item => item.id)).size !== approved.length) throw fail('every approved observation requires an actual result');
    // Completion references are stored only after the append-only result is durable.
    // Read its completed-line prefix without reversing the ledger -> unit lock order.
    const ledger = await readFile(path.join(stateRoot, 'units', record.unit, 'ledger.ndjson'), 'utf8')
      .catch(error => { if (error.code === 'ENOENT') throw fail('observation has no completed E0 ledger operation'); throw error; });
    const rows = ledger.split('\n').slice(0, -1).map(line => JSON.parse(line));
    for (const source of approved) {
      const item = completion.observations.find(result => result.id === source.id);
      const intent = rows.find(row => row.event === 'intent' && row.seq === item?.seq);
      const result = rows.findLast(row => row.event === 'result' && row.seq === item?.seq);
      if (!intent || intent.effect !== 'file.read' || intent.class !== 'E0' || intent.key !== prepareEffect('file.read', source).key
        || goalDigest(intent.args) !== goalDigest(source) || result?.key !== intent.key
        || goalDigest(result?.result?.evidence) !== goalDigest(item?.evidence)) throw fail('observation has no matching completed E0 ledger operation');
      const observed = JSON.parse(await readGoalReference(item.evidence));
      if (observed.schema !== 'harness.observation/1' || observed.unit !== record.unit || observed.id !== source.id
        || observed.source?.path !== source.path || observed.source?.digest !== source.digest
        || goalDigest(Buffer.from(observed.value ?? '', 'base64')) !== source.digest) throw fail('observation receipt does not match the approved source');
    }
    return completion.observations.map(item => ({ evidenceRef: { kind: 'observation', id: item.id }, evidence: item.evidence }));
  }
  if (completion.kind !== 'review' || completion.targetUnit !== record.targetUnit || completion.targetUnit === record.unit) throw fail('review completion has a different target');
  const input = JSON.parse(await readGoalReference(completion.input));
  const output = JSON.parse(await readGoalReference(completion.output));
  const applied = JSON.parse(await readGoalReference(completion.applied));
  const attempt = record.stages?.find(stage => stage.name === 'review')?.attempts?.find(item => item.n === completion.attempt);
  if (!attempt?.endedAt || attempt.result !== 'done' || attempt.inputDigest !== input.inputDigest
    || attempt.outputDigest !== goalDigest(output) || attempt.submissionId !== completion.submissionId
    || input.unit !== record.unit || input.targetUnit !== record.targetUnit || input.stage !== 'review'
    || input.attempt !== completion.attempt || input.head !== completion.head || input.contentFingerprint !== completion.contentFingerprint
    || output.inputDigest !== input.inputDigest || output.status !== 'done' || output.attempt !== completion.attempt
    || output.submissionId !== completion.submissionId || output.reviewedHead !== completion.head || output.verdict !== completion.verdict
    || !['ship', 'fix'].includes(output.verdict)
    || goalDigest(applied) !== goalDigest({ targetUnit: record.targetUnit, head: completion.head, contentFingerprint: completion.contentFingerprint,
      submissionId: completion.submissionId, verdict: completion.verdict, findings: output.findings })) throw fail('review proof is not bound to its applied StageOutput');
  return [{ evidenceRef: { kind: 'review', targetUnit: record.targetUnit }, evidence: completion.applied }];
}
