import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const outDir = path.join(repoRoot, 'secrets');
fs.mkdirSync(outDir, { recursive: true });

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });

const privatePath = path.join(outDir, 'revx_key.pem');
const publicPath = path.join(outDir, 'revx_key.pub.pem');

fs.writeFileSync(privatePath, privatePem, { mode: 0o600 });
fs.chmodSync(privatePath, 0o600);
fs.writeFileSync(publicPath, publicPem);

console.log(`Wrote ${privatePath} (mode 600)`);
console.log(`Wrote ${publicPath}`);
console.log('Upload the public key in Revolut X → API Keys, then set REVX_API_KEY in .env');
