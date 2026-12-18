import express from 'express';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { createServer as createViteServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DEFAULT_UA = 'CALONE-IPTV-Engine/2.0 (Android; Media3)';

function isAllowedRemoteUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host.startsWith('169.254.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.')
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function buildProxyUrl(targetUrl: string, ua?: string, ref?: string, origin?: string): string {
  const params = new URLSearchParams();
  params.set('url', targetUrl);
  if (ua) params.set('ua', ua);
  if (ref) params.set('ref', ref);
  if (origin) params.set('origin', origin);
  return `/api/stream-proxy?${params.toString()}`;
}

function rewriteHlsPlaylist(body: string, baseUrl: string, ua?: string, ref?: string, origin?: string): string {
  const lines = body.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  return lines
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // Rewrite URI="..." attributes inside #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, etc.
        return line.replace(/URI="([^"]+)"/g, (_match, rawUri: string) => {
          try {
            const abs = new URL(rawUri, baseUrl).toString();
            return `URI="${buildProxyUrl(abs, ua, ref, origin)}"`;
          } catch {
            return `URI="${rawUri}"`;
          }
        });
      }
      try {
        const abs = new URL(trimmed, baseUrl).toString();
        return buildProxyUrl(abs, ua, ref, origin);
      } catch {
        return line;
      }
    })
    .join('\n');
}

const DEFAULT_EPG_URLS = [
  'https://raw.githubusercontent.com/dhasap/dhanytv/main/epg.xml',
  'https://www.free-codecs.com/tv/epg/us.xml.gz',
  'https://i.mjh.nz/PlutoTV/all.xml.gz',
  'https://epgshare01.online/epgshare01/epg_ripper_RO1.xml.gz',
  'https://epgshare01.online/epgshare01/epg_ripper_IL1.xml.gz',
  'https://epgshare01.online/epgshare01/epg_ripper_IT1.xml.gz',
  'https://epgshare01.online/epgshare01/epg_ripper_BG1.xml.gz',
];

interface EpgProgrammeSlot {
  channelId: string;
  startMs: number;
  stopMs: number;
  title: string;
  desc?: string;
}

interface EpgCacheState {
  fetchedAt: number;
  slotsByChannelId: Map<string, EpgProgrammeSlot[]>;
  channelNamesById: Map<string, string[]>;
}

const EPG_CACHE_TTL_MS = 10 * 60 * 1000;
let epgCache: EpgCacheState | null = null;
let epgInFlight: Promise<EpgCacheState> | null = null;

function decodeXmlEntities(raw: string): string {
  const withoutCdata = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return withoutCdata
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)))
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeChannelLookupName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(hd|fhd|uhd|4k|sd|tv|channel|live)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, '');
}

function parseXmltvTimestamp(raw: string): number {
  const m = raw
    .trim()
    .match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*([+-])(\d{2})(\d{2}))?/);
  if (!m) return 0;
  const year = Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const min = Number(m[5]);
  const sec = Number(m[6]);
  let utcMs = Date.UTC(year, month, day, hour, min, sec);
  if (m[7]) {
    const sign = m[7] === '-' ? -1 : 1;
    const offMin = (Number(m[8]) * 60 + Number(m[9])) * sign;
    utcMs -= offMin * 60_000;
  }
  return utcMs;
}

function parseXmltvIntoCache(
  xml: string,
  slotsByChannelId: Map<string, EpgProgrammeSlot[]>,
  channelNamesById: Map<string, string[]>,
  windowStartMs: number,
  windowEndMs: number
): void {
  const channelRegex = /<channel\s+[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/channel>/gi;
  let chMatch: RegExpExecArray | null;
  while ((chMatch = channelRegex.exec(xml)) !== null) {
    const chId = chMatch[1].trim().toLowerCase();
    const inner = chMatch[2];
    const dnRegex = /<display-name(?:\s+[^>]*)?>([\s\S]*?)<\/display-name>/gi;
    let dnMatch: RegExpExecArray | null;
    const names = channelNamesById.get(chId) || [];
    while ((dnMatch = dnRegex.exec(inner)) !== null) {
      const cleaned = decodeXmlEntities(dnMatch[1]);
      if (cleaned && !names.includes(cleaned)) names.push(cleaned);
    }
    if (names.length > 0) channelNamesById.set(chId, names);
  }

  const progRegex = /<programme\s+([^>]+)>([\s\S]*?)<\/programme>/gi;
  let pMatch: RegExpExecArray | null;
  while ((pMatch = progRegex.exec(xml)) !== null) {
    const attrs = pMatch[1];
    const startRaw = /start="([^"]+)"/i.exec(attrs)?.[1];
    const stopRaw = /stop="([^"]+)"/i.exec(attrs)?.[1];
    const chRaw = /channel="([^"]+)"/i.exec(attrs)?.[1];
    if (!startRaw || !stopRaw || !chRaw) continue;

    const startMs = parseXmltvTimestamp(startRaw);
    const stopMs = parseXmltvTimestamp(stopRaw);
    if (!startMs || !stopMs || stopMs < windowStartMs || startMs > windowEndMs) continue;

    const body = pMatch[2];
    const titleRaw = /<title(?:\s+[^>]*)?>([\s\S]*?)<\/title>/i.exec(body)?.[1];
    if (!titleRaw) continue;
    const title = decodeXmlEntities(titleRaw);
    const titleLower = title.toLowerCase();
    if (
      !title ||
      titleLower.includes('jadwal belum tersedia') ||
      titleLower.includes('schedule is not available') ||
      titleLower.includes('schedule not available') ||
      titleLower === 'no information' ||
      titleLower === 'no data' ||
      titleLower === 'tba'
    ) {
      continue;
    }

    const descRaw = /<desc(?:\s+[^>]*)?>([\s\S]*?)<\/desc>/i.exec(body)?.[1];
    const desc = descRaw ? decodeXmlEntities(descRaw).slice(0, 180) : undefined;
    const chId = chRaw.trim().toLowerCase();

    const list = slotsByChannelId.get(chId) || [];
    list.push({ channelId: chId, startMs, stopMs, title, desc });
    slotsByChannelId.set(chId, list);
  }
}

async function refreshEpgCache(): Promise<EpgCacheState> {
  if (epgInFlight) return epgInFlight;
  epgInFlight = (async () => {
    const now = Date.now();
    const windowStartMs = now - 6 * 60 * 60 * 1000;
    const windowEndMs = now + 8 * 60 * 60 * 1000;
    const slotsByChannelId = new Map<string, EpgProgrammeSlot[]>();
    const channelNamesById = new Map<string, string[]>();

    await Promise.all(
      DEFAULT_EPG_URLS.map(async (epgUrl) => {
        try {
          const resp = await fetch(epgUrl, {
            signal: AbortSignal.timeout(12_000),
            headers: { 'User-Agent': DEFAULT_UA, Accept: '*/*' },
          });
          if (!resp.ok) return;
          const buf = Buffer.from(await resp.arrayBuffer());
          const isGzip =
            epgUrl.endsWith('.gz') || (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b);
          const xml = isGzip ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
          parseXmltvIntoCache(xml, slotsByChannelId, channelNamesById, windowStartMs, windowEndMs);
        } catch {
          // Skip unavailable EPG feed
        }
      })
    );

    for (const [key, list] of slotsByChannelId.entries()) {
      list.sort((a, b) => a.startMs - b.startMs);
      slotsByChannelId.set(key, list);
    }

    const nextCache: EpgCacheState = {
      fetchedAt: Date.now(),
      slotsByChannelId,
      channelNamesById,
    };
    epgCache = nextCache;
    return nextCache;
  })().finally(() => {
    epgInFlight = null;
  });
  return epgInFlight;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '4mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'calone-iptv-engine' });
  });

  // Live EPG ("what is broadcasting right now") endpoint across all configured XMLTV feeds
  app.get('/api/epg-now', async (_req, res) => {
    try {
      const now = Date.now();
      const cache =
        epgCache && now - epgCache.fetchedAt < EPG_CACHE_TTL_MS
          ? epgCache
          : await refreshEpgCache();

      const nowByChannelId: Record<
        string,
        { title: string; desc?: string; startMs: number; stopMs: number; nextTitle?: string }
      > = {};
      const nowByDisplayName: Record<
        string,
        { title: string; desc?: string; startMs: number; stopMs: number; nextTitle?: string }
      > = {};

      for (const [chId, slots] of cache.slotsByChannelId.entries()) {
        const idx = slots.findIndex((s) => s.startMs <= now && now < s.stopMs);
        if (idx < 0) continue;
        const cur = slots[idx];
        const next = slots[idx + 1];
        const entry = {
          title: cur.title,
          desc: cur.desc,
          startMs: cur.startMs,
          stopMs: cur.stopMs,
          nextTitle: next?.title,
        };
        nowByChannelId[chId] = entry;
        const baseId = chId.split('@')[0];
        if (baseId && !nowByChannelId[baseId]) {
          nowByChannelId[baseId] = entry;
        }
        const names = cache.channelNamesById.get(chId) || [];
        for (const dn of names) {
          const norm = normalizeChannelLookupName(dn);
          if (norm && !nowByDisplayName[norm]) {
            nowByDisplayName[norm] = entry;
          }
        }
      }

      res.setHeader('Cache-Control', 'no-cache');
      return res.json({
        updatedAt: cache.fetchedAt,
        serverNowMs: now,
        channelCount: Object.keys(nowByChannelId).length,
        nowByChannelId,
        nowByDisplayName,
      });
    } catch (err) {
      return res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to load live EPG schedule',
      });
    }
  });

  // Server-side M3U/M3U8 playlist fetcher (bypasses browser CORS and follows redirects)
  app.get('/api/fetch-m3u', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    const normalized = rawUrl.trim().includes('://') ? rawUrl.trim() : `https://${rawUrl.trim()}`;
    const parsed = isAllowedRemoteUrl(normalized);
    if (!parsed) {
      return res.status(400).json({ error: 'Invalid or disallowed playlist URL.' });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const upstream = await fetch(parsed.toString(), {
        redirect: 'follow',
        signal: controller.signal,
        headers: {
          'User-Agent': DEFAULT_UA,
          Accept: '*/*',
        },
      });
      if (!upstream.ok) {
        return res.status(502).json({ error: `HTTP ${upstream.status}: Failed to download playlist` });
      }
      const text = await upstream.text();
      const trimmedStart = text.replace(/^\uFEFF/, '').trimStart().toLowerCase();
      if (trimmedStart.startsWith('<!doctype') || trimmedStart.startsWith('<html')) {
        return res.status(422).json({ error: 'URL returned an HTML page instead of an M3U playlist.' });
      }
      return res.json({
        content: text,
        finalUrl: upstream.url || parsed.toString(),
        contentType: upstream.headers.get('content-type') || 'text/plain',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Network error while fetching playlist';
      return res.status(502).json({ error: message });
    } finally {
      clearTimeout(timer);
    }
  });

  // Server-side CORS & custom-header stream proxy for HLS/DASH/TS streams
  app.get('/api/stream-proxy', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    const ua = typeof req.query.ua === 'string' && req.query.ua.trim() ? req.query.ua.trim() : DEFAULT_UA;
    const ref = typeof req.query.ref === 'string' && req.query.ref.trim() ? req.query.ref.trim() : '';
    const originHdr = typeof req.query.origin === 'string' && req.query.origin.trim() ? req.query.origin.trim() : '';

    const parsed = isAllowedRemoteUrl(rawUrl);
    if (!parsed) {
      return res.status(400).json({ error: 'Invalid or disallowed stream URL.' });
    }

    const headers: Record<string, string> = {
      'User-Agent': ua,
      Accept: '*/*',
    };
    if (ref) headers['Referer'] = ref;
    if (originHdr) headers['Origin'] = originHdr;
    if (typeof req.headers.range === 'string') {
      headers['Range'] = req.headers.range;
    }

    const controller = new AbortController();
    // Guard only initial upstream connection / headers wait so long-lived streams aren't aborted mid-playback
    const connectTimer = setTimeout(() => controller.abort(), 15000);
    let activeStream: Readable | null = null;
    const onClientClose = () => {
      clearTimeout(connectTimer);
      controller.abort();
      if (activeStream && !activeStream.destroyed) {
        activeStream.destroy();
      }
    };
    req.on('close', onClientClose);

    try {
      const upstream = await fetch(parsed.toString(), {
        redirect: 'follow',
        signal: controller.signal,
        headers,
      });
      clearTimeout(connectTimer);

      if (!upstream.ok && upstream.status !== 206) {
        return res.status(upstream.status).send(`Upstream HTTP ${upstream.status}`);
      }

      const finalUrl = upstream.url || parsed.toString();
      const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
      const isHlsManifest =
        contentType.includes('mpegurl') ||
        finalUrl.split('?')[0].toLowerCase().endsWith('.m3u8') ||
        finalUrl.split('?')[0].toLowerCase().endsWith('.m3u');

      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Content-Type');

      if (isHlsManifest) {
        const text = await upstream.text();
        if (text.trimStart().startsWith('#EXTM3U')) {
          const rewritten = rewriteHlsPlaylist(text, finalUrl, ua, ref, originHdr);
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache');
          return res.status(200).send(rewritten);
        }
        res.setHeader('Content-Type', upstream.headers.get('content-type') || 'text/plain');
        return res.status(upstream.status).send(text);
      }

      if (contentType) {
        res.setHeader('Content-Type', contentType);
      }
      const contentLength = upstream.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);
      const acceptRanges = upstream.headers.get('accept-ranges');
      if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
      res.setHeader('Cache-Control', upstream.headers.get('cache-control') || 'no-store');

      if (!upstream.body) {
        return res.status(upstream.status).end();
      }

      res.status(upstream.status);
      activeStream = Readable.fromWeb(upstream.body as unknown as NodeWebReadableStream);
      activeStream.on('error', () => {
        if (!res.headersSent) {
          res.status(502).end();
        } else {
          res.end();
        }
      });
      activeStream.pipe(res);
      return;
    } catch (err) {
      clearTimeout(connectTimer);
      if (req.destroyed || controller.signal.aborted) {
        if (!res.headersSent) res.status(499).end();
        return;
      }
      const message = err instanceof Error ? err.message : 'Stream proxy error';
      if (!res.headersSent) {
        return res.status(502).json({ error: message });
      }
      res.end();
      return;
    } finally {
      activeStream?.once('end', () => req.off('close', onClientClose));
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`CALONE web server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
