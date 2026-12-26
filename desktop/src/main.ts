import path from 'node:path';
import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  ipcMain,
  Menu,
  session,
  type MenuItemConstructorOptions,
} from 'electron';
import {
  classifyNavigationUrl,
  isCaptureOriginAuthorized,
  sanitizeDesktopUserAgent,
} from './authAndNavigationPolicy';
import { startLocalAssetServer, type LocalAssetServerHandle } from './localAssetServer';
import { DesktopSettingsStore, validateApiBaseUrl } from './settingsStore';

const APP_USER_MODEL_ID = 'com.gdfquant.desktop';
const CAPTURE_SELECTION_TTL_MS = 30_000;

interface CaptureDiagnosticRecord {
  code: string;
  message: string;
  timestampIso: string;
  sourceId: string | null;
  authorized: boolean;
}

let mainWindow: BrowserWindow | null = null;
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
    localOrigin: localServer?.origin || '',
    profileDirectory: app.getPath('userData'),
  };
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
  defaultSession.setUserAgent(cleanDesktopUserAgent);

  // Restrict session permissions strictly to local GDF origin display-capture & UI media/clipboard
  const allowedPermissions = new Set(['display-capture', 'fullscreen', 'media', 'clipboard-sanitized-write']);

  defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    const perm = String(permission);
    if (!allowedPermissions.has(perm)) {
      return false;
    }
    const candidateOrigin = requestingOrigin || webContents?.getURL() || '';
    return isLocalOriginUrl(candidateOrigin);
  });

  defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const perm = String(permission);
    if (!allowedPermissions.has(perm)) {
      callback(false);
      return;
    }
    const origin = details.requestingUrl || webContents.getURL() || '';
    callback(isLocalOriginUrl(origin));
  });

  defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      // Validate BOTH request.securityOrigin AND request.frame?.url because in sandboxed
      // Electron renderers request.frame may be null while securityOrigin carries the true origin.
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

  ipcMain.handle('gdf:app:reload', () => {
    pendingCaptureSelection = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('gdf:capture:force-stop', 'app_reload');
      mainWindow.webContents.reloadIgnoringCache();
    }
    return { ok: true };
  });
}

function handleMainWindowNavigationPolicy(targetUrl: string): 'allow_local' | 'denied' {
  const decision = classifyNavigationUrl(targetUrl, localServer?.origin || null);
  if (decision.kind === 'LOCAL_APP') {
    return 'allow_local';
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
