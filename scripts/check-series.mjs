import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const [configPath, outputPath] = process.argv.slice(2);
if (!configPath || !outputPath) throw new Error('Usage: node scripts/check-series.mjs CONFIG OUTPUT');
const run = promisify(execFile);
const read = async path => JSON.parse(await readFile(path, 'utf8'));
const output = resolve(outputPath);
const config = await read(resolve(configPath));
const media = process.env.REPO2DEMO_SERIES_MEDIA === '1' ? ['--index-media'] : [];

async function render(input, ...args) {
  const { stdout } = await run(process.execPath, ['worker/series.mjs', input, output, ...args, ...media],
    { windowsHide: true, timeout: 1_200_000 });
  console.log(stdout.trim());
  const report = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  return { ...report, context: await read(join(report.edition, 'video-context.json')) };
}

const partial = await render(resolve(configPath), '--through', 'edit');
const full = await render(resolve(configPath));
assert.equal(partial.chapters, 2);
assert.equal(full.chapters, 6);
assert.ok(full.duration > partial.duration);
const context = full.context;
const byId = new Map(context.evidence.map(row => [row.id, row]));
const identity = chapter => chapter.revision;
assert.deepEqual(context.chapters.slice(0, 2).map(identity), partial.context.chapters.map(identity));
assert.equal(context.chapters.at(-1).end, full.duration);
for (const [index, chapter] of context.chapters.entries()) {
  assert.equal(chapter.start, context.chapters[index - 1]?.end ?? 0);
  for (const id of chapter.evidence_ids) {
    const row = byId.get(id);
    assert.ok(chapter.start <= row.start && row.start < row.end && row.end <= chapter.end, id);
    if (row.frame) assert.ok((await readFile(join(full.edition, row.frame))).length > 100, id);
  }
}
assert.equal(byId.get('edit.4').text, 'Online');
for (const id of ['filter.2', 'reload.4', 'clear.3']) {
  assert.equal(byId.get(id).recalls, 'edit.4');
  assert.equal(byId.get(id).text, 'Online');
}
const kinds = new Set(context.evidence.map(row => row.source));
for (const kind of ['assertion', 'subtitle', ...(media.length ? ['asr', 'ocr'] : [])]) {
  assert.ok(kinds.has(kind), kind);
}

const variants = await mkdtemp(join(output, 'validation-'));
const changed = join(variants, 'changed.json');
config.repository = resolve(dirname(configPath), config.repository);
const before = config.chapters[1].steps[0];
before.narration = 'The Publish release task starts in the Meeting room. Check that location before changing it.';
await writeFile(changed, JSON.stringify(config));
const updated = await render(changed);
assert.deepEqual(updated.context.chapters.filter((row, i) => row.revision !== context.chapters[i].revision)
  .map(row => row.id), ['edit']);
assert.equal(updated.context.evidence.find(row => row.id === 'clear.3').recalls, 'edit.4');

const invalid = join(variants, 'invalid.json');
config.chapters[4].steps[0].check.text = 'Intentional missing text for validation';
await writeFile(invalid, JSON.stringify(config));
await assert.rejects(render(invalid), error => /reload:.*Intentional missing text/s.test(error.stderr));
const recovered = await render(changed);
assert.equal(recovered.reused, true);
assert.equal(recovered.edition, updated.edition);
console.log('Verified two-chapter resume, localized rewrite, cross-chapter evidence and failed-shot recovery.');
