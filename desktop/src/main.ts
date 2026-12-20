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
import { startLocalAssetServer, type LocalAssetServerHandle } from './localAssetServer';
import { DesktopSettingsStore, validateApiBaseUrl } from './settingsStore';

const APP_USER_MODEL_ID = 'com.gdfquant.desktop';
const ALLOWED_EXTERNAL_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
]);
const CAPTURE_SELECTION_TTL_MS = 20_000;

let mainWindow: BrowserWindow | null = null;
let localServer: LocalAssetServerHandle | null = null;
let settingsStore: DesktopSettingsStore | null = null;
let isShuttingDown = false;

let pendingCaptureSelection: { sourceId: string; selectedAtMs: number } | null = null;

function isAllowedExternalYouTubeUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (!ALLOWED_EXTERNAL_YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase())) return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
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
        { role: 'toggleDevTools' },
      ],
    },
    {
      label: 'Capture',
      submenu: [
        {
          label: 'Stop Active Panel 14 Capture',
          click: () => {
            pendingCaptureSelection = null;
            mainWindow?.webContents.send('gdf:capture:force-stop', 'menu_stop');
          },
        },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Open YouTube Embed Diagnostic',
          click: () => {
            if (!localServer) return;
            const diagWin = new BrowserWindow({
              width: 1180,
              height: 820,
              title: 'GDF — YouTube Embed Diagnostic (Standard vs Privacy-Enhanced)',
              icon: resolveWindowIconPath(),
              backgroundColor: '#070b14',
              webPreferences: {
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                webSecurity: true,
                allowRunningInsecureContent: false,
                webviewTag: false,
              },
            });
            diagWin.setMenuBarVisibility(false);
            diagWin.webContents.setWindowOpenHandler(({ url }) => {
              const safeYt = isAllowedExternalYouTubeUrl(url);
              if (safeYt) {
                void shell.openExternal(safeYt);
              }
              return { action: 'deny' };
            });
            void diagWin.loadURL(`${localServer.origin}/vofi-youtube-embed-diagnostic.html`);
          },
        },
        { type: 'separator' },
        {
          label: 'About GDF Desktop',
          click: () => {
            const info = getAppInfoPayload();
            void dialog.showMessageBox(mainWindow || undefined!, {
              type: 'info',
              title: 'About GDF Desktop',
              message: `${info.productName} v${info.appVersion}`,
              detail: [
                `Backend Endpoint: ${info.apiBaseUrl}`,
                `YouTube Embed Mode: ${info.youtubeEmbedMode}`,
                `Electron: ${info.electronVersion} (Chromium ${info.chromiumVersion})`,
                `Platform: ${info.platform} (${info.arch})`,
              ].join('\n'),
              buttons: ['OK'],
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

  const allowedPermissions = new Set([
    'display-capture',
    'fullscreen',
    'clipboard-sanitized-write',
    'media',
  ]);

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
    if (perm === 'fullscreen') {
      callback(
        isLocalOriginUrl(origin) ||
          origin.startsWith('https://www.youtube.com') ||
          origin.startsWith('https://www.youtube-nocookie.com')
      );
      return;
    }
    callback(false);
  });

  defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const frameUrl = request.frame?.url || '';
      if (!isLocalOriginUrl(frameUrl)) {
        callback({});
        return;
      }

      const selection = pendingCaptureSelection;
      pendingCaptureSelection = null;

      if (!selection || Date.now() - selection.selectedAtMs > CAPTURE_SELECTION_TTL_MS) {
        callback({});
        return;
      }

      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 1, height: 1 },
      });

      const matched = sources.find((src) => src.id === selection.sourceId);
      if (!matched) {
        callback({});
        return;
      }

      callback({ video: matched });
    } catch {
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

  ipcMain.handle('gdf:capture:select-source', (_event, sourceId: unknown) => {
    if (
      typeof sourceId !== 'string' ||
      sourceId.length < 4 ||
      sourceId.length > 256 ||
      (!sourceId.startsWith('screen:') && !sourceId.startsWith('window:'))
    ) {
      return { ok: false, error: 'Invalid desktop capture source identifier.' };
    }
    pendingCaptureSelection = {
      sourceId,
      selectedAtMs: Date.now(),
    };
    return { ok: true };
  });

  ipcMain.handle('gdf:capture:clear-selection', () => {
    pendingCaptureSelection = null;
    return { ok: true };
  });

  ipcMain.handle('gdf:external:open-youtube', async (_event, rawUrl: unknown) => {
    const safeUrl = isAllowedExternalYouTubeUrl(rawUrl);
    if (!safeUrl) {
      return {
        ok: false,
        error: 'Only official HTTPS YouTube URLs may be opened externally.',
      };
    }
    await shell.openExternal(safeUrl);
    return { ok: true };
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
    },
  });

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
    if (isLocalOriginUrl(targetUrl)) {
      return;
    }
    event.preventDefault();
    const safeYouTube = isAllowedExternalYouTubeUrl(targetUrl);
    if (safeYouTube) {
      void shell.openExternal(safeYouTube);
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    const safeYouTube = isAllowedExternalYouTubeUrl(url);
    if (safeYouTube) {
      void shell.openExternal(safeYouTube);
      return { action: 'deny' };
    }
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
          },
        },
      };
    }
    return { action: 'deny' };
  });

  void win.loadURL(`${localServer.origin}/index.html`);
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
