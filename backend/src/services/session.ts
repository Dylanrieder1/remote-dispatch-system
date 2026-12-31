import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db } from '../db.js';
import { config } from '../config.js';
import { makeId, issuePlayToken, issuePublishToken, revokeSessionTokens, revokeStreamTokens } from './token.js';
import type {
  AnnotationRecord,
  ClientRole,
  EventRecord,
  MessageRecord,
  MessageSender,
  PhotoRecord,
  RecordingRecord,
  RecordingSource,
  RecordingStatus,
  SessionRecord,
  SessionSummary,
  StreamRecord,
  StreamRole,
  StreamSourceType,
  StreamStatus,
} from '../types.js';

function makeSessionCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += alphabet[bytes[i]! % alphabet.length];
  }
  return out;
}

export function buildWhepUrl(app: string, streamKey: string, playToken?: string): string {
  const base = `/rtc/v1/whep/?app=${encodeURIComponent(app)}&stream=${encodeURIComponent(streamKey)}`;
  return playToken ? `${base}&token=${encodeURIComponent(playToken)}` : base;
}

// In-memory cache avoids inserting a new play_tokens row on every listStreams/on_publish call.
const playTokenCache = new Map<string, { token: string; expiresAt: number }>();

export function invalidatePlayTokenCache(streamKey: string): void {
  playTokenCache.delete(streamKey);
}

export function invalidateSessionPlayTokenCache(sessionId: string): void {
  const rows = db.prepare('SELECT stream_key FROM streams WHERE session_id = ?').all(sessionId) as Array<{
    stream_key: string;
  }>;
  for (const r of rows) playTokenCache.delete(r.stream_key);
}

export function buildSignedWhepUrl(sessionId: string, app: string, streamKey: string): string {
  if (!config.enablePlayAuth) {
    return buildWhepUrl(app, streamKey);
  }
  const cached = playTokenCache.get(streamKey);
  // Reuse token while at least 5 minutes remain before expiry
  if (cached && cached.expiresAt - Date.now() > 5 * 60 * 1000) {
    return buildWhepUrl(app, streamKey, cached.token);
  }
  const issued = issuePlayToken({ sessionId, streamKey, app });
  playTokenCache.set(streamKey, { token: issued.token, expiresAt: issued.expiresAt });
  return buildWhepUrl(app, streamKey, issued.token);
}

export function buildWhipUrl(app: string, streamKey: string, token: string): string {
  return `/rtc/v1/whip/?app=${encodeURIComponent(app)}&stream=${encodeURIComponent(streamKey)}&token=${encodeURIComponent(token)}`;
}

export function buildFileUrl(relPath: string): string {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return `/api/files/${normalized.split('/').map(encodeURIComponent).join('/')}`;
}

export function mapSession(row: Record<string, unknown>, includeInvite = true): SessionRecord {
  const rec: SessionRecord = {
    id: String(row.id),
    code: String(row.code),
    title: String(row.title),
    status: String(row.status) as SessionRecord['status'],
    createdAt: Number(row.created_at),
    endedAt: row.ended_at === null || row.ended_at === undefined ? null : Number(row.ended_at),
  };
  if (includeInvite && row.invite_token) {
    rec.inviteToken = String(row.invite_token);
  }
  return rec;
}

export function mapStream(row: Record<string, unknown>): StreamRecord {
  const app = String(row.app);
  const streamKey = String(row.stream_key);
  const sessionId = String(row.session_id);
  return {
    id: String(row.id),
    sessionId,
    streamKey,
    app,
    role: String(row.role) as StreamRole,
    deviceName: String(row.device_name),
    status: String(row.status) as StreamStatus,
    sourceType: String(row.source_type) as StreamSourceType,
    whepUrl: buildSignedWhepUrl(sessionId, app, streamKey),
    createdAt: Number(row.created_at),
    lastLiveAt: row.last_live_at === null || row.last_live_at === undefined ? null : Number(row.last_live_at),
    lastOfflineAt:
      row.last_offline_at === null || row.last_offline_at === undefined ? null : Number(row.last_offline_at),
  };
}

export function mapMessage(row: Record<string, unknown>): MessageRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    sender: String(row.sender) as MessageSender,
    senderName: String(row.sender_name),
    content: String(row.content),
    createdAt: Number(row.created_at),
  };
}

export function mapAnnotation(row: Record<string, unknown>): AnnotationRecord {
  const authorRole: ClientRole = row.author_role === 'mobile' ? 'mobile' : 'platform';
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    streamKey: row.stream_key ? String(row.stream_key) : null,
    authorRole,
    authorName: row.author_name ? String(row.author_name) : authorRole === 'mobile' ? '现场手机' : '指挥台',
    title: String(row.title),
    imageUrl: buildFileUrl(String(row.image_path)),
    baseImageUrl: row.base_image_path ? buildFileUrl(String(row.base_image_path)) : null,
    shapesJson: String(row.shapes_json),
    textNote: String(row.text_note),
    createdAt: Number(row.created_at),
  };
}

export function mapPhoto(row: Record<string, unknown>): PhotoRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    streamKey: row.stream_key ? String(row.stream_key) : null,
    deviceName: String(row.device_name),
    imageUrl: buildFileUrl(String(row.file_path)),
    note: String(row.note),
    createdAt: Number(row.created_at),
  };
}

export function mapRecording(row: Record<string, unknown>): RecordingRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    streamKey: row.stream_key ? String(row.stream_key) : null,
    source: String(row.source) as RecordingSource,
    url: buildFileUrl(String(row.file_path)),
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes),
    durationSec: row.duration_sec === null || row.duration_sec === undefined ? null : Number(row.duration_sec),
    status: String(row.status) as RecordingStatus,
    createdAt: Number(row.created_at),
  };
}

export function mapEvent(row: Record<string, unknown>): EventRecord {
  return {
    id: String(row.id),
    sessionId: row.session_id ? String(row.session_id) : null,
    streamKey: row.stream_key ? String(row.stream_key) : null,
    eventType: String(row.event_type),
    actor: String(row.actor),
    payloadJson: String(row.payload_json),
    createdAt: Number(row.created_at),
  };
}

export function logEvent(params: {
  sessionId?: string | null;
  streamKey?: string | null;
  eventType: string;
  actor?: string;
  payload?: Record<string, unknown>;
}): EventRecord {
  const id = makeId('evt');
  const now = Date.now();
  const payloadJson = JSON.stringify(params.payload ?? {});
  const actor = params.actor || 'system';
  const sessionId = params.sessionId ?? null;
  const streamKey = params.streamKey ?? null;

  db.prepare(`
    INSERT INTO events (id, session_id, stream_key, event_type, actor, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, sessionId, streamKey, params.eventType, actor, payloadJson, now);

  return {
    id,
    sessionId,
    streamKey,
    eventType: params.eventType,
    actor,
    payloadJson,
    createdAt: now,
  };
}

export function createSession(title?: string): SessionRecord {
  const id = makeId('sess', 5);
  let code = makeSessionCode();
  for (let i = 0; i < 5; i++) {
    const exists = db.prepare('SELECT id FROM sessions WHERE code = ?').get(code);
    if (!exists) break;
    code = makeSessionCode();
  }
  const now = Date.now();
  const finalTitle = (title || '').trim() || `现场支援 ${code}`;
  const inviteToken = crypto.randomBytes(16).toString('hex');

  db.prepare(`
    INSERT INTO sessions (id, code, title, status, invite_token, created_at, ended_at)
    VALUES (?, ?, ?, 'active', ?, ?, NULL)
  `).run(id, code, finalTitle, inviteToken, now);

  logEvent({
    sessionId: id,
    eventType: 'session_created',
    actor: 'platform',
    payload: { code, title: finalTitle },
  });

  return { id, code, title: finalTitle, status: 'active', inviteToken, createdAt: now, endedAt: null };
}

export function listSessions(): SessionSummary[] {
  const rows = db.prepare(`
    SELECT
      s.*,
      (SELECT COUNT(*) FROM streams st WHERE st.session_id = s.id AND st.role = 'field') AS stream_count,
      (SELECT COUNT(*) FROM streams st WHERE st.session_id = s.id AND st.role = 'field' AND st.status = 'live') AS live_stream_count,
      (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count,
      (SELECT COUNT(*) FROM photos p WHERE p.session_id = s.id) AS photo_count,
      (SELECT COUNT(*) FROM annotations a WHERE a.session_id = s.id) AS annotation_count,
      (SELECT COUNT(*) FROM recordings r WHERE r.session_id = s.id) AS recording_count
    FROM sessions s
    ORDER BY s.created_at DESC
    LIMIT 100
  `).all() as Record<string, unknown>[];

  return rows.map((row) => ({
    ...mapSession(row),
    streamCount: Number(row.stream_count || 0),
    liveStreamCount: Number(row.live_stream_count || 0),
    messageCount: Number(row.message_count || 0),
    photoCount: Number(row.photo_count || 0),
    annotationCount: Number(row.annotation_count || 0),
    recordingCount: Number(row.recording_count || 0),
  }));
}

export function getSession(idOrCode: string, includeInvite = true): SessionRecord | null {
  const row = db
    .prepare('SELECT * FROM sessions WHERE id = ? OR UPPER(code) = UPPER(?) LIMIT 1')
    .get(idOrCode, idOrCode) as Record<string, unknown> | undefined;
  return row ? mapSession(row, includeInvite) : null;
}

export function verifySessionInvite(session: SessionRecord, invite?: string | null): boolean {
  if (!config.authEnabled) return true;
  if (!session.inviteToken || !invite) return false;
  if (session.status !== 'active') return false;
  const a = crypto.createHash('sha256').update(invite.trim()).digest();
  const b = crypto.createHash('sha256').update(session.inviteToken).digest();
  return crypto.timingSafeEqual(a, b);
}

export function getFileSessionOwner(relPath: string): string | null {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normalized.startsWith('photos/')) {
    const r = db.prepare('SELECT session_id FROM photos WHERE file_path = ? LIMIT 1').get(normalized) as
      | { session_id: string }
      | undefined;
    return r?.session_id ?? null;
  }
  if (normalized.startsWith('annotations/')) {
    const r = db
      .prepare('SELECT session_id FROM annotations WHERE image_path = ? OR base_image_path = ? LIMIT 1')
      .get(normalized, normalized) as { session_id: string } | undefined;
    return r?.session_id ?? null;
  }
  if (normalized.startsWith('recordings/')) {
    const r = db.prepare('SELECT session_id FROM recordings WHERE file_path = ? LIMIT 1').get(normalized) as
      | { session_id: string }
      | undefined;
    return r?.session_id ?? null;
  }
  if (normalized.startsWith('alerts/')) {
    const r = db.prepare('SELECT session_id FROM ai_alerts WHERE snapshot_path = ? LIMIT 1').get(normalized) as
      | { session_id: string | null }
      | undefined;
    return r?.session_id ?? null;
  }
  return null;
}

export function endSession(sessionId: string): SessionRecord | null {
  const session = getSession(sessionId);
  if (!session) return null;
  const now = Date.now();
  db.prepare(`UPDATE sessions SET status = 'ended', ended_at = ? WHERE id = ?`).run(now, session.id);
  invalidateSessionPlayTokenCache(session.id);
  const revokedCount = revokeSessionTokens(session.id);
  logEvent({
    sessionId: session.id,
    eventType: 'session_ended',
    actor: 'platform',
    payload: { revokedTokens: revokedCount },
  });
  return { ...session, status: 'ended', endedAt: now };
}

function safeDeleteMediaFile(relPath: string | null | undefined): void {
  if (!relPath) return;
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  let absPath = '';
  let allowedRoot = '';
  if (normalized.startsWith('recordings/')) {
    allowedRoot = config.recordingsDir;
    absPath = path.resolve(config.recordingsDir, normalized.slice('recordings/'.length));
  } else if (normalized.startsWith('photos/')) {
    allowedRoot = config.photosDir;
    absPath = path.resolve(config.photosDir, normalized.slice('photos/'.length));
  } else if (normalized.startsWith('annotations/')) {
    allowedRoot = config.annotationsDir;
    absPath = path.resolve(config.annotationsDir, normalized.slice('annotations/'.length));
  } else if (normalized.startsWith('alerts/')) {
    allowedRoot = config.alertsDir;
    absPath = path.resolve(config.alertsDir, normalized.slice('alerts/'.length));
  } else {
    return;
  }
  if (!absPath.startsWith(allowedRoot + path.sep)) return;
  try {
    if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
  } catch {
    // ignore unlink errors
  }
}

export function renameSession(sessionId: string, newTitle: string): SessionRecord | null {
  const session = getSession(sessionId);
  if (!session) return null;
  const title = newTitle.trim().slice(0, 60);
  if (!title) return session;
  db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title, session.id);
  logEvent({
    sessionId: session.id,
    eventType: 'session_renamed',
    actor: 'platform',
    payload: { oldTitle: session.title, newTitle: title },
  });
  return { ...session, title };
}

export function deleteSession(sessionId: string): { deleted: SessionRecord; streamKeys: string[] } | null {
  const session = getSession(sessionId);
  if (!session) return null;

  const streamRows = db.prepare('SELECT stream_key FROM streams WHERE session_id = ?').all(session.id) as Array<{
    stream_key: string;
  }>;
  const streamKeys = streamRows.map((r) => r.stream_key);

  const photoRows = db.prepare('SELECT file_path FROM photos WHERE session_id = ?').all(session.id) as Array<{
    file_path: string;
  }>;
  const annRows = db
    .prepare('SELECT image_path, base_image_path FROM annotations WHERE session_id = ?')
    .all(session.id) as Array<{ image_path: string; base_image_path: string | null }>;
  const recRows = db.prepare('SELECT file_path FROM recordings WHERE session_id = ?').all(session.id) as Array<{
    file_path: string;
  }>;

  for (const p of photoRows) safeDeleteMediaFile(p.file_path);
  for (const a of annRows) {
    safeDeleteMediaFile(a.image_path);
    safeDeleteMediaFile(a.base_image_path);
  }
  for (const r of recRows) safeDeleteMediaFile(r.file_path);

  const alertRows = db.prepare('SELECT snapshot_path FROM ai_alerts WHERE session_id = ?').all(session.id) as Array<{
    snapshot_path: string | null;
  }>;
  for (const al of alertRows) safeDeleteMediaFile(al.snapshot_path);

  invalidateSessionPlayTokenCache(session.id);
  revokeSessionTokens(session.id);
  db.prepare('DELETE FROM ai_alerts WHERE session_id = ?').run(session.id);
  db.prepare('DELETE FROM ai_rules WHERE session_id = ?').run(session.id);
  db.prepare('DELETE FROM events WHERE session_id = ?').run(session.id);
  db.prepare('DELETE FROM sessions WHERE id = ?').run(session.id);

  logEvent({
    sessionId: null,
    eventType: 'session_deleted',
    actor: 'platform',
    payload: {
      deletedSessionId: session.id,
      code: session.code,
      title: session.title,
      deletedStreams: streamKeys.length,
      deletedRecordings: recRows.length,
      deletedPhotos: photoRows.length,
    },
  });

  return { deleted: session, streamKeys };
}

export function renameStream(sessionId: string, streamKey: string, deviceName: string): StreamRecord | null {
  const session = getSession(sessionId);
  if (!session) return null;
  const existing = getStreamByKey(streamKey);
  if (!existing || existing.sessionId !== session.id) return null;
  const nextName = deviceName.trim().slice(0, 48);
  if (!nextName) return existing;
  db.prepare('UPDATE streams SET device_name = ? WHERE stream_key = ?').run(nextName, streamKey);
  logEvent({
    sessionId: session.id,
    streamKey,
    eventType: 'stream_renamed',
    actor: 'platform',
    payload: { oldName: existing.deviceName, newName: nextName },
  });
  return { ...existing, deviceName: nextName };
}

export function kickStream(sessionId: string, streamKey: string): StreamRecord | null {
  const session = getSession(sessionId);
  if (!session) return null;
  const existing = getStreamByKey(streamKey);
  if (!existing || existing.sessionId !== session.id) return null;
  invalidatePlayTokenCache(streamKey);
  revokeStreamTokens(streamKey);
  const updated = updateStreamStatus(streamKey, 'offline');
  logEvent({
    sessionId: session.id,
    streamKey,
    eventType: 'stream_kicked',
    actor: 'platform',
    payload: { deviceName: existing.deviceName },
  });
  return updated;
}

export function deleteStream(sessionId: string, streamKey: string): boolean {
  const session = getSession(sessionId);
  if (!session) return false;
  const existing = getStreamByKey(streamKey);
  if (!existing || existing.sessionId !== session.id) return false;
  invalidatePlayTokenCache(streamKey);
  revokeStreamTokens(streamKey);
  db.prepare('DELETE FROM play_tokens WHERE stream_key = ?').run(streamKey);
  db.prepare('DELETE FROM publish_tokens WHERE stream_key = ?').run(streamKey);
  db.prepare('DELETE FROM streams WHERE stream_key = ?').run(streamKey);
  logEvent({
    sessionId: session.id,
    streamKey,
    eventType: 'stream_deleted',
    actor: 'platform',
    payload: { deviceName: existing.deviceName },
  });
  return true;
}

export function deleteRecordingById(recordingId: string): RecordingRecord | null {
  const row = db.prepare('SELECT * FROM recordings WHERE id = ? LIMIT 1').get(recordingId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  const rec = mapRecording(row);
  safeDeleteMediaFile(String(row.file_path));
  db.prepare('DELETE FROM recordings WHERE id = ?').run(recordingId);
  logEvent({
    sessionId: rec.sessionId,
    streamKey: rec.streamKey,
    eventType: 'recording_deleted',
    actor: 'platform',
    payload: { recordingId: rec.id, source: rec.source, sizeBytes: rec.sizeBytes },
  });
  return rec;
}

export function listStreams(sessionId: string): StreamRecord[] {
  const rows = db
    .prepare('SELECT * FROM streams WHERE session_id = ? ORDER BY created_at DESC')
    .all(sessionId) as Record<string, unknown>[];
  return rows.map(mapStream);
}

export function getStreamByKey(streamKey: string): StreamRecord | null {
  const row = db.prepare('SELECT * FROM streams WHERE stream_key = ? LIMIT 1').get(streamKey) as
    | Record<string, unknown>
    | undefined;
  return row ? mapStream(row) : null;
}

export function createFieldStreamAndToken(params: {
  sessionId: string;
  deviceName?: string;
  requestedStreamKey?: string;
}): {
  stream: StreamRecord;
  publishToken: string;
  whipUrl: string;
  whepUrl: string;
  rtmpUrl: string;
  expiresAt: number;
} {
  const session = getSession(params.sessionId);
  if (!session) throw new Error('SESSION_NOT_FOUND');
  if (session.status !== 'active') throw new Error('SESSION_ENDED');

  const safeRequested = (params.requestedStreamKey || '').replace(/[^a-zA-Z0-9_-]/g, '');
  let stream: StreamRecord | null = safeRequested ? getStreamByKey(safeRequested) : null;
  if (stream && (stream.sessionId !== session.id || stream.role !== 'field')) {
    stream = null;
  }

  const now = Date.now();
  const deviceName = (params.deviceName || '').trim().slice(0, 48) || '现场手机';

  if (!stream) {
    const id = makeId('str', 4);
    const shortSess = session.code.toLowerCase();
    const shortRand = crypto.randomBytes(3).toString('hex');
    const streamKey = `f_${shortSess}_${shortRand}`;
    db.prepare(`
      INSERT INTO streams (id, session_id, stream_key, app, role, device_name, status, source_type, created_at)
      VALUES (?, ?, ?, ?, 'field', ?, 'created', 'unknown', ?)
    `).run(id, session.id, streamKey, config.defaultApp, deviceName, now);
    stream = {
      id,
      sessionId: session.id,
      streamKey,
      app: config.defaultApp,
      role: 'field',
      deviceName,
      status: 'created',
      sourceType: 'unknown',
      whepUrl: buildWhepUrl(config.defaultApp, streamKey),
      createdAt: now,
      lastLiveAt: null,
      lastOfflineAt: null,
    };
  } else if (deviceName !== stream.deviceName) {
    db.prepare('UPDATE streams SET device_name = ? WHERE id = ?').run(deviceName, stream.id);
    stream = { ...stream, deviceName };
  }

  const issued = issuePublishToken({
    sessionId: session.id,
    streamKey: stream.streamKey,
    app: stream.app,
    role: 'field',
  });

  const whipUrl = buildWhipUrl(stream.app, stream.streamKey, issued.token);
  const whepUrl = buildSignedWhepUrl(session.id, stream.app, stream.streamKey);
  const rtmpUrl = `rtmp://${config.candidateIp}:${config.srsRtmpPort}/${stream.app}/${stream.streamKey}?token=${issued.token}`;

  logEvent({
    sessionId: session.id,
    streamKey: stream.streamKey,
    eventType: 'stream_joined',
    actor: deviceName,
    payload: { streamKey: stream.streamKey, expiresAt: issued.expiresAt },
  });

  return { stream, publishToken: issued.token, whipUrl, whepUrl, rtmpUrl, expiresAt: issued.expiresAt };
}

export function createIntercomStreamAndToken(sessionId: string): {
  stream: StreamRecord;
  publishToken: string;
  whipUrl: string;
  whepUrl: string;
  expiresAt: number;
} {
  const session = getSession(sessionId);
  if (!session) throw new Error('SESSION_NOT_FOUND');
  if (session.status !== 'active') throw new Error('SESSION_ENDED');

  const streamKey = `ic_${session.code.toLowerCase()}`;
  let stream = getStreamByKey(streamKey);
  const now = Date.now();
  if (!stream) {
    const id = makeId('str', 4);
    db.prepare(`
      INSERT INTO streams (id, session_id, stream_key, app, role, device_name, status, source_type, created_at)
      VALUES (?, ?, ?, ?, 'intercom', '指挥端对讲', 'created', 'webrtc', ?)
    `).run(id, session.id, streamKey, config.defaultApp, now);
    stream = {
      id,
      sessionId: session.id,
      streamKey,
      app: config.defaultApp,
      role: 'intercom',
      deviceName: '指挥端对讲',
      status: 'created',
      sourceType: 'webrtc',
      whepUrl: buildWhepUrl(config.defaultApp, streamKey),
      createdAt: now,
      lastLiveAt: null,
      lastOfflineAt: null,
    };
  }

  const issued = issuePublishToken({
    sessionId: session.id,
    streamKey: stream.streamKey,
    app: stream.app,
    role: 'intercom',
  });

  logEvent({
    sessionId: session.id,
    streamKey: stream.streamKey,
    eventType: 'intercom_token_issued',
    actor: 'platform',
    payload: { streamKey: stream.streamKey, expiresAt: issued.expiresAt },
  });

  return {
    stream,
    publishToken: issued.token,
    whipUrl: buildWhipUrl(stream.app, stream.streamKey, issued.token),
    whepUrl: buildSignedWhepUrl(session.id, stream.app, stream.streamKey),
    expiresAt: issued.expiresAt,
  };
}

export function updateStreamStatus(
  streamKey: string,
  status: StreamStatus,
  sourceType?: StreamSourceType
): StreamRecord | null {
  const existing = getStreamByKey(streamKey);
  if (!existing) return null;
  const now = Date.now();
  const nextSource = sourceType ?? existing.sourceType;
  if (status === 'live') {
    db.prepare(`
      UPDATE streams SET status = 'live', source_type = ?, last_live_at = ? WHERE stream_key = ?
    `).run(nextSource, now, streamKey);
    return { ...existing, status: 'live', sourceType: nextSource, lastLiveAt: now };
  }
  if (status === 'offline') {
    db.prepare(`
      UPDATE streams SET status = 'offline', last_offline_at = ? WHERE stream_key = ?
    `).run(now, streamKey);
    return { ...existing, status: 'offline', lastOfflineAt: now };
  }
  return existing;
}

export function createMessage(params: {
  sessionId: string;
  sender: MessageSender;
  senderName: string;
  content: string;
}): MessageRecord {
  const id = makeId('msg');
  const now = Date.now();
  const content = params.content.trim().slice(0, 1000);
  const senderName = params.senderName.trim().slice(0, 48) || (params.sender === 'platform' ? '指挥台' : '现场端');

  db.prepare(`
    INSERT INTO messages (id, session_id, sender, sender_name, content, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, params.sessionId, params.sender, senderName, content, now);

  logEvent({
    sessionId: params.sessionId,
    eventType: 'message_sent',
    actor: senderName,
    payload: { sender: params.sender, content },
  });

  return { id, sessionId: params.sessionId, sender: params.sender, senderName, content, createdAt: now };
}

export function listMessages(sessionId: string, limit = 200): MessageRecord[] {
  const rows = db
    .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC LIMIT ?')
    .all(sessionId, limit) as Record<string, unknown>[];
  return rows.map(mapMessage);
}

export function createAnnotation(params: {
  sessionId: string;
  streamKey?: string | null;
  authorRole?: ClientRole;
  authorName?: string;
  title?: string;
  imagePath: string;
  baseImagePath?: string | null;
  shapesJson?: string;
  textNote?: string;
}): AnnotationRecord {
  const id = makeId('ann');
  const now = Date.now();
  const authorRole: ClientRole = params.authorRole === 'mobile' ? 'mobile' : 'platform';
  const authorName =
    (params.authorName || '').trim().slice(0, 48) || (authorRole === 'mobile' ? '现场手机' : '指挥台');
  const title = (params.title || (authorRole === 'mobile' ? '现场标注反馈' : '远程标注')).trim().slice(0, 80);
  const textNote = (params.textNote || '').trim().slice(0, 500);
  const shapesJson = params.shapesJson || '[]';
  const streamKey = params.streamKey || null;
  const baseImagePath = params.baseImagePath || null;

  db.prepare(`
    INSERT INTO annotations (id, session_id, stream_key, author_role, author_name, title, image_path, base_image_path, shapes_json, text_note, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    params.sessionId,
    streamKey,
    authorRole,
    authorName,
    title,
    params.imagePath,
    baseImagePath,
    shapesJson,
    textNote,
    now
  );

  logEvent({
    sessionId: params.sessionId,
    streamKey,
    eventType: authorRole === 'mobile' ? 'mobile_annotation_pushed' : 'annotation_pushed',
    actor: authorName,
    payload: { annotationId: id, authorRole, title, textNote },
  });

  return {
    id,
    sessionId: params.sessionId,
    streamKey,
    authorRole,
    authorName,
    title,
    imageUrl: buildFileUrl(params.imagePath),
    baseImageUrl: baseImagePath ? buildFileUrl(baseImagePath) : null,
    shapesJson,
    textNote,
    createdAt: now,
  };
}

export function listAnnotations(sessionId: string, limit = 50): AnnotationRecord[] {
  const rows = db
    .prepare('SELECT * FROM annotations WHERE session_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(sessionId, limit) as Record<string, unknown>[];
  return rows.map(mapAnnotation);
}

export function createPhoto(params: {
  sessionId: string;
  streamKey?: string | null;
  deviceName?: string;
  filePath: string;
  note?: string;
}): PhotoRecord {
  const id = makeId('pho');
  const now = Date.now();
  const deviceName = (params.deviceName || '现场手机').trim().slice(0, 48);
  const note = (params.note || '').trim().slice(0, 300);
  const streamKey = params.streamKey || null;

  db.prepare(`
    INSERT INTO photos (id, session_id, stream_key, device_name, file_path, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, params.sessionId, streamKey, deviceName, params.filePath, note, now);

  logEvent({
    sessionId: params.sessionId,
    streamKey,
    eventType: 'photo_uploaded',
    actor: deviceName,
    payload: { photoId: id, note },
  });

  return {
    id,
    sessionId: params.sessionId,
    streamKey,
    deviceName,
    imageUrl: buildFileUrl(params.filePath),
    note,
    createdAt: now,
  };
}

export function listPhotos(sessionId: string, limit = 100): PhotoRecord[] {
  const rows = db
    .prepare('SELECT * FROM photos WHERE session_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(sessionId, limit) as Record<string, unknown>[];
  return rows.map(mapPhoto);
}

export function createRecording(params: {
  sessionId: string;
  streamKey?: string | null;
  source: RecordingSource;
  filePath: string;
  mimeType: string;
  sizeBytes: number;
  durationSec?: number | null;
  status?: RecordingStatus;
}): RecordingRecord {
  const id = makeId('rec');
  const now = Date.now();
  const streamKey = params.streamKey || null;
  const durationSec = params.durationSec ?? null;
  const status = params.status ?? 'ready';

  db.prepare(`
    INSERT INTO recordings (id, session_id, stream_key, source, file_path, mime_type, size_bytes, duration_sec, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, params.sessionId, streamKey, params.source, params.filePath, params.mimeType, params.sizeBytes, durationSec, status, now);

  logEvent({
    sessionId: params.sessionId,
    streamKey,
    eventType: params.source === 'srs_dvr' ? 'dvr_recorded' : 'browser_recorded',
    actor: params.source === 'srs_dvr' ? 'srs' : 'platform',
    payload: { recordingId: id, sizeBytes: params.sizeBytes, durationSec, status },
  });

  return {
    id,
    sessionId: params.sessionId,
    streamKey,
    source: params.source,
    url: buildFileUrl(params.filePath),
    mimeType: params.mimeType,
    sizeBytes: params.sizeBytes,
    durationSec,
    status,
    createdAt: now,
  };
}

export function updateRecording(params: {
  id: string;
  filePath?: string;
  mimeType?: string;
  sizeBytes?: number;
  durationSec?: number | null;
  status?: RecordingStatus;
}): RecordingRecord | null {
  const row = db.prepare('SELECT * FROM recordings WHERE id = ?').get(params.id) as Record<string, unknown> | undefined;
  if (!row) return null;

  const filePath = params.filePath ?? String(row.file_path);
  const mimeType = params.mimeType ?? String(row.mime_type);
  const sizeBytes = params.sizeBytes ?? Number(row.size_bytes);
  const durationSec =
    params.durationSec !== undefined
      ? params.durationSec
      : row.duration_sec === null
        ? null
        : Number(row.duration_sec);
  const status = params.status ?? (String(row.status) as RecordingStatus);

  db.prepare(`
    UPDATE recordings
    SET file_path = ?, mime_type = ?, size_bytes = ?, duration_sec = ?, status = ?
    WHERE id = ?
  `).run(filePath, mimeType, sizeBytes, durationSec, status, params.id);

  return {
    id: params.id,
    sessionId: String(row.session_id),
    streamKey: row.stream_key ? String(row.stream_key) : null,
    source: String(row.source) as RecordingSource,
    url: buildFileUrl(filePath),
    mimeType,
    sizeBytes,
    durationSec,
    status,
    createdAt: Number(row.created_at),
  };
}

export function listRecordings(sessionId?: string, limit = 100): RecordingRecord[] {
  const rows = sessionId
    ? (db
        .prepare('SELECT * FROM recordings WHERE session_id = ? ORDER BY created_at DESC LIMIT ?')
        .all(sessionId, limit) as Record<string, unknown>[])
    : (db.prepare('SELECT * FROM recordings ORDER BY created_at DESC LIMIT ?').all(limit) as Record<string, unknown>[]);
  return rows.map(mapRecording);
}

export function listEvents(params: {
  sessionId?: string;
  eventType?: string;
  keyword?: string;
  limit?: number;
}): EventRecord[] {
  const clauses: string[] = [];
  const args: (string | number)[] = [];

  if (params.sessionId) {
    clauses.push('session_id = ?');
    args.push(params.sessionId);
  }
  if (params.eventType) {
    clauses.push('event_type = ?');
    args.push(params.eventType);
  }
  if (params.keyword) {
    clauses.push('(actor LIKE ? OR payload_json LIKE ? OR COALESCE(stream_key, \'\') LIKE ?)');
    const like = `%${params.keyword}%`;
    args.push(like, like, like);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(Math.max(1, params.limit ?? 200), 500);
  args.push(limit);

  const rows = db
    .prepare(`SELECT * FROM events ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...args) as Record<string, unknown>[];
  return rows.map(mapEvent);
}
