// Run "npm run build" first. This checks the shipped Vue bundle in Chromium with a
// revision-aware API fixture; scripts/check-video-analysis.py exercises the real service.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const origin = 'http://repo2demo.test';
const api = '/api/video/editor-check';
const assets = new URL('../frontend-dist/', import.meta.url);
const evidence = [
  { id: 'E0001', source: 'ocr', start: 2, end: 4, text: 'Timeout = 30' },
  { id: 'E0002', source: 'subtitle', start: 8, end: 10, text: 'Settings saved' },
  { id: 'E0003', source: 'asr', start: 12, end: 14, text: 'Reload to verify' },
  { id: 'E0004', source: 'subtitle', start: 20, end: 470, text: 'Extended walkthrough' },
];
let saved = { revision: 0, clips: [], duration: 500, evidence };
let renderBusy = true;
const pageErrors = [];
const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  await context.addInitScript(() => localStorage.setItem('repo2demo:last-analyzed', 'editor-check'));
  await context.route(origin + '/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const respond = (json, status = 200) => route.fulfill({ status, json });
    if (path === api) return respond({ id: 'editor-check', stage: 'done', sourceCounts: { asr: 1, ocr: 1, subtitle: 1 } });
    if (path === api + '/query') {
      const hit = e => ({ evidence_id: e.id, start: e.start, end: e.end, source: e.source, quote: e.text });
      return respond({ claims: [hit(evidence[1]), hit(evidence[0]),
        hit({ ...evidence[0], id: 'Q_TEMP' })] });
    }
    if (path === api + '/cut') {
      if (route.request().method() === 'PUT') {
        const payload = route.request().postDataJSON();
        if (payload.revision !== saved.revision) return respond({}, 409);
        saved = { ...saved, revision: saved.revision + 1, clips: payload.clips };
      }
      return respond(saved);
    }
    if (path === api + '/cut/export') {
      if (renderBusy) { renderBusy = false; return respond({}, 409); }
      const { revision } = route.request().postDataJSON();
      assert.equal(revision, saved.revision);
      return respond({ revision, videoUrl: api + '/cut/exports/' + revision + '/video.mp4',
        manifestUrl: api + '/cut/exports/' + revision + '/manifest.json' });
    }
    if (path.endsWith('.mp4')) return route.fulfill({ status: 204 });
    if (path === '/' || /^\/assets\/[\w.-]+\.(js|css)$/.test(path)) {
      return route.fulfill({ path: fileURLToPath(new URL(path === '/' ? 'index.html' : path.slice(1), assets)) });
    }
    return route.fulfill({ status: 404 });
  });

  async function openEditor(page) {
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto(origin);
    await page.getByRole('button', { name: '分析视频' }).click();
    await page.getByRole('button', { name: '打开上次分析的视频' }).click();
    await page.locator('[data-evidence="E0001"]').waitFor();
  }
  const page = await context.newPage();
  const other = await context.newPage();
  await openEditor(page);
  await openEditor(other);
  const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
  const clip = id => page.locator('[data-clip="' + id + '"]');
  await page.getByLabel('检索视频证据').fill('timeout');
  await button('查找证据').click();
  await button('按原片顺序加入检索结果').click();
  assert.deepEqual(await page.locator('[data-clip]').evaluateAll(rows => rows.map(row => row.dataset.clip)), ['E0001', 'E0002']);
  await page.getByLabel('证据来源').selectOption('ocr');
  assert.equal(await page.locator('[data-evidence]').count(), 1);
  await page.getByLabel('筛选证据').fill('not-present');
  assert.equal(await page.locator('[data-evidence]').count(), 0);
  await page.getByLabel('筛选证据').fill('');
  await page.getByLabel('证据来源').selectOption('');
  await button('加入', page.locator('[data-evidence="E0004"]')).click();
  assert.equal(await clip('E0004').getByLabel('结束（秒）').inputValue(), '316');
  await button('移除', clip('E0004')).click();
  await button('加入', page.locator('[data-evidence="E0003"]')).click();
  await button('移除', clip('E0003')).click();
  await button('上移', clip('E0002')).click();
  await clip('E0001').getByLabel('开始（秒）').fill('5');
  assert.equal(await button('保存草稿').isDisabled(), true);
  await clip('E0001').getByLabel('开始（秒）').fill('2.5');
  await clip('E0002').getByLabel('结束（秒）').fill('400');
  assert.equal(await button('保存草稿').isDisabled(), true);
  await clip('E0002').getByLabel('结束（秒）').fill('10');
  await button('定位片段', clip('E0001')).click();
  assert.equal(await page.getByLabel('原片', { exact: true }).evaluate(node => node.currentTime), 2.5);
  assert.equal(await button('导出成片').isDisabled(), true);
  await button('保存草稿').click();
  await page.getByText('草稿已保存。').waitFor();
  assert.deepEqual(saved.clips, [
    { evidenceId: 'E0002', start: 8, end: 10 },
    { evidenceId: 'E0001', start: 2.5, end: 4 },
  ]);
  await button('加入', other.locator('[data-evidence="E0003"]')).click();
  await button('保存草稿', other).click();
  await other.getByText('服务器上的草稿已有新版本。', { exact: false }).waitFor();
  assert.equal(await other.locator('[data-clip="E0003"]').count(), 1);
  assert.equal(await button('保存草稿', other).isDisabled(), true);
  other.once('dialog', dialog => dialog.dismiss());
  await button('重新载入草稿', other).click();
  assert.equal(await other.locator('[data-clip="E0003"]').count(), 1);
  other.once('dialog', dialog => dialog.accept());
  await button('重新载入草稿', other).click();
  await other.locator('[data-clip="E0001"]').waitFor();
  assert.equal(await other.locator('[data-clip="E0003"]').count(), 0);

  await openEditor(page);
  assert.equal(await clip('E0001').getByLabel('开始（秒）').inputValue(), '2.5');
  await button('导出成片').click();
  await page.getByText('草稿正被其他操作占用，请稍后重试。').waitFor();
  await button('导出成片').click();
  await page.getByLabel('成片预览', { exact: true }).waitFor();
  assert.equal(await page.getByRole('link', { name: '下载 MP4' }).getAttribute('href'), api + '/cut/exports/1/video.mp4');
  assert.equal(await page.getByRole('link', { name: '下载证据清单' }).getAttribute('href'), api + '/cut/exports/1/manifest.json');
  assert.deepEqual(pageErrors, []);
  console.log('Verified evidence selection, editing, persistence, optimistic conflicts and render retry in Chromium.');
} finally {
  await browser.close();
}
