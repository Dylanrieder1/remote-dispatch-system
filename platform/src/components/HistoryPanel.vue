<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { batchDeleteRecordings, deleteRecording, fetchEvents, fetchRecordings } from '../lib/api';
import type { EventRecord, RecordingRecord } from '../types';

const props = defineProps<{
  sessionId: string | null;
}>();

const emit = defineEmits<{
  (e: 'changed'): void;
}>();

const subTab = ref<'recordings' | 'events'>('recordings');
const scope = ref<'session' | 'all'>('session');
const recordings = ref<RecordingRecord[]>([]);
const events = ref<EventRecord[]>([]);
const selectedRecording = ref<RecordingRecord | null>(null);
const checkedIds = ref<string[]>([]);
const eventType = ref('');
const keyword = ref('');
const loading = ref(false);

const allChecked = computed(
  () => recordings.value.length > 0 && checkedIds.value.length === recordings.value.length
);

const eventLabels: Record<string, string> = {
  session_created: '创建会话',
  session_renamed: '重命名会话',
  session_ended: '结束会话',
  session_deleted: '删除会话',
  stream_joined: '签发推流Token',
  stream_renamed: '重命名视频流',
  stream_kicked: '断开视频流',
  stream_deleted: '删除视频流',
  stream_publish: '推流上线',
  stream_unpublish: '推流离线',
  auth_rejected: '推流鉴权拒绝',
  play_auth_rejected: '拉流鉴权拒绝',
  login_success: '管理员登录',
  login_failed: '登录失败',
  retention_cleanup: '过期数据清理',
  message_sent: '文字指令',
  annotation_pushed: '指挥推送标注',
  mobile_annotation_pushed: '现场回传标注',
  annotation_cleared: '清除标注',
  photo_uploaded: '拍照上传',
  dvr_recorded: 'SRS录制完成',
  dvr_transcoded: 'DVR转码MP4',
  dvr_transcode_failed: 'DVR转码失败',
  browser_recorded: '手动录制',
  recording_deleted: '删除录像',
  ai_alert: 'AI 监管告警',
  ai_model_added: '新增 AI 模型',
  ai_model_deleted: '删除 AI 模型',
  intercom_token_issued: '对讲Token',
  intercom_started: '开始对讲',
  intercom_stopped: '结束对讲',
};

async function load(): Promise<void> {
  loading.value = true;
  const sid = scope.value === 'session' ? props.sessionId || undefined : undefined;
  try {
    const [recRes, evtRes] = await Promise.all([
      fetchRecordings(sid),
      fetchEvents({
        sessionId: sid,
        eventType: eventType.value || undefined,
        keyword: keyword.value.trim() || undefined,
        limit: 200,
      }),
    ]);
    recordings.value = recRes.recordings;
    events.value = evtRes.events;
    checkedIds.value = checkedIds.value.filter((id) => recordings.value.some((r) => r.id === id));
    if (selectedRecording.value) {
      const refreshed = recordings.value.find((r) => r.id === selectedRecording.value?.id);
      selectedRecording.value = refreshed || null;
    } else if (recordings.value[0]) {
      selectedRecording.value = recordings.value[0];
    }
  } finally {
    loading.value = false;
  }
}

function toggleCheckAll(): void {
  if (allChecked.value) {
    checkedIds.value = [];
  } else {
    checkedIds.value = recordings.value.map((r) => r.id);
  }
}

function toggleCheck(id: string): void {
  const idx = checkedIds.value.indexOf(id);
  if (idx >= 0) checkedIds.value.splice(idx, 1);
  else checkedIds.value.push(id);
}

async function handleDeleteOne(rec: RecordingRecord): Promise<void> {
  if (!window.confirm(`确认永久删除该录像文件（${rec.streamKey || rec.id}）吗？`)) return;
  if (selectedRecording.value?.id === rec.id) selectedRecording.value = null;
  await deleteRecording(rec.id);
  emit('changed');
  await load();
}

async function handleBatchDelete(): Promise<void> {
  if (checkedIds.value.length === 0) return;
  if (!window.confirm(`确认永久删除选中的 ${checkedIds.value.length} 条录像文件吗？`)) return;
  const ids = [...checkedIds.value];
  if (selectedRecording.value && ids.includes(selectedRecording.value.id)) {
    selectedRecording.value = null;
  }
  await batchDeleteRecordings(ids);
  checkedIds.value = [];
  emit('changed');
  await load();
}

watch([() => props.sessionId, scope, eventType], () => {
  load();
});

onMounted(() => {
  load();
});

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function formatDateTime(ts: number): string {
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}
</script>

<template>
  <section class="history-wrap">
    <div class="hist-bar">
      <div class="hist-tabs">
        <button type="button" :class="{ on: subTab === 'recordings' }" @click="subTab = 'recordings'">
          录制与回放 ({{ recordings.length }})
        </button>
        <button type="button" :class="{ on: subTab === 'events' }" @click="subTab = 'events'">
          操作记录查询 ({{ events.length }})
        </button>
      </div>

      <div class="hist-filters">
        <select v-model="scope">
          <option value="session">当前会话</option>
          <option value="all">全部会话</option>
        </select>

        <template v-if="subTab === 'events'">
          <select v-model="eventType">
            <option value="">全部事件类型</option>
            <option v-for="(label, key) in eventLabels" :key="key" :value="key">{{ label }}</option>
          </select>
          <input v-model="keyword" placeholder="搜索操作人/流/内容..." @keyup.enter="load" />
        </template>

        <button type="button" @click="load">{{ loading ? '加载中...' : '查询/刷新' }}</button>
      </div>
    </div>

    <!-- Recordings & playback -->
    <div v-if="subTab === 'recordings'" class="rec-layout">
      <div class="rec-list">
        <div v-if="recordings.length > 0" class="rec-batch-bar">
          <label class="chk-label">
            <input type="checkbox" :checked="allChecked" @change="toggleCheckAll" />
            <span>全选 ({{ checkedIds.length }}/{{ recordings.length }})</span>
          </label>
          <button
            type="button"
            class="del-btn"
            :disabled="checkedIds.length === 0"
            @click="handleBatchDelete"
          >
            删除选中 ({{ checkedIds.length }})
          </button>
        </div>

        <div v-if="recordings.length === 0" class="empty">
          暂无录制文件。系统已关闭自动录制，如需录制请在「实时指挥」页手动点击「开始录制」。
        </div>
        <div
          v-for="r in recordings"
          :key="r.id"
          role="button"
          tabindex="0"
          class="rec-item"
          :class="{ on: selectedRecording?.id === r.id }"
          @click="selectedRecording = r"
          @keyup.enter="selectedRecording = r"
        >
          <div class="rec-top">
            <div class="rec-left-top">
              <input
                type="checkbox"
                :checked="checkedIds.includes(r.id)"
                @click.stop
                @change="toggleCheck(r.id)"
              />
              <span class="src-badge" :class="r.source">
                {{ r.source === 'srs_dvr' ? 'SRS DVR' : '手动录制' }}
              </span>
            </div>
            <div class="rec-right-top">
              <span class="status-tag" :class="r.status">
                {{ r.status === 'ready' ? '可回放' : r.status === 'converting' ? '转码中' : '失败' }}
              </span>
              <button type="button" class="mini-del" title="删除此录像" @click.stop="handleDeleteOne(r)">
                删除
              </button>
            </div>
          </div>
          <div class="rec-meta">
            <span>流：{{ r.streamKey || '-' }}</span>
            <span>{{ formatBytes(r.sizeBytes) }}</span>
            <span v-if="r.durationSec">{{ r.durationSec.toFixed(1) }}s</span>
          </div>
          <div class="rec-time">{{ formatDateTime(r.createdAt) }}</div>
        </div>
      </div>

      <div class="rec-player">
        <template v-if="selectedRecording">
          <div class="rp-head">
            <strong>回放：{{ selectedRecording.streamKey || selectedRecording.id }}</strong>
            <div class="rp-actions">
              <a :href="selectedRecording.url" download class="dl-btn">下载文件</a>
              <button type="button" class="del-btn" @click="handleDeleteOne(selectedRecording)">删除录像</button>
            </div>
          </div>
          <video
            v-if="selectedRecording.status === 'ready' && !selectedRecording.mimeType.includes('flv')"
            :key="selectedRecording.url"
            :src="selectedRecording.url"
            controls
            playsinline
          ></video>
          <div v-else class="empty-player">
            <p v-if="selectedRecording.status === 'converting'">正在使用 FFmpeg 将 FLV 转码为 MP4，稍后点击刷新...</p>
            <p v-else>当前文件为 FLV 格式（浏览器原生 video 无法直接播放），请下载后使用 VLC/ffplay 播放。</p>
          </div>
        </template>
        <div v-else class="empty-player">选择左侧一条录制文件即可回放</div>
      </div>
    </div>

    <!-- Audit events table -->
    <div v-else class="events-box">
      <table>
        <thead>
          <tr>
            <th style="width: 170px">时间</th>
            <th style="width: 130px">事件</th>
            <th style="width: 150px">流 Key</th>
            <th style="width: 120px">操作方</th>
            <th>详情载荷</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="events.length === 0">
            <td colspan="5" class="empty-cell">暂无操作记录</td>
          </tr>
          <tr v-for="e in events" :key="e.id">
            <td class="mono">{{ formatDateTime(e.createdAt) }}</td>
            <td>
              <span class="evt-badge" :class="e.eventType">
                {{ eventLabels[e.eventType] || e.eventType }}
              </span>
            </td>
            <td class="mono">{{ e.streamKey || '-' }}</td>
            <td>{{ e.actor }}</td>
            <td class="payload mono">{{ e.payloadJson }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<style scoped>
.history-wrap {
  flex: 1;
  min-width: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  overflow: hidden;
}

.hist-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.hist-tabs {
  display: flex;
  gap: 6px;
}

.hist-tabs button {
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--muted);
  border-radius: 8px;
  padding: 7px 14px;
  font-size: 13px;
  cursor: pointer;
}

.hist-tabs button.on {
  border-color: var(--accent);
  color: var(--text);
  background: rgba(14, 165, 233, 0.16);
}

.hist-filters {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.hist-filters select,
.hist-filters input,
.hist-filters button {
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  border-radius: 8px;
  padding: 6px 10px;
  font-size: 12px;
}

.hist-filters button {
  background: var(--accent-strong);
  border-color: var(--accent-strong);
  cursor: pointer;
}

.rec-layout {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 320px 1fr;
  gap: 12px;
  overflow: hidden;
}

.rec-list {
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.rec-item {
  width: 100%;
  text-align: left;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  border-radius: 10px;
  padding: 10px;
  cursor: pointer;
}

.rec-item.on {
  border-color: var(--accent);
  background: rgba(14, 165, 233, 0.14);
}

.rec-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
  margin-bottom: 5px;
}

.rec-left-top,
.rec-right-top,
.rp-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.rec-batch-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 8px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  font-size: 12px;
}

.chk-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

.del-btn,
.mini-del {
  border: 1px solid rgba(239, 68, 68, 0.45);
  background: rgba(239, 68, 68, 0.14);
  color: #fca5a5;
  border-radius: 6px;
  padding: 4px 9px;
  font-size: 11px;
  cursor: pointer;
}

.mini-del {
  padding: 2px 6px;
  font-size: 10px;
}

.del-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.src-badge,
.status-tag {
  font-size: 10px;
  padding: 2px 7px;
  border-radius: 999px;
}

.src-badge.srs_dvr {
  background: rgba(14, 165, 233, 0.2);
  color: #7dd3fc;
}

.src-badge.browser {
  background: rgba(245, 158, 11, 0.2);
  color: #fcd34d;
}

.status-tag.ready {
  background: rgba(34, 197, 94, 0.2);
  color: #86efac;
}

.status-tag.converting {
  background: rgba(245, 158, 11, 0.2);
  color: #fde68a;
}

.status-tag.failed {
  background: rgba(239, 68, 68, 0.2);
  color: #fca5a5;
}

.rec-meta,
.rec-time {
  font-size: 11px;
  color: var(--muted);
  display: flex;
  gap: 8px;
}

.rec-time {
  margin-top: 4px;
}

.rec-player {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
}

.rp-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 13px;
}

.dl-btn {
  border: 1px solid var(--border);
  color: var(--accent);
  text-decoration: none;
  border-radius: 7px;
  padding: 5px 10px;
  font-size: 12px;
}

.rec-player video {
  width: 100%;
  flex: 1;
  min-height: 220px;
  background: #05080d;
  border-radius: 8px;
}

.empty-player,
.empty {
  color: var(--muted);
  font-size: 13px;
  text-align: center;
  padding: 36px 16px;
}

.events-box {
  flex: 1;
  min-height: 0;
  overflow: auto;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
}

table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

th,
td {
  padding: 9px 10px;
  border-bottom: 1px solid var(--border);
  text-align: left;
  vertical-align: top;
}

th {
  position: sticky;
  top: 0;
  background: var(--surface-2);
  color: #cbd5e1;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
}

.payload {
  color: var(--muted);
  word-break: break-all;
}

.evt-badge {
  display: inline-block;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 11px;
  background: rgba(148, 163, 184, 0.16);
}

.evt-badge.auth_rejected {
  background: rgba(239, 68, 68, 0.22);
  color: #fca5a5;
}

.evt-badge.stream_publish {
  background: rgba(34, 197, 94, 0.2);
  color: #86efac;
}

.evt-badge.annotation_pushed {
  background: rgba(245, 158, 11, 0.22);
  color: #fde68a;
}

.empty-cell {
  text-align: center;
  color: var(--muted);
  padding: 32px;
}
</style>
