import { createApp, ref, computed, onUnmounted } from 'vue';
import VideoAnalysis from './video-analysis.js';
import './style.css';

createApp({
  components: { VideoAnalysis },
  setup() {
    const mode = ref('record');
    const goal = ref('演示如何设置请求超时');
    const run = ref(null);
    const error = ref('');
    const active = ref(false);
    const analysisPanel = ref(null);
    const connecting = ref(false);
    const labels = {
      queued: '等待执行', planning: '规划演示步骤', starting_app: '启动示例应用',
      demovie_capture: '采集真实界面', browser_replay: '操作并验证', rendering: '合成视频',
      done: '教程已生成', failed: '生成失败', interrupted: '执行中断',
    };
    const api = computed(() => run.value ? '/api/demos/' + run.value.id : '');
    let timer;
    async function refresh() {
      const response = await fetch(api.value);
      if (!response.ok) throw new Error('无法读取运行状态');
      run.value = await response.json();
      if (!['done', 'failed', 'interrupted'].includes(run.value.stage)) {
        timer = setTimeout(() => refresh().catch(fail), 750);
      } else active.value = false;
    }
    function fail(reason) { active.value = false; error.value = reason.message; }
    async function start() {
      if (active.value || connecting.value || !goal.value.trim()) return;
      error.value = '';
      active.value = true;
      run.value = null;
      try {
        const response = await fetch('/api/demos', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ goal: goal.value }),
        });
        if (!response.ok) throw new Error(response.status === 429 ? '任务队列已满' : '无法创建任务');
        run.value = await response.json();
        await refresh();
      } catch (reason) { fail(reason); }
    }
    async function analyzeRun() {
      if (connecting.value || run.value?.stage !== 'done') return;
      connecting.value = true;
      error.value = '';
      try {
        if (await analysisPanel.value.analyzeTutorial(run.value.id)) mode.value = 'analysis';
      } catch (reason) { error.value = '无法打开教程分析。' + reason.message; }
      finally { connecting.value = false; }
    }
    onUnmounted(() => clearTimeout(timer));
    return { goal, run, error, active, api, labels, start, mode, analysisPanel, connecting, analyzeRun };
  },
  template: '<main>' +
    '<header><span>Repo2Demo</span><p>真实浏览器操作 · 可复核的软件教程</p></header>' +
    '<nav class="modes" aria-label="工作模式">' +
    '<button @click="mode = \'record\'" :aria-pressed="mode === \'record\'">录制教程</button>' +
    '<button @click="mode = \'analysis\'" :disabled="connecting" :aria-pressed="mode === \'analysis\'">分析视频</button></nav>' +
    '<video-analysis ref="analysisPanel" v-show="mode === \'analysis\'" />' +
    '<div v-show="mode === \'record\'"><form @submit.prevent="start"><label for="goal">演示目标</label>' +
    '<div class="controls"><input id="goal" v-model="goal" maxlength="300" required>' +
    '<button :disabled="active || connecting">{{ active ? "正在生成" : "生成教程" }}</button></div>' +
    '<p class="hint">示例应用支持设置请求超时或重试次数。</p></form>' +
    '<p v-if="error" role="alert">{{ error }}</p>' +
    '<section v-if="run" aria-live="polite"><h2>{{ labels[run.stage] ?? "读取状态" }}</h2>' +
    '<p v-if="run.error">{{ run.error }}</p><p v-if="run.plan">{{ run.plan.title }}</p>' +
    '<video v-if="run.stage === \'done\'" controls :src="api + \'/files/tutorial.mp4\'">' +
    '</video>' +
    '<button v-if="run.stage === \'done\'" :disabled="connecting || analysisPanel?.busy" @click="analyzeRun">' +
    '{{ connecting ? "正在打开分析…" : "分析这段教程" }}</button>' +
    '<ol v-if="run.verification"><li v-for="step in run.verification.steps" :key="step.step">' +
    '<a :href="api + \'/evidence/\' + step.step">{{ step.action }}</a> {{ step.actual }}</li></ol>' +
    '<nav v-if="run.artifacts?.length" aria-label="工件下载">' +
    '<a v-for="name in run.artifacts" :key="name" :href="api + \'/files/\' + name" download>{{ name }}</a></nav>' +
    '</section></div></main>',
}).mount('#app');
