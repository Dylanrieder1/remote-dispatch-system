<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { pushAiAlert, uploadBrowserRecording } from '../lib/api';
import { captureAlertSnapshot, drawOverlay, runRuleInference } from '../lib/aiEngine';
import { WhepPlayer } from '../lib/webrtc';
import type {
  AiAlertRecord,
  AiDetectionBox,
  AiModelRecord,
  AiRuleRecord,
  ClientConfig,
  DeviceTelemetry,
  StreamRecord,
  WebRtcStatsSnapshot,
} from '../types';

const props = defineProps<{
  sessionId: string | null;
  streams: StreamRecord[];
  activeStreamKey: string | null;
  telemetryByStream: Record<string, DeviceTelemetry>;
  clientConfig: ClientConfig;
  aiModels: AiModelRecord[];
  aiRules: AiRuleRecord[];
}>();

const emit = defineEmits<{
  (e: 'select-stream', streamKey: string): void;
  (e: 'rename-stream', stream: StreamRecord): void;
  (e: 'kick-stream', stream: StreamRecord): void;
  (e: 'delete-stream', stream: StreamRecord): void;
  (e: 'annotate', payload: { dataUrl: string; streamKey: string | null }): void;
  (e: 'clear-annotation'): void;
  (e: 'request-republish', streamKey: string | null): void;
  (e: 'ai-alert', alert: AiAlertRecord): void;
  (e: 'toast', text: string): void;
}>();

const videoEl = ref<HTMLVideoElement | null>(null);
const overlayCanvasEl = ref<HTMLCanvasElement | null>(null);
const viewMode = ref<'single' | 'grid'>('single');
const selectedGridKeys = ref<string[]>([]);
const gridPlayers = new Map<string, WhepPlayer>();
const gridVideoRefs = new Map<string, HTMLVideoElement>();
const gridCanvasRefs = new Map<string, HTMLCanvasElement>();
const aiCellStatus = ref<Record<string, { text: string; hit: boolean; latencyMs: number | null }>>({});
let aiRoundRobinIdx = 0;

// AI real-time detection state (browser-edge WASM inference, zero server CPU overhead)
const aiEnabled = ref(false);
const aiStatus = ref('');
const aiLatencyMs = ref<number | null>(null);
let aiLoopTimer: number | null = null;
let aiRunning = false;
const lastAlertAtByKey = new Map<string, number>();

const playState = ref<'idle' | 'connecting' | 'connected' | 'disconnected' | 'failed'>('idle');
const playError = ref('');
const muted = ref(true);
const stats = ref<WebRtcStatsSnapshot>({
  rttMs: null,
  jitterMs: null,
  bitrateKbps: null,
  packetsLost: 0,
  fps: null,
  resolution: '-',
});

const isRecording = ref(false);
const recordingSec = ref(0);
let recorder: MediaRecorder | null = null;
let recChunks: Blob[] = [];
let recTimer: number | null = null;
let recStartAt = 0;

let player: WhepPlayer | null = null;

const fieldStreams = computed(() => props.streams.filter((s) => s.role === 'field'));
const activeStream = computed(() =>
  fieldStreams.value.find((s) => s.streamKey === props.activeStreamKey) ?? null
);
const activeTelemetry = computed(() =>
  props.activeStreamKey ? props.telemetryByStream[props.activeStreamKey] ?? null : null
);

const gridStreams = computed(() => {
  const chosen = new Set(selectedGridKeys.value);
  return fieldStreams.value.filter((s) => chosen.has(s.streamKey)).slice(0, 9);
});

const gridLayoutClass = computed(() => {
  const n = gridStreams.value.length;
  if (n <= 1) return 'cols-1';
  if (n <= 4) return 'cols-2';
  return 'cols-3';
});

function getMatchingRulesForStream(streamKey: string | null): AiRuleRecord[] {
  return props.aiRules.filter((r) => {
    if (!r.enabled) return false;
    if (r.sessionId && r.sessionId !== props.sessionId) return false;
    if (r.streamKey && r.streamKey !== streamKey) return false;
    return props.aiModels.some((m) => m.id === r.modelId && m.enabled && m.fileExists);
  });
}

function toggleGridKey(streamKey: string): void {
  const idx = selectedGridKeys.value.indexOf(streamKey);
  if (idx >= 0) {
    selectedGridKeys.value.splice(idx, 1);
  } else {
    if (selectedGridKeys.value.length >= 9) {
      emit('toast', '多画面同窗最多同时显示 9 路');
      return;
    }
    selectedGridKeys.value.push(streamKey);
  }
}

function selectAllGridStreams(onlyLive = false): void {
  const list = onlyLive ? fieldStreams.value.filter((s) => s.status === 'live') : fieldStreams.value;
  selectedGridKeys.value = list.slice(0, 9).map((s) => s.streamKey);
}

function clearGridSelection(): void {
  selectedGridKeys.value = [];
}

function setGridVideoRef(streamKey: string, el: unknown): void {
  if (el instanceof HTMLVideoElement) {
    gridVideoRefs.set(streamKey, el);
  } else {
    gridVideoRefs.delete(streamKey);
  }
}

function setGridCanvasRef(streamKey: string, el: unknown): void {
  if (el instanceof HTMLCanvasElement) {
    gridCanvasRefs.set(streamKey, el);
  } else {
    gridCanvasRefs.delete(streamKey);
  }
}

function clearCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  ctx?.clearRect(0, 0, canvas.width, canvas.height);
}

async function stopAllGridPlayers(): Promise<void> {
  const entries = Array.from(gridPlayers.entries());
  gridPlayers.clear();
  for (const [, p] of entries) {
    await p.stop();
  }
}

async function syncGridPlayers(): Promise<void> {
  if (viewMode.value !== 'grid') {
    await stopAllGridPlayers();
    return;
  }
  const activeKeys = new Set(gridStreams.value.map((s) => s.streamKey));
  for (const [k, p] of Array.from(gridPlayers.entries())) {
    if (!activeKeys.has(k)) {
      await p.stop();
      gridPlayers.delete(k);
      clearCanvas(gridCanvasRefs.get(k));
    }
  }
  for (const st of gridStreams.value) {
    const el = gridVideoRefs.get(st.streamKey);
    if (!el) continue;
    if (st.status !== 'live') {
      const existing = gridPlayers.get(st.streamKey);
      if (existing) {
        await existing.stop();
        gridPlayers.delete(st.streamKey);
        el.srcObject = null;
        clearCanvas(gridCanvasRefs.get(st.streamKey));
      }
      continue;
    }
    if (!gridPlayers.has(st.streamKey)) {
      const p = new WhepPlayer({ iceServers: props.clientConfig.iceServers });
      gridPlayers.set(st.streamKey, p);
      p.play(st.whepUrl, el).catch(() => undefined);
    }
  }
}

// Keep selectedGridKeys clean when streams are deleted, and auto-populate when entering grid for the first time
watch(
  () => fieldStreams.value.map((s) => s.streamKey).join(','),
  () => {
    const valid = new Set(fieldStreams.value.map((s) => s.streamKey));
    selectedGridKeys.value = selectedGridKeys.value.filter((k) => valid.has(k));
    if (viewMode.value === 'grid' && selectedGridKeys.value.length === 0 && fieldStreams.value.length > 0) {
      selectAllGridStreams(false);
    }
  }
);

watch(viewMode, (next) => {
  clearAiOverlay();
  if (next === 'grid') {
    stopPlay();
    if (selectedGridKeys.value.length === 0 && fieldStreams.value.length > 0) {
      selectAllGridStreams(false);
    }
    window.setTimeout(syncGridPlayers, 60);
  } else {
    stopAllGridPlayers();
    window.setTimeout(() => startPlay(true), 60);
  }
  if (aiEnabled.value) {
    if (aiLoopTimer !== null) clearTimeout(aiLoopTimer);
    aiLoopTimer = window.setTimeout(runAiStep, 300);
  }
});

watch(
  () => gridStreams.value.map((s) => `${s.streamKey}:${s.status}`).join(','),
  () => {
    if (viewMode.value === 'grid') {
      window.setTimeout(syncGridPlayers, 60);
    }
  }
);

function clearAiOverlay(): void {
  clearCanvas(overlayCanvasEl.value);
  for (const c of gridCanvasRefs.values()) {
    clearCanvas(c);
  }
  aiCellStatus.value = {};
}

function stopAiLoop(): void {
  if (aiLoopTimer !== null) {
    clearTimeout(aiLoopTimer);
    aiLoopTimer = null;
  }
  aiStatus.value = '';
  aiLatencyMs.value = null;
  clearAiOverlay();
}

async function detectOnTarget(
  targetStreamKey: string | null,
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement
): Promise<{ detCount: number; hitCount: number; latencyMs: number; delayMs: number; statusText: string }> {
  const rules = getMatchingRulesForStream(targetStreamKey);
  if (rules.length === 0) {
    clearCanvas(canvas);
    return { detCount: 0, hitCount: 0, latencyMs: 0, delayMs: 1200, statusText: '无匹配规则' };
  }

  const allDetections: AiDetectionBox[] = [];
  const roiOverlays: Array<{ points: Array<{ x: number; y: number }>; label?: string }> = [];
  let maxLatency = 0;
  let minDelay = 1200;
  let hitCount = 0;

  for (const rule of rules) {
    const model = props.aiModels.find((m) => m.id === rule.modelId && m.enabled && m.fileExists);
    if (!model) continue;
    minDelay = Math.min(minDelay, Math.max(350, rule.sampleIntervalMs));
    rule.roiPolygons.forEach((pts, idx) => {
      roiOverlays.push({ points: pts, label: `${rule.name}#${idx + 1}` });
    });

    const res = await runRuleInference(video, model, rule);
    if (res.latencyMs > maxLatency) maxLatency = res.latencyMs;
    allDetections.push(...res.detections);

    const hit = res.detections.find((d) => d.inRoi);
    if (hit) {
      hitCount++;
      const cooldownKey = `${rule.id}:${targetStreamKey || 'global'}:${hit.label}`;
      const lastAt = lastAlertAtByKey.get(cooldownKey) || 0;
      if (Date.now() - lastAt >= rule.cooldownSec * 1000) {
        lastAlertAtByKey.set(cooldownKey, Date.now());
        const snapshotDataUrl = captureAlertSnapshot(video, hit, rule.roiPolygons);
        pushAiAlert({
          sessionId: props.sessionId,
          streamKey: targetStreamKey,
          ruleId: rule.id,
          ruleName: rule.name,
          modelId: model.id,
          modelName: model.name,
          label: hit.label,
          confidence: hit.confidence,
          box: hit,
          snapshotDataUrl,
        })
          .then((r) => emit('ai-alert', r.alert))
          .catch(() => undefined);
      }
    }
  }

  drawOverlay(canvas, video, allDetections, roiOverlays);
  const statusText = hitCount > 0 ? `告警命中 ${allDetections.length}` : allDetections.length ? `识别 ${allDetections.length}` : '正常';
  return { detCount: allDetections.length, hitCount, latencyMs: maxLatency, delayMs: minDelay, statusText };
}

async function runAiStep(): Promise<void> {
  if (!aiEnabled.value || aiRunning) return;
  aiRunning = true;
  let nextDelay = 600;

  try {
    if (viewMode.value === 'single') {
      const video = videoEl.value;
      const canvas = overlayCanvasEl.value;
      const rules = getMatchingRulesForStream(props.activeStreamKey);
      if (!video || !canvas || playState.value !== 'connected' || !video.videoWidth) {
        aiStatus.value = rules.length ? '等待视频帧...' : '无已启用的匹配规则';
        clearCanvas(canvas);
        nextDelay = 1200;
      } else if (rules.length === 0) {
        aiStatus.value = '请在「AI 监管」页启用至少一条规则';
        clearCanvas(canvas);
        nextDelay = 1500;
      } else {
        aiStatus.value = '检测中...';
        const res = await detectOnTarget(props.activeStreamKey, video, canvas);
        aiLatencyMs.value = res.latencyMs;
        aiStatus.value = res.statusText;
        nextDelay = res.delayMs;
      }
    } else {
      // Multi-view round-robin: detect ALL checked & ready streams fairly without blocking UI
      const candidates = gridStreams.value
        .map((st) => ({
          st,
          video: gridVideoRefs.get(st.streamKey),
          canvas: gridCanvasRefs.get(st.streamKey),
        }))
        .filter((x): x is { st: StreamRecord; video: HTMLVideoElement; canvas: HTMLCanvasElement } =>
          Boolean(x.video && x.canvas && x.video.videoWidth > 0 && x.st.status === 'live')
        );

      if (candidates.length === 0) {
        aiStatus.value = '多画面无在线视频帧';
        nextDelay = 1000;
      } else {
        const pick = candidates[aiRoundRobinIdx % candidates.length]!;
        aiRoundRobinIdx = (aiRoundRobinIdx + 1) % candidates.length;
        const res = await detectOnTarget(pick.st.streamKey, pick.video, pick.canvas);
        aiCellStatus.value = {
          ...aiCellStatus.value,
          [pick.st.streamKey]: { text: res.statusText, hit: res.hitCount > 0, latencyMs: res.latencyMs },
        };
        aiLatencyMs.value = res.latencyMs;
        aiStatus.value = `多路轮询 (${candidates.length} 路) · ${pick.st.deviceName}`;
        // Spread work smoothly so N streams share CPU fairly
        nextDelay = Math.max(180, Math.round(res.delayMs / candidates.length));
      }
    }
  } catch (err) {
    aiStatus.value = err instanceof Error ? err.message : '推理异常';
    nextDelay = 1000;
  } finally {
    aiRunning = false;
    if (aiEnabled.value) {
      aiLoopTimer = window.setTimeout(runAiStep, nextDelay);
    }
  }
}

function toggleAi(): void {
  aiEnabled.value = !aiEnabled.value;
  if (aiEnabled.value) {
    const modeMsg =
      viewMode.value === 'grid'
        ? `已开启多路 AI 轮询检测（覆盖当前勾选的 ${gridStreams.value.length} 路画面）`
        : '已开启本地 AI 检测（切换至「多画面」可并发检测多路摄像头）';
    emit('toast', modeMsg);
    runAiStep();
  } else {
    stopAiLoop();
    emit('toast', '已关闭 AI 检测');
  }
}

function captureSnapshotDataUrl(): string | null {
  if (viewMode.value === 'single') {
    const video = videoEl.value;
    if (video && video.videoWidth && video.videoHeight) {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/jpeg', 0.85);
      }
    }
  }
  for (const v of gridVideoRefs.values()) {
    if (v.videoWidth && v.videoHeight) {
      const canvas = document.createElement('canvas');
      canvas.width = v.videoWidth;
      canvas.height = v.videoHeight;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/jpeg', 0.85);
      }
    }
  }
  return null;
}

defineExpose({ captureSnapshotDataUrl });

const handlePageHide = () => {
  player?.stopKeepalive();
  for (const p of gridPlayers.values()) p.stopKeepalive();
};

onMounted(() => {
  window.addEventListener('pagehide', handlePageHide);
  if (viewMode.value === 'single' && activeStream.value) {
    startPlay(true);
  }
});

let lastPlayedKey = '';
let lastPlayedStatus = '';
let playStartToken = 0;
let stagePlaying = false;
let zeroBitrateTicks = 0;
let autoRefreshedOnFreeze = false;

async function startPlay(force = false): Promise<void> {
  if (viewMode.value !== 'single') return;
  playError.value = '';
  const st = activeStream.value;
  if (!st || !videoEl.value) {
    lastPlayedKey = '';
    lastPlayedStatus = '';
    await stopPlay();
    return;
  }
  if (
    !force &&
    st.streamKey === lastPlayedKey &&
    st.status === lastPlayedStatus &&
    (playState.value === 'connected' || playState.value === 'connecting')
  ) {
    return;
  }
  lastPlayedKey = st.streamKey;
  lastPlayedStatus = st.status;
  zeroBitrateTicks = 0;
  if (force) autoRefreshedOnFreeze = false;
  const myToken = ++playStartToken;
  stagePlaying = true;
  playState.value = 'connecting';
  if (!player) {
    // Do NOT capture myToken here — WhepPlayer already filters superseded PCs via playSeq!
    // Capturing myToken caused callbacks to permanently drop updates after the 2nd startPlay().
    player = new WhepPlayer({
      iceServers: props.clientConfig.iceServers,
      onStateChange: (state) => {
        if (!stagePlaying || viewMode.value !== 'single') return;
        if (state === 'connected') playState.value = 'connected';
        else if (state === 'connecting' || state === 'new') playState.value = 'connecting';
        else if (state === 'disconnected') playState.value = 'disconnected';
        else if (state === 'failed') {
          playState.value = 'failed';
          playError.value = 'WebRTC 媒体通道连接失败（请检查云端 8000 UDP/TCP 端口与 TURN 中继）';
        }
      },
      onStats: (snap) => {
        if (!stagePlaying || viewMode.value !== 'single') return;
        stats.value = snap;
        if (snap.resolution !== '-' && playState.value === 'connecting') {
          playState.value = 'connected';
        }
        // Detect frozen stream (0 kbps / 0 fps) while still marked live and trigger gentle recovery once
        if (playState.value === 'connected' && activeStream.value?.status === 'live') {
          const stalled = (snap.bitrateKbps ?? 0) === 0 && (snap.fps ?? 0) === 0;
          if (stalled) {
            zeroBitrateTicks++;
            if (zeroBitrateTicks === 5 && !autoRefreshedOnFreeze) {
              autoRefreshedOnFreeze = true;
              emit('toast', '检测到视频画面卡顿，正在请求手机端恢复推流...');
              emit('request-republish', activeStream.value.streamKey);
            }
          } else {
            zeroBitrateTicks = 0;
            autoRefreshedOnFreeze = false;
          }
        }
      },
    });
  }
  try {
    const outcome = await player.play(st.whepUrl, videoEl.value);
    if (outcome === 'aborted' || myToken !== playStartToken) {
      return;
    }
  } catch (err) {
    if (myToken !== playStartToken) return;
    if (err instanceof DOMException && err.name === 'AbortError') return;
    playState.value = 'failed';
    playError.value = err instanceof Error ? err.message : '拉流失败';
  }
}

function handleVideoPlaying(): void {
  if (stagePlaying && viewMode.value === 'single' && playState.value === 'connecting') {
    playState.value = 'connected';
  }
}

async function stopPlay(): Promise<void> {
  playStartToken++;
  stagePlaying = false;
  lastPlayedKey = '';
  lastPlayedStatus = '';
  if (isRecording.value) {
    stopBrowserRecording();
  }
  await player?.stop();
  if (videoEl.value) {
    videoEl.value.srcObject = null;
  }
  playState.value = 'idle';
  stats.value = { rttMs: null, jitterMs: null, bitrateKbps: null, packetsLost: 0, fps: null, resolution: '-' };
}

watch(
  () => (activeStream.value ? `${activeStream.value.streamKey}|${activeStream.value.whepUrl}|${activeStream.value.status}` : ''),
  (next, prev) => {
    if (viewMode.value !== 'single') return;
    if (!next) {
      stopPlay();
      return;
    }
    const [nextKey, , nextStatus] = next.split('|');
    const [prevKey, , prevStatus] = (prev || '').split('|');
    if (nextKey !== prevKey || (nextStatus === 'live' && prevStatus !== 'live')) {
      startPlay(true);
    }
  }
);

function toggleMute(): void {
  muted.value = !muted.value;
  if (videoEl.value) {
    videoEl.value.muted = muted.value;
    if (!muted.value) videoEl.value.play().catch(() => undefined);
  }
}

function captureForAnnotation(): void {
  const video = videoEl.value;
  if (!video || !video.videoWidth || !video.videoHeight) {
    emit('toast', '当前无有效视频帧，请先等待视频播放');
    return;
  }
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL('image/png');
  emit('annotate', { dataUrl, streamKey: props.activeStreamKey });
}

function pickRecorderMime(): string {
  const candidates = [
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=h264,opus',
    'video/webm',
    'video/mp4',
  ];
  for (const m of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) {
      return m;
    }
  }
  return '';
}

function startBrowserRecording(): void {
  if (!props.sessionId || !videoEl.value) return;
  const stream = (videoEl.value.srcObject as MediaStream | null) ?? player?.stream ?? null;
  if (!stream || stream.getTracks().length === 0) {
    emit('toast', '当前没有可录制的媒体流');
    return;
  }
  if (typeof MediaRecorder === 'undefined') {
    emit('toast', '当前浏览器不支持 MediaRecorder 录制');
    return;
  }
  const mimeType = pickRecorderMime();
  recChunks = [];
  recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) recChunks.push(ev.data);
  };

  recorder.onstop = async () => {
    if (recTimer !== null) {
      clearInterval(recTimer);
      recTimer = null;
    }
    const durationSec = Math.max(0.5, (Date.now() - recStartAt) / 1000);
    isRecording.value = false;
    recordingSec.value = 0;

    if (!recChunks.length || !props.sessionId) return;
    const blob = new Blob(recChunks, { type: recorder?.mimeType || 'video/webm' });
    recChunks = [];
    try {
      await uploadBrowserRecording({
        sessionId: props.sessionId,
        streamKey: props.activeStreamKey,
        blob,
        durationSec,
      });
      emit('toast', '浏览器录制已保存，可在「录制与日志」中回放');
    } catch (err) {
      emit('toast', err instanceof Error ? err.message : '录制上传失败');
    }
  };

  recStartAt = Date.now();
  recordingSec.value = 0;
  isRecording.value = true;
  recorder.start(1000);
  recTimer = window.setInterval(() => {
    recordingSec.value = Math.floor((Date.now() - recStartAt) / 1000);
  }, 500);
  emit('toast', '已开始浏览器端录制');
}

function stopBrowserRecording(): void {
  if (recorder && recorder.state !== 'inactive') {
    recorder.stop();
  }
}

onBeforeUnmount(() => {
  window.removeEventListener('pagehide', handlePageHide);
  stopAiLoop();
  stopAllGridPlayers();
  stopPlay();
});
</script>

<template>
  <section class="stage-wrap">
    <!-- Multi-stream switcher -->
    <div class="stream-strip">
      <div class="strip-label">现场视频流 ({{ fieldStreams.length }})</div>
      <div class="strip-list">
        <div v-if="fieldStreams.length === 0" class="strip-empty">
          等待手机扫码推流，或使用左侧「FFmpeg 测试流」
        </div>
        <div
          v-for="st in fieldStreams"
          :key="st.streamKey"
          role="button"
          tabindex="0"
          class="stream-tab"
          :class="{ active: activeStreamKey === st.streamKey, live: st.status === 'live' }"
          @click="emit('select-stream', st.streamKey)"
          @keyup.enter="emit('select-stream', st.streamKey)"
        >
          <span class="st-dot"></span>
          <span class="st-name">{{ st.deviceName }}</span>
          <code class="st-key">{{ st.streamKey }}</code>
          <span class="st-state">{{ st.status === 'live' ? '在线' : st.status === 'offline' ? '离线' : '待推流' }}</span>
          <button
            type="button"
            class="st-del"
            title="删除该路视频流记录并断开"
            @click.stop="emit('delete-stream', st)"
          >
            ×
          </button>
        </div>
      </div>

      <div class="strip-manage">
        <button
          type="button"
          class="sm-btn"
          :class="{ on: viewMode === 'grid' }"
          title="切换单画面 / 自由勾选多画面同窗（最多 9 路，支持多路轮询 AI 检测）"
          @click="viewMode = viewMode === 'single' ? 'grid' : 'single'"
        >
          {{ viewMode === 'grid' ? '切回单画面' : '多画面同窗' }}
        </button>
        <template v-if="activeStream">
          <button type="button" class="sm-btn" title="重命名当前视频流" @click="emit('rename-stream', activeStream)">
            重命名
          </button>
          <button
            v-if="activeStream.status !== 'offline'"
            type="button"
            class="sm-btn warn"
            title="强制断开并吊销该路推流 Token"
            @click="emit('kick-stream', activeStream)"
          >
            断开
          </button>
          <button type="button" class="sm-btn danger" title="从会话中移除该视频流" @click="emit('delete-stream', activeStream)">
            删除
          </button>
        </template>
      </div>
    </div>

    <!-- Multi-view stream selector bar -->
    <div v-if="viewMode === 'grid'" class="grid-selector">
      <span class="gs-label">勾选同窗显示 ({{ gridStreams.length }}/9)：</span>
      <div class="gs-list">
        <label
          v-for="st in fieldStreams"
          :key="st.streamKey"
          class="gs-chip"
          :class="{ checked: selectedGridKeys.includes(st.streamKey), live: st.status === 'live' }"
        >
          <input
            type="checkbox"
            :checked="selectedGridKeys.includes(st.streamKey)"
            @change="toggleGridKey(st.streamKey)"
          />
          <span class="st-dot"></span>
          <span>{{ st.deviceName }}</span>
        </label>
      </div>
      <div class="gs-actions">
        <button type="button" class="sm-btn" @click="selectAllGridStreams(false)">全选</button>
        <button type="button" class="sm-btn" @click="selectAllGridStreams(true)">仅在线</button>
        <button type="button" class="sm-btn" @click="clearGridSelection">清空</button>
      </div>
    </div>

    <!-- Main video container -->
    <div class="video-box">
      <div v-if="viewMode === 'grid'" class="grid-wall" :class="gridLayoutClass">
        <div
          v-for="st in gridStreams"
          :key="st.streamKey"
          class="grid-cell"
          :class="{
            active: activeStreamKey === st.streamKey,
            'ai-hit': aiCellStatus[st.streamKey]?.hit,
          }"
        >
          <video :ref="(el) => setGridVideoRef(st.streamKey, el)" autoplay playsinline muted></video>
          <canvas :ref="(el) => setGridCanvasRef(st.streamKey, el)" class="ai-overlay"></canvas>
          <div class="grid-label">
            <span class="st-dot" :class="{ live: st.status === 'live' }"></span>
            {{ st.deviceName }} · {{ st.status === 'live' ? '在线' : '待推流' }}
          </div>
          <div
            v-if="aiEnabled && aiCellStatus[st.streamKey]"
            class="grid-ai-pill"
            :class="{ hit: aiCellStatus[st.streamKey]?.hit }"
          >
            {{ aiCellStatus[st.streamKey]?.text }}
            <span v-if="aiCellStatus[st.streamKey]?.latencyMs" class="mono">
              {{ aiCellStatus[st.streamKey]?.latencyMs }}ms
            </span>
          </div>
          <button
            type="button"
            class="grid-zoom-btn"
            title="放大到单画面模式"
            @click="emit('select-stream', st.streamKey); viewMode = 'single'"
          >
            放大
          </button>
        </div>
        <div v-if="gridStreams.length === 0" class="video-placeholder">
          <h3>请勾选上方要同窗显示的视频流</h3>
          <p>最多支持 9 路同窗并发显示（1×1 / 2×2 / 3×3 自动布局），开启 AI 检测后会轮询检测全部已勾选的在线画面。</p>
        </div>
      </div>

      <template v-else>
        <video ref="videoEl" autoplay playsinline :muted="muted" @playing="handleVideoPlaying"></video>
        <canvas ref="overlayCanvasEl" class="ai-overlay"></canvas>
      </template>

      <div v-if="viewMode === 'single' && !activeStream" class="video-placeholder">
        <h3>请选择或等待一路现场视频流</h3>
        <p>手机扫描左侧二维码加入后，将自动出现在上方流切换栏中。</p>
      </div>

      <div v-else-if="viewMode === 'single' && playState !== 'connected'" class="video-overlay-msg">
        <span v-if="playState === 'connecting'">正在建立 WebRTC WHEP 播放链路...</span>
        <template v-else-if="playState === 'failed' || playState === 'disconnected'">
          <span>{{ playError || '播放连接已断开' }}</span>
          <button type="button" @click="startPlay(true)">重试拉流</button>
        </template>
      </div>

      <!-- Top-left stats HUD -->
      <div v-if="viewMode === 'single' && activeStream" class="stats-hud">
        <span class="hud-pill" :class="playState">
          <i class="dot"></i>
          {{ playState === 'connected' ? '实时播放中' : playState === 'connecting' ? '连接中' : playState === 'failed' ? '拉流失败' : '等待推流' }}
        </span>
        <span class="hud-pill mono">RTT {{ stats.rttMs !== null ? `${stats.rttMs} ms` : '-' }}</span>
        <span class="hud-pill mono">抖动 {{ stats.jitterMs !== null ? `${stats.jitterMs} ms` : '-' }}</span>
        <span class="hud-pill mono">{{ stats.bitrateKbps !== null ? `${stats.bitrateKbps} kbps` : '-' }}</span>
        <span class="hud-pill mono">{{ stats.resolution }} · {{ stats.fps ?? '-' }}fps</span>
        <span v-if="stats.packetsLost > 0" class="hud-pill warn mono">丢包 {{ stats.packetsLost }}</span>
      </div>

      <!-- Top-right mobile telemetry -->
      <div v-if="viewMode === 'single' && activeTelemetry" class="telemetry-hud">
        <span>{{ activeTelemetry.cameraFacing === 'user' ? '前置镜头' : '后置镜头' }}</span>
        <span :class="{ bad: activeTelemetry.micMuted }">{{ activeTelemetry.micMuted ? '现场已静音' : '现场拾音中' }}</span>
        <span v-if="activeTelemetry.torchOn" class="amber">闪光灯已开</span>
      </div>

      <div v-if="isRecording" class="rec-indicator">
        <i class="rec-dot"></i>
        浏览器录制中 {{ recordingSec }}s
      </div>

      <div v-if="aiEnabled" class="ai-hud">
        <i class="ai-dot"></i>
        <span>AI：{{ aiStatus || '准备中' }}</span>
        <span v-if="aiLatencyMs !== null" class="mono">({{ aiLatencyMs }}ms)</span>
      </div>
    </div>

    <!-- Action toolbar -->
    <div class="toolbar">
      <div class="tb-group">
        <button class="tb-btn primary" type="button" :disabled="viewMode !== 'single' || !activeStream" @click="captureForAnnotation">
          截图并标注
        </button>
        <button class="tb-btn" type="button" :disabled="!sessionId" @click="emit('clear-annotation')">
          清除手机标注
        </button>
        <button
          class="tb-btn"
          :class="{ rec: isRecording }"
          type="button"
          :disabled="viewMode !== 'single' || !activeStream"
          @click="isRecording ? stopBrowserRecording() : startBrowserRecording()"
        >
          {{ isRecording ? `停止并保存 (${recordingSec}s)` : '开始录制' }}
        </button>
        <button
          class="tb-btn"
          :class="{ ai: aiEnabled }"
          type="button"
          :disabled="fieldStreams.length === 0"
          @click="toggleAi"
        >
          {{ aiEnabled ? '停止 AI 检测' : '开启 AI 检测' }}
        </button>
      </div>

      <div class="tb-group">
        <button class="tb-btn" type="button" @click="toggleMute">
          {{ muted ? '🔇 取消静音' : '🔊 静音播放' }}
        </button>
        <button
          class="tb-btn"
          type="button"
          :disabled="!activeStream"
          title="通知手机端重启摄像头/WHIP 推流（免退会话）"
          @click="emit('request-republish', activeStream?.streamKey ?? null)"
        >
          重置手机推流
        </button>
        <button class="tb-btn" type="button" :disabled="!activeStream" @click="startPlay(true)">
          刷新拉流
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.stage-wrap {
  flex: 1;
  min-width: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  overflow: hidden;
}

.stream-strip {
  display: flex;
  align-items: center;
  gap: 10px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 8px 10px;
  min-height: 46px;
}

.strip-label {
  font-size: 12px;
  color: var(--muted);
  white-space: nowrap;
}

.strip-list {
  display: flex;
  gap: 8px;
  overflow-x: auto;
  flex: 1;
  align-items: center;
}

.strip-empty {
  font-size: 12px;
  color: var(--muted);
}

.stream-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
  border-radius: 8px;
  padding: 5px 10px;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;
}

.stream-tab.active {
  border-color: var(--accent);
  background: rgba(14, 165, 233, 0.16);
}

.st-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #64748b;
}

.stream-tab.live .st-dot {
  background: var(--ok);
  box-shadow: 0 0 8px var(--ok);
}

.st-key {
  font-size: 10px;
  color: var(--muted);
}

.st-state {
  font-size: 10px;
  color: #cbd5e1;
}

.st-del {
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: 14px;
  line-height: 1;
  padding: 0 2px;
  cursor: pointer;
}

.st-del:hover {
  color: #fca5a5;
}

.strip-manage {
  display: flex;
  gap: 5px;
  flex-shrink: 0;
}

.sm-btn {
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
  border-radius: 6px;
  padding: 4px 8px;
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}

.sm-btn.warn {
  border-color: rgba(245, 158, 11, 0.45);
  color: #fcd34d;
}

.sm-btn.danger {
  border-color: rgba(239, 68, 68, 0.45);
  color: #fca5a5;
}

.video-box {
  position: relative;
  flex: 1;
  min-height: 260px;
  background: #05080d;
  border: 1px solid var(--border);
  border-radius: 14px;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
}

.video-box video {
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #05080d;
}

.video-placeholder,
.video-overlay-msg {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  background: rgba(5, 8, 13, 0.72);
  text-align: center;
  padding: 20px;
}

.video-placeholder h3 {
  margin: 0;
  font-size: 17px;
}

.video-placeholder p {
  margin: 0;
  font-size: 13px;
  color: var(--muted);
}

.video-overlay-msg button {
  border: 0;
  background: var(--accent-strong);
  color: #fff;
  border-radius: 8px;
  padding: 7px 14px;
  font-size: 13px;
  cursor: pointer;
}

.stats-hud {
  position: absolute;
  top: 10px;
  left: 10px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.telemetry-hud {
  position: absolute;
  top: 10px;
  right: 10px;
  display: flex;
  gap: 6px;
}

.hud-pill,
.telemetry-hud span {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  background: rgba(8, 13, 20, 0.8);
  border: 1px solid rgba(148, 163, 184, 0.25);
  font-size: 11px;
  backdrop-filter: blur(6px);
}

.hud-pill .dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #94a3b8;
}

.hud-pill.connected .dot {
  background: var(--ok);
  box-shadow: 0 0 8px var(--ok);
}

.hud-pill.connecting .dot {
  background: var(--warn);
}

.hud-pill.failed .dot {
  background: var(--danger);
}

.hud-pill.warn {
  border-color: rgba(245, 158, 11, 0.55);
  color: #fde68a;
}

.telemetry-hud .bad {
  color: #fca5a5;
}

.telemetry-hud .amber {
  color: #fcd34d;
}

.mono {
  font-variant-numeric: tabular-nums;
}

.rec-indicator {
  position: absolute;
  bottom: 12px;
  right: 12px;
  background: rgba(220, 38, 38, 0.9);
  color: #fff;
  padding: 5px 12px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.rec-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #fff;
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.tb-group {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.tb-btn {
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  border-radius: 9px;
  padding: 8px 13px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}

.tb-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.tb-btn.primary {
  border-color: var(--accent-strong);
  background: var(--accent-strong);
  color: #fff;
  font-weight: 600;
}

.tb-btn.rec {
  border-color: var(--danger);
  background: rgba(239, 68, 68, 0.2);
  color: #fecaca;
}

.tb-btn.ai {
  border-color: #22c55e;
  background: rgba(34, 197, 94, 0.2);
  color: #86efac;
  font-weight: 600;
}

.sm-btn.on {
  border-color: var(--accent);
  color: var(--accent);
}

.ai-overlay {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
  z-index: 4;
}

.ai-hud {
  position: absolute;
  bottom: 12px;
  left: 12px;
  z-index: 5;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: rgba(8, 13, 20, 0.85);
  border: 1px solid rgba(34, 197, 94, 0.5);
  color: #bbf7d0;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 11px;
  backdrop-filter: blur(6px);
}

.ai-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #22c55e;
  box-shadow: 0 0 8px #22c55e;
}

.grid-selector {
  display: flex;
  align-items: center;
  gap: 8px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 6px 10px;
  flex-wrap: wrap;
}

.gs-label {
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
}

.gs-list {
  display: flex;
  gap: 6px;
  flex: 1;
  min-width: 140px;
  overflow-x: auto;
  align-items: center;
}

.gs-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg);
  font-size: 11px;
  color: #cbd5e1;
  cursor: pointer;
  white-space: nowrap;
}

.gs-chip.checked {
  border-color: var(--accent);
  background: rgba(14, 165, 233, 0.16);
  color: #fff;
}

.gs-chip.live .st-dot {
  background: var(--ok);
}

.gs-actions {
  display: flex;
  gap: 5px;
}

.grid-wall {
  width: 100%;
  height: 100%;
  display: grid;
  gap: 6px;
  padding: 6px;
  background: #05080d;
}

.grid-wall.cols-1 {
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
}

.grid-wall.cols-2 {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  grid-template-rows: repeat(2, minmax(0, 1fr));
}

.grid-wall.cols-3 {
  grid-template-columns: repeat(3, minmax(0, 1fr));
  grid-template-rows: repeat(3, minmax(0, 1fr));
}

.grid-cell {
  position: relative;
  border: 1px solid rgba(148, 163, 184, 0.2);
  border-radius: 8px;
  overflow: hidden;
  background: #080d14;
}

.grid-cell.active {
  border-color: var(--accent);
}

.grid-cell.ai-hit {
  border-color: #ef4444;
  box-shadow: inset 0 0 0 1px rgba(239, 68, 68, 0.65);
}

.grid-cell video {
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.grid-ai-pill {
  position: absolute;
  top: 8px;
  left: 8px;
  z-index: 5;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.82);
  border: 1px solid rgba(34, 197, 94, 0.5);
  color: #bbf7d0;
  font-size: 10px;
}

.grid-ai-pill.hit {
  background: rgba(185, 28, 28, 0.9);
  border-color: #fca5a5;
  color: #fff;
  font-weight: 600;
}

.grid-zoom-btn {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 5;
  border: 1px solid rgba(148, 163, 184, 0.35);
  background: rgba(8, 13, 20, 0.78);
  color: #e2e8f0;
  border-radius: 6px;
  padding: 2px 8px;
  font-size: 10px;
  cursor: pointer;
}

.grid-zoom-btn:hover {
  border-color: var(--accent);
  color: #fff;
}

.grid-label {
  position: absolute;
  left: 8px;
  bottom: 8px;
  z-index: 5;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(8, 13, 20, 0.78);
  font-size: 11px;
  color: #e2e8f0;
}

.grid-label .st-dot.live {
  background: var(--ok);
}
</style>
