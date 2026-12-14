import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as fs } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inspect, searchManifest, findChunk, verifyManifest, loadManifest } from '../src/index.js';
import { listSourceFiles } from '../src/fs.js';

const fixture = path.resolve('fixtures/sample');

test('inspect builds a deterministic manifest from fixtures', async () => {
  const manifest = await inspect({ input: fixture });
  assert.equal(manifest.version, 1);
  assert.equal(manifest.generatedAt, '1970-01-01T00:00:00.000Z');
  assert.equal(manifest.stats.sourceCount, 3);
  assert.ok(manifest.stats.chunkCount >= 6);
  assert.ok(manifest.chunks.every((chunk) => chunk.citation.startLine >= 1));
  assert.ok(manifest.chunks.some((chunk) => chunk.text.includes('No telemetry')));
});

test('inspect include patterns filter directory and single-file inputs', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-include-'));
  try {
    await writeFile(path.join(tmp, 'notes.md'), '# Notes\n');
    await writeFile(path.join(tmp, 'session.json'), JSON.stringify({ content: 'json' }));
    await writeFile(path.join(tmp, 'events.jsonl'), `${JSON.stringify({ content: 'jsonl' })}\n`);

    assert.deepEqual((await inspect({ input: tmp, include: ['*.md'] })).sources.map((source) => source.relativePath), ['notes.md']);
    assert.deepEqual((await inspect({ input: tmp, include: ['*.json', '*.jsonl'] })).sources.map((source) => source.relativePath), ['events.jsonl', 'session.json']);
    assert.equal((await inspect({ input: tmp, include: [] })).stats.sourceCount, 0);
    assert.equal((await inspect({ input: path.join(tmp, 'notes.md'), include: ['*.md'] })).stats.sourceCount, 1);
    assert.equal((await inspect({ input: path.join(tmp, 'notes.md'), include: ['*.json'] })).stats.sourceCount, 0);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('inspect follows directory symlinks once and avoids cycles', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-symlinks-'));
  const root = path.join(tmp, 'input');
  const external = path.join(tmp, 'linked');
  try {
    await mkdir(root);
    await mkdir(external);
    await writeFile(path.join(external, 'linked.md'), '# Linked\n');
    await writeFile(path.join(root, 'local.md'), '# Local\n');
    try {
      await fs.symlink(external, path.join(root, 'alias-one'), 'dir');
      await fs.symlink(external, path.join(root, 'alias-two'), 'dir');
      await fs.symlink(root, path.join(external, 'cycle'), 'dir');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') {
        t.skip('directory symlinks are unavailable');
        return;
      }
      throw error;
    }

    const files = await listSourceFiles(root);
    assert.deepEqual(files, [path.join(root, 'alias-one', 'linked.md'), path.join(root, 'alias-two', 'linked.md'), path.join(root, 'local.md')]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('inspect preserves single-file paths in sources and citations', async () => {
  const input = path.join(fixture, 'notes.md');
  const manifest = await inspect({ input });

  assert.equal(manifest.sources[0]?.relativePath, 'notes.md');
  assert.ok(manifest.chunks.length > 0);
  assert.ok(manifest.chunks.every((chunk) => chunk.sourcePath === 'notes.md'));
  assert.ok(manifest.chunks.every((chunk) => chunk.citation.sourcePath === 'notes.md'));
  assert.equal((await verifyManifest(manifest)).ok, true);
});

test('multiline JSON transcript chunks cite their individual content boundaries', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-json-lines-'));
  try {
    const input = path.join(tmp, 'transcript.json');
    const content = 'first line\nsecond line\nthird line';
    const source = JSON.stringify({ messages: [{ role: 'user', content }] }, null, 2);
    await writeFile(input, source);
    const manifest = await inspect({ input, maxChunkLines: 1 });
    assert.equal(manifest.chunks.length, 3);
    const expected = ['first line', 'second line', 'third line'];
    for (const [index, text] of expected.entries()) {
      const chunk = manifest.chunks[index]!;
      const start = source.indexOf(text);
      assert.equal(chunk.text, text);
      assert.equal(chunk.citation.startOffset, Buffer.byteLength(source.slice(0, start)));
      assert.equal(chunk.citation.endOffset, Buffer.byteLength(source.slice(0, start + text.length)));
      assert.equal(chunk.citation.startLine, source.slice(0, start).split('\n').length);
      assert.equal(chunk.citation.endLine, chunk.citation.startLine);
      assert.equal(chunk.sha256, (await import('../src/hash.js')).sha256(text));
    }
    assert.equal((await verifyManifest(manifest)).ok, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('inspect extracts roles from json transcripts', async () => {
  const manifest = await inspect({ input: fixture });
  const branchChunk = manifest.chunks.find((chunk) => chunk.text.includes('branch protection blocker'));
  assert.equal(branchChunk?.role, 'user');
  assert.equal(branchChunk?.createdAt, '2026-05-04T09:05:00Z');
});

test('search finds cited deployment decisions', async () => {
  const manifest = await inspect({ input: fixture });
  const results = searchManifest(manifest, 'deployment decision', 3);
  assert.ok(results.length > 0);
  assert.match(results[0]!.chunk.text, /deployment decision|Decision:/i);
  assert.ok(results[0]!.chunk.citation.sourcePath);
});

test('findChunk resolves exact ids and unique hash prefixes', async () => {
  const manifest = await inspect({ input: fixture });
  const first = manifest.chunks[0]!;
  assert.equal(findChunk(manifest, first.id)?.id, first.id);
  assert.equal(findChunk(manifest, first.sha256.slice(0, 12))?.id, first.id);
  assert.equal(findChunk(manifest, 'missing'), undefined);
});

test('findChunk rejects ambiguous hash prefixes without shadowing exact ids', async () => {
  const manifest = await inspect({ input: fixture });
  const [first, second] = manifest.chunks;
  assert.ok(first && second);
  const ambiguous = {
    ...manifest,
    chunks: [
      { ...first, sha256: 'abc111' },
      { ...second, id: 'abc', sha256: 'abc222' },
    ],
  };
  assert.equal(findChunk(ambiguous, 'abc')?.id, 'abc');
  assert.throws(() => findChunk({ ...ambiguous, chunks: ambiguous.chunks.map((chunk, index) => index === 1 ? { ...chunk, id: 'other' } : chunk) }, 'abc'), /ambiguous chunk hash prefix: abc matches 2 chunks/);
});

test('verify rejects malformed citation offsets', async () => {
  const manifest = await inspect({ input: fixture });
  const first = manifest.chunks[0]!;
  for (const offsets of [{ startOffset: -1, endOffset: first.citation.endOffset }, { startOffset: first.citation.endOffset, endOffset: first.citation.startOffset }, { startOffset: first.citation.startOffset, endOffset: Number.MAX_SAFE_INTEGER }]) {
    const malformed = { ...manifest, chunks: manifest.chunks.map((chunk) => chunk.id === first.id ? { ...chunk, citation: { ...chunk.citation, ...offsets } } : chunk) };
    const result = await verifyManifest(malformed);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.includes(`invalid chunk citation offsets: ${first.id}`)));
  }
});

test('manifest JSON round-trips and verification rejects tampered manifest content', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'contextloom-manifest-'));
  try {
    const output = path.join(tmp, 'output');
    const manifest = await inspect({ input: fixture, output });
    const manifestPath = path.join(output, 'manifest.json');
    const loaded = await loadManifest(manifestPath);
    assert.deepEqual(loaded, manifest);
    assert.equal((await verifyManifest(loaded)).ok, true);

    const chunk = loaded.chunks[0]!;
    const tampered = { ...loaded, chunks: loaded.chunks.map((item) => item.id === chunk.id ? { ...item, text: `${item.text} altered` } : item) };
    await fs.writeFile(manifestPath, `${JSON.stringify(tampered)}\n`);
    const reread = await loadManifest(manifestPath);
    const result = await verifyManifest(reread);
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((error) => error.includes(`chunk hash mismatch: ${chunk.id}`)));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('loadManifest rejects manifests missing required top-level fields', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-invalid-'));
  try {
    const valid = await inspect({ input: fixture });
    for (const field of ['generatedAt', 'inputRoot', 'stats']) {
      const malformed = { ...valid } as Record<string, unknown>;
      delete malformed[field];
      const file = path.join(tmp, `${field}.json`);
      await writeFile(file, JSON.stringify(malformed));
      await assert.rejects(loadManifest(file), (error: unknown) => error instanceof Error && 'code' in error && error.code === 'INVALID_MANIFEST');
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('written manifests verify against original sources', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-'));
  try {
    const manifest = await inspect({ input: fixture, output: tmp });
    const result = await verifyManifest(manifest);
    assert.equal(result.ok, true);
    assert.equal(result.checkedChunks, manifest.stats.chunkCount);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('verify detects changed and missing temporary sources after indexing', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-mutated-source-'));
  try {
    const sourcePath = path.join(tmp, 'notes.md');
    await writeFile(sourcePath, '# Original heading\\nOriginal cited content.\\n');
    const manifest = await inspect({ input: tmp });
    assert.equal((await verifyManifest(manifest)).ok, true);

    await writeFile(sourcePath, '# Replaced heading\\nDifferent content.\\n');
    const changed = await verifyManifest(manifest);
    assert.equal(changed.ok, false);
    assert.ok(changed.errors.some((error) => error === 'source hash changed: notes.md'));
    assert.ok(manifest.chunks.some((chunk) => changed.errors.some((error) => error.includes(chunk.id) && /citation|source hash changed/.test(error))));

    await fs.rm(sourcePath);
    const missing = await verifyManifest(manifest);
    assert.equal(missing.ok, false);
    assert.ok(missing.errors.some((error) => error.startsWith('cannot read source notes.md:')));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('verify rejects chunks when the manifest has no matching sources', async () => {
  const manifest = await inspect({ input: fixture });
  const result = await verifyManifest({ ...manifest, sources: [] });

  assert.equal(result.ok, false);
  assert.equal(result.checkedChunks, 0);
  assert.equal(result.errors.length, manifest.chunks.length);
  assert.match(result.errors[0]!, /orphan chunk chunk-0001 references missing source src-0001/);
});

test('verify reports an orphan alongside chunks checked against valid sources', async () => {
  const manifest = await inspect({ input: fixture });
  const validChunk = manifest.chunks[0]!;
  const orphan = { ...validChunk, id: 'chunk-orphan', sourceId: 'src-missing' };
  const result = await verifyManifest({ ...manifest, chunks: [...manifest.chunks, orphan] });

  assert.equal(result.ok, false);
  assert.equal(result.checkedChunks, manifest.chunks.length);
  assert.deepEqual(result.errors, ['orphan chunk chunk-orphan references missing source src-missing']);
});

test('verify reports duplicate source and chunk identifiers deterministically', async () => {
  const manifest = await inspect({ input: fixture });
  const duplicateSource = manifest.sources[0]!;
  const duplicateChunk = manifest.chunks[0]!;
  const result = await verifyManifest({
    ...manifest,
    sources: [...manifest.sources, duplicateSource],
    chunks: [...manifest.chunks, duplicateChunk],
  });

  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, [
    `duplicate source id: ${duplicateSource.id}`,
    `duplicate chunk id: ${duplicateChunk.id}`,
  ]);
});

test('inspect excludes a nested output directory on repeated runs', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-nested-output-'));
  try {
    await writeFile(path.join(tmp, 'notes.md'), '# Stable source\n');
    const output = path.join(tmp, 'generated', 'context');
    const first = await inspect({ input: tmp, output });
    const second = await inspect({ input: tmp, output });
    assert.deepEqual(second.sources, first.sources);
    assert.deepEqual(second.chunks, first.chunks);
    assert.deepEqual(second.stats, first.stats);
    assert.equal(second.stats.sourceCount, 1);
    assert.equal(second.sources[0]?.relativePath, 'notes.md');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('inspect retains supported files in ordinary out and dist directories', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-named-directories-'));
  try {
    await mkdir(path.join(tmp, 'out'), { recursive: true });
    await mkdir(path.join(tmp, 'dist'), { recursive: true });
    await writeFile(path.join(tmp, 'out', 'notes.md'), '# Output notes\n');
    await writeFile(path.join(tmp, 'dist', 'session.txt'), 'Distribution session\n');

    const manifest = await inspect({ input: tmp, output: path.join(tmp, 'result') });
    assert.deepEqual(manifest.sources.map((source) => source.relativePath), ['dist/session.txt', 'out/notes.md']);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('json citations track escaped content across chunks', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-json-'));
  try {
    const source = JSON.stringify({ messages: [{ role: 'user', content: 'first line\nquoted "value" and \\path' }] }, null, 2);
    await writeFile(path.join(tmp, 'escaped.json'), source);
    const manifest = await inspect({ input: tmp, maxChunkLines: 1 });
    assert.equal(manifest.chunks.length, 2);
    for (const chunk of manifest.chunks) {
      const raw = source.slice(chunk.citation.startOffset, chunk.citation.endOffset);
      assert.equal(JSON.parse(`"${raw}"`), chunk.text);
      assert.equal(chunk.citation.startLine, chunk.citation.endLine);
    }
    assert.equal((await verifyManifest(manifest)).ok, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('json citations select the message field when metadata repeats its value', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-json-duplicate-'));
  try {
    const source = JSON.stringify({ duplicate: 'same text', messages: [{ label: 'same text', role: 'user', content: 'same text' }] });
    await writeFile(path.join(tmp, 'duplicate.json'), source);
    const manifest = await inspect({ input: tmp });
    const chunk = manifest.chunks[0]!;
    const expectedStart = source.lastIndexOf('same text');
    assert.equal(chunk.citation.startOffset, expectedStart);
    assert.equal(chunk.citation.endOffset, expectedStart + Buffer.byteLength('same text'));
    assert.equal((await verifyManifest(manifest)).ok, true);
    const widened = { ...manifest, chunks: [{ ...chunk, citation: { ...chunk.citation, startOffset: source.indexOf('same text'), endOffset: source.indexOf('same text') + Buffer.byteLength('same text') } }] };
    assert.equal((await verifyManifest(widened)).ok, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('jsonl citations select content, text, and message fields over equal nested values', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-jsonl-duplicate-'));
  try {
    const rows = [
      { metadata: { value: 'content duplicate' }, content: 'content duplicate' },
      { label: 'text duplicate', text: 'text duplicate' },
      { earlier: ['message duplicate'], message: 'message duplicate' }
    ];
    const source = `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
    await writeFile(path.join(tmp, 'duplicate.jsonl'), source);
    const manifest = await inspect({ input: tmp });
    assert.equal(manifest.chunks.length, 3);
    let searchFrom = 0;
    for (const [index, field] of ['content', 'text', 'message'].entries()) {
      const marker = `\"${field}\":\"`;
      const fieldStart = source.indexOf(marker, searchFrom) + marker.length;
      assert.equal(manifest.chunks[index]!.citation.startOffset, fieldStart);
      searchFrom = fieldStart;
    }
    assert.equal((await verifyManifest(manifest)).ok, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('json transcripts preserve mixed structured message content and citations', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-structured-json-'));
  try {
    const source = JSON.stringify({ messages: [
      { role: 'user', content: 'escaped "question"' },
      { role: 'assistant', content: [{ type: 'text', text: 'array answer' }, 'tail'] },
      { role: 'tool', content: { text: 'object result', ok: true } }
    ] }, null, 2);
    await writeFile(path.join(tmp, 'structured.json'), source);
    const first = await inspect({ input: tmp });
    const second = await inspect({ input: tmp });
    assert.deepEqual(second.chunks, first.chunks);
    assert.deepEqual(first.chunks.map((chunk) => chunk.role), ['user', 'assistant', 'tool']);
    assert.match(first.chunks[1]!.text, /array answer/);
    assert.match(first.chunks[2]!.text, /object result/);
    for (const chunk of first.chunks) assert.ok(source.slice(chunk.citation.startOffset, chunk.citation.endOffset).length > 0);
    assert.equal((await verifyManifest(first)).ok, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('jsonl transcripts preserve array and object message content', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-structured-jsonl-'));
  try {
    const source = [
      { role: 'user', content: ['first', { type: 'text', text: 'second' }] },
      { role: 'assistant', content: { text: 'third', escaped: 'a\\b' } }
    ].map((message) => JSON.stringify(message)).join('\n') + '\n';
    await writeFile(path.join(tmp, 'structured.jsonl'), source);
    const manifest = await inspect({ input: tmp });
    assert.equal(manifest.chunks.length, 2);
    assert.match(manifest.chunks[0]!.text, /second/);
    assert.match(manifest.chunks[1]!.text, /a\\\\b/);
    assert.equal((await verifyManifest(manifest)).ok, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('structured citations recover every split chunk through their JSON representation', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-structured-split-'));
  try {
    const sources = new Map([
      ['structured.json', JSON.stringify({ messages: [{ content: { greeting: 'olá 😀', escaped: 'quote " and \\ slash', lines: ['一', '二', '三'] } }] }, null, 2)],
      ['structured.jsonl', `${JSON.stringify({ content: ['éclair 😀', { escaped: 'a\\b', glyph: '漢字' }, 'tail'] })}\n`]
    ]);
    for (const [name, source] of sources) await writeFile(path.join(tmp, name), source);
    const manifest = await inspect({ input: tmp, maxChunkLines: 1, maxChunkChars: 24 });
    assert.ok(manifest.chunks.length > sources.size);
    for (const chunk of manifest.chunks) {
      assert.equal(chunk.citation.representation, 'json');
      const selected = Buffer.from(sources.get(chunk.sourcePath)!).subarray(chunk.citation.startOffset, chunk.citation.endOffset).toString('utf8');
      const value = JSON.parse(selected) as unknown;
      const normalized = Array.isArray(value) ? value.map((item) => typeof item === 'string' ? item : JSON.stringify(item)).join('\n') : JSON.stringify(value, null, 2);
      assert.equal(normalized.slice(chunk.citation.representationStartOffset, chunk.citation.representationEndOffset), chunk.text);
    }
    assert.equal((await verifyManifest(manifest)).ok, true);
    const chunk = manifest.chunks[0]!;
    const widened = { ...manifest, chunks: [{ ...chunk, citation: { ...chunk.citation, startOffset: Math.max(0, chunk.citation.startOffset - 1) } }] };
    assert.equal((await verifyManifest(widened)).ok, false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('structured JSON verification rejects widened and shifted byte ranges', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-structured-offsets-'));
  try {
    const source = JSON.stringify({ messages: [{ content: { text: 'café 😀', metadata: { note: 'same' } } }] }, null, 2);
    await writeFile(path.join(tmp, 'structured.json'), source);
    const manifest = await inspect({ input: tmp, maxChunkChars: 8 });
    assert.ok(manifest.chunks.length > 1);
    assert.equal((await verifyManifest(manifest)).ok, true);
    const chunk = manifest.chunks[0]!;
    for (const citation of [
      { ...chunk.citation, endOffset: chunk.citation.endOffset + 1 },
      { ...chunk.citation, startOffset: chunk.citation.startOffset + 1 },
      { ...chunk.citation, representationStartOffset: (chunk.citation.representationStartOffset ?? 0) + 1 }
    ]) {
      const malformed = { ...manifest, chunks: [{ ...chunk, citation }] };
      assert.equal((await verifyManifest(malformed)).ok, false);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('verification rejects incorrect json citation offsets', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-json-'));
  try {
    const source = JSON.stringify({ messages: [{ content: 'escaped\ncontent' }] }, null, 2);
    await writeFile(path.join(tmp, 'escaped.json'), source);
    const manifest = await inspect({ input: tmp });
    const chunk = manifest.chunks[0]!;
    const invalid = { ...manifest, chunks: [{ ...chunk, citation: { ...chunk.citation, startOffset: chunk.citation.startOffset - 1 } }] };
    const result = await verifyManifest(invalid);
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /citation does not match source/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('jsonl citations track escaped content across chunks', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-jsonl-'));
  try {
    const messages = [
      { role: 'user', content: 'first line\nquoted "value" and \\path' },
      { role: 'assistant', text: 'snowman: \u2603' }
    ];
    const source = `${messages.map((message) => JSON.stringify(message)).join('\n')}\n`.replace('☃', '\\u2603');
    await writeFile(path.join(tmp, 'escaped.jsonl'), source);
    const manifest = await inspect({ input: tmp, maxChunkLines: 1 });
    assert.equal(manifest.chunks.length, 3);
    assert.notEqual(manifest.chunks[0]?.citation.startOffset, manifest.chunks[1]?.citation.startOffset);
    for (const chunk of manifest.chunks) {
      const raw = source.slice(chunk.citation.startOffset, chunk.citation.endOffset);
      assert.equal(JSON.parse(`"${raw}"`), chunk.text);
      assert.equal(chunk.citation.startLine, chunk.citation.endLine);
    }
    assert.equal((await verifyManifest(manifest)).ok, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('verification rejects incorrect jsonl citation offsets', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-jsonl-'));
  try {
    const source = `${JSON.stringify({ content: 'escaped\ncontent' })}\n`;
    await writeFile(path.join(tmp, 'escaped.jsonl'), source);
    const manifest = await inspect({ input: tmp });
    const chunk = manifest.chunks[0]!;
    const invalid = { ...manifest, chunks: [{ ...chunk, citation: { ...chunk.citation, endOffset: chunk.citation.endOffset + 1 } }] };
    const result = await verifyManifest(invalid);
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /citation does not match source/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('citations use UTF-8 byte offsets for multibyte source content', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-utf8-offsets-'));
  try {
    const sources = new Map([
      ['session.json', JSON.stringify({ messages: [{ content: '😀 café\n第二段' }] }, null, 2)],
      ['session.jsonl', `${JSON.stringify({ content: 'préface 😀\n漢字' })}\n`],
      ['notes.txt', 'é before\n😀 café\n漢字 after\n'],
    ]);
    for (const [name, source] of sources) await writeFile(path.join(tmp, name), source);
    const manifest = await inspect({ input: tmp, maxChunkLines: 1 });
    for (const chunk of manifest.chunks) {
      const source = sources.get(chunk.sourcePath)!;
      const raw = Buffer.from(source).subarray(chunk.citation.startOffset, chunk.citation.endOffset).toString('utf8');
      if (chunk.kind === 'text') assert.equal(raw, chunk.text);
      else assert.equal(JSON.parse(`"${raw}"`), chunk.text);
    }
    assert.equal((await verifyManifest(manifest)).ok, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('maxChunkChars splits overlong lines with exact UTF-8 byte citations', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-long-line-'));
  try {
    const source = 'prefix 😀 café 漢字 suffix';
    await writeFile(path.join(tmp, 'long.txt'), source);
    const manifest = await inspect({ input: tmp, maxChunkChars: 7 });

    assert.ok(manifest.chunks.length > 1);
    assert.ok(manifest.chunks.every((chunk) => chunk.text.length <= 7));
    for (const [index, chunk] of manifest.chunks.entries()) {
      const recovered = Buffer.from(source)
        .subarray(chunk.citation.startOffset, chunk.citation.endOffset)
        .toString('utf8');
      assert.equal(recovered, chunk.text);
      if (index > 0) assert.ok(chunk.citation.startOffset >= manifest.chunks[index - 1]!.citation.endOffset);
      assert.equal(chunk.citation.startLine, 1);
      assert.equal(chunk.citation.endLine, 1);
    }
    assert.equal((await verifyManifest(manifest)).ok, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('JSON message chunks retain individual content offsets and line ranges', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-json-chunk-citations-'));
  try {
    const content = 'first line\nsecond line\nthird line';
    const source = JSON.stringify({ messages: [{ role: 'user', content }] }, null, 2);
    await writeFile(path.join(tmp, 'session.json'), source);
    const manifest = await inspect({ input: tmp, maxChunkLines: 1 });

    assert.equal(manifest.chunks.length, 3);
    for (const chunk of manifest.chunks) {
      const raw = Buffer.from(source).subarray(chunk.citation.startOffset, chunk.citation.endOffset).toString('utf8');
      assert.equal(JSON.parse(`\"${raw}\"`), chunk.text);
      assert.equal(chunk.citation.startLine, chunk.citation.endLine);
    }
    assert.notEqual(manifest.chunks[0]!.citation.startOffset, manifest.chunks[1]!.citation.startOffset);
    assert.equal((await verifyManifest(manifest)).ok, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('valid JSON preserves citations around delimiter-like message content', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-delimiters-'));
  try {
    const source = JSON.stringify({ messages: [
      { role: 'user', content: 'text with { [ and closers } ] but still a string' },
      { role: 'assistant', content: ['array starts {', { text: 'embedded } ] delimiters' }, 'array ends ]'] },
      { role: 'tool', content: { text: 'object value with } and ]', nested: { ok: true } } }
    ] }, null, 2);
    await writeFile(path.join(tmp, 'delimiters.json'), source);
    const manifest = await inspect({ input: tmp });
    assert.equal(manifest.chunks.length, 3);
    assert.deepEqual(manifest.chunks.map((chunk) => chunk.role), ['user', 'assistant', 'tool']);
    assert.equal((await verifyManifest(manifest)).ok, true);
    for (const chunk of manifest.chunks) {
      const selected = Buffer.from(source).subarray(chunk.citation.startOffset, chunk.citation.endOffset).toString('utf8');
      if (chunk.citation.representation === 'json') {
        const value = JSON.parse(selected) as unknown;
        const normalized = Array.isArray(value) ? value.map((item) => typeof item === 'string' ? item : JSON.stringify(item)).join('\n') : JSON.stringify(value, null, 2);
        assert.equal(normalized.slice(chunk.citation.representationStartOffset, chunk.citation.representationEndOffset), chunk.text);
      } else {
        assert.equal(JSON.parse(`"${selected}"`), chunk.text);
      }
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('truncated structured input falls back to deterministic raw citations', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'contextloom-truncated-'));
  try {
    const source = '{"messages":[{"role":"user","content":"unfinished citation';
    await writeFile(path.join(tmp, 'truncated.json'), source);

    const first = await inspect({ input: tmp });
    const second = await inspect({ input: tmp });
    assert.deepEqual(second.chunks, first.chunks);
    assert.equal(first.chunks.length, 1);
    assert.equal(first.chunks[0]?.text, source);
    assert.equal(first.chunks[0]?.citation.startOffset, 0);
    assert.equal(first.chunks[0]?.citation.endOffset, Buffer.byteLength(source));
    const verification = await verifyManifest(first);
    assert.equal(verification.ok, false);
    assert.ok(verification.errors.some((error) => error.includes('chunk citation does not match source')));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
