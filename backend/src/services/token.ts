import crypto from 'node:crypto';
import { db } from '../db.js';
import { config } from '../config.js';
import type { StreamRole } from '../types.js';

export function makeId(prefix: string, bytes = 6): string {
  return `${prefix}_${crypto.randomBytes(bytes).toString('hex')}`;
}

export function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function extractTokenFromParam(param?: string): string | null {
  if (!param) return null;
  const cleaned = param.startsWith('?') ? param.slice(1) : param;
  const sp = new URLSearchParams(cleaned);
  const token = sp.get('token')?.trim();
  return token ? token : null;
}

export interface IssuedToken {
  id: string;
  token: string;
  expiresAt: number;
  streamKey: string;
  app: string;
  role: StreamRole;
}

export function issuePublishToken(params: {
  sessionId: string;
  streamKey: string;
  app?: string;
  role: StreamRole;
  ttlSec?: number;
}): IssuedToken {
  const id = makeId('tok');
  const app = params.app || config.defaultApp;
  const rawToken = crypto.randomBytes(24).toString('hex');
  const tokenHash = hashToken(rawToken);
  const now = Date.now();
  const ttlSec = params.ttlSec ?? config.publishTokenTtlSec;
  const expiresAt = now + ttlSec * 1000;

  db.prepare(`
    INSERT INTO publish_tokens (id, session_id, stream_key, app, role, token_hash, expires_at, revoked, used_count, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?)
  `).run(id, params.sessionId, params.streamKey, app, params.role, tokenHash, expiresAt, now);

  return {
    id,
    token: rawToken,
    expiresAt,
    streamKey: params.streamKey,
    app,
    role: params.role,
  };
}

export interface TokenVerifyResult {
  valid: boolean;
  reason?: string;
  sessionId?: string;
  streamKey?: string;
  role?: StreamRole;
  tokenId?: string;
}

export function verifyPublishToken(params: {
  app: string;
  streamKey: string;
  rawToken: string | null;
}): TokenVerifyResult {
  if (!params.rawToken) {
    return { valid: false, reason: 'missing_token' };
  }
  const tokenHash = hashToken(params.rawToken);
  const row = db.prepare(`
    SELECT id, session_id, stream_key, app, role, expires_at, revoked
    FROM publish_tokens
    WHERE token_hash = ?
    LIMIT 1
  `).get(tokenHash) as
    | {
        id: string;
        session_id: string;
        stream_key: string;
        app: string;
        role: StreamRole;
        expires_at: number;
        revoked: number;
      }
    | undefined;

  if (!row) {
    return { valid: false, reason: 'token_not_found' };
  }
  if (row.revoked) {
    return { valid: false, reason: 'token_revoked' };
  }
  if (row.expires_at <= Date.now()) {
    return { valid: false, reason: 'token_expired' };
  }
  if (row.app !== params.app || row.stream_key !== params.streamKey) {
    return { valid: false, reason: 'stream_mismatch' };
  }

  db.prepare(`
    UPDATE publish_tokens
    SET used_count = used_count + 1, last_used_at = ?
    WHERE id = ?
  `).run(Date.now(), row.id);

  return {
    valid: true,
    sessionId: row.session_id,
    streamKey: row.stream_key,
    role: row.role,
    tokenId: row.id,
  };
}

export function revokeSessionTokens(sessionId: string): number {
  const pubRes = db.prepare(`
    UPDATE publish_tokens
    SET revoked = 1
    WHERE session_id = ? AND revoked = 0
  `).run(sessionId);
  const playRes = db.prepare(`
    UPDATE play_tokens
    SET revoked = 1
    WHERE session_id = ? AND revoked = 0
  `).run(sessionId);
  return Number(pubRes.changes || 0) + Number(playRes.changes || 0);
}

export function issuePlayToken(params: {
  sessionId: string;
  streamKey: string;
  app?: string;
  ttlSec?: number;
}): { token: string; expiresAt: number } {
  const id = makeId('ptok');
  const app = params.app || config.defaultApp;
  const rawToken = crypto.randomBytes(20).toString('hex');
  const tokenHash = hashToken(rawToken);
  const now = Date.now();
  const expiresAt = now + (params.ttlSec ?? config.publishTokenTtlSec) * 1000;

  db.prepare(`
    INSERT INTO play_tokens (id, session_id, stream_key, app, token_hash, expires_at, revoked, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?)
  `).run(id, params.sessionId, params.streamKey, app, tokenHash, expiresAt, now);

  return { token: rawToken, expiresAt };
}

export function verifyPlayToken(params: {
  app: string;
  streamKey: string;
  rawToken: string | null;
}): TokenVerifyResult {
  if (!params.rawToken) {
    return { valid: false, reason: 'missing_play_token' };
  }
  const tokenHash = hashToken(params.rawToken);
  const row = db.prepare(`
    SELECT id, session_id, stream_key, app, expires_at, revoked
    FROM play_tokens
    WHERE token_hash = ?
    LIMIT 1
  `).get(tokenHash) as
    | {
        id: string;
        session_id: string;
        stream_key: string;
        app: string;
        expires_at: number;
        revoked: number;
      }
    | undefined;

  if (!row) return { valid: false, reason: 'play_token_not_found' };
  if (row.revoked) return { valid: false, reason: 'play_token_revoked' };
  if (row.expires_at <= Date.now()) return { valid: false, reason: 'play_token_expired' };
  if (row.app !== params.app || row.stream_key !== params.streamKey) {
    return { valid: false, reason: 'play_stream_mismatch' };
  }
  return { valid: true, sessionId: row.session_id, streamKey: row.stream_key, tokenId: row.id };
}

export function revokeStreamTokens(streamKey: string): number {
  const pubRes = db.prepare(`
    UPDATE publish_tokens
    SET revoked = 1
    WHERE stream_key = ? AND revoked = 0
  `).run(streamKey);
  const playRes = db.prepare(`
    UPDATE play_tokens
    SET revoked = 1
    WHERE stream_key = ? AND revoked = 0
  `).run(streamKey);
  return Number(pubRes.changes || 0) + Number(playRes.changes || 0);
}

/**
 * Periodically purge expired or revoked tokens so SQLite never grows unboundedly
 * under long-running multi-stream deployments.
 */
export function cleanupExpiredTokens(graceMs = 24 * 60 * 60 * 1000): { deletedPublish: number; deletedPlay: number } {
  const cutoff = Date.now() - graceMs;
  const pubRes = db.prepare(`
    DELETE FROM publish_tokens
    WHERE (expires_at < ?) OR (revoked = 1 AND created_at < ?)
  `).run(cutoff, cutoff);
  const playRes = db.prepare(`
    DELETE FROM play_tokens
    WHERE (expires_at < ?) OR (revoked = 1 AND created_at < ?)
  `).run(cutoff, cutoff);
  return {
    deletedPublish: Number(pubRes.changes || 0),
    deletedPlay: Number(playRes.changes || 0),
  };
}
