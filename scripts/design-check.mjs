import { createHash } from 'node:crypto';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function prose(source) {
  let fence = null;
  return source.split('\n').map(line => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) { fence = marker; return ''; }
    if (fence) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length) fence = null;
      return '';
    }
    return line;
  }).join('\n');
}

function anchors(source) {
  const counts = new Map();
  return new Set([...prose(source).matchAll(/^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/gm)].map(match => {
    const slug = match[1].toLowerCase().replace(/<[^>]*>/g, '').replace(/[^\p{L}\p{N}\p{M}_\-\s]/gu, '').replace(/\s/g, '-');
    const count = counts.get(slug) ?? 0;
    counts.set(slug, count + 1);
    return count ? `${slug}-${count}` : slug;
  }));
}

async function documents(directory) {
  const found = [];
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...await documents(file));
    else if (entry.isFile() && file.endsWith('.md')) found.push(file);
  }
  return found;
}

export async function checkDesign(root = process.cwd()) {
  root = await realpath(root);
  const withinRoot = file => {
    const relative = path.relative(root, file);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  if (!withinRoot(await realpath(path.join(root, 'docs')))) throw new Error('docs must be inside the project');
  const files = await documents(path.join(root, 'docs'));
  const sources = new Map(await Promise.all(files.map(async file => [file, await readFile(file, 'utf8')])));
  const findings = [];
  const specPath = path.join(root, 'docs/spec.md');
  const spec = sources.get(specPath);
  const identifiers = new Map();
  if (spec === undefined) findings.push({ file: 'docs/spec.md', rule: 'missing-spec' });
  else for (const [index, line] of prose(spec).split('\n').entries()) {
    const id = /^\|\s*(H-[A-Z]+-\d+[a-z]?)\s*\|/.exec(line)?.[1];
    if (!id) continue;
    if (identifiers.has(id)) findings.push({ file: 'docs/spec.md', line: index + 1, rule: 'duplicate-conformance-id', id, firstLine: identifiers.get(id) });
    else identifiers.set(id, index + 1);
  }
  if (spec !== undefined && !identifiers.size) findings.push({ file: 'docs/spec.md', rule: 'empty-conformance-table' });
  for (const [file, source] of sources) {
    const text = prose(source);
    // ADRs retain historical identifiers; only current normative documents require current references.
    if (!path.relative(root, file).startsWith(`docs${path.sep}adr${path.sep}`)) {
      for (const match of text.matchAll(/\bH-[A-Z]+-\d+[a-z]?\b/g)) {
        if (!identifiers.has(match[0])) findings.push({ file: path.relative(root, file), rule: 'undefined-conformance-id', id: match[0] });
      }
    }
    for (const match of text.matchAll(/\[[^\]\n]*\]\((<[^>]+>|[^\s)]+)\)/g)) {
      const reference = match[1].replace(/^<|>$/g, '');
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(reference)) continue;
      const hash = reference.indexOf('#');
      const target = hash === -1 ? reference : reference.slice(0, hash);
      const fragment = hash === -1 ? '' : reference.slice(hash + 1);
      let destination;
      let anchor;
      try {
        destination = target ? path.resolve(path.dirname(file), decodeURIComponent(target)) : file;
        anchor = decodeURIComponent(fragment);
        if (!withinRoot(destination) || !withinRoot(await realpath(destination))) {
          findings.push({ file: path.relative(root, file), rule: 'outside-project', target: reference });
          continue;
        }
        if (anchor && destination.endsWith('.md') && !(await stat(destination)).isFile()) {
          throw new Error('anchor requires a document');
        }
      } catch {
        findings.push({ file: path.relative(root, file), rule: 'missing-link-target', target: reference });
        continue;
      }
      if (anchor && destination.endsWith('.md')) {
        const linked = sources.get(destination) ?? await readFile(destination, 'utf8');
        if (!anchors(linked).has(anchor)) findings.push({ file: path.relative(root, file), rule: 'missing-link-anchor', target: reference });
      }
    }
  }
  return {
    schema: 'harness.design-check/1',
    ok: findings.length === 0,
    covers: [],
    scope: ['unique-conformance-identifiers', 'defined-conformance-references', 'local-link-targets-and-markdown-anchors'],
    semanticReviewRequired: true,
    toolVersions: { node: process.version },
    documents: [...sources].map(([file, source]) => ({ path: path.relative(root, file), digest: `sha256:${createHash('sha256').update(source).digest('hex')}` })),
    conformanceCount: identifiers.size,
    findings,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await checkDesign();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
