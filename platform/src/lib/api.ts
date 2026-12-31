import type {
  AiAlertRecord,
  AiDetectionBox,
  AiModelRecord,
  AiModelType,
  AiRuleRecord,
  AnnotationRecord,
  ClientConfig,
  EventRecord,
  JoinTestStreamResponse,
  MessageRecord,
  PhotoRecord,
  RecordingRecord,
  RoiPolygon,
  SessionRecord,
  SessionSummary,
  StreamRecord,
} from '../types';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, init);
  const text = await resp.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!resp.ok) {
    throw new Error((data as { error?: string }).error || `请求失败 (${resp.status})`);
  }
  return data as T;
}

export function fetchAuthMe(): Promise<{ authEnabled: boolean; authenticated: boolean; username: string | null }> {
  return requestJson('/api/auth/me');
}

export function loginAdmin(
  username: string,
  password: string
): Promise<{ ok: boolean; authEnabled: boolean; authenticated: boolean; username: string }> {
  return requestJson('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
}

export function logoutAdmin(): Promise<{ ok: boolean }> {
  return requestJson('/api/auth/logout', { method: 'POST' });
}

export function fetchConfig(): Promise<ClientConfig> {
  return requestJson<ClientConfig>('/api/config');
}

export function fetchSessions(): Promise<{ sessions: SessionSummary[] }> {
  return requestJson<{ sessions: SessionSummary[] }>('/api/sessions');
}

export function createSession(title: string): Promise<{ session: SessionRecord }> {
  return requestJson<{ session: SessionRecord }>('/api/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  });
}

export function fetchSessionDetail(sessionId: string): Promise<{
  session: SessionRecord;
  streams: StreamRecord[];
  messages: MessageRecord[];
  annotations: AnnotationRecord[];
  photos: PhotoRecord[];
  recordings: RecordingRecord[];
}> {
  return requestJson(`/api/sessions/${encodeURIComponent(sessionId)}`);
}

export function endSession(sessionId: string): Promise<{ session: SessionRecord }> {
  return requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/end`, {
    method: 'POST',
  });
}

export function renameSession(sessionId: string, title: string): Promise<{ session: SessionRecord }> {
  return requestJson(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  });
}

export function deleteSession(sessionId: string): Promise<{ ok: boolean; deletedId: string }> {
  return requestJson(`/api/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  });
}

export function renameStream(
  sessionId: string,
  streamKey: string,
  deviceName: string
): Promise<{ stream: StreamRecord }> {
  return requestJson(
    `/api/sessions/${encodeURIComponent(sessionId)}/streams/${encodeURIComponent(streamKey)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName }),
    }
  );
}

export function kickStream(
  sessionId: string,
  streamKey: string
): Promise<{ stream: StreamRecord; kickedCount: number }> {
  return requestJson(
    `/api/sessions/${encodeURIComponent(sessionId)}/streams/${encodeURIComponent(streamKey)}/kick`,
    {
      method: 'POST',
    }
  );
}

export function deleteStream(sessionId: string, streamKey: string): Promise<{ ok: boolean; streamKey: string }> {
  return requestJson(
    `/api/sessions/${encodeURIComponent(sessionId)}/streams/${encodeURIComponent(streamKey)}`,
    {
      method: 'DELETE',
    }
  );
}

export function deleteRecording(recordingId: string): Promise<{ ok: boolean; deletedId: string }> {
  return requestJson(`/api/recordings/${encodeURIComponent(recordingId)}`, {
    method: 'DELETE',
  });
}

export function batchDeleteRecordings(ids: string[]): Promise<{ ok: boolean; deletedIds: string[]; deletedCount: number }> {
  return requestJson('/api/recordings/batch-delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
}

export function createVirtualTestStream(
  sessionId: string,
  deviceName = 'FFmpeg 测试流'
): Promise<JoinTestStreamResponse> {
  return requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deviceName }),
  });
}

export function issueIntercomToken(sessionId: string): Promise<{
  stream: StreamRecord;
  publishToken: string;
  whipUrl: string;
  whepUrl: string;
  expiresAt: number;
}> {
  return requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/intercom/token`, {
    method: 'POST',
  });
}

export function sendMessageRest(
  sessionId: string,
  content: string,
  senderName = '指挥台'
): Promise<{ message: MessageRecord }> {
  return requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, sender: 'platform', senderName }),
  });
}

export function pushAnnotation(
  sessionId: string,
  payload: {
    streamKey?: string | null;
    title: string;
    textNote: string;
    imageDataUrl: string;
    baseImageDataUrl?: string;
    shapes: unknown[];
  }
): Promise<{ annotation: AnnotationRecord }> {
  return requestJson(`/api/sessions/${encodeURIComponent(sessionId)}/annotations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...payload,
      authorRole: 'platform',
      authorName: '指挥台',
    }),
  });
}

export function fetchRecordings(sessionId?: string): Promise<{ recordings: RecordingRecord[] }> {
  const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  return requestJson(`/api/recordings${qs}`);
}

export async function uploadBrowserRecording(params: {
  sessionId: string;
  streamKey: string | null;
  blob: Blob;
  durationSec: number;
}): Promise<{ recording: RecordingRecord }> {
  const ext = params.blob.type.includes('mp4') ? 'mp4' : 'webm';
  const form = new FormData();
  form.append('file', params.blob, `browser-rec-${Date.now()}.${ext}`);
  if (params.streamKey) form.append('streamKey', params.streamKey);
  form.append('durationSec', String(Math.round(params.durationSec * 10) / 10));

  const resp = await fetch(`/api/sessions/${encodeURIComponent(params.sessionId)}/recordings/upload`, {
    method: 'POST',
    body: form,
  });
  if (!resp.ok) {
    const data = await resp.json().catch(() => ({}));
    throw new Error((data as { error?: string }).error || `录制上传失败 (${resp.status})`);
  }
  return resp.json() as Promise<{ recording: RecordingRecord }>;
}

export function fetchEvents(params: {
  sessionId?: string;
  eventType?: string;
  keyword?: string;
  limit?: number;
}): Promise<{ events: EventRecord[] }> {
  const sp = new URLSearchParams();
  if (params.sessionId) sp.set('sessionId', params.sessionId);
  if (params.eventType) sp.set('eventType', params.eventType);
  if (params.keyword) sp.set('keyword', params.keyword);
  if (params.limit) sp.set('limit', String(params.limit));
  const qs = sp.toString();
  return requestJson(`/api/events${qs ? `?${qs}` : ''}`);
}

export function fetchSrsStreams(): Promise<{ reachable: boolean; streams: unknown[]; error?: string }> {
  return requestJson('/api/srs/streams');
}

// ==================== AI Video Supervision APIs ====================
export function fetchAiModels(): Promise<{ models: AiModelRecord[] }> {
  return requestJson('/api/ai/models');
}

export async function uploadAiModel(params: {
  file: File;
  name: string;
  description?: string;
  modelType: AiModelType;
  inputSize: number;
  labels: string;
  defaultConf: number;
  defaultIou: number;
}): Promise<{ model: AiModelRecord }> {
  const form = new FormData();
  form.append('model', params.file);
  form.append('name', params.name);
  if (params.description) form.append('description', params.description);
  form.append('modelType', params.modelType);
  form.append('inputSize', String(params.inputSize));
  form.append('labels', params.labels);
  form.append('defaultConf', String(params.defaultConf));
  form.append('defaultIou', String(params.defaultIou));

  const resp = await fetch('/api/ai/models', { method: 'POST', body: form });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error((data as { error?: string }).error || `模型上传失败 (${resp.status})`);
  }
  return data as { model: AiModelRecord };
}

export function updateAiModel(
  id: string,
  patch: Partial<{
    name: string;
    description: string;
    modelType: AiModelType;
    inputSize: number;
    labels: string[];
    defaultConf: number;
    defaultIou: number;
    enabled: boolean;
  }>
): Promise<{ model: AiModelRecord }> {
  return requestJson(`/api/ai/models/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

export function deleteAiModel(id: string): Promise<{ ok: boolean; deletedId: string }> {
  return requestJson(`/api/ai/models/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function fetchAiRules(sessionId?: string): Promise<{ rules: AiRuleRecord[] }> {
  const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
  return requestJson(`/api/ai/rules${qs}`);
}

export function createAiRule(payload: {
  name: string;
  sessionId?: string | null;
  streamKey?: string | null;
  modelId: string;
  targetClasses: string[];
  roiPolygons: RoiPolygon[];
  confThreshold: number;
  iouThreshold: number;
  sampleIntervalMs: number;
  cooldownSec: number;
  notifyMobile: boolean;
  enabled: boolean;
}): Promise<{ rule: AiRuleRecord }> {
  return requestJson('/api/ai/rules', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function updateAiRule(
  id: string,
  patch: Partial<{
    name: string;
    sessionId: string | null;
    streamKey: string | null;
    modelId: string;
    targetClasses: string[];
    roiPolygons: RoiPolygon[];
    confThreshold: number;
    iouThreshold: number;
    sampleIntervalMs: number;
    cooldownSec: number;
    notifyMobile: boolean;
    enabled: boolean;
  }>
): Promise<{ rule: AiRuleRecord }> {
  return requestJson(`/api/ai/rules/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

export function deleteAiRule(id: string): Promise<{ ok: boolean; deletedId: string }> {
  return requestJson(`/api/ai/rules/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function fetchAiAlerts(params?: {
  sessionId?: string;
  status?: 'new' | 'ack';
  limit?: number;
}): Promise<{ alerts: AiAlertRecord[] }> {
  const sp = new URLSearchParams();
  if (params?.sessionId) sp.set('sessionId', params.sessionId);
  if (params?.status) sp.set('status', params.status);
  if (params?.limit) sp.set('limit', String(params.limit));
  const qs = sp.toString();
  return requestJson(`/api/ai/alerts${qs ? `?${qs}` : ''}`);
}

export function pushAiAlert(payload: {
  sessionId: string | null;
  streamKey: string | null;
  ruleId: string;
  ruleName: string;
  modelId: string;
  modelName: string;
  label: string;
  confidence: number;
  box: AiDetectionBox;
  snapshotDataUrl?: string;
}): Promise<{ alert: AiAlertRecord }> {
  return requestJson('/api/ai/alerts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function ackAiAlert(id: string): Promise<{ alert: AiAlertRecord }> {
  return requestJson(`/api/ai/alerts/${encodeURIComponent(id)}/ack`, { method: 'PATCH' });
}

export function deleteAiAlert(id: string): Promise<{ ok: boolean; deletedId: string }> {
  return requestJson(`/api/ai/alerts/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function batchDeleteAiAlerts(ids: string[]): Promise<{ ok: boolean; deletedIds: string[]; deletedCount: number }> {
  return requestJson('/api/ai/alerts/batch-delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
}
