<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import {
  ackAiAlert,
  batchDeleteAiAlerts,
  createAiRule,
  deleteAiAlert,
  deleteAiModel,
  deleteAiRule,
  fetchAiAlerts,
  updateAiModel,
  updateAiRule,
  uploadAiModel,
} from '../lib/api';
import type { AiAlertRecord, AiModelRecord, AiModelType, AiRuleRecord, RoiPolygon, StreamRecord } from '../types';
import RoiEditorModal from './RoiEditorModal.vue';

const props = defineProps<{
  sessionId: string | null;
  streams: StreamRecord[];
  models: AiModelRecord[];
  rules: AiRuleRecord[];
  liveAlerts: AiAlertRecord[];
  getLiveSnapshot: () => string | null;
}>();

const emit = defineEmits<{
  (e: 'refresh-config'): void;
  (e: 'clear-unread'): void;
  (e: 'send-alert-to-mobile', alert: AiAlertRecord): void;
  (e: 'annotate-alert', alert: AiAlertRecord): void;
  (e: 'toast', text: string): void;
}>();

const subTab = ref<'alerts' | 'rules' | 'models'>('rules');
const alertScope = ref<'session' | 'all'>('session');
const alerts = ref<AiAlertRecord[]>([]);
const checkedAlertIds = ref<string[]>([]);
const previewAlert = ref<AiAlertRecord | null>(null);

// Chinese display names for built-in COCO-80 and smoking/cigarette classes
const LABEL_ZH: Record<string, string> = {
  cigarette: '香烟/烟头',
  cigarette_butt: '烟头',
  smoke: '烟雾',
  fire: '明火',
  helmet: '安全帽',
  person: '人',
  bicycle: '自行车',
  car: '汽车',
  motorcycle: '摩托车',
  airplane: '飞机',
  bus: '公交车',
  train: '火车',
  truck: '卡车',
  boat: '船',
  'traffic light': '红绿灯',
  'fire hydrant': '消火栓',
  'stop sign': '停止标志',
  'parking meter': '停车计时器',
  bench: '长椅',
  bird: '鸟',
  cat: '猫',
  dog: '狗',
  horse: '马',
  sheep: '羊',
  cow: '牛',
  elephant: '大象',
  bear: '熊',
  zebra: '斑马',
  giraffe: '长颈鹿',
  backpack: '背包',
  umbrella: '雨伞',
  handbag: '手提包',
  tie: '领带',
  suitcase: '行李箱',
  frisbee: '飞盘',
  skis: '滑雪板',
  snowboard: '单板滑雪',
  'sports ball': '球',
  kite: '风筝',
  'baseball bat': '棒球棒',
  'baseball glove': '棒球手套',
  skateboard: '滑板',
  surfboard: '冲浪板',
  'tennis racket': '网球拍',
  bottle: '瓶子',
  'wine glass': '酒杯',
  cup: '杯子',
  fork: '叉子',
  knife: '刀',
  spoon: '勺子',
  bowl: '碗',
  banana: '香蕉',
  apple: '苹果',
  sandwich: '三明治',
  orange: '橙子',
  broccoli: '西兰花',
  carrot: '胡萝卜',
  'hot dog': '热狗',
  pizza: '披萨',
  donut: '甜甜圈',
  cake: '蛋糕',
  chair: '椅子',
  couch: '沙发',
  'potted plant': '盆栽',
  bed: '床',
  'dining table': '餐桌',
  toilet: '马桶',
  tv: '电视',
  laptop: '笔记本电脑',
  mouse: '鼠标',
  remote: '遥控器',
  keyboard: '键盘',
  'cell phone': '手机',
  microwave: '微波炉',
  oven: '烤箱',
  toaster: '烤面包机',
  sink: '水槽',
  refrigerator: '冰箱',
  book: '书',
  clock: '时钟',
  vase: '花瓶',
  scissors: '剪刀',
  'teddy bear': '泰迪熊',
  'hair drier': '吹风机',
  toothbrush: '牙刷',
};

function formatClassLabel(cls: string): string {
  const zh = LABEL_ZH[cls.toLowerCase()];
  return zh ? `${zh} (${cls})` : cls;
}

// New/Edit rule form
const showRuleForm = ref(false);
const editingRuleId = ref<string | null>(null);
const classDropdownOpen = ref(false);
const classSearch = ref('');
const expandedModelLabels = ref<Record<string, boolean>>({});
const ruleForm = ref({
  name: '',
  modelId: '',
  scope: 'global' as 'global' | 'session',
  streamKey: '',
  targetClasses: [] as string[],
  confThreshold: 0.4,
  iouThreshold: 0.45,
  sampleIntervalMs: 1200,
  cooldownSec: 15,
  notifyMobile: false,
  enabled: true,
  roiPolygons: [] as RoiPolygon[],
});

// ROI editor modal
const roiEditorRule = ref<AiRuleRecord | null>(null);
const roiEditorOpen = ref(false);
const roiSnapshot = ref<string | null>(null);

// Upload custom model form
const uploadFile = ref<File | null>(null);
const uploading = ref(false);
const uploadForm = ref({
  name: '',
  description: '',
  modelType: 'yolov8' as AiModelType,
  inputSize: 640,
  labels: 'cigarette_butt',
  defaultConf: 0.35,
  defaultIou: 0.45,
});

const fieldStreams = computed(() => props.streams.filter((s) => s.role === 'field'));
const selectedModelForRule = computed(() => props.models.find((m) => m.id === ruleForm.value.modelId) ?? null);
const availableClasses = computed(() => selectedModelForRule.value?.labels ?? []);
const filteredClasses = computed(() => {
  const q = classSearch.value.trim().toLowerCase();
  if (!q) return availableClasses.value;
  return availableClasses.value.filter((cls) => {
    const zh = LABEL_ZH[cls.toLowerCase()] || '';
    return cls.toLowerCase().includes(q) || zh.includes(q);
  });
});
const classSummaryText = computed(() => {
  const sel = ruleForm.value.targetClasses;
  if (sel.length === 0) return `全部类别（当前模型共 ${availableClasses.value.length} 类）`;
  if (sel.length <= 2) return sel.map(formatClassLabel).join('、');
  return `已选 ${sel.length} 类：${sel.slice(0, 2).map((c) => LABEL_ZH[c.toLowerCase()] || c).join('、')}...`;
});
const allAlertsChecked = computed(
  () => alerts.value.length > 0 && checkedAlertIds.value.length === alerts.value.length
);

watch(
  () => ruleForm.value.modelId,
  (nextId, prevId) => {
    if (!showRuleForm.value || !prevId || nextId === prevId) return;
    const mdl = props.models.find((m) => m.id === nextId);
    if (!mdl) return;
    const valid = new Set(mdl.labels);
    ruleForm.value.targetClasses = ruleForm.value.targetClasses.filter((c) => valid.has(c));
    classSearch.value = '';
  }
);

async function loadAlerts(): Promise<void> {
  try {
    const res = await fetchAiAlerts({
      sessionId: alertScope.value === 'session' ? props.sessionId || undefined : undefined,
      limit: 150,
    });
    alerts.value = res.alerts;
    checkedAlertIds.value = checkedAlertIds.value.filter((id) => alerts.value.some((a) => a.id === id));
  } catch {
    // ignore
  }
}

watch([subTab, alertScope, () => props.sessionId], () => {
  if (subTab.value === 'alerts') {
    emit('clear-unread');
    loadAlerts();
  }
});

watch(
  () => props.liveAlerts.length,
  () => {
    if (subTab.value === 'alerts') {
      loadAlerts();
    }
  }
);

onMounted(() => {
  loadAlerts();
  if (!ruleForm.value.modelId && props.models[0]) {
    ruleForm.value.modelId = props.models[0].id;
  }
});

function formatBytes(n: number): string {
  if (!n) return '未部署文件';
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function formatDateTime(ts: number): string {
  return new Date(ts).toLocaleString('zh-CN', { hour12: false });
}

function openCreateRule(): void {
  editingRuleId.value = null;
  classDropdownOpen.value = false;
  classSearch.value = '';
  const firstModel = props.models[0];
  ruleForm.value = {
    name: '',
    modelId: firstModel?.id || '',
    scope: props.sessionId ? 'session' : 'global',
    streamKey: '',
    targetClasses: firstModel?.labels.slice(0, 1) || [],
    confThreshold: firstModel?.defaultConf ?? 0.4,
    iouThreshold: firstModel?.defaultIou ?? 0.45,
    sampleIntervalMs: 1200,
    cooldownSec: 15,
    notifyMobile: false,
    enabled: true,
    roiPolygons: [],
  };
  showRuleForm.value = true;
}

function openEditRule(rule: AiRuleRecord): void {
  editingRuleId.value = rule.id;
  classDropdownOpen.value = false;
  classSearch.value = '';
  ruleForm.value = {
    name: rule.name,
    modelId: rule.modelId,
    scope: rule.sessionId ? 'session' : 'global',
    streamKey: rule.streamKey || '',
    targetClasses: [...rule.targetClasses],
    confThreshold: rule.confThreshold,
    iouThreshold: rule.iouThreshold,
    sampleIntervalMs: rule.sampleIntervalMs,
    cooldownSec: rule.cooldownSec,
    notifyMobile: rule.notifyMobile,
    enabled: rule.enabled,
    roiPolygons: rule.roiPolygons,
  };
  showRuleForm.value = true;
}

function toggleClassOption(cls: string): void {
  const list = ruleForm.value.targetClasses;
  const idx = list.indexOf(cls);
  if (idx >= 0) list.splice(idx, 1);
  else list.push(cls);
}

function selectAllFilteredClasses(): void {
  const merged = new Set([...ruleForm.value.targetClasses, ...filteredClasses.value]);
  ruleForm.value.targetClasses = availableClasses.value.filter((c) => merged.has(c));
}

function clearSelectedClasses(): void {
  ruleForm.value.targetClasses = [];
}

async function saveRule(): Promise<void> {
  const name = ruleForm.value.name.trim();
  if (!name || !ruleForm.value.modelId) {
    emit('toast', '请填写规则名称并选择模型');
    return;
  }
  const targetClasses = [...ruleForm.value.targetClasses];
  const payload = {
    name,
    modelId: ruleForm.value.modelId,
    sessionId: ruleForm.value.scope === 'session' ? props.sessionId : null,
    streamKey: ruleForm.value.scope === 'session' ? ruleForm.value.streamKey || null : null,
    targetClasses,
    roiPolygons: ruleForm.value.roiPolygons,
    confThreshold: Number(ruleForm.value.confThreshold),
    iouThreshold: Number(ruleForm.value.iouThreshold),
    sampleIntervalMs: Number(ruleForm.value.sampleIntervalMs),
    cooldownSec: Number(ruleForm.value.cooldownSec),
    notifyMobile: ruleForm.value.notifyMobile,
    enabled: ruleForm.value.enabled,
  };
  try {
    if (editingRuleId.value) {
      await updateAiRule(editingRuleId.value, payload);
      emit('toast', '监管规则已更新');
    } else {
      await createAiRule(payload);
      emit('toast', '已创建监管规则');
    }
    showRuleForm.value = false;
    emit('refresh-config');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '保存规则失败');
  }
}

async function toggleRuleEnabled(rule: AiRuleRecord): Promise<void> {
  try {
    await updateAiRule(rule.id, { enabled: !rule.enabled });
    emit('refresh-config');
    emit('toast', rule.enabled ? `已停用规则「${rule.name}」` : `已启用规则「${rule.name}」`);
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '操作失败');
  }
}

async function handleDeleteRule(rule: AiRuleRecord): Promise<void> {
  if (!window.confirm(`确认删除监管规则「${rule.name}」吗？`)) return;
  try {
    await deleteAiRule(rule.id);
    emit('refresh-config');
    emit('toast', '规则已删除');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '删除失败');
  }
}

function openRoiEditor(rule: AiRuleRecord): void {
  roiEditorRule.value = rule;
  roiSnapshot.value = props.getLiveSnapshot();
  roiEditorOpen.value = true;
}

async function saveRoiPolygons(polygons: RoiPolygon[]): Promise<void> {
  if (!roiEditorRule.value) return;
  try {
    await updateAiRule(roiEditorRule.value.id, { roiPolygons: polygons });
    roiEditorOpen.value = false;
    roiEditorRule.value = null;
    emit('refresh-config');
    emit('toast', `已保存 ${polygons.length} 个警戒区域`);
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '保存区域失败');
  }
}

async function toggleModelEnabled(m: AiModelRecord): Promise<void> {
  try {
    await updateAiModel(m.id, { enabled: !m.enabled });
    emit('refresh-config');
    emit('toast', m.enabled ? `已停用模型「${m.name}」` : `已启用模型「${m.name}」`);
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '操作失败');
  }
}

async function handleDeleteModel(m: AiModelRecord): Promise<void> {
  if (!window.confirm(`确认删除模型「${m.name}」及其关联规则吗？`)) return;
  try {
    await deleteAiModel(m.id);
    emit('refresh-config');
    emit('toast', '模型已删除');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '删除模型失败');
  }
}

function onModelFilePicked(ev: Event): void {
  const input = ev.target as HTMLInputElement;
  uploadFile.value = input.files?.[0] || null;
  if (uploadFile.value && !uploadForm.value.name) {
    uploadForm.value.name = uploadFile.value.name.replace(/\.onnx$/i, '');
  }
}

async function handleUploadModel(): Promise<void> {
  if (!uploadFile.value || uploading.value) {
    emit('toast', '请先选择 .onnx 模型文件');
    return;
  }
  uploading.value = true;
  try {
    await uploadAiModel({
      file: uploadFile.value,
      name: uploadForm.value.name.trim() || uploadFile.value.name.replace(/\.onnx$/i, ''),
      description: uploadForm.value.description.trim(),
      modelType: uploadForm.value.modelType,
      inputSize: Number(uploadForm.value.inputSize) || 640,
      labels: uploadForm.value.labels.trim() || 'object',
      defaultConf: Number(uploadForm.value.defaultConf) || 0.35,
      defaultIou: Number(uploadForm.value.defaultIou) || 0.45,
    });
    uploadFile.value = null;
    uploadForm.value.name = '';
    uploadForm.value.description = '';
    emit('refresh-config');
    emit('toast', '自定义 ONNX 模型上传成功，可在「监管规则」中启用');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '模型上传失败');
  } finally {
    uploading.value = false;
  }
}

function toggleCheckAllAlerts(): void {
  checkedAlertIds.value = allAlertsChecked.value ? [] : alerts.value.map((a) => a.id);
}

function toggleCheckAlert(id: string): void {
  const idx = checkedAlertIds.value.indexOf(id);
  if (idx >= 0) checkedAlertIds.value.splice(idx, 1);
  else checkedAlertIds.value.push(id);
}

async function handleAckAlert(a: AiAlertRecord): Promise<void> {
  try {
    await ackAiAlert(a.id);
    await loadAlerts();
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '确认失败');
  }
}

async function handleDeleteAlert(a: AiAlertRecord): Promise<void> {
  if (!window.confirm('确认永久删除该告警及抓拍图片吗？')) return;
  try {
    await deleteAiAlert(a.id);
    if (previewAlert.value?.id === a.id) previewAlert.value = null;
    await loadAlerts();
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '删除失败');
  }
}

async function handleBatchDeleteAlerts(): Promise<void> {
  if (checkedAlertIds.value.length === 0) return;
  if (!window.confirm(`确认删除选中的 ${checkedAlertIds.value.length} 条告警记录吗？`)) return;
  try {
    await batchDeleteAiAlerts([...checkedAlertIds.value]);
    checkedAlertIds.value = [];
    await loadAlerts();
    emit('toast', '已批量删除告警');
  } catch (err) {
    emit('toast', err instanceof Error ? err.message : '批量删除失败');
  }
}
</script>

<template>
  <section class="ai-root">
    <div class="ai-bar">
      <div class="sub-tabs">
        <button type="button" :class="{ on: subTab === 'rules' }" @click="subTab = 'rules'">
          监管规则 ({{ rules.length }})
        </button>
        <button type="button" :class="{ on: subTab === 'alerts' }" @click="subTab = 'alerts'">
          告警记录 ({{ alerts.length }})
        </button>
        <button type="button" :class="{ on: subTab === 'models' }" @click="subTab = 'models'">
          模型管理 ({{ models.length }})
        </button>
      </div>

      <div class="bar-right">
        <span class="engine-note">推理模式：指挥台浏览器 WASM 本地执行（零云主机 CPU 负担）</span>
        <button v-if="subTab === 'rules'" type="button" class="btn primary" @click="openCreateRule">
          + 新增规则
        </button>
        <template v-if="subTab === 'alerts'">
          <select v-model="alertScope" class="scope-sel">
            <option value="session">当前会话</option>
            <option value="all">全部会话</option>
          </select>
          <button type="button" class="btn" @click="loadAlerts">刷新</button>
        </template>
      </div>
    </div>

    <!-- RULES TAB -->
    <div v-if="subTab === 'rules'" class="ai-body">
      <div class="tip-banner">
        💡 使用步骤：① 在下方启用所需规则（如「默认人员区域入侵监测」或「默认烟头/吸烟监测」）；② 点击「绘制警戒区」在实时画面上框选 ROI；③ 回到「实时指挥」页打开 <strong>「AI 检测」</strong> 开关即可在视频上实时画框并触发告警。
      </div>

      <div class="rule-grid">
        <article v-for="r in rules" :key="r.id" class="card" :class="{ active: r.enabled }">
          <div class="card-head">
            <div>
              <strong>{{ r.name }}</strong>
              <small class="sub">{{ r.modelName || r.modelId }} · {{ r.sessionId ? '当前/指定会话' : '全局规则' }}</small>
            </div>
            <label class="switch">
              <input type="checkbox" :checked="r.enabled" @change="toggleRuleEnabled(r)" />
              <span>{{ r.enabled ? '已启用' : '已停用' }}</span>
            </label>
          </div>
          <div class="meta-rows">
            <span>目标类别：<b>{{ r.targetClasses.length ? r.targetClasses.map(formatClassLabel).join('、') : '全部类别' }}</b></span>
            <span>警戒区域：<b>{{ r.roiPolygons.length ? `${r.roiPolygons.length} 个 ROI 多边形` : '全画面检测' }}</b></span>
            <span>置信度 ≥ <b>{{ r.confThreshold }}</b> · 采样 <b>{{ r.sampleIntervalMs }}ms</b> · 冷却 <b>{{ r.cooldownSec }}s</b></span>
            <span>手机端同步预警：<b>{{ r.notifyMobile ? '开启' : '关闭' }}</b></span>
          </div>
          <div class="card-actions">
            <button type="button" class="btn amber" @click="openRoiEditor(r)">绘制警戒区</button>
            <button type="button" class="btn" @click="openEditRule(r)">配置</button>
            <button type="button" class="btn danger" @click="handleDeleteRule(r)">删除</button>
          </div>
        </article>
      </div>
    </div>

    <!-- ALERTS TAB -->
    <div v-else-if="subTab === 'alerts'" class="ai-body">
      <div v-if="alerts.length > 0" class="batch-bar">
        <label><input type="checkbox" :checked="allAlertsChecked" @change="toggleCheckAllAlerts" /> 全选</label>
        <button
          type="button"
          class="btn danger"
          :disabled="checkedAlertIds.length === 0"
          @click="handleBatchDeleteAlerts"
        >
          删除选中 ({{ checkedAlertIds.length }})
        </button>
      </div>

      <div v-if="alerts.length === 0" class="empty-box">
        暂无 AI 告警记录。在「监管规则」中启用规则并在「实时指挥」页打开「AI 检测」开关后，命中目标会自动抓拍并在此列出。
      </div>

      <div v-else class="alert-grid">
        <article v-for="a in alerts" :key="a.id" class="alert-card" :class="{ ack: a.status === 'ack' }">
          <div class="alert-thumb" @click="a.snapshotUrl && (previewAlert = a)">
            <img v-if="a.snapshotUrl" :src="a.snapshotUrl" alt="告警抓拍" />
            <div v-else class="no-img">无截图</div>
            <input
              type="checkbox"
              class="thumb-chk"
              :checked="checkedAlertIds.includes(a.id)"
              @click.stop="toggleCheckAlert(a.id)"
            />
            <span class="status-tag" :class="a.status">{{ a.status === 'new' ? '未处理' : '已确认' }}</span>
          </div>
          <div class="alert-info">
            <div class="ai-line1">
              <strong>{{ a.label }}</strong>
              <span class="conf">{{ Math.round(a.confidence * 100) }}%</span>
            </div>
            <small>{{ a.ruleName || a.modelName }}</small>
            <small class="mono">{{ a.streamKey || '全部流' }} · {{ formatDateTime(a.createdAt) }}</small>
            <div class="card-actions">
              <button
                v-if="a.snapshotUrl"
                type="button"
                class="btn amber"
                title="直接将该告警截图作为远程标注指令发给手机"
                @click="emit('send-alert-to-mobile', a)"
              >
                发告警指令
              </button>
              <button
                v-if="a.snapshotUrl"
                type="button"
                class="btn"
                title="在此告警截图上手动画箭头/文字后再发给手机"
                @click="emit('annotate-alert', a)"
              >
                标注发送
              </button>
              <button v-if="a.status === 'new'" type="button" class="btn primary" @click="handleAckAlert(a)">确认</button>
              <button type="button" class="btn danger" @click="handleDeleteAlert(a)">删除</button>
            </div>
          </div>
        </article>
      </div>
    </div>

    <!-- MODELS TAB -->
    <div v-else class="ai-body">
      <div class="model-list">
        <article v-for="m in models" :key="m.id" class="card">
          <div class="card-head">
            <div>
              <strong>{{ m.name }}</strong>
              <span class="badge" :class="m.isBuiltin ? 'builtin' : 'custom'">{{ m.isBuiltin ? '内置' : '自定义' }}</span>
              <span class="badge" :class="m.fileExists ? 'ok' : 'bad'">{{ m.fileExists ? formatBytes(m.sizeBytes) : '缺少文件' }}</span>
            </div>
            <label class="switch">
              <input type="checkbox" :checked="m.enabled" @change="toggleModelEnabled(m)" />
              <span>{{ m.enabled ? '启用' : '停用' }}</span>
            </label>
          </div>
          <p class="desc">{{ m.description || '自定义 ONNX 检测模型' }}</p>
          <div class="meta-rows">
            <span>架构：<b>{{ m.modelType.toUpperCase() }}</b> · 输入尺寸：<b>{{ m.inputSize }}×{{ m.inputSize }}</b> · 默认阈值：<b>{{ m.defaultConf }}</b></span>
            <span>
              类别 ({{ m.labels.length }})：
              <b>{{ (expandedModelLabels[m.id] ? m.labels : m.labels.slice(0, 10)).map(formatClassLabel).join('、') }}</b>
              <button
                v-if="m.labels.length > 10"
                type="button"
                class="expand-link"
                @click="expandedModelLabels[m.id] = !expandedModelLabels[m.id]"
              >
                {{ expandedModelLabels[m.id] ? '收起' : `查看全部 ${m.labels.length} 类` }}
              </button>
            </span>
            <span>文件：<code class="mono">{{ m.fileName }}</code></span>
          </div>
          <div class="card-actions">
            <a :href="m.fileUrl" class="btn" target="_blank" rel="noreferrer">下载 ONNX</a>
            <button v-if="!m.isBuiltin" type="button" class="btn danger" @click="handleDeleteModel(m)">删除模型</button>
          </div>
        </article>
      </div>

      <div class="upload-card">
        <h3>上传自定义轻量化 ONNX 模型（如专用地面烟头检测、安全帽、明火烟雾）</h3>
        <p class="desc">
          推荐导出参数：<code>yolo export model=best.pt format=onnx imgsz=640 simplify=True opset=12</code>，上传后无需重启服务即可直接用于监管规则。详细训练与公开模型获取方法见项目文档 <code>docs/ai-models.md</code>。
        </p>
        <div class="upload-grid">
          <label>
            <span>选择 .onnx 文件（≤100MB）</span>
            <input type="file" accept=".onnx" @change="onModelFilePicked" />
          </label>
          <label>
            <span>模型名称</span>
            <input v-model="uploadForm.name" placeholder="例如：地面烟头专用检测 v2" />
          </label>
          <label>
            <span>模型输出格式</span>
            <select v-model="uploadForm.modelType">
              <option value="yolov8">YOLOv8 ([1, 4+C, N])</option>
              <option value="yolov11">YOLO11 ([1, 4+C, N])</option>
              <option value="yolov5">YOLOv5 / YOLOX ([1, N, 5+C])</option>
              <option value="custom">自动识别 (Custom)</option>
            </select>
          </label>
          <label>
            <span>输入分辨率</span>
            <input v-model.number="uploadForm.inputSize" type="number" min="160" max="1280" step="32" />
          </label>
          <label class="full">
            <span>类别标签（按索引 0,1,2... 用英文逗号分隔）</span>
            <input v-model="uploadForm.labels" placeholder="例如：cigarette_butt, person, smoke" />
          </label>
          <label>
            <span>默认置信度</span>
            <input v-model.number="uploadForm.defaultConf" type="number" min="0.05" max="0.95" step="0.05" />
          </label>
          <label>
            <span>默认 NMS IoU</span>
            <input v-model.number="uploadForm.defaultIou" type="number" min="0.1" max="0.95" step="0.05" />
          </label>
          <label class="full">
            <span>说明（可选）</span>
            <input v-model="uploadForm.description" placeholder="训练数据集、适用场景备注等" />
          </label>
        </div>
        <button type="button" class="btn primary" :disabled="uploading || !uploadFile" @click="handleUploadModel">
          {{ uploading ? '正在上传...' : '上传并注册模型' }}
        </button>
      </div>
    </div>

    <!-- Rule Create / Edit Modal -->
    <div v-if="showRuleForm" class="modal-mask" @click.self="showRuleForm = false">
      <div class="modal-card">
        <h3>{{ editingRuleId ? '配置监管规则' : '新增监管规则' }}</h3>
        <div class="form-grid">
          <label class="full">
            <span>规则名称</span>
            <input v-model="ruleForm.name" placeholder="例如：配电室人员入侵告警" />
          </label>
          <label>
            <span>绑定模型</span>
            <select v-model="ruleForm.modelId">
              <option v-for="m in models" :key="m.id" :value="m.id">{{ m.name }}</option>
            </select>
          </label>
          <label>
            <span>作用范围</span>
            <select v-model="ruleForm.scope">
              <option value="global">全局（所有会话生效）</option>
              <option value="session" :disabled="!sessionId">仅当前会话</option>
            </select>
          </label>
          <label v-if="ruleForm.scope === 'session'" class="full">
            <span>指定视频流（留空表示当前会话全部流）</span>
            <select v-model="ruleForm.streamKey">
              <option value="">全部现场流</option>
              <option v-for="st in fieldStreams" :key="st.streamKey" :value="st.streamKey">
                {{ st.deviceName }} ({{ st.streamKey }})
              </option>
            </select>
          </label>
          <div class="full class-picker-field">
            <span class="field-label">触发类别（下拉多选，不勾选则默认检测该模型全部类别）</span>
            <div v-if="ruleForm.targetClasses.length > 0" class="selected-tags">
              <span v-for="cls in ruleForm.targetClasses" :key="cls" class="sel-tag">
                {{ formatClassLabel(cls) }}
                <button type="button" @click="toggleClassOption(cls)">×</button>
              </span>
            </div>
            <div class="multi-select">
              <button
                type="button"
                class="ms-trigger"
                :class="{ open: classDropdownOpen }"
                @click="classDropdownOpen = !classDropdownOpen"
              >
                <span>{{ classSummaryText }}</span>
                <span class="ms-arrow">{{ classDropdownOpen ? '▲' : '▼' }}</span>
              </button>

              <div v-if="classDropdownOpen" class="ms-panel">
                <div class="ms-tools">
                  <input
                    v-model="classSearch"
                    type="text"
                    class="ms-search"
                    placeholder="搜索中英文类别，如 人 / person / 烟 / car..."
                  />
                  <button type="button" class="ms-mini" @click="selectAllFilteredClasses">全选</button>
                  <button type="button" class="ms-mini" @click="clearSelectedClasses">清空</button>
                  <button type="button" class="ms-mini done" @click="classDropdownOpen = false">完成</button>
                </div>
                <div class="ms-list">
                  <label v-for="cls in filteredClasses" :key="cls" class="ms-option">
                    <input
                      type="checkbox"
                      :checked="ruleForm.targetClasses.includes(cls)"
                      @change="toggleClassOption(cls)"
                    />
                    <span>{{ formatClassLabel(cls) }}</span>
                  </label>
                  <div v-if="filteredClasses.length === 0" class="ms-empty">无匹配类别</div>
                </div>
              </div>
            </div>
          </div>
          <label>
            <span>置信度阈值 (0.05-0.95)</span>
            <input v-model.number="ruleForm.confThreshold" type="number" min="0.05" max="0.95" step="0.02" />
          </label>
          <label>
            <span>NMS IoU 阈值</span>
            <input v-model.number="ruleForm.iouThreshold" type="number" min="0.1" max="0.95" step="0.05" />
          </label>
          <label>
            <span>采样间隔 (ms，越长越省 CPU)</span>
            <input v-model.number="ruleForm.sampleIntervalMs" type="number" min="300" max="10000" step="100" />
          </label>
          <label>
            <span>告警冷却 (秒，防重复刷屏)</span>
            <input v-model.number="ruleForm.cooldownSec" type="number" min="1" max="300" />
          </label>
          <label class="chk-line full">
            <input v-model="ruleForm.notifyMobile" type="checkbox" />
            <span>触发告警时同步向现场手机发送震动提示条</span>
          </label>
          <label class="chk-line full">
            <input v-model="ruleForm.enabled" type="checkbox" />
            <span>保存后立即启用此规则</span>
          </label>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" @click="showRuleForm = false">取消</button>
          <button type="button" class="btn primary" @click="saveRule">保存规则</button>
        </div>
      </div>
    </div>

    <!-- Alert Snapshot Preview -->
    <div v-if="previewAlert" class="modal-mask" @click.self="previewAlert = null">
      <div class="modal-card wide">
        <h3>{{ previewAlert.ruleName }} · {{ previewAlert.label }} ({{ Math.round(previewAlert.confidence * 100) }}%)</h3>
        <img v-if="previewAlert.snapshotUrl" :src="previewAlert.snapshotUrl" class="preview-img" alt="告警截图" />
        <div class="modal-actions">
          <button
            v-if="previewAlert.snapshotUrl"
            type="button"
            class="btn amber"
            @click="emit('send-alert-to-mobile', previewAlert)"
          >
            直接附告警图发指令
          </button>
          <button
            v-if="previewAlert.snapshotUrl"
            type="button"
            class="btn primary"
            @click="emit('annotate-alert', previewAlert); previewAlert = null"
          >
            在此图手动标注后发送
          </button>
          <button type="button" class="btn" @click="previewAlert = null">关闭</button>
        </div>
      </div>
    </div>

    <RoiEditorModal
      :open="roiEditorOpen"
      :snapshot-data-url="roiSnapshot"
      :initial-polygons="roiEditorRule?.roiPolygons ?? []"
      :rule-name="roiEditorRule?.name ?? ''"
      @close="roiEditorOpen = false"
      @save="saveRoiPolygons"
    />
  </section>
</template>

<style scoped>
.ai-root {
  flex: 1;
  min-width: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 12px;
  gap: 10px;
}

.ai-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 8px 12px;
  flex-wrap: wrap;
}

.sub-tabs {
  display: flex;
  gap: 6px;
}

.sub-tabs button {
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--muted);
  border-radius: 7px;
  padding: 6px 12px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.sub-tabs button.on {
  background: var(--accent-strong);
  border-color: var(--accent-strong);
  color: #fff;
}

.bar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.engine-note {
  font-size: 11px;
  color: #86efac;
  background: rgba(34, 197, 94, 0.12);
  border: 1px solid rgba(34, 197, 94, 0.3);
  border-radius: 999px;
  padding: 3px 9px;
}

.scope-sel {
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 5px 8px;
  font-size: 12px;
}

.ai-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.tip-banner {
  background: rgba(14, 165, 233, 0.12);
  border: 1px solid rgba(56, 189, 248, 0.35);
  border-radius: 10px;
  padding: 9px 12px;
  font-size: 12px;
  color: #dbeafe;
  line-height: 1.5;
}

.rule-grid,
.model-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
  gap: 10px;
}

.card,
.upload-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 13px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.card.active {
  border-color: rgba(34, 197, 94, 0.55);
}

.card-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
}

.card-head .sub {
  display: block;
  color: var(--muted);
  font-size: 11px;
  margin-top: 2px;
}

.switch {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--muted);
  cursor: pointer;
  white-space: nowrap;
}

.desc {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.45;
}

.meta-rows {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: #cbd5e1;
}

.meta-rows b {
  color: var(--text);
}

.card-actions {
  display: flex;
  gap: 6px;
  margin-top: auto;
  flex-wrap: wrap;
}

.btn {
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
  border-radius: 7px;
  padding: 5px 10px;
  font-size: 12px;
  cursor: pointer;
  text-decoration: none;
}

.btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.btn.primary {
  background: var(--accent-strong);
  border-color: var(--accent-strong);
  color: #fff;
  font-weight: 600;
}

.btn.amber {
  border-color: rgba(245, 158, 11, 0.55);
  color: #fde68a;
}

.btn.danger {
  border-color: rgba(239, 68, 68, 0.5);
  color: #fca5a5;
}

.badge {
  display: inline-block;
  margin-left: 6px;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
}

.badge.builtin {
  background: rgba(56, 189, 248, 0.2);
  color: #7dd3fc;
}

.badge.custom {
  background: rgba(168, 85, 247, 0.2);
  color: #d8b4fe;
}

.badge.ok {
  background: rgba(34, 197, 94, 0.2);
  color: #86efac;
}

.badge.bad {
  background: rgba(239, 68, 68, 0.2);
  color: #fca5a5;
}

.batch-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 12px;
}

.empty-box {
  background: var(--surface);
  border: 1px dashed var(--border);
  border-radius: 12px;
  padding: 28px;
  text-align: center;
  color: var(--muted);
  font-size: 13px;
}

.alert-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 10px;
}

.alert-card {
  background: var(--surface);
  border: 1px solid rgba(239, 68, 68, 0.45);
  border-radius: 10px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.alert-card.ack {
  border-color: var(--border);
  opacity: 0.85;
}

.alert-thumb {
  position: relative;
  height: 140px;
  background: #05080d;
  cursor: pointer;
}

.alert-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.no-img {
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--muted);
  font-size: 12px;
}

.thumb-chk {
  position: absolute;
  top: 8px;
  left: 8px;
  width: 16px;
  height: 16px;
}

.status-tag {
  position: absolute;
  top: 8px;
  right: 8px;
  font-size: 10px;
  padding: 2px 6px;
  border-radius: 999px;
}

.status-tag.new {
  background: rgba(239, 68, 68, 0.9);
  color: #fff;
}

.status-tag.ack {
  background: rgba(51, 65, 85, 0.9);
  color: #cbd5e1;
}

.alert-info {
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ai-line1 {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.conf {
  color: #fca5a5;
  font-family: ui-monospace, monospace;
  font-size: 12px;
}

.alert-info small {
  color: var(--muted);
  font-size: 11px;
}

.upload-card h3 {
  margin: 0;
  font-size: 14px;
}

.upload-grid,
.form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.upload-grid label,
.form-grid label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: #cbd5e1;
}

.upload-grid .full,
.form-grid .full {
  grid-column: span 2;
}

.upload-grid input,
.upload-grid select,
.form-grid input,
.form-grid select {
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 6px 9px;
  font-size: 12px;
}

.chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 3px;
}

.cls-chip {
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: #cbd5e1;
  border-radius: 999px;
  padding: 2px 7px;
  font-size: 10px;
  cursor: pointer;
}

.chk-line {
  flex-direction: row !important;
  align-items: center;
  gap: 7px !important;
}

.modal-mask {
  position: fixed;
  inset: 0;
  z-index: 98;
  background: rgba(4, 7, 12, 0.84);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
}

.modal-card {
  width: min(560px, 94vw);
  max-height: 90vh;
  overflow-y: auto;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.modal-card.wide {
  width: min(920px, 95vw);
}

.modal-card h3 {
  margin: 0;
  font-size: 15px;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.preview-img {
  max-width: 100%;
  max-height: 70vh;
  object-fit: contain;
  border-radius: 8px;
  background: #05080d;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

code {
  background: rgba(15, 23, 42, 0.8);
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 11px;
}

.expand-link {
  margin-left: 6px;
  border: 0;
  background: transparent;
  color: var(--accent);
  font-size: 11px;
  cursor: pointer;
  padding: 0;
}

.class-picker-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.field-label {
  font-size: 12px;
  color: #cbd5e1;
}

.selected-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.sel-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(14, 165, 233, 0.2);
  border: 1px solid rgba(56, 189, 248, 0.45);
  color: #e0f2fe;
  font-size: 11px;
}

.sel-tag button {
  border: 0;
  background: transparent;
  color: #bae6fd;
  cursor: pointer;
  padding: 0 2px;
  font-size: 13px;
  line-height: 1;
}

.multi-select {
  position: relative;
}

.ms-trigger {
  width: 100%;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 7px 10px;
  font-size: 12px;
  cursor: pointer;
  text-align: left;
}

.ms-trigger.open {
  border-color: var(--accent);
}

.ms-arrow {
  color: var(--muted);
  font-size: 10px;
}

.ms-panel {
  margin-top: 6px;
  background: #0b1220;
  border: 1px solid rgba(56, 189, 248, 0.45);
  border-radius: 9px;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ms-tools {
  display: flex;
  gap: 6px;
  align-items: center;
}

.ms-search {
  flex: 1;
  min-width: 0;
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 5px 8px;
  font-size: 12px;
}

.ms-mini {
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
  border-radius: 6px;
  padding: 5px 8px;
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
}

.ms-mini.done {
  background: var(--accent-strong);
  border-color: var(--accent-strong);
  color: #fff;
}

.ms-list {
  max-height: 200px;
  overflow-y: auto;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 4px 10px;
  padding-right: 4px;
}

.ms-option {
  display: flex !important;
  flex-direction: row !important;
  align-items: center;
  gap: 6px !important;
  padding: 4px 6px;
  border-radius: 6px;
  cursor: pointer;
  font-size: 12px;
  color: #e2e8f0;
}

.ms-option:hover {
  background: rgba(56, 189, 248, 0.12);
}

.ms-empty {
  grid-column: span 2;
  text-align: center;
  color: var(--muted);
  font-size: 12px;
  padding: 12px 0;
}
</style>
