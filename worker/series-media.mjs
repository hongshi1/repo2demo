import { execFile } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const encode = (command, args, options) =>
  run(command, args, { timeout: 1_200_000, windowsHide: true, ...options });
const ffmpeg = (args, cwd) => encode(process.env.FFMPEG_BIN || 'ffmpeg',
  ['-hide_banner', '-nostdin', '-v', 'error', ...args], { cwd });
const fps = 25;

async function videoFrames(path) {
  const { stdout } = await ffmpeg(['-i', path, '-map', '0:v:0', '-c:v', 'copy',
    '-f', 'null', '-', '-progress', 'pipe:1', '-nostats']);
  const frames = [...stdout.matchAll(/^frame=(\d+)\s*$/gm)].at(-1);
  if (!frames || Number(frames[1]) < 1) throw new Error('Video has no playable frames: ' + path);
  return Number(frames[1]);
}

export async function extractMedia(root, recording, folder) {
  await copyFile(join(recording, 'tutorial.mp4'), join(folder, 'video.mp4'));
  await copyFile(join(recording, 'captions.srt'), join(folder, 'captions.srt'));
  try {
    await encode(process.env.REPO2DEMO_PYTHON || 'python',
      [join(root, 'media/analyze.py'), 'index', folder],
      { cwd: root, env: { ...process.env, REPO2DEMO_EMBED_MODEL: '' } });
  } catch (error) {
    throw new Error('Chapter media indexing failed: ' + (error.stderr?.trim() || error.message));
  }
  const context = JSON.parse(await readFile(join(folder, 'video-context.json'), 'utf8'));
  return { evidence: context.evidence, engines: context.engines };
}

function timestamp(seconds) {
  const ms = Math.round(seconds * 1000);
  const hms = [Math.floor(ms / 3_600_000), Math.floor(ms / 60_000) % 60, Math.floor(ms / 1000) % 60];
  return hms.map(value => String(value).padStart(2, '0')).join(':') + ',' + String(ms % 1000).padStart(3, '0');
}

async function assembleVideo(scenes, chapters, audio, folder) {
  const filters = [];
  const inputs = [];
  for (const [index, scene] of scenes.entries()) {
    const duration = scene.duration.toFixed(3);
    filters.push('[' + index + ':v]setpts=PTS-STARTPTS,setsar=1[v' + index + ']');
    inputs.push('[v' + index + ']');
    if (audio) {
      filters.push('[' + index + ':a]aresample=48000,apad,atrim=duration=' + duration
        + ',asetpts=PTS-STARTPTS[a' + index + ']');
      inputs.push('[a' + index + ']');
    }
  }
  filters.push(inputs.join('') + 'concat=n=' + scenes.length + ':v=1:a=' + Number(audio)
    + '[video]' + (audio ? '[audio]' : ''));
  const tags = chapters.map(chapter => {
    const title = chapter.title.replace(/[\r\n]/g, ' ').replace(/[\\=;#]/g, '\\$&');
    return ['[CHAPTER]', 'TIMEBASE=1/' + fps, 'START=' + Math.round(chapter.start * fps),
      'END=' + Math.round(chapter.end * fps), 'title=' + title].join('\n');
  });
  await writeFile(join(folder, 'chapters.ffmeta'), ';FFMETADATA1\n' + tags.join('\n') + '\n');
  const args = scenes.flatMap(scene => ['-i', scene.video]);
  args.push('-f', 'ffmetadata', '-i', 'chapters.ffmeta', '-map_chapters', String(scenes.length),
    '-filter_complex', filters.join(';'), '-map', '[video]');
  if (audio) args.push('-map', '[audio]', '-c:a', 'aac', '-b:a', '128k');
  args.push('-r', String(fps), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart', 'video.mp4');
  try {
    await ffmpeg(args, folder);
  } catch (error) {
    throw new Error('Edition rendering failed: ' + (error.stderr?.trim() || error.message));
  }
  const frames = await videoFrames(join(folder, 'video.mp4'));
  const expected = scenes.reduce((total, scene) => total + scene.frames, 0);
  if (frames !== expected) throw new Error('Edition frame count differs from the chapter timeline.');
}

async function attach(folder, chapter, from, path) {
  // Each source path is emitted by the local screenshot/OCR extractors.
  const asset = 'evidence/' + chapter + '/' + path;
  await mkdir(dirname(join(folder, asset)), { recursive: true });
  await copyFile(join(from, path), join(folder, asset));
  return asset;
}

export async function buildEdition(series, selections, folder) {
  const hasAudio = selections[0].recording.result.audio;
  const evidence = [];
  const chapters = [];
  const captions = [];
  const scenes = [];
  let cursor = 0;
  for (const { chapter, key, recording, media } of selections) {
    if (recording.result.result !== 'passed' || recording.result.audio !== hasAudio) {
      throw new Error('Every chapter must pass verification and use the same audio mode.');
    }
    const video = join(recording.folder, 'tutorial.mp4');
    const frames = await videoFrames(video);
    const duration = frames / fps;
    const offset = cursor / fps;
    const finish = (cursor + frames) / fps;
    const evidence_ids = [];
    const add = row => { evidence.push(row); evidence_ids.push(row.id); };
    const published = { id: chapter.id, title: chapter.title, summary: chapter.objective,
      revision: key, start: offset, end: finish, sources: chapter.sources,
      requires: chapter.requires, evidence_ids };
    chapters.push(published);
    scenes.push({ video, duration, frames });
    for (const shot of recording.result.steps) {
      const start = offset + shot.voiceAt;
      const end = Math.min(finish, offset + shot.captionEnd);
      if (end <= start) throw new Error('Narration exceeds chapter footage: ' + chapter.id);
      const id = chapter.id + '.' + shot.step;
      const frame = await attach(folder, chapter.id, recording.folder, shot.screenshot);
      const check = shot.check;
      const text = typeof shot.actual === 'boolean' ? check.name + ': ' + shot.actual
        : check.label ? check.label + ': ' + shot.actual : shot.actual;
      add({ id, source: 'assertion', chapter: chapter.id, start: offset + shot.confirmedAt, end,
        text, frame, tests: chapter.sources, action: shot.action, check,
        recalls: chapter.steps[shot.step - 1].recall });
      if (!media) add({ id: id + '.subtitle', source: 'subtitle', chapter: chapter.id,
        start, end, text: shot.narration, assertion: id });
      captions.push({ start, end, text: shot.narration });
    }
    if (media) {
      published.engines = media.result.engines;
      for (const row of media.result.evidence) {
        const start = offset + row.start;
        const end = Math.min(offset + row.end, finish);
        if (end <= start) continue;
        const frame = row.frame ? await attach(folder, chapter.id, media.folder, row.frame) : undefined;
        add({ ...row, id: chapter.id + '.' + row.id, chapter: chapter.id, start, end, frame });
      }
    }
    cursor += frames;
  }
  await assembleVideo(scenes, chapters, hasAudio, folder);
  const duration = cursor / fps;
  await writeFile(join(folder, 'captions.srt'), captions.map((row, index) =>
    (index + 1) + '\n' + timestamp(row.start) + ' --> ' + timestamp(row.end) + '\n' + row.text + '\n').join('\n'));
  evidence.sort((a, b) => a.start - b.start);
  const context = { schema_version: 1, title: series.title, overview: series.objective,
    metadata: { duration, fps }, source: series.source, revision: series.revision,
    retrieval: 'bm25+hashed_lexical', chapters, evidence };
  await writeFile(join(folder, 'video-context.json'), JSON.stringify(context, null, 2) + '\n');
  return { title: series.title, objective: series.objective, revision: series.revision, duration,
    hasAudio, chapters, sourceCounts: Object.fromEntries([...new Set(evidence.map(row => row.source))]
      .map(source => [source, evidence.filter(row => row.source === source).length])) };
}
