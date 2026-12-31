import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WebSocket = require('../backend/node_modules/ws');

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const STAGE = path.resolve('packaging/_cache/stage');
const SRS_DIR = path.join(STAGE, 'srs');
const APP_DIR = path.join(STAGE, 'app');
const NODE_EXE = path.join(STAGE, 'node', 'node.exe');
const SRS_EXE = path.join(SRS_DIR, 'objs', 'srs.exe');

const HTTP_PORT = 18088;
const HTTPS_PORT = 18443;
const RTMP_PORT = 11935;
const API_PORT = 11985;
const SHTTP_PORT = 18080;
const RTC_PORT = 18000;

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'rds-live-data-'));
const srsRunRec = path.join(SRS_DIR, 'objs', 'nginx', 'html', 'recordings');
fs.mkdirSync(srsRunRec, { recursive: true });

const confPath = path.join(SRS_DIR, 'srs.smoke.conf');
const tplRaw = fs.readFileSync(path.resolve('packaging/srs.standalone.conf.template'), 'utf8');
assert.ok(/dvr\s*\{[\s\S]*?enabled\s+off;/.test(tplRaw), 'Standalone SRS template must have dvr disabled by default');
const conf = tplRaw
  .replaceAll('__SRS_RTMP_PORT__', String(RTMP_PORT))
  .replaceAll('__SRS_API_PORT__', String(API_PORT))
  .replaceAll('__SRS_HTTP_PORT__', String(SHTTP_PORT))
  .replaceAll('__SRS_RTC_PORT__', String(RTC_PORT))
  .replaceAll('__HTTP_PORT__', String(HTTP_PORT))
  .replaceAll('__HOOK_QUERY__', '')
  .replaceAll('__CANDIDATE_IP__', '127.0.0.1')
  .replaceAll('__RECORDINGS_DIR__', './objs/nginx/html/recordings');
fs.writeFileSync(confPath, conf, 'utf8');

async function waitOk(url, ms = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(url);
      if (r.ok) return r;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timeout waiting for ${url}`);
}

function waitWs(ws, pred, ms = 15000) {
  return new Promise((res, rej) => {
    const t = setTimeout(() => {
      ws.off('message', fn);
      rej(new Error(`ws timeout after ${ms}ms`));
    }, ms);
    const fn = (b) => {
      const m = JSON.parse(String(b));
      if (pred(m)) {
        clearTimeout(t);
        ws.off('message', fn);
        res(m);
      }
    };
    ws.on('message', fn);
  });
}

async function run() {
  let srs = null;
  let node = null;
  let ws = null;
  let srsLog = '';
  let nodeLog = '';

  try {
    srs = spawn(SRS_EXE, ['-c', 'srs.smoke.conf'], { cwd: SRS_DIR, stdio: ['ignore', 'pipe', 'pipe'] });
    srs.stdout.on('data', (d) => (srsLog += String(d)));
    srs.stderr.on('data', (d) => (srsLog += String(d)));

    node = spawn(NODE_EXE, [path.join(APP_DIR, 'server.cjs')], {
      cwd: APP_DIR,
      env: {
        ...process.env,
        PORT: String(HTTP_PORT),
        HTTP_PORT: String(HTTP_PORT),
        HTTPS_PORT: String(HTTPS_PORT),
        ENABLE_HTTPS: 'true',
        PROXY_SRS_RTC: 'true',
        HOOK_LOOPBACK_ONLY: 'true',
        CANDIDATE_IP: '127.0.0.1',
        SRS_API_BASE: `http://127.0.0.1:${API_PORT}`,
        SRS_RTMP_PORT: String(RTMP_PORT),
        DATA_DIR: tmpData,
        RECORDINGS_DIR: srsRunRec,
        SQLITE_PATH: path.join(tmpData, 'dispatch.sqlite'),
        STATIC_PLATFORM_DIR: path.join(APP_DIR, 'platform'),
        STATIC_MOBILE_DIR: path.join(APP_DIR, 'mobile'),
        ENABLE_DVR_TRANSCODE: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    node.stdout.on('data', (d) => (nodeLog += String(d)));
    node.stderr.on('data', (d) => (nodeLog += String(d)));

    await waitOk(`http://127.0.0.1:${API_PORT}/api/v1/versions`);
    await waitOk(`http://127.0.0.1:${HTTP_PORT}/api/health`);
    console.log('PASS [1] Native SRS 8 (srs.exe) & bundled server.cjs started');

    const platHtml = await (await fetch(`http://127.0.0.1:${HTTP_PORT}/`)).text();
    assert.ok(platHtml.includes('/assets/'));
    const mobHtml = await (await fetch(`https://127.0.0.1:${HTTPS_PORT}/m/`)).text();
    assert.ok(mobHtml.includes('/m/assets/'));
    console.log('PASS [2] HTTP Platform (/) & HTTPS Mobile (/m/) served with self-signed SAN cert');

    const { session } = await (
      await fetch(`https://127.0.0.1:${HTTPS_PORT}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'EXE Live Smoke' }),
      })
    ).json();
    ws = new WebSocket(`wss://127.0.0.1:${HTTPS_PORT}/ws?sessionId=${session.id}&role=platform`, {
      rejectUnauthorized: false,
    });
    await waitWs(ws, (m) => m.type === 'ws:connected');
    console.log('PASS [3] WSS over HTTPS self-signed cert connected');

    const join = await (
      await fetch(`http://127.0.0.1:${HTTP_PORT}/api/sessions/${session.id}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceName: 'FFmpeg Live' }),
      })
    ).json();

    const bad = spawnSync(
      'ffmpeg',
      [
        '-re',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=320x240:rate=15',
        '-t',
        '2',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-f',
        'flv',
        `rtmp://127.0.0.1:${RTMP_PORT}/live/${join.stream.streamKey}?token=WRONG`,
      ],
      { stdio: 'ignore' }
    );
    assert.notEqual(bad.status, 0);
    console.log(`PASS [4] Real SRS 8 rejected invalid token FFmpeg push (exit=${bad.status})`);

    const liveP = waitWs(
      ws,
      (m) => m.type === 'stream:status' && m.data.streamKey === join.stream.streamKey && m.data.status === 'live',
      12000
    );

    const ff = spawn(
      'ffmpeg',
      [
        '-re',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=320x240:rate=15',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000',
        '-t',
        '3',
        '-c:v',
        'libx264',
        '-profile:v',
        'baseline',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-pix_fmt',
        'yuv420p',
        '-g',
        '15',
        '-c:a',
        'aac',
        '-ar',
        '48000',
        '-b:a',
        '64k',
        '-f',
        'flv',
        `rtmp://127.0.0.1:${RTMP_PORT}/live/${join.stream.streamKey}?token=${join.publishToken}`,
      ],
      { stdio: 'ignore' }
    );

    await liveP;
    console.log('PASS [5] Real SRS 8 accepted valid token & triggered on_publish -> WS live');

    const srsStreams = await (await fetch(`http://127.0.0.1:${HTTP_PORT}/api/srs/streams`)).json();
    assert.equal(srsStreams.reachable, true);
    assert.ok(srsStreams.streams.length >= 1);
    const rtcProbe = await fetch(`https://127.0.0.1:${HTTPS_PORT}/rtc/v1/whep/?app=live&stream=${join.stream.streamKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp' },
      body: 'invalid-sdp',
    });
    assert.notEqual(rtcProbe.status, 502);
    console.log(`PASS [6] HTTPS /rtc/v1/whep proxy reached SRS 8 (status=${rtcProbe.status}, streams=${srsStreams.streams.length})`);

    await new Promise((r) => ff.on('close', r));
    await new Promise((r) => setTimeout(r, 1200));
    const recList = await (await fetch(`http://127.0.0.1:${HTTP_PORT}/api/recordings?sessionId=${session.id}`)).json();
    assert.equal(recList.recordings.length, 0, 'Auto DVR must stay off so no automatic recordings are created');
    console.log('PASS [7] Auto DVR disabled confirmed (0 automatic recordings created after push ended)');

    assert.ok(fs.existsSync(path.join(tmpData, 'certs', 'server.crt')));
    console.log('PASS [8] Self-signed SAN cert generated & persisted in data/certs');
    console.log('\nALL REAL SRS 8 + STANDALONE BUNDLE LIVE TESTS PASSED.');
  } catch (err) {
    console.error('LIVE TEST FAILED:', err);
    console.error('--- SRS LOG TAIL ---\n' + srsLog.slice(-1800));
    console.error('--- NODE LOG TAIL ---\n' + nodeLog.slice(-1800));
    process.exitCode = 1;
  } finally {
    try {
      ws?.close();
    } catch {}
    try {
      node?.kill('SIGTERM');
    } catch {}
    try {
      srs?.kill('SIGTERM');
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
    try {
      fs.unlinkSync(confPath);
    } catch {}
    try {
      fs.rmSync(tmpData, { recursive: true, force: true });
    } catch {}
    try {
      fs.rmSync(path.join(srsRunRec, 'live'), { recursive: true, force: true });
    } catch {}
  }
}

run();
