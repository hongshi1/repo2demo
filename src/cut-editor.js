import { computed, onMounted, onUnmounted, ref, watch } from 'vue';

const CLIP_LIMIT = 24;
const TIME_LIMIT = 300;
const PAGE_SIZE = 12;
const sources = { asr: '语音', subtitle: '字幕', ocr: '画面文字' };

const seconds = value => Number(value.toFixed(3));
const bareClips = clips => clips.map(({ evidenceId, start, end }) => ({ evidenceId, start, end }));
const playTime = value => Number.isFinite(value) && value >= 0;

function cutProblem(clips, evidence, duration) {
  if (clips.length > CLIP_LIMIT) return '每份草稿最多可包含 24 个片段。';
  let total = 0;
  for (const [index, clip] of clips.entries()) {
    const source = evidence.get(clip.evidenceId);
    const prefix = '第 ' + (index + 1) + ' 段';
    if (!source) return prefix + '的来源证据不存在，请移除此段。';
    if (!playTime(clip.start) || !playTime(clip.end) || clip.start >= clip.end || clip.end > duration)
      return prefix + '的起止时间须在原片范围内，且开始时间早于结束时间。';
    if (clip.start >= source.end || clip.end <= source.start)
      return prefix + '须覆盖至少一部分来源证据。';
    total += clip.end - clip.start;
  }
  return total > TIME_LIMIT + 1e-8 ? '成片总时长超过 300 秒，请缩短或移除片段。' : '';
}

async function invoke(url, method = 'GET', data) {
  const options = { method, cache: 'no-store' };
  if (data) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(data);
  }
  const response = await fetch(url, options);
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    const message = detail.detail || detail.message || detail.error;
    const error = new Error(typeof message === 'string' ? message : '请求失败（HTTP ' + response.status + '）');
    error.status = response.status;
    throw error;
  }
  return response.json();
}

export default {
  props: { route: { type: String, required: true }, claims: { type: Array, default: () => [] } },
  emits: ['seek', 'dirty-change'],
  setup(props, { emit }) {
    const revision = ref(null);
    const duration = ref(0);
    const evidence = ref([]);
    const clips = ref([]);
    const saved = ref('[]');
    const working = ref('');
    const notice = ref('');
    const failure = ref('');
    const conflict = ref(false);
    const exported = ref(null);
    const keyword = ref('');
    const sourceFilter = ref('');
    const visible = ref(PAGE_SIZE);
    let nextKey = 0;

    const index = computed(() => new Map(evidence.value.map(row => [row.id, row])));
    const queryEvidence = computed(() => {
      const ids = new Set(props.claims.map(claim => claim.evidence_id));
      return evidence.value.filter(row => ids.has(row.id)).sort((a, b) => a.start - b.start || a.end - b.end);
    });
    const matches = computed(() => {
      const needle = keyword.value.trim().toLowerCase();
      const rows = sourceFilter.value === 'query' ? queryEvidence.value : evidence.value;
      return rows.filter(row =>
        (!sources[sourceFilter.value] || row.source === sourceFilter.value) &&
        (!needle || (row.id + ' ' + row.text).toLowerCase().includes(needle)));
    });
    const serial = computed(() => JSON.stringify(bareClips(clips.value)));
    const dirty = computed(() => serial.value !== saved.value);
    const problem = computed(() => cutProblem(clips.value, index.value, duration.value));
    const length = computed(() => seconds(clips.value.reduce((sum, clip) => sum +
      (playTime(clip.start) && playTime(clip.end) ? Math.max(0, clip.end - clip.start) : 0), 0)));
    const selected = computed(() => new Set(clips.value.map(clip => clip.evidenceId)));
    const exportCurrent = computed(() => !dirty.value && !conflict.value && exported.value?.revision === revision.value);

    watch([keyword, sourceFilter, queryEvidence], () => { visible.value = PAGE_SIZE; });
    watch(dirty, value => emit('dirty-change', value), { flush: 'sync' });
    function beforeUnload(event) {
      if (dirty.value) { event.preventDefault(); event.returnValue = ''; }
    }
    onMounted(() => { window.addEventListener('beforeunload', beforeUnload); load(); });
    onUnmounted(() => { window.removeEventListener('beforeunload', beforeUnload); emit('dirty-change', false); });

    const endpoint = props.route + '/cut';
    function apply(data) {
      revision.value = data.revision;
      duration.value = data.duration;
      evidence.value = data.evidence;
      clips.value = data.clips.map(clip => ({ ...clip, key: ++nextKey }));
      saved.value = JSON.stringify(bareClips(clips.value));
      conflict.value = false;
    }
    async function action(name, run) {
      if (working.value) return;
      failure.value = '';
      notice.value = '';
      working.value = name;
      try { await run(); }
      catch (error) {
        if (error.status === 409 && (name === 'save' || name === 'export')) {
          // A concurrent render or save can hold the lock without changing the revision.
          const latest = await invoke(endpoint).catch(() => null);
          conflict.value = latest !== null && latest.revision !== revision.value;
          failure.value = conflict.value
            ? '服务器上的草稿已有新版本。当前编辑已保留，可重新载入服务器版本。'
            : '草稿正被其他操作占用，请稍后重试。';
        } else if (error.status === 429) {
          failure.value = '剪辑队列已满，请稍后重试。';
        } else { failure.value = error.message; }
      } finally { working.value = ''; }
    }
    function load() {
      if (dirty.value && !window.confirm('重新载入会丢弃尚未保存的编辑，继续吗？')) return;
      return action('load', async () => {
        apply(await invoke(endpoint));
        exported.value = null;
      });
    }
    function save() {
      if (!dirty.value || conflict.value || problem.value) return;
      return action('save', async () => {
        apply(await invoke(endpoint, 'PUT', { revision: revision.value, clips: bareClips(clips.value) }));
        exported.value = null;
        notice.value = '草稿已保存。';
      });
    }
    function render() {
      if (dirty.value || conflict.value || !clips.value.length || problem.value) return;
      return action('export', async () => {
        exported.value = await invoke(endpoint + '/export', 'POST', { revision: revision.value });
        notice.value = '成片与证据清单已生成。';
      });
    }
    function add(rows) {
      let added = 0;
      let skipped = 0;
      let trimmed = false;
      let remaining = TIME_LIMIT - clips.value.reduce((sum, clip) => sum + clip.end - clip.start, 0);
      for (const row of rows) {
        if (selected.value.has(row.id)) continue;
        const start = Math.max(0, row.start);
        const end = Math.min(duration.value, row.end, start + remaining);
        const clip = { evidenceId: row.id, start, end };
        if (cutProblem([...clips.value, clip], index.value, duration.value)) { skipped++; continue; }
        clips.value.push({ ...clip, key: ++nextKey });
        remaining -= end - start;
        trimmed ||= end < row.end - 1e-8;
        added++;
      }
      notice.value = added ? '已添加 ' + added + ' 个片段。' : '没有可追加的片段。';
      if (trimmed) notice.value += ' 已按剩余时长截取片段，可在时间线调整。';
      if (skipped) notice.value += ' 有 ' + skipped + ' 段超出剪辑范围或预算。';
    }
    function move(position, offset) {
      const dest = position + offset;
      if (dest < 0 || dest >= clips.value.length) return;
      const [clip] = clips.value.splice(position, 1);
      clips.value.splice(dest, 0, clip);
    }
    return { revision, duration, evidence, clips, working, notice, failure, conflict, exported, keyword,
      sourceFilter, visible, queryEvidence, matches, dirty, problem, length, selected, exportCurrent,
      index, sources, seconds, playTime, add, move, load, save, render, pageSize: PAGE_SIZE };
  },
  template: /* html */ `
    <div class="cut-editor" aria-labelledby="cut-title">
      <div class="cut-heading"><div><h2 id="cut-title">证据剪辑</h2>
        <p class="cut-muted" v-if="revision !== null">原片 {{ seconds(duration) }} 秒 · {{ evidence.length }} 条来源证据</p>
      </div><button class="cut-secondary" :disabled="Boolean(working)" @click="load">重新载入草稿</button></div>
      <p v-if="working === 'load'" role="status">正在读取草稿…</p>
      <p v-if="failure" class="cut-error" role="alert">{{ failure }}</p>
      <template v-if="revision !== null">
        <fieldset :disabled="Boolean(working)" class="cut-fields">
          <legend>来源证据</legend>
          <div class="cut-tools">
            <label>筛选证据<input type="search" v-model="keyword" placeholder="输入证据编号或原文"></label>
            <label>证据来源<select v-model="sourceFilter">
              <option value="">全部来源</option><option value="query">本次检索</option>
              <option v-for="(label, source) in sources" :key="source" :value="source">{{ label }}</option>
            </select></label>
          </div>
          <div class="cut-query" v-if="claims.length">
            <span>本次检索有 {{ queryEvidence.length }} 条已入库证据</span>
            <button class="cut-secondary" :disabled="queryEvidence.every(row => selected.has(row.id)) || !!problem"
              @click="add(queryEvidence)">按原片顺序加入检索结果</button>
          </div>
          <ul class="cut-source-list" v-if="matches.length">
            <li v-for="row in matches.slice(0, visible)" :key="row.id" :data-evidence="row.id">
              <div><span class="cut-meta">{{ row.id }} · {{ sources[row.source] || row.source }} · {{ seconds(row.start) }}–{{ seconds(row.end) }} 秒</span>
                <p>{{ row.text }}</p></div>
              <div class="cut-buttons"><button class="cut-secondary" @click="$emit('seek', row.start)">定位原片</button>
                <button :disabled="selected.has(row.id) || clips.length >= 24 || !!problem" @click="add([row])">{{ selected.has(row.id) ? '已加入' : '加入' }}</button></div>
            </li>
          </ul>
          <p class="cut-muted" v-else>没有符合条件的证据。</p>
          <button class="cut-secondary" v-if="matches.length > visible" @click="visible += pageSize">显示更多（剩余 {{ matches.length - visible }} 条）</button>
        </fieldset>
        <fieldset :disabled="Boolean(working)" class="cut-fields">
          <legend>剪辑时间线</legend>
          <p class="cut-muted">共 {{ clips.length }}/24 段 · {{ length }}/300 秒 · 版本 {{ revision }}{{ dirty ? ' · 有未保存编辑' : '' }}</p>
          <p v-if="!clips.length">从上方证据选择要保留的片段。</p>
          <ol v-else class="cut-timeline">
            <li v-for="(clip, pos) in clips" :key="clip.key" :data-clip="clip.evidenceId">
              <div class="cut-heading"><strong>片段 {{ pos + 1 }} · {{ clip.evidenceId }}</strong>
                <div class="cut-buttons"><button class="cut-secondary" :disabled="pos === 0" @click="move(pos,-1)">上移</button>
                <button class="cut-secondary" :disabled="pos === clips.length - 1" @click="move(pos,1)">下移</button>
                <button class="cut-remove" @click="clips.splice(pos,1)">移除</button></div></div>
              <p>{{ index.get(clip.evidenceId)?.text }}</p>
              <div class="cut-trim">
                <label>开始（秒）<input type="number" min="0" :max="duration" step="any" v-model.number="clip.start"></label>
                <label>结束（秒）<input type="number" min="0" :max="duration" step="any" v-model.number="clip.end"></label>
                <button class="cut-secondary" :disabled="!playTime(clip.start) || clip.start > duration" @click="$emit('seek', clip.start)">定位片段</button>
              </div>
            </li>
          </ol>
          <p v-if="problem" class="cut-error" role="alert">{{ problem }}</p>
          <div class="cut-actions"><button :disabled="!dirty || !!problem || conflict" @click="save">{{ working === 'save' ? '保存中…' : '保存草稿' }}</button>
            <button class="cut-secondary" :disabled="dirty || conflict || !!problem || !clips.length" @click="render">{{ working === 'export' ? '正在导出…' : '导出成片' }}</button></div>
        </fieldset>
        <p v-if="notice" class="cut-notice" role="status">{{ notice }}</p>
        <div class="cut-export" v-if="exportCurrent"><h3>成片预览 · 版本 {{ exported.revision }}</h3>
          <video :key="exported.videoUrl" :src="exported.videoUrl" controls preload="metadata" aria-label="成片预览"></video>
          <nav aria-label="剪辑工件"><a :href="exported.videoUrl" download>下载 MP4</a><a :href="exported.manifestUrl" download>下载证据清单</a></nav>
        </div>
      </template>
    </div>`,
};
