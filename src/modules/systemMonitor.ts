import os from 'node:os';
import type { WanderBotClient } from '../client.js';
import { config } from '../config.js';
import { realtimeHub } from './realtime.js';

export interface TelemetryPoint {
  ts: number;
  cpuPct: number;
  ramPct: number;
  processRamMb: number;
  pingMs: number;
  eventLoopMs: number;
  healthScore: number;
}

export interface ServerRegionInfo {
  country: string;
  countryCode: string;
  regionName: string;
  city: string;
  isp: string;
  org: string;
  timezone: string;
  publicIpMasked: string;
  detected: boolean;
}

export interface SystemSpecsSnapshot {
  runtime: string;
  osName: string;
  arch: string;
  hostname: string;
  cpuModel: string;
  cpuCores: number;
  totalRamMb: number;
  usedRamMb: number;
  freeRamMb: number;
  hostRamPct: number;
  processRamMb: number;
  heapUsedMb: number;
  loadAvg: number[];
  region: ServerRegionInfo;
  routes: {
    webPort: number;
    localIp: string;
    discordGateway: string;
    discordStatus: string;
    lavalinkActiveNodes: number;
    lavalinkTotalNodes: number;
  };
  current: TelemetryPoint;
  history: TelemetryPoint[];
}

const MAX_HISTORY = 30;
const telemetryHistory: TelemetryPoint[] = [];

let cachedRegion: ServerRegionInfo = {
  country: 'Auto-Detecting...',
  countryCode: '',
  regionName: '-',
  city: '-',
  isp: '-',
  org: '-',
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  publicIpMasked: '-',
  detected: false
};

let prevCpuTimes = getCpuTotals();
let latestEventLoopMs = 0;
let monitorStarted = false;

function getCpuTotals() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    idle += cpu.times.idle;
    total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
  }
  return { idle, total };
}

function sampleCpuPercent(): number {
  const cur = getCpuTotals();
  const idleDiff = cur.idle - prevCpuTimes.idle;
  const totalDiff = cur.total - prevCpuTimes.total;
  prevCpuTimes = cur;
  if (totalDiff <= 0) return 0;
  const pct = (1 - idleDiff / totalDiff) * 100;
  return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
}

function getLocalIpv4(): string {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return '127.0.0.1';
}

function maskIp(ip: string): string {
  const parts = String(ip || '').split('.');
  if (parts.length === 4) return `${parts[0]}.${parts[1]}.*.*`;
  return ip ? ip.slice(0, 6) + '***' : '-';
}

async function detectServerRegion(): Promise<void> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(
      'http://ip-api.com/json/?fields=status,country,countryCode,regionName,city,isp,org,timezone,query',
      { signal: controller.signal }
    );
    clearTimeout(timer);

    if (res.ok) {
      const d = (await res.json()) as any;
      if (d && d.status === 'success') {
        cachedRegion = {
          country: d.country || 'Unknown',
          countryCode: d.countryCode || '',
          regionName: d.regionName || '-',
          city: d.city || '-',
          isp: d.isp || '-',
          org: d.org || '-',
          timezone: d.timezone || cachedRegion.timezone,
          publicIpMasked: maskIp(d.query),
          detected: true
        };
        return;
      }
    }
  } catch {
    // Fallback gracefully if offline/blocked
  }
  cachedRegion.detected = false;
  if (cachedRegion.country === 'Auto-Detecting...') {
    cachedRegion.country = 'Local / Private Network';
  }
}

function measureEventLoopLag(): Promise<number> {
  return new Promise((resolve) => {
    const start = performance.now();
    setTimeout(() => {
      const lag = Math.max(0, performance.now() - start - 10);
      resolve(Math.round(lag * 10) / 10);
    }, 10);
  });
}

function buildPoint(client: WanderBotClient): TelemetryPoint {
  const cpuPct = sampleCpuPercent();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const ramPct = totalMem > 0 ? Math.round(((totalMem - freeMem) / totalMem) * 1000) / 10 : 0;
  const processRamMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
  const pingMs = Math.max(0, Math.round(client.ws?.ping || 0));

  // Health score (0 - 100) dihitung dari beban CPU, RAM, ping, dan event loop lag
  let health = 100;
  if (cpuPct > 70) health -= (cpuPct - 70) * 0.6;
  if (ramPct > 85) health -= (ramPct - 85) * 0.8;
  if (pingMs > 150) health -= Math.min(25, (pingMs - 150) / 15);
  if (latestEventLoopMs > 40) health -= Math.min(20, (latestEventLoopMs - 40) / 5);
  const healthScore = Math.max(10, Math.min(100, Math.round(health)));

  return {
    ts: Date.now(),
    cpuPct,
    ramPct,
    processRamMb,
    pingMs,
    eventLoopMs: latestEventLoopMs,
    healthScore
  };
}

export function startSystemMonitor(client: WanderBotClient): void {
  if (monitorStarted) return;
  monitorStarted = true;

  // Auto-detect server region & ISP sekali saat startup (dan refresh tiap 30 menit)
  detectServerRegion();
  setInterval(() => {
    detectServerRegion();
  }, 30 * 60 * 1000);

  // Sample awal
  const firstPoint = buildPoint(client);
  telemetryHistory.push(firstPoint);

  // Sample real-time setiap 2.5 detik dan push ke SSE dashboard
  setInterval(async () => {
    latestEventLoopMs = await measureEventLoopLag();
    const point = buildPoint(client);
    telemetryHistory.push(point);
    if (telemetryHistory.length > MAX_HISTORY) telemetryHistory.shift();

    realtimeHub.emit('update', {
      topic: 'telemetry',
      point,
      timestamp: point.ts
    });
  }, 2500);
}

export function getSystemSpecsSnapshot(client: WanderBotClient): SystemSpecsSnapshot {
  const isBun = typeof (globalThis as any).Bun !== 'undefined';
  const runtime = isBun
    ? `Bun v${(globalThis as any).Bun.version || '1.x'}`
    : `Node.js ${process.version}`;

  const cpus = os.cpus();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const memUsage = process.memoryUsage();

  const lavalinkNodes = Array.from(client.lavalink?.nodeManager?.nodes?.values() || []);
  const connectedNodes = lavalinkNodes.filter((n: any) => Boolean(n.connected)).length;

  const current = telemetryHistory[telemetryHistory.length - 1] || buildPoint(client);

  return {
    runtime,
    osName: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    hostname: os.hostname(),
    cpuModel: cpus[0]?.model?.trim() || 'Unknown CPU',
    cpuCores: cpus.length || 1,
    totalRamMb: Math.round(totalMem / 1024 / 1024),
    usedRamMb: Math.round(usedMem / 1024 / 1024),
    freeRamMb: Math.round(freeMem / 1024 / 1024),
    hostRamPct: totalMem > 0 ? Math.round((usedMem / totalMem) * 1000) / 10 : 0,
    processRamMb: Math.round(memUsage.rss / 1024 / 1024),
    heapUsedMb: Math.round(memUsage.heapUsed / 1024 / 1024),
    loadAvg: os.loadavg().map((v) => Math.round(v * 100) / 100),
    region: cachedRegion,
    routes: {
      webPort: config.env.webPort || 3000,
      localIp: getLocalIpv4(),
      discordGateway: 'wss://gateway.discord.gg/?v=10',
      discordStatus: client.ws?.status === 0 ? 'READY (Connected)' : `Status #${client.ws?.status ?? '-'}`,
      lavalinkActiveNodes: connectedNodes,
      lavalinkTotalNodes: lavalinkNodes.length
    },
    current,
    history: [...telemetryHistory]
  };
}
