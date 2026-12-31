<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue';

type Tool = 'arrow' | 'text' | 'rect' | 'pen';

interface Point {
  x: number;
  y: number;
}

type Shape =
  | { type: 'arrow'; color: string; width: number; from: Point; to: Point }
  | { type: 'rect'; color: string; width: number; from: Point; to: Point }
  | { type: 'pen'; color: string; width: number; points: Point[] }
  | { type: 'text'; color: string; size: number; at: Point; text: string };

const props = defineProps<{
  imageDataUrl: string | null;
  initialTitle?: string;
  busy?: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (
    e: 'submit',
    payload: {
      title: string;
      textNote: string;
      imageDataUrl: string;
      baseImageDataUrl: string;
      shapes: Shape[];
    }
  ): void;
}>();

const canvasEl = ref<HTMLCanvasElement | null>(null);
const tool = ref<Tool>('arrow');
const color = ref('#ef4444');
const textDraft = ref('异常部位');
const textNote = ref('');
const shapes = ref<Shape[]>([]);

let baseImg: HTMLImageElement | null = null;
let drawing = false;
let currentShape: Shape | null = null;

function drawArrow(ctx: CanvasRenderingContext2D, from: Point, to: Point, c: string, w: number): void {
  const headLen = Math.max(18, w * 4);
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  ctx.save();
  ctx.strokeStyle = c;
  ctx.fillStyle = c;
  ctx.lineWidth = w;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(to.x, to.y);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(to.x - headLen * Math.cos(angle - Math.PI / 6), to.y - headLen * Math.sin(angle - Math.PI / 6));
  ctx.lineTo(to.x - headLen * Math.cos(angle + Math.PI / 6), to.y - headLen * Math.sin(angle + Math.PI / 6));
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

function getStrokeWidth(canvas: HTMLCanvasElement): number {
  return Math.max(4, Math.round(canvas.width / 180));
}

function render(): void {
  const canvas = canvasEl.value;
  if (!canvas || !baseImg) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(baseImg, 0, 0, canvas.width, canvas.height);

  const list = currentShape ? [...shapes.value, currentShape] : shapes.value;
  for (const s of list) {
    if (s.type === 'arrow') {
      drawArrow(ctx, s.from, s.to, s.color, s.width);
    } else if (s.type === 'rect') {
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.width;
      ctx.strokeRect(s.from.x, s.from.y, s.to.x - s.from.x, s.to.y - s.from.y);
      ctx.restore();
    } else if (s.type === 'pen' && s.points.length > 1) {
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(s.points[0]!.x, s.points[0]!.y);
      for (let i = 1; i < s.points.length; i++) {
        ctx.lineTo(s.points[i]!.x, s.points[i]!.y);
      }
      ctx.stroke();
      ctx.restore();
    } else if (s.type === 'text') {
      ctx.save();
      ctx.font = `700 ${s.size}px "PingFang SC", "Microsoft YaHei", sans-serif`;
      ctx.lineWidth = Math.max(4, s.size / 6);
      ctx.strokeStyle = 'rgba(0,0,0,0.85)';
      ctx.strokeText(s.text, s.at.x, s.at.y);
      ctx.fillStyle = s.color;
      ctx.fillText(s.text, s.at.x, s.at.y);
      ctx.restore();
    }
  }
}

function loadImage(dataUrl: string): void {
  shapes.value = [];
  currentShape = null;
  textNote.value = '';
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = async () => {
    baseImg = img;
    await nextTick();
    if (!canvasEl.value) return;
    // Cap max canvas width to 1280 for crisp yet lightweight upload over 4G/5G
    const maxW = 1280;
    const natW = img.naturalWidth || 1280;
    const natH = img.naturalHeight || 720;
    const scale = natW > maxW ? maxW / natW : 1;
    canvasEl.value.width = Math.round(natW * scale);
    canvasEl.value.height = Math.round(natH * scale);
    render();
  };
  img.src = dataUrl;
}

watch(
  () => props.imageDataUrl,
  (url) => {
    if (url) loadImage(url);
  }
);

onMounted(() => {
  if (props.imageDataUrl) loadImage(props.imageDataUrl);
});

function getPoint(ev: PointerEvent): Point {
  const canvas = canvasEl.value!;
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((ev.clientX - rect.left) / rect.width) * canvas.width,
    y: ((ev.clientY - rect.top) / rect.height) * canvas.height,
  };
}

function onPointerDown(ev: PointerEvent): void {
  const canvas = canvasEl.value;
  if (!canvas || !baseImg) return;
  const pt = getPoint(ev);
  if (tool.value === 'text') {
    const label = textDraft.value.trim();
    if (!label) return;
    const size = Math.max(24, Math.round(canvas.width / 26));
    shapes.value.push({ type: 'text', color: color.value, size, at: pt, text: label });
    render();
    return;
  }

  drawing = true;
  try {
    canvas.setPointerCapture(ev.pointerId);
  } catch {
    // ignore
  }
  const w = getStrokeWidth(canvas);
  if (tool.value === 'arrow') {
    currentShape = { type: 'arrow', color: color.value, width: w, from: pt, to: pt };
  } else if (tool.value === 'rect') {
    currentShape = { type: 'rect', color: color.value, width: w, from: pt, to: pt };
  } else {
    currentShape = { type: 'pen', color: color.value, width: w, points: [pt] };
  }
  render();
}

function onPointerMove(ev: PointerEvent): void {
  if (!drawing || !currentShape) return;
  const pt = getPoint(ev);
  if (currentShape.type === 'arrow' || currentShape.type === 'rect') {
    currentShape.to = pt;
  } else if (currentShape.type === 'pen') {
    currentShape.points.push(pt);
  }
  render();
}

function onPointerUp(ev: PointerEvent): void {
  if (!drawing || !currentShape) return;
  drawing = false;
  try {
    canvasEl.value?.releasePointerCapture(ev.pointerId);
  } catch {
    // ignore
  }
  shapes.value.push(currentShape);
  currentShape = null;
  render();
}

function undo(): void {
  shapes.value.pop();
  render();
}

function clearAll(): void {
  shapes.value = [];
  render();
}

function submit(): void {
  if (!canvasEl.value || !props.imageDataUrl || props.busy) return;
  const imageDataUrl = canvasEl.value.toDataURL('image/png');
  emit('submit', {
    title: props.initialTitle || '现场标注反馈',
    textNote: textNote.value.trim(),
    imageDataUrl,
    baseImageDataUrl: props.imageDataUrl.startsWith('data:image/') ? props.imageDataUrl : '',
    shapes: shapes.value,
  });
}
</script>

<template>
  <div v-if="imageDataUrl" class="m-ann-mask">
    <div class="m-ann-shell">
      <div class="m-ann-top">
        <strong>{{ initialTitle || '现场标注并回传指挥台' }}</strong>
        <button type="button" class="m-close" @click="emit('close')">取消</button>
      </div>

      <div class="m-tools">
        <button type="button" :class="{ on: tool === 'arrow' }" @click="tool = 'arrow'">↗ 箭头</button>
        <button type="button" :class="{ on: tool === 'rect' }" @click="tool = 'rect'">▭ 方框</button>
        <button type="button" :class="{ on: tool === 'pen' }" @click="tool = 'pen'">✎ 画笔</button>
        <button type="button" :class="{ on: tool === 'text' }" @click="tool = 'text'">T 文字</button>
        <button type="button" @click="undo">撤销</button>
        <button type="button" @click="clearAll">清空</button>
      </div>

      <div class="m-subtools">
        <div class="colors">
          <button
            v-for="c in ['#ef4444', '#f59e0b', '#22c55e', '#38bdf8']"
            :key="c"
            type="button"
            class="swatch"
            :class="{ on: color === c }"
            :style="{ background: c }"
            @click="color = c"
          ></button>
        </div>
        <input
          v-if="tool === 'text'"
          v-model="textDraft"
          class="m-text-input"
          placeholder="点击画面放置此文字"
        />
        <span v-else class="tip">手指在画面上拖动绘制</span>
      </div>

      <div class="m-canvas-wrap">
        <canvas
          ref="canvasEl"
          @pointerdown="onPointerDown"
          @pointermove="onPointerMove"
          @pointerup="onPointerUp"
          @pointercancel="onPointerUp"
        ></canvas>
      </div>

      <div class="m-ann-foot">
        <input v-model="textNote" placeholder="补充现场说明（可选）..." />
        <button type="button" class="m-send" :disabled="busy" @click="submit">
          {{ busy ? '发送中...' : '发给指挥台' }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.m-ann-mask {
  position: fixed;
  inset: 0;
  z-index: 75;
  background: #060a0f;
  display: flex;
  flex-direction: column;
}

.m-ann-shell {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  padding-top: env(safe-area-inset-top);
  padding-bottom: env(safe-area-inset-bottom);
}

.m-ann-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  background: #0f1722;
  border-bottom: 1px solid rgba(148, 163, 184, 0.2);
  font-size: 14px;
}

.m-close {
  border: 0;
  background: #1e2b3c;
  color: #f3f6fb;
  border-radius: 8px;
  padding: 6px 12px;
  font-size: 13px;
}

.m-tools {
  display: grid;
  grid-template-columns: repeat(6, 1fr);
  gap: 5px;
  padding: 8px 10px;
  background: #121c28;
}

.m-tools button {
  border: 1px solid rgba(148, 163, 184, 0.25);
  background: #0b111a;
  color: #e2e8f0;
  border-radius: 8px;
  padding: 7px 2px;
  font-size: 11px;
}

.m-tools button.on {
  border-color: #38bdf8;
  background: rgba(14, 165, 233, 0.25);
  color: #fff;
}

.m-subtools {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 12px;
  background: #0f1722;
  border-bottom: 1px solid rgba(148, 163, 184, 0.16);
}

.colors {
  display: flex;
  gap: 8px;
}

.swatch {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 2px solid transparent;
  padding: 0;
}

.swatch.on {
  border-color: #fff;
}

.m-text-input {
  flex: 1;
  background: #090f17;
  border: 1px solid #38bdf8;
  border-radius: 8px;
  padding: 5px 8px;
  color: #fff;
  font-size: 12px;
}

.tip {
  font-size: 11px;
  color: #93a6bc;
}

.m-canvas-wrap {
  flex: 1;
  min-height: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 8px;
  background: #05080d;
  overflow: hidden;
}

.m-canvas-wrap canvas {
  max-width: 100%;
  max-height: 100%;
  touch-action: none;
  border-radius: 6px;
}

.m-ann-foot {
  display: flex;
  gap: 8px;
  padding: 10px 12px;
  background: #0f1722;
  border-top: 1px solid rgba(148, 163, 184, 0.2);
}

.m-ann-foot input {
  flex: 1;
  min-width: 0;
  background: #090f17;
  border: 1px solid rgba(148, 163, 184, 0.28);
  border-radius: 10px;
  padding: 10px 12px;
  color: #fff;
  font-size: 14px;
}

.m-send {
  border: 0;
  background: #22c55e;
  color: #052e16;
  font-weight: 700;
  border-radius: 10px;
  padding: 0 14px;
  font-size: 13px;
  white-space: nowrap;
}

.m-send:disabled {
  opacity: 0.6;
}
</style>
