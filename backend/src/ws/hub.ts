import type { Server } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import type { ClientRole, DeviceTelemetry, WsEnvelope } from '../types.js';
import {
  ADMIN_COOKIE_NAME,
  MOBILE_COOKIE_NAME,
  hashSecret,
  parseCookies,
  verifyAdminCookieToken,
  verifyMobileCookieToken,
} from '../services/auth.js';
import { config } from '../config.js';
import {
  buildSignedWhepUrl,
  createMessage,
  getSession,
  listAnnotations,
  listMessages,
  listPhotos,
  listStreams,
  logEvent,
  verifySessionInvite,
} from '../services/session.js';

interface ConnectedClient {
  ws: WebSocket;
  sessionId: string;
  role: ClientRole;
  clientId: string | null;
  streamKey: string | null;
  name: string;
  connectedAt: number;
  isAlive: boolean;
  msgWindowStart: number;
  msgCount: number;
}

const rooms = new Map<string, Set<ConnectedClient>>();
let wss: WebSocketServer | null = null;

function sendJson(ws: WebSocket, envelope: WsEnvelope): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(envelope));
  }
}

export function broadcastToSession<T = unknown>(
  sessionId: string,
  type: string,
  data: T,
  filter?: (client: ConnectedClient) => boolean
): void {
  const room = rooms.get(sessionId);
  if (!room || room.size === 0) return;
  const envelope: WsEnvelope<T> = { type, sessionId, ts: Date.now(), data };
  const payload = JSON.stringify(envelope);
  for (const client of room) {
    if (client.ws.readyState !== WebSocket.OPEN) continue;
    if (filter && !filter(client)) continue;
    client.ws.send(payload);
  }
}

export function broadcastToAll<T = unknown>(
  type: string,
  data: T,
  filter?: (client: ConnectedClient) => boolean
): void {
  for (const [sessionId, room] of rooms.entries()) {
    const envelope: WsEnvelope<T> = { type, sessionId, ts: Date.now(), data };
    const payload = JSON.stringify(envelope);
    for (const client of room) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (filter && !filter(client)) continue;
      client.ws.send(payload);
    }
  }
}

function getPresence(sessionId: string): {
  platformCount: number;
  mobileCount: number;
  clients: Array<{ role: ClientRole; streamKey: string | null; name: string }>;
} {
  const room = rooms.get(sessionId);
  if (!room) return { platformCount: 0, mobileCount: 0, clients: [] };
  const seenPlatforms = new Set<string>();
  const seenMobiles = new Set<string>();
  const clients: Array<{ role: ClientRole; streamKey: string | null; name: string }> = [];
  let anonIdx = 0;
  for (const c of room) {
    if (c.ws.readyState !== WebSocket.OPEN) continue;
    const key = c.clientId || `anon_${anonIdx++}`;
    if (c.role === 'platform') {
      if (seenPlatforms.has(key)) continue;
      seenPlatforms.add(key);
    } else {
      if (seenMobiles.has(key)) continue;
      seenMobiles.add(key);
    }
    clients.push({ role: c.role, streamKey: c.streamKey, name: c.name });
  }
  return { platformCount: seenPlatforms.size, mobileCount: seenMobiles.size, clients };
}

export function closeSessionSockets(sessionId: string, code = 4004, reason = 'Session closed'): void {
  const room = rooms.get(sessionId);
  if (!room) return;
  for (const c of Array.from(room)) {
    try {
      c.ws.close(code, reason);
    } catch {
      // ignore
    }
  }
  rooms.delete(sessionId);
}

function handleIncomingMessage(client: ConnectedClient, raw: string): void {
  let parsed: { type?: string; data?: Record<string, unknown> };
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }

  const type = String(parsed.type || '');
  const data = parsed.data || {};

  if (type === 'ping') {
    sendJson(client.ws, {
      type: 'pong',
      sessionId: client.sessionId,
      ts: Date.now(),
      data: { clientTs: data.clientTs ?? null },
    });
    return;
  }

  if (type === 'message:send') {
    const content = typeof data.content === 'string' ? data.content.trim() : '';
    if (!content) return;
    const senderName =
      typeof data.senderName === 'string' && data.senderName.trim() ? data.senderName.trim() : client.name;
    const msg = createMessage({
      sessionId: client.sessionId,
      sender: client.role,
      senderName,
      content,
    });
    broadcastToSession(client.sessionId, 'message:new', msg);
    return;
  }

  if (type === 'annotation:clear' && client.role === 'platform') {
    const evt = logEvent({
      sessionId: client.sessionId,
      streamKey: typeof data.streamKey === 'string' ? data.streamKey : null,
      eventType: 'annotation_cleared',
      actor: client.name,
      payload: {},
    });
    broadcastToSession(client.sessionId, 'annotation:clear', {
      clearedBy: client.name,
      streamKey: typeof data.streamKey === 'string' ? data.streamKey : null,
    });
    broadcastToSession(client.sessionId, 'event:new', evt);
    return;
  }

  if (type === 'intercom:notify' && client.role === 'platform') {
    const active = Boolean(data.active);
    const streamKey = typeof data.streamKey === 'string' ? data.streamKey : '';
    if (!streamKey) return;
    const evt = logEvent({
      sessionId: client.sessionId,
      streamKey,
      eventType: active ? 'intercom_started' : 'intercom_stopped',
      actor: client.name,
      payload: { streamKey, active },
    });
    broadcastToSession(client.sessionId, 'intercom:state', {
      active,
      streamKey,
      whepUrl: buildSignedWhepUrl(client.sessionId, 'live', streamKey),
    });
    broadcastToSession(client.sessionId, 'event:new', evt);
    return;
  }

  if (type === 'stream:republish' && client.role === 'platform') {
    const streamKey = typeof data.streamKey === 'string' ? data.streamKey : '';
    broadcastToSession(
      client.sessionId,
      'stream:republish',
      { streamKey, requestedBy: client.name },
      (c) => c.role === 'mobile' && (!streamKey || !c.streamKey || c.streamKey === streamKey)
    );
    return;
  }

  if (type === 'device:telemetry' && client.role === 'mobile') {
    const telemetry: DeviceTelemetry = {
      streamKey: typeof data.streamKey === 'string' ? data.streamKey : client.streamKey || '',
      connectionState: typeof data.connectionState === 'string' ? data.connectionState : 'unknown',
      cameraFacing: typeof data.cameraFacing === 'string' ? data.cameraFacing : undefined,
      micMuted: typeof data.micMuted === 'boolean' ? data.micMuted : undefined,
      torchOn: typeof data.torchOn === 'boolean' ? data.torchOn : undefined,
      rttMs: typeof data.rttMs === 'number' ? data.rttMs : null,
      resolution: typeof data.resolution === 'string' ? data.resolution : undefined,
    };
    broadcastToSession(client.sessionId, 'device:telemetry', telemetry, (c) => c.role === 'platform');
  }
}

export function attachWebSocketServer(server: Server): WebSocketServer {
  if (!wss) {
    // Cap incoming signaling frame size to 256 KB (WS never carries media bytes)
    wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
    wss.on('connection', (ws, req) => {
      const reqUrl = new URL(req.url || '/ws', 'http://127.0.0.1');
      const sessionIdParam = reqUrl.searchParams.get('sessionId') || '';
      const roleParam = reqUrl.searchParams.get('role') === 'mobile' ? 'mobile' : 'platform';
      const streamKey = reqUrl.searchParams.get('streamKey') || null;
      const clientIdRaw = (reqUrl.searchParams.get('clientId') || '').trim().slice(0, 64);
      const clientId = clientIdRaw || null;
      const defaultName = roleParam === 'platform' ? '指挥台' : '现场手机';
      const name = (reqUrl.searchParams.get('name') || defaultName).slice(0, 48);

      const session = getSession(sessionIdParam);
      if (!session) {
        ws.close(4004, 'Session not found');
        return;
      }

      if (config.authEnabled) {
        const cookies = parseCookies(req.headers.cookie);
        if (roleParam === 'platform') {
          if (!verifyAdminCookieToken(cookies[ADMIN_COOKIE_NAME])) {
            ws.close(4001, 'Unauthorized');
            return;
          }
        } else {
          const inviteParam = reqUrl.searchParams.get('invite') || '';
          const mobCookie = verifyMobileCookieToken(cookies[MOBILE_COOKIE_NAME]);
          const inviteOk = verifySessionInvite(session, inviteParam);
          const cookieOk =
            Boolean(mobCookie) &&
            mobCookie!.sid === session.id &&
            Boolean(session.inviteToken) &&
            session.status === 'active' &&
            mobCookie!.inv === hashSecret(session.inviteToken!).slice(0, 16);
          if (!inviteOk && !cookieOk) {
            ws.close(4003, 'Invalid invite token');
            return;
          }
        }
      }

      const client: ConnectedClient = {
        ws,
        sessionId: session.id,
        role: roleParam,
        clientId,
        streamKey,
        name,
        connectedAt: Date.now(),
        isAlive: true,
        msgWindowStart: Date.now(),
        msgCount: 0,
      };

      // Deduplicate: if this same browser tab/device reconnects or switches back, drop the stale socket immediately
      if (clientId) {
        for (const existingRoom of rooms.values()) {
          for (const existing of Array.from(existingRoom)) {
            if (existing.role === roleParam && existing.clientId === clientId) {
              existingRoom.delete(existing);
              try {
                existing.ws.terminate();
              } catch {
                // ignore
              }
              if (existing.sessionId !== session.id) {
                broadcastToSession(existing.sessionId, 'presence:update', getPresence(existing.sessionId));
              }
            }
          }
        }
      }

      let room = rooms.get(session.id);
      if (!room) {
        room = new Set();
        rooms.set(session.id, room);
      }
      room.add(client);

      ws.on('pong', () => {
        client.isAlive = true;
      });

      const streams = listStreams(session.id);
      const activeIntercom = streams.find((s) => s.role === 'intercom' && s.status === 'live') ?? null;
      const latestAnnotations = listAnnotations(session.id, 10);

      sendJson(ws, {
        type: 'ws:connected',
        sessionId: session.id,
        ts: Date.now(),
        data: {
          session: roleParam === 'platform' ? session : { ...session, inviteToken: undefined },
          streams,
          messages: listMessages(session.id, 100),
          annotations: latestAnnotations,
          photos: listPhotos(session.id, 30),
          intercom: activeIntercom
            ? {
                active: true,
                streamKey: activeIntercom.streamKey,
                whepUrl: activeIntercom.whepUrl,
              }
            : { active: false, streamKey: null, whepUrl: null },
          presence: getPresence(session.id),
        },
      });

      broadcastToSession(session.id, 'presence:update', getPresence(session.id));

      ws.on('message', (rawBuf) => {
        client.isAlive = true;
        const now = Date.now();
        if (now - client.msgWindowStart >= 1000) {
          client.msgWindowStart = now;
          client.msgCount = 0;
        }
        client.msgCount++;
        if (client.msgCount > 30) {
          return;
        }
        handleIncomingMessage(client, rawBuf.toString('utf8'));
      });

      ws.on('close', () => {
        const currentRoom = rooms.get(session.id);
        if (currentRoom) {
          currentRoom.delete(client);
          if (currentRoom.size === 0) {
            rooms.delete(session.id);
          }
        }
        broadcastToSession(session.id, 'presence:update', getPresence(session.id));
      });

      ws.on('error', () => {
        // handled on close
      });
    });

    // Periodic keepalive ping with stale socket termination (prevents ghost platform counts behind proxies)
    const interval = setInterval(() => {
      if (!wss) return;
      for (const [sid, room] of rooms.entries()) {
        let pruned = false;
        for (const client of Array.from(room)) {
          if (!client.isAlive || client.ws.readyState !== WebSocket.OPEN) {
            room.delete(client);
            pruned = true;
            try {
              client.ws.terminate();
            } catch {
              // ignore
            }
            continue;
          }
          client.isAlive = false;
          try {
            client.ws.ping();
          } catch {
            // ignore
          }
        }
        if (room.size === 0) rooms.delete(sid);
        if (pruned) {
          broadcastToSession(sid, 'presence:update', getPresence(sid));
        }
      }
    }, 15000);

    wss.on('close', () => clearInterval(interval));
  }

  server.on('upgrade', (req, socket, head) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    wss?.handleUpgrade(req, socket, head, (ws) => {
      wss?.emit('connection', ws, req);
    });
  });

  return wss;
}
