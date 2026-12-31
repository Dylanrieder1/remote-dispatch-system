import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from '../config.js';
import type { SrsHookPayload, StreamSourceType } from '../types.js';
import { extractTokenFromParam, verifyPlayToken, verifyPublishToken } from './token.js';
import {
  buildSignedWhepUrl,
  createRecording,
  getStreamByKey,
  logEvent,
  updateRecording,
  updateStreamStatus,
} from './session.js';
import { broadcastToSession } from '../ws/hub.js';

export interface HookResult {
  httpStatus: number;
  body: { code: number; msg?: string };
}

function resolveDvrFile(rawFile: string): { absPath: string; relToData: string } | null {
  const normalized = rawFile.replace(/\\/g, '/');
  const marker = '/recordings/';
  const idx = normalized.indexOf(marker);
  let relInsideRecordings: string;
  if (idx >= 0) {
    relInsideRecordings = normalized.slice(idx + marker.length);
  } else {
    relInsideRecordings = path.basename(normalized);
  }
  const safeRel = path.normalize(relInsideRecordings).replace(/^(\.\.(\/|\\|$))+/, '');
  const absPath = path.resolve(config.recordingsDir, safeRel);
  if (!absPath.startsWith(config.recordingsDir + path.sep) && absPath !== config.recordingsDir) {
    return null;
  }
  const relToRecordings = `recordings/${path.relative(config.recordingsDir, absPath).replace(/\\/g, '/')}`;
  return { absPath, relToData: relToRecordings };
}

interface TranscodeJob {
  recordingId: string;
  sessionId: string;
  flvAbsPath: string;
}

const transcodeQueue: TranscodeJob[] = [];
let activeTranscodes = 0;

function enqueueTranscode(job: TranscodeJob): void {
  transcodeQueue.push(job);
  drainTranscodeQueue();
}

function drainTranscodeQueue(): void {
  while (activeTranscodes < config.maxTranscodeJobs && transcodeQueue.length > 0) {
    const job = transcodeQueue.shift()!;
    activeTranscodes++;
    runTranscodeFlvToMp4(job.recordingId, job.sessionId, job.flvAbsPath, () => {
      activeTranscodes = Math.max(0, activeTranscodes - 1);
      drainTranscodeQueue();
    });
  }
}

function runTranscodeFlvToMp4(
  recordingId: string,
  sessionId: string,
  flvAbsPath: string,
  onDone: () => void
): void {
  const mp4AbsPath = flvAbsPath.replace(/\.flv$/i, '.mp4');
  if (mp4AbsPath === flvAbsPath) {
    onDone();
    return;
  }

  const args = [
    '-y',
    '-threads',
    '1',
    '-i',
    flvAbsPath,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '24',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    mp4AbsPath,
  ];

  let finished = false;
  const finishOnce = () => {
    if (finished) return;
    finished = true;
    clearTimeout(killTimer);
    onDone();
  };

  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  // Hard timeout prevents a corrupted FLV from starving the queue or CPU forever
  const killTimer = setTimeout(() => {
    try {
      proc.kill('SIGKILL');
    } catch {
      // ignore
    }
  }, 5 * 60 * 1000);
  killTimer.unref();

  let stderr = '';
  proc.stderr.on('data', (chunk) => {
    if (stderr.length < 2000) stderr += String(chunk);
  });

  proc.on('error', (err) => {
    const stat = fs.existsSync(flvAbsPath) ? fs.statSync(flvAbsPath) : null;
    const updated = updateRecording({
      id: recordingId,
      status: 'ready',
      sizeBytes: stat?.size ?? 0,
      mimeType: 'video/x-flv',
    });
    if (updated) {
      broadcastToSession(sessionId, 'recording:updated', updated);
    }
    logEvent({
      sessionId,
      eventType: 'dvr_transcode_skipped',
      actor: 'backend',
      payload: { recordingId, reason: err.message },
    });
    finishOnce();
  });

  proc.on('close', (code) => {
    if (code === 0 && fs.existsSync(mp4AbsPath)) {
      const stat = fs.statSync(mp4AbsPath);
      const relToData = `recordings/${path.relative(config.recordingsDir, mp4AbsPath).replace(/\\/g, '/')}`;
      const updated = updateRecording({
        id: recordingId,
        filePath: relToData,
        mimeType: 'video/mp4',
        sizeBytes: stat.size,
        status: 'ready',
      });
      if (updated) {
        broadcastToSession(sessionId, 'recording:updated', updated);
      }
      logEvent({
        sessionId,
        eventType: 'dvr_transcoded',
        actor: 'backend',
        payload: { recordingId, file: relToData, sizeBytes: stat.size },
      });
      // Optionally keep or remove FLV; removing FLV keeps single-host disk usage clean
      try {
        fs.unlinkSync(flvAbsPath);
      } catch {
        // ignore cleanup error
      }
    } else {
      const stat = fs.existsSync(flvAbsPath) ? fs.statSync(flvAbsPath) : null;
      const updated = updateRecording({
        id: recordingId,
        status: 'ready',
        sizeBytes: stat?.size ?? 0,
        mimeType: 'video/x-flv',
      });
      if (updated) {
        broadcastToSession(sessionId, 'recording:updated', updated);
      }
      logEvent({
        sessionId,
        eventType: 'dvr_transcode_failed',
        actor: 'backend',
        payload: { recordingId, exitCode: code, stderr: stderr.slice(-400) },
      });
    }
    finishOnce();
  });
}

function inferSourceType(payload: SrsHookPayload): StreamSourceType {
  const param = (payload.param || '').toLowerCase();
  if (param.includes('whip') || payload.stream_url?.includes('whip')) return 'webrtc';
  if (payload.app && payload.stream) return 'unknown';
  return 'unknown';
}

export function handleSrsHook(payload: SrsHookPayload): HookResult {
  const action = payload.action || '';
  const app = payload.app || '';
  const streamKey = payload.stream || '';

  if (action === 'on_publish') {
    const token = extractTokenFromParam(payload.param);
    const verified = verifyPublishToken({ app, streamKey, rawToken: token });
    if (!verified.valid || !verified.sessionId) {
      const existing = getStreamByKey(streamKey);
      const evt = logEvent({
        sessionId: existing?.sessionId ?? null,
        streamKey,
        eventType: 'auth_rejected',
        actor: payload.ip || 'unknown',
        payload: { app, streamKey, reason: verified.reason || 'invalid' },
      });
      if (existing) {
        broadcastToSession(existing.sessionId, 'event:new', evt);
      }
      return { httpStatus: 403, body: { code: 403, msg: verified.reason || 'unauthorized' } };
    }

    const updated = updateStreamStatus(streamKey, 'live', inferSourceType(payload));
    const evt = logEvent({
      sessionId: verified.sessionId,
      streamKey,
      eventType: 'stream_publish',
      actor: payload.ip || 'publisher',
      payload: { app, clientId: payload.client_id, role: verified.role },
    });
    if (updated) {
      broadcastToSession(verified.sessionId, 'stream:status', updated);
      if (updated.role === 'intercom') {
        broadcastToSession(verified.sessionId, 'intercom:state', {
          active: true,
          streamKey: updated.streamKey,
          whepUrl: buildSignedWhepUrl(verified.sessionId, updated.app, updated.streamKey),
        });
      }
    }
    broadcastToSession(verified.sessionId, 'event:new', evt);
    return { httpStatus: 200, body: { code: 0 } };
  }

  if (action === 'on_play') {
    if (!config.enablePlayAuth) {
      return { httpStatus: 200, body: { code: 0 } };
    }
    const token = extractTokenFromParam(payload.param);
    const verified = verifyPlayToken({ app, streamKey, rawToken: token });
    if (!verified.valid) {
      const existing = getStreamByKey(streamKey);
      const evt = logEvent({
        sessionId: existing?.sessionId ?? null,
        streamKey,
        eventType: 'play_auth_rejected',
        actor: payload.ip || 'unknown',
        payload: { app, streamKey, reason: verified.reason || 'invalid' },
      });
      if (existing) {
        broadcastToSession(existing.sessionId, 'event:new', evt);
      }
      return { httpStatus: 403, body: { code: 403, msg: verified.reason || 'unauthorized' } };
    }
    return { httpStatus: 200, body: { code: 0 } };
  }

  if (action === 'on_unpublish') {
    const updated = updateStreamStatus(streamKey, 'offline');
    if (updated) {
      const evt = logEvent({
        sessionId: updated.sessionId,
        streamKey,
        eventType: 'stream_unpublish',
        actor: payload.ip || 'publisher',
        payload: { app, clientId: payload.client_id, role: updated.role },
      });
      broadcastToSession(updated.sessionId, 'stream:status', updated);
      if (updated.role === 'intercom') {
        broadcastToSession(updated.sessionId, 'intercom:state', {
          active: false,
          streamKey: updated.streamKey,
          whepUrl: updated.whepUrl,
        });
      }
      broadcastToSession(updated.sessionId, 'event:new', evt);
    }
    return { httpStatus: 200, body: { code: 0 } };
  }

  if (action === 'on_dvr') {
    const stream = getStreamByKey(streamKey);
    if (!stream || stream.role === 'intercom' || !payload.file) {
      return { httpStatus: 200, body: { code: 0 } };
    }

    const resolved = resolveDvrFile(payload.file);
    if (!resolved) {
      return { httpStatus: 200, body: { code: 0 } };
    }

    const isFlv = /\.flv$/i.test(resolved.absPath);
    const shouldTranscode = config.enableDvrTranscode && isFlv && fs.existsSync(resolved.absPath);
    const sizeBytes = fs.existsSync(resolved.absPath) ? fs.statSync(resolved.absPath).size : 0;

    const recording = createRecording({
      sessionId: stream.sessionId,
      streamKey: stream.streamKey,
      source: 'srs_dvr',
      filePath: resolved.relToData,
      mimeType: isFlv ? 'video/x-flv' : 'video/mp4',
      sizeBytes,
      status: shouldTranscode ? 'converting' : 'ready',
    });

    broadcastToSession(stream.sessionId, 'recording:new', recording);

    if (shouldTranscode) {
      enqueueTranscode({ recordingId: recording.id, sessionId: stream.sessionId, flvAbsPath: resolved.absPath });
    }

    return { httpStatus: 200, body: { code: 0 } };
  }

  return { httpStatus: 200, body: { code: 0 } };
}
