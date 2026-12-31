<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import QRCode from 'qrcode';
import { createVirtualTestStream } from '../lib/api';
import type { ClientConfig, JoinTestStreamResponse, SessionRecord, SessionSummary } from '../types';

const props = defineProps<{
  sessions: SessionSummary[];
  activeSession: SessionRecord | null;
  clientConfig: ClientConfig;
  srsReachable: boolean | null;
}>();

const emit = defineEmits<{
  (e: 'create', title: string): void;
  (e: 'select', sessionId: string): void;
  (e: 'rename', session: SessionSummary): void;
  (e: 'delete', session: SessionSummary): void;
  (e: 'end', sessionId: string): void;
  (e: 'refresh'): void;
  (e: 'toast', text: string): void;
}>();

const newTitle = ref('');
const urlMode = ref<'https' | 'http'>('https');
const qrDataUrl = ref('');
const ffmpegInfo = ref<JoinTestStreamResponse | null>(null);
const generatingTest = ref(false);

const isTunnelActive = computed(() => Boolean(props.clientConfig.publicBaseOverride));
const isLoopbackJoinUrl = computed(() => {
  const u = mobileJoinUrl.value;
  return u.includes('://127.0.0.1') || u.includes('://localhost');
});

const joinBaseUrl = computed(() => {
  if (urlMode.value === 'https' && props.clientConfig.publicHttpsBase) {
    return props.clientConfig.publicHttpsBase;
  }
  if (location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
    return `${location.protocol}//${location.host}`;
  }
  return props.clientConfig.publicHttpBase || `${location.protocol}//${location.host}`;
});

const mobileJoinUrl = computed(() => {
  if (!props.activeSession) return '';
  const inviteQs = props.activeSession.inviteToken
    ? `&invite=${encodeURIComponent(props.activeSession.inviteToken)}`
    : '';
  return `${joinBaseUrl.value}/m/?session=${encodeURIComponent(props.activeSession.id)}${inviteQs}`;
});

watch(
  mobileJoinUrl,
  async (url) => {
    if (!url) {
      qrDataUrl.value = '';
      return;
    }
    try {
      qrDataUrl.value = await QRCode.toDataURL(url, {
        width: 220,
        margin: 1,
        color: { dark: '#0b1017', light: '#f8fafc' },
      });
    } catch {
      qrDataUrl.value = '';
    }
  },
  { immediate: true }
);

watch(
  () => props.activeSession?.id,
  () => {
    ffmpegInfo.value = null;
  }
);

function submitCreate(): void {
  emit('create', newTitle.value.trim());
  newTitle.value = '';
}

async function copyText(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    emit('toast', `${label}已复制`);
  } catch {
    emit('toast', '复制失败，请手动选中复制');
  }
}

async function handleGenerateFfmpeg(): Promise<void> {
  if (!props.activeSession || generatingTest.value) return;
  generatingTest.value = true;
  try {
    ffmpegInfo.value = await createVirtualTestStream(props.activeSession.id, 'FFmpeg 虚拟流');
    emit('toast', '已签发测试流 Token 与推流命令');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '生成失败');
  } finally {
    generatingTest.value = false;
  }
}
</script>

<template>
  <aside class="sidebar">
    <div class="sb-header">
      <div class="brand">
        <span class="brand-dot"></span>
        <div>
          <strong>远程调度台</strong>
          <small>SRS 7 · WHIP / WHEP</small>
        </div>
      </div>
      <span
        class="srs-chip"
        :class="{ ok: srsReachable === true, bad: srsReachable === false }"
        :title="srsReachable === true ? 'SRS HTTP API 在线' : srsReachable === false ? '无法连接 SRS（请启动 Docker Compose）' : '检测中'"
      >
        {{ srsReachable === true ? 'SRS 在线' : srsReachable === false ? 'SRS 离线' : '检测中' }}
      </span>
    </div>

    <form class="create-form" @submit.prevent="submitCreate">
      <input v-model="newTitle" maxlength="40" placeholder="输入会话名称（可选）" />
      <button type="submit">新建会话</button>
    </form>

    <div class="section-head">
      <span>支援会话 ({{ sessions.length }})</span>
      <button class="link-btn" type="button" @click="emit('refresh')">刷新</button>
    </div>

    <div class="session-list">
      <div v-if="sessions.length === 0" class="empty">暂无会话，点击上方创建</div>
      <div
        v-for="s in sessions"
        :key="s.id"
        role="button"
        tabindex="0"
        class="session-item"
        :class="{ active: activeSession?.id === s.id, ended: s.status === 'ended' }"
        @click="emit('select', s.id)"
        @keyup.enter="emit('select', s.id)"
      >
        <div class="s-row">
          <strong class="s-title">{{ s.title }}</strong>
          <div class="s-row-right">
            <span v-if="s.liveStreamCount > 0" class="live-badge">{{ s.liveStreamCount }} 路在线</span>
            <span v-else-if="s.status === 'ended'" class="end-badge">已结束</span>
            <button
              type="button"
              class="icon-btn"
              title="重命名会话"
              @click.stop="emit('rename', s)"
            >
              ✎
            </button>
            <button
              type="button"
              class="icon-btn del"
              title="删除会话及关联文件"
              @click.stop="emit('delete', s)"
            >
              🗑
            </button>
          </div>
        </div>
        <div class="s-meta">
          <span>码 {{ s.code }}</span>
          <span>流 {{ s.streamCount }}</span>
          <span>照 {{ s.photoCount }}</span>
          <span>录 {{ s.recordingCount }}</span>
        </div>
      </div>
    </div>

    <div v-if="activeSession" class="qr-card">
      <div class="qr-head">
        <strong>手机扫码加入 <span v-if="isTunnelActive" class="tunnel-pill">公网</span></strong>
        <div class="mode-switch">
          <button type="button" :class="{ on: urlMode === 'https' }" @click="urlMode = 'https'">HTTPS</button>
          <button type="button" :class="{ on: urlMode === 'http' }" @click="urlMode = 'http'">HTTP</button>
        </div>
      </div>

      <div class="qr-body">
        <img v-if="qrDataUrl" :src="qrDataUrl" alt="加入二维码" class="qr-img" />
        <div class="qr-meta">
          <div class="code-line">会话码：<code>{{ activeSession.code }}</code></div>
          <div class="url-box" :title="mobileJoinUrl">{{ mobileJoinUrl }}</div>
          <p v-if="isTunnelActive" class="ip-tip ok">
            公网穿透已启用：手机 4G/5G 可扫码打开页面、发指令、双向标注与拍照
          </p>
          <p v-else-if="isLoopbackJoinUrl" class="ip-tip warn">
            警告：当前二维码为本机地址，手机无法打开，请在启动器选择局域网/Tailscale IP
          </p>
          <p v-else class="ip-tip">
            当前 IP：<code>{{ clientConfig.candidateIp }}</code>
            <span v-if="urlMode === 'https'">（跨网可使用 Tailscale 或公网穿透）</span>
          </p>
        </div>
      </div>

      <div class="qr-actions">
        <button type="button" @click="copyText(mobileJoinUrl, '加入链接')">复制链接</button>
        <a :href="mobileJoinUrl" target="_blank" rel="noreferrer" class="btn-link">打开 H5</a>
        <button
          v-if="activeSession.status === 'active'"
          type="button"
          class="warn-btn"
          :disabled="generatingTest"
          @click="handleGenerateFfmpeg"
        >
          {{ generatingTest ? '生成中...' : 'FFmpeg 测试流' }}
        </button>
      </div>

      <div v-if="ffmpegInfo" class="ffmpeg-box">
        <div class="ff-head">
          <span>测试流：<code>{{ ffmpegInfo.stream.streamKey }}</code></span>
          <button type="button" class="link-btn" @click="copyText(ffmpegInfo.ffmpegCommand, 'FFmpeg 命令')">
            复制命令
          </button>
        </div>
        <pre>{{ ffmpegInfo.ffmpegCommand }}</pre>
      </div>

      <button
        v-if="activeSession.status === 'active'"
        type="button"
        class="end-session-btn"
        @click="emit('end', activeSession.id)"
      >
        结束当前会话并吊销推流 Token
      </button>
    </div>
  </aside>
</template>

<style scoped>
.sidebar {
  width: 300px;
  min-width: 280px;
  height: 100%;
  background: var(--surface);
  border-right: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  padding: 14px;
  gap: 12px;
  overflow: hidden;
}

.sb-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.brand {
  display: flex;
  align-items: center;
  gap: 9px;
}

.brand-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 12px var(--accent);
}

.brand strong {
  display: block;
  font-size: 15px;
  line-height: 1.2;
}

.brand small {
  display: block;
  font-size: 11px;
  color: var(--muted);
}

.srs-chip {
  font-size: 11px;
  padding: 3px 8px;
  border-radius: 999px;
  border: 1px solid var(--border);
  color: var(--muted);
}

.srs-chip.ok {
  color: #86efac;
  border-color: rgba(34, 197, 94, 0.45);
  background: rgba(34, 197, 94, 0.12);
}

.srs-chip.bad {
  color: #fca5a5;
  border-color: rgba(239, 68, 68, 0.45);
  background: rgba(239, 68, 68, 0.12);
}

.create-form {
  display: flex;
  gap: 6px;
}

.create-form input {
  flex: 1;
  min-width: 0;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
  color: var(--text);
  font-size: 13px;
}

.create-form button {
  border: 0;
  background: var(--accent-strong);
  color: #fff;
  border-radius: 8px;
  padding: 0 12px;
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
}

.section-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  color: var(--muted);
}

.link-btn {
  border: 0;
  background: transparent;
  color: var(--accent);
  font-size: 12px;
  cursor: pointer;
  padding: 0;
}

.session-list {
  flex: 1;
  min-height: 110px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.empty {
  color: var(--muted);
  font-size: 12px;
  text-align: center;
  padding: 18px 0;
}

.session-item {
  width: 100%;
  text-align: left;
  background: var(--surface-2);
  border: 1px solid transparent;
  border-radius: 10px;
  padding: 9px 10px;
  color: var(--text);
  cursor: pointer;
}

.session-item:hover {
  border-color: var(--border-strong);
}

.session-item.active {
  border-color: var(--accent);
  background: rgba(14, 165, 233, 0.14);
}

.session-item.ended {
  opacity: 0.68;
}

.s-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.s-row-right {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.icon-btn {
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted);
  border-radius: 5px;
  width: 22px;
  height: 22px;
  padding: 0;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}

.icon-btn:hover {
  background: rgba(148, 163, 184, 0.18);
  color: var(--text);
}

.icon-btn.del:hover {
  background: rgba(239, 68, 68, 0.22);
  color: #fca5a5;
}

.s-title {
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.live-badge,
.end-badge {
  font-size: 10px;
  padding: 2px 6px;
  border-radius: 999px;
  white-space: nowrap;
}

.live-badge {
  background: rgba(34, 197, 94, 0.2);
  color: #86efac;
}

.end-badge {
  background: rgba(148, 163, 184, 0.18);
  color: var(--muted);
}

.s-meta {
  display: flex;
  gap: 8px;
  font-size: 11px;
  color: var(--muted);
  margin-top: 4px;
}

.qr-card {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.qr-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
}

.mode-switch {
  display: flex;
  background: var(--bg);
  border-radius: 6px;
  padding: 2px;
}

.mode-switch button {
  border: 0;
  background: transparent;
  color: var(--muted);
  font-size: 10px;
  padding: 2px 6px;
  border-radius: 4px;
  cursor: pointer;
}

.mode-switch button.on {
  background: var(--accent-strong);
  color: #fff;
}

.qr-body {
  display: flex;
  gap: 10px;
  align-items: center;
}

.qr-img {
  width: 96px;
  height: 96px;
  border-radius: 8px;
  background: #f8fafc;
  padding: 3px;
  flex-shrink: 0;
}

.qr-meta {
  min-width: 0;
  font-size: 11px;
  color: var(--muted);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.code-line code {
  color: var(--text);
  font-weight: 700;
  letter-spacing: 0.06em;
}

.url-box {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 4px 6px;
  font-size: 10px;
  word-break: break-all;
  color: #cbd5e1;
  max-height: 44px;
  overflow-y: auto;
}

.ip-tip {
  margin: 0;
  font-size: 10px;
  line-height: 1.35;
}

.ip-tip.ok {
  color: #86efac;
}

.ip-tip.warn {
  color: #fcd34d;
}

.tunnel-pill {
  display: inline-block;
  margin-left: 4px;
  padding: 1px 6px;
  font-size: 10px;
  border-radius: 999px;
  background: rgba(34, 197, 94, 0.22);
  color: #86efac;
}

.qr-actions {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 6px;
}

.qr-actions button,
.qr-actions .btn-link {
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 7px;
  padding: 6px 4px;
  font-size: 11px;
  text-align: center;
  text-decoration: none;
  cursor: pointer;
}

.qr-actions .warn-btn {
  border-color: rgba(245, 158, 11, 0.45);
  color: #fcd34d;
}

.ffmpeg-box {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 6px 8px;
}

.ff-head {
  display: flex;
  justify-content: space-between;
  font-size: 10px;
  color: var(--muted);
  margin-bottom: 4px;
}

.ffmpeg-box pre {
  margin: 0;
  font-size: 10px;
  white-space: pre-wrap;
  word-break: break-all;
  color: #93c5fd;
  max-height: 76px;
  overflow-y: auto;
}

.end-session-btn {
  border: 1px solid rgba(239, 68, 68, 0.45);
  background: rgba(239, 68, 68, 0.12);
  color: #fca5a5;
  border-radius: 8px;
  padding: 6px;
  font-size: 11px;
  cursor: pointer;
}
</style>
