<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import AnnotationOverlay from './components/AnnotationOverlay.vue';
import MobileAnnotationModal from './components/MobileAnnotationModal.vue';
import { fetchConfig, fetchSession, joinSession, pushMobileAnnotation, uploadPhoto } from './lib/api';
import { DispatchWsClient } from './lib/ws';
import {
  detectTorchSupport,
  setTorchEnabled,
  VIDEO_PROFILES,
  WhepAudioPlayer,
  WhipPublisher,
  type VideoProfileId,
} from './lib/webrtc';
import type { AnnotationRecord, ClientConfig, IntercomState, MessageRecord, SessionRecord, WsEnvelope } from './types';

const videoEl = ref<HTMLVideoElement | null>(null);
const intercomAudioEl = ref<HTMLAudioElement | null>(null);

const sessionInput = ref('');
const inviteToken = ref('');
const deviceName = ref('现场手机-01');
const session = ref<SessionRecord | null>(null);
const clientConfig = ref<ClientConfig>({ iceServers: [], candidateIp: '127.0.0.1', httpsPort: 8443 });

const joined = ref(false);
const busy = ref(false);
const errorBanner = ref('');
const toastText = ref('');
let toastTimer: number | null = null;

const streamKey = ref('');
const wsConnected = ref(false);
const rtcState = ref<'idle' | 'connecting' | 'connected' | 'disconnected' | 'failed'>('idle');
const rttMs = ref<number | null>(null);
const resolutionText = ref('');

const cameraFacing = ref<'environment' | 'user'>('environment');
const videoProfileId = ref<VideoProfileId>('balanced');
const micMuted = ref(false);
const torchSupported = ref(false);
const torchOn = ref(false);
const uploadingPhoto = ref(false);
let reconnectAttempts = 0;
let autoReconnectTimer: number | null = null;
let manualLeave = false;

const messages = ref<MessageRecord[]>([]);
const latestBannerMsg = ref<MessageRecord | null>(null);
let bannerTimer: number | null = null;
const showMessagesDrawer = ref(false);
const replyText = ref('');

const activeAnnotation = ref<AnnotationRecord | null>(null);
const lastAnnotation = ref<AnnotationRecord | null>(null);
const mobileAnnotateImage = ref<string | null>(null);
const mobileAnnotateTitle = ref('现场标注反馈');
const sendingAnnotation = ref(false);
const photoPickerEl = ref<HTMLInputElement | null>(null);

const intercomState = ref<IntercomState>({ active: false, streamKey: null, whepUrl: null });
const intercomAudioState = ref<'idle' | 'playing' | 'blocked' | 'error'>('idle');

let localStream: MediaStream | null = null;
let whipPublisher: WhipPublisher | null = null;
let intercomPlayer: WhepAudioPlayer | null = null;
let wsClient: DispatchWsClient | null = null;
let telemetryTimer: number | null = null;
let wakeLock: { release?: () => Promise<void> } | null = null;

const isSecureContextOk = computed(() => window.isSecureContext);
const hasMediaDevices = computed(() => Boolean(navigator.mediaDevices?.getUserMedia));

const stateLabel = computed(() => {
  if (rtcState.value === 'connected') return '回传中';
  if (rtcState.value === 'connecting') return '连接中';
  if (rtcState.value === 'failed') return '连接失败';
  if (rtcState.value === 'disconnected') return '已断开';
  return '待开始';
});

const stateClass = computed(() => {
  if (rtcState.value === 'connected') return 'ok';
  if (rtcState.value === 'connecting') return 'warn';
  if (rtcState.value === 'failed' || rtcState.value === 'disconnected') return 'danger';
  return 'idle';
});

function showToast(text: string): void {
  toastText.value = text;
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastText.value = '';
  }, 2600);
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

async function acquireCamera(facing: 'environment' | 'user', withAudio: boolean): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('当前环境无法调用摄像头，请使用 HTTPS 地址或 Chrome/Safari 现代浏览器打开');
  }
  const prof = VIDEO_PROFILES[videoProfileId.value];
  const constraints: MediaStreamConstraints = {
    video: {
      facingMode: { ideal: facing },
      width: { ideal: prof.width, max: 1920 },
      height: { ideal: prof.height, max: 1080 },
      frameRate: { ideal: prof.frameRate, max: 30 },
    },
    audio: withAudio
      ? {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        }
      : false,
  };
  return navigator.mediaDevices.getUserMedia(constraints);
}

async function cycleVideoProfile(): Promise<void> {
  const order: VideoProfileId[] = ['balanced', 'hd', 'low'];
  const next = order[(order.indexOf(videoProfileId.value) + 1) % order.length]!;
  videoProfileId.value = next;
  const prof = VIDEO_PROFILES[next];
  if (whipPublisher) {
    await whipPublisher.applyVideoProfile(prof);
  }
  showToast(`画质档位：${prof.label} (上限 ${Math.round(prof.maxBitrateBps / 1000)}kbps)`);
}

async function requestWakeLock(): Promise<void> {
  try {
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<{ release?: () => Promise<void> }> };
    };
    if (nav.wakeLock?.request) {
      wakeLock = await nav.wakeLock.request('screen');
    }
  } catch {
    // unsupported or rejected, safe to ignore
  }
}

function releaseWakeLock(): void {
  if (wakeLock?.release) {
    wakeLock.release().catch(() => undefined);
    wakeLock = null;
  }
}

function updateResolutionLabel(): void {
  const el = videoEl.value;
  if (el && el.videoWidth > 0 && el.videoHeight > 0) {
    resolutionText.value = `${el.videoWidth}×${el.videoHeight}`;
  }
}

async function startIntercomPlayback(state: IntercomState): Promise<void> {
  if (!state.active || !state.whepUrl || !intercomAudioEl.value) {
    await intercomPlayer?.stop();
    intercomAudioState.value = 'idle';
    return;
  }
  if (!intercomPlayer) {
    intercomPlayer = new WhepAudioPlayer({
      iceServers: clientConfig.value.iceServers,
      onStateChange: (st) => {
        if (st === 'failed' || st === 'disconnected') {
          intercomAudioState.value = 'error';
        }
      },
    });
  }
  try {
    await intercomPlayer.start(state.whepUrl, intercomAudioEl.value);
    try {
      await intercomAudioEl.value.play();
      intercomAudioState.value = 'playing';
      showToast('指挥端语音对讲已接入');
    } catch {
      intercomAudioState.value = 'blocked';
    }
  } catch {
    intercomAudioState.value = 'error';
  }
}

async function unlockIntercomAudio(): Promise<void> {
  if (!intercomAudioEl.value) return;
  try {
    await intercomAudioEl.value.play();
    intercomAudioState.value = 'playing';
    showToast('对讲声音已开启');
  } catch {
    showToast('浏览器仍阻止播放，请再次点击');
  }
}

function handleWsMessage(msg: WsEnvelope): void {
  if (msg.type === 'ws:connected') {
    const data = msg.data as {
      session?: SessionRecord;
      messages?: MessageRecord[];
      annotations?: AnnotationRecord[];
      intercom?: IntercomState;
    };
    if (data.session) session.value = data.session;
    if (Array.isArray(data.messages)) messages.value = data.messages;
    if (Array.isArray(data.annotations) && data.annotations[0]) {
      lastAnnotation.value = data.annotations[0];
    }
    if (data.intercom) {
      intercomState.value = data.intercom;
      if (data.intercom.active) {
        startIntercomPlayback(data.intercom);
      }
    }
    return;
  }

  if (msg.type === 'message:new') {
    const m = msg.data as MessageRecord;
    if (!messages.value.some((x) => x.id === m.id)) {
      messages.value.push(m);
    }
    if (m.sender === 'platform') {
      latestBannerMsg.value = m;
      if (bannerTimer !== null) clearTimeout(bannerTimer);
      bannerTimer = window.setTimeout(() => {
        latestBannerMsg.value = null;
      }, 6000);
      if (navigator.vibrate) navigator.vibrate([100, 60, 100]);
    }
    return;
  }

  if (msg.type === 'annotation:new') {
    const ann = msg.data as AnnotationRecord;
    lastAnnotation.value = ann;
    if (ann.authorRole !== 'mobile') {
      activeAnnotation.value = ann;
      if (navigator.vibrate) navigator.vibrate(180);
      showToast('收到指挥端远程标注');
    }
    return;
  }

  if (msg.type === 'annotation:clear') {
    activeAnnotation.value = null;
    showToast('指挥端已清除当前标注');
    return;
  }

  if (msg.type === 'intercom:state') {
    const st = msg.data as IntercomState;
    intercomState.value = st;
    if (st.active) {
      startIntercomPlayback(st);
    } else {
      intercomPlayer?.stop();
      intercomAudioState.value = 'idle';
      showToast('指挥端已结束对讲');
    }
    return;
  }

  if (msg.type === 'session:ended') {
    errorBanner.value = '会话已被指挥台结束';
    leaveSession();
    return;
  }

  if (msg.type === 'session:deleted') {
    errorBanner.value = '会话已被指挥台删除';
    leaveSession();
    return;
  }

  if (msg.type === 'stream:kicked') {
    const data = msg.data as { streamKey?: string };
    if (data.streamKey && data.streamKey === streamKey.value) {
      errorBanner.value = '当前视频流已被指挥台断开';
      leaveSession();
    }
    return;
  }

  if (msg.type === 'stream:deleted') {
    const data = msg.data as { streamKey?: string };
    if (data.streamKey && data.streamKey === streamKey.value) {
      errorBanner.value = '当前视频流已被指挥台移除';
      streamKey.value = '';
      leaveSession();
    }
    return;
  }

  if (msg.type === 'stream:republish') {
    const data = msg.data as { streamKey?: string };
    if (!data.streamKey || data.streamKey === streamKey.value) {
      if (joined.value && !manualLeave) {
        showToast('收到指挥台指令，正在恢复推流画面...');
        repairPublishStream(true);
      }
    }
    return;
  }

  if (msg.type === 'ai:alert') {
    const data = msg.data as { ruleName?: string; label?: string; confidence?: number };
    const text = `⚠ AI 监管告警：${data.ruleName || '规则命中'}（${data.label || '目标'} ${Math.round((data.confidence || 0) * 100)}%）`;
    showToast(text);
    if (navigator.vibrate) navigator.vibrate([120, 60, 120]);
  }
}

let lastBytesSent = 0;
let lastFramesEncoded = 0;
let uplinkStalledTicks = 0;
let lastRepairAt = 0;
let repairingPublish = false;

function startTelemetryLoop(): void {
  stopTelemetryLoop();
  lastBytesSent = 0;
  lastFramesEncoded = 0;
  uplinkStalledTicks = 0;
  telemetryTimer = window.setInterval(async () => {
    updateResolutionLabel();
    const uplink = whipPublisher
      ? await whipPublisher.getUplinkStats()
      : { rttMs: null, bytesSent: 0, framesEncoded: 0 };
    rttMs.value = uplink.rttMs;

    // Detect silent encoder/uplink freeze (PC stays 'connected' while 0 bytes/frames leave the phone)
    const videoTrack = localStream?.getVideoTracks()[0];
    const trackDead = !videoTrack || videoTrack.readyState === 'ended';
    if (joined.value && !manualLeave && !repairingPublish) {
      if (trackDead) {
        uplinkStalledTicks = 0;
        repairPublishStream(false);
      } else if (rtcState.value === 'connected') {
        const progressed =
          uplink.bytesSent > lastBytesSent || uplink.framesEncoded > lastFramesEncoded;
        if (progressed) {
          uplinkStalledTicks = 0;
          reconnectAttempts = 0;
        } else {
          uplinkStalledTicks++;
          if (uplinkStalledTicks >= 4) {
            uplinkStalledTicks = 0;
            showToast('检测到画面卡顿无发送数据，正在自动恢复推流...');
            repairPublishStream(false);
          }
        }
      }
    }
    lastBytesSent = uplink.bytesSent;
    lastFramesEncoded = uplink.framesEncoded;

    wsClient?.send('device:telemetry', {
      streamKey: streamKey.value,
      connectionState: rtcState.value,
      cameraFacing: cameraFacing.value,
      micMuted: micMuted.value,
      torchOn: torchOn.value,
      rttMs: uplink.rttMs,
      resolution: resolutionText.value || undefined,
    });
  }, 2000);
}

function stopTelemetryLoop(): void {
  if (telemetryTimer !== null) {
    clearInterval(telemetryTimer);
    telemetryTimer = null;
  }
}

async function startStreaming(): Promise<void> {
  const id = sessionInput.value.trim();
  if (!id) {
    errorBanner.value = '请输入或扫码获取会话 ID / 会话码';
    return;
  }
  errorBanner.value = '';
  busy.value = true;
  rtcState.value = 'connecting';

  try {
    const joinRes = await joinSession({
      sessionId: id,
      deviceName: deviceName.value.trim() || '现场手机',
      streamKey: streamKey.value || undefined,
      invite: inviteToken.value || undefined,
    });
    session.value = joinRes.session;
    streamKey.value = joinRes.stream.streamKey;
    localStorage.setItem('rds_mobile_device_name', deviceName.value.trim() || '现场手机');

    // Open camera & mic
    localStream = await acquireCamera(cameraFacing.value, true);
    torchSupported.value = detectTorchSupport(localStream);
    torchOn.value = false;
    micMuted.value = false;

    if (videoEl.value) {
      videoEl.value.srcObject = localStream;
      await videoEl.value.play().catch(() => undefined);
    }

    // Connect WebSocket (signaling, text commands, annotations only)
    if (!wsClient) {
      wsClient = new DispatchWsClient({
        onMessage: handleWsMessage,
        onStatus: (ok) => {
          wsConnected.value = ok;
        },
      });
    }
    wsClient.connect(joinRes.wsPath);

    // Start WebRTC WHIP push to SRS 7 (capped bitrate profile for multi-stream stability)
    manualLeave = false;
    whipPublisher = new WhipPublisher({
      iceServers: clientConfig.value.iceServers,
      onStateChange: (st) => {
        if (st === 'connected') {
          rtcState.value = 'connected';
          reconnectAttempts = 0;
          if (autoReconnectTimer !== null) {
            clearTimeout(autoReconnectTimer);
            autoReconnectTimer = null;
          }
        } else if (st === 'connecting' || st === 'new') {
          rtcState.value = 'connecting';
        } else if (st === 'disconnected') {
          rtcState.value = 'disconnected';
          // Give WebRTC 8 seconds to self-recover before touching WHIP (never kill camera!)
          if (!manualLeave && joined.value && reconnectAttempts < 3 && autoReconnectTimer === null) {
            autoReconnectTimer = window.setTimeout(() => {
              autoReconnectTimer = null;
              if (!manualLeave && joined.value && rtcState.value !== 'connected') {
                reconnectAttempts++;
                showToast(`尝试恢复视频推流 (${reconnectAttempts}/3)...`);
                reconnectWhipOnly();
              }
            }, 8000);
          }
        } else if (st === 'failed') {
          rtcState.value = 'failed';
          if (!manualLeave && joined.value && reconnectAttempts < 3 && autoReconnectTimer === null) {
            const delayMs = 2000 * Math.pow(2, reconnectAttempts);
            reconnectAttempts++;
            showToast(`连接失败，${delayMs / 1000}s 后自动重连 (${reconnectAttempts}/3)`);
            autoReconnectTimer = window.setTimeout(() => {
              autoReconnectTimer = null;
              if (!manualLeave && joined.value) reconnectWhipOnly();
            }, delayMs);
          }
        }
      },
    });
    await whipPublisher.start(localStream, joinRes.whipUrl, VIDEO_PROFILES[videoProfileId.value]);
    rtcState.value = 'connected';
    joined.value = true;
    reconnectAttempts = 0;
    await requestWakeLock();
    startTelemetryLoop();
    showToast('已开始音视频回传');
  } catch (err) {
    rtcState.value = 'failed';
    errorBanner.value = err instanceof Error ? err.message : '启动回传失败';
    await stopLocalMedia();
    await whipPublisher?.stop();
  } finally {
    busy.value = false;
  }
}

async function stopLocalMedia(): Promise<void> {
  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
  }
  if (videoEl.value) {
    videoEl.value.srcObject = null;
  }
  torchSupported.value = false;
  torchOn.value = false;
}

async function leaveSession(): Promise<void> {
  manualLeave = true;
  if (autoReconnectTimer !== null) {
    clearTimeout(autoReconnectTimer);
    autoReconnectTimer = null;
  }
  stopTelemetryLoop();
  releaseWakeLock();
  await whipPublisher?.stop();
  whipPublisher = null;
  await intercomPlayer?.stop();
  intercomPlayer = null;
  intercomAudioState.value = 'idle';
  wsClient?.close();
  wsClient = null;
  await stopLocalMedia();
  joined.value = false;
  rtcState.value = 'idle';
  rttMs.value = null;
}

async function repairPublishStream(fromCommander = false): Promise<void> {
  if (repairingPublish || manualLeave || !joined.value) return;
  const now = Date.now();
  if (!fromCommander && now - lastRepairAt < 6000) return;
  lastRepairAt = now;
  repairingPublish = true;
  try {
    const vTrack = localStream?.getVideoTracks()[0];
    const aTrack = localStream?.getAudioTracks()[0];
    // Force reopening camera when commanded explicitly or if any track ended (unsticks wedged HW encoders)
    if (fromCommander || !localStream || !vTrack || vTrack.readyState === 'ended' || (aTrack && aTrack.readyState === 'ended')) {
      try {
        const fresh = await acquireCamera(cameraFacing.value, true);
        if (localStream) localStream.getTracks().forEach((t) => t.stop());
        localStream = fresh;
        torchSupported.value = detectTorchSupport(localStream);
        torchOn.value = false;
        micMuted.value = false;
        if (videoEl.value) {
          videoEl.value.srcObject = localStream;
          await videoEl.value.play().catch(() => undefined);
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : '重新打开摄像头失败');
        return;
      }
    }
    await reconnectWhipOnly();
  } finally {
    repairingPublish = false;
  }
}

async function reconnectWhipOnly(): Promise<void> {
  if (!localStream || !sessionInput.value.trim() || !whipPublisher) {
    await reconnectStream();
    return;
  }
  try {
    rtcState.value = 'connecting';
    lastBytesSent = 0;
    lastFramesEncoded = 0;
    uplinkStalledTicks = 0;
    const joinRes = await joinSession({
      sessionId: sessionInput.value.trim(),
      deviceName: deviceName.value.trim() || '现场手机',
      streamKey: streamKey.value || undefined,
      invite: inviteToken.value || undefined,
    });
    streamKey.value = joinRes.stream.streamKey;
    await whipPublisher.start(localStream, joinRes.whipUrl, VIDEO_PROFILES[videoProfileId.value]);
  } catch (err) {
    rtcState.value = 'failed';
    showToast(err instanceof Error ? err.message : '自动重连失败，请点击立即重连');
  }
}

async function reconnectStream(): Promise<void> {
  await leaveSession();
  await startStreaming();
}

async function switchCamera(): Promise<void> {
  if (!localStream || busy.value) return;
  const nextFacing = cameraFacing.value === 'environment' ? 'user' : 'environment';
  busy.value = true;
  try {
    const newVideoStream = await acquireCamera(nextFacing, false);
    const newVideoTrack = newVideoStream.getVideoTracks()[0];
    if (!newVideoTrack) throw new Error('未获取到摄像头画面');

    const oldTrack = localStream.getVideoTracks()[0];
    if (oldTrack) {
      localStream.removeTrack(oldTrack);
      oldTrack.stop();
    }
    localStream.addTrack(newVideoTrack);
    if (whipPublisher) {
      await whipPublisher.replaceVideoTrack(newVideoTrack, VIDEO_PROFILES[videoProfileId.value]);
    }
    if (videoEl.value) {
      videoEl.value.srcObject = localStream;
    }
    cameraFacing.value = nextFacing;
    torchSupported.value = detectTorchSupport(localStream);
    torchOn.value = false;
    showToast(nextFacing === 'environment' ? '已切换后置摄像头' : '已切换前置摄像头');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '切换摄像头失败');
  } finally {
    busy.value = false;
  }
}

function toggleMic(): void {
  if (!localStream) return;
  const nextMuted = !micMuted.value;
  localStream.getAudioTracks().forEach((t) => {
    t.enabled = !nextMuted;
  });
  micMuted.value = nextMuted;
  showToast(nextMuted ? '麦克风已静音' : '麦克风已开启');
}

async function toggleTorch(): Promise<void> {
  if (!torchSupported.value || !localStream) {
    showToast('当前设备/摄像头不支持闪光灯');
    return;
  }
  const next = !torchOn.value;
  const ok = await setTorchEnabled(localStream, next);
  if (ok) {
    torchOn.value = next;
    showToast(next ? '闪光灯已开启' : '闪光灯已关闭');
  } else {
    showToast('闪光灯控制失败');
  }
}

async function captureAndUploadPhoto(): Promise<void> {
  if (!videoEl.value || !session.value || uploadingPhoto.value) return;
  const video = videoEl.value;
  if (!video.videoWidth || !video.videoHeight) {
    showToast('视频画面尚未就绪，请等待画面显示后再拍照');
    return;
  }
  uploadingPhoto.value = true;
  try {
    const maxW = 1280;
    const scale = video.videoWidth > maxW ? maxW / video.videoWidth : 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('无法创建画布');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
    if (!blob) throw new Error('生成照片失败');

    await uploadPhoto({
      sessionId: session.value.id,
      streamKey: streamKey.value,
      deviceName: deviceName.value.trim() || '现场手机',
      blob,
      note: '现场抓拍',
      invite: inviteToken.value || undefined,
    });
    if (navigator.vibrate) navigator.vibrate(60);
    showToast('照片已上传至指挥台「照片与标注」');
  } catch (err) {
    const msg = err instanceof Error ? err.message : '拍照上传失败';
    errorBanner.value = msg;
    showToast(msg);
  } finally {
    uploadingPhoto.value = false;
  }
}

function sendReply(): void {
  const text = replyText.value.trim();
  if (!text || !wsClient) return;
  wsClient.send('message:send', {
    content: text,
    senderName: deviceName.value.trim() || '现场手机',
  });
  replyText.value = '';
}

function openMobileAnnotateFromVideo(): void {
  const video = videoEl.value;
  if (video && video.videoWidth > 0 && video.videoHeight > 0) {
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    mobileAnnotateTitle.value = '现场标注反馈';
    mobileAnnotateImage.value = canvas.toDataURL('image/jpeg', 0.92);
    return;
  }
  photoPickerEl.value?.click();
}

function handleReplyAnnotate(imageUrl: string): void {
  activeAnnotation.value = null;
  mobileAnnotateTitle.value = '现场二次标注反馈';
  mobileAnnotateImage.value = imageUrl;
}

function onPhotoPicked(ev: Event): void {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    if (typeof reader.result === 'string') {
      mobileAnnotateTitle.value = '现场拍照标注';
      mobileAnnotateImage.value = reader.result;
    }
  };
  reader.readAsDataURL(file);
}

async function submitMobileAnnotation(payload: {
  title: string;
  textNote: string;
  imageDataUrl: string;
  baseImageDataUrl: string;
  shapes: unknown[];
}): Promise<void> {
  const sid = session.value?.id || sessionInput.value.trim();
  if (!sid || sendingAnnotation.value) return;
  sendingAnnotation.value = true;
  try {
    await pushMobileAnnotation({
      sessionId: sid,
      streamKey: streamKey.value || null,
      deviceName: deviceName.value.trim() || '现场手机',
      invite: inviteToken.value || undefined,
      ...payload,
    });
    mobileAnnotateImage.value = null;
    showToast('标注已发送给指挥台');
  } catch (err) {
    showToast(err instanceof Error ? err.message : '标注发送失败');
  } finally {
    sendingAnnotation.value = false;
  }
}

onMounted(async () => {
  const savedName = localStorage.getItem('rds_mobile_device_name');
  if (savedName) deviceName.value = savedName;

  const params = new URLSearchParams(location.search);
  const urlSession = params.get('session') || params.get('s') || '';
  const urlInvite = params.get('invite') || '';
  if (urlSession) sessionInput.value = urlSession;
  if (urlInvite) inviteToken.value = urlInvite;

  try {
    clientConfig.value = await fetchConfig();
  } catch {
    // keep default config
  }

  if (urlSession) {
    try {
      const res = await fetchSession(urlSession, urlInvite || undefined);
      session.value = res.session;
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : '未找到二维码对应的会话，请确认链接是否正确';
    }
  }
  window.addEventListener('pagehide', handlePageHide);
  document.addEventListener('visibilitychange', handleVisibilityChange);
});

const handlePageHide = () => {
  whipPublisher?.stopKeepalive();
};

const handleVisibilityChange = () => {
  if (document.visibilityState === 'visible' && joined.value && !manualLeave) {
    requestWakeLock();
    const vTrack = localStream?.getVideoTracks()[0];
    if (!vTrack || vTrack.readyState === 'ended' || rtcState.value !== 'connected') {
      repairPublishStream(false);
    }
  }
};

onBeforeUnmount(() => {
  window.removeEventListener('pagehide', handlePageHide);
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  leaveSession();
});
</script>

<template>
  <div class="mobile-root">
    <!-- Hidden intercom audio player -->
    <audio ref="intercomAudioEl" autoplay playsinline></audio>
    <!-- Fallback image picker for mobile annotation when camera stream is unavailable -->
    <input
      ref="photoPickerEl"
      type="file"
      accept="image/*"
      capture="environment"
      style="display: none"
      @change="onPhotoPicked"
    />

    <!-- Full-screen viewfinder -->
    <video ref="videoEl" class="viewfinder" autoplay muted playsinline></video>

    <!-- Join screen overlay when not yet streaming -->
    <div v-if="!joined" class="join-screen">
      <div class="join-card">
        <div class="brand-row">
          <span class="brand-dot"></span>
          <span>现场音视频回传 · H5</span>
        </div>
        <h1>{{ session ? session.title : '加入远程支援会话' }}</h1>
        <p v-if="session" class="session-meta">会话码：<strong>{{ session.code }}</strong></p>

        <div v-if="!isSecureContextOk || !hasMediaDevices" class="warn-box">
          <strong>摄像头权限提示</strong>
          <p>
            当前页面不是 HTTPS 安全上下文，手机浏览器可能拦截摄像头调用。请优先使用
            <code>https://{{ clientConfig.candidateIp }}:{{ clientConfig.httpsPort }}/m/...</code>
            访问并信任自签证书。
          </p>
        </div>

        <label class="field">
          <span>会话 ID 或会话码</span>
          <input v-model="sessionInput" placeholder="例如 ABC123 或 sess_xxxx" />
        </label>

        <label class="field">
          <span>终端名称</span>
          <input v-model="deviceName" maxlength="32" placeholder="例如 一号巡检员" />
        </label>

        <div v-if="errorBanner" class="error-box">{{ errorBanner }}</div>

        <button class="start-btn" type="button" :disabled="busy" @click="startStreaming">
          {{ busy ? '正在请求摄像头并建连...' : '开启摄像头并开始回传' }}
        </button>

        <button
          v-if="sessionInput.trim()"
          class="secondary-btn"
          type="button"
          @click="openMobileAnnotateFromVideo"
        >
          仅拍照标注回传（免推流）
        </button>

        <p class="hint">免安装 App · WebRTC WHIP 低延迟推流 · 推流经 Token 鉴权</p>
      </div>
    </div>

    <!-- Live streaming HUD -->
    <template v-else>
      <header class="hud-top">
        <div class="hud-left">
          <span class="status-pill" :class="stateClass">
            <i class="dot"></i>
            {{ stateLabel }}
          </span>
          <span class="chip" :class="{ ok: wsConnected }">
            信令 {{ wsConnected ? '在线' : '重连中' }}
          </span>
          <span v-if="rttMs !== null" class="chip mono">{{ rttMs }} ms</span>
          <span v-if="resolutionText" class="chip mono">{{ resolutionText }}</span>
        </div>
        <div class="hud-right">
          <button
            class="mini-btn"
            type="button"
            title="切换推流清晰度与码率上限（多并发推荐均衡/省流）"
            @click="cycleVideoProfile"
          >
            {{ VIDEO_PROFILES[videoProfileId].id === 'hd' ? 'HD' : VIDEO_PROFILES[videoProfileId].id === 'low' ? '省流' : '均衡' }}
          </button>
          <button
            class="mini-btn sky"
            type="button"
            @click="openMobileAnnotateFromVideo"
          >
            标注
          </button>
          <button
            v-if="lastAnnotation"
            class="mini-btn amber"
            type="button"
            @click="activeAnnotation = lastAnnotation"
          >
            看标注
          </button>
          <button class="mini-btn danger" type="button" @click="leaveSession">退出</button>
        </div>
      </header>

      <!-- Intercom audio indicator / unlock -->
      <div v-if="intercomState.active" class="intercom-pill">
        <span v-if="intercomAudioState === 'playing'">🔊 指挥端正在对讲</span>
        <button
          v-else-if="intercomAudioState === 'blocked'"
          type="button"
          class="unlock-btn"
          @click="unlockIntercomAudio"
        >
          🔇 点击开启指挥端对讲声音
        </button>
        <span v-else>🎙 指挥端已开启对讲（{{ intercomAudioState === 'error' ? '拉流重试中' : '连接中' }}）</span>
      </div>

      <!-- Latest command toast banner -->
      <transition name="slide-down">
        <div v-if="latestBannerMsg" class="cmd-banner" @click="showMessagesDrawer = true">
          <span class="cmd-tag">指挥指令</span>
          <p>{{ latestBannerMsg.content }}</p>
        </div>
      </transition>

      <div v-if="toastText" class="toast">{{ toastText }}</div>

      <!-- Disconnected quick retry banner -->
      <div v-if="rtcState === 'failed' || rtcState === 'disconnected'" class="retry-banner">
        <span>音视频链路已断开</span>
        <button type="button" @click="reconnectStream">立即重连</button>
      </div>

      <!-- Bottom thumb controls -->
      <footer class="hud-bottom">
        <button class="ctrl-btn" type="button" @click="switchCamera">
          <span class="icon">🔄</span>
          <span>{{ cameraFacing === 'environment' ? '后摄' : '前摄' }}</span>
        </button>

        <button class="ctrl-btn" :class="{ active: micMuted }" type="button" @click="toggleMic">
          <span class="icon">{{ micMuted ? '🔇' : '🎤' }}</span>
          <span>{{ micMuted ? '已静音' : '麦克风' }}</span>
        </button>

        <button
          class="ctrl-btn capture"
          type="button"
          :disabled="uploadingPhoto"
          @click="captureAndUploadPhoto"
        >
          <span class="shutter"></span>
          <span>{{ uploadingPhoto ? '上传中' : '拍照' }}</span>
        </button>

        <button
          class="ctrl-btn"
          :class="{ active: torchOn, disabled: !torchSupported }"
          type="button"
          :title="torchSupported ? '开关闪光灯' : '当前设备/摄像头不支持闪光灯'"
          @click="toggleTorch"
        >
          <span class="icon">🔦</span>
          <span>{{ torchSupported ? (torchOn ? '灯已开' : '闪光灯') : '不支持' }}</span>
        </button>

        <button class="ctrl-btn" type="button" @click="showMessagesDrawer = true">
          <span class="icon">💬</span>
          <span>指令 ({{ messages.length }})</span>
        </button>
      </footer>
    </template>

    <!-- Text instructions drawer -->
    <div v-if="showMessagesDrawer" class="drawer-mask" @click.self="showMessagesDrawer = false">
      <div class="drawer-panel">
        <div class="drawer-head">
          <strong>指挥指令与回报</strong>
          <button type="button" @click="showMessagesDrawer = false">关闭</button>
        </div>
        <div class="drawer-body">
          <div v-if="messages.length === 0" class="empty-msg">暂无文字指令</div>
          <div
            v-for="m in messages"
            :key="m.id"
            class="msg-item"
            :class="m.sender"
          >
            <div class="msg-meta">
              <span>{{ m.senderName }}</span>
              <span>{{ formatTime(m.createdAt) }}</span>
            </div>
            <div class="msg-text">{{ m.content }}</div>
          </div>
        </div>
        <form class="drawer-form" @submit.prevent="sendReply">
          <input v-model="replyText" placeholder="输入现场回报..." />
          <button type="submit">发送</button>
        </form>
      </div>
    </div>

    <!-- Incoming platform annotation overlay -->
    <AnnotationOverlay
      :annotation="activeAnnotation"
      @close="activeAnnotation = null"
      @reply-annotate="handleReplyAnnotate"
    />

    <!-- Mobile screenshot/photo annotation editor -->
    <MobileAnnotationModal
      :image-data-url="mobileAnnotateImage"
      :initial-title="mobileAnnotateTitle"
      :busy="sendingAnnotation"
      @close="mobileAnnotateImage = null"
      @submit="submitMobileAnnotation"
    />
  </div>
</template>

<style scoped>
.mobile-root {
  position: relative;
  width: 100%;
  height: 100%;
  background: #060a0f;
  overflow: hidden;
}

.viewfinder {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  background: #060a0f;
}

.join-screen {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: radial-gradient(circle at top, #132234 0%, #070b11 72%);
  overflow-y: auto;
}

.join-card {
  width: 100%;
  max-width: 420px;
  background: rgba(16, 24, 36, 0.94);
  border: 1px solid var(--border);
  border-radius: 20px;
  padding: 24px 20px;
  box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55);
}

.brand-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--accent);
  font-weight: 600;
  margin-bottom: 10px;
}

.brand-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
  box-shadow: 0 0 10px var(--accent);
}

.join-card h1 {
  margin: 0 0 6px;
  font-size: 22px;
}

.session-meta {
  margin: 0 0 16px;
  color: var(--muted);
  font-size: 14px;
}

.session-meta strong {
  color: var(--text);
  letter-spacing: 0.08em;
}

.warn-box,
.error-box {
  border-radius: 12px;
  padding: 10px 12px;
  font-size: 12px;
  line-height: 1.5;
  margin-bottom: 14px;
}

.warn-box {
  background: rgba(245, 158, 11, 0.14);
  border: 1px solid rgba(245, 158, 11, 0.45);
  color: #fde68a;
}

.warn-box p {
  margin: 4px 0 0;
}

.warn-box code {
  word-break: break-all;
  color: #fff;
}

.error-box {
  background: rgba(239, 68, 68, 0.16);
  border: 1px solid rgba(239, 68, 68, 0.45);
  color: #fecaca;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 14px;
  font-size: 13px;
  color: var(--muted);
}

.field input {
  background: #0c131d;
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 12px 14px;
  color: var(--text);
  font-size: 15px;
  outline: none;
}

.field input:focus {
  border-color: var(--accent);
}

.start-btn {
  width: 100%;
  border: 0;
  border-radius: 14px;
  padding: 14px;
  background: linear-gradient(135deg, #0ea5e9, #0284c7);
  color: #fff;
  font-size: 16px;
  font-weight: 700;
  cursor: pointer;
  margin-top: 6px;
}

.start-btn:disabled {
  opacity: 0.65;
}

.secondary-btn {
  width: 100%;
  border: 1px solid rgba(56, 189, 248, 0.45);
  border-radius: 14px;
  padding: 11px;
  background: rgba(14, 165, 233, 0.14);
  color: #bae6fd;
  font-size: 14px;
  font-weight: 600;
  cursor: pointer;
  margin-top: 10px;
}

.hint {
  margin: 12px 0 0;
  text-align: center;
  font-size: 12px;
  color: var(--muted);
}

.hud-top {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  padding: max(12px, env(safe-area-inset-top)) 12px 12px;
  background: linear-gradient(180deg, rgba(6, 10, 15, 0.85) 0%, transparent 100%);
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  z-index: 20;
}

.hud-left {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.hud-right {
  display: flex;
  gap: 6px;
  flex-shrink: 0;
}

.status-pill,
.chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 10px;
  border-radius: 999px;
  background: rgba(12, 19, 29, 0.78);
  border: 1px solid rgba(148, 163, 184, 0.28);
  font-size: 12px;
  backdrop-filter: blur(8px);
}

.status-pill .dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #94a3b8;
}

.status-pill.ok .dot {
  background: var(--ok);
  box-shadow: 0 0 8px var(--ok);
}

.status-pill.warn .dot {
  background: var(--warn);
}

.status-pill.danger .dot {
  background: var(--danger);
}

.chip.ok {
  color: #bbf7d0;
  border-color: rgba(34, 197, 94, 0.4);
}

.mono {
  font-variant-numeric: tabular-nums;
}

.mini-btn {
  border: 0;
  border-radius: 999px;
  padding: 6px 12px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.mini-btn.amber {
  background: #f59e0b;
  color: #0b1017;
}

.mini-btn.sky {
  background: #0ea5e9;
  color: #fff;
}

.mini-btn.danger {
  background: rgba(239, 68, 68, 0.85);
  color: #fff;
}

.intercom-pill {
  position: absolute;
  top: 64px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 22;
  background: rgba(14, 165, 233, 0.9);
  color: #fff;
  padding: 6px 14px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
}

.unlock-btn {
  border: 0;
  background: transparent;
  color: #fff;
  font-weight: 700;
  font-size: 12px;
  cursor: pointer;
}

.cmd-banner {
  position: absolute;
  top: 104px;
  left: 12px;
  right: 12px;
  z-index: 22;
  background: rgba(15, 23, 34, 0.92);
  border: 1px solid rgba(56, 189, 248, 0.55);
  border-radius: 14px;
  padding: 10px 14px;
  cursor: pointer;
}

.cmd-tag {
  display: inline-block;
  font-size: 11px;
  font-weight: 700;
  color: var(--accent);
  margin-bottom: 4px;
}

.cmd-banner p {
  margin: 0;
  font-size: 14px;
  line-height: 1.4;
}

.toast {
  position: absolute;
  bottom: 118px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 30;
  background: rgba(15, 23, 34, 0.9);
  border: 1px solid var(--border);
  border-radius: 999px;
  padding: 7px 14px;
  font-size: 12px;
  white-space: nowrap;
}

.retry-banner {
  position: absolute;
  bottom: 116px;
  left: 16px;
  right: 16px;
  z-index: 25;
  background: rgba(239, 68, 68, 0.92);
  border-radius: 12px;
  padding: 10px 14px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 13px;
  font-weight: 600;
}

.retry-banner button {
  border: 0;
  background: #fff;
  color: #b91c1c;
  border-radius: 8px;
  padding: 6px 12px;
  font-weight: 700;
}

.hud-bottom {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 20;
  padding: 14px 10px max(18px, env(safe-area-inset-bottom));
  background: linear-gradient(0deg, rgba(6, 10, 15, 0.9) 0%, transparent 100%);
  display: grid;
  grid-template-columns: repeat(5, 1fr);
  align-items: end;
  gap: 6px;
}

.ctrl-btn {
  border: 1px solid rgba(148, 163, 184, 0.24);
  background: rgba(15, 23, 34, 0.72);
  color: var(--text);
  border-radius: 14px;
  padding: 10px 4px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  backdrop-filter: blur(8px);
  cursor: pointer;
}

.ctrl-btn .icon {
  font-size: 18px;
  line-height: 1;
}

.ctrl-btn.active {
  border-color: var(--warn);
  background: rgba(245, 158, 11, 0.22);
}

.ctrl-btn.disabled {
  opacity: 0.48;
}

.ctrl-btn.capture {
  border: 0;
  background: transparent;
  padding-bottom: 4px;
}

.shutter {
  width: 54px;
  height: 54px;
  border-radius: 50%;
  border: 4px solid #fff;
  background: rgba(255, 255, 255, 0.22);
  box-shadow: 0 0 18px rgba(0, 0, 0, 0.45);
}

.drawer-mask {
  position: fixed;
  inset: 0;
  z-index: 50;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: flex-end;
}

.drawer-panel {
  width: 100%;
  max-height: 68vh;
  background: #0f1722;
  border-top: 1px solid var(--border);
  border-radius: 20px 20px 0 0;
  display: flex;
  flex-direction: column;
  padding-bottom: env(safe-area-inset-bottom);
}

.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 16px;
  border-bottom: 1px solid var(--border);
}

.drawer-head button {
  border: 0;
  background: #1e2b3c;
  color: var(--text);
  border-radius: 8px;
  padding: 6px 12px;
}

.drawer-body {
  flex: 1;
  overflow-y: auto;
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.empty-msg {
  color: var(--muted);
  text-align: center;
  padding: 20px 0;
  font-size: 13px;
}

.msg-item {
  padding: 9px 12px;
  border-radius: 12px;
  background: #172231;
  max-width: 88%;
}

.msg-item.platform {
  align-self: flex-start;
  border-left: 3px solid var(--accent);
}

.msg-item.mobile {
  align-self: flex-end;
  background: #0c4a6e;
}

.msg-meta {
  display: flex;
  gap: 8px;
  font-size: 11px;
  color: var(--muted);
  margin-bottom: 3px;
}

.msg-text {
  font-size: 14px;
  line-height: 1.45;
  word-break: break-word;
}

.drawer-form {
  display: flex;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--border);
}

.drawer-form input {
  flex: 1;
  background: #090f17;
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 10px 12px;
  color: var(--text);
  font-size: 14px;
}

.drawer-form button {
  border: 0;
  background: var(--accent-strong);
  color: #fff;
  border-radius: 10px;
  padding: 0 16px;
  font-weight: 600;
}

.slide-down-enter-active,
.slide-down-leave-active {
  transition: transform 0.2s ease, opacity 0.2s ease;
}

.slide-down-enter-from,
.slide-down-leave-to {
  opacity: 0;
  transform: translateY(-10px);
}
</style>
