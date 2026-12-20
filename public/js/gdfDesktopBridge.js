/**
 * @file public/js/gdfDesktopBridge.js
 * @description Shared GDF Desktop & YouTube Embed runtime helpers:
 *   1. Single deduplicated YouTube IFrame API loader (prevents double-script injection).
 *   2. YouTube Embed Mode manager (Standard youtube.com vs Privacy-Enhanced youtube-nocookie.com)
 *      with strict 11-char ID validation, origin/widget_referrer params, and safe external browser fallback.
 *   3. Remote-aware WebSocket URL resolver (supports both web same-origin and Electron loopback -> HTTPS wss://).
 *   4. Native Electron Desktop Screen/Window Capture Picker modal backed by window.gdfDesktop.
 *   5. Compact Electron Desktop toolbar & Backend Settings modal (rendered ONLY inside Electron).
 */
(function initGdfDesktopBridge() {
  'use strict';

  const YT_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
  const EMBED_MODE_KEY = 'gdf_vofi_yt_embed_mode';

  function escHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isElectronDesktop() {
    return Boolean(typeof window !== 'undefined' && window.gdfDesktop && window.gdfDesktop.isElectronDesktop);
  }

  // =========================================================================
  // 1. Single Shared YouTube IFrame API Loader (Deduplicated across Dock & Panel 14)
  // =========================================================================
  let sharedYtApiPromise = null;
  function ensureYouTubeIframeApiShared() {
    if (window.YT && typeof window.YT.Player === 'function') {
      return Promise.resolve(window.YT);
    }
    if (sharedYtApiPromise) {
      return sharedYtApiPromise;
    }
    sharedYtApiPromise = new Promise((resolve) => {
      const prevReady = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (typeof prevReady === 'function') {
          try { prevReady(); } catch (_) {}
        }
        resolve(window.YT || null);
      };
      if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
        const tag = document.createElement('script');
        tag.src = 'https://www.youtube.com/iframe_api';
        tag.async = true;
        tag.onerror = () => resolve(null);
        document.head.appendChild(tag);
      }
      setTimeout(() => resolve(window.YT && typeof window.YT.Player === 'function' ? window.YT : null), 6000);
    });
    return sharedYtApiPromise;
  }

  // =========================================================================
  // 2. YouTube Embed Mode (Standard youtube.com vs Privacy-Enhanced nocookie)
  // =========================================================================
  function getYoutubeEmbedMode() {
    try {
      const saved = window.localStorage ? window.localStorage.getItem(EMBED_MODE_KEY) : null;
      if (saved === 'standard' || saved === 'nocookie') {
        return saved;
      }
    } catch (_) {}
    if (window.GDF_YOUTUBE_EMBED_MODE === 'nocookie') {
      return 'nocookie';
    }
    return 'standard';
  }

  function setYoutubeEmbedMode(mode) {
    const normalized = mode === 'nocookie' ? 'nocookie' : 'standard';
    try {
      if (window.localStorage) {
        window.localStorage.setItem(EMBED_MODE_KEY, normalized);
      }
    } catch (_) {}
    if (isElectronDesktop() && typeof window.gdfDesktop.setYoutubeEmbedMode === 'function') {
      window.gdfDesktop.setYoutubeEmbedMode(normalized).catch(() => {});
    }
    window.dispatchEvent(new CustomEvent('gdf:youtube-embed-mode-changed', { detail: { mode: normalized } }));
    return normalized;
  }

  function getYoutubeEmbedHost(modeOverride) {
    const mode = modeOverride || getYoutubeEmbedMode();
    return mode === 'nocookie' ? 'https://www.youtube-nocookie.com' : 'https://www.youtube.com';
  }

  function buildYoutubeEmbedUrl(videoId, modeOverride) {
    if (!YT_ID_RE.test(String(videoId || ''))) return null;
    const host = getYoutubeEmbedHost(modeOverride);
    const params = new URLSearchParams({
      enablejsapi: '1',
      rel: '0',
      modestbranding: '1',
      playsinline: '1',
    });
    try {
      if (window.location.origin && /^https?:\/\//i.test(window.location.origin)) {
        params.set('origin', window.location.origin);
        params.set('widget_referrer', window.location.href);
      }
    } catch (_) {}
    return `${host}/embed/${videoId}?${params.toString()}`;
  }

  function buildYoutubeWatchUrl(videoId) {
    if (!YT_ID_RE.test(String(videoId || ''))) return null;
    return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  }

  function describeYouTubeErrorCode(code) {
    const numeric = Number(code);
    switch (numeric) {
      case 2:
        return 'Error 2 — Invalid YouTube video ID parameter.';
      case 5:
        return 'Error 5 — HTML5 player playback error inside embedded frame.';
      case 100:
        return 'Error 100 — Video not found, removed, or marked private.';
      case 101:
      case 150:
        return `Error ${numeric} — Channel owner disabled embedded playback for this livestream. Open it in your external browser and capture that window in Panel 14.`;
      default:
        return `Error ${Number.isFinite(numeric) ? numeric : 'unknown'} — Embedded YouTube playback error.`;
    }
  }

  async function openExternalYouTube(videoIdOrUrl) {
    let targetUrl = null;
    if (YT_ID_RE.test(String(videoIdOrUrl || '').trim())) {
      targetUrl = buildYoutubeWatchUrl(String(videoIdOrUrl).trim());
    } else if (typeof videoIdOrUrl === 'string') {
      try {
        const parsed = new URL(videoIdOrUrl.trim());
        const host = parsed.hostname.toLowerCase();
        if (
          parsed.protocol === 'https:' &&
          (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com' || host === 'youtu.be')
        ) {
          targetUrl = parsed.toString();
        }
      } catch (_) {}
    }
    if (!targetUrl) return false;

    if (isElectronDesktop() && typeof window.gdfDesktop.openExternalYouTube === 'function') {
      const res = await window.gdfDesktop.openExternalYouTube(targetUrl);
      return Boolean(res && res.ok);
    }

    const a = document.createElement('a');
    a.href = targetUrl;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return true;
  }

  // =========================================================================
  // 3. Remote-Aware WebSocket URL Builder (Web Same-Origin + Electron Remote HTTPS)
  // =========================================================================
  function buildVofiWebSocketUrl(wsPath, ticket) {
    const cleanPath = String(wsPath || '/ws/vofi-live').startsWith('/')
      ? String(wsPath || '/ws/vofi-live')
      : `/${String(wsPath || 'ws/vofi-live')}`;

    let baseHttpUrl = '';
    if (typeof window.GDF_API_BASE_URL === 'string' && /^https?:\/\//i.test(window.GDF_API_BASE_URL)) {
      baseHttpUrl = window.GDF_API_BASE_URL.replace(/\/+$/, '');
    } else if (typeof window.buildApiUrl === 'function') {
      try {
        const built = window.buildApiUrl(cleanPath);
        if (/^https?:\/\//i.test(built)) {
          const parsed = new URL(built);
          const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
          return `${wsProto}//${parsed.host}${parsed.pathname}?ticket=${encodeURIComponent(ticket)}`;
        }
      } catch (_) {}
    }

    if (baseHttpUrl) {
      try {
        const parsed = new URL(baseHttpUrl);
        const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
        const basePath = parsed.pathname.replace(/\/+$/, '');
        return `${wsProto}//${parsed.host}${basePath}${cleanPath}?ticket=${encodeURIComponent(ticket)}`;
      } catch (_) {}
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}${cleanPath}?ticket=${encodeURIComponent(ticket)}`;
  }

  // =========================================================================
  // 4. Native Electron Desktop Screen/Window Capture Picker Modal
  // =========================================================================
  function openElectronCaptureSourcePickerModal() {
    return new Promise((resolve, reject) => {
      const existing = document.getElementById('gdfElectronCapturePickerBackdrop');
      if (existing) existing.remove();

      const backdrop = document.createElement('div');
      backdrop.id = 'gdfElectronCapturePickerBackdrop';
      backdrop.setAttribute('role', 'dialog');
      backdrop.setAttribute('aria-modal', 'true');
      backdrop.setAttribute('aria-label', 'Select Screen or Window for GDF Panel 14 Capture');
      backdrop.style.cssText =
        'position:fixed;inset:0;z-index:99999;background:rgba(2,6,23,0.82);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:18px;';

      backdrop.innerHTML = `
        <div style="width:min(920px,96vw);max-height:86vh;display:flex;flex-direction:column;background:#0b1220;border:1px solid rgba(56,189,248,0.45);border-radius:12px;box-shadow:0 24px 64px rgba(0,0,0,0.65);overflow:hidden;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
          <div style="padding:14px 18px;border-bottom:1px solid rgba(51,65,85,0.8);display:flex;justify-content:space-between;align-items:center;gap:10px;background:#070c17;">
            <div>
              <div style="font-size:14px;font-weight:800;color:#7dd3fc;">GDF Desktop · Select Screen or Application Window to Capture</div>
              <div style="font-size:11px;color:#94a3b8;margin-top:2px;">Explicit user authorization required. Choose any monitor, GDF window, or external browser window showing YouTube / Bookmap.</div>
            </div>
            <div style="display:flex;gap:8px;align-items:center;">
              <button type="button" id="gdfPickerBtnRefresh" style="padding:6px 10px;border-radius:6px;border:1px solid rgba(56,189,248,0.45);background:rgba(56,189,248,0.14);color:#e0f2fe;font-size:11px;font-weight:700;cursor:pointer;">↻ Refresh</button>
              <button type="button" id="gdfPickerBtnCancel" style="padding:6px 10px;border-radius:6px;border:1px solid rgba(148,163,184,0.45);background:rgba(15,23,42,0.8);color:#cbd5e1;font-size:11px;font-weight:700;cursor:pointer;">✕ Cancel</button>
            </div>
          </div>
          <div id="gdfPickerBody" style="padding:16px;overflow-y:auto;flex:1;">
            <div style="padding:24px;text-align:center;color:#94a3b8;font-size:12px;">Enumerating available desktop screens and application windows...</div>
          </div>
        </div>
      `;

      document.body.appendChild(backdrop);

      const closeWithCancel = () => {
        backdrop.remove();
        window.gdfDesktop.clearCaptureSourceSelection().catch(() => {});
        const abortErr = new Error('Desktop screen capture selection cancelled by user.');
        abortErr.name = 'AbortError';
        reject(abortErr);
      };

      const renderSources = async () => {
        const body = backdrop.querySelector('#gdfPickerBody');
        if (!body) return;
        body.innerHTML =
          '<div style="padding:20px;text-align:center;color:#94a3b8;font-size:12px;">Loading live desktop thumbnails...</div>';
        try {
          const sources = await window.gdfDesktop.listCaptureSources();
          if (!Array.isArray(sources) || sources.length === 0) {
            body.innerHTML =
              '<div style="padding:20px;text-align:center;color:#fda4af;font-size:12px;">No capturable screens or windows were returned by the operating system.</div>';
            return;
          }
          const screens = sources.filter((s) => s.kind === 'screen');
          const windows = sources.filter((s) => s.kind !== 'screen');

          const renderGrid = (title, items) => {
            if (!items.length) return '';
            return `
              <div style="margin-bottom:16px;">
                <div style="font-size:11px;font-weight:800;letter-spacing:0.5px;text-transform:uppercase;color:#f5d76e;margin-bottom:8px;">${escHtml(title)} (${items.length})</div>
                <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:10px;">
                  ${items
                    .map(
                      (src) => `
                    <button type="button" data-gdf-capture-source-id="${escHtml(src.id)}" data-gdf-capture-source-name="${escHtml(src.name)}" data-gdf-capture-source-kind="${escHtml(src.kind)}" style="text-align:left;padding:8px;border-radius:8px;border:1px solid rgba(51,65,85,0.9);background:#0f172a;color:#f1f5f9;cursor:pointer;display:flex;flex-direction:column;gap:6px;">
                      <div style="width:100%;aspect-ratio:16/9;background:#020617;border-radius:5px;overflow:hidden;border:1px solid rgba(30,41,59,0.9);display:flex;align-items:center;justify-content:center;">
                        <img src="${escHtml(src.thumbnailDataUrl)}" alt="${escHtml(src.name)}" style="width:100%;height:100%;object-fit:contain;display:block;" />
                      </div>
                      <div style="display:flex;align-items:center;gap:6px;min-height:20px;">
                        ${src.appIconDataUrl ? `<img src="${escHtml(src.appIconDataUrl)}" alt="" style="width:16px;height:16px;flex-shrink:0;" />` : ''}
                        <span style="font-size:11px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escHtml(src.name)}</span>
                      </div>
                    </button>
                  `,
                    )
                    .join('')}
                </div>
              </div>
            `;
          };

          body.innerHTML =
            renderGrid('Entire Screens / Monitors', screens) +
            renderGrid('Application & Browser Windows (including YouTube / Bookmap)', windows);

          body.querySelectorAll('[data-gdf-capture-source-id]').forEach((btn) => {
            btn.addEventListener('mouseenter', () => {
              btn.style.borderColor = '#38bdf8';
              btn.style.background = '#13213a';
            });
            btn.addEventListener('mouseleave', () => {
              btn.style.borderColor = 'rgba(51,65,85,0.9)';
              btn.style.background = '#0f172a';
            });
            btn.addEventListener('click', () => {
              const id = btn.getAttribute('data-gdf-capture-source-id');
              const name = btn.getAttribute('data-gdf-capture-source-name') || 'Desktop Source';
              const kind = btn.getAttribute('data-gdf-capture-source-kind') || 'window';
              backdrop.remove();
              resolve({ id, name, kind });
            });
          });
        } catch (err) {
          body.innerHTML = `<div style="padding:20px;text-align:center;color:#fda4af;font-size:12px;">Failed to list desktop capture sources: ${escHtml(err?.message || String(err))}</div>`;
        }
      };

      backdrop.querySelector('#gdfPickerBtnCancel')?.addEventListener('click', closeWithCancel);
      backdrop.querySelector('#gdfPickerBtnRefresh')?.addEventListener('click', renderSources);
      backdrop.addEventListener('click', (ev) => {
        if (ev.target === backdrop) closeWithCancel();
      });

      renderSources();
    });
  }

  async function acquireDisplayMediaUnified(browserConstraints) {
    if (isElectronDesktop()) {
      const picked = await openElectronCaptureSourcePickerModal();
      const selRes = await window.gdfDesktop.selectCaptureSource(picked.id);
      if (!selRes || !selRes.ok) {
        const err = new Error(selRes?.error || 'Could not authorize selected desktop source.');
        err.name = 'NotAllowedError';
        err.desktopDiagnostic = {
          code: 'SELECT_SOURCE_REJECTED',
          message: selRes?.error || 'Could not authorize selected desktop source.',
        };
        throw err;
      }
      try {
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: false,
        });
        stream.__gdfDesktopPickedSource = picked;
        return stream;
      } catch (nativeErr) {
        let diag = null;
        if (typeof window.gdfDesktop.getLastCaptureDiagnostic === 'function') {
          try {
            diag = await window.gdfDesktop.getLastCaptureDiagnostic();
          } catch {
            diag = null;
          }
        }
        if (diag && diag.message && !diag.authorized) {
          const enriched = new Error(`${diag.message} [code=${diag.code}]`);
          enriched.name = nativeErr?.name || 'NotAllowedError';
          enriched.desktopDiagnostic = diag;
          throw enriched;
        }
        throw nativeErr;
      }
    }
    return navigator.mediaDevices.getDisplayMedia(browserConstraints);
  }

  // =========================================================================
  // 5. Compact Electron Desktop Toolbar, Persistent YouTube Auth & Settings Modal
  // =========================================================================
  async function refreshYouTubeAuthBadge() {
    if (!isElectronDesktop() || typeof window.gdfDesktop.getYouTubeAuthStatus !== 'function') {
      return null;
    }
    try {
      const status = await window.gdfDesktop.getYouTubeAuthStatus();
      updateYouTubeAuthBadgeUi(status);
      return status;
    } catch {
      return null;
    }
  }

  function updateYouTubeAuthBadgeUi(status) {
    const badge = document.getElementById('gdfDesktopBarYtAuthBadge');
    const signInBtn = document.getElementById('gdfDesktopBarBtnYtSignIn');
    const signOutBtn = document.getElementById('gdfDesktopBarBtnYtSignOut');
    if (!badge) return;

    if (status?.authWindowOpen) {
      badge.textContent = 'YouTube Profile: SIGNING IN...';
      badge.style.color = '#7dd3fc';
      badge.style.borderColor = 'rgba(56,189,248,0.5)';
      badge.style.background = 'rgba(56,189,248,0.12)';
    } else if (status?.signedIn) {
      badge.textContent = 'YouTube Profile: SIGNED IN';
      badge.style.color = '#6ee7b7';
      badge.style.borderColor = 'rgba(16,185,129,0.5)';
      badge.style.background = 'rgba(16,185,129,0.14)';
    } else {
      badge.textContent = 'YouTube Profile: NOT SIGNED IN';
      badge.style.color = '#fde68a';
      badge.style.borderColor = 'rgba(245,158,11,0.5)';
      badge.style.background = 'rgba(245,158,11,0.12)';
    }

    if (signInBtn) {
      signInBtn.textContent = status?.signedIn ? 'YouTube Account' : 'Sign in to YouTube (In-App)';
    }
    if (signOutBtn) {
      signOutBtn.style.display = status?.signedIn ? 'inline-block' : 'none';
    }
  }

  function openElectronSettingsModal() {
    if (!isElectronDesktop()) return;
    const existing = document.getElementById('gdfDesktopSettingsBackdrop');
    if (existing) existing.remove();

    const backdrop = document.createElement('div');
    backdrop.id = 'gdfDesktopSettingsBackdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.style.cssText =
      'position:fixed;inset:0;z-index:99998;background:rgba(2,6,23,0.82);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:16px;';

    const currentApiBase = window.GDF_API_BASE_URL || window.gdfDesktop.initialApiBaseUrl || '';
    const currentEmbedMode = getYoutubeEmbedMode();

    backdrop.innerHTML = `
      <div style="width:min(560px,95vw);background:#0b1220;border:1px solid rgba(56,189,248,0.45);border-radius:12px;box-shadow:0 24px 64px rgba(0,0,0,0.65);overflow:hidden;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
        <div style="padding:14px 18px;border-bottom:1px solid rgba(51,65,85,0.8);display:flex;justify-content:space-between;align-items:center;background:#070c17;">
          <div style="font-size:14px;font-weight:800;color:#f5d76e;">GDF Desktop Settings · v${escHtml(window.gdfDesktop.appVersion || '1.0.0')}</div>
          <button type="button" id="gdfSettingsCloseBtn" style="padding:4px 9px;border-radius:5px;border:1px solid #334155;background:#0f172a;color:#cbd5e1;font-size:11px;cursor:pointer;">✕ Close</button>
        </div>
        <div style="padding:16px;display:flex;flex-direction:column;gap:12px;font-size:12px;">
          <div>
            <label for="gdfSettingsApiUrlInput" style="display:block;font-weight:700;color:#7dd3fc;margin-bottom:4px;">GDF Cloud Backend HTTPS Endpoint</label>
            <input id="gdfSettingsApiUrlInput" type="url" value="${escHtml(currentApiBase)}" placeholder="https://gold-quant-api.onrender.com" style="width:100%;padding:8px 10px;border-radius:6px;border:1px solid #334155;background:#070f1d;color:#f8fafc;font-family:monospace;font-size:11.5px;" />
            <div style="font-size:10.5px;color:#94a3b8;margin-top:4px;">All market feeds, operator authentication, VOFI registrations, and Gemini Live WebSockets route through this HTTPS backend. Zero API keys are stored in the desktop executable.</div>
          </div>

          <div>
            <label for="gdfSettingsYtModeSelect" style="display:block;font-weight:700;color:#7dd3fc;margin-bottom:4px;">Default YouTube Embed Mode</label>
            <select id="gdfSettingsYtModeSelect" style="width:100%;padding:8px 10px;border-radius:6px;border:1px solid #334155;background:#070f1d;color:#f8fafc;font-size:11.5px;">
              <option value="standard" ${currentEmbedMode === 'standard' ? 'selected' : ''}>Standard YouTube Embed (https://www.youtube.com/embed) — Recommended</option>
              <option value="nocookie" ${currentEmbedMode === 'nocookie' ? 'selected' : ''}>Privacy-Enhanced Embed (https://www.youtube-nocookie.com/embed)</option>
            </select>
          </div>

          <div id="gdfSettingsStatusBox" style="display:none;padding:8px 10px;border-radius:6px;font-family:monospace;font-size:11px;line-height:1.4;"></div>

          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding-top:6px;border-top:1px solid rgba(51,65,85,0.6);">
            <button type="button" id="gdfSettingsTestBtn" style="padding:7px 12px;border-radius:6px;border:1px solid rgba(56,189,248,0.55);background:rgba(56,189,248,0.16);color:#e0f2fe;font-weight:700;font-size:11px;cursor:pointer;">Test Backend Connection</button>
            <div style="display:flex;gap:8px;">
              <button type="button" id="gdfSettingsSaveBtn" style="padding:7px 14px;border-radius:6px;border:1px solid rgba(16,185,129,0.7);background:linear-gradient(135deg,#059669,#0284c7);color:#ffffff;font-weight:800;font-size:11px;cursor:pointer;">Save &amp; Reload GDF</button>
            </div>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);

    const statusEl = backdrop.querySelector('#gdfSettingsStatusBox');
    const urlInput = backdrop.querySelector('#gdfSettingsApiUrlInput');
    const ytModeSel = backdrop.querySelector('#gdfSettingsYtModeSelect');

    const showStatus = (msg, isError) => {
      if (!statusEl) return;
      statusEl.style.display = 'block';
      statusEl.style.background = isError ? 'rgba(244,63,94,0.14)' : 'rgba(16,185,129,0.14)';
      statusEl.style.border = isError ? '1px solid rgba(244,63,94,0.5)' : '1px solid rgba(16,185,129,0.5)';
      statusEl.style.color = isError ? '#fda4af' : '#6ee7b7';
      statusEl.textContent = msg;
    };

    backdrop.querySelector('#gdfSettingsCloseBtn')?.addEventListener('click', () => backdrop.remove());
    backdrop.addEventListener('click', (ev) => {
      if (ev.target === backdrop) backdrop.remove();
    });

    backdrop.querySelector('#gdfSettingsTestBtn')?.addEventListener('click', async () => {
      showStatus('Testing HTTPS connectivity to GDF backend...', false);
      try {
        const res = await window.gdfDesktop.testBackendConnectivity(urlInput?.value || '');
        if (res && res.ok) {
          showStatus(
            `Connected cleanly (HTTP ${res.status}) · Endpoint: ${res.endpoint} · Gemini Live Server Ready: ${res.geminiLiveConfigured ? 'YES' : 'NO'}`,
            false,
          );
        } else {
          showStatus(`Connection check failed: ${res?.error || 'Unknown error'}`, true);
        }
      } catch (err) {
        showStatus(`Connection check failed: ${err?.message || String(err)}`, true);
      }
    });

    backdrop.querySelector('#gdfSettingsSaveBtn')?.addEventListener('click', async () => {
      const nextUrl = String(urlInput?.value || '').trim();
      const nextMode = ytModeSel?.value === 'nocookie' ? 'nocookie' : 'standard';
      const saveRes = await window.gdfDesktop.setApiBaseUrl(nextUrl);
      if (!saveRes || !saveRes.ok) {
        showStatus(`Invalid Backend URL: ${saveRes?.error || 'Please check the HTTPS URL.'}`, true);
        return;
      }
      setYoutubeEmbedMode(nextMode);
      showStatus('Settings saved cleanly. Reloading GDF desktop workspace...', false);
      setTimeout(() => {
        window.gdfDesktop.reloadApp().catch(() => window.location.reload());
      }, 350);
    });
  }

  function mountElectronDesktopBar() {
    if (!isElectronDesktop()) return;
    if (document.getElementById('gdfElectronDesktopBar')) return;

    const bar = document.createElement('div');
    bar.id = 'gdfElectronDesktopBar';
    bar.style.cssText =
      'display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;padding:5px 14px;background:linear-gradient(90deg,#071020,#0b1930);border-bottom:1px solid rgba(56,189,248,0.28);font-family:monospace;font-size:10.5px;color:#cbd5e1;';

    const apiUrl = window.GDF_API_BASE_URL || window.gdfDesktop.initialApiBaseUrl || '';
    bar.innerHTML = `
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <span style="color:#f5d76e;font-weight:800;">GDF DESKTOP v${escHtml(window.gdfDesktop.appVersion || '1.0.0')}</span>
        <span style="color:#64748b;">|</span>
        <span>Backend: <code style="color:#7dd3fc;">${escHtml(apiUrl)}</code></span>
        <span style="color:#64748b;">|</span>
        <span id="gdfDesktopBarYtAuthBadge" style="padding:2px 7px;border-radius:4px;border:1px solid rgba(148,163,184,0.45);background:rgba(15,23,42,0.7);color:#cbd5e1;font-weight:700;">YouTube Profile: CHECKING...</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <button type="button" id="gdfDesktopBarBtnYtSignIn" style="padding:3px 9px;border-radius:4px;border:1px solid rgba(16,185,129,0.55);background:rgba(16,185,129,0.16);color:#6ee7b7;font-size:10px;font-weight:700;cursor:pointer;">Sign in to YouTube (In-App)</button>
        <button type="button" id="gdfDesktopBarBtnYtSignOut" style="display:none;padding:3px 8px;border-radius:4px;border:1px solid rgba(244,63,94,0.45);background:rgba(244,63,94,0.12);color:#fda4af;font-size:10px;font-weight:700;cursor:pointer;">Sign Out YT</button>
        <button type="button" id="gdfDesktopBarBtnDiag" style="padding:3px 8px;border-radius:4px;border:1px solid rgba(245,215,110,0.45);background:rgba(245,215,110,0.12);color:#fde68a;font-size:10px;font-weight:700;cursor:pointer;">YouTube Embed Diagnostic</button>
        <button type="button" id="gdfDesktopBarBtnSettings" style="padding:3px 9px;border-radius:4px;border:1px solid rgba(56,189,248,0.5);background:rgba(56,189,248,0.15);color:#e0f2fe;font-size:10px;font-weight:700;cursor:pointer;">⚙ Backend Settings</button>
      </div>
    `;

    document.body.insertBefore(bar, document.body.firstChild);

    document.getElementById('gdfDesktopBarBtnYtSignIn')?.addEventListener('click', () => {
      if (typeof window.gdfDesktop.openYouTubeSignIn === 'function') {
        window.gdfDesktop.openYouTubeSignIn().catch(() => {});
      }
    });

    document.getElementById('gdfDesktopBarBtnYtSignOut')?.addEventListener('click', () => {
      if (typeof window.gdfDesktop.signOutYouTube === 'function') {
        window.gdfDesktop.signOutYouTube().catch(() => {});
      }
    });

    document.getElementById('gdfDesktopBarBtnSettings')?.addEventListener('click', openElectronSettingsModal);
    document.getElementById('gdfDesktopBarBtnDiag')?.addEventListener('click', () => {
      const a = document.createElement('a');
      a.href = '/vofi-youtube-embed-diagnostic.html';
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
    });

    if (typeof window.gdfDesktop.onOpenSettingsModal === 'function') {
      window.gdfDesktop.onOpenSettingsModal(() => openElectronSettingsModal());
    }

    if (typeof window.gdfDesktop.onYouTubeAuthChanged === 'function') {
      window.gdfDesktop.onYouTubeAuthChanged((payload) => {
        updateYouTubeAuthBadgeUi(payload);
        window.dispatchEvent(new CustomEvent('gdf:youtube-auth-changed', { detail: payload }));
      });
    }

    if (typeof window.gdfDesktop.onNavigationNotice === 'function') {
      window.gdfDesktop.onNavigationNotice((payload) => {
        window.dispatchEvent(new CustomEvent('gdf:desktop-navigation-notice', { detail: payload }));
      });
    }

    void refreshYouTubeAuthBadge();
  }

  // Expose unified helpers globally
  window.__gdfEnsureYouTubeIframeApi = ensureYouTubeIframeApiShared;
  window.gdfYouTubeEmbedHelper = {
    getMode: getYoutubeEmbedMode,
    setMode: setYoutubeEmbedMode,
    getHost: getYoutubeEmbedHost,
    buildEmbedUrl: buildYoutubeEmbedUrl,
    buildWatchUrl: buildYoutubeWatchUrl,
    describeErrorCode: describeYouTubeErrorCode,
    openExternalYouTube,
  };
  window.gdfYouTubeDesktopAuth = {
    isSupported: () =>
      isElectronDesktop() && typeof window.gdfDesktop.openYouTubeSignIn === 'function',
    getStatus: () => refreshYouTubeAuthBadge(),
    openSignIn: (url) =>
      isElectronDesktop() && typeof window.gdfDesktop.openYouTubeSignIn === 'function'
        ? window.gdfDesktop.openYouTubeSignIn(url)
        : Promise.resolve({ ok: false, error: 'In-app YouTube sign-in is only used inside GDF Desktop.' }),
    signOut: () =>
      isElectronDesktop() && typeof window.gdfDesktop.signOutYouTube === 'function'
        ? window.gdfDesktop.signOutYouTube()
        : Promise.resolve({ ok: false, removedCookies: 0 }),
  };
  window.gdfBuildVofiWsUrl = buildVofiWebSocketUrl;
  window.gdfAcquireDisplayMedia = acquireDisplayMediaUnified;
  window.gdfOpenDesktopSettingsModal = openElectronSettingsModal;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountElectronDesktopBar);
  } else {
    mountElectronDesktopBar();
  }
})();
