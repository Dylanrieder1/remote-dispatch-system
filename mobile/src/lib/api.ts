import type { AnnotationRecord, ClientConfig, JoinResponse, SessionRecord } from '../types';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, init);
  const text = await resp.text();
  let json: unknown = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { error: text };
  }
  if (!resp.ok) {
    const errMsg = (json as { error?: string }).error || `请求失败 (${resp.status})`;
    throw new Error(errMsg);
  }
  return json as T;
}

function inviteHeaders(invite?: string): Record<string, string> {
  return invite ? { 'X-Session-Invite': invite } : {};
}

export function fetchConfig(): Promise<ClientConfig> {
  return requestJson<ClientConfig>('/api/config');
}

export function fetchSession(sessionId: string, invite?: string): Promise<{ session: SessionRecord }> {
  const qs = invite ? `?invite=${encodeURIComponent(invite)}` : '';
  return requestJson<{ session: SessionRecord }>(`/api/sessions/${encodeURIComponent(sessionId)}${qs}`, {
    headers: inviteHeaders(invite),
  });
}

export function joinSession(params: {
  sessionId: string;
  deviceName: string;
  streamKey?: string;
  invite?: string;
}): Promise<JoinResponse> {
  return requestJson<JoinResponse>(`/api/sessions/${encodeURIComponent(params.sessionId)}/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...inviteHeaders(params.invite) },
    body: JSON.stringify({
      deviceName: params.deviceName,
      streamKey: params.streamKey,
      invite: params.invite || undefined,
    }),
  });
}

export async function uploadPhoto(params: {
  sessionId: string;
  streamKey: string;
  deviceName: string;
  blob: Blob;
  note?: string;
  invite?: string;
}): Promise<void> {
  const form = new FormData();
  form.append('photo', params.blob, `capture-${Date.now()}.jpg`);
  form.append('streamKey', params.streamKey);
  form.append('deviceName', params.deviceName);
  form.append('note', params.note || '');
  if (params.invite) form.append('invite', params.invite);
  const resp = await fetch(`/api/sessions/${encodeURIComponent(params.sessionId)}/photos`, {
    method: 'POST',
    headers: inviteHeaders(params.invite),
    body: form,
  });
  if (!resp.ok) {
    const data = await resp.json().catch(() => ({}));
    throw new Error((data as { error?: string }).error || `上传失败 (${resp.status})`);
  }
}

export function pushMobileAnnotation(params: {
  sessionId: string;
  streamKey?: string | null;
  deviceName: string;
  title: string;
  textNote: string;
  imageDataUrl: string;
  baseImageDataUrl?: string;
  shapes: unknown[];
  invite?: string;
}): Promise<{ annotation: AnnotationRecord }> {
  return requestJson(`/api/sessions/${encodeURIComponent(params.sessionId)}/annotations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...inviteHeaders(params.invite) },
    body: JSON.stringify({
      streamKey: params.streamKey || null,
      authorRole: 'mobile',
      authorName: params.deviceName || '现场手机',
      title: params.title,
      textNote: params.textNote,
      imageDataUrl: params.imageDataUrl,
      baseImageDataUrl: params.baseImageDataUrl,
      shapes: params.shapes,
      invite: params.invite || undefined,
    }),
  });
}
