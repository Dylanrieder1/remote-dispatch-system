import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { db } from '../db.js';
import { makeId } from './token.js';
import { buildFileUrl, logEvent } from './session.js';
import type {
  AiAlertRecord,
  AiAlertSource,
  AiAlertStatus,
  AiDetectionBox,
  AiModelRecord,
  AiModelType,
  AiRuleRecord,
  RoiPolygon,
} from '../types.js';

export const COCO_80_LABELS: string[] = [
  'person', 'bicycle', 'car', 'motorcycle', 'airplane', 'bus', 'train', 'truck', 'boat', 'traffic light',
  'fire hydrant', 'stop sign', 'parking meter', 'bench', 'bird', 'cat', 'dog', 'horse', 'sheep', 'cow',
  'elephant', 'bear', 'zebra', 'giraffe', 'backpack', 'umbrella', 'handbag', 'tie', 'suitcase', 'frisbee',
  'skis', 'snowboard', 'sports ball', 'kite', 'baseball bat', 'baseball glove', 'skateboard', 'surfboard',
  'tennis racket', 'bottle', 'wine glass', 'cup', 'fork', 'knife', 'spoon', 'bowl', 'banana', 'apple',
  'sandwich', 'orange', 'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'chair', 'couch',
  'potted plant', 'bed', 'dining table', 'toilet', 'tv', 'laptop', 'mouse', 'remote', 'keyboard', 'cell phone',
  'microwave', 'oven', 'toaster', 'sink', 'refrigerator', 'book', 'clock', 'vase', 'scissors', 'teddy bear',
  'hair drier', 'toothbrush',
];

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function resolveModelFilePath(fileName: string): string | null {
  const safeBase = path.basename(fileName || '');
  if (!safeBase || !/\.onnx$/i.test(safeBase)) return null;
  const abs = path.resolve(config.modelsDir, safeBase);
  if (!abs.startsWith(config.modelsDir + path.sep)) return null;
  return abs;
}

export function safeDeleteAlertFile(relPath: string | null | undefined): void {
  if (!relPath) return;
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized.startsWith('alerts/')) return;
  const abs = path.resolve(config.alertsDir, normalized.slice('alerts/'.length));
  if (!abs.startsWith(config.alertsDir + path.sep)) return;
  try {
    if (fs.existsSync(abs)) fs.unlinkSync(abs);
  } catch {
    // ignore unlink error
  }
}

function mapModel(row: Record<string, unknown>): AiModelRecord {
  const rel = String(row.file_path || '');
  const fileName = path.basename(rel);
  const abs = resolveModelFilePath(fileName);
  const fileExists = Boolean(abs && fs.existsSync(abs));
  return {
    id: String(row.id),
    name: String(row.name),
    slug: String(row.slug),
    description: String(row.description || ''),
    modelType: (String(row.model_type || 'yolov11') as AiModelType),
    fileUrl: `/api/ai/models/${encodeURIComponent(String(row.id))}/file`,
    fileName,
    sizeBytes: Number(row.size_bytes || 0),
    inputSize: Number(row.input_size || 640),
    labels: safeParseJson<string[]>(row.labels_json, []),
    defaultConf: Number(row.default_conf ?? 0.35),
    defaultIou: Number(row.default_iou ?? 0.45),
    isBuiltin: Number(row.is_builtin) === 1,
    enabled: Number(row.enabled) === 1,
    fileExists,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapRule(row: Record<string, unknown>): AiRuleRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    sessionId: row.session_id ? String(row.session_id) : null,
    streamKey: row.stream_key ? String(row.stream_key) : null,
    modelId: String(row.model_id),
    modelName: row.model_name ? String(row.model_name) : undefined,
    targetClasses: safeParseJson<string[]>(row.target_classes_json, []),
    roiPolygons: safeParseJson<RoiPolygon[]>(row.roi_polygons_json, []),
    confThreshold: Number(row.conf_threshold ?? 0.35),
    iouThreshold: Number(row.iou_threshold ?? 0.45),
    sampleIntervalMs: Number(row.sample_interval_ms ?? 1200),
    cooldownSec: Number(row.cooldown_sec ?? 15),
    notifyMobile: Number(row.notify_mobile) === 1,
    enabled: Number(row.enabled) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapAlert(row: Record<string, unknown>): AiAlertRecord {
  const snap = row.snapshot_path ? String(row.snapshot_path) : '';
  return {
    id: String(row.id),
    sessionId: row.session_id ? String(row.session_id) : null,
    streamKey: row.stream_key ? String(row.stream_key) : null,
    ruleId: row.rule_id ? String(row.rule_id) : null,
    ruleName: String(row.rule_name || ''),
    modelId: row.model_id ? String(row.model_id) : null,
    modelName: String(row.model_name || ''),
    label: String(row.label),
    confidence: Number(row.confidence || 0),
    box: safeParseJson<AiDetectionBox | null>(row.box_json, null),
    snapshotUrl: snap ? buildFileUrl(snap) : null,
    source: (String(row.source || 'browser') as AiAlertSource),
    status: (String(row.status || 'new') as AiAlertStatus),
    createdAt: Number(row.created_at),
  };
}

interface BuiltinModelSeed {
  id: string;
  slug: string;
  name: string;
  description: string;
  modelType: AiModelType;
  fileName: string;
  inputSize: number;
  labels: string[];
  defaultConf: number;
  defaultIou: number;
  defaultRule: {
    id: string;
    name: string;
    targetClasses: string[];
    confThreshold: number;
    sampleIntervalMs: number;
    cooldownSec: number;
  };
}

const BUILTIN_SEEDS: BuiltinModelSeed[] = [
  {
    id: 'mdl_builtin_intrusion',
    slug: 'builtin-region-intrusion-yolo11n',
    name: '区域入侵检测 (YOLO11n)',
    description: '内置轻量化 COCO 通用目标检测模型（10.7MB），配合自由绘制的 ROI 警戒多边形即可实现人员/车辆/物品入侵告警。',
    modelType: 'yolov11',
    fileName: 'yolo11n.onnx',
    inputSize: 640,
    labels: COCO_80_LABELS,
    defaultConf: 0.4,
    defaultIou: 0.45,
    defaultRule: {
      id: 'rule_builtin_intrusion',
      name: '默认人员区域入侵监测',
      targetClasses: ['person'],
      confThreshold: 0.42,
      sampleIntervalMs: 1000,
      cooldownSec: 15,
    },
  },
  {
    id: 'mdl_builtin_cigarette',
    slug: 'builtin-cigarette-yolov8n',
    name: '烟头/吸烟检测 (YOLOv8n)',
    description: '内置轻量化香烟/烟雾检测模型（12.2MB，类别：cigarette / person / smoke）。若需远距离地面微小烟头检测，可在下方训练并上传自定义 best.onnx 替换。',
    modelType: 'yolov8',
    fileName: 'cigarette_yolov8n.onnx',
    inputSize: 640,
    labels: ['cigarette', 'person', 'smoke'],
    defaultConf: 0.32,
    defaultIou: 0.45,
    defaultRule: {
      id: 'rule_builtin_cigarette',
      name: '默认烟头/吸烟监测',
      targetClasses: ['cigarette', 'smoke'],
      confThreshold: 0.35,
      sampleIntervalMs: 1200,
      cooldownSec: 20,
    },
  },
];

export function seedBuiltinModels(): void {
  const now = Date.now();
  for (const seed of BUILTIN_SEEDS) {
    const destPath = path.join(config.modelsDir, seed.fileName);
    const seedPath = path.join(config.seedModelsDir, seed.fileName);
    if (!fs.existsSync(destPath) && fs.existsSync(seedPath)) {
      try {
        fs.copyFileSync(seedPath, destPath);
      } catch (err) {
        console.warn(`[ai] failed to copy seed model ${seed.fileName}:`, err);
      }
    }
    const sizeBytes = fs.existsSync(destPath) ? fs.statSync(destPath).size : 0;
    const exists = db.prepare('SELECT id, size_bytes FROM ai_models WHERE id = ? OR slug = ?').get(seed.id, seed.slug) as
      | { id: string; size_bytes: number }
      | undefined;

    if (!exists) {
      db.prepare(`
        INSERT INTO ai_models (
          id, name, slug, description, model_type, file_path, size_bytes, input_size,
          labels_json, default_conf, default_iou, is_builtin, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
      `).run(
        seed.id,
        seed.name,
        seed.slug,
        seed.description,
        seed.modelType,
        `models/${seed.fileName}`,
        sizeBytes,
        seed.inputSize,
        JSON.stringify(seed.labels),
        seed.defaultConf,
        seed.defaultIou,
        now,
        now
      );
    } else if (sizeBytes > 0 && exists.size_bytes !== sizeBytes) {
      db.prepare('UPDATE ai_models SET size_bytes = ?, updated_at = ? WHERE id = ?').run(sizeBytes, now, exists.id);
    }

    const ruleExists = db.prepare('SELECT id FROM ai_rules WHERE id = ?').get(seed.defaultRule.id);
    if (!ruleExists) {
      db.prepare(`
        INSERT INTO ai_rules (
          id, name, session_id, stream_key, model_id, target_classes_json, roi_polygons_json,
          conf_threshold, iou_threshold, sample_interval_ms, cooldown_sec, notify_mobile, enabled, created_at, updated_at
        ) VALUES (?, ?, NULL, NULL, ?, ?, '[]', ?, ?, ?, ?, 0, 0, ?, ?)
      `).run(
        seed.defaultRule.id,
        seed.defaultRule.name,
        seed.id,
        JSON.stringify(seed.defaultRule.targetClasses),
        seed.defaultRule.confThreshold,
        seed.defaultIou,
        seed.defaultRule.sampleIntervalMs,
        seed.defaultRule.cooldownSec,
        now,
        now
      );
    }
  }
}

export function listAiModels(): AiModelRecord[] {
  const rows = db
    .prepare('SELECT * FROM ai_models ORDER BY is_builtin DESC, created_at DESC')
    .all() as Record<string, unknown>[];
  return rows.map(mapModel);
}

export function getAiModel(id: string): AiModelRecord | null {
  const row = db.prepare('SELECT * FROM ai_models WHERE id = ? LIMIT 1').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapModel(row) : null;
}

export function createAiModel(params: {
  name: string;
  description?: string;
  modelType?: AiModelType;
  fileName: string;
  sizeBytes: number;
  inputSize?: number;
  labels: string[];
  defaultConf?: number;
  defaultIou?: number;
}): AiModelRecord {
  const id = makeId('mdl', 5);
  const slug = `${id}-${params.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24) || 'custom'}`;
  const now = Date.now();
  const modelType: AiModelType = ['yolov8', 'yolov11', 'yolov5', 'custom'].includes(params.modelType || '')
    ? (params.modelType as AiModelType)
    : 'yolov8';
  const inputSize = Math.min(1280, Math.max(160, Number(params.inputSize || 640)));
  const defaultConf = Math.min(0.95, Math.max(0.05, Number(params.defaultConf ?? 0.35)));
  const defaultIou = Math.min(0.95, Math.max(0.1, Number(params.defaultIou ?? 0.45)));
  const cleanLabels = params.labels.map((s) => s.trim()).filter(Boolean);
  const safeFile = path.basename(params.fileName);

  db.prepare(`
    INSERT INTO ai_models (
      id, name, slug, description, model_type, file_path, size_bytes, input_size,
      labels_json, default_conf, default_iou, is_builtin, enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)
  `).run(
    id,
    params.name.trim().slice(0, 64),
    slug,
    (params.description || '').trim().slice(0, 300),
    modelType,
    `models/${safeFile}`,
    params.sizeBytes,
    inputSize,
    JSON.stringify(cleanLabels.length ? cleanLabels : ['object']),
    defaultConf,
    defaultIou,
    now,
    now
  );

  logEvent({
    eventType: 'ai_model_added',
    actor: 'platform',
    payload: { id, name: params.name, modelType, inputSize, labelsCount: cleanLabels.length },
  });

  return getAiModel(id)!;
}

export function updateAiModel(
  id: string,
  patch: {
    name?: string;
    description?: string;
    modelType?: AiModelType;
    inputSize?: number;
    labels?: string[];
    defaultConf?: number;
    defaultIou?: number;
    enabled?: boolean;
  }
): AiModelRecord | null {
  const existing = getAiModel(id);
  if (!existing) return null;
  const now = Date.now();
  const nextName = patch.name !== undefined ? patch.name.trim().slice(0, 64) || existing.name : existing.name;
  const nextDesc = patch.description !== undefined ? patch.description.trim().slice(0, 300) : existing.description;
  const nextType: AiModelType =
    patch.modelType && ['yolov8', 'yolov11', 'yolov5', 'custom'].includes(patch.modelType)
      ? patch.modelType
      : existing.modelType;
  const nextInput =
    patch.inputSize !== undefined ? Math.min(1280, Math.max(160, Number(patch.inputSize))) : existing.inputSize;
  const nextLabels =
    patch.labels !== undefined
      ? patch.labels.map((s) => s.trim()).filter(Boolean)
      : existing.labels;
  const nextConf =
    patch.defaultConf !== undefined ? Math.min(0.95, Math.max(0.05, Number(patch.defaultConf))) : existing.defaultConf;
  const nextIou =
    patch.defaultIou !== undefined ? Math.min(0.95, Math.max(0.1, Number(patch.defaultIou))) : existing.defaultIou;
  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0;

  db.prepare(`
    UPDATE ai_models
    SET name = ?, description = ?, model_type = ?, input_size = ?, labels_json = ?,
        default_conf = ?, default_iou = ?, enabled = ?, updated_at = ?
    WHERE id = ?
  `).run(nextName, nextDesc, nextType, nextInput, JSON.stringify(nextLabels), nextConf, nextIou, nextEnabled, now, id);

  return getAiModel(id);
}

export function deleteAiModel(id: string): AiModelRecord | null {
  const existing = getAiModel(id);
  if (!existing) return null;
  if (!existing.isBuiltin) {
    const abs = resolveModelFilePath(existing.fileName);
    if (abs && fs.existsSync(abs)) {
      try {
        fs.unlinkSync(abs);
      } catch {
        // ignore unlink error
      }
    }
  }
  db.prepare('DELETE FROM ai_models WHERE id = ?').run(id);
  logEvent({
    eventType: 'ai_model_deleted',
    actor: 'platform',
    payload: { id, name: existing.name },
  });
  return existing;
}

export function listAiRules(sessionId?: string | null): AiRuleRecord[] {
  const rows = sessionId
    ? (db
        .prepare(`
          SELECT r.*, m.name AS model_name
          FROM ai_rules r
          LEFT JOIN ai_models m ON m.id = r.model_id
          WHERE r.session_id IS NULL OR r.session_id = ?
          ORDER BY r.enabled DESC, r.created_at DESC
        `)
        .all(sessionId) as Record<string, unknown>[])
    : (db
        .prepare(`
          SELECT r.*, m.name AS model_name
          FROM ai_rules r
          LEFT JOIN ai_models m ON m.id = r.model_id
          ORDER BY r.enabled DESC, r.created_at DESC
        `)
        .all() as Record<string, unknown>[]);
  return rows.map(mapRule);
}

export function getAiRule(id: string): AiRuleRecord | null {
  const row = db
    .prepare(`
      SELECT r.*, m.name AS model_name
      FROM ai_rules r
      LEFT JOIN ai_models m ON m.id = r.model_id
      WHERE r.id = ?
      LIMIT 1
    `)
    .get(id) as Record<string, unknown> | undefined;
  return row ? mapRule(row) : null;
}

function sanitizePolygons(raw: unknown): RoiPolygon[] {
  if (!Array.isArray(raw)) return [];
  const out: RoiPolygon[] = [];
  for (const poly of raw.slice(0, 8)) {
    if (!Array.isArray(poly)) continue;
    const pts = poly
      .slice(0, 32)
      .filter((p) => p && typeof p.x === 'number' && typeof p.y === 'number')
      .map((p) => ({
        x: Math.min(1, Math.max(0, Number(p.x.toFixed(4)))),
        y: Math.min(1, Math.max(0, Number(p.y.toFixed(4)))),
      }));
    if (pts.length >= 3) out.push(pts);
  }
  return out;
}

export function createAiRule(params: {
  name: string;
  sessionId?: string | null;
  streamKey?: string | null;
  modelId: string;
  targetClasses?: string[];
  roiPolygons?: RoiPolygon[];
  confThreshold?: number;
  iouThreshold?: number;
  sampleIntervalMs?: number;
  cooldownSec?: number;
  notifyMobile?: boolean;
  enabled?: boolean;
}): AiRuleRecord {
  const model = getAiModel(params.modelId);
  if (!model) {
    throw new Error('MODEL_NOT_FOUND');
  }
  const id = makeId('rule', 5);
  const now = Date.now();
  const targetClasses = Array.isArray(params.targetClasses)
    ? params.targetClasses.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const polygons = sanitizePolygons(params.roiPolygons);
  const conf = Math.min(0.95, Math.max(0.05, Number(params.confThreshold ?? model.defaultConf)));
  const iou = Math.min(0.95, Math.max(0.1, Number(params.iouThreshold ?? model.defaultIou)));
  const interval = Math.min(30000, Math.max(250, Math.round(Number(params.sampleIntervalMs ?? 1200))));
  const cooldown = Math.min(600, Math.max(1, Math.round(Number(params.cooldownSec ?? 15))));

  db.prepare(`
    INSERT INTO ai_rules (
      id, name, session_id, stream_key, model_id, target_classes_json, roi_polygons_json,
      conf_threshold, iou_threshold, sample_interval_ms, cooldown_sec, notify_mobile, enabled, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    params.name.trim().slice(0, 64),
    params.sessionId || null,
    params.streamKey || null,
    model.id,
    JSON.stringify(targetClasses),
    JSON.stringify(polygons),
    conf,
    iou,
    interval,
    cooldown,
    params.notifyMobile ? 1 : 0,
    params.enabled ? 1 : 0,
    now,
    now
  );

  return getAiRule(id)!;
}

export function updateAiRule(
  id: string,
  patch: {
    name?: string;
    sessionId?: string | null;
    streamKey?: string | null;
    modelId?: string;
    targetClasses?: string[];
    roiPolygons?: RoiPolygon[];
    confThreshold?: number;
    iouThreshold?: number;
    sampleIntervalMs?: number;
    cooldownSec?: number;
    notifyMobile?: boolean;
    enabled?: boolean;
  }
): AiRuleRecord | null {
  const existing = getAiRule(id);
  if (!existing) return null;
  if (patch.modelId !== undefined && !getAiModel(patch.modelId)) {
    throw new Error('MODEL_NOT_FOUND');
  }
  const now = Date.now();
  const nextName = patch.name !== undefined ? patch.name.trim().slice(0, 64) || existing.name : existing.name;
  const nextSession = patch.sessionId !== undefined ? patch.sessionId || null : existing.sessionId;
  const nextStream = patch.streamKey !== undefined ? patch.streamKey || null : existing.streamKey;
  const nextModel = patch.modelId !== undefined ? patch.modelId : existing.modelId;
  const nextClasses =
    patch.targetClasses !== undefined
      ? patch.targetClasses.map((s) => String(s).trim()).filter(Boolean)
      : existing.targetClasses;
  const nextPolygons = patch.roiPolygons !== undefined ? sanitizePolygons(patch.roiPolygons) : existing.roiPolygons;
  const nextConf =
    patch.confThreshold !== undefined ? Math.min(0.95, Math.max(0.05, Number(patch.confThreshold))) : existing.confThreshold;
  const nextIou =
    patch.iouThreshold !== undefined ? Math.min(0.95, Math.max(0.1, Number(patch.iouThreshold))) : existing.iouThreshold;
  const nextInterval =
    patch.sampleIntervalMs !== undefined
      ? Math.min(30000, Math.max(250, Math.round(Number(patch.sampleIntervalMs))))
      : existing.sampleIntervalMs;
  const nextCooldown =
    patch.cooldownSec !== undefined
      ? Math.min(600, Math.max(1, Math.round(Number(patch.cooldownSec))))
      : existing.cooldownSec;
  const nextNotify = patch.notifyMobile !== undefined ? (patch.notifyMobile ? 1 : 0) : existing.notifyMobile ? 1 : 0;
  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0;

  db.prepare(`
    UPDATE ai_rules
    SET name = ?, session_id = ?, stream_key = ?, model_id = ?, target_classes_json = ?, roi_polygons_json = ?,
        conf_threshold = ?, iou_threshold = ?, sample_interval_ms = ?, cooldown_sec = ?, notify_mobile = ?, enabled = ?, updated_at = ?
    WHERE id = ?
  `).run(
    nextName,
    nextSession,
    nextStream,
    nextModel,
    JSON.stringify(nextClasses),
    JSON.stringify(nextPolygons),
    nextConf,
    nextIou,
    nextInterval,
    nextCooldown,
    nextNotify,
    nextEnabled,
    now,
    id
  );

  return getAiRule(id);
}

export function deleteAiRule(id: string): boolean {
  const res = db.prepare('DELETE FROM ai_rules WHERE id = ?').run(id);
  return Number(res.changes || 0) > 0;
}

export function listAiAlerts(params?: {
  sessionId?: string;
  status?: AiAlertStatus;
  limit?: number;
}): AiAlertRecord[] {
  const clauses: string[] = [];
  const args: Array<string | number> = [];
  if (params?.sessionId) {
    clauses.push('session_id = ?');
    args.push(params.sessionId);
  }
  if (params?.status) {
    clauses.push('status = ?');
    args.push(params.status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(500, Math.max(1, Number(params?.limit || 120)));
  args.push(limit);
  const rows = db
    .prepare(`SELECT * FROM ai_alerts ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...args) as Record<string, unknown>[];
  return rows.map(mapAlert);
}

export function createAiAlert(params: {
  sessionId?: string | null;
  streamKey?: string | null;
  ruleId?: string | null;
  ruleName?: string;
  modelId?: string | null;
  modelName?: string;
  label: string;
  confidence: number;
  box?: AiDetectionBox | null;
  snapshotPath?: string | null;
  source?: AiAlertSource;
}): AiAlertRecord {
  const id = makeId('alt', 5);
  const now = Date.now();
  const source: AiAlertSource = params.source === 'worker' ? 'worker' : 'browser';
  db.prepare(`
    INSERT INTO ai_alerts (
      id, session_id, stream_key, rule_id, rule_name, model_id, model_name,
      label, confidence, box_json, snapshot_path, source, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?)
  `).run(
    id,
    params.sessionId || null,
    params.streamKey || null,
    params.ruleId || null,
    (params.ruleName || '').slice(0, 64),
    params.modelId || null,
    (params.modelName || '').slice(0, 64),
    params.label.slice(0, 48),
    Number(params.confidence || 0),
    params.box ? JSON.stringify(params.box) : null,
    params.snapshotPath || null,
    source,
    now
  );

  logEvent({
    sessionId: params.sessionId ?? null,
    streamKey: params.streamKey ?? null,
    eventType: 'ai_alert',
    actor: source,
    payload: {
      alertId: id,
      ruleName: params.ruleName || '',
      label: params.label,
      confidence: Math.round(Number(params.confidence || 0) * 100) / 100,
    },
  });

  const row = db.prepare('SELECT * FROM ai_alerts WHERE id = ?').get(id) as Record<string, unknown>;
  return mapAlert(row);
}

export function ackAiAlert(id: string): AiAlertRecord | null {
  const res = db.prepare("UPDATE ai_alerts SET status = 'ack' WHERE id = ?").run(id);
  if (Number(res.changes || 0) === 0) return null;
  const row = db.prepare('SELECT * FROM ai_alerts WHERE id = ?').get(id) as Record<string, unknown>;
  return mapAlert(row);
}

export function deleteAiAlert(id: string): AiAlertRecord | null {
  const row = db.prepare('SELECT * FROM ai_alerts WHERE id = ? LIMIT 1').get(id) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  const alert = mapAlert(row);
  safeDeleteAlertFile(row.snapshot_path ? String(row.snapshot_path) : null);
  db.prepare('DELETE FROM ai_alerts WHERE id = ?').run(id);
  return alert;
}

export function deleteAiAlertsBySession(sessionId: string): number {
  const rows = db.prepare('SELECT snapshot_path FROM ai_alerts WHERE session_id = ?').all(sessionId) as Array<{
    snapshot_path: string | null;
  }>;
  for (const r of rows) {
    safeDeleteAlertFile(r.snapshot_path);
  }
  const res = db.prepare('DELETE FROM ai_alerts WHERE session_id = ?').run(sessionId);
  return Number(res.changes || 0);
}
