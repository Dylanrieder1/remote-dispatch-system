<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue';
import { issueIntercomToken } from '../lib/api';
import { WhipAudioPublisher } from '../lib/webrtc';
import type { AnnotationRecord, ClientConfig, IntercomState, MessageRecord, PhotoRecord } from '../types';

const props = defineProps<{
  sessionId: string | null;
  messages: MessageRecord[];
  photos: PhotoRecord[];
  annotations: AnnotationRecord[];
  intercomState: IntercomState;
  clientConfig: ClientConfig;
}>();

const emit = defineEmits<{
  (e: 'send-message', text: string): void;
  (e: 'intercom-notify', payload: { active: boolean; streamKey: string }): void;
  (e: 're-annotate', payload: { dataUrl: string; streamKey: string | null }): void;
  (e: 'toast', text: string): void;
}>();

const activeTab = ref<'commands' | 'media'>('commands');
const unreadMedia = ref(0);
const draft = ref('');
const previewImage = ref<{ url: string; title: string; streamKey: string | null } | null>(null);

watch(
  () => props.photos.length + props.annotations.length,
  (next, prev) => {
    if (next > prev && activeTab.value !== 'media') {
      unreadMedia.value += next - prev;
    }
  }
);

function openMediaTab(): void {
  activeTab.value = 'media';
  unreadMedia.value = 0;
}

const intercomActive = ref(false);
const intercomMuted = ref(false);
const intercomBusy = ref(false);
const intercomStreamKey = ref('');
let publisher: WhipAudioPublisher | null = null;

const presets = [
  '请靠近拍摄设备铭牌',
  '请切换至后置摄像头',
  '请打开闪光灯照明',
  '请保持画面稳定 3 秒',
];

function sendDraft(): void {
  const text = draft.value.trim();
  if (!text || !props.sessionId) return;
  emit('send-message', text);
  draft.value = '';
}

function sendPreset(text: string): void {
  if (!props.sessionId) return;
  emit('send-message', text);
}

async function startIntercom(): Promise<void> {
  if (!props.sessionId || intercomBusy.value) return;
  intercomBusy.value = true;
  try {
    const tokenRes = await issueIntercomToken(props.sessionId);
    intercomStreamKey.value = tokenRes.stream.streamKey;
    publisher = new WhipAudioPublisher({
      iceServers: props.clientConfig.iceServers,
      onStateChange: (st) => {
        if (st === 'failed' || st === 'disconnected') {
          emit('toast', '指挥端对讲连接异常');
        }
      },
    });
    await publisher.start(tokenRes.whipUrl);
    intercomActive.value = true;
    intercomMuted.value = false;
    emit('intercom-notify', { active: true, streamKey: tokenRes.stream.streamKey });
    emit('toast', '双向语音对讲已开启');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '开启对讲失败');
    await publisher?.stop();
    publisher = null;
  } finally {
    intercomBusy.value = false;
  }
}

async function stopIntercom(): Promise<void> {
  await publisher?.stop();
  publisher = null;
  const key = intercomStreamKey.value;
  intercomActive.value = false;
  intercomMuted.value = false;
  if (key) {
    emit('intercom-notify', { active: false, streamKey: key });
  }
  emit('toast', '已结束语音对讲');
}

function toggleIntercomMute(): void {
  if (!publisher) return;
  intercomMuted.value = !intercomMuted.value;
  publisher.setMuted(intercomMuted.value);
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

onBeforeUnmount(() => {
  if (intercomActive.value) {
    stopIntercom();
  }
});
</script>

<template>
  <aside class="control-panel">
    <!-- Voice Intercom -->
    <div class="intercom-card" :class="{ active: intercomActive }">
      <div class="ic-head">
        <div>
          <strong>指挥端双向语音对讲</strong>
          <small>
            {{
              intercomActive
                ? intercomMuted
                  ? '对讲中 · 指挥麦已静音'
                  : '对讲中 · 音频正推送至房间'
                : intercomState.active
                  ? '房间内存在活跃对讲流'
                  : '向现场手机推送指挥语音'
            }}
          </small>
        </div>
        <span class="ic-dot" :class="{ on: intercomActive }"></span>
      </div>
      <div class="ic-actions">
        <button
          v-if="!intercomActive"
          type="button"
          class="ic-btn start"
          :disabled="!sessionId || intercomBusy"
          @click="startIntercom"
        >
          {{ intercomBusy ? '建连中...' : '🎙 开启对讲' }}
        </button>
        <template v-else>
          <button type="button" class="ic-btn" @click="toggleIntercomMute">
            {{ intercomMuted ? '恢复说话' : '静音麦' }}
          </button>
          <button type="button" class="ic-btn stop" @click="stopIntercom">结束对讲</button>
        </template>
      </div>
    </div>

    <!-- Tabs -->
    <div class="panel-tabs">
      <button type="button" :class="{ on: activeTab === 'commands' }" @click="activeTab = 'commands'">
        文字指令 ({{ messages.length }})
      </button>
      <button type="button" :class="{ on: activeTab === 'media' }" @click="openMediaTab">
        照片与标注 ({{ photos.length + annotations.length }})
        <span v-if="unreadMedia > 0" class="media-badge">{{ unreadMedia }}</span>
      </button>
    </div>

    <!-- Commands tab -->
    <div v-if="activeTab === 'commands'" class="tab-body">
      <div class="msg-list">
        <div v-if="messages.length === 0" class="empty">暂无文字指令记录</div>
        <div v-for="m in messages" :key="m.id" class="msg-bubble" :class="m.sender">
          <div class="msg-meta">
            <span>{{ m.senderName }}</span>
            <span>{{ formatTime(m.createdAt) }}</span>
          </div>
          <p>{{ m.content }}</p>
        </div>
      </div>

      <div class="presets">
        <button
          v-for="p in presets"
          :key="p"
          type="button"
          :disabled="!sessionId"
          @click="sendPreset(p)"
        >
          {{ p }}
        </button>
      </div>

      <form class="send-form" @submit.prevent="sendDraft">
        <input v-model="draft" :disabled="!sessionId" placeholder="输入发往手机端的文字指令..." />
        <button type="submit" :disabled="!sessionId">发送</button>
      </form>
    </div>

    <!-- Photos & Annotations tab -->
    <div v-else class="tab-body scroll">
      <div class="sub-title">现场抓拍照片 ({{ photos.length }})</div>
      <div v-if="photos.length === 0" class="empty-sm">暂无手机端上传的照片</div>
      <div v-else class="thumb-grid">
        <div
          v-for="p in photos"
          :key="p.id"
          class="thumb-card"
          @click="previewImage = { url: p.imageUrl, title: `${p.deviceName} · ${formatTime(p.createdAt)}`, streamKey: p.streamKey }"
        >
          <img :src="p.imageUrl" :alt="p.note || '现场抓拍'" />
          <span>{{ p.deviceName }} · {{ formatTime(p.createdAt) }}</span>
        </div>
      </div>

      <div class="sub-title">双向标注记录 ({{ annotations.length }})</div>
      <div v-if="annotations.length === 0" class="empty-sm">暂无标注推送记录</div>
      <div v-else class="thumb-grid">
        <div
          v-for="a in annotations"
          :key="a.id"
          class="thumb-card"
          :class="a.authorRole === 'mobile' ? 'mobile-ann' : 'amber'"
          @click="previewImage = { url: a.imageUrl, title: `${a.authorRole === 'mobile' ? '现场' : '指挥'} · ${a.title} · ${formatTime(a.createdAt)}`, streamKey: a.streamKey }"
        >
          <img :src="a.imageUrl" :alt="a.title" />
          <span>
            <em class="role-dot" :class="a.authorRole === 'mobile' ? 'mob' : 'cmd'">
              {{ a.authorRole === 'mobile' ? '现场' : '指挥' }}
            </em>
            {{ a.authorName || a.title }}
          </span>
        </div>
      </div>
    </div>

    <!-- Image zoom modal -->
    <div v-if="previewImage" class="img-modal" @click.self="previewImage = null">
      <div class="img-modal-box">
        <div class="img-modal-head">
          <strong>{{ previewImage.title }}</strong>
          <div style="display: flex; gap: 6px">
            <button
              type="button"
              class="reply-ann-btn"
              @click="
                emit('re-annotate', { dataUrl: previewImage.url, streamKey: previewImage.streamKey });
                previewImage = null;
              "
            >
              继续标注回传
            </button>
            <button type="button" @click="previewImage = null">关闭</button>
          </div>
        </div>
        <img :src="previewImage.url" :alt="previewImage.title" />
      </div>
    </div>
  </aside>
</template>

<style scoped>
.control-panel {
  width: 320px;
  min-width: 280px;
  height: 100%;
  background: var(--surface);
  border-left: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  padding: 12px;
  gap: 10px;
  overflow: hidden;
}

.intercom-card {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 11px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.intercom-card.active {
  border-color: var(--ok);
  background: rgba(34, 197, 94, 0.1);
}

.ic-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}

.ic-head strong {
  display: block;
  font-size: 13px;
}

.ic-head small {
  display: block;
  font-size: 11px;
  color: var(--muted);
  margin-top: 2px;
}

.ic-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #64748b;
}

.ic-dot.on {
  background: var(--ok);
  box-shadow: 0 0 10px var(--ok);
}

.ic-actions {
  display: flex;
  gap: 8px;
}

.ic-btn {
  flex: 1;
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 8px;
  padding: 7px 10px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.ic-btn.start {
  border-color: var(--accent-strong);
  background: var(--accent-strong);
  color: #fff;
}

.ic-btn.stop {
  border-color: rgba(239, 68, 68, 0.5);
  background: rgba(239, 68, 68, 0.18);
  color: #fecaca;
}

.ic-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.panel-tabs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}

.media-badge {
  display: inline-block;
  margin-left: 4px;
  padding: 0 5px;
  border-radius: 999px;
  background: #f59e0b;
  color: #0b1017;
  font-size: 10px;
  font-weight: 700;
}

.panel-tabs button {
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--muted);
  border-radius: 8px;
  padding: 7px 6px;
  font-size: 12px;
  cursor: pointer;
}

.panel-tabs button.on {
  color: var(--text);
  border-color: var(--accent);
  background: rgba(14, 165, 233, 0.15);
}

.tab-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.tab-body.scroll {
  overflow-y: auto;
}

.msg-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding-right: 2px;
}

.empty,
.empty-sm {
  text-align: center;
  color: var(--muted);
  font-size: 12px;
  padding: 18px 0;
}

.empty-sm {
  padding: 10px 0;
}

.msg-bubble {
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--surface-2);
  font-size: 13px;
}

.msg-bubble.platform {
  border-left: 3px solid var(--accent);
}

.msg-bubble.mobile {
  border-left: 3px solid var(--ok);
  background: rgba(34, 197, 94, 0.08);
}

.msg-meta {
  display: flex;
  justify-content: space-between;
  font-size: 10px;
  color: var(--muted);
  margin-bottom: 3px;
}

.msg-bubble p {
  margin: 0;
  line-height: 1.4;
  word-break: break-word;
}

.presets {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.presets button {
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: #cbd5e1;
  border-radius: 999px;
  padding: 4px 8px;
  font-size: 11px;
  cursor: pointer;
}

.send-form {
  display: flex;
  gap: 6px;
}

.send-form input {
  flex: 1;
  min-width: 0;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
  color: var(--text);
  font-size: 13px;
}

.send-form button {
  border: 0;
  background: var(--accent-strong);
  color: #fff;
  border-radius: 8px;
  padding: 0 14px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
}

.sub-title {
  font-size: 12px;
  font-weight: 600;
  color: #cbd5e1;
  margin-top: 4px;
}

.thumb-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 7px;
}

.thumb-card {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
  cursor: pointer;
}

.thumb-card.amber {
  border-color: rgba(245, 158, 11, 0.45);
}

.thumb-card.mobile-ann {
  border-color: rgba(34, 197, 94, 0.55);
}

.role-dot {
  font-style: normal;
  font-weight: 700;
  margin-right: 4px;
  font-size: 9px;
  padding: 1px 4px;
  border-radius: 4px;
}

.role-dot.mob {
  background: rgba(34, 197, 94, 0.22);
  color: #86efac;
}

.role-dot.cmd {
  background: rgba(245, 158, 11, 0.22);
  color: #fcd34d;
}

.reply-ann-btn {
  border-color: var(--accent) !important;
  background: var(--accent-strong) !important;
  color: #fff !important;
}

.thumb-card img {
  width: 100%;
  height: 82px;
  object-fit: cover;
  display: block;
}

.thumb-card span {
  display: block;
  padding: 4px 6px;
  font-size: 10px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.img-modal {
  position: fixed;
  inset: 0;
  z-index: 90;
  background: rgba(4, 7, 12, 0.86);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.img-modal-box {
  max-width: 90vw;
  max-height: 90vh;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: 12px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.img-modal-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
  font-size: 13px;
}

.img-modal-head button {
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 6px;
  padding: 4px 10px;
  cursor: pointer;
}

.img-modal-box img {
  max-width: 86vw;
  max-height: 78vh;
  object-fit: contain;
}
</style>
