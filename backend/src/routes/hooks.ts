import crypto from 'node:crypto';
import { Router } from 'express';
import { config } from '../config.js';
import { handleSrsHook } from '../services/srsHook.js';
import type { SrsHookPayload } from '../types.js';

export const hooksRouter = Router();

function isLoopbackAddress(addr?: string): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function safeSecretEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

hooksRouter.post('/srs/hooks', (req, res) => {
  if (config.hookLoopbackOnly && !isLoopbackAddress(req.socket.remoteAddress)) {
    res.status(403).json({ code: 403, msg: 'forbidden' });
    return;
  }

  if (config.srsHookSecret) {
    const provided = String(req.headers['x-srs-hook-secret'] || req.query.secret || '');
    if (!provided || !safeSecretEqual(provided, config.srsHookSecret)) {
      res.status(403).json({ code: 403, msg: 'invalid hook secret' });
      return;
    }
  }

  const payload = (req.body || {}) as SrsHookPayload;
  const result = handleSrsHook(payload);
  res.status(result.httpStatus).json(result.body);
});
