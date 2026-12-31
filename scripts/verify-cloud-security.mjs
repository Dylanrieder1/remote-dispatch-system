import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WebSocket = require('../backend/node_modules/ws');

const PORT = 3299;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_BASE = `ws://127.0.0.1:${PORT}`;
const ADMIN_USER = 'opsadmin';
const ADMIN_PASS = 'SuperStrong#2026!';
const HOOK_SECRET = 'hook_secret_for_verify_123456';
const TURN_SECRET = 'turn_hmac_secret_do_not_leak';
const SESSION_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'rds-cloud-sec-'));
const tmpRec = path.join(tmpData, 'recordings');
fs.mkdirSync(tmpRec, { recursive: true });

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

async function waitHealth(ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Backend did not start in time');
}

function getCookiePair(resp, name) {
  const list = typeof resp.headers.getSetCookie === 'function' ? resp.headers.getSetCookie() : [];
  for (const header of list) {
    const first = header.split(';')[0] || '';
    if (first.startsWith(`${name}=`)) return first;
  }
  return '';
}

function waitWsCloseCode(ws, ms = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('Expected WS close')), ms);
    ws.once('close', (code) => {
      clearTimeout(t);
      resolve(code);
    });
  });
}

function waitWsMsg(ws, pred, ms = 4000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('WS msg timeout')), ms);
    const fn = (buf) => {
      const m = JSON.parse(String(buf));
      if (pred(m)) {
        clearTimeout(t);
        ws.off('message', fn);
        resolve(m);
      }
    };
    ws.on('message', fn);
  });
}

async function run() {
  let proc = null;
  let adminWs = null;
  let mobileWs = null;
  try {
    proc = spawn(process.execPath, ['backend/dist/index.js'], {
      env: {
        ...process.env,
        PORT: String(PORT),
        DATA_DIR: tmpData,
        RECORDINGS_DIR: tmpRec,
        SQLITE_PATH: path.join(tmpData, 'dispatch.sqlite'),
        AUTH_ENABLED: 'true',
        ENABLE_PLAY_AUTH: 'true',
        ADMIN_USERNAME: ADMIN_USER,
        ADMIN_PASSWORD: ADMIN_PASS,
        SESSION_SECRET,
        SRS_HOOK_SECRET: HOOK_SECRET,
        TURN_URLS: 'turn:1.2.3.4:3478?transport=udp',
        TURN_SECRET,
        CANDIDATE_IP: '1.2.3.4',
        PUBLIC_BASE_URL: 'https://dispatch.example.com',
        COOKIE_SECURE: 'false', // local HTTP loopback test only
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    await waitHealth();
    console.log('PASS [1] Cloud security mode backend started');

    // Unauthenticated API & config checks
    assert.equal((await fetch(`${BASE}/api/sessions`)).status, 401);
    assert.equal((await fetch(`${BASE}/api/recordings`)).status, 401);
    assert.equal((await fetch(`${BASE}/api/events`)).status, 401);
    assert.equal((await fetch(`${BASE}/api/srs/streams`)).status, 401);

    const anonCfg = await (await fetch(`${BASE}/api/config`)).json();
    assert.equal(anonCfg.authEnabled, true);
    assert.equal(anonCfg.authenticated, false);
    assert.equal(anonCfg.candidateIp, undefined, 'Must not leak candidateIp to unauthenticated clients');
    assert.ok(!JSON.stringify(anonCfg).includes(TURN_SECRET), 'Must never leak TURN_SECRET');
    assert.ok(anonCfg.iceServers[0]?.username?.endsWith(':rds'), 'Must return ephemeral TURN username');
    console.log('PASS [2] Unauthenticated APIs blocked (401) & TURN uses ephemeral HMAC credentials');

    // Wrong password rejected (401)
    const badLogin = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: ADMIN_USER, password: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    // Valid login succeeds and sets HttpOnly cookie
    const okLogin = await fetch(`${BASE}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: ADMIN_USER, password: ADMIN_PASS }),
    });
    assert.equal(okLogin.status, 200);
    const adminCookie = getCookiePair(okLogin, 'rds_admin');
    assert.ok(adminCookie, 'Expected rds_admin cookie');
    const setCookieHeader = okLogin.headers.getSetCookie().join('; ');
    assert.ok(setCookieHeader.includes('HttpOnly'));
    console.log('PASS [3] Admin login issues signed HttpOnly cookie');

    // Unauthenticated platform WS rejected (4001)
    const badAdminWs = new WebSocket(`${WS_BASE}/ws?sessionId=nonexistent&role=platform`);
    const badAdminCode = await waitWsCloseCode(badAdminWs);
    assert.ok([4001, 4004].includes(badAdminCode));

    // Create two sessions as admin
    const s1 = (
      await (
        await fetch(`${BASE}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ title: '云端会话 A' }),
        })
      ).json()
    ).session;
    const s2 = (
      await (
        await fetch(`${BASE}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ title: '云端会话 B' }),
        })
      ).json()
    ).session;
    assert.ok(s1.inviteToken && s1.inviteToken.length >= 32);

    // Platform WS without cookie MUST be rejected with 4001 on real session
    const unauthPlatWs = new WebSocket(`${WS_BASE}/ws?sessionId=${s1.id}&role=platform`);
    assert.equal(await waitWsCloseCode(unauthPlatWs), 4001);

    // Mobile without invite MUST be rejected (403 / WS 4003)
    assert.equal((await fetch(`${BASE}/api/sessions/${s1.id}`)).status, 403);
    assert.equal(
      (
        await fetch(`${BASE}/api/sessions/${s1.id}/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceName: 'attacker' }),
        })
      ).status,
      403
    );
    const badMobWs = new WebSocket(`${WS_BASE}/ws?sessionId=${s1.id}&role=mobile&invite=wrong`);
    assert.equal(await waitWsCloseCode(badMobWs), 4003);
    console.log('PASS [4] Unauthorized platform WS (4001) & mobile without/wrong invite (403/4003) blocked');

    // Valid admin WS + valid mobile invite join & cookie
    adminWs = new WebSocket(`${WS_BASE}/ws?sessionId=${s1.id}&role=platform`, {
      headers: { Cookie: adminCookie },
    });
    await waitWsMsg(adminWs, (m) => m.type === 'ws:connected');

    const joinResp = await fetch(`${BASE}/api/sessions/${s1.id}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: '现场手机A', invite: s1.inviteToken }),
    });
    assert.equal(joinResp.status, 200);
    const mobCookie = getCookiePair(joinResp, 'rds_mobile');
    assert.ok(mobCookie, 'Expected scoped rds_mobile cookie');
    const joinData = await joinResp.json();
    assert.ok(joinData.whepUrl.includes('token='), 'WHEP URL must include playToken when ENABLE_PLAY_AUTH=true');
    assert.equal(joinData.session.inviteToken, undefined, 'Must not echo raw inviteToken back unnecessarily');

    mobileWs = new WebSocket(`${WS_BASE}${joinData.wsPath}`);
    const mobInit = await waitWsMsg(mobileWs, (m) => m.type === 'ws:connected');
    assert.equal(mobInit.data.session.inviteToken, undefined, 'WS mobile snapshot must strip inviteToken');
    console.log('PASS [5] Valid mobile invite joined, got scoped cookie & signed playToken whepUrl');

    // Cross-session isolation: mobile A CANNOT access session B photo
    const s2Ann = (
      await (
        await fetch(`${BASE}/api/sessions/${s2.id}/annotations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ imageDataUrl: TINY_PNG_URL, title: 'B秘密标注' }),
        })
      ).json()
    ).annotation;
    const crossResp = await fetch(`${BASE}${s2Ann.imageUrl}`, { headers: { Cookie: mobCookie } });
    assert.equal(crossResp.status, 403);
    const s1Ann = (
      await (
        await fetch(`${BASE}/api/sessions/${s1.id}/annotations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
          body: JSON.stringify({ imageDataUrl: TINY_PNG_URL, title: 'A标注' }),
        })
      ).json()
    ).annotation;
    const ownResp = await fetch(`${BASE}${s1Ann.imageUrl}`, { headers: { Cookie: mobCookie } });
    assert.equal(ownResp.status, 200);
    const anonFileResp = await fetch(`${BASE}${s1Ann.imageUrl}`);
    assert.equal(anonFileResp.status, 403);
    console.log('PASS [6] Media file access strictly isolated per session (own=200, cross=403, anon=403)');

    // Recording upload admin-only; mobile cannot download recordings
    const recForm = new FormData();
    recForm.append('file', new Blob([Buffer.alloc(256, 1)], { type: 'video/webm' }), 'r.webm');
    const rec = (
      await (
        await fetch(`${BASE}/api/sessions/${s1.id}/recordings/upload`, {
          method: 'POST',
          headers: { Cookie: adminCookie },
          body: recForm,
        })
      ).json()
    ).recording;
    assert.equal((await fetch(`${BASE}${rec.url}`, { headers: { Cookie: mobCookie } })).status, 401);
    assert.equal((await fetch(`${BASE}${rec.url}`, { headers: { Cookie: adminCookie } })).status, 200);
    console.log('PASS [7] Recordings restricted to admin only');

    // SRS hook secret & on_play token auth
    const noSecret = await fetch(`${BASE}/api/srs/hooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'on_publish', app: 'live', stream: joinData.stream.streamKey }),
    });
    assert.equal(noSecret.status, 403);

    const badPlay = await fetch(`${BASE}/api/srs/hooks?secret=${HOOK_SECRET}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'on_play',
        app: 'live',
        stream: joinData.stream.streamKey,
        param: '?token=BAD_PLAY_TOKEN',
      }),
    });
    assert.equal(badPlay.status, 403);

    const playToken = new URL(`http://x${joinData.whepUrl}`).searchParams.get('token');
    const okPlay = await fetch(`${BASE}/api/srs/hooks?secret=${HOOK_SECRET}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'on_play',
        app: 'live',
        stream: joinData.stream.streamKey,
        param: `?token=${playToken}`,
      }),
    });
    assert.equal(okPlay.status, 200);
    console.log('PASS [8] SRS_HOOK_SECRET & on_play playToken enforced');

    // End session revokes publish + play + invite cookie access immediately
    await fetch(`${BASE}/api/sessions/${s1.id}/end`, {
      method: 'POST',
      headers: { Cookie: adminCookie },
    });
    const revokedPlay = await fetch(`${BASE}/api/srs/hooks?secret=${HOOK_SECRET}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'on_play',
        app: 'live',
        stream: joinData.stream.streamKey,
        param: `?token=${playToken}`,
      }),
    });
    assert.equal(revokedPlay.status, 403);
    assert.equal((await fetch(`${BASE}${s1Ann.imageUrl}`, { headers: { Cookie: mobCookie } })).status, 403);
    console.log('PASS [9] Ending session revokes playToken & mobile invite cookie');

    // Logout clears admin cookie
    await fetch(`${BASE}/api/auth/logout`, { method: 'POST', headers: { Cookie: adminCookie } });
    // Login brute-force rate limit (10 wrong attempts -> 429)
    let got429 = false;
    for (let i = 0; i < 12; i++) {
      const r = await fetch(`${BASE}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: ADMIN_USER, password: 'bad-' + i }),
      });
      if (r.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true, 'Expected HTTP 429 login rate limit');
    console.log('PASS [10] Brute-force login rate limit triggered (429)');

    console.log('\nALL CLOUD SECURITY VERIFICATION CHECKS PASSED.');
  } finally {
    try { adminWs?.close(); } catch {}
    try { mobileWs?.close(); } catch {}
    try { proc?.kill('SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 300));
    try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch {}
  }
}

run().catch((err) => {
  console.error('CLOUD SECURITY VERIFY FAILED:', err);
  process.exit(1);
});
