/**
 * @file public/js/gdfDesktopBridge.js
 * @description Shared GDF Desktop & External Visual Capture runtime helpers:
 *   1. Remote-aware WebSocket URL resolver (supports both web same-origin and Electron loopback -> HTTPS wss://).
 *   2. Native Electron Desktop Screen/Window Capture Picker modal backed by window.gdfDesktop
 *      (captures entire monitors or any external application window such as Bookmap, Sierra Chart, ATAS, TradingView).
 *   3. Compact Electron Desktop toolbar & Backend Settings modal (rendered ONLY inside Electron).
 *
 * YouTube embed, auth, and diagnostic helpers have been permanently removed.
 */
(function initGdfDesktopBridge() {
  'use strict';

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
  // 1. Remote-Aware WebSocket URL Builder (Web Same-Origin + Electron Remote HTTPS)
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
  // 2. Native Electron Desktop Screen/Window Capture Picker Modal
  // =========================================================================
  function openElectronCaptureSourcePickerModal() {
    return new Promise((resolve, reject) => {
      const existing = document.getElementById('gdfElectronCapturePickerBackdrop');
      if (existing) existing.remove();

      const backdrop = document.createElement('div');
      backdrop.id = 'gdfElectronCapturePickerBackdrop';
      backdrop.setAttribute('role', 'dialog');
      backdrop.setAttribute('aria-modal', 'true');
      backdrop.setAttribute('aria-label', 'Select External Screen or Application Window to Capture');
      backdrop.style.cssText =
        'position:fixed;inset:0;z-index:100020;background:rgba(2,6,23,0.84);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:18px;';

      backdrop.innerHTML = `
        <div style="width:min(940px,96vw);max-height:86vh;display:flex;flex-direction:column;background:#0b1220;border:1px solid rgba(56,189,248,0.45);border-radius:12px;box-shadow:0 24px 64px rgba(0,0,0,0.68);overflow:hidden;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
          <div style="padding:14px 18px;border-bottom:1px solid rgba(51,65,85,0.8);display:flex;justify-content:space-between;align-items:center;gap:10px;background:#070c17;">
            <div>
              <div style="font-size:14px;font-weight:800;color:#7dd3fc;">GDF Desktop · Select External Screen or Application Window</div>
              <div style="font-size:11px;color:#94a3b8;margin-top:2px;">Explicit user authorization required. Choose any monitor or external trading window (Bookmap, Sierra Chart, ATAS, TradingView, browser, etc.).</div>
            </div>
            <div style="display:flex;gap:8px;align-items:center;">
              <button type="button" id="gdfPickerBtnRefresh" style="padding:6px 10px;border-radius:6px;border:1px solid rgba(56,189,248,0.45);background:rgba(56,189,248,0.14);color:#e0f2fe;font-size:11px;font-weight:700;cursor:pointer;">↻ Refresh</button>
              <button type="button" id="gdfPickerBtnCancel" style="padding:6px 10px;border-radius:6px;border:1px solid rgba(148,163,184,0.45);background:rgba(15,23,42,0.8);color:#cbd5e1;font-size:11px;font-weight:700;cursor:pointer;">✕ Cancel</button>
            </div>
          </div>
          <div id="gdfPickerBody" style="padding:16px;overflow-y:auto;flex:1;">
            <div style="padding:24px;text-align:center;color:#94a3b8;font-size:12px;">Enumerating available desktop monitors and application windows...</div>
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
            renderGrid('External Application & Browser Windows', windows);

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
  // 3. Compact Electron Desktop Toolbar & Backend Settings Modal
  // =========================================================================
  function openElectronSettingsModal() {
    if (!isElectronDesktop()) return;
    const existing = document.getElementById('gdfDesktopSettingsBackdrop');
    if (existing) existing.remove();

    const backdrop = document.createElement('div');
    backdrop.id = 'gdfDesktopSettingsBackdrop';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.style.cssText =
      'position:fixed;inset:0;z-index:99998;background:rgba(4,7,14,0.84);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;padding:16px;';

    const currentApiBase = window.GDF_API_BASE_URL || window.gdfDesktop.initialApiBaseUrl || '';

    backdrop.innerHTML = `
      <div style="width:min(540px,95vw);background:#0d131f;border:1px solid rgba(148,163,184,0.24);border-radius:10px;box-shadow:0 24px 64px rgba(0,0,0,0.72);overflow:hidden;color:#f1f5f9;font-family:'Plus Jakarta Sans',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
        <div style="padding:12px 16px;border-bottom:1px solid rgba(148,163,184,0.14);display:flex;justify-content:space-between;align-items:center;background:#090e18;">
          <div style="font-size:13px;font-weight:700;color:#f8fafc;letter-spacing:0.02em;">GDF Desktop · v${escHtml(window.gdfDesktop.appVersion || '1.0.0')}</div>
          <button type="button" id="gdfSettingsCloseBtn" style="padding:4px 10px;border-radius:6px;border:1px solid rgba(148,163,184,0.22);background:#121a2a;color:#cbd5e1;font-size:11px;font-weight:600;cursor:pointer;">Close</button>
        </div>
        <div style="padding:16px;display:flex;flex-direction:column;gap:12px;font-size:12px;">
          <div>
            <label for="gdfSettingsApiUrlInput" style="display:block;font-weight:600;color:#94a3b8;font-size:11px;text-transform:uppercase;letter-spacing:0.05em;margin-bottom:6px;">Cloud Backend HTTPS Endpoint</label>
            <input id="gdfSettingsApiUrlInput" type="url" value="${escHtml(currentApiBase)}" placeholder="https://gold-quant-api.onrender.com" style="width:100%;padding:8px 10px;border-radius:6px;border:1px solid rgba(148,163,184,0.22);background:#070b12;color:#f8fafc;font-family:'JetBrains Mono',monospace;font-size:11.5px;" />
            <div style="font-size:11px;color:#64748b;margin-top:5px;line-height:1.45;">Market feeds, operator sessions, External Visual Capture, and Gemini Live WebSockets route through this HTTPS backend. Zero API keys are stored in the desktop executable.</div>
          </div>

          <div id="gdfSettingsStatusBox" style="display:none;padding:8px 10px;border-radius:6px;font-family:'JetBrains Mono',monospace;font-size:11px;line-height:1.45;"></div>

          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;padding-top:10px;border-top:1px solid rgba(148,163,184,0.14);">
            <button type="button" id="gdfSettingsTestBtn" style="padding:7px 12px;border-radius:6px;border:1px solid rgba(148,163,184,0.24);background:#121a2a;color:#e2e8f0;font-weight:600;font-size:11.5px;cursor:pointer;">Test Connection</button>
            <div style="display:flex;gap:8px;">
              <button type="button" id="gdfSettingsSaveBtn" style="padding:7px 14px;border-radius:6px;border:1px solid rgba(16,185,129,0.55);background:rgba(16,185,129,0.18);color:#6ee7b7;font-weight:700;font-size:11.5px;cursor:pointer;">Save &amp; Reload</button>
            </div>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(backdrop);

    const statusEl = backdrop.querySelector('#gdfSettingsStatusBox');
    const urlInput = backdrop.querySelector('#gdfSettingsApiUrlInput');

    const showStatus = (msg, isError) => {
      if (!statusEl) return;
      statusEl.style.display = 'block';
      statusEl.style.background = isError ? 'rgba(244,63,94,0.12)' : 'rgba(16,185,129,0.12)';
      statusEl.style.border = isError ? '1px solid rgba(244,63,94,0.4)' : '1px solid rgba(16,185,129,0.4)';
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
      const saveRes = await window.gdfDesktop.setApiBaseUrl(nextUrl);
      if (!saveRes || !saveRes.ok) {
        showStatus(`Invalid Backend URL: ${saveRes?.error || 'Please check the HTTPS URL.'}`, true);
        return;
      }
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
      "display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;padding:6px 20px;background:#090e18;border-bottom:1px solid rgba(148,163,184,0.14);font-family:'JetBrains Mono',monospace;font-size:10.5px;color:#94a3b8;";

    const apiUrl = window.GDF_API_BASE_URL || window.gdfDesktop.initialApiBaseUrl || '';
    bar.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
        <span style="color:#f1f5f9;font-weight:700;letter-spacing:0.04em;">GDF DESKTOP v${escHtml(window.gdfDesktop.appVersion || '1.0.0')}</span>
        <span style="color:rgba(100,116,139,0.5);">·</span>
        <span>Backend <code style="color:#cbd5e1;">${escHtml(apiUrl)}</code></span>
        <span style="color:rgba(100,116,139,0.5);">·</span>
        <span style="color:#6ee7b7;">Native Capture Ready</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <button type="button" id="gdfDesktopBarBtnCapture" style="padding:4px 10px;border-radius:6px;border:1px solid rgba(148,163,184,0.22);background:#121a2a;color:#e2e8f0;font-family:'Plus Jakarta Sans',sans-serif;font-size:11px;font-weight:600;cursor:pointer;">Capture Screen</button>
        <button type="button" id="gdfDesktopBarBtnSettings" style="padding:4px 10px;border-radius:6px;border:1px solid rgba(148,163,184,0.22);background:#121a2a;color:#cbd5e1;font-family:'Plus Jakarta Sans',sans-serif;font-size:11px;font-weight:600;cursor:pointer;">Backend Settings</button>
      </div>
    `;

    document.body.insertBefore(bar, document.body.firstChild);

    document.getElementById('gdfDesktopBarBtnCapture')?.addEventListener('click', () => {
      if (window.gdfExternalVisualCapture && typeof window.gdfExternalVisualCapture.openModal === 'function') {
        window.gdfExternalVisualCapture.openModal();
      }
    });

    document.getElementById('gdfDesktopBarBtnSettings')?.addEventListener('click', openElectronSettingsModal);

    if (typeof window.gdfDesktop.onOpenSettingsModal === 'function') {
      window.gdfDesktop.onOpenSettingsModal(() => openElectronSettingsModal());
    }

    if (typeof window.gdfDesktop.onNavigationNotice === 'function') {
      window.gdfDesktop.onNavigationNotice((payload) => {
        window.dispatchEvent(new CustomEvent('gdf:desktop-navigation-notice', { detail: payload }));
      });
    }
  }

  // Expose unified platform-agnostic desktop bridge helpers globally
  window.gdfBuildVofiWsUrl = buildVofiWebSocketUrl;
  window.gdfAcquireDisplayMedia = acquireDisplayMediaUnified;
  window.gdfOpenDesktopSettingsModal = openElectronSettingsModal;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountElectronDesktopBar);
  } else {
    mountElectronDesktopBar();
  }
})();
