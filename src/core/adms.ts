/**
 * ADMS push bridge: makes this simulated terminal behave like a ZKTeco device in
 * "Cloud Server / ADMS" mode. The device calls the server over HTTP; the server
 * never connects to the device.
 *
 *   GET  /iclock/cdata?SN=..&options=all   handshake (403 while the server has not approved us)
 *   POST /iclock/cdata?table=options       counts and firmware info
 *   POST /iclock/cdata?table=ATTLOG        punches
 *   POST /iclock/cdata?table=OPERLOG       fingerprint captures (FP lines)
 *   POST /iclock/cdata?table=BIODATA       face captures (BIODATA Type=9)
 *   GET  /iclock/getrequest                poll for queued commands "C:<id>:<command>"
 *   POST /iclock/devicecmd                 command results "ID=..&Return=..&CMD=.."
 *
 * Line formats copy what a real nFace128 (push 2.4.1) sent. Templates are random bytes:
 * nothing here is biometric. Enabled only when ZK_ADMS_URL is set.
 */
import { randomBytes } from 'node:crypto';
import type http from 'node:http';
import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import type { Store } from '../store/types.js';
import type { AttendanceRecord } from '../protocol/records.js';
import { getZonedTimeFields } from '../protocol/timecodec.js';
import type { DeviceState } from './device.js';
import type { EventBus } from './events.js';

export type AdmsState = 'disabled' | 'connecting' | 'pending' | 'approved' | 'blocked' | 'offline';

export interface AdmsStatus {
  enabled: boolean;
  server: string | null;
  serial: string;
  state: AdmsState;
  lastContact: string | null;
  lastError: string | null;
  queuedPunches: number;
  commandsDone: number;
  faces: string[];
}

interface Deps {
  config: Config;
  store: Store;
  device: DeviceState;
  bus: EventBus;
  logger: Logger;
}

const pad = (n: number) => String(n).padStart(2, '0');

export class AdmsBridge {
  private state: AdmsState;
  private lastContact: Date | null = null;
  private lastError: string | null = null;
  private readonly pendingPunches: string[] = [];
  private readonly faces = new Set<string>();
  private commandsDone = 0;
  private stamp = 0;
  private opStamp = 0;
  private timer: NodeJS.Timeout | undefined;
  private busy = false;
  private stopped = false;

  constructor(private readonly deps: Deps) {
    this.state = deps.config.admsUrl ? 'connecting' : 'disabled';
  }

  get enabled(): boolean {
    return Boolean(this.deps.config.admsUrl);
  }

  private get serial(): string {
    return this.deps.config.serial;
  }

  start(): void {
    if (!this.enabled) return;
    this.deps.bus.on('punch', (record) => this.queuePunch(record));
    void this.loadFaces();
    this.deps.logger.info('ADMS push enabled', { server: this.deps.config.admsUrl, serial: this.serial });
    this.schedule(500);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  status(): AdmsStatus {
    return {
      enabled: this.enabled,
      server: this.deps.config.admsUrl || null,
      serial: this.serial,
      state: this.state,
      lastContact: this.lastContact?.toISOString() ?? null,
      lastError: this.lastError,
      queuedPunches: this.pendingPunches.length,
      commandsDone: this.commandsDone,
      faces: [...this.faces],
    };
  }

  /** REST: GET /api/adms/status, POST /api/adms/capture {userId}. */
  async handle(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): Promise<void> {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify(body));
    };
    if (pathname === '/api/adms/status' && req.method === 'GET') return send(200, this.status());
    if (pathname === '/api/adms/capture' && req.method === 'POST') {
      const raw = await new Promise<string>((resolve) => {
        let data = '';
        req.on('data', (chunk) => (data += chunk));
        req.on('end', () => resolve(data));
      });
      let userId = '';
      try {
        userId = String((JSON.parse(raw || '{}') as { userId?: unknown }).userId ?? '').trim();
      } catch {
        return send(400, { result: 'fail', reason: 'invalid JSON' });
      }
      const result = await this.capture(userId);
      return send(result.ok ? 200 : 422, result);
    }
    return send(404, { result: 'fail', reason: 'unknown ADMS endpoint' });
  }

  /**
   * Simulates capturing a face and a fingerprint on an enrolment station: the
   * template is stored on the device (so a fingerprint SCAN is accepted) and
   * uploaded to the server exactly as the real device uploads it.
   */
  async capture(userId: string): Promise<{ ok: boolean; reason?: string }> {
    if (!/^[0-9]{1,9}$/.test(userId)) return { ok: false, reason: 'PIN must be 1 to 9 digits' };
    const user = await this.deps.store.getUserByUserId(userId);
    if (!user) return { ok: false, reason: 'this PIN is not on the device yet' };

    const fid = 6;
    const fp = randomBytes(600);
    const face = randomBytes(1200);
    await this.deps.store.saveTemplate({ uid: user.uid, finger: fid, template: fp, flag: 1, format: 'synthetic' });
    this.deps.bus.emit('template', { uid: user.uid, finger: fid, action: 'write' });
    this.faces.add(userId);
    await this.saveFaces();

    const fpB64 = fp.toString('base64');
    const faceB64 = face.toString('base64');
    const time = this.deviceTimeString(this.deps.device.now());
    const operlog = [
      `OPLOG 6\t0\t${time}\t${userId}\t${fid}\t0\t0`,
      `FP PIN=${userId}\tFID=${fid}\tSize=${fpB64.length}\tValid=1\tTMP=${fpB64}`,
    ].join('\n');
    const biodata = `BIODATA Pin=${userId}\tNo=0\tIndex=0\tValid=1\tDuress=0\tType=9\tMajorVer=35\tMinorVer=4\tFormat=0\tTmp=${faceB64}`;

    try {
      await this.post(`table=OPERLOG&OpStamp=${++this.opStamp}`, operlog);
      await this.post('table=BIODATA', biodata);
      this.deps.logger.info('ADMS capture uploaded', { userId });
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: `upload failed: ${String(err)}` };
    }
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), ms);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    if (this.busy) return this.schedule(1000);
    this.busy = true;
    let next = this.deps.config.admsPollSeconds * 1000;
    try {
      if (this.state !== 'approved') {
        await this.handshake();
      }
      if (this.state === 'approved') {
        await this.flushPunches();
        await this.poll();
      } else {
        next = 10_000; // a pending or blocked device retries slowly, keeping its data
      }
    } catch (err) {
      this.state = 'offline';
      this.lastError = String(err);
      next = 10_000;
    } finally {
      this.busy = false;
      this.schedule(next);
    }
  }

  private async handshake(): Promise<void> {
    const res = await this.request(
      'GET',
      `/iclock/cdata?SN=${this.serial}&options=all&pushver=2.4.1&language=69&DeviceType=att&PushOptionsFlag=1`,
    );
    this.lastContact = new Date();
    if (res.status === 403) {
      this.state = res.body.includes('BLOCKED') ? 'blocked' : 'pending';
      this.lastError = null;
      return;
    }
    if (res.status !== 200) throw new Error(`handshake HTTP ${res.status}: ${res.body.slice(0, 80)}`);
    this.state = 'approved';
    this.lastError = null;
    await this.sendOptions();
  }

  private async sendOptions(): Promise<void> {
    const counts = await this.deps.store.counts();
    const options = [
      `~DeviceName=${this.deps.device.getIdentity().name}`,
      `UserCount=${counts.users}`,
      `FPCount=${counts.templates}`,
      `FaceCount=${this.faces.size}`,
      `TransactionCount=${counts.attendance}`,
      'FWVersion=SIMULATOR-ADMS-1.0',
      'PushVersion=Ver 3.0.6S-20240829',
      'FaceVersion=35',
      'FPVersion=10',
      'MultiBioDataSupport=0:1:0:0:0:0:0:0:0:1',
    ].join(',');
    await this.post('table=options', options);
  }

  private queuePunch(record: AttendanceRecord): void {
    if (!this.enabled) return;
    const time = this.deviceTimeString(record.time);
    // Labels off (StateMode=0): real devices send status 255; the server decides in/out.
    this.pendingPunches.push(`${record.deviceUserId}\t${time}\t255\t${record.verifyType}\t0\t0\t0\t0\t0\t0`);
    if (this.state === 'approved') this.schedule(100);
  }

  /** Punches made while offline or pending stay queued and are sent later, like a real device. */
  private async flushPunches(): Promise<void> {
    while (this.pendingPunches.length > 0) {
      const batch = this.pendingPunches.slice(0, 50);
      const res = await this.request('POST', `/iclock/cdata?SN=${this.serial}&table=ATTLOG&Stamp=${++this.stamp}`, batch.join('\n'));
      if (res.status !== 200) {
        if (res.status === 403) this.state = res.body.includes('BLOCKED') ? 'blocked' : 'pending';
        throw new Error(`ATTLOG HTTP ${res.status}`);
      }
      this.pendingPunches.splice(0, batch.length);
      this.lastContact = new Date();
    }
  }

  private async poll(): Promise<void> {
    const counts = await this.deps.store.counts();
    const info = ['SIMULATOR-ADMS-1.0', counts.users, counts.templates, counts.attendance, '127.0.0.1', 10, 35, 12, this.faces.size].join(',');
    const res = await this.request('GET', `/iclock/getrequest?SN=${this.serial}&INFO=${encodeURIComponent(info)}`);
    this.lastContact = new Date();
    if (res.status === 403) {
      this.state = res.body.includes('BLOCKED') ? 'blocked' : 'pending';
      return;
    }
    if (res.status !== 200) throw new Error(`getrequest HTTP ${res.status}`);

    const results: string[] = [];
    let changed = false;
    for (const line of res.body.split(/\r?\n/)) {
      const match = /^C:(\d+):(.*)$/.exec(line.trim());
      if (!match) continue;
      const id = match[1] ?? '';
      const command = match[2] ?? '';
      const code = await this.execute(command);
      if (code === 0) changed = true;
      results.push(`ID=${id}&Return=${code}&CMD=${command.split(' ')[0]}`);
      this.commandsDone++;
    }
    if (results.length > 0) {
      await this.post('', results.join('\n'), '/iclock/devicecmd');
      if (changed) await this.sendOptions();
    }
  }

  /** Executes one server command; returns the device's return code (0 = done, -1002 = unsupported). */
  private async execute(command: string): Promise<number> {
    const { store, bus, logger } = this.deps;
    const fields = (text: string) => {
      const out: Record<string, string> = {};
      for (const pair of text.split('\t')) {
        const i = pair.indexOf('=');
        if (i > 0) out[pair.slice(0, i).toLowerCase()] = pair.slice(i + 1);
      }
      return out;
    };

    try {
      if (command.startsWith('DATA UPDATE USERINFO ')) {
        const f = fields(command.slice('DATA UPDATE USERINFO '.length));
        const pin = f.pin ?? '';
        if (!/^[0-9]{1,9}$/.test(pin)) return -1;
        const existing = await store.getUserByUserId(pin);
        await store.upsertUser({
          uid: existing?.uid ?? (await store.nextUid()),
          userId: pin,
          name: (f.name ?? '').slice(0, 24),
          role: Number(f.pri ?? 0) || 0,
          password: '',
          card: 0,
          enabled: true,
        });
        bus.emit('users', { reason: 'user-write' });
        return 0;
      }
      if (command.startsWith('DATA DELETE USERINFO ')) {
        const pin = fields(command.slice('DATA DELETE USERINFO '.length)).pin ?? '';
        const user = await store.getUserByUserId(pin);
        if (user) {
          await store.deleteTemplatesForUser(user.uid);
          await store.deleteUser(user.uid);
          this.faces.delete(pin);
          await this.saveFaces();
          bus.emit('users', { reason: 'user-delete' });
        }
        return 0;
      }
      if (command.startsWith('DATA UPDATE FINGERTMP ')) {
        const f = fields(command.slice('DATA UPDATE FINGERTMP '.length));
        const user = await store.getUserByUserId(f.pin ?? '');
        if (!user || !f.tmp) return -1;
        const finger = Number(f.fid ?? 0) || 0;
        await store.saveTemplate({ uid: user.uid, finger, template: Buffer.from(f.tmp, 'base64'), flag: 1, format: 'synthetic' });
        bus.emit('template', { uid: user.uid, finger, action: 'write' });
        return 0;
      }
      if (command.startsWith('DATA UPDATE BIODATA ')) {
        const f = fields(command.slice('DATA UPDATE BIODATA '.length));
        const pin = f.pin ?? '';
        if (!(await store.getUserByUserId(pin))) return -1;
        this.faces.add(pin);
        await this.saveFaces();
        return 0;
      }
      if (command.startsWith('SET OPTION ')) {
        const [key, ...value] = command.slice('SET OPTION '.length).split('=');
        if (!key) return -1;
        await store.setOption(key.trim(), value.join('=').trim());
        bus.emit('users', { reason: 'option-write' });
        return 0;
      }
      if (command === 'REBOOT') return 0;
      if (command === 'CHECK' || command === 'INFO') return 0;
      if (command.startsWith('DATA QUERY ATTLOG')) {
        // Re-upload every stored punch (the server ignores duplicates).
        for (const rec of await store.getAttendance()) this.queuePunch(rec);
        return 0;
      }
      if (command === 'CLEAR LOG') {
        await store.clearAttendance();
        bus.emit('users', { reason: 'clear-attlog' });
        return 0;
      }
    } catch (err) {
      logger.warn('ADMS command failed', { command: command.slice(0, 60), err: String(err) });
      return -1;
    }
    logger.info('ADMS command not supported', { command: command.slice(0, 60) });
    return -1002;
  }

  private deviceTimeString(date: Date): string {
    const t = getZonedTimeFields(date, this.deps.config.timeZone);
    return `${t.year}-${pad(t.month)}-${pad(t.day)} ${pad(t.hour)}:${pad(t.minute)}:${pad(t.second)}`;
  }

  private async post(query: string, body: string, path = '/iclock/cdata'): Promise<void> {
    const sep = query ? `&${query}` : '';
    const res = await this.request('POST', `${path}?SN=${this.serial}${sep}`, body);
    if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${res.body.slice(0, 80)}`);
    this.lastContact = new Date();
  }

  private async request(method: string, path: string, body?: string): Promise<{ status: number; body: string }> {
    const url = `${this.deps.config.admsUrl.replace(/\/$/, '')}${path}`;
    const init: RequestInit = { method, headers: { 'content-type': 'text/plain' }, signal: AbortSignal.timeout(10_000) };
    if (body !== undefined) init.body = body;
    const response = await fetch(url, init);
    return { status: response.status, body: await response.text() };
  }

  private async loadFaces(): Promise<void> {
    const stored = await this.deps.store.getOption('adms.faces');
    for (const pin of (stored ?? '').split(',').filter(Boolean)) this.faces.add(pin);
  }

  private async saveFaces(): Promise<void> {
    await this.deps.store.setOption('adms.faces', [...this.faces].join(','));
  }
}
