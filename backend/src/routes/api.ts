import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { config } from '../config.js';
import {
  ackAiAlert,
  createAiAlert,
  createAiModel,
  createAiRule,
  deleteAiAlert,
  deleteAiModel,
  deleteAiRule,
  getAiModel,
  getAiRule,
  listAiAlerts,
  listAiModels,
  listAiRules,
  resolveModelFilePath,
  updateAiModel,
  updateAiRule,
} from '../services/ai.js';
import {
  ADMIN_COOKIE_NAME,
  MOBILE_COOKIE_NAME,
  buildEffectiveIceServers,
  checkLoginRateLimit,
  clearAuthCookie,
  clearFailedLogins,
  createAdminCookieToken,
  createMobileCookieToken,
  getAdminFromRequest,
  getMobileCookieFromRequest,
  hashSecret,
  recordFailedLogin,
  setAuthCookie,
  verifyAdminCredentials,
} from '../services/auth.js';
import { makeId } from '../services/token.js';
import {
  createAnnotation,
  createFieldStreamAndToken,
  createIntercomStreamAndToken,
  createMessage,
  createPhoto,
  createRecording,
  createSession,
  deleteRecordingById,
  deleteSession,
  deleteStream,
  endSession,
  getFileSessionOwner,
  getSession,
  kickStream,
  listAnnotations,
  listEvents,
  listMessages,
  listPhotos,
  listRecordings,
  listSessions,
  listStreams,
  logEvent,
  renameSession,
  renameStream,
  verifySessionInvite,
} from '../services/session.js';
import { broadcastToAll, broadcastToSession, closeSessionSockets } from '../ws/hub.js';

async function kickSrsClientsByStreamKey(streamKey: string): Promise<number> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    // SRS defaults to returning only 10 clients unless count is specified.
    const resp = await fetch(`${config.srsApiBase}/api/v1/clients/?count=1000`, { signal: controller.signal });
    clearTimeout(timer);
    if (!resp.ok) return 0;
    const json = (await resp.json()) as {
      clients?: Array<{ id?: string; url?: string; publish?: boolean }>;
    };
    const clients = Array.isArray(json.clients) ? json.clients : [];
    let kicked = 0;
    for (const c of clients) {
      if (!c.id || !c.url) continue;
      // Match exact stream segment in URL like /live/f_abc_123
      if (c.url.endsWith(`/${streamKey}`) || c.url.includes(`/${streamKey}?`)) {
        try {
          await fetch(`${config.srsApiBase}/api/v1/clients/${encodeURIComponent(c.id)}`, {
            method: 'DELETE',
          });
          kicked++;
        } catch {
          // ignore individual kick failure
        }
      }
    }
    return kicked;
  } catch {
    return 0;
  }
}

export const apiRouter = Router();

let runtimePublicBaseOverride = config.publicBaseOverride;

function isLoopbackAddress(addr?: string): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function getClientIp(req: Request): string {
  return String(req.ip || req.socket.remoteAddress || 'unknown');
}

function extractInvite(req: Request): string {
  const h = req.headers['x-session-invite'];
  if (typeof h === 'string' && h.trim()) return h.trim();
  const q = req.query.invite;
  if (typeof q === 'string' && q.trim()) return q.trim();
  const b = req.body?.invite;
  if (typeof b === 'string' && b.trim()) return b.trim();
  return '';
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  const admin = getAdminFromRequest(req);
  if (!admin) {
    res.status(401).json({ error: '请先登录指挥台' });
    return;
  }
  next();
}

function authorizeSessionAccess(
  req: Request,
  res: Response,
  sessionIdOrCode: string
): { session: NonNullable<ReturnType<typeof getSession>>; isAdmin: boolean } | null {
  const session = getSession(sessionIdOrCode);
  if (!session) {
    res.status(404).json({ error: '会话不存在' });
    return null;
  }
  if (!config.authEnabled) {
    return { session, isAdmin: true };
  }
  const admin = getAdminFromRequest(req);
  if (admin) {
    return { session, isAdmin: true };
  }
  const invite = extractInvite(req);
  if (verifySessionInvite(session, invite)) {
    const mobToken = createMobileCookieToken(session.id, invite);
    setAuthCookie(res, req, MOBILE_COOKIE_NAME, mobToken, config.publishTokenTtlSec, '/');
    return { session, isAdmin: false };
  }
  const mobCookie = getMobileCookieFromRequest(req);
  if (
    mobCookie &&
    mobCookie.sid === session.id &&
    session.status === 'active' &&
    session.inviteToken &&
    mobCookie.inv === hashSecret(session.inviteToken).slice(0, 16)
  ) {
    return { session, isAdmin: false };
  }
  res.status(403).json({ error: '会话链接无效或已过期，请重新扫码' });
  return null;
}

function getClientConfigPayload(authenticated = true) {
  const effectiveHttpsBase = runtimePublicBaseOverride || config.publicHttpsBase;
  const base = {
    authEnabled: config.authEnabled,
    authenticated,
    iceServers: buildEffectiveIceServers(),
  };
  if (config.authEnabled && !authenticated) {
    return base;
  }
  return {
    ...base,
    candidateIp: config.candidateIp,
    httpPort: config.httpPort,
    httpsPort: config.httpsPort,
    publicHttpBase: config.publicHttpBase,
    publicHttpsBase: effectiveHttpsBase,
    publicBaseOverride: runtimePublicBaseOverride,
    srsRtmpPort: config.srsRtmpPort,
    publishTokenTtlSec: config.publishTokenTtlSec,
    enablePlayAuth: config.enablePlayAuth,
  };
}

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.flv': 'video/x-flv',
  '.mkv': 'video/x-matroska',
};

function sanitizeExt(filename: string, fallback: string, allowed: Set<string>): string {
  const ext = path.extname(filename || '').toLowerCase();
  return allowed.has(ext) ? ext : fallback;
}

const photoUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, config.photosDir),
    filename: (_req, file, cb) => {
      const ext = sanitizeExt(file.originalname, '.jpg', new Set(['.jpg', '.jpeg', '.png', '.webp']));
      cb(null, `${makeId('pho', 6)}${ext}`);
    },
  }),
  limits: { fileSize: 20 * 1024 * 1024 },
});

const recordingUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, config.browserRecordingsDir),
    filename: (_req, file, cb) => {
      const ext = sanitizeExt(file.originalname, '.webm', new Set(['.webm', '.mp4', '.mkv']));
      cb(null, `${makeId('rec', 6)}${ext}`);
    },
  }),
  limits: { fileSize: 500 * 1024 * 1024 },
});

const modelUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, config.modelsDir),
    filename: (_req, _file, cb) => {
      cb(null, `${makeId('onnx', 6)}.onnx`);
    },
  }),
  fileFilter: (_req, file, cb) => {
    if (!/\.onnx$/i.test(file.originalname || '')) {
      cb(new Error('仅支持上传 .onnx 模型文件'));
      return;
    }
    cb(null, true);
  },
  limits: { fileSize: 100 * 1024 * 1024 },
});

function isValidInternalSecret(req: Request): boolean {
  if (!config.srsHookSecret) {
    return isLoopbackAddress(req.socket.remoteAddress);
  }
  const provided = String(req.headers['x-srs-hook-secret'] || req.query.secret || '');
  if (!provided) return false;
  const ha = crypto.createHash('sha256').update(provided).digest();
  const hb = crypto.createHash('sha256').update(config.srsHookSecret).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function parseLabelsInput(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim()).filter(Boolean);
  }
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed.map((x) => String(x).trim()).filter(Boolean);
    } catch {
      // fall through to CSV split
    }
  }
  return trimmed
    .split(/[\r\n,，]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function saveDataUrlImage(dataUrl: string, targetDir: string, prefix: string): string {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl.trim());
  if (!match) {
    throw new Error('INVALID_IMAGE_DATA_URL');
  }
  const mime = match[1];
  const ext = mime === 'image/jpeg' ? '.jpg' : mime === 'image/webp' ? '.webp' : '.png';
  const buf = Buffer.from(match[2], 'base64');
  if (buf.length > 20 * 1024 * 1024) {
    throw new Error('IMAGE_TOO_LARGE');
  }
  const filename = `${makeId(prefix, 6)}${ext}`;
  const absPath = path.join(targetDir, filename);
  fs.writeFileSync(absPath, buf);
  return path.relative(config.dataDir, absPath).replace(/\\/g, '/');
}

// Health check
apiRouter.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'rds-backend',
    timestamp: Date.now(),
    candidateIp: config.candidateIp,
  });
});

// Admin Auth APIs (enforced when AUTH_ENABLED=true in cloud mode)
apiRouter.get('/auth/me', (req, res) => {
  const admin = getAdminFromRequest(req);
  res.json({
    authEnabled: config.authEnabled,
    authenticated: Boolean(admin),
    username: admin?.sub ?? null,
  });
});

apiRouter.post('/auth/login', (req, res) => {
  if (!config.authEnabled) {
    res.json({ ok: true, authEnabled: false, authenticated: true, username: 'local-admin' });
    return;
  }
  const ip = getClientIp(req);
  const rate = checkLoginRateLimit(ip);
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.retryAfterSec));
    res.status(429).json({ error: `登录失败次数过多，请在 ${rate.retryAfterSec} 秒后重试` });
    return;
  }
  const username = typeof req.body?.username === 'string' ? req.body.username : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!verifyAdminCredentials(username, password)) {
    recordFailedLogin(ip);
    logEvent({
      eventType: 'login_failed',
      actor: ip,
      payload: { username: username.slice(0, 32) },
    });
    res.status(401).json({ error: '账号或密码错误' });
    return;
  }
  clearFailedLogins(ip);
  const token = createAdminCookieToken(config.adminUsername);
  setAuthCookie(res, req, ADMIN_COOKIE_NAME, token, config.adminTokenTtlSec, '/');
  logEvent({
    eventType: 'login_success',
    actor: config.adminUsername,
    payload: { ip },
  });
  res.json({ ok: true, authEnabled: true, authenticated: true, username: config.adminUsername });
});

apiRouter.post('/auth/logout', (req, res) => {
  clearAuthCookie(res, req, ADMIN_COOKIE_NAME, '/');
  res.json({ ok: true });
});

// Client configuration
apiRouter.get('/config', (req, res) => {
  const admin = getAdminFromRequest(req);
  res.json(getClientConfigPayload(Boolean(admin)));
});

// Loopback-only control APIs for standalone Windows launcher (tunnel URL hot-update & graceful browser close)
apiRouter.post('/internal/public-url', (req, res) => {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    res.status(403).json({ error: 'forbidden' });
    return;
  }
  const raw = typeof req.body?.url === 'string' ? req.body.url.trim().replace(/\/+$/, '') : '';
  if (raw && !/^https?:\/\/[^/\s]+/i.test(raw)) {
    res.status(400).json({ error: 'invalid url' });
    return;
  }
  runtimePublicBaseOverride = raw;
  const payload = getClientConfigPayload(true);
  broadcastToAll('config:updated', payload, (c) => c.role === 'platform');
  res.json(payload);
});

apiRouter.post('/internal/shutdown', (req, res) => {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    res.status(403).json({ error: 'forbidden' });
    return;
  }
  broadcastToAll('system:shutdown', { reason: 'launcher_exit' });
  res.json({ ok: true });
});

// Query SRS live streams summary (admin only in cloud mode)
apiRouter.get('/srs/streams', requireAdmin, async (_req, res) => {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    // SRS defaults to returning only 10 streams unless count is specified.
    const resp = await fetch(`${config.srsApiBase}/api/v1/streams/?count=1000`, { signal: controller.signal });
    clearTimeout(timer);
    if (!resp.ok) {
      res.json({ reachable: false, streams: [], status: resp.status });
      return;
    }
    const json = (await resp.json()) as { streams?: unknown[] };
    res.json({ reachable: true, streams: Array.isArray(json.streams) ? json.streams : [] });
  } catch (err) {
    res.json({
      reachable: false,
      streams: [],
      error: err instanceof Error ? err.message : 'unreachable',
    });
  }
});

// Sessions
apiRouter.get('/sessions', requireAdmin, (_req, res) => {
  res.json({ sessions: listSessions() });
});

apiRouter.post('/sessions', requireAdmin, (req, res) => {
  const title = typeof req.body?.title === 'string' ? req.body.title : undefined;
  const session = createSession(title);
  res.status(201).json({ session });
});

apiRouter.get('/sessions/:id', (req, res) => {
  const auth = authorizeSessionAccess(req, res, String(req.params.id || ''));
  if (!auth) return;
  const session = auth.isAdmin ? auth.session : { ...auth.session, inviteToken: undefined };
  if (!auth.isAdmin) {
    res.json({ session });
    return;
  }
  res.json({
    session,
    streams: listStreams(session.id),
    messages: listMessages(session.id, 200),
    annotations: listAnnotations(session.id, 50),
    photos: listPhotos(session.id, 100),
    recordings: listRecordings(session.id, 100),
  });
});

apiRouter.post('/sessions/:id/end', requireAdmin, async (req, res) => {
  const ended = endSession(String(req.params.id || ''));
  if (!ended) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }
  const streams = listStreams(ended.id);
  for (const st of streams) {
    await kickSrsClientsByStreamKey(st.streamKey);
  }
  broadcastToSession(ended.id, 'session:ended', ended);
  res.json({ session: ended });
});

apiRouter.patch('/sessions/:id', requireAdmin, (req, res) => {
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  if (!title) {
    res.status(400).json({ error: '会话名称不能为空' });
    return;
  }
  const updated = renameSession(String(req.params.id || ''), title);
  if (!updated) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }
  broadcastToSession(updated.id, 'session:updated', updated);
  res.json({ session: updated });
});

apiRouter.delete('/sessions/:id', requireAdmin, async (req, res) => {
  const result = deleteSession(String(req.params.id || ''));
  if (!result) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }
  for (const sk of result.streamKeys) {
    await kickSrsClientsByStreamKey(sk);
  }
  broadcastToSession(result.deleted.id, 'session:deleted', { id: result.deleted.id });
  closeSessionSockets(result.deleted.id, 4004, 'Session deleted');
  res.json({ ok: true, deletedId: result.deleted.id });
});

// Stream management (rename / kick / delete)
apiRouter.patch('/sessions/:id/streams/:streamKey', requireAdmin, (req, res) => {
  const deviceName = typeof req.body?.deviceName === 'string' ? req.body.deviceName.trim() : '';
  if (!deviceName) {
    res.status(400).json({ error: '视频流名称不能为空' });
    return;
  }
  const updated = renameStream(String(req.params.id || ''), String(req.params.streamKey || ''), deviceName);
  if (!updated) {
    res.status(404).json({ error: '视频流不存在' });
    return;
  }
  broadcastToSession(updated.sessionId, 'stream:status', updated);
  res.json({ stream: updated });
});

apiRouter.post('/sessions/:id/streams/:streamKey/kick', requireAdmin, async (req, res) => {
  const sessionId = String(req.params.id || '');
  const streamKey = String(req.params.streamKey || '');
  const updated = kickStream(sessionId, streamKey);
  if (!updated) {
    res.status(404).json({ error: '视频流不存在' });
    return;
  }
  const kickedCount = await kickSrsClientsByStreamKey(streamKey);
  broadcastToSession(updated.sessionId, 'stream:status', updated);
  broadcastToSession(updated.sessionId, 'stream:kicked', { streamKey });
  res.json({ stream: updated, kickedCount });
});

apiRouter.delete('/sessions/:id/streams/:streamKey', requireAdmin, async (req, res) => {
  const session = getSession(String(req.params.id || ''));
  if (!session) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }
  const streamKey = String(req.params.streamKey || '');
  const ok = deleteStream(session.id, streamKey);
  if (!ok) {
    res.status(404).json({ error: '视频流不存在' });
    return;
  }
  await kickSrsClientsByStreamKey(streamKey);
  broadcastToSession(session.id, 'stream:deleted', { streamKey });
  res.json({ ok: true, streamKey });
});

// Join session & issue WHIP publish token for field phone or ffmpeg test stream
apiRouter.post('/sessions/:id/join', (req, res) => {
  const auth = authorizeSessionAccess(req, res, String(req.params.id || ''));
  if (!auth) return;
  const deviceName = typeof req.body?.deviceName === 'string' ? req.body.deviceName : undefined;
  const requestedStreamKey = typeof req.body?.streamKey === 'string' ? req.body.streamKey : undefined;
  try {
    const result = createFieldStreamAndToken({
      sessionId: auth.session.id,
      deviceName,
      requestedStreamKey,
    });
    const session = auth.isAdmin ? auth.session : { ...auth.session, inviteToken: undefined };
    broadcastToSession(auth.session.id, 'stream:status', result.stream);
    const inviteQs =
      config.authEnabled && auth.session.inviteToken
        ? `&invite=${encodeURIComponent(auth.session.inviteToken)}`
        : '';
    res.json({
      session,
      ...result,
      wsPath: `/ws?sessionId=${encodeURIComponent(auth.session.id)}&role=mobile&streamKey=${encodeURIComponent(result.stream.streamKey)}&name=${encodeURIComponent(result.stream.deviceName)}${inviteQs}`,
      ffmpegCommand: `ffmpeg -re -f lavfi -i testsrc=size=1280x720:rate=25 -f lavfi -i sine=frequency=1000:sample_rate=48000 -c:v libx264 -profile:v baseline -preset veryfast -tune zerolatency -pix_fmt yuv420p -g 50 -c:a aac -ar 48000 -b:a 96k -f flv "${result.rtmpUrl}"`,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'JOIN_FAILED';
    if (msg === 'SESSION_NOT_FOUND') {
      res.status(404).json({ error: '会话不存在' });
      return;
    }
    if (msg === 'SESSION_ENDED') {
      res.status(409).json({ error: '会话已结束，无法加入推流' });
      return;
    }
    res.status(500).json({ error: msg });
  }
});

// Issue intercom audio-only WHIP publish token for platform commander
apiRouter.post('/sessions/:id/intercom/token', requireAdmin, (req, res) => {
  try {
    const result = createIntercomStreamAndToken(String(req.params.id || ''));
    res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'INTERCOM_TOKEN_FAILED';
    if (msg === 'SESSION_NOT_FOUND') {
      res.status(404).json({ error: '会话不存在' });
      return;
    }
    if (msg === 'SESSION_ENDED') {
      res.status(409).json({ error: '会话已结束' });
      return;
    }
    res.status(500).json({ error: msg });
  }
});

// Messages (REST fallback + persistence)
apiRouter.get('/sessions/:id/messages', (req, res) => {
  const auth = authorizeSessionAccess(req, res, String(req.params.id || ''));
  if (!auth) return;
  res.json({ messages: listMessages(auth.session.id, 300) });
});

apiRouter.post('/sessions/:id/messages', (req, res) => {
  const auth = authorizeSessionAccess(req, res, String(req.params.id || ''));
  if (!auth) return;
  const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
  if (!content) {
    res.status(400).json({ error: '消息内容不能为空' });
    return;
  }
  const sender = !auth.isAdmin || req.body?.sender === 'mobile' ? 'mobile' : 'platform';
  const senderName =
    typeof req.body?.senderName === 'string' ? req.body.senderName : sender === 'platform' ? '指挥台' : '现场手机';
  const message = createMessage({ sessionId: auth.session.id, sender, senderName, content });
  broadcastToSession(auth.session.id, 'message:new', message);
  res.status(201).json({ message });
});

// Annotations (push screenshot with vector arrows/text between platform and mobile)
apiRouter.get('/sessions/:id/annotations', (req, res) => {
  const auth = authorizeSessionAccess(req, res, String(req.params.id || ''));
  if (!auth) return;
  res.json({ annotations: listAnnotations(auth.session.id, 100) });
});

apiRouter.post('/sessions/:id/annotations', (req, res) => {
  const auth = authorizeSessionAccess(req, res, String(req.params.id || ''));
  if (!auth) return;
  const imageDataUrl = typeof req.body?.imageDataUrl === 'string' ? req.body.imageDataUrl : '';
  const baseImageDataUrl = typeof req.body?.baseImageDataUrl === 'string' ? req.body.baseImageDataUrl : '';
  if (!imageDataUrl) {
    res.status(400).json({ error: '缺少标注截图数据' });
    return;
  }
  try {
    const imagePath = saveDataUrlImage(imageDataUrl, config.annotationsDir, 'ann');
    const baseImagePath = baseImageDataUrl
      ? saveDataUrlImage(baseImageDataUrl, config.annotationsDir, 'ann_base')
      : null;
    const shapesJson =
      typeof req.body?.shapes === 'string' ? req.body.shapes : JSON.stringify(req.body?.shapes ?? []);
    const authorRole = !auth.isAdmin || req.body?.authorRole === 'mobile' ? 'mobile' : 'platform';
    const authorName =
      typeof req.body?.authorName === 'string' && req.body.authorName.trim()
        ? req.body.authorName.trim()
        : authorRole === 'mobile'
          ? '现场手机'
          : '指挥台';
    const annotation = createAnnotation({
      sessionId: auth.session.id,
      streamKey: typeof req.body?.streamKey === 'string' ? req.body.streamKey : null,
      authorRole,
      authorName,
      title: typeof req.body?.title === 'string' ? req.body.title : authorRole === 'mobile' ? '现场标注反馈' : '远程标注',
      imagePath,
      baseImagePath,
      shapesJson,
      textNote: typeof req.body?.textNote === 'string' ? req.body.textNote : '',
    });
    broadcastToSession(auth.session.id, 'annotation:new', annotation);
    res.status(201).json({ annotation });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'ANNOTATION_FAILED';
    res.status(400).json({ error: msg });
  }
});

// Photos uploaded from mobile
apiRouter.get('/sessions/:id/photos', (req, res) => {
  const auth = authorizeSessionAccess(req, res, String(req.params.id || ''));
  if (!auth) return;
  res.json({ photos: listPhotos(auth.session.id, 100) });
});

apiRouter.post('/sessions/:id/photos', photoUpload.single('photo'), (req, res) => {
  const auth = authorizeSessionAccess(req, res, String(req.params.id || ''));
  if (!auth) {
    if (req.file?.path) fs.unlinkSync(req.file.path);
    return;
  }
  if (!req.file) {
    res.status(400).json({ error: '请上传 photo 图片文件' });
    return;
  }
  const relPath = path.relative(config.dataDir, req.file.path).replace(/\\/g, '/');
  const photo = createPhoto({
    sessionId: auth.session.id,
    streamKey: typeof req.body?.streamKey === 'string' ? req.body.streamKey : null,
    deviceName: typeof req.body?.deviceName === 'string' ? req.body.deviceName : '现场手机',
    filePath: relPath,
    note: typeof req.body?.note === 'string' ? req.body.note : '',
  });
  broadcastToSession(auth.session.id, 'photo:new', photo);
  res.status(201).json({ photo });
});

// Recordings (SRS DVR + browser MediaRecorder uploads, admin only in cloud mode)
apiRouter.get('/recordings', requireAdmin, (req, res) => {
  const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : undefined;
  if (sessionId) {
    const session = getSession(sessionId);
    if (!session) {
      res.status(404).json({ error: 'Session not found' });
      return;
    }
    res.json({ recordings: listRecordings(session.id, 200) });
    return;
  }
  res.json({ recordings: listRecordings(undefined, 200) });
});

apiRouter.get('/sessions/:id/recordings', requireAdmin, (req, res) => {
  const session = getSession(String(req.params.id || ''));
  if (!session) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }
  res.json({ recordings: listRecordings(session.id, 200) });
});

apiRouter.post('/sessions/:id/recordings/upload', requireAdmin, recordingUpload.single('file'), (req, res) => {
  const session = getSession(String(req.params.id || ''));
  if (!session) {
    if (req.file?.path) fs.unlinkSync(req.file.path);
    res.status(404).json({ error: 'Session not found' });
    return;
  }
  if (!req.file) {
    res.status(400).json({ error: '请上传 file 录制文件' });
    return;
  }
  const relPath = `recordings/${path.relative(config.recordingsDir, req.file.path).replace(/\\/g, '/')}`;
  const durationRaw = Number(req.body?.durationSec ?? req.headers['x-duration-sec']);
  const durationSec = Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : null;
  const streamKey =
    typeof req.body?.streamKey === 'string' && req.body.streamKey.trim()
      ? req.body.streamKey.trim()
      : null;

  const recording = createRecording({
    sessionId: session.id,
    streamKey,
    source: 'browser',
    filePath: relPath,
    mimeType: req.file.mimetype || MIME_BY_EXT[path.extname(req.file.filename).toLowerCase()] || 'video/webm',
    sizeBytes: req.file.size,
    durationSec,
    status: 'ready',
  });
  broadcastToSession(session.id, 'recording:new', recording);
  res.status(201).json({ recording });
});

apiRouter.delete('/recordings/:id', requireAdmin, (req, res) => {
  const deleted = deleteRecordingById(String(req.params.id || ''));
  if (!deleted) {
    res.status(404).json({ error: '录像不存在' });
    return;
  }
  broadcastToSession(deleted.sessionId, 'recording:deleted', { id: deleted.id });
  res.json({ ok: true, deletedId: deleted.id });
});

apiRouter.post('/recordings/batch-delete', requireAdmin, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((x: unknown) => String(x)).filter(Boolean) : [];
  if (ids.length === 0) {
    res.status(400).json({ error: '请先选择要删除的录像' });
    return;
  }
  const deletedIds: string[] = [];
  for (const id of ids.slice(0, 200)) {
    const deleted = deleteRecordingById(id);
    if (deleted) {
      deletedIds.push(deleted.id);
      broadcastToSession(deleted.sessionId, 'recording:deleted', { id: deleted.id });
    }
  }
  res.json({ ok: true, deletedIds, deletedCount: deletedIds.length });
});

// Operation audit events (admin only in cloud mode)
apiRouter.get('/events', requireAdmin, (req, res) => {
  const sessionIdRaw = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : undefined;
  const sessionId = sessionIdRaw ? (getSession(sessionIdRaw)?.id ?? sessionIdRaw) : undefined;
  const eventType = typeof req.query.eventType === 'string' ? req.query.eventType.trim() : undefined;
  const keyword = typeof req.query.keyword === 'string' ? req.query.keyword.trim() : undefined;
  const limit = req.query.limit ? Number(req.query.limit) : 200;
  res.json({ events: listEvents({ sessionId, eventType, keyword, limit }) });
});

// Record custom client-side audit note (admin only in cloud mode)
apiRouter.post('/sessions/:id/events', requireAdmin, (req, res) => {
  const session = getSession(String(req.params.id || ''));
  if (!session) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }
  const eventType = typeof req.body?.eventType === 'string' ? req.body.eventType.slice(0, 64) : 'custom';
  const actor = typeof req.body?.actor === 'string' ? req.body.actor.slice(0, 48) : 'platform';
  const evt = logEvent({
    sessionId: session.id,
    streamKey: typeof req.body?.streamKey === 'string' ? req.body.streamKey : null,
    eventType,
    actor,
    payload: typeof req.body?.payload === 'object' && req.body.payload !== null ? req.body.payload : {},
  });
  broadcastToSession(session.id, 'event:new', evt);
  res.status(201).json({ event: evt });
});

// ======================== AI Video Supervision APIs ========================
apiRouter.get('/ai/models', requireAdmin, (_req, res) => {
  res.json({ models: listAiModels() });
});

apiRouter.post('/ai/models', requireAdmin, modelUpload.single('model'), (req, res) => {
  if (!req.file) {
    res.status(400).json({ error: '请选择要上传的 .onnx 模型文件' });
    return;
  }
  const name = typeof req.body?.name === 'string' && req.body.name.trim()
    ? req.body.name.trim()
    : path.basename(req.file.originalname || req.file.filename, '.onnx');
  const labels = parseLabelsInput(req.body?.labels);
  try {
    const model = createAiModel({
      name,
      description: typeof req.body?.description === 'string' ? req.body.description : '',
      modelType: req.body?.modelType,
      fileName: req.file.filename,
      sizeBytes: req.file.size,
      inputSize: req.body?.inputSize ? Number(req.body.inputSize) : 640,
      labels: labels.length ? labels : ['object'],
      defaultConf: req.body?.defaultConf ? Number(req.body.defaultConf) : 0.35,
      defaultIou: req.body?.defaultIou ? Number(req.body.defaultIou) : 0.45,
    });
    broadcastToAll('ai:config-updated', { kind: 'model', action: 'created', id: model.id }, (c) => c.role === 'platform');
    res.status(201).json({ model });
  } catch (err) {
    try {
      fs.unlinkSync(req.file.path);
    } catch {
      // ignore cleanup error
    }
    res.status(400).json({ error: err instanceof Error ? err.message : '模型创建失败' });
  }
});

apiRouter.patch('/ai/models/:id', requireAdmin, (req, res) => {
  const updated = updateAiModel(String(req.params.id || ''), {
    name: typeof req.body?.name === 'string' ? req.body.name : undefined,
    description: typeof req.body?.description === 'string' ? req.body.description : undefined,
    modelType: req.body?.modelType,
    inputSize: req.body?.inputSize !== undefined ? Number(req.body.inputSize) : undefined,
    labels: req.body?.labels !== undefined ? parseLabelsInput(req.body.labels) : undefined,
    defaultConf: req.body?.defaultConf !== undefined ? Number(req.body.defaultConf) : undefined,
    defaultIou: req.body?.defaultIou !== undefined ? Number(req.body.defaultIou) : undefined,
    enabled: req.body?.enabled !== undefined ? Boolean(req.body.enabled) : undefined,
  });
  if (!updated) {
    res.status(404).json({ error: '模型不存在' });
    return;
  }
  broadcastToAll('ai:config-updated', { kind: 'model', action: 'updated', id: updated.id }, (c) => c.role === 'platform');
  res.json({ model: updated });
});

apiRouter.delete('/ai/models/:id', requireAdmin, (req, res) => {
  const deleted = deleteAiModel(String(req.params.id || ''));
  if (!deleted) {
    res.status(404).json({ error: '模型不存在' });
    return;
  }
  broadcastToAll('ai:config-updated', { kind: 'model', action: 'deleted', id: deleted.id }, (c) => c.role === 'platform');
  res.json({ ok: true, deletedId: deleted.id });
});

apiRouter.get('/ai/models/:id/file', requireAdmin, (req, res) => {
  const model = getAiModel(String(req.params.id || ''));
  if (!model) {
    res.status(404).json({ error: '模型不存在' });
    return;
  }
  const abs = resolveModelFilePath(model.fileName);
  if (!abs || !fs.existsSync(abs)) {
    res.status(404).json({ error: '模型文件未找到，请确认服务端 models/ 目录已放置该 .onnx 文件' });
    return;
  }
  const stat = fs.statSync(abs);
  const etag = `"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'private, max-age=604800');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.headers['if-none-match'] === etag) {
    res.status(304).end();
    return;
  }
  const stream = fs.createReadStream(abs);
  res.on('close', () => stream.destroy());
  stream.on('error', () => {
    if (!res.headersSent) res.status(500).end();
    else res.end();
  });
  stream.pipe(res);
});

apiRouter.get('/ai/rules', requireAdmin, (req, res) => {
  const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId.trim()
    ? req.query.sessionId.trim()
    : undefined;
  res.json({ rules: listAiRules(sessionId) });
});

apiRouter.post('/ai/rules', requireAdmin, (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const modelId = typeof req.body?.modelId === 'string' ? req.body.modelId.trim() : '';
  if (!name || !modelId) {
    res.status(400).json({ error: '规则名称与关联模型不能为空' });
    return;
  }
  try {
    const rule = createAiRule({
      name,
      sessionId: typeof req.body?.sessionId === 'string' ? req.body.sessionId.trim() || null : null,
      streamKey: typeof req.body?.streamKey === 'string' ? req.body.streamKey.trim() || null : null,
      modelId,
      targetClasses: Array.isArray(req.body?.targetClasses) ? req.body.targetClasses : [],
      roiPolygons: req.body?.roiPolygons,
      confThreshold: req.body?.confThreshold !== undefined ? Number(req.body.confThreshold) : undefined,
      iouThreshold: req.body?.iouThreshold !== undefined ? Number(req.body.iouThreshold) : undefined,
      sampleIntervalMs: req.body?.sampleIntervalMs !== undefined ? Number(req.body.sampleIntervalMs) : undefined,
      cooldownSec: req.body?.cooldownSec !== undefined ? Number(req.body.cooldownSec) : undefined,
      notifyMobile: Boolean(req.body?.notifyMobile),
      enabled: req.body?.enabled !== undefined ? Boolean(req.body.enabled) : true,
    });
    broadcastToAll('ai:config-updated', { kind: 'rule', action: 'created', id: rule.id }, (c) => c.role === 'platform');
    res.status(201).json({ rule });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : '创建规则失败' });
  }
});

apiRouter.patch('/ai/rules/:id', requireAdmin, (req, res) => {
  try {
    const updated = updateAiRule(String(req.params.id || ''), {
      name: typeof req.body?.name === 'string' ? req.body.name : undefined,
      sessionId: req.body?.sessionId !== undefined ? (req.body.sessionId ? String(req.body.sessionId) : null) : undefined,
      streamKey: req.body?.streamKey !== undefined ? (req.body.streamKey ? String(req.body.streamKey) : null) : undefined,
      modelId: typeof req.body?.modelId === 'string' ? req.body.modelId : undefined,
      targetClasses: Array.isArray(req.body?.targetClasses) ? req.body.targetClasses : undefined,
      roiPolygons: req.body?.roiPolygons !== undefined ? req.body.roiPolygons : undefined,
      confThreshold: req.body?.confThreshold !== undefined ? Number(req.body.confThreshold) : undefined,
      iouThreshold: req.body?.iouThreshold !== undefined ? Number(req.body.iouThreshold) : undefined,
      sampleIntervalMs: req.body?.sampleIntervalMs !== undefined ? Number(req.body.sampleIntervalMs) : undefined,
      cooldownSec: req.body?.cooldownSec !== undefined ? Number(req.body.cooldownSec) : undefined,
      notifyMobile: req.body?.notifyMobile !== undefined ? Boolean(req.body.notifyMobile) : undefined,
      enabled: req.body?.enabled !== undefined ? Boolean(req.body.enabled) : undefined,
    });
    if (!updated) {
      res.status(404).json({ error: '规则不存在' });
      return;
    }
    broadcastToAll('ai:config-updated', { kind: 'rule', action: 'updated', id: updated.id }, (c) => c.role === 'platform');
    res.json({ rule: updated });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : '更新规则失败' });
  }
});

apiRouter.delete('/ai/rules/:id', requireAdmin, (req, res) => {
  const id = String(req.params.id || '');
  const ok = deleteAiRule(id);
  if (!ok) {
    res.status(404).json({ error: '规则不存在' });
    return;
  }
  broadcastToAll('ai:config-updated', { kind: 'rule', action: 'deleted', id }, (c) => c.role === 'platform');
  res.json({ ok: true, deletedId: id });
});

function handleCreateAlert(req: Request, res: Response, source: 'browser' | 'worker'): void {
  const label = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
  if (!label) {
    res.status(400).json({ error: '缺少告警类别 label' });
    return;
  }
  const sessionId = typeof req.body?.sessionId === 'string' && req.body.sessionId.trim()
    ? req.body.sessionId.trim()
    : null;
  const streamKey = typeof req.body?.streamKey === 'string' && req.body.streamKey.trim()
    ? req.body.streamKey.trim()
    : null;
  const rule = typeof req.body?.ruleId === 'string' ? getAiRule(req.body.ruleId) : null;
  const model = rule ? getAiModel(rule.modelId) : (typeof req.body?.modelId === 'string' ? getAiModel(req.body.modelId) : null);

  let snapshotPath: string | null = null;
  if (typeof req.body?.snapshotDataUrl === 'string' && req.body.snapshotDataUrl.trim()) {
    try {
      snapshotPath = saveDataUrlImage(req.body.snapshotDataUrl, config.alertsDir, 'alt');
    } catch {
      snapshotPath = null;
    }
  }

  const alert = createAiAlert({
    sessionId,
    streamKey,
    ruleId: rule?.id ?? (typeof req.body?.ruleId === 'string' ? req.body.ruleId : null),
    ruleName: rule?.name ?? (typeof req.body?.ruleName === 'string' ? req.body.ruleName : ''),
    modelId: model?.id ?? (typeof req.body?.modelId === 'string' ? req.body.modelId : null),
    modelName: model?.name ?? (typeof req.body?.modelName === 'string' ? req.body.modelName : ''),
    label,
    confidence: Number(req.body?.confidence || 0),
    box: req.body?.box && typeof req.body.box === 'object' ? req.body.box : null,
    snapshotPath,
    source,
  });

  if (sessionId) {
    broadcastToSession(sessionId, 'ai:alert', alert, (c) => c.role === 'platform');
    if (rule?.notifyMobile) {
      broadcastToSession(
        sessionId,
        'ai:alert',
        { id: alert.id, label: alert.label, ruleName: alert.ruleName, confidence: alert.confidence, createdAt: alert.createdAt },
        (c) => c.role === 'mobile' && (!streamKey || !c.streamKey || c.streamKey === streamKey)
      );
    }
  } else {
    broadcastToAll('ai:alert', alert, (c) => c.role === 'platform');
  }
  res.status(201).json({ alert });
}

apiRouter.get('/ai/alerts', requireAdmin, (req, res) => {
  const sessionId = typeof req.query.sessionId === 'string' && req.query.sessionId.trim()
    ? req.query.sessionId.trim()
    : undefined;
  const status = req.query.status === 'new' || req.query.status === 'ack' ? req.query.status : undefined;
  const limit = req.query.limit ? Number(req.query.limit) : 120;
  res.json({ alerts: listAiAlerts({ sessionId, status, limit }) });
});

apiRouter.post('/ai/alerts', requireAdmin, (req, res) => {
  handleCreateAlert(req, res, 'browser');
});

apiRouter.patch('/ai/alerts/:id/ack', requireAdmin, (req, res) => {
  const updated = ackAiAlert(String(req.params.id || ''));
  if (!updated) {
    res.status(404).json({ error: '告警不存在' });
    return;
  }
  broadcastToAll('ai:alert-updated', updated, (c) => c.role === 'platform');
  res.json({ alert: updated });
});

apiRouter.delete('/ai/alerts/:id', requireAdmin, (req, res) => {
  const deleted = deleteAiAlert(String(req.params.id || ''));
  if (!deleted) {
    res.status(404).json({ error: '告警不存在' });
    return;
  }
  broadcastToAll('ai:alert-deleted', { id: deleted.id }, (c) => c.role === 'platform');
  res.json({ ok: true, deletedId: deleted.id });
});

apiRouter.post('/ai/alerts/batch-delete', requireAdmin, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map((x: unknown) => String(x)).filter(Boolean) : [];
  if (ids.length === 0) {
    res.status(400).json({ error: '请先选择要删除的告警' });
    return;
  }
  const deletedIds: string[] = [];
  for (const id of ids.slice(0, 300)) {
    const deleted = deleteAiAlert(id);
    if (deleted) {
      deletedIds.push(deleted.id);
      broadcastToAll('ai:alert-deleted', { id: deleted.id }, (c) => c.role === 'platform');
    }
  }
  res.json({ ok: true, deletedIds, deletedCount: deletedIds.length });
});

// Internal APIs for optional headless Python ai-worker (blocked externally by Caddy/Nginx)
apiRouter.get('/internal/ai/runtime-config', (req, res) => {
  if (!isValidInternalSecret(req)) {
    res.status(403).json({ error: 'forbidden' });
    return;
  }
  const models = listAiModels().filter((m) => m.enabled && m.fileExists);
  const rules = listAiRules().filter((r) => r.enabled);
  const activeSessions = listSessions().filter((s) => s.status === 'active');
  const liveStreams: Array<{ sessionId: string; streamKey: string; deviceName: string; rtmpUrl: string }> = [];
  for (const s of activeSessions) {
    for (const st of listStreams(s.id)) {
      if (st.role === 'field' && st.status === 'live') {
        liveStreams.push({
          sessionId: s.id,
          streamKey: st.streamKey,
          deviceName: st.deviceName,
          rtmpUrl: `rtmp://srs:${config.srsRtmpPort}/${st.app}/${st.streamKey}`,
        });
      }
    }
  }
  res.json({ models, rules, liveStreams });
});

apiRouter.post('/internal/ai/alerts', (req, res) => {
  if (!isValidInternalSecret(req)) {
    res.status(403).json({ error: 'forbidden' });
    return;
  }
  handleCreateAlert(req, res, 'worker');
});

// Safe static file serving with HTTP Range support (for MP4/WebM playback seeking)
apiRouter.use('/files', (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.status(405).end();
    return;
  }
  let decodedPath = '';
  try {
    decodedPath = decodeURIComponent(req.path || '');
  } catch {
    res.status(400).json({ error: 'Invalid path' });
    return;
  }
  const rel = decodedPath.replace(/^\/+/, '');
  const parts = rel.split(/[\\/]/);
  const topSegment = parts[0] || '';
  const subRel = parts.slice(1).join('/');
  const rootMap: Record<string, string> = {
    photos: config.photosDir,
    annotations: config.annotationsDir,
    recordings: config.recordingsDir,
    alerts: config.alertsDir,
  };
  const rootDir = rootMap[topSegment];
  if (!rootDir || !subRel) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  const absPath = path.resolve(rootDir, subRel);
  if (!absPath.startsWith(rootDir + path.sep)) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  // Enforce authentication & per-session isolation on media files when AUTH_ENABLED=true
  if (config.authEnabled) {
    const admin = getAdminFromRequest(req);
    if (!admin) {
      // Recordings and AI alert snapshots are admin-only
      if (topSegment === 'recordings' || topSegment === 'alerts') {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const ownerSessionId = getFileSessionOwner(rel.replace(/\\/g, '/'));
      if (!ownerSessionId) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
      const ownerSession = getSession(ownerSessionId);
      const mobCookie = getMobileCookieFromRequest(req);
      const inviteParam = extractInvite(req);
      const inviteOk = ownerSession ? verifySessionInvite(ownerSession, inviteParam) : false;
      const cookieOk =
        Boolean(ownerSession) &&
        Boolean(mobCookie) &&
        mobCookie!.sid === ownerSession!.id &&
        ownerSession!.status === 'active' &&
        Boolean(ownerSession!.inviteToken) &&
        mobCookie!.inv === hashSecret(ownerSession!.inviteToken!).slice(0, 16);
      if (!inviteOk && !cookieOk) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
    }
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
    if (!stat.isFile()) {
      res.status(404).json({ error: 'File not found' });
      return;
    }
  } catch {
    res.status(404).json({ error: 'File not found' });
    return;
  }

  const ext = path.extname(absPath).toLowerCase();
  const contentType = MIME_BY_EXT[ext] || 'application/octet-stream';
  const total = stat.size;
  const range = req.headers.range;

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', contentType);
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const streamFile = (opts?: { start: number; end: number }) => {
    const fileStream = fs.createReadStream(absPath, opts);
    // Destroy read stream only if client aborted before response completed (prevents FD leaks & premature cutoff)
    res.on('close', () => {
      if (!res.writableEnded) fileStream.destroy();
    });
    fileStream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    fileStream.pipe(res);
  };

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      return;
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), total - 1) : total - 1;
    if (start >= total || start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      return;
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
    res.setHeader('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    streamFile({ start, end });
    return;
  }

  res.setHeader('Content-Length', String(total));
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  streamFile();
});
