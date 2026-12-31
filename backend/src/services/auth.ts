import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { config } from '../config.js';

export const ADMIN_COOKIE_NAME = 'rds_admin';
export const MOBILE_COOKIE_NAME = 'rds_mobile';

export interface AdminTokenPayload {
  sub: string;
  role: 'admin';
  exp: number;
}

export interface MobileCookiePayload {
  sid: string;
  role: 'mobile';
  inv: string; // sha256 prefix of invite token so session rotation/ending invalidates cookie
  exp: number;
}

// Ephemeral fallback secret if none configured in dev mode (always overridden by SESSION_SECRET in cloud mode)
const fallbackSecret = crypto.randomBytes(32).toString('hex');

function getSigningSecret(): string {
  return config.sessionSecret || fallbackSecret;
}

export function hashSecret(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

export function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  if (!stored) return false;
  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    if (parts.length !== 3) return false;
    const salt = parts[1]!;
    const expectedHex = parts[2]!;
    const actual = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  }
  // Constant-time compare for plaintext env ADMIN_PASSWORD (cloud deploy script prefers scrypt hash or strong random password)
  const a = Buffer.from(password, 'utf8');
  const b = Buffer.from(stored, 'utf8');
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function verifyAdminCredentials(username: string, password: string): boolean {
  if (!config.authEnabled) return true;
  if (!config.adminPasswordHash && !config.adminPassword) return false;
  const userOk =
    crypto.timingSafeEqual(
      crypto.createHash('sha256').update(username.trim()).digest(),
      crypto.createHash('sha256').update(config.adminUsername).digest()
    );
  const passOk = config.adminPasswordHash
    ? verifyPassword(password, config.adminPasswordHash)
    : verifyPassword(password, config.adminPassword);
  return userOk && passOk;
}

function signPayload(payload: object): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSigningSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifySignedPayload<T extends { exp?: number }>(token?: string | null): T | null {
  if (!token) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expectedSig = crypto.createHmac('sha256', getSigningSecret()).update(body).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T;
    if (typeof parsed.exp !== 'number' || parsed.exp <= Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function createAdminCookieToken(username: string): string {
  const payload: AdminTokenPayload = {
    sub: username,
    role: 'admin',
    exp: Date.now() + config.adminTokenTtlSec * 1000,
  };
  return signPayload(payload);
}

export function verifyAdminCookieToken(token?: string | null): AdminTokenPayload | null {
  const parsed = verifySignedPayload<AdminTokenPayload>(token);
  if (!parsed || parsed.role !== 'admin') return null;
  return parsed;
}

export function createMobileCookieToken(sessionId: string, inviteToken: string): string {
  const payload: MobileCookiePayload = {
    sid: sessionId,
    role: 'mobile',
    inv: hashSecret(inviteToken).slice(0, 16),
    exp: Date.now() + config.publishTokenTtlSec * 1000,
  };
  return signPayload(payload);
}

export function verifyMobileCookieToken(token?: string | null): MobileCookiePayload | null {
  const parsed = verifySignedPayload<MobileCookiePayload>(token);
  if (!parsed || parsed.role !== 'mobile' || !parsed.sid) return null;
  return parsed;
}

export function parseCookies(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function isRequestSecure(req: Request): boolean {
  if (req.secure) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0]!.trim().toLowerCase();
  return proto === 'https';
}

export function setAuthCookie(res: Response, req: Request, name: string, value: string, maxAgeSec: number, path = '/'): void {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${path}`,
    `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (isRequestSecure(req) || config.cookieSecureForce) {
    parts.push('Secure');
  }
  res.append('Set-Cookie', parts.join('; '));
}

export function clearAuthCookie(res: Response, req: Request, name: string, path = '/'): void {
  setAuthCookie(res, req, name, '', 0, path);
}

export function getAdminFromRequest(req: Request): AdminTokenPayload | null {
  if (!config.authEnabled) {
    return { sub: 'local-admin', role: 'admin', exp: Number.MAX_SAFE_INTEGER };
  }
  const cookies = parseCookies(req.headers.cookie);
  return verifyAdminCookieToken(cookies[ADMIN_COOKIE_NAME]);
}

export function getMobileCookieFromRequest(req: Request): MobileCookiePayload | null {
  const cookies = parseCookies(req.headers.cookie);
  return verifyMobileCookieToken(cookies[MOBILE_COOKIE_NAME]);
}

// In-memory sliding window rate limiter for login attempts (per client IP)
const loginAttempts = new Map<string, number[]>();
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 10;

export function checkLoginRateLimit(ip: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const list = (loginAttempts.get(ip) || []).filter((ts) => now - ts < LOGIN_WINDOW_MS);
  if (list.length >= LOGIN_MAX_ATTEMPTS) {
    const oldest = list[0]!;
    const retryAfterSec = Math.max(1, Math.ceil((LOGIN_WINDOW_MS - (now - oldest)) / 1000));
    loginAttempts.set(ip, list);
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export function recordFailedLogin(ip: string): void {
  const now = Date.now();
  const list = (loginAttempts.get(ip) || []).filter((ts) => now - ts < LOGIN_WINDOW_MS);
  list.push(now);
  loginAttempts.set(ip, list);
}

export function clearFailedLogins(ip: string): void {
  loginAttempts.delete(ip);
}

// Generate ephemeral RFC 5766 / coturn use-auth-secret TURN ICE servers (never exposes TURN_SECRET!)
export function buildEffectiveIceServers(): unknown[] {
  const list = [...config.iceServers];
  if (config.turnSecret && config.turnUrls.length > 0) {
    const ttl = Math.max(600, config.publishTokenTtlSec);
    const expiry = Math.floor(Date.now() / 1000) + ttl;
    const username = `${expiry}:rds`;
    const credential = crypto.createHmac('sha1', config.turnSecret).update(username).digest('base64');
    list.push({
      urls: config.turnUrls,
      username,
      credential,
    });
  }
  return list;
}
