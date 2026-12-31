import type { WsEnvelope } from '../types';

export class PlatformWsClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private closedManually = false;
  private url = '';
  private onMessage: (msg: WsEnvelope) => void;
  private onStatus: (connected: boolean) => void;

  constructor(opts: {
    onMessage: (msg: WsEnvelope) => void;
    onStatus: (connected: boolean) => void;
  }) {
    this.onMessage = opts.onMessage;
    this.onStatus = opts.onStatus;
  }

  connect(sessionId: string, name = '指挥台'): void {
    this.closedManually = false;
    let clientId = sessionStorage.getItem('rds_platform_client_id');
    if (!clientId) {
      clientId = `p_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
      sessionStorage.setItem('rds_platform_client_id', clientId);
    }
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    this.url = `${protocol}//${location.host}/ws?sessionId=${encodeURIComponent(sessionId)}&role=platform&name=${encodeURIComponent(name)}&clientId=${encodeURIComponent(clientId)}`;
    this.open();
  }

  private open(): void {
    if (this.closedManually) return;
    this.cleanupSocket();
    const ws = new WebSocket(this.url);
    this.ws = ws;

    ws.onopen = () => {
      this.onStatus(true);
      this.pingTimer = window.setInterval(() => {
        this.send('ping', { clientTs: Date.now() });
      }, 15000);
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as WsEnvelope;
        this.onMessage(msg);
      } catch {
        // ignore invalid json
      }
    };

    ws.onclose = () => {
      this.onStatus(false);
      this.stopPing();
      if (!this.closedManually) {
        this.reconnectTimer = window.setTimeout(() => this.open(), 2000);
      }
    };

    ws.onerror = () => {
      // handled by close
    };
  }

  send(type: string, data: Record<string, unknown>): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type, data }));
    }
  }

  private stopPing(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private cleanupSocket(): void {
    this.stopPing();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  close(): void {
    this.closedManually = true;
    this.cleanupSocket();
    this.onStatus(false);
  }
}
