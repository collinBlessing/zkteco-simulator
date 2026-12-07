#!/usr/bin/env node
// Starts several simulated terminals in ADMS push mode, each with its own serial
// number, name, ports and saved data, all pointing at one attendance server.
//
//   node scripts/fleet.mjs                         # 3 devices -> http://127.0.0.1:12345
//   node scripts/fleet.mjs --server http://127.0.0.1:12345 --count 4
//
// Device n gets serial MUSTSIM00n, screen http://localhost:303n/ and its data in ./data/fleet/.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const server = arg('server', process.env.ZK_ADMS_URL || 'http://127.0.0.1:12345');
const count = Math.max(1, Math.min(9, Number(arg('count', '3')) || 3));
const names = ['HR Enrolment Station', 'Kihumuro Main Gate', 'Town Campus Library', 'Kihumuro Admin Block', 'Medical School Entrance', 'Library Annex', 'Science Block', 'Sports Complex', 'Staff Canteen'];

mkdirSync(path.join(root, 'data', 'fleet'), { recursive: true });
const children = [];

for (let n = 1; n <= count; n++) {
  const serial = `MUSTSIM00${n}`;
  const env = {
    ...process.env,
    ZK_ADMS_URL: server,
    ZK_SERIAL: serial,
    ZK_DEVICE_NAME: names[n - 1] ?? `Simulated device ${n}`,
    ZK_HTTP_PORT: String(3030 + n),
    ZK_TCP_PORT: String(4370 + n),
    ZK_SEED: 'empty',
    ZK_STORE: 'sqlite',
    ZK_SQLITE_PATH: path.join(root, 'data', 'fleet', `${serial}.sqlite`),
    ZK_TIME_ZONE: 'Africa/Kampala',
    ZK_LOG_LEVEL: 'warn',
    // Each device's own screen must be allowed to press its buttons (SCAN, Capture).
    ALLOWED_ORIGINS: [process.env.ALLOWED_ORIGINS, `http://localhost:${3030 + n}`, `http://127.0.0.1:${3030 + n}`].filter(Boolean).join(','),
  };
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const tag = `[${serial}]`;
  child.stdout.on('data', (d) => process.stdout.write(String(d).replace(/^/gm, `${tag} `)));
  child.stderr.on('data', (d) => process.stderr.write(String(d).replace(/^/gm, `${tag} `)));
  child.on('exit', (code) => console.log(`${tag} stopped (${code})`));
  children.push(child);
  console.log(`${tag} ${env.ZK_DEVICE_NAME}: screen http://localhost:${env.ZK_HTTP_PORT}/  -> server ${server}`);
}

const stop = () => {
  for (const child of children) child.kill('SIGTERM');
  setTimeout(() => process.exit(0), 500);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
