import path from 'node:path';
import fs from 'node:fs';

const dataDir = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), '..', 'data'));
const recordingsDir = path.resolve(process.env.RECORDINGS_DIR || path.join(dataDir, 'recordings'));
const photosDir = path.join(dataDir, 'photos');
const annotationsDir = path.join(dataDir, 'annotations');
const browserRecordingsDir = path.join(recordingsDir, 'browser');
const modelsDir = path.join(dataDir, 'models');
const alertsDir = path.join(dataDir, 'alerts');
const certsDir = path.join(dataDir, 'certs');
const sqlitePath = path.resolve(process.env.SQLITE_PATH || path.join(dataDir, 'dispatch.sqlite'));

const candidateSeedDirs = [
  process.env.SEED_MODELS_DIR ? path.resolve(process.env.SEED_MODELS_DIR) : '',
  path.resolve('/seed-models'),
  path.resolve(process.cwd(), 'models'),
  path.resolve(process.cwd(), '..', 'models'),
].filter(Boolean);
const seedModelsDir = candidateSeedDirs.find((d) => fs.existsSync(d)) || path.resolve(process.cwd(), '..', 'models');

for (const dir of [dataDir, recordingsDir, photosDir, annotationsDir, browserRecordingsDir, modelsDir, alertsDir, certsDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

function parseIceServers(raw?: string): unknown[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseCsvList(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export const config = {
  port: Number(process.env.PORT || 3001),
  dataDir,
  recordingsDir,
  photosDir,
  annotationsDir,
  browserRecordingsDir,
  modelsDir,
  alertsDir,
  seedModelsDir,
  certsDir,
  sqlitePath,
  srsApiBase: (process.env.SRS_API_BASE || 'http://127.0.0.1:1985').replace(/\/+$/, ''),
  srsRtmpPort: Number(process.env.SRS_RTMP_PORT || 1935),
  candidateIp: process.env.CANDIDATE_IP || '127.0.0.1',
  httpPort: Number(process.env.HTTP_PORT || 8088),
  httpsPort: Number(process.env.HTTPS_PORT || 8443),
  enableHttps: (process.env.ENABLE_HTTPS || '').toLowerCase() === 'true',
  proxySrsRtc: (process.env.PROXY_SRS_RTC || '').toLowerCase() === 'true',
  hookLoopbackOnly: (process.env.HOOK_LOOPBACK_ONLY || '').toLowerCase() === 'true',
  staticPlatformDir: process.env.STATIC_PLATFORM_DIR ? path.resolve(process.env.STATIC_PLATFORM_DIR) : '',
  staticMobileDir: process.env.STATIC_MOBILE_DIR ? path.resolve(process.env.STATIC_MOBILE_DIR) : '',
  publicHttpBase: (
    process.env.SRS_PUBLIC_HTTP_BASE ||
    `http://${process.env.CANDIDATE_IP || '127.0.0.1'}:${process.env.HTTP_PORT || 8088}`
  ).replace(/\/+$/, ''),
  publicHttpsBase: (
    process.env.SRS_PUBLIC_HTTPS_BASE ||
    `https://${process.env.CANDIDATE_IP || '127.0.0.1'}:${process.env.HTTPS_PORT || 8443}`
  ).replace(/\/+$/, ''),
  publicBaseOverride: (process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, ''),
  publishTokenTtlSec: Math.max(60, Number(process.env.PUBLISH_TOKEN_TTL_SEC || 7200)),
  iceServers: parseIceServers(process.env.ICE_SERVERS_JSON),
  enableDvrTranscode: (process.env.ENABLE_DVR_TRANSCODE ?? 'true').toLowerCase() !== 'false',
  maxTranscodeJobs: Math.max(1, Number(process.env.MAX_TRANSCODE_JOBS || 1)),
  srsHookSecret: process.env.SRS_HOOK_SECRET || '',
  // Cloud security options (disabled by default in local LAN / EXE mode for zero-friction demo)
  authEnabled: (process.env.AUTH_ENABLED || '').toLowerCase() === 'true',
  adminUsername: (process.env.ADMIN_USERNAME || 'admin').trim(),
  adminPassword: process.env.ADMIN_PASSWORD || '',
  adminPasswordHash: process.env.ADMIN_PASSWORD_HASH || '',
  sessionSecret: process.env.SESSION_SECRET || '',
  adminTokenTtlSec: Math.max(300, Number(process.env.ADMIN_TOKEN_TTL_SEC || 43200)),
  cookieSecureForce: (process.env.COOKIE_SECURE || '').toLowerCase() === 'true',
  enablePlayAuth: (process.env.ENABLE_PLAY_AUTH || '').toLowerCase() === 'true',
  turnUrls: parseCsvList(process.env.TURN_URLS),
  turnSecret: process.env.TURN_SECRET || '',
  recordingRetentionDays: Math.max(0, Number(process.env.RECORDING_RETENTION_DAYS || 0)),
  defaultApp: 'live',
};
