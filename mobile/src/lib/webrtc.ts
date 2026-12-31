function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 1500): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      pc.removeEventListener('icegatheringstatechange', onState);
      clearTimeout(timer);
      resolve();
    };
    const onState = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const timer = window.setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onState);
  });
}

function preferH264Codec(transceiver: RTCRtpTransceiver): void {
  try {
    if (!('setCodecPreferences' in transceiver) || typeof RTCRtpSender.getCapabilities !== 'function') {
      return;
    }
    const caps = RTCRtpSender.getCapabilities('video');
    if (!caps?.codecs?.length) return;
    const h264Baseline = caps.codecs.filter(
      (c) =>
        c.mimeType.toLowerCase() === 'video/h264' &&
        (c.sdpFmtpLine || '').toLowerCase().includes('profile-level-id=42e01f')
    );
    const otherH264 = caps.codecs.filter(
      (c) => c.mimeType.toLowerCase() === 'video/h264' && !h264Baseline.includes(c)
    );
    const rest = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== 'video/h264');
    if (h264Baseline.length || otherH264.length) {
      transceiver.setCodecPreferences([...h264Baseline, ...otherH264, ...rest]);
    }
  } catch {
    // ignore browser codec preference errors
  }
}

export type VideoProfileId = 'hd' | 'balanced' | 'low';

export interface VideoProfile {
  id: VideoProfileId;
  label: string;
  width: number;
  height: number;
  frameRate: number;
  maxBitrateBps: number;
}

export const VIDEO_PROFILES: Record<VideoProfileId, VideoProfile> = {
  hd: { id: 'hd', label: '高清 720p', width: 1280, height: 720, frameRate: 25, maxBitrateBps: 1_200_000 },
  balanced: { id: 'balanced', label: '均衡 480p', width: 854, height: 480, frameRate: 20, maxBitrateBps: 700_000 },
  low: { id: 'low', label: '省流 360p', width: 640, height: 360, frameRate: 15, maxBitrateBps: 400_000 },
};

export class WhipPublisher {
  private pc: RTCPeerConnection | null = null;
  private resourceUrl: string | null = null;
  private videoSender: RTCRtpSender | null = null;
  private iceServers: RTCIceServer[];
  private onStateChange?: (state: RTCPeerConnectionState) => void;
  private startSeq = 0;
  private abortCtrl: AbortController | null = null;

  constructor(opts: { iceServers?: RTCIceServer[]; onStateChange?: (state: RTCPeerConnectionState) => void }) {
    this.iceServers = opts.iceServers || [];
    this.onStateChange = opts.onStateChange;
  }

  async applyVideoProfile(profile: VideoProfile): Promise<void> {
    if (!this.videoSender) return;
    try {
      const track = this.videoSender.track;
      if (track && 'contentHint' in track) {
        (track as MediaStreamTrack & { contentHint: string }).contentHint = 'motion';
      }
      const params = this.videoSender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      // Cap bitrate without forcing rigid maxFramerate (avoids stalling quirky mobile H.264 encoders)
      params.encodings[0]!.maxBitrate = profile.maxBitrateBps;
      params.degradationPreference = 'balanced';
      await this.videoSender.setParameters(params);
    } catch {
      // Some mobile WebViews ignore partial RTCRtpParameters updates
    }
  }

  async start(stream: MediaStream, whipUrl: string, profile: VideoProfile = VIDEO_PROFILES.balanced): Promise<void> {
    const seq = ++this.startSeq;
    const hadPrevious = Boolean(this.resourceUrl || this.pc);
    await this.stopInternal(false);
    // Give SRS a brief window to finish tearing down the old publisher so on_unpublish never races the new on_publish
    if (hadPrevious) {
      await new Promise((r) => setTimeout(r, 300));
    }
    if (seq !== this.startSeq) return;
    const ac = new AbortController();
    this.abortCtrl = ac;

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      bundlePolicy: 'max-bundle',
      iceCandidatePoolSize: 2,
    });
    this.pc = pc;

    const reportState = () => {
      if (seq !== this.startSeq || this.pc !== pc) return;
      const st = pc.connectionState;
      if (st === 'connected' || st === 'failed' || st === 'disconnected' || st === 'connecting' || st === 'new') {
        this.onStateChange?.(st);
      }
    };
    pc.onconnectionstatechange = reportState;
    pc.oniceconnectionstatechange = () => {
      if (seq !== this.startSeq || this.pc !== pc) return;
      const ice = pc.iceConnectionState;
      // Ignore transient 'disconnected' here so mobile NAT hiccups self-heal without killing the stream
      if (ice === 'connected' || ice === 'completed') this.onStateChange?.('connected');
      else if (ice === 'failed') this.onStateChange?.('failed');
    };

    const audioTrack = stream.getAudioTracks()[0];
    if (audioTrack) {
      pc.addTransceiver(audioTrack, { direction: 'sendonly', streams: [stream] });
    }

    const videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      if ('contentHint' in videoTrack) {
        (videoTrack as MediaStreamTrack & { contentHint: string }).contentHint = 'motion';
      }
      const vt = pc.addTransceiver(videoTrack, { direction: 'sendonly', streams: [stream] });
      preferH264Codec(vt);
      this.videoSender = vt.sender;
    }

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc, 1500);
    if (seq !== this.startSeq || ac.signal.aborted) {
      pc.close();
      return;
    }

    const localSdp = pc.localDescription?.sdp || offer.sdp;
    let resp: Response;
    try {
      resp = await fetch(whipUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: localSdp,
        signal: ac.signal,
      });
    } catch (err) {
      if (seq !== this.startSeq || ac.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        try {
          pc.close();
        } catch {
          // ignore
        }
        return;
      }
      throw err;
    }

    if (seq !== this.startSeq) {
      const staleLoc = resp.headers.get('location');
      if (staleLoc) fetch(staleLoc, { method: 'DELETE', keepalive: true }).catch(() => undefined);
      pc.close();
      return;
    }

    if (!resp.ok) {
      const detail = await resp.text().catch(() => '');
      await this.stopInternal(false);
      if (resp.status === 401 || resp.status === 403) {
        throw new Error('推流 Token 鉴权失败或已过期');
      }
      if (resp.status === 502 || resp.status === 504) {
        throw new Error('无法连接 SRS 流媒体服务，请确认 Docker/SRS 已启动');
      }
      throw new Error(`WHIP 推流信令失败 (${resp.status})${detail ? `: ${detail.slice(0, 120)}` : ''}`);
    }

    const locationHeader = resp.headers.get('location');
    if (locationHeader) {
      this.resourceUrl = locationHeader;
    }

    const answerSdp = await resp.text();
    if (seq !== this.startSeq || this.pc !== pc) {
      if (locationHeader) fetch(locationHeader, { method: 'DELETE', keepalive: true }).catch(() => undefined);
      pc.close();
      return;
    }
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    await this.applyVideoProfile(profile);
  }

  async replaceVideoTrack(newTrack: MediaStreamTrack, profile?: VideoProfile): Promise<void> {
    if (this.videoSender) {
      await this.videoSender.replaceTrack(newTrack);
      if (profile) await this.applyVideoProfile(profile);
    }
  }

  async getRttMs(): Promise<number | null> {
    const snap = await this.getUplinkStats();
    return snap.rttMs;
  }

  async getUplinkStats(): Promise<{
    rttMs: number | null;
    bytesSent: number;
    framesEncoded: number;
  }> {
    if (!this.pc || this.pc.connectionState === 'closed') {
      return { rttMs: null, bytesSent: 0, framesEncoded: 0 };
    }
    try {
      const stats = await this.pc.getStats();
      let rttMs: number | null = null;
      let bytesSent = 0;
      let framesEncoded = 0;
      stats.forEach((report) => {
        if (report.type === 'candidate-pair' && report.state === 'succeeded' && typeof report.currentRoundTripTime === 'number') {
          rttMs = Math.round(report.currentRoundTripTime * 1000);
        }
        if (report.type === 'outbound-rtp' && report.kind === 'video') {
          if (typeof report.bytesSent === 'number') bytesSent = report.bytesSent;
          if (typeof report.framesEncoded === 'number') framesEncoded = report.framesEncoded;
        }
      });
      return { rttMs, bytesSent, framesEncoded };
    } catch {
      return { rttMs: null, bytesSent: 0, framesEncoded: 0 };
    }
  }

  stopKeepalive(): void {
    const resourceUrl = this.resourceUrl;
    this.resourceUrl = null;
    if (resourceUrl) {
      try {
        fetch(resourceUrl, { method: 'DELETE', keepalive: true }).catch(() => undefined);
      } catch {
        // ignore
      }
    }
  }

  private async stopInternal(bumpSeq: boolean): Promise<void> {
    if (bumpSeq) this.startSeq++;
    this.abortCtrl?.abort();
    this.abortCtrl = null;
    const resourceUrl = this.resourceUrl;
    this.resourceUrl = null;
    this.videoSender = null;
    if (this.pc) {
      this.pc.onconnectionstatechange = null;
      this.pc.oniceconnectionstatechange = null;
      try {
        this.pc.close();
      } catch {
        // ignore
      }
      this.pc = null;
    }
    if (resourceUrl) {
      try {
        await fetch(resourceUrl, { method: 'DELETE', keepalive: true });
      } catch {
        // ignore cleanup failure
      }
    }
  }

  async stop(): Promise<void> {
    await this.stopInternal(true);
  }
}

export class WhepAudioPlayer {
  private pc: RTCPeerConnection | null = null;
  private resourceUrl: string | null = null;
  private iceServers: RTCIceServer[];
  private onStateChange?: (state: RTCPeerConnectionState) => void;

  constructor(opts: { iceServers?: RTCIceServer[]; onStateChange?: (state: RTCPeerConnectionState) => void }) {
    this.iceServers = opts.iceServers || [];
    this.onStateChange = opts.onStateChange;
  }

  async start(whepUrl: string, audioEl: HTMLAudioElement): Promise<void> {
    await this.stop();
    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      bundlePolicy: 'max-bundle',
      iceCandidatePoolSize: 2,
    });
    this.pc = pc;
    const remoteStream = new MediaStream();

    pc.onconnectionstatechange = () => {
      this.onStateChange?.(pc.connectionState);
    };

    pc.ontrack = (ev) => {
      remoteStream.addTrack(ev.track);
      audioEl.srcObject = remoteStream;
      if ('playoutDelayHint' in ev.receiver) {
        try {
          (ev.receiver as RTCRtpReceiver & { playoutDelayHint?: number }).playoutDelayHint = 0;
        } catch {
          // ignore
        }
      }
      audioEl.play().catch(() => {
        // Handled by unlock audio prompt in UI
      });
    };

    pc.addTransceiver('audio', { direction: 'recvonly' });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc, 1500);

    const resp = await fetch(whepUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp' },
      body: pc.localDescription?.sdp || offer.sdp,
    });

    if (!resp.ok) {
      await this.stop();
      throw new Error(`对讲拉流失败 (${resp.status})`);
    }

    const loc = resp.headers.get('location');
    if (loc) this.resourceUrl = loc;
    const answerSdp = await resp.text();
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
  }

  async stop(): Promise<void> {
    const resourceUrl = this.resourceUrl;
    this.resourceUrl = null;
    if (this.pc) {
      this.pc.onconnectionstatechange = null;
      this.pc.ontrack = null;
      try {
        this.pc.close();
      } catch {
        // ignore
      }
      this.pc = null;
    }
    if (resourceUrl) {
      try {
        await fetch(resourceUrl, { method: 'DELETE' });
      } catch {
        // ignore
      }
    }
  }
}

export function detectTorchSupport(stream: MediaStream | null): boolean {
  if (!stream) return false;
  const track = stream.getVideoTracks()[0];
  if (!track || typeof track.getCapabilities !== 'function') return false;
  try {
    const caps = track.getCapabilities() as MediaTrackCapabilities & { torch?: boolean };
    return Boolean(caps.torch);
  } catch {
    return false;
  }
}

export async function setTorchEnabled(stream: MediaStream | null, enabled: boolean): Promise<boolean> {
  if (!stream) return false;
  const track = stream.getVideoTracks()[0];
  if (!track) return false;
  try {
    await track.applyConstraints({
      advanced: [{ torch: enabled } as MediaTrackConstraintSet],
    });
    return true;
  } catch {
    return false;
  }
}
