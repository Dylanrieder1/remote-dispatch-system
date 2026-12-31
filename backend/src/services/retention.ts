import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { db } from '../db.js';
import { logEvent } from './session.js';
import { cleanupExpiredTokens } from './token.js';

function tryUnlink(absPath: string, allowedRoot: string): void {
  try {
    const resolved = path.resolve(absPath);
    if (!resolved.startsWith(allowedRoot + path.sep)) return;
    if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
  } catch {
    // ignore unlink error
  }
}

export function cleanupExpiredMedia(retentionDays = config.recordingRetentionDays): {
  deletedRecordings: number;
  deletedPhotos: number;
  deletedAnnotations: number;
  deletedAlerts: number;
} {
  if (!retentionDays || retentionDays <= 0) {
    return { deletedRecordings: 0, deletedPhotos: 0, deletedAnnotations: 0, deletedAlerts: 0 };
  }
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;

  const oldRecs = db
    .prepare('SELECT id, file_path FROM recordings WHERE created_at < ?')
    .all(cutoff) as Array<{ id: string; file_path: string }>;
  for (const r of oldRecs) {
    const relInside = r.file_path.replace(/^recordings[\\/]/, '');
    tryUnlink(path.join(config.recordingsDir, relInside), config.recordingsDir);
    db.prepare('DELETE FROM recordings WHERE id = ?').run(r.id);
  }

  const oldPhotos = db
    .prepare('SELECT id, file_path FROM photos WHERE created_at < ?')
    .all(cutoff) as Array<{ id: string; file_path: string }>;
  for (const p of oldPhotos) {
    tryUnlink(path.join(config.dataDir, p.file_path), config.photosDir);
    db.prepare('DELETE FROM photos WHERE id = ?').run(p.id);
  }

  const oldAnns = db
    .prepare('SELECT id, image_path, base_image_path FROM annotations WHERE created_at < ?')
    .all(cutoff) as Array<{ id: string; image_path: string; base_image_path: string | null }>;
  for (const a of oldAnns) {
    tryUnlink(path.join(config.dataDir, a.image_path), config.annotationsDir);
    if (a.base_image_path) {
      tryUnlink(path.join(config.dataDir, a.base_image_path), config.annotationsDir);
    }
    db.prepare('DELETE FROM annotations WHERE id = ?').run(a.id);
  }

  const oldAlerts = db
    .prepare('SELECT id, snapshot_path FROM ai_alerts WHERE created_at < ?')
    .all(cutoff) as Array<{ id: string; snapshot_path: string | null }>;
  for (const al of oldAlerts) {
    if (al.snapshot_path) {
      const relInside = al.snapshot_path.replace(/^alerts[\\/]/, '');
      tryUnlink(path.join(config.alertsDir, relInside), config.alertsDir);
    }
    db.prepare('DELETE FROM ai_alerts WHERE id = ?').run(al.id);
  }

  cleanupExpiredTokens();

  if (oldRecs.length || oldPhotos.length || oldAnns.length || oldAlerts.length) {
    logEvent({
      eventType: 'retention_cleanup',
      actor: 'system',
      payload: {
        retentionDays,
        deletedRecordings: oldRecs.length,
        deletedPhotos: oldPhotos.length,
        deletedAnnotations: oldAnns.length,
        deletedAlerts: oldAlerts.length,
      },
    });
  }

  return {
    deletedRecordings: oldRecs.length,
    deletedPhotos: oldPhotos.length,
    deletedAnnotations: oldAnns.length,
    deletedAlerts: oldAlerts.length,
  };
}
