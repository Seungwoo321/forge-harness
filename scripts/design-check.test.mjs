import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkDesign } from './design-check.mjs';

async function fixture(t, files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'design-contract-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, source] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), source);
  }
  return root;
}

test('duplicate conformance IDs including suffixed rows fail without claiming semantic coverage', async t => {
  const root = await fixture(t, { 'docs/spec.md': '| H-PO-07 | reviewer | T |\n| H-PO-07 | policy mutation | T |\n| H-PO-02b | A | T |\n| H-PO-02b | B | T |' });
  const result = await checkDesign(root);
  assert.equal(result.ok, false);
  assert.deepEqual(result.findings.map(row => row.id), ['H-PO-07', 'H-PO-02b']);
  assert.deepEqual(result.covers, []);
  assert.equal(result.semanticReviewRequired, true);
});

test('normative undefined IDs and missing link anchors fail while ADR history and fenced samples are ignored', async t => {
  const root = await fixture(t, {
    'docs/spec.md': '# 제품\n| H-GO-01 | criterion | T |\n[guide](guide.md#missing)\n[absent](gone.md)\nH-GO-99\n```md\n| H-GO-01 | example | T |\n[example](unused.md)\n```',
    'docs/guide.md': '# 준비\n[spec](spec.md#제품)',
    'docs/adr/0001.md': 'Previously H-GO-98 meant something else.',
  });
  const result = await checkDesign(root);
  assert.equal(result.ok, false);
  assert.deepEqual(result.findings.map(row => row.rule).sort(), ['missing-link-anchor', 'missing-link-target', 'undefined-conformance-id']);
});

test('passing structural report binds exact source bytes but makes no broad acceptance claim', async t => {
  const root = await fixture(t, { 'docs/spec.md': '# 목표\n| H-GO-01 | criterion | T |\n[목표](#목표)\n' });
  const first = await checkDesign(root);
  assert.equal(first.ok, true);
  assert.deepEqual(first.covers, []);
  assert.equal(first.semanticReviewRequired, true);
  await writeFile(path.join(root, 'docs/spec.md'), '# 목표\n| H-GO-01 | Changed behavior | T |\n');
  const second = await checkDesign(root);
  assert.equal(second.ok, true);
  assert.notEqual(first.documents[0].digest, second.documents[0].digest);
});

test('empty conformance and references outside the project cannot pass', async t => {
  const root = await fixture(t, { 'docs/spec.md': '[outside](../../outside.md#title)' });
  const result = await checkDesign(root);
  assert.deepEqual(result.findings.map(row => row.rule), ['empty-conformance-table', 'outside-project']);
});
