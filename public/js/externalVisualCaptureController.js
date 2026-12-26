/**
 * @file public/js/externalVisualCaptureController.js
 * @description Platform-Agnostic On-Demand External Visual Capture Controller & Pending Review UI.
 *
 * Replaces all YouTube-specific observatory/embed/dock code with a clean, on-demand
 * user-initiated external capture pipeline supporting:
 *   1. Windows Desktop (Electron desktopCapturer via window.gdfAcquireDisplayMedia)
 *   2. Desktop Browsers (Chrome, Edge, Firefox via navigator.mediaDevices.getDisplayMedia)
 *   3. Native Android (MediaProjection via window.GdfAndroidMediaProjection; never faked when absent)
 *
 * Strictly enforces:
 *   - Zero compulsory source registration before capture.
 *   - Zero fixed dock below the candlestick chart (on-demand modal + collapsed-by-default Panel 14).
 *   - Dynamic window resize and movement resilience (reads videoWidth/videoHeight every frame).
 *   - Explicit structured failure diagnostics (PERMISSION_DENIED, STREAM_ENDED, INVALID_FRAME,
 *     WEBSOCKET_DISCONNECT, GEMINI_ERROR, ANDROID_BRIDGE_UNAVAILABLE).
 *   - Every observation tagged USER_PROVIDED_EXTERNAL_DATA behind the mandatory manual approval gate,
 *     with Direct Visual Evidence, OCR Text, and Inferred Interpretation rendered in distinct blocks.
 */
(function initExternalVisualCaptureController() {
  'use strict';

  const MAX_CANVAS_WIDTH = 1024;
  const JPEG_QUALITY = 0.82;

  function escHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function buildApiUrl(path) {
    if (typeof window.buildApiUrl === 'function') {
      return window.buildApiUrl(path);
    }
    const base =
      typeof window.GDF_API_BASE_URL === 'string' && /^https?:\/\//i.test(window.GDF_API_BASE_URL)
        ? window.GDF_API_BASE_URL.replace(/\/+$/, '')
        : '';
    return `${base}${path.startsWith('/') ? path : '/' + path}`;
  }

  function buildWsUrl(wsPath, ticket) {
    if (typeof window.gdfBuildVofiWsUrl === 'function') {
      return window.gdfBuildVofiWsUrl(wsPath, ticket);
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}${wsPath}?ticket=${encodeURIComponent(ticket)}`;
  }

  let cachedCsrfToken = null;
  async function ensureOperatorSessionHeaders(forceRefresh) {
    if (typeof window.gdfEnsureOperatorSession === 'function') {
      try {
        const res = await window.gdfEnsureOperatorSession();
        if (res && typeof res.csrfToken === 'string') {
          cachedCsrfToken = res.csrfToken;
        }
      } catch (_) {}
    }
    if (!cachedCsrfToken && typeof window.gdfOperatorCsrfToken === 'string' && window.gdfOperatorCsrfToken) {
      cachedCsrfToken = window.gdfOperatorCsrfToken;
    }
    if (!cachedCsrfToken || forceRefresh) {
      try {
        const res = await fetch(buildApiUrl('/api/auth/operator-session'), {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ role: 'gdf_operator' }),
        });
        if (res.ok) {
          const data = await res.json().catch(() => null);
          if (data && typeof data.csrfToken === 'string') {
            cachedCsrfToken = data.csrfToken;
          }
        }
      } catch (_) {}
    }
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (cachedCsrfToken) {
      headers['X-GDF-CSRF-Token'] = cachedCsrfToken;
    }
    return headers;
  }

  async function apiGet(path) {
    const res = await fetch(buildApiUrl(path), {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) {
      throw new Error(data?.error || `HTTP ${res.status} calling ${path}`);
    }
    return data;
  }

  async function apiPost(path, body) {
    let headers = await ensureOperatorSessionHeaders(false);
    let res = await fetch(buildApiUrl(path), {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify(body || {}),
    });
    if (res.status === 401 || res.status === 403) {
      headers = await ensureOperatorSessionHeaders(true);
      res = await fetch(buildApiUrl(path), {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify(body || {}),
      });
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) {
      const err = new Error(data?.error || `HTTP ${res.status} calling ${path}`);
      err.errorCode = data?.errorCode || null;
      err.httpStatus = res.status;
      throw err;
    }
    return data;
  }

  async function apiDelete(path) {
    let headers = await ensureOperatorSessionHeaders(false);
    let res = await fetch(buildApiUrl(path), {
      method: 'DELETE',
      credentials: 'include',
      headers,
    });
    if (res.status === 401 || res.status === 403) {
      headers = await ensureOperatorSessionHeaders(true);
      res = await fetch(buildApiUrl(path), {
        method: 'DELETE',
        credentials: 'include',
        headers,
      });
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) {
      throw new Error(data?.error || `HTTP ${res.status} calling ${path}`);
    }
    return data;
  }

  // =========================================================================
  // Platform Detection (Honest Capabilities — Never Fakes Android Capture)
  // =========================================================================
  function detectPlatformCapabilities(userAgentOverride) {
    const ua = String(
      userAgentOverride !== undefined ? userAgentOverride : navigator.userAgent || '',
    );
    const isElectron = Boolean(window.gdfDesktop && window.gdfDesktop.isElectronDesktop);
    const isAndroid = /Android/i.test(ua);
    const hasAndroidBridge = Boolean(
      window.GdfAndroidMediaProjection &&
        typeof window.GdfAndroidMediaProjection.requestPermission === 'function' &&
        typeof window.GdfAndroidMediaProjection.startCapture === 'function',
    );
    const hasDisplayMedia = Boolean(
      navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function',
    );

    if (isElectron) {
      return {
        platform: 'WINDOWS_ELECTRON_DESKTOP',
        supported: true,
        label: 'Windows Desktop (Electron Native Window & Monitor Capture)',
        mechanism: 'Electron desktopCapturer + setDisplayMediaRequestHandler',
        diagnosticCode: null,
        diagnosticMessage: null,
      };
    }

    if (isAndroid) {
      if (hasAndroidBridge) {
        return {
          platform: 'ANDROID_MEDIA_PROJECTION',
          supported: true,
          label: 'Android Native (MediaProjection Bridge)',
          mechanism: 'window.GdfAndroidMediaProjection (MediaProjection Foreground Service)',
          diagnosticCode: null,
          diagnosticMessage: null,
        };
      }
      return {
        platform: 'ANDROID_MEDIA_PROJECTION',
        supported: false,
        label: 'Android Browser (Native MediaProjection Bridge Unavailable)',
        mechanism: 'None — mobile browser does not expose getDisplayMedia',
        diagnosticCode: 'ANDROID_BRIDGE_UNAVAILABLE',
        diagnosticMessage:
          'Android browsers do not expose getDisplayMedia(). Live screen capture on Android requires the native GDF Android wrapper providing window.GdfAndroidMediaProjection. You can still upload external screenshots in Panel 14.',
      };
    }

    if (hasDisplayMedia) {
      return {
        platform: 'BROWSER_DISPLAY_MEDIA',
        supported: true,
        label: 'Desktop Browser (Screen / Application Window Capture)',
        mechanism: 'navigator.mediaDevices.getDisplayMedia()',
        diagnosticCode: null,
        diagnosticMessage: null,
      };
    }

    return {
      platform: 'UNKNOWN',
      supported: false,
      label: 'Unsupported Capture Environment',
      mechanism: 'None',
      diagnosticCode: 'UNSUPPORTED_CAPTURE_ENVIRONMENT',
      diagnosticMessage:
        'This browser environment does not support screen capture (getDisplayMedia unavailable and no native capture bridge detected).',
    };
  }

  // =========================================================================
  // Live Capture Controller State
  // =========================================================================
  const state = {
    lifecycle: 'IDLE', // IDLE | STARTING | ACTIVE | PAUSED | ERROR
    sessionId: null,
    targetLabel: 'No target selected',
    capturePlatform: detectPlatformCapabilities().platform,
    displaySurface: 'unknown',
    declaredInstrument: 'XAUUSD / GC',
    preferredPlatformProfile: 'AUTO',
    intervalMs: 2000,
    geminiState: 'DISCONNECTED',
    model: 'gemini-4-live',
    framesSent: 0,
    framesAcked: 0,
    framesDropped: 0,
    transientEmptyFrames: 0,
    resizeCount: 0,
    lastDimensions: null,
    lastFrameAtIso: null,
    lastAckAtIso: null,
    lastSha256: null,
    lastObservation: null,
    lastDiagnostic: null,
    recentDiagnostics: [],
    panelTab: 'PENDING_REVIEW',
    snapshot: null,
    modalOpen: false,
  };

  let mediaStream = null;
  let videoEl = null;
  let captureCanvas = null;
  let captureTimer = null;
  let ws = null;
  let frameSeq = 0;
  let activeAndroidCapture = false;

  function recordDiagnostic(code, message) {
    const entry = {
      code: String(code || 'GEMINI_ERROR'),
      message: String(message || 'Unknown capture diagnostic.'),
      timestampIso: new Date().toISOString(),
    };
    state.lastDiagnostic = entry;
    state.recentDiagnostics.unshift(entry);
    if (state.recentDiagnostics.length > 20) {
      state.recentDiagnostics.length = 20;
    }
    updateModalUi();
    updatePanelBanner(`${entry.code}: ${entry.message}`, true);
  }

  function clearDiagnostic() {
    state.lastDiagnostic = null;
  }

  function updatePanelBanner(message, isError) {
    const el = document.getElementById('vofiStatusBanner');
    if (!el) return;
    if (!message) {
      el.style.display = 'none';
      el.textContent = '';
      return;
    }
    el.style.display = 'block';
    el.style.borderColor = isError ? 'rgba(244,63,94,0.55)' : 'rgba(56,189,248,0.45)';
    el.style.color = isError ? '#fda4af' : '#7dd3fc';
    el.textContent = message;
  }

  function stopMediaTracksOnly() {
    if (mediaStream) {
      try {
        mediaStream.getTracks().forEach((t) => t.stop());
      } catch (_) {}
      mediaStream = null;
    }
    if (videoEl) {
      try {
        videoEl.srcObject = null;
      } catch (_) {}
    }
  }

  function stopTimerOnly() {
    if (captureTimer) {
      clearInterval(captureTimer);
      captureTimer = null;
    }
  }

  function closeWebSocketOnly(sendStopSignal) {
    const socket = ws;
    ws = null;
    if (socket) {
      try {
        if (sendStopSignal && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'stop' }));
        }
      } catch (_) {}
      try {
        socket.close(1000, 'user_stopped');
      } catch (_) {}
    }
    state.geminiState = 'DISCONNECTED';
  }

  function mapDisplayMediaError(err) {
    const name = String(err?.name || '');
    const msg = String(err?.message || 'Display capture permission denied or cancelled.');
    if (
      name === 'NotAllowedError' ||
      name === 'AbortError' ||
      name === 'PermissionDeniedError' ||
      /denied|cancel|not allowed/i.test(msg)
    ) {
      return { code: 'PERMISSION_DENIED', message: msg };
    }
    return { code: 'STREAM_ENDED', message: msg };
  }

  function resolveStreamMetadata(stream) {
    const track = stream.getVideoTracks()[0];
    const settings = track && typeof track.getSettings === 'function' ? track.getSettings() : {};
    const picked = stream.__gdfDesktopPickedSource || null;
    const rawSurface = String(
      picked?.kind === 'screen'
        ? 'monitor'
        : picked?.kind === 'window'
          ? 'window'
          : settings.displaySurface || 'unknown',
    ).toLowerCase();

    const displaySurface =
      rawSurface === 'monitor' ||
      rawSurface === 'window' ||
      rawSurface === 'browser'
        ? rawSurface
        : 'unknown';

    const targetLabel =
      (picked && picked.name) ||
      (track && track.label) ||
      (displaySurface === 'monitor' ? 'External Monitor' : 'External Application Window');

    return { track, displaySurface, targetLabel };
  }

  function attachVideoAndTrackListeners(stream) {
    const previewEl = document.getElementById('gdfExtCapPreviewVideo');
    if (!videoEl) {
      videoEl = document.createElement('video');
      videoEl.muted = true;
      videoEl.playsInline = true;
      videoEl.autoplay = true;
    }
    videoEl.srcObject = stream;
    videoEl.play().catch(() => {});

    if (previewEl) {
      previewEl.srcObject = stream;
      previewEl.play().catch(() => {});
    }

    videoEl.onresize = () => {
      const w = videoEl?.videoWidth || 0;
      const h = videoEl?.videoHeight || 0;
      if (w > 0 && h > 0) {
        if (
          state.lastDimensions &&
          (state.lastDimensions.width !== w || state.lastDimensions.height !== h)
        ) {
          state.resizeCount += 1;
        }
        state.lastDimensions = { width: w, height: h };
        updateModalUi();
      }
    };

    const track = stream.getVideoTracks()[0];
    if (track) {
      track.onended = () => {
        if (state.lifecycle === 'ACTIVE' || state.lifecycle === 'PAUSED') {
          recordDiagnostic(
            'STREAM_ENDED',
            'The captured external window or display stream ended (closed or stopped by user/OS).',
          );
          stopCapture('stream_ended', true);
        }
      };
    }
  }

  function sendFramePayloadOverWs(payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (!payload || typeof payload.jpegBase64 !== 'string' || payload.jpegBase64.length < 100) {
      recordDiagnostic('INVALID_FRAME', 'Refused to transmit empty or malformed JPEG frame.');
      return false;
    }
    if (!payload.width || !payload.height || payload.width <= 0 || payload.height <= 0) {
      recordDiagnostic('INVALID_FRAME', 'Refused to transmit zero-dimension frame.');
      return false;
    }

    frameSeq += 1;
    const nowMs = payload.capturedAtMs || Date.now();
    const msg = {
      type: 'frame',
      jpegBase64: payload.jpegBase64,
      width: payload.width,
      height: payload.height,
      frameSeq,
      capturedAtMs: nowMs,
      frameAcquiredAtIso: new Date(nowMs).toISOString(),
      capturePlatform: state.capturePlatform,
      displaySurface: payload.displaySurface || state.displaySurface,
      targetLabel: payload.targetLabel || state.targetLabel,
      analysisCadenceMs: Math.max(2500, state.intervalMs * 2),
    };

    try {
      ws.send(JSON.stringify(msg));
      state.framesSent += 1;
      state.lastFrameAtIso = msg.frameAcquiredAtIso;
      if (
        state.lastDimensions &&
        (state.lastDimensions.width !== payload.width || state.lastDimensions.height !== payload.height)
      ) {
        state.resizeCount += 1;
      }
      state.lastDimensions = { width: payload.width, height: payload.height };
      updateModalUi();
      return true;
    } catch (err) {
      recordDiagnostic(
        'WEBSOCKET_DISCONNECT',
        `Failed to send captured frame over WebSocket: ${err?.message || String(err)}`,
      );
      return false;
    }
  }

  function captureVideoFrameTick() {
    if (state.lifecycle !== 'ACTIVE') return;
    if (!videoEl || !mediaStream) return;
    const track = mediaStream.getVideoTracks()[0];
    if (!track || track.readyState !== 'live') {
      recordDiagnostic('STREAM_ENDED', 'Captured video track is no longer live.');
      stopCapture('track_not_live', true);
      return;
    }

    const vw = videoEl.videoWidth || 0;
    const vh = videoEl.videoHeight || 0;
    if (vw <= 0 || vh <= 0) {
      // Transient resize/window-drag frame — skip cleanly without killing capture
      state.transientEmptyFrames += 1;
      updateModalUi();
      return;
    }

    const scale = vw > MAX_CANVAS_WIDTH ? MAX_CANVAS_WIDTH / vw : 1;
    const outW = Math.max(16, Math.round(vw * scale));
    const outH = Math.max(16, Math.round(vh * scale));

    if (!captureCanvas) {
      captureCanvas = document.createElement('canvas');
    }
    if (captureCanvas.width !== outW || captureCanvas.height !== outH) {
      captureCanvas.width = outW;
      captureCanvas.height = outH;
    }

    const ctx = captureCanvas.getContext('2d', { alpha: false });
    if (!ctx) return;

    try {
      ctx.drawImage(videoEl, 0, 0, outW, outH);
      const dataUrl = captureCanvas.toDataURL('image/jpeg', JPEG_QUALITY);
      const commaIdx = dataUrl.indexOf(',');
      if (commaIdx === -1) {
        recordDiagnostic('INVALID_FRAME', 'Canvas JPEG encoder returned malformed data URL.');
        return;
      }
      const jpegBase64 = dataUrl.slice(commaIdx + 1);
      sendFramePayloadOverWs({
        jpegBase64,
        width: outW,
        height: outH,
        capturedAtMs: Date.now(),
        displaySurface: state.displaySurface,
        targetLabel: state.targetLabel,
      });
    } catch (err) {
      recordDiagnostic(
        'INVALID_FRAME',
        `Frame capture failed during window draw: ${err?.message || String(err)}`,
      );
    }
  }

  async function openGeminiLiveWebSocket(ticketPayload) {
    return new Promise((resolve, reject) => {
      const wsUrl = buildWsUrl(ticketPayload.wsPath || '/ws/vofi-live', ticketPayload.ticket);
      const socket = new WebSocket(wsUrl);
      ws = socket;
      state.geminiState = 'CONNECTING';
      updateModalUi();

      let opened = false;
      const openTimeout = setTimeout(() => {
        if (!opened) {
          try {
            socket.close();
          } catch (_) {}
          reject(new Error('Timed out connecting to GDF Gemini Live WebSocket broker.'));
        }
      }, 15_000);

      socket.onopen = () => {
        opened = true;
        clearTimeout(openTimeout);
        resolve(socket);
      };

      socket.onmessage = (event) => {
        let msg;
        try {
          msg = JSON.parse(String(event.data || '{}'));
        } catch {
          return;
        }
        handleServerWsMessage(msg);
      };

      socket.onerror = () => {
        if (!opened) {
          clearTimeout(openTimeout);
          reject(new Error('WebSocket connection error while opening /ws/vofi-live.'));
        } else {
          recordDiagnostic(
            'WEBSOCKET_DISCONNECT',
            'WebSocket transport encountered an error on /ws/vofi-live.',
          );
        }
      };

      socket.onclose = (ev) => {
        const wasActive = state.lifecycle === 'ACTIVE' || state.lifecycle === 'PAUSED';
        state.geminiState = 'DISCONNECTED';
        if (wasActive && ev.code !== 1000) {
          recordDiagnostic(
            'WEBSOCKET_DISCONNECT',
            `Gemini Live WebSocket closed unexpectedly (code=${ev.code}${ev.reason ? `, reason=${ev.reason}` : ''}).`,
          );
          stopCapture('ws_closed', true);
        } else {
          updateModalUi();
        }
      };
    });
  }

  function handleServerWsMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'status':
        state.geminiState = msg.geminiConnectionState || state.geminiState;
        if (msg.model) state.model = msg.model;
        if (msg.sessionId) state.sessionId = msg.sessionId;
        updateModalUi();
        break;

      case 'frame_ack':
        state.framesAcked += 1;
        state.lastAckAtIso = msg.ackAtIso || new Date().toISOString();
        state.lastSha256 = msg.sha256Digest || state.lastSha256;
        if (msg.width && msg.height) {
          state.lastDimensions = { width: msg.width, height: msg.height };
        }
        updateModalUi();
        break;

      case 'target_changed_ack':
        if (msg.targetLabel) state.targetLabel = msg.targetLabel;
        updateModalUi();
        break;

      case 'observation':
        if (msg.observation) {
          state.lastObservation = msg.observation;
          updateModalUi();
          void refreshPendingReview();
        }
        break;

      case 'diagnostic':
        recordDiagnostic(msg.code || 'GEMINI_ERROR', msg.message || 'Server diagnostic emitted.');
        break;

      case 'quarantine':
        recordDiagnostic(
          'GEMINI_ERROR',
          `Malformed Gemini output quarantined (${(msg.quarantine?.rejectionReasons || []).join('; ') || 'schema mismatch'}).`,
        );
        break;

      default:
        break;
    }
  }

  // =========================================================================
  // Android Native MediaProjection Callback Hooks
  // =========================================================================
  window.__gdfOnAndroidMediaProjectionFrame = function onAndroidFrame(payload) {
    if (!activeAndroidCapture || state.lifecycle !== 'ACTIVE') return;
    if (!payload || typeof payload !== 'object') {
      recordDiagnostic('INVALID_FRAME', 'Android MediaProjection bridge sent an empty frame payload.');
      return;
    }
    sendFramePayloadOverWs({
      jpegBase64: payload.jpegBase64,
      width: Number(payload.width || 0),
      height: Number(payload.height || 0),
      capturedAtMs: Number(payload.capturedAtMs || Date.now()),
      displaySurface: 'android_screen',
      targetLabel: payload.targetLabel || state.targetLabel || 'Android Screen (MediaProjection)',
    });
  };

  window.__gdfOnAndroidMediaProjectionError = function onAndroidError(code, message) {
    recordDiagnostic(code || 'STREAM_ENDED', message || 'Android MediaProjection reported an error.');
    if (code === 'PERMISSION_DENIED' || code === 'STREAM_ENDED') {
      stopCapture('android_error', true);
    }
  };

  // =========================================================================
  // Core Lifecycle Controls: Start / Pause / Resume / Change Target / Stop
  // =========================================================================
  async function startCapture(options) {
    const opts = options || {};
    clearDiagnostic();

    const caps = detectPlatformCapabilities();
    state.capturePlatform = caps.platform;

    if (!caps.supported) {
      state.lifecycle = 'ERROR';
      recordDiagnostic(
        caps.diagnosticCode || 'UNSUPPORTED_CAPTURE_ENVIRONMENT',
        caps.diagnosticMessage || 'Capture unsupported in this runtime.',
      );
      return { ok: false, code: caps.diagnosticCode, error: caps.diagnosticMessage };
    }

    if (state.lifecycle === 'ACTIVE' || state.lifecycle === 'PAUSED') {
      stopCapture('restart', false);
    }

    state.lifecycle = 'STARTING';
    state.declaredInstrument = String(opts.declaredInstrument || state.declaredInstrument || 'XAUUSD / GC').trim();
    state.preferredPlatformProfile = String(opts.preferredPlatformProfile || state.preferredPlatformProfile || 'AUTO').trim();
    state.intervalMs = Math.max(1000, Math.min(10000, Number(opts.intervalMs || state.intervalMs || 2000)));
    state.framesSent = 0;
    state.framesAcked = 0;
    state.framesDropped = 0;
    state.transientEmptyFrames = 0;
    state.resizeCount = 0;
    frameSeq = 0;
    updateModalUi();

    try {
      // 1. Acquire real external visual surface FIRST (user-authorized OS picker)
      if (caps.platform === 'ANDROID_MEDIA_PROJECTION') {
        state.displaySurface = 'android_screen';
        state.targetLabel = 'Android Screen (MediaProjection)';
      } else {
        const acquireFn =
          typeof window.gdfAcquireDisplayMedia === 'function'
            ? window.gdfAcquireDisplayMedia
            : (c) => navigator.mediaDevices.getDisplayMedia(c);
        const stream = await acquireFn({
          video: { frameRate: { ideal: 2, max: 5 } },
          audio: false,
        });
        mediaStream = stream;
        const meta = resolveStreamMetadata(stream);
        state.displaySurface = meta.displaySurface;
        state.targetLabel = meta.targetLabel;
      }

      // 2. Mint single-use Live ticket (ZERO compulsory source registration!)
      let ticketData;
      try {
        ticketData = await apiPost('/api/vofi/live/session-token', {
          targetLabel: state.targetLabel,
          capturePlatform: state.capturePlatform,
          surfaceType: state.displaySurface,
          declaredInstrument: state.declaredInstrument,
          preferredPlatformProfile: state.preferredPlatformProfile,
        });
      } catch (tokenErr) {
        stopMediaTracksOnly();
        state.lifecycle = 'ERROR';
        const code = tokenErr?.errorCode === 'GEMINI_ERROR' ? 'GEMINI_ERROR' : 'WEBSOCKET_DISCONNECT';
        recordDiagnostic(code, tokenErr?.message || 'Failed to mint Gemini Live session ticket.');
        return { ok: false, code, error: tokenErr?.message };
      }

      state.sessionId = ticketData.sessionId || null;
      state.model = ticketData.model || state.model;

      // 3. Connect WebSocket to /ws/vofi-live
      try {
        await openGeminiLiveWebSocket(ticketData);
      } catch (wsErr) {
        stopMediaTracksOnly();
        state.lifecycle = 'ERROR';
        recordDiagnostic('WEBSOCKET_DISCONNECT', wsErr?.message || 'WebSocket connection failed.');
        return { ok: false, code: 'WEBSOCKET_DISCONNECT', error: wsErr?.message };
      }

      // 4. Begin frame streaming
      state.lifecycle = 'ACTIVE';
      if (caps.platform === 'ANDROID_MEDIA_PROJECTION') {
        activeAndroidCapture = true;
        window.GdfAndroidMediaProjection.startCapture(state.intervalMs);
      } else if (mediaStream) {
        attachVideoAndTrackListeners(mediaStream);
        stopTimerOnly();
        captureTimer = setInterval(captureVideoFrameTick, state.intervalMs);
        setTimeout(captureVideoFrameTick, 650);
      }

      updateModalUi();
      void refreshPendingReview();
      return { ok: true, sessionId: state.sessionId, targetLabel: state.targetLabel };
    } catch (err) {
      stopMediaTracksOnly();
      closeWebSocketOnly(false);
      state.lifecycle = 'ERROR';
      const mapped = mapDisplayMediaError(err);
      recordDiagnostic(mapped.code, mapped.message);
      return { ok: false, code: mapped.code, error: mapped.message };
    }
  }

  function pauseCapture() {
    if (state.lifecycle !== 'ACTIVE') return;
    state.lifecycle = 'PAUSED';
    if (activeAndroidCapture && window.GdfAndroidMediaProjection?.pauseCapture) {
      try {
        window.GdfAndroidMediaProjection.pauseCapture();
      } catch (_) {}
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'pause' }));
      } catch (_) {}
    }
    updateModalUi();
  }

  function resumeCapture() {
    if (state.lifecycle !== 'PAUSED') return;
    state.lifecycle = 'ACTIVE';
    if (activeAndroidCapture && window.GdfAndroidMediaProjection?.resumeCapture) {
      try {
        window.GdfAndroidMediaProjection.resumeCapture();
      } catch (_) {}
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'resume' }));
      } catch (_) {}
    }
    if (!activeAndroidCapture) {
      setTimeout(captureVideoFrameTick, 250);
    }
    updateModalUi();
  }

  async function changeTarget() {
    if (state.lifecycle !== 'ACTIVE' && state.lifecycle !== 'PAUSED') {
      return startCapture();
    }
    clearDiagnostic();

    if (activeAndroidCapture && window.GdfAndroidMediaProjection?.changeTarget) {
      try {
        window.GdfAndroidMediaProjection.changeTarget();
        return { ok: true };
      } catch (err) {
        recordDiagnostic('PERMISSION_DENIED', err?.message || 'Android target change failed.');
        return { ok: false };
      }
    }

    try {
      const acquireFn =
        typeof window.gdfAcquireDisplayMedia === 'function'
          ? window.gdfAcquireDisplayMedia
          : (c) => navigator.mediaDevices.getDisplayMedia(c);
      const nextStream = await acquireFn({
        video: { frameRate: { ideal: 2, max: 5 } },
        audio: false,
      });

      const oldStream = mediaStream;
      mediaStream = nextStream;
      const meta = resolveStreamMetadata(nextStream);
      state.displaySurface = meta.displaySurface;
      state.targetLabel = meta.targetLabel;
      attachVideoAndTrackListeners(nextStream);

      if (oldStream) {
        try {
          oldStream.getTracks().forEach((t) => {
            t.onended = null;
            t.stop();
          });
        } catch (_) {}
      }

      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'target_changed',
            targetLabel: state.targetLabel,
            capturePlatform: state.capturePlatform,
            displaySurface: state.displaySurface,
          }),
        );
      }

      if (state.lifecycle === 'ACTIVE') {
        setTimeout(captureVideoFrameTick, 350);
      }
      updateModalUi();
      return { ok: true, targetLabel: state.targetLabel };
    } catch (err) {
      const mapped = mapDisplayMediaError(err);
      recordDiagnostic(mapped.code, `Target change cancelled/failed: ${mapped.message}`);
      return { ok: false, code: mapped.code };
    }
  }

  function stopCapture(reason, keepDiagnostic) {
    stopTimerOnly();
    if (activeAndroidCapture && window.GdfAndroidMediaProjection?.stopCapture) {
      try {
        window.GdfAndroidMediaProjection.stopCapture();
      } catch (_) {}
    }
    activeAndroidCapture = false;
    stopMediaTracksOnly();
    closeWebSocketOnly(true);
    state.lifecycle = 'IDLE';
    if (!keepDiagnostic) {
      clearDiagnostic();
    }
    const previewEl = document.getElementById('gdfExtCapPreviewVideo');
    if (previewEl) {
      try {
        previewEl.srcObject = null;
      } catch (_) {}
    }
    updateModalUi();
    void refreshPendingReview();
  }

  // Subscribe to Electron desktop force-stop signals (reload / window close / app quit)
  if (window.gdfDesktop && typeof window.gdfDesktop.onForceStopCapture === 'function') {
    window.gdfDesktop.onForceStopCapture((reason) => {
      stopCapture(reason || 'desktop_force_stop', false);
    });
  }

  // =========================================================================
  // On-Demand External Visual Capture Modal (Zero Fixed Dock)
  // =========================================================================
  function ensureModalExists() {
    let backdrop = document.getElementById('gdfExternalCaptureModalBackdrop');
    if (backdrop) return backdrop;

    const caps = detectPlatformCapabilities();
    backdrop = document.createElement('div');
    backdrop.id = 'gdfExternalCaptureModalBackdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-label', 'External Visual Capture Control');
    backdrop.style.cssText =
      'display:none;position:fixed;inset:0;z-index:100010;background:rgba(2,6,23,0.82);backdrop-filter:blur(4px);align-items:center;justify-content:center;padding:16px;';

    backdrop.innerHTML = `
      <div style="width:min(960px,96vw);max-height:90vh;display:flex;flex-direction:column;background:#0b1220;border:1px solid rgba(56,189,248,0.45);border-radius:12px;box-shadow:0 24px 64px rgba(0,0,0,0.72);overflow:hidden;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
        <div style="padding:13px 18px;border-bottom:1px solid rgba(51,65,85,0.8);display:flex;justify-content:space-between;align-items:center;gap:10px;background:#070c17;">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <span style="font-size:14px;font-weight:800;color:#7dd3fc;">External Visual Capture</span>
              <span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 7px;border-radius:4px;background:rgba(245,158,11,0.16);border:1px solid rgba(245,158,11,0.5);color:#fde68a;">USER_PROVIDED_EXTERNAL_DATA</span>
              <span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 7px;border-radius:4px;background:rgba(16,185,129,0.14);border:1px solid rgba(16,185,129,0.45);color:#6ee7b7;">MANUAL REVIEW GATE</span>
            </div>
            <div style="font-size:11px;color:#94a3b8;margin-top:3px;">Platform: <strong style="color:#e2e8f0;">${escHtml(caps.label)}</strong> · Capture any external trading window or monitor on demand (zero prior registration).</div>
          </div>
          <button type="button" id="gdfExtCapBtnClose" style="padding:5px 10px;border-radius:6px;border:1px solid #334155;background:#0f172a;color:#cbd5e1;font-size:11px;font-weight:700;cursor:pointer;">✕ Hide</button>
        </div>

        <div style="padding:16px;overflow-y:auto;display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px;align-items:start;">
          <!-- Left: Live Capture Preview & Target Metadata -->
          <div style="display:flex;flex-direction:column;gap:10px;">
            <div style="width:100%;aspect-ratio:16/9;background:#020617;border:1px solid rgba(56,189,248,0.35);border-radius:8px;overflow:hidden;position:relative;display:flex;align-items:center;justify-content:center;">
              <video id="gdfExtCapPreviewVideo" autoplay muted playsinline style="width:100%;height:100%;object-fit:contain;display:block;"></video>
              <div id="gdfExtCapPreviewPlaceholder" style="position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:18px;text-align:center;color:#94a3b8;font-size:11.5px;pointer-events:none;">
                <div style="font-weight:800;color:#cbd5e1;margin-bottom:4px;">No External Surface Active</div>
                <div>Click <strong>Start Capture</strong> to select an application window (Bookmap, Sierra Chart, ATAS, TradingView, browser) or an entire display.</div>
              </div>
            </div>

            <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;font-size:11px;">
              <label style="display:flex;flex-direction:column;gap:3px;">
                <span style="color:#94a3b8;font-size:10px;font-weight:700;">Instrument Context</span>
                <input id="gdfExtCapInstrumentInput" type="text" value="${escHtml(state.declaredInstrument)}" placeholder="XAUUSD / GC" style="padding:6px 8px;border-radius:5px;border:1px solid #334155;background:#0f172a;color:#f8fafc;font-size:11px;" />
              </label>
              <label style="display:flex;flex-direction:column;gap:3px;">
                <span style="color:#94a3b8;font-size:10px;font-weight:700;">Platform Hint</span>
                <select id="gdfExtCapProfileSelect" style="padding:6px 8px;border-radius:5px;border:1px solid #334155;background:#0f172a;color:#f8fafc;font-size:11px;">
                  <option value="AUTO" selected>AUTO Detect</option>
                  <option value="BOOKMAP">Bookmap</option>
                  <option value="SIERRA_CHART">Sierra Chart</option>
                  <option value="ATAS">ATAS</option>
                  <option value="DOM_DISPLAY">DOM Ladder</option>
                  <option value="FOOTPRINT_CHART">Footprint Chart</option>
                  <option value="LIQUIDITY_HEATMAP">Liquidity Heatmap</option>
                  <option value="GENERIC_ORDERFLOW">Generic Orderflow</option>
                </select>
              </label>
              <label style="display:flex;flex-direction:column;gap:3px;">
                <span style="color:#94a3b8;font-size:10px;font-weight:700;">Frame Interval</span>
                <select id="gdfExtCapIntervalSelect" style="padding:6px 8px;border-radius:5px;border:1px solid #334155;background:#0f172a;color:#f8fafc;font-size:11px;">
                  <option value="1000">1.0s (1 FPS Max)</option>
                  <option value="2000" selected>2.0s (0.5 FPS)</option>
                  <option value="3000">3.0s</option>
                  <option value="5000">5.0s</option>
                </select>
              </label>
            </div>
          </div>

          <!-- Right: Controls, Diagnostics & Latest Observation -->
          <div style="display:flex;flex-direction:column;gap:10px;">
            <div style="display:flex;flex-wrap:wrap;gap:7px;">
              <button type="button" id="gdfExtCapBtnStart" style="flex:1 1 130px;padding:9px 12px;border-radius:6px;border:1px solid rgba(16,185,129,0.7);background:linear-gradient(135deg,#059669,#0284c7);color:#ffffff;font-weight:800;font-size:11.5px;cursor:pointer;">● Start Capture</button>
              <button type="button" id="gdfExtCapBtnPause" disabled style="flex:0 1 110px;padding:9px 10px;border-radius:6px;border:1px solid rgba(245,158,11,0.55);background:rgba(245,158,11,0.16);color:#fde68a;font-weight:800;font-size:11.5px;cursor:pointer;opacity:0.45;">⏸ Pause</button>
              <button type="button" id="gdfExtCapBtnChange" disabled style="flex:0 1 130px;padding:9px 10px;border-radius:6px;border:1px solid rgba(56,189,248,0.55);background:rgba(56,189,248,0.16);color:#7dd3fc;font-weight:800;font-size:11.5px;cursor:pointer;opacity:0.45;">⇄ Change Target</button>
              <button type="button" id="gdfExtCapBtnStop" disabled style="flex:0 1 95px;padding:9px 10px;border-radius:6px;border:1px solid rgba(244,63,94,0.55);background:rgba(244,63,94,0.16);color:#fda4af;font-weight:800;font-size:11.5px;cursor:pointer;opacity:0.45;">■ Stop</button>
            </div>

            <div id="gdfExtCapDiagnosticBox" style="display:none;padding:9px 11px;border-radius:6px;border:1px solid rgba(244,63,94,0.55);background:rgba(127,29,29,0.28);color:#fecdd3;font-family:monospace;font-size:11px;line-height:1.45;"></div>

            <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;font-family:monospace;font-size:10.5px;">
              <div style="background:#0f172a;border:1px solid #1e293b;border-radius:6px;padding:7px;">
                <div style="font-size:9px;color:#64748b;">CAPTURE / TARGET</div>
                <div id="gdfExtCapStatTarget" style="color:#f8fafc;font-weight:700;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">IDLE</div>
              </div>
              <div style="background:#0f172a;border:1px solid #1e293b;border-radius:6px;padding:7px;">
                <div style="font-size:9px;color:#64748b;">GEMINI LIVE BRIDGE</div>
                <div id="gdfExtCapStatGemini" style="color:#94a3b8;font-weight:700;margin-top:2px;">DISCONNECTED (gemini-4-live)</div>
              </div>
              <div style="background:#0f172a;border:1px solid #1e293b;border-radius:6px;padding:7px;">
                <div style="font-size:9px;color:#64748b;">FRAMES SENT / ACKED</div>
                <div id="gdfExtCapStatFrames" style="color:#e2e8f0;margin-top:2px;">0 sent · 0 ack · 0 empty</div>
              </div>
              <div style="background:#0f172a;border:1px solid #1e293b;border-radius:6px;padding:7px;">
                <div style="font-size:9px;color:#64748b;">RESOLUTION / RESIZES</div>
                <div id="gdfExtCapStatDims" style="color:#e2e8f0;margin-top:2px;">— · 0 resizes</div>
              </div>
            </div>

            <div style="background:#0f172a;border:1px solid #1e293b;border-radius:6px;padding:9px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:5px;">
                <span style="font-size:10px;font-weight:800;color:#7dd3fc;letter-spacing:0.4px;text-transform:uppercase;">Latest Pending Review Observation</span>
                <button type="button" id="gdfExtCapBtnOpenPending" style="padding:3px 8px;border-radius:4px;border:1px solid rgba(56,189,248,0.45);background:rgba(56,189,248,0.12);color:#7dd3fc;font-size:10px;font-weight:700;cursor:pointer;">Open Pending Review (Panel 14)</button>
              </div>
              <div id="gdfExtCapLatestObs" style="font-size:11px;color:#94a3b8;line-height:1.45;">
                No observations received yet. Start external capture to stream real frames to Gemini Live; validated observations enter Pending Review tagged <code>USER_PROVIDED_EXTERNAL_DATA</code>.
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);

    backdrop.querySelector('#gdfExtCapBtnClose')?.addEventListener('click', closeModal);
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) closeModal();
    });

    backdrop.querySelector('#gdfExtCapBtnStart')?.addEventListener('click', () => {
      const instrument = backdrop.querySelector('#gdfExtCapInstrumentInput')?.value || 'XAUUSD / GC';
      const profile = backdrop.querySelector('#gdfExtCapProfileSelect')?.value || 'AUTO';
      const intervalMs = Number(backdrop.querySelector('#gdfExtCapIntervalSelect')?.value || 2000);
      void startCapture({
        declaredInstrument: instrument,
        preferredPlatformProfile: profile,
        intervalMs,
      });
    });

    backdrop.querySelector('#gdfExtCapBtnPause')?.addEventListener('click', () => {
      if (state.lifecycle === 'ACTIVE') {
        pauseCapture();
      } else if (state.lifecycle === 'PAUSED') {
        resumeCapture();
      }
    });

    backdrop.querySelector('#gdfExtCapBtnChange')?.addEventListener('click', () => {
      void changeTarget();
    });

    backdrop.querySelector('#gdfExtCapBtnStop')?.addEventListener('click', () => {
      stopCapture('user_clicked_stop', false);
    });

    backdrop.querySelector('#gdfExtCapBtnOpenPending')?.addEventListener('click', () => {
      closeModal();
      const panel = document.getElementById('panelVofiYouTubeObservatory');
      if (panel) {
        if (!panel.classList.contains('open')) {
          panel.querySelector('.panel-accordion-header')?.click();
        }
        panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      state.panelTab = 'PENDING_REVIEW';
      void refreshPendingReview();
    });

    return backdrop;
  }

  function openModal() {
    const backdrop = ensureModalExists();
    backdrop.style.display = 'flex';
    state.modalOpen = true;
    const caps = detectPlatformCapabilities();
    if (!caps.supported && !state.lastDiagnostic) {
      recordDiagnostic(caps.diagnosticCode, caps.diagnosticMessage);
    }
    updateModalUi();
  }

  function closeModal() {
    const backdrop = document.getElementById('gdfExternalCaptureModalBackdrop');
    if (backdrop) {
      backdrop.style.display = 'none';
    }
    state.modalOpen = false;
  }

  function updateModalUi() {
    const backdrop = document.getElementById('gdfExternalCaptureModalBackdrop');
    if (!backdrop) return;

    const active = state.lifecycle === 'ACTIVE' || state.lifecycle === 'PAUSED';
    const starting = state.lifecycle === 'STARTING';

    const btnStart = backdrop.querySelector('#gdfExtCapBtnStart');
    const btnPause = backdrop.querySelector('#gdfExtCapBtnPause');
    const btnChange = backdrop.querySelector('#gdfExtCapBtnChange');
    const btnStop = backdrop.querySelector('#gdfExtCapBtnStop');
    const placeholder = backdrop.querySelector('#gdfExtCapPreviewPlaceholder');
    const diagBox = backdrop.querySelector('#gdfExtCapDiagnosticBox');
    const statTarget = backdrop.querySelector('#gdfExtCapStatTarget');
    const statGemini = backdrop.querySelector('#gdfExtCapStatGemini');
    const statFrames = backdrop.querySelector('#gdfExtCapStatFrames');
    const statDims = backdrop.querySelector('#gdfExtCapStatDims');
    const latestObs = backdrop.querySelector('#gdfExtCapLatestObs');

    if (btnStart) {
      btnStart.disabled = starting;
      btnStart.textContent = starting
        ? 'Starting...'
        : active
          ? '● Restart Capture'
          : '● Start Capture';
    }
    if (btnPause) {
      btnPause.disabled = !active;
      btnPause.style.opacity = active ? '1' : '0.45';
      btnPause.textContent = state.lifecycle === 'PAUSED' ? '▶ Resume' : '⏸ Pause';
    }
    if (btnChange) {
      btnChange.disabled = !active;
      btnChange.style.opacity = active ? '1' : '0.45';
    }
    if (btnStop) {
      btnStop.disabled = !active && !starting;
      btnStop.style.opacity = active || starting ? '1' : '0.45';
    }
    if (placeholder) {
      placeholder.style.display = mediaStream && active ? 'none' : 'flex';
    }
    if (diagBox) {
      if (state.lastDiagnostic) {
        diagBox.style.display = 'block';
        diagBox.innerHTML = `<strong>[${escHtml(state.lastDiagnostic.code)}]</strong> ${escHtml(state.lastDiagnostic.message)}`;
      } else {
        diagBox.style.display = 'none';
      }
    }
    if (statTarget) {
      statTarget.textContent = `${state.lifecycle} · ${state.targetLabel}`;
      statTarget.style.color =
        state.lifecycle === 'ACTIVE'
          ? '#6ee7b7'
          : state.lifecycle === 'PAUSED'
            ? '#fde68a'
            : state.lifecycle === 'ERROR'
              ? '#fda4af'
              : '#94a3b8';
    }
    if (statGemini) {
      statGemini.textContent = `${state.geminiState} (${state.model})`;
      statGemini.style.color =
        state.geminiState === 'CONNECTED'
          ? '#6ee7b7'
          : state.geminiState === 'CONNECTING' || state.geminiState === 'RECONNECTING'
            ? '#7dd3fc'
            : state.geminiState === 'ERROR'
              ? '#fda4af'
              : '#94a3b8';
    }
    if (statFrames) {
      statFrames.textContent = `${state.framesSent} sent · ${state.framesAcked} ack · ${state.transientEmptyFrames} empty`;
    }
    if (statDims) {
      const dimLabel = state.lastDimensions
        ? `${state.lastDimensions.width}x${state.lastDimensions.height}`
        : '—';
      statDims.textContent = `${dimLabel} · ${state.resizeCount} resizes`;
    }
    if (latestObs && state.lastObservation) {
      const o = state.lastObservation;
      latestObs.innerHTML = `
        <div style="display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;margin-bottom:4px;">
          <span style="font-weight:800;color:#f8fafc;">${escHtml(o.eventType)} · ${escHtml(o.recognizedPlatform)}</span>
          <span style="font-family:monospace;font-size:10px;color:#fde68a;">${escHtml(o.reviewStatus)} · ${escHtml(o.dataOriginTag)}</span>
        </div>
        <div style="color:#cbd5e1;margin-bottom:4px;">${escHtml(o.eventDescription)}</div>
        <div style="font-size:10px;color:#94a3b8;">Confidence: ${(Number(o.confidence || 0) * 100).toFixed(0)}% · Captured: ${escHtml(o.frameAcquisitionTimestampIso || o.timestampIso)}</div>
      `;
    }
  }

  // =========================================================================
  // Panel 14 — Pending Review, Approved Gateway, Sessions & Upload Fallback
  // =========================================================================
  function renderObservationCard(obs, allowReviewActions) {
    const direct = obs.directVisualEvidence || obs.epistemicSeparation?.directlyObservedVisual || [];
    const ocr = obs.ocrText || obs.epistemicSeparation?.ocrOrCvExtracted || [];
    const inferred = obs.inferredInterpretation || obs.epistemicSeparation?.inferredMarketInterpretation || [];
    const limits = obs.limitations || [];
    const dims = obs.captureMetadata?.dimensions
      ? `${obs.captureMetadata.dimensions.width}x${obs.captureMetadata.dimensions.height}`
      : '—';
    const stagesCount = obs.pipelineStages?.stages?.length || 6;

    const renderList = (items, emptyText) => {
      if (!Array.isArray(items) || !items.length) {
        return `<div style="color:#64748b;font-style:italic;">${escHtml(emptyText)}</div>`;
      }
      return `<ul style="margin:3px 0 0 15px;padding:0;line-height:1.4;">${items
        .map((it) => `<li>${escHtml(it)}</li>`)
        .join('')}</ul>`;
    };

    const statusColor =
      obs.reviewStatus === 'APPROVED'
        ? '#6ee7b7'
        : obs.reviewStatus === 'REJECTED'
          ? '#fda4af'
          : '#fde68a';

    return `
      <div style="background:#0f172a;border:1px solid rgba(51,65,85,0.9);border-radius:8px;padding:12px;margin-bottom:10px;">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 7px;border-radius:4px;background:rgba(245,158,11,0.16);border:1px solid rgba(245,158,11,0.5);color:#fde68a;">${escHtml(obs.dataOriginTag || 'USER_PROVIDED_EXTERNAL_DATA')}</span>
            <span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 7px;border-radius:4px;background:rgba(56,189,248,0.14);border:1px solid rgba(56,189,248,0.45);color:#7dd3fc;">${escHtml(obs.recognizedPlatform)}</span>
            <span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 7px;border-radius:4px;border:1px solid ${statusColor};color:${statusColor};">${escHtml(obs.reviewStatus)}</span>
            <span style="font-family:monospace;font-size:10px;color:#94a3b8;">${stagesCount}-Stage Pipeline</span>
          </div>
          <div style="font-family:monospace;font-size:10px;color:#94a3b8;">
            ${escHtml(obs.capturePlatform || 'EXTERNAL')} · ${escHtml(dims)} · ${escHtml(obs.frameAcquisitionTimestampIso || obs.timestampIso)}
          </div>
        </div>

        <div style="font-size:12px;font-weight:700;color:#f8fafc;margin-bottom:6px;">
          ${escHtml(obs.eventType)} — ${escHtml(obs.eventDescription)}
        </div>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px;margin-bottom:8px;font-size:11px;">
          <div style="background:#070d19;border:1px solid rgba(56,189,248,0.3);border-radius:6px;padding:8px;">
            <div style="font-size:9.5px;font-weight:800;color:#7dd3fc;text-transform:uppercase;">1. Direct Visual Evidence</div>
            <div style="color:#e2e8f0;margin-top:3px;">${renderList(direct, 'No direct visual cues extracted.')}</div>
          </div>
          <div style="background:#070d19;border:1px solid rgba(16,185,129,0.3);border-radius:6px;padding:8px;">
            <div style="font-size:9.5px;font-weight:800;color:#6ee7b7;text-transform:uppercase;">2. OCR Text</div>
            <div style="color:#e2e8f0;margin-top:3px;">${renderList(ocr, 'No OCR text extracted.')}</div>
          </div>
          <div style="background:#070d19;border:1px solid rgba(245,158,11,0.3);border-radius:6px;padding:8px;">
            <div style="font-size:9.5px;font-weight:800;color:#fde68a;text-transform:uppercase;">3. Inferred Interpretation</div>
            <div style="color:#e2e8f0;margin-top:3px;">${renderList(inferred, 'No inferred interpretation.')}</div>
          </div>
        </div>

        ${
          obs.legibilityAssessment || obs.crossMarketBasis || obs.structuredNumerical
            ? `<div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;font-family:monospace;font-size:10px;">
                ${
                  obs.legibilityAssessment
                    ? `<span style="padding:3px 7px;border-radius:4px;border:1px solid ${
                        obs.legibilityAssessment.qualityGrade === 'UNUSABLE'
                          ? 'rgba(244,63,94,0.65);background:rgba(127,29,29,0.35);color:#fecdd3'
                          : obs.legibilityAssessment.qualityGrade === 'LOW'
                            ? 'rgba(245,158,11,0.65);background:rgba(120,53,15,0.35);color:#fde68a'
                            : 'rgba(16,185,129,0.5);background:rgba(6,78,59,0.3);color:#6ee7b7'
                      };">QUALITY: ${escHtml(obs.legibilityAssessment.qualityGrade)} (${Math.round((obs.legibilityAssessment.legibilityScore || 0) * 100)}%)${obs.legibilityAssessment.extractionRefused ? ' · NUMERIC EXTRACTION REFUSED' : obs.legibilityAssessment.downweightApplied ? ' · CONF DOWN-WEIGHTED' : ''}</span>`
                    : ''
                }
                ${
                  obs.crossMarketBasis
                    ? `<span style="padding:3px 7px;border-radius:4px;border:1px solid rgba(56,189,248,0.45);background:rgba(15,23,42,0.85);color:#bae6fd;">BASIS (${escHtml(obs.crossMarketBasis.selectedChartAsset)}): ${escHtml(obs.crossMarketBasis.basisLabel)}</span>`
                    : ''
                }
                ${
                  obs.structuredNumerical && (obs.structuredNumerical.zeroGammaLevel || obs.structuredNumerical.callWallLevel || obs.structuredNumerical.putWallLevel || obs.structuredNumerical.pocPrice)
                    ? `<span style="padding:3px 7px;border-radius:4px;border:1px solid rgba(168,85,247,0.45);background:rgba(59,7,100,0.3);color:#e9d5ff;">LEVELS: ${[
                        obs.structuredNumerical.zeroGammaLevel ? `0G=${obs.structuredNumerical.zeroGammaLevel}` : '',
                        obs.structuredNumerical.callWallLevel ? `CW=${obs.structuredNumerical.callWallLevel}` : '',
                        obs.structuredNumerical.putWallLevel ? `PW=${obs.structuredNumerical.putWallLevel}` : '',
                        obs.structuredNumerical.pocPrice ? `POC=${obs.structuredNumerical.pocPrice}` : '',
                      ].filter(Boolean).join(' · ')}</span>`
                    : ''
                }
              </div>`
            : ''
        }

        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;font-size:10.5px;color:#94a3b8;">
          <div>
            Confidence: <strong style="color:#e2e8f0;">${(Number(obs.confidence || 0) * 100).toFixed(0)}%</strong> ·
            Target: <strong style="color:#cbd5e1;">${escHtml(obs.targetLabel || 'External Capture')}</strong> ·
            Limitations: ${escHtml(limits.slice(0, 2).join(' | ') || 'Visual observation only')}
          </div>
          ${
            allowReviewActions && obs.reviewStatus === 'PENDING_REVIEW'
              ? `<div style="display:flex;gap:6px;">
                  <button type="button" data-gdf-review-obs="${escHtml(obs.observationId)}" data-gdf-review-decision="APPROVED" style="padding:5px 11px;border-radius:5px;border:1px solid rgba(16,185,129,0.65);background:rgba(16,185,129,0.18);color:#6ee7b7;font-size:10.5px;font-weight:800;cursor:pointer;">✓ Approve for Research</button>
                  <button type="button" data-gdf-review-obs="${escHtml(obs.observationId)}" data-gdf-review-decision="REJECTED" style="padding:5px 11px;border-radius:5px;border:1px solid rgba(244,63,94,0.6);background:rgba(244,63,94,0.16);color:#fda4af;font-size:10.5px;font-weight:800;cursor:pointer;">✕ Reject</button>
                </div>`
              : ''
          }
        </div>
      </div>
    `;
  }

  function renderPanel14() {
    const tabBar = document.getElementById('vofiTabBar');
    const content = document.getElementById('vofiContentArea');
    const statusPill = document.getElementById('vofiHeaderStatusPill');
    if (!tabBar || !content) return;

    const snap = state.snapshot;
    const pending = snap?.geminiLiveObservations?.filter((o) => o.reviewStatus === 'PENDING_REVIEW') || [];
    const gatewayRecords = snap?.gdfVisualIngestionGateway?.records || [];
    const sessions = snap?.captureSessions || [];
    const caps = detectPlatformCapabilities();

    if (statusPill) {
      statusPill.textContent = `EXTERNAL CAPTURE · ${pending.length} PENDING · ${gatewayRecords.length} APPROVED`;
    }

    const tabs = [
      { id: 'PENDING_REVIEW', label: `Pending Review (${pending.length})` },
      { id: 'APPROVED_GATEWAY', label: `Approved Gateway (${gatewayRecords.length})` },
      { id: 'SESSIONS', label: `Capture Sessions (${sessions.length})` },
      { id: 'UPLOAD_FALLBACK', label: 'Upload External Screenshot' },
    ];

    tabBar.innerHTML =
      `<button type="button" id="btnVofiOpenCaptureModal" style="padding:6px 12px;border-radius:5px;border:1px solid rgba(16,185,129,0.65);background:linear-gradient(135deg,#059669,#0284c7);color:#ffffff;font-size:11px;font-weight:800;cursor:pointer;">● Start External Capture</button>` +
      tabs
        .map((t) => {
          const isCurrent = state.panelTab === t.id;
          return `<button type="button" data-vofi-tab="${escHtml(t.id)}" style="padding:6px 11px;border-radius:5px;border:1px solid ${isCurrent ? 'rgba(56,189,248,0.75)' : 'rgba(51,65,85,0.85)'};background:${isCurrent ? 'rgba(56,189,248,0.18)' : 'rgba(15,23,42,0.8)'};color:${isCurrent ? '#e0f2fe' : '#94a3b8'};font-size:11px;font-weight:700;cursor:pointer;">${escHtml(t.label)}</button>`;
        })
        .join('');

    tabBar.querySelector('#btnVofiOpenCaptureModal')?.addEventListener('click', openModal);
    tabBar.querySelectorAll('[data-vofi-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.panelTab = btn.getAttribute('data-vofi-tab') || 'PENDING_REVIEW';
        renderPanel14();
      });
    });

    if (state.panelTab === 'PENDING_REVIEW') {
      if (!pending.length) {
        content.innerHTML = `
          <div style="padding:16px;background:#0f172a;border:1px solid #1e293b;border-radius:8px;color:#94a3b8;line-height:1.5;">
            <div style="font-weight:800;color:#e2e8f0;margin-bottom:4px;">Pending Review Queue is Empty</div>
            <div>Click <strong>Start External Capture</strong> to capture any external application window or monitor (Bookmap, Sierra Chart, ATAS, TradingView, etc.). Every structured observation produced by Gemini Live is tagged <code>USER_PROVIDED_EXTERNAL_DATA</code> and waits here for your manual approval or rejection.</div>
            <div style="margin-top:6px;font-size:10.5px;color:#64748b;">Detected capture runtime: ${escHtml(caps.label)}</div>
          </div>
        `;
      } else {
        content.innerHTML = pending.map((o) => renderObservationCard(o, true)).join('');
        bindReviewButtons(content);
      }
      return;
    }

    if (state.panelTab === 'APPROVED_GATEWAY') {
      if (!gatewayRecords.length) {
        content.innerHTML = `
          <div style="padding:16px;background:#0f172a;border:1px solid #1e293b;border-radius:8px;color:#94a3b8;">
            No manually approved external visual observations yet. Approved items remain strictly observation-only (<code>productionMathMutated: false</code>) and tagged <code>USER_PROVIDED_EXTERNAL_DATA</code>.
          </div>
        `;
      } else {
        content.innerHTML = gatewayRecords
          .map(
            (r) => `
          <div style="background:#0f172a;border:1px solid rgba(16,185,129,0.4);border-radius:8px;padding:11px;margin-bottom:8px;">
            <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:4px;">
              <span style="font-family:monospace;font-size:10px;font-weight:800;color:#6ee7b7;">${escHtml(r.dataOriginTag)} · APPROVED BY ${escHtml(r.approvedBy)}</span>
              <span style="font-family:monospace;font-size:10px;color:#94a3b8;">${escHtml(r.approvedAtIso)} · productionMathMutated=${String(r.productionMathMutated)}</span>
            </div>
            <div style="font-weight:700;color:#f8fafc;margin-bottom:3px;">${escHtml(r.eventType)} · ${escHtml(r.recognizedPlatform)} · ${escHtml(r.targetLabel)}</div>
            <div style="color:#cbd5e1;font-size:11px;">${escHtml(r.eventDescription)}</div>
          </div>
        `,
          )
          .join('');
      }
      return;
    }

    if (state.panelTab === 'SESSIONS') {
      if (!sessions.length) {
        content.innerHTML = `
          <div style="padding:16px;background:#0f172a;border:1px solid #1e293b;border-radius:8px;color:#94a3b8;">
            No external capture sessions recorded yet. Sessions are created automatically on demand when you start capturing — no pre-registration required.
          </div>
        `;
      } else {
        content.innerHTML = sessions
          .map(
            (s) => `
          <div style="background:#0f172a;border:1px solid #1e293b;border-radius:8px;padding:11px;margin-bottom:8px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
            <div>
              <div style="font-weight:800;color:#f8fafc;">${escHtml(s.targetLabel)} <span style="font-family:monospace;font-size:10px;color:#7dd3fc;">[${escHtml(s.capturePlatform)} · ${escHtml(s.surfaceType)}]</span></div>
              <div style="font-family:monospace;font-size:10px;color:#94a3b8;margin-top:3px;">
                State: ${escHtml(s.state)} · Gemini: ${escHtml(s.geminiLiveState)} · Frames: ${s.framesSent} sent · Resizes: ${s.resizeCount} · Last Dim: ${s.lastFrameDimensions ? `${s.lastFrameDimensions.width}x${s.lastFrameDimensions.height}` : '—'}
              </div>
              ${s.lastDiagnostic ? `<div style="font-family:monospace;font-size:10px;color:#fda4af;margin-top:2px;">Last Diagnostic: [${escHtml(s.lastDiagnostic.code)}] ${escHtml(s.lastDiagnostic.message)}</div>` : ''}
            </div>
            <button type="button" data-gdf-delete-session="${escHtml(s.sessionId)}" style="padding:4px 9px;border-radius:5px;border:1px solid rgba(244,63,94,0.45);background:rgba(244,63,94,0.12);color:#fda4af;font-size:10px;font-weight:700;cursor:pointer;">Delete</button>
          </div>
        `,
          )
          .join('');

        content.querySelectorAll('[data-gdf-delete-session]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const sid = btn.getAttribute('data-gdf-delete-session');
            if (!sid) return;
            try {
              await apiDelete(`/api/vofi/capture/sessions/${encodeURIComponent(sid)}`);
              await refreshPendingReview();
            } catch (err) {
              updatePanelBanner(err?.message || 'Failed to delete session.', true);
            }
          });
        });
      }
      return;
    }

    // UPLOAD_FALLBACK tab
    content.innerHTML = `
      <div style="background:#0f172a;border:1px solid #1e293b;border-radius:8px;padding:14px;">
        <div style="font-weight:800;color:#f8fafc;margin-bottom:4px;">Manual External Screenshot Upload (6-Stage Pipeline)</div>
        <div style="color:#94a3b8;font-size:11px;margin-bottom:10px;">Upload a real PNG/JPEG screenshot from any trading application. It is validated, hashed (SHA-256), passed through the 6-stage pipeline, and tagged <code>USER_PROVIDED_EXTERNAL_DATA</code>.</div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
          <input type="file" id="gdfExtCapUploadFile" accept="image/jpeg,image/png,image/webp" style="font-size:11px;color:#cbd5e1;" />
          <input type="text" id="gdfExtCapUploadLabel" placeholder="Target label (e.g. Bookmap GC)" style="padding:6px 8px;border-radius:5px;border:1px solid #334155;background:#070d19;color:#f8fafc;font-size:11px;min-width:190px;" />
          <button type="button" id="gdfExtCapUploadBtn" style="padding:6px 12px;border-radius:5px;border:1px solid rgba(56,189,248,0.55);background:rgba(56,189,248,0.16);color:#e0f2fe;font-size:11px;font-weight:800;cursor:pointer;">Upload &amp; Analyze Frame</button>
        </div>
      </div>
    `;

    content.querySelector('#gdfExtCapUploadBtn')?.addEventListener('click', async () => {
      const fileInput = content.querySelector('#gdfExtCapUploadFile');
      const labelInput = content.querySelector('#gdfExtCapUploadLabel');
      const file = fileInput?.files?.[0];
      if (!file) {
        updatePanelBanner('Select a PNG, JPEG, or WebP screenshot file first.', true);
        return;
      }
      try {
        updatePanelBanner('Reading image and running 6-stage visual observation pipeline...', false);
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error('Failed to read selected image file.'));
          reader.readAsDataURL(file);
        });
        const img = await new Promise((resolve, reject) => {
          const i = new Image();
          i.onload = () => resolve(i);
          i.onerror = () => reject(new Error('Invalid or corrupted image file.'));
          i.src = dataUrl;
        });
        await apiPost('/api/vofi/frames/ingest', {
          targetLabel: labelInput?.value?.trim() || file.name || 'Uploaded External Frame',
          capturePlatform: 'MANUAL_IMAGE_UPLOAD',
          captureMethod: 'AUTHORIZED_SCREENSHOT_UPLOAD',
          enableVisionOcr: true,
          features: {
            width: img.naturalWidth || 1,
            height: img.naturalHeight || 1,
            evidenceImageDataUrl: dataUrl,
          },
        });
        updatePanelBanner('External frame processed through 6-stage pipeline (USER_PROVIDED_EXTERNAL_DATA).', false);
        await refreshPendingReview();
      } catch (err) {
        updatePanelBanner(err?.message || 'Upload ingestion failed.', true);
      }
    });
  }

  function bindReviewButtons(container) {
    container.querySelectorAll('[data-gdf-review-obs]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const observationId = btn.getAttribute('data-gdf-review-obs');
        const decision = btn.getAttribute('data-gdf-review-decision');
        if (!observationId || !decision) return;
        btn.disabled = true;
        try {
          await apiPost(`/api/vofi/observations/${encodeURIComponent(observationId)}/review`, {
            decision,
            actor: 'gdf_operator',
            reason: `Manual ${decision} via Panel 14 External Visual Capture review gate.`,
          });
          updatePanelBanner(`Observation ${observationId} marked ${decision}.`, false);
          await refreshPendingReview();
        } catch (err) {
          btn.disabled = false;
          updatePanelBanner(err?.message || 'Review decision failed.', true);
        }
      });
    });
  }

  async function refreshPendingReview() {
    try {
      const data = await apiGet('/api/vofi/snapshot');
      if (data && data.snapshot) {
        state.snapshot = data.snapshot;
        renderPanel14();
      }
      return state.snapshot;
    } catch (err) {
      updatePanelBanner(err?.message || 'Unable to sync External Visual Capture state.', true);
      return null;
    }
  }

  function bootstrapUiHooks() {
    const refreshBtn = document.getElementById('btnVofiRefresh');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => void refreshPendingReview());
    }
    const openCaptureBtn = document.getElementById('btnVofiLaunchExternalCapture');
    if (openCaptureBtn) {
      openCaptureBtn.addEventListener('click', openModal);
    }
    const panelHeader = document.querySelector('[data-panel="panelVofiYouTubeObservatory"]');
    if (panelHeader) {
      panelHeader.addEventListener('click', () => {
        if (!state.snapshot) {
          void refreshPendingReview();
        }
      });
    }
  }

  window.gdfExternalVisualCapture = {
    openModal,
    closeModal,
    startCapture,
    pauseCapture,
    resumeCapture,
    changeTarget,
    stopCapture,
    refreshPendingReview,
    detectPlatformCapabilities,
    getState: () => ({
      ...state,
      lastDimensions: state.lastDimensions ? { ...state.lastDimensions } : null,
      lastDiagnostic: state.lastDiagnostic ? { ...state.lastDiagnostic } : null,
    }),
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrapUiHooks);
  } else {
    bootstrapUiHooks();
  }
})();
