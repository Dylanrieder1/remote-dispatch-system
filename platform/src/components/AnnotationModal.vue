<script setup lang="ts">
import { nextTick, onMounted, ref, watch } from 'vue';

type Tool = 'arrow' | 'text' | 'pen' | 'rect';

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
  streamKey: string | null;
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
      streamKey: string | null;
    }
  ): void;
}>();

const canvasEl = ref<HTMLCanvasElement | null>(null);
const tool = ref<Tool>('arrow');
const color = ref('#ef4444');
const strokeWidth = ref(5);
const textDraft = ref('注意此处');
const title = ref('现场标注指引');
const textNote = ref('');
const shapes = ref<Shape[]>([]);
const sending = ref(false);

let baseImg: HTMLImageElement | null = null;
let drawing = false;
let currentShape: Shape | null = null;

function drawArrow(ctx: CanvasRenderingContext2D, from: Point, to: Point, c: string, w: number): void {
  const headLen = Math.max(16, w * 4);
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
      ctx.font = `700 ${s.size}px "Microsoft YaHei", "PingFang SC", sans-serif`;
      ctx.lineWidth = Math.max(4, s.size / 6);
      ctx.strokeStyle = 'rgba(0,0,0,0.8)';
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
  const img = new Image();
  img.onload = async () => {
    baseImg = img;
    await nextTick();
    if (!canvasEl.value) return;
    canvasEl.value.width = img.naturalWidth || 1280;
    canvasEl.value.height = img.naturalHeight || 720;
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

function getCanvasPoint(ev: PointerEvent): Point {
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
  const pt = getCanvasPoint(ev);

  if (tool.value === 'text') {
    const label = textDraft.value.trim();
    if (!label) return;
    const size = Math.max(24, Math.round(canvas.width / 32));
    shapes.value.push({ type: 'text', color: color.value, size, at: pt, text: label });
    render();
    return;
  }

  drawing = true;
  canvas.setPointerCapture(ev.pointerId);
  if (tool.value === 'arrow') {
    currentShape = { type: 'arrow', color: color.value, width: strokeWidth.value, from: pt, to: pt };
  } else if (tool.value === 'rect') {
    currentShape = { type: 'rect', color: color.value, width: strokeWidth.value, from: pt, to: pt };
  } else if (tool.value === 'pen') {
    currentShape = { type: 'pen', color: color.value, width: strokeWidth.value, points: [pt] };
  }
  render();
}

function onPointerMove(ev: PointerEvent): void {
  if (!drawing || !currentShape) return;
  const pt = getCanvasPoint(ev);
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

function handleSubmit(): void {
  if (!canvasEl.value || !props.imageDataUrl || sending.value) return;
  sending.value = true;
  const annotatedUrl = canvasEl.value.toDataURL('image/png');
  emit('submit', {
    title: title.value.trim() || '现场标注指引',
    textNote: textNote.value.trim(),
    imageDataUrl: annotatedUrl,
    baseImageDataUrl: props.imageDataUrl.startsWith('data:image/') ? props.imageDataUrl : '',
    shapes: shapes.value,
    streamKey: props.streamKey,
  });
  sending.value = false;
}
</script>

<template>
  <div v-if="imageDataUrl" class="modal-mask" @click.self="emit('close')">
    <div class="modal-card">
      <div class="modal-head">
        <strong>截图标注并实时推送至手机端</strong>
        <button type="button" class="close-btn" @click="emit('close')">关闭</button>
      </div>

      <div class="tool-bar">
        <div class="grp">
          <button type="button" :class="{ on: tool === 'arrow' }" @click="tool = 'arrow'">↗ 箭头</button>
          <button type="button" :class="{ on: tool === 'text' }" @click="tool = 'text'">T 文字</button>
          <button type="button" :class="{ on: tool === 'rect' }" @click="tool = 'rect'">▭ 方框</button>
          <button type="button" :class="{ on: tool === 'pen' }" @click="tool = 'pen'">✎ 画笔</button>
        </div>

        <div class="grp colors">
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
          class="text-input"
          placeholder="点击画面放置文字..."
        />

        <div class="grp">
          <button type="button" @click="undo">撤销</button>
          <button type="button" @click="clearAll">清空</button>
        </div>
      </div>

      <div class="canvas-stage">
        <canvas
          ref="canvasEl"
          @pointerdown="onPointerDown"
          @pointermove="onPointerMove"
          @pointerup="onPointerUp"
        ></canvas>
      </div>

      <div class="modal-foot">
        <input v-model="title" class="meta-input title" placeholder="标注标题" />
        <input v-model="textNote" class="meta-input note" placeholder="补充说明（会随标注显示在手机端）" />
        <button type="button" class="send-btn" :disabled="sending" @click="handleSubmit">
          推送到手机端
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.modal-mask {
  position: fixed;
  inset: 0;
  z-index: 80;
  background: rgba(4, 7, 12, 0.85);
  backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.modal-card {
  width: min(1040px, 96vw);
  max-height: 92vh;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: 16px;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
}

.close-btn {
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
  border-radius: 8px;
  padding: 5px 12px;
  cursor: pointer;
}

.tool-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 16px;
  background: var(--surface-2);
  border-bottom: 1px solid var(--border);
  flex-wrap: wrap;
}

.grp {
  display: flex;
  gap: 6px;
}

.tool-bar button {
  border: 1px solid var(--border);
  background: var(--bg);
  color: var(--text);
  border-radius: 7px;
  padding: 5px 10px;
  font-size: 12px;
  cursor: pointer;
}

.tool-bar button.on {
  border-color: var(--accent);
  background: rgba(14, 165, 233, 0.2);
}

.swatch {
  width: 24px;
  height: 24px;
  padding: 0 !important;
  border-radius: 50% !important;
}

.swatch.on {
  outline: 2px solid #fff;
  outline-offset: 2px;
}

.text-input {
  background: var(--bg);
  border: 1px solid var(--accent);
  border-radius: 7px;
  padding: 5px 9px;
  color: var(--text);
  font-size: 12px;
  min-width: 170px;
}

.canvas-stage {
  flex: 1;
  min-height: 260px;
  background: #05080d;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 12px;
  overflow: auto;
}

.canvas-stage canvas {
  max-width: 100%;
  max-height: 60vh;
  cursor: crosshair;
  touch-action: none;
  border-radius: 6px;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
}

.modal-foot {
  display: flex;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--border);
  flex-wrap: wrap;
}

.meta-input {
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
  color: var(--text);
  font-size: 13px;
}

.meta-input.title {
  width: 180px;
}

.meta-input.note {
  flex: 1;
  min-width: 220px;
}

.send-btn {
  border: 0;
  background: var(--warn);
  color: #0b1017;
  font-weight: 700;
  border-radius: 8px;
  padding: 0 18px;
  cursor: pointer;
}
</style>
