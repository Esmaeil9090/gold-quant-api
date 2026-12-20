/**
 * @file public/js/vofiGeminiLiveDock.js
 * @description GDF Docked YouTube Livestream & Gemini Live Real-Time Visual Intelligence Controller.
 *
 * ARCHITECTURE & SECURITY INVARIANTS:
 * 1. Renders immediately below the existing GDF candlestick chart without altering chart controls/layout.
 * 2. Never holds or exposes API credentials in browser code; requests a single-use 60s ticket from
 *    authenticated POST /api/vofi/live/session-token and connects to /ws/vofi-live?ticket=...
 * 3. Acquires visual frames ONLY via user-authorized navigator.mediaDevices.getDisplayMedia(),
 *    crops strictly to the visible YouTube livestream player box (auto-mapped via getBoundingClientRect()
 *    or optional manual crop bounds), encodes image/jpeg, and streams at <= 1 FPS.
 * 4. Displays all 8 separate independent statuses (never collapsed into a single READY badge):
 *    PLAYER READY | SCREEN CAPTURE AUTHORIZED | FRAME ACQUISITION ACTIVE | GEMINI SESSION CONNECTED |
 *    FRAME ANALYSIS SUCCESSFUL | OBSERVATION RECEIVED | RESEARCH APPROVED | VALIDATION PASSED.
 * 5. Enforces explicit per-source research approval checkbox (default OFF) with immutable audit log
 *    and strict isolation in the separate External Visual Observation Layer.
 * 6. Strict HTML escaping on all untrusted strings and strict 11-char YouTube ID validation.
 */
(function initGdfGeminiLiveYouTubeDock() {
  'use strict';

  const YT_ID_RE = /^[a-zA-Z0-9_-]{11}$/;

  const dockState = {
    snapshot: null,
    selectedSourceId: '',
    collapsed: false,
    drawerMode: null, // null | 'observations' | 'history' | 'research'
    samplingIntervalMs: 2000, // >= 1000ms (Live API <= 1 FPS)
    cropMode: 'AUTO_PLAYER', // 'AUTO_PLAYER' | 'FULL_CAPTURE'
    // Live runtime flags (strictly tracked separately from backend persisted flags)
    playerReady: false,
    playerStatus: 'UNLOADED',
    screenCaptureAuthorized: false,
    capturePermissionState: 'NOT_REQUESTED', // NOT_REQUESTED | REQUESTING | GRANTED | DENIED | BLOCKED | CANCELLED
    captureSourceKind: 'NONE', // NONE | APPLICATION_WINDOW | EXTERNAL_WINDOW | MONITOR | BROWSER_TAB
    captureSourceLabel: '',
    frameAcquisitionActive: false,
    frameAcquisitionState: 'IDLE', // IDLE | VERIFYING | ACTIVE | PAUSED | FAILED | STOPPED
    lastVerifiedFrameDims: null,
    lastVerifiedFrameAtIso: null,
    youtubeAuthState: 'UNKNOWN', // UNKNOWN | SIGNED_IN | NOT_SIGNED_IN | SIGNING_IN
    capturePaused: false,
    captureSurface: null,
    geminiConnectionState: 'DISCONNECTED', // DISCONNECTED | CONNECTING | CONNECTED | RECONNECTING | ERROR
    geminiModel: 'gemini-4-live',
    framesSent: 0,
    framesDropped: 0,
    observationsAccepted: 0,
    observationsQuarantined: 0,
    reconnectCount: 0,
    wsReconnectAttempts: 0,
    wsReconnectTimer: null,
    stopRequested: false,
    lastFrameAtIso: null,
    lastEvidenceId: null,
    lastObservation: null,
    liveTranscript: '',
    statusNote: '',
    statusIsError: false,
    // Active media & transport handles
    mediaStream: null,
    captureVideoEl: null,
    captureCanvasEl: null,
    captureTimer: null,
    ws: null,
    mountedVideoId: null,
    mountedEmbedMode: null,
    ytPlayer: null,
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

  function resolveUrl(relPath) {
    if (typeof window.buildApiUrl === 'function') {
      try {
        return window.buildApiUrl(relPath);
      } catch {
        return relPath;
      }
    }
    return relPath;
  }

  function buildWsUrl(wsPath, ticket) {
    if (typeof window.gdfBuildVofiWsUrl === 'function') {
      return window.gdfBuildVofiWsUrl(wsPath, ticket);
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}${wsPath}?ticket=${encodeURIComponent(ticket)}`;
  }

  function detectDisplayMediaSupport() {
    const isElectron = Boolean(window.gdfDesktop && window.gdfDesktop.isElectronDesktop);
    const ua = navigator.userAgent || '';
    const isMobile = !isElectron && /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
    const inIframe = (() => {
      if (isElectron) return false;
      try {
        return window.self !== window.top;
      } catch {
        return true;
      }
    })();
    const hasApi = Boolean(
      isElectron ||
        (navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function'),
    );
    return {
      isElectron,
      isMobile,
      inIframe,
      hasApi,
      supported: hasApi && !isMobile,
      reason: isElectron
        ? 'GDF Native Windows Desktop App — native screen, application window, and external YouTube browser window capture is fully supported.'
        : isMobile
          ? 'Mobile OS browsers (Android Chrome / iOS Safari) do not expose getDisplayMedia() screen/tab capture. Use Desktop Chrome/Edge/Firefox or the GDF Windows Desktop App for live Gemini Live screen streaming.'
          : !hasApi
            ? 'This browser does not expose navigator.mediaDevices.getDisplayMedia(). Use Desktop Chrome/Edge/Firefox over HTTPS or the GDF Windows Desktop App.'
            : inIframe
              ? 'Embedded preview iframe detected: if browser permissions policy blocks getDisplayMedia(), open GDF in a top-level browser tab or the GDF Windows Desktop App.'
              : 'Desktop getDisplayMedia() authorized screen/tab capture is supported.',
    };
  }

  function validateYouTubeInputClient(rawInput) {
    const v = String(rawInput || '').trim();
    if (!v) return { valid: false, error: 'Paste a YouTube livestream URL or 11-character video ID first.' };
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
    const headers = {
      Accept: 'application/json',
      'Cache-Control': 'no-store',
      ...(isMutation ? { 'Content-Type': 'application/json' } : {}),
      ...authHeaders,
      ...(options?.headers || {}),
    };
    const targetUrl = resolveUrl(relPath);
    const isCrossOrigin =
      /^https?:\/\//i.test(targetUrl) && !targetUrl.startsWith(window.location.origin);
    const resp = await fetch(targetUrl, {
      ...options,
      method,
      cache: 'no-store',
      credentials: isCrossOrigin ? 'include' : 'same-origin',
      headers,
    });
    const text = await resp.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`HTTP ${resp.status}: non-JSON response from ${relPath}`);
    }
    if (!resp.ok || parsed?.status === 'ERROR') {
      const isAuthFailure =
        resp.status === 401 ||
        parsed?.status === 'UNAUTHORIZED_OPERATOR_TOKEN' ||
        parsed?.status === 'FORBIDDEN_CSRF_TOKEN_INVALID' ||
        Boolean(parsed?.requiresReauth);
      if (isAuthFailure && typeof window.clearGdfOperatorSession === 'function') {
        window.clearGdfOperatorSession();
      }
      const err = new Error(parsed?.error || parsed?.reason || `HTTP ${resp.status}`);
      err.httpStatus = resp.status;
      err.requiresReauth = isAuthFailure;
      throw err;
    }
    return parsed;
  }

  function setDockNote(msg, isError = false, requiresReauth = false) {
    dockState.statusNote = msg;
    dockState.statusIsError = Boolean(isError);
    const el = document.getElementById('gdfLiveDockNotice');
    if (!el) return;
    if (!msg) {
      el.style.display = 'none';
      el.innerHTML = '';
      return;
    }
    el.style.display = 'block';
    el.style.borderColor = isError ? 'rgba(255,61,90,0.55)' : 'rgba(56,189,248,0.45)';
    el.style.color = isError ? '#ff9aa8' : '#7dd3fc';
    el.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <span>${escHtml(msg)}</span>
        ${
          requiresReauth
            ? '<button type="button" id="gdfLiveDockBtnReauth" style="background:rgba(16,185,129,0.22);border:1px solid rgba(16,185,129,0.6);color:#6ee7b7;border-radius:4px;padding:3px 9px;font-size:10px;font-weight:700;cursor:pointer;">Re-authenticate Operator Session</button>'
            : ''
        }
      </div>
    `;
    const btn = document.getElementById('gdfLiveDockBtnReauth');
    if (btn) {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = 'Re-authenticating...';
        try {
          if (typeof window.reauthenticateGdfOperatorSession !== 'function') {
            throw new Error('Operator session reauthentication helper is unavailable. Reload the page.');
          }
          await window.reauthenticateGdfOperatorSession();
          setDockNote('Operator session re-authenticated. You may now retry registering the source.', false, false);
        } catch (err) {
          setDockNote(`Re-authentication failed: ${err.message}`, true, true);
        }
      });
    }
  }

  function getSelectedSource() {
    const sources = dockState.snapshot?.sources || [];
    if (!sources.length) return null;
    const found = sources.find((s) => s.sourceId === dockState.selectedSourceId);
    if (found) return found;
    const playable = sources.find((s) => s.enabled && s.youtubeVideoId && YT_ID_RE.test(s.youtubeVideoId));
    const fallback = playable || sources[0];
    dockState.selectedSourceId = fallback.sourceId;
    return fallback;
  }

  async function refreshDockSnapshot(silent = false) {
    try {
      const data = await apiJson('/api/vofi/snapshot');
      dockState.snapshot = data.snapshot || null;
      if (dockState.snapshot?.capabilities?.geminiLiveModel) {
        dockState.geminiModel = dockState.snapshot.capabilities.geminiLiveModel;
      }
      const src = getSelectedSource();
      if (src) {
        const latestLive = (dockState.snapshot?.recentGeminiLiveObservations || []).find(
          (o) => o.sourceId === src.sourceId,
        );
        if (latestLive && !dockState.lastObservation) {
          dockState.lastObservation = latestLive;
        }
      }
      renderDock();
      if (!silent) {
        setDockNote('', false);
      }
    } catch (err) {
      if (!silent) {
        setDockNote(`Unable to sync VOFI Live Dock: ${err.message}`, true);
      }
    }
  }

  // =========================================================================
  // Official Embedded YouTube Player (Dedicated Window Below Candlestick Chart)
  // =========================================================================
  function ensureYouTubeIframeApi() {
    if (typeof window.__gdfEnsureYouTubeIframeApi === 'function') {
      return window.__gdfEnsureYouTubeIframeApi();
    }
    if (window.YT && typeof window.YT.Player === 'function') {
      return Promise.resolve(window.YT);
    }
    return new Promise((resolve) => {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (typeof prev === 'function') prev();
        resolve(window.YT);
      };
      if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
        const tag = document.createElement('script');
        tag.src = 'https://www.youtube.com/iframe_api';
        tag.async = true;
        document.head.appendChild(tag);
      }
      setTimeout(() => resolve(window.YT || null), 4000);
    });
  }

  function reportPlayerStateToBackend(sourceId, playerStatus, playbackPositionSec, lastPlayerError) {
    if (!sourceId) return;
    apiJson(`/api/vofi/sources/${encodeURIComponent(sourceId)}/player-state`, {
      method: 'POST',
      body: JSON.stringify({
        playerStatus,
        playbackPositionSec: Number.isFinite(playbackPositionSec) ? playbackPositionSec : null,
        lastPlayerError: lastPlayerError || null,
      }),
    }).catch(() => {});
  }

  let dockPlayerMountSeq = 0;

  function mountDockedYouTubePlayer(src) {
    const slot = document.getElementById('gdfLiveDockPlayerSlot');
    if (!slot) return;

    const activeMode = window.gdfYouTubeEmbedHelper?.getMode?.() || 'standard';
    const modeSelect = document.getElementById('gdfLiveDockEmbedModeSelect');
    if (modeSelect && modeSelect.value !== activeMode) {
      modeSelect.value = activeMode;
    }

    if (!src || !src.youtubeVideoId || !YT_ID_RE.test(src.youtubeVideoId)) {
      dockPlayerMountSeq += 1;
      dockState.mountedVideoId = null;
      dockState.mountedEmbedMode = null;
      dockState.playerReady = false;
      dockState.playerStatus = 'UNLOADED';
      if (dockState.ytPlayer) {
        try { dockState.ytPlayer.destroy(); } catch {}
        dockState.ytPlayer = null;
      }
      slot.innerHTML = `
        <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100%;padding:18px;text-align:center;color:#94a3b8;font-size:11.5px;gap:8px;">
          <div style="font-size:22px;">▶</div>
          <div style="color:#e2e8f0;font-weight:700;">No YouTube Livestream Loaded</div>
          <div>Paste a YouTube livestream URL above and click <strong>Register &amp; Load</strong> (or select an existing source) to watch it directly below the GDF candlestick chart.</div>
        </div>
      `;
      return;
    }

    if (
      dockState.mountedVideoId === src.youtubeVideoId &&
      dockState.mountedEmbedMode === activeMode &&
      slot.querySelector('iframe')
    ) {
      return; // Already mounted with active embed mode — do not interrupt live playback!
    }

    const mountSeq = ++dockPlayerMountSeq;
    dockState.mountedVideoId = src.youtubeVideoId;
    dockState.mountedEmbedMode = activeMode;
    dockState.playerReady = false;
    dockState.playerStatus = 'UNLOADED';
    if (dockState.ytPlayer) {
      try { dockState.ytPlayer.destroy(); } catch {}
      dockState.ytPlayer = null;
    }

    const hostId = 'gdfLiveDockYtHost';
    slot.innerHTML = `<div id="${hostId}" style="width:100%;height:100%;background:#000;"></div>`;
    const embedHost = window.gdfYouTubeEmbedHelper?.getHost?.() || 'https://www.youtube.com';

    const mountFallbackIframe = () => {
      if (mountSeq !== dockPlayerMountSeq) return;
      const embedSrc = safeEmbedUrl(src.youtubeVideoId);
      if (!embedSrc) return;
      slot.innerHTML = `
        <iframe
          id="gdfLiveDockYtIframe"
          src="${escHtml(embedSrc)}"
          title="${escHtml(displaySourceName(src))}"
          style="width:100%;height:100%;border:0;display:block;background:#000;"
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
          allowfullscreen
          referrerpolicy="strict-origin-when-cross-origin"
        ></iframe>
      `;
      const iframeEl = document.getElementById('gdfLiveDockYtIframe');
      if (iframeEl) {
        iframeEl.addEventListener('load', () => {
          if (mountSeq !== dockPlayerMountSeq) return;
          dockState.playerReady = true;
          if (dockState.playerStatus === 'UNLOADED') dockState.playerStatus = 'READY';
          reportPlayerStateToBackend(src.sourceId, 'READY', null, null);
          updateStatusChipsAndReadouts();
        });
      }
    };

    ensureYouTubeIframeApi().then((YT) => {
      if (mountSeq !== dockPlayerMountSeq) return;
      if (!YT || typeof YT.Player !== 'function' || !document.getElementById(hostId)) {
        mountFallbackIframe();
        return;
      }
      try {
        dockState.ytPlayer = new YT.Player(hostId, {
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
              if (mountSeq !== dockPlayerMountSeq) return;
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
              dockState.playerReady = true;
              dockState.playerStatus = 'READY';
              reportPlayerStateToBackend(src.sourceId, 'READY', null, null);
              updateStatusChipsAndReadouts();
            },
            onStateChange: (ev) => {
              if (mountSeq !== dockPlayerMountSeq) return;
              const map = {
                [-1]: 'READY',
                0: 'ENDED',
                1: 'PLAYING',
                2: 'PAUSED',
                3: 'BUFFERING',
                5: 'READY',
              };
              const st = map[ev.data] || 'READY';
              dockState.playerReady = true;
              dockState.playerStatus = st;
              let pos = null;
              try {
                pos = dockState.ytPlayer?.getCurrentTime?.();
              } catch {}
              reportPlayerStateToBackend(src.sourceId, st, pos, null);
              updateStatusChipsAndReadouts();
            },
            onError: (ev) => {
              if (mountSeq !== dockPlayerMountSeq) return;
              const errMsg =
                window.gdfYouTubeEmbedHelper?.describeErrorCode?.(ev?.data) ||
                `YouTube IFrame error code ${ev?.data ?? 'unknown'}.`;
              dockState.playerStatus = 'ERROR';
              reportPlayerStateToBackend(src.sourceId, 'ERROR', null, errMsg);
              setDockNote(
                `${errMsg} Tip: Switch between Standard (youtube.com) & Privacy (nocookie) modes, or click "Open on YouTube ↗" and capture that browser window with Panel 14.`,
                true,
              );
              updateStatusChipsAndReadouts();
            },
          },
        });
      } catch {
        mountFallbackIframe();
      }
    });
  }

  // =========================================================================
  // Authorized Screen Capture (`getDisplayMedia`) + Player Region Cropping +
  // Real-Time Gemini Live WebSocket Streaming (`/ws/vofi-live`)
  // =========================================================================
  function computePlayerCropRect(videoWidth, videoHeight) {
    if (dockState.cropMode === 'FULL_CAPTURE') {
      return { sx: 0, sy: 0, sw: videoWidth, sh: videoHeight };
    }
    const playerBox = document.getElementById('gdfLiveDockPlayerSlot');
    if (!playerBox || window.innerWidth <= 0 || window.innerHeight <= 0) {
      return { sx: 0, sy: 0, sw: videoWidth, sh: videoHeight };
    }
    const rect = playerBox.getBoundingClientRect();
    // Only auto-crop when the player box is genuinely visible inside the viewport
    const visLeft = Math.max(0, rect.left);
    const visTop = Math.max(0, rect.top);
    const visRight = Math.min(window.innerWidth, rect.right);
    const visBottom = Math.min(window.innerHeight, rect.bottom);
    const visW = visRight - visLeft;
    const visH = visBottom - visTop;

    if (visW < 120 || visH < 80) {
      return { sx: 0, sy: 0, sw: videoWidth, sh: videoHeight };
    }

    // Check if the captured displaySurface is the current browser tab ('browser') so viewport ratios map 1:1
    const track = dockState.mediaStream?.getVideoTracks?.()[0];
    const settings = track?.getSettings ? track.getSettings() : {};
    const isTabCapture = settings.displaySurface === 'browser';
    if (!isTabCapture) {
      // User shared an external window or full monitor — do NOT crop by GDF viewport coordinates
      return { sx: 0, sy: 0, sw: videoWidth, sh: videoHeight };
    }

    const scaleX = videoWidth / window.innerWidth;
    const scaleY = videoHeight / window.innerHeight;
    const sx = Math.max(0, Math.round(visLeft * scaleX));
    const sy = Math.max(0, Math.round(visTop * scaleY));
    const sw = Math.min(videoWidth - sx, Math.max(64, Math.round(visW * scaleX)));
    const sh = Math.min(videoHeight - sy, Math.max(64, Math.round(visH * scaleY)));
    return { sx, sy, sw, sh };
  }

  function captureAndSendOneLiveFrame(promptNow = false) {
    if (!dockState.frameAcquisitionActive || dockState.capturePaused || !dockState.captureVideoEl || !dockState.ws) return;
    if (dockState.ws.readyState !== WebSocket.OPEN) return;
    const track = dockState.mediaStream?.getVideoTracks?.()[0];
    if (!track || track.readyState !== 'live') {
      stopGeminiLiveVisualIntelligence(false, 'Screen capture track is no longer live. Session closed cleanly.');
      return;
    }
    const v = dockState.captureVideoEl;
    if (!v.videoWidth || !v.videoHeight) return;

    try {
      const crop = computePlayerCropRect(v.videoWidth, v.videoHeight);
      // Scale cleanly to max 960px width for crisp OCR/heatmap legibility at low Live API bandwidth
      const maxW = 960;
      const ratio = crop.sw > maxW ? maxW / crop.sw : 1;
      const outW = Math.max(64, Math.round(crop.sw * ratio));
      const outH = Math.max(64, Math.round(crop.sh * ratio));

      if (!dockState.captureCanvasEl) {
        dockState.captureCanvasEl = document.createElement('canvas');
      }
      const canvas = dockState.captureCanvasEl;
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.drawImage(v, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, outW, outH);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
      const prefix = 'data:image/jpeg;base64,';
      if (!dataUrl.startsWith(prefix)) return;
      const jpegBase64 = dataUrl.slice(prefix.length);

      const settings = track.getSettings ? track.getSettings() : {};
      const displaySurface = settings.displaySurface || dockState.captureSurface || 'unknown';
      const frameAcquiredAtIso = new Date().toISOString();
      dockState.ws.send(
        JSON.stringify({
          type: 'frame',
          jpegBase64,
          width: outW,
          height: outH,
          displaySurface,
          frameAcquiredAtIso,
          analysisCadenceMs: Math.max(3000, dockState.samplingIntervalMs * 2),
          promptNow,
        }),
      );
    } catch (err) {
      setDockNote(`Frame capture error: ${err.message}`, true);
    }
  }

  function classifyCaptureSourceKind(pickedDesktop, displaySurface) {
    if (pickedDesktop) {
      if (pickedDesktop.kind === 'screen') return 'MONITOR';
      const lowerName = String(pickedDesktop.name || '').toLowerCase();
      if (lowerName.includes('gdf') || lowerName.includes('gold dynamic flow')) {
        return 'APPLICATION_WINDOW';
      }
      return 'EXTERNAL_WINDOW';
    }
    const s = String(displaySurface || '').toLowerCase();
    if (s === 'browser') return 'BROWSER_TAB';
    if (s === 'monitor') return 'MONITOR';
    if (s === 'window') return 'EXTERNAL_WINDOW';
    return 'NONE';
  }

  function verifyRealVideoFrame(vid) {
    if (!vid || !vid.videoWidth || !vid.videoHeight) {
      return { ok: false, reason: 'Video stream has 0×0 dimensions (no decoded frame yet).' };
    }
    try {
      const probeCanvas = document.createElement('canvas');
      const w = Math.min(320, Math.max(32, vid.videoWidth));
      const h = Math.min(180, Math.max(32, vid.videoHeight));
      probeCanvas.width = w;
      probeCanvas.height = h;
      const ctx = probeCanvas.getContext('2d');
      if (!ctx) return { ok: false, reason: '2D canvas context unavailable.' };
      ctx.drawImage(vid, 0, 0, vid.videoWidth, vid.videoHeight, 0, 0, w, h);
      const dataUrl = probeCanvas.toDataURL('image/jpeg', 0.72);
      if (!dataUrl || !dataUrl.startsWith('data:image/jpeg;base64,') || dataUrl.length < 160) {
        return { ok: false, reason: 'Canvas JPEG frame encoding returned empty output.' };
      }
      return {
        ok: true,
        width: vid.videoWidth,
        height: vid.videoHeight,
        dims: `${vid.videoWidth}×${vid.videoHeight}`,
        verifiedAtIso: new Date().toISOString(),
      };
    } catch (err) {
      return { ok: false, reason: err?.message || 'Frame draw/encode verification failed.' };
    }
  }

  function togglePauseResumeLiveDock() {
    if (!dockState.frameAcquisitionActive || !dockState.mediaStream) return;
    const track = dockState.mediaStream.getVideoTracks()[0];
    if (!track || track.readyState !== 'live') {
      stopGeminiLiveVisualIntelligence(false, 'Captured stream ended; cannot resume.');
      return;
    }

    if (!dockState.capturePaused) {
      dockState.capturePaused = true;
      dockState.frameAcquisitionState = 'PAUSED';
      if (dockState.captureTimer) {
        clearInterval(dockState.captureTimer);
        dockState.captureTimer = null;
      }
      if (dockState.ws && dockState.ws.readyState === WebSocket.OPEN) {
        try {
          dockState.ws.send(JSON.stringify({ type: 'pause' }));
        } catch {}
      }
      setDockNote('Live screen frame streaming PAUSED (0 frames transmitted while paused). Click Resume to continue.', false);
    } else {
      dockState.capturePaused = false;
      dockState.frameAcquisitionState = 'ACTIVE';
      if (dockState.ws && dockState.ws.readyState === WebSocket.OPEN) {
        try {
          dockState.ws.send(JSON.stringify({ type: 'resume' }));
        } catch {}
      }
      const intervalMs = Math.max(1000, dockState.samplingIntervalMs);
      if (dockState.geminiConnectionState === 'CONNECTED' && !dockState.captureTimer) {
        dockState.captureTimer = setInterval(() => captureAndSendOneLiveFrame(false), intervalMs);
        setTimeout(() => captureAndSendOneLiveFrame(true), 250);
      }
      setDockNote('Live screen frame streaming RESUMED.', false);
    }
    updateStatusChipsAndReadouts();
  }

  function stopGeminiLiveVisualIntelligence(userInitiated = true, reasonNote = '') {
    dockState.stopRequested = true;
    if (dockState.wsReconnectTimer) {
      clearTimeout(dockState.wsReconnectTimer);
      dockState.wsReconnectTimer = null;
    }
    dockState.wsReconnectAttempts = 0;

    if (dockState.captureTimer) {
      clearInterval(dockState.captureTimer);
      dockState.captureTimer = null;
    }
    if (dockState.ws) {
      const wsRef = dockState.ws;
      dockState.ws = null;
      try {
        if (wsRef.readyState === WebSocket.OPEN) {
          wsRef.send(JSON.stringify({ type: 'stop' }));
        }
        wsRef.close(1000, userInitiated ? 'Stopped by user' : 'Stream ended');
      } catch {}
    }
    if (dockState.mediaStream) {
      try {
        dockState.mediaStream.getTracks().forEach((t) => t.stop());
      } catch {}
      dockState.mediaStream = null;
    }
    if (dockState.captureVideoEl) {
      try {
        dockState.captureVideoEl.srcObject = null;
      } catch {}
      dockState.captureVideoEl = null;
    }

    const wasActiveOrAuthorized = dockState.screenCaptureAuthorized || dockState.frameAcquisitionActive;
    dockState.screenCaptureAuthorized = false;
    dockState.frameAcquisitionActive = false;
    dockState.capturePaused = false;
    dockState.captureSurface = null;
    dockState.captureSourceKind = 'NONE';
    dockState.captureSourceLabel = '';
    dockState.frameAcquisitionState = wasActiveOrAuthorized ? 'STOPPED' : 'IDLE';
    if (userInitiated || wasActiveOrAuthorized) {
      dockState.capturePermissionState = 'NOT_REQUESTED';
    }
    dockState.geminiConnectionState = 'DISCONNECTED';
    if (window.gdfDesktop && typeof window.gdfDesktop.clearCaptureSourceSelection === 'function') {
      window.gdfDesktop.clearCaptureSourceSelection().catch(() => {});
    }

    if (reasonNote) {
      setDockNote(reasonNote, false);
    } else if (userInitiated) {
      setDockNote('Gemini Live Visual Intelligence stopped cleanly (screen capture & Live API session closed).', false);
    }
    updateStatusChipsAndReadouts();
    refreshDockSnapshot(true);
  }

  const MAX_CLIENT_WS_RECONNECTS = 3;

  async function openGeminiLiveWebSocket(src) {
    if (dockState.stopRequested || !dockState.mediaStream) return;
    const track = dockState.mediaStream.getVideoTracks()[0];
    if (!track || track.readyState !== 'live') {
      stopGeminiLiveVisualIntelligence(false, 'Screen capture track ended before Gemini Live connection completed.');
      return;
    }

    dockState.geminiConnectionState = dockState.wsReconnectAttempts > 0 ? 'RECONNECTING' : 'CONNECTING';
    updateStatusChipsAndReadouts();

    // Step 2: Request single-use short-lived WebSocket ticket from authenticated backend route
    let tokenResp = null;
    try {
      tokenResp = await apiJson('/api/vofi/live/session-token', {
        method: 'POST',
        body: JSON.stringify({ sourceId: src.sourceId }),
      });
    } catch (err) {
      dockState.geminiConnectionState = 'ERROR';
      const errDetail = `Could not authorize Gemini Live session: ${err.message}`;
      if (dockState.wsReconnectAttempts === 0) {
        stopGeminiLiveVisualIntelligence(false, errDetail);
      }
      setDockNote(errDetail, true, Boolean(err.requiresReauth));
      updateStatusChipsAndReadouts();
      return;
    }

    if (dockState.stopRequested || !dockState.mediaStream) return;

    // Step 3: Open real WebSocket bridge to server-side Gemini Live API session
    const wsUrl = buildWsUrl(tokenResp.wsPath || '/ws/vofi-live', tokenResp.ticket);
    const ws = new WebSocket(wsUrl);
    dockState.ws = ws;
    dockState.geminiModel = tokenResp.model || 'gemini-4-live';

    ws.addEventListener('open', () => {
      dockState.wsReconnectAttempts = 0;
      setDockNote('WebSocket connected to GDF broker. Initializing real Gemini Live API session...', false);
      updateStatusChipsAndReadouts();
    });

    ws.addEventListener('message', (ev) => {
      let msg = null;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }

      if (msg.type === 'status') {
        dockState.geminiConnectionState = msg.geminiConnectionState || dockState.geminiConnectionState;
        if (typeof msg.framesSent === 'number') dockState.framesSent = msg.framesSent;
        if (typeof msg.framesDropped === 'number') dockState.framesDropped = msg.framesDropped;
        if (typeof msg.observationsAccepted === 'number') dockState.observationsAccepted = msg.observationsAccepted;
        if (typeof msg.observationsQuarantined === 'number') {
          dockState.observationsQuarantined = msg.observationsQuarantined;
        }
        if (typeof msg.reconnectCount === 'number') dockState.reconnectCount = msg.reconnectCount;
        setDockNote(msg.message || `Gemini Live: ${dockState.geminiConnectionState}`, dockState.geminiConnectionState === 'ERROR');

        // Start 1 FPS (or configured >=1000ms) frame streaming loop once Gemini Live reports CONNECTED
        if (
          dockState.geminiConnectionState === 'CONNECTED' &&
          dockState.frameAcquisitionActive &&
          !dockState.captureTimer &&
          !dockState.capturePaused
        ) {
          const intervalMs = Math.max(1000, dockState.samplingIntervalMs);
          setTimeout(() => captureAndSendOneLiveFrame(true), 350);
          dockState.captureTimer = setInterval(() => {
            captureAndSendOneLiveFrame(false);
          }, intervalMs);
        }
        updateStatusChipsAndReadouts();
      } else if (msg.type === 'pause_ack') {
        dockState.capturePaused = Boolean(msg.paused);
        dockState.frameAcquisitionState = dockState.capturePaused ? 'PAUSED' : 'ACTIVE';
        updateStatusChipsAndReadouts();
      } else if (msg.type === 'frame_ack') {
        dockState.lastFrameAtIso = msg.frameAcquiredAtIso;
        dockState.lastVerifiedFrameAtIso = msg.frameAcquiredAtIso;
        dockState.lastEvidenceId = msg.evidenceId;
        dockState.framesSent = msg.framesSent ?? dockState.framesSent + 1;
        dockState.framesDropped = msg.framesDropped ?? dockState.framesDropped;
        updateStatusChipsAndReadouts();
      } else if (msg.type === 'frame_dropped') {
        dockState.framesDropped = msg.framesDropped ?? dockState.framesDropped + 1;
        updateStatusChipsAndReadouts();
      } else if (msg.type === 'transcript') {
        dockState.liveTranscript = (dockState.liveTranscript + ' ' + String(msg.text || '')).trim().slice(-320);
        updateStatusChipsAndReadouts();
      } else if (msg.type === 'observation' && msg.observation) {
        dockState.lastObservation = msg.observation;
        dockState.observationsAccepted = msg.observationsAccepted ?? dockState.observationsAccepted + 1;
        dockState.observationsQuarantined = msg.observationsQuarantined ?? dockState.observationsQuarantined;
        setDockNote(
          `Structured Gemini Live observation accepted (${msg.observation.recognizedPlatform} · ${msg.observation.eventType} · conf ${Math.round((msg.observation.confidence || 0) * 100)}%).`,
          false,
        );
        refreshDockSnapshot(true);
        if (typeof window.gdfVofiRefreshObservatory === 'function') {
          window.gdfVofiRefreshObservatory();
        }
      } else if (msg.type === 'quarantined') {
        dockState.observationsQuarantined = msg.observationsQuarantined ?? dockState.observationsQuarantined + 1;
        setDockNote(
          `Malformed Gemini Live response quarantined (${msg.quarantineId}): ${(msg.rejectionReasons || []).join('; ')}`,
          true,
        );
        refreshDockSnapshot(true);
      } else if (msg.type === 'error') {
        setDockNote(msg.message || 'Gemini Live broker error.', true);
        updateStatusChipsAndReadouts();
      }
    });

    ws.addEventListener('close', (ev) => {
      if (dockState.ws !== ws) return;
      dockState.ws = null;
      if (dockState.captureTimer) {
        clearInterval(dockState.captureTimer);
        dockState.captureTimer = null;
      }

      const liveTrack = dockState.mediaStream?.getVideoTracks?.()[0];
      const canReconnect =
        !dockState.stopRequested &&
        liveTrack &&
        liveTrack.readyState === 'live' &&
        ev.code !== 1000 &&
        ev.code !== 1008 &&
        dockState.wsReconnectAttempts < MAX_CLIENT_WS_RECONNECTS;

      if (canReconnect) {
        dockState.wsReconnectAttempts += 1;
        dockState.reconnectCount += 1;
        const delayMs = 2000 * Math.pow(2, dockState.wsReconnectAttempts - 1);
        dockState.geminiConnectionState = 'RECONNECTING';
        setDockNote(
          `Gemini Live WebSocket closed (code ${ev.code || 'unknown'}). Reconnecting attempt ${dockState.wsReconnectAttempts}/${MAX_CLIENT_WS_RECONNECTS} in ${Math.round(delayMs / 1000)}s...`,
          false,
        );
        updateStatusChipsAndReadouts();
        dockState.wsReconnectTimer = setTimeout(() => {
          dockState.wsReconnectTimer = null;
          void openGeminiLiveWebSocket(src);
        }, delayMs);
        return;
      }

      dockState.geminiConnectionState = 'DISCONNECTED';
      if (!dockState.stopRequested && ev.code !== 1000) {
        setDockNote(
          `Gemini Live WebSocket disconnected (code ${ev.code || 'unknown'}${ev.reason ? `: ${ev.reason}` : ''}). Click START to reconnect.`,
          true,
        );
      }
      updateStatusChipsAndReadouts();
    });

    ws.addEventListener('error', () => {
      if (dockState.ws === ws) {
        dockState.geminiConnectionState = 'ERROR';
        setDockNote(
          'WebSocket transport error connecting to /ws/vofi-live. Verify backend HTTPS connectivity in Desktop Settings.',
          true,
        );
        updateStatusChipsAndReadouts();
      }
    });
  }

  async function startGeminiLiveVisualIntelligence() {
    const src = getSelectedSource();
    if (!src) {
      setDockNote('Register or select a YouTube livestream source first.', true);
      return;
    }

    const cap = detectDisplayMediaSupport();
    if (!cap.supported) {
      dockState.capturePermissionState = 'BLOCKED';
      dockState.frameAcquisitionState = 'FAILED';
      setDockNote(`Screen capture unavailable on this device/browser: ${cap.reason}`, true);
      updateStatusChipsAndReadouts();
      return;
    }

    // Stop any previous active session cleanly
    if (dockState.mediaStream || dockState.ws) {
      stopGeminiLiveVisualIntelligence(false);
    }

    dockState.stopRequested = false;
    dockState.capturePermissionState = 'REQUESTING';
    dockState.screenCaptureAuthorized = false;
    dockState.frameAcquisitionActive = false;
    dockState.frameAcquisitionState = 'IDLE';
    dockState.captureSourceKind = 'NONE';
    dockState.captureSourceLabel = '';
    dockState.lastVerifiedFrameDims = null;
    updateStatusChipsAndReadouts();

    setDockNote(
      cap.isElectron
        ? 'Opening GDF Desktop Screen & Window Picker — choose your GDF window, an external YouTube/Bookmap browser window, or an entire monitor...'
        : 'Requesting user screen/tab capture permission (select this GDF tab or external YouTube window)...',
      false,
    );

    // Step 1: Request genuine user-authorized screen capture via unified desktop/browser picker
    let stream = null;
    try {
      const acquireFn =
        typeof window.gdfAcquireDisplayMedia === 'function'
          ? window.gdfAcquireDisplayMedia
          : (c) => navigator.mediaDevices.getDisplayMedia(c);
      stream = await acquireFn({
        video: {
          frameRate: { ideal: 2, max: 5 },
          cursor: 'never',
        },
        audio: false,
        preferCurrentTab: true,
      });
    } catch (err) {
      dockState.screenCaptureAuthorized = false;
      dockState.frameAcquisitionActive = false;
      dockState.frameAcquisitionState = 'FAILED';
      dockState.captureSourceKind = 'NONE';
      dockState.captureSourceLabel = '';
      if (err?.name === 'AbortError') {
        dockState.capturePermissionState = 'CANCELLED';
        setDockNote('Screen capture source selection was cancelled. Capture remains inactive.', false);
      } else if (err?.desktopDiagnostic?.message) {
        dockState.capturePermissionState = 'BLOCKED';
        setDockNote(`Desktop screen capture blocked: ${err.desktopDiagnostic.message}`, true);
      } else if (err?.name === 'NotAllowedError') {
        dockState.capturePermissionState = cap.inIframe ? 'BLOCKED' : 'DENIED';
        setDockNote(
          cap.inIframe
            ? 'Screen capture was blocked by embedded iframe Permissions-Policy. Open GDF in a standalone desktop browser tab or the GDF Windows Desktop App.'
            : 'Screen capture permission was denied by the user or OS Screen Recording policy.',
          true,
        );
      } else {
        dockState.capturePermissionState = 'DENIED';
        setDockNote(`Screen capture failed (${err?.name || 'Error'}): ${err?.message || String(err)}`, true);
      }
      updateStatusChipsAndReadouts();
      return;
    }

    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack || videoTrack.readyState !== 'live') {
      try { stream.getTracks().forEach((t) => t.stop()); } catch {}
      dockState.screenCaptureAuthorized = false;
      dockState.capturePermissionState = 'DENIED';
      dockState.frameAcquisitionActive = false;
      dockState.frameAcquisitionState = 'FAILED';
      setDockNote('Screen capture returned no live video track. Capture remains inactive.', true);
      updateStatusChipsAndReadouts();
      return;
    }

    dockState.mediaStream = stream;
    dockState.screenCaptureAuthorized = true;
    dockState.capturePermissionState = 'GRANTED';
    dockState.capturePaused = false;
    const pickedDesktop = stream.__gdfDesktopPickedSource || null;
    const trackSettings = videoTrack.getSettings ? videoTrack.getSettings() : {};
    dockState.captureSurface = pickedDesktop
      ? (pickedDesktop.kind === 'screen' ? 'monitor' : 'window')
      : (trackSettings.displaySurface || 'screen');
    dockState.captureSourceKind = classifyCaptureSourceKind(pickedDesktop, dockState.captureSurface);
    dockState.captureSourceLabel = pickedDesktop?.name || videoTrack.label || dockState.captureSurface;
    dockState.frameAcquisitionState = 'VERIFYING';
    dockState.frameAcquisitionActive = false;
    updateStatusChipsAndReadouts();

    videoTrack.addEventListener('ended', () => {
      stopGeminiLiveVisualIntelligence(false, 'Screen sharing was stopped by browser/user. Gemini Live session closed cleanly.');
    });

    // Step 1b: STRICT frame verification — do NOT mark FRAME ACQUISITION ACTIVE until
    // real decoded non-zero video frames and JPEG encoding succeed!
    const vid = document.createElement('video');
    vid.muted = true;
    vid.playsInline = true;
    vid.srcObject = stream;
    try {
      await vid.play();
    } catch {
      // Wait for metadata below
    }

    if (!vid.videoWidth || !vid.videoHeight) {
      await new Promise((resolve) => {
        const done = () => resolve();
        vid.addEventListener('loadedmetadata', done, { once: true });
        vid.addEventListener('loadeddata', done, { once: true });
        setTimeout(done, 2500);
      });
    }

    const frameCheck = verifyRealVideoFrame(vid);
    if (!frameCheck.ok) {
      stopGeminiLiveVisualIntelligence(
        false,
        `Screen capture stream initialized but frame verification failed: ${frameCheck.reason}`,
      );
      dockState.frameAcquisitionState = 'FAILED';
      setDockNote(`Frame acquisition failed: ${frameCheck.reason}`, true);
      updateStatusChipsAndReadouts();
      return;
    }

    dockState.captureVideoEl = vid;
    dockState.frameAcquisitionActive = true;
    dockState.frameAcquisitionState = 'ACTIVE';
    dockState.lastVerifiedFrameDims = frameCheck.dims;
    dockState.lastVerifiedFrameAtIso = frameCheck.verifiedAtIso;
    dockState.framesSent = 0;
    dockState.framesDropped = 0;
    dockState.observationsAccepted = 0;
    dockState.observationsQuarantined = 0;
    dockState.reconnectCount = 0;
    dockState.wsReconnectAttempts = 0;
    updateStatusChipsAndReadouts();

    await openGeminiLiveWebSocket(src);
  }

  // =========================================================================
  // Quick Registration & Source Research Approval Toggle
  // =========================================================================
  async function quickRegisterYouTubeFromDock() {
    const urlInput = document.getElementById('gdfLiveDockUrlInput');
    const nameInput = document.getElementById('gdfLiveDockNameInput');
    const urlVal = urlInput?.value?.trim();
    const urlCheck = validateYouTubeInputClient(urlVal);
    if (!urlCheck.valid) {
      setDockNote(urlCheck.error, true);
      return;
    }
    try {
      setDockNote('Confirming operator session and registering YouTube livestream source...', false);
      const data = await apiJson('/api/vofi/sources/register', {
        method: 'POST',
        body: JSON.stringify({
          input: urlVal,
          customName: nameInput?.value?.trim() || null,
          declaredInstrument: 'XAUUSD / GC',
          preferredPlatformProfile: 'BOOKMAP',
          samplingIntervalMs: dockState.samplingIntervalMs,
          selectedForMonitoring: true,
        }),
      });
      if (urlInput) urlInput.value = '';
      if (nameInput) nameInput.value = '';
      if (data?.source?.sourceId) {
        dockState.selectedSourceId = data.source.sourceId;
        dockState.lastObservation = null;
      }
      await refreshDockSnapshot(true);
      if (typeof window.gdfVofiRefreshObservatory === 'function') {
        window.gdfVofiRefreshObservatory();
      }
      setDockNote(
        `Registered "${displaySourceName(data.source)}" (ID: ${data.source.sourceId}; research approval defaults to OFF). Press Play on the YouTube window and click START GDF VISUAL INTELLIGENCE when ready.`,
        false,
      );
    } catch (err) {
      setDockNote(`Registration failed: ${err.message}`, true, Boolean(err.requiresReauth));
    }
  }

  async function toggleResearchApprovalForSelectedSource(approved) {
    const src = getSelectedSource();
    if (!src) return;
    try {
      setDockNote(
        approved
          ? 'Enabling explicit GDF mathematical research approval for this source (External Visual Observation Layer only)...'
          : 'Revoking GDF mathematical research approval for this source...',
        false,
      );
      await apiJson(`/api/vofi/sources/${encodeURIComponent(src.sourceId)}/research-approval`, {
        method: 'POST',
        body: JSON.stringify({
          approved: Boolean(approved),
          reason: approved
            ? 'Explicit user checkbox approval in GDF YouTube Live Dock for separate External Visual Observation Layer.'
            : 'Explicit user checkbox revocation in GDF YouTube Live Dock.',
        }),
      });
      await refreshDockSnapshot(true);
      if (typeof window.gdfVofiRefreshObservatory === 'function') {
        window.gdfVofiRefreshObservatory();
      }
      setDockNote(
        approved
          ? `Source "${displaySourceName(src)}" APPROVED for the separate External Visual Observation Layer (audit logged; production GDF math unchanged).`
          : `Source "${displaySourceName(src)}" research approval turned OFF (audit logged; zero observations sent to research layer).`,
        false,
      );
    } catch (err) {
      setDockNote(`Failed to update research approval: ${err.message}`, true);
      renderDock();
    }
  }

  async function reviewObservationFromDock(observationId, decision, approveSourceIfNeeded = false) {
    if (!observationId) return;
    try {
      setDockNote(
        decision === 'APPROVED'
          ? 'Approving visual observation into Designated GDF Visual Research Ingestion Gateway...'
          : 'Rejecting visual observation (permanently excluded from GDF Ingestion Gateway)...',
        false,
      );
      const res = await apiJson(`/api/vofi/observations/${encodeURIComponent(observationId)}/review`, {
        method: 'POST',
        body: JSON.stringify({
          decision,
          approveSourceIfNeeded,
          reason:
            decision === 'APPROVED'
              ? 'Explicit operator approval from GDF YouTube Live Dock.'
              : 'Explicit operator rejection from GDF YouTube Live Dock.',
        }),
      });
      if (dockState.lastObservation && dockState.lastObservation.observationId === observationId && res?.observation) {
        dockState.lastObservation = res.observation;
      }
      await refreshDockSnapshot(true);
      if (typeof window.gdfVofiRefreshObservatory === 'function') {
        window.gdfVofiRefreshObservatory();
      }
      setDockNote(
        decision === 'APPROVED'
          ? `Observation ${observationId} APPROVED and routed to GDF_VISUAL_RESEARCH_INGESTION_GATEWAY (productionMathMutated = false).`
          : `Observation ${observationId} REJECTED and isolated from GDF Ingestion Gateway.`,
        false,
      );
    } catch (err) {
      setDockNote(`Observation review failed: ${err.message}`, true, Boolean(err.requiresReauth));
    }
  }

  // =========================================================================
  // Render Explicit, Non-Contradictory Status Indicators & Telemetry Readouts
  // =========================================================================
  function computeLiveEightStatuses(src) {
    const backend = src?.eightStageStatuses || {};
    const playerReady = Boolean(dockState.playerReady || backend.playerReady);
    const playerTone =
      dockState.playerStatus === 'ERROR'
        ? 'error'
        : playerReady
          ? 'active'
          : 'inactive';
    const playerLabel =
      dockState.playerStatus === 'ERROR'
        ? 'PLAYER: ERROR'
        : dockState.playerStatus === 'PLAYING'
          ? 'PLAYER: PLAYING'
          : playerReady
            ? 'PLAYER: READY'
            : 'PLAYER: UNLOADED';

    const permState = dockState.capturePermissionState || 'NOT_REQUESTED';
    const permTone =
      permState === 'GRANTED'
        ? 'active'
        : permState === 'DENIED' || permState === 'BLOCKED'
          ? 'error'
          : permState === 'REQUESTING' || permState === 'CANCELLED'
            ? 'pending'
            : 'inactive';

    const srcKind = dockState.captureSourceKind || 'NONE';
    const srcTone = srcKind !== 'NONE' && dockState.screenCaptureAuthorized ? 'active' : 'inactive';

    const acqState = dockState.frameAcquisitionState || 'IDLE';
    const acqTone =
      acqState === 'ACTIVE' && dockState.frameAcquisitionActive
        ? 'active'
        : acqState === 'FAILED'
          ? 'error'
          : acqState === 'VERIFYING' || acqState === 'PAUSED'
            ? 'pending'
            : 'inactive';
    const acqLabel =
      acqState === 'ACTIVE' && dockState.lastVerifiedFrameDims
        ? `FRAME ACQ: ACTIVE (${dockState.lastVerifiedFrameDims})`
        : `FRAME ACQ: ${acqState}`;

    const gemState = dockState.geminiConnectionState || 'DISCONNECTED';
    const gemTone =
      gemState === 'CONNECTED'
        ? 'active'
        : gemState === 'ERROR'
          ? 'error'
          : gemState === 'CONNECTING' || gemState === 'RECONNECTING'
            ? 'pending'
            : 'inactive';

    const analysisCount = Math.max(
      dockState.observationsAccepted,
      src?.diagnostics?.geminiLiveObservationsAccepted ?? 0,
    );
    const frameAnalysisOk = Boolean(analysisCount > 0 || backend.frameAnalysisSuccessful);
    const observationReceived = Boolean(
      dockState.lastObservation || analysisCount > 0 || backend.observationReceived,
    );
    const researchApproved = Boolean(src?.researchApproved);
    const validationPassed = Boolean(
      dockState.lastObservation?.validationStatus === 'ALIGNED_WITH_GDF' ||
        backend.validationPassed,
    );

    const chips = [
      { key: 'playerReady', label: playerLabel, tone: playerTone },
      { key: 'screenCaptureAuthorized', label: `CAPTURE PERM: ${permState.replace(/_/g, ' ')}`, tone: permTone },
      { key: 'captureSource', label: `CAPTURE SOURCE: ${srcKind.replace(/_/g, ' ')}`, tone: srcTone },
      { key: 'frameAcquisitionActive', label: acqLabel, tone: acqTone },
      { key: 'geminiSessionConnected', label: `GEMINI LIVE: ${gemState}`, tone: gemTone },
      {
        key: 'frameAnalysisSuccessful',
        label: frameAnalysisOk ? `FRAME ANALYSIS: ${analysisCount} OK` : 'FRAME ANALYSIS: NONE',
        tone: frameAnalysisOk ? 'active' : 'inactive',
      },
      {
        key: 'observationReceived',
        label: observationReceived ? `OBSERVATION: RECEIVED (${Math.max(1, analysisCount)})` : 'OBSERVATION: NOT RECEIVED',
        tone: observationReceived ? 'active' : 'inactive',
      },
      {
        key: 'researchApproved',
        label: researchApproved ? 'RESEARCH: APPROVED' : 'RESEARCH: OFF (ISOLATED)',
        tone: researchApproved ? 'active' : 'inactive',
      },
      {
        key: 'validationPassed',
        label: validationPassed ? 'VALIDATION: PASSED' : 'VALIDATION: PENDING',
        tone: validationPassed ? 'active' : 'inactive',
      },
    ];

    if (window.gdfDesktop && window.gdfDesktop.isElectronDesktop) {
      const ytState = dockState.youtubeAuthState || 'UNKNOWN';
      const ytTone =
        ytState === 'SIGNED_IN'
          ? 'active'
          : ytState === 'SIGNING_IN'
            ? 'pending'
            : ytState === 'NOT_SIGNED_IN'
              ? 'pending'
              : 'inactive';
      chips.unshift({
        key: 'youtubeAuth',
        label: `YT PROFILE: ${ytState.replace(/_/g, ' ')}`,
        tone: ytTone,
      });
    }

    return chips;
  }

  function renderLastObservationHtml(obs) {
    if (!obs) {
      return `
        <div style="color:#94a3b8;font-size:11px;line-height:1.45;">
          No Gemini Live visual observation received for this source yet. Click <strong>START GDF VISUAL INTELLIGENCE</strong> while watching the YouTube livestream to stream genuine cropped frames to Gemini Live API.
        </div>
      `;
    }
    const ep = obs.epistemicSeparation || {};
    const liq = obs.visibleLiquidityInfo || {};
    const price = obs.observedPriceInfo || {};
    const confPct = Math.round((Number(obs.confidence) || 0) * 100);
    const valColor =
      obs.validationStatus === 'ALIGNED_WITH_GDF'
        ? '#34d399'
        : obs.validationStatus === 'DIVERGENT_FROM_GDF'
          ? '#f87171'
          : '#fbbf24';

    const reviewStatus = obs.reviewStatus || 'PENDING_REVIEW';
    const reviewColor =
      reviewStatus === 'APPROVED' ? '#34d399' : reviewStatus === 'REJECTED' ? '#f87171' : '#fbbf24';
    const mathInferenceList =
      Array.isArray(ep.mathematicalInference) && ep.mathematicalInference.length > 0
        ? ep.mathematicalInference
        : ['No GDF mathematical inference computed yet (independent market cross-check pending).'];
    const unknownList = [
      ...(ep.indeterminableAndLimitations || []),
      ...(obs.unreadableRegions || []).map((r) => `Unreadable region: ${r}`),
      ...(obs.limitations || []),
    ].filter((v, idx, arr) => v && arr.indexOf(v) === idx);

    return `
      <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:6px;font-family:monospace;font-size:10px;">
        <span style="padding:2px 6px;border-radius:4px;background:rgba(56,189,248,0.14);border:1px solid rgba(56,189,248,0.4);color:#7dd3fc;">${escHtml(obs.recognizedPlatform)}</span>
        <span style="padding:2px 6px;border-radius:4px;background:rgba(168,85,247,0.14);border:1px solid rgba(168,85,247,0.4);color:#d8b4fe;">${escHtml(obs.sourceType || 'YOUTUBE_LIVESTREAM_CAPTURE')}</span>
        <span style="padding:2px 6px;border-radius:4px;background:rgba(245,215,110,0.14);border:1px solid rgba(245,215,110,0.4);color:#f5d76e;">${escHtml(obs.eventType)}</span>
        <span style="padding:2px 6px;border-radius:4px;background:rgba(148,163,184,0.12);border:1px solid rgba(148,163,184,0.35);color:#e2e8f0;">Inst: ${escHtml(obs.instrumentIdentity || 'UNKNOWN')} (${Math.round((obs.instrumentConfidence || 0) * 100)}%)</span>
        <span style="padding:2px 6px;border-radius:4px;background:rgba(148,163,184,0.12);border:1px solid rgba(148,163,184,0.35);color:#cbd5e1;">Conf: ${confPct}%</span>
        <span style="padding:2px 6px;border-radius:4px;border:1px solid ${valColor};color:${valColor};">${escHtml(obs.validationStatus)}</span>
        <span style="padding:2px 6px;border-radius:4px;border:1px solid ${reviewColor};color:${reviewColor};font-weight:700;">${escHtml(reviewStatus)}${obs.ingestedToGdfGateway ? ' · IN GDF GATEWAY' : ''}</span>
      </div>
      <div style="font-size:11.5px;color:#f8fafc;margin-bottom:6px;line-height:1.45;">${escHtml(obs.eventDescription)}</div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:6px;font-size:10.5px;font-family:monospace;margin-bottom:6px;">
        <div style="background:rgba(15,23,42,0.7);border:1px solid rgba(51,65,85,0.6);border-radius:5px;padding:6px;">
          <div style="color:#94a3b8;font-size:9.5px;">OBSERVED PRICE &amp; ORDER-BOOK LIQUIDITY</div>
          <div style="color:#e2e8f0;">Price: ${price.currentPriceUsd !== null && price.currentPriceUsd !== undefined ? '$' + escHtml(price.currentPriceUsd) : 'Unreadable (null)'}</div>
          <div style="color:#94a3b8;font-size:9.5px;">Bids: ${(liq.bidZones || []).length} · Asks: ${(liq.askZones || []).length} · Δ: ${escHtml(liq.restingLiquidityChange || 'NONE_OBSERVED')}</div>
          ${liq.bidAskImbalanceNote ? `<div style="color:#7dd3fc;font-size:9.5px;margin-top:2px;">Imbalance: ${escHtml(liq.bidAskImbalanceNote)}</div>` : ''}
          ${liq.largeLiquidityMovementsNote ? `<div style="color:#fde68a;font-size:9.5px;margin-top:2px;">Movements: ${escHtml(liq.largeLiquidityMovementsNote)}</div>` : ''}
          ${liq.absorptionOrExecutionNote ? `<div style="color:#d8b4fe;font-size:9.5px;margin-top:2px;">Absorption: ${escHtml(liq.absorptionOrExecutionNote)}</div>` : ''}
        </div>
        <div style="background:rgba(15,23,42,0.7);border:1px solid rgba(51,65,85,0.6);border-radius:5px;padding:6px;">
          <div style="color:#94a3b8;font-size:9.5px;">UNCERTAINTY, PROVENANCE &amp; EVIDENCE</div>
          <div style="color:#fde68a;">${escHtml(obs.uncertainty)}</div>
          <div style="color:#64748b;font-size:9.5px;">Source: ${escHtml(obs.sourceId)} · Frame: ${escHtml(fmtTimeShort(obs.frameAcquisitionTimestampIso))} · SHA: ${escHtml(String(obs.evidenceRef?.sha256Digest || '').slice(0, 12))}</div>
        </div>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:6px;font-size:10px;line-height:1.35;">
        <div style="background:rgba(16,185,129,0.06);border:1px solid rgba(16,185,129,0.25);border-radius:5px;padding:6px;">
          <strong style="color:#6ee7b7;">1. Directly Observed Visual:</strong>
          <div>${(ep.directlyObservedVisual || []).length ? ep.directlyObservedVisual.map((x) => '• ' + escHtml(x)).join('<br>') : '—'}</div>
        </div>
        <div style="background:rgba(245,158,11,0.06);border:1px solid rgba(245,158,11,0.25);border-radius:5px;padding:6px;">
          <strong style="color:#fcd34d;">2. AI Interpretation:</strong>
          <div>${(ep.inferredMarketInterpretation || []).length ? ep.inferredMarketInterpretation.map((x) => '• ' + escHtml(x)).join('<br>') : 'None inferred'}</div>
        </div>
        <div style="background:rgba(56,189,248,0.06);border:1px solid rgba(56,189,248,0.25);border-radius:5px;padding:6px;">
          <strong style="color:#7dd3fc;">3. Mathematical Inference (GDF):</strong>
          <div>${mathInferenceList.map((x) => '• ' + escHtml(x)).join('<br>')}</div>
        </div>
        <div style="background:rgba(244,63,94,0.06);border:1px solid rgba(244,63,94,0.25);border-radius:5px;padding:6px;">
          <strong style="color:#fda4af;">4. Unknown / Unavailable &amp; Limits:</strong>
          <div>${unknownList.map((x) => '• ' + escHtml(x)).join('<br>')}</div>
        </div>
      </div>
      ${
        reviewStatus === 'PENDING_REVIEW'
          ? `<div style="margin-top:7px;display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
              <button type="button" data-dock-review-obs="${escHtml(obs.observationId)}" data-dock-review-decision="APPROVED" data-dock-approve-source="true" style="padding:4px 9px;border-radius:4px;border:1px solid rgba(16,185,129,0.65);background:rgba(16,185,129,0.2);color:#6ee7b7;font-size:10px;font-weight:800;cursor:pointer;">✓ Approve → GDF Ingestion Gateway</button>
              <button type="button" data-dock-review-obs="${escHtml(obs.observationId)}" data-dock-review-decision="REJECTED" style="padding:4px 9px;border-radius:4px;border:1px solid rgba(244,63,94,0.55);background:rgba(244,63,94,0.16);color:#fda4af;font-size:10px;font-weight:800;cursor:pointer;">✕ Reject (Keep Isolated)</button>
            </div>`
          : ''
      }
      <div style="margin-top:5px;font-size:9.5px;color:#94a3b8;font-style:italic;">
        Epistemic Safeguard: ${escHtml(obs.estimatedQuantities?.disappearingLiquidityNonExecutionDisclaimer || 'Visual estimates are not exact exchange depth; disappearing liquidity does not prove execution.')}
      </div>
    `;
  }

  function renderDrawerHtml(src) {
    if (!dockState.drawerMode) return '';
    const liveObs = (dockState.snapshot?.recentGeminiLiveObservations || []).filter(
      (o) => !src || o.sourceId === src.sourceId,
    );
    const allLiveObs = dockState.snapshot?.recentGeminiLiveObservations || [];
    const quarantined = dockState.snapshot?.quarantinedObservations || [];
    const layer = dockState.snapshot?.externalVisualObservationLayer;

    if (dockState.drawerMode === 'observations') {
      return `
        <div style="margin-top:10px;padding:10px;background:#0a101f;border:1px solid #1e293b;border-radius:6px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <strong style="font-size:11px;color:#7dd3fc;text-transform:uppercase;">Live Structured Observations for Selected Source (${liveObs.length})</strong>
            <button type="button" id="gdfLiveDockCloseDrawer" style="background:rgba(255,255,255,0.06);border:1px solid #334155;color:#cbd5e1;border-radius:4px;padding:2px 8px;font-size:10px;cursor:pointer;">✕ Close</button>
          </div>
          ${
            liveObs.length === 0
              ? '<div style="font-size:11px;color:#94a3b8;">No Gemini Live structured observations stored for this source yet.</div>'
              : liveObs
                  .slice(0, 12)
                  .map(
                    (o) => `
                  <div style="padding:8px;margin-bottom:6px;background:#111827;border:1px solid #1e293b;border-radius:5px;">
                    <div style="display:flex;justify-content:space-between;gap:8px;font-family:monospace;font-size:10px;color:#94a3b8;margin-bottom:4px;">
                      <span>${escHtml(fmtTimeShort(o.observationTimestampIso))} · ${escHtml(o.recognizedPlatform)} · ${escHtml(o.eventType)}</span>
                      <span>Conf ${Math.round((o.confidence || 0) * 100)}% · ${escHtml(o.validationStatus)}</span>
                    </div>
                    <div style="font-size:11px;color:#f1f5f9;">${escHtml(o.eventDescription)}</div>
                  </div>
                `,
                  )
                  .join('')
          }
        </div>
      `;
    }

    if (dockState.drawerMode === 'history') {
      return `
        <div style="margin-top:10px;padding:10px;background:#0a101f;border:1px solid #1e293b;border-radius:6px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <strong style="font-size:11px;color:#f5d76e;text-transform:uppercase;">Observation History (${allLiveObs.length}) &amp; Quarantine Log (${quarantined.length})</strong>
            <button type="button" id="gdfLiveDockCloseDrawer" style="background:rgba(255,255,255,0.06);border:1px solid #334155;color:#cbd5e1;border-radius:4px;padding:2px 8px;font-size:10px;cursor:pointer;">✕ Close</button>
          </div>
          <div style="max-height:220px;overflow-y:auto;">
            ${
              allLiveObs.length === 0
                ? '<div style="font-size:11px;color:#94a3b8;">No Gemini Live history recorded yet.</div>'
                : allLiveObs
                    .slice(0, 25)
                    .map(
                      (o) => `
                    <div style="padding:6px 8px;margin-bottom:5px;background:#111827;border:1px solid #1e293b;border-radius:4px;font-size:10.5px;">
                      <span style="font-family:monospace;color:#7dd3fc;">${escHtml(fmtTimeShort(o.observationTimestampIso))}</span>
                      <span style="color:#f5d76e;font-weight:700;margin:0 6px;">${escHtml(o.eventType)}</span>
                      <span style="color:#e2e8f0;">${escHtml(o.eventDescription)}</span>
                    </div>
                  `,
                    )
                    .join('')
            }
          </div>
          ${
            quarantined.length > 0
              ? `
                <div style="margin-top:8px;padding-top:8px;border-top:1px solid #1e293b;">
                  <div style="font-size:10px;font-weight:700;color:#fda4af;margin-bottom:4px;">QUARANTINED MALFORMED / REJECTED OUTPUTS (${quarantined.length})</div>
                  ${quarantined
                    .slice(0, 8)
                    .map(
                      (q) => `
                      <div style="font-family:monospace;font-size:10px;color:#fca5a5;margin-bottom:4px;">
                        [${escHtml(fmtTimeShort(q.receivedAtIso))}] ${escHtml(q.quarantineId)} — ${escHtml((q.rejectionReasons || []).join('; '))}
                      </div>
                    `,
                    )
                    .join('')}
                </div>
              `
              : ''
          }
        </div>
      `;
    }

    if (dockState.drawerMode === 'research') {
      const history = src?.researchApprovalHistory || [];
      return `
        <div style="margin-top:10px;padding:10px;background:#0a101f;border:1px solid rgba(16,185,129,0.35);border-radius:6px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <strong style="font-size:11px;color:#6ee7b7;text-transform:uppercase;">Separate External Visual Observation Layer &amp; Research Approval Audit</strong>
            <button type="button" id="gdfLiveDockCloseDrawer" style="background:rgba(255,255,255,0.06);border:1px solid #334155;color:#cbd5e1;border-radius:4px;padding:2px 8px;font-size:10px;cursor:pointer;">✕ Close</button>
          </div>
          <div style="font-size:10.5px;color:#cbd5e1;margin-bottom:8px;line-height:1.45;">
            <strong>Strict Architectural Isolation:</strong> Experimental Only = <code>true</code> · Merged Into Real-Data Waterfall = <code>false</code> · Production Math Mutated = <code>false</code>.<br>
            ${escHtml(layer?.researchTracks?.incrementalInformationNoteEn || '')}
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:6px;font-family:monospace;font-size:10.5px;margin-bottom:8px;">
            <div style="background:#111827;border:1px solid #1e293b;padding:6px;border-radius:4px;"><div style="color:#94a3b8;font-size:9px;">APPROVED SOURCES</div><div style="color:#6ee7b7;font-weight:700;">${layer?.approvedSourceIds?.length ?? 0}</div></div>
            <div style="background:#111827;border:1px solid #1e293b;padding:6px;border-radius:4px;"><div style="color:#94a3b8;font-size:9px;">CONTRIBUTED OBS</div><div style="color:#7dd3fc;font-weight:700;">${layer?.totalApprovedContributions ?? 0}</div></div>
            <div style="background:#111827;border:1px solid #1e293b;padding:6px;border-radius:4px;"><div style="color:#94a3b8;font-size:9px;">EXCLUDED (OFF)</div><div style="color:#fbbf24;font-weight:700;">${layer?.excludedUnapprovedCount ?? 0}</div></div>
            <div style="background:#111827;border:1px solid #1e293b;padding:6px;border-radius:4px;"><div style="color:#94a3b8;font-size:9px;">QUARANTINED</div><div style="color:#fda4af;font-weight:700;">${layer?.quarantinedCount ?? 0}</div></div>
            <div style="background:#111827;border:1px solid #1e293b;padding:6px;border-radius:4px;"><div style="color:#94a3b8;font-size:9px;">LIQ CHANGES / ABSORP</div><div style="color:#e2e8f0;font-weight:700;">${layer?.researchTracks?.liquidityStructureChangesCount ?? 0} / ${layer?.researchTracks?.absorptionCandidatesCount ?? 0}</div></div>
            <div style="background:#111827;border:1px solid #1e293b;padding:6px;border-radius:4px;"><div style="color:#94a3b8;font-size:9px;">ALIGNED / DIVERGENT</div><div style="color:#e2e8f0;font-weight:700;">${layer?.researchTracks?.alignedWithGdfCount ?? 0} / ${layer?.researchTracks?.divergencesFromGdfCount ?? 0}</div></div>
          </div>
          <div style="font-size:10px;font-weight:700;color:#94a3b8;margin-bottom:4px;">APPROVAL AUDIT TRAIL FOR SELECTED SOURCE (${history.length})</div>
          ${
            history.length === 0
              ? '<div style="font-size:10.5px;color:#64748b;">No research approval state changes logged yet (default OFF).</div>'
              : history
                  .slice(-8)
                  .reverse()
                  .map(
                    (h) => `
                    <div style="font-family:monospace;font-size:10px;color:#cbd5e1;margin-bottom:3px;">
                      [${escHtml(fmtTimeShort(h.timestampIso))}] ${escHtml(h.actor)}: ${h.previousApproved ? 'ON' : 'OFF'} → <strong style="color:${h.newApproved ? '#6ee7b7' : '#fda4af'};">${h.newApproved ? 'ON' : 'OFF'}</strong> (${escHtml(h.reason)})
                    </div>
                  `,
                  )
                  .join('')
          }
        </div>
      `;
    }
    return '';
  }

  function updateStatusChipsAndReadouts() {
    const src = getSelectedSource();
    const chipContainer = document.getElementById('gdfLiveDockEightStatuses');
    if (chipContainer) {
      const statuses = computeLiveEightStatuses(src);
      const toneStyles = {
        active: { border: 'rgba(16,185,129,0.6)', bg: 'rgba(16,185,129,0.15)', color: '#6ee7b7', dot: '●' },
        error: { border: 'rgba(244,63,94,0.6)', bg: 'rgba(244,63,94,0.16)', color: '#fda4af', dot: '✕' },
        pending: { border: 'rgba(245,158,11,0.55)', bg: 'rgba(245,158,11,0.14)', color: '#fde68a', dot: '◐' },
        inactive: { border: 'rgba(71,85,105,0.55)', bg: 'rgba(15,23,42,0.75)', color: '#94a3b8', dot: '○' },
      };
      chipContainer.innerHTML = statuses
        .map((st) => {
          const s = toneStyles[st.tone] || toneStyles.inactive;
          return `<span style="display:inline-flex;align-items:center;gap:4px;padding:3px 7px;border-radius:4px;border:1px solid ${s.border};background:${s.bg};color:${s.color};font-family:monospace;font-size:9.5px;font-weight:700;letter-spacing:0.3px;">${s.dot} ${escHtml(st.label)}</span>`;
        })
        .join('');
    }

    const gemStatusEl = document.getElementById('gdfLiveDockGeminiStatus');
    if (gemStatusEl) {
      const colorMap = {
        CONNECTED: '#34d399',
        CONNECTING: '#38bdf8',
        RECONNECTING: '#fbbf24',
        ERROR: '#f87171',
        DISCONNECTED: '#94a3b8',
      };
      const c = colorMap[dockState.geminiConnectionState] || '#94a3b8';
      gemStatusEl.style.color = c;
      gemStatusEl.textContent = `${dockState.geminiConnectionState} (${dockState.geminiModel})`;
    }

    const capStatusEl = document.getElementById('gdfLiveDockCaptureStatus');
    if (capStatusEl) {
      const cap = detectDisplayMediaSupport();
      if (!cap.supported) {
        capStatusEl.style.color = '#fbbf24';
        capStatusEl.textContent = 'UNSUPPORTED ON THIS DEVICE';
      } else if (dockState.capturePermissionState === 'DENIED' || dockState.capturePermissionState === 'BLOCKED') {
        capStatusEl.style.color = '#f87171';
        capStatusEl.textContent = `${dockState.capturePermissionState} (No Active Source)`;
      } else if (dockState.capturePermissionState === 'CANCELLED') {
        capStatusEl.style.color = '#fbbf24';
        capStatusEl.textContent = 'CANCELLED (No Source Selected)';
      } else if (dockState.frameAcquisitionState === 'VERIFYING') {
        capStatusEl.style.color = '#38bdf8';
        capStatusEl.textContent = `VERIFYING FRAMES (${dockState.captureSourceKind.replace(/_/g, ' ')})`;
      } else if (dockState.frameAcquisitionState === 'FAILED') {
        capStatusEl.style.color = '#f87171';
        capStatusEl.textContent = 'FRAME ACQUISITION FAILED';
      } else if (dockState.frameAcquisitionActive && dockState.capturePaused) {
        capStatusEl.style.color = '#fbbf24';
        capStatusEl.textContent = `PAUSED (${dockState.captureSourceKind.replace(/_/g, ' ')} · 0 frames sent)`;
      } else if (dockState.frameAcquisitionActive) {
        capStatusEl.style.color = '#34d399';
        capStatusEl.textContent = `ACTIVE · ${dockState.captureSourceKind.replace(/_/g, ' ')} (${dockState.lastVerifiedFrameDims || 'verified'})`;
      } else {
        capStatusEl.style.color = '#94a3b8';
        capStatusEl.textContent = 'INACTIVE (Permission Not Requested)';
      }
    }

    const lastFrameEl = document.getElementById('gdfLiveDockLastFrame');
    if (lastFrameEl) {
      const ts = dockState.lastFrameAtIso || src?.diagnostics?.lastFrameAtIso || null;
      lastFrameEl.textContent = ts
        ? `${fmtTimeShort(ts)}${dockState.lastEvidenceId ? ` · ${dockState.lastEvidenceId.slice(0, 12)}` : ''}`
        : 'None received';
    }

    const framesProcEl = document.getElementById('gdfLiveDockFramesProcessed');
    if (framesProcEl) {
      const totalSent = Math.max(dockState.framesSent, src?.diagnostics?.geminiLiveFramesSent ?? 0);
      const totalDropped = Math.max(dockState.framesDropped, src?.diagnostics?.geminiLiveFramesDropped ?? 0);
      const totalAccepted = Math.max(
        dockState.observationsAccepted,
        src?.diagnostics?.geminiLiveObservationsAccepted ?? 0,
      );
      const totalQuar = Math.max(
        dockState.observationsQuarantined,
        src?.diagnostics?.geminiLiveObservationsQuarantined ?? 0,
      );
      framesProcEl.textContent = `${totalSent} sent · ${totalAccepted} obs · ${totalDropped} dropped · ${totalQuar} quar`;
    }

    const lastObsBox = document.getElementById('gdfLiveDockLastObservationBox');
    if (lastObsBox) {
      const latestObs =
        dockState.lastObservation ||
        (dockState.snapshot?.recentGeminiLiveObservations || []).find(
          (o) => src && o.sourceId === src.sourceId,
        ) ||
        null;
      lastObsBox.innerHTML = renderLastObservationHtml(latestObs);
      lastObsBox.querySelectorAll('[data-dock-review-obs]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const obsId = btn.getAttribute('data-dock-review-obs');
          const dec = btn.getAttribute('data-dock-review-decision');
          const autoSrc = btn.getAttribute('data-dock-approve-source') === 'true';
          reviewObservationFromDock(obsId, dec, autoSrc);
        });
      });
    }

    const btnStart = document.getElementById('gdfLiveDockBtnStart');
    const btnPause = document.getElementById('gdfLiveDockBtnPause');
    const btnStop = document.getElementById('gdfLiveDockBtnStop');
    const running = Boolean(dockState.frameAcquisitionActive || dockState.ws);
    if (btnStart) {
      btnStart.disabled = running || !src;
      btnStart.style.opacity = running || !src ? '0.55' : '1';
    }
    if (btnPause) {
      btnPause.disabled = !dockState.frameAcquisitionActive;
      btnPause.style.opacity = !dockState.frameAcquisitionActive ? '0.45' : '1';
      btnPause.textContent = dockState.capturePaused ? '▶ RESUME' : '⏸ PAUSE';
    }
    if (btnStop) {
      btnStop.disabled = !running;
      btnStop.style.opacity = !running ? '0.45' : '1';
    }

    const approveCheckbox = document.getElementById('gdfLiveDockResearchApproveCheckbox');
    const approveStatusTag = document.getElementById('gdfLiveDockResearchApproveTag');
    if (approveCheckbox) {
      approveCheckbox.checked = Boolean(src?.researchApproved);
      approveCheckbox.disabled = !src;
    }
    if (approveStatusTag) {
      const on = Boolean(src?.researchApproved);
      approveStatusTag.textContent = on ? 'ON — EXTERNAL LAYER ONLY' : 'OFF (DEFAULT)';
      approveStatusTag.style.color = on ? '#6ee7b7' : '#94a3b8';
    }

    const drawerHost = document.getElementById('gdfLiveDockDrawerHost');
    if (drawerHost) {
      drawerHost.innerHTML = renderDrawerHtml(src);
      document.getElementById('gdfLiveDockCloseDrawer')?.addEventListener('click', () => {
        dockState.drawerMode = null;
        updateStatusChipsAndReadouts();
      });
    }
  }

  function renderDock() {
    const body = document.getElementById('gdfLiveDockBody');
    const collapseBtn = document.getElementById('gdfLiveDockToggleCollapse');
    if (body) {
      body.style.display = dockState.collapsed ? 'none' : 'block';
    }
    if (collapseBtn) {
      collapseBtn.textContent = dockState.collapsed ? '▾ Expand Dock' : '▴ Collapse Dock';
    }

    const sources = dockState.snapshot?.sources || [];
    const src = getSelectedSource();

    const selectEl = document.getElementById('gdfLiveDockSourceSelect');
    if (selectEl) {
      if (sources.length === 0) {
        selectEl.innerHTML = '<option value="">No registered YouTube sources yet</option>';
      } else {
        selectEl.innerHTML = sources
          .map((s) => {
            const label = `${displaySourceName(s)}${s.researchApproved ? ' [RESEARCH ON]' : ' [RESEARCH OFF]'}`;
            return `<option value="${escHtml(s.sourceId)}" ${s.sourceId === src?.sourceId ? 'selected' : ''}>${escHtml(label)}</option>`;
          })
          .join('');
      }
    }

    const capBanner = document.getElementById('gdfLiveDockDeviceDisclosure');
    if (capBanner) {
      const cap = detectDisplayMediaSupport();
      capBanner.textContent = `${cap.reason} Legal & Platform Notice: YouTube streams are watched only via official embedded playback and user-authorized screen capture; no scraping or unauthorized stream extraction is performed.`;
    }

    mountDockedYouTubePlayer(src);
    updateStatusChipsAndReadouts();
  }

  function wireDockListeners() {
    const root = document.getElementById('gdfYouTubeLiveDockSection');
    if (!root) return;

    document.getElementById('gdfLiveDockToggleCollapse')?.addEventListener('click', () => {
      dockState.collapsed = !dockState.collapsed;
      renderDock();
    });

    document.getElementById('gdfLiveDockBtnRegister')?.addEventListener('click', quickRegisterYouTubeFromDock);
    document.getElementById('gdfLiveDockUrlInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        quickRegisterYouTubeFromDock();
      }
    });

    document.getElementById('gdfLiveDockSourceSelect')?.addEventListener('change', (e) => {
      const nextId = e.target.value;
      if (nextId !== dockState.selectedSourceId) {
        if (dockState.frameAcquisitionActive || dockState.ws) {
          stopGeminiLiveVisualIntelligence(false, 'Switched source — stopped previous Gemini Live session.');
        }
        dockState.selectedSourceId = nextId;
        dockState.lastObservation = null;
        renderDock();
      }
    });

    document.getElementById('gdfLiveDockIntervalSelect')?.addEventListener('change', (e) => {
      const val = Math.max(1000, Math.min(10000, Number(e.target.value) || 2000));
      dockState.samplingIntervalMs = val;
      if (dockState.captureTimer && dockState.frameAcquisitionActive) {
        clearInterval(dockState.captureTimer);
        dockState.captureTimer = setInterval(() => captureAndSendOneLiveFrame(false), val);
      }
    });

    document.getElementById('gdfLiveDockCropSelect')?.addEventListener('change', (e) => {
      dockState.cropMode = e.target.value === 'FULL_CAPTURE' ? 'FULL_CAPTURE' : 'AUTO_PLAYER';
      updateStatusChipsAndReadouts();
    });

    document.getElementById('gdfLiveDockBtnStart')?.addEventListener('click', startGeminiLiveVisualIntelligence);
    document.getElementById('gdfLiveDockBtnPause')?.addEventListener('click', togglePauseResumeLiveDock);
    document.getElementById('gdfLiveDockBtnStop')?.addEventListener('click', () =>
      stopGeminiLiveVisualIntelligence(true),
    );
    document.getElementById('gdfLiveDockBtnRefresh')?.addEventListener('click', () => refreshDockSnapshot(false));

    document.getElementById('gdfLiveDockResearchApproveCheckbox')?.addEventListener('change', (e) => {
      toggleResearchApprovalForSelectedSource(Boolean(e.target.checked));
    });

    document.getElementById('gdfLiveDockBtnViewObs')?.addEventListener('click', () => {
      dockState.drawerMode = dockState.drawerMode === 'observations' ? null : 'observations';
      updateStatusChipsAndReadouts();
    });
    document.getElementById('gdfLiveDockBtnHistory')?.addEventListener('click', () => {
      dockState.drawerMode = dockState.drawerMode === 'history' ? null : 'history';
      updateStatusChipsAndReadouts();
    });
    document.getElementById('gdfLiveDockBtnResearchLayer')?.addEventListener('click', () => {
      dockState.drawerMode = dockState.drawerMode === 'research' ? null : 'research';
      updateStatusChipsAndReadouts();
    });

    document.getElementById('gdfLiveDockBtnOpenPanel14')?.addEventListener('click', () => {
      const panel = document.getElementById('panelVofiYouTubeObservatory');
      if (panel) {
        panel.classList.add('open');
        panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
        if (typeof window.gdfVofiRefreshObservatory === 'function') {
          window.gdfVofiRefreshObservatory();
        }
      }
    });

    document.getElementById('gdfLiveDockEmbedModeSelect')?.addEventListener('change', (e) => {
      const nextMode = e.target.value === 'nocookie' ? 'nocookie' : 'standard';
      if (window.gdfYouTubeEmbedHelper && typeof window.gdfYouTubeEmbedHelper.setMode === 'function') {
        window.gdfYouTubeEmbedHelper.setMode(nextMode);
      }
      dockState.mountedEmbedMode = null;
      mountDockedYouTubePlayer(getSelectedSource());
    });

    document.getElementById('gdfLiveDockBtnOpenYouTubeExternal')?.addEventListener('click', () => {
      const src = getSelectedSource();
      if (!src || !src.youtubeVideoId) {
        setDockNote('Select or register a YouTube livestream first to open it externally.', true);
        return;
      }
      if (window.gdfYouTubeEmbedHelper?.openExternalYouTube) {
        window.gdfYouTubeEmbedHelper.openExternalYouTube(src.youtubeVideoId);
        setDockNote(
          'Opened livestream in your external browser. You can now click "START GDF VISUAL INTELLIGENCE" or use Panel 14 to capture that browser window directly.',
          false,
        );
      }
    });

    document.getElementById('gdfLiveDockBtnEmbedDiag')?.addEventListener('click', () => {
      const src = getSelectedSource();
      const qs = src?.youtubeVideoId ? `?videoId=${encodeURIComponent(src.youtubeVideoId)}` : '';
      const a = document.createElement('a');
      a.href = `/vofi-youtube-embed-diagnostic.html${qs}`;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
    });

    const btnSignInYt = document.getElementById('gdfLiveDockBtnSignInYouTube');
    if (btnSignInYt && window.gdfDesktop && window.gdfDesktop.isElectronDesktop) {
      btnSignInYt.style.display = 'inline-block';
      btnSignInYt.addEventListener('click', () => {
        if (window.gdfYouTubeDesktopAuth?.openSignIn) {
          dockState.youtubeAuthState = 'SIGNING_IN';
          setDockNote(
            'Opening GDF in-app YouTube Sign-In window (same persistent Chromium profile). After signing in, the embedded player will reload automatically.',
            false,
          );
          updateStatusChipsAndReadouts();
          window.gdfYouTubeDesktopAuth.openSignIn().catch((err) => {
            setDockNote(`Could not open YouTube Sign-In window: ${err?.message || String(err)}`, true);
          });
        }
      });
    }

    if (window.gdfDesktop && window.gdfDesktop.isElectronDesktop) {
      if (typeof window.gdfDesktop.getYouTubeAuthStatus === 'function') {
        window.gdfDesktop.getYouTubeAuthStatus().then((status) => {
          dockState.youtubeAuthState = status?.authWindowOpen
            ? 'SIGNING_IN'
            : status?.signedIn
              ? 'SIGNED_IN'
              : 'NOT_SIGNED_IN';
          updateStatusChipsAndReadouts();
        }).catch(() => {});
      }

      window.addEventListener('gdf:youtube-auth-changed', (ev) => {
        const detail = ev?.detail || {};
        dockState.youtubeAuthState = detail.authWindowOpen
          ? 'SIGNING_IN'
          : detail.signedIn
            ? 'SIGNED_IN'
            : 'NOT_SIGNED_IN';
        if (detail.reason === 'signin_completed' && detail.signedIn) {
          setDockNote(
            'YouTube Sign-In confirmed in GDF persistent profile! Reloading embedded YouTube livestream player...',
            false,
          );
          dockState.mountedVideoId = null;
          dockState.mountedEmbedMode = null;
          mountDockedYouTubePlayer(getSelectedSource());
        } else if (detail.reason === 'signed_out') {
          setDockNote('Signed out of YouTube in GDF persistent desktop profile.', false);
          dockState.mountedVideoId = null;
          mountDockedYouTubePlayer(getSelectedSource());
        }
        updateStatusChipsAndReadouts();
      });

      window.addEventListener('gdf:desktop-navigation-notice', (ev) => {
        const detail = ev?.detail || {};
        if (detail.message) {
          setDockNote(detail.message, detail.level === 'error' || detail.level === 'warning');
        }
      });
    }

    window.addEventListener('gdf:youtube-embed-mode-changed', () => {
      dockState.mountedEmbedMode = null;
      mountDockedYouTubePlayer(getSelectedSource());
    });

    if (window.gdfDesktop && typeof window.gdfDesktop.onForceStopCapture === 'function') {
      window.gdfDesktop.onForceStopCapture((reason) => {
        if (dockState.mediaStream || dockState.ws) {
          stopGeminiLiveVisualIntelligence(false, `Desktop capture stopped (${reason}).`);
        }
      });
    }

    // Cleanly release all media tracks & WebSocket on page navigation/unload
    const cleanupOnUnload = () => {
      if (dockState.mediaStream || dockState.ws) {
        stopGeminiLiveVisualIntelligence(false);
      }
    };
    window.addEventListener('beforeunload', cleanupOnUnload);
    window.addEventListener('pagehide', cleanupOnUnload);

    // Expose hook so Panel 14 can trigger dock refresh when sources are edited/added there
    window.gdfVofiRefreshLiveDock = () => refreshDockSnapshot(true);

    // Initial load
    refreshDockSnapshot(true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireDockListeners);
  } else {
    wireDockListeners();
  }
})();
