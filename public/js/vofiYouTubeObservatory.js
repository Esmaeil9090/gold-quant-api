/**
 * @file public/js/vofiYouTubeObservatory.js
 * @description Native GDF UI Subsystem — GDF → Visual Market Intelligence → YouTube Observatory (VOFI).
 *
 * SECURITY & ARCHITECTURE INVARIANTS:
 * - Strict HTML escaping on all untrusted metadata/error strings.
 * - Strict 11-character YouTube video ID regex validation before constructing official
 *   `https://www.youtube-nocookie.com/embed/<videoId>` URLs.
 * - Strictly separates embedded YouTube playback (EMBEDDED_PLAYBACK_ONLY) from authorized
 *   visual frame acquisition (VISUAL_ANALYSIS_ACTIVE via getDisplayMedia or local recording).
 * - Zero external Bookmap/Sierra/ATAS network connectors; zero third-party charting vendor dependencies.
 */
(function initGdfVofiYouTubeObservatory() {
  'use strict';

  const YT_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
  const TABS = [
    { id: 'discovery', label: '1. Source Discovery' },
    { id: 'saved', label: '2. Saved Livestreams' },
    { id: 'multistream', label: '3. Multi-Stream Observatory' },
    { id: 'players', label: '4. Player Workspace' },
    { id: 'recognition', label: '5. Visual Recognition' },
    { id: 'events', label: '6. Event Timeline' },
    { id: 'historical', label: '7. Historical Recordings' },
    { id: 'evidence', label: '8. Evidence Archive' },
    { id: 'diagnostics', label: '9. Source Diagnostics' },
    { id: 'research', label: '10. Scientific Research' },
  ];

  const state = {
    activeTab: 'discovery',
    snapshot: null,
    searchResult: null,
    selectedPlayerSourceIds: new Set(),
    captureSourceId: '',
    captureStream: null,
    captureTimer: null,
    captureFps: 0.5,
    captureRoi: { x: 0, y: 0, w: 100, h: 100 },
    captureCalibTop: '',
    captureCalibBottom: '',
    captureEnableVisionOcr: false,
    captureDelaySec: 5,
    lastRecognitionResult: null,
    eventFilterKind: 'ALL',
    activeHistoricalSessionId: null,
    activeHistoricalDetail: null,
    historicalReplayIdx: 0,
    historicalSamplingBusy: false,
    statusMessage: '',
    statusIsError: false,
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
    return `https://www.youtube-nocookie.com/embed/${videoId}?enablejsapi=1&rel=0&modestbranding=1`;
  }

  function fmtNum(v, digits = 2) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return 'null';
    return Number(v).toFixed(digits);
  }

  function setStatus(msg, isError = false) {
    state.statusMessage = msg;
    state.statusIsError = Boolean(isError);
    const banner = document.getElementById('vofiStatusBanner');
    if (banner) {
      banner.style.display = msg ? 'block' : 'none';
      banner.style.borderColor = isError ? 'rgba(255,61,90,0.55)' : 'rgba(56,189,248,0.45)';
      banner.style.color = isError ? '#ff9aa8' : '#7dd3fc';
      banner.textContent = msg;
    }
  }

  async function apiJson(url, options) {
    const resp = await fetch(url, {
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(options?.headers || {}) },
      ...options,
    });
    const text = await resp.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`HTTP ${resp.status}: non-JSON response`);
    }
    if (!resp.ok || parsed.status === 'ERROR') {
      throw new Error(parsed.error || `HTTP ${resp.status}`);
    }
    return parsed;
  }

  // =========================================================================
  // Official YouTubePlayerManager (Embedded IFrame API + Fallback Controls)
  // =========================================================================
  const YouTubePlayerManager = {
    apiPromise: null,
    players: new Map(), // sourceId -> YT.Player
    ensureApiLoaded() {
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
        const tag = document.createElement('script');
        tag.src = 'https://www.youtube.com/iframe_api';
        tag.async = true;
        tag.onerror = () => resolve(null);
        document.head.appendChild(tag);
        setTimeout(() => resolve(window.YT || null), 5000);
      });
      return this.apiPromise;
    },

    async syncPlayerStatusToServer(sourceId, playerStatus, playbackPositionSec, lastPlayerError) {
      try {
        await apiJson(`/api/vofi/sources/${encodeURIComponent(sourceId)}/player-state`, {
          method: 'POST',
          body: JSON.stringify({
            playerStatus,
            playbackPositionSec: Number.isFinite(playbackPositionSec) ? playbackPositionSec : null,
            lastPlayerError: lastPlayerError || null,
          }),
        });
      } catch {
        // Non-fatal telemetry sync
      }
    },

    async mountPlayers(sources) {
      const YT = await this.ensureApiLoaded();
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
              host: 'https://www.youtube-nocookie.com',
              videoId: src.youtubeVideoId,
              playerVars: { enablejsapi: 1, rel: 0, modestbranding: 1, playsinline: 1 },
              events: {
                onReady: () => {
                  this.syncPlayerStatusToServer(src.sourceId, 'READY', 0, null);
                },
                onStateChange: (evt) => {
                  const map = {
                    [-1]: 'UNLOADED',
                    0: 'ENDED',
                    1: 'PLAYING',
                    2: 'PAUSED',
                    3: 'BUFFERING',
                    5: 'READY',
                  };
                  const st = map[evt.data] || 'READY';
                  let pos = null;
                  try {
                    pos = typeof player.getCurrentTime === 'function' ? Number(player.getCurrentTime()) : null;
                  } catch {}
                  this.syncPlayerStatusToServer(src.sourceId, st, pos, null);
                },
                onError: (evt) => {
                  this.syncPlayerStatusToServer(
                    src.sourceId,
                    'ERROR',
                    null,
                    `YouTube IFrame Player error code ${evt.data}`,
                  );
                },
              },
            });
            this.players.set(src.sourceId, player);
          } catch {
            // Fallback to validated iframe below
            const url = safeEmbedUrl(src.youtubeVideoId);
            if (url) {
              el.innerHTML = `<iframe src="${escHtml(url)}" title="${escHtml(src.metadata.title)}" style="width:100%;height:100%;border:0;" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>`;
            }
          }
        } else {
          const url = safeEmbedUrl(src.youtubeVideoId);
          if (url) {
            el.innerHTML = `<iframe src="${escHtml(url)}" title="${escHtml(src.metadata.title)}" style="width:100%;height:100%;border:0;" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>`;
          }
        }
      }
    },

    controlPlayer(sourceId, cmd) {
      const p = this.players.get(sourceId);
      if (!p) {
        setStatus('Player API instance not ready yet — interact directly with the embedded YouTube controls.', false);
        return;
      }
      try {
        if (cmd === 'PLAY' && typeof p.playVideo === 'function') p.playVideo();
        if (cmd === 'PAUSE' && typeof p.pauseVideo === 'function') p.pauseVideo();
        if (cmd === 'MUTE' && typeof p.mute === 'function') p.mute();
        if (cmd === 'UNMUTE' && typeof p.unMute === 'function') p.unMute();
      } catch (err) {
        setStatus(`Player command failed: ${err?.message || err}`, true);
      }
    },
  };

  // =========================================================================
  // Real Client-Side Canvas Computer-Vision Feature Extractor
  // (Works on Authorized Screen Capture AND Local Historical Video Frames)
  // =========================================================================
  function extractPixelFeaturesFromCanvas(canvas, options) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const w = canvas.width;
    const h = canvas.height;
    const img = ctx.getImageData(0, 0, w, h).data;

    const gridRows = 24;
    const gridCols = 32;
    const cellW = Math.max(1, Math.floor(w / gridCols));
    const cellH = Math.max(1, Math.floor(h / gridRows));

    const rowLuminance = [];
    const rowHeatmapIntensity = [];
    const rowHorizontalContinuity = [];
    const detectedBubbles = [];

    let darkPixels = 0;
    let totalSampled = 0;
    let rightAxisContrastSum = 0;
    let rightAxisSamples = 0;
    let bottomStripEnergySum = 0;
    let bottomStripSamples = 0;
    let verticalColEdges = 0;
    let verticalColChecks = 0;

    for (let r = 0; r < gridRows; r++) {
      const py = Math.min(h - 1, Math.floor((r + 0.5) * cellH));
      let lumSum = 0;
      let heatSum = 0;
      let contMatches = 0;
      let prevSat = -1;

      for (let c = 0; c < gridCols; c++) {
        const px = Math.min(w - 1, Math.floor((c + 0.5) * cellW));
        const idx = (py * w + px) * 4;
        const R = img[idx] / 255;
        const G = img[idx + 1] / 255;
        const B = img[idx + 2] / 255;

        const lum = 0.2126 * R + 0.7152 * G + 0.0722 * B;
        const maxC = Math.max(R, G, B);
        const minC = Math.min(R, G, B);
        const sat = maxC > 0.001 ? (maxC - minC) / maxC : 0;

        totalSampled += 1;
        if (lum < 0.22) darkPixels += 1;

        // Warm/bright liquidity heatmap band energy (Bookmap yellow/orange/red/cyan streaks)
        const isWarmBand = R > 0.45 && (G > 0.28 || R - B > 0.35);
        const isBrightCyanBand = B > 0.5 && G > 0.45 && R < 0.35;
        const heatScore = isWarmBand || isBrightCyanBand ? Math.min(1, sat * 0.65 + lum * 0.55) : sat * lum * 0.25;

        lumSum += lum;
        heatSum += heatScore;

        if (prevSat >= 0 && Math.abs(sat - prevSat) < 0.14 && heatScore > 0.32) {
          contMatches += 1;
        }
        prevSat = sat;

        // Right-side DOM / Price-Axis column (rightmost 18%)
        if (c >= Math.floor(gridCols * 0.82)) {
          rightAxisSamples += 1;
          if (lum > 0.35 || sat > 0.35) rightAxisContrastSum += 1;
        }

        // Bottom volume / delta strip (bottom 15%)
        if (r >= Math.floor(gridRows * 0.85)) {
          bottomStripSamples += 1;
          if (sat > 0.35 && lum > 0.2) bottomStripEnergySum += 1;
        }

        // Vertical cluster footprint grid transitions
        if (c > 0 && c < Math.floor(gridCols * 0.82)) {
          const prevPx = Math.max(0, px - cellW);
          const prevIdx = (py * w + prevPx) * 4;
          const prevLum =
            (0.2126 * img[prevIdx] + 0.7152 * img[prevIdx + 1] + 0.0722 * img[prevIdx + 2]) / 255;
          verticalColChecks += 1;
          if (Math.abs(lum - prevLum) > 0.18) verticalColEdges += 1;
        }

        // Localized high-saturation BUY (green/cyan) vs SELL (red/magenta) trade bubble candidate
        if (c >= 2 && c < Math.floor(gridCols * 0.8) && r >= 1 && r < gridRows - 3) {
          const isGreenBuy = G > 0.52 && G - R > 0.18 && sat > 0.42;
          const isRedSell = R > 0.55 && R - G > 0.2 && sat > 0.45;
          if ((isGreenBuy || isRedSell) && detectedBubbles.length < 18) {
            detectedBubbles.push({
              normalizedX: Number(((c + 0.5) / gridCols).toFixed(4)),
              normalizedY: Number(((r + 0.5) / gridRows).toFixed(4)),
              radiusNorm: Number(Math.min(0.08, 0.02 + sat * 0.035).toFixed(4)),
              side: isGreenBuy ? 'BUY' : 'SELL',
              colorIntensity: Number(Math.min(1, sat * 0.7 + lum * 0.3).toFixed(4)),
            });
          }
        }
      }

      rowLuminance.push(Number((lumSum / gridCols).toFixed(4)));
      rowHeatmapIntensity.push(Number(Math.min(1, (heatSum / gridCols) * 1.45).toFixed(4)));
      rowHorizontalContinuity.push(Number((contMatches / Math.max(1, gridCols - 1)).toFixed(4)));
    }

    const calibTop = options?.calibratedPriceTop ? Number(options.calibratedPriceTop) : null;
    const calibBot = options?.calibratedPriceBottom ? Number(options.calibratedPriceBottom) : null;
    let evidenceImageDataUrl = null;
    try {
      evidenceImageDataUrl = canvas.toDataURL('image/jpeg', 0.72);
    } catch {
      evidenceImageDataUrl = null;
    }

    return {
      width: w,
      height: h,
      gridCols,
      gridRows,
      rowLuminance,
      rowHeatmapIntensity,
      rowHorizontalContinuity,
      detectedBubbles,
      rightAxisDensity: Number((rightAxisContrastSum / Math.max(1, rightAxisSamples)).toFixed(4)),
      bottomVolumeStripDensity: Number((bottomStripEnergySum / Math.max(1, bottomStripSamples)).toFixed(4)),
      verticalClusterGridScore: Number(
        Math.min(1, (verticalColEdges / Math.max(1, verticalColChecks)) * 2.1).toFixed(4),
      ),
      darkBackgroundRatio: Number((darkPixels / Math.max(1, totalSampled)).toFixed(4)),
      calibratedPriceTop: Number.isFinite(calibTop) && calibTop > 0 ? calibTop : null,
      calibratedPriceBottom: Number.isFinite(calibBot) && calibBot > 0 ? calibBot : null,
      evidenceImageDataUrl,
    };
  }

  // =========================================================================
  // Authorized Browser Screen Capture Controller (getDisplayMedia)
  // =========================================================================
  function stopAuthorizedScreenCapture() {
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
    const vid = document.getElementById('vofiCapturePreviewVideo');
    if (vid) vid.srcObject = null;
    setStatus('Authorized screen capture stopped. Source remains safely separated from iframe playback.', false);
    render();
  }

  async function startAuthorizedScreenCapture() {
    if (!state.captureSourceId) {
      setStatus('Select an APPROVED YouTube source first before starting authorized screen capture.', true);
      return;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
      setStatus(
        'Browser getDisplayMedia() is unavailable in this context. Use Historical Recordings to upload and sample an authorized video file instead.',
        true,
      );
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 1, max: 2 } },
        audio: false,
      });
      state.captureStream = stream;
      const track = stream.getVideoTracks()[0];
      if (track) {
        track.addEventListener('ended', () => stopAuthorizedScreenCapture());
      }

      const preview = document.getElementById('vofiCapturePreviewVideo');
      if (preview) {
        preview.srcObject = stream;
        await preview.play().catch(() => {});
      }

      const offscreen = document.createElement('canvas');
      offscreen.width = 480;
      offscreen.height = 270;

      const sampleAndSend = async () => {
        const videoEl = document.getElementById('vofiCapturePreviewVideo');
        if (!videoEl || videoEl.readyState < 2 || !state.captureStream) return;
        const vw = videoEl.videoWidth || 1280;
        const vh = videoEl.videoHeight || 720;
        const sx = Math.floor((state.captureRoi.x / 100) * vw);
        const sy = Math.floor((state.captureRoi.y / 100) * vh);
        const sw = Math.max(32, Math.floor((state.captureRoi.w / 100) * vw));
        const sh = Math.max(32, Math.floor((state.captureRoi.h / 100) * vh));

        const ctx = offscreen.getContext('2d');
        ctx.drawImage(videoEl, sx, sy, Math.min(vw - sx, sw), Math.min(vh - sy, sh), 0, 0, offscreen.width, offscreen.height);

        const features = extractPixelFeaturesFromCanvas(offscreen, {
          calibratedPriceTop: state.captureCalibTop,
          calibratedPriceBottom: state.captureCalibBottom,
        });

        try {
          const resp = await apiJson('/api/vofi/frames/ingest', {
            method: 'POST',
            body: JSON.stringify({
              sourceId: state.captureSourceId,
              captureMethod: 'AUTHORIZED_BROWSER_SCREEN_CAPTURE',
              estimatedVideoDelaySec: Number(state.captureDelaySec) || 0,
              enableVisionOcr: Boolean(state.captureEnableVisionOcr),
              features,
            }),
          });
          state.lastRecognitionResult = resp.result;
          setStatus(
            `Captured authorized frame → ${resp.result.recognition.recognizedPlatform} (${(resp.result.recognition.recognitionConfidence * 100).toFixed(0)}%), ${resp.result.observations.length} event(s) archived (${resp.result.processingLatencyMs}ms).`,
            false,
          );
          await refreshSnapshot(false);
        } catch (err) {
          setStatus(`Frame ingestion error: ${err?.message || err}`, true);
        }
      };

      const intervalMs = Math.max(500, Math.round(1000 / Math.min(2, Math.max(0.25, state.captureFps))));
      state.captureTimer = setInterval(sampleAndSend, intervalMs);
      setTimeout(sampleAndSend, 600);
      setStatus('Authorized browser screen capture active (capped <= 2 FPS). Sampling frames into VOFI pipeline...', false);
      render();
    } catch (err) {
      setStatus(`Screen capture permission declined or blocked: ${err?.message || err}`, true);
    }
  }

  // =========================================================================
  // Historical Local Recording Sampler (<video> + <canvas>)
  // =========================================================================
  async function analyzeLocalHistoricalVideo(file, instrument, profile, topPrice, bottomPrice, maxFrames) {
    if (!file) {
      setStatus('Select a local video file (.mp4 / .webm / .mov) first.', true);
      return;
    }
    state.historicalSamplingBusy = true;
    setStatus(`Loading authorized local recording "${file.name}" for timestamped frame sampling...`, false);
    render();

    const objectUrl = URL.createObjectURL(file);
    try {
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.src = objectUrl;

      await new Promise((resolve, reject) => {
        video.onloadedmetadata = () => resolve();
        video.onerror = () => reject(new Error('Browser could not decode this video format.'));
      });

      const durationSec = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 10;
      const sampleCount = Math.max(2, Math.min(16, Number(maxFrames) || 6));

      // 1. Register local recording source
      const reg = await apiJson('/api/vofi/sources/register', {
        method: 'POST',
        body: JSON.stringify({
          input: file.name,
          sourceKindOverride: 'USER_UPLOADED_VIDEO',
          userSuppliedTitle: file.name,
          collectionName: 'Historical Recordings',
          declaredInstrument: instrument || 'XAUUSD / GC',
          preferredPlatformProfile: profile || 'AUTO',
          durationSec,
        }),
      });

      // 2. Create historical session
      const sessResp = await apiJson('/api/vofi/historical/sessions', {
        method: 'POST',
        body: JSON.stringify({
          sourceId: reg.source.sourceId,
          title: `Historical Replay: ${file.name}`,
          captureMethod: 'USER_UPLOADED_RECORDING',
          durationSec,
        }),
      });
      const sessionId = sessResp.session.sessionId;
      state.activeHistoricalSessionId = sessionId;

      const canvas = document.createElement('canvas');
      canvas.width = 480;
      canvas.height = 270;
      const ctx = canvas.getContext('2d');

      for (let i = 0; i < sampleCount; i++) {
        const ts = Number(((durationSec * (i + 0.5)) / sampleCount).toFixed(2));
        video.currentTime = Math.min(durationSec - 0.05, Math.max(0, ts));
        await new Promise((resolve) => {
          video.onseeked = () => resolve();
          setTimeout(resolve, 1200);
        });
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const features = extractPixelFeaturesFromCanvas(canvas, {
          calibratedPriceTop: topPrice,
          calibratedPriceBottom: bottomPrice,
        });

        await apiJson('/api/vofi/frames/ingest', {
          method: 'POST',
          body: JSON.stringify({
            sourceId: reg.source.sourceId,
            sessionId,
            captureMethod: 'USER_UPLOADED_RECORDING',
            videoPlaybackPositionSec: ts,
            estimatedVideoDelaySec: 0,
            features,
          }),
        });
        setStatus(`Historical sampling ${i + 1}/${sampleCount} frames (${ts}s / ${durationSec.toFixed(1)}s)...`, false);
      }

      await loadHistoricalSessionDetail(sessionId);
      await refreshSnapshot(false);
      setStatus(`Historical session "${file.name}" analyzed (${sampleCount} frames indexed & validated against GDF).`, false);
    } catch (err) {
      setStatus(`Historical recording analysis failed: ${err?.message || err}`, true);
    } finally {
      URL.revokeObjectURL(objectUrl);
      state.historicalSamplingBusy = false;
      render();
    }
  }

  async function loadHistoricalSessionDetail(sessionId) {
    try {
      const data = await apiJson(`/api/vofi/historical/sessions/${encodeURIComponent(sessionId)}`);
      state.activeHistoricalSessionId = sessionId;
      state.activeHistoricalDetail = data;
      state.historicalReplayIdx = 0;
      render();
    } catch (err) {
      setStatus(`Failed to load historical session: ${err?.message || err}`, true);
    }
  }

  async function refreshSnapshot(showMsg = false) {
    try {
      const data = await apiJson('/api/vofi/snapshot');
      state.snapshot = data.snapshot;
      // Default capture source to first approved playable source if unset
      if (!state.captureSourceId && state.snapshot.sources.length > 0) {
        const preferred =
          state.snapshot.sources.find((s) => s.approvalStatus === 'APPROVED') || state.snapshot.sources[0];
        state.captureSourceId = preferred.sourceId;
      }
      updateHeaderPills();
      if (showMsg) setStatus('VOFI YouTube Observatory telemetry synchronized.', false);
      render();
    } catch (err) {
      setStatus(`Failed to load VOFI snapshot: ${err?.message || err}`, true);
    }
  }

  function updateHeaderPills() {
    const pill = document.getElementById('vofiHeaderStatusPill');
    const badge = document.getElementById('vofiHeaderAuditBadge');
    if (!state.snapshot) return;
    const ru = state.snapshot.resourceUsage;
    if (pill) {
      pill.textContent = `YOUTUBE-ONLY · VISUAL:${ru.activeVisualStreams}/${ru.limits.maxConcurrentVisualStreams} · PLAYBACK-ONLY:${ru.playbackOnlyStreams}`;
    }
    if (badge) {
      badge.textContent = `OBS-ONLY · ${ru.totalObservationsStored} OBS`;
    }
  }

  function visibilityBadgeHtml(src) {
    const map = {
      VISUAL_ANALYSIS_ACTIVE: { bg: 'rgba(16,185,129,0.18)', border: '#10b981', color: '#6ee7b7', text: 'VISUAL ANALYSIS ACTIVE' },
      EMBEDDED_PLAYBACK_ONLY: { bg: 'rgba(245,158,11,0.16)', border: '#f59e0b', color: '#fcd34d', text: 'EMBEDDED PLAYBACK ONLY (NO FRAME ACCESS)' },
      HISTORICAL_RECORDING_READY: { bg: 'rgba(56,189,248,0.16)', border: '#38bdf8', color: '#7dd3fc', text: 'HISTORICAL RECORDING READY' },
      METADATA_ONLY: { bg: 'rgba(148,163,184,0.16)', border: '#94a3b8', color: '#cbd5e1', text: 'METADATA ONLY' },
    };
    const st = map[src.visibilityState] || map.METADATA_ONLY;
    return `<span style="display:inline-block;padding:2px 7px;border-radius:4px;font-family:monospace;font-size:10px;font-weight:800;background:${st.bg};border:1px solid ${st.border};color:${st.color};">${st.text}</span>`;
  }

  function approvalBadgeHtml(status) {
    if (status === 'APPROVED') {
      return '<span style="padding:2px 6px;border-radius:4px;font-family:monospace;font-size:10px;font-weight:800;background:rgba(16,185,129,0.18);border:1px solid #10b981;color:#6ee7b7;">APPROVED</span>';
    }
    if (status === 'REJECTED') {
      return '<span style="padding:2px 6px;border-radius:4px;font-family:monospace;font-size:10px;font-weight:800;background:rgba(255,61,90,0.18);border:1px solid #ff3d5a;color:#ff9aa8;">REJECTED</span>';
    }
    return '<span style="padding:2px 6px;border-radius:4px;font-family:monospace;font-size:10px;font-weight:800;background:rgba(250,204,21,0.16);border:1px solid #eab308;color:#fde047;">PENDING MANUAL APPROVAL</span>';
  }

  // =========================================================================
  // Renderers for All 10 Sub-Views
  // =========================================================================
  function renderTabBar() {
    const bar = document.getElementById('vofiTabBar');
    if (!bar) return;
    bar.innerHTML = TABS.map((t) => {
      const active = state.activeTab === t.id;
      return `<button type="button" class="btn" data-vofi-tab="${t.id}" style="font-size:10.5px;padding:5px 9px;font-weight:800;border-color:${
        active ? 'rgba(56,189,248,0.8)' : 'rgba(148,163,184,0.3)'
      };background:${active ? 'rgba(56,189,248,0.18)' : 'rgba(15,23,42,0.55)'};color:${
        active ? '#7dd3fc' : '#cbd5e1'
      };">${escHtml(t.label)}</button>`;
    }).join('');
  }

  function renderDiscoveryTab(snap) {
    const cap = snap.capabilities;
    const searchHtml = state.searchResult
      ? `<div style="margin-top:10px;padding:10px;border:1px solid rgba(148,163,184,0.28);border-radius:8px;background:rgba(15,23,42,0.55);">
          <div style="font-size:11px;font-weight:800;color:#7dd3fc;margin-bottom:6px;">
            Public Livestream Search (${escHtml(state.searchResult.provenance)}) · Query: "${escHtml(state.searchResult.query)}"
          </div>
          ${
            state.searchResult.limitationReason
              ? `<div style="padding:8px;border-radius:6px;background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.4);color:#fcd34d;font-size:11px;margin-bottom:8px;">${escHtml(
                  state.searchResult.limitationReason,
                )}</div>`
              : ''
          }
          ${
            state.searchResult.results.length > 0
              ? state.searchResult.results
                  .map(
                    (r) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:7px;border-bottom:1px solid rgba(148,163,184,0.15);">
                      <div>
                        <div style="font-weight:700;color:#f8fafc;">${escHtml(r.title)}</div>
                        <div style="font-size:10.5px;color:#94a3b8;">Channel: ${escHtml(r.channelTitle || 'Unknown')} · ID: <code>${escHtml(r.youtubeVideoId)}</code> · Status: <strong>${escHtml(r.liveBroadcastStatus)}</strong></div>
                        ${
                          r.titleKeywordMatchOnly
                            ? `<div style="font-size:10px;color:#fcd34d;margin-top:2px;">⚠ ${escHtml(r.trustWarningEn)}</div>`
                            : ''
                        }
                      </div>
                      <button type="button" class="btn" data-vofi-quick-register="${escHtml(r.youtubeVideoId)}" style="font-size:10.5px;padding:5px 9px;border-color:#38bdf8;color:#7dd3fc;">+ Register for Review</button>
                    </div>`,
                  )
                  .join('')
              : '<div style="font-size:11px;color:#94a3b8;">No public search results returned.</div>'
          }
        </div>`
      : '';

    return `
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px;">
        <div style="padding:12px;border:1px solid rgba(56,189,248,0.3);border-radius:8px;background:rgba(15,23,42,0.6);">
          <div style="font-weight:800;color:#7dd3fc;margin-bottom:6px;">Register YouTube Video URL / Channel URL / ID</div>
          <div style="font-size:10.5px;color:#94a3b8;margin-bottom:10px;">
            YouTube-only source infrastructure. Bookmap, Sierra Chart, ATAS, DOM &amp; Footprint charts are recognized visually inside YouTube videos — never connected via external software APIs. All registered sources require explicit manual approval.
          </div>
          <div style="display:grid;gap:8px;">
            <input id="vofiInputUrl" type="text" placeholder="https://www.youtube.com/watch?v=... or 11-char Video ID or Channel UC... / @handle" style="width:100%;padding:7px 9px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:#0b1220;color:#f8fafc;font-size:11.5px;" />
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
              <input id="vofiInputInstrument" type="text" placeholder="Instrument (e.g. COMEX GC / XAUUSD)" value="XAUUSD / GC" style="padding:6px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:#0b1220;color:#f8fafc;font-size:11px;" />
              <input id="vofiInputCollection" type="text" placeholder="Collection name" value="Gold Order Flow" style="padding:6px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:#0b1220;color:#f8fafc;font-size:11px;" />
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;">
              <select id="vofiInputProfile" style="padding:6px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:#0b1220;color:#f8fafc;font-size:11px;">
                <option value="AUTO">Visual Profile: AUTO</option>
                <option value="BOOKMAP">Bookmap</option>
                <option value="SIERRA_CHART">Sierra Chart</option>
                <option value="ATAS">ATAS</option>
                <option value="DOM_DISPLAY">DOM Display</option>
                <option value="FOOTPRINT_CHART">Footprint Chart</option>
                <option value="LIQUIDITY_HEATMAP">Liquidity Heatmap</option>
                <option value="GENERIC_ORDERFLOW">Generic Order Flow</option>
              </select>
              <select id="vofiInputPriority" style="padding:6px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:#0b1220;color:#f8fafc;font-size:11px;">
                <option value="1">Priority 1 (Highest)</option>
                <option value="2">Priority 2 (High)</option>
                <option value="3" selected>Priority 3 (Normal)</option>
                <option value="4">Priority 4 (Low)</option>
                <option value="5">Priority 5 (Archive)</option>
              </select>
              <button type="button" class="btn" id="btnVofiRegisterSource" style="border-color:#10b981;background:rgba(16,185,129,0.16);color:#6ee7b7;font-weight:800;font-size:11px;">+ Register Source</button>
            </div>
          </div>
        </div>

        <div style="padding:12px;border:1px solid rgba(148,163,184,0.28);border-radius:8px;background:rgba(15,23,42,0.6);">
          <div style="font-weight:800;color:#f5d76e;margin-bottom:6px;">Discover Public YouTube Livestreams (Official Data API v3)</div>
          <div style="font-size:10.5px;color:#94a3b8;margin-bottom:8px;">
            YouTube Data API v3 Status: <strong style="color:${cap.youtubeDataApiConfigured ? '#6ee7b7' : '#fcd34d'};">${
              cap.youtubeDataApiConfigured ? 'CONFIGURED' : 'NOT CONFIGURED (oEmbed/Atom direct URL registration active)'
            }</strong>
          </div>
          <div style="display:flex;gap:8px;">
            <input id="vofiSearchQuery" type="text" placeholder="e.g. Gold Bookmap live, XAUUSD order flow, COMEX GC Sierra Chart" value="Gold Bookmap order flow" style="flex:1;padding:7px 9px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:#0b1220;color:#f8fafc;font-size:11.5px;" />
            <label style="display:flex;align-items:center;gap:4px;font-size:10.5px;color:#cbd5e1;white-space:nowrap;">
              <input id="vofiSearchLiveOnly" type="checkbox" checked /> Live Only
            </label>
            <button type="button" class="btn" id="btnVofiSearchLive" style="border-color:#f5d76e;color:#f5d76e;font-size:11px;font-weight:800;">Search</button>
          </div>
          ${searchHtml}
        </div>
      </div>
    `;
  }

  function renderSavedTab(snap) {
    if (snap.sources.length === 0) {
      return '<div style="padding:14px;border:1px dashed rgba(148,163,184,0.35);border-radius:8px;color:#94a3b8;">No YouTube sources registered yet. Use Tab 1 (Source Discovery) to register a YouTube video URL, channel URL, or ID.</div>';
    }
    return `
      <div style="display:grid;gap:9px;">
        ${snap.sources
          .map(
            (s) => `<div style="padding:10px;border:1px solid rgba(148,163,184,0.28);border-radius:8px;background:rgba(15,23,42,0.58);">
              <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;">
                <div>
                  <div style="font-weight:800;color:#f8fafc;font-size:12px;">${escHtml(s.metadata.title)}</div>
                  <div style="font-size:10.5px;color:#94a3b8;margin-top:2px;">
                    Channel: <strong>${escHtml(s.metadata.channelTitle || 'Unknown')}</strong> ·
                    Collection: <code>${escHtml(s.collectionName)}</code> ·
                    Priority: <code>P${s.priority}</code> ·
                    Instrument: <code>${escHtml(s.declaredInstrument || 'UNSPECIFIED')}</code> ·
                    Provenance: <code>${escHtml(s.metadata.provenance)}</code>
                  </div>
                  <div style="margin-top:5px;display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                    ${approvalBadgeHtml(s.approvalStatus)}
                    ${visibilityBadgeHtml(s)}
                    <span style="font-family:monospace;font-size:10px;color:#94a3b8;">Broadcast: ${escHtml(s.metadata.liveBroadcastStatus)}</span>
                  </div>
                  ${
                    s.metadata.titleKeywordMatchOnly
                      ? `<div style="margin-top:5px;font-size:10.5px;color:#fcd34d;">⚠ Anti-Auto-Trust Notice: ${escHtml(s.metadata.trustWarningEn)}</div>`
                      : ''
                  }
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  ${
                    s.approvalStatus !== 'APPROVED'
                      ? `<button type="button" class="btn" data-vofi-approve="${escHtml(s.sourceId)}" style="border-color:#10b981;color:#6ee7b7;font-size:10.5px;padding:4px 8px;">✓ Manually Approve</button>`
                      : ''
                  }
                  ${
                    s.approvalStatus !== 'REJECTED'
                      ? `<button type="button" class="btn" data-vofi-reject="${escHtml(s.sourceId)}" style="border-color:#f59e0b;color:#fcd34d;font-size:10.5px;padding:4px 8px;">✕ Reject</button>`
                      : ''
                  }
                  ${
                    s.youtubeVideoId
                      ? `<button type="button" class="btn" data-vofi-open-player="${escHtml(s.sourceId)}" style="border-color:#38bdf8;color:#7dd3fc;font-size:10.5px;padding:4px 8px;">▶ Open in Player Workspace</button>`
                      : ''
                  }
                  <button type="button" class="btn" data-vofi-delete="${escHtml(s.sourceId)}" style="border-color:rgba(255,61,90,0.55);color:#ff9aa8;font-size:10.5px;padding:4px 8px;">Delete</button>
                </div>
              </div>
            </div>`,
          )
          .join('')}
      </div>
    `;
  }

  function renderMultiStreamTab(snap) {
    const ru = snap.resourceUsage;
    return `
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px;margin-bottom:12px;">
        <div style="padding:9px;border:1px solid rgba(56,189,248,0.3);border-radius:7px;background:rgba(15,23,42,0.55);">
          <div style="font-size:10px;color:#94a3b8;">Active Visual Streams</div>
          <div style="font-size:16px;font-weight:900;color:#6ee7b7;">${ru.activeVisualStreams} / ${ru.limits.maxConcurrentVisualStreams}</div>
        </div>
        <div style="padding:9px;border:1px solid rgba(245,158,11,0.3);border-radius:7px;background:rgba(15,23,42,0.55);">
          <div style="font-size:10px;color:#94a3b8;">Playback-Only Streams</div>
          <div style="font-size:16px;font-weight:900;color:#fcd34d;">${ru.playbackOnlyStreams}</div>
        </div>
        <div style="padding:9px;border:1px solid rgba(255,61,90,0.3);border-radius:7px;background:rgba(15,23,42,0.55);">
          <div style="font-size:10px;color:#94a3b8;">Isolated Failures</div>
          <div style="font-size:16px;font-weight:900;color:${ru.isolatedFailedSources > 0 ? '#ff9aa8' : '#cbd5e1'};">${ru.isolatedFailedSources}</div>
        </div>
        <div style="padding:9px;border:1px solid rgba(148,163,184,0.3);border-radius:7px;background:rgba(15,23,42,0.55);">
          <div style="font-size:10px;color:#94a3b8;">Hard Rate Cap</div>
          <div style="font-size:16px;font-weight:900;color:#7dd3fc;">${ru.limits.maxFpsPerStream} FPS / stream</div>
        </div>
      </div>
      ${
        snap.sources.length === 0
          ? '<div style="color:#94a3b8;">No streams registered.</div>'
          : `<div style="display:grid;gap:8px;">
              ${snap.sources
                .map(
                  (s) => `<div style="padding:10px;border:1px solid ${
                    s.diagnostics.isolatedFailureActive ? 'rgba(255,61,90,0.6)' : 'rgba(148,163,184,0.25)'
                  };border-radius:8px;background:rgba(15,23,42,0.58);display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
                    <div>
                      <div style="font-weight:800;color:#f8fafc;">[P${s.priority}] ${escHtml(s.metadata.title)}</div>
                      <div style="font-size:10.5px;color:#94a3b8;margin-top:2px;">
                        Run State: <strong style="color:#7dd3fc;">${escHtml(s.runState)}</strong> ·
                        Capture: <code>${escHtml(s.captureMethod)}</code> ·
                        Frames: <code>${s.diagnostics.framesIngested}</code> ok / <code>${s.diagnostics.framesFailed}</code> err ·
                        Queue: <code>${s.diagnostics.queueDepth}</code> ·
                        Reconnects: <code>${s.diagnostics.reconnectAttempts}</code>
                      </div>
                      <div style="margin-top:4px;">${visibilityBadgeHtml(s)}</div>
                      ${
                        s.diagnostics.lastError
                          ? `<div style="margin-top:4px;font-size:10.5px;color:#ff9aa8;">Isolated Error: ${escHtml(s.diagnostics.lastError)}</div>`
                          : ''
                      }
                    </div>
                    <div style="display:flex;gap:5px;flex-wrap:wrap;">
                      <button type="button" class="btn" data-vofi-ctrl="${escHtml(s.sourceId)}:START" style="font-size:10px;padding:4px 7px;border-color:#10b981;color:#6ee7b7;">Start</button>
                      <button type="button" class="btn" data-vofi-ctrl="${escHtml(s.sourceId)}:PAUSE" style="font-size:10px;padding:4px 7px;border-color:#f59e0b;color:#fcd34d;">Pause</button>
                      <button type="button" class="btn" data-vofi-ctrl="${escHtml(s.sourceId)}:STOP" style="font-size:10px;padding:4px 7px;border-color:#94a3b8;color:#cbd5e1;">Stop</button>
                      <button type="button" class="btn" data-vofi-ctrl="${escHtml(s.sourceId)}:RECONNECT" style="font-size:10px;padding:4px 7px;border-color:#38bdf8;color:#7dd3fc;">Reconnect</button>
                      <button type="button" class="btn" data-vofi-ctrl="${escHtml(s.sourceId)}:ISOLATE_ERROR" style="font-size:10px;padding:4px 7px;border-color:rgba(255,61,90,0.6);color:#ff9aa8;">Test Isolation</button>
                    </div>
                  </div>`,
                )
                .join('')}
            </div>`
      }
    `;
  }

  function renderPlayersTab(snap) {
    const playable = snap.sources.filter((s) => s.youtubeVideoId && YT_ID_RE.test(s.youtubeVideoId));
    if (playable.length === 0) {
      return '<div style="padding:14px;border:1px dashed rgba(148,163,184,0.35);border-radius:8px;color:#94a3b8;">Register at least one YouTube video URL/ID in Tab 1 (Source Discovery) to launch embedded YouTube players.</div>';
    }
    if (state.selectedPlayerSourceIds.size === 0) {
      playable.slice(0, 2).forEach((s) => state.selectedPlayerSourceIds.add(s.sourceId));
    }
    const activePlayers = playable.filter((s) => state.selectedPlayerSourceIds.has(s.sourceId));

    return `
      <div style="margin-bottom:10px;padding:9px;border:1px solid rgba(245,158,11,0.45);border-radius:7px;background:rgba(245,158,11,0.1);color:#fcd34d;font-size:11px;">
        <strong>Architectural Honesty Notice:</strong> Official YouTube embedded playback uses <code>youtube-nocookie.com/embed</code>. Browser security isolates cross-origin iframes and prevents JavaScript from reading video pixels directly. Playing a stream here is strictly <code>EMBEDDED_PLAYBACK_ONLY</code> until you grant <strong>Authorized Screen Capture</strong> in Tab 5 (Visual Recognition).
      </div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">
        ${playable
          .map((s) => {
            const selected = state.selectedPlayerSourceIds.has(s.sourceId);
            return `<button type="button" class="btn" data-vofi-toggle-player="${escHtml(s.sourceId)}" style="font-size:10.5px;padding:4px 8px;border-color:${
              selected ? '#38bdf8' : 'rgba(148,163,184,0.35)'
            };background:${selected ? 'rgba(56,189,248,0.18)' : 'transparent'};color:${
              selected ? '#7dd3fc' : '#94a3b8'
            };">${selected ? '✓ ' : '+ '}${escHtml(s.metadata.title.slice(0, 36))}</button>`;
          })
          .join('')}
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(360px,1fr));gap:12px;">
        ${activePlayers
          .map(
            (s) => `<div style="border:1px solid rgba(56,189,248,0.35);border-radius:8px;overflow:hidden;background:#080e1a;">
              <div style="padding:8px 10px;border-bottom:1px solid rgba(148,163,184,0.2);display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                <div>
                  <div style="font-weight:800;color:#f8fafc;font-size:11.5px;">${escHtml(s.metadata.title)}</div>
                  <div style="font-size:10px;color:#94a3b8;">${escHtml(s.metadata.channelTitle || 'YouTube')} · Player: <strong>${escHtml(s.playerState.playerStatus)}</strong> · Pos: ${fmtNum(s.playerState.playbackPositionSec, 1)}s</div>
                </div>
                <div>${visibilityBadgeHtml(s)}</div>
              </div>
              <div style="position:relative;width:100%;aspect-ratio:16/9;background:#000;">
                <div id="vofi-yt-player-${escHtml(s.sourceId)}" style="width:100%;height:100%;"></div>
              </div>
              <div style="padding:7px 10px;display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;background:rgba(15,23,42,0.8);">
                <div style="display:flex;gap:5px;">
                  <button type="button" class="btn" data-vofi-pctl="${escHtml(s.sourceId)}:PLAY" style="font-size:10px;padding:3px 7px;border-color:#10b981;color:#6ee7b7;">▶ Play</button>
                  <button type="button" class="btn" data-vofi-pctl="${escHtml(s.sourceId)}:PAUSE" style="font-size:10px;padding:3px 7px;border-color:#f59e0b;color:#fcd34d;">⏸ Pause</button>
                  <button type="button" class="btn" data-vofi-pctl="${escHtml(s.sourceId)}:MUTE" style="font-size:10px;padding:3px 7px;border-color:#94a3b8;color:#cbd5e1;">🔇 Mute</button>
                </div>
                <button type="button" class="btn" data-vofi-select-capture="${escHtml(s.sourceId)}" style="font-size:10px;padding:3px 8px;border-color:#38bdf8;color:#7dd3fc;">Authorize Visual Capture →</button>
              </div>
            </div>`,
          )
          .join('')}
      </div>
    `;
  }

  function renderRecognitionTab(snap) {
    const approved = snap.sources.filter((s) => s.approvalStatus === 'APPROVED');
    const lastRec = state.lastRecognitionResult?.recognition || null;
    const capturing = Boolean(state.captureStream);

    return `
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px;">
        <div style="padding:12px;border:1px solid rgba(56,189,248,0.32);border-radius:8px;background:rgba(15,23,42,0.6);">
          <div style="font-weight:800;color:#7dd3fc;margin-bottom:6px;">Authorized Browser Screen / Tab Capture (getDisplayMedia)</div>
          <div style="font-size:10.5px;color:#94a3b8;margin-bottom:10px;">
            Select an APPROVED YouTube source, share the tab/window displaying the YouTube player, and optionally set vertical price-axis bounds (Top / Bottom USD) if axis OCR is unavailable.
          </div>
          <div style="display:grid;gap:8px;">
            <select id="vofiCaptureSourceSelect" style="padding:7px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:#0b1220;color:#f8fafc;font-size:11px;">
              <option value="">-- Select Approved YouTube Source --</option>
              ${approved
                .map(
                  (s) => `<option value="${escHtml(s.sourceId)}" ${
                    state.captureSourceId === s.sourceId ? 'selected' : ''
                  }>${escHtml(s.metadata.title)} (${escHtml(s.declaredInstrument || 'Unset')})</option>`,
                )
                .join('')}
            </select>
            <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;">
              <input id="vofiCalibTop" type="number" step="0.1" placeholder="Axis Top USD (optional)" value="${escHtml(state.captureCalibTop)}" style="padding:6px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:#0b1220;color:#f8fafc;font-size:11px;" />
              <input id="vofiCalibBot" type="number" step="0.1" placeholder="Axis Bottom USD (optional)" value="${escHtml(state.captureCalibBottom)}" style="padding:6px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:#0b1220;color:#f8fafc;font-size:11px;" />
              <input id="vofiDelaySec" type="number" step="1" min="0" placeholder="Video Delay (s)" value="${escHtml(state.captureDelaySec)}" style="padding:6px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:#0b1220;color:#f8fafc;font-size:11px;" />
            </div>
            <label style="display:flex;align-items:center;gap:6px;font-size:10.5px;color:#cbd5e1;">
              <input id="vofiEnableVisionOcr" type="checkbox" ${state.captureEnableVisionOcr ? 'checked' : ''} ${
                snap.capabilities.geminiVisionOcrAvailable ? '' : 'disabled'
              } />
              Enable Server-Side Gemini Vision Axis OCR (${
                snap.capabilities.geminiVisionOcrAvailable ? 'Available' : 'GEMINI_API_KEY not configured — deterministic CV active'
              })
            </label>
            <div style="display:flex;gap:8px;">
              <button type="button" class="btn" id="btnVofiStartCapture" ${capturing ? 'disabled' : ''} style="border-color:#10b981;background:rgba(16,185,129,0.18);color:#6ee7b7;font-weight:800;font-size:11px;">▶ Start Authorized Screen Capture</button>
              <button type="button" class="btn" id="btnVofiStopCapture" ${!capturing ? 'disabled' : ''} style="border-color:#ff3d5a;color:#ff9aa8;font-weight:800;font-size:11px;">■ Stop Capture</button>
            </div>
          </div>
          <video id="vofiCapturePreviewVideo" autoplay muted playsinline style="width:100%;max-height:190px;margin-top:10px;border-radius:6px;border:1px solid rgba(148,163,184,0.25);background:#050810;"></video>
        </div>

        <div style="padding:12px;border:1px solid rgba(148,163,184,0.28);border-radius:8px;background:rgba(15,23,42,0.6);">
          <div style="font-weight:800;color:#f5d76e;margin-bottom:6px;">Visual Platform Recognition Telemetry (Bookmap / Sierra Chart / ATAS / DOM / Footprint)</div>
          ${
            lastRec
              ? `<div style="font-size:11px;display:grid;gap:6px;">
                  <div>Recognized Platform: <strong style="color:#6ee7b7;font-size:13px;">${escHtml(lastRec.recognizedPlatform)}</strong> (Confidence: <strong>${(lastRec.recognitionConfidence * 100).toFixed(1)}%</strong> · Model: <code>${escHtml(lastRec.adapterVersion)}</code>)</div>
                  <div>OCR Method: <code>${escHtml(lastRec.ocrMethod)}</code> · Axis Bounds: <code>${fmtNum(lastRec.calibratedPriceBottom)} – ${fmtNum(lastRec.calibratedPriceTop)} USD</code> (Calib Conf: ${(lastRec.calibrationConfidence * 100).toFixed(0)}%)</div>
                  <div>Detected Liquidity Bands: <strong>${lastRec.liquidityBands.length}</strong> · Trade Clusters: <strong>${lastRec.tradeClusters.length}</strong> · Visual Delta Bias: <code>${fmtNum(lastRec.estimatedVisualDeltaBias, 3)}</code></div>
                  <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:4px;">
                    ${Object.entries(lastRec.candidateScores)
                      .map(
                        ([k, v]) =>
                          `<span style="padding:2px 6px;border-radius:4px;font-family:monospace;font-size:10px;background:rgba(15,23,42,0.85);border:1px solid rgba(148,163,184,0.25);">${escHtml(k)}: ${(Number(v) * 100).toFixed(0)}%</span>`,
                      )
                      .join('')}
                  </div>
                </div>`
              : '<div style="color:#94a3b8;font-size:11px;">No frame processed in this browser session yet. Start Authorized Screen Capture or analyze a Historical Recording in Tab 7 to inspect live recognition telemetry.</div>'
          }
        </div>
      </div>
    `;
  }

  function renderEventsTab(snap) {
    const filtered = snap.recentObservations.filter((o) =>
      state.eventFilterKind === 'ALL' ? true : o.epistemicKind === state.eventFilterKind,
    );
    return `
      <div style="display:flex;gap:6px;margin-bottom:10px;flex-wrap:wrap;align-items:center;">
        <button type="button" class="btn" data-vofi-ev-filter="ALL" style="font-size:10.5px;padding:4px 8px;border-color:${
          state.eventFilterKind === 'ALL' ? '#38bdf8' : 'rgba(148,163,184,0.3)'
        };color:#7dd3fc;">All (${snap.recentObservations.length})</button>
        <button type="button" class="btn" data-vofi-ev-filter="DIRECT_VISUAL_OBSERVATION" style="font-size:10.5px;padding:4px 8px;border-color:${
          state.eventFilterKind === 'DIRECT_VISUAL_OBSERVATION' ? '#10b981' : 'rgba(148,163,184,0.3)'
        };color:#6ee7b7;">Direct Visual Observations</button>
        <button type="button" class="btn" data-vofi-ev-filter="RECONSTRUCTED_INTERPRETATION" style="font-size:10.5px;padding:4px 8px;border-color:${
          state.eventFilterKind === 'RECONSTRUCTED_INTERPRETATION' ? '#e040fb' : 'rgba(148,163,184,0.3)'
        };color:#f381ff;">Reconstructed Interpretations</button>
      </div>
      ${
        filtered.length === 0
          ? '<div style="color:#94a3b8;">No reconstructed visual events recorded yet.</div>'
          : `<div style="max-height:420px;overflow:auto;display:grid;gap:7px;">
              ${filtered
                .slice(0, 50)
                .map(
                  (o) => `<div style="padding:8px 10px;border:1px solid rgba(148,163,184,0.22);border-radius:7px;background:rgba(15,23,42,0.55);">
                    <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;font-family:monospace;font-size:10px;">
                      <span>
                        <strong style="color:${o.epistemicKind === 'DIRECT_VISUAL_OBSERVATION' ? '#6ee7b7' : '#f381ff'};">[${escHtml(o.epistemicKind)}]</strong>
                        <strong style="color:#7dd3fc;"> ${escHtml(o.eventType)}</strong> ·
                        Platform: ${escHtml(o.platformRecognition)} · Model: ${escHtml(o.recognitionModelVersion)}
                      </span>
                      <span style="color:#94a3b8;">${escHtml(o.captureTimestampIso)}</span>
                    </div>
                    <div style="margin-top:4px;color:#e2e8f0;font-size:11px;">${escHtml(o.summaryEn)}</div>
                    <div style="margin-top:4px;font-family:monospace;font-size:10px;color:#94a3b8;">
                      Est. Price: <strong>${o.numericalExtraction.estimatedPriceUsd !== null ? '$' + o.numericalExtraction.estimatedPriceUsd : 'null (uncalibrated)'}</strong> ·
                      GDF Ref: <strong>${o.validationDetails.gdfReferencePriceUsd !== null ? '$' + o.validationDetails.gdfReferencePriceUsd : 'n/a'}</strong> ·
                      Validation: <strong style="color:${
                        o.validationStatus === 'ALIGNED_WITH_GDF'
                          ? '#6ee7b7'
                          : o.validationStatus === 'DIVERGENT_FROM_GDF'
                            ? '#ff9aa8'
                            : '#fcd34d'
                      };">${escHtml(o.validationStatus)}</strong> ·
                      Conf (Rec/OCR/Calib/Interp): ${(o.recognitionConfidence * 100).toFixed(0)}% / ${(o.ocrConfidence * 100).toFixed(0)}% / ${(o.calibrationConfidence * 100).toFixed(0)}% / ${(o.interpretationConfidence * 100).toFixed(0)}%
                    </div>
                  </div>`,
                )
                .join('')}
            </div>`
      }
    `;
  }

  function renderHistoricalTab(snap) {
    const detail = state.activeHistoricalDetail;
    const replayFrame =
      detail && detail.session.frameIndex.length > 0
        ? detail.session.frameIndex[Math.min(state.historicalReplayIdx, detail.session.frameIndex.length - 1)]
        : null;

    return `
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px;">
        <div style="padding:12px;border:1px solid rgba(56,189,248,0.32);border-radius:8px;background:rgba(15,23,42,0.6);">
          <div style="font-weight:800;color:#7dd3fc;margin-bottom:6px;">Analyze Eligible Local / User-Uploaded Recording</div>
          <div style="font-size:10.5px;color:#94a3b8;margin-bottom:8px;">
            VOFI never scrapes or auto-downloads restricted YouTube streams. Load an authorized local recording (.mp4 / .webm) to sample timestamped frames, reconstruct events, compare against GDF market data, and reprocess with upgraded recognition models.
          </div>
          <div style="display:grid;gap:7px;">
            <input id="vofiHistFile" type="file" accept="video/*" style="font-size:11px;color:#cbd5e1;" />
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:7px;">
              <input id="vofiHistInstrument" type="text" value="XAUUSD / GC" placeholder="Instrument" style="padding:6px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:#0b1220;color:#f8fafc;font-size:11px;" />
              <input id="vofiHistMaxFrames" type="number" min="2" max="16" value="6" placeholder="Sample frames" style="padding:6px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:#0b1220;color:#f8fafc;font-size:11px;" />
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:7px;">
              <input id="vofiHistTop" type="number" step="0.1" placeholder="Axis Top USD (optional)" style="padding:6px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:#0b1220;color:#f8fafc;font-size:11px;" />
              <input id="vofiHistBot" type="number" step="0.1" placeholder="Axis Bottom USD (optional)" style="padding:6px 8px;border-radius:6px;border:1px solid rgba(148,163,184,0.35);background:#0b1220;color:#f8fafc;font-size:11px;" />
            </div>
            <button type="button" class="btn" id="btnVofiAnalyzeLocalVideo" ${
              state.historicalSamplingBusy ? 'disabled' : ''
            } style="border-color:#10b981;background:rgba(16,185,129,0.16);color:#6ee7b7;font-weight:800;font-size:11px;">${
              state.historicalSamplingBusy ? 'Sampling Frames...' : '▶ Sample & Analyze Recording'
            }</button>
          </div>
        </div>

        <div style="padding:12px;border:1px solid rgba(148,163,184,0.28);border-radius:8px;background:rgba(15,23,42,0.6);">
          <div style="font-weight:800;color:#f5d76e;margin-bottom:6px;">Archived Historical Sessions (${snap.historicalSessions.length})</div>
          ${
            snap.historicalSessions.length === 0
              ? '<div style="color:#94a3b8;font-size:11px;">No historical sessions yet.</div>'
              : `<div style="display:grid;gap:6px;max-height:200px;overflow:auto;">
                  ${snap.historicalSessions
                    .map(
                      (hs) => `<div style="padding:7px;border:1px solid rgba(148,163,184,0.22);border-radius:6px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                        <div style="font-size:10.5px;">
                          <div style="font-weight:700;color:#f8fafc;">${escHtml(hs.title)}</div>
                          <div style="color:#94a3b8;">Model: <code>${escHtml(hs.modelVersionUsed)}</code> · Frames: ${hs.frameCount} · Obs: ${hs.observationCount} · Reprocessed: ${hs.reprocessedCount}x</div>
                        </div>
                        <div style="display:flex;gap:5px;">
                          <button type="button" class="btn" data-vofi-open-hist="${escHtml(hs.sessionId)}" style="font-size:10px;padding:3px 7px;border-color:#38bdf8;color:#7dd3fc;">Replay</button>
                          <button type="button" class="btn" data-vofi-reprocess-hist="${escHtml(hs.sessionId)}" style="font-size:10px;padding:3px 7px;border-color:#f381ff;color:#f381ff;">↻ Reprocess (v1.1)</button>
                        </div>
                      </div>`,
                    )
                    .join('')}
                </div>`
          }
          ${
            detail
              ? `<div style="margin-top:10px;padding-top:10px;border-top:1px solid rgba(148,163,184,0.2);">
                  <div style="font-weight:800;color:#7dd3fc;font-size:11px;">Replay Scrubber: ${escHtml(detail.session.title)} (${escHtml(detail.session.modelVersionUsed)})</div>
                  <div style="font-size:10.5px;color:#94a3b8;margin:4px 0;">
                    GDF Validation Summary: Aligned=${detail.session.historicalComparisonSummary.alignedCount} · Divergent=${detail.session.historicalComparisonSummary.divergentCount} · Unverifiable=${detail.session.historicalComparisonSummary.unverifiableCount} · Avg Dev=${fmtNum(detail.session.historicalComparisonSummary.avgPriceDeviationUsd)} USD
                  </div>
                  ${
                    replayFrame
                      ? `<input id="vofiReplaySlider" type="range" min="0" max="${Math.max(0, detail.session.frameIndex.length - 1)}" value="${state.historicalReplayIdx}" style="width:100%;" />
                         <div style="font-family:monospace;font-size:10.5px;color:#e2e8f0;margin-top:4px;">
                           Frame ${state.historicalReplayIdx + 1}/${detail.session.frameIndex.length} @ ${replayFrame.videoTimestampSec}s · Platform: <strong>${escHtml(replayFrame.recognizedPlatform)}</strong> · Events: ${replayFrame.eventsEmitted} · Evidence: <code>${escHtml(replayFrame.evidenceId)}</code>
                         </div>`
                      : ''
                  }
                </div>`
              : ''
          }
        </div>
      </div>
    `;
  }

  function renderEvidenceTab(snap) {
    if (snap.evidenceArchive.length === 0) {
      return '<div style="color:#94a3b8;">No visual evidence artifacts archived yet. Capture an authorized frame or analyze a historical recording to preserve cryptographic SHA-256 visual evidence.</div>';
    }
    return `
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px;max-height:430px;overflow:auto;">
        ${snap.evidenceArchive
          .slice(0, 36)
          .map(
            (ev) => `<div style="padding:8px;border:1px solid rgba(148,163,184,0.25);border-radius:7px;background:rgba(15,23,42,0.58);">
              ${
                ev.storedFilePath
                  ? `<img src="/api/vofi/evidence/${encodeURIComponent(ev.storedFilePath)}" alt="Evidence ${escHtml(ev.evidenceId)}" style="width:100%;height:110px;object-fit:cover;border-radius:5px;border:1px solid rgba(148,163,184,0.2);margin-bottom:6px;" />`
                  : '<div style="width:100%;height:70px;display:flex;align-items:center;justify-content:center;border-radius:5px;background:#080e1a;color:#64748b;font-size:10px;margin-bottom:6px;">Feature-Digest Evidence (No Bitmap Attached)</div>'
              }
              <div style="font-family:monospace;font-size:10px;color:#7dd3fc;font-weight:700;">${escHtml(ev.evidenceId)}</div>
              <div style="font-family:monospace;font-size:9.5px;color:#94a3b8;word-break:break-all;">SHA-256: ${escHtml(ev.sha256Digest.slice(0, 24))}…</div>
              <div style="font-size:10px;color:#cbd5e1;margin-top:2px;">${escHtml(ev.captureMethod)} · ${ev.width}×${ev.height} · ${(ev.byteLength / 1024).toFixed(1)} KB</div>
            </div>`,
          )
          .join('')}
      </div>
    `;
  }

  function renderDiagnosticsTab(snap) {
    const cap = snap.capabilities;
    const g = snap.architectureGuarantee;
    return `
      <div style="display:grid;gap:10px;">
        <div style="padding:10px;border:1px solid rgba(56,189,248,0.3);border-radius:8px;background:rgba(15,23,42,0.58);font-size:11px;">
          <div style="font-weight:800;color:#7dd3fc;margin-bottom:5px;">Capabilities, Permissions &amp; Technical Limitations Matrix</div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:6px;font-family:monospace;font-size:10.5px;">
            <div>Source Infrastructure: <strong style="color:#6ee7b7;">${escHtml(g.sourceInfrastructure)}</strong></div>
            <div>External Platform Network Connectors: <strong style="color:#6ee7b7;">${g.externalPlatformNetworkIntegrationsCount}</strong></div>
            <div>Third-Party Charting Vendors: <strong style="color:#6ee7b7;">${String(g.thirdPartyChartingVendorsIncluded)}</strong></div>
            <div>Embedded IFrame Pixel Access: <strong style="color:#fcd34d;">${String(g.embeddedIframeFrameAccessSupported)} (Blocked by Browser SOP)</strong></div>
            <div>YouTube Data API v3 Key: <strong style="color:${cap.youtubeDataApiConfigured ? '#6ee7b7' : '#fcd34d'};">${cap.youtubeDataApiConfigured ? 'CONFIGURED' : 'NOT SET (oEmbed/Atom fallback)'}</strong></div>
            <div>Gemini Vision Axis OCR: <strong style="color:${cap.geminiVisionOcrAvailable ? '#6ee7b7' : '#fcd34d'};">${cap.geminiVisionOcrAvailable ? 'AVAILABLE (Opt-in)' : 'UNAVAILABLE (Deterministic CV active)'}</strong></div>
          </div>
        </div>
        <div style="overflow:auto;">
          <table style="width:100%;border-collapse:collapse;font-size:10.5px;font-family:monospace;">
            <thead>
              <tr style="border-bottom:1px solid rgba(148,163,184,0.3);text-align:left;color:#94a3b8;">
                <th style="padding:6px;">Source</th>
                <th style="padding:6px;">Visibility State</th>
                <th style="padding:6px;">Run State</th>
                <th style="padding:6px;">Avg Latency</th>
                <th style="padding:6px;">Delay (s)</th>
                <th style="padding:6px;">Frames / Err</th>
                <th style="padding:6px;">Limitation / Last Error</th>
              </tr>
            </thead>
            <tbody>
              ${
                snap.sources.length === 0
                  ? '<tr><td colspan="7" style="padding:8px;color:#94a3b8;">No registered sources.</td></tr>'
                  : snap.sources
                      .map(
                        (s) => `<tr style="border-bottom:1px solid rgba(148,163,184,0.14);">
                          <td style="padding:6px;color:#f8fafc;">${escHtml(s.metadata.title.slice(0, 32))}</td>
                          <td style="padding:6px;">${escHtml(s.visibilityState)}</td>
                          <td style="padding:6px;color:${s.diagnostics.isolatedFailureActive ? '#ff9aa8' : '#7dd3fc'};">${escHtml(s.runState)}</td>
                          <td style="padding:6px;">${s.diagnostics.avgProcessingLatencyMs !== null ? s.diagnostics.avgProcessingLatencyMs + 'ms' : 'n/a'}</td>
                          <td style="padding:6px;">${s.diagnostics.estimatedVideoDelaySec !== null ? s.diagnostics.estimatedVideoDelaySec + 's' : 'n/a'}</td>
                          <td style="padding:6px;">${s.diagnostics.framesIngested} / ${s.diagnostics.framesFailed}</td>
                          <td style="padding:6px;color:#fcd34d;">${escHtml(s.diagnostics.lastError || s.acquisitionLimitationReason || 'OK')}</td>
                        </tr>`,
                      )
                      .join('')
              }
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderResearchTab(snap) {
    const r = snap.scientificResearch;
    return `
      <div style="display:grid;gap:10px;">
        <div style="padding:10px;border:1px solid rgba(16,185,129,0.4);border-radius:8px;background:rgba(16,185,129,0.08);">
          <div style="font-weight:800;color:#6ee7b7;font-size:12px;">
            Scientific Integration Mode: <code>${escHtml(r.mode)}</code> · Production GDF Math Mutated: <code>${String(r.productionMathMutated)}</code>
          </div>
          <div style="font-size:11px;color:#dbe7f6;margin-top:4px;">
            Total Archived Observations: <strong>${r.totalObservations}</strong> (Direct Visual: ${r.directObservationsCount} · Reconstructed Interpretations: ${r.reconstructedInterpretationsCount}) ·
            Validated vs Independent GDF Data: <strong>${r.validatedAgainstGdfCount}</strong> (Aligned: ${r.alignedWithGdfCount})
          </div>
        </div>

        <div style="padding:10px;border:1px solid rgba(245,215,110,0.35);border-radius:8px;background:rgba(15,23,42,0.58);">
          <div style="font-weight:800;color:#f5d76e;margin-bottom:4px;">Causal Out-Of-Sample Skill Evaluation: <code>${escHtml(r.oosSkillEvaluation.status)}</code></div>
          <div style="font-size:11px;color:#cbd5e1;">${escHtml(r.oosSkillEvaluation.noteEn)}</div>
          <div style="font-family:monospace;font-size:10.5px;color:#94a3b8;margin-top:4px;">
            Sample N: ${r.oosSkillEvaluation.sampleSizeN} / ${r.oosSkillEvaluation.minRequiredSampleN} ·
            Spearman Rank-IC: ${fmtNum(r.oosSkillEvaluation.rankIc, 4)} ·
            Absorption Hit-Rate: ${fmtNum(r.oosSkillEvaluation.absorptionHitRate, 3)}
          </div>
        </div>

        <div style="padding:10px;border:1px solid rgba(56,189,248,0.3);border-radius:8px;background:rgba(15,23,42,0.58);font-size:11px;display:grid;gap:6px;">
          <div style="font-weight:800;color:#7dd3fc;">Read-Only Cross-Subsystem Research Bridges</div>
          <div>• <strong>Order Flow Intelligence:</strong> ${escHtml(r.integrationHooks.orderFlowIntelligenceStatus)}</div>
          <div>• <strong>Liquidity Engine HVN/POC Overlap Count:</strong> <code>${r.integrationHooks.liquidityEngineOverlapCount}</code></div>
          <div>• <strong>Intelligence Awareness Core Findings Emitted:</strong> <code>${r.integrationHooks.awarenessCoreFindingsEmitted}</code></div>
          <div>• <strong>Mathematical Gamma (<code>GDF_MATHEMATICAL_GAMMA</code>):</strong> ${escHtml(r.integrationHooks.mathematicalGammaCrossRefNote)}</div>
          <div>• <strong>Options Gamma (<code>GDF_OPTIONS_GAMMA</code>):</strong> ${escHtml(r.integrationHooks.optionsGammaCrossRefNote)}</div>
          <div style="margin-top:4px;"><strong>Registered Scientific Discovery Hypotheses:</strong>
            <ul style="margin:4px 0 0 18px;padding:0;color:#cbd5e1;">
              ${r.integrationHooks.scientificDiscoveryHypothesesRegistered.map((h) => `<li>${escHtml(h)}</li>`).join('')}
            </ul>
          </div>
        </div>
      </div>
    `;
  }

  function render() {
    renderTabBar();
    const area = document.getElementById('vofiContentArea');
    if (!area) return;
    if (!state.snapshot) {
      area.innerHTML = '<div style="color:#94a3b8;">Loading YouTube Visual Market Intelligence Observatory...</div>';
      return;
    }

    const snap = state.snapshot;
    let html = '';
    if (state.activeTab === 'discovery') html = renderDiscoveryTab(snap);
    else if (state.activeTab === 'saved') html = renderSavedTab(snap);
    else if (state.activeTab === 'multistream') html = renderMultiStreamTab(snap);
    else if (state.activeTab === 'players') html = renderPlayersTab(snap);
    else if (state.activeTab === 'recognition') html = renderRecognitionTab(snap);
    else if (state.activeTab === 'events') html = renderEventsTab(snap);
    else if (state.activeTab === 'historical') html = renderHistoricalTab(snap);
    else if (state.activeTab === 'evidence') html = renderEvidenceTab(snap);
    else if (state.activeTab === 'diagnostics') html = renderDiagnosticsTab(snap);
    else if (state.activeTab === 'research') html = renderResearchTab(snap);

    area.innerHTML = html;

    // Post-render bindings
    if (state.activeTab === 'players') {
      const activePlayers = snap.sources.filter(
        (s) => s.youtubeVideoId && state.selectedPlayerSourceIds.has(s.sourceId),
      );
      YouTubePlayerManager.mountPlayers(activePlayers);
    }
    if (state.activeTab === 'recognition' && state.captureStream) {
      const vid = document.getElementById('vofiCapturePreviewVideo');
      if (vid && vid.srcObject !== state.captureStream) {
        vid.srcObject = state.captureStream;
        vid.play().catch(() => {});
      }
    }
  }

  // =========================================================================
  // Delegated UI Event Handlers
  // =========================================================================
  function bindEvents() {
    document.getElementById('btnVofiRefresh')?.addEventListener('click', () => refreshSnapshot(true));

    document.getElementById('vofiTabBar')?.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-vofi-tab]');
      if (!btn) return;
      state.activeTab = btn.getAttribute('data-vofi-tab') || 'discovery';
      if (!state.snapshot) refreshSnapshot(false);
      else render();
    });

    const content = document.getElementById('vofiContentArea');
    if (content) {
      content.addEventListener('click', async (e) => {
        const target = e.target;

        // Register Source
        if (target.id === 'btnVofiRegisterSource') {
          const input = document.getElementById('vofiInputUrl')?.value || '';
          const instrument = document.getElementById('vofiInputInstrument')?.value || '';
          const collection = document.getElementById('vofiInputCollection')?.value || 'Gold Order Flow';
          const profile = document.getElementById('vofiInputProfile')?.value || 'AUTO';
          const priority = Number(document.getElementById('vofiInputPriority')?.value || 3);
          try {
            const resp = await apiJson('/api/vofi/sources/register', {
              method: 'POST',
              body: JSON.stringify({
                input,
                declaredInstrument: instrument,
                collectionName: collection,
                preferredPlatformProfile: profile,
                priority,
              }),
            });
            state.snapshot = resp.snapshot;
            updateHeaderPills();
            setStatus(
              `Registered "${resp.source.metadata.title}" (${resp.source.visibilityState}). Review & manually approve in Tab 2.`,
              false,
            );
            state.activeTab = 'saved';
            render();
          } catch (err) {
            setStatus(err?.message || 'Source registration failed.', true);
          }
          return;
        }

        // Public YouTube Live Search
        if (target.id === 'btnVofiSearchLive') {
          const q = document.getElementById('vofiSearchQuery')?.value || '';
          const liveOnly = document.getElementById('vofiSearchLiveOnly')?.checked !== false;
          try {
            const resp = await apiJson(
              `/api/vofi/search?q=${encodeURIComponent(q)}&liveOnly=${liveOnly ? 'true' : 'false'}`,
            );
            state.searchResult = resp.search;
            render();
          } catch (err) {
            setStatus(err?.message || 'Search failed.', true);
          }
          return;
        }

        // Quick-register from search result
        const quickReg = target.closest('button[data-vofi-quick-register]');
        if (quickReg) {
          const vid = quickReg.getAttribute('data-vofi-quick-register');
          try {
            const resp = await apiJson('/api/vofi/sources/register', {
              method: 'POST',
              body: JSON.stringify({ input: vid, collectionName: 'Discovered Livestreams' }),
            });
            state.snapshot = resp.snapshot;
            setStatus(`Registered ${vid} in PENDING_REVIEW state for manual approval.`, false);
            state.activeTab = 'saved';
            render();
          } catch (err) {
            setStatus(err?.message || 'Registration failed.', true);
          }
          return;
        }

        // Approve / Reject / Delete
        const approveBtn = target.closest('button[data-vofi-approve]');
        if (approveBtn) {
          const id = approveBtn.getAttribute('data-vofi-approve');
          try {
            const resp = await apiJson(`/api/vofi/sources/${encodeURIComponent(id)}/approve`, {
              method: 'POST',
              body: JSON.stringify({ decision: 'APPROVED' }),
            });
            state.snapshot = resp.snapshot;
            state.captureSourceId = id;
            updateHeaderPills();
            setStatus(`Source manually APPROVED. Ready for embedded playback and authorized capture.`, false);
            render();
          } catch (err) {
            setStatus(err?.message || 'Approval failed.', true);
          }
          return;
        }

        const rejectBtn = target.closest('button[data-vofi-reject]');
        if (rejectBtn) {
          const id = rejectBtn.getAttribute('data-vofi-reject');
          try {
            const resp = await apiJson(`/api/vofi/sources/${encodeURIComponent(id)}/approve`, {
              method: 'POST',
              body: JSON.stringify({ decision: 'REJECTED' }),
            });
            state.snapshot = resp.snapshot;
            updateHeaderPills();
            setStatus('Source marked REJECTED.', false);
            render();
          } catch (err) {
            setStatus(err?.message || 'Rejection failed.', true);
          }
          return;
        }

        const delBtn = target.closest('button[data-vofi-delete]');
        if (delBtn) {
          const id = delBtn.getAttribute('data-vofi-delete');
          try {
            const resp = await apiJson(`/api/vofi/sources/${encodeURIComponent(id)}`, { method: 'DELETE' });
            state.snapshot = resp.snapshot;
            state.selectedPlayerSourceIds.delete(id);
            updateHeaderPills();
            setStatus('Source removed from observatory.', false);
            render();
          } catch (err) {
            setStatus(err?.message || 'Delete failed.', true);
          }
          return;
        }

        // Open in Player Workspace
        const openPlayer = target.closest('button[data-vofi-open-player]');
        if (openPlayer) {
          const id = openPlayer.getAttribute('data-vofi-open-player');
          state.selectedPlayerSourceIds.add(id);
          state.activeTab = 'players';
          render();
          return;
        }

        // Multi-stream control actions
        const ctrlBtn = target.closest('button[data-vofi-ctrl]');
        if (ctrlBtn) {
          const [id, action] = String(ctrlBtn.getAttribute('data-vofi-ctrl') || '').split(':');
          try {
            const resp = await apiJson(`/api/vofi/sources/${encodeURIComponent(id)}/control`, {
              method: 'POST',
              body: JSON.stringify({
                action,
                errorMessage:
                  action === 'ISOLATE_ERROR'
                    ? 'Simulated stream fault — verifying failure isolation across sibling streams.'
                    : undefined,
              }),
            });
            state.snapshot = resp.snapshot;
            updateHeaderPills();
            setStatus(`Applied ${action} to stream ${id}.`, false);
            render();
          } catch (err) {
            setStatus(err?.message || 'Stream control failed.', true);
          }
          return;
        }

        // Toggle player in workspace
        const togglePlayer = target.closest('button[data-vofi-toggle-player]');
        if (togglePlayer) {
          const id = togglePlayer.getAttribute('data-vofi-toggle-player');
          if (state.selectedPlayerSourceIds.has(id)) state.selectedPlayerSourceIds.delete(id);
          else state.selectedPlayerSourceIds.add(id);
          render();
          return;
        }

        // Player transport commands
        const pctl = target.closest('button[data-vofi-pctl]');
        if (pctl) {
          const [id, cmd] = String(pctl.getAttribute('data-vofi-pctl') || '').split(':');
          YouTubePlayerManager.controlPlayer(id, cmd);
          return;
        }

        // Jump to visual capture for source
        const selCap = target.closest('button[data-vofi-select-capture]');
        if (selCap) {
          state.captureSourceId = selCap.getAttribute('data-vofi-select-capture') || '';
          state.activeTab = 'recognition';
          render();
          return;
        }

        // Start / Stop Authorized Screen Capture
        if (target.id === 'btnVofiStartCapture') {
          state.captureSourceId = document.getElementById('vofiCaptureSourceSelect')?.value || state.captureSourceId;
          state.captureCalibTop = document.getElementById('vofiCalibTop')?.value || '';
          state.captureCalibBottom = document.getElementById('vofiCalibBot')?.value || '';
          state.captureDelaySec = Number(document.getElementById('vofiDelaySec')?.value || 5);
          state.captureEnableVisionOcr = Boolean(document.getElementById('vofiEnableVisionOcr')?.checked);
          await startAuthorizedScreenCapture();
          return;
        }
        if (target.id === 'btnVofiStopCapture') {
          stopAuthorizedScreenCapture();
          return;
        }

        // Event timeline epistemic filter
        const evFilter = target.closest('button[data-vofi-ev-filter]');
        if (evFilter) {
          state.eventFilterKind = evFilter.getAttribute('data-vofi-ev-filter') || 'ALL';
          render();
          return;
        }

        // Analyze local historical video
        if (target.id === 'btnVofiAnalyzeLocalVideo') {
          const fileInput = document.getElementById('vofiHistFile');
          const file = fileInput?.files?.[0];
          const instrument = document.getElementById('vofiHistInstrument')?.value || 'XAUUSD / GC';
          const maxFrames = Number(document.getElementById('vofiHistMaxFrames')?.value || 6);
          const topPrice = document.getElementById('vofiHistTop')?.value || '';
          const botPrice = document.getElementById('vofiHistBot')?.value || '';
          await analyzeLocalHistoricalVideo(file, instrument, 'AUTO', topPrice, botPrice, maxFrames);
          return;
        }

        // Open Historical Session Replay
        const openHist = target.closest('button[data-vofi-open-hist]');
        if (openHist) {
          await loadHistoricalSessionDetail(openHist.getAttribute('data-vofi-open-hist'));
          return;
        }

        // Reprocess Historical Session with Improved Model
        const reproc = target.closest('button[data-vofi-reprocess-hist]');
        if (reproc) {
          const sid = reproc.getAttribute('data-vofi-reprocess-hist');
          try {
            const resp = await apiJson(`/api/vofi/historical/sessions/${encodeURIComponent(sid)}/reprocess`, {
              method: 'POST',
              body: JSON.stringify({ targetModelVersion: 'VOFI-CV-1.1.0-ENHANCED' }),
            });
            setStatus(
              `Reprocessed session ${sid}: ${resp.result.previousModelVersion} → ${resp.result.newModelVersion} (${resp.result.reprocessedObservations.length} observations re-evaluated).`,
              false,
            );
            await loadHistoricalSessionDetail(sid);
            await refreshSnapshot(false);
          } catch (err) {
            setStatus(`Reprocessing failed: ${err?.message || err}`, true);
          }
          return;
        }
      });

      content.addEventListener('input', (e) => {
        if (e.target && e.target.id === 'vofiReplaySlider') {
          state.historicalReplayIdx = Number(e.target.value || 0);
          render();
        }
      });
    }

    // Lazily load when the user expands Panel 14
    const panelHeader = document.querySelector('[data-panel="panelVofiYouTubeObservatory"]');
    if (panelHeader) {
      panelHeader.addEventListener('click', () => {
        if (!state.snapshot) refreshSnapshot(false);
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindEvents);
  } else {
    bindEvents();
  }
})();
