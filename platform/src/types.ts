export type SessionStatus = 'active' | 'ended';
export type StreamRole = 'field' | 'intercom';
export type StreamStatus = 'created' | 'live' | 'offline';

export interface SessionRecord {
  id: string;
  code: string;
  title: string;
  status: SessionStatus;
  inviteToken?: string;
  createdAt: number;
  endedAt: number | null;
}

export interface SessionSummary extends SessionRecord {
  liveStreamCount: number;
  streamCount: number;
  messageCount: number;
  photoCount: number;
  annotationCount: number;
  recordingCount: number;
}

export interface StreamRecord {
  id: string;
  sessionId: string;
  streamKey: string;
  app: string;
  role: StreamRole;
  deviceName: string;
  status: StreamStatus;
  sourceType: 'webrtc' | 'rtmp' | 'unknown';
  whepUrl: string;
  createdAt: number;
  lastLiveAt: number | null;
  lastOfflineAt: number | null;
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  sender: 'platform' | 'mobile' | 'system';
  senderName: string;
  content: string;
  createdAt: number;
}

export interface AnnotationRecord {
  id: string;
  sessionId: string;
  streamKey: string | null;
  authorRole?: 'platform' | 'mobile';
  authorName?: string;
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
  source: 'srs_dvr' | 'browser';
  url: string;
  mimeType: string;
  sizeBytes: number;
  durationSec: number | null;
  status: 'ready' | 'converting' | 'failed';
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

export interface ClientConfig {
  authEnabled?: boolean;
  authenticated?: boolean;
  enablePlayAuth?: boolean;
  candidateIp: string;
  httpPort: number;
  httpsPort: number;
  publicHttpBase: string;
  publicHttpsBase: string;
  publicBaseOverride?: string;
  srsRtmpPort: number;
  iceServers: RTCIceServer[];
  publishTokenTtlSec: number;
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

export interface IntercomState {
  active: boolean;
  streamKey: string | null;
  whepUrl: string | null;
}

export interface PresenceInfo {
  platformCount: number;
  mobileCount: number;
  clients: Array<{ role: 'platform' | 'mobile'; streamKey: string | null; name: string }>;
}

export interface JoinTestStreamResponse {
  session: SessionRecord;
  stream: StreamRecord;
  publishToken: string;
  whipUrl: string;
  whepUrl: string;
  rtmpUrl: string;
  expiresAt: number;
  ffmpegCommand: string;
}

export interface WebRtcStatsSnapshot {
  rttMs: number | null;
  jitterMs: number | null;
  bitrateKbps: number | null;
  packetsLost: number;
  fps: number | null;
  resolution: string;
}

export interface WsEnvelope<T = unknown> {
  type: string;
  sessionId: string;
  ts: number;
  data: T;
}

export type AiModelType = 'yolov8' | 'yolov11' | 'yolov5' | 'custom';
export type AiAlertStatus = 'new' | 'ack';

export interface RoiPoint {
  x: number;
  y: number;
}

export type RoiPolygon = RoiPoint[];

export interface AiDetectionBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  label: string;
  classId: number;
  confidence: number;
  inRoi?: boolean;
  ruleId?: string;
  ruleName?: string;
  modelName?: string;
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
  source: 'browser' | 'worker';
  status: AiAlertStatus;
  createdAt: number;
}
