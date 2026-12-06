import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  type ColorResolvable,
  type Guild,
  type GuildMember,
  type TextChannel
} from 'discord.js';
import type { WanderBotClient } from '../client.js';
import { config } from '../config.js';
import {
  addDashboardWhitelist,
  closePoll,
  deleteWarningById,
  deleteWebSession,
  getDashboardWhitelist,
  getGuildGiveaways,
  getGuildPolls,
  getGuildSettings,
  getGuildSuggestions,
  getGuildWhitelistSubmissions,
  getRecentHoneypotLogs,
  getRecentTickets,
  getRecentWarnings,
  getTicketById,
  getWebSession,
  getWhitelistSubmission,
  isUserDashboardWhitelisted,
  removeDashboardWhitelist,
  resetGuildSettings,
  setWebSession,
  updateGuildSettings,
  updateWhitelistStatus
} from '../database/schema.js';
import { finalizeGiveaway } from '../modules/giveawayManager.js';
import { buildGreetingPayload } from '../modules/greetingCard.js';
import { emitRealtime, realtimeHub, type RealtimeEventPayload } from '../modules/realtime.js';
import {
  getLatestPteroFiveMSnapshot,
  pollPteroFiveMResources,
  resetPteroLimitsCache,
  startPteroFiveMMonitor
} from '../modules/pteroMonitor.js';
import { getSystemSpecsSnapshot, startSystemMonitor } from '../modules/systemMonitor.js';
import { generateTranscript, handleTicketClose } from '../modules/ticketManager.js';
import { createBaseEmbed, createErrorEmbed, createSuccessEmbed } from '../utils/embeds.js';

interface SessionUser {
  id: string;
  username: string;
  globalName?: string | null;
  avatar?: string | null;
}

interface WebSessionData {
  user: SessionUser;
  createdAt: number;
}

const SESSION_COOKIE_NAME = 'wander_sid';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

function signSessionId(sid: string): string {
  const sig = crypto.createHmac('sha256', config.env.sessionSecret).update(sid).digest('hex');
  return `${sid}.${sig}`;
}

function verifySignedSessionId(cookieVal: string): string | null {
  const idx = cookieVal.lastIndexOf('.');
  if (idx === -1) return null;
  const sid = cookieVal.slice(0, idx);
  const sig = cookieVal.slice(idx + 1);
  const expected = crypto.createHmac('sha256', config.env.sessionSecret).update(sid).digest('hex');
  try {
    const a = Buffer.from(sig, 'hex');
    const b = Buffer.from(expected, 'hex');
    if (a.length !== b.length) return null;
    return crypto.timingSafeEqual(a, b) ? sid : null;
  } catch {
    return null;
  }
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const header = req.headers.cookie || '';
  const result: Record<string, string> = {};
  for (const part of header.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const k = part.slice(0, eqIdx).trim();
    const v = decodeURIComponent(part.slice(eqIdx + 1).trim());
    result[k] = v;
  }
  return result;
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function redirect(res: ServerResponse, location: string, setCookie?: string): void {
  const headers: Record<string, string> = { Location: location };
  if (setCookie) headers['Set-Cookie'] = setCookie;
  res.writeHead(302, headers);
  res.end();
}

async function readJsonBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) {
        reject(new Error('Payload terlalu besar (maksimal 2MB)'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Format JSON tidak valid'));
      }
    });
    req.on('error', reject);
  });
}

function getRedirectUri(req: IncomingMessage): string {
  if (config.env.redirectUri) return config.env.redirectUri;
  const proto = (req.headers['x-forwarded-proto'] as string) || 'http';
  const host = (req.headers['x-forwarded-host'] as string) || req.headers.host || `localhost:${config.env.webPort}`;
  return `${proto}://${host}/auth/discord/callback`;
}

function getSessionFromRequest(req: IncomingMessage): { sid: string; data: WebSessionData } | null {
  const cookies = parseCookies(req);
  const rawCookie = cookies[SESSION_COOKIE_NAME];
  if (!rawCookie) return null;
  const sid = verifySignedSessionId(rawCookie);
  if (!sid) return null;
  const data = getWebSession(sid) as WebSessionData | null;
  if (!data || !data.user) return null;
  return { sid, data };
}

async function checkUserAuthorization(
  client: WanderBotClient,
  userId: string
): Promise<{ authorized: boolean; roleLabel: string; manageableGuilds: Guild[] }> {
  const envWhitelist = config.env.dashboardWhitelistIds || [];
  const cfgWhitelist = config.dashboard?.whitelistUserIds || [];
  const isWhitelisted =
    envWhitelist.includes(userId) || cfgWhitelist.includes(userId) || isUserDashboardWhitelisted(userId);

  const manageableGuilds: Guild[] = [];
  let highestRole = '';

  for (const guild of client.guilds.cache.values()) {
    const member: GuildMember | null =
      guild.members.cache.get(userId) || (await guild.members.fetch(userId).catch(() => null));

    const settings = getGuildSettings(guild.id);
    const adminRoleId = settings?.admin_role_id || config.roles.adminRoleId;

    const isOwner = guild.ownerId === userId;
    const isNativeAdmin = member ? member.permissions.has(PermissionFlagsBits.Administrator) : false;
    const hasAdminRole = Boolean(member && adminRoleId && member.roles.cache.has(adminRoleId));

    if (isOwner || isNativeAdmin || hasAdminRole || isWhitelisted) {
      manageableGuilds.push(guild);
      if (isOwner && !highestRole) highestRole = 'Server Owner';
      else if ((isNativeAdmin || hasAdminRole) && !highestRole) highestRole = 'Administrator';
    }
  }

  if (isWhitelisted && !highestRole) {
    highestRole = 'Whitelisted Staff';
    // Give access to primary guild if bot is in at least one guild
    if (manageableGuilds.length === 0 && client.guilds.cache.size > 0) {
      for (const g of client.guilds.cache.values()) {
        manageableGuilds.push(g);
      }
    }
  }

  return {
    authorized: isWhitelisted || manageableGuilds.length > 0,
    roleLabel: highestRole || 'Unauthorized',
    manageableGuilds
  };
}

async function fetchFiveMStatus() {
  const ip = config.fivem?.serverIp || '127.0.0.1';
  const port = config.fivem?.serverPort || 30120;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2200);
    const [playersRes, infoRes] = await Promise.all([
      fetch(`http://${ip}:${port}/players.json`, { signal: controller.signal }).catch(() => null),
      fetch(`http://${ip}:${port}/info.json`, { signal: controller.signal }).catch(() => null)
    ]);
    clearTimeout(timer);

    if (playersRes && playersRes.ok && infoRes && infoRes.ok) {
      const players = (await playersRes.json()) as any[];
      const info = (await infoRes.json()) as any;
      return {
        online: true,
        players: Array.isArray(players) ? players.length : 0,
        maxPlayers: info?.vars?.sv_maxClients || 64,
        hostname: info?.vars?.sv_projectName || config.server.name
      };
    }
  } catch {
    // Offline or unreachable
  }
  return {
    online: false,
    players: 0,
    maxPlayers: 64,
    hostname: config.server.name
  };
}

function resolveGuild(client: WanderBotClient, manageableGuilds: Guild[], guildId?: string | null): Guild | null {
  if (guildId) {
    const found = manageableGuilds.find((g) => g.id === guildId);
    if (found) return found;
  }
  if (config.env.guildId) {
    const envGuild = manageableGuilds.find((g) => g.id === config.env.guildId);
    if (envGuild) return envGuild;
  }
  return manageableGuilds[0] || client.guilds.cache.first() || null;
}

// Greeting builder moved to src/modules/greetingCard.ts

export function startWebServer(client: WanderBotClient): http.Server {
  const publicDir = path.resolve(process.cwd(), 'public');
  const port = config.env.webPort || 3000;
  startSystemMonitor(client);
  startPteroFiveMMonitor();

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = parsedUrl.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // ==================== AUTH ROUTES ====================
      if (pathname === '/auth/discord' && method === 'GET') {
        const clientId = config.env.clientId || client.user?.id || '';
        if (!clientId || !config.env.clientSecret) {
          return redirect(res, '/?error=oauth_not_configured');
        }
        const redirectUri = encodeURIComponent(getRedirectUri(req));
        const scope = encodeURIComponent('identify guilds');
        const authUrl = `https://discord.com/api/oauth2/authorize?client_id=${clientId}&redirect_uri=${redirectUri}&response_type=code&scope=${scope}`;
        return redirect(res, authUrl);
      }

      if (pathname === '/auth/discord/callback' && method === 'GET') {
        const code = parsedUrl.searchParams.get('code');
        if (!code) return redirect(res, '/?error=no_code');

        const clientId = config.env.clientId || client.user?.id || '';
        const clientSecret = config.env.clientSecret;
        if (!clientId || !clientSecret) {
          return redirect(res, '/?error=oauth_not_configured');
        }

        const tokenBody = new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: 'authorization_code',
          code,
          redirect_uri: getRedirectUri(req)
        });

        const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: tokenBody.toString()
        });

        if (!tokenRes.ok) {
          const errBody = await tokenRes.text();
          console.error(
            `[WEB AUTH] Token exchange failed (clientId=${clientId}, secretLen=${clientSecret.length}, redirectUri=${getRedirectUri(req)}):`,
            errBody
          );
          return redirect(res, '/?error=auth_failed');
        }

        const tokenData = (await tokenRes.json()) as { access_token: string };
        const userRes = await fetch('https://discord.com/api/users/@me', {
          headers: { Authorization: `Bearer ${tokenData.access_token}` }
        });

        if (!userRes.ok) {
          return redirect(res, '/?error=user_fetch_failed');
        }

        const userData = (await userRes.json()) as {
          id: string;
          username: string;
          global_name?: string | null;
          avatar?: string | null;
        };

        const sid = crypto.randomBytes(24).toString('hex');
        const sessionData: WebSessionData = {
          user: {
            id: userData.id,
            username: userData.username,
            globalName: userData.global_name || userData.username,
            avatar: userData.avatar
              ? `https://cdn.discordapp.com/avatars/${userData.id}/${userData.avatar}.png?size=128`
              : `https://cdn.discordapp.com/embed/avatars/0.png`
          },
          createdAt: Date.now()
        };

        setWebSession(sid, sessionData, SESSION_TTL_MS);
        const signed = signSessionId(sid);
        const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(signed)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;

        return redirect(res, '/dashboard', cookie);
      }

      if ((pathname === '/auth/logout' || pathname === '/api/auth/logout') && (method === 'GET' || method === 'POST')) {
        const session = getSessionFromRequest(req);
        if (session) deleteWebSession(session.sid);
        const clearCookie = `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
        if (method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': clearCookie });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        return redirect(res, '/', clearCookie);
      }

      if (pathname === '/api/auth/me' && method === 'GET') {
        const oauthConfigured = Boolean((config.env.clientId || client.user?.id) && config.env.clientSecret);
        const session = getSessionFromRequest(req);
        if (!session) {
          return sendJson(res, 200, {
            authenticated: false,
            authorized: false,
            oauthConfigured,
            serverName: config.server.name,
            logoUrl: config.server.logoUrl
          });
        }

        const authCheck = await checkUserAuthorization(client, session.data.user.id);
        return sendJson(res, 200, {
          authenticated: true,
          authorized: authCheck.authorized,
          roleLabel: authCheck.roleLabel,
          oauthConfigured,
          user: session.data.user,
          serverName: config.server.name,
          logoUrl: config.server.logoUrl,
          guilds: authCheck.manageableGuilds.map((g) => ({
            id: g.id,
            name: g.name,
            icon: g.iconURL({ size: 64 }),
            memberCount: g.memberCount
          }))
        });
      }

      // ==================== PROTECTED API ROUTES ====================
      if (pathname.startsWith('/api/dashboard/')) {
        const session = getSessionFromRequest(req);
        if (!session) {
          return sendJson(res, 401, { ok: false, error: 'Silakan login dengan Discord terlebih dahulu.' });
        }

        const authCheck = await checkUserAuthorization(client, session.data.user.id);
        if (!authCheck.authorized) {
          return sendJson(res, 403, {
            ok: false,
            error: 'Akses ditolak. Hanya Administrator dan user yang di-whitelist yang dapat mengakses panel ini.'
          });
        }

        const guildIdParam = parsedUrl.searchParams.get('guildId');
        const guild = resolveGuild(client, authCheck.manageableGuilds, guildIdParam);
        if (!guild) {
          return sendJson(res, 404, { ok: false, error: 'Bot belum berada di server Discord target.' });
        }

        // 0. REALTIME SSE STREAM
        if (pathname === '/api/dashboard/events' && method === 'GET') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no'
          });
          res.write(`data: ${JSON.stringify({ topic: 'connected', timestamp: Date.now() })}\n\n`);

          const onUpdate = (payload: RealtimeEventPayload) => {
            try {
              res.write(`data: ${JSON.stringify(payload)}\n\n`);
            } catch {}
          };

          realtimeHub.on('update', onUpdate);
          const heartbeat = setInterval(() => {
            try {
              res.write(': ping\n\n');
            } catch {}
          }, 25000);

          req.on('close', () => {
            clearInterval(heartbeat);
            realtimeHub.off('update', onUpdate);
          });
          return;
        }

        // 1. OVERVIEW & MONITORING
        if (pathname === '/api/dashboard/overview' && method === 'GET') {
          const settings = getGuildSettings(guild.id);
          const fivem = await fetchFiveMStatus();
          const tickets = getRecentTickets(guild.id, 100);
          const warnings = getRecentWarnings(guild.id, 100);
          const giveaways = getGuildGiveaways(guild.id, 50);
          const polls = getGuildPolls(guild.id, 50);
          const honeypotLogs = getRecentHoneypotLogs(guild.id, 50);
          const whitelistSubs = getGuildWhitelistSubmissions(guild.id, 50);
          const suggestions = getGuildSuggestions(guild.id, 50);

          const textChannels = guild.channels.cache
            .filter((c) => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
            .sort((a, b) => a.position - b.position)
            .map((c) => ({ id: c.id, name: c.name }));

          const categories = guild.channels.cache
            .filter((c) => c.type === ChannelType.GuildCategory)
            .sort((a, b) => a.position - b.position)
            .map((c) => ({ id: c.id, name: c.name }));

          const roles = guild.roles.cache
            .filter((r) => r.id !== guild.id && !r.managed)
            .sort((a, b) => b.position - a.position)
            .map((r) => ({ id: r.id, name: r.name, color: r.hexColor }));

          const player = client.lavalink?.getPlayer(guild.id);
          const lavalinkNodes = Array.from(client.lavalink?.nodeManager?.nodes?.values() || []).map((n: any) => ({
            id: n.id,
            host: n.options?.host,
            connected: Boolean(n.connected),
            players: n.stats?.players || 0
          }));

          const ramMb = Math.round(process.memoryUsage().rss / 1024 / 1024);

          return sendJson(res, 200, {
            ok: true,
            bot: {
              tag: client.user?.tag || 'Wander Roleplay Bot',
              avatar: client.user?.displayAvatarURL() || config.server.logoUrl,
              ping: Math.max(0, Math.round(client.ws.ping)),
              uptimeMs: client.uptime || 0,
              ramMb,
              guildsCount: client.guilds.cache.size,
              totalMembers: client.guilds.cache.reduce((acc, g) => acc + g.memberCount, 0)
            },
            system: getSystemSpecsSnapshot(client),
            guild: {
              id: guild.id,
              name: guild.name,
              icon: guild.iconURL({ size: 128 }),
              memberCount: guild.memberCount,
              textChannels,
              categories,
              roles
            },
            fivem: {
              ...fivem,
              ip: config.fivem?.serverIp || '127.0.0.1',
              port: config.fivem?.serverPort || 30120,
              cfxConnect: config.server.cfxConnect,
              pteroUrl: config.env.pteroUrl || config.fivem?.pteroUrl || '',
              ptero: getLatestPteroFiveMSnapshot()
            },
            stats: {
              openTickets: tickets.filter((t) => t.status !== 'closed').length,
              totalTickets: tickets.length,
              totalWarnings: warnings.length,
              activeGiveaways: giveaways.filter((g) => g.ended === 0).length,
              activePolls: polls.filter((p) => p.active === 1).length,
              honeypotCatches: honeypotLogs.length,
              pendingWhitelist: whitelistSubs.filter((w) => w.status === 'pending').length,
              pendingSuggestions: suggestions.filter((s) => s.status === 'pending').length
            },
            music: {
              active: Boolean(player && player.queue.current),
              playing: Boolean(player?.playing),
              paused: Boolean(player?.paused),
              volume: player?.volume || 80,
              autoplay: Boolean(player?.get('autoplay')),
              twentyFourSeven: Boolean(player?.get('24/7')),
              loop: player?.repeatMode || 'off',
              queueLength: player?.queue.tracks.length || 0,
              currentTrack: player?.queue.current
                ? {
                    title: player.queue.current.info.title,
                    author: player.queue.current.info.author,
                    duration: player.queue.current.info.duration,
                    position: player.position,
                    artworkUrl: player.queue.current.info.artworkUrl,
                    uri: player.queue.current.info.uri
                  }
                : null,
              nodes: lavalinkNodes
            },
            settings: {
              admin_role_id: settings?.admin_role_id ?? config.roles.adminRoleId ?? '',
              mod_role_id: settings?.mod_role_id ?? config.roles.moderatorRoleId ?? '',
              citizen_role_id: settings?.citizen_role_id ?? config.roles.citizenRoleId ?? '',
              mod_logs_channel_id: settings?.mod_logs_channel_id ?? config.channels.modLogsChannelId ?? '',
              ticket_category_id: settings?.ticket_category_id ?? config.ticket.categoryId ?? '',
              ticket_logs_channel_id: settings?.ticket_logs_channel_id ?? config.channels.ticketLogsChannelId ?? '',
              honeypot_channel_id: settings?.honeypot_channel_id ?? config.channels.honeypotChannelId ?? '',
              honeypot_action: settings?.honeypot_action ?? config.honeypot.action ?? 'ban',
              honeypot_enabled: settings ? settings.honeypot_enabled === 1 : config.honeypot.enabled,
              anti_invite_enabled: settings ? (settings.anti_invite_enabled ?? 1) === 1 : config.antiInvite?.enabled ?? true,
              suggestion_channel_id: settings?.suggestion_channel_id ?? config.channels.suggestionChannelId ?? '',
              whitelist_log_channel_id: settings?.whitelist_log_channel_id ?? config.channels.whitelistLogChannelId ?? '',
              welcome_enabled: settings ? (settings.welcome_enabled ?? 1) === 1 : config.welcome.enabled,
              welcome_channel_id: settings?.welcome_channel_id ?? config.channels.welcomeChannelId ?? '',
              welcome_role_id: settings?.welcome_role_id ?? config.roles.citizenRoleId ?? '',
              welcome_title: settings?.welcome_title ?? config.welcome.title,
              welcome_message: settings?.welcome_message ?? config.welcome.description,
              welcome_image_url: settings?.welcome_image_url ?? config.welcome.bannerUrl ?? '/assets/welcome-wander.jpg',
              welcome_color: settings?.welcome_color ?? config.colors.primary,
              welcome_card_enabled: settings ? (settings.welcome_card_enabled ?? 1) === 1 : true,
              welcome_card_config: (() => {
                try { return settings?.welcome_card_config ? JSON.parse(settings.welcome_card_config) : {}; } catch { return {}; }
              })(),
              goodbye_enabled: settings ? (settings.goodbye_enabled ?? 1) === 1 : config.goodbye.enabled,
              goodbye_channel_id: settings?.goodbye_channel_id ?? config.channels.goodbyeChannelId ?? '',
              goodbye_title: settings?.goodbye_title ?? config.goodbye.title,
              goodbye_message: settings?.goodbye_message ?? config.goodbye.description,
              goodbye_image_url: settings?.goodbye_image_url ?? config.goodbye.bannerUrl ?? '/assets/goodbye-wander.jpg',
              goodbye_color: settings?.goodbye_color ?? '#E74C3C',
              goodbye_card_enabled: settings ? (settings.goodbye_card_enabled ?? 1) === 1 : true,
              goodbye_card_config: (() => {
                try { return settings?.goodbye_card_config ? JSON.parse(settings.goodbye_card_config) : {}; } catch { return {}; }
              })()
            }
          });
        }

        // 2. SAVE SETTINGS
        if (pathname === '/api/dashboard/settings' && method === 'POST') {
          const body = await readJsonBody(req);
          const targetGuild = resolveGuild(client, authCheck.manageableGuilds, body.guildId || guild.id);
          if (!targetGuild) return sendJson(res, 404, { ok: false, error: 'Server tidak ditemukan.' });

          const updates: Record<string, any> = {};
          const strFields = [
            'admin_role_id',
            'mod_role_id',
            'citizen_role_id',
            'mod_logs_channel_id',
            'ticket_category_id',
            'ticket_logs_channel_id',
            'honeypot_channel_id',
            'honeypot_action',
            'suggestion_channel_id',
            'whitelist_log_channel_id',
            'welcome_channel_id',
            'welcome_role_id',
            'welcome_title',
            'welcome_message',
            'welcome_image_url',
            'welcome_color',
            'goodbye_channel_id',
            'goodbye_title',
            'goodbye_message',
            'goodbye_image_url',
            'goodbye_color'
          ];

          for (const f of strFields) {
            if (body[f] !== undefined) {
              updates[f] = body[f] === '' ? null : String(body[f]);
            }
          }

          if (body.honeypot_enabled !== undefined) updates.honeypot_enabled = body.honeypot_enabled ? 1 : 0;
          if (body.anti_invite_enabled !== undefined) updates.anti_invite_enabled = body.anti_invite_enabled ? 1 : 0;
          if (body.welcome_enabled !== undefined) updates.welcome_enabled = body.welcome_enabled ? 1 : 0;
          if (body.welcome_card_enabled !== undefined) updates.welcome_card_enabled = body.welcome_card_enabled ? 1 : 0;
          if (body.welcome_card_config !== undefined) {
            updates.welcome_card_config = typeof body.welcome_card_config === 'string'
              ? body.welcome_card_config
              : JSON.stringify(body.welcome_card_config || {});
          }
          if (body.goodbye_enabled !== undefined) updates.goodbye_enabled = body.goodbye_enabled ? 1 : 0;
          if (body.goodbye_card_enabled !== undefined) updates.goodbye_card_enabled = body.goodbye_card_enabled ? 1 : 0;
          if (body.goodbye_card_config !== undefined) {
            updates.goodbye_card_config = typeof body.goodbye_card_config === 'string'
              ? body.goodbye_card_config
              : JSON.stringify(body.goodbye_card_config || {});
          }

          updateGuildSettings(targetGuild.id, updates);

          return sendJson(res, 200, { ok: true, message: 'Pengaturan server berhasil disimpan ke database!' });
        }

        // 3. RESET SETTINGS
        if (pathname === '/api/dashboard/settings/reset' && method === 'POST') {
          const body = await readJsonBody(req);
          const category = body.category || 'all';
          const allowed = ['all', 'channels', 'roles', 'welcome', 'goodbye', 'honeypot', 'tickets'];
          if (!allowed.includes(category)) {
            return sendJson(res, 400, { ok: false, error: 'Kategori reset tidak valid.' });
          }
          resetGuildSettings(guild.id, category);
          return sendJson(res, 200, { ok: true, message: `Pengaturan kategori "${category}" berhasil direset.` });
        }

        // 4. UPDATE FIVEM CONFIG
        if (pathname === '/api/dashboard/fivem' && method === 'POST') {
          const body = await readJsonBody(req);
          if (!config.fivem) config.fivem = { serverIp: '127.0.0.1', serverPort: 30120, statusChannelId: '', statusMessageId: '' };
          if (body.serverIp) config.fivem.serverIp = String(body.serverIp).trim();
          if (body.serverPort) config.fivem.serverPort = parseInt(String(body.serverPort), 10) || 30120;
          if (body.cfxConnect) config.server.cfxConnect = String(body.cfxConnect).trim();
          if (body.pteroUrl !== undefined) {
            config.fivem.pteroUrl = String(body.pteroUrl).trim().replace(/\/+$/, '');
            resetPteroLimitsCache();
          }

          try {
            const cfgPath = path.resolve(process.cwd(), 'config.json');
            if (fs.existsSync(cfgPath)) {
              const currentFile = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
              currentFile.fivem = {
                ...(currentFile.fivem || {}),
                serverIp: config.fivem.serverIp,
                serverPort: config.fivem.serverPort,
                pteroUrl: config.fivem.pteroUrl || ''
              };
              currentFile.server = { ...(currentFile.server || {}), cfxConnect: config.server.cfxConnect };
              fs.writeFileSync(cfgPath, JSON.stringify(currentFile, null, 2));
            }
          } catch (err) {
            console.warn('[WEB] Gagal menulis config.json:', err);
          }

          pollPteroFiveMResources().then((snap) => {
            realtimeHub.emit('update', { topic: 'fivem_ptero', ptero: snap, timestamp: Date.now() });
          });

          return sendJson(res, 200, { ok: true, message: 'Konfigurasi server FiveM berhasil diperbarui!' });
        }

        // 5. ANNOUNCEMENT STUDIO SEND
        if (pathname === '/api/dashboard/announcement' && method === 'POST') {
          const body = await readJsonBody(req);
          const channelId = String(body.channelId || '').trim();
          const mode = body.mode === 'plain' ? 'plain' : 'embed';
          const title = String(body.title || '').trim();
          const content = String(body.content || '').trim();
          const color = String(body.color || config.colors.primary).trim();
          const imageUrl = String(body.imageUrl || '').trim();
          const thumbnailUrl = String(body.thumbnailUrl || '').trim();
          const footerText = String(body.footerText || config.server.footerText).trim();
          const mention = String(body.mention || 'none').trim();

          if (!channelId) return sendJson(res, 400, { ok: false, error: 'Pilih channel tujuan terlebih dahulu.' });
          if (!content) return sendJson(res, 400, { ok: false, error: 'Isi pesan pengumuman tidak boleh kosong.' });

          const targetChannel = (await guild.channels.fetch(channelId).catch(() => null)) as TextChannel | null;
          if (!targetChannel || !targetChannel.isTextBased()) {
            return sendJson(res, 404, { ok: false, error: 'Channel tujuan tidak ditemukan atau bukan channel teks.' });
          }

          let mentionText = '';
          if (mention === '@everyone' || mention === '@here') mentionText = mention;
          else if (/^\d{17,20}$/.test(mention)) mentionText = `<@&${mention}>`;

          if (mode === 'embed') {
            const embed = createBaseEmbed(color)
              .setTitle(title || '📢 PENGUMUMAN RESMI WANDER ROLEPLAY')
              .setDescription(content)
              .setFooter({ text: footerText || config.server.footerText, iconURL: config.server.logoUrl || undefined });

            if (imageUrl && /^https?:\/\//i.test(imageUrl)) embed.setImage(imageUrl);
            if (thumbnailUrl && /^https?:\/\//i.test(thumbnailUrl)) embed.setThumbnail(thumbnailUrl);

            await targetChannel.send({
              content: mentionText || undefined,
              embeds: [embed]
            });
          } else {
            const text = mentionText ? `${mentionText}\n\n${content}` : content;
            await targetChannel.send({ content: text });
          }

          return sendJson(res, 200, { ok: true, message: `Pengumuman berhasil dikirim ke #${targetChannel.name}!` });
        }

        // 6. TEST WELCOME / GOODBYE TO DISCORD
        if ((pathname === '/api/dashboard/welcome/test' || pathname === '/api/dashboard/goodbye/test') && method === 'POST') {
          const isWelcome = pathname.includes('/welcome/');
          const body = await readJsonBody(req);
          const settings = getGuildSettings(guild.id);
          const channelId =
            body.channelId ||
            (isWelcome
              ? settings?.welcome_channel_id || config.channels.welcomeChannelId
              : settings?.goodbye_channel_id || config.channels.goodbyeChannelId);

          if (!channelId) {
            return sendJson(res, 400, {
              ok: false,
              error: `Channel ${isWelcome ? 'Welcome' : 'Goodbye'} belum dipilih. Pilih channel dulu lalu coba lagi.`
            });
          }

          const targetChannel = (await guild.channels.fetch(channelId).catch(() => null)) as TextChannel | null;
          if (!targetChannel || !targetChannel.isTextBased()) {
            return sendJson(res, 404, { ok: false, error: 'Channel tujuan tidak ditemukan.' });
          }

          const member =
            guild.members.cache.get(session.data.user.id) ||
            (await guild.members.fetch(session.data.user.id).catch(() => null)) ||
            guild.members.me!;

          const { embed, files } = await buildGreetingPayload(isWelcome ? 'welcome' : 'goodbye', guild, member, {
            title: body.title,
            description: body.message,
            imageUrl: body.imageUrl,
            color: body.color,
            cardEnabled: body.cardEnabled,
            cardConfig: body.cardConfig
          });

          await targetChannel.send({
            content: isWelcome
              ? `🧪 **[TEST WELCOME]** Selamat datang di Kota Wander, <@${member.id}>!`
              : `🧪 **[TEST GOODBYE]** Simulasi warga keluar kota.`,
            embeds: [embed],
            files
          });

          return sendJson(res, 200, { ok: true, message: `Test ${isWelcome ? 'Welcome' : 'Goodbye'} berhasil dikirim ke #${targetChannel.name}!` });
        }

        // 7. MODERATION & SECURITY LOGS
        if (pathname === '/api/dashboard/moderation' && method === 'GET') {
          return sendJson(res, 200, {
            ok: true,
            warnings: getRecentWarnings(guild.id, 30),
            honeypotLogs: getRecentHoneypotLogs(guild.id, 30)
          });
        }

        if (pathname.startsWith('/api/dashboard/warnings/') && method === 'DELETE') {
          const id = parseInt(pathname.split('/').pop() || '0', 10);
          if (!id) return sendJson(res, 400, { ok: false, error: 'ID warning tidak valid.' });
          deleteWarningById(id, guild.id);
          return sendJson(res, 200, { ok: true, message: `Warning #${id} berhasil dihapus.` });
        }

        // 7b. TICKET SYSTEM DEDICATED ENDPOINTS
        if (pathname === '/api/dashboard/tickets' && method === 'GET') {
          const allTickets = getRecentTickets(guild.id, 100);
          return sendJson(res, 200, {
            ok: true,
            tickets: allTickets.map((t) => ({
              ticket_id: t.ticket_id,
              guild_id: t.guild_id,
              channel_id: t.channel_id,
              channel_name: t.channel_name || null,
              user_id: t.user_id,
              category: t.category,
              status: t.status,
              claimed_by: t.claimed_by,
              created_at: t.created_at,
              closed_at: t.closed_at,
              closed_by: t.closed_by,
              hasTranscript: Boolean(t.transcript_text)
            }))
          });
        }

        if (pathname === '/api/dashboard/tickets/panel' && method === 'POST') {
          const body = await readJsonBody(req);
          const channelId = String(body.channelId || '').trim();
          const categoryId = String(body.categoryId || '').trim();
          const logsChannelId = String(body.logsChannelId || '').trim();

          if (!channelId) return sendJson(res, 400, { ok: false, error: 'Pilih channel tempat panel tiket akan dikirim.' });

          const updates: Record<string, any> = { ticket_panel_channel_id: channelId };
          if (categoryId) updates.ticket_category_id = categoryId;
          if (logsChannelId) updates.ticket_logs_channel_id = logsChannelId;
          updateGuildSettings(guild.id, updates);

          const targetChannel = (await guild.channels.fetch(channelId).catch(() => null)) as TextChannel | null;
          if (!targetChannel || !targetChannel.isTextBased()) {
            return sendJson(res, 404, { ok: false, error: 'Channel tujuan tidak ditemukan.' });
          }

          const panelEmbed = createBaseEmbed()
            .setTitle('🎫 CUSTOMER SERVICE & SUPPORT WANDER ROLEPLAY')
            .setDescription(
              `Selamat datang di Pusat Bantuan **Wander Roleplay**!\n\n` +
                `Jika kamu mengalami kendala di dalam kota, membutuhkan bantuan staff, ingin melaporkan pelanggaran rules, atau keperluan donasi/tebus kendaraan, silakan pilih menu di bawah ini untuk membuat tiket bantuan resmi.\n\n` +
                `📌 **Pilihan Kategori Tiket:**\n` +
                `• 🎫 **Bantuan Umum:** Pertanyaan seputar kota, bug game, kendala teknis.\n` +
                `• 🚨 **Lapor Warga / Cheater:** Laporkan player break rules (sertakan bukti rekaman).\n` +
                `• 🚗 **Tebus Kendaraan / Garasi:** Kendaraan disita atau klaim asuransi.\n` +
                `• 💎 **Donasi & Paket VIP:** Informasi donasi dan aktivasi benefit VIP kota.\n` +
                `• ❓ **Keperluan Lainnya:** Urusan lain yang tidak tercantum di atas.\n\n` +
                `*Harap gunakan tiket dengan bijak dan jangan membuat tiket ganda (spam ticket).*`
            )
            .setThumbnail(guild.iconURL() || config.server.logoUrl || null);

          const selectMenu = new StringSelectMenuBuilder()
            .setCustomId('ticket_category_select')
            .setPlaceholder('Pilih jenis keperluan tiket kamu di sini...')
            .addOptions(
              new StringSelectMenuOptionBuilder().setLabel('Bantuan Umum & Bug').setDescription('Tanya jawab umum, kendala teknis, atau bug kota').setEmoji('🎫').setValue('bantuan_umum'),
              new StringSelectMenuOptionBuilder().setLabel('Lapor Warga / Player Report').setDescription('Melaporkan warga yang melanggar peraturan roleplay').setEmoji('🚨').setValue('report_warga'),
              new StringSelectMenuOptionBuilder().setLabel('Tebus Kendaraan / Asuransi').setDescription('Mengurus kendaraan yang disita atau asuransi').setEmoji('🚗').setValue('tebus_kendaraan'),
              new StringSelectMenuOptionBuilder().setLabel('Donasi & VIP Supporter').setDescription('Konfirmasi donasi atau aktivasi paket VIP').setEmoji('💎').setValue('donasi_vip'),
              new StringSelectMenuOptionBuilder().setLabel('Keperluan Lainnya').setDescription('Bantuan lain di luar kategori di atas').setEmoji('❓').setValue('lainnya')
            );

          const row = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(selectMenu);
          const sentMsg = await targetChannel.send({ embeds: [panelEmbed], components: [row] });
          updateGuildSettings(guild.id, { ticket_panel_message_id: sentMsg.id });

          return sendJson(res, 200, { ok: true, message: `Panel Open Ticket berhasil dikirim ke #${targetChannel.name}!` });
        }

        if (pathname.startsWith('/api/dashboard/tickets/') && pathname.endsWith('/transcript.txt') && method === 'GET') {
          const ticketId = decodeURIComponent(pathname.split('/')[4] || '');
          let ticket = getTicketById(ticketId);
          if (!ticket || ticket.guild_id !== guild.id) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Transcript tiket tidak ditemukan.');
            return;
          }

          if (!ticket.transcript_text && ticket.status !== 'closed') {
            const ch = (await guild.channels.fetch(ticket.channel_id).catch(() => null)) as TextChannel | null;
            if (ch && ch.isTextBased()) {
              await generateTranscript(ch);
              ticket = getTicketById(ticketId) || ticket;
            }
          }

          const content = ticket.transcript_text || `Transcript untuk tiket ${ticket.ticket_id} belum tersedia.`;
          res.writeHead(200, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Content-Disposition': `attachment; filename="${ticket.ticket_id}-transcript.txt"`
          });
          res.end(content);
          return;
        }

        if (pathname.startsWith('/api/dashboard/tickets/') && pathname.endsWith('/transcript') && method === 'GET') {
          const ticketId = decodeURIComponent(pathname.split('/')[4] || '');
          const live = parsedUrl.searchParams.get('live') === '1';
          let ticket = getTicketById(ticketId);
          if (!ticket || ticket.guild_id !== guild.id) {
            return sendJson(res, 404, { ok: false, error: 'Tiket tidak ditemukan.' });
          }

          if ((live || !ticket.transcript_text) && ticket.status !== 'closed') {
            const ch = (await guild.channels.fetch(ticket.channel_id).catch(() => null)) as TextChannel | null;
            if (ch && ch.isTextBased()) {
              await generateTranscript(ch);
              ticket = getTicketById(ticketId) || ticket;
            }
          }

          let messages: any[] = [];
          try {
            if (ticket.transcript_messages) messages = JSON.parse(ticket.transcript_messages);
          } catch {}

          return sendJson(res, 200, {
            ok: true,
            ticket: {
              ticket_id: ticket.ticket_id,
              channel_id: ticket.channel_id,
              channel_name: ticket.channel_name,
              user_id: ticket.user_id,
              category: ticket.category,
              status: ticket.status,
              claimed_by: ticket.claimed_by,
              created_at: ticket.created_at,
              closed_at: ticket.closed_at,
              closed_by: ticket.closed_by
            },
            transcriptText: ticket.transcript_text || '',
            messages
          });
        }

        if (pathname.startsWith('/api/dashboard/tickets/') && pathname.endsWith('/close') && method === 'POST') {
          const ticketId = decodeURIComponent(pathname.split('/')[4] || '');
          const ticket = getTicketById(ticketId);
          if (!ticket || ticket.guild_id !== guild.id) {
            return sendJson(res, 404, { ok: false, error: 'Tiket tidak ditemukan.' });
          }
          if (ticket.status === 'closed') {
            return sendJson(res, 400, { ok: false, error: 'Tiket ini sudah berstatus closed.' });
          }

          const ch = (await guild.channels.fetch(ticket.channel_id).catch(() => null)) as TextChannel | null;
          if (!ch || !ch.isTextBased()) {
            return sendJson(res, 404, { ok: false, error: 'Channel Discord tiket ini sudah tidak ada.' });
          }

          const staffUser = await client.users.fetch(session.data.user.id).catch(() => client.user!);
          await handleTicketClose(ch, staffUser, guild);
          return sendJson(res, 200, {
            ok: true,
            message: `Tiket ${ticket.ticket_id} berhasil ditutup, transcript .txt dikirim ke Ticket Logs, dan tersimpan di Web Panel!`
          });
        }

        // 8. COMMUNITY: TICKETS, WHITELIST, SUGGESTIONS, GIVEAWAYS, POLLS
        if (pathname === '/api/dashboard/community' && method === 'GET') {
          return sendJson(res, 200, {
            ok: true,
            tickets: getRecentTickets(guild.id, 30),
            whitelist: getGuildWhitelistSubmissions(guild.id, 30),
            suggestions: getGuildSuggestions(guild.id, 30),
            giveaways: getGuildGiveaways(guild.id, 20),
            polls: getGuildPolls(guild.id, 20)
          });
        }

        if (pathname.startsWith('/api/dashboard/whitelist/') && pathname.endsWith('/review') && method === 'POST') {
          const parts = pathname.split('/');
          const id = parseInt(parts[4] || '0', 10);
          const body = await readJsonBody(req);
          const action = body.action === 'accept' ? 'accepted' : 'rejected';

          const sub = getWhitelistSubmission(id);
          if (!sub) return sendJson(res, 404, { ok: false, error: 'Data pendaftaran whitelist tidak ditemukan.' });

          updateWhitelistStatus(id, action, session.data.user.id);

          if (action === 'accepted') {
            const settings = getGuildSettings(guild.id);
            const citizenRoleId = settings?.citizen_role_id || config.roles.citizenRoleId || config.whitelist?.citizenRoleId;
            if (citizenRoleId) {
              const applicantMember = await guild.members.fetch(sub.user_id).catch(() => null);
              if (applicantMember) await applicantMember.roles.add(citizenRoleId).catch(() => null);
            }
          }

          try {
            const applicant = await client.users.fetch(sub.user_id).catch(() => null);
            if (applicant) {
              const dmEmbed =
                action === 'accepted'
                  ? createSuccessEmbed(
                      'PENDAFTARAN WARGA DISETUJUI!',
                      `Selamat <@${applicant.id}>! Pendaftaran karakter IC kamu (**${sub.ic_name}**) telah **DISETUJUI** oleh Staff **Wander Roleplay** melalui Panel Web.\n\n🔗 **Connect:** \`${config.server.cfxConnect}\``
                    )
                  : createErrorEmbed(
                      'PENDAFTARAN WARGA DITOLAK',
                      `Halo <@${applicant.id}>, mohon maaf pendaftaran karakter IC kamu (**${sub.ic_name}**) belum disetujui. Silakan lengkapi kembali cerita karakter dan daftar ulang.`
                    );
              await applicant.send({ embeds: [dmEmbed] }).catch(() => null);
            }
          } catch {}

          return sendJson(res, 200, {
            ok: true,
            message: `Pendaftaran IC ${sub.ic_name} telah di-${action === 'accepted' ? 'SETUJUI' : 'TOLAK'}.`
          });
        }

        if (pathname.startsWith('/api/dashboard/giveaways/') && pathname.endsWith('/end') && method === 'POST') {
          const parts = pathname.split('/');
          const messageId = parts[4];
          if (!messageId) return sendJson(res, 400, { ok: false, error: 'Message ID tidak valid.' });
          await finalizeGiveaway(client, messageId);
          return sendJson(res, 200, { ok: true, message: 'Giveaway berhasil diakhiri dan pemenang diumumkan!' });
        }

        if (pathname.startsWith('/api/dashboard/polls/') && pathname.endsWith('/end') && method === 'POST') {
          const parts = pathname.split('/');
          const messageId = parts[4];
          if (!messageId) return sendJson(res, 400, { ok: false, error: 'Message ID tidak valid.' });
          closePoll(messageId);
          return sendJson(res, 200, { ok: true, message: 'Polling suara berhasil ditutup.' });
        }

        // 9. MUSIC LIVE CONTROLLER
        if (pathname === '/api/dashboard/music/control' && method === 'POST') {
          const body = await readJsonBody(req);
          const action = String(body.action || '');
          const player = client.lavalink?.getPlayer(guild.id);
          if (!player) {
            return sendJson(res, 400, { ok: false, error: 'Sedang tidak ada pemutar musik aktif di server ini.' });
          }

          if (action === 'pause') await player.pause();
          else if (action === 'resume') await player.resume();
          else if (action === 'skip') await player.skip();
          else if (action === 'stop') {
            player.queue.tracks.splice(0, player.queue.tracks.length);
            player.set('autoplay_next_track', null);
            player.set('24/7', false);
            await player.stopPlaying();
            await player.destroy();
          } else if (action === 'autoplay') {
            player.set('autoplay', !(player.get('autoplay') === true));
          } else if (action === '247') {
            player.set('24/7', !(player.get('24/7') === true));
          } else if (action === 'vol_up') {
            await player.setVolume(Math.min(player.volume + 10, 150));
          } else if (action === 'vol_down') {
            await player.setVolume(Math.max(player.volume - 10, 10));
          }

          return sendJson(res, 200, { ok: true, message: `Perintah musik (${action}) berhasil dijalankan.` });
        }

        // 10. ACCESS & WHITELIST MANAGEMENT
        if (pathname === '/api/dashboard/access' && method === 'GET') {
          return sendJson(res, 200, {
            ok: true,
            dbWhitelist: getDashboardWhitelist(),
            envWhitelist: config.env.dashboardWhitelistIds || [],
            configWhitelist: config.dashboard?.whitelistUserIds || []
          });
        }

        if (pathname === '/api/dashboard/access/whitelist' && method === 'POST') {
          const body = await readJsonBody(req);
          const targetUserId = String(body.userId || '').trim();
          const note = String(body.note || '').trim() || null;

          if (!/^\d{17,20}$/.test(targetUserId)) {
            return sendJson(res, 400, { ok: false, error: 'User ID Discord tidak valid (harus 17-20 digit angka).' });
          }

          const fetchedUser = await client.users.fetch(targetUserId).catch(() => null);
          const username = fetchedUser ? fetchedUser.tag : String(body.username || 'Unknown User');

          addDashboardWhitelist(targetUserId, username, note, session.data.user.username);
          return sendJson(res, 200, { ok: true, message: `User ${username} (${targetUserId}) berhasil ditambahkan ke whitelist panel!` });
        }

        if (pathname.startsWith('/api/dashboard/access/whitelist/') && method === 'DELETE') {
          const targetUserId = pathname.split('/').pop() || '';
          if (!targetUserId) return sendJson(res, 400, { ok: false, error: 'User ID tidak valid.' });
          removeDashboardWhitelist(targetUserId);
          return sendJson(res, 200, { ok: true, message: `User ${targetUserId} telah dihapus dari whitelist panel.` });
        }

        return sendJson(res, 404, { ok: false, error: 'API endpoint tidak ditemukan.' });
      }

      // ==================== STATIC & HTML ROUTES ====================
      let filePath = '';
      if (pathname === '/' || pathname === '/login') {
        filePath = path.join(publicDir, 'index.html');
      } else if (pathname === '/dashboard' || pathname === '/dashboard.html') {
        filePath = path.join(publicDir, 'dashboard.html');
      } else {
        const safeRel = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
        filePath = path.join(publicDir, safeRel);
      }

      if (!filePath.startsWith(publicDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const mime = MIME_TYPES[ext] || 'application/octet-stream';
      const content = fs.readFileSync(filePath);
      res.writeHead(200, { 'Content-Type': mime });
      res.end(content);
    } catch (err: any) {
      console.error('[WEB SERVER ERROR]', err);
      sendJson(res, 500, { ok: false, error: err?.message || 'Internal Server Error' });
    }
  });

  server.listen(port, '0.0.0.0', () => {
    console.log(`[WEB PANEL] 🌐 Dashboard Wander Roleplay aktif di http://localhost:${port}`);
  });

  return server;
}
