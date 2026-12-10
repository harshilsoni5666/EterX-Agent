import { execFile } from 'child_process';
import fs from 'node:fs/promises';
import http from 'http';
import https from 'https';
import { promisify } from 'util';
import { DiscoveredLocalServer, ServerAttribution } from './contracts';
import { getRegisteredProcessAttributions, readTerminalAttributions, type TrackedProcessAttribution } from './process-attribution';

const execFileAsync = promisify(execFile);

interface SocketListener {
  port: number;
  host: string;
  pid: number;
}

interface ProcessMeta {
  ppid: number;
  name: string;
  startedAt: number;
}

type HttpProbe = { protocol: 'http' | 'https'; statusCode?: number; title?: string };
const POLL_INTERVAL_MS = 3000;

export function parseWindowsNetstatTcpListeners(stdout: string): SocketListener[] {
  const seen = new Map<string, SocketListener>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !/^TCP\s+/i.test(line)) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;
    const localAddr = parts[1];
    const state = parts[3].toUpperCase();
    const pid = Number(parts[4]);
    if (state !== 'LISTENING' || !Number.isInteger(pid) || pid <= 4) continue;

    const lastColon = localAddr.lastIndexOf(':');
    if (lastColon <= 0) continue;
    const hostRaw = localAddr.slice(0, lastColon).replace(/^\[|\]$/g, '');
    const port = Number(localAddr.slice(lastColon + 1));
    if (!Number.isInteger(port) || port < 1024 || port > 65535) continue;

    if (
      hostRaw === '127.0.0.1' ||
      hostRaw === '0.0.0.0' ||
      hostRaw === '::1' ||
      hostRaw === '::'
    ) {
      const normalizedHost = hostRaw === '::1' || hostRaw === '::' ? '::1' : '127.0.0.1';
      const key = `${normalizedHost}:${port}`;
      if (!seen.has(key)) {
        seen.set(key, { port, host: normalizedHost, pid });
      }
    }
  }
  return [...seen.values()];
}

export function parsePosixLsofListeners(stdout: string): SocketListener[] {
  const seen = new Map<string, SocketListener>();
  let currentPid = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('p')) currentPid = Number(line.slice(1));
    if (!line.startsWith('n') || currentPid <= 0) continue;
    const value = line.slice(1);
    const index = value.lastIndexOf(':');
    const host = value.slice(0, index).replace(/^\[|\]$/g, '');
    const port = Number(value.slice(index + 1));
    if (index < 1 || !Number.isInteger(port) || port < 1024 || port > 65535) continue;
    if (!['*', '127.0.0.1', '0.0.0.0', '::1', '::'].includes(host)) continue;
    const addresses = host === '*' ? ['127.0.0.1', '::1'] : [host === '::' || host === '::1' ? '::1' : '127.0.0.1'];
    for (const address of addresses) {
      const key = address + ':' + port;
      if (!seen.has(key)) seen.set(key, { port, host: address, pid: currentPid });
    }
  }
  return [...seen.values()];
}

async function listListeningSockets(): Promise<SocketListener[]> {
  const options = { timeout: 3000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 };
  if (process.platform === 'win32') {
    const { stdout } = await execFileAsync('netstat.exe', ['-ano'], options).catch(() => ({ stdout: '' }));
    return parseWindowsNetstatTcpListeners(stdout);
  }
  const { stdout } = await execFileAsync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'], options)
    .catch(() => ({ stdout: '' }));
  if (stdout.trim()) return parsePosixLsofListeners(stdout);
  const result = await execFileAsync('ss', ['-ltnpH'], options).catch(() => ({ stdout: '' }));
  const listeners: SocketListener[] = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = line.match(/(127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|\*):(\d+)\b.*pid=(\d+)/);
    if (!match) continue;
    const [, address, rawPort, rawPid] = match;
    const port = Number(rawPort);
    if (port >= 1024) listeners.push({ port, host: address.startsWith('[') ? '::1' : '127.0.0.1', pid: Number(rawPid) });
  }
  return listeners;
}

async function listProcesses(): Promise<Map<number, ProcessMeta>> {
  const map = new Map<number, ProcessMeta>();
  const options = { timeout: 4500, maxBuffer: 4 * 1024 * 1024, windowsHide: true };
  if (process.platform === 'win32') {
    const command = "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,@{Name='StartedAt'; Expression={([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()}} | ConvertTo-Json -Compress";
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], options)
      .catch(() => ({ stdout: '' }));
    try {
      const parsed = JSON.parse(stdout || '[]');
      for (const row of Array.isArray(parsed) ? parsed : [parsed]) {
        if (Number.isInteger(row?.ProcessId)) {
          map.set(row.ProcessId, { ppid: Number(row.ParentProcessId), name: String(row.Name), startedAt: Number(row.StartedAt) });
        }
      }
    } catch { /* Listeners can still be displayed when process details are unavailable. */ }
    return map;
  }
  const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,lstart=,comm='], {
    ...options, env: { ...process.env, LC_ALL: 'C' },
  }).catch(() => ({ stdout: '' }));
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/);
    if (match) map.set(Number(match[1]), {
      ppid: Number(match[2]), name: match[4].split('/').pop() || match[4], startedAt: Date.parse(match[3]),
    });
  }
  return map;
}

async function probeHttpServer(host: string, port: number): Promise<HttpProbe | null> {
  const probe = (protocol: 'http' | 'https') => new Promise<HttpProbe | null>(resolve => {
    const client = protocol === 'https' ? https : http;
    const request = client.get({
      hostname: host, port, path: '/', agent: false, rejectUnauthorized: false,
      headers: { host: (host === '::1' ? '[::1]' : 'localhost') + ':' + port },
    }, response => {
      let snippet = '';
      const finish = () => {
        const title = snippet.match(/<title[^>]*>([^<]{1,120})<\/title>/i)?.[1].trim();
        resolve({ protocol, statusCode: response.statusCode, title });
        response.destroy();
      };
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        snippet += chunk.slice(0, Math.max(0, 4096 - snippet.length));
        if (snippet.length >= 4096 || /<\/title>/i.test(snippet)) finish();
      });
      response.once('end', finish);
      response.once('error', () => resolve(null));
      response.once('aborted', () => resolve(null));
    });
    const timer = setTimeout(() => { request.destroy(); resolve(null); }, 700);
    request.once('error', () => resolve(null));
    request.once('close', () => clearTimeout(timer));
  });
  return await probe('http') ?? await probe('https');
}

async function resolveAttribution(
  pid: number,
  processes: Map<number, ProcessMeta>,
  registered: Map<number, TrackedProcessAttribution>,
): Promise<{ attribution: ServerAttribution; chatId?: string }> {
  const visited = new Set<number>();
  for (let current = pid; current > 1 && !visited.has(current);) {
    visited.add(current);
    const meta = processes.get(current);
    const entry = registered.get(current);
    if (entry?.chatId && meta && meta.ppid === entry.parentPid &&
      Math.abs(meta.startedAt - entry.startedAt) < 8000) {
      return { attribution: entry.source, chatId: entry.chatId };
    }
    if (!meta) break;
    current = meta.ppid;
  }

  if (process.platform === 'linux') {
    const env = await fs.readFile('/proc/' + pid + '/environ', 'utf8').catch(() => '');
    const values = env.split('\0');
    const chatId = values.find(value => value.startsWith('ETERX_CHAT_ID='))?.slice('ETERX_CHAT_ID='.length);
    const source = values.find(value => value.startsWith('ETERX_LAUNCH_SOURCE='))?.slice('ETERX_LAUNCH_SOURCE='.length);
    if (chatId && (source === 'agent' || source === 'terminal')) return { attribution: source, chatId };
  }
  return { attribution: 'external' };
}

function isInternal(pid: number, port: number): boolean {
  return pid === process.pid || pid === process.ppid || pid === Number(process.env.ETERX_DESKTOP_PARENT_PID) ||
    port === Number(process.env.PORT);
}

type PortsListener = () => void;
interface ScanEntry {
  server: DiscoveredLocalServer;
  socketHost: string;
  startedAt: number;
}

export class PortDiscoveryService {
  private entries: ScanEntry[] = [];
  private listeners = new Set<PortsListener>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private pending: Promise<void> | null = null;
  private readonly probes = new Map<string, { until: number; probe: HttpProbe | null }>();

  getServers(chatId: string): DiscoveredLocalServer[] {
    return this.entries.map(({ server }) => server).filter(server => !server.chatId || server.chatId === chatId);
  }

  subscribe(listener: PortsListener): () => void {
    this.listeners.add(listener);
    if (!this.timer) {
      void this.scanOnce().catch(() => {});
      this.timer = setInterval(() => void this.scanOnce().catch(() => {}), POLL_INTERVAL_MS);
      this.timer.unref();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    };
  }

  scanOnce(): Promise<void> {
    this.pending ??= this.scan().finally(() => { this.pending = null; });
    return this.pending;
  }

  private async scan(): Promise<void> {
    const [sockets, processes, terminals] = await Promise.all([listListeningSockets(), listProcesses(), readTerminalAttributions()]);
    const registered = new Map([...getRegisteredProcessAttributions(), ...terminals.map(entry => [entry.pid, entry] as const)]);
    const now = Date.now();
    const next: ScanEntry[] = [];
    const candidates = sockets.filter(socket => !isInternal(socket.pid, socket.port)).slice(0, 120);
    for (let start = 0; start < candidates.length; start += 16) {
      await Promise.all(candidates.slice(start, start + 16).map(async socket => {
        const { host, port, pid } = socket;
        const process = processes.get(pid);
        const startedAt = process?.startedAt || 0;
        const key = JSON.stringify([host, port, pid, startedAt]);
        const cached = this.probes.get(key);
        const probe = cached && cached.until > now ? cached.probe : await probeHttpServer(host, port);
        if (cached?.probe !== probe || !cached || cached.until <= now) {
          this.probes.set(key, { until: now + (probe ? 15_000 : 4000), probe });
        }
        if (!probe) return;
        const attribution = await resolveAttribution(pid, processes, registered);
        const samePortOtherProcess = candidates.some(other => other.port === port && other.pid !== pid);
        const hostLabel = host === '::1' ? '[::1]' : samePortOtherProcess ? '127.0.0.1' : 'localhost';
        const previous = this.entries.find(entry => entry.server.pid === pid && entry.server.port === port && entry.socketHost === host);
        next.push({
          startedAt, socketHost: host,
          server: {
            host: hostLabel, port, pid, url: probe.protocol + '://' + hostLabel + ':' + port, ...probe, ...attribution,
            processName: process?.name || 'Local server',
            canStop: Boolean(attribution.chatId && startedAt && registered.get(pid)?.source !== 'terminal'),
            detectedAt: previous?.server.detectedAt ?? now, lastSeenAt: now,
          },
        });
      }));
    }
    for (const [key, entry] of this.probes) if (entry.until <= now) this.probes.delete(key);
    next.sort((a, b) => Number(b.server.canStop) - Number(a.server.canStop) ||
      a.server.port - b.server.port || a.socketHost.localeCompare(b.socketHost));
    // One card for a process serving the same port on both loopback families.
    this.entries = next.filter((entry, index) => next.findIndex(other =>
      other.server.port === entry.server.port && other.server.pid === entry.server.pid) === index);
    for (const listener of this.listeners) listener();
  }

  async stopServer(chatId: string, requested: { port: number; host: string; pid: number }): Promise<void> {
    await this.scanOnce();
    const entry = this.entries.find(({ server }) => server.canStop && server.chatId === chatId &&
      server.port === requested.port && server.host === requested.host && server.pid === requested.pid);
    if (!entry || isInternal(requested.pid, requested.port)) {
      throw new Error('The server changed or this chat does not own its process.');
    }
    const [sockets, processes] = await Promise.all([listListeningSockets(), listProcesses()]);
    if (processes.get(requested.pid)?.startedAt !== entry.startedAt ||
      !sockets.some(socket => socket.pid === requested.pid && socket.port === requested.port && socket.host === entry.socketHost)) {
      throw new Error('That server is no longer listening.');
    }
    if (process.platform === 'win32') {
      await execFileAsync('taskkill.exe', ['/PID', String(requested.pid), '/T', '/F'], { timeout: 4000, windowsHide: true });
    } else {
      process.kill(requested.pid, 'SIGTERM');
    }
    await this.scanOnce();
  }
}

const state = globalThis as typeof globalThis & { __eterxPortDiscovery?: PortDiscoveryService };
export function getPortDiscoveryService(): PortDiscoveryService {
  return state.__eterxPortDiscovery ??= new PortDiscoveryService();
}
