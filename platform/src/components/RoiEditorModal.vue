<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import type { RoiPoint, RoiPolygon } from '../types';

const props = defineProps<{
  open: boolean;
  snapshotDataUrl: string | null;
  initialPolygons: RoiPolygon[];
  ruleName: string;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'save', polygons: RoiPolygon[]): void;
}>();

const canvasEl = ref<HTMLCanvasElement | null>(null);
const polygons = ref<RoiPolygon[]>([]);
const currentPoints = ref<RoiPoint[]>([]);
let bgImg: HTMLImageElement | null = null;

function clonePolygons(list: RoiPolygon[]): RoiPolygon[] {
  return (list || []).map((poly) => poly.map((p) => ({ x: p.x, y: p.y })));
}

function redraw(): void {
  const canvas = canvasEl.value;
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  if (bgImg && bgImg.complete && bgImg.naturalWidth > 0) {
    ctx.drawImage(bgImg, 0, 0, w, h);
  } else {
    ctx.fillStyle = '#0a111c';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = 'rgba(148,163,184,0.16)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 8; i++) {
      ctx.beginPath();
      ctx.moveTo((w * i) / 8, 0);
      ctx.lineTo((w * i) / 8, h);
      ctx.stroke();
    }
    for (let j = 1; j < 6; j++) {
      ctx.beginPath();
      ctx.moveTo(0, (h * j) / 6);
      ctx.lineTo(w, (h * j) / 6);
      ctx.stroke();
    }
    ctx.fillStyle = '#64748b';
    ctx.font = '15px sans-serif';
    ctx.fillText('无实时视频帧，当前在 16:9 归一化画布上绘制警戒区（后续自动适配任意分辨率）', 22, 32);
  }

  // Saved polygons
  polygons.value.forEach((poly, idx) => {
    if (poly.length < 3) return;
    ctx.save();
    ctx.beginPath();
    poly.forEach((p, i) => {
      if (i === 0) ctx.moveTo(p.x * w, p.y * h);
      else ctx.lineTo(p.x * w, p.y * h);
    });
    ctx.closePath();
    ctx.fillStyle = 'rgba(245, 158, 11, 0.22)';
    ctx.strokeStyle = '#fbbf24';
    ctx.lineWidth = 2.5;
    ctx.fill();
    ctx.stroke();
    poly.forEach((p) => {
      ctx.beginPath();
      ctx.arc(p.x * w, p.y * h, 4, 0, Math.PI * 2);
      ctx.fillStyle = '#fef08a';
      ctx.fill();
    });
    ctx.fillStyle = '#fef08a';
    ctx.font = 'bold 13px sans-serif';
    ctx.fillText(`警戒区 #${idx + 1}`, poly[0]!.x * w + 6, Math.max(18, poly[0]!.y * h - 8));
    ctx.restore();
  });

  // Active drawing polygon
  if (currentPoints.value.length > 0) {
    ctx.save();
    ctx.beginPath();
    currentPoints.value.forEach((p, i) => {
      if (i === 0) ctx.moveTo(p.x * w, p.y * h);
      else ctx.lineTo(p.x * w, p.y * h);
    });
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.stroke();
    ctx.setLineDash([]);
    currentPoints.value.forEach((p, i) => {
      ctx.beginPath();
      ctx.arc(p.x * w, p.y * h, i === 0 ? 6 : 4, 0, Math.PI * 2);
      ctx.fillStyle = i === 0 ? '#22c55e' : '#38bdf8';
      ctx.fill();
    });
    ctx.restore();
  }
}

function loadBg(): void {
  if (!props.snapshotDataUrl) {
    bgImg = null;
    if (canvasEl.value) {
      canvasEl.value.width = 960;
      canvasEl.value.height = 540;
    }
    redraw();
    return;
  }
  const img = new Image();
  img.onload = () => {
    bgImg = img;
    if (canvasEl.value) {
      const ratio = img.naturalHeight / (img.naturalWidth || 1);
      canvasEl.value.width = 960;
      canvasEl.value.height = Math.max(360, Math.round(960 * ratio));
    }
    redraw();
  };
  img.src = props.snapshotDataUrl;
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      polygons.value = clonePolygons(props.initialPolygons);
      currentPoints.value = [];
      window.setTimeout(loadBg, 20);
    }
  }
);

onMounted(() => {
  if (props.open) {
    polygons.value = clonePolygons(props.initialPolygons);
    loadBg();
  }
});

function handleCanvasClick(ev: MouseEvent): void {
  const canvas = canvasEl.value;
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const x = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
  const y = Math.min(1, Math.max(0, (ev.clientY - rect.top) / rect.height));
  // Click near first point to auto-close polygon
  if (currentPoints.value.length >= 3) {
    const first = currentPoints.value[0]!;
    if (Math.hypot(x - first.x, y - first.y) < 0.035) {
      closeCurrentPolygon();
      return;
    }
  }
  currentPoints.value.push({ x: Number(x.toFixed(4)), y: Number(y.toFixed(4)) });
  redraw();
}

function closeCurrentPolygon(): void {
  if (currentPoints.value.length >= 3) {
    polygons.value.push([...currentPoints.value]);
    currentPoints.value = [];
    redraw();
  }
}

function undoPoint(): void {
  if (currentPoints.value.length > 0) {
    currentPoints.value.pop();
  } else if (polygons.value.length > 0) {
    polygons.value.pop();
  }
  redraw();
}

function clearAll(): void {
  polygons.value = [];
  currentPoints.value = [];
  redraw();
}

function saveAndClose(): void {
  if (currentPoints.value.length >= 3) {
    polygons.value.push([...currentPoints.value]);
    currentPoints.value = [];
  }
  emit('save', clonePolygons(polygons.value));
}
</script>

<template>
  <div v-if="open" class="roi-mask" @click.self="emit('close')">
    <div class="roi-card">
      <div class="roi-head">
        <div>
          <h3>绘制 ROI 警戒区域 · {{ ruleName }}</h3>
          <p>在画布上依次点击顶点，点击「闭合当前区」或点回绿色起点完成绘制；不绘制任何区域则默认全画面检测。</p>
        </div>
        <div class="roi-actions">
          <button type="button" class="r-btn" :disabled="currentPoints.length < 3" @click="closeCurrentPolygon">
            闭合当前区
          </button>
          <button type="button" class="r-btn" @click="undoPoint">撤销</button>
          <button type="button" class="r-btn warn" @click="clearAll">清空</button>
          <button type="button" class="r-btn primary" @click="saveAndClose">保存区域 ({{ polygons.length }})</button>
          <button type="button" class="r-btn" @click="emit('close')">取消</button>
        </div>
      </div>
      <div class="roi-body">
        <canvas ref="canvasEl" width="960" height="540" @click="handleCanvasClick" @dblclick.prevent="closeCurrentPolygon"></canvas>
      </div>
    </div>
  </div>
</template>

<style scoped>
.roi-mask {
  position: fixed;
  inset: 0;
  z-index: 100;
  background: rgba(4, 7, 12, 0.88);
  backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.roi-card {
  width: min(1020px, 95vw);
  max-height: 92vh;
  background: var(--surface);
  border: 1px solid rgba(251, 191, 36, 0.5);
  border-radius: 14px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.roi-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
  flex-wrap: wrap;
}

.roi-head h3 {
  margin: 0 0 3px;
  font-size: 15px;
}

.roi-head p {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
}

.roi-actions {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.r-btn {
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
  border-radius: 7px;
  padding: 6px 11px;
  font-size: 12px;
  cursor: pointer;
}

.r-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.r-btn.primary {
  background: var(--accent-strong);
  border-color: var(--accent-strong);
  color: #fff;
  font-weight: 600;
}

.r-btn.warn {
  border-color: rgba(245, 158, 11, 0.5);
  color: #fde68a;
}

.roi-body {
  padding: 14px;
  background: #05080d;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: auto;
}

.roi-body canvas {
  max-width: 100%;
  max-height: 70vh;
  border: 1px solid rgba(148, 163, 184, 0.25);
  border-radius: 8px;
  cursor: crosshair;
}
</style>
