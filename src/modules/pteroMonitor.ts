import { config } from '../config.js';
import { realtimeHub } from './realtime.js';

export interface PteroFiveMSnapshot {
  configured: boolean;
  missingUrl: boolean;
  online: boolean;
  state: string; // 'running' | 'starting' | 'stopping' | 'offline' | 'unconfigured' | 'error'
  serverName: string;
  serverIdMasked: string;
  uptimeMs: number;
  cpuPct: number;
  cpuLimitPct: number;
  memoryMb: number;
  memoryLimitMb: number;
  diskMb: number;
  diskLimitMb: number;
  networkRxMb: number;
  networkTxMb: number;
  lastUpdated: number;
  error?: string;
}

let cachedLimits: { name: string; memory: number; cpu: number; disk: number } | null = null;
let lastSnapshot: PteroFiveMSnapshot = {
  configured: false,
  missingUrl: true,
  online: false,
  state: 'unconfigured',
  serverName: config.server.name,
  serverIdMasked: '-',
  uptimeMs: 0,
  cpuPct: 0,
  cpuLimitPct: 0,
  memoryMb: 0,
  memoryLimitMb: 0,
  diskMb: 0,
  diskLimitMb: 0,
  networkRxMb: 0,
  networkTxMb: 0,
  lastUpdated: 0
};

let pteroMonitorStarted = false;

function getPteroConfig() {
  const url = (config.env.pteroUrl || config.fivem?.pteroUrl || '').trim().replace(/\/+$/, '');
  const apiKey = (config.env.pteroApiKey || '').trim();
  const serverId = (config.env.pteroServerId || '').trim();
  return { url, apiKey, serverId };
}

export async function pollPteroFiveMResources(): Promise<PteroFiveMSnapshot> {
  const { url, apiKey, serverId } = getPteroConfig();
  const maskedId = serverId ? `${serverId.slice(0, 8)}...` : '-';

  if (!apiKey || !serverId) {
    lastSnapshot = {
      ...lastSnapshot,
      configured: false,
      missingUrl: !url,
      online: false,
      state: 'unconfigured',
      serverIdMasked: maskedId,
      error: 'PTERO_API_KEY atau PTERO_SERVER_ID belum diisi di .env'
    };
    return lastSnapshot;
  }

  if (!url || !/^https?:\/\//i.test(url)) {
    lastSnapshot = {
      ...lastSnapshot,
      configured: false,
      missingUrl: true,
      online: false,
      state: 'unconfigured',
      serverIdMasked: maskedId,
      error: 'PTERO_URL belum diisi (contoh: https://panel.domainmu.com)'
    };
    return lastSnapshot;
  }

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    Accept: 'application/json'
  };

  try {
    // 1. Fetch server limits once (or refresh if missing)
    if (!cachedLimits) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 3500);
      const metaRes = await fetch(`${url}/api/client/servers/${encodeURIComponent(serverId)}`, {
        headers,
        signal: ctrl.signal
      }).catch(() => null);
      clearTimeout(t);

      if (metaRes && metaRes.ok) {
        const metaJson = (await metaRes.json()) as any;
        const attr = metaJson?.attributes || {};
        cachedLimits = {
          name: attr.name || config.server.name,
          memory: attr.limits?.memory || 0,
          cpu: attr.limits?.cpu || 0,
          disk: attr.limits?.disk || 0
        };
      }
    }

    // 2. Fetch live resource usage (read-only)
    const ctrl2 = new AbortController();
    const t2 = setTimeout(() => ctrl2.abort(), 3500);
    const res = await fetch(`${url}/api/client/servers/${encodeURIComponent(serverId)}/resources`, {
      headers,
      signal: ctrl2.signal
    });
    clearTimeout(t2);

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      lastSnapshot = {
        ...lastSnapshot,
        configured: true,
        missingUrl: false,
        online: false,
        state: 'error',
        serverIdMasked: maskedId,
        lastUpdated: Date.now(),
        error: `HTTP ${res.status} dari Pterodactyl${errText ? ': ' + errText.slice(0, 80) : ''}`
      };
      return lastSnapshot;
    }

    const json = (await res.json()) as any;
    const attr = json?.attributes || {};
    const r = attr.resources || {};
    const state = String(attr.current_state || 'offline').toLowerCase();

    lastSnapshot = {
      configured: true,
      missingUrl: false,
      online: state === 'running',
      state,
      serverName: cachedLimits?.name || config.server.name,
      serverIdMasked: maskedId,
      uptimeMs: Number(r.uptime || 0),
      cpuPct: Math.round(Number(r.cpu_absolute || 0) * 10) / 10,
      cpuLimitPct: Number(cachedLimits?.cpu || 0),
      memoryMb: Math.round(Number(r.memory_bytes || 0) / 1024 / 1024),
      memoryLimitMb: Number(cachedLimits?.memory || 0),
      diskMb: Math.round(Number(r.disk_bytes || 0) / 1024 / 1024),
      diskLimitMb: Number(cachedLimits?.disk || 0),
      networkRxMb: Math.round((Number(r.network_rx_bytes || 0) / 1024 / 1024) * 10) / 10,
      networkTxMb: Math.round((Number(r.network_tx_bytes || 0) / 1024 / 1024) * 10) / 10,
      lastUpdated: Date.now()
    };

    return lastSnapshot;
  } catch (err: any) {
    lastSnapshot = {
      ...lastSnapshot,
      configured: true,
      missingUrl: false,
      online: false,
      state: 'error',
      serverIdMasked: maskedId,
      lastUpdated: Date.now(),
      error: err?.message || 'Gagal menghubungi API Pterodactyl'
    };
    return lastSnapshot;
  }
}

export function startPteroFiveMMonitor(): void {
  if (pteroMonitorStarted) return;
  pteroMonitorStarted = true;

  pollPteroFiveMResources().then((snap) => {
    realtimeHub.emit('update', { topic: 'fivem_ptero', ptero: snap, timestamp: Date.now() });
  });

  setInterval(async () => {
    const snap = await pollPteroFiveMResources();
    realtimeHub.emit('update', { topic: 'fivem_ptero', ptero: snap, timestamp: Date.now() });
  }, 5000);
}

export function getLatestPteroFiveMSnapshot(): PteroFiveMSnapshot {
  return lastSnapshot;
}

export function resetPteroLimitsCache(): void {
  cachedLimits = null;
}
