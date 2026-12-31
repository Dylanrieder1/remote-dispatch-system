import type { WebRtcStatsSnapshot } from '../types';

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

export class WhepPlayer {
  private pc: RTCPeerConnection | null = null;
  private resourceUrl: string | null = null;
  private statsTimer: number | null = null;
  private prevBytes = 0;
  private prevTs = 0;
  private playSeq = 0;
  private abortCtrl: AbortController | null = null;
  private iceServers: RTCIceServer[];
  private onStateChange?: (state: RTCPeerConnectionState) => void;
  private onStats?: (stats: WebRtcStatsSnapshot) => void;
  public stream: MediaStream | null = null;

  constructor(opts: {
    iceServers?: RTCIceServer[];
    onStateChange?: (state: RTCPeerConnectionState) => void;
    onStats?: (stats: WebRtcStatsSnapshot) => void;
  }) {
    this.iceServers = opts.iceServers || [];
    this.onStateChange = opts.onStateChange;
    this.onStats = opts.onStats;
  }

  async play(whepUrl: string, videoEl: HTMLVideoElement): Promise<'started' | 'aborted'> {
    const seq = ++this.playSeq;
    await this.stopInternal(false);
    const ac = new AbortController();
    this.abortCtrl = ac;

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      bundlePolicy: 'max-bundle',
      iceCandidatePoolSize: 2,
    });
    this.pc = pc;
    const remoteStream = new MediaStream();
    this.stream = remoteStream;
    this.prevBytes = 0;
    this.prevTs = 0;

    pc.onconnectionstatechange = () => {
      if (seq !== this.playSeq || this.pc !== pc) return;
      this.onStateChange?.(pc.connectionState);
    };
    pc.oniceconnectionstatechange = () => {
      if (seq !== this.playSeq || this.pc !== pc) return;
      const ice = pc.iceConnectionState;
      if (ice === 'connected' || ice === 'completed') this.onStateChange?.('connected');
      else if (ice === 'failed') this.onStateChange?.('failed');
      else if (ice === 'disconnected') this.onStateChange?.('disconnected');
    };

    pc.ontrack = (ev) => {
      if (seq !== this.playSeq || this.pc !== pc) return;
      remoteStream.addTrack(ev.track);
      videoEl.srcObject = remoteStream;
      if ('playoutDelayHint' in ev.receiver) {
        try {
          (ev.receiver as RTCRtpReceiver & { playoutDelayHint?: number }).playoutDelayHint = 0;
        } catch {
          // ignore
        }
      }
      videoEl.play().catch(() => {
        // user can unmute/play manually if browser blocks autoplay with audio
      });
    };

    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc, 1500);
    if (seq !== this.playSeq || ac.signal.aborted) {
      pc.close();
      return 'aborted';
    }

    let resp: Response;
    try {
      resp = await fetch(whepUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: pc.localDescription?.sdp || offer.sdp,
        signal: ac.signal,
      });
    } catch (err) {
      if (seq !== this.playSeq || ac.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
        try {
          pc.close();
        } catch {
          // ignore
        }
        return 'aborted';
      }
      throw err;
    }

    if (seq !== this.playSeq) {
      const staleLoc = resp.headers.get('location');
      if (staleLoc) fetch(staleLoc, { method: 'DELETE', keepalive: true }).catch(() => undefined);
      pc.close();
      return 'aborted';
    }

    if (!resp.ok) {
      const detail = await resp.text().catch(() => '');
      await this.stopInternal(false);
      if (resp.status === 502 || resp.status === 504) {
        throw new Error('无法连接 SRS 服务，请检查 Docker Compose 是否已启动');
      }
      if (resp.status === 404) {
        throw new Error('流尚未推上线或已结束（404）');
      }
      throw new Error(`WHEP 拉流失败 (${resp.status})${detail ? `: ${detail.slice(0, 120)}` : ''}`);
    }

    const loc = resp.headers.get('location');
    if (loc) this.resourceUrl = loc;

    const answerSdp = await resp.text();
    if (seq !== this.playSeq || this.pc !== pc) {
      if (loc) fetch(loc, { method: 'DELETE', keepalive: true }).catch(() => undefined);
      pc.close();
      return 'aborted';
    }
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });

    this.startStatsPolling(videoEl);
    return 'started';
  }

  private startStatsPolling(videoEl: HTMLVideoElement): void {
    this.stopStatsPolling();
    this.statsTimer = window.setInterval(async () => {
      if (!this.pc || this.pc.connectionState === 'closed' || !this.onStats) {
        this.stopStatsPolling();
        return;
      }
      try {
        const stats = await this.pc.getStats();
        let rttMs: number | null = null;
        let jitterMs: number | null = null;
        let packetsLost = 0;
        let fps: number | null = null;
        let bytesReceived = 0;
        let ts = 0;

        stats.forEach((report) => {
          if (report.type === 'candidate-pair' && report.state === 'succeeded') {
            if (typeof report.currentRoundTripTime === 'number') {
              rttMs = Math.round(report.currentRoundTripTime * 1000);
            }
          }
          if (report.type === 'inbound-rtp' && report.kind === 'video') {
            if (typeof report.jitter === 'number') jitterMs = Math.round(report.jitter * 1000);
            if (typeof report.packetsLost === 'number') packetsLost = report.packetsLost;
            if (typeof report.framesPerSecond === 'number') fps = Math.round(report.framesPerSecond);
            if (typeof report.bytesReceived === 'number') bytesReceived = report.bytesReceived;
            if (typeof report.timestamp === 'number') ts = report.timestamp;
          }
        });

        let bitrateKbps: number | null = null;
        if (this.prevTs > 0 && ts > this.prevTs && bytesReceived >= this.prevBytes) {
          const deltaBits = (bytesReceived - this.prevBytes) * 8;
          const deltaSec = (ts - this.prevTs) / 1000;
          bitrateKbps = Math.round(deltaBits / deltaSec / 1000);
        }
        if (ts > 0) {
          this.prevTs = ts;
          this.prevBytes = bytesReceived;
        }

        const resolution =
          videoEl.videoWidth > 0 && videoEl.videoHeight > 0
            ? `${videoEl.videoWidth}×${videoEl.videoHeight}`
            : '-';

        this.onStats({ rttMs, jitterMs, bitrateKbps, packetsLost, fps, resolution });
      } catch {
        // ignore stats errors
      }
    }, 1000);
  }

  private stopStatsPolling(): void {
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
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
    if (bumpSeq) this.playSeq++;
    this.abortCtrl?.abort();
    this.abortCtrl = null;
    this.stopStatsPolling();
    const resourceUrl = this.resourceUrl;
    this.resourceUrl = null;
    this.stream = null;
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
        await fetch(resourceUrl, { method: 'DELETE', keepalive: true });
      } catch {
        // ignore
      }
    }
  }

  async stop(): Promise<void> {
    await this.stopInternal(true);
  }
}

export class WhipAudioPublisher {
  private pc: RTCPeerConnection | null = null;
  private resourceUrl: string | null = null;
  private localStream: MediaStream | null = null;
  private iceServers: RTCIceServer[];
  private onStateChange?: (state: RTCPeerConnectionState) => void;

  constructor(opts: { iceServers?: RTCIceServer[]; onStateChange?: (state: RTCPeerConnectionState) => void }) {
    this.iceServers = opts.iceServers || [];
    this.onStateChange = opts.onStateChange;
  }

  async start(whipUrl: string): Promise<void> {
    await this.stop();
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('当前环境无法调用麦克风（需 localhost 或 HTTPS）');
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    this.localStream = stream;

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      bundlePolicy: 'max-bundle',
      iceCandidatePoolSize: 2,
    });
    this.pc = pc;
    pc.onconnectionstatechange = () => this.onStateChange?.(pc.connectionState);

    const audioTrack = stream.getAudioTracks()[0];
    if (audioTrack) {
      pc.addTransceiver(audioTrack, { direction: 'sendonly', streams: [stream] });
    }

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc, 1500);

    const resp = await fetch(whipUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp' },
      body: pc.localDescription?.sdp || offer.sdp,
    });

    if (!resp.ok) {
      await this.stop();
      if (resp.status === 401 || resp.status === 403) {
        throw new Error('对讲推流 Token 鉴权失败');
      }
      throw new Error(`对讲 WHIP 推流失败 (${resp.status})`);
    }

    const loc = resp.headers.get('location');
    if (loc) this.resourceUrl = loc;
    const answerSdp = await resp.text();
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
  }

  setMuted(muted: boolean): void {
    this.localStream?.getAudioTracks().forEach((t) => {
      t.enabled = !muted;
    });
  }

  async stop(): Promise<void> {
    const resourceUrl = this.resourceUrl;
    this.resourceUrl = null;
    if (this.localStream) {
      this.localStream.getTracks().forEach((t) => t.stop());
      this.localStream = null;
    }
    if (this.pc) {
      this.pc.onconnectionstatechange = null;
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
