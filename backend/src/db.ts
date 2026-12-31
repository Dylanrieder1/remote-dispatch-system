import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

export const db = new DatabaseSync(config.sqlitePath);

export function initDatabase(): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      invite_token TEXT,
      created_at INTEGER NOT NULL,
      ended_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS streams (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      stream_key TEXT NOT NULL UNIQUE,
      app TEXT NOT NULL DEFAULT 'live',
      role TEXT NOT NULL DEFAULT 'field',
      device_name TEXT NOT NULL DEFAULT '现场手机',
      status TEXT NOT NULL DEFAULT 'created',
      source_type TEXT NOT NULL DEFAULT 'unknown',
      created_at INTEGER NOT NULL,
      last_live_at INTEGER,
      last_offline_at INTEGER,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS publish_tokens (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      stream_key TEXT NOT NULL,
      app TEXT NOT NULL DEFAULT 'live',
      role TEXT NOT NULL DEFAULT 'field',
      token_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      used_count INTEGER NOT NULL DEFAULT 0,
      last_used_at INTEGER,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS play_tokens (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      stream_key TEXT NOT NULL,
      app TEXT NOT NULL DEFAULT 'live',
      token_hash TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      sender TEXT NOT NULL,
      sender_name TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS annotations (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      stream_key TEXT,
      author_role TEXT NOT NULL DEFAULT 'platform',
      author_name TEXT NOT NULL DEFAULT '指挥台',
      title TEXT NOT NULL DEFAULT '远程标注',
      image_path TEXT NOT NULL,
      base_image_path TEXT,
      shapes_json TEXT NOT NULL DEFAULT '[]',
      text_note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS photos (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      stream_key TEXT,
      device_name TEXT NOT NULL DEFAULT '现场手机',
      file_path TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS recordings (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      stream_key TEXT,
      source TEXT NOT NULL,
      file_path TEXT NOT NULL,
      mime_type TEXT NOT NULL DEFAULT 'video/mp4',
      size_bytes INTEGER NOT NULL DEFAULT 0,
      duration_sec REAL,
      status TEXT NOT NULL DEFAULT 'ready',
      created_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      stream_key TEXT,
      event_type TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT 'system',
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ai_models (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      model_type TEXT NOT NULL DEFAULT 'yolov11',
      file_path TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      input_size INTEGER NOT NULL DEFAULT 640,
      labels_json TEXT NOT NULL DEFAULT '[]',
      default_conf REAL NOT NULL DEFAULT 0.35,
      default_iou REAL NOT NULL DEFAULT 0.45,
      is_builtin INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ai_rules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      session_id TEXT,
      stream_key TEXT,
      model_id TEXT NOT NULL,
      target_classes_json TEXT NOT NULL DEFAULT '[]',
      roi_polygons_json TEXT NOT NULL DEFAULT '[]',
      conf_threshold REAL NOT NULL DEFAULT 0.35,
      iou_threshold REAL NOT NULL DEFAULT 0.45,
      sample_interval_ms INTEGER NOT NULL DEFAULT 1200,
      cooldown_sec INTEGER NOT NULL DEFAULT 15,
      notify_mobile INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (model_id) REFERENCES ai_models(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ai_alerts (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      stream_key TEXT,
      rule_id TEXT,
      rule_name TEXT NOT NULL DEFAULT '',
      model_id TEXT,
      model_name TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0,
      box_json TEXT,
      snapshot_path TEXT,
      source TEXT NOT NULL DEFAULT 'browser',
      status TEXT NOT NULL DEFAULT 'new',
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_streams_session ON streams(session_id);
    CREATE INDEX IF NOT EXISTS idx_tokens_stream ON publish_tokens(stream_key);
    CREATE INDEX IF NOT EXISTS idx_play_tokens_stream ON play_tokens(stream_key);
    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_annotations_session ON annotations(session_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_photos_session ON photos(session_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_recordings_session ON recordings(session_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_events_type ON events(event_type, created_at);
    CREATE INDEX IF NOT EXISTS idx_ai_rules_session ON ai_rules(session_id);
    CREATE INDEX IF NOT EXISTS idx_ai_rules_model ON ai_rules(model_id);
    CREATE INDEX IF NOT EXISTS idx_ai_alerts_session ON ai_alerts(session_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_ai_alerts_status ON ai_alerts(status, created_at);
  `);

  // Safe migration for existing SQLite databases created before bidirectional annotation support
  const annCols = db.prepare('PRAGMA table_info(annotations)').all() as Array<{ name: string }>;
  const colNames = new Set(annCols.map((c) => c.name));
  if (!colNames.has('author_role')) {
    db.exec("ALTER TABLE annotations ADD COLUMN author_role TEXT NOT NULL DEFAULT 'platform'");
  }
  if (!colNames.has('author_name')) {
    db.exec("ALTER TABLE annotations ADD COLUMN author_name TEXT NOT NULL DEFAULT '指挥台'");
  }

  const sessCols = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
  if (!sessCols.some((c) => c.name === 'invite_token')) {
    db.exec('ALTER TABLE sessions ADD COLUMN invite_token TEXT');
  }
}
