/**
 * @file src/services/vofi/youtubeSourceDiscoveryEngine.ts
 * @description YouTubeSourceDiscoveryEngine for GDF VOFI (YouTube Visual Market Intelligence).
 *
 * SECURITY & ARCHITECTURE INVARIANTS:
 * - Accepts ONLY strictly validated YouTube video IDs, YouTube channel IDs, YouTube @handles,
 *   official YouTube URLs (youtube.com / youtu.be / youtube-nocookie.com), or local recording markers.
 * - Zero SSRF: outbound fetches ONLY hit hardcoded official Google/YouTube origins:
 *   1. https://www.googleapis.com/youtube/v3/* (when process.env.YOUTUBE_DATA_API_KEY is configured)
 *   2. https://www.youtube.com/oembed
 *   3. https://www.youtube.com/feeds/videos.xml
 * - Anti-auto-trust: NEVER trusts a video because its title contains "Bookmap", "Gold", "Order Flow",
 *   "Sierra Chart", "ATAS", etc. Always flags titleKeywordMatchOnly and requires explicit manual approval.
 */

import type {
  VofiChannelVideoCandidate,
  VofiLiveBroadcastStatus,
  VofiMetadataProvenance,
  VofiSourceKind,
  VofiSourceMetadata,
} from '../../contracts/vofiContracts.js';

export const YOUTUBE_VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;
export const YOUTUBE_CHANNEL_ID_REGEX = /^UC[a-zA-Z0-9_-]{22}$/;
export const YOUTUBE_HANDLE_REGEX = /^@[a-zA-Z0-9._-]{3,30}$/;

const ALLOWED_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
]);

const UNTRUSTED_MARKETING_KEYWORDS = [
  'bookmap',
  'sierra chart',
  'sierrachart',
  'atas',
  'order flow',
  'orderflow',
  'gold',
  'xau',
  'xauusd',
  'gc futures',
  'footprint',
  'heatmap',
  'liquidity',
  'dom',
  'live trading',
];

export interface ParsedYouTubeInput {
  valid: boolean;
  error?: string;
  sourceKind: VofiSourceKind;
  youtubeVideoId: string | null;
  channelId: string | null;
  handle: string | null;
  canonicalSourceUrl: string;
  embedUrl: string | null;
}

export interface YouTubeSearchCandidate {
  youtubeVideoId: string;
  title: string;
  channelTitle: string | null;
  channelId: string | null;
  sourceUrl: string;
  embedUrl: string;
  thumbnailUrl: string | null;
  publishedAtIso: string | null;
  liveBroadcastStatus: VofiLiveBroadcastStatus;
  provenance: VofiMetadataProvenance;
  titleKeywordMatchOnly: boolean;
  trustWarningEn: string;
}

export interface YouTubeDiscoverySearchResponse {
  supported: boolean;
  apiConfigured: boolean;
  query: string;
  liveOnly: boolean;
  provenance: VofiMetadataProvenance | 'UNAVAILABLE';
  limitationReason: string | null;
  results: YouTubeSearchCandidate[];
  fetchedAtIso: string;
}

export function buildOfficialYouTubeEmbedUrl(videoId: string): string {
  if (!YOUTUBE_VIDEO_ID_REGEX.test(videoId)) {
    throw new Error('Invalid YouTube video ID for embed URL');
  }
  return `https://www.youtube-nocookie.com/embed/${videoId}?enablejsapi=1&rel=0&modestbranding=1`;
}

export function detectTitleKeywordTrap(title: string): {
  titleKeywordMatchOnly: boolean;
  matchedKeywords: string[];
  trustWarningEn: string;
} {
  const lower = String(title || '').toLowerCase();
  const matchedKeywords = UNTRUSTED_MARKETING_KEYWORDS.filter((kw) => lower.includes(kw));
  if (matchedKeywords.length > 0) {
    return {
      titleKeywordMatchOnly: true,
      matchedKeywords,
      trustWarningEn:
        `Title contains market/platform keywords (${matchedKeywords.slice(0, 4).join(', ')}). ` +
        'Keywords do NOT verify authenticity, live feed delay, instrument identity, or visual integrity. Manual operator approval is mandatory.',
    };
  }
  return {
    titleKeywordMatchOnly: false,
    matchedKeywords: [],
    trustWarningEn:
      'Unverified YouTube source. Confirm channel identity, instrument, and permitted visual capture before approving.',
  };
}

/**
 * Strictly parses a user-supplied YouTube video URL, channel URL, video ID, channel ID, or @handle.
 * Rejects non-YouTube domains to prevent SSRF and enforce the YouTube-only video source architecture.
 */
export function parseYouTubeSourceInput(rawInput: string): ParsedYouTubeInput {
  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed || trimmed.length > 500) {
    return {
      valid: false,
      error: 'Input must be a non-empty YouTube URL, 11-character video ID, UC channel ID, or @handle (max 500 chars).',
      sourceKind: 'YOUTUBE_LIVESTREAM',
      youtubeVideoId: null,
      channelId: null,
      handle: null,
      canonicalSourceUrl: '',
      embedUrl: null,
    };
  }

  // Case 1: Bare 11-char YouTube Video ID
  if (YOUTUBE_VIDEO_ID_REGEX.test(trimmed)) {
    return {
      valid: true,
      sourceKind: 'YOUTUBE_LIVESTREAM',
      youtubeVideoId: trimmed,
      channelId: null,
      handle: null,
      canonicalSourceUrl: `https://www.youtube.com/watch?v=${trimmed}`,
      embedUrl: buildOfficialYouTubeEmbedUrl(trimmed),
    };
  }

  // Case 2: Bare YouTube Channel ID (UC...)
  if (YOUTUBE_CHANNEL_ID_REGEX.test(trimmed)) {
    return {
      valid: true,
      sourceKind: 'YOUTUBE_CHANNEL',
      youtubeVideoId: null,
      channelId: trimmed,
      handle: null,
      canonicalSourceUrl: `https://www.youtube.com/channel/${trimmed}`,
      embedUrl: null,
    };
  }

  // Case 3: Bare @handle
  if (YOUTUBE_HANDLE_REGEX.test(trimmed)) {
    return {
      valid: true,
      sourceKind: 'YOUTUBE_CHANNEL',
      youtubeVideoId: null,
      channelId: null,
      handle: trimmed,
      canonicalSourceUrl: `https://www.youtube.com/${trimmed}`,
      embedUrl: null,
    };
  }

  // Case 4: Full URL (must be http/https and official YouTube host)
  let parsedUrl: URL;
  try {
    const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    parsedUrl = new URL(withProtocol);
  } catch {
    return {
      valid: false,
      error: 'Malformed URL or unrecognized YouTube identifier.',
      sourceKind: 'YOUTUBE_LIVESTREAM',
      youtubeVideoId: null,
      channelId: null,
      handle: null,
      canonicalSourceUrl: '',
      embedUrl: null,
    };
  }

  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    return {
      valid: false,
      error: 'Only https:// YouTube URLs are permitted.',
      sourceKind: 'YOUTUBE_LIVESTREAM',
      youtubeVideoId: null,
      channelId: null,
      handle: null,
      canonicalSourceUrl: '',
      embedUrl: null,
    };
  }

  const host = parsedUrl.hostname.toLowerCase();
  if (!ALLOWED_YOUTUBE_HOSTS.has(host)) {
    return {
      valid: false,
      error: `Non-YouTube domain "${host}" rejected. VOFI accepts ONLY official YouTube URLs/IDs or user-uploaded recordings.`,
      sourceKind: 'YOUTUBE_LIVESTREAM',
      youtubeVideoId: null,
      channelId: null,
      handle: null,
      canonicalSourceUrl: '',
      embedUrl: null,
    };
  }

  const pathSegments = parsedUrl.pathname.split('/').filter(Boolean);

  // youtu.be/<videoId>
  if (host === 'youtu.be' && pathSegments[0] && YOUTUBE_VIDEO_ID_REGEX.test(pathSegments[0])) {
    const vid = pathSegments[0];
    return {
      valid: true,
      sourceKind: 'YOUTUBE_LIVESTREAM',
      youtubeVideoId: vid,
      channelId: null,
      handle: null,
      canonicalSourceUrl: `https://www.youtube.com/watch?v=${vid}`,
      embedUrl: buildOfficialYouTubeEmbedUrl(vid),
    };
  }

  // youtube.com/watch?v=<videoId>
  const vParam = parsedUrl.searchParams.get('v');
  if (vParam && YOUTUBE_VIDEO_ID_REGEX.test(vParam)) {
    return {
      valid: true,
      sourceKind: 'YOUTUBE_LIVESTREAM',
      youtubeVideoId: vParam,
      channelId: null,
      handle: null,
      canonicalSourceUrl: `https://www.youtube.com/watch?v=${vParam}`,
      embedUrl: buildOfficialYouTubeEmbedUrl(vParam),
    };
  }

  // youtube.com/live/<videoId>, /embed/<videoId>, /shorts/<videoId>
  if (
    pathSegments.length >= 2 &&
    ['live', 'embed', 'shorts'].includes(pathSegments[0].toLowerCase()) &&
    YOUTUBE_VIDEO_ID_REGEX.test(pathSegments[1])
  ) {
    const vid = pathSegments[1];
    return {
      valid: true,
      sourceKind: pathSegments[0].toLowerCase() === 'live' ? 'YOUTUBE_LIVESTREAM' : 'YOUTUBE_RECORDING',
      youtubeVideoId: vid,
      channelId: null,
      handle: null,
      canonicalSourceUrl: `https://www.youtube.com/watch?v=${vid}`,
      embedUrl: buildOfficialYouTubeEmbedUrl(vid),
    };
  }

  // youtube.com/channel/<UC...>
  if (
    pathSegments.length >= 2 &&
    pathSegments[0].toLowerCase() === 'channel' &&
    YOUTUBE_CHANNEL_ID_REGEX.test(pathSegments[1])
  ) {
    const cid = pathSegments[1];
    return {
      valid: true,
      sourceKind: 'YOUTUBE_CHANNEL',
      youtubeVideoId: null,
      channelId: cid,
      handle: null,
      canonicalSourceUrl: `https://www.youtube.com/channel/${cid}`,
      embedUrl: null,
    };
  }

  // youtube.com/@handle
  if (pathSegments.length >= 1 && YOUTUBE_HANDLE_REGEX.test(pathSegments[0])) {
    const handle = pathSegments[0];
    return {
      valid: true,
      sourceKind: 'YOUTUBE_CHANNEL',
      youtubeVideoId: null,
      channelId: null,
      handle,
      canonicalSourceUrl: `https://www.youtube.com/${handle}`,
      embedUrl: null,
    };
  }

  return {
    valid: false,
    error: 'Could not extract a valid YouTube video ID, channel ID, or @handle from the provided YouTube URL.',
    sourceKind: 'YOUTUBE_LIVESTREAM',
    youtubeVideoId: null,
    channelId: null,
    handle: null,
    canonicalSourceUrl: '',
    embedUrl: null,
  };
}

/**
 * Parses ISO 8601 YouTube duration (e.g. "PT1H23M45S") into seconds.
 */
function parseIso8601DurationSec(iso: string | undefined): number | null {
  if (!iso || typeof iso !== 'string') return null;
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  if (!match) return null;
  const hours = Number(match[1] ?? 0);
  const minutes = Number(match[2] ?? 0);
  const seconds = Number(match[3] ?? 0);
  const total = hours * 3600 + minutes * 60 + seconds;
  return Number.isFinite(total) ? total : null;
}

async function fetchWithTimeout(url: string, timeoutMs = 6000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        Accept: 'application/json, application/atom+xml, application/xml, text/xml',
        'User-Agent': 'GDF-VOFI-YouTube-Observatory/1.0',
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

export class YouTubeSourceDiscoveryEngine {
  private getApiKey(): string | null {
    const key = process.env.YOUTUBE_DATA_API_KEY?.trim();
    return key && key.length >= 10 ? key : null;
  }

  public isYouTubeDataApiConfigured(): boolean {
    return this.getApiKey() !== null;
  }

  /**
   * Fetches official YouTube metadata with strict provenance tracking:
   * 1. YouTube Data API v3 (if YOUTUBE_DATA_API_KEY is configured on server)
   * 2. Official YouTube oEmbed endpoint for videos (no API key required)
   * 3. Official YouTube Atom feed for UC channel IDs (no API key required)
   * 4. Honest fallback (`USER_REGISTERED_UNVERIFIED`) with explicit unavailableFields list.
   */
  public async fetchMetadataForParsedSource(
    parsed: ParsedYouTubeInput,
    options?: { skipNetwork?: boolean; userSuppliedTitle?: string | null },
  ): Promise<{ metadata: VofiSourceMetadata; inferredSourceKind: VofiSourceKind }> {
    const nowIso = new Date().toISOString();
    const apiKey = this.getApiKey();

    if (options?.skipNetwork) {
      const fallbackTitle = options.userSuppliedTitle?.trim() ||
        (parsed.youtubeVideoId ? `YouTube Video ${parsed.youtubeVideoId}` : parsed.channelId || parsed.handle || 'YouTube Source');
      const kw = detectTitleKeywordTrap(fallbackTitle);
      return {
        inferredSourceKind: parsed.sourceKind,
        metadata: {
          title: fallbackTitle,
          channelTitle: null,
          channelId: parsed.channelId,
          channelUrl: parsed.channelId ? `https://www.youtube.com/channel/${parsed.channelId}` : null,
          thumbnailUrl: parsed.youtubeVideoId ? `https://i.ytimg.com/vi/${parsed.youtubeVideoId}/hqdefault.jpg` : null,
          publishedAtIso: null,
          liveBroadcastStatus: 'UNKNOWN',
          actualStartTimeIso: null,
          scheduledStartTimeIso: null,
          concurrentViewers: null,
          liveChatId: null,
          liveChatAvailable: false,
          durationSec: null,
          provenance: 'USER_REGISTERED_UNVERIFIED',
          metadataFetchedAtIso: nowIso,
          unavailableFields: ['liveBroadcastStatus', 'concurrentViewers', 'liveChatId', 'durationSec', 'publishedAtIso'],
          titleKeywordMatchOnly: kw.titleKeywordMatchOnly,
          trustWarningEn: kw.trustWarningEn,
        },
      };
    }

    // Path A: Video metadata via YouTube Data API v3
    if (parsed.youtubeVideoId && apiKey) {
      try {
        const apiUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
        apiUrl.searchParams.set('part', 'snippet,liveStreamingDetails,contentDetails');
        apiUrl.searchParams.set('id', parsed.youtubeVideoId);
        apiUrl.searchParams.set('key', apiKey);
        const resp = await fetchWithTimeout(apiUrl.toString());
        if (resp.ok) {
          const payload = (await resp.json()) as {
            items?: Array<{
              snippet?: {
                title?: string;
                channelTitle?: string;
                channelId?: string;
                publishedAt?: string;
                liveBroadcastContent?: string;
                thumbnails?: { high?: { url?: string }; default?: { url?: string } };
              };
              liveStreamingDetails?: {
                actualStartTime?: string;
                actualEndTime?: string;
                scheduledStartTime?: string;
                concurrentViewers?: string;
                activeLiveChatId?: string;
              };
              contentDetails?: {
                duration?: string;
              };
            }>;
          };
          const item = payload.items?.[0];
          if (!item?.snippet) {
            const fallbackTitle = options?.userSuppliedTitle?.trim() || `Unavailable YouTube Video (${parsed.youtubeVideoId})`;
            const kw = detectTitleKeywordTrap(fallbackTitle);
            return {
              inferredSourceKind: parsed.sourceKind,
              metadata: {
                title: fallbackTitle,
                channelTitle: null,
                channelId: parsed.channelId,
                channelUrl: null,
                thumbnailUrl: null,
                publishedAtIso: null,
                liveBroadcastStatus: 'OFFLINE_OR_UNAVAILABLE',
                actualStartTimeIso: null,
                scheduledStartTimeIso: null,
                concurrentViewers: null,
                liveChatId: null,
                liveChatAvailable: false,
                durationSec: null,
                provenance: 'YOUTUBE_DATA_API_V3',
                metadataFetchedAtIso: nowIso,
                unavailableFields: ['videoNotFoundOrPrivate (YouTube Data API v3 returned 0 items)'],
                titleKeywordMatchOnly: kw.titleKeywordMatchOnly,
                trustWarningEn: 'YouTube Data API reported this video as unavailable, private, or offline.',
              },
            };
          }
          if (item?.snippet) {
            const liveRaw = item.snippet.liveBroadcastContent;
            const liveDetails = item.liveStreamingDetails;
            let liveBroadcastStatus: VofiLiveBroadcastStatus = 'UNKNOWN';
            let inferredSourceKind: VofiSourceKind = parsed.sourceKind;

            if (liveRaw === 'live') {
              liveBroadcastStatus = 'LIVE';
              inferredSourceKind = 'YOUTUBE_LIVESTREAM';
            } else if (liveRaw === 'upcoming') {
              liveBroadcastStatus = 'UPCOMING';
              inferredSourceKind = 'YOUTUBE_LIVESTREAM';
            } else if (liveRaw === 'none') {
              liveBroadcastStatus = 'COMPLETED_RECORDING';
              inferredSourceKind = 'YOUTUBE_RECORDING';
            }

            const title = item.snippet.title || `YouTube Video ${parsed.youtubeVideoId}`;
            const kw = detectTitleKeywordTrap(title);
            const concurrentViewers = liveDetails?.concurrentViewers
              ? Number(liveDetails.concurrentViewers)
              : null;
            const durationSec = parseIso8601DurationSec(item.contentDetails?.duration);
            const unavailableFields: string[] = [];
            if (concurrentViewers === null) unavailableFields.push('concurrentViewers');
            if (!liveDetails?.activeLiveChatId) unavailableFields.push('liveChatId');
            if (durationSec === null) unavailableFields.push('durationSec');

            return {
              inferredSourceKind,
              metadata: {
                title,
                channelTitle: item.snippet.channelTitle ?? null,
                channelId: item.snippet.channelId ?? null,
                channelUrl: item.snippet.channelId
                  ? `https://www.youtube.com/channel/${item.snippet.channelId}`
                  : null,
                thumbnailUrl:
                  item.snippet.thumbnails?.high?.url ??
                  item.snippet.thumbnails?.default?.url ??
                  `https://i.ytimg.com/vi/${parsed.youtubeVideoId}/hqdefault.jpg`,
                publishedAtIso: item.snippet.publishedAt ?? null,
                liveBroadcastStatus,
                actualStartTimeIso: liveDetails?.actualStartTime ?? null,
                scheduledStartTimeIso: liveDetails?.scheduledStartTime ?? null,
                concurrentViewers: Number.isFinite(concurrentViewers ?? NaN) ? concurrentViewers : null,
                liveChatId: liveDetails?.activeLiveChatId ?? null,
                liveChatAvailable: Boolean(liveDetails?.activeLiveChatId),
                durationSec,
                provenance: 'YOUTUBE_DATA_API_V3',
                metadataFetchedAtIso: nowIso,
                unavailableFields,
                titleKeywordMatchOnly: kw.titleKeywordMatchOnly,
                trustWarningEn: kw.trustWarningEn,
              },
            };
          }
        }
      } catch {
        // Fall through honestly to official YouTube oEmbed
      }
    }

    // Path B: Video metadata via official public YouTube oEmbed (no API key needed)
    if (parsed.youtubeVideoId) {
      try {
        const oembedUrl = new URL('https://www.youtube.com/oembed');
        oembedUrl.searchParams.set('url', `https://www.youtube.com/watch?v=${parsed.youtubeVideoId}`);
        oembedUrl.searchParams.set('format', 'json');
        const resp = await fetchWithTimeout(oembedUrl.toString());
        if (resp.status === 404 || resp.status === 401 || resp.status === 403) {
          const fallbackTitle =
            options?.userSuppliedTitle?.trim() || `Unavailable YouTube Video (${parsed.youtubeVideoId})`;
          const kw = detectTitleKeywordTrap(fallbackTitle);
          return {
            inferredSourceKind: parsed.sourceKind,
            metadata: {
              title: fallbackTitle,
              channelTitle: null,
              channelId: parsed.channelId,
              channelUrl: null,
              thumbnailUrl: null,
              publishedAtIso: null,
              liveBroadcastStatus: 'OFFLINE_OR_UNAVAILABLE',
              actualStartTimeIso: null,
              scheduledStartTimeIso: null,
              concurrentViewers: null,
              liveChatId: null,
              liveChatAvailable: false,
              durationSec: null,
              provenance: 'YOUTUBE_OEMBED_PUBLIC',
              metadataFetchedAtIso: nowIso,
              unavailableFields: [
                `YouTube oEmbed returned HTTP ${resp.status} (video private, deleted, embedding disabled, or offline)`,
              ],
              titleKeywordMatchOnly: kw.titleKeywordMatchOnly,
              trustWarningEn:
                `YouTube oEmbed returned HTTP ${resp.status}. Video may be private, deleted, offline, or have embedding disabled by the uploader.`,
            },
          };
        }
        if (resp.ok) {
          const data = (await resp.json()) as {
            title?: string;
            author_name?: string;
            author_url?: string;
            thumbnail_url?: string;
          };
          const title = data.title?.trim() || options?.userSuppliedTitle?.trim() || `YouTube Video ${parsed.youtubeVideoId}`;
          const kw = detectTitleKeywordTrap(title);
          return {
            inferredSourceKind: parsed.sourceKind,
            metadata: {
              title,
              channelTitle: data.author_name ?? null,
              channelId: parsed.channelId,
              channelUrl: data.author_url ?? null,
              thumbnailUrl:
                data.thumbnail_url ?? `https://i.ytimg.com/vi/${parsed.youtubeVideoId}/hqdefault.jpg`,
              publishedAtIso: null,
              liveBroadcastStatus: 'UNKNOWN',
              actualStartTimeIso: null,
              scheduledStartTimeIso: null,
              concurrentViewers: null,
              liveChatId: null,
              liveChatAvailable: false,
              durationSec: null,
              provenance: 'YOUTUBE_OEMBED_PUBLIC',
              metadataFetchedAtIso: nowIso,
              unavailableFields: [
                'liveBroadcastStatus (oEmbed confirms public embeddable video; exact LIVE vs RECORDING requires YOUTUBE_DATA_API_KEY)',
                'concurrentViewers (requires YOUTUBE_DATA_API_KEY)',
                'liveChatId (requires YOUTUBE_DATA_API_KEY)',
                'publishedAtIso (requires YOUTUBE_DATA_API_KEY)',
                'durationSec (requires YOUTUBE_DATA_API_KEY)',
              ],
              titleKeywordMatchOnly: kw.titleKeywordMatchOnly,
              trustWarningEn: kw.trustWarningEn,
            },
          };
        }
      } catch {
        // Fall through honestly to unverified registration
      }
    }

    // Path C: Channel metadata via YouTube Data API v3 or official Atom feed
    if (parsed.sourceKind === 'YOUTUBE_CHANNEL') {
      if (apiKey && (parsed.channelId || parsed.handle)) {
        try {
          const apiUrl = new URL('https://www.googleapis.com/youtube/v3/channels');
          apiUrl.searchParams.set('part', 'snippet');
          if (parsed.channelId) {
            apiUrl.searchParams.set('id', parsed.channelId);
          } else if (parsed.handle) {
            apiUrl.searchParams.set('forHandle', parsed.handle);
          }
          apiUrl.searchParams.set('key', apiKey);
          const resp = await fetchWithTimeout(apiUrl.toString());
          if (resp.ok) {
            const payload = (await resp.json()) as {
              items?: Array<{
                id?: string;
                snippet?: {
                  title?: string;
                  publishedAt?: string;
                  thumbnails?: { high?: { url?: string }; default?: { url?: string } };
                };
              }>;
            };
            const item = payload.items?.[0];
            if (item?.snippet) {
              const title = item.snippet.title || parsed.handle || parsed.channelId || 'YouTube Channel';
              const kw = detectTitleKeywordTrap(title);
              return {
                inferredSourceKind: 'YOUTUBE_CHANNEL',
                metadata: {
                  title,
                  channelTitle: item.snippet.title ?? null,
                  channelId: item.id ?? parsed.channelId,
                  channelUrl: item.id ? `https://www.youtube.com/channel/${item.id}` : parsed.canonicalSourceUrl,
                  thumbnailUrl: item.snippet.thumbnails?.high?.url ?? item.snippet.thumbnails?.default?.url ?? null,
                  publishedAtIso: item.snippet.publishedAt ?? null,
                  liveBroadcastStatus: 'UNKNOWN',
                  actualStartTimeIso: null,
                  scheduledStartTimeIso: null,
                  concurrentViewers: null,
                  liveChatId: null,
                  liveChatAvailable: false,
                  durationSec: null,
                  provenance: 'YOUTUBE_DATA_API_V3',
                  metadataFetchedAtIso: nowIso,
                  unavailableFields: ['videoPlayback (channel container — select a specific broadcast video ID)'],
                  titleKeywordMatchOnly: kw.titleKeywordMatchOnly,
                  trustWarningEn: kw.trustWarningEn,
                },
              };
            }
          }
        } catch {
          // Fall through to Atom feed
        }
      }

      if (parsed.channelId) {
        try {
          const feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(parsed.channelId)}`;
          const resp = await fetchWithTimeout(feedUrl);
          if (resp.ok) {
            const xml = await resp.text();
            const titleMatch = /<title>([^<]+)<\/title>/i.exec(xml);
            const channelTitle = titleMatch?.[1]?.trim() || parsed.channelId;
            const kw = detectTitleKeywordTrap(channelTitle);

            // Extract up to 10 recent real videos from the channel's official public Atom feed
            const recentChannelVideos: VofiChannelVideoCandidate[] = [];
            const entryRegex = /<entry>([\s\S]*?)<\/entry>/gi;
            let em: RegExpExecArray | null;
            while ((em = entryRegex.exec(xml)) !== null && recentChannelVideos.length < 10) {
              const block = em[1];
              const vidMatch = /<yt:videoId>([a-zA-Z0-9_-]{11})<\/yt:videoId>/i.exec(block);
              const tMatch = /<title>([^<]+)<\/title>/i.exec(block);
              const pubMatch = /<published>([^<]+)<\/published>/i.exec(block);
              if (vidMatch?.[1]) {
                const vid = vidMatch[1];
                recentChannelVideos.push({
                  youtubeVideoId: vid,
                  title: (tMatch?.[1] || `Video ${vid}`)
                    .replace(/&amp;/g, '&')
                    .replace(/&lt;/g, '<')
                    .replace(/&gt;/g, '>')
                    .replace(/&quot;/g, '"')
                    .replace(/&#39;/g, "'"),
                  publishedAtIso: pubMatch?.[1] ?? null,
                  sourceUrl: `https://www.youtube.com/watch?v=${vid}`,
                  thumbnailUrl: `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
                });
              }
            }

            return {
              inferredSourceKind: 'YOUTUBE_CHANNEL',
              metadata: {
                title: channelTitle,
                channelTitle,
                channelId: parsed.channelId,
                channelUrl: `https://www.youtube.com/channel/${parsed.channelId}`,
                thumbnailUrl: recentChannelVideos[0]?.thumbnailUrl ?? null,
                publishedAtIso: recentChannelVideos[0]?.publishedAtIso ?? null,
                liveBroadcastStatus: 'UNKNOWN',
                actualStartTimeIso: null,
                scheduledStartTimeIso: null,
                concurrentViewers: null,
                liveChatId: null,
                liveChatAvailable: false,
                durationSec: null,
                provenance: 'YOUTUBE_ATOM_FEED',
                metadataFetchedAtIso: nowIso,
                unavailableFields: ['liveBroadcastStatus (requires YOUTUBE_DATA_API_KEY)', 'concurrentViewers'],
                titleKeywordMatchOnly: kw.titleKeywordMatchOnly,
                trustWarningEn: kw.trustWarningEn,
                recentChannelVideos,
              },
            };
          }
        } catch {
          // Fall through honestly
        }
      }
    }

    // Honest fallback when metadata APIs are unreachable or unconfigured
    const fallbackTitle =
      options?.userSuppliedTitle?.trim() ||
      (parsed.youtubeVideoId
        ? `YouTube Video (${parsed.youtubeVideoId})`
        : parsed.handle || parsed.channelId || 'YouTube Source');
    const kw = detectTitleKeywordTrap(fallbackTitle);
    return {
      inferredSourceKind: parsed.sourceKind,
      metadata: {
        title: fallbackTitle,
        channelTitle: null,
        channelId: parsed.channelId,
        channelUrl: parsed.channelId ? `https://www.youtube.com/channel/${parsed.channelId}` : null,
        thumbnailUrl: parsed.youtubeVideoId
          ? `https://i.ytimg.com/vi/${parsed.youtubeVideoId}/hqdefault.jpg`
          : null,
        publishedAtIso: null,
        liveBroadcastStatus: 'UNKNOWN',
        actualStartTimeIso: null,
        scheduledStartTimeIso: null,
        concurrentViewers: null,
        liveChatId: null,
        liveChatAvailable: false,
        durationSec: null,
        provenance: 'USER_REGISTERED_UNVERIFIED',
        metadataFetchedAtIso: nowIso,
        unavailableFields: [
          'channelTitle (metadata fetch unavailable)',
          'liveBroadcastStatus (requires YOUTUBE_DATA_API_KEY)',
          'concurrentViewers (requires YOUTUBE_DATA_API_KEY)',
          'liveChatId (requires YOUTUBE_DATA_API_KEY)',
        ],
        titleKeywordMatchOnly: kw.titleKeywordMatchOnly,
        trustWarningEn: kw.trustWarningEn,
      },
    };
  }

  /**
   * Searches public YouTube livestreams or recordings via official YouTube Data API v3.
   * When YOUTUBE_DATA_API_KEY is not configured, honestly reports unavailable search
   * rather than scraping undocumented pages or returning fabricated search results.
   */
  public async searchPublicYouTubeStreams(
    query: string,
    options?: { liveOnly?: boolean; maxResults?: number },
  ): Promise<YouTubeDiscoverySearchResponse> {
    const cleanQuery = String(query ?? '').trim().slice(0, 120);
    const liveOnly = options?.liveOnly !== false;
    const maxResults = Math.min(Math.max(Number(options?.maxResults ?? 8), 1), 15);
    const fetchedAtIso = new Date().toISOString();
    const apiKey = this.getApiKey();

    if (!cleanQuery) {
      return {
        supported: true,
        apiConfigured: Boolean(apiKey),
        query: '',
        liveOnly,
        provenance: 'UNAVAILABLE',
        limitationReason: 'Enter a search query (e.g., "Gold GC Bookmap", "XAUUSD order flow", "COMEX Gold Sierra Chart").',
        results: [],
        fetchedAtIso,
      };
    }

    if (!apiKey) {
      return {
        supported: false,
        apiConfigured: false,
        query: cleanQuery,
        liveOnly,
        provenance: 'UNAVAILABLE',
        limitationReason:
          'YOUTUBE_DATA_API_KEY is not configured on the GDF server. Public livestream search requires the official YouTube Data API v3 (VOFI never scrapes undocumented YouTube search pages). You can still register any YouTube video URL, channel URL, or ID directly via official oEmbed/Atom metadata.',
        results: [],
        fetchedAtIso,
      };
    }

    try {
      const apiUrl = new URL('https://www.googleapis.com/youtube/v3/search');
      apiUrl.searchParams.set('part', 'snippet');
      apiUrl.searchParams.set('type', 'video');
      apiUrl.searchParams.set('q', cleanQuery);
      apiUrl.searchParams.set('maxResults', String(maxResults));
      if (liveOnly) {
        apiUrl.searchParams.set('eventType', 'live');
      }
      apiUrl.searchParams.set('key', apiKey);

      const resp = await fetchWithTimeout(apiUrl.toString());
      if (!resp.ok) {
        return {
          supported: false,
          apiConfigured: true,
          query: cleanQuery,
          liveOnly,
          provenance: 'UNAVAILABLE',
          limitationReason: `YouTube Data API v3 returned HTTP ${resp.status}. Verify API quota and YouTube Data API v3 enablement.`,
          results: [],
          fetchedAtIso,
        };
      }

      const payload = (await resp.json()) as {
        items?: Array<{
          id?: { videoId?: string };
          snippet?: {
            title?: string;
            channelTitle?: string;
            channelId?: string;
            publishedAt?: string;
            liveBroadcastContent?: string;
            thumbnails?: { high?: { url?: string }; default?: { url?: string } };
          };
        }>;
      };

      const results: YouTubeSearchCandidate[] = [];
      for (const item of payload.items ?? []) {
        const vid = item.id?.videoId;
        if (!vid || !YOUTUBE_VIDEO_ID_REGEX.test(vid)) continue;
        const title = item.snippet?.title || `YouTube Video ${vid}`;
        const kw = detectTitleKeywordTrap(title);
        const rawLive = item.snippet?.liveBroadcastContent;
        const liveBroadcastStatus: VofiLiveBroadcastStatus =
          rawLive === 'live'
            ? 'LIVE'
            : rawLive === 'upcoming'
              ? 'UPCOMING'
              : rawLive === 'none'
                ? 'COMPLETED_RECORDING'
                : 'UNKNOWN';

        results.push({
          youtubeVideoId: vid,
          title,
          channelTitle: item.snippet?.channelTitle ?? null,
          channelId: item.snippet?.channelId ?? null,
          sourceUrl: `https://www.youtube.com/watch?v=${vid}`,
          embedUrl: buildOfficialYouTubeEmbedUrl(vid),
          thumbnailUrl:
            item.snippet?.thumbnails?.high?.url ??
            item.snippet?.thumbnails?.default?.url ??
            `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
          publishedAtIso: item.snippet?.publishedAt ?? null,
          liveBroadcastStatus,
          provenance: 'YOUTUBE_DATA_API_V3',
          titleKeywordMatchOnly: kw.titleKeywordMatchOnly,
          trustWarningEn: kw.trustWarningEn,
        });
      }

      return {
        supported: true,
        apiConfigured: true,
        query: cleanQuery,
        liveOnly,
        provenance: 'YOUTUBE_DATA_API_V3',
        limitationReason: null,
        results,
        fetchedAtIso,
      };
    } catch (err) {
      return {
        supported: false,
        apiConfigured: true,
        query: cleanQuery,
        liveOnly,
        provenance: 'UNAVAILABLE',
        limitationReason: `YouTube Data API v3 request failed: ${err instanceof Error ? err.message : 'network error'}`,
        results: [],
        fetchedAtIso,
      };
    }
  }
}

export const youtubeSourceDiscoveryEngine = new YouTubeSourceDiscoveryEngine();
