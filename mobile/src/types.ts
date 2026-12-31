export interface SessionRecord {
  id: string;
  code: string;
  title: string;
  status: 'active' | 'ended';
  createdAt: number;
  endedAt: number | null;
}

export interface StreamRecord {
  id: string;
  sessionId: string;
  streamKey: string;
  app: string;
  role: 'field' | 'intercom';
  deviceName: string;
  status: 'created' | 'live' | 'offline';
  whepUrl: string;
}

export interface JoinResponse {
  session: SessionRecord;
  stream: StreamRecord;
  publishToken: string;
  whipUrl: string;
  whepUrl: string;
  rtmpUrl: string;
  expiresAt: number;
  wsPath: string;
}

export interface ClientConfig {
  iceServers: RTCIceServer[];
  candidateIp: string;
  httpsPort: number;
}

export interface MessageRecord {
  id: string;
  sessionId: string;
  sender: 'platform' | 'mobile' | 'system';
  senderName: string;
  content: string;
  createdAt: number;
}

export interface AnnotationRecord {
  id: string;
  sessionId: string;
  streamKey: string | null;
  authorRole?: 'platform' | 'mobile';
  authorName?: string;
  title: string;
  imageUrl: string;
  baseImageUrl: string | null;
  shapesJson: string;
  textNote: string;
  createdAt: number;
}

export interface IntercomState {
  active: boolean;
  streamKey: string | null;
  whepUrl: string | null;
}

export interface WsEnvelope<T = unknown> {
  type: string;
  sessionId: string;
  ts: number;
  data: T;
}
