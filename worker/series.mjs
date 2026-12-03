import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { buildEdition, extractMedia } from './series-media.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const run = promisify(execFile);
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
const writeJson = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const slug = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(value);
const prose = value => typeof value === 'string' && value.trim().length > 0;

function shotAction({ narration, recall, ...step }) {
  return step;
}

async function planSeries(configFile) {
  const config = await readJson(configFile);
  if (!prose(config.title) || !prose(config.objective)
      || !Array.isArray(config.chapters) || !config.chapters.length || config.chapters.length > 24) {
    throw new Error('Provide a title, a teaching objective and 1–24 chapters.');
  }
  const repository = await realpath(resolve(dirname(configFile), config.repository));
  const git = args => run('git', args, { cwd: repository, windowsHide: true });
  const revision = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  if ((await git(['status', '--porcelain'])).stdout.trim() || (config.revision && config.revision !== revision)) {
    throw new Error('Check out the configured revision in a clean application workspace.');
  }
  const known = new Map();
  const testFiles = new Map();
  for (const chapter of config.chapters) {
    if (!slug(chapter.id) || known.has(chapter.id) || !prose(chapter.title) || !prose(chapter.objective)
        || !Array.isArray(chapter.steps) || !chapter.steps.length || chapter.steps.length > 12
        || !Array.isArray(chapter.requires) || !Array.isArray(chapter.tests) || !chapter.tests.length) {
      throw new Error('Invalid chapter: ' + chapter.id);
    }
    const ancestors = new Set();
    for (const id of chapter.requires) {
      const earlier = known.get(id);
      if (!earlier) throw new Error(chapter.id + ' requires an unknown or later chapter: ' + id);
      earlier.ancestors.forEach(parent => ancestors.add(parent));
      ancestors.add(id);
    }
    const sources = [];
    for (const test of chapter.tests) {
      if (!prose(test.file) || !prose(test.match) || /[\r\n]/.test(test.match)) throw new Error('Invalid test anchor.');
      const path = await realpath(resolve(repository, test.file));
      const inner = relative(repository, path);
      if (isAbsolute(inner) || inner.startsWith('..')) throw new Error('Test must be inside the repository.');
      if (!testFiles.has(path)) testFiles.set(path, (await readFile(path, 'utf8')).split(/\r?\n/));
      const lines = testFiles.get(path);
      const line = lines.findIndex(text => text.includes(test.match)) + 1;
      if (!line) throw new Error('Missing test anchor in ' + test.file + ': ' + test.match);
      sources.push({ ...test, line });
    }
    const state = [...known.values()].filter(previous => ancestors.has(previous.id));
    for (const step of chapter.steps) {
      if (step.recall === undefined) continue;
      const reference = typeof step.recall === 'string' && /^([a-z][a-z0-9-]*)\.([1-9]\d*)$/.exec(step.recall);
      const prior = reference && ancestors.has(reference[1])
        && known.get(reference[1]).steps[Number(reference[2]) - 1];
      if (!prior || digest(prior.check) !== digest(step.check)) {
        throw new Error(chapter.id + ' must recheck the same observation to cite ' + step.recall);
      }
    }
    const actions = chapter.steps.map(shotAction);
    known.set(chapter.id, { ...chapter, sources, ancestors, actions,
      setup: state.flatMap(previous => previous.actions), upstream: state.map(previous => previous.id) });
  }
  return { title: config.title, objective: config.objective, source: config.source ?? null, revision,
    repository, launch: config.launch, chapters: [...known.values()] };
}

// Immutable revisions can be shared between concurrent runs. A crashed attempt never publishes its staging directory.
async function materialize(parent, key, marker, build) {
  const final = join(parent, key);
  const cached = async () => readJson(join(final, marker)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const existing = await cached();
  if (existing) return { folder: final, result: existing, reused: true };
  await mkdir(parent, { recursive: true });
  const stagingParent = await realpath(parent);
  const pending = await mkdtemp(join(stagingParent, '.pending-'));
  if (dirname(pending) !== stagingParent) throw new Error('Invalid staging directory.');
  let retain = false;
  try {
    const result = await build(pending);
    await writeJson(join(pending, marker), result);
    try {
      await rename(pending, final);
    } catch (error) {
      const winner = await cached();
      if (winner) return { folder: final, result: winner, reused: true };
      throw error;
    }
    return { folder: final, result, reused: false };
  } catch (error) {
    const diagnostics = join(stagingParent, basename(pending).replace('.pending-', 'failed-'));
    retain = true;
    const retained = await rename(pending, diagnostics).then(() => diagnostics, () => pending);
    throw new Error(error.message + '\nDiagnostics: ' + retained);
  } finally {
    if (!retain) await rm(pending, { recursive: true, force: true });
  }
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true,
    options: { through: { type: 'string' }, 'index-media': { type: 'boolean' } } });
  const [configFile, destination] = positionals;
  if (positionals.length !== 2) throw new Error('Usage: npm run series -- CONFIG OUTPUT [--through CHAPTER] [--index-media]');
  const series = await planSeries(resolve(configFile));
  const output = resolve(destination);
  const last = values.through === undefined ? series.chapters.length - 1
    : series.chapters.findIndex(chapter => chapter.id === values.through);
  if (last < 0) throw new Error('Unknown chapter: ' + values.through);
  const engine = await Promise.all(['worker/run.mjs', 'worker/plan.mjs', 'scripts/narrate.ps1']
    .map(path => readFile(join(root, path), 'utf8')));
  const runtime = digest([engine, process.platform, process.env.REPO2DEMO_CAPTIONS_ONLY ?? '',
    process.env.REPO2DEMO_BROWSER_CHANNEL ?? '']);
  const mediaRuntime = values['index-media'] ? digest(await Promise.all(['media/analyze.py', 'media/media.py',
    'media/retrieval.py'].map(path => readFile(join(root, path), 'utf8'))).then(files =>
    [...files, process.env.REPO2DEMO_ASR_MODEL ?? 'tiny'])) : null;
  const finished = [];
  for (const chapter of series.chapters.slice(0, last + 1)) {
    const steps = chapter.steps.map(({ recall, ...step }) => step);
    const replay = { id: chapter.id, title: chapter.title, keywords: [chapter.id],
      setup: chapter.setup, steps, chapter: true };
    const key = digest([runtime, series.revision, series.launch, replay]);
    const recording = await materialize(join(output, 'chapters', chapter.id), key, 'chapter.json', async folder => {
      const configPath = join(folder, 'replay.json');
      await writeJson(configPath, { repository: series.repository, launch: series.launch, scenarios: [replay] });
      try {
        await run(process.execPath, [join(root, 'worker/run.mjs'), configPath, chapter.id, folder],
          { cwd: root, windowsHide: true, timeout: 1_200_000 });
      } catch (error) {
        const status = await readJson(join(folder, 'status.json')).catch(() => null);
        throw new Error(chapter.id + ': ' + (status?.error ?? (error.stderr?.trim() || error.message)));
      }
      return readJson(join(folder, 'verification.json'));
    });
    const media = mediaRuntime
      ? await materialize(join(output, 'index', chapter.id), digest([key, mediaRuntime]), 'indexed.json',
        folder => extractMedia(root, recording.folder, folder)) : null;
    finished.push({ chapter, key, recording, media });
    console.log(chapter.id + ' ' + (recording.reused ? 'reused' : 'recorded')
      + (media ? (media.reused ? ', index reused' : ', indexed') : ''));
  }
  const metadata = finished.map(({ chapter, key, media }) => ({
    id: chapter.id, title: chapter.title, objective: chapter.objective, key, sources: chapter.sources,
    requires: chapter.requires, recalls: chapter.steps.map(step => step.recall ?? null),
    index: media ? mediaRuntime : null,
  }));
  const renderer = digest(await readFile(new URL('./series-media.mjs', import.meta.url), 'utf8'));
  const editionKey = digest([renderer, series.title, series.objective, series.source, series.revision, metadata]);
  const edition = await materialize(join(output, 'editions'), editionKey, 'edition.json',
    folder => buildEdition(series, finished, folder));
  console.log(JSON.stringify({ edition: edition.folder, reused: edition.reused,
    duration: edition.result.duration, chapters: finished.length }));
}

await main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
