import { contextBridge, ipcRenderer } from 'electron';

export interface GdfDesktopBootstrapPayload {
  apiBaseUrl: string;
  youtubeEmbedMode: 'standard' | 'nocookie';
  appName: string;
  appVersion: string;
  electronVersion: string;
  platform: string;
  arch: string;
}

export interface GdfDesktopCaptureSource {
  id: string;
  name: string;
  kind: 'screen' | 'window';
  displayId: string;
  thumbnailDataUrl: string;
  appIconDataUrl: string | null;
}

const fallbackBootstrap: GdfDesktopBootstrapPayload = {
  apiBaseUrl: 'https://gold-quant-api.onrender.com',
  youtubeEmbedMode: 'standard',
  appName: 'GDF',
  appVersion: '1.0.0',
  electronVersion: process.versions.electron || 'unknown',
  platform: process.platform,
  arch: process.arch,
};

let bootstrap: GdfDesktopBootstrapPayload = fallbackBootstrap;
try {
  const received = ipcRenderer.sendSync('gdf:settings:get-bootstrap-sync');
  if (received && typeof received === 'object' && typeof received.apiBaseUrl === 'string') {
    bootstrap = received as GdfDesktopBootstrapPayload;
  }
} catch {
  bootstrap = fallbackBootstrap;
}

contextBridge.exposeInMainWorld('GDF_API_BASE_URL', bootstrap.apiBaseUrl);
contextBridge.exposeInMainWorld('GDF_YOUTUBE_EMBED_MODE', bootstrap.youtubeEmbedMode);

contextBridge.exposeInMainWorld('gdfDesktop', {
  isElectronDesktop: true,
  appName: bootstrap.appName,
  appVersion: bootstrap.appVersion,
  electronVersion: bootstrap.electronVersion,
  platform: bootstrap.platform,
  arch: bootstrap.arch,
  initialApiBaseUrl: bootstrap.apiBaseUrl,
  initialYoutubeEmbedMode: bootstrap.youtubeEmbedMode,

  getAppInfo: () => ipcRenderer.invoke('gdf:app:get-info'),
  getSettings: () => ipcRenderer.invoke('gdf:settings:get'),
  setApiBaseUrl: (url: string) => ipcRenderer.invoke('gdf:settings:set-api-base-url', url),
  setYoutubeEmbedMode: (mode: 'standard' | 'nocookie') =>
    ipcRenderer.invoke('gdf:settings:set-youtube-embed-mode', mode),
  testBackendConnectivity: (candidateUrl?: string) =>
    ipcRenderer.invoke('gdf:desktop:test-backend', candidateUrl),
  listCaptureSources: (): Promise<GdfDesktopCaptureSource[]> =>
    ipcRenderer.invoke('gdf:capture:list-sources'),
  selectCaptureSource: (sourceId: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('gdf:capture:select-source', sourceId),
  clearCaptureSourceSelection: (): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('gdf:capture:clear-selection'),
  getLastCaptureDiagnostic: (): Promise<{
    code: string;
    message: string;
    timestampIso: string;
    sourceId: string | null;
    authorized: boolean;
  } | null> => ipcRenderer.invoke('gdf:capture:get-last-diagnostic'),
  openExternalYouTube: (url: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('gdf:external:open-youtube', url),
  getYouTubeAuthStatus: (): Promise<{
    signedIn: boolean;
    state: 'SIGNED_IN' | 'NOT_SIGNED_IN';
    hasGoogleSessionCookie: boolean;
    hasYouTubeSessionCookie: boolean;
    matchedCookieCount: number;
    checkedAtIso: string;
    authWindowOpen: boolean;
    profileDirectory: string;
  }> => ipcRenderer.invoke('gdf:youtube-auth:get-status'),
  openYouTubeSignIn: (
    targetUrl?: string,
  ): Promise<{ ok: boolean; alreadyOpen?: boolean; error?: string }> =>
    ipcRenderer.invoke('gdf:youtube-auth:open-signin', targetUrl),
  signOutYouTube: (): Promise<{ ok: boolean; removedCookies: number; error?: string }> =>
    ipcRenderer.invoke('gdf:youtube-auth:sign-out'),
  reloadApp: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('gdf:app:reload'),

  onForceStopCapture: (callback: (reason: string) => void): (() => void) => {
    if (typeof callback !== 'function') {
      return () => undefined;
    }
    const listener = (_event: Electron.IpcRendererEvent, reason: unknown) => {
      callback(typeof reason === 'string' ? reason : 'desktop_shutdown');
    };
    ipcRenderer.on('gdf:capture:force-stop', listener);
    return () => {
      ipcRenderer.removeListener('gdf:capture:force-stop', listener);
    };
  },

  onOpenSettingsModal: (callback: () => void): (() => void) => {
    if (typeof callback !== 'function') {
      return () => undefined;
    }
    const listener = () => {
      callback();
    };
    ipcRenderer.on('gdf:ui:open-settings', listener);
    return () => {
      ipcRenderer.removeListener('gdf:ui:open-settings', listener);
    };
  },

  onYouTubeAuthChanged: (
    callback: (payload: {
      signedIn: boolean;
      state: 'SIGNED_IN' | 'NOT_SIGNED_IN';
      authWindowOpen: boolean;
      reason: string;
      checkedAtIso: string;
    }) => void,
  ): (() => void) => {
    if (typeof callback !== 'function') {
      return () => undefined;
    }
    const listener = (_event: Electron.IpcRendererEvent, payload: any) => {
      if (payload && typeof payload === 'object') {
        callback(payload);
      }
    };
    ipcRenderer.on('gdf:youtube-auth:changed', listener);
    return () => {
      ipcRenderer.removeListener('gdf:youtube-auth:changed', listener);
    };
  },

  onNavigationNotice: (
    callback: (payload: {
      level: 'info' | 'warning' | 'error';
      action: string;
      message: string;
      timestampIso: string;
    }) => void,
  ): (() => void) => {
    if (typeof callback !== 'function') {
      return () => undefined;
    }
    const listener = (_event: Electron.IpcRendererEvent, payload: any) => {
      if (payload && typeof payload === 'object') {
        callback(payload);
      }
    };
    ipcRenderer.on('gdf:desktop:navigation-notice', listener);
    return () => {
      ipcRenderer.removeListener('gdf:desktop:navigation-notice', listener);
    };
  },
});
