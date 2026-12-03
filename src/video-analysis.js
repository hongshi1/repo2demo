import { computed, onUnmounted, ref } from 'vue';
import CutEditor from './cut-editor.js';

async function request(url, options) {
  const method = options?.method ?? 'GET';
  const retries = ['GET', 'PUT'].includes(method) ? 3 : 0;
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(url, options);
    } catch (failure) {
      if (attempt === retries) throw failure;
    }
    if (response?.ok) return response.status === 204 ? null : response.json();
    if (response && (attempt === retries || ![429, 502, 503, 504].includes(response.status))) {
      throw new Error('请求失败（HTTP ' + response.status + '）');
    }
    const delay = 250 * 2 ** attempt + Math.random() * 100;
    await new Promise(resolve => setTimeout(resolve, delay));
  }
}

async function checksum(blob) {
  const buffer = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');
}

const jsonBody = (value) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(value) });

export default {
  components: { CutEditor },
  setup() {
    const file = ref(null);
    const captions = ref(null);
    const video = ref(null);
    const player = ref(null);
    const question = ref('');
    const result = ref(null);
    const error = ref('');
    const percent = ref(0);
    const busy = ref(false);
    const querying = ref(false);
    const lastVideo = ref(localStorage.getItem('repo2demo:last-analyzed'));
    const cutDirty = ref(false);
    const route = computed(() => video.value ? '/api/video/' + video.value.id : '');
    const labels = { queued: '等待解析', probing: '读取视频', extracting: '提取语音与画面文字',
      indexing: '构建证据索引', archiving: '归档视频证据', done: '视频证据就绪',
      failed: '解析失败', interrupted: '处理已中断' };
    let timer;

    async function refresh() {
      const activeRoute = route.value;
      const updated = await request(activeRoute);
      if (route.value !== activeRoute) return;
      video.value = updated;
      if (video.value.stage === 'done') {
        lastVideo.value = video.value.id;
        localStorage.setItem('repo2demo:last-analyzed', video.value.id);
      }
      if (!['done', 'failed', 'interrupted'].includes(video.value.stage)) {
        timer = setTimeout(() => refresh().catch(showError), 800);
      }
    }

    function canSwitchVideo() {
      return !cutDirty.value || window.confirm('离开当前视频会丢弃尚未保存的剪辑，继续吗？');
    }

    async function reopen() {
      if (busy.value || !lastVideo.value || !canSwitchVideo()) return;
      clearTimeout(timer);
      busy.value = true;
      result.value = null;
      error.value = '';
      video.value = { id: lastVideo.value };
      try { await refresh(); }
      catch (reason) { showError(reason); }
      finally { busy.value = false; }
    }

    function showError(reason) {
      error.value = reason.message;
    }

    async function upload() {
      if (!file.value || busy.value || !canSwitchVideo()) return;
      const source = file.value;
      const subtitle = captions.value;
      busy.value = true;
      error.value = '';
      percent.value = 0;
      result.value = null;
      video.value = null;
      clearTimeout(timer);
      try {
        const subtitleHash = subtitle ? await checksum(subtitle) : '-';
        const key = 'repo2demo:upload:' + [source.name, source.size, source.lastModified, subtitleHash].join(':');
        const resumeId = localStorage.getItem(key);
        let state;
        if (resumeId) {
          const response = await fetch('/api/video/uploads/' + resumeId);
          if (response.ok) state = await response.json();
          else if (response.status !== 404) throw new Error('无法读取已上传的分片');
        }
        if (!state) {
          state = await request('/api/video/uploads', jsonBody({ name: source.name, size: source.size }));
          localStorage.setItem(key, state.id);
        }
        const prefix = '/api/video/uploads/' + state.id;
        if (state.videoId) {
          video.value = { id: state.videoId };
        } else {
          const receipts = new Map(state.received.map(part => [part.number, part.sha256]));
          for (let index = 0; index < state.input.chunks; index++) {
            const part = source.slice(index * state.chunkBytes, (index + 1) * state.chunkBytes);
            const digest = await checksum(part);
            if (receipts.has(index) && receipts.get(index) !== digest) {
              localStorage.removeItem(key);
              throw new Error('本地文件内容与旧上传不一致，请重新开始上传。');
            }
            if (receipts.get(index) !== digest) {
              await request(prefix + '/chunks/' + index, {
                method: 'PUT', headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Sha256': digest },
                body: part,
              });
            }
            percent.value = Math.floor((index + 1) * 100 / state.input.chunks);
          }
          if (subtitle) {
            await request(prefix + '/subtitles', { method: 'PUT',
              headers: { 'Content-Type': 'application/octet-stream' }, body: subtitle });
          }
          video.value = await request(prefix + '/complete', { method: 'POST' });
        }
        percent.value = 100;
        await refresh();
      } catch (reason) {
        showError(reason);
      } finally {
        busy.value = false;
      }
    }

    async function resume() {
      error.value = '';
      try {
        await request(route.value + '/resume', { method: 'POST' });
        await refresh();
      } catch (reason) { showError(reason); }
    }

    async function search() {
      if (querying.value) return;
      querying.value = true;
      result.value = null;
      error.value = '';
      const activeRoute = route.value;
      try {
        const answer = await request(activeRoute + '/query', jsonBody({ question: question.value }));
        if (route.value === activeRoute) result.value = answer;
      } catch (reason) { if (route.value === activeRoute) showError(reason); }
      finally { querying.value = false; }
    }

    function seek(time) {
      if (player.value) {
        player.value.currentTime = time;
        player.value.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    }

    onUnmounted(() => clearTimeout(timer));
    return { file, captions, video, player, question, result, error, percent, busy, querying,
      route, labels, upload, resume, search, seek, cutDirty, lastVideo, reopen };
  },
  template: /* html */ `
    <form @submit.prevent="upload">
      <label for="analyze-video">本地 MP4</label>
      <input id="analyze-video" type="file" accept="video/mp4,.mp4" required
        :disabled="busy" @change="file = $event.target.files[0]">
      <label for="analyze-srt">已有字幕（可选）</label>
      <input id="analyze-srt" type="file" accept=".srt"
        :disabled="busy" @change="captions = $event.target.files[0]">
      <button :disabled="busy">{{ busy ? '上传中 ' + percent + '%' : '上传并提取证据' }}</button>
      <button v-if="lastVideo && (!video || video.id !== lastVideo || video.stage !== 'done')"
        type="button" class="cut-secondary reopen-video" :disabled="busy" @click="reopen">打开上次分析的视频</button>
    </form>
    <p v-if="error" role="alert">{{ error }}</p>
    <section v-if="video" aria-live="polite">
      <h2>{{ labels[video.stage] || '读取状态' }}</h2>
      <p v-if="video.progress?.error">{{ video.progress.error }}</p>
      <button v-if="['failed', 'interrupted', 'queued'].includes(video.stage)" @click="resume">继续分析</button>
      <template v-if="video.stage === 'done'">
        <video ref="player" controls aria-label="原片" :src="route + '/files/video.mp4'"></video>
        <p>语音 {{ video.sourceCounts.asr }} 段 · 字幕 {{ video.sourceCounts.subtitle }} 段 · 画面文字 {{ video.sourceCounts.ocr }} 段</p>
        <a :href="route + '/files/video-context.json'" download>下载 VideoContext</a>
        <form @submit.prevent="search">
          <label for="video-question">检索视频证据</label>
          <div class="controls">
            <input id="video-question" v-model="question" maxlength="500" required>
            <button :disabled="querying">{{ querying ? '检索中' : '查找证据' }}</button>
          </div>
        </form>
        <p v-if="result?.status === 'insufficient_evidence'">没有找到足够的证据。</p>
        <ul v-if="result?.assertions?.length">
          <li v-for="assertion in result.assertions" :key="assertion.statement">
            <strong>{{ assertion.verdict === 'conflict' ? '证据冲突' : '证据支持' }}</strong>
            {{ assertion.statement }}
            <span>（{{ assertion.citations.join('、') }}）</span>
          </li>
        </ul>
        <ol v-if="result?.claims?.length" class="video-claims">
          <li v-for="claim in result.claims" :key="claim.evidence_id">
            <button @click="seek(claim.start)">{{ claim.start.toFixed(1) }} 秒</button>
            <span>{{ claim.evidence_id }} · {{ claim.source }}</span> {{ claim.quote }}
            <a v-if="claim.frame" :href="route + '/' + claim.frame">查看画面</a>
          </li>
        </ol>
        <cut-editor :key="video.id" :route="route" :claims="result?.claims || []"
          @seek="seek" @dirty-change="cutDirty = $event" />
      </template>
    </section>
  `,
};
