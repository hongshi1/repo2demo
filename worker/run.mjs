import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { cp, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { loadPlan } from './plan.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const [configArg, goal, output] = process.argv.slice(2);
if (!configArg || !goal || !output) throw new Error('Usage: node worker/run.mjs CONFIG GOAL OUTPUT');
const out = resolve(output);
const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg';
const json = (value) => JSON.stringify(value, null, 2) + '\n';
await mkdir(out, { recursive: true });

async function writeJson(filename, data) {
  const path = join(out, filename);
  await writeFile(path + '.tmp', json(data));
  await rename(path + '.tmp', path);
}

let stage = 'planning';
async function progress(name) {
  stage = name;
  await writeJson('status.json', { stage, time: new Date().toISOString() });
}

function execute(exe, args, { cwd = root, limit = 60_000 } = {}) {
  return new Promise((accept, reject) => {
    const child = spawn(exe, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    const append = (data) => { log = (log + data.toString()).slice(-8000); };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => child.kill(), limit);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) accept(log.trim());
      else reject(new Error(basename(exe) + ' exited ' + code + ': ' + log.trim()));
    });
  });
}

async function availablePort() {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((accept, reject) => socket.close(error => error ? reject(error) : accept()));
  return port;
}

async function waitForApp(url, app) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (app.exitCode !== null) throw new Error('Example app exited while starting.');
    const response = await fetch(url, { signal: AbortSignal.timeout(750) }).catch(() => null);
    if (response?.ok) return;
    await delay(200);
  }
  throw new Error('Health endpoint did not become ready.');
}

function locate(page, target) {
  if (target.label) return page.getByLabel(target.label, { exact: true });
  if (target.role) return page.getByRole(target.role, { name: target.name, exact: true });
  if (target.text) return page.getByText(target.text, { exact: true });
  throw new Error('Unsupported target.');
}

function installCursor() {
  const root = document.createElement('div');
  root.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;visibility:hidden';
  const shadow = root.attachShadow({ mode: 'closed' });
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('width', '28');
  icon.setAttribute('height', '32');
  const shape = document.createElementNS(icon.namespaceURI, 'path');
  shape.setAttribute('d', 'M2 2 L2 25 L8 19 L14 29 L19 26 L13 16 L24 16 Z');
  shape.setAttribute('fill', '#102d2a');
  shape.setAttribute('stroke', 'white');
  shape.setAttribute('stroke-width', '2');
  icon.append(shape);
  shadow.append(icon);
  document.documentElement.append(root);
  window.addEventListener('pointermove', event => {
    root.style.visibility = 'visible';
    root.style.transform = 'translate(' + event.clientX + 'px,' + event.clientY + 'px)';
  }, true);
  window.addEventListener('pointerdown', () => {
    const ring = document.createElement('span');
    ring.style.cssText = 'position:absolute;left:-14px;top:-14px;width:28px;height:28px;border-radius:50%;border:3px solid #33c79a';
    shadow.append(ring);
    ring.animate([{ transform: 'scale(.4)', opacity: 1 },
      { transform: 'scale(1.6)', opacity: 0 }], { duration: 450 }).finished.then(() => ring.remove());
  }, true);
}

async function renderVoice(step, index) {
  const input = join(out, 'voice-' + index + '.txt');
  const audio = join(out, 'voice-' + index + '.wav');
  if (process.env.REPO2DEMO_CAPTIONS_ONLY === '1') return { seconds: 3.5 };
  await writeFile(input, step.narration, 'utf8');
  if (process.platform === 'win32') {
    await execute('powershell.exe', ['-NoProfile', '-File', join(root, 'scripts/narrate.ps1'),
      '-InputFile', input, '-OutputFile', audio]);
  } else {
    await execute('espeak-ng', ['-v', 'en-us', '-s', '150', '-w', audio, '-f', input]);
  }
  const wave = await readFile(audio);
  let rate = 0;
  for (let offset = 12; offset + 8 <= wave.length;) {
    const size = wave.readUInt32LE(offset + 4);
    const label = wave.toString('ascii', offset, offset + 4);
    if (label === 'fmt ' && size >= 16) rate = wave.readUInt32LE(offset + 16);
    if (label === 'data' && rate > 0) return { audio, seconds: size / rate };
    offset += size + 8 + (size % 2);
  }
  throw new Error('Narration did not produce usable PCM audio.');
}

function timestamp(seconds) {
  const ms = Math.max(0, Math.round(seconds * 1000));
  return [Math.floor(ms / 3_600_000), Math.floor(ms / 60_000) % 60, Math.floor(ms / 1000) % 60]
    .map(value => String(value).padStart(2, '0')).join(':') + ',' + String(ms % 1000).padStart(3, '0');
}

async function captureWithDemovie(plan, origin) {
  const captureRoot = join(out, 'demovie');
  const cli = join(root, 'node_modules/demovie/dist/index.js');
  await mkdir(captureRoot, { recursive: true });
  await execute(process.execPath, [cli, '--cwd', captureRoot, '--yes', 'init', '--url', origin,
    '--no-skill', '--auth', 'none']);
  const steps = [{ capture: 'initial' }];
  plan.steps.forEach((step, index) => {
    if (step.action === 'reload') steps.push({ goto: plan.launch.path });
    else if (step.action === 'fill') steps.push({ fill: { ...step.target, value: step.value } });
    else if (step.action === 'click') steps.push({ click: step.target });
    const { value, ...visibleCheck } = step.check;
    steps.push({ waitFor: visibleCheck }, { capture: 'step-' + (index + 1) });
  });
  const flowDir = join(captureRoot, '.demovie', 'flows');
  await mkdir(flowDir, { recursive: true });
  const flow = { name: 'tutorial', start: plan.launch.path, steps };
  await writeFile(join(flowDir, 'tutorial.flow.yaml'), json(flow));
  await execute(process.execPath, [cli, '--cwd', captureRoot, 'flow', 'run', 'tutorial'], { limit: 120_000 });
  await cp(join(captureRoot, '.demovie/captures/flows/tutorial@desktop'), join(out, 'captures'),
    { recursive: true });
  await writeJson('demovie-flow.json', flow);
}

async function perform(page, step, seconds, animated) {
  let click = null;
  if (step.action === 'reload') {
    await page.reload({ waitUntil: 'domcontentloaded' });
  } else if (step.action !== 'observe') {
    const target = locate(page, step.target);
    if (!animated) {
      if (step.action === 'fill') await target.fill(step.value, { timeout: 5000 });
      else await target.click({ timeout: 5000 });
    } else {
      await target.scrollIntoViewIfNeeded({ timeout: 5000 });
      if (step.action === 'click') await target.click({ trial: true, timeout: 5000 });
      const bounds = await target.boundingBox();
      if (!bounds) throw new Error('Step target is outside the browser viewport.');
      const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
      await page.mouse.move(point.x, point.y, { steps: 22 });
      await delay(300);
      if (step.action === 'fill') {
        await target.fill(step.value, { timeout: 5000 });
      } else {
        if (!await target.evaluate((element, p) => {
          const hit = document.elementFromPoint(p.x, p.y);
          return hit && element.contains(hit);
        }, point)) throw new Error('The click target moved or is obstructed.');
        await page.mouse.click(point.x, point.y);
        click = { ...point, seconds: seconds() };
      }
    }
  }
  const confirmation = locate(page, step.check);
  await confirmation.waitFor({ state: 'visible', timeout: 5000 });
  const actual = step.check.checked !== undefined
    ? await confirmation.isChecked()
    : step.check.value !== undefined ? await confirmation.inputValue() : (await confirmation.textContent()).trim();
  if (actual !== (step.check.checked ?? step.check.value ?? step.check.text)) {
    throw new Error('Postcondition failed: ' + actual);
  }
  return { actual, click };
}

async function record(plan, origin, voices) {
  const browser = await chromium.launch({ channel: process.env.REPO2DEMO_BROWSER_CHANNEL || undefined });
  let context;
  const rows = [];
  try {
    const size = { width: 1280, height: 720 };
    context = await browser.newContext({ viewport: size,
      recordVideo: { dir: join(out, 'raw'), size } });
    await restrictOrigin(context, origin);
    await context.addInitScript({
      content: 'document.addEventListener("DOMContentLoaded", ' + installCursor.toString() + ', {once:true});',
    });
    await context.tracing.start({ screenshots: true, snapshots: true });
    let startUrl = origin + plan.launch.path;
    if (plan.setup.length) {
      const preparation = await browser.newContext({ viewport: size });
      try {
        await restrictOrigin(preparation, origin);
        const page = await preparation.newPage();
        await page.goto(startUrl);
        for (const step of plan.setup) await perform(page, step, null, false);
        startUrl = page.url();
        await context.setStorageState(await preparation.storageState({ indexedDB: true }));
      } finally {
        await preparation.close();
      }
    }
    const clock = performance.now();
    const seconds = () => (performance.now() - clock) / 1000;
    const page = await context.newPage();
    const video = page.video();
    await page.goto(startUrl, { waitUntil: 'domcontentloaded' });
    await mkdir(join(out, 'evidence'), { recursive: true });
    await delay(500);
    for (const [index, step] of plan.steps.entries()) {
      const start = seconds();
      const { actual, click } = await perform(page, step, seconds, true);
      const confirmedAt = seconds();
      const screenshot = 'evidence/step-' + (index + 1) + '.png';
      await page.screenshot({ path: join(out, screenshot) });
      const voiceAt = seconds();
      await delay((voices[index].seconds + 0.28) * 1000);
      rows.push({ step: index + 1, action: step.action, start, click, confirmedAt, voiceAt,
        captionEnd: voiceAt + voices[index].seconds, actual, check: step.check, screenshot, narration: step.narration });
      await writeJson('verification.json', { result: 'in_progress', steps: rows });
    }
    await delay(500);
    await context.tracing.stop({ path: join(out, 'trace.zip') });
    await context.close();
    context = null;
    await video.saveAs(join(out, 'recording.webm'));
    return rows;
  } finally {
    if (context) {
      await context.tracing.stop({ path: join(out, 'trace.zip') }).catch(() => {});
      await context.close().catch(() => {});
    }
    await browser.close();
  }
}

async function restrictOrigin(context, origin) {
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === origin ? route.continue() : route.abort();
  });
}

async function exportTutorial(rows, voices) {
  const captions = rows.map(row => row.step + '\n' + timestamp(row.voiceAt) + ' --> '
    + timestamp(row.captionEnd) + '\n' + row.narration + '\n').join('\n');
  await writeFile(join(out, 'captions.srt'), captions);
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', 'recording.webm'];
  const audioAvailable = voices.every(voice => voice.audio);
  if (audioAvailable) {
    args.push(...voices.flatMap(voice => ['-i', voice.audio]));
    const delays = rows.map((row, i) => '[' + (i + 1) + ':a]adelay=' + Math.round(row.voiceAt * 1000)
      + ':all=1[a' + i + ']');
    const tracks = rows.map((_, i) => '[a' + i + ']').join('');
    args.push('-filter_complex', delays.join(';') + ';' + tracks + 'amix=inputs=' + rows.length
      + ':normalize=0,apad[narration]', '-map', '[narration]', '-c:a', 'aac', '-shortest');
  }
  args.push('-map', '0:v', '-vf', 'subtitles=captions.srt', '-r', '25', '-c:v', 'libx264', '-preset', 'fast',
    '-crf', '19', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', 'tutorial.mp4');
  await execute(ffmpeg, args, { cwd: out, limit: 120_000 });
  return audioAvailable;
}

let app;
try {
  await progress('planning');
  const plan = await loadPlan(resolve(configArg), goal);
  await writeJson('demo-plan.json', { title: plan.title, goal, scenario: plan.id, steps: plan.steps });
  const commit = await execute('git', ['-C', plan.repository, 'rev-parse', 'HEAD']).catch(() => null);
  await writeJson('repo-manifest.json', {
    repository: basename(plan.repository), commit, launch: plan.launch,
    entrySha256: createHash('sha256').update(await readFile(plan.entry)).digest('hex'),
  });
  await progress('starting_app');
  const port = await availablePort();
  const origin = 'http://127.0.0.1:' + port;
  app = spawn(process.execPath, [plan.entry, String(port)], {
    cwd: plan.repository, stdio: 'ignore', windowsHide: true,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      /^(path|systemroot|windir|temp|tmp|lang)$/i.test(key))), PORT: String(port) },
  });
  await waitForApp(origin + plan.launch.ready, app);
  if (!plan.chapter) {
    await progress('demovie_capture');
    await captureWithDemovie(plan, origin);
  }
  const voices = await Promise.all(plan.steps.map(renderVoice));
  await progress('browser_replay');
  const rows = await record(plan, origin, voices);
  await progress('rendering');
  const audio = await exportTutorial(rows, voices);
  await writeJson('verification.json', { result: 'passed', steps: rows, audio });
  await progress('done');
} catch (error) {
  await writeJson('status.json', { stage: 'failed', failedStage: stage, error: String(error.message).slice(-2500) });
  console.error(error.message);
  process.exitCode = 1;
} finally {
  app?.kill();
}
