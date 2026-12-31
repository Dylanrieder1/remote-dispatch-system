import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import { config } from './config.js';
import { initDatabase } from './db.js';
import { apiRouter } from './routes/api.js';
import { hooksRouter } from './routes/hooks.js';
import { seedBuiltinModels } from './services/ai.js';
import { ensureSelfSignedCert } from './services/cert.js';
import { cleanupExpiredMedia } from './services/retention.js';
import { cleanupExpiredTokens } from './services/token.js';
import { attachWebSocketServer } from './ws/hub.js';

initDatabase();
seedBuiltinModels();

const initialTokens = cleanupExpiredTokens();
if (initialTokens.deletedPublish || initialTokens.deletedPlay) {
  console.log(
    `[rds-backend] expired token cleanup: pub=${initialTokens.deletedPublish}, play=${initialTokens.deletedPlay}`
  );
}
if (config.recordingRetentionDays > 0) {
  const initial = cleanupExpiredMedia();
  console.log(
    `[rds-backend] retention cleanup (${config.recordingRetentionDays}d): rec=${initial.deletedRecordings}, photo=${initial.deletedPhotos}, ann=${initial.deletedAnnotations}, alt=${initial.deletedAlerts}`
  );
}
setInterval(() => {
  cleanupExpiredTokens();
  if (config.recordingRetentionDays > 0) cleanupExpiredMedia();
}, 6 * 60 * 60 * 1000).unref();

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
// Restrict wildcard CORS when cloud authentication is enabled (platform/mobile are same-origin behind Caddy)
if (!config.authEnabled) {
  app.use(cors());
}

// Optional standalone reverse proxy for SRS WHIP/WHEP (mounted BEFORE express.json so SDP bodies pass through raw)
if (config.proxySrsRtc) {
  const srsUrl = new URL(config.srsApiBase);
  app.use('/rtc/v1', (req, res) => {
    const targetPath = `/rtc/v1${req.url || ''}`;
    const proxyHeaders: http.OutgoingHttpHeaders = { ...req.headers, host: srsUrl.host };
    delete proxyHeaders.connection;

    const client = srsUrl.protocol === 'https:' ? https : http;
    const proxyReq = client.request(
      {
        protocol: srsUrl.protocol,
        hostname: srsUrl.hostname,
        port: srsUrl.port || (srsUrl.protocol === 'https:' ? 443 : 80),
        method: req.method,
        path: targetPath,
        headers: proxyHeaders,
      },
      (proxyRes) => {
        const resHeaders: http.OutgoingHttpHeaders = { ...proxyRes.headers };
        if (typeof resHeaders.location === 'string') {
          resHeaders.location = resHeaders.location.replace(/^https?:\/\/[^/]+\/rtc\/v1\//, '/rtc/v1/');
        }
        res.writeHead(proxyRes.statusCode || 502, resHeaders);
        proxyRes.pipe(res);
      }
    );

    proxyReq.setTimeout(30000, () => {
      proxyReq.destroy(new Error('SRS proxy timeout'));
    });

    req.on('aborted', () => {
      proxyReq.destroy();
    });

    proxyReq.on('error', (err) => {
      if (!res.headersSent) {
        res.status(502).json({ error: `SRS unavailable: ${err.message}` });
      } else {
        res.end();
      }
    });

    req.pipe(proxyReq);
  });
}

// Allow larger JSON payloads only for screenshot/alert snapshot endpoints; keep global limit small against DoS
const largeJsonParser = express.json({ limit: '25mb' });
app.use('/api/sessions/:id/annotations', largeJsonParser);
app.use('/api/ai/alerts', largeJsonParser);
app.use('/api/internal/ai/alerts', largeJsonParser);
app.use(express.json({ limit: '2mb' }));

app.use('/api', apiRouter);
app.use('/api', hooksRouter);

// Optional standalone static hosting for built Vue3 apps (replaces Nginx in EXE mode)
if (config.staticMobileDir && fs.existsSync(config.staticMobileDir)) {
  app.use((req, res, next) => {
    if (req.path === '/m') {
      const qIdx = req.originalUrl.indexOf('?');
      const qs = qIdx >= 0 ? req.originalUrl.slice(qIdx) : '';
      res.redirect(301, `/m/${qs}`);
      return;
    }
    next();
  });
  app.use('/m', express.static(config.staticMobileDir));
  app.use('/m', (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }
    res.sendFile(path.join(config.staticMobileDir, 'index.html'));
  });
}

if (config.staticPlatformDir && fs.existsSync(config.staticPlatformDir)) {
  app.use(
    '/ort',
    express.static(path.join(config.staticPlatformDir, 'ort'), {
      maxAge: '7d',
      immutable: true,
    })
  );
  app.use(express.static(config.staticPlatformDir));
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }
    if (req.path.startsWith('/api') || req.path.startsWith('/ws') || req.path.startsWith('/rtc/')) {
      next();
      return;
    }
    res.sendFile(path.join(config.staticPlatformDir, 'index.html'));
  });
}

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  const message = err instanceof Error ? err.message : 'Internal server error';
  console.error('[backend:error]', message);
  res.status(500).json({ error: message });
});

async function main(): Promise<void> {
  const servers: Array<http.Server | https.Server> = [];

  if (config.enableHttps) {
    const tls = await ensureSelfSignedCert(config.candidateIp);
    const httpsServer = https.createServer({ key: tls.key, cert: tls.cert }, app);
    attachWebSocketServer(httpsServer);
    servers.push(httpsServer);

    await new Promise<void>((resolve, reject) => {
      httpsServer.once('error', reject);
      httpsServer.listen(config.httpsPort, '0.0.0.0', () => resolve());
    });
    console.log(`[rds-backend] HTTPS listening on https://0.0.0.0:${config.httpsPort}`);
  }

  const httpServer = http.createServer(app);
  attachWebSocketServer(httpServer);
  servers.push(httpServer);

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.port, '0.0.0.0', () => resolve());
  });

  console.log(`[rds-backend] HTTP listening on http://0.0.0.0:${config.port}`);
  console.log(`[rds-backend] sqlite: ${config.sqlitePath}`);
  console.log(`[rds-backend] srs api: ${config.srsApiBase}`);
  console.log(`[rds-backend] candidate ip: ${config.candidateIp}`);

  function shutdown(signal: string): void {
    console.log(`[rds-backend] received ${signal}, shutting down...`);
    let remaining = servers.length;
    for (const s of servers) {
      s.close(() => {
        remaining--;
        if (remaining <= 0) process.exit(0);
      });
    }
    setTimeout(() => process.exit(1), 5000).unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[rds-backend] fatal startup error:', err);
  process.exit(1);
});
