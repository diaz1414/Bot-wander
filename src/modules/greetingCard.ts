import fs from 'node:fs';
import path from 'node:path';
import { AttachmentBuilder, type EmbedBuilder, type Guild, type GuildMember } from 'discord.js';
import type { GreetingCardStyleConfig } from '../types/index.js';
import { config } from '../config.js';
import { getGuildSettings } from '../database/schema.js';
import { createBaseEmbed, parsePlaceholders } from '../utils/embeds.js';

function escapeXml(str = ''): string {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function truncateText(str: string, maxLen: number): string {
  const s = String(str || '').trim();
  return s.length > maxLen ? s.slice(0, maxLen - 1) + '…' : s;
}

function sanitizeHexColor(color?: string | null, fallback = '#E67E22'): string {
  const trimmed = String(color || '').trim();
  return /^#[0-9A-Fa-f]{6}$/.test(trimmed) ? trimmed : fallback;
}

async function getSharp(): Promise<any | null> {
  try {
    const mod = await import('sharp');
    return mod.default || mod;
  } catch (err) {
    console.warn('[GREETING CARD] Sharp tidak tersedia di runtime ini, menggunakan fallback banner:', err);
    return null;
  }
}

async function fetchCircularAvatarPng(
  sharp: any,
  avatarUrl: string | null | undefined,
  size = 152,
  accentColor = '#E67E22'
): Promise<Buffer> {
  try {
    if (avatarUrl && /^https?:\/\//i.test(avatarUrl)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3500);
      const resp = await fetch(avatarUrl, { signal: controller.signal });
      clearTimeout(timer);

      if (resp.ok) {
        const arrBuf = await resp.arrayBuffer();
        const circleMask = Buffer.from(
          `<svg width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}" fill="#fff"/></svg>`
        );
        return await sharp(Buffer.from(arrBuf))
          .resize(size, size, { fit: 'cover' })
          .composite([{ input: circleMask, blend: 'dest-in' }])
          .png()
          .toBuffer();
      }
    }
  } catch {
    // Fallback to monogram badge
  }

  const fallbackSvg = Buffer.from(`
    <svg width="${size}" height="${size}" xmlns="http://www.w3.org/2000/svg">
      <circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}" fill="${accentColor}" />
      <text x="50%" y="55%" font-size="60" font-weight="bold" font-family="Arial, sans-serif" fill="#ffffff" text-anchor="middle" dominant-baseline="middle">W</text>
    </svg>
  `);
  return sharp(fallbackSvg).png().toBuffer();
}

const FONT_MAP: Record<string, string> = {
  sans: 'Arial, Helvetica, sans-serif',
  modern: 'Trebuchet MS, Tahoma, sans-serif',
  display: 'Impact, Arial Black, sans-serif',
  serif: 'Georgia, Times New Roman, serif',
  mono: 'Courier New, Consolas, monospace'
};

function resolveCardPlaceholders(tpl: string, opts: GreetingCardOptions): string {
  return String(tpl || '')
    .replace(/{username}/g, opts.username || 'Warga')
    .replace(/{user}/g, opts.username || 'Warga')
    .replace(/{tag}/g, opts.tag || '@warga')
    .replace(/{server}/g, opts.serverName || 'Wander Roleplay')
    .replace(/{memberCount}/g, String(opts.memberCount || 0));
}

export interface GreetingCardOptions {
  type: 'welcome' | 'goodbye';
  username: string;
  tag: string;
  serverName: string;
  memberCount: number;
  avatarUrl?: string | null;
  accentColor?: string | null;
  backgroundPathOrUrl?: string | null;
  cardConfig?: GreetingCardStyleConfig | null;
}

/**
 * Render kartu PNG 880x280 bergaya Wander Roleplay dengan foto profil, font, tata letak, dan teks yang bisa dikustomisasi
 */
export async function renderGreetingCardBuffer(opts: GreetingCardOptions): Promise<Buffer | null> {
  const sharp = await getSharp();
  if (!sharp) return null;

  const width = 880;
  const height = 280;
  const isWelcome = opts.type === 'welcome';
  const color = sanitizeHexColor(opts.accentColor, isWelcome ? '#E67E22' : '#E74C3C');
  const style = opts.cardConfig || {};
  const layout = style.layout === 'center' || style.layout === 'right' ? style.layout : 'left';
  const fontFamily = FONT_MAP[style.font || 'sans'] || FONT_MAP.sans;
  const overlayAlpha = Math.min(0.95, Math.max(0.25, Number(style.overlayOpacity ?? 0.78)));

  const defaultHeadline = isWelcome
    ? `SELAMAT DATANG • ${opts.serverName.toUpperCase()}`
    : `SAMPAI JUMPA • ${opts.serverName.toUpperCase()}`;
  const defaultSubline = isWelcome
    ? `Warga ke-#${opts.memberCount} • ${opts.serverName}`
    : `Tersisa ${opts.memberCount} warga • ${opts.serverName}`;

  const headlineText = style.headline?.trim()
    ? resolveCardPlaceholders(style.headline.trim(), opts)
    : defaultHeadline;
  const sublineText = style.subline?.trim()
    ? resolveCardPlaceholders(style.subline.trim(), opts)
    : defaultSubline;

  const safeUser = escapeXml(truncateText(opts.username || 'Warga', 22));
  const safeTag = escapeXml(truncateText(opts.tag || '@warga', 30));
  const safeHeadline = escapeXml(truncateText(headlineText, 46));
  const safeSub = escapeXml(truncateText(sublineText, 54));

  // Siapkan background image jika ada (local /assets/ atau URL eksternal)
  let bgBuffer: Buffer | null = null;
  try {
    const bgSource =
      opts.backgroundPathOrUrl?.trim() ||
      (isWelcome ? '/assets/welcome-wander.jpg' : '/assets/goodbye-wander.jpg');

    if (bgSource.startsWith('/assets/')) {
      const localPath = path.resolve(process.cwd(), 'public', 'assets', path.basename(bgSource));
      if (fs.existsSync(localPath)) {
        bgBuffer = await sharp(localPath).resize(width, height, { fit: 'cover' }).toBuffer();
      }
    } else if (/^https?:\/\//i.test(bgSource)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const r = await fetch(bgSource, { signal: controller.signal }).catch(() => null);
      clearTimeout(timer);
      if (r && r.ok) {
        const buf = Buffer.from(await r.arrayBuffer());
        bgBuffer = await sharp(buf).resize(width, height, { fit: 'cover' }).toBuffer();
      }
    }
  } catch {
    bgBuffer = null;
  }

  const stop1 = bgBuffer ? Math.min(0.96, overlayAlpha + 0.08).toFixed(2) : '1';
  const stop2 = bgBuffer ? overlayAlpha.toFixed(2) : '1';
  const stop3 = bgBuffer ? Math.max(0.2, overlayAlpha - 0.06).toFixed(2) : '1';

  let avatarSize = 152;
  let avatarLeft = 72;
  let avatarTop = 64;
  let contentSvg = '';

  if (layout === 'center') {
    avatarSize = 104;
    avatarLeft = 388;
    avatarTop = 22;
    contentSvg = `
      <circle cx="440" cy="74" r="56" fill="none" stroke="${color}" stroke-width="4" stroke-opacity="0.95"/>
      <rect x="230" y="140" width="420" height="26" rx="13" fill="${color}" fill-opacity="0.20" stroke="${color}" stroke-opacity="0.45"/>
      <text x="440" y="158" font-size="13" font-weight="800" letter-spacing="2" font-family="${fontFamily}" fill="${color}" text-anchor="middle">${safeHeadline}</text>
      <text x="440" y="202" font-size="36" font-weight="900" font-family="${fontFamily}" fill="#ffffff" text-anchor="middle">${safeUser}</text>
      <rect x="190" y="220" width="500" height="32" rx="16" fill="#0f172a" fill-opacity="0.82" stroke="${color}" stroke-opacity="0.35"/>
      <text x="440" y="241" font-size="16" font-weight="700" font-family="${fontFamily}" fill="#f8fafc" text-anchor="middle">${safeSub}</text>
    `;
  } else if (layout === 'right') {
    avatarSize = 152;
    avatarLeft = 656;
    avatarTop = 64;
    contentSvg = `
      <circle cx="732" cy="140" r="83" fill="none" stroke="${color}" stroke-width="5" stroke-opacity="0.95"/>
      <rect x="214" y="50" width="400" height="32" rx="16" fill="${color}" fill-opacity="0.18" stroke="${color}" stroke-opacity="0.45"/>
      <text x="596" y="71" font-size="15" font-weight="800" letter-spacing="2" font-family="${fontFamily}" fill="${color}" text-anchor="end">${safeHeadline}</text>
      <text x="614" y="142" font-size="42" font-weight="900" font-family="${fontFamily}" fill="#ffffff" text-anchor="end">${safeUser}</text>
      <text x="614" y="178" font-size="20" font-weight="600" font-family="${fontFamily}" fill="#cbd5e1" text-anchor="end">${safeTag}</text>
      <rect x="64" y="200" width="550" height="38" rx="19" fill="#0f172a" fill-opacity="0.82" stroke="${color}" stroke-opacity="0.35"/>
      <text x="592" y="225" font-size="18" font-weight="700" font-family="${fontFamily}" fill="#f8fafc" text-anchor="end">${safeSub}</text>
    `;
  } else {
    // Default 'left'
    contentSvg = `
      <circle cx="148" cy="140" r="83" fill="none" stroke="${color}" stroke-width="5" stroke-opacity="0.95"/>
      <rect x="266" y="50" width="420" height="32" rx="16" fill="${color}" fill-opacity="0.18" stroke="${color}" stroke-opacity="0.45"/>
      <text x="284" y="71" font-size="15" font-weight="800" letter-spacing="2" font-family="${fontFamily}" fill="${color}">${safeHeadline}</text>
      <text x="266" y="142" font-size="44" font-weight="900" font-family="${fontFamily}" fill="#ffffff">${safeUser}</text>
      <text x="266" y="178" font-size="20" font-weight="600" font-family="${fontFamily}" fill="#cbd5e1">${safeTag}</text>
      <rect x="266" y="200" width="550" height="38" rx="19" fill="#0f172a" fill-opacity="0.82" stroke="${color}" stroke-opacity="0.35"/>
      <text x="288" y="225" font-size="18" font-weight="700" font-family="${fontFamily}" fill="#f8fafc">${safeSub}</text>
    `;
  }

  const glowCx = layout === 'center' ? '50%' : layout === 'right' ? '83%' : '17%';
  const overlaySvg = Buffer.from(`
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="0.8">
          <stop offset="0%" stop-color="#070b14" stop-opacity="${stop1}"/>
          <stop offset="55%" stop-color="#0f172a" stop-opacity="${stop2}"/>
          <stop offset="100%" stop-color="#070b14" stop-opacity="${stop3}"/>
        </linearGradient>
        <radialGradient id="accentGlow" cx="${glowCx}" cy="50%" r="50%">
          <stop offset="0%" stop-color="${color}" stop-opacity="0.35"/>
          <stop offset="100%" stop-color="${color}" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="${width}" height="${height}" rx="26" fill="url(#bgGrad)"/>
      <rect width="${width}" height="${height}" rx="26" fill="url(#accentGlow)"/>
      <rect x="10" y="10" width="${width - 20}" height="${height - 20}" rx="20" fill="none" stroke="${color}" stroke-opacity="0.55" stroke-width="2.5"/>
      ${contentSvg}
    </svg>
  `);

  const avatarPng = await fetchCircularAvatarPng(sharp, opts.avatarUrl, avatarSize, color);

  if (bgBuffer) {
    return await sharp(bgBuffer)
      .composite([
        { input: overlaySvg, left: 0, top: 0 },
        { input: avatarPng, left: avatarLeft, top: avatarTop }
      ])
      .png()
      .toBuffer();
  }

  return await sharp(overlaySvg)
    .composite([{ input: avatarPng, left: avatarLeft, top: avatarTop }])
    .png()
    .toBuffer();
}

export async function buildGreetingPayload(
  type: 'welcome' | 'goodbye',
  guild: Guild,
  member: GuildMember,
  overrides?: {
    title?: string | null;
    description?: string | null;
    imageUrl?: string | null;
    color?: string | null;
    cardEnabled?: boolean;
    cardConfig?: GreetingCardStyleConfig | null;
  }
): Promise<{ embed: EmbedBuilder; files: AttachmentBuilder[] }> {
  const settings = getGuildSettings(guild.id);
  const files: AttachmentBuilder[] = [];
  const isWelcome = type === 'welcome';

  const title =
    overrides?.title ??
    (isWelcome ? settings?.welcome_title || config.welcome.title : settings?.goodbye_title || config.goodbye.title);

  const rawMsg =
    overrides?.description ??
    (isWelcome
      ? settings?.welcome_message || config.welcome.description
      : settings?.goodbye_message || config.goodbye.description);

  const colorHex = sanitizeHexColor(
    overrides?.color ??
      (isWelcome ? settings?.welcome_color || config.colors.primary : settings?.goodbye_color || '#E74C3C'),
    isWelcome ? '#E67E22' : '#E74C3C'
  );

  const imageUrl =
    overrides?.imageUrl !== undefined
      ? overrides.imageUrl
      : isWelcome
      ? settings?.welcome_image_url ?? config.welcome.bannerUrl ?? '/assets/welcome-wander.jpg'
      : settings?.goodbye_image_url ?? config.goodbye.bannerUrl ?? '/assets/goodbye-wander.jpg';

  const cardEnabled =
    overrides?.cardEnabled !== undefined
      ? overrides.cardEnabled
      : isWelcome
      ? (settings?.welcome_card_enabled ?? 1) === 1
      : (settings?.goodbye_card_enabled ?? 1) === 1;

  const embed = createBaseEmbed(colorHex)
    .setTitle(title)
    .setDescription(parsePlaceholders(rawMsg, member));

  if (member.user?.displayAvatarURL()) {
    embed.setThumbnail(member.user.displayAvatarURL());
  }

  const cardFilename = isWelcome ? 'welcome-card.png' : 'goodbye-card.png';

  let cardConfig: GreetingCardStyleConfig | null = overrides?.cardConfig ?? null;
  if (!cardConfig) {
    const rawCfg = isWelcome ? settings?.welcome_card_config : settings?.goodbye_card_config;
    if (rawCfg) {
      try { cardConfig = JSON.parse(rawCfg); } catch {}
    }
  }

  if (cardEnabled) {
    const cardBuf = await renderGreetingCardBuffer({
      type,
      username: member.displayName || member.user?.username || 'Warga',
      tag: `@${member.user?.username || 'warga'}`,
      serverName: guild.name || config.server.name,
      memberCount: guild.memberCount || 0,
      avatarUrl: member.user?.displayAvatarURL({ extension: 'png', size: 256 }),
      accentColor: colorHex,
      backgroundPathOrUrl: imageUrl,
      cardConfig
    });

    if (cardBuf) {
      files.push(new AttachmentBuilder(cardBuf, { name: cardFilename }));
      embed.setImage(`attachment://${cardFilename}`);
      return { embed, files };
    }
  }

  // Fallback jika card dimatikan atau sharp gagal
  if (imageUrl && imageUrl.trim().length > 0) {
    const trimmed = imageUrl.trim();
    if (trimmed.startsWith('/assets/')) {
      const fileName = path.basename(trimmed);
      const localPath = path.resolve(process.cwd(), 'public', 'assets', fileName);
      if (fs.existsSync(localPath)) {
        files.push(new AttachmentBuilder(localPath, { name: fileName }));
        embed.setImage(`attachment://${fileName}`);
      }
    } else if (/^https?:\/\//i.test(trimmed)) {
      embed.setImage(trimmed);
    }
  }

  return { embed, files };
}
