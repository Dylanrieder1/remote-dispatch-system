<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import AiSupervisionPanel from '../components/AiSupervisionPanel.vue';
import AnnotationModal from '../components/AnnotationModal.vue';
import ControlPanel from '../components/ControlPanel.vue';
import HistoryPanel from '../components/HistoryPanel.vue';
import SessionSidebar from '../components/SessionSidebar.vue';
import VideoStage from '../components/VideoStage.vue';
import {
  createSession,
  deleteSession,
  deleteStream,
  endSession,
  fetchAiModels,
  fetchAiRules,
  fetchConfig,
  fetchSessionDetail,
  fetchSessions,
  fetchSrsStreams,
  kickStream,
  pushAnnotation,
  renameSession,
  renameStream,
  sendMessageRest,
} from '../lib/api';
import { PlatformWsClient } from '../lib/ws';
import type {
  AiAlertRecord,
  AiModelRecord,
  AiRuleRecord,
  AnnotationRecord,
  ClientConfig,
  DeviceTelemetry,
  IntercomState,
  MessageRecord,
  PhotoRecord,
  PresenceInfo,
  SessionRecord,
  SessionSummary,
  StreamRecord,
  WsEnvelope,
} from '../types';

const props = defineProps<{
  authEnabled?: boolean;
  username?: string | null;
}>();

const emit = defineEmits<{
  (e: 'logout'): void;
}>();

const mainView = ref<'live' | 'ai' | 'history'>('live');
const sessions = ref<SessionSummary[]>([]);
const activeSession = ref<SessionRecord | null>(null);
const streams = ref<StreamRecord[]>([]);
const activeStreamKey = ref<string | null>(null);
const messages = ref<MessageRecord[]>([]);
const photos = ref<PhotoRecord[]>([]);
const annotations = ref<AnnotationRecord[]>([]);
const aiModels = ref<AiModelRecord[]>([]);
const aiRules = ref<AiRuleRecord[]>([]);
const liveAiAlerts = ref<AiAlertRecord[]>([]);
const unreadAiAlerts = ref(0);
const videoStageRef = ref<InstanceType<typeof VideoStage> | null>(null);
let lastLiveSnapshot: string | null = null;
const telemetryByStream = ref<Record<string, DeviceTelemetry>>({});
const intercomState = ref<IntercomState>({ active: false, streamKey: null, whepUrl: null });
const presence = ref<PresenceInfo>({ platformCount: 0, mobileCount: 0, clients: [] });
const wsConnected = ref(false);
const srsReachable = ref<boolean | null>(null);

const clientConfig = ref<ClientConfig>({
  candidateIp: '127.0.0.1',
  httpPort: 8088,
  httpsPort: 8443,
  publicHttpBase: location.origin,
  publicHttpsBase: location.origin,
  publicBaseOverride: '',
  srsRtmpPort: 1935,
  iceServers: [],
  publishTokenTtlSec: 7200,
});

const annotatingImage = ref<string | null>(null);
const annotatingStreamKey = ref<string | null>(null);
const annotatingSessionId = ref<string | null>(null);
const incomingMobileAnnotation = ref<AnnotationRecord | null>(null);
const systemShuttingDown = ref(false);

const toastText = ref('');
let toastTimer: number | null = null;
let wsClient: PlatformWsClient | null = null;
let healthTimer: number | null = null;

const fieldStreams = computed(() => streams.value.filter((s) => s.role === 'field'));

function showToast(text: string): void {
  toastText.value = text;
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastText.value = '';
  }, 2800);
}

function autoSelectFieldStream(): void {
  const list = fieldStreams.value;
  if (activeStreamKey.value && list.some((s) => s.streamKey === activeStreamKey.value)) {
    return;
  }
  const live = list.find((s) => s.status === 'live');
  activeStreamKey.value = live?.streamKey ?? list[0]?.streamKey ?? null;
}

function upsertStream(updated: StreamRecord): void {
  const idx = streams.value.findIndex((s) => s.streamKey === updated.streamKey);
  if (idx >= 0) {
    streams.value.splice(idx, 1, updated);
  } else {
    streams.value.unshift(updated);
  }
  if (updated.role === 'field') {
    if (!activeStreamKey.value || (updated.status === 'live' && !fieldStreams.value.some((s) => s.streamKey === activeStreamKey.value && s.status === 'live'))) {
      activeStreamKey.value = updated.streamKey;
    } else {
      autoSelectFieldStream();
    }
  }
}

function handleWsMessage(msg: WsEnvelope): void {
  if (msg.type === 'ws:connected') {
    const data = msg.data as {
      session?: SessionRecord;
      streams?: StreamRecord[];
      messages?: MessageRecord[];
      photos?: PhotoRecord[];
      annotations?: AnnotationRecord[];
      intercom?: IntercomState;
      presence?: PresenceInfo;
    };
    if (data.session) activeSession.value = data.session;
    if (Array.isArray(data.streams)) streams.value = data.streams;
    if (Array.isArray(data.messages)) messages.value = data.messages;
    if (Array.isArray(data.photos)) photos.value = data.photos;
    if (Array.isArray(data.annotations)) annotations.value = data.annotations;
    if (data.intercom) intercomState.value = data.intercom;
    if (data.presence) presence.value = data.presence;
    autoSelectFieldStream();
    return;
  }

  if (msg.type === 'presence:update') {
    presence.value = msg.data as PresenceInfo;
    return;
  }

  if (msg.type === 'stream:status') {
    const st = msg.data as StreamRecord;
    upsertStream(st);
    refreshSessionsList();
    if (st.role === 'field' && st.status === 'live') {
      showToast(`现场流已上线：${st.deviceName}`);
    }
    return;
  }

  if (msg.type === 'message:new') {
    const m = msg.data as MessageRecord;
    if (!messages.value.some((x) => x.id === m.id)) {
      messages.value.push(m);
    }
    return;
  }

  if (msg.type === 'photo:new') {
    const p = msg.data as PhotoRecord;
    if (!photos.value.some((x) => x.id === p.id)) {
      photos.value.unshift(p);
      showToast(`收到现场抓拍：${p.deviceName}`);
      refreshSessionsList();
    }
    return;
  }

  if (msg.type === 'annotation:new') {
    const a = msg.data as AnnotationRecord;
    if (!annotations.value.some((x) => x.id === a.id)) {
      annotations.value.unshift(a);
    }
    if (a.authorRole === 'mobile') {
      incomingMobileAnnotation.value = a;
      showToast(`收到现场标注：${a.authorName || '现场手机'}`);
      refreshSessionsList();
    }
    return;
  }

  if (msg.type === 'config:updated') {
    clientConfig.value = msg.data as ClientConfig;
    if (clientConfig.value.publicBaseOverride) {
      showToast('公网穿透已就绪，扫码二维码已自动切换为公网地址');
    } else {
      showToast('已恢复为当前网卡访问地址');
    }
    return;
  }

  if (msg.type === 'system:shutdown') {
    handleSystemShutdown();
    return;
  }

  if (msg.type === 'intercom:state') {
    intercomState.value = msg.data as IntercomState;
    return;
  }

  if (msg.type === 'device:telemetry') {
    const t = msg.data as DeviceTelemetry;
    if (t.streamKey) {
      telemetryByStream.value = { ...telemetryByStream.value, [t.streamKey]: t };
    }
    return;
  }

  if (msg.type === 'recording:new' || msg.type === 'recording:updated' || msg.type === 'recording:deleted') {
    refreshSessionsList();
    if (msg.type === 'recording:new') {
      showToast('已生成新的会话录制记录');
    }
    return;
  }

  if (msg.type === 'session:updated') {
    const updated = msg.data as SessionRecord;
    if (activeSession.value?.id === updated.id) {
      activeSession.value = updated;
    }
    refreshSessionsList();
    return;
  }

  if (msg.type === 'session:ended') {
    const ended = msg.data as SessionRecord;
    if (activeSession.value?.id === ended.id) {
      activeSession.value = ended;
    }
    refreshSessionsList();
    showToast('会话已结束，所有推流 Token 已吊销');
    return;
  }

  if (msg.type === 'session:deleted') {
    const payload = msg.data as { id?: string };
    const deletedId = payload?.id || msg.sessionId;
    if (activeSession.value?.id === deletedId) {
      handleRemovedActiveSession(deletedId);
    } else {
      refreshSessionsList();
    }
    return;
  }

  if (msg.type === 'stream:deleted') {
    const payload = msg.data as { streamKey?: string };
    if (payload?.streamKey) {
      streams.value = streams.value.filter((s) => s.streamKey !== payload.streamKey);
      if (activeStreamKey.value === payload.streamKey) {
        activeStreamKey.value = null;
      }
      autoSelectFieldStream();
      refreshSessionsList();
    }
    return;
  }

  if (msg.type === 'ai:config-updated') {
    refreshAiConfig();
    return;
  }

  if (msg.type === 'ai:alert') {
    const alert = msg.data as AiAlertRecord;
    if (alert?.id) handleIncomingAiAlert(alert);
  }
}

async function refreshAiConfig(): Promise<void> {
  try {
    const [mRes, rRes] = await Promise.all([fetchAiModels(), fetchAiRules()]);
    aiModels.value = mRes.models;
    aiRules.value = rRes.rules;
  } catch {
    // ignore transient error
  }
}

function handleIncomingAiAlert(alert: AiAlertRecord): void {
  if (!liveAiAlerts.value.some((a) => a.id === alert.id)) {
    liveAiAlerts.value.unshift(alert);
    if (liveAiAlerts.value.length > 50) liveAiAlerts.value.pop();
    if (mainView.value !== 'ai') unreadAiAlerts.value++;
    showToast(`AI 告警：${alert.ruleName || alert.modelName} 命中 ${alert.label} (${Math.round(alert.confidence * 100)}%)`);
  }
}

function switchMainView(view: 'live' | 'ai' | 'history'): void {
  if (mainView.value === 'live' && videoStageRef.value) {
    lastLiveSnapshot = videoStageRef.value.captureSnapshotDataUrl() || lastLiveSnapshot;
  }
  mainView.value = view;
  if (view === 'ai') {
    unreadAiAlerts.value = 0;
    refreshAiConfig();
  }
}

function getLiveSnapshotForRoi(): string | null {
  return videoStageRef.value?.captureSnapshotDataUrl() || lastLiveSnapshot;
}

function clearActiveSessionState(): void {
  wsClient?.close();
  wsClient = null;
  wsConnected.value = false;
  activeSession.value = null;
  streams.value = [];
  activeStreamKey.value = null;
  messages.value = [];
  photos.value = [];
  annotations.value = [];
  telemetryByStream.value = {};
  intercomState.value = { active: false, streamKey: null, whepUrl: null };
  presence.value = { platformCount: 0, mobileCount: 0, clients: [] };
}

async function handleRemovedActiveSession(deletedId: string): Promise<void> {
  clearActiveSessionState();
  if (localStorage.getItem('rds_last_session') === deletedId) {
    localStorage.removeItem('rds_last_session');
  }
  await refreshSessionsList();
  const next = sessions.value[0];
  if (next) {
    await selectSession(next.id);
  }
}

async function refreshSessionsList(): Promise<void> {
  try {
    const res = await fetchSessions();
    sessions.value = res.sessions;
  } catch {
    // ignore transient errors
  }
}

async function checkSrs(): Promise<void> {
  try {
    const res = await fetchSrsStreams();
    srsReachable.value = res.reachable;
  } catch {
    srsReachable.value = false;
  }
}

async function selectSession(sessionId: string): Promise<void> {
  try {
    const detail = await fetchSessionDetail(sessionId);
    activeSession.value = detail.session;
    streams.value = detail.streams;
    messages.value = detail.messages;
    photos.value = detail.photos;
    annotations.value = detail.annotations;
    telemetryByStream.value = {};
    activeStreamKey.value = null;
    autoSelectFieldStream();

    if (!wsClient) {
      wsClient = new PlatformWsClient({
        onMessage: handleWsMessage,
        onStatus: (ok) => {
          wsConnected.value = ok;
        },
      });
    }
    wsClient.connect(detail.session.id, '指挥台');
    localStorage.setItem('rds_last_session', detail.session.id);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '加载会话失败');
  }
}

async function handleCreateSession(title: string): Promise<void> {
  try {
    const res = await createSession(title);
    await refreshSessionsList();
    await selectSession(res.session.id);
    showToast(`已创建会话 ${res.session.code}`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '创建会话失败');
  }
}

async function handleEndSession(sessionId: string): Promise<void> {
  if (!window.confirm('确认结束该会话并吊销所有推流 Token 吗？')) return;
  try {
    const res = await endSession(sessionId);
    activeSession.value = res.session;
    await refreshSessionsList();
    showToast('会话已结束');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '结束会话失败');
  }
}

async function handleRenameSession(session: SessionSummary): Promise<void> {
  const input = window.prompt('请输入新的会话名称：', session.title);
  if (input === null) return;
  const next = input.trim();
  if (!next || next === session.title) return;
  try {
    const res = await renameSession(session.id, next);
    if (activeSession.value?.id === session.id) {
      activeSession.value = res.session;
    }
    await refreshSessionsList();
    showToast('会话已重命名');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '重命名会话失败');
  }
}

async function handleDeleteSession(session: SessionSummary): Promise<void> {
  if (!window.confirm(`确认永久删除会话「${session.title} (${session.code})」及其全部视频流、照片、标注和录像吗？`)) {
    return;
  }
  try {
    await deleteSession(session.id);
    if (activeSession.value?.id === session.id) {
      await handleRemovedActiveSession(session.id);
    } else {
      await refreshSessionsList();
    }
    showToast(`已删除会话 ${session.code}`);
  } catch (err) {
    showToast(err instanceof Error ? err.message : '删除会话失败');
  }
}

async function handleRenameStream(stream: StreamRecord): Promise<void> {
  if (!activeSession.value) return;
  const input = window.prompt('请输入新的视频流备注名：', stream.deviceName);
  if (input === null) return;
  const next = input.trim();
  if (!next || next === stream.deviceName) return;
  try {
    const res = await renameStream(activeSession.value.id, stream.streamKey, next);
    upsertStream(res.stream);
    showToast('视频流已重命名');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '重命名视频流失败');
  }
}

async function handleKickStream(stream: StreamRecord): Promise<void> {
  if (!activeSession.value) return;
  if (!window.confirm(`确认强制断开「${stream.deviceName}」并吊销其推流 Token 吗？`)) return;
  try {
    const res = await kickStream(activeSession.value.id, stream.streamKey);
    upsertStream(res.stream);
    showToast('已断开该现场视频流');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '断开视频流失败');
  }
}

async function handleDeleteStream(stream: StreamRecord): Promise<void> {
  if (!activeSession.value) return;
  if (!window.confirm(`确认从当前会话删除视频流「${stream.deviceName}」吗？若该流正在推流也会被断开。`)) {
    return;
  }
  try {
    await deleteStream(activeSession.value.id, stream.streamKey);
    streams.value = streams.value.filter((s) => s.streamKey !== stream.streamKey);
    if (activeStreamKey.value === stream.streamKey) {
      activeStreamKey.value = null;
    }
    autoSelectFieldStream();
    await refreshSessionsList();
    showToast('已删除视频流');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '删除视频流失败');
  }
}

function handleSendMessage(text: string): void {
  wsClient?.send('message:send', { content: text, senderName: '指挥台' });
}

function handleIntercomNotify(payload: { active: boolean; streamKey: string }): void {
  wsClient?.send('intercom:notify', payload);
}

function handleClearAnnotation(): void {
  wsClient?.send('annotation:clear', { streamKey: activeStreamKey.value });
  showToast('已通知手机端清除标注');
}

function handleRequestRepublish(streamKey: string | null): void {
  wsClient?.send('stream:republish', { streamKey: streamKey || '' });
  showToast('已通知手机端重启推流，稍后自动恢复画面');
}

function openAnnotation(payload: { dataUrl: string; streamKey: string | null; sessionId?: string | null }): void {
  annotatingImage.value = payload.dataUrl;
  annotatingStreamKey.value = payload.streamKey;
  annotatingSessionId.value = payload.sessionId ?? activeSession.value?.id ?? null;
}

async function imageUrlToDataUrl(url: string): Promise<string> {
  if (url.startsWith('data:')) return url;
  const resp = await fetch(url, { credentials: 'same-origin' });
  if (!resp.ok) throw new Error(`读取告警截图失败 (${resp.status})`);
  const blob = await resp.blob();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取告警截图失败'));
    reader.readAsDataURL(blob);
  });
}

async function handleSendAlertToMobile(alert: AiAlertRecord): Promise<void> {
  const targetSessionId = alert.sessionId || activeSession.value?.id;
  if (!targetSessionId) {
    showToast('未关联会话，无法发送到手机端');
    return;
  }
  const defaultText = `请注意！AI检测到「${alert.ruleName || alert.modelName}」命中 ${alert.label}（置信度 ${Math.round(alert.confidence * 100)}%），请立即核查处理。`;
  const input = window.prompt('请输入随告警画面发送给手机端的文字指令：', defaultText);
  if (input === null) return;
  const note = input.trim() || defaultText;
  try {
    if (alert.snapshotUrl) {
      const dataUrl = await imageUrlToDataUrl(alert.snapshotUrl);
      await pushAnnotation(targetSessionId, {
        streamKey: alert.streamKey,
        title: `AI 告警 · ${alert.label}`,
        textNote: note,
        imageDataUrl: dataUrl,
        baseImageDataUrl: dataUrl,
        shapes: alert.box ? [{ type: 'rect', ...alert.box }] : [],
      });
    }
    if (targetSessionId === activeSession.value?.id && wsClient) {
      wsClient.send('message:send', { content: note, senderName: '指挥台(AI告警)' });
    } else {
      await sendMessageRest(targetSessionId, note, '指挥台(AI告警)');
    }
    showToast('告警标注画面与指令已推送至手机端');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '发送告警指令失败');
  }
}

function handleAnnotateAlert(alert: AiAlertRecord): void {
  if (!alert.snapshotUrl) return;
  openAnnotation({
    dataUrl: alert.snapshotUrl,
    streamKey: alert.streamKey,
    sessionId: alert.sessionId || activeSession.value?.id || null,
  });
}

function continueAnnotateFromMobile(ann: AnnotationRecord): void {
  incomingMobileAnnotation.value = null;
  openAnnotation({ dataUrl: ann.imageUrl, streamKey: ann.streamKey });
}

function handleSystemShutdown(): void {
  systemShuttingDown.value = true;
  if (healthTimer !== null) {
    clearInterval(healthTimer);
    healthTimer = null;
  }
  wsClient?.close();
  wsClient = null;
  // Close app window automatically (falls back to friendly shutdown screen if opened in normal browser tab)
  window.setTimeout(() => {
    try {
      window.open('', '_self');
      window.close();
    } catch {
      // fallback screen remains visible
    }
  }, 150);
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

async function submitAnnotation(payload: {
  title: string;
  textNote: string;
  imageDataUrl: string;
  baseImageDataUrl: string;
  shapes: unknown[];
  streamKey: string | null;
}): Promise<void> {
  const targetSessionId = annotatingSessionId.value || activeSession.value?.id;
  if (!targetSessionId) return;
  try {
    await pushAnnotation(targetSessionId, payload);
    if (payload.textNote.trim()) {
      if (targetSessionId === activeSession.value?.id && wsClient) {
        wsClient.send('message:send', { content: payload.textNote.trim(), senderName: '指挥台' });
      } else {
        await sendMessageRest(targetSessionId, payload.textNote.trim(), '指挥台');
      }
    }
    annotatingImage.value = null;
    annotatingSessionId.value = null;
    showToast('标注画面与指令已实时推送至手机端');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '推送标注失败');
  }
}

onMounted(async () => {
  try {
    clientConfig.value = await fetchConfig();
  } catch {
    // ignore
  }
  await Promise.all([refreshSessionsList(), checkSrs(), refreshAiConfig()]);
  healthTimer = window.setInterval(checkSrs, 10000);

  const savedId = localStorage.getItem('rds_last_session');
  if (savedId && sessions.value.some((s) => s.id === savedId)) {
    await selectSession(savedId);
  } else if (sessions.value[0]) {
    await selectSession(sessions.value[0].id);
  }
});

onBeforeUnmount(() => {
  wsClient?.close();
  if (healthTimer !== null) clearInterval(healthTimer);
});
</script>

<template>
  <div v-if="systemShuttingDown" class="shutdown-screen">
    <div class="shutdown-card">
      <h2>系统已安全退出</h2>
      <p>远程调度服务已停止。您可以安全关闭此网页标签页。</p>
    </div>
  </div>

  <div v-else class="console-root">
    <SessionSidebar
      :sessions="sessions"
      :active-session="activeSession"
      :client-config="clientConfig"
      :srs-reachable="srsReachable"
      @create="handleCreateSession"
      @select="selectSession"
      @rename="handleRenameSession"
      @delete="handleDeleteSession"
      @end="handleEndSession"
      @refresh="refreshSessionsList"
      @toast="showToast"
    />

    <main class="main-area">
      <header class="top-bar">
        <div class="tb-left">
          <h1>{{ activeSession ? activeSession.title : '远程调度指挥台' }}</h1>
          <span v-if="activeSession" class="code-pill">{{ activeSession.code }}</span>
          <span class="state-chip" :class="{ ok: wsConnected }">
            信令 WS {{ wsConnected ? '已连接' : '未连接' }}
          </span>
          <span v-if="activeSession" class="state-chip">
            在线：平台 {{ presence.platformCount }} / 手机 {{ presence.mobileCount }}
          </span>
        </div>

        <nav class="view-switch">
          <button type="button" :class="{ on: mainView === 'live' }" @click="switchMainView('live')">
            实时指挥
          </button>
          <button type="button" :class="{ on: mainView === 'ai' }" @click="switchMainView('ai')">
            AI 监管
            <span v-if="unreadAiAlerts > 0" class="unread-dot">{{ unreadAiAlerts > 99 ? '99+' : unreadAiAlerts }}</span>
          </button>
          <button type="button" :class="{ on: mainView === 'history' }" @click="switchMainView('history')">
            录制与日志
          </button>
          <button v-if="props.authEnabled" type="button" class="logout-btn" @click="emit('logout')">
            退出 ({{ props.username || 'admin' }})
          </button>
        </nav>
      </header>

      <div class="workspace">
        <template v-if="mainView === 'live'">
          <VideoStage
            ref="videoStageRef"
            :session-id="activeSession?.id ?? null"
            :streams="streams"
            :active-stream-key="activeStreamKey"
            :telemetry-by-stream="telemetryByStream"
            :client-config="clientConfig"
            :ai-models="aiModels"
            :ai-rules="aiRules"
            @select-stream="(k) => (activeStreamKey = k)"
            @rename-stream="handleRenameStream"
            @kick-stream="handleKickStream"
            @delete-stream="handleDeleteStream"
            @annotate="openAnnotation"
            @clear-annotation="handleClearAnnotation"
            @request-republish="handleRequestRepublish"
            @ai-alert="handleIncomingAiAlert"
            @toast="showToast"
          />
          <ControlPanel
            :session-id="activeSession?.id ?? null"
            :messages="messages"
            :photos="photos"
            :annotations="annotations"
            :intercom-state="intercomState"
            :client-config="clientConfig"
            @send-message="handleSendMessage"
            @intercom-notify="handleIntercomNotify"
            @re-annotate="openAnnotation"
            @toast="showToast"
          />
        </template>

        <AiSupervisionPanel
          v-else-if="mainView === 'ai'"
          :session-id="activeSession?.id ?? null"
          :streams="streams"
          :models="aiModels"
          :rules="aiRules"
          :live-alerts="liveAiAlerts"
          :get-live-snapshot="getLiveSnapshotForRoi"
          @refresh-config="refreshAiConfig"
          @clear-unread="unreadAiAlerts = 0"
          @send-alert-to-mobile="handleSendAlertToMobile"
          @annotate-alert="handleAnnotateAlert"
          @toast="showToast"
        />

        <HistoryPanel v-else :session-id="activeSession?.id ?? null" @changed="refreshSessionsList" />
      </div>
    </main>

    <AnnotationModal
      :image-data-url="annotatingImage"
      :stream-key="annotatingStreamKey"
      @close="annotatingImage = null"
      @submit="submitAnnotation"
    />

    <!-- Incoming mobile annotation popup -->
    <div v-if="incomingMobileAnnotation" class="mob-ann-mask" @click.self="incomingMobileAnnotation = null">
      <div class="mob-ann-card">
        <div class="mob-ann-head">
          <div class="mob-ann-title">
            <span class="mob-pill">现场标注</span>
            <strong>{{ incomingMobileAnnotation.authorName || '现场手机' }} · {{ incomingMobileAnnotation.title }}</strong>
            <small>{{ formatTime(incomingMobileAnnotation.createdAt) }}</small>
          </div>
          <div class="mob-ann-actions">
            <button type="button" class="mob-btn primary" @click="continueAnnotateFromMobile(incomingMobileAnnotation)">
              在此图上继续标注回传
            </button>
            <button type="button" class="mob-btn" @click="incomingMobileAnnotation = null">关闭</button>
          </div>
        </div>
        <div class="mob-ann-body">
          <img :src="incomingMobileAnnotation.imageUrl" alt="现场标注图片" />
        </div>
        <div v-if="incomingMobileAnnotation.textNote" class="mob-ann-note">
          <span>现场说明：</span>{{ incomingMobileAnnotation.textNote }}
        </div>
      </div>
    </div>

    <div v-if="toastText" class="toast">{{ toastText }}</div>
  </div>
</template>

<style scoped>
.console-root {
  display: flex;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--bg);
}

.main-area {
  flex: 1;
  min-width: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.top-bar {
  height: 54px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 14px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
}

.tb-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.tb-left h1 {
  margin: 0;
  font-size: 16px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.code-pill,
.state-chip {
  font-size: 11px;
  padding: 3px 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  color: var(--muted);
  white-space: nowrap;
}

.code-pill {
  color: var(--accent);
  border-color: rgba(56, 189, 248, 0.4);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.state-chip.ok {
  color: #86efac;
  border-color: rgba(34, 197, 94, 0.4);
}

.view-switch {
  display: flex;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 9px;
  padding: 3px;
  gap: 3px;
}

.view-switch button {
  border: 0;
  background: transparent;
  color: var(--muted);
  border-radius: 6px;
  padding: 5px 12px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.view-switch button.on {
  background: var(--accent-strong);
  color: #fff;
}

.unread-dot {
  display: inline-block;
  margin-left: 4px;
  padding: 0 5px;
  border-radius: 999px;
  background: #ef4444;
  color: #fff;
  font-size: 10px;
  line-height: 15px;
}

.view-switch .logout-btn {
  color: #fca5a5;
  border-left: 1px solid var(--border);
  border-radius: 0 6px 6px 0;
}

.workspace {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

.toast {
  position: fixed;
  bottom: 20px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 120;
  background: rgba(15, 23, 34, 0.96);
  border: 1px solid var(--accent);
  color: var(--text);
  padding: 9px 18px;
  border-radius: 999px;
  font-size: 13px;
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.5);
}

.shutdown-screen {
  width: 100%;
  height: 100%;
  background: #080d14;
  display: flex;
  align-items: center;
  justify-content: center;
}

.shutdown-card {
  background: #0f1722;
  border: 1px solid rgba(148, 163, 184, 0.25);
  border-radius: 16px;
  padding: 28px 36px;
  text-align: center;
}

.shutdown-card h2 {
  margin: 0 0 8px;
}

.shutdown-card p {
  margin: 0;
  color: #8ea2b8;
  font-size: 14px;
}

.mob-ann-mask {
  position: fixed;
  inset: 0;
  z-index: 95;
  background: rgba(4, 7, 12, 0.85);
  backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.mob-ann-card {
  width: min(920px, 95vw);
  max-height: 90vh;
  background: var(--surface);
  border: 1px solid rgba(34, 197, 94, 0.55);
  border-radius: 14px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.mob-ann-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
  flex-wrap: wrap;
}

.mob-ann-title {
  display: flex;
  align-items: center;
  gap: 8px;
}

.mob-ann-title small {
  color: var(--muted);
}

.mob-pill {
  background: rgba(34, 197, 94, 0.22);
  color: #86efac;
  border-radius: 999px;
  padding: 2px 8px;
  font-size: 11px;
  font-weight: 700;
}

.mob-ann-actions {
  display: flex;
  gap: 8px;
}

.mob-btn {
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
  border-radius: 8px;
  padding: 6px 12px;
  font-size: 12px;
  cursor: pointer;
}

.mob-btn.primary {
  border-color: var(--accent-strong);
  background: var(--accent-strong);
  color: #fff;
  font-weight: 600;
}

.mob-ann-body {
  background: #05080d;
  flex: 1;
  min-height: 220px;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: auto;
}

.mob-ann-body img {
  max-width: 100%;
  max-height: 66vh;
  object-fit: contain;
}

.mob-ann-note {
  padding: 10px 16px;
  border-top: 1px solid var(--border);
  font-size: 13px;
  color: #e2e8f0;
}

.mob-ann-note span {
  color: #86efac;
  font-weight: 600;
}
</style>
