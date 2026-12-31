import * as ort from 'onnxruntime-web/wasm';
import type { AiDetectionBox, AiModelRecord, AiRuleRecord, RoiPolygon } from '../types';

// Configure single-threaded WASM SIMD served locally from /ort/ (no CDN, no COOP/COEP headers required)
ort.env.wasm.wasmPaths = '/ort/';
ort.env.wasm.numThreads = 1;
ort.env.wasm.simd = true;

interface CachedSession {
  key: string;
  session: ort.InferenceSession;
  inputName: string;
  outputName: string;
}

const sessionCache = new Map<string, CachedSession>();
const loadingMap = new Map<string, Promise<CachedSession>>();

// Reusable offscreen canvas for fast letterbox preprocessing
let prepCanvas: HTMLCanvasElement | null = null;

function getPrepCanvas(size: number): HTMLCanvasElement {
  if (!prepCanvas) {
    prepCanvas = document.createElement('canvas');
  }
  if (prepCanvas.width !== size || prepCanvas.height !== size) {
    prepCanvas.width = size;
    prepCanvas.height = size;
  }
  return prepCanvas;
}

export async function loadModelSession(model: AiModelRecord): Promise<CachedSession> {
  const key = `${model.id}:${model.sizeBytes}:${model.updatedAt}`;
  const existing = sessionCache.get(model.id);
  if (existing && existing.key === key) {
    return existing;
  }
  const inflight = loadingMap.get(key);
  if (inflight) return inflight;

  const promise = (async () => {
    const resp = await fetch(model.fileUrl, { credentials: 'same-origin' });
    if (!resp.ok) {
      throw new Error(`加载模型 ${model.name} 失败 (${resp.status})`);
    }
    const buf = await resp.arrayBuffer();
    const session = await ort.InferenceSession.create(buf, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
    const cached: CachedSession = {
      key,
      session,
      inputName: session.inputNames[0] || 'images',
      outputName: session.outputNames[0] || 'output0',
    };
    sessionCache.set(model.id, cached);
    loadingMap.delete(key);
    return cached;
  })();

  loadingMap.set(key, promise);
  try {
    return await promise;
  } catch (err) {
    loadingMap.delete(key);
    throw err;
  }
}

export function pointInPolygon(px: number, py: number, polygon: RoiPolygon): boolean {
  if (polygon.length < 3) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i]!.x;
    const yi = polygon[i]!.y;
    const xj = polygon[j]!.x;
    const yj = polygon[j]!.y;
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function boxHitsPolygons(box: AiDetectionBox, polygons: RoiPolygon[]): boolean {
  if (!polygons || polygons.length === 0) return true;
  const cx = (box.x1 + box.x2) / 2;
  const cy = (box.y1 + box.y2) / 2;
  const footY = box.y2;
  return polygons.some(
    (poly) => pointInPolygon(cx, footY, poly) || pointInPolygon(cx, cy, poly)
  );
}

function iou(a: AiDetectionBox, b: AiDetectionBox): number {
  const x1 = Math.max(a.x1, b.x1);
  const y1 = Math.max(a.y1, b.y1);
  const x2 = Math.min(a.x2, b.x2);
  const y2 = Math.min(a.y2, b.y2);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
  const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
  return inter / (areaA + areaB - inter + 1e-6);
}

function nmsPerClass(boxes: AiDetectionBox[], iouThresh: number, maxDet = 40): AiDetectionBox[] {
  const sorted = [...boxes].sort((a, b) => b.confidence - a.confidence);
  const kept: AiDetectionBox[] = [];
  for (const cand of sorted) {
    let suppress = false;
    for (const prev of kept) {
      if (prev.classId === cand.classId && iou(prev, cand) > iouThresh) {
        suppress = true;
        break;
      }
    }
    if (!suppress) {
      kept.push(cand);
      if (kept.length >= maxDet) break;
    }
  }
  return kept;
}

export interface LetterboxInfo {
  scale: number;
  padX: number;
  padY: number;
  inputSize: number;
  srcWidth: number;
  srcHeight: number;
}

function preprocessVideoFrame(video: HTMLVideoElement, inputSize: number): {
  tensor: ort.Tensor;
  lb: LetterboxInfo;
} {
  const srcWidth = video.videoWidth;
  const srcHeight = video.videoHeight;
  const scale = Math.min(inputSize / srcWidth, inputSize / srcHeight);
  const drawW = Math.round(srcWidth * scale);
  const drawH = Math.round(srcHeight * scale);
  const padX = Math.floor((inputSize - drawW) / 2);
  const padY = Math.floor((inputSize - drawH) / 2);

  const canvas = getPrepCanvas(inputSize);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#727272'; // YOLO standard gray 114
  ctx.fillRect(0, 0, inputSize, inputSize);
  ctx.drawImage(video, 0, 0, srcWidth, srcHeight, padX, padY, drawW, drawH);

  const { data } = ctx.getImageData(0, 0, inputSize, inputSize);
  const planeSize = inputSize * inputSize;
  const floatData = new Float32Array(3 * planeSize);
  for (let i = 0; i < planeSize; i++) {
    const p = i * 4;
    floatData[i] = data[p]! / 255;
    floatData[planeSize + i] = data[p + 1]! / 255;
    floatData[2 * planeSize + i] = data[p + 2]! / 255;
  }

  return {
    tensor: new ort.Tensor('float32', floatData, [1, 3, inputSize, inputSize]),
    lb: { scale, padX, padY, inputSize, srcWidth, srcHeight },
  };
}

function decodeYoloOutput(
  output: ort.Tensor,
  model: AiModelRecord,
  lb: LetterboxInfo,
  confThresh: number,
  iouThresh: number,
  targetClasses: string[]
): AiDetectionBox[] {
  const dims = output.dims;
  const data = output.data as Float32Array;
  const numLabels = Math.max(1, model.labels.length);
  const allowSet = targetClasses.length > 0 ? new Set(targetClasses.map((s) => s.toLowerCase())) : null;

  const boxes: AiDetectionBox[] = [];

  if (dims.length !== 3) return [];
  const d1 = dims[1]!;
  const d2 = dims[2]!;

  // Case A: YOLOv8 / YOLO11 layout [1, 4 + numClasses, numAnchors] (e.g. [1, 84, 8400] or [1, 7, 8400])
  const isV8Layout = model.modelType === 'yolov8' || model.modelType === 'yolov11' || (d1 < d2 && d1 >= 5);

  const pushBox = (cx: number, cy: number, w: number, h: number, clsId: number, conf: number) => {
    const label = model.labels[clsId] || `cls_${clsId}`;
    if (allowSet && !allowSet.has(label.toLowerCase())) return;
    const x1 = Math.max(0, Math.min(1, (cx - w / 2 - lb.padX) / lb.scale / lb.srcWidth));
    const y1 = Math.max(0, Math.min(1, (cy - h / 2 - lb.padY) / lb.scale / lb.srcHeight));
    const x2 = Math.max(0, Math.min(1, (cx + w / 2 - lb.padX) / lb.scale / lb.srcWidth));
    const y2 = Math.max(0, Math.min(1, (cy + h / 2 - lb.padY) / lb.scale / lb.srcHeight));
    if (x2 - x1 < 0.005 || y2 - y1 < 0.005) return;
    boxes.push({ x1, y1, x2, y2, label, classId: clsId, confidence: conf });
  };

  if (isV8Layout) {
    const numAnchors = d2;
    const clsCount = Math.min(numLabels, Math.max(1, d1 - 4));
    for (let i = 0; i < numAnchors; i++) {
      let bestScore = 0;
      let bestCls = 0;
      for (let c = 0; c < clsCount; c++) {
        const score = data[(4 + c) * numAnchors + i]!;
        if (score > bestScore) {
          bestScore = score;
          bestCls = c;
        }
      }
      if (bestScore < confThresh) continue;
      const cx = data[i]!;
      const cy = data[numAnchors + i]!;
      const w = data[2 * numAnchors + i]!;
      const h = data[3 * numAnchors + i]!;
      pushBox(cx, cy, w, h, bestCls, bestScore);
    }
  } else {
    // Case B: YOLOv5 / YOLOX layout [1, numAnchors, 5 + numClasses]
    const numAnchors = d1;
    const stride = d2;
    const clsCount = Math.min(numLabels, Math.max(1, stride - 5));
    for (let i = 0; i < numAnchors; i++) {
      const base = i * stride;
      const obj = data[base + 4]!;
      if (obj < confThresh) continue;
      let bestClsScore = 0;
      let bestCls = 0;
      for (let c = 0; c < clsCount; c++) {
        const s = data[base + 5 + c]!;
        if (s > bestClsScore) {
          bestClsScore = s;
          bestCls = c;
        }
      }
      const conf = obj * bestClsScore;
      if (conf < confThresh) continue;
      pushBox(data[base]!, data[base + 1]!, data[base + 2]!, data[base + 3]!, bestCls, conf);
    }
  }

  return nmsPerClass(boxes, iouThresh);
}

export async function runRuleInference(
  video: HTMLVideoElement,
  model: AiModelRecord,
  rule: AiRuleRecord
): Promise<{ detections: AiDetectionBox[]; latencyMs: number }> {
  if (!video.videoWidth || !video.videoHeight) {
    return { detections: [], latencyMs: 0 };
  }
  const t0 = performance.now();
  const cached = await loadModelSession(model);
  const { tensor, lb } = preprocessVideoFrame(video, model.inputSize || 640);
  const outputs = await cached.session.run({ [cached.inputName]: tensor });
  const outTensor = outputs[cached.outputName] ?? outputs[Object.keys(outputs)[0]!];
  if (!outTensor) {
    (tensor as { dispose?: () => void }).dispose?.();
    return { detections: [], latencyMs: Math.round(performance.now() - t0) };
  }
  const raw = decodeYoloOutput(
    outTensor,
    model,
    lb,
    rule.confThreshold,
    rule.iouThreshold,
    rule.targetClasses
  );
  (tensor as { dispose?: () => void }).dispose?.();
  (outTensor as { dispose?: () => void }).dispose?.();
  const enriched = raw.map((box) => ({
    ...box,
    inRoi: boxHitsPolygons(box, rule.roiPolygons),
    ruleId: rule.id,
    ruleName: rule.name,
    modelName: model.name,
  }));
  return { detections: enriched, latencyMs: Math.round(performance.now() - t0) };
}

/**
 * Compute rendered rectangle of an object-fit: contain <video> element inside its box.
 */
export function getContainedVideoRect(video: HTMLVideoElement): { x: number; y: number; w: number; h: number } {
  const cw = video.clientWidth || 1;
  const ch = video.clientHeight || 1;
  const vw = video.videoWidth || cw;
  const vh = video.videoHeight || ch;
  const scale = Math.min(cw / vw, ch / vh);
  const w = vw * scale;
  const h = vh * scale;
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h };
}

export function drawOverlay(
  canvas: HTMLCanvasElement,
  video: HTMLVideoElement,
  detections: AiDetectionBox[],
  polygons: Array<{ points: RoiPolygon; label?: string }>
): void {
  const cw = video.clientWidth || 1;
  const ch = video.clientHeight || 1;
  if (canvas.width !== cw || canvas.height !== ch) {
    canvas.width = cw;
    canvas.height = ch;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, cw, ch);

  const rect = getContainedVideoRect(video);

  // Draw ROI polygons
  for (const polyObj of polygons) {
    const pts = polyObj.points;
    if (pts.length < 3) continue;
    ctx.save();
    ctx.beginPath();
    pts.forEach((p, idx) => {
      const px = rect.x + p.x * rect.w;
      const py = rect.y + p.y * rect.h;
      if (idx === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.closePath();
    ctx.fillStyle = 'rgba(245, 158, 11, 0.14)';
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.9)';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.fill();
    ctx.stroke();
    if (polyObj.label) {
      const lx = rect.x + pts[0]!.x * rect.w + 4;
      const ly = rect.y + pts[0]!.y * rect.h - 6;
      ctx.setLineDash([]);
      ctx.font = 'bold 11px sans-serif';
      ctx.fillStyle = '#fde68a';
      ctx.fillText(polyObj.label, lx, Math.max(14, ly));
    }
    ctx.restore();
  }

  // Draw detection boxes
  for (const d of detections) {
    const x = rect.x + d.x1 * rect.w;
    const y = rect.y + d.y1 * rect.h;
    const w = (d.x2 - d.x1) * rect.w;
    const h = (d.y2 - d.y1) * rect.h;
    const alert = Boolean(d.inRoi);
    const color = alert ? '#ef4444' : '#38bdf8';

    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = alert ? 2.5 : 1.5;
    ctx.strokeRect(x, y, w, h);

    const text = `${d.label} ${Math.round(d.confidence * 100)}%${alert ? ' · 告警' : ''}`;
    ctx.font = 'bold 12px sans-serif';
    const tw = ctx.measureText(text).width + 10;
    const ly = Math.max(18, y);
    ctx.fillStyle = color;
    ctx.fillRect(x, ly - 18, tw, 18);
    ctx.fillStyle = '#fff';
    ctx.fillText(text, x + 5, ly - 5);
    ctx.restore();
  }
}

export function captureAlertSnapshot(
  video: HTMLVideoElement,
  det: AiDetectionBox,
  polygons: RoiPolygon[]
): string {
  const maxW = 960;
  const vw = video.videoWidth || 640;
  const vh = video.videoHeight || 360;
  const scale = vw > maxW ? maxW / vw : 1;
  const cw = Math.round(vw * scale);
  const ch = Math.round(vh * scale);

  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(video, 0, 0, cw, ch);

  for (const poly of polygons) {
    if (poly.length < 3) continue;
    ctx.beginPath();
    poly.forEach((p, idx) => {
      if (idx === 0) ctx.moveTo(p.x * cw, p.y * ch);
      else ctx.lineTo(p.x * cw, p.y * ch);
    });
    ctx.closePath();
    ctx.fillStyle = 'rgba(245, 158, 11, 0.16)';
    ctx.strokeStyle = '#fbbf24';
    ctx.lineWidth = 2;
    ctx.fill();
    ctx.stroke();
  }

  const x = det.x1 * cw;
  const y = det.y1 * ch;
  const w = (det.x2 - det.x1) * cw;
  const h = (det.y2 - det.y1) * ch;
  ctx.strokeStyle = '#ef4444';
  ctx.lineWidth = 3;
  ctx.strokeRect(x, y, w, h);

  const title = `${det.ruleName || 'AI 告警'} · ${det.label} ${Math.round(det.confidence * 100)}%`;
  ctx.font = 'bold 14px sans-serif';
  const tw = ctx.measureText(title).width + 14;
  const ty = Math.max(22, y);
  ctx.fillStyle = '#ef4444';
  ctx.fillRect(x, ty - 22, tw, 22);
  ctx.fillStyle = '#fff';
  ctx.fillText(title, x + 7, ty - 6);

  return canvas.toDataURL('image/jpeg', 0.82);
}
