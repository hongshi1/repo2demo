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
const demo = '/api/demos/demo-check';
const analysis = '/api/video/derived-check';
let bridgeRequests = 0;
let statusReads = 0;
let uploads = 0;
let releaseBridge;
let staleQuery;
const pageErrors = [];
const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  await context.addInitScript(() => localStorage.setItem('repo2demo:last-analyzed', 'editor-check'));
  await context.route(origin + '/**', async route => {
    const path = new URL(route.request().url()).pathname;
    const respond = (json, status = 200) => route.fulfill({ status, json });
    if (path.startsWith('/api/video/uploads')) uploads++;
    if (path === '/api/demos') return respond({ id: 'demo-check' }, 202);
    if (path === demo) return respond({ id: 'demo-check', stage: 'done' });
    if (path === demo + '/analysis') {
      assert.equal(route.request().method(), 'POST');
      bridgeRequests++;
      if (bridgeRequests === 1) return respond({}, 503);
      await new Promise(resolve => { releaseBridge = resolve; });
      return respond({ id: 'derived-check' }, 202);
    }
    if (path === analysis) {
      statusReads++;
      return respond({ id: 'derived-check', stage: statusReads === 1 ? 'queued' : 'done',
        sourceCounts: { asr: 0, subtitle: 1, ocr: 1 } });
    }
    if (path === analysis + '/cut') return respond({ revision: 0, clips: [], duration: 500, evidence });
    if (path === analysis + '/query') return respond({ claims: [], trace: [
      { role: 'planner', mode: 'search', budget: 900 },
      { role: 'executor', operation: 'retrieve', candidates: 5 },
      { role: 'executor', operation: 'targeted_frame_ocr', frames: 3, matched: 1 },
      { role: 'critic', operation: 'verify_source_and_time', accepted: 2 },
    ] });
    if (path === api) return respond({ id: 'editor-check', stage: 'done', sourceCounts: { asr: 1, ocr: 1, subtitle: 1 } });
    if (path === api + '/query') {
      if (route.request().postDataJSON().question === 'delayed') { staleQuery = route; return; }
      const hit = e => ({ evidence_id: e.id, start: e.start, end: e.end, source: e.source, quote: e.text });
      return respond({ claims: [hit(evidence[1]), hit(evidence[0]),
        hit({ ...evidence[0], id: 'V000075', start: 7.5, end: 8 })],
        assertions: [{ statement: 'Compare the indicated frames.', verdict: 'conflict',
          citations: ['V000075', 'E0001'] }] });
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
  const citations = page.getByRole('list', { name: '结论与引用' });
  for (const [name, start] of [['回看 V000075 · 7.5 秒', 7.5], ['回看 E0001 · 2.0 秒', 2]]) {
    await button(name, citations).click();
    assert.equal(await page.getByLabel('原片', { exact: true }).evaluate(node => node.currentTime), start);
  }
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
  // A running query must never replace the next video's evidence or keep its controls busy.
  await page.getByLabel('检索视频证据').fill('delayed');
  await Promise.all([page.waitForRequest(r => r.url().endsWith(api + '/query')), button('查找证据').click()]);
  await button('加入', page.locator('[data-evidence="E0003"]')).click();
  await button('录制教程').click();
  await button('生成教程').click();
  page.once('dialog', dialog => dialog.dismiss());
  await button('分析这段教程').click();
  assert.equal(bridgeRequests, 0);
  await button('分析视频').click();
  assert.ok(await clip('E0003').isVisible());
  await button('录制教程').click();
  page.once('dialog', dialog => dialog.accept());
  await button('分析这段教程').click();
  await page.getByRole('alert').filter({ hasText: '无法打开教程分析' }).waitFor();
  assert.equal(bridgeRequests, 1);
  await button('分析视频').click();
  assert.ok(await clip('E0003').isVisible());
  await button('录制教程').click();
  page.once('dialog', dialog => dialog.accept());
  await button('分析这段教程').click();
  assert.equal(await button('正在打开分析…').isDisabled(), true);
  releaseBridge();
  await page.getByRole('heading', { name: '等待解析' }).waitFor();
  await page.getByRole('heading', { name: '视频证据就绪' }).waitFor();
  assert.equal(await citations.count(), 0);
  assert.equal(await page.getByLabel('检索视频证据').inputValue(), '');
  assert.equal(await button('查找证据').isEnabled(), true);
  await staleQuery.fulfill({ status: 500, json: {} });
  await page.getByLabel('检索视频证据').fill('verify');
  await button('查找证据').click();
  await page.getByText('查看 Agent 检索过程').click();
  for (const text of ['定向检索', '命中 5 条候选证据', '补读 3 帧', '接受 2 条证据引用']) {
    assert.ok(await page.locator('details').getByText(text, { exact: false }).last().isVisible());
  }
  assert.equal(await page.getByRole('alert').count(), 0);
  await button('加入', page.locator('[data-evidence="E0001"]')).click();
  await button('录制教程').click();
  await button('分析这段教程').click();
  assert.ok(await clip('E0001').isVisible());
  assert.equal(bridgeRequests, 2);
  assert.equal(uploads, 0);
  assert.deepEqual(pageErrors, []);
  console.log('Verified evidence editing, persistence, conflict recovery, demo handoff and query traces in Chromium.');
} finally {
  await browser.close();
}
