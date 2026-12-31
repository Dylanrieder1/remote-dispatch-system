import fs from 'node:fs';
import path from 'node:path';
import selfsigned from 'selfsigned';
import { config } from '../config.js';

function isIpv4(value: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(value);
}

export async function ensureSelfSignedCert(candidateIp: string): Promise<{ key: string; cert: string }> {
  const certDir = config.certsDir;
  fs.mkdirSync(certDir, { recursive: true });

  const certPath = path.join(certDir, 'server.crt');
  const keyPath = path.join(certDir, 'server.key');
  const metaPath = path.join(certDir, '.candidate_ip');

  const cachedIp = fs.existsSync(metaPath) ? fs.readFileSync(metaPath, 'utf8').trim() : '';
  if (cachedIp === candidateIp && fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    return {
      key: fs.readFileSync(keyPath, 'utf8'),
      cert: fs.readFileSync(certPath, 'utf8'),
    };
  }

  const altNames: Array<{ type: 2 | 7; value?: string; ip?: string }> = [
    { type: 2, value: 'localhost' },
    { type: 7, ip: '127.0.0.1' },
  ];

  if (candidateIp && candidateIp !== '127.0.0.1' && candidateIp !== 'localhost') {
    if (isIpv4(candidateIp)) {
      altNames.push({ type: 7, ip: candidateIp });
    } else {
      altNames.push({ type: 2, value: candidateIp });
    }
  }

  const notAfterDate = new Date();
  notAfterDate.setDate(notAfterDate.getDate() + 825);

  const pems = await selfsigned.generate(
    [{ name: 'commonName', value: candidateIp || 'localhost' }],
    {
      keyType: 'rsa',
      keySize: 2048,
      algorithm: 'sha256',
      notAfterDate,
      extensions: [
        { name: 'basicConstraints', cA: false, critical: true },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames },
      ],
    }
  );

  fs.writeFileSync(keyPath, pems.private, 'utf8');
  fs.writeFileSync(certPath, pems.cert, 'utf8');
  fs.writeFileSync(metaPath, candidateIp, 'utf8');

  return { key: pems.private, cert: pems.cert };
}
