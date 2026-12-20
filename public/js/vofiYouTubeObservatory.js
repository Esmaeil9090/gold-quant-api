/**
 * @file public/js/vofiYouTubeObservatory.js
 * @description Native GDF UI Subsystem — GDF → Visual Market Intelligence → YouTube Bookmap Observatory (VOFI).
 *
 * SECURITY & ARCHITECTURE INVARIANTS:
 * - Strict HTML escaping on all untrusted metadata/error strings.
 * - Strict 11-character YouTube video ID regex validation before constructing official
 *   `https://www.youtube-nocookie.com/embed/<videoId>` URLs.
 * - Uses `window.buildApiUrl` (with same-origin fallback) and `window.ensureGdfOperatorSessionHeaders()`
 *   for all authenticated operator mutations (POST/PATCH/DELETE).
 * - Explicit 5-stage operational status ladder:
 *   1) PLAYER_EMBEDDED -> 2) VIDEO_PLAYING -> 3) VISUAL_ACQUISITION_ACTIVE ->
 *   4) FRAME_PROCESSING_SUCCESSFUL -> 5) OBSERVATIONS_VALIDATED.
 * - Strictly separates embedded YouTube playback from authorized visual frame acquisition:
 *   Desktop `getDisplayMedia()` Screen/Tab Capture + Mobile/Desktop Authorized Image/Screenshot
 *   Frame Upload & Clipboard Paste + Local/Screen-Recording Video Frame Sampling.
 * - Zero synthetic market observations; zero external Bookmap/Sierra/ATAS network connectors.
 */
(function initGdfVofiYouTubeObservatory() {
  'use strict';

  const YT_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
  const TABS = [
    { id: 'observatory', label: '1. Live Screen & Observatory' },
    { id: 'sources', label: '2. Source Manager' },
    { id: 'intelligence', label: '3. Pending Review & Visual Intel' },
    { id: 'history', label: '4. Observation History & Recordings' },
    { id: 'diagnostics', label: '5. Diagnostics & Evidence' },
    { id: 'research', label: '6. GDF Ingestion Gateway & Research' },
  ];

  const state = {
    activeTab: 'observatory',
    snapshot: null,
    searchResult: null,
    activeObservatorySourceId: '',
    intelligenceSourceId: '',
    // Legacy snapshot-based CV capture stream
    captureStream: null,
    captureTimer: null,
    captureIntervalMs: 3000,
    captureRoi: { x: 0, y: 0, w: 100, h: 100 },
    captureCalibTop: '',
    captureCalibBottom: '',
    captureEnableVisionOcr: true,
    captureDelaySec: 4,
    captureBusy: false,
    // Panel 14 Native Desktop Live Screen Capture + Gemini Live WebSocket state
    liveCaptureState: 'IDLE', // IDLE | REQUESTING_PERMISSION | ACTIVE | PAUSED | STOPPED | ERROR
    liveCaptureStream: null,
    liveCaptureVideoEl: null,
    liveCaptureCanvasEl: null,
    liveCaptureTimer: null,
    liveWs: null,
    liveSourceId: '',
    liveSurfacePreference: 'any', // any | browser | window | monitor
    liveSurfaceType: null, // browser | window | monitor | unknown
    liveSurfaceLabel: '',
    liveResolution: '',
    liveIntervalMs: 2000, // 1000ms - 15000ms
    liveGeminiState: 'DISCONNECTED', // DISCONNECTED | CONNECTING | CONNECTED | RECONNECTING | ERROR
    liveGeminiModel: 'gemini-4-live',
    liveFramesSent: 0,
    liveFramesAcked: 0,
    liveFramesDropped: 0,
    liveObsAccepted: 0,
    liveObsQuarantined: 0,
    liveLastFrameAtIso: null,
    liveLastEvidenceId: null,
    liveLastObservation: null,
    liveRateLimitNotice: '',
    liveErrorMsg: '',
    overlayShowRegions: true,
    overlayShowBands: true,
    overlayShowBubbles: true,
    eventFilterKind: 'ALL',
    activeHistoricalSessionId: null,
    activeHistoricalDetail: null,
    historicalReplayIdx: 0,
    historicalSamplingBusy: false,
    statusMessage: '',
    statusIsError: false,
    lastTransportNonJsonError: false,
  };

  function escHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeEmbedUrl(videoId) {
    if (!YT_ID_RE.test(String(videoId || ''))) return null;
    if (window.gdfYouTubeEmbedHelper && typeof window.gdfYouTubeEmbedHelper.buildEmbedUrl === 'function') {
      return window.gdfYouTubeEmbedHelper.buildEmbedUrl(videoId);
    }
    const originParam =
      window.location.origin && /^https?:\/\//i.test(window.location.origin)
        ? `&origin=${encodeURIComponent(window.location.origin)}`
        : '';
    return `https://www.youtube.com/embed/${videoId}?enablejsapi=1&rel=0&modestbranding=1&playsinline=1${originParam}`;
  }

  function fmtNum(v, digits = 2) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return 'null';
    return Number(v).toFixed(digits);
  }

  function fmtTimeShort(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
  }

  function displaySourceName(src) {
    if (!src) return 'Unnamed Source';
    return src.customName || src.metadata?.title || src.youtubeVideoId || src.sourceId;
  }

  function resolveVofiUrl(relPath) {
    if (typeof window.buildApiUrl === 'function') {
      try {
        return window.buildApiUrl(relPath);
      } catch {
        return relPath;
      }
    }
    return relPath;
  }

  function buildVofiWsUrl(wsPath, ticket) {
    if (typeof window.gdfBuildVofiWsUrl === 'function') {
      return window.gdfBuildVofiWsUrl(wsPath, ticket);
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}${wsPath}?ticket=${encodeURIComponent(ticket)}`;
  }

  function detectRuntimeCaptureCapabilities() {
    const isElectron = Boolean(window.gdfDesktop && window.gdfDesktop.isElectronDesktop);
    const ua = navigator.userAgent || '';
    const isMobile = !isElectron && /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
    const isSecure = Boolean(isElectron || window.isSecureContext);
    const browserName = isElectron
      ? `GDF Desktop v${window.gdfDesktop.appVersion || '1.0.0'} (Electron)`
      : /Edg\//i.test(ua)
        ? 'Microsoft Edge'
        : /Firefox\//i.test(ua)
          ? 'Mozilla Firefox'
          : /Chrome\//i.test(ua) && !/Edg\//i.test(ua)
            ? 'Google Chrome'
            : /Safari\//i.test(ua) && !/Chrome\//i.test(ua)
              ? 'Safari'
              : 'Desktop Browser';
    const inIframe = (() => {
      if (isElectron) return false;
      try {
        return window.self !== window.top;
      } catch {
        return true;
      }
    })();
    const hasGetDisplayMedia = Boolean(
      isElectron ||
        (navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function'),
    );
    const desktopLiveCaptureLikelySupported = hasGetDisplayMedia && !isMobile && isSecure;
    return {
      isElectron,
      browserName,
      isSecureContext: isSecure,
      isMobile,
      inIframe,
      hasGetDisplayMedia,
      desktopLiveCaptureLikelySupported,
      guidanceEn: isElectron
        ? `${browserName} — Native Windows Desktop Screen & Application Window Capture is active. You can capture any monitor, GDF window, or an independently opened YouTube / Bookmap browser window directly into Gemini Live.`
        : isMobile
          ? 'Mobile browser detected (Android/iOS): mobile browsers do not support native navigator.mediaDevices.getDisplayMedia() live tab/screen capture. Open this HTTPS URL on Desktop Google Chrome, Microsoft Edge, Desktop Firefox, or the GDF Windows Desktop App — or use Authorized Screenshot / Frame Upload below.'
          : !isSecure
            ? 'Insecure HTTP context detected: browser getDisplayMedia() requires HTTPS (or localhost). Open GDF via its production HTTPS URL.'
            : !hasGetDisplayMedia
              ? `${browserName} does not expose navigator.mediaDevices.getDisplayMedia(). Use Desktop Google Chrome, Microsoft Edge, Desktop Firefox, or the GDF Windows Desktop App.`
              : inIframe
                ? `${browserName} supports getDisplayMedia(), but embedded preview iframes can restrict display-capture permissions. Click "Open Standalone Desktop Tab ↗" to launch GDF in a top-level HTTPS tab for unrestricted live screen capture.`
                : `${browserName} (Desktop HTTPS, Top-Level Tab) — Live Browser Tab, Window & Full-Screen Capture (getDisplayMedia) and Gemini Live streaming are fully supported.`,
    };
  }

  function validateYouTubeInputClient(rawInput) {
    const v = String(rawInput || '').trim();
    if (!v) return { valid: false, error: 'Enter a YouTube livestream URL, 11-character video ID, or YouTube channel URL.' };
    if (YT_ID_RE.test(v)) return { valid: true };
    if (/^@[a-zA-Z0-9._-]{3,40}$/.test(v) || /^UC[a-zA-Z0-9_-]{22}$/.test(v)) return { valid: true };
    try {
      const parsed = new URL(v.startsWith('http') ? v : `https://${v}`);
      const host = parsed.hostname.toLowerCase();
      const allowed =
        host === 'youtube.com' ||
        host === 'www.youtube.com' ||
        host === 'm.youtube.com' ||
        host === 'youtu.be' ||
        host === 'www.youtube-nocookie.com';
      if (!allowed) {
        return { valid: false, error: `Only official YouTube URLs are supported (received host "${host}").` };
      }
      return { valid: true };
    } catch {
      return { valid: false, error: 'Invalid YouTube URL format. Paste a full https://youtube.com/... or https://youtu.be/... URL.' };
    }
  }

  function setStatus(msg, isError = false, isNonJson = false, requiresReauth = false) {
    state.statusMessage = msg;
    state.statusIsError = Boolean(isError);
    state.lastTransportNonJsonError = Boolean(isNonJson);
    const banner = document.getElementById('vofiStatusBanner');
    if (!banner) return;
    if (!msg) {
      banner.style.display = 'none';
      banner.innerHTML = '';
      return;
    }
    banner.style.display = 'block';
    banner.style.borderColor = isError ? 'rgba(255,61,90,0.55)' : 'rgba(56,189,248,0.45)';
    banner.style.color = isError ? '#ff9aa8' : '#7dd3fc';
    banner.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <span>${escHtml(msg)}</span>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${
            requiresReauth
              ? '<button type="button" id="vofiBtnReauthSession" style="background:rgba(16,185,129,0.22);border:1px solid rgba(16,185,129,0.6);color:#6ee7b7;border-radius:4px;padding:3px 9px;font-size:10px;font-weight:700;cursor:pointer;">Re-authenticate Operator Session</button>'
              : ''
          }
          ${
            isNonJson
              ? '<button type="button" id="vofiBtnResetPwaCache" style="background:rgba(245,158,11,0.2);border:1px solid rgba(245,158,11,0.55);color:#fde68a;border-radius:4px;padding:3px 8px;font-size:10px;cursor:pointer;">Clear PWA Cache &amp; Reload</button>'
              : ''
          }
        </div>
      </div>
    `;
    const reauthBtn = document.getElementById('vofiBtnReauthSession');
    if (reauthBtn) {
      reauthBtn.addEventListener('click', async () => {
        reauthBtn.disabled = true;
        reauthBtn.textContent = 'Re-authenticating...';
        try {
          if (typeof window.reauthenticateGdfOperatorSession !== 'function') {
            throw new Error('Operator session reauthentication helper is unavailable. Reload the page.');
          }
          await window.reauthenticateGdfOperatorSession();
          setStatus('Operator session re-authenticated. You may now retry your action.', false, false, false);
        } catch (err) {
          setStatus(`Re-authentication failed: ${err.message}`, true, false, true);
        }
      });
    }
    const resetBtn = document.getElementById('vofiBtnResetPwaCache');
    if (resetBtn) {
      resetBtn.addEventListener('click', async () => {
        try {
          if ('caches' in window) {
            const keys = await caches.keys();
            await Promise.all(keys.map((k) => caches.delete(k)));
          }
          if ('serviceWorker' in navigator) {
            const regs = await navigator.serviceWorker.getRegistrations();
            await Promise.all(regs.map((r) => r.unregister()));
          }
        } catch {}
        window.location.reload();
      });
    }
  }

  async function apiJson(relPath, options) {
    const method = String(options?.method || 'GET').toUpperCase();
    const isMutation = method !== 'GET' && method !== 'HEAD';

    let authHeaders = {};
    if (isMutation) {
      if (typeof window.ensureGdfOperatorSessionHeaders !== 'function') {
        const err = new Error(
          'Authentication required: operator session initializer is unavailable. Reload the page to authenticate.',
        );
        err.requiresReauth = true;
        throw err;
      }
      authHeaders = (await window.ensureGdfOperatorSessionHeaders({ requireAuth: true })) || {};
    }

    const buildHeaders = () => ({
      Accept: 'application/json',
      'Cache-Control': 'no-store',
      ...(isMutation ? { 'Content-Type': 'application/json' } : {}),
      ...authHeaders,
      ...(options?.headers || {}),
    });

    const primaryUrl = resolveVofiUrl(relPath);
    const tryFetch = async (targetUrl) => {
      const isCrossOrigin =
        /^https?:\/\//i.test(targetUrl) && !targetUrl.startsWith(window.location.origin);
      const resp = await fetch(targetUrl, {
        ...options,
        method,
        cache: 'no-store',
        credentials: isCrossOrigin ? 'include' : 'same-origin',
        headers: buildHeaders(),
      });
      const contentType = String(resp.headers.get('content-type') || '');
      const text = await resp.text();
      let parsed = null;
      let parseOk = false;
      try {
        parsed = JSON.parse(text);
        parseOk = true;
      } catch {
        parseOk = false;
      }
      return { resp, contentType, text, parsed, parseOk, targetUrl };
    };

    let attempt = await tryFetch(primaryUrl);

    // If primary resolved URL (e.g. stale custom API_BASE) returned HTML instead of JSON, retry same-origin relative path once
    if (!attempt.parseOk && primaryUrl !== relPath) {
      const fallback = await tryFetch(relPath);
      if (fallback.parseOk) {
        attempt = fallback;
      }
    }

    if (!attempt.parseOk) {
      const isHtml = /^\s*<(?:!doctype|html)/i.test(attempt.text);
      const hint = isHtml
        ? `Received HTML instead of JSON from ${attempt.targetUrl} (Content-Type: ${attempt.contentType || 'unknown'}). Your PWA shell or backend deployment may be serving an outdated route or auth-proxy page.`
        : `Non-JSON response from ${attempt.targetUrl} (Content-Type: ${attempt.contentType || 'unknown'}).`;
      const err = new Error(`HTTP ${attempt.resp.status}: ${hint}`);
      err.isNonJsonTransport = true;
      throw err;
    }

    if (!attempt.resp.ok || attempt.parsed?.status === 'ERROR') {
      const isAuthFailure =
        attempt.resp.status === 401 ||
        attempt.parsed?.status === 'UNAUTHORIZED_OPERATOR_TOKEN' ||
        attempt.parsed?.status === 'FORBIDDEN_CSRF_TOKEN_INVALID' ||
        Boolean(attempt.parsed?.requiresReauth);
      if (isAuthFailure && typeof window.clearGdfOperatorSession === 'function') {
        window.clearGdfOperatorSession();
      }
      const err = new Error(attempt.parsed?.error || attempt.parsed?.reason || `HTTP ${attempt.resp.status}`);
      err.httpStatus = attempt.resp.status;
      err.requiresReauth = isAuthFailure;
      throw err;
    }
    return attempt.parsed;
  }

  // =========================================================================
  // Official YouTubePlayerManager (Embedded IFrame API + Fallback Controls)
  // =========================================================================
  const YouTubePlayerManager = {
    apiPromise: null,
    players: new Map(), // sourceId -> YT.Player
    mountedIds: new Set(),

    ensureApiLoaded() {
      if (typeof window.__gdfEnsureYouTubeIframeApi === 'function') {
        return window.__gdfEnsureYouTubeIframeApi();
      }
      if (window.YT && typeof window.YT.Player === 'function') {
        return Promise.resolve(window.YT);
      }
      if (this.apiPromise) return this.apiPromise;
      this.apiPromise = new Promise((resolve) => {
        const prev = window.onYouTubeIframeAPIReady;
        window.onYouTubeIframeAPIReady = () => {
          if (typeof prev === 'function') prev();
          resolve(window.YT);
        };
        if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
          const tag = document.createElement('script');
          tag.src = 'https://www.youtube.com/iframe_api';
          tag.async = true;
          tag.onerror = () => resolve(null);
          document.head.appendChild(tag);
        }
        setTimeout(() => resolve(window.YT || null), 5000);
      });
      return this.apiPromise;
    },

    async syncPlayerStatusToServer(sourceId, playerStatus, playbackPositionSec, lastPlayerError) {
      try {
        const res = await apiJson(`/api/vofi/sources/${encodeURIComponent(sourceId)}/player-state`, {
          method: 'POST',
          body: JSON.stringify({
            playerStatus,
            playbackPositionSec: Number.isFinite(playbackPositionSec) ? playbackPositionSec : null,
            lastPlayerError: lastPlayerError || null,
          }),
        });
        if (res?.source && state.snapshot?.sources) {
          const idx = state.snapshot.sources.findIndex((s) => s.sourceId === sourceId);
          if (idx >= 0) {
            state.snapshot.sources[idx] = res.source;
            updateOperationalLadderDom(res.source);
          }
        }
      } catch {
        // Non-fatal telemetry sync
      }
    },

    async mountPlayers(sources) {
      const YT = await this.ensureApiLoaded();
      const embedHost = window.gdfYouTubeEmbedHelper?.getHost?.() || 'https://www.youtube.com';
      for (const src of sources) {
        if (!src.youtubeVideoId || !YT_ID_RE.test(src.youtubeVideoId)) continue;
        const containerId = `vofi-yt-player-${src.sourceId}`;
        const el = document.getElementById(containerId);
        if (!el) continue;

        if (YT && typeof YT.Player === 'function') {
          if (this.players.has(src.sourceId)) {
            try {
              this.players.get(src.sourceId).destroy();
            } catch {}
            this.players.delete(src.sourceId);
          }
          try {
            const player = new YT.Player(containerId, {
              width: '100%',
              height: '100%',
              videoId: src.youtubeVideoId,
              host: embedHost,
              playerVars: {
                enablejsapi: 1,
                rel: 0,
                modestbranding: 1,
                playsinline: 1,
                origin: window.location.origin,
                widget_referrer: window.location.href,
              },
              events: {
                onReady: (ev) => {
                  try {
                    const iframe = ev.target?.getIframe?.();
                    if (iframe) {
                      iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
                      iframe.setAttribute(
                        'allow',
                        'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share',
                      );
                    }
                  } catch {}
                  this.syncPlayerStatusToServer(src.sourceId, 'READY', 0, null);
                },
                onStateChange: (ev) => {
                  const map = {
                    '-1': 'READY',
                    0: 'ENDED',
                    1: 'PLAYING',
                    2: 'PAUSED',
                    3: 'BUFFERING',
                    5: 'READY',
                  };
                  const st = map[String(ev.data)] || 'READY';
                  let pos = null;
                  try {
                    pos = Number(player.getCurrentTime());
                  } catch {}
                  this.syncPlayerStatusToServer(src.sourceId, st, pos, null);
                },
                onError: (ev) => {
                  const errMsg =
                    window.gdfYouTubeEmbedHelper?.describeErrorCode?.(ev?.data) ||
                    `YouTube IFrame error code ${ev?.data ?? 'unknown'}`;
                  this.syncPlayerStatusToServer(src.sourceId, 'ERROR', null, errMsg);
                  setStatus(
                    `${errMsg} You can click "Open on YouTube ↗" and capture that external browser window with Panel 14.`,
                    true,
                  );
                },
              },
            });
            this.players.set(src.sourceId, player);
            continue;
          } catch {
            // Fallback to direct official iframe embed below
          }
        }

        const embedUrl = safeEmbedUrl(src.youtubeVideoId);
        if (embedUrl) {
          el.innerHTML = `<iframe src="${escHtml(embedUrl)}" title="${escHtml(displaySourceName(src))}" style="width:100%;height:100%;border:0;" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
          this.syncPlayerStatusToServer(src.sourceId, 'READY', 0, null);
        }
      }
    },

    invoke(sourceId, method, arg) {
      const p = this.players.get(sourceId);
      if (!p || typeof p[method] !== 'function') return;
      try {
        if (arg !== undefined) p[method](arg);
        else p[method]();
      } catch {}
    },
  };

  // =========================================================================
  // Deterministic Canvas CV Pixel Feature Extractor (48x64 High-Res Grid)
  // =========================================================================
  function extractPixelFeaturesFromCanvas(canvas, options) {
    const srcW = canvas.width;
    const srcH = canvas.height;
    const gridCols = 64;
    const gridRows = 48;

    const tmp = document.createElement('canvas');
    tmp.width = gridCols;
    tmp.height = gridRows;
    const ctx = tmp.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, srcW, srcH, 0, 0, gridCols, gridRows);
    const img = ctx.getImageData(0, 0, gridCols, gridRows).data;

    const rowLuminance = [];
    const rowHeatmapIntensity = [];
    const rowHorizontalContinuity = [];
    const detectedBubbles = [];

    let darkPixels = 0;
    const totalPixels = gridCols * gridRows;
    let rightAxisContrast = 0;
    let rightAxisSamples = 0;
    let bottomStripContrast = 0;
    let bottomStripSamples = 0;
    const colActivity = new Array(gridCols).fill(0);

    for (let y = 0; y < gridRows; y++) {
      let lumSum = 0;
      let heatSum = 0;
      let heatHotCols = 0;
      let runLen = 0;
      let maxRun = 0;

      for (let x = 0; x < gridCols; x++) {
        const idx = (y * gridCols + x) * 4;
        const r = img[idx] / 255;
        const g = img[idx + 1] / 255;
        const b = img[idx + 2] / 255;
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const sat = maxC > 0 ? (maxC - minC) / maxC : 0;

        lumSum += lum;
        if (lum < 0.22) darkPixels += 1;

        // Bookmap heatmap signature: warm yellow/orange/red/white-hot OR bright cyan-blue resting bands
        const isWarmBand = r > 0.52 && (g > 0.28 || sat > 0.42) && lum > 0.26;
        const isBrightCyanBand = b > 0.58 && g > 0.48 && r < 0.45 && lum > 0.34;
        const isWhiteHotBand = lum > 0.78 && sat < 0.35;
        const pixelHeat = isWarmBand
          ? Math.min(1, r * 0.58 + g * 0.27 + sat * 0.3)
          : isBrightCyanBand
            ? Math.min(0.88, b * 0.55 + g * 0.35)
            : isWhiteHotBand
              ? 0.92
              : 0;

        if (x < Math.floor(gridCols * 0.82)) {
          heatSum += pixelHeat;
          if (pixelHeat > 0.35) {
            heatHotCols += 1;
            runLen += 1;
            if (runLen > maxRun) maxRun = runLen;
          } else {
            runLen = 0;
          }
        } else {
          rightAxisSamples += 1;
          if (lum > 0.32 || sat > 0.35) rightAxisContrast += 1;
        }

        if (y >= Math.floor(gridRows * 0.84)) {
          bottomStripSamples += 1;
          if (lum > 0.28 || sat > 0.35) bottomStripContrast += 1;
        }

        if (lum > 0.28 && sat > 0.28) {
          colActivity[x] += 1;
        }

        // Executed volume bubble signature: compact vivid green (BUY) or red/magenta (SELL) dot inside chart area
        if (x >= 4 && x < Math.floor(gridCols * 0.82) && y >= 3 && y < Math.floor(gridRows * 0.85)) {
          const isGreenBubble = g > 0.52 && g - r > 0.16 && g - b > 0.1;
          const isRedBubble = r > 0.58 && r - g > 0.22 && sat > 0.48;
          if ((isGreenBubble || isRedBubble) && detectedBubbles.length < 18) {
            const nx = Number((x / gridCols).toFixed(4));
            const ny = Number((y / gridRows).toFixed(4));
            const alreadyNear = detectedBubbles.some(
              (bb) => Math.abs(bb.normalizedX - nx) < 0.055 && Math.abs(bb.normalizedY - ny) < 0.06,
            );
            if (!alreadyNear) {
              detectedBubbles.push({
                normalizedX: nx,
                normalizedY: ny,
                radiusNorm: 0.036,
                side: isGreenBubble ? 'BUY' : 'SELL',
                colorIntensity: Number(Math.max(r, g).toFixed(4)),
              });
            }
          }
        }
      }

      const activeCols = Math.max(1, Math.floor(gridCols * 0.82));
      rowLuminance.push(Number((lumSum / gridCols).toFixed(4)));
      rowHeatmapIntensity.push(Number(Math.min(1, (heatSum / activeCols) * 1.9).toFixed(4)));
      rowHorizontalContinuity.push(
        Number(Math.min(1, (maxRun / activeCols) * 1.25 + (heatHotCols / activeCols) * 0.35).toFixed(4)),
      );
    }

    const colNorm = colActivity.map((c) => c / gridRows);
    let colTransitions = 0;
    for (let x = 1; x < Math.floor(gridCols * 0.82); x++) {
      if (Math.abs(colNorm[x] - colNorm[x - 1]) > 0.16) colTransitions += 1;
    }

    // Export crisp JPEG (max 1280px wide) so server-side Gemini Vision can read Bookmap price ticks & DOM sizes accurately
    let evidenceImageDataUrl = null;
    if (options?.includeEvidenceImage !== false) {
      const maxDim = 1280;
      const scale = Math.min(1, maxDim / Math.max(srcW, srcH, 1));
      const evCanvas = document.createElement('canvas');
      evCanvas.width = Math.max(64, Math.round(srcW * scale));
      evCanvas.height = Math.max(64, Math.round(srcH * scale));
      evCanvas.getContext('2d').drawImage(canvas, 0, 0, srcW, srcH, 0, 0, evCanvas.width, evCanvas.height);
      evidenceImageDataUrl = evCanvas.toDataURL('image/jpeg', 0.86);
    }

    return {
      width: srcW,
      height: srcH,
      gridCols,
      gridRows,
      rowLuminance,
      rowHeatmapIntensity,
      rowHorizontalContinuity,
      detectedBubbles,
      rightAxisDensity: Number(Math.min(1, (rightAxisContrast / Math.max(1, rightAxisSamples)) * 2.2).toFixed(4)),
      bottomVolumeStripDensity: Number(
        Math.min(1, (bottomStripContrast / Math.max(1, bottomStripSamples)) * 2.1).toFixed(4),
      ),
      verticalClusterGridScore: Number(Math.min(1, colTransitions / 20).toFixed(4)),
      darkBackgroundRatio: Number((darkPixels / Math.max(1, totalPixels)).toFixed(4)),
      calibratedPriceTop:
        options?.calibratedPriceTop && Number.isFinite(Number(options.calibratedPriceTop))
          ? Number(options.calibratedPriceTop)
          : null,
      calibratedPriceBottom:
        options?.calibratedPriceBottom && Number.isFinite(Number(options.calibratedPriceBottom))
          ? Number(options.calibratedPriceBottom)
          : null,
      evidenceImageDataUrl,
    };
  }

  // =========================================================================
  // Panel 14 Native Desktop Live Screen Capture (`getDisplayMedia`) +
  // Real-Time Gemini Live WebSocket Streaming (`/ws/vofi-live`)
  // =========================================================================
  function formatSurfaceTypeLabel(displaySurface) {
    if (displaySurface === 'browser') return 'Browser Tab (BROWSER_TAB_CAPTURE)';
    if (displaySurface === 'window') return 'Browser Window (BROWSER_WINDOW_CAPTURE)';
    if (displaySurface === 'monitor') return 'Entire Screen (FULL_SCREEN_CAPTURE)';
    return 'Desktop Display (DESKTOP_SCREEN_CAPTURE)';
  }

  function updatePanel14LiveStatusDom() {
    const stateEl = document.getElementById('vofiP14LiveCaptureState');
    const surfaceEl = document.getElementById('vofiP14LiveSurfaceInfo');
    const geminiEl = document.getElementById('vofiP14LiveGeminiState');
    const countersEl = document.getElementById('vofiP14LiveCounters');
    const lastFrameEl = document.getElementById('vofiP14LiveLastFrame');
    const errEl = document.getElementById('vofiP14LiveErrorBanner');
    const btnStart = document.getElementById('vofiP14BtnLiveStart');
    const btnPause = document.getElementById('vofiP14BtnLivePause');
    const btnResume = document.getElementById('vofiP14BtnLiveResume');
    const btnStop = document.getElementById('vofiP14BtnLiveStop');

    const isActive = state.liveCaptureState === 'ACTIVE';
    const isPaused = state.liveCaptureState === 'PAUSED';
    const isRunning = isActive || isPaused || state.liveCaptureState === 'REQUESTING_PERMISSION';

    if (stateEl) {
      const colorMap = {
        ACTIVE: '#34d399',
        PAUSED: '#fbbf24',
        REQUESTING_PERMISSION: '#38bdf8',
        ERROR: '#f87171',
        STOPPED: '#94a3b8',
        IDLE: '#94a3b8',
      };
      stateEl.style.color = colorMap[state.liveCaptureState] || '#94a3b8';
      stateEl.textContent = state.liveCaptureState;
    }
    if (surfaceEl) {
      surfaceEl.textContent = state.liveSurfaceType
        ? `${formatSurfaceTypeLabel(state.liveSurfaceType)}${state.liveResolution ? ' · ' + state.liveResolution : ''}`
        : 'No active MediaStream';
    }
    if (geminiEl) {
      const gColorMap = {
        CONNECTED: '#34d399',
        CONNECTING: '#38bdf8',
        RECONNECTING: '#fbbf24',
        ERROR: '#f87171',
        DISCONNECTED: '#94a3b8',
      };
      geminiEl.style.color = gColorMap[state.liveGeminiState] || '#94a3b8';
      geminiEl.textContent = `${state.liveGeminiState} (${state.liveGeminiModel || 'gemini-4-live'})`;
    }
    if (countersEl) {
      countersEl.textContent = `${state.liveFramesSent} sent · ${state.liveFramesAcked} acked · ${state.liveObsAccepted} obs · ${state.liveFramesDropped} dropped · ${state.liveObsQuarantined} quar`;
    }
    if (lastFrameEl) {
      lastFrameEl.textContent = state.liveLastFrameAtIso
        ? `${fmtTimeShort(state.liveLastFrameAtIso)}${state.liveLastEvidenceId ? ' · ' + state.liveLastEvidenceId.slice(0, 14) : ''}`
        : 'None sent yet';
    }
    if (errEl) {
      const msg = state.liveRateLimitNotice || state.liveErrorMsg;
      errEl.style.display = msg ? 'block' : 'none';
      errEl.textContent = msg || '';
    }
    if (btnStart) {
      btnStart.disabled = isRunning;
      btnStart.style.opacity = isRunning ? '0.45' : '1';
    }
    if (btnPause) {
      btnPause.disabled = !isActive;
      btnPause.style.opacity = !isActive ? '0.45' : '1';
    }
    if (btnResume) {
      btnResume.disabled = !isPaused;
      btnResume.style.opacity = !isPaused ? '0.45' : '1';
    }
    if (btnStop) {
      btnStop.disabled = !isRunning && !state.liveWs && !state.liveCaptureStream;
      btnStop.style.opacity = !isRunning && !state.liveWs && !state.liveCaptureStream ? '0.45' : '1';
    }
  }

  function sendOnePanel14LiveFrame(promptNow = false) {
    if (state.liveCaptureState !== 'ACTIVE') return;
    if (!state.liveCaptureStream || !state.liveWs || state.liveWs.readyState !== WebSocket.OPEN) return;
    if (state.liveGeminiState !== 'CONNECTED') return;

    const track = state.liveCaptureStream.getVideoTracks()[0];
    if (!track || track.readyState !== 'live') {
      stopPanel14LiveScreenCapture(true, 'Captured media track ended; Gemini Live capture stopped cleanly.');
      return;
    }

    const videoEl = document.getElementById('vofiP14LivePreviewVideo') || state.liveCaptureVideoEl;
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) return;

    try {
      const vw = videoEl.videoWidth;
      const vh = videoEl.videoHeight;
      state.liveResolution = `${vw}×${vh}`;

      const roiX = Math.max(0, Math.min(95, Number(state.captureRoi.x) || 0)) / 100;
      const roiY = Math.max(0, Math.min(95, Number(state.captureRoi.y) || 0)) / 100;
      const roiW = Math.max(5, Math.min(100 - roiX * 100, Number(state.captureRoi.w) || 100)) / 100;
      const roiH = Math.max(5, Math.min(100 - roiY * 100, Number(state.captureRoi.h) || 100)) / 100;

      const sx = Math.round(vw * roiX);
      const sy = Math.round(vh * roiY);
      const sw = Math.max(64, Math.round(vw * roiW));
      const sh = Math.max(64, Math.round(vh * roiH));

      const maxW = 960;
      const scale = sw > maxW ? maxW / sw : 1;
      const outW = Math.max(64, Math.round(sw * scale));
      const outH = Math.max(64, Math.round(sh * scale));

      if (!state.liveCaptureCanvasEl) {
        state.liveCaptureCanvasEl = document.createElement('canvas');
      }
      const canvas = state.liveCaptureCanvasEl;
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, outW, outH);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
      const prefix = 'data:image/jpeg;base64,';
      if (!dataUrl.startsWith(prefix)) return;

      const settings = track.getSettings ? track.getSettings() : {};
      const displaySurface = settings.displaySurface || state.liveSurfaceType || 'unknown';
      const jpegBase64 = dataUrl.slice(prefix.length);
      const frameAcquiredAtIso = new Date().toISOString();

      state.liveWs.send(
        JSON.stringify({
          type: 'frame',
          jpegBase64,
          width: outW,
          height: outH,
          displaySurface,
          frameAcquiredAtIso,
          analysisCadenceMs: Math.max(3000, Number(state.liveIntervalMs) * 2),
          promptNow,
        }),
      );
      state.liveFramesSent += 1;
      updatePanel14LiveStatusDom();
    } catch (err) {
      state.liveErrorMsg = `Frame encoding/send error: ${err.message}`;
      updatePanel14LiveStatusDom();
    }
  }

  async function startPanel14LiveScreenCapture() {
    const caps = detectRuntimeCaptureCapabilities();
    if (caps.isMobile) {
      state.liveCaptureState = 'ERROR';
      state.liveErrorMsg = caps.guidanceEn;
      setStatus(caps.guidanceEn, true);
      updatePanel14LiveStatusDom();
      return;
    }
    if (!caps.isSecureContext || !caps.hasGetDisplayMedia) {
      state.liveCaptureState = 'ERROR';
      state.liveErrorMsg = caps.guidanceEn;
      setStatus(caps.guidanceEn, true);
      updatePanel14LiveStatusDom();
      return;
    }

    // Stop any previous capture cleanly before opening a new permission dialog
    stopPanel14LiveScreenCapture(false);
    stopAuthorizedScreenCapture(false);

    state.liveCaptureState = 'REQUESTING_PERMISSION';
    state.liveErrorMsg = '';
    state.liveRateLimitNotice = '';
    setStatus(
      caps.isElectron
        ? 'Opening GDF Desktop Screen & Window Picker — choose any Monitor, GDF Window, or external YouTube / Bookmap Browser Window...'
        : 'Opening browser screen-sharing picker — choose a Browser Tab, Browser Window, or Entire Screen...',
      false,
    );
    updatePanel14LiveStatusDom();

    // Build getDisplayMedia constraints (explicit user click required)
    const videoConstraints = {
      frameRate: { ideal: 2, max: 5 },
      cursor: 'never',
    };
    if (state.liveSurfacePreference && state.liveSurfacePreference !== 'any') {
      videoConstraints.displaySurface = state.liveSurfacePreference;
    }

    let stream = null;
    try {
      const acquireFn =
        typeof window.gdfAcquireDisplayMedia === 'function'
          ? window.gdfAcquireDisplayMedia
          : (c) => navigator.mediaDevices.getDisplayMedia(c);
      stream = await acquireFn({
        video: videoConstraints,
        audio: false,
      });
    } catch (err) {
      state.liveCaptureState = 'ERROR';
      const name = err?.name || '';
      const diagMsg = err?.desktopDiagnostic?.message ? ` (${err.desktopDiagnostic.message})` : '';
      const friendly =
        err?.desktopDiagnostic?.message
          ? `Desktop screen capture blocked: ${err.desktopDiagnostic.message}`
          : name === 'NotAllowedError'
            ? (caps.inIframe
              ? 'Screen capture permission was blocked by embedded iframe Permissions-Policy. Click "Open Standalone Desktop Tab ↗" or use the GDF Windows Desktop App.'
              : `Screen capture permission was denied or cancelled.${diagMsg}`)
            : name === 'AbortError'
              ? 'Screen capture selection was cancelled before a source was chosen.'
              : name === 'NotFoundError'
                ? 'No capturable screen, window, or tab source was found.'
                : name === 'NotReadableError'
                  ? 'OS/browser could not read frames from the selected screen/window (check OS Screen Recording permission).'
                  : `Screen capture failed (${name || 'Error'}): ${err?.message || String(err)}`;
      state.liveErrorMsg = friendly;
      setStatus(friendly, true);
      updatePanel14LiveStatusDom();
      return;
    }

    // STRICT: Never claim capture is active unless a real live video track is obtained
    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack || videoTrack.readyState !== 'live') {
      try { stream.getTracks().forEach((t) => t.stop()); } catch {}
      state.liveCaptureState = 'ERROR';
      state.liveErrorMsg = 'getDisplayMedia() returned no live video track. Capture remains inactive.';
      setStatus(state.liveErrorMsg, true);
      updatePanel14LiveStatusDom();
      return;
    }

    const settings = videoTrack.getSettings ? videoTrack.getSettings() : {};
    const pickedDesktop = stream.__gdfDesktopPickedSource || null;
    const displaySurface = pickedDesktop
      ? (pickedDesktop.kind === 'screen' ? 'monitor' : 'window')
      : (settings.displaySurface || 'unknown');
    state.liveCaptureStream = stream;
    state.liveSurfaceType = displaySurface;
    state.liveSurfaceLabel = pickedDesktop?.name || videoTrack.label || formatSurfaceTypeLabel(displaySurface);
    state.liveResolution =
      settings.width && settings.height ? `${settings.width}×${settings.height}` : '';

    videoTrack.addEventListener('ended', () => {
      stopPanel14LiveScreenCapture(true, 'Screen sharing ended by user. All tracks released and Gemini Live closed.');
    });

    // Attach to preview video element and confirm real decoded video dimensions
    const hiddenVid = document.createElement('video');
    hiddenVid.muted = true;
    hiddenVid.playsInline = true;
    hiddenVid.srcObject = stream;
    try {
      await hiddenVid.play();
    } catch {
      // Continue and wait briefly for loadedmetadata
    }
    state.liveCaptureVideoEl = hiddenVid;

    // Wait up to 2s for actual video dimensions so we never transmit empty frames
    if (!hiddenVid.videoWidth || !hiddenVid.videoHeight) {
      await new Promise((resolve) => {
        const done = () => resolve();
        hiddenVid.addEventListener('loadedmetadata', done, { once: true });
        setTimeout(done, 1500);
      });
    }
    if (hiddenVid.videoWidth && hiddenVid.videoHeight) {
      state.liveResolution = `${hiddenVid.videoWidth}×${hiddenVid.videoHeight}`;
    }

    // Resolve or register a real source ID (DESKTOP_SCREEN_CAPTURE defaults researchApproved = false)
    let targetSourceId = state.activeObservatorySourceId;
    const existingSrc = (state.snapshot?.sources || []).find((s) => s.sourceId === targetSourceId && s.enabled);
    if (!existingSrc) {
      try {
        const regRes = await apiJson('/api/vofi/sources/register-screen-capture', {
          method: 'POST',
          body: JSON.stringify({
            customName: `Desktop Live Screen (${formatSurfaceTypeLabel(displaySurface).split(' ')[0]})`,
            declaredInstrument: 'XAUUSD / GC',
            preferredPlatformProfile: 'AUTO',
            surfaceType: displaySurface,
            samplingIntervalMs: Number(state.liveIntervalMs) || 2000,
          }),
        });
        if (regRes?.snapshot) state.snapshot = regRes.snapshot;
        targetSourceId = regRes?.source?.sourceId || '';
        state.activeObservatorySourceId = targetSourceId;
      } catch (err) {
        stopPanel14LiveScreenCapture(false);
        state.liveCaptureState = 'ERROR';
        state.liveErrorMsg = `Could not register desktop screen capture source: ${err.message}`;
        setStatus(state.liveErrorMsg, true, Boolean(err.isNonJsonTransport), Boolean(err.requiresReauth));
        updatePanel14LiveStatusDom();
        return;
      }
    }

    if (!targetSourceId) {
      stopPanel14LiveScreenCapture(false);
      state.liveCaptureState = 'ERROR';
      state.liveErrorMsg = 'Failed to resolve target VOFI source ID for screen capture.';
      setStatus(state.liveErrorMsg, true);
      updatePanel14LiveStatusDom();
      return;
    }

    state.liveSourceId = targetSourceId;
    state.liveCaptureState = 'ACTIVE';
    state.liveGeminiState = 'CONNECTING';
    state.liveFramesSent = 0;
    state.liveFramesAcked = 0;
    state.liveFramesDropped = 0;
    state.liveObsAccepted = 0;
    state.liveObsQuarantined = 0;
    state.liveLastFrameAtIso = null;
    state.liveLastEvidenceId = null;

    render();
    const previewAfter = document.getElementById('vofiP14LivePreviewVideo');
    if (previewAfter && state.liveCaptureStream) {
      previewAfter.srcObject = state.liveCaptureStream;
      previewAfter.play().catch(() => {});
    }

    // Request single-use server ticket (API credentials remain strictly server-side)
    let tokenResp = null;
    try {
      tokenResp = await apiJson('/api/vofi/live/session-token', {
        method: 'POST',
        body: JSON.stringify({ sourceId: targetSourceId }),
      });
    } catch (err) {
      stopPanel14LiveScreenCapture(false);
      state.liveCaptureState = 'ERROR';
      state.liveGeminiState = 'ERROR';
      state.liveErrorMsg = `Could not issue Gemini Live session ticket: ${err.message}`;
      setStatus(state.liveErrorMsg, true, Boolean(err.isNonJsonTransport), Boolean(err.requiresReauth));
      updatePanel14LiveStatusDom();
      return;
    }

    const wsUrl = buildVofiWsUrl(tokenResp.wsPath || '/ws/vofi-live', tokenResp.ticket);
    const ws = new WebSocket(wsUrl);
    state.liveWs = ws;
    state.liveGeminiModel = tokenResp.model || 'gemini-4-live';

    ws.addEventListener('open', () => {
      setStatus('WebSocket connected to /ws/vofi-live — establishing live Gemini Live session...', false);
      updatePanel14LiveStatusDom();
    });

    ws.addEventListener('message', (ev) => {
      let msg = null;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }

      if (msg.type === 'status') {
        state.liveGeminiState = msg.geminiConnectionState || state.liveGeminiState;
        if (typeof msg.framesDropped === 'number') state.liveFramesDropped = msg.framesDropped;
        if (typeof msg.observationsAccepted === 'number') state.liveObsAccepted = msg.observationsAccepted;
        if (typeof msg.observationsQuarantined === 'number') state.liveObsQuarantined = msg.observationsQuarantined;
        if (msg.rateLimited) {
          state.liveRateLimitNotice = msg.message || 'Gemini Live API rate limit reached; backing off automatically.';
        } else if (state.liveGeminiState === 'CONNECTED') {
          state.liveRateLimitNotice = '';
        }
        setStatus(msg.message || `Gemini Live: ${state.liveGeminiState}`, state.liveGeminiState === 'ERROR');

        if (state.liveGeminiState === 'CONNECTED' && state.liveCaptureState === 'ACTIVE' && !state.liveCaptureTimer) {
          const intervalMs = Math.max(1000, Math.min(15000, Number(state.liveIntervalMs) || 2000));
          setTimeout(() => sendOnePanel14LiveFrame(true), 300);
          state.liveCaptureTimer = setInterval(() => sendOnePanel14LiveFrame(false), intervalMs);
        }
        updatePanel14LiveStatusDom();
      } else if (msg.type === 'pause_ack') {
        state.liveCaptureState = msg.paused ? 'PAUSED' : 'ACTIVE';
        updatePanel14LiveStatusDom();
      } else if (msg.type === 'frame_ack') {
        state.liveFramesAcked = msg.framesSent ?? state.liveFramesAcked + 1;
        state.liveFramesDropped = msg.framesDropped ?? state.liveFramesDropped;
        state.liveLastFrameAtIso = msg.frameAcquiredAtIso;
        state.liveLastEvidenceId = msg.evidenceId;
        updatePanel14LiveStatusDom();
      } else if (msg.type === 'frame_dropped') {
        state.liveFramesDropped = msg.framesDropped ?? state.liveFramesDropped + 1;
        updatePanel14LiveStatusDom();
      } else if (msg.type === 'observation' && msg.observation) {
        state.liveLastObservation = msg.observation;
        state.liveObsAccepted = msg.observationsAccepted ?? state.liveObsAccepted + 1;
        state.liveObsQuarantined = msg.observationsQuarantined ?? state.liveObsQuarantined;
        setStatus(
          `New Gemini Live observation received and isolated in PENDING_REVIEW (${msg.observation.recognizedPlatform} · ${msg.observation.eventType} · conf ${Math.round((msg.observation.confidence || 0) * 100)}%). Review and Approve to send to GDF Ingestion Gateway.`,
          false,
        );
        fetchSnapshot(true);
        if (typeof window.gdfVofiRefreshLiveDock === 'function') {
          window.gdfVofiRefreshLiveDock();
        }
      } else if (msg.type === 'quarantined') {
        state.liveObsQuarantined = msg.observationsQuarantined ?? state.liveObsQuarantined + 1;
        setStatus(
          `Malformed Gemini Live payload quarantined (${msg.quarantineId}): ${(msg.rejectionReasons || []).join('; ')}`,
          true,
        );
        fetchSnapshot(true);
      } else if (msg.type === 'error') {
        state.liveErrorMsg = msg.message || 'Gemini Live broker error.';
        setStatus(state.liveErrorMsg, true);
        updatePanel14LiveStatusDom();
      }
    });

    ws.addEventListener('close', () => {
      if (state.liveWs === ws) {
        state.liveGeminiState = 'DISCONNECTED';
        if (state.liveCaptureTimer) {
          clearInterval(state.liveCaptureTimer);
          state.liveCaptureTimer = null;
        }
        updatePanel14LiveStatusDom();
      }
    });

    ws.addEventListener('error', () => {
      if (state.liveWs === ws) {
        state.liveGeminiState = 'ERROR';
        state.liveErrorMsg = 'WebSocket transport error on /ws/vofi-live.';
        setStatus(state.liveErrorMsg, true);
        updatePanel14LiveStatusDom();
      }
    });
  }

  function pausePanel14LiveScreenCapture() {
    if (state.liveCaptureState !== 'ACTIVE') return;
    state.liveCaptureState = 'PAUSED';
    if (state.liveCaptureTimer) {
      clearInterval(state.liveCaptureTimer);
      state.liveCaptureTimer = null;
    }
    if (state.liveWs && state.liveWs.readyState === WebSocket.OPEN) {
      try {
        state.liveWs.send(JSON.stringify({ type: 'pause' }));
      } catch {}
    }
    setStatus('Panel 14 Live Screen Capture PAUSED (0 frames transmitted while paused). Click Resume to continue.', false);
    updatePanel14LiveStatusDom();
  }

  function resumePanel14LiveScreenCapture() {
    if (state.liveCaptureState !== 'PAUSED') return;
    const track = state.liveCaptureStream?.getVideoTracks?.()[0];
    if (!track || track.readyState !== 'live') {
      stopPanel14LiveScreenCapture(true, 'MediaStream track ended while paused; start a new capture session.');
      return;
    }
    state.liveCaptureState = 'ACTIVE';
    if (state.liveWs && state.liveWs.readyState === WebSocket.OPEN) {
      try {
        state.liveWs.send(JSON.stringify({ type: 'resume' }));
      } catch {}
    }
    const intervalMs = Math.max(1000, Math.min(15000, Number(state.liveIntervalMs) || 2000));
    if (state.liveGeminiState === 'CONNECTED' && !state.liveCaptureTimer) {
      state.liveCaptureTimer = setInterval(() => sendOnePanel14LiveFrame(false), intervalMs);
      setTimeout(() => sendOnePanel14LiveFrame(true), 250);
    }
    setStatus('Panel 14 Live Screen Capture RESUMED.', false);
    updatePanel14LiveStatusDom();
  }

  function stopPanel14LiveScreenCapture(announce = true, customReason = '') {
    if (state.liveCaptureTimer) {
      clearInterval(state.liveCaptureTimer);
      state.liveCaptureTimer = null;
    }
    if (state.liveWs) {
      const wsRef = state.liveWs;
      state.liveWs = null;
      try {
        if (wsRef.readyState === WebSocket.OPEN) {
          wsRef.send(JSON.stringify({ type: 'stop' }));
        }
        wsRef.close(1000, 'Stopped by user');
      } catch {}
    }
    if (state.liveCaptureStream) {
      try {
        state.liveCaptureStream.getTracks().forEach((t) => t.stop());
      } catch {}
      state.liveCaptureStream = null;
    }
    if (state.liveCaptureVideoEl) {
      try {
        state.liveCaptureVideoEl.srcObject = null;
      } catch {}
      state.liveCaptureVideoEl = null;
    }
    const previewEl = document.getElementById('vofiP14LivePreviewVideo');
    if (previewEl) {
      try {
        previewEl.srcObject = null;
      } catch {}
    }
    state.liveCaptureState = state.liveCaptureState === 'IDLE' ? 'IDLE' : 'STOPPED';
    state.liveGeminiState = 'DISCONNECTED';
    state.liveSurfaceType = null;
    state.liveSurfaceLabel = '';
    state.liveResolution = '';
    if (window.gdfDesktop && typeof window.gdfDesktop.clearCaptureSourceSelection === 'function') {
      window.gdfDesktop.clearCaptureSourceSelection().catch(() => {});
    }
    if (announce) {
      setStatus(
        customReason || 'Panel 14 Live Screen Capture stopped. All media tracks released cleanly.',
        false,
      );
      render();
    } else {
      updatePanel14LiveStatusDom();
    }
  }

  async function reviewGeminiLiveObservation(observationId, decision, approveSourceIfNeeded = false) {
    if (!observationId) return;
    try {
      setStatus(
        decision === 'APPROVED'
          ? `Approving observation ${observationId} into Designated GDF Visual Research Ingestion Gateway...`
          : `Rejecting observation ${observationId} (kept isolated from GDF Ingestion Gateway)...`,
        false,
      );
      const res = await apiJson(`/api/vofi/observations/${encodeURIComponent(observationId)}/review`, {
        method: 'POST',
        body: JSON.stringify({
          decision,
          approveSourceIfNeeded,
          reason:
            decision === 'APPROVED'
              ? 'Explicit user approval in Panel 14 Pending Observations Review.'
              : 'Explicit user rejection in Panel 14 Pending Observations Review.',
        }),
      });
      if (res?.snapshot) {
        state.snapshot = res.snapshot;
      } else {
        await fetchSnapshot(true);
      }
      setStatus(
        decision === 'APPROVED'
          ? `Observation ${observationId} APPROVED and routed to GDF_VISUAL_RESEARCH_INGESTION_GATEWAY (productionMathMutated = false, autoPromotedToScientificModels = false).`
          : `Observation ${observationId} REJECTED and permanently excluded from GDF Ingestion Gateway.`,
        false,
      );
      updateHeaderPill();
      render();
      if (typeof window.gdfVofiRefreshLiveDock === 'function') {
        window.gdfVofiRefreshLiveDock();
      }
    } catch (err) {
      setStatus(
        `Observation review failed: ${err.message}`,
        true,
        Boolean(err.isNonJsonTransport),
        Boolean(err.requiresReauth),
      );
    }
  }

  // =========================================================================
  // Live Authorized Browser Screen Capture (`getDisplayMedia` -> CV Snapshot)
  // =========================================================================
  async function startAuthorizedScreenCapture() {
    const sourceId = state.activeObservatorySourceId;
    if (!sourceId) {
      setStatus('Select an APPROVED YouTube source first before starting visual observation.', true);
      return;
    }
    const caps = detectRuntimeCaptureCapabilities();
    if (!caps.hasGetDisplayMedia || caps.isMobile) {
      setStatus(caps.guidanceEn, true);
      return;
    }
    stopAuthorizedScreenCapture(false);

    try {
      const acquireFn =
        typeof window.gdfAcquireDisplayMedia === 'function'
          ? window.gdfAcquireDisplayMedia
          : (c) => navigator.mediaDevices.getDisplayMedia(c);
      const stream = await acquireFn({
        video: { frameRate: { ideal: 2, max: 5 } },
        audio: false,
      });
      const track = stream.getVideoTracks()[0];
      if (!track || track.readyState !== 'live') {
        try { stream.getTracks().forEach((t) => t.stop()); } catch {}
        setStatus('Browser returned no live video track for capture.', true);
        return;
      }
      state.captureStream = stream;

      const videoEl = document.getElementById('vofiScreenCapturePreview');
      if (videoEl) {
        videoEl.srcObject = stream;
        await videoEl.play().catch(() => {});
      }

      track.addEventListener('ended', () => {
        stopAuthorizedScreenCapture(true);
      });

      setStatus(
        'Authorized screen/tab capture active! Sampling real Bookmap frames at your chosen interval.',
        false,
      );
      render();

      // Re-attach preview after render
      const videoAfter = document.getElementById('vofiScreenCapturePreview');
      if (videoAfter && state.captureStream) {
        videoAfter.srcObject = state.captureStream;
        videoAfter.play().catch(() => {});
      }

      const intervalMs = Math.max(1500, Math.min(30000, Number(state.captureIntervalMs) || 3000));
      state.captureTimer = setInterval(() => {
        captureAndIngestOneScreenFrame();
      }, intervalMs);

      setTimeout(() => captureAndIngestOneScreenFrame(), 700);
    } catch (err) {
      const msg = err?.message || 'Permission denied or blocked by browser policy';
      setStatus(
        `Browser Screen Capture not started (${msg}). If on mobile or restricted iframe, use "Analyze Real Screenshot / Frame(s)" or "Local Screen Recording" below.`,
        true,
      );
    }
  }

  function stopAuthorizedScreenCapture(announce = true) {
    if (state.captureTimer) {
      clearInterval(state.captureTimer);
      state.captureTimer = null;
    }
    if (state.captureStream) {
      try {
        state.captureStream.getTracks().forEach((t) => t.stop());
      } catch {}
      state.captureStream = null;
    }
    const videoEl = document.getElementById('vofiScreenCapturePreview');
    if (videoEl) videoEl.srcObject = null;
    if (announce) {
      setStatus('Authorized screen capture stopped. Stream returned to playback-only until restarted.', false);
      render();
    }
  }

  async function captureAndIngestOneScreenFrame() {
    if (state.captureBusy || !state.captureStream || !state.activeObservatorySourceId) return;
    const videoEl = document.getElementById('vofiScreenCapturePreview');
    if (!videoEl || videoEl.readyState < 2 || !videoEl.videoWidth || !videoEl.videoHeight) return;

    state.captureBusy = true;
    try {
      const vw = videoEl.videoWidth;
      const vh = videoEl.videoHeight;
      const roiX = Math.max(0, Math.min(95, Number(state.captureRoi.x) || 0)) / 100;
      const roiY = Math.max(0, Math.min(95, Number(state.captureRoi.y) || 0)) / 100;
      const roiW = Math.max(5, Math.min(100 - roiX * 100, Number(state.captureRoi.w) || 100)) / 100;
      const roiH = Math.max(5, Math.min(100 - roiY * 100, Number(state.captureRoi.h) || 100)) / 100;

      const cropX = Math.round(vw * roiX);
      const cropY = Math.round(vh * roiY);
      const cropW = Math.max(64, Math.round(vw * roiW));
      const cropH = Math.max(64, Math.round(vh * roiH));

      const canvas = document.createElement('canvas');
      canvas.width = cropW;
      canvas.height = cropH;
      canvas.getContext('2d').drawImage(videoEl, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);

      await ingestCanvasFrame(canvas, 'AUTHORIZED_BROWSER_SCREEN_CAPTURE');
    } catch (err) {
      setStatus(`Frame capture error: ${err.message}`, true);
    } finally {
      state.captureBusy = false;
    }
  }

  async function ingestCanvasFrame(canvas, captureMethod, playbackPosSec) {
    const sourceId = state.activeObservatorySourceId;
    if (!sourceId) throw new Error('No approved YouTube source selected.');

    const features = extractPixelFeaturesFromCanvas(canvas, {
      calibratedPriceTop: state.captureCalibTop ? Number(state.captureCalibTop) : null,
      calibratedPriceBottom: state.captureCalibBottom ? Number(state.captureCalibBottom) : null,
      includeEvidenceImage: true,
    });

    const useVision = Boolean(
      state.captureEnableVisionOcr && state.snapshot?.capabilities?.geminiVisionOcrAvailable,
    );

    const res = await apiJson('/api/vofi/frames/ingest', {
      method: 'POST',
      body: JSON.stringify({
        sourceId,
        captureMethod,
        capturedAtIso: new Date().toISOString(),
        videoPlaybackPositionSec: playbackPosSec ?? null,
        estimatedVideoDelaySec: Number(state.captureDelaySec) || 0,
        enableVisionOcr: useVision,
        features,
      }),
    });

    state.intelligenceSourceId = sourceId;
    await fetchSnapshot(true);
    const rec = res.result?.recognition;
    const obsCount = res.result?.observations?.length || 0;
    setStatus(
      `Frame processed (${res.result?.processingLatencyMs || 0}ms): ${rec?.recognizedPlatform || 'UNKNOWN'} (${Math.round(
        (rec?.recognitionConfidence || 0) * 100,
      )}%), ${rec?.liquidityBands?.length || 0} liquidity zone(s), ${rec?.tradeClusters?.length || 0} bubble(s), ${obsCount} event(s).`,
      false,
    );
    return res.result;
  }

  // Authorized Screenshot / Image Frame Sequence Ingestion (Mobile Android PWA & Desktop)
  async function ingestUploadedImageFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) => /^image\/(png|jpeg|webp)$/i.test(f.type));
    if (files.length === 0) {
      setStatus('Select one or more real PNG, JPEG, or WebP Bookmap screenshots/frames.', true);
      return;
    }
    if (!state.activeObservatorySourceId) {
      setStatus('Select an APPROVED YouTube source first before uploading frames.', true);
      return;
    }
    state.captureBusy = true;
    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        setStatus(
          `Processing authorized real frame ${i + 1}/${files.length} (${file.name}) via Canvas CV${
            state.captureEnableVisionOcr ? ' + Gemini Vision' : ''
          }...`,
          false,
        );
        const bmp = await createImageBitmap(file);
        const roiX = Math.max(0, Math.min(95, Number(state.captureRoi.x) || 0)) / 100;
        const roiY = Math.max(0, Math.min(95, Number(state.captureRoi.y) || 0)) / 100;
        const roiW = Math.max(5, Math.min(100 - roiX * 100, Number(state.captureRoi.w) || 100)) / 100;
        const roiH = Math.max(5, Math.min(100 - roiY * 100, Number(state.captureRoi.h) || 100)) / 100;

        const cropX = Math.round(bmp.width * roiX);
        const cropY = Math.round(bmp.height * roiY);
        const cropW = Math.max(64, Math.round(bmp.width * roiW));
        const cropH = Math.max(64, Math.round(bmp.height * roiH));

        const canvas = document.createElement('canvas');
        canvas.width = cropW;
        canvas.height = cropH;
        canvas.getContext('2d').drawImage(bmp, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
        if (typeof bmp.close === 'function') bmp.close();

        await ingestCanvasFrame(canvas, 'AUTHORIZED_IMAGE_FRAME_UPLOAD', i * 3);
      }
      state.activeTab = 'intelligence';
      render();
    } catch (err) {
      setStatus(`Authorized frame analysis failed: ${err.message}`, true);
    } finally {
      state.captureBusy = false;
    }
  }

  // =========================================================================
  // Annotated Visual Intelligence Canvas Renderer
  // =========================================================================
  function drawAnnotatedLatestFrameCanvas(latestFrame) {
    const canvas = document.getElementById('vofiAnnotatedFrameCanvas');
    if (!canvas || !latestFrame) return;
    const ctx = canvas.getContext('2d');
    const rec = latestFrame.recognition;
    const evPath = latestFrame.evidenceRef?.storedFilePath;

    const drawOverlays = (W, H) => {
      // 1. Detected Regions
      if (state.overlayShowRegions && rec?.detectedRegions) {
        const regionSpecs = [
          { key: 'chartArea', label: 'CHART / HEATMAP', color: '#38bdf8' },
          { key: 'priceAxisArea', label: 'PRICE AXIS', color: '#fbbf24' },
          { key: 'domColumnArea', label: 'DOM', color: '#c084fc' },
          { key: 'timeAxisArea', label: 'TIME AXIS', color: '#94a3b8' },
        ];
        for (const spec of regionSpecs) {
          const box = rec.detectedRegions[spec.key];
          if (!box) continue;
          const rx = box.x * W;
          const ry = box.y * H;
          const rw = box.w * W;
          const rh = box.h * H;
          ctx.save();
          ctx.strokeStyle = spec.color;
          ctx.lineWidth = 2;
          ctx.setLineDash([6, 4]);
          ctx.strokeRect(rx, ry, rw, rh);
          ctx.setLineDash([]);
          ctx.fillStyle = 'rgba(2,6,23,0.78)';
          ctx.fillRect(rx + 2, Math.max(2, ry + 2), spec.label.length * 7 + 12, 16);
          ctx.fillStyle = spec.color;
          ctx.font = 'bold 10px monospace';
          ctx.fillText(spec.label, rx + 7, Math.max(13, ry + 13));
          ctx.restore();
        }
      }

      // 2. Detected Heatmap Liquidity Bands
      if (state.overlayShowBands && Array.isArray(rec?.liquidityBands)) {
        for (const b of rec.liquidityBands) {
          const yPx = Math.max(8, Math.min(H - 8, b.normalizedY * H));
          const isAsk = b.polarityGuess === 'ASK_RESISTANCE';
          const isBid = b.polarityGuess === 'BID_SUPPORT';
          const stroke = isAsk ? '#f97316' : isBid ? '#22d3ee' : '#facc15';
          ctx.save();
          ctx.strokeStyle = stroke;
          ctx.lineWidth = Math.max(2, b.intensity * 3.5);
          ctx.beginPath();
          ctx.moveTo(W * 0.03, yPx);
          ctx.lineTo(W * 0.84, yPx);
          ctx.stroke();

          const pricePart = b.estimatedPrice !== null ? `$${b.estimatedPrice}` : `y=${b.normalizedY.toFixed(2)}`;
          const sizePart = b.visibleSizeLabel ? ` [${b.visibleSizeLabel}]` : '';
          const tag = `${isAsk ? 'ASK' : isBid ? 'BID' : 'LIQ'} ${pricePart}${sizePart} (${Math.round(b.intensity * 100)}%)`;
          const tw = tag.length * 6.4 + 10;
          ctx.fillStyle = 'rgba(2,6,23,0.84)';
          ctx.fillRect(W * 0.04, Math.max(2, yPx - 16), tw, 15);
          ctx.fillStyle = stroke;
          ctx.font = 'bold 10px monospace';
          ctx.fillText(tag, W * 0.04 + 5, Math.max(13, yPx - 5));
          ctx.restore();
        }
      }

      // 3. Detected Executed-Volume Bubbles
      if (state.overlayShowBubbles && Array.isArray(rec?.tradeClusters)) {
        for (const c of rec.tradeClusters) {
          const cx = c.normalizedX * W;
          const cy = c.normalizedY * H;
          const rad = Math.max(7, Math.min(26, 7 + c.relativeSize * 18));
          const stroke = c.side === 'BUY' ? '#34d399' : c.side === 'SELL' ? '#fb7185' : '#e2e8f0';
          ctx.save();
          ctx.strokeStyle = stroke;
          ctx.fillStyle =
            c.side === 'BUY'
              ? 'rgba(52,211,153,0.22)'
              : c.side === 'SELL'
                ? 'rgba(251,113,133,0.22)'
                : 'rgba(226,232,240,0.2)';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(cx, cy, rad, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          if (c.visibleSizeLabel) {
            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 9px monospace';
            ctx.fillText(c.visibleSizeLabel, cx - 10, cy + 3);
          }
          ctx.restore();
        }
      }
    };

    if (evPath) {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        const maxW = 960;
        const scale = Math.min(1, maxW / Math.max(1, img.naturalWidth));
        canvas.width = Math.max(320, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(180, Math.round(img.naturalHeight * scale));
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        drawOverlays(canvas.width, canvas.height);
      };
      img.onerror = () => {
        canvas.width = 640;
        canvas.height = 360;
        ctx.fillStyle = '#070f1d';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#94a3b8';
        ctx.font = '12px monospace';
        ctx.fillText('Evidence image unavailable on server; rendering geometric feature overlay only.', 18, 28);
        drawOverlays(canvas.width, canvas.height);
      };
      img.src = resolveVofiUrl(`/api/vofi/evidence/${encodeURIComponent(evPath)}`);
    } else {
      canvas.width = 640;
      canvas.height = 340;
      ctx.fillStyle = '#070f1d';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#94a3b8';
      ctx.font = '11px monospace';
      ctx.fillText('Feature-only evidence frame (no raw image pixels stored).', 14, 22);
      drawOverlays(canvas.width, canvas.height);
    }
  }

  // =========================================================================
  // Historical Recording Local Video Frame Sampler
  // =========================================================================
  async function sampleLocalHistoricalVideo(file, titleInput, instrumentInput, intervalSec, maxFrames) {
    if (!file) {
      setStatus('Select a local or screen-recorded video file (.mp4 / .webm) first.', true);
      return;
    }
    state.historicalSamplingBusy = true;
    setStatus(`Preparing historical analysis for "${file.name}"...`, false);
    render();

    const objectUrl = URL.createObjectURL(file);
    try {
      const video = document.createElement('video');
      video.src = objectUrl;
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';

      await new Promise((resolve, reject) => {
        video.onloadedmetadata = () => resolve();
        video.onerror = () => reject(new Error('Browser could not decode this video file.'));
      });

      const durationSec = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 10;
      const regRes = await apiJson('/api/vofi/sources/register', {
        method: 'POST',
        body: JSON.stringify({
          input: file.name,
          customName: titleInput || file.name,
          sourceKindOverride: 'USER_UPLOADED_VIDEO',
          userSuppliedTitle: titleInput || file.name,
          declaredInstrument: instrumentInput || 'XAUUSD / GC',
          preferredPlatformProfile: 'BOOKMAP',
          durationSec: Number(durationSec.toFixed(1)),
        }),
      });
      const sourceId = regRes.source.sourceId;

      const sessRes = await apiJson('/api/vofi/historical/sessions', {
        method: 'POST',
        body: JSON.stringify({
          sourceId,
          title: `Historical Replay — ${titleInput || file.name}`,
          captureMethod: 'USER_UPLOADED_RECORDING',
          durationSec: Number(durationSec.toFixed(1)),
        }),
      });
      const sessionId = sessRes.session.sessionId;
      state.activeHistoricalSessionId = sessionId;

      const stepSec = Math.max(1, Number(intervalSec) || 5);
      const countCap = Math.max(1, Math.min(25, Number(maxFrames) || 6));
      const timestamps = [];
      for (let t = 0.2; t < durationSec && timestamps.length < countCap; t += stepSec) {
        timestamps.push(Number(t.toFixed(2)));
      }
      if (timestamps.length === 0) timestamps.push(0);

      const canvas = document.createElement('canvas');
      canvas.width = Math.min(1280, video.videoWidth || 640);
      canvas.height = Math.min(720, video.videoHeight || 360);
      const ctx = canvas.getContext('2d');
      const useVision = Boolean(
        state.captureEnableVisionOcr && state.snapshot?.capabilities?.geminiVisionOcrAvailable,
      );

      for (let i = 0; i < timestamps.length; i++) {
        const ts = timestamps[i];
        setStatus(
          `Sampling real frame ${i + 1}/${timestamps.length} at t=${ts}s from "${file.name}"...`,
          false,
        );
        await new Promise((resolve) => {
          const onSeeked = () => {
            video.removeEventListener('seeked', onSeeked);
            resolve();
          };
          video.addEventListener('seeked', onSeeked);
          video.currentTime = Math.min(durationSec - 0.05, Math.max(0, ts));
        });
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const features = extractPixelFeaturesFromCanvas(canvas, {
          calibratedPriceTop: state.captureCalibTop ? Number(state.captureCalibTop) : null,
          calibratedPriceBottom: state.captureCalibBottom ? Number(state.captureCalibBottom) : null,
          includeEvidenceImage: true,
        });

        await apiJson('/api/vofi/frames/ingest', {
          method: 'POST',
          body: JSON.stringify({
            sourceId,
            sessionId,
            captureMethod: 'USER_UPLOADED_RECORDING',
            videoPlaybackPositionSec: ts,
            estimatedVideoDelaySec: 0,
            enableVisionOcr: useVision,
            features,
          }),
        });
      }

      await fetchSnapshot(true);
      await loadHistoricalSessionDetail(sessionId);
      state.intelligenceSourceId = sourceId;
      setStatus(
        `Historical recording analyzed: ${timestamps.length} real frames extracted, stored, and compared against independent GDF data.`,
        false,
      );
    } catch (err) {
      setStatus(`Historical video analysis failed: ${err.message}`, true);
    } finally {
      URL.revokeObjectURL(objectUrl);
      state.historicalSamplingBusy = false;
      render();
    }
  }

  async function loadHistoricalSessionDetail(sessionId) {
    try {
      const res = await apiJson(`/api/vofi/historical/sessions/${encodeURIComponent(sessionId)}`);
      state.activeHistoricalSessionId = sessionId;
      state.activeHistoricalDetail = res;
      state.historicalReplayIdx = 0;
      render();
    } catch (err) {
      setStatus(`Could not load historical session: ${err.message}`, true);
    }
  }

  async function fetchSnapshot(silent = false) {
    try {
      const res = await apiJson('/api/vofi/snapshot');
      state.snapshot = res.snapshot;
      const sources = state.snapshot?.sources || [];

      if (!state.activeObservatorySourceId || !sources.some((s) => s.sourceId === state.activeObservatorySourceId)) {
        const preferred =
          sources.find((s) => s.enabled && s.selectedForMonitoring && s.approvalStatus === 'APPROVED') ||
          sources.find((s) => s.enabled && s.embedUrl) ||
          sources[0];
        state.activeObservatorySourceId = preferred ? preferred.sourceId : '';
      }

      if (!state.intelligenceSourceId || !sources.some((s) => s.sourceId === state.intelligenceSourceId)) {
        const withFrames = sources.find((s) => state.snapshot?.latestFrameBySource?.[s.sourceId]);
        state.intelligenceSourceId = withFrames ? withFrames.sourceId : state.activeObservatorySourceId;
      }

      updateHeaderPill();
      if (!silent) {
        setStatus('', false);
      }
      render();
      if (!silent && typeof window.gdfVofiRefreshLiveDock === 'function') {
        window.gdfVofiRefreshLiveDock();
      }
    } catch (err) {
      setStatus(`Failed to load VOFI snapshot: ${err.message}`, true, Boolean(err.isNonJsonTransport));
    }
  }

  function updateHeaderPill() {
    const pill = document.getElementById('vofiHeaderStatusPill');
    if (!pill || !state.snapshot) return;
    const ru = state.snapshot.resourceUsage;
    const pendingCount = (state.snapshot.pendingObservations || []).length;
    const gatewayCount = state.snapshot.gdfVisualIngestionGateway?.approvedIngestedCount || 0;
    pill.textContent = `LIVE SCREEN: ${state.liveCaptureState} · ${pendingCount} PENDING · ${gatewayCount} GATEWAY · ${ru.totalObservationsStored} OBS`;
  }

  // =========================================================================
  // Badges & 5-Stage Operational Status Ladder Component
  // =========================================================================
  function liveStatusBadge(liveStatus) {
    const map = {
      LIVE: { bg: 'rgba(239,68,68,0.2)', bd: '#ef4444', fg: '#fca5a5', text: '● LIVE' },
      UPCOMING: { bg: 'rgba(245,158,11,0.16)', bd: '#f59e0b', fg: '#fde68a', text: 'UPCOMING' },
      COMPLETED_RECORDING: { bg: 'rgba(56,189,248,0.14)', bd: '#38bdf8', fg: '#7dd3fc', text: 'RECORDING' },
      OFFLINE_OR_UNAVAILABLE: { bg: 'rgba(255,61,90,0.18)', bd: '#ff3d5a', fg: '#ff9aa8', text: 'OFFLINE / UNAVAILABLE' },
      UNKNOWN: { bg: 'rgba(148,163,184,0.12)', bd: '#64748b', fg: '#cbd5e1', text: 'PUBLIC / STATUS UNKNOWN' },
    };
    const m = map[liveStatus] || map.UNKNOWN;
    return `<span style="display:inline-block;padding:2px 6px;border-radius:4px;font-family:monospace;font-size:9.5px;font-weight:700;background:${m.bg};border:1px solid ${m.bd};color:${m.fg};">${m.text}</span>`;
  }

  function operationalStagePill(stageObj) {
    const num = stageObj?.stageNumber ?? 0;
    const name = stageObj?.currentStage ?? 'REGISTERED_IDLE';
    const colors = [
      { bg: 'rgba(148,163,184,0.14)', bd: '#64748b', fg: '#cbd5e1' },
      { bg: 'rgba(56,189,248,0.14)', bd: '#38bdf8', fg: '#7dd3fc' },
      { bg: 'rgba(245,158,11,0.16)', bd: '#f59e0b', fg: '#fde68a' },
      { bg: 'rgba(168,85,247,0.18)', bd: '#a855f7', fg: '#d8b4fe' },
      { bg: 'rgba(16,185,129,0.18)', bd: '#10b981', fg: '#6ee7b7' },
      { bg: 'rgba(16,185,129,0.28)', bd: '#34d399', fg: '#a7f3d0' },
    ];
    const c = colors[Math.min(5, Math.max(0, num))];
    return `<span style="display:inline-block;padding:2px 7px;border-radius:4px;font-family:monospace;font-size:9.5px;font-weight:800;background:${c.bg};border:1px solid ${c.bd};color:${c.fg};">STAGE ${num}/5 · ${escHtml(name)}</span>`;
  }

  function renderOperationalLadderHtml(src) {
    const op = src?.operationalStage || {
      currentStage: 'REGISTERED_IDLE',
      stageNumber: 0,
      stages: {},
      stageLimitationNote: 'Register and open a stream to begin.',
    };
    const steps = [
      { num: 1, key: 'playerEmbedded', label: '1. PLAYER EMBEDDED' },
      { num: 2, key: 'videoPlaying', label: '2. VIDEO PLAYING' },
      { num: 3, key: 'visualAcquisitionActive', label: '3. VISUAL ACQUISITION ACTIVE' },
      { num: 4, key: 'frameProcessingSuccessful', label: '4. FRAME PROCESSING OK' },
      { num: 5, key: 'observationsValidated', label: '5. OBSERVATIONS VALIDATED' },
    ];
    return `
      <div id="vofiOperationalLadderBox" style="margin-bottom:12px;padding:10px;border-radius:7px;background:rgba(2,6,23,0.72);border:1px solid rgba(56,189,248,0.35);">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <div style="font-family:monospace;font-size:10.5px;font-weight:800;color:#e2e8f0;">
            OPERATIONAL STATUS LADDER · ${escHtml(displaySourceName(src))}
          </div>
          ${operationalStagePill(op)}
        </div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:6px;">
          ${steps
            .map((st) => {
              const reached = Boolean(op.stages?.[st.key]);
              return `
                <div style="padding:6px 8px;border-radius:5px;font-family:monospace;font-size:9.5px;font-weight:700;background:${
                  reached ? 'rgba(16,185,129,0.16)' : 'rgba(15,23,42,0.7)'
                };border:1px solid ${
                  reached ? 'rgba(52,211,153,0.55)' : 'rgba(148,163,184,0.2)'
                };color:${reached ? '#6ee7b7' : '#64748b'};">
                  ${reached ? '✓' : '○'} ${st.label}
                </div>`;
            })
            .join('')}
        </div>
        <div style="margin-top:8px;font-size:10.5px;color:#fde68a;line-height:1.45;">
          ${escHtml(op.stageLimitationNote)}
        </div>
      </div>
    `;
  }

  function updateOperationalLadderDom(src) {
    if (!src || src.sourceId !== state.activeObservatorySourceId) return;
    const el = document.getElementById('vofiOperationalLadderBox');
    if (el) {
      el.outerHTML = renderOperationalLadderHtml(src);
    }
    updateHeaderPill();
  }

  function renderTabBar() {
    const bar = document.getElementById('vofiTabBar');
    if (!bar) return;
    bar.innerHTML = TABS.map((t) => {
      const active = state.activeTab === t.id;
      return `<button type="button" data-vofi-tab="${t.id}" style="padding:6px 10px;border-radius:6px;font-size:11px;font-weight:700;cursor:pointer;border:1px solid ${
        active ? 'rgba(56,189,248,0.8)' : 'rgba(148,163,184,0.24)'
      };background:${active ? 'rgba(56,189,248,0.18)' : 'rgba(15,23,42,0.58)'};color:${
        active ? '#e0f2fe' : '#94a3b8'
      };">${escHtml(t.label)}</button>`;
    }).join('');
    bar.querySelectorAll('[data-vofi-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.getAttribute('data-vofi-tab');
        render();
      });
    });
  }

  // =========================================================================
  // TAB 1: SOURCE MANAGER
  // =========================================================================
  function renderSourceManagerTab() {
    const snap = state.snapshot;
    const sources = snap?.sources || [];
    const apiConfigured = Boolean(snap?.capabilities?.youtubeDataApiConfigured);
    const geminiReady = Boolean(snap?.capabilities?.geminiVisionOcrAvailable);

    return `
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px;margin-bottom:14px;">
        <div style="padding:12px;border-radius:8px;background:rgba(10,18,34,0.85);border:1px solid rgba(56,189,248,0.32);">
          <div style="font-weight:800;color:#7dd3fc;margin-bottom:6px;font-size:12px;">Register YouTube Bookmap Livestream / Channel</div>
          <p style="margin:0 0 10px 0;font-size:10.5px;color:#94a3b8;line-height:1.45;">
            Paste any real YouTube livestream URL, video ID, channel URL, or @handle. GDF validates YouTube-only hosts, fetches official metadata, and keeps every source in <b>PENDING_REVIEW</b> until you manually approve it.
          </p>
          <div style="display:grid;gap:7px;">
            <input id="vofiRegUrl" type="text" placeholder="https://www.youtube.com/watch?v=... or /live/... or @channel" style="width:100%;box-sizing:border-box;padding:7px 9px;border-radius:5px;border:1px solid rgba(148,163,184,0.32);background:#070f1d;color:#f1f5f9;font-size:11px;" />
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
              <input id="vofiRegCustomName" type="text" placeholder="Custom Name (e.g. Gold GC Bookmap)" style="padding:7px 9px;border-radius:5px;border:1px solid rgba(148,163,184,0.32);background:#070f1d;color:#f1f5f9;font-size:11px;" />
              <input id="vofiRegInstrument" type="text" value="XAUUSD / GC" placeholder="Instrument (e.g. GC, BTCUSDT)" style="padding:7px 9px;border-radius:5px;border:1px solid rgba(148,163,184,0.32);background:#070f1d;color:#f1f5f9;font-size:11px;" />
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
              <select id="vofiRegProfile" style="padding:7px 8px;border-radius:5px;border:1px solid rgba(148,163,184,0.32);background:#070f1d;color:#f1f5f9;font-size:11px;">
                <option value="BOOKMAP" selected>Bookmap (Heatmap + Bubbles)</option>
                <option value="AUTO">Auto-Detect Visual Platform</option>
                <option value="SIERRA_CHART">Sierra Chart</option>
                <option value="ATAS">ATAS</option>
                <option value="DOM_DISPLAY">DOM Display</option>
                <option value="FOOTPRINT_CHART">Footprint Chart</option>
              </select>
              <select id="vofiRegInterval" style="padding:7px 8px;border-radius:5px;border:1px solid rgba(148,163,184,0.32);background:#070f1d;color:#f1f5f9;font-size:11px;">
                <option value="2000">Sample every 2s</option>
                <option value="3000" selected>Sample every 3s</option>
                <option value="5000">Sample every 5s</option>
                <option value="10000">Sample every 10s</option>
              </select>
            </div>
            <button type="button" id="vofiBtnRegister" style="padding:8px 12px;border-radius:6px;border:1px solid rgba(56,189,248,0.65);background:rgba(56,189,248,0.22);color:#e0f2fe;font-weight:800;cursor:pointer;font-size:11px;">
              + Register YouTube Source
            </button>
          </div>
        </div>

        <div style="padding:12px;border-radius:8px;background:rgba(10,18,34,0.85);border:1px solid rgba(148,163,184,0.24);">
          <div style="font-weight:800;color:#cbd5e1;margin-bottom:6px;font-size:12px;">Capability Status &amp; Public YouTube Search</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;font-family:monospace;font-size:10px;">
            <span style="padding:2px 6px;border-radius:4px;background:${geminiReady ? 'rgba(16,185,129,0.16)' : 'rgba(245,158,11,0.16)'};border:1px solid ${geminiReady ? '#10b981' : '#f59e0b'};color:${geminiReady ? '#6ee7b7' : '#fde68a'};">
              Gemini Vision Bookmap OCR: ${geminiReady ? 'READY (gemini-4-hydrogen)' : 'UNAVAILABLE'}
            </span>
            <span style="padding:2px 6px;border-radius:4px;background:${apiConfigured ? 'rgba(16,185,129,0.16)' : 'rgba(148,163,184,0.14)'};border:1px solid ${apiConfigured ? '#10b981' : '#64748b'};color:${apiConfigured ? '#6ee7b7' : '#cbd5e1'};">
              YouTube Data API v3: ${apiConfigured ? 'CONFIGURED' : 'OEMBED / ATOM FALLBACK'}
            </span>
          </div>
          <div style="display:flex;gap:6px;margin-bottom:6px;">
            <input id="vofiSearchQuery" type="text" value="Gold GC Bookmap live" placeholder="Search public live streams..." style="flex:1;padding:6px 8px;border-radius:5px;border:1px solid rgba(148,163,184,0.3);background:#070f1d;color:#f1f5f9;font-size:11px;" />
            <button type="button" id="vofiBtnSearch" style="padding:6px 10px;border-radius:5px;border:1px solid rgba(56,189,248,0.5);background:rgba(56,189,248,0.15);color:#7dd3fc;font-weight:700;cursor:pointer;font-size:11px;">Search</button>
          </div>
          ${
            state.searchResult
              ? state.searchResult.supported
                ? `<div style="max-height:130px;overflow-y:auto;display:grid;gap:5px;">
                    ${(state.searchResult.results || [])
                      .map(
                        (r) => `
                        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding:5px 7px;border-radius:5px;background:rgba(15,23,42,0.8);border:1px solid rgba(148,163,184,0.18);font-size:10.5px;">
                          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escHtml(r.title)}</span>
                          <button type="button" data-vofi-quick-reg="${escHtml(r.sourceUrl)}" style="padding:3px 7px;border-radius:4px;border:1px solid rgba(56,189,248,0.5);background:rgba(56,189,248,0.18);color:#e0f2fe;font-size:10px;cursor:pointer;">Add</button>
                        </div>`,
                      )
                      .join('')}
                   </div>`
                : `<div style="padding:7px;border-radius:5px;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.35);color:#fde68a;font-size:10px;line-height:1.4;">${escHtml(
                    state.searchResult.limitationReason || 'YouTube Data API v3 search unavailable.',
                  )}</div>`
              : `<div style="font-size:10px;color:#94a3b8;line-height:1.4;">Direct YouTube URL registration works immediately with official oEmbed &amp; Atom feeds even without a YouTube Data API key.</div>`
          }
        </div>
      </div>

      <div style="font-weight:800;color:#e2e8f0;margin-bottom:8px;font-size:12px;">Registered YouTube Sources (${sources.length})</div>
      ${
        sources.length === 0
          ? `<div style="padding:14px;border-radius:8px;background:rgba(15,23,42,0.6);border:1px dashed rgba(148,163,184,0.3);color:#94a3b8;text-align:center;">
              No YouTube streams registered yet. Paste a real YouTube Bookmap livestream URL above to begin.
            </div>`
          : `<div style="display:grid;gap:9px;">
              ${sources
                .map((src) => {
                  const approved = src.approvalStatus === 'APPROVED';
                  const recentVids = src.metadata?.recentChannelVideos || [];
                  return `
                    <div style="padding:10px 12px;border-radius:8px;background:rgba(10,18,34,0.85);border:1px solid ${
                      !src.enabled
                        ? 'rgba(100,116,139,0.35)'
                        : approved
                          ? 'rgba(16,185,129,0.38)'
                          : 'rgba(245,158,11,0.38)'
                    };opacity:${src.enabled ? '1' : '0.68'};">
                      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap;">
                        <div>
                          <div style="font-weight:800;color:#f1f5f9;font-size:12px;">
                            ${escHtml(displaySourceName(src))}
                            ${
                              src.customName && src.metadata?.title && src.customName !== src.metadata.title
                                ? `<span style="font-weight:400;color:#94a3b8;font-size:10.5px;"> · ${escHtml(src.metadata.title)}</span>`
                                : ''
                            }
                          </div>
                          <div style="font-family:monospace;font-size:10px;color:#94a3b8;margin-top:2px;">
                            ${escHtml(src.metadata?.channelTitle || 'Channel unknown')} · ${escHtml(src.declaredInstrument || 'Unassigned instrument')} · Profile: ${escHtml(src.preferredPlatformProfile)} · Frames: ${src.diagnostics?.framesIngested || 0}
                          </div>
                        </div>
                        <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;">
                          ${liveStatusBadge(src.metadata?.liveBroadcastStatus)}
                          ${operationalStagePill(src.operationalStage)}
                          <span style="padding:2px 6px;border-radius:4px;font-family:monospace;font-size:9.5px;font-weight:700;background:${
                            approved ? 'rgba(16,185,129,0.16)' : 'rgba(245,158,11,0.16)'
                          };border:1px solid ${approved ? '#10b981' : '#f59e0b'};color:${
                            approved ? '#6ee7b7' : '#fde68a'
                          };">${escHtml(src.approvalStatus)}</span>
                        </div>
                      </div>
                      <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                        ${
                          !approved
                            ? `<button type="button" data-vofi-approve="${escHtml(src.sourceId)}" style="padding:4px 9px;border-radius:5px;border:1px solid rgba(16,185,129,0.6);background:rgba(16,185,129,0.2);color:#6ee7b7;font-size:10.5px;font-weight:700;cursor:pointer;">✓ Approve Source</button>`
                            : ''
                        }
                        ${
                          src.embedUrl
                            ? `<button type="button" data-vofi-open-obs="${escHtml(src.sourceId)}" style="padding:4px 9px;border-radius:5px;border:1px solid rgba(56,189,248,0.6);background:rgba(56,189,248,0.2);color:#e0f2fe;font-size:10.5px;font-weight:700;cursor:pointer;">▶ Open in Observatory</button>`
                            : ''
                        }
                        <button type="button" data-vofi-toggle-monitor="${escHtml(src.sourceId)}" style="padding:4px 8px;border-radius:5px;border:1px solid rgba(148,163,184,0.35);background:${
                          src.selectedForMonitoring ? 'rgba(168,85,247,0.2)' : 'rgba(15,23,42,0.7)'
                        };color:${src.selectedForMonitoring ? '#e9d5ff' : '#94a3b8'};font-size:10px;cursor:pointer;">
                          ${src.selectedForMonitoring ? '★ Monitored' : '☆ Select to Monitor'}
                        </button>
                        <button type="button" data-vofi-toggle-enabled="${escHtml(src.sourceId)}" style="padding:4px 8px;border-radius:5px;border:1px solid rgba(148,163,184,0.3);background:rgba(15,23,42,0.7);color:#cbd5e1;font-size:10px;cursor:pointer;">
                          ${src.enabled ? 'Disable' : 'Enable'}
                        </button>
                        <button type="button" data-vofi-refresh-status="${escHtml(src.sourceId)}" style="padding:4px 8px;border-radius:5px;border:1px solid rgba(148,163,184,0.3);background:rgba(15,23,42,0.7);color:#7dd3fc;font-size:10px;cursor:pointer;">
                          ↻ Check Status
                        </button>
                        <button type="button" data-vofi-delete="${escHtml(src.sourceId)}" style="padding:4px 8px;border-radius:5px;border:1px solid rgba(255,61,90,0.45);background:rgba(255,61,90,0.14);color:#ff9aa8;font-size:10px;cursor:pointer;">
                          Remove
                        </button>
                      </div>
                      ${
                        recentVids.length > 0
                          ? `<div style="margin-top:8px;padding-top:7px;border-top:1px solid rgba(148,163,184,0.15);">
                              <div style="font-size:10px;color:#7dd3fc;font-weight:700;margin-bottom:4px;">Recent Videos from Channel Atom Feed (click to register playable stream):</div>
                              <div style="display:flex;gap:5px;flex-wrap:wrap;">
                                ${recentVids
                                  .slice(0, 5)
                                  .map(
                                    (rv) => `<button type="button" data-vofi-quick-reg="${escHtml(rv.sourceUrl)}" style="padding:3px 7px;border-radius:4px;border:1px solid rgba(56,189,248,0.35);background:rgba(15,23,42,0.8);color:#cbd5e1;font-size:10px;cursor:pointer;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">+ ${escHtml(rv.title)}</button>`,
                                  )
                                  .join('')}
                              </div>
                            </div>`
                          : ''
                      }
                    </div>
                  `;
                })
                .join('')}
            </div>`
      }
    `;
  }

  // =========================================================================
  // Reusable Panel 14 Live Screen Capture + Gemini Live Console &
  // Pending Observations / GDF Visual Ingestion Gateway Components
  // =========================================================================
  function renderPanel14LiveScreenConsoleHtml() {
    const caps = detectRuntimeCaptureCapabilities();
    const isActive = state.liveCaptureState === 'ACTIVE';
    const isPaused = state.liveCaptureState === 'PAUSED';
    const isRunning = isActive || isPaused || state.liveCaptureState === 'REQUESTING_PERMISSION';
    const hasStream = Boolean(state.liveCaptureStream);
    const geminiConfigured = Boolean(state.snapshot?.capabilities?.geminiLiveApiConfigured);

    return `
      <div style="padding:12px;border-radius:8px;background:linear-gradient(180deg,rgba(7,16,32,0.95),rgba(10,18,34,0.95));border:1px solid rgba(16,185,129,0.42);margin-bottom:14px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <div>
            <div style="font-weight:800;color:#6ee7b7;font-size:12.5px;letter-spacing:0.3px;">
              Panel 14 · Desktop Live Screen Capture (<code>getDisplayMedia</code>) &amp; Gemini Live Visual Intelligence
            </div>
            <div style="font-size:10.5px;color:#94a3b8;margin-top:2px;">
              Capture any user-authorized Browser Tab, Browser Window, or Entire Screen over HTTPS and stream JPEG frames to server-brokered <code>${escHtml(state.liveGeminiModel || 'gemini-4-live')}</code>. All observations stay isolated in <b>PENDING_REVIEW</b> until you approve them.
            </div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;font-family:monospace;font-size:9.5px;">
            <span style="padding:3px 7px;border-radius:4px;background:${caps.desktopLiveCaptureLikelySupported ? 'rgba(16,185,129,0.16)' : 'rgba(245,158,11,0.16)'};border:1px solid ${caps.desktopLiveCaptureLikelySupported ? '#10b981' : '#f59e0b'};color:${caps.desktopLiveCaptureLikelySupported ? '#6ee7b7' : '#fde68a'};">
              ${escHtml(caps.browserName)} · ${caps.isMobile ? 'MOBILE (UNSUPPORTED)' : caps.isSecureContext ? 'HTTPS READY' : 'REQUIRES HTTPS'}
            </span>
            <span style="padding:3px 7px;border-radius:4px;background:${geminiConfigured ? 'rgba(56,189,248,0.16)' : 'rgba(244,63,94,0.16)'};border:1px solid ${geminiConfigured ? '#38bdf8' : '#f43f5e'};color:${geminiConfigured ? '#7dd3fc' : '#fda4af'};">
              Gemini Live API: ${geminiConfigured ? 'SERVER READY' : 'KEY MISSING'}
            </span>
          </div>
        </div>

        <div style="padding:8px 10px;border-radius:6px;background:${caps.isMobile || caps.inIframe ? 'rgba(245,158,11,0.12)' : 'rgba(16,185,129,0.08)'};border:1px solid ${caps.isMobile || caps.inIframe ? 'rgba(245,158,11,0.4)' : 'rgba(16,185,129,0.3)'};color:${caps.isMobile || caps.inIframe ? '#fde68a' : '#a7f3d0'};font-size:10.5px;line-height:1.45;margin-bottom:10px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <span><b>Device &amp; Browser Status:</b> ${escHtml(caps.guidanceEn)}</span>
          ${
            caps.inIframe
              ? `<a href="${escHtml(window.location.href)}" target="_blank" rel="noopener noreferrer" style="padding:5px 10px;border-radius:5px;background:rgba(56,189,248,0.22);border:1px solid rgba(56,189,248,0.65);color:#ffffff;font-weight:800;font-size:10.5px;text-decoration:none;white-space:nowrap;">Open Standalone Desktop Tab ↗</a>`
              : ''
          }
        </div>

        <div id="vofiP14LiveErrorBanner" style="display:${state.liveRateLimitNotice || state.liveErrorMsg ? 'block' : 'none'};margin-bottom:9px;padding:7px 10px;border-radius:5px;background:rgba(244,63,94,0.14);border:1px solid rgba(244,63,94,0.5);color:#fda4af;font-family:monospace;font-size:10.5px;">
          ${escHtml(state.liveRateLimitNotice || state.liveErrorMsg)}
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px;">
          <button type="button" id="vofiP14BtnLiveStart" ${isRunning || !caps.desktopLiveCaptureLikelySupported ? 'disabled' : ''} style="padding:8px 13px;border-radius:6px;border:1px solid rgba(16,185,129,0.75);background:linear-gradient(135deg,#059669,#0284c7);color:#ffffff;font-weight:800;font-size:11px;cursor:pointer;opacity:${isRunning || !caps.desktopLiveCaptureLikelySupported ? '0.45' : '1'};">
            ● Start Live Screen Capture &amp; Gemini Live
          </button>
          <button type="button" id="vofiP14BtnLivePause" ${!isActive ? 'disabled' : ''} style="padding:8px 11px;border-radius:6px;border:1px solid rgba(245,158,11,0.65);background:rgba(245,158,11,0.18);color:#fde68a;font-weight:800;font-size:11px;cursor:pointer;opacity:${!isActive ? '0.45' : '1'};">
            ⏸ Pause
          </button>
          <button type="button" id="vofiP14BtnLiveResume" ${!isPaused ? 'disabled' : ''} style="padding:8px 11px;border-radius:6px;border:1px solid rgba(56,189,248,0.65);background:rgba(56,189,248,0.18);color:#e0f2fe;font-weight:800;font-size:11px;cursor:pointer;opacity:${!isPaused ? '0.45' : '1'};">
            ▶ Resume
          </button>
          <button type="button" id="vofiP14BtnLiveStop" ${!isRunning && !hasStream ? 'disabled' : ''} style="padding:8px 11px;border-radius:6px;border:1px solid rgba(244,63,94,0.65);background:rgba(244,63,94,0.18);color:#fda4af;font-weight:800;font-size:11px;cursor:pointer;opacity:${!isRunning && !hasStream ? '0.45' : '1'};">
            ■ Stop &amp; Release Tracks
          </button>

          <label style="display:inline-flex;align-items:center;gap:5px;font-size:10.5px;color:#cbd5e1;margin-left:auto;">
            <span>Surface:</span>
            <select id="vofiP14SurfacePrefSel" style="padding:5px 7px;border-radius:5px;border:1px solid rgba(148,163,184,0.35);background:#070f1d;color:#f1f5f9;font-size:10.5px;">
              <option value="any" ${state.liveSurfacePreference === 'any' ? 'selected' : ''}>Any (Tab / Window / Screen)</option>
              <option value="browser" ${state.liveSurfacePreference === 'browser' ? 'selected' : ''}>Browser Tab</option>
              <option value="window" ${state.liveSurfacePreference === 'window' ? 'selected' : ''}>Browser Window</option>
              <option value="monitor" ${state.liveSurfacePreference === 'monitor' ? 'selected' : ''}>Entire Screen</option>
            </select>
          </label>

          <label style="display:inline-flex;align-items:center;gap:5px;font-size:10.5px;color:#cbd5e1;">
            <span>Capture Frequency:</span>
            <select id="vofiP14LiveIntervalSel" style="padding:5px 7px;border-radius:5px;border:1px solid rgba(148,163,184,0.35);background:#070f1d;color:#f1f5f9;font-size:10.5px;">
              ${[1000, 2000, 3000, 5000, 10000, 15000]
                .map(
                  (ms) =>
                    `<option value="${ms}" ${Number(state.liveIntervalMs) === ms ? 'selected' : ''}>Every ${ms / 1000}s${ms === 1000 ? ' (1 FPS Max)' : ''}</option>`,
                )
                .join('')}
            </select>
          </label>
        </div>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:6px;font-family:monospace;font-size:10px;margin-bottom:${hasStream ? '10px' : '0'};">
          <div style="padding:6px 8px;border-radius:5px;background:rgba(15,23,42,0.8);border:1px solid rgba(51,65,85,0.6);">
            <div style="color:#64748b;font-size:9px;">CAPTURE STATUS</div>
            <div id="vofiP14LiveCaptureState" style="font-weight:800;color:${isActive ? '#34d399' : isPaused ? '#fbbf24' : '#94a3b8'};">${escHtml(state.liveCaptureState)}</div>
          </div>
          <div style="padding:6px 8px;border-radius:5px;background:rgba(15,23,42,0.8);border:1px solid rgba(51,65,85,0.6);">
            <div style="color:#64748b;font-size:9px;">SHARED SURFACE &amp; RESOLUTION</div>
            <div id="vofiP14LiveSurfaceInfo" style="color:#e2e8f0;">${state.liveSurfaceType ? escHtml(formatSurfaceTypeLabel(state.liveSurfaceType) + (state.liveResolution ? ' · ' + state.liveResolution : '')) : 'No active MediaStream'}</div>
          </div>
          <div style="padding:6px 8px;border-radius:5px;background:rgba(15,23,42,0.8);border:1px solid rgba(51,65,85,0.6);">
            <div style="color:#64748b;font-size:9px;">GEMINI LIVE CONNECTION</div>
            <div id="vofiP14LiveGeminiState" style="font-weight:800;color:${state.liveGeminiState === 'CONNECTED' ? '#34d399' : '#94a3b8'};">${escHtml(state.liveGeminiState)} (${escHtml(state.liveGeminiModel || 'gemini-4-live')})</div>
          </div>
          <div style="padding:6px 8px;border-radius:5px;background:rgba(15,23,42,0.8);border:1px solid rgba(51,65,85,0.6);">
            <div style="color:#64748b;font-size:9px;">FRAME TRANSMISSION COUNTERS</div>
            <div id="vofiP14LiveCounters" style="color:#7dd3fc;">${state.liveFramesSent} sent · ${state.liveFramesAcked} acked · ${state.liveObsAccepted} obs · ${state.liveFramesDropped} dropped · ${state.liveObsQuarantined} quar</div>
          </div>
          <div style="padding:6px 8px;border-radius:5px;background:rgba(15,23,42,0.8);border:1px solid rgba(51,65,85,0.6);">
            <div style="color:#64748b;font-size:9px;">LAST ACKED FRAME / SHA-256</div>
            <div id="vofiP14LiveLastFrame" style="color:#e2e8f0;">${state.liveLastFrameAtIso ? escHtml(fmtTimeShort(state.liveLastFrameAtIso) + (state.liveLastEvidenceId ? ' · ' + state.liveLastEvidenceId.slice(0, 14) : '')) : 'None sent yet'}</div>
          </div>
        </div>

        <video id="vofiP14LivePreviewVideo" autoplay muted playsinline style="width:100%;max-height:220px;background:#020617;border-radius:6px;border:1px solid rgba(56,189,248,0.35);display:${hasStream ? 'block' : 'none'};"></video>
      </div>
    `;
  }

  function renderStructuredObservationCardHtml(obs, showReviewButtons = true) {
    const ep = obs.epistemicSeparation || {};
    const liq = obs.visibleLiquidityInfo || {};
    const price = obs.observedPriceInfo || {};
    const reviewStatus = obs.reviewStatus || 'PENDING_REVIEW';
    const statusColor =
      reviewStatus === 'APPROVED' ? '#34d399' : reviewStatus === 'REJECTED' ? '#f87171' : '#fbbf24';
    const mathInf =
      Array.isArray(ep.mathematicalInference) && ep.mathematicalInference.length > 0
        ? ep.mathematicalInference
        : ['No GDF mathematical inference attached yet (awaiting independent GDF candle cross-check).'];
    const unknownInfo = [
      ...(ep.indeterminableAndLimitations || []),
      ...(obs.unreadableRegions || []).map((r) => `Unreadable region: ${r}`),
      ...(obs.limitations || []),
    ].filter((v, idx, arr) => v && arr.indexOf(v) === idx);

    return `
      <div style="padding:10px;border-radius:7px;background:rgba(10,18,34,0.92);border:1px solid ${reviewStatus === 'APPROVED' ? 'rgba(16,185,129,0.42)' : reviewStatus === 'REJECTED' ? 'rgba(244,63,94,0.35)' : 'rgba(245,158,11,0.42)'};margin-bottom:9px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;font-family:monospace;font-size:10px;margin-bottom:6px;">
          <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;">
            <span style="padding:2px 6px;border-radius:4px;border:1px solid ${statusColor};color:${statusColor};font-weight:800;">${escHtml(reviewStatus)}${obs.ingestedToGdfGateway ? ' · IN GDF GATEWAY' : ''}</span>
            <span style="padding:2px 6px;border-radius:4px;background:rgba(168,85,247,0.16);border:1px solid rgba(168,85,247,0.4);color:#d8b4fe;">${escHtml(obs.sourceType || 'YOUTUBE_LIVESTREAM_CAPTURE')}</span>
            <span style="padding:2px 6px;border-radius:4px;background:rgba(56,189,248,0.14);border:1px solid rgba(56,189,248,0.4);color:#7dd3fc;">${escHtml(obs.recognizedPlatform)}</span>
            <span style="padding:2px 6px;border-radius:4px;background:rgba(245,215,110,0.14);border:1px solid rgba(245,215,110,0.4);color:#f5d76e;">${escHtml(obs.eventType)}</span>
            <span style="padding:2px 6px;border-radius:4px;background:rgba(148,163,184,0.14);color:#e2e8f0;">Inst: ${escHtml(obs.instrumentIdentity || 'UNKNOWN')} (${Math.round((obs.instrumentConfidence || 0) * 100)}%)</span>
            <span style="padding:2px 6px;border-radius:4px;background:rgba(148,163,184,0.14);color:#cbd5e1;">Conf: ${Math.round((obs.confidence || 0) * 100)}%</span>
          </div>
          <span style="color:#94a3b8;">${escHtml(fmtTimeShort(obs.observationTimestampIso))} · Src: ${escHtml(obs.sourceId)}</span>
        </div>

        <div style="font-size:11.5px;color:#f8fafc;margin-bottom:7px;line-height:1.45;">${escHtml(obs.eventDescription)}</div>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:6px;font-family:monospace;font-size:10px;margin-bottom:7px;">
          <div style="padding:6px;border-radius:5px;background:rgba(15,23,42,0.8);border:1px solid rgba(51,65,85,0.5);">
            <div style="color:#94a3b8;font-size:9px;">VISIBLE PRICE &amp; ORDER-BOOK LIQUIDITY</div>
            <div style="color:#f1f5f9;">Price: ${price.currentPriceUsd !== null && price.currentPriceUsd !== undefined ? '$' + escHtml(price.currentPriceUsd) : 'Unreadable (null)'} · Axis: ${escHtml(price.priceScaleSummary || 'N/A')}</div>
            <div style="color:#94a3b8;">Bids: ${(liq.bidZones || []).length} · Asks: ${(liq.askZones || []).length} · Change: ${escHtml(liq.restingLiquidityChange || 'NONE_OBSERVED')}</div>
            ${liq.bidAskImbalanceNote ? `<div style="color:#7dd3fc;">Bid/Ask Imbalance: ${escHtml(liq.bidAskImbalanceNote)}</div>` : ''}
            ${liq.largeLiquidityMovementsNote ? `<div style="color:#fde68a;">Large Movements: ${escHtml(liq.largeLiquidityMovementsNote)}</div>` : ''}
            ${liq.absorptionOrExecutionNote ? `<div style="color:#d8b4fe;">Absorption / Execution: ${escHtml(liq.absorptionOrExecutionNote)}</div>` : ''}
          </div>
          <div style="padding:6px;border-radius:5px;background:rgba(15,23,42,0.8);border:1px solid rgba(51,65,85,0.5);">
            <div style="color:#94a3b8;font-size:9px;">UNCERTAINTY, EVIDENCE &amp; PROVENANCE</div>
            <div style="color:#fde68a;">${escHtml(obs.uncertainty)}</div>
            <div style="color:#94a3b8;">GDF Cross-Check: ${escHtml(obs.validationStatus)}</div>
            <div style="color:#64748b;">Evidence: ${escHtml(obs.evidenceRef?.evidenceId || '—')} · SHA256: ${escHtml(String(obs.evidenceRef?.sha256Digest || '').slice(0, 16))}…</div>
            ${obs.reviewedAtIso ? `<div style="color:#6ee7b7;">Reviewed: ${escHtml(fmtTimeShort(obs.reviewedAtIso))} by ${escHtml(obs.reviewedBy || 'operator')}</div>` : ''}
          </div>
        </div>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(195px,1fr));gap:6px;font-size:10px;line-height:1.38;margin-bottom:7px;">
          <div style="padding:6px;border-radius:5px;background:rgba(16,185,129,0.06);border:1px solid rgba(16,185,129,0.28);">
            <strong style="color:#6ee7b7;">1. Directly Observed Visual Info</strong>
            <div>${(ep.directlyObservedVisual || []).length ? ep.directlyObservedVisual.map((x) => '• ' + escHtml(x)).join('<br>') : '—'}</div>
          </div>
          <div style="padding:6px;border-radius:5px;background:rgba(245,158,11,0.06);border:1px solid rgba(245,158,11,0.28);">
            <strong style="color:#fcd34d;">2. AI Interpretation</strong>
            <div>${(ep.inferredMarketInterpretation || []).length ? ep.inferredMarketInterpretation.map((x) => '• ' + escHtml(x)).join('<br>') : 'None inferred'}</div>
          </div>
          <div style="padding:6px;border-radius:5px;background:rgba(56,189,248,0.06);border:1px solid rgba(56,189,248,0.28);">
            <strong style="color:#7dd3fc;">3. Mathematical Inference (GDF)</strong>
            <div>${mathInf.map((x) => '• ' + escHtml(x)).join('<br>')}</div>
          </div>
          <div style="padding:6px;border-radius:5px;background:rgba(244,63,94,0.06);border:1px solid rgba(244,63,94,0.28);">
            <strong style="color:#fda4af;">4. Unknown / Unavailable Info</strong>
            <div>${unknownInfo.map((x) => '• ' + escHtml(x)).join('<br>')}</div>
          </div>
        </div>

        ${
          showReviewButtons && reviewStatus === 'PENDING_REVIEW'
            ? `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;padding-top:6px;border-top:1px solid rgba(148,163,184,0.16);">
                <button type="button" data-vofi-review-obs="${escHtml(obs.observationId)}" data-vofi-review-decision="APPROVED" data-vofi-approve-source="true" style="padding:6px 11px;border-radius:5px;border:1px solid rgba(16,185,129,0.7);background:rgba(16,185,129,0.22);color:#6ee7b7;font-weight:800;font-size:10.5px;cursor:pointer;">✓ Approve Source &amp; Send to GDF Ingestion Gateway</button>
                <button type="button" data-vofi-review-obs="${escHtml(obs.observationId)}" data-vofi-review-decision="REJECTED" style="padding:6px 11px;border-radius:5px;border:1px solid rgba(244,63,94,0.6);background:rgba(244,63,94,0.16);color:#fda4af;font-weight:800;font-size:10.5px;cursor:pointer;">✕ Reject Observation</button>
                <span style="font-size:9.5px;color:#94a3b8;">Isolated until explicitly approved. Never auto-promotes into GDF scientific models.</span>
              </div>`
            : ''
        }
      </div>
    `;
  }

  function renderPendingAndGatewaySectionHtml(maxItems = 8) {
    const snap = state.snapshot;
    const pending = snap?.pendingObservations || [];
    const gateway = snap?.gdfVisualIngestionGateway || {
      gatewayName: 'GDF_VISUAL_RESEARCH_INGESTION_GATEWAY',
      pendingReviewCount: pending.length,
      approvedIngestedCount: 0,
      rejectedCount: 0,
      autoPromotedToScientificModels: false,
      productionMathMutated: false,
      records: [],
    };
    const gwRecords = gateway.records || [];

    return `
      <div style="padding:12px;border-radius:8px;background:rgba(10,18,34,0.92);border:1px solid rgba(245,158,11,0.38);margin-top:12px;margin-bottom:12px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <div>
            <div style="font-weight:800;color:#fde68a;font-size:12px;">
              Pending Visual Observations Isolation Area (${pending.length} Awaiting Explicit Review)
            </div>
            <div style="font-size:10px;color:#94a3b8;">
              Every screen-derived Gemini Live observation starts isolated in <code>PENDING_REVIEW</code>. Approve explicitly to transfer into <code>GDF_VISUAL_RESEARCH_INGESTION_GATEWAY</code>, or Reject to permanently exclude.
            </div>
          </div>
          <div style="font-family:monospace;font-size:10px;color:#cbd5e1;">
            Pending: <b style="color:#fbbf24;">${gateway.pendingReviewCount}</b> · Approved Gateway: <b style="color:#6ee7b7;">${gateway.approvedIngestedCount}</b> · Rejected: <b style="color:#fca5a5;">${gateway.rejectedCount}</b>
          </div>
        </div>
        ${
          pending.length === 0
            ? `<div style="padding:10px;border-radius:6px;background:rgba(15,23,42,0.7);color:#94a3b8;font-size:10.5px;">No pending visual observations waiting for review. Start Live Screen Capture above to acquire real Gemini Live observations.</div>`
            : pending.slice(0, maxItems).map((o) => renderStructuredObservationCardHtml(o, true)).join('')
        }
      </div>

      <div style="padding:12px;border-radius:8px;background:rgba(10,18,34,0.92);border:1px solid rgba(16,185,129,0.42);margin-bottom:12px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <div>
            <div style="font-weight:800;color:#6ee7b7;font-size:12px;">
              Designated GDF Visual Research Ingestion Gateway (<code>${escHtml(gateway.gatewayName)}</code>)
            </div>
            <div style="font-size:10px;color:#94a3b8;">
              Contains ONLY user-approved visual observations with full provenance &amp; timestamps. <code>autoPromotedToScientificModels = ${String(gateway.autoPromotedToScientificModels)}</code> · <code>productionMathMutated = ${String(gateway.productionMathMutated)}</code>.
            </div>
          </div>
          <span style="padding:3px 8px;border-radius:4px;font-family:monospace;font-size:10px;font-weight:800;background:rgba(16,185,129,0.16);border:1px solid #10b981;color:#6ee7b7;">
            ${gateway.approvedIngestedCount} APPROVED RECORD(S)
          </span>
        </div>
        ${
          gwRecords.length === 0
            ? `<div style="padding:10px;border-radius:6px;background:rgba(15,23,42,0.7);color:#94a3b8;font-size:10.5px;">No observations have been explicitly approved into the Designated GDF Visual Research Ingestion Gateway yet.</div>`
            : `<div style="display:grid;gap:6px;max-height:320px;overflow-y:auto;">
                ${gwRecords
                  .slice(0, maxItems)
                  .map(
                    (rec) => `
                  <div style="padding:8px 10px;border-radius:6px;background:rgba(15,23,42,0.85);border-left:3px solid #10b981;font-size:10.5px;">
                    <div style="display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;font-family:monospace;font-size:9.5px;color:#94a3b8;">
                      <span><b style="color:#6ee7b7;">${escHtml(rec.gatewayRecordId)}</b> · ${escHtml(rec.sourceType)} · ${escHtml(rec.observation?.eventType || '')} · Inst: ${escHtml(rec.observation?.instrumentIdentity || 'UNKNOWN')}</span>
                      <span>Approved: ${escHtml(fmtTimeShort(rec.approvedAtIso))} by ${escHtml(rec.approvedBy)}</span>
                    </div>
                    <div style="color:#f1f5f9;margin-top:3px;">${escHtml(rec.observation?.eventDescription || '')}</div>
                    <div style="font-family:monospace;font-size:9px;color:#64748b;margin-top:3px;">
                      Source: ${escHtml(rec.sourceId)} · Evidence SHA256: ${escHtml(String(rec.observation?.evidenceRef?.sha256Digest || '').slice(0, 16))}… · Auto-Promoted: false · Production Math Mutated: false
                    </div>
                  </div>`,
                  )
                  .join('')}
              </div>`
        }
      </div>
    `;
  }

  // =========================================================================
  // TAB 1: LIVE SCREEN CAPTURE & LIVESTREAM OBSERVATORY
  // =========================================================================
  function renderObservatoryTab() {
    const sources = (state.snapshot?.sources || []).filter((s) => s.enabled);
    const playableSources = sources.filter((s) => s.embedUrl || s.sourceKind === 'USER_UPLOADED_VIDEO');
    const activeSrc =
      sources.find((s) => s.sourceId === state.activeObservatorySourceId) || playableSources[0] || sources[0] || null;
    if (activeSrc) state.activeObservatorySourceId = activeSrc.sourceId;

    const caps = detectRuntimeCaptureCapabilities();
    const isCapturing = Boolean(state.captureStream);
    const geminiReady = Boolean(state.snapshot?.capabilities?.geminiVisionOcrAvailable);

    if (!activeSrc) {
      return `
        ${renderPanel14LiveScreenConsoleHtml()}
        ${renderPendingAndGatewaySectionHtml(5)}
        <div style="padding:14px;border-radius:8px;background:rgba(15,23,42,0.65);border:1px dashed rgba(148,163,184,0.3);color:#94a3b8;text-align:center;">
          You can start Desktop Live Screen Capture directly above (a screen-capture source will be registered automatically), or register a YouTube Bookmap livestream in <b>2. Source Manager</b>.
        </div>`;
    }

    const monitoredGrid = playableSources.filter((s) => s.selectedForMonitoring && s.embedUrl).slice(0, 4);
    const playersToShow = monitoredGrid.length > 0 ? monitoredGrid : activeSrc.embedUrl ? [activeSrc] : [];

    return `
      ${renderPanel14LiveScreenConsoleHtml()}
      ${renderPendingAndGatewaySectionHtml(4)}
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px;">
        <label style="font-size:11px;color:#94a3b8;font-weight:700;">Active Observed Stream:</label>
        <select id="vofiObsSourceSelect" style="flex:1;min-width:220px;padding:6px 9px;border-radius:5px;border:1px solid rgba(56,189,248,0.45);background:#070f1d;color:#f1f5f9;font-size:11px;">
          ${sources
            .map(
              (s) =>
                `<option value="${escHtml(s.sourceId)}" ${s.sourceId === activeSrc.sourceId ? 'selected' : ''}>${escHtml(
                  displaySourceName(s),
                )} [${escHtml(s.approvalStatus)} · Stage ${s.operationalStage?.stageNumber ?? 0}/5]</option>`,
            )
            .join('')}
        </select>
        <label style="display:inline-flex;align-items:center;gap:5px;font-size:10.5px;color:#cbd5e1;">
          <span>Embed:</span>
          <select id="vofiObsEmbedModeSelect" style="padding:5px 7px;border-radius:5px;border:1px solid rgba(56,189,248,0.45);background:#070f1d;color:#f1f5f9;font-size:10.5px;">
            <option value="standard" ${(window.gdfYouTubeEmbedHelper?.getMode?.() || 'standard') === 'standard' ? 'selected' : ''}>Standard (youtube.com)</option>
            <option value="nocookie" ${(window.gdfYouTubeEmbedHelper?.getMode?.() || 'standard') === 'nocookie' ? 'selected' : ''}>Privacy (nocookie)</option>
          </select>
        </label>
        ${
          activeSrc.approvalStatus !== 'APPROVED'
            ? `<button type="button" data-vofi-approve="${escHtml(activeSrc.sourceId)}" style="padding:6px 10px;border-radius:5px;border:1px solid rgba(16,185,129,0.65);background:rgba(16,185,129,0.22);color:#6ee7b7;font-size:11px;font-weight:800;cursor:pointer;">✓ Approve Now</button>`
            : ''
        }
      </div>

      ${renderOperationalLadderHtml(activeSrc)}

      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(310px,1fr));gap:12px;margin-bottom:14px;">
        ${playersToShow
          .map(
            (ps) => `
          <div style="padding:10px;border-radius:8px;background:rgba(10,18,34,0.9);border:1px solid ${
            ps.sourceId === activeSrc.sourceId ? 'rgba(56,189,248,0.65)' : 'rgba(148,163,184,0.22)'
          };">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:6px;flex-wrap:wrap;">
              <div style="font-weight:800;font-size:11.5px;color:#f1f5f9;">${escHtml(displaySourceName(ps))}</div>
              ${liveStatusBadge(ps.metadata?.liveBroadcastStatus)}
            </div>
            <div style="position:relative;width:100%;aspect-ratio:16/9;background:#020617;border-radius:6px;overflow:hidden;border:1px solid rgba(148,163,184,0.2);">
              <div id="vofi-yt-player-${escHtml(ps.sourceId)}" style="width:100%;height:100%;"></div>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-top:7px;flex-wrap:wrap;">
              <div style="display:flex;gap:5px;flex-wrap:wrap;">
                <button type="button" data-vofi-yt-play="${escHtml(ps.sourceId)}" style="padding:3px 8px;border-radius:4px;border:1px solid rgba(56,189,248,0.45);background:rgba(56,189,248,0.16);color:#e0f2fe;font-size:10px;cursor:pointer;">▶ Play</button>
                <button type="button" data-vofi-yt-pause="${escHtml(ps.sourceId)}" style="padding:3px 8px;border-radius:4px;border:1px solid rgba(148,163,184,0.35);background:rgba(15,23,42,0.7);color:#cbd5e1;font-size:10px;cursor:pointer;">⏸ Pause</button>
                <button type="button" data-vofi-yt-mute="${escHtml(ps.sourceId)}" style="padding:3px 8px;border-radius:4px;border:1px solid rgba(148,163,184,0.35);background:rgba(15,23,42,0.7);color:#cbd5e1;font-size:10px;cursor:pointer;">🔇 Mute</button>
                <button type="button" data-vofi-yt-open-external="${escHtml(ps.youtubeVideoId || '')}" style="padding:3px 8px;border-radius:4px;border:1px solid rgba(16,185,129,0.5);background:rgba(16,185,129,0.14);color:#6ee7b7;font-size:10px;font-weight:700;cursor:pointer;">Open on YouTube ↗</button>
                <button type="button" data-vofi-yt-diag="${escHtml(ps.youtubeVideoId || '')}" style="padding:3px 8px;border-radius:4px;border:1px solid rgba(245,215,110,0.45);background:rgba(245,215,110,0.12);color:#fde68a;font-size:10px;cursor:pointer;">A/B Embed Test</button>
              </div>
              <span style="font-family:monospace;font-size:9.5px;color:#94a3b8;">
                Player: ${escHtml(ps.playerState?.playerStatus || 'UNLOADED')} (${escHtml(window.gdfYouTubeEmbedHelper?.getMode?.() || 'standard')}) · Frames: ${ps.diagnostics?.framesIngested || 0}
              </span>
            </div>
          </div>`,
          )
          .join('')}
      </div>

      <div style="padding:12px;border-radius:8px;background:rgba(10,18,34,0.92);border:1px solid rgba(56,189,248,0.4);">
        <div style="font-weight:800;color:#7dd3fc;font-size:12px;margin-bottom:6px;">
          Authorized Visual Acquisition Controls (Zero Iframe Scraping)
        </div>
        <div style="padding:7px 9px;border-radius:6px;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.35);color:#fde68a;font-size:10.5px;line-height:1.45;margin-bottom:10px;">
          <b>Platform Reality:</b> ${escHtml(caps.guidanceEn)}
        </div>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px;margin-bottom:10px;">
          <div style="padding:9px;border-radius:6px;background:rgba(15,23,42,0.75);border:1px solid rgba(148,163,184,0.2);">
            <div style="font-weight:700;color:#e2e8f0;font-size:11px;margin-bottom:6px;">A. Live Screen / Tab Capture (Desktop)</div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">
              ${
                !isCapturing
                  ? `<button type="button" id="vofiBtnStartScreenCapture" ${
                      activeSrc.approvalStatus !== 'APPROVED' || !caps.hasGetDisplayMedia ? 'disabled' : ''
                    } style="padding:7px 11px;border-radius:5px;border:1px solid rgba(16,185,129,0.7);background:rgba(16,185,129,0.22);color:#6ee7b7;font-weight:800;font-size:11px;cursor:pointer;opacity:${
                      activeSrc.approvalStatus !== 'APPROVED' || !caps.hasGetDisplayMedia ? '0.45' : '1'
                    };">▶ Start Authorized Screen Capture</button>`
                  : `<button type="button" id="vofiBtnStopScreenCapture" style="padding:7px 11px;border-radius:5px;border:1px solid rgba(255,61,90,0.7);background:rgba(255,61,90,0.22);color:#ff9aa8;font-weight:800;font-size:11px;cursor:pointer;">■ Stop Observation</button>
                     <button type="button" id="vofiBtnCaptureNow" style="padding:7px 10px;border-radius:5px;border:1px solid rgba(56,189,248,0.65);background:rgba(56,189,248,0.2);color:#e0f2fe;font-weight:700;font-size:11px;cursor:pointer;">Capture Frame Now</button>`
              }
            </div>
            <video id="vofiScreenCapturePreview" autoplay muted playsinline style="width:100%;max-height:135px;background:#020617;border-radius:5px;border:1px solid rgba(148,163,184,0.2);display:${
              isCapturing ? 'block' : 'none'
            };"></video>
            ${
              !isCapturing
                ? `<div style="font-size:10px;color:#94a3b8;">When you click Start, your browser asks you to pick the tab/window displaying the YouTube Bookmap player.</div>`
                : ''
            }
          </div>

          <div style="padding:9px;border-radius:6px;background:rgba(15,23,42,0.75);border:1px solid rgba(56,189,248,0.28);">
            <div style="font-weight:700;color:#7dd3fc;font-size:11px;margin-bottom:6px;">B. Authorized Real Frame Upload / Paste (Mobile Android &amp; Desktop)</div>
            <p style="margin:0 0 7px 0;font-size:10px;color:#94a3b8;line-height:1.4;">
              Take 1 or more screenshots of the live Bookmap stream (or press <b>Ctrl+V</b> anywhere in this panel) to run real Bookmap recognition + temporal liquidity tracking across successive frames.
            </p>
            <input id="vofiFrameUploadInput" type="file" accept="image/png,image/jpeg,image/webp" multiple style="width:100%;font-size:10.5px;color:#cbd5e1;margin-bottom:6px;" />
            <button type="button" id="vofiBtnUploadFrames" ${
              activeSrc.approvalStatus !== 'APPROVED' ? 'disabled' : ''
            } style="width:100%;padding:6px 10px;border-radius:5px;border:1px solid rgba(56,189,248,0.6);background:rgba(56,189,248,0.2);color:#e0f2fe;font-weight:800;font-size:10.5px;cursor:pointer;opacity:${
              activeSrc.approvalStatus !== 'APPROVED' ? '0.45' : '1'
            };">
              Analyze Selected Real Frame(s)
            </button>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px;padding-top:8px;border-top:1px solid rgba(148,163,184,0.16);font-size:10.5px;">
          <div>
            <label style="color:#94a3b8;display:block;margin-bottom:3px;">Sampling Interval</label>
            <select id="vofiCaptureIntervalSel" style="width:100%;padding:5px 7px;border-radius:4px;border:1px solid rgba(148,163,184,0.3);background:#070f1d;color:#f1f5f9;font-size:10.5px;">
              ${[1500, 2000, 3000, 5000, 10000, 15000]
                .map(
                  (ms) =>
                    `<option value="${ms}" ${Number(state.captureIntervalMs) === ms ? 'selected' : ''}>Every ${(ms / 1000).toFixed(1)}s</option>`,
                )
                .join('')}
            </select>
          </div>
          <div>
            <label style="color:#94a3b8;display:block;margin-bottom:3px;">ROI Crop (X% / Y% / W% / H%)</label>
            <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:3px;">
              <input id="vofiRoiX" type="number" min="0" max="90" value="${state.captureRoi.x}" title="ROI X%" style="padding:4px;border-radius:4px;border:1px solid rgba(148,163,184,0.3);background:#070f1d;color:#f1f5f9;font-size:10px;" />
              <input id="vofiRoiY" type="number" min="0" max="90" value="${state.captureRoi.y}" title="ROI Y%" style="padding:4px;border-radius:4px;border:1px solid rgba(148,163,184,0.3);background:#070f1d;color:#f1f5f9;font-size:10px;" />
              <input id="vofiRoiW" type="number" min="10" max="100" value="${state.captureRoi.w}" title="ROI W%" style="padding:4px;border-radius:4px;border:1px solid rgba(148,163,184,0.3);background:#070f1d;color:#f1f5f9;font-size:10px;" />
              <input id="vofiRoiH" type="number" min="10" max="100" value="${state.captureRoi.h}" title="ROI H%" style="padding:4px;border-radius:4px;border:1px solid rgba(148,163,184,0.3);background:#070f1d;color:#f1f5f9;font-size:10px;" />
            </div>
          </div>
          <div>
            <label style="color:#94a3b8;display:block;margin-bottom:3px;">Optional Price Axis Bounds (Top / Bot)</label>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;">
              <input id="vofiCalibTop" type="number" step="0.1" value="${escHtml(state.captureCalibTop)}" placeholder="Auto OCR" style="padding:4px 6px;border-radius:4px;border:1px solid rgba(148,163,184,0.3);background:#070f1d;color:#f1f5f9;font-size:10px;" />
              <input id="vofiCalibBottom" type="number" step="0.1" value="${escHtml(state.captureCalibBottom)}" placeholder="Auto OCR" style="padding:4px 6px;border-radius:4px;border:1px solid rgba(148,163,184,0.3);background:#070f1d;color:#f1f5f9;font-size:10px;" />
            </div>
          </div>
          <div style="display:flex;flex-direction:column;justify-content:center;gap:4px;">
            <label style="display:flex;align-items:center;gap:6px;color:#e2e8f0;cursor:pointer;">
              <input id="vofiVisionOcrToggle" type="checkbox" ${state.captureEnableVisionOcr && geminiReady ? 'checked' : ''} ${!geminiReady ? 'disabled' : ''} />
              <span>Gemini Vision Bookmap OCR</span>
            </label>
            <span style="font-size:9.5px;color:#94a3b8;">Extracts regions, price ticks, liquidity zones &amp; bubbles from real frames.</span>
          </div>
        </div>
      </div>
    `;
  }

  // =========================================================================
  // TAB 3: VISUAL INTELLIGENCE (Annotated Frame + Bookmap Structured Output)
  // =========================================================================
  function renderVisualIntelligenceTab() {
    const snap = state.snapshot;
    const sources = snap?.sources || [];
    const latestMap = snap?.latestFrameBySource || {};
    const activeId = state.intelligenceSourceId || state.activeObservatorySourceId || sources[0]?.sourceId || '';
    const activeSrc = sources.find((s) => s.sourceId === activeId) || null;
    const latestFrame = activeId ? latestMap[activeId] : null;
    const rec = latestFrame?.recognition || null;
    const streamObs = (snap?.recentObservations || []).filter((o) => o.sourceId === activeId).slice(0, 12);

    return `
      ${renderPendingAndGatewaySectionHtml(12)}
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px;">
        <label style="font-size:11px;color:#94a3b8;font-weight:700;">Inspect Stream:</label>
        <select id="vofiIntelSourceSelect" style="flex:1;min-width:220px;padding:6px 9px;border-radius:5px;border:1px solid rgba(56,189,248,0.45);background:#070f1d;color:#f1f5f9;font-size:11px;">
          ${sources
            .map(
              (s) =>
                `<option value="${escHtml(s.sourceId)}" ${s.sourceId === activeId ? 'selected' : ''}>${escHtml(
                  displaySourceName(s),
                )} (${s.diagnostics?.framesIngested || 0} frames)</option>`,
            )
            .join('')}
        </select>
        ${activeSrc ? operationalStagePill(activeSrc.operationalStage) : ''}
      </div>

      ${
        !latestFrame || !rec
          ? `<div style="padding:16px;border-radius:8px;background:rgba(15,23,42,0.65);border:1px dashed rgba(148,163,184,0.3);color:#94a3b8;text-align:center;">
              No visual frames have been captured for this source yet. Open <b>2. Livestream Observatory</b> and start Authorized Screen Capture (Desktop) or upload real Bookmap screenshots (Mobile/Desktop).
            </div>`
          : `
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px;margin-bottom:12px;">
              <div style="padding:10px;border-radius:8px;background:rgba(10,18,34,0.9);border:1px solid rgba(56,189,248,0.35);">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:7px;">
                  <div style="font-weight:800;color:#7dd3fc;font-size:11.5px;">Latest Captured Frame (Annotated)</div>
                  <div style="display:flex;gap:8px;font-size:10px;color:#cbd5e1;">
                    <label><input type="checkbox" id="vofiOvRegions" ${state.overlayShowRegions ? 'checked' : ''} /> Regions</label>
                    <label><input type="checkbox" id="vofiOvBands" ${state.overlayShowBands ? 'checked' : ''} /> Liquidity</label>
                    <label><input type="checkbox" id="vofiOvBubbles" ${state.overlayShowBubbles ? 'checked' : ''} /> Bubbles</label>
                  </div>
                </div>
                <canvas id="vofiAnnotatedFrameCanvas" style="width:100%;height:auto;border-radius:6px;border:1px solid rgba(148,163,184,0.25);background:#020617;display:block;"></canvas>
                <div style="margin-top:6px;font-family:monospace;font-size:9.5px;color:#94a3b8;display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px;">
                  <span>Captured: ${escHtml(fmtTimeShort(latestFrame.capturedAtIso))} · Method: ${escHtml(latestFrame.captureMethod)}</span>
                  <span>Evidence SHA-256: ${escHtml(String(latestFrame.evidenceRef?.sha256Digest || '').slice(0, 16))}… (${latestFrame.evidenceRef?.width}×${latestFrame.evidenceRef?.height})</span>
                </div>
              </div>

              <div style="padding:10px;border-radius:8px;background:rgba(10,18,34,0.9);border:1px solid rgba(148,163,184,0.24);">
                <div style="font-weight:800;color:#e2e8f0;font-size:11.5px;margin-bottom:8px;">Recognized Bookmap / Order-Flow Telemetry</div>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;font-family:monospace;font-size:10.5px;margin-bottom:9px;">
                  <div style="padding:6px;border-radius:5px;background:rgba(15,23,42,0.8);">
                    <div style="color:#94a3b8;font-size:9px;">PLATFORM PROFILE</div>
                    <div style="color:#6ee7b7;font-weight:800;">${escHtml(rec.recognizedPlatform)} (${Math.round(rec.recognitionConfidence * 100)}%)</div>
                  </div>
                  <div style="padding:6px;border-radius:5px;background:rgba(15,23,42,0.8);">
                    <div style="color:#94a3b8;font-size:9px;">INSTRUMENT / CURRENT PRICE</div>
                    <div style="color:#f1f5f9;font-weight:800;">${escHtml(rec.detectedInstrumentText || activeSrc?.declaredInstrument || 'Unidentified')} · ${
                      rec.observedCurrentPriceUsd !== null && rec.observedCurrentPriceUsd !== undefined
                        ? '$' + fmtNum(rec.observedCurrentPriceUsd)
                        : 'null'
                    }</div>
                  </div>
                  <div style="padding:6px;border-radius:5px;background:rgba(15,23,42,0.8);">
                    <div style="color:#94a3b8;font-size:9px;">CALIBRATED PRICE SCALE</div>
                    <div style="color:#fde68a;">${
                      rec.calibratedPriceTop !== null
                        ? `$${fmtNum(rec.calibratedPriceBottom)} – $${fmtNum(rec.calibratedPriceTop)}`
                        : 'Uncalibrated (null)'
                    }</div>
                  </div>
                  <div style="padding:6px;border-radius:5px;background:rgba(15,23,42,0.8);">
                    <div style="color:#94a3b8;font-size:9px;">OCR / VISION ENGINE</div>
                    <div style="color:#7dd3fc;">${escHtml(rec.ocrMethod)} ${rec.visionModelUsed ? `(${escHtml(rec.visionModelUsed)})` : ''}</div>
                  </div>
                </div>

                <div style="font-weight:700;color:#fde68a;font-size:10.5px;margin-bottom:4px;">Extracted Visible Liquidity Zones (${rec.liquidityBands?.length || 0})</div>
                ${
                  (rec.liquidityBands || []).length === 0
                    ? `<div style="font-size:10px;color:#94a3b8;margin-bottom:8px;">No strong horizontal heatmap liquidity zones detected in this frame.</div>`
                    : `<div style="max-height:140px;overflow-y:auto;margin-bottom:8px;">
                        <table style="width:100%;border-collapse:collapse;font-family:monospace;font-size:10px;">
                          <thead>
                            <tr style="color:#94a3b8;border-bottom:1px solid rgba(148,163,184,0.2);text-align:left;">
                              <th style="padding:3px;">Side</th>
                              <th style="padding:3px;">Price</th>
                              <th style="padding:3px;">Visible Size</th>
                              <th style="padding:3px;">Intensity</th>
                              <th style="padding:3px;">Epistemic Source</th>
                            </tr>
                          </thead>
                          <tbody>
                            ${rec.liquidityBands
                              .map(
                                (b) => `
                              <tr style="border-bottom:1px solid rgba(148,163,184,0.1);">
                                <td style="padding:3px;color:${b.polarityGuess === 'ASK_RESISTANCE' ? '#fb923c' : b.polarityGuess === 'BID_SUPPORT' ? '#22d3ee' : '#fde68a'};">${escHtml(b.polarityGuess)}</td>
                                <td style="padding:3px;color:#f1f5f9;">${b.estimatedPrice !== null ? '$' + fmtNum(b.estimatedPrice) : 'null (y=' + b.normalizedY.toFixed(2) + ')'}</td>
                                <td style="padding:3px;color:#a7f3d0;">${escHtml(b.visibleSizeLabel || '—')}</td>
                                <td style="padding:3px;">${Math.round(b.intensity * 100)}%</td>
                                <td style="padding:3px;color:#94a3b8;">${escHtml(b.extractionSource || 'CV_EXTRACTED')}</td>
                              </tr>`,
                              )
                              .join('')}
                          </tbody>
                        </table>
                      </div>`
                }

                <div style="font-weight:700;color:#cbd5e1;font-size:10.5px;margin-bottom:4px;">Epistemic Breakdown &amp; Explicit Limitations</div>
                <div style="display:grid;gap:4px;font-size:10px;line-height:1.4;">
                  <div style="color:#6ee7b7;"><b>Directly Visible:</b> ${escHtml((rec.epistemicBreakdown?.directlyVisibleItems || []).join(' • ') || 'None')}</div>
                  <div style="color:#7dd3fc;"><b>CV Extracted:</b> ${escHtml((rec.epistemicBreakdown?.cvExtractedItems || []).join(' • ') || 'None')}</div>
                  <div style="color:#d8b4fe;"><b>Model Inferred:</b> ${escHtml((rec.epistemicBreakdown?.modelInferredItems || []).join(' • ') || 'None')}</div>
                  <div style="color:#fca5a5;"><b>Limitations / Indeterminable:</b> ${escHtml(
                    [...(rec.extractionLimitations || []), ...(rec.epistemicBreakdown?.indeterminableItems || [])]
                      .filter((v, i, arr) => arr.indexOf(v) === i)
                      .join(' • ') || 'Standard video-pixel observation limits apply.',
                  )}</div>
                </div>
              </div>
            </div>

            <div style="padding:10px;border-radius:8px;background:rgba(10,18,34,0.85);border:1px solid rgba(148,163,184,0.2);">
              <div style="font-weight:800;color:#e2e8f0;font-size:11px;margin-bottom:6px;">Recent Temporal Events Detected on This Stream (${streamObs.length})</div>
              ${
                streamObs.length === 0
                  ? `<div style="font-size:10.5px;color:#94a3b8;">No events recorded yet.</div>`
                  : `<div style="display:grid;gap:5px;">
                      ${streamObs
                        .map(
                          (o) => `
                        <div style="padding:6px 8px;border-radius:5px;background:rgba(15,23,42,0.75);border-left:3px solid ${
                          o.epistemicKind === 'DIRECT_VISUAL_OBSERVATION' ? '#38bdf8' : '#c084fc'
                        };font-size:10.5px;">
                          <div style="display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;font-family:monospace;font-size:9.5px;color:#94a3b8;">
                            <span><b style="color:#f1f5f9;">${escHtml(o.eventType)}</b> · ${escHtml(o.epistemicKind)} · Conf ${Math.round(o.interpretationConfidence * 100)}%</span>
                            <span>${escHtml(fmtTimeShort(o.captureTimestampIso))} · GDF: ${escHtml(o.validationStatus)}</span>
                          </div>
                          <div style="color:#dbe7f6;margin-top:2px;">${escHtml(o.summaryEn)}</div>
                        </div>`,
                        )
                        .join('')}
                    </div>`
              }
            </div>
          `
      }
    `;
  }

  // =========================================================================
  // TAB 4: OBSERVATION HISTORY & HISTORICAL RECORDINGS
  // =========================================================================
  function renderHistoryTab() {
    const snap = state.snapshot;
    const allObs = snap?.recentObservations || [];
    const filtered = allObs.filter((o) => {
      if (state.eventFilterKind === 'DIRECT') return o.epistemicKind === 'DIRECT_VISUAL_OBSERVATION';
      if (state.eventFilterKind === 'RECONSTRUCTED') return o.epistemicKind === 'RECONSTRUCTED_INTERPRETATION';
      if (state.eventFilterKind === 'ALIGNED') return o.validationStatus === 'ALIGNED_WITH_GDF';
      return true;
    });
    const sessions = snap?.historicalSessions || [];

    return `
      <div style="padding:10px;border-radius:8px;background:rgba(10,18,34,0.88);border:1px solid rgba(56,189,248,0.3);margin-bottom:12px;">
        <div style="font-weight:800;color:#7dd3fc;font-size:11.5px;margin-bottom:6px;">Analyze Eligible Local / Phone Screen-Recording Video (Phase 4)</div>
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:6px;align-items:end;">
          <div>
            <label style="font-size:10px;color:#94a3b8;display:block;margin-bottom:2px;">Recording File (.mp4 / .webm)</label>
            <input id="vofiHistFile" type="file" accept="video/mp4,video/webm,video/quicktime" style="width:100%;font-size:10px;color:#cbd5e1;" />
          </div>
          <div>
            <label style="font-size:10px;color:#94a3b8;display:block;margin-bottom:2px;">Session Title</label>
            <input id="vofiHistTitle" type="text" placeholder="e.g. Gold Bookmap NY Open Recording" style="width:100%;box-sizing:border-box;padding:5px 7px;border-radius:4px;border:1px solid rgba(148,163,184,0.3);background:#070f1d;color:#f1f5f9;font-size:10.5px;" />
          </div>
          <div>
            <label style="font-size:10px;color:#94a3b8;display:block;margin-bottom:2px;">Interval (sec) / Max Frames</label>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;">
              <input id="vofiHistInterval" type="number" min="1" max="60" value="5" style="padding:5px;border-radius:4px;border:1px solid rgba(148,163,184,0.3);background:#070f1d;color:#f1f5f9;font-size:10.5px;" />
              <input id="vofiHistMaxFrames" type="number" min="1" max="20" value="6" style="padding:5px;border-radius:4px;border:1px solid rgba(148,163,184,0.3);background:#070f1d;color:#f1f5f9;font-size:10.5px;" />
            </div>
          </div>
          <button type="button" id="vofiBtnRunHistorical" ${state.historicalSamplingBusy ? 'disabled' : ''} style="padding:7px 10px;border-radius:5px;border:1px solid rgba(56,189,248,0.6);background:rgba(56,189,248,0.2);color:#e0f2fe;font-weight:800;font-size:10.5px;cursor:pointer;">
            ${state.historicalSamplingBusy ? 'Sampling...' : '▶ Sample & Analyze Recording'}
          </button>
        </div>
        ${
          sessions.length > 0
            ? `<div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap;">
                ${sessions
                  .slice(0, 6)
                  .map(
                    (sess) => `
                  <div style="padding:5px 8px;border-radius:5px;background:rgba(15,23,42,0.8);border:1px solid rgba(148,163,184,0.22);font-size:10px;display:flex;gap:6px;align-items:center;">
                    <span><b>${escHtml(sess.title)}</b> (${sess.frameCount}f / ${sess.observationCount}obs · ${escHtml(sess.modelVersionUsed)})</span>
                    <button type="button" data-vofi-reprocess="${escHtml(sess.sessionId)}" style="padding:2px 6px;border-radius:4px;border:1px solid rgba(168,85,247,0.5);background:rgba(168,85,247,0.18);color:#e9d5ff;font-size:9.5px;cursor:pointer;">Reprocess v1.1</button>
                  </div>`,
                  )
                  .join('')}
              </div>`
            : ''
        }
      </div>

      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
        <div style="font-weight:800;color:#e2e8f0;font-size:12px;">Timestamped Observation Log (${filtered.length} / ${allObs.length})</div>
        <div style="display:flex;gap:5px;flex-wrap:wrap;">
          ${[
            ['ALL', 'All'],
            ['DIRECT', 'Direct Visual'],
            ['RECONSTRUCTED', 'Reconstructed'],
            ['ALIGNED', 'GDF Aligned'],
          ]
            .map(
              ([k, lbl]) =>
                `<button type="button" data-vofi-filter="${k}" style="padding:3px 8px;border-radius:4px;font-size:10px;cursor:pointer;border:1px solid ${
                  state.eventFilterKind === k ? '#38bdf8' : 'rgba(148,163,184,0.3)'
                };background:${state.eventFilterKind === k ? 'rgba(56,189,248,0.2)' : 'rgba(15,23,42,0.7)'};color:${
                  state.eventFilterKind === k ? '#e0f2fe' : '#94a3b8'
                };">${lbl}</button>`,
            )
            .join('')}
        </div>
      </div>

      ${
        filtered.length === 0
          ? `<div style="padding:14px;border-radius:8px;background:rgba(15,23,42,0.6);color:#94a3b8;text-align:center;">No observations match this filter yet.</div>`
          : `<div style="display:grid;gap:6px;max-height:420px;overflow-y:auto;">
              ${filtered
                .slice(0, 60)
                .map(
                  (o) => `
                <div style="padding:8px 10px;border-radius:6px;background:rgba(10,18,34,0.88);border-left:3px solid ${
                  o.epistemicKind === 'DIRECT_VISUAL_OBSERVATION' ? '#38bdf8' : '#c084fc'
                };font-size:10.5px;">
                  <div style="display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;font-family:monospace;font-size:9.5px;color:#94a3b8;">
                    <span><b style="color:#f1f5f9;">${escHtml(o.eventType)}</b> · ${escHtml(o.platformRecognition)} · ${escHtml(o.epistemicKind)}</span>
                    <span>${escHtml(fmtTimeShort(o.captureTimestampIso))} · Price: ${
                      o.numericalExtraction?.estimatedPriceUsd !== null ? '$' + fmtNum(o.numericalExtraction.estimatedPriceUsd) : 'null'
                    } · GDF: ${escHtml(o.validationStatus)}</span>
                  </div>
                  <div style="color:#dbe7f6;margin-top:3px;line-height:1.4;">${escHtml(o.summaryEn)}</div>
                  <div style="font-family:monospace;font-size:9px;color:#64748b;margin-top:3px;">
                    Evidence: ${escHtml(o.originalEvidenceRef?.evidenceId || '—')} · SHA256: ${escHtml(
                      String(o.originalEvidenceRef?.sha256Digest || '').slice(0, 14),
                    )}… ${
                      o.originalEvidenceRef?.storedFilePath
                        ? `· <a href="${escHtml(resolveVofiUrl('/api/vofi/evidence/' + encodeURIComponent(o.originalEvidenceRef.storedFilePath)))}" target="_blank" rel="noopener noreferrer" style="color:#7dd3fc;">Open Frame Image</a>`
                        : ''
                    }
                  </div>
                </div>`,
                )
                .join('')}
            </div>`
      }
    `;
  }

  // =========================================================================
  // TAB 5: DIAGNOSTICS & EVIDENCE ARCHIVE
  // =========================================================================
  function renderDiagnosticsTab() {
    const snap = state.snapshot;
    const ru = snap?.resourceUsage || {};
    const sources = snap?.sources || [];
    const evidence = snap?.evidenceArchive || [];
    const caps = detectRuntimeCaptureCapabilities();

    return `
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:8px;margin-bottom:12px;font-family:monospace;">
        <div style="padding:8px;border-radius:6px;background:rgba(15,23,42,0.8);border:1px solid rgba(148,163,184,0.2);">
          <div style="font-size:9px;color:#94a3b8;">TOTAL SOURCES</div>
          <div style="font-size:15px;font-weight:800;color:#f1f5f9;">${ru.totalSources || 0}</div>
        </div>
        <div style="padding:8px;border-radius:6px;background:rgba(15,23,42,0.8);border:1px solid rgba(148,163,184,0.2);">
          <div style="font-size:9px;color:#94a3b8;">ACTIVE VISUAL STREAMS</div>
          <div style="font-size:15px;font-weight:800;color:#6ee7b7;">${ru.activeVisualStreams || 0} / ${ru.limits?.maxConcurrentVisualStreams || 4}</div>
        </div>
        <div style="padding:8px;border-radius:6px;background:rgba(15,23,42,0.8);border:1px solid rgba(148,163,184,0.2);">
          <div style="font-size:9px;color:#94a3b8;">STORED OBSERVATIONS</div>
          <div style="font-size:15px;font-weight:800;color:#7dd3fc;">${ru.totalObservationsStored || 0}</div>
        </div>
        <div style="padding:8px;border-radius:6px;background:rgba(15,23,42,0.8);border:1px solid rgba(148,163,184,0.2);">
          <div style="font-size:9px;color:#94a3b8;">EVIDENCE ARTIFACTS</div>
          <div style="font-size:15px;font-weight:800;color:#fde68a;">${ru.totalEvidenceFiles || 0}</div>
        </div>
      </div>

      <div style="padding:9px;border-radius:7px;background:rgba(10,18,34,0.85);border:1px solid rgba(148,163,184,0.22);margin-bottom:12px;font-size:10.5px;">
        <div style="font-weight:800;color:#7dd3fc;margin-bottom:4px;">Runtime Environment Compatibility</div>
        <div style="color:#cbd5e1;line-height:1.45;">
          Device Type: <b>${caps.isMobile ? 'Mobile Browser / PWA' : 'Desktop Browser'}</b> ·
          Embedded IFrame Context: <b>${caps.inIframe ? 'Yes' : 'No (Top-Level)'}</b> ·
          <code>getDisplayMedia()</code>: <b>${caps.hasGetDisplayMedia ? 'Exposed' : 'Not Supported by Browser'}</b> ·
          Authorized Image Frame Upload: <b>Supported</b> ·
          Local Video Sampler: <b>Supported</b>
        </div>
      </div>

      <div style="font-weight:800;color:#e2e8f0;font-size:11.5px;margin-bottom:6px;">Per-Source Operational Health</div>
      <div style="overflow-x:auto;margin-bottom:12px;">
        <table style="width:100%;border-collapse:collapse;font-family:monospace;font-size:10px;">
          <thead>
            <tr style="color:#94a3b8;border-bottom:1px solid rgba(148,163,184,0.22);text-align:left;">
              <th style="padding:4px;">Source</th>
              <th style="padding:4px;">Stage</th>
              <th style="padding:4px;">Capture Path</th>
              <th style="padding:4px;">Frames OK/Err</th>
              <th style="padding:4px;">Avg Latency</th>
              <th style="padding:4px;">Last Error</th>
            </tr>
          </thead>
          <tbody>
            ${sources
              .map(
                (s) => `
              <tr style="border-bottom:1px solid rgba(148,163,184,0.1);">
                <td style="padding:4px;color:#f1f5f9;">${escHtml(displaySourceName(s))}</td>
                <td style="padding:4px;">${operationalStagePill(s.operationalStage)}</td>
                <td style="padding:4px;color:#7dd3fc;">${escHtml(s.captureMethod)}</td>
                <td style="padding:4px;">${s.diagnostics?.framesIngested || 0} / ${s.diagnostics?.framesFailed || 0}</td>
                <td style="padding:4px;">${s.diagnostics?.avgProcessingLatencyMs !== null ? s.diagnostics.avgProcessingLatencyMs + 'ms' : '—'}</td>
                <td style="padding:4px;color:#fca5a5;">${escHtml(s.diagnostics?.lastError || 'None')}</td>
              </tr>`,
              )
              .join('')}
          </tbody>
        </table>
      </div>

      <div style="font-weight:800;color:#e2e8f0;font-size:11.5px;margin-bottom:6px;">Cryptographic Evidence Archive (${evidence.length})</div>
      <div style="display:grid;gap:4px;max-height:220px;overflow-y:auto;font-family:monospace;font-size:10px;">
        ${evidence
          .slice(0, 25)
          .map(
            (ev) => `
          <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:5px 8px;border-radius:4px;background:rgba(15,23,42,0.75);">
            <span>${escHtml(ev.evidenceId)} · ${ev.width}×${ev.height} · ${escHtml(ev.captureMethod)} · SHA256:${escHtml(String(ev.sha256Digest || '').slice(0, 14))}…</span>
            <span>${
              ev.storedFilePath
                ? `<a href="${escHtml(resolveVofiUrl('/api/vofi/evidence/' + encodeURIComponent(ev.storedFilePath)))}" target="_blank" rel="noopener noreferrer" style="color:#7dd3fc;">View Image</a>`
                : 'Feature Digest Only'
            }</span>
          </div>`,
          )
          .join('')}
      </div>
    `;
  }

  // =========================================================================
  // TAB 6: SCIENTIFIC RESEARCH (Observation-Only GDF Integration)
  // =========================================================================
  function renderScientificResearchTab() {
    const sr = state.snapshot?.scientificResearch;
    if (!sr) return `<div style="color:#94a3b8;">Scientific research summary unavailable.</div>`;
    return `
      ${renderPendingAndGatewaySectionHtml(12)}
      <div style="padding:12px;border-radius:8px;background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.38);margin-bottom:12px;">
        <div style="font-weight:800;color:#6ee7b7;font-size:12px;margin-bottom:4px;">
          STRICT OBSERVATION-ONLY SCIENTIFIC INTEGRATION (productionMathMutated = ${String(sr.productionMathMutated)})
        </div>
        <div style="font-size:10.5px;color:#dbe7f6;line-height:1.45;">
          VOFI never overwrites GDF real-data feeds, Bayesian latent state estimates, Mathematical Gamma (γ_M), or Options Gamma (GEX). All visual observations are independently validated against GDF market candles and evaluated causally out-of-sample.
        </div>
      </div>

      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px;margin-bottom:12px;font-family:monospace;">
        <div style="padding:8px;border-radius:6px;background:rgba(15,23,42,0.8);">
          <div style="font-size:9px;color:#94a3b8;">DIRECT / RECONSTRUCTED</div>
          <div style="font-size:14px;font-weight:800;color:#7dd3fc;">${sr.directObservationsCount} / ${sr.reconstructedInterpretationsCount}</div>
        </div>
        <div style="padding:8px;border-radius:6px;background:rgba(15,23,42,0.8);">
          <div style="font-size:9px;color:#94a3b8;">VALIDATED / ALIGNED</div>
          <div style="font-size:14px;font-weight:800;color:#6ee7b7;">${sr.validatedAgainstGdfCount} / ${sr.alignedWithGdfCount}</div>
        </div>
        <div style="padding:8px;border-radius:6px;background:rgba(15,23,42,0.8);">
          <div style="font-size:9px;color:#94a3b8;">CAUSAL OOS STATUS</div>
          <div style="font-size:11px;font-weight:800;color:#fde68a;">${escHtml(sr.oosSkillEvaluation?.status)}</div>
        </div>
        <div style="padding:8px;border-radius:6px;background:rgba(15,23,42,0.8);">
          <div style="font-size:9px;color:#94a3b8;">RANK IC (N=${sr.oosSkillEvaluation?.sampleSizeN || 0})</div>
          <div style="font-size:14px;font-weight:800;color:#f1f5f9;">${fmtNum(sr.oosSkillEvaluation?.rankIc, 4)}</div>
        </div>
      </div>

      <div style="padding:10px;border-radius:7px;background:rgba(10,18,34,0.85);border:1px solid rgba(148,163,184,0.22);font-size:10.5px;line-height:1.5;">
        <div style="color:#fde68a;margin-bottom:6px;">${escHtml(sr.oosSkillEvaluation?.noteEn)}</div>
        <div style="color:#cbd5e1;margin-bottom:4px;"><b>Mathematical Gamma Cross-Ref:</b> ${escHtml(sr.integrationHooks?.mathematicalGammaCrossRefNote)}</div>
        <div style="color:#cbd5e1;margin-bottom:6px;"><b>Options Gamma Cross-Ref:</b> ${escHtml(sr.integrationHooks?.optionsGammaCrossRefNote)}</div>
        <div style="font-weight:700;color:#7dd3fc;margin-bottom:4px;">Registered Scientific Discovery Hypotheses:</div>
        <ul style="margin:0;padding-left:18px;color:#94a3b8;">
          ${(sr.integrationHooks?.scientificDiscoveryHypothesesRegistered || [])
            .map((h) => `<li>${escHtml(h)}</li>`)
            .join('')}
        </ul>
      </div>
    `;
  }

  // =========================================================================
  // Master Render & Event Binding
  // =========================================================================
  function render() {
    renderTabBar();
    const area = document.getElementById('vofiContentArea');
    if (!area) return;

    if (!state.snapshot) {
      area.innerHTML = `<div style="padding:12px;color:#94a3b8;">Click <b>↻ Sync Observatory</b> to load live YouTube Observatory state.</div>`;
      return;
    }

    if (state.activeTab === 'sources') area.innerHTML = renderSourceManagerTab();
    else if (state.activeTab === 'observatory') area.innerHTML = renderObservatoryTab();
    else if (state.activeTab === 'intelligence') area.innerHTML = renderVisualIntelligenceTab();
    else if (state.activeTab === 'history') area.innerHTML = renderHistoryTab();
    else if (state.activeTab === 'diagnostics') area.innerHTML = renderDiagnosticsTab();
    else if (state.activeTab === 'research') area.innerHTML = renderScientificResearchTab();

    bindRenderedHandlers();

    if (state.activeTab === 'observatory') {
      const sources = (state.snapshot?.sources || []).filter((s) => s.enabled && s.embedUrl);
      const monitored = sources.filter((s) => s.selectedForMonitoring).slice(0, 4);
      const active = sources.find((s) => s.sourceId === state.activeObservatorySourceId);
      const list = monitored.length > 0 ? monitored : active ? [active] : [];
      if (list.length > 0) {
        YouTubePlayerManager.mountPlayers(list);
      }
      const videoEl = document.getElementById('vofiScreenCapturePreview');
      if (videoEl && state.captureStream) {
        videoEl.srcObject = state.captureStream;
        videoEl.play().catch(() => {});
      }
      const livePreview = document.getElementById('vofiP14LivePreviewVideo');
      if (livePreview && state.liveCaptureStream) {
        livePreview.srcObject = state.liveCaptureStream;
        livePreview.play().catch(() => {});
      }
    }

    if (state.activeTab === 'intelligence') {
      const activeId = state.intelligenceSourceId || state.activeObservatorySourceId;
      const latestFrame = activeId ? state.snapshot?.latestFrameBySource?.[activeId] : null;
      if (latestFrame) {
        drawAnnotatedLatestFrameCanvas(latestFrame);
      }
    }
  }

  function bindRenderedHandlers() {
    const area = document.getElementById('vofiContentArea');
    if (!area) return;

    // Register YouTube source
    const btnReg = document.getElementById('vofiBtnRegister');
    if (btnReg) {
      btnReg.addEventListener('click', async () => {
        const input = document.getElementById('vofiRegUrl')?.value?.trim();
        const customName = document.getElementById('vofiRegCustomName')?.value?.trim() || null;
        const declaredInstrument = document.getElementById('vofiRegInstrument')?.value?.trim() || null;
        const preferredPlatformProfile = document.getElementById('vofiRegProfile')?.value || 'BOOKMAP';
        const samplingIntervalMs = Number(document.getElementById('vofiRegInterval')?.value || 3000);
        const urlCheck = validateYouTubeInputClient(input);
        if (!urlCheck.valid) {
          setStatus(urlCheck.error, true);
          return;
        }
        try {
          setStatus('Confirming operator session, validating YouTube source, and fetching metadata...', false);
          const res = await apiJson('/api/vofi/sources/register', {
            method: 'POST',
            body: JSON.stringify({
              input,
              customName,
              declaredInstrument,
              preferredPlatformProfile,
              samplingIntervalMs,
            }),
          });
          state.snapshot = res.snapshot;
          state.activeObservatorySourceId = res.source.sourceId;
          setStatus(
            `Registered "${displaySourceName(res.source)}" (ID: ${res.source.sourceId}, ${res.source.metadata?.provenance}). Approve it to begin observation.`,
            false,
          );
          updateHeaderPill();
          render();
          if (typeof window.gdfVofiRefreshLiveDock === 'function') {
            window.gdfVofiRefreshLiveDock();
          }
        } catch (err) {
          setStatus(
            `Registration failed: ${err.message}`,
            true,
            Boolean(err.isNonJsonTransport),
            Boolean(err.requiresReauth),
          );
        }
      });
    }

    // Search public YouTube streams
    const btnSearch = document.getElementById('vofiBtnSearch');
    if (btnSearch) {
      btnSearch.addEventListener('click', async () => {
        const q = document.getElementById('vofiSearchQuery')?.value?.trim() || '';
        try {
          const res = await apiJson(`/api/vofi/search?q=${encodeURIComponent(q)}&liveOnly=true`);
          state.searchResult = res.search;
          render();
        } catch (err) {
          setStatus(`Search error: ${err.message}`, true);
        }
      });
    }

    // Quick register from search or channel Atom feed
    area.querySelectorAll('[data-vofi-quick-reg]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const url = btn.getAttribute('data-vofi-quick-reg');
        try {
          const res = await apiJson('/api/vofi/sources/register', {
            method: 'POST',
            body: JSON.stringify({ input: url, preferredPlatformProfile: 'BOOKMAP' }),
          });
          state.snapshot = res.snapshot;
          state.activeObservatorySourceId = res.source.sourceId;
          setStatus(`Registered "${displaySourceName(res.source)}". Approve it to activate monitoring.`, false);
          render();
        } catch (err) {
          setStatus(`Quick-register failed: ${err.message}`, true);
        }
      });
    });

    // Approve source
    area.querySelectorAll('[data-vofi-approve]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-vofi-approve');
        try {
          const res = await apiJson(`/api/vofi/sources/${encodeURIComponent(id)}/approve`, {
            method: 'POST',
            body: JSON.stringify({ decision: 'APPROVED', operatorName: 'gdf_operator' }),
          });
          state.snapshot = res.snapshot;
          setStatus(`Approved "${displaySourceName(res.source)}" for authorized visual observation.`, false);
          updateHeaderPill();
          render();
        } catch (err) {
          setStatus(`Approval failed: ${err.message}`, true);
        }
      });
    });

    // Open in Observatory
    area.querySelectorAll('[data-vofi-open-obs]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeObservatorySourceId = btn.getAttribute('data-vofi-open-obs');
        state.activeTab = 'observatory';
        render();
      });
    });

    // Toggle selectedForMonitoring
    area.querySelectorAll('[data-vofi-toggle-monitor]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-vofi-toggle-monitor');
        const src = (state.snapshot?.sources || []).find((s) => s.sourceId === id);
        if (!src) return;
        try {
          const res = await apiJson(`/api/vofi/sources/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ selectedForMonitoring: !src.selectedForMonitoring }),
          });
          state.snapshot = res.snapshot;
          render();
        } catch (err) {
          setStatus(`Update failed: ${err.message}`, true);
        }
      });
    });

    // Toggle enabled
    area.querySelectorAll('[data-vofi-toggle-enabled]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-vofi-toggle-enabled');
        const src = (state.snapshot?.sources || []).find((s) => s.sourceId === id);
        if (!src) return;
        try {
          const res = await apiJson(`/api/vofi/sources/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify({ enabled: !src.enabled }),
          });
          state.snapshot = res.snapshot;
          render();
        } catch (err) {
          setStatus(`Toggle failed: ${err.message}`, true);
        }
      });
    });

    // Refresh live/offline status
    area.querySelectorAll('[data-vofi-refresh-status]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-vofi-refresh-status');
        try {
          setStatus('Checking official YouTube metadata / availability...', false);
          const res = await apiJson(`/api/vofi/sources/${encodeURIComponent(id)}/refresh-status`, {
            method: 'POST',
            body: JSON.stringify({}),
          });
          state.snapshot = res.snapshot;
          setStatus(`Status refreshed: ${res.source.metadata?.liveBroadcastStatus}`, false);
          render();
        } catch (err) {
          setStatus(`Status refresh failed: ${err.message}`, true);
        }
      });
    });

    // Delete source
    area.querySelectorAll('[data-vofi-delete]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-vofi-delete');
        try {
          const res = await apiJson(`/api/vofi/sources/${encodeURIComponent(id)}`, { method: 'DELETE' });
          state.snapshot = res.snapshot;
          setStatus('Source removed from Observatory.', false);
          updateHeaderPill();
          render();
        } catch (err) {
          setStatus(`Remove failed: ${err.message}`, true);
        }
      });
    });

    // Observatory active source selector & player buttons
    const obsSel = document.getElementById('vofiObsSourceSelect');
    if (obsSel) {
      obsSel.addEventListener('change', () => {
        state.activeObservatorySourceId = obsSel.value;
        render();
      });
    }
    const embedModeSel = document.getElementById('vofiObsEmbedModeSelect');
    if (embedModeSel) {
      embedModeSel.addEventListener('change', (e) => {
        const nextMode = e.target.value === 'nocookie' ? 'nocookie' : 'standard';
        if (window.gdfYouTubeEmbedHelper && typeof window.gdfYouTubeEmbedHelper.setMode === 'function') {
          window.gdfYouTubeEmbedHelper.setMode(nextMode);
        } else {
          render();
        }
      });
    }
    area.querySelectorAll('[data-vofi-yt-play]').forEach((b) =>
      b.addEventListener('click', () => YouTubePlayerManager.invoke(b.getAttribute('data-vofi-yt-play'), 'playVideo')),
    );
    area.querySelectorAll('[data-vofi-yt-pause]').forEach((b) =>
      b.addEventListener('click', () => YouTubePlayerManager.invoke(b.getAttribute('data-vofi-yt-pause'), 'pauseVideo')),
    );
    area.querySelectorAll('[data-vofi-yt-mute]').forEach((b) =>
      b.addEventListener('click', () => YouTubePlayerManager.invoke(b.getAttribute('data-vofi-yt-mute'), 'mute')),
    );
    area.querySelectorAll('[data-vofi-yt-open-external]').forEach((b) =>
      b.addEventListener('click', () => {
        const vid = b.getAttribute('data-vofi-yt-open-external');
        if (vid && window.gdfYouTubeEmbedHelper?.openExternalYouTube) {
          window.gdfYouTubeEmbedHelper.openExternalYouTube(vid);
          setStatus(
            'Opened YouTube livestream in your external browser. Click "Start Live Screen Capture & Gemini Live" above to capture that browser window directly.',
            false,
          );
        }
      }),
    );
    area.querySelectorAll('[data-vofi-yt-diag]').forEach((b) =>
      b.addEventListener('click', () => {
        const vid = b.getAttribute('data-vofi-yt-diag');
        const qs = vid ? `?videoId=${encodeURIComponent(vid)}` : '';
        const a = document.createElement('a');
        a.href = `/vofi-youtube-embed-diagnostic.html${qs}`;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        document.body.appendChild(a);
        a.click();
        a.remove();
      }),
    );

    // Panel 14 Native Desktop Live Screen Capture + Gemini Live controls
    document.getElementById('vofiP14BtnLiveStart')?.addEventListener('click', startPanel14LiveScreenCapture);
    document.getElementById('vofiP14BtnLivePause')?.addEventListener('click', pausePanel14LiveScreenCapture);
    document.getElementById('vofiP14BtnLiveResume')?.addEventListener('click', resumePanel14LiveScreenCapture);
    document.getElementById('vofiP14BtnLiveStop')?.addEventListener('click', () => stopPanel14LiveScreenCapture(true));
    document.getElementById('vofiP14SurfacePrefSel')?.addEventListener('change', (e) => {
      state.liveSurfacePreference = e.target.value || 'any';
    });
    document.getElementById('vofiP14LiveIntervalSel')?.addEventListener('change', (e) => {
      const nextMs = Math.max(1000, Math.min(15000, Number(e.target.value) || 2000));
      state.liveIntervalMs = nextMs;
      if (state.liveCaptureTimer && state.liveCaptureState === 'ACTIVE' && state.liveGeminiState === 'CONNECTED') {
        clearInterval(state.liveCaptureTimer);
        state.liveCaptureTimer = setInterval(() => sendOnePanel14LiveFrame(false), nextMs);
      }
    });

    // Pending Observations Approve / Reject review handlers
    area.querySelectorAll('[data-vofi-review-obs]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const obsId = btn.getAttribute('data-vofi-review-obs');
        const decision = btn.getAttribute('data-vofi-review-decision');
        const approveSourceIfNeeded = btn.getAttribute('data-vofi-approve-source') === 'true';
        reviewGeminiLiveObservation(obsId, decision, approveSourceIfNeeded);
      });
    });

    // Screen capture controls & settings (CV Snapshot path)
    document.getElementById('vofiBtnStartScreenCapture')?.addEventListener('click', startAuthorizedScreenCapture);
    document.getElementById('vofiBtnStopScreenCapture')?.addEventListener('click', () => stopAuthorizedScreenCapture(true));
    document.getElementById('vofiBtnCaptureNow')?.addEventListener('click', captureAndIngestOneScreenFrame);
    document.getElementById('vofiBtnUploadFrames')?.addEventListener('click', () => {
      const inp = document.getElementById('vofiFrameUploadInput');
      ingestUploadedImageFiles(inp?.files);
    });

    document.getElementById('vofiCaptureIntervalSel')?.addEventListener('change', (e) => {
      state.captureIntervalMs = Number(e.target.value) || 3000;
    });
    ['X', 'Y', 'W', 'H'].forEach((axis) => {
      document.getElementById(`vofiRoi${axis}`)?.addEventListener('change', (e) => {
        state.captureRoi[axis.toLowerCase()] = Number(e.target.value) || 0;
      });
    });
    document.getElementById('vofiCalibTop')?.addEventListener('change', (e) => {
      state.captureCalibTop = e.target.value;
    });
    document.getElementById('vofiCalibBottom')?.addEventListener('change', (e) => {
      state.captureCalibBottom = e.target.value;
    });
    document.getElementById('vofiVisionOcrToggle')?.addEventListener('change', (e) => {
      state.captureEnableVisionOcr = Boolean(e.target.checked);
    });

    // Visual Intelligence tab controls
    document.getElementById('vofiIntelSourceSelect')?.addEventListener('change', (e) => {
      state.intelligenceSourceId = e.target.value;
      render();
    });
    ['Regions', 'Bands', 'Bubbles'].forEach((k) => {
      document.getElementById(`vofiOv${k}`)?.addEventListener('change', (e) => {
        state[`overlayShow${k}`] = Boolean(e.target.checked);
        const activeId = state.intelligenceSourceId || state.activeObservatorySourceId;
        const lf = activeId ? state.snapshot?.latestFrameBySource?.[activeId] : null;
        if (lf) drawAnnotatedLatestFrameCanvas(lf);
      });
    });

    // History filters & local video sampling
    area.querySelectorAll('[data-vofi-filter]').forEach((b) => {
      b.addEventListener('click', () => {
        state.eventFilterKind = b.getAttribute('data-vofi-filter');
        render();
      });
    });
    document.getElementById('vofiBtnRunHistorical')?.addEventListener('click', () => {
      const file = document.getElementById('vofiHistFile')?.files?.[0];
      const title = document.getElementById('vofiHistTitle')?.value?.trim();
      const intervalSec = Number(document.getElementById('vofiHistInterval')?.value || 5);
      const maxFrames = Number(document.getElementById('vofiHistMaxFrames')?.value || 6);
      sampleLocalHistoricalVideo(file, title, 'XAUUSD / GC', intervalSec, maxFrames);
    });
    area.querySelectorAll('[data-vofi-reprocess]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const sid = btn.getAttribute('data-vofi-reprocess');
        try {
          setStatus('Reprocessing historical session with VOFI-CV-1.1.0-ENHANCED...', false);
          await apiJson(`/api/vofi/historical/sessions/${encodeURIComponent(sid)}/reprocess`, {
            method: 'POST',
            body: JSON.stringify({ targetModelVersion: 'VOFI-CV-1.1.0-ENHANCED' }),
          });
          await fetchSnapshot(true);
          setStatus('Historical session reprocessed successfully.', false);
          render();
        } catch (err) {
          setStatus(`Reprocess failed: ${err.message}`, true);
        }
      });
    });
  }

  // Clipboard paste handler (Ctrl+V real screenshot directly into active Observatory source)
  document.addEventListener('paste', (ev) => {
    const panel = document.getElementById('panelVofiYouTubeObservatory');
    if (!panel || !panel.classList.contains('open')) return;
    if (state.activeTab !== 'observatory' && state.activeTab !== 'intelligence') return;
    const items = ev.clipboardData?.items;
    if (!items) return;
    const imageFiles = [];
    for (let i = 0; i < items.length; i++) {
      if (items[i].type && items[i].type.startsWith('image/')) {
        const f = items[i].getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length > 0) {
      ev.preventDefault();
      ingestUploadedImageFiles(imageFiles);
    }
  });

  // Panel mount & refresh hooks
  function wirePanelBootstrap() {
    const btnRefresh = document.getElementById('btnVofiRefresh');
    if (btnRefresh) {
      btnRefresh.addEventListener('click', () => fetchSnapshot(false));
    }
    const header = document.querySelector('[data-panel="panelVofiYouTubeObservatory"]');
    if (header) {
      header.addEventListener('click', () => {
        setTimeout(() => {
          const panel = document.getElementById('panelVofiYouTubeObservatory');
          const isOpen = Boolean(panel && panel.classList.contains('open'));
          if (isOpen) {
            if (!state.snapshot) fetchSnapshot(false);
          } else {
            // Release all active capture tracks cleanly when Panel 14 collapses
            if (state.liveCaptureStream || state.liveWs) {
              stopPanel14LiveScreenCapture(false);
            }
            if (state.captureStream) {
              stopAuthorizedScreenCapture(false);
            }
          }
        }, 120);
      });
    }

    // Release all active browser/desktop media tracks & WebSocket on page navigation/unload or Electron shutdown
    const releaseAllMediaOnUnload = () => {
      if (state.liveCaptureStream || state.liveWs) {
        stopPanel14LiveScreenCapture(false);
      }
      if (state.captureStream) {
        stopAuthorizedScreenCapture(false);
      }
    };
    window.addEventListener('beforeunload', releaseAllMediaOnUnload);
    window.addEventListener('pagehide', releaseAllMediaOnUnload);

    window.addEventListener('gdf:youtube-embed-mode-changed', () => {
      if (state.activeTab === 'observatory' && state.snapshot) {
        render();
      }
    });

    if (window.gdfDesktop && typeof window.gdfDesktop.onForceStopCapture === 'function') {
      window.gdfDesktop.onForceStopCapture((reason) => {
        if (state.liveCaptureStream || state.liveWs) {
          stopPanel14LiveScreenCapture(true, `Desktop capture stopped (${reason}).`);
        }
        if (state.captureStream) {
          stopAuthorizedScreenCapture(false);
        }
      });
    }

    window.gdfVofiRefreshObservatory = () => fetchSnapshot(false);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wirePanelBootstrap);
  } else {
    wirePanelBootstrap();
  }
})();
