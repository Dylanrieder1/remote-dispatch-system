import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WebSocket = require('../backend/node_modules/ws');

const PORT = 3199;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_BASE = `ws://127.0.0.1:${PORT}`;
const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rds-verify-'));
const tmpRecDir = path.join(tmpDataDir, 'recordings');
const tmpLiveRecDir = path.join(tmpRecDir, 'live');
fs.mkdirSync(tmpLiveRecDir, { recursive: true });

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

async function waitForHealth(timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return await r.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Backend failed to start in time');
}

function waitForMessage(ws, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMsg);
      reject(new Error(`Timed out waiting for WS message (${timeoutMs}ms)`));
    }, timeoutMs);
    const onMsg = (buf) => {
      const msg = JSON.parse(String(buf));
      if (predicate(msg)) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(msg);
      }
    };
    ws.on('message', onMsg);
  });
}

async function run() {
  let backendProc = null;
  let platformWs = null;
  let mobileWs = null;

  try {
    backendProc = spawn(process.execPath, ['backend/dist/index.js'], {
      env: {
        ...process.env,
        PORT: String(PORT),
        DATA_DIR: tmpDataDir,
        RECORDINGS_DIR: tmpRecDir,
        SQLITE_PATH: path.join(tmpDataDir, 'dispatch.sqlite'),
        CANDIDATE_IP: '10.0.0.10',
        SRS_API_BASE: 'http://127.0.0.1:1985',
        ENABLE_DVR_TRANSCODE: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderr = '';
    backendProc.stderr.on('data', (d) => (stderr += String(d)));

    const health = await waitForHealth();
    assert.equal(health.ok, true);
    console.log('PASS [1] Health & config API');

    const cfg = await (await fetch(`${BASE}/api/config`)).json();
    assert.equal(cfg.candidateIp, '10.0.0.10');

    // Create session
    const createRes = await fetch(`${BASE}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '联调验收会话' }),
    });
    assert.equal(createRes.status, 201);
    const { session } = await createRes.json();
    assert.ok(session.id.startsWith('sess_'));
    assert.equal(session.code.length, 6);
    console.log(`PASS [2] Session created: ${session.id} (${session.code})`);

    // Multi-stream join (two phones)
    const join1 = await (
      await fetch(`${BASE}/api/sessions/${session.id}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceName: '一号现场机' }),
      })
    ).json();
    const join2 = await (
      await fetch(`${BASE}/api/sessions/${session.id}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceName: '二号现场机' }),
      })
    ).json();
    assert.notEqual(join1.stream.streamKey, join2.stream.streamKey);
    assert.ok(join1.publishToken.length >= 32);
    assert.ok(join1.ffmpegCommand.includes(join1.publishToken));
    console.log('PASS [3] Multi-stream join & token issuance');

    // Token auth hook tests
    const badMissing = await fetch(`${BASE}/api/srs/hooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'on_publish', app: 'live', stream: join1.stream.streamKey, param: '' }),
    });
    assert.equal(badMissing.status, 403);

    const badMismatch = await fetch(`${BASE}/api/srs/hooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'on_publish',
        app: 'live',
        stream: join2.stream.streamKey,
        param: `?token=${join1.publishToken}`,
      }),
    });
    assert.equal(badMismatch.status, 403);

    const badWrong = await fetch(`${BASE}/api/srs/hooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'on_publish',
        app: 'live',
        stream: join1.stream.streamKey,
        param: '?token=deadbeef',
      }),
    });
    assert.equal(badWrong.status, 403);
    console.log('PASS [4] SRS on_publish rejects missing/mismatched/invalid tokens (403)');

    // Connect platform & mobile WebSockets (with clientId deduplication check)
    platformWs = new WebSocket(`${WS_BASE}/ws?sessionId=${session.id}&role=platform&name=指挥台&clientId=plat_tab_1`);
    mobileWs = new WebSocket(`${WS_BASE}${join1.wsPath}&clientId=mob_dev_1`);
    const pInit = await waitForMessage(platformWs, (m) => m.type === 'ws:connected');
    const mInit = await waitForMessage(mobileWs, (m) => m.type === 'ws:connected');
    assert.equal(pInit.data.session.id, session.id);
    assert.equal(mInit.data.session.id, session.id);

    // Reconnecting with the same clientId must replace the stale socket instead of inflating platformCount
    const dupClosed = new Promise((resolve) => platformWs.once('close', resolve));
    const platformWs2 = new WebSocket(`${WS_BASE}/ws?sessionId=${session.id}&role=platform&name=指挥台&clientId=plat_tab_1`);
    const pInit2 = await waitForMessage(platformWs2, (m) => m.type === 'ws:connected');
    await dupClosed;
    assert.equal(pInit2.data.presence.platformCount, 1, 'Duplicate clientId should deduplicate platformCount to 1');
    assert.equal(pInit2.data.presence.mobileCount, 1, 'Mobile count should be 1');
    platformWs = platformWs2;
    console.log('PASS [5] WebSocket connected & clientId presence deduplication (platform=1, mobile=1)');

    // Valid on_publish triggers stream:status live over WS
    const livePromise = waitForMessage(
      platformWs,
      (m) => m.type === 'stream:status' && m.data.streamKey === join1.stream.streamKey && m.data.status === 'live'
    );
    const okPublish = await fetch(`${BASE}/api/srs/hooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'on_publish',
        app: 'live',
        stream: join1.stream.streamKey,
        ip: '10.0.0.21',
        param: `?token=${join1.publishToken}`,
      }),
    });
    assert.equal(okPublish.status, 200);
    assert.equal((await okPublish.json()).code, 0);
    await livePromise;
    console.log('PASS [6] SRS on_publish accepts valid token & broadcasts stream live');

    // Text instruction sync
    const msgPromise = waitForMessage(mobileWs, (m) => m.type === 'message:new' && m.data.content === '请检查左下角阀门');
    platformWs.send(JSON.stringify({ type: 'message:send', data: { content: '请检查左下角阀门', senderName: '指挥台' } }));
    await msgPromise;

    // Telemetry relay
    const telePromise = waitForMessage(
      platformWs,
      (m) => m.type === 'device:telemetry' && m.data.streamKey === join1.stream.streamKey && m.data.torchOn === true
    );
    mobileWs.send(
      JSON.stringify({
        type: 'device:telemetry',
        data: {
          streamKey: join1.stream.streamKey,
          connectionState: 'connected',
          cameraFacing: 'environment',
          micMuted: false,
          torchOn: true,
          rttMs: 28,
        },
      })
    );
    await telePromise;
    console.log('PASS [7] Text command & device telemetry synced via WebSocket');

    // Annotation upload & real-time push to mobile + clear
    const annPromise = waitForMessage(mobileWs, (m) => m.type === 'annotation:new');
    const annRes = await fetch(`${BASE}/api/sessions/${session.id}/annotations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        streamKey: join1.stream.streamKey,
        title: '阀门指引',
        textNote: '顺时针关闭红圈阀门',
        imageDataUrl: TINY_PNG_URL,
        baseImageDataUrl: TINY_PNG_URL,
        shapes: [{ type: 'arrow', color: '#ef4444' }],
      }),
    });
    assert.equal(annRes.status, 201);
    const annMsg = await annPromise;
    const annFileResp = await fetch(`${BASE}${annMsg.data.imageUrl}`);
    assert.equal(annFileResp.status, 200);
    assert.equal(annFileResp.headers.get('content-type'), 'image/png');

    const clearPromise = waitForMessage(mobileWs, (m) => m.type === 'annotation:clear');
    platformWs.send(JSON.stringify({ type: 'annotation:clear', data: { streamKey: join1.stream.streamKey } }));
    await clearPromise;

    const repubPromise = waitForMessage(
      mobileWs,
      (m) => m.type === 'stream:republish' && m.data.streamKey === join1.stream.streamKey
    );
    platformWs.send(JSON.stringify({ type: 'stream:republish', data: { streamKey: join1.stream.streamKey } }));
    await repubPromise;
    console.log('PASS [8] Screenshot annotation uploaded, pushed, cleared & stream:republish relayed');

    // Bidirectional: Mobile annotation pushed to platform
    const mobAnnPromise = waitForMessage(
      platformWs,
      (m) => m.type === 'annotation:new' && m.data.authorRole === 'mobile' && m.data.authorName === '一号现场机'
    );
    const mobAnnRes = await fetch(`${BASE}/api/sessions/${session.id}/annotations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        streamKey: join1.stream.streamKey,
        authorRole: 'mobile',
        authorName: '一号现场机',
        title: '现场标注反馈',
        textNote: '此处接口轻微渗漏',
        imageDataUrl: TINY_PNG_URL,
        shapes: [{ type: 'rect', color: '#22c55e' }],
      }),
    });
    assert.equal(mobAnnRes.status, 201);
    const mobAnnMsg = await mobAnnPromise;
    assert.equal(mobAnnMsg.data.authorRole, 'mobile');
    console.log('PASS [8b] Mobile annotation uploaded & pushed to platform in real time');

    // Hot-update public tunnel URL & shutdown WS broadcast
    const cfgPromise = waitForMessage(
      platformWs,
      (m) => m.type === 'config:updated' && m.data.publicHttpsBase === 'https://demo-tunnel.trycloudflare.com'
    );
    const pubRes = await fetch(`${BASE}/api/internal/public-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://demo-tunnel.trycloudflare.com/' }),
    });
    assert.equal(pubRes.status, 200);
    await cfgPromise;
    const resetPub = await fetch(`${BASE}/api/internal/public-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: '' }),
    });
    assert.equal(resetPub.status, 200);
    console.log('PASS [8c] Public tunnel URL hot-updated & synced via WS config:updated');

    // Photo upload & notification to platform
    const photoPromise = waitForMessage(platformWs, (m) => m.type === 'photo:new');
    const photoForm = new FormData();
    photoForm.append('photo', new Blob([Buffer.from(TINY_PNG_BASE64, 'base64')], { type: 'image/png' }), 'snap.png');
    photoForm.append('streamKey', join1.stream.streamKey);
    photoForm.append('deviceName', '一号现场机');
    photoForm.append('note', '铭牌特写');
    const photoRes = await fetch(`${BASE}/api/sessions/${session.id}/photos`, { method: 'POST', body: photoForm });
    assert.equal(photoRes.status, 201);
    const photoEvt = await photoPromise;
    const photoCheck = await fetch(`${BASE}${photoEvt.data.imageUrl}`);
    assert.equal(photoCheck.status, 200);
    console.log('PASS [9] Mobile photo upload & platform WS notification');

    // Intercom token & WS state notification
    const icTokenRes = await (await fetch(`${BASE}/api/sessions/${session.id}/intercom/token`, { method: 'POST' })).json();
    assert.equal(icTokenRes.stream.role, 'intercom');
    const icPublish = await fetch(`${BASE}/api/srs/hooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'on_publish',
        app: 'live',
        stream: icTokenRes.stream.streamKey,
        param: `?token=${icTokenRes.publishToken}`,
      }),
    });
    assert.equal(icPublish.status, 200);
    console.log('PASS [10] Intercom token issuance & on_publish auth');

    // Browser recording upload + HTTP Range request
    const recForm = new FormData();
    const fakeVideoBuf = Buffer.alloc(4096, 0x42);
    recForm.append('file', new Blob([fakeVideoBuf], { type: 'video/webm' }), 'rec.webm');
    recForm.append('streamKey', join1.stream.streamKey);
    recForm.append('durationSec', '3.5');
    const recRes = await fetch(`${BASE}/api/sessions/${session.id}/recordings/upload`, {
      method: 'POST',
      body: recForm,
    });
    assert.equal(recRes.status, 201);
    const { recording } = await recRes.json();
    const rangeResp = await fetch(`${BASE}${recording.url}`, { headers: { Range: 'bytes=0-127' } });
    assert.equal(rangeResp.status, 206);
    assert.equal((await rangeResp.arrayBuffer()).byteLength, 128);
    console.log('PASS [11] Browser recording upload & HTTP 206 Range playback');

    // Real SRS on_dvr FLV -> MP4 transcode using local ffmpeg
    const flvName = `${join1.stream.streamKey}.1700000000000.flv`;
    const flvPath = path.join(tmpLiveRecDir, flvName);
    const gen = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=320x240:rate=10',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=44100',
        '-t',
        '1',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-f',
        'flv',
        flvPath,
      ],
      { stdio: 'ignore' }
    );
    if (gen.status === 0 && fs.existsSync(flvPath)) {
      const transcodedPromise = waitForMessage(
        platformWs,
        (m) => m.type === 'recording:updated' && m.data.source === 'srs_dvr' && m.data.status === 'ready',
        10000
      );
      const dvrRes = await fetch(`${BASE}/api/srs/hooks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'on_dvr',
          app: 'live',
          stream: join1.stream.streamKey,
          file: `./objs/nginx/html/recordings/live/${flvName}`,
        }),
      });
      assert.equal(dvrRes.status, 200);
      const transcodedMsg = await transcodedPromise;
      assert.equal(transcodedMsg.data.mimeType, 'video/mp4');
      const mp4Check = await fetch(`${BASE}${transcodedMsg.data.url}`);
      assert.equal(mp4Check.status, 200);
      console.log(`PASS [12] SRS on_dvr FLV -> MP4 transcode & playback (${transcodedMsg.data.sizeBytes} bytes)`);
    } else {
      console.log('SKIP [12] ffmpeg not available for FLV transcode test');
    }

    // Security: cannot read sqlite file via /api/files
    const blocked = await fetch(`${BASE}/api/files/dispatch.sqlite`);
    assert.equal(blocked.status, 403);
    console.log('PASS [13] File endpoint blocks access to sqlite database (403)');

    // Audit events query
    const eventsRes = await (await fetch(`${BASE}/api/events?sessionId=${session.id}&limit=100`)).json();
    const types = new Set(eventsRes.events.map((e) => e.eventType));
    for (const expected of [
      'session_created',
      'stream_joined',
      'auth_rejected',
      'stream_publish',
      'message_sent',
      'annotation_pushed',
      'annotation_cleared',
      'photo_uploaded',
      'browser_recorded',
    ]) {
      assert.ok(types.has(expected), `Missing event type: ${expected}`);
    }
    console.log(`PASS [14] Audit events persisted (${eventsRes.events.length} events)`);

    // AI Video Supervision: builtin models seeded, rule CRUD, ROI polygon, alert + snapshot + ack + delete + internal worker API
    const aiModelsRes = await (await fetch(`${BASE}/api/ai/models`)).json();
    assert.ok(aiModelsRes.models.some((m) => m.id === 'mdl_builtin_intrusion' && m.fileExists));
    assert.ok(aiModelsRes.models.some((m) => m.id === 'mdl_builtin_cigarette' && m.fileExists));
    const modelFileHead = await fetch(`${BASE}/api/ai/models/mdl_builtin_intrusion/file`, { method: 'GET' });
    assert.equal(modelFileHead.status, 200);
    await modelFileHead.body?.cancel();

    const aiRuleCreate = await fetch(`${BASE}/api/ai/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '测试入侵规则',
        sessionId: session.id,
        modelId: 'mdl_builtin_intrusion',
        targetClasses: ['person'],
        roiPolygons: [[{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.1 }, { x: 0.9, y: 0.9 }, { x: 0.1, y: 0.9 }]],
        confThreshold: 0.4,
        sampleIntervalMs: 1000,
        cooldownSec: 5,
        notifyMobile: true,
        enabled: true,
      }),
    });
    assert.equal(aiRuleCreate.status, 201);
    const { rule: aiRule } = await aiRuleCreate.json();
    assert.equal(aiRule.roiPolygons.length, 1);

    const aiAlertPromise = waitForMessage(platformWs, (m) => m.type === 'ai:alert' && m.data.label === 'person');
    const aiMobilePromise = waitForMessage(mobileWs, (m) => m.type === 'ai:alert' && m.data.label === 'person');
    const aiAlertRes = await fetch(`${BASE}/api/ai/alerts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId: session.id,
        streamKey: join1.stream.streamKey,
        ruleId: aiRule.id,
        label: 'person',
        confidence: 0.88,
        box: { x1: 0.2, y1: 0.2, x2: 0.6, y2: 0.8, label: 'person', classId: 0, confidence: 0.88 },
        snapshotDataUrl: TINY_PNG_URL,
      }),
    });
    assert.equal(aiAlertRes.status, 201);
    const { alert: createdAlert } = await aiAlertRes.json();
    await aiAlertPromise;
    await aiMobilePromise;
    assert.equal((await fetch(`${BASE}${createdAlert.snapshotUrl}`)).status, 200);

    const ackRes = await fetch(`${BASE}/api/ai/alerts/${createdAlert.id}/ack`, { method: 'PATCH' });
    assert.equal(ackRes.status, 200);
    assert.equal((await ackRes.json()).alert.status, 'ack');

    const rtCfgRes = await fetch(`${BASE}/api/internal/ai/runtime-config`);
    assert.equal(rtCfgRes.status, 200);
    assert.ok((await rtCfgRes.json()).models.length >= 2);

    const delAlertRes = await fetch(`${BASE}/api/ai/alerts/${createdAlert.id}`, { method: 'DELETE' });
    assert.equal(delAlertRes.status, 200);
    assert.equal((await fetch(`${BASE}${createdAlert.snapshotUrl}`)).status, 404);
    assert.equal((await fetch(`${BASE}/api/ai/rules/${aiRule.id}`, { method: 'DELETE' })).status, 200);
    console.log('PASS [14b] AI Supervision: builtin models, ROI rule, alert push (platform+mobile), ack, snapshot cleanup & worker API verified');

    // Session rename & stream management (rename / kick / delete) + recording delete / batch-delete
    const renameSessPromise = waitForMessage(
      platformWs,
      (m) => m.type === 'session:updated' && m.data.title === '已重命名会话'
    );
    const renameSessRes = await fetch(`${BASE}/api/sessions/${session.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '已重命名会话' }),
    });
    assert.equal(renameSessRes.status, 200);
    await renameSessPromise;

    const renameStreamPromise = waitForMessage(
      platformWs,
      (m) => m.type === 'stream:status' && m.data.streamKey === join1.stream.streamKey && m.data.deviceName === '现场主摄'
    );
    const renameStreamRes = await fetch(`${BASE}/api/sessions/${session.id}/streams/${join1.stream.streamKey}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceName: '现场主摄' }),
    });
    assert.equal(renameStreamRes.status, 200);
    await renameStreamPromise;

    const kickMobilePromise = waitForMessage(
      mobileWs,
      (m) => m.type === 'stream:kicked' && m.data.streamKey === join1.stream.streamKey
    );
    const kickRes = await fetch(`${BASE}/api/sessions/${session.id}/streams/${join1.stream.streamKey}/kick`, {
      method: 'POST',
    });
    assert.equal(kickRes.status, 200);
    await kickMobilePromise;
    const afterKickPub = await fetch(`${BASE}/api/srs/hooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'on_publish',
        app: 'live',
        stream: join1.stream.streamKey,
        param: `?token=${join1.publishToken}`,
      }),
    });
    assert.equal(afterKickPub.status, 403);

    const delStreamPromise = waitForMessage(
      platformWs,
      (m) => m.type === 'stream:deleted' && m.data.streamKey === join2.stream.streamKey
    );
    const delStreamRes = await fetch(`${BASE}/api/sessions/${session.id}/streams/${join2.stream.streamKey}`, {
      method: 'DELETE',
    });
    assert.equal(delStreamRes.status, 200);
    await delStreamPromise;
    console.log('PASS [15a] Session rename + stream rename/kick (revokes token)/delete verified');

    // Recording single delete & batch delete (removes DB row & disk file)
    const recForm2 = new FormData();
    recForm2.append('file', new Blob([Buffer.alloc(1024, 0x11)], { type: 'video/webm' }), 'rec2.webm');
    recForm2.append('streamKey', join1.stream.streamKey);
    recForm2.append('durationSec', '1.2');
    const recRes2 = await fetch(`${BASE}/api/sessions/${session.id}/recordings/upload`, {
      method: 'POST',
      body: recForm2,
    });
    assert.equal(recRes2.status, 201);
    const { recording: recording2 } = await recRes2.json();

    const delRecRes = await fetch(`${BASE}/api/recordings/${recording.id}`, { method: 'DELETE' });
    assert.equal(delRecRes.status, 200);
    assert.equal((await fetch(`${BASE}${recording.url}`)).status, 404);

    const batchDelRes = await fetch(`${BASE}/api/recordings/batch-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [recording2.id] }),
    });
    assert.equal(batchDelRes.status, 200);
    assert.equal((await batchDelRes.json()).deletedCount, 1);
    assert.equal((await fetch(`${BASE}${recording2.url}`)).status, 404);
    console.log('PASS [15b] Recording single delete & batch delete remove DB rows & disk files');

    // End session revokes publish tokens
    const endRes = await fetch(`${BASE}/api/sessions/${session.id}/end`, { method: 'POST' });
    assert.equal(endRes.status, 200);
    const revokedPublish = await fetch(`${BASE}/api/srs/hooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'on_publish',
        app: 'live',
        stream: join1.stream.streamKey,
        param: `?token=${join1.publishToken}`,
      }),
    });
    assert.equal(revokedPublish.status, 403);
    console.log('PASS [15c] Ending session revokes publish tokens (403)');

    // Delete session removes DB row, closes WS & deletes remaining media files
    const delSessPromise = waitForMessage(platformWs, (m) => m.type === 'session:deleted');
    const delSessWsClose = new Promise((resolve) => platformWs.once('close', resolve));
    const delSessRes = await fetch(`${BASE}/api/sessions/${session.id}`, { method: 'DELETE' });
    assert.equal(delSessRes.status, 200);
    await delSessPromise;
    await delSessWsClose;
    assert.equal((await fetch(`${BASE}/api/sessions/${session.id}`)).status, 404);
    console.log('PASS [15d] Deleting session removes DB row, broadcasts session:deleted & closes WS');

    // Reconnect a platform WS on a new session to verify shutdown broadcast
    const { session: sessionSd } = await (
      await fetch(`${BASE}/api/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Shutdown Test' }),
      })
    ).json();
    const sdWs = new WebSocket(`${WS_BASE}/ws?sessionId=${sessionSd.id}&role=platform&clientId=plat_sd`);
    await waitForMessage(sdWs, (m) => m.type === 'ws:connected');
    const shutdownPromise = waitForMessage(sdWs, (m) => m.type === 'system:shutdown');
    const sdRes = await fetch(`${BASE}/api/internal/shutdown`, { method: 'POST' });
    assert.equal(sdRes.status, 200);
    await shutdownPromise;
    sdWs.close();
    console.log('PASS [16] Internal shutdown broadcasts system:shutdown to web platform');

    if (stderr.trim()) {
      console.warn('Backend stderr warnings:', stderr.trim());
    }
    console.log('\nALL E2E BACKEND/WS/HOOK TESTS PASSED.');
  } finally {
    platformWs?.close();
    mobileWs?.close();
    if (backendProc && !backendProc.killed) {
      backendProc.kill('SIGTERM');
    }
    await new Promise((r) => setTimeout(r, 300));
    try {
      fs.rmSync(tmpDataDir, { recursive: true, force: true });
    } catch {
      // ignore Windows temp lock cleanup
    }
  }
}

run().catch((err) => {
  console.error('VERIFY FAILED:', err);
  process.exit(1);
});
