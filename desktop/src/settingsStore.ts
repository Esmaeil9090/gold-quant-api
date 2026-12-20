import fs from 'node:fs';
import path from 'node:path';

export type YouTubeEmbedMode = 'standard' | 'nocookie';

export interface WindowBounds {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized?: boolean;
}

export interface DesktopSettings {
  apiBaseUrl: string;
  youtubeEmbedMode: YouTubeEmbedMode;
  windowBounds: WindowBounds;
  updatedAtIso: string;
}

export const DEFAULT_PRODUCTION_API_BASE_URL = 'https://gold-quant-api.onrender.com';

export type ApiBaseUrlValidationResult =
  | { ok: true; normalized: string }
  | { ok: false; error: string };

export function validateApiBaseUrl(rawInput: unknown): ApiBaseUrlValidationResult {
  if (typeof rawInput !== 'string') {
    return { ok: false, error: 'Backend URL must be a string.' };
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, error: 'Backend URL cannot be empty.' };
  }
  if (trimmed.length > 512) {
    return { ok: false, error: 'Backend URL exceeds maximum allowed length.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Enter a valid HTTPS URL (e.g., https://gold-quant-api.onrender.com).' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Embedded credentials in Backend URL are not allowed.' };
  }

  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

  if (!isHttps && !isLocalHttp) {
    return {
      ok: false,
      error: 'Only HTTPS backend URLs are permitted (HTTP is allowed only for localhost / 127.0.0.1).',
    };
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const normalized = cleanPath && cleanPath !== '/' ? `${parsed.origin}${cleanPath}` : parsed.origin;
  return { ok: true, normalized };
}

export function validateYouTubeEmbedMode(rawInput: unknown): YouTubeEmbedMode {
  return rawInput === 'nocookie' ? 'nocookie' : 'standard';
}

export function sanitizeWindowBounds(raw: Partial<WindowBounds> | undefined): WindowBounds {
  const defaultWidth = 1440;
  const defaultHeight = 920;
  const width =
    typeof raw?.width === 'number' && Number.isFinite(raw.width)
      ? Math.max(1024, Math.min(3840, Math.round(raw.width)))
      : defaultWidth;
  const height =
    typeof raw?.height === 'number' && Number.isFinite(raw.height)
      ? Math.max(680, Math.min(2160, Math.round(raw.height)))
      : defaultHeight;

  const bounds: WindowBounds = {
    width,
    height,
    isMaximized: Boolean(raw?.isMaximized),
  };

  if (typeof raw?.x === 'number' && Number.isFinite(raw.x) && raw.x >= -3840 && raw.x <= 7680) {
    bounds.x = Math.round(raw.x);
  }
  if (typeof raw?.y === 'number' && Number.isFinite(raw.y) && raw.y >= -2160 && raw.y <= 4320) {
    bounds.y = Math.round(raw.y);
  }
  return bounds;
}

export function resolveInitialDefaultApiBaseUrl(): string {
  const envCandidate = process.env.GDF_DEFAULT_API_BASE_URL;
  if (envCandidate) {
    const check = validateApiBaseUrl(envCandidate);
    if (check.ok) {
      return check.normalized;
    }
  }
  return DEFAULT_PRODUCTION_API_BASE_URL;
}

export class DesktopSettingsStore {
  private readonly filePath: string;
  private state: DesktopSettings;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.state = this.loadFromDisk();
  }

  private createDefaultState(): DesktopSettings {
    return {
      apiBaseUrl: resolveInitialDefaultApiBaseUrl(),
      youtubeEmbedMode: 'standard',
      windowBounds: sanitizeWindowBounds(undefined),
      updatedAtIso: new Date().toISOString(),
    };
  }

  private loadFromDisk(): DesktopSettings {
    const defaults = this.createDefaultState();
    try {
      if (!fs.existsSync(this.filePath)) {
        return defaults;
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<DesktopSettings>;
      const urlCheck = validateApiBaseUrl(parsed.apiBaseUrl);
      return {
        apiBaseUrl: urlCheck.ok ? urlCheck.normalized : defaults.apiBaseUrl,
        youtubeEmbedMode: validateYouTubeEmbedMode(parsed.youtubeEmbedMode),
        windowBounds: sanitizeWindowBounds(parsed.windowBounds),
        updatedAtIso:
          typeof parsed.updatedAtIso === 'string' ? parsed.updatedAtIso : defaults.updatedAtIso,
      };
    } catch {
      return defaults;
    }
  }

  private persistToDisk(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tempPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, this.filePath);
  }

  public getSettings(): DesktopSettings {
    return {
      ...this.state,
      windowBounds: { ...this.state.windowBounds },
    };
  }

  public setApiBaseUrl(rawUrl: unknown): { ok: true; settings: DesktopSettings } | { ok: false; error: string } {
    const check = validateApiBaseUrl(rawUrl);
    if ('error' in check) {
      return { ok: false, error: check.error };
    }
    this.state = {
      ...this.state,
      apiBaseUrl: check.normalized,
      updatedAtIso: new Date().toISOString(),
    };
    this.persistToDisk();
    return { ok: true, settings: this.getSettings() };
  }

  public setYoutubeEmbedMode(mode: unknown): DesktopSettings {
    this.state = {
      ...this.state,
      youtubeEmbedMode: validateYouTubeEmbedMode(mode),
      updatedAtIso: new Date().toISOString(),
    };
    this.persistToDisk();
    return this.getSettings();
  }

  public setWindowBounds(bounds: Partial<WindowBounds>): DesktopSettings {
    this.state = {
      ...this.state,
      windowBounds: sanitizeWindowBounds(bounds),
      updatedAtIso: new Date().toISOString(),
    };
    this.persistToDisk();
    return this.getSettings();
  }
}
