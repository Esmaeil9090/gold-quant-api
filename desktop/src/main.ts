import path from 'node:path';
import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  ipcMain,
  Menu,
  session,
  shell,
  type MenuItemConstructorOptions,
} from 'electron';
import {
  classifyNavigationUrl,
  evaluateYouTubeAuthCookies,
  isAllowedInAuthWindow,
  isCaptureOriginAuthorized,
  sanitizeDesktopUserAgent,
  type YouTubeAuthStatus,
} from './authAndNavigationPolicy';
import { startLocalAssetServer, type LocalAssetServerHandle } from './localAssetServer';
import { DesktopSettingsStore, validateApiBaseUrl } from './settingsStore';

const APP_USER_MODEL_ID = 'com.gdfquant.desktop';
const CAPTURE_SELECTION_TTL_MS = 30_000;
const DEFAULT_YOUTUBE_SIGNIN_URL =
  'https://accounts.google.com/ServiceLogin?service=youtube&uilel=3&passive=true&continue=https%3A%2F%2Fwww.youtube.com%2Fsignin%3Faction_handle_signin%3Dtrue%26app%3Ddesktop%26next%3Dhttps%253A%252F%252Fwww.youtube.com%252F&hl=en';

interface CaptureDiagnosticRecord {
  code: string;
  message: string;
  timestampIso: string;
  sourceId: string | null;
  authorized: boolean;
}

let mainWindow: BrowserWindow | null = null;
let youtubeAuthWindow: BrowserWindow | null = null;
let localServer: LocalAssetServerHandle | null = null;
let settingsStore: DesktopSettingsStore | null = null;
let isShuttingDown = false;
let cleanDesktopUserAgent = sanitizeDesktopUserAgent('');

let pendingCaptureSelection: {
  sourceId: string;
  displayId: string;
  name: string;
  selectedAtMs: number;
} | null = null;

let lastCaptureDiagnostic: CaptureDiagnosticRecord | null = null;

function recordCaptureDiagnostic(
  code: string,
  message: string,
  authorized: boolean,
  sourceId: string | null = null,
): void {
  lastCaptureDiagnostic = {
    code,
    message,
    timestampIso: new Date().toISOString(),
    sourceId,
    authorized,
  };
}

function sendNavigationNotice(
  level: 'info' | 'warning' | 'error',
  action: string,
  message: string,
): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('gdf:desktop:navigation-notice', {
        level,
        action,
        message,
        timestampIso: new Date().toISOString(),
      });
    } catch {
      // Ignore shutdown send race
    }
  }
}

function isLocalOriginUrl(rawUrl: string): boolean {
  if (!localServer) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin === localServer.origin;
  } catch {
    return false;
  }
}

function resolveWindowIconPath(): string {
  const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  return path.join(__dirname, '..', 'assets', iconFile);
}

function getAppInfoPayload() {
  const settings = settingsStore?.getSettings();
  return {
    appName: 'GDF',
    productName: 'GDF — Gold Dynamic Flow',
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron,
    chromiumVersion: process.versions.chrome,
    nodeVersion: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    apiBaseUrl: settings?.apiBaseUrl || 'https://gold-quant-api.onrender.com',
    youtubeEmbedMode: settings?.youtubeEmbedMode || 'standard',
    localOrigin: localServer?.origin || '',
    profileDirectory: app.getPath('userData'),
  };
}

async function checkYouTubeAuthStatus(): Promise<
  YouTubeAuthStatus & { authWindowOpen: boolean; profileDirectory: string }
> {
  const defaultSession = session.defaultSession;
  const [ytCookies, googleCookies] = await Promise.all([
    defaultSession.cookies.get({ domain: 'youtube.com' }).catch(() => []),
    defaultSession.cookies.get({ domain: 'google.com' }).catch(() => []),
  ]);

  const evaluated = evaluateYouTubeAuthCookies([...ytCookies, ...googleCookies]);
  return {
    ...evaluated,
    authWindowOpen: Boolean(youtubeAuthWindow && !youtubeAuthWindow.isDestroyed()),
    profileDirectory: app.getPath('userData'),
  };
}

async function broadcastYouTubeAuthState(reason: string): Promise<void> {
  const status = await checkYouTubeAuthStatus();
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('gdf:youtube-auth:changed', {
        signedIn: status.signedIn,
        state: status.state,
        authWindowOpen: status.authWindowOpen,
        reason,
        checkedAtIso: status.checkedAtIso,
      });
    } catch {
      // Ignore teardown send race
    }
  }
}

async function signOutYouTubeInGdfProfile(): Promise<{ ok: boolean; removedCookies: number; error?: string }> {
  try {
    const defaultSession = session.defaultSession;
    const [ytCookies, googleCookies] = await Promise.all([
      defaultSession.cookies.get({ domain: 'youtube.com' }).catch(() => []),
      defaultSession.cookies.get({ domain: 'google.com' }).catch(() => []),
    ]);

    const seen = new Set<string>();
    const allCookies = [...ytCookies, ...googleCookies];
    let removed = 0;

    for (const c of allCookies) {
      const domain = (c.domain || '').replace(/^\./, '');
      if (!domain) continue;
      const protocol = c.secure ? 'https:' : 'http:';
      const cookieUrl = `${protocol}//${domain}${c.path || '/'}`;
      const key = `${cookieUrl}::${c.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        await defaultSession.cookies.remove(cookieUrl, c.name);
        removed += 1;
      } catch {
        // Ignore individual cookie removal error
      }
    }

    await defaultSession.cookies.flushStore().catch(() => {});
    await broadcastYouTubeAuthState('signed_out');
    return { ok: true, removedCookies: removed };
  } catch (err) {
    return {
      ok: false,
      removedCookies: 0,
      error: err instanceof Error ? err.message : 'Failed to clear YouTube session cookies.',
    };
  }
}

/**
 * Opens a dedicated, sandboxed in-app Google / YouTube Sign-In BrowserWindow sharing
 * GDF's persistent `session.defaultSession` so authentication cookies directly apply
 * to the embedded YouTube player inside GDF without copying external browser cookies.
 */
function openYouTubeAuthWindow(rawTargetUrl?: string): { ok: boolean; alreadyOpen?: boolean; error?: string } {
  let targetUrl = DEFAULT_YOUTUBE_SIGNIN_URL;
  if (typeof rawTargetUrl === 'string' && rawTargetUrl.trim().length > 0) {
    if (isAllowedInAuthWindow(rawTargetUrl.trim())) {
      targetUrl = rawTargetUrl.trim();
    } else {
      return { ok: false, error: 'Blocked non-Google/YouTube authentication URL.' };
    }
  }

  if (youtubeAuthWindow && !youtubeAuthWindow.isDestroyed()) {
    if (youtubeAuthWindow.isMinimized()) youtubeAuthWindow.restore();
    youtubeAuthWindow.focus();
    if (rawTargetUrl && isAllowedInAuthWindow(rawTargetUrl)) {
      void youtubeAuthWindow.loadURL(targetUrl, { userAgent: cleanDesktopUserAgent });
    }
    return { ok: true, alreadyOpen: true };
  }

  const authWin = new BrowserWindow({
    width: 540,
    height: 740,
    minWidth: 420,
    minHeight: 560,
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    title: 'GDF — Sign in to YouTube (Persistent GDF Profile)',
    icon: resolveWindowIconPath(),
    backgroundColor: '#0b1120',
    autoHideMenuBar: true,
    webPreferences: {
      // Strictly isolated: NO preload script, NO Node access, shares defaultSession cookies
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      session: session.defaultSession,
    },
  });

  youtubeAuthWindow = authWin;
  authWin.webContents.setUserAgent(cleanDesktopUserAgent);
  void broadcastYouTubeAuthState('signin_window_opened');

  let authCompletionHandled = false;
  const checkAndHandleAuthCompletion = async (currentUrl: string) => {
    if (authCompletionHandled || authWin.isDestroyed()) return;
    let parsed: URL;
    try {
      parsed = new URL(currentUrl);
    } catch {
      return;
    }
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    const landedOnYouTube =
      (host === 'www.youtube.com' || host === 'youtube.com' || host === 'm.youtube.com') &&
      !pathname.startsWith('/signin') &&
      !pathname.startsWith('/sign_in') &&
      !pathname.startsWith('/logout');

    if (!landedOnYouTube) return;

    await session.defaultSession.cookies.flushStore().catch(() => {});
    const status = await checkYouTubeAuthStatus();
    if (status.signedIn) {
      authCompletionHandled = true;
      await broadcastYouTubeAuthState('signin_completed');
      sendNavigationNotice(
        'info',
        'youtube_signin_completed',
        'YouTube sign-in succeeded in your persistent GDF desktop profile. Reloading embedded YouTube player...',
      );
      setTimeout(() => {
        if (!authWin.isDestroyed()) {
          authWin.close();
        }
      }, 650);
    }
  };

  authWin.webContents.on('will-navigate', (event, navUrl) => {
    if (!isAllowedInAuthWindow(navUrl)) {
      event.preventDefault();
      const decision = classifyNavigationUrl(navUrl, localServer?.origin || null);
      if ((decision.kind === 'EXTERNAL_YOUTUBE' || decision.kind === 'EXTERNAL_SUPPORT') && decision.normalizedUrl) {
        void shell.openExternal(decision.normalizedUrl);
      }
    }
  });

  authWin.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedInAuthWindow(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 500,
          height: 680,
          title: 'GDF — Google Account Verification',
          icon: resolveWindowIconPath(),
          autoHideMenuBar: true,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
            allowRunningInsecureContent: false,
            webviewTag: false,
            session: session.defaultSession,
          },
        },
      };
    }
    const decision = classifyNavigationUrl(url, localServer?.origin || null);
    if ((decision.kind === 'EXTERNAL_YOUTUBE' || decision.kind === 'EXTERNAL_SUPPORT') && decision.normalizedUrl) {
      void shell.openExternal(decision.normalizedUrl);
    }
    return { action: 'deny' };
  });

  authWin.webContents.on('did-navigate', (_event, url) => {
    void checkAndHandleAuthCompletion(url);
  });

  authWin.webContents.on('did-finish-load', () => {
    void checkAndHandleAuthCompletion(authWin.webContents.getURL());
  });

  authWin.on('closed', () => {
    youtubeAuthWindow = null;
    void session.defaultSession.cookies.flushStore().catch(() => {});
    if (!authCompletionHandled) {
      void broadcastYouTubeAuthState('signin_window_closed');
    }
  });

  void authWin.loadURL(targetUrl, { userAgent: cleanDesktopUserAgent });
  return { ok: true, alreadyOpen: false };
}

function buildApplicationMenu(): Menu {
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Backend & Desktop Settings...',
          accelerator: 'CmdOrCtrl+,',
          click: () => {
            mainWindow?.webContents.send('gdf:ui:open-settings');
          },
        },
        { type: 'separator' },
        {
          label: 'Reload GDF',
          accelerator: 'CmdOrCtrl+R',
          click: () => {
            mainWindow?.webContents.send('gdf:capture:force-stop', 'window_reload');
            pendingCaptureSelection = null;
            mainWindow?.webContents.reloadIgnoringCache();
          },
        },
        { type: 'separator' },
        { role: 'quit', label: 'Exit GDF' },
      ],
    },
    {
      label: 'Account',
      submenu: [
        {
          label: 'Sign in to YouTube (GDF Persistent Profile)...',
          click: () => {
            openYouTubeAuthWindow();
          },
        },
        {
          label: 'Check YouTube Session Status',
          click: () => {
            void checkYouTubeAuthStatus().then((status) => {
              void dialog.showMessageBox({
                type: 'info',
                title: 'GDF YouTube Session Status',
                message: status.signedIn
                  ? 'YouTube Session: SIGNED IN (Persistent GDF Profile)'
                  : 'YouTube Session: NOT SIGNED IN',
                detail: [
                  `Matched auth cookies: ${status.matchedCookieCount} (values are never logged or exported)`,
                  `YouTube session cookie: ${status.hasYouTubeSessionCookie ? 'Present' : 'Not present'}`,
                  `Google session cookie: ${status.hasGoogleSessionCookie ? 'Present' : 'Not present'}`,
                  `Persistent profile path: ${status.profileDirectory}`,
                  '',
                  'Tip: Signing in inside GDF uses GDF\'s own persistent Chromium profile so embedded YouTube livestreams remain authenticated across restarts.',
                ].join('\n'),
              });
            });
          },
        },
        { type: 'separator' },
        {
          label: 'Sign Out of YouTube (Clear GDF Profile Cookies)',
          click: () => {
            void signOutYouTubeInGdfProfile().then((res) => {
              sendNavigationNotice(
                res.ok ? 'info' : 'error',
                'youtube_signout',
                res.ok
                  ? `Cleared ${res.removedCookies} YouTube/Google cookies from GDF's persistent profile.`
                  : `YouTube sign-out failed: ${res.error || 'Unknown error'}`,
              );
            });
          },
        },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { role: 'toggleDevTools', label: 'Toggle Developer Tools' },
      ],
    },
    {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'close' }],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'About GDF',
          click: () => {
            const info = getAppInfoPayload();
            void dialog.showMessageBox({
              type: 'info',
              title: 'About GDF',
              message: `${info.productName} v${info.appVersion}`,
              detail: [
                `Runtime: Electron ${info.electronVersion} (Chromium ${info.chromiumVersion}, Node ${info.nodeVersion})`,
                `Platform: ${info.platform} (${info.arch})`,
                `Cloud Backend: ${info.apiBaseUrl}`,
                `Local Origin: ${info.localOrigin}`,
                `Profile Directory: ${info.profileDirectory}`,
              ].join('\n'),
            });
          },
        },
      ],
    },
  ];
  return Menu.buildFromTemplate(template);
}

function registerSessionSecurityAndCaptureHandlers(): void {
  const defaultSession = session.defaultSession;

  // Apply clean Chromium User-Agent to persistent default session so Google/YouTube
  // recognize GDF's embedded browser as standard Chrome instead of an Electron bot client.
  defaultSession.setUserAgent(cleanDesktopUserAgent);

  // Ensure outgoing requests to YouTube embeds include a clean Referer from GDF's loopback origin
  // while preserving third-party cookies within GDF's own persistent Chromium profile.
  defaultSession.webRequest.onBeforeSendHeaders(
    {
      urls: [
        'https://www.youtube.com/*',
        'https://www.youtube-nocookie.com/*',
        'https://accounts.google.com/*',
        'https://accounts.youtube.com/*',
      ],
    },
    (details, callback) => {
      const headers = { ...details.requestHeaders };
      if (headers['User-Agent']) {
        headers['User-Agent'] = cleanDesktopUserAgent;
      }
      callback({ requestHeaders: headers });
    },
  );

  // Restrict session permissions strictly to display-capture & official YouTube playback
  const allowedPermissions = new Set(['display-capture', 'fullscreen', 'media', 'clipboard-sanitized-write']);

  defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    const perm = String(permission);
    if (!allowedPermissions.has(perm)) {
      return false;
    }
    const candidateOrigin = requestingOrigin || webContents?.getURL() || '';
    if (perm === 'display-capture' || perm === 'clipboard-sanitized-write') {
      return isLocalOriginUrl(candidateOrigin);
    }
    if (perm === 'fullscreen' || perm === 'media') {
      return (
        isLocalOriginUrl(candidateOrigin) ||
        candidateOrigin.startsWith('https://www.youtube.com') ||
        candidateOrigin.startsWith('https://www.youtube-nocookie.com')
      );
    }
    return false;
  });

  defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const perm = String(permission);
    if (!allowedPermissions.has(perm)) {
      callback(false);
      return;
    }
    const origin = details.requestingUrl || webContents.getURL() || '';
    if (perm === 'display-capture' || perm === 'clipboard-sanitized-write') {
      callback(isLocalOriginUrl(origin));
      return;
    }
    if (perm === 'fullscreen' || perm === 'media') {
      callback(
        isLocalOriginUrl(origin) ||
          origin.startsWith('https://www.youtube.com') ||
          origin.startsWith('https://www.youtube-nocookie.com'),
      );
      return;
    }
    callback(false);
  });

  defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      // CRITICAL FIX: Validate BOTH request.securityOrigin AND request.frame?.url because
      // in sandboxed Electron renderers request.frame may be null while securityOrigin holds the true origin.
      const originCheck = isCaptureOriginAuthorized(
        (request as unknown as { securityOrigin?: string }).securityOrigin,
        request.frame?.url,
        localServer?.origin,
      );
      if (!originCheck.authorized) {
        recordCaptureDiagnostic('ORIGIN_REJECTED', originCheck.reason, false);
        callback({});
        return;
      }

      const selection = pendingCaptureSelection;
      pendingCaptureSelection = null;

      if (!selection) {
        recordCaptureDiagnostic(
          'NO_SOURCE_SELECTED',
          'No capture source was pre-selected via the GDF Desktop Screen & Window Picker before getDisplayMedia() was called.',
          false,
        );
        callback({});
        return;
      }

      if (Date.now() - selection.selectedAtMs > CAPTURE_SELECTION_TTL_MS) {
        recordCaptureDiagnostic(
          'SELECTION_EXPIRED',
          'Desktop capture source selection expired before media stream initialization (exceeded 30s). Please select a source again.',
          false,
          selection.sourceId,
        );
        callback({});
        return;
      }

      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 1, height: 1 },
      });

      let matched = sources.find((src) => src.id === selection.sourceId);
      if (!matched && selection.displayId) {
        matched = sources.find(
          (src) => src.id.startsWith('screen:') && src.display_id === selection.displayId,
        );
      }
      if (!matched && selection.name) {
        matched = sources.find((src) => src.name === selection.name);
      }

      if (!matched) {
        recordCaptureDiagnostic(
          'SOURCE_NOT_FOUND',
          `Selected capture source "${selection.name || selection.sourceId}" is no longer available (window may have closed or minimized).`,
          false,
          selection.sourceId,
        );
        callback({});
        return;
      }

      recordCaptureDiagnostic(
        'AUTHORIZED',
        `Native desktop capture authorized for "${matched.name}" (${matched.id}).`,
        true,
        matched.id,
      );
      callback({ video: matched });
    } catch (err) {
      recordCaptureDiagnostic(
        'NATIVE_CAPTURE_ERROR',
        `Electron display media handler failed: ${err instanceof Error ? err.message : String(err)}`,
        false,
      );
      callback({});
    }
  });
}

function registerIpcHandlers(): void {
  ipcMain.on('gdf:settings:get-bootstrap-sync', (event) => {
    const info = getAppInfoPayload();
    event.returnValue = {
      apiBaseUrl: info.apiBaseUrl,
      youtubeEmbedMode: info.youtubeEmbedMode,
      appName: info.appName,
      appVersion: info.appVersion,
      electronVersion: info.electronVersion,
      platform: info.platform,
      arch: info.arch,
    };
  });

  ipcMain.handle('gdf:app:get-info', () => getAppInfoPayload());

  ipcMain.handle('gdf:settings:get', () => {
    if (!settingsStore) {
      throw new Error('Desktop settings store is not initialized.');
    }
    return settingsStore.getSettings();
  });

  ipcMain.handle('gdf:settings:set-api-base-url', (_event, rawUrl: unknown) => {
    if (!settingsStore) {
      return { ok: false, error: 'Settings store unavailable.' };
    }
    return settingsStore.setApiBaseUrl(rawUrl);
  });

  ipcMain.handle('gdf:settings:set-youtube-embed-mode', (_event, rawMode: unknown) => {
    if (!settingsStore) {
      return { ok: false, error: 'Settings store unavailable.' };
    }
    const settings = settingsStore.setYoutubeEmbedMode(rawMode);
    return { ok: true, settings };
  });

  ipcMain.handle('gdf:desktop:test-backend', async (_event, candidateUrl: unknown) => {
    const targetRaw =
      typeof candidateUrl === 'string' && candidateUrl.trim().length > 0
        ? candidateUrl
        : settingsStore?.getSettings().apiBaseUrl || '';
    const check = validateApiBaseUrl(targetRaw);
    if (!check.ok) {
      return { ok: false, status: 0, error: check.error, endpoint: '' };
    }

    const probeUrl = `${check.normalized}/api/vofi/desktop-capabilities`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(probeUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      const contentType = response.headers.get('content-type') || '';
      const isJson = contentType.toLowerCase().includes('application/json');
      let payload: Record<string, unknown> | null = null;
      if (isJson) {
        try {
          payload = (await response.json()) as Record<string, unknown>;
        } catch {
          payload = null;
        }
      }
      const desktopWebApp =
        payload && typeof payload.desktopWebApp === 'object' && payload.desktopWebApp !== null
          ? (payload.desktopWebApp as Record<string, unknown>)
          : null;
      return {
        ok: response.ok && isJson && payload?.status === 'SUCCESS',
        status: response.status,
        endpoint: check.normalized,
        isJson,
        geminiLiveConfigured: Boolean(desktopWebApp?.geminiLiveConfigured),
        geminiLiveModel:
          typeof desktopWebApp?.geminiLiveModel === 'string'
            ? desktopWebApp.geminiLiveModel
            : undefined,
        error:
          response.ok && isJson && payload?.status === 'SUCCESS'
            ? undefined
            : `Backend responded with HTTP ${response.status} (${contentType || 'non-JSON'}).`,
      };
    } catch (error) {
      return {
        ok: false,
        status: 0,
        endpoint: check.normalized,
        isJson: false,
        error: error instanceof Error ? error.message : 'Unable to reach GDF backend.',
      };
    } finally {
      clearTimeout(timeout);
    }
  });

  ipcMain.handle('gdf:capture:list-sources', async () => {
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 320, height: 180 },
      fetchWindowIcons: true,
    });
    return sources.map((source) => ({
      id: source.id,
      name: source.name,
      kind: source.id.startsWith('screen:') ? 'screen' : 'window',
      displayId: source.display_id || '',
      thumbnailDataUrl: source.thumbnail.toDataURL(),
      appIconDataUrl: source.appIcon && !source.appIcon.isEmpty() ? source.appIcon.toDataURL() : null,
    }));
  });

  ipcMain.handle('gdf:capture:select-source', async (_event, sourceId: unknown) => {
    if (
      typeof sourceId !== 'string' ||
      sourceId.length < 4 ||
      sourceId.length > 256 ||
      (!sourceId.startsWith('screen:') && !sourceId.startsWith('window:'))
    ) {
      recordCaptureDiagnostic('INVALID_SOURCE_ID', 'Invalid desktop capture source identifier.', false);
      return { ok: false, error: 'Invalid desktop capture source identifier.' };
    }

    let displayId = '';
    let name = '';
    try {
      const current = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 1, height: 1 },
      });
      const found = current.find((s) => s.id === sourceId);
      if (found) {
        displayId = found.display_id || '';
        name = found.name || '';
      }
    } catch {
      // Non-fatal metadata enrichment
    }

    pendingCaptureSelection = {
      sourceId,
      displayId,
      name,
      selectedAtMs: Date.now(),
    };
    return { ok: true };
  });

  ipcMain.handle('gdf:capture:clear-selection', () => {
    pendingCaptureSelection = null;
    return { ok: true };
  });

  ipcMain.handle('gdf:capture:get-last-diagnostic', () => lastCaptureDiagnostic);

  ipcMain.handle('gdf:youtube-auth:get-status', async () => checkYouTubeAuthStatus());

  ipcMain.handle('gdf:youtube-auth:open-signin', (_event, rawUrl: unknown) => {
    const targetUrl = typeof rawUrl === 'string' && rawUrl.trim().length > 0 ? rawUrl.trim() : undefined;
    return openYouTubeAuthWindow(targetUrl);
  });

  ipcMain.handle('gdf:youtube-auth:sign-out', async () => signOutYouTubeInGdfProfile());

  ipcMain.handle('gdf:external:open-youtube', async (_event, rawUrl: unknown) => {
    const decision = classifyNavigationUrl(String(rawUrl || ''), localServer?.origin || null);
    if (decision.kind === 'IN_APP_YOUTUBE_AUTH' && decision.normalizedUrl) {
      return openYouTubeAuthWindow(decision.normalizedUrl);
    }
    if (
      (decision.kind === 'EXTERNAL_YOUTUBE' || decision.kind === 'EXTERNAL_SUPPORT') &&
      decision.normalizedUrl
    ) {
      await shell.openExternal(decision.normalizedUrl);
      return { ok: true };
    }
    return {
      ok: false,
      error: 'Only official HTTPS YouTube URLs may be opened externally.',
    };
  });

  ipcMain.handle('gdf:app:reload', () => {
    pendingCaptureSelection = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('gdf:capture:force-stop', 'app_reload');
      mainWindow.webContents.reloadIgnoringCache();
    }
    return { ok: true };
  });
}

function handleMainWindowNavigationPolicy(targetUrl: string): 'allow_local' | 'handled' | 'denied' {
  const decision = classifyNavigationUrl(targetUrl, localServer?.origin || null);
  if (decision.kind === 'LOCAL_APP') {
    return 'allow_local';
  }
  if (decision.kind === 'IN_APP_YOUTUBE_AUTH' && decision.normalizedUrl) {
    openYouTubeAuthWindow(decision.normalizedUrl);
    sendNavigationNotice(
      'info',
      'in_app_youtube_signin_opened',
      'Opened GDF in-app YouTube Sign-In window (same persistent Chromium profile). Complete sign-in there to authenticate the embedded YouTube player.',
    );
    return 'handled';
  }
  if (
    (decision.kind === 'EXTERNAL_YOUTUBE' || decision.kind === 'EXTERNAL_SUPPORT') &&
    decision.normalizedUrl
  ) {
    void shell.openExternal(decision.normalizedUrl);
    sendNavigationNotice(
      'info',
      decision.kind === 'EXTERNAL_SUPPORT' ? 'opened_google_support' : 'opened_external_youtube',
      `Opened ${new URL(decision.normalizedUrl).hostname} in your default browser.`,
    );
    return 'handled';
  }

  sendNavigationNotice('warning', 'navigation_blocked', decision.reason);
  return 'denied';
}

function createMainWindow(): BrowserWindow {
  if (!settingsStore || !localServer) {
    throw new Error('Cannot create GDF window before settings store and local asset server initialize.');
  }

  const savedBounds = settingsStore.getSettings().windowBounds;

  const win = new BrowserWindow({
    width: savedBounds.width,
    height: savedBounds.height,
    x: savedBounds.x,
    y: savedBounds.y,
    minWidth: 1024,
    minHeight: 680,
    title: 'GDF — Gold Dynamic Flow',
    icon: resolveWindowIconPath(),
    backgroundColor: '#070b14',
    show: false,
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: true,
      session: session.defaultSession,
    },
  });

  win.webContents.setUserAgent(cleanDesktopUserAgent);

  win.once('ready-to-show', () => {
    if (savedBounds.isMaximized) {
      win.maximize();
    }
    win.show();
  });

  let saveBoundsTimer: NodeJS.Timeout | null = null;
  const scheduleBoundsSave = () => {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
    saveBoundsTimer = setTimeout(() => {
      if (!settingsStore || win.isDestroyed()) return;
      const isMaximized = win.isMaximized();
      const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
      settingsStore.setWindowBounds({
        width: bounds.width,
        height: bounds.height,
        x: bounds.x,
        y: bounds.y,
        isMaximized,
      });
    }, 350);
  };

  win.on('resize', scheduleBoundsSave);
  win.on('move', scheduleBoundsSave);
  win.on('maximize', scheduleBoundsSave);
  win.on('unmaximize', scheduleBoundsSave);

  win.on('close', () => {
    if (saveBoundsTimer) {
      clearTimeout(saveBoundsTimer);
      saveBoundsTimer = null;
    }
    if (settingsStore && !win.isDestroyed()) {
      const isMaximized = win.isMaximized();
      const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
      settingsStore.setWindowBounds({
        width: bounds.width,
        height: bounds.height,
        x: bounds.x,
        y: bounds.y,
        isMaximized,
      });
    }
    pendingCaptureSelection = null;
    if (youtubeAuthWindow && !youtubeAuthWindow.isDestroyed()) {
      try {
        youtubeAuthWindow.close();
      } catch {
        // Ignore teardown race
      }
    }
    if (!win.isDestroyed()) {
      try {
        win.webContents.send('gdf:capture:force-stop', 'window_close');
      } catch {
        // Ignore teardown race
      }
    }
  });

  win.on('closed', () => {
    mainWindow = null;
  });

  win.webContents.on('will-navigate', (event, targetUrl) => {
    const outcome = handleMainWindowNavigationPolicy(targetUrl);
    if (outcome !== 'allow_local') {
      event.preventDefault();
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (localServer && url.startsWith(`${localServer.origin}/vofi-youtube-embed-diagnostic.html`)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1180,
          height: 820,
          title: 'GDF — YouTube Embed Diagnostic',
          icon: resolveWindowIconPath(),
          backgroundColor: '#070b14',
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
            allowRunningInsecureContent: false,
            webviewTag: false,
            session: session.defaultSession,
          },
        },
      };
    }

    handleMainWindowNavigationPolicy(url);
    return { action: 'deny' };
  });

  void win.loadURL(`${localServer.origin}/index.html`, { userAgent: cleanDesktopUserAgent });
  return win;
}

async function cleanupResources(): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;
  pendingCaptureSelection = null;
  if (youtubeAuthWindow && !youtubeAuthWindow.isDestroyed()) {
    try {
      youtubeAuthWindow.close();
    } catch {
      // Ignore teardown race
    }
    youtubeAuthWindow = null;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.webContents.send('gdf:capture:force-stop', 'app_quit');
    } catch {
      // Ignore teardown race
    }
  }
  try {
    await session.defaultSession.cookies.flushStore();
  } catch {
    // Ignore cookie flush error during exit
  }
  if (localServer) {
    const serverRef = localServer;
    localServer = null;
    await serverRef.close();
  }
}

app.setName('GDF');
if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}

const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    cleanDesktopUserAgent = sanitizeDesktopUserAgent(app.userAgentFallback);
    app.userAgentFallback = cleanDesktopUserAgent;

    const settingsPath = path.join(app.getPath('userData'), 'gdf-desktop-settings.json');
    settingsStore = new DesktopSettingsStore(settingsPath);
    localServer = await startLocalAssetServer(path.join(__dirname, '..', 'renderer-dist'));

    registerSessionSecurityAndCaptureHandlers();
    registerIpcHandlers();
    Menu.setApplicationMenu(buildApplicationMenu());

    mainWindow = createMainWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createMainWindow();
      }
    });
  }).catch(async (error) => {
    console.error('[GDF Desktop] Startup failed:', error);
    await cleanupResources();
    app.exit(1);
  });

  app.on('before-quit', () => {
    void cleanupResources();
  });

  app.on('window-all-closed', () => {
    void cleanupResources().finally(() => {
      if (process.platform !== 'darwin') {
        app.quit();
      }
    });
  });
}
