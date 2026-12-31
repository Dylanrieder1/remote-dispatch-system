export type SessionStatus = 'active' | 'ended';
export type StreamRole = 'field' | 'intercom';
export type StreamStatus = 'created' | 'live' | 'offline';
export type StreamSourceType = 'webrtc' | 'rtmp' | 'unknown';
export type MessageSender = 'platform' | 'mobile' | 'system';
export type RecordingSource = 'srs_dvr' | 'browser';
export type RecordingStatus = 'ready' | 'converting' | 'failed';
export type ClientRole = 'platform' | 'mobile';

export interface SessionRecord {
  id: string;
  code: string;
  title: string;
  status: SessionStatus;
  inviteToken?: string;
  createdAt: number;
  endedAt: number | null;
}

export interface StreamRecord {
  id: string;
  sessionId: string;
  streamKey: string;
  app: string;
  role: StreamRole;
  deviceName: string;
  status: StreamStatus;
  sourceType: StreamSourceType;
  whepUrl: string;
  createdAt: number;
  lastLiveAt: number | null;
  lastOfflineAt: number | null;
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  sender: MessageSender;
  senderName: string;
  content: string;
  createdAt: number;
}

export interface AnnotationRecord {
  id: string;
  sessionId: string;
  streamKey: string | null;
  authorRole: ClientRole;
  authorName: string;
  title: string;
  imageUrl: string;
  baseImageUrl: string | null;
  shapesJson: string;
  textNote: string;
  createdAt: number;
}

export interface PhotoRecord {
  id: string;
  sessionId: string;
  streamKey: string | null;
  deviceName: string;
  imageUrl: string;
  note: string;
  createdAt: number;
}

export interface RecordingRecord {
  id: string;
  sessionId: string;
  streamKey: string | null;
  source: RecordingSource;
  url: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number | null;
  status: RecordingStatus;
  createdAt: number;
}

export interface EventRecord {
  id: string;
  sessionId: string | null;
  streamKey: string | null;
  eventType: string;
  actor: string;
  payloadJson: string;
  createdAt: number;
}

export interface SessionSummary extends SessionRecord {
  liveStreamCount: number;
  streamCount: number;
  messageCount: number;
  photoCount: number;
  annotationCount: number;
  recordingCount: number;
}

export interface SrsHookPayload {
  action?: string;
  client_id?: string;
  ip?: string;
  vhost?: string;
  app?: string;
  stream?: string;
  param?: string;
  cwd?: string;
  file?: string;
  stream_url?: string;
  stream_id?: string;
  server_id?: string;
}

export interface WsEnvelope<T = unknown> {
  type: string;
  sessionId: string;
  ts: number;
  data: T;
}

export interface DeviceTelemetry {
  streamKey: string;
  connectionState: string;
  cameraFacing?: string;
  micMuted?: boolean;
  torchOn?: boolean;
  rttMs?: number | null;
  resolution?: string;
}

export type AiModelType = 'yolov8' | 'yolov11' | 'yolov5' | 'custom';
export type AiAlertStatus = 'new' | 'ack';
export type AiAlertSource = 'browser' | 'worker';

export interface RoiPoint {
  x: number; // normalized 0..1
  y: number; // normalized 0..1
}

export type RoiPolygon = RoiPoint[];

export interface AiDetectionBox {
  x1: number; // normalized 0..1
  y1: number;
  x2: number;
  y2: number;
  label: string;
  classId: number;
  confidence: number;
}

export interface AiModelRecord {
  id: string;
  name: string;
  slug: string;
  description: string;
  modelType: AiModelType;
  fileUrl: string;
  fileName: string;
  sizeBytes: number;
  inputSize: number;
  labels: string[];
  defaultConf: number;
  defaultIou: number;
  isBuiltin: boolean;
  enabled: boolean;
  fileExists: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AiRuleRecord {
  id: string;
  name: string;
  sessionId: string | null;
  streamKey: string | null;
  modelId: string;
  modelName?: string;
  targetClasses: string[];
  roiPolygons: RoiPolygon[];
  confThreshold: number;
  iouThreshold: number;
  sampleIntervalMs: number;
  cooldownSec: number;
  notifyMobile: boolean;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AiAlertRecord {
  id: string;
  sessionId: string | null;
  streamKey: string | null;
  ruleId: string | null;
  ruleName: string;
  modelId: string | null;
  modelName: string;
  label: string;
  confidence: number;
  box: AiDetectionBox | null;
  snapshotUrl: string | null;
  source: AiAlertSource;
  status: AiAlertStatus;
  createdAt: number;
}
