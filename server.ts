import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { load } from 'cheerio';
import { assertSafePublicUrl, readBodyWithLimit, safeFetch } from './server/urlGuard.ts';
import {
  cleanText,
  extractFromHtml,
  isDedicatedEmbedUrl,
  mergeSeasonGroups,
  resolveSafeUrl,
  resolveVideoFromHtml,
  toKnownEmbedUrl,
} from './server/extractor.ts';
import { escapeHtml, renderVideosOnlyBrowserHtml } from './server/browserView.ts';
import { isFramingBlocked } from './server/embedGuard.ts';
import {
  detectBinaryMediaMime,
  formatUpstreamErrorMessage,
  getOriginSafe,
  inferMediaContentType,
  isAllowedProxyContentType,
  isHlsUrlOrType,
  isHtmlHeadBytes,
  parseRangeHeader,
} from './server/proxyHelpers.ts';
import {
  clearMediaCaches,
  getCachedMediaChunk,
  getCachedResolve,
  getMediaCacheStats,
  setCachedMediaChunk,
  setCachedResolve,
  sliceCachedChunkForRange,
} from './server/mediaCache.ts';
import { streamHlsDownload } from './server/hlsDownloader.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));

// Security headers for app responses
app.use((_, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.use('/api', (req, res, next) => {
  if (req.headers.origin !== 'https://localhost') return next();

  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Origin', 'https://localhost');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Accept-Ranges, Content-Length, Content-Range, Content-Disposition'
  );
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// Proxy MIME inference and allowlist live in ./server/proxyHelpers.ts

function sanitizeReferer(rawRef: string | undefined): string | null {
  if (!rawRef || typeof rawRef !== 'string') return null;
  if (rawRef.includes('\r') || rawRef.includes('\n')) return null;
  try {
    const parsed = new URL(rawRef.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function rewriteHlsPlaylist(playlistText: string, playlistUrl: string, referer: string | null): string {
  const makeProxy = (rawTarget: string): string => {
    const abs = resolveSafeUrl(rawTarget, playlistUrl);
    if (!abs) return rawTarget;
    const params = new URLSearchParams({ url: abs, seg: '1' });
    if (referer) params.set('ref', referer);
    return `/api/proxy?${params.toString()}`;
  };

  return playlistText
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        // Rewrite URI="..." inside #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF, etc.
        return line.replace(/URI="([^"]+)"/gi, (_, uri) => `URI="${makeProxy(uri)}"`);
      }
      return makeProxy(trimmed);
    })
    .join('\n');
}

function sanitizeFilename(input: string): string {
  return (
    input
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 80) || 'vega_media'
  );
}

async function safeFetchWithRetry(
  url: string,
  options: Parameters<typeof safeFetch>[1] = {},
  retries = 1
): Promise<Awaited<ReturnType<typeof safeFetch>>> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const result = await safeFetch(url, options);
      if (
        attempt < retries &&
        (result.response.status === 429 ||
          result.response.status === 502 ||
          result.response.status === 503 ||
          result.response.status === 504)
      ) {
        await result.response.body?.cancel().catch(() => {});
        await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
        continue;
      }
      return result;
    } catch (err) {
      lastErr = err;
      const msg = (err as Error)?.message || '';
      const isPermanent = /restricted network|invalid|unsupported/i.test(msg);
      if (isPermanent || attempt >= retries) throw err;
      await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Could not connect to that site.');
}

// POST /api/extract — Fetches a public website page and extracts photos, videos, titles, pagination, search form
app.post('/api/extract', async (req, res) => {
  try {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!rawUrl) {
      return res.status(400).json({ ok: false, reason: 'Please enter a valid web link.' });
    }

    const { response, finalUrl } = await safeFetchWithRetry(rawUrl, { timeoutMs: 18000 }, 1);
    const contentType = response.headers.get('content-type') || '';

    // Direct image/video URL support
    if (contentType.startsWith('image/')) {
      return res.json({
        ok: true,
        siteTitle: new URL(finalUrl).hostname.replace(/^www\./, ''),
        items: [
          {
            id: 'direct-image',
            kind: 'photo',
            title: decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || 'Photo'),
            thumbnail: finalUrl,
            mediaUrl: finalUrl,
            pageUrl: finalUrl,
            mimeType: contentType.split(';')[0],
            downloadable: true,
          },
        ],
        nextPageUrl: null,
        searchTemplate: null,
        episodes: [],
      });
    }

    const isHtmlResponse = /text\/html|application\/xhtml\+xml/i.test(contentType);
    if (
      !isHtmlResponse &&
      (contentType.startsWith('video/') ||
        contentType.includes('mpegurl') ||
        /\.m3u8(\?|#|$)/i.test(finalUrl) ||
        /\.(mp4|webm|m4v|mov|mkv|ogv)(\?|#|$)/i.test(finalUrl))
    ) {
      const isHls = contentType.includes('mpegurl') || /\.m3u8(\?|#|$)/i.test(finalUrl);
      return res.json({
        ok: true,
        siteTitle: new URL(finalUrl).hostname.replace(/^www\./, ''),
        items: [
          {
            id: 'direct-video',
            kind: 'video',
            title: decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || 'Video'),
            thumbnail: '',
            mediaUrl: finalUrl,
            pageUrl: finalUrl,
            mimeType: contentType.split(';')[0],
            downloadable: true,
            isHls,
          },
        ],
        nextPageUrl: null,
        searchTemplate: null,
        episodes: [],
      });
    }

    const html = await readBodyWithLimit(response, 4 * 1024 * 1024);
    const extracted = extractFromHtml(html, finalUrl, response.status);

    if (extracted.blocked) {
      return res.json({
        ok: false,
        blocked: true,
        reason: extracted.reason,
        siteTitle: extracted.siteTitle,
        items: [],
        nextPageUrl: null,
        searchTemplate: null,
        episodes: [],
      });
    }

    return res.json({
      ok: true,
      ...extracted,
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      reason: (err as Error)?.message || 'Unable to load this source right now.',
    });
  }
});

// POST /api/search-site — Searches inside a single source using its own search form/URL
app.post('/api/search-site', async (req, res) => {
  try {
    const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    const urlTemplate =
      typeof req.body?.searchTemplate?.urlTemplate === 'string'
        ? req.body.searchTemplate.urlTemplate.trim()
        : '';

    if (!query) {
      return res.status(400).json({ ok: false, supported: true, items: [], reason: 'Enter a search term.' });
    }
    if (!urlTemplate || !urlTemplate.includes('{query}')) {
      return res.json({
        ok: false,
        supported: false,
        items: [],
        reason: 'This source does not provide a search form.',
      });
    }

    const targetUrl = urlTemplate.replace('{query}', encodeURIComponent(query));
    const { response, finalUrl } = await safeFetch(targetUrl, { timeoutMs: 12000 });
    const html = await readBodyWithLimit(response, 4 * 1024 * 1024);
    const extracted = extractFromHtml(html, finalUrl, response.status);

    if (extracted.blocked) {
      return res.json({
        ok: false,
        supported: true,
        blocked: true,
        items: [],
        reason: extracted.reason,
      });
    }

    return res.json({
      ok: true,
      supported: true,
      items: extracted.items,
      nextPageUrl: extracted.nextPageUrl,
    });
  } catch (err) {
    return res.json({
      ok: false,
      supported: true,
      items: [],
      reason: (err as Error)?.message || 'Site search failed. Showing loaded titles instead.',
    });
  }
});

// GET /api/discover?q=... — Safe web discovery for the Add Source in-app browser
app.get('/api/discover', async (req, res) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q || q.length > 120) {
      return res.status(400).json({ ok: false, results: [], reason: 'Enter a site name or topic to search.' });
    }

    const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`;
    const { response } = await safeFetch(searchUrl, { timeoutMs: 10000 });
    const html = await readBodyWithLimit(response, 2 * 1024 * 1024);
    const $ = load(html);

    const results: Array<{ title: string; url: string; snippet: string }> = [];
    $('.result').each((_, el) => {
      if (results.length >= 10) return;
      const node = $(el);
      const linkEl = node.find('.result__a').first();
      const rawHref = linkEl.attr('href') || '';
      let resolved = rawHref;

      // DuckDuckGo wraps links in /l/?uddg=<encoded>
      if (rawHref.includes('uddg=')) {
        try {
          const u = new URL(rawHref, 'https://duckduckgo.com');
          const uddg = u.searchParams.get('uddg');
          if (uddg) resolved = decodeURIComponent(uddg);
        } catch {
          // keep rawHref
        }
      }

      const safeHref = resolveSafeUrl(resolved, 'https://duckduckgo.com');
      const title = cleanText(linkEl.text());
      const snippet = cleanText(node.find('.result__snippet').text());
      if (safeHref && title) {
        results.push({ title, url: safeHref, snippet });
      }
    });

    return res.json({ ok: true, results });
  } catch (err) {
    return res.json({
      ok: false,
      results: [],
      reason: (err as Error)?.message || 'Could not search right now. Try pasting a direct link instead.',
    });
  }
});

// GET /api/browse?url=... — Safe preview metadata for the Add Source in-app browser
app.get('/api/browse', async (req, res) => {
  try {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!rawUrl) {
      return res.status(400).json({ ok: false, reason: 'Missing link.' });
    }

    const { response, finalUrl } = await safeFetch(rawUrl, { timeoutMs: 10000 });
    const html = await readBodyWithLimit(response, 3 * 1024 * 1024);
    const extracted = extractFromHtml(html, finalUrl, response.status);

    if (extracted.blocked) {
      return res.json({
        ok: true,
        preview: {
          title: extracted.siteTitle,
          url: finalUrl,
          photoCount: 0,
          videoCount: 0,
          sampleThumbnails: [],
          blocked: true,
          reason: extracted.reason,
        },
      });
    }

    const photoCount = extracted.items.filter((i) => i.kind === 'photo').length;
    const videoCount = extracted.items.filter((i) => i.kind === 'video').length;
    const sampleThumbnails = extracted.items
      .map((i) => i.thumbnail)
      .filter(Boolean)
      .slice(0, 4);

    return res.json({
      ok: true,
      preview: {
        title: extracted.siteTitle,
        url: finalUrl,
        iconUrl: extracted.siteIcon,
        description: extracted.description,
        photoCount,
        videoCount,
        sampleThumbnails,
      },
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      reason: (err as Error)?.message || 'Could not preview that site.',
    });
  }
});

// GET /api/info?url=... — Detailed metadata (poster, description, video, episodes)
app.get('/api/info', async (req, res) => {
  try {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!rawUrl) {
      return res.status(400).json({ ok: false, reason: 'Missing page link.' });
    }

    const { response, finalUrl } = await safeFetch(rawUrl, { timeoutMs: 10000 });
    const html = await readBodyWithLimit(response, 3 * 1024 * 1024);
    const extracted = extractFromHtml(html, finalUrl, response.status);

    let mergedSeasons = extracted.seasons;
    let mergedEpisodes = extracted.episodes;

    // Fetch additional linked season pages in parallel (bounded to 6 extra seasons)
    if (!extracted.blocked && extracted.seasonLinks?.length) {
      const existingNums = new Set(extracted.seasons.map((s) => s.seasonNumber));
      const pendingLinks = extracted.seasonLinks
        .filter((sl) => !existingNums.has(sl.seasonNumber))
        .slice(0, 6);

      if (pendingLinks.length > 0) {
        const results = await Promise.allSettled(
          pendingLinks.map(async (sl) => {
            const subRes = await safeFetch(sl.url, { timeoutMs: 7000 });
            const subHtml = await readBodyWithLimit(subRes.response, 2 * 1024 * 1024);
            const subExtracted = extractFromHtml(subHtml, subRes.finalUrl, subRes.response.status);
            if (subExtracted.blocked) return null;
            const tagged = subExtracted.episodes.map((ep) => ({
              ...ep,
              season: sl.seasonNumber,
              seasonLabel: sl.label,
            }));
            return {
              seasonNumber: sl.seasonNumber,
              label: sl.label,
              pageUrl: subRes.finalUrl,
              episodes: tagged,
            };
          })
        );

        const extraGroups = results.flatMap((r) =>
          r.status === 'fulfilled' && r.value && r.value.episodes.length > 0 ? [r.value] : []
        );

        if (extraGroups.length > 0) {
          const merged = mergeSeasonGroups([...extracted.seasons, ...extraGroups]);
          mergedSeasons = merged.seasons;
          mergedEpisodes = merged.episodes;
        }
      }
    }

    return res.json({
      ok: !extracted.blocked,
      ...extracted,
      seasons: mergedSeasons,
      episodes: mergedEpisodes,
    });
  } catch (err) {
    return res.status(502).json({
      ok: false,
      reason: (err as Error)?.message || 'Could not load item details.',
    });
  }
});

async function resolveVideoPage(
  rawUrl: string,
  reqOrigin: string | undefined,
  forceRefresh = false
): Promise<{ data: Record<string, unknown>; cacheHit: boolean }> {
  if (!forceRefresh) {
    const cached = getCachedResolve<Record<string, unknown>>(rawUrl);
    if (cached) {
      return { data: cached, cacheHit: true };
    }
  }

  const { response, finalUrl } = await safeFetchWithRetry(rawUrl, { timeoutMs: 18000 }, 1);
  const contentType = (response.headers.get('content-type') || '').toLowerCase();

  const isHtmlResponse = /text\/html|application\/xhtml\+xml/i.test(contentType);
  if (
    !isHtmlResponse &&
    (contentType.startsWith('video/') ||
      contentType.includes('mpegurl') ||
      /\.m3u8(\?|#|$)/i.test(finalUrl) ||
      /\.(mp4|webm|m4v|mov|mkv|ogv)(\?|#|$)/i.test(finalUrl))
  ) {
    const isHls = contentType.includes('mpegurl') || /\.m3u8(\?|#|$)/i.test(finalUrl);
    const data: Record<string, unknown> = {
      ok: true,
      mediaUrl: finalUrl,
      isHls,
      downloadable: true,
      referer: new URL(finalUrl).origin + '/',
    };
    setCachedResolve(rawUrl, data);
    setCachedResolve(finalUrl, data);
    return { data, cacheHit: false };
  }

  const html = await readBodyWithLimit(response, 4 * 1024 * 1024);
  const resolved = resolveVideoFromHtml(html, finalUrl, response.status);

  // Kick off linked season page fetches IN PARALLEL with embed probing (bounded to 4 seasons & 2.8s max)
  // so multi-season pages never stall video playback startup!
  const seasonFetchPromise = (async () => {
    if (resolved.blocked || !resolved.seasonLinks?.length) return [];
    const existingNums = new Set((resolved.seasons ?? []).map((s) => s.seasonNumber));
    const pendingLinks = resolved.seasonLinks
      .filter((sl) => !existingNums.has(sl.seasonNumber))
      .slice(0, 4);
    if (!pendingLinks.length) return [];

    const fetchAll = Promise.allSettled(
      pendingLinks.map(async (sl) => {
        const subRes = await safeFetch(sl.url, { timeoutMs: 4500 });
        const subHtml = await readBodyWithLimit(subRes.response, 2 * 1024 * 1024);
        const subExtracted = extractFromHtml(subHtml, subRes.finalUrl, subRes.response.status);
        if (subExtracted.blocked) return null;
        const tagged = subExtracted.episodes.map((ep) => ({
          ...ep,
          season: sl.seasonNumber,
          seasonNumber: sl.seasonNumber,
          seasonLabel: sl.label,
        }));
        return {
          seasonNumber: sl.seasonNumber,
          label: sl.label,
          pageUrl: subRes.finalUrl,
          episodes: tagged,
        };
      })
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutGuard = new Promise<Awaited<typeof fetchAll>>((resolve) => {
      timer = setTimeout(() => resolve([]), 5000);
    });
    const seasonResults = await Promise.race([
      fetchAll.finally(() => {
        if (timer) clearTimeout(timer);
      }),
      timeoutGuard,
    ]);
    return seasonResults.flatMap((r) =>
      r.status === 'fulfilled' && r.value && r.value.episodes.length > 0 ? [r.value] : []
    );
  })();

  const applySeasonGroups = async () => {
    const extraGroups = await seasonFetchPromise;
    if (extraGroups.length > 0) {
      const merged = mergeSeasonGroups([...(resolved.seasons ?? []), ...extraGroups]);
      resolved.seasons = merged.seasons;
      resolved.episodes = merged.episodes;
      resolved.episodesReason = undefined;
    }
  };

  // Skip slow server-side HTML probes for known iframe-only hosts (YouTube, Vimeo, Dailymotion, OK.ru)
  const isKnownIframeOnlyHost = (urlStr: string) =>
    /youtube(-nocookie)?\.com\/embed\/|player\.vimeo\.com\/video\/|dailymotion\.com\/embed\/|ok\.ru\/videoembed\//i.test(
      urlStr
    );

  // Safe oEmbed JSON discovery fallback when no direct stream or iframe was found in HTML
  if (!resolved.blocked && !resolved.mediaUrl && !resolved.embedUrl) {
    const oembedMatch = html.match(
      /<link[^>]+type=["']application\/json\+oembed["'][^>]+href=["']([^"']+)["']|<link[^>]+href=["']([^"']+)["'][^>]+type=["']application\/json\+oembed["']/i
    );
    const oembedRaw = oembedMatch?.[1] || oembedMatch?.[2];
    if (oembedRaw) {
      try {
        const oembedUrl = new URL(oembedRaw.replace(/&amp;/gi, '&'), finalUrl).toString();
        const oRes = await safeFetch(oembedUrl, { timeoutMs: 6000 });
        if (oRes.response.ok) {
          const oText = await readBodyWithLimit(oRes.response, 256 * 1024);
          const oJson = JSON.parse(oText) as { html?: string; thumbnail_url?: string; title?: string };
          if (typeof oJson.html === 'string') {
            const iframeSrc = oJson.html.match(/<iframe[^>]+src=["']([^"']+)["']/i)?.[1];
            if (iframeSrc) {
              const absIframe = new URL(iframeSrc.replace(/&amp;/gi, '&'), finalUrl).toString();
              const normalizedEmbed = toKnownEmbedUrl(absIframe) ?? absIframe;
              if (isDedicatedEmbedUrl(normalizedEmbed)) {
                resolved.ok = true;
                resolved.embedUrl = normalizedEmbed;
                resolved.candidates = [
                  { embedUrl: normalizedEmbed, downloadable: false, label: 'Embedded player' },
                ];
                if (!resolved.thumbnail && oJson.thumbnail_url) resolved.thumbnail = oJson.thumbnail_url;
                if (!resolved.title && oJson.title) resolved.title = oJson.title;
              }
            }
          }
        }
      } catch {
        // ignore optional oEmbed lookup errors
      }
    }
  }

  // If only embed iframe(s) were found, inspect up to 8 candidates IN PARALLEL (+2 nested hops)
  // to uncover direct MP4/HLS streams whenever openly exposed on any server tab.
  if (resolved.ok && !resolved.mediaUrl && resolved.embedUrl) {
    const embedCandidates = [
      resolved.embedUrl,
      ...(resolved.candidates ?? [])
        .map((c) => c.embedUrl)
        .filter((u): u is string => Boolean(u && u !== resolved.embedUrl)),
    ].slice(0, 8);

    if (embedCandidates.every((u) => isKnownIframeOnlyHost(u))) {
      await applySeasonGroups();
      setCachedResolve(rawUrl, resolved);
      setCachedResolve(finalUrl, resolved);
      return { data: resolved as unknown as Record<string, unknown>, cacheHit: false };
    }

    type ProbeResult = {
      embedUrl: string;
      mediaUrl?: string;
      isHls?: boolean;
      downloadable?: boolean;
      subtitles?: Array<{ label: string; lang: string; src: string }>;
      referer?: string;
      framable: boolean;
      blockedReason?: string;
      fetchError?: string;
    };

    const probeOne = async (embedUrl: string, refUrl: string, depth: number): Promise<ProbeResult> => {
      if (isKnownIframeOnlyHost(embedUrl)) {
        return { embedUrl, framable: true, referer: refUrl };
      }
      try {
        const inner = await safeFetchWithRetry(
          embedUrl,
          {
            timeoutMs: 9000,
            headers: { Referer: refUrl },
          },
          1
        );
        const innerType = (inner.response.headers.get('content-type') || '').toLowerCase();
        const innerOrigin = new URL(inner.finalUrl).origin + '/';
        const innerIsHtml = /text\/html|application\/xhtml\+xml/i.test(innerType);
        if (
          !innerIsHtml &&
          (innerType.startsWith('video/') ||
            innerType.includes('mpegurl') ||
            /\.m3u8(\?|#|$)/i.test(inner.finalUrl) ||
            /\.(mp4|webm|m4v|mov|mkv|ogv)(\?|#|$)/i.test(inner.finalUrl))
        ) {
          const isHls = innerType.includes('mpegurl') || /\.m3u8(\?|#|$)/i.test(inner.finalUrl);
          return {
            embedUrl,
            mediaUrl: inner.finalUrl,
            isHls,
            downloadable: true,
            referer: innerOrigin,
            framable: true,
          };
        }
        let looksLikeStandalonePlayer = false;
        if (innerType.includes('text/html')) {
          const innerHtml = await readBodyWithLimit(inner.response, 2 * 1024 * 1024);
          const innerResolved = resolveVideoFromHtml(innerHtml, inner.finalUrl, inner.response.status);
          if (innerResolved.ok && innerResolved.mediaUrl) {
            return {
              embedUrl,
              mediaUrl: innerResolved.mediaUrl,
              isHls: innerResolved.isHls,
              downloadable: true,
              subtitles: innerResolved.subtitles,
              referer: innerOrigin,
              framable: true,
            };
          }
          // Up to 2 safe nested iframe hops (common on anime/video aggregators)
          if (depth < 3 && innerResolved.ok && innerResolved.embedUrl && innerResolved.embedUrl !== embedUrl) {
            const nested = await probeOne(innerResolved.embedUrl, innerOrigin, depth + 1);
            if (nested.mediaUrl || nested.framable) {
              return nested;
            }
          }
          // Reject plain full website pages (headers/navbars/many links, no video stream) so we NEVER open a website inside the player!
          const linkCount = (innerHtml.match(/<a\b[^>]*href=/gi) || []).length;
          const hasNavChrome = /<nav\b|<header\b/i.test(innerHtml);
          const sameOriginAsPage = innerOrigin === new URL(finalUrl).origin + '/';
          const looksLikeFullWebsite =
            (hasNavChrome && linkCount >= 8) || (sameOriginAsPage && linkCount >= 6);
          if (looksLikeFullWebsite && !isKnownIframeOnlyHost(embedUrl)) {
            return {
              embedUrl,
              framable: false,
              fetchError: 'Skipped a webpage link instead of a direct video player.',
            };
          }
          // Recognize legitimate standalone cross-origin HTML5 player pages even on custom domains
          const hasPlayerMarkers =
            /<video\b|jwplayer|videojs|video\.js|hls\.js|plyr|artplayer|clappr|dplayer|shaka|dashjs|sources\s*:\s*\[/i.test(
              innerHtml
            );
          looksLikeStandalonePlayer =
            !sameOriginAsPage && !hasNavChrome && linkCount < 6 && hasPlayerMarkers;
          // Refuse non-dedicated, non-player HTML pages with no video stream
          if (!isDedicatedEmbedUrl(embedUrl) && !looksLikeStandalonePlayer) {
            return {
              embedUrl,
              framable: false,
              fetchError: 'No playable video stream found at this player link.',
            };
          }
        }
        const frameCheck = isFramingBlocked(inner.response.headers, reqOrigin);
        if (frameCheck.blocked) {
          return { embedUrl, framable: false, blockedReason: frameCheck.reason };
        }
        if (!inner.response.ok && inner.response.status !== 403 && inner.response.status !== 401) {
          return {
            embedUrl,
            framable: false,
            fetchError: formatUpstreamErrorMessage(inner.response.status),
          };
        }
        if (!isDedicatedEmbedUrl(embedUrl) && !(looksLikeStandalonePlayer && inner.response.ok)) {
          return {
            embedUrl,
            framable: false,
            fetchError: 'No playable video player found at this link.',
          };
        }
        return { embedUrl, framable: true, referer: innerOrigin };
      } catch (embedErr) {
        return {
          embedUrl,
          framable: false,
          fetchError: (embedErr as Error)?.message || 'The embedded player could not be reached.',
        };
      }
    };

    const pageRef = new URL(finalUrl).origin + '/';
    const [settled] = await Promise.all([
      Promise.allSettled(embedCandidates.map((u) => probeOne(u, pageRef, 1))),
      applySeasonGroups(),
    ]);
    const probes = settled
      .filter((s): s is PromiseFulfilledResult<ProbeResult> => s.status === 'fulfilled')
      .map((s) => s.value);

    // Prefer direct MP4/WebM first, then HLS, then framable embed across ALL probed candidates
    const directHit = probes.find((p) => p.mediaUrl && !p.isHls);
    const hlsHit = probes.find((p) => p.mediaUrl && p.isHls);
    const streamHit = directHit || hlsHit;
    if (streamHit && streamHit.mediaUrl) {
      const merged: Record<string, unknown> = {
        ...resolved,
        embedUrl: undefined,
        mediaUrl: streamHit.mediaUrl,
        isHls: streamHit.isHls,
        downloadable: streamHit.downloadable,
        subtitles: streamHit.subtitles?.length ? streamHit.subtitles : resolved.subtitles,
        referer: streamHit.referer ?? resolved.referer,
        candidates: [
          {
            mediaUrl: streamHit.mediaUrl,
            isHls: streamHit.isHls,
            downloadable: streamHit.downloadable,
            label: streamHit.isHls ? 'HLS stream' : 'Direct video',
          },
          ...probes
            .filter((p) => p.mediaUrl && p.mediaUrl !== streamHit.mediaUrl)
            .map((p) => ({
              mediaUrl: p.mediaUrl,
              isHls: p.isHls,
              downloadable: p.downloadable,
              label: p.isHls ? 'HLS stream' : 'Direct video',
            })),
          ...probes
            .filter((p) => p.framable && !p.mediaUrl)
            .map((p) => ({
              embedUrl: p.embedUrl,
              downloadable: false,
              label: 'Embedded player',
            })),
        ],
      };
      setCachedResolve(rawUrl, merged);
      setCachedResolve(finalUrl, merged);
      return { data: merged, cacheHit: false };
    }

    const framableEmbeds = probes.filter((p) => p.framable);
    if (framableEmbeds.length > 0) {
      const merged: Record<string, unknown> = {
        ...resolved,
        embedUrl: framableEmbeds[0].embedUrl,
        candidates: framableEmbeds.map((p, idx) => ({
          embedUrl: p.embedUrl,
          downloadable: false,
          label: idx === 0 ? 'Embedded player' : `Server ${idx + 1}`,
        })),
      };
      setCachedResolve(rawUrl, merged);
      setCachedResolve(finalUrl, merged);
      return { data: merged, cacheHit: false };
    }

    const blockReason = probes.find((p) => p.blockedReason)?.blockedReason;
    if (blockReason) {
      return {
        data: {
          ok: false,
          blocked: true,
          reason: blockReason,
          thumbnail: resolved.thumbnail,
          title: resolved.title,
          description: resolved.description,
          year: resolved.year,
          episodes: resolved.episodes,
          seasons: resolved.seasons,
          relatedItems: resolved.relatedItems,
          episodesReason: resolved.episodesReason,
        },
        cacheHit: false,
      };
    }

    // When server-side probe hit a timeout/network/bot-guard error (no X-Frame-Options/CSP block),
    // keep ONLY verified dedicated embed player URLs — NEVER dump a regular website into the video iframe.
    const unblockedEmbeds = probes.filter((p) => !p.blockedReason && isDedicatedEmbedUrl(p.embedUrl));
    if (unblockedEmbeds.length > 0) {
      const merged: Record<string, unknown> = {
        ...resolved,
        embedUrl: unblockedEmbeds[0].embedUrl,
        candidates: unblockedEmbeds.map((p, idx) => ({
          embedUrl: p.embedUrl,
          downloadable: false,
          label: idx === 0 ? 'Embedded player' : `Server ${idx + 1}`,
        })),
      };
      setCachedResolve(rawUrl, merged);
      setCachedResolve(finalUrl, merged);
      return { data: merged, cacheHit: false };
    }
    // No direct stream and no genuine dedicated video player found — return a clear error instead of opening a website!
    return {
      data: {
        ok: false,
        title: resolved.title,
        thumbnail: resolved.thumbnail,
        description: resolved.description,
        year: resolved.year,
        episodes: resolved.episodes,
        seasons: resolved.seasons,
        relatedItems: resolved.relatedItems,
        episodesReason: resolved.episodesReason,
        reason: 'Could not extract a direct video player from this page — only a website link was found.',
      },
      cacheHit: false,
    };
  }

  await applySeasonGroups();
  if (resolved.ok) {
    setCachedResolve(rawUrl, resolved);
    setCachedResolve(finalUrl, resolved);
  }
  return { data: resolved as unknown as Record<string, unknown>, cacheHit: false };
}

// POST /api/resolve-video — Resolves an individual video watch page to direct MP4/HLS stream or embed iframe
app.post('/api/resolve-video', async (req, res) => {
  try {
    const rawUrl = typeof req.body?.pageUrl === 'string' ? req.body.pageUrl.trim() : '';
    const forceRefresh = Boolean(req.body?.forceRefresh);
    if (!rawUrl) {
      return res.status(400).json({ ok: false, reason: 'Missing video page link.' });
    }
    const reqOrigin =
      getOriginSafe(typeof req.headers.origin === 'string' ? req.headers.origin : undefined) ??
      getOriginSafe(typeof req.headers.referer === 'string' ? req.headers.referer : undefined);

    const { data, cacheHit } = await resolveVideoPage(rawUrl, reqOrigin, forceRefresh);
    res.setHeader('X-Vega-Cache', cacheHit ? 'HIT' : 'MISS');
    return res.json(data);
  } catch (err) {
    return res.status(502).json({
      ok: false,
      reason: (err as Error)?.message || 'Unable to resolve this video right now.',
    });
  }
});

app.get('/api/cache-stats', (_, res) => {
  res.json({ ok: true, ...getMediaCacheStats() });
});

app.post('/api/cache-clear', (_, res) => {
  clearMediaCaches();
  res.json({ ok: true, ...getMediaCacheStats() });
});

// GET /api/browser-view?url=... — Strictly sandboxed Videos-Only Browser view (no site menus/headers/search bars, no allow-same-origin)
app.get('/api/browser-view', async (req, res) => {
  try {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!rawUrl) {
      return res.status(400).send('Missing web address.');
    }

    const { response, finalUrl } = await safeFetch(rawUrl, { timeoutMs: 12000 });
    const html = await readBodyWithLimit(response, 4 * 1024 * 1024);
    const extracted = extractFromHtml(html, finalUrl, response.status);
    const browserHtml = renderVideosOnlyBrowserHtml(extracted, finalUrl, html);

    // Strictly isolate the third-party view in an opaque sandbox origin (NO allow-same-origin)
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader(
      'Content-Security-Policy',
      "sandbox allow-scripts allow-forms allow-presentation; default-src * 'unsafe-inline' 'unsafe-eval' data: blob:;"
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    return res.send(browserHtml);
  } catch (err) {
    return res
      .status(502)
      .setHeader('Content-Type', 'text/html; charset=utf-8')
      .send(
        `<!doctype html><html><body style="margin:0;padding:32px;background:#0a0a0c;color:#f5f5f7;font-family:system-ui,sans-serif;text-align:center;"><h3>Could not open this page</h3><p style="color:#9b9ca6;font-size:14px;">${escapeHtml((err as Error)?.message || 'The website could not be reached.')}</p></body></html>`
      );
  }
});

// GET /api/proxy?url=... — Safe streaming proxy for images, direct videos, HLS playlists, subtitles, and downloads (supports Range & Referer)
app.get('/api/proxy', async (req, res) => {
  try {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    const isDownload = req.query.download === '1';
    const isSegmentHint = req.query.seg === '1';
    const requestedName = typeof req.query.filename === 'string' ? req.query.filename : '';
    const safeReferer = sanitizeReferer(typeof req.query.ref === 'string' ? req.query.ref : undefined);

    await assertSafePublicUrl(rawUrl);

    const isLikelyPlaylistUrl = !isDownload && /\.m3u8(\?|#|$)/i.test(rawUrl);
    const safeRange = isLikelyPlaylistUrl ? null : parseRangeHeader(req.headers.range);

    // Serve warmed HLS playlists & initial video prefix ranges instantaneously from RAM cache
    if (!isDownload) {
      const warm = getCachedMediaChunk(rawUrl, safeReferer);
      if (warm) {
        if (warm.isHlsPlaylist) {
          res.status(200);
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('X-Vega-Cache', 'HIT');
          res.setHeader('Cache-Control', 'private, max-age=60');
          return res.send(warm.bytes);
        }
        const sliced = sliceCachedChunkForRange(warm, safeRange);
        if (sliced) {
          res.status(sliced.status);
          res.setHeader('Content-Type', warm.contentType);
          res.setHeader('Content-Length', String(sliced.slice.byteLength));
          res.setHeader('Accept-Ranges', 'bytes');
          if (sliced.contentRange) {
            res.setHeader('Content-Range', sliced.contentRange);
          }
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('X-Vega-Cache', 'HIT');
          res.setHeader('Cache-Control', 'private, max-age=3600');
          return res.end(sliced.slice);
        }
      }
    }

    const baseHeaders: Record<string, string> = { Accept: '*/*' };
    if (safeRange) {
      baseHeaders.Range = safeRange;
    }

    // Try with Referer+Origin first; some CDNs reject Origin (or third-party Referer) with 403/400.
    const headerAttempts: Array<Record<string, string>> = [];
    if (safeReferer) {
      const refOrigin = getOriginSafe(safeReferer);
      if (refOrigin) {
        headerAttempts.push({ ...baseHeaders, Referer: safeReferer, Origin: refOrigin });
      }
      headerAttempts.push({ ...baseHeaders, Referer: safeReferer });
    }
    headerAttempts.push({ ...baseHeaders });

    let response!: Response;
    let finalUrl = rawUrl;
    for (let i = 0; i < headerAttempts.length; i += 1) {
      const attempt = await safeFetchWithRetry(
        rawUrl,
        {
          timeoutMs: 25000,
          headers: headerAttempts[i],
        },
        1
      );
      response = attempt.response;
      finalUrl = attempt.finalUrl;

      const shouldRetryWithoutHeaders =
        i < headerAttempts.length - 1 &&
        (response.status === 400 || response.status === 403 || response.status === 401);
      if (!shouldRetryWithoutHeaders) {
        break;
      }
      await response.body?.cancel().catch(() => {});
    }

    if (!response.ok && response.status !== 206) {
      return res.status(response.status).send(formatUpstreamErrorMessage(response.status));
    }

    const rawContentType = response.headers.get('content-type');
    let contentType = inferMediaContentType(rawContentType, finalUrl);
    const maybeSniff =
      isSegmentHint ||
      contentType === 'text/plain' ||
      contentType === 'text/javascript' ||
      contentType === 'application/javascript' ||
      contentType === 'application/octet-stream' ||
      contentType === 'binary/octet-stream' ||
      !rawContentType;

    if (!maybeSniff && !isAllowedProxyContentType(contentType, finalUrl, isSegmentHint)) {
      return res.status(415).send('Unsupported media type.');
    }

    const isHlsPlaylist = isHlsUrlOrType(contentType, finalUrl);

    if (isHlsPlaylist) {
      const playlistText = await readBodyWithLimit(response, 2 * 1024 * 1024);
      if (isDownload) {
        await streamHlsDownload(
          res,
          finalUrl,
          safeReferer ?? `${new URL(finalUrl).origin}/`,
          requestedName || 'vega_video.ts',
          playlistText
        );
        return;
      }
      const rewritten = rewriteHlsPlaylist(
        playlistText,
        finalUrl,
        safeReferer ?? `${new URL(finalUrl).origin}/`
      );
      const buf = Buffer.from(rewritten, 'utf-8');
      setCachedMediaChunk({
        url: finalUrl,
        referer: safeReferer,
        contentType: 'application/vnd.apple.mpegurl',
        bytes: buf,
        totalLength: buf.byteLength,
        isComplete: true,
        isHlsPlaylist: true,
      });
      res.status(200);
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=60');
      return res.send(buf);
    }

    // Peek first chunk if content type is ambiguous or segment-hinted:
    // catch extensionless #EXTM3U playlists, sniff disguised MP4/TS/WebM headers, and block HTML pages.
    const reader = response.body ? response.body.getReader() : null;
    let firstChunk: Uint8Array | null = null;
    if (maybeSniff && reader) {
      const first = await reader.read();
      if (!first.done && first.value) {
        firstChunk = first.value;
        const headText = Buffer.from(firstChunk.subarray(0, 64))
          .toString('utf-8')
          .replace(/^\uFEFF/, '')
          .trimStart();
        if (headText.startsWith('#EXTM3U')) {
          const chunks: Buffer[] = [Buffer.from(firstChunk)];
          let total = firstChunk.byteLength;
          while (total < 2 * 1024 * 1024) {
            const nxt = await reader.read();
            if (nxt.done) break;
            if (nxt.value) {
              chunks.push(Buffer.from(nxt.value));
              total += nxt.value.byteLength;
            }
          }
          const playlistText = Buffer.concat(chunks, total).toString('utf-8');
          if (isDownload) {
            await streamHlsDownload(
              res,
              finalUrl,
              safeReferer ?? `${new URL(finalUrl).origin}/`,
              requestedName || 'vega_video.ts',
              playlistText
            );
            return;
          }
          const rewritten = rewriteHlsPlaylist(
            playlistText,
            finalUrl,
            safeReferer ?? `${new URL(finalUrl).origin}/`
          );
          const buf = Buffer.from(rewritten, 'utf-8');
          setCachedMediaChunk({
            url: finalUrl,
            referer: safeReferer,
            contentType: 'application/vnd.apple.mpegurl',
            bytes: buf,
            totalLength: buf.byteLength,
            isComplete: true,
            isHlsPlaylist: true,
          });
          res.status(200);
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Cache-Control', 'private, max-age=60');
          return res.send(buf);
        }
        if (isHtmlHeadBytes(firstChunk)) {
          await reader.cancel().catch(() => {});
          return res.status(415).send('Unsupported media type.');
        }
        const sniffedMime = detectBinaryMediaMime(firstChunk);
        if (sniffedMime) {
          contentType = sniffedMime;
        }
      }
      if (!isAllowedProxyContentType(contentType, finalUrl, isSegmentHint)) {
        await reader.cancel().catch(() => {});
        return res.status(415).send('Unsupported media type.');
      }
    }

    res.status(response.status);
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const contentLength = response.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    const acceptRanges = response.headers.get('accept-ranges');
    if (acceptRanges) {
      res.setHeader('Accept-Ranges', acceptRanges);
    } else if (response.status === 206 || contentType.startsWith('video/') || contentType.startsWith('audio/')) {
      res.setHeader('Accept-Ranges', 'bytes');
    }
    const contentRange = response.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);

    if (isDownload) {
      const safeName = sanitizeFilename(requestedName || 'vega_media');
      res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
    } else {
      res.setHeader('Cache-Control', 'private, max-age=3600');
    }

    if (!reader) {
      if (firstChunk) res.write(Buffer.from(firstChunk));
      return res.end();
    }

    // Cancel upstream only when the response socket closes before finishing (not req 'close', which fires immediately on GET)
    res.on('close', () => {
      if (!res.writableEnded) {
        reader?.cancel().catch(() => {});
      }
    });

    if (firstChunk) {
      if (!res.write(Buffer.from(firstChunk))) {
        await new Promise<void>((resolve) => {
          const onDone = () => {
            res.off('drain', onDone);
            res.off('close', onDone);
            resolve();
          };
          res.once('drain', onDone);
          res.once('close', onDone);
        });
      }
    }

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.writableEnded || res.destroyed) break;
      if (!res.write(Buffer.from(value))) {
        await new Promise<void>((resolve) => {
          const onDone = () => {
            res.off('drain', onDone);
            res.off('close', onDone);
            resolve();
          };
          res.once('drain', onDone);
          res.once('close', onDone);
        });
      }
    }
    if (!res.writableEnded) {
      res.end();
    }
  } catch (err) {
    if (!res.headersSent) {
      res.status(502).send((err as Error)?.message || 'Media proxy error.');
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

// Mount Vite middleware in dev, static dist in production
async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';
  const port = Number(process.env.PORT) || 3000;

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, cors: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
      app.get('*', (_, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Vega server running on http://localhost:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start Vega server:', err);
  process.exit(1);
});
