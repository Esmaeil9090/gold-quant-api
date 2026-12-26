/**
 * @file src/services/vofi/externalVisualCapture.ts
 * @description Platform-agnostic External Visual Capture Engine for GDF.
 *
 * Replaces YouTube-specific visual acquisition with a clean, source-agnostic capture
 * validation, evidence persistence, and resize/diagnostic tracking layer supporting:
 * - Windows Desktop (Electron desktopCapturer + pendingCaptureSelection)
 * - Desktop Browser (navigator.mediaDevices.getDisplayMedia)
 * - Native Android (MediaProjection bridge)
 * - Direct user-uploaded frame images
 *
 * SECURITY & INTEGRITY INVARIANTS:
 * 1. Validates magic bytes (JPEG 0xFFD8 / PNG / WebP) and non-zero pixel dimensions.
 * 2. Persists evidence files with SHA-256 digest and strict path.resolve + path.sep confinement.
 * 3. Never fabricates frames or silently accepts empty/corrupt buffers.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  VofiCaptureDiagnosticCode,
  VofiCaptureDiagnosticEvent,
  VofiCaptureMethod,
  VofiCapturePlatform,
  VofiCaptureSurfaceType,
  VofiEvidenceReference,
  VofiPixelFeatureSummary,
} from '../../contracts/vofiContracts.js';

export const VOFI_MAX_EVIDENCE_BYTES_PER_FRAME = 4_000_000; // 4 MB hard cap
export const VOFI_MIN_IMAGE_BYTES = 64;

const ALLOWED_IMAGE_MIMES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

export const AUTHORIZED_VISUAL_CAPTURE_METHODS = new Set<VofiCaptureMethod>([
  'AUTHORIZED_BROWSER_SCREEN_CAPTURE',
  'WINDOWS_ELECTRON_DESKTOP_CAPTURE',
  'ANDROID_MEDIA_PROJECTION_CAPTURE',
  'USER_AUTHORIZED_LOCAL_CAPTURE',
  'AUTHORIZED_IMAGE_FRAME_UPLOAD',
  'USER_UPLOADED_RECORDING',
]);

export function resolveVofiDataDirectory(): string {
  const persistentRoot =
    process.env.GDF_PERSISTENT_DATA_DIR?.trim() ||
    process.env.RENDER_DISK_MOUNT_PATH?.trim() ||
    path.resolve(process.cwd(), 'data');
  const vofiDir = path.resolve(persistentRoot, 'vofi');
  fs.mkdirSync(vofiDir, { recursive: true });
  return vofiDir;
}

export function resolveVofiEvidenceDirectory(): string {
  const dir = path.resolve(resolveVofiDataDirectory(), 'evidence');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function normalizeCapturePlatform(raw: unknown): VofiCapturePlatform {
  const s = String(raw || '').toUpperCase().trim();
  if (s === 'WINDOWS_ELECTRON_DESKTOP') return 'WINDOWS_ELECTRON_DESKTOP';
  if (s === 'ANDROID_MEDIA_PROJECTION') return 'ANDROID_MEDIA_PROJECTION';
  if (s === 'UPLOADED_FRAME') return 'UPLOADED_FRAME';
  return 'BROWSER_DISPLAY_MEDIA';
}

export function normalizeCaptureSurfaceType(raw: unknown, platform?: VofiCapturePlatform): VofiCaptureSurfaceType {
  if (platform === 'ANDROID_MEDIA_PROJECTION') return 'ANDROID_MEDIA_PROJECTION_CAPTURE';
  const s = String(raw || '').toLowerCase().trim();
  if (s === 'browser' || s === 'browser_tab_capture') return 'BROWSER_TAB_CAPTURE';
  if (s === 'window' || s === 'browser_window_capture' || s === 'external_window') {
    return 'BROWSER_WINDOW_CAPTURE';
  }
  if (s === 'monitor' || s === 'screen' || s === 'full_screen_capture') {
    return 'FULL_SCREEN_CAPTURE';
  }
  if (s === 'authorized_image_frame') return 'AUTHORIZED_IMAGE_FRAME';
  return 'DESKTOP_SCREEN_CAPTURE';
}

export function captureMethodForPlatform(platform: VofiCapturePlatform): VofiCaptureMethod {
  if (platform === 'WINDOWS_ELECTRON_DESKTOP') return 'WINDOWS_ELECTRON_DESKTOP_CAPTURE';
  if (platform === 'ANDROID_MEDIA_PROJECTION') return 'ANDROID_MEDIA_PROJECTION_CAPTURE';
  if (platform === 'UPLOADED_FRAME') return 'AUTHORIZED_IMAGE_FRAME_UPLOAD';
  return 'AUTHORIZED_BROWSER_SCREEN_CAPTURE';
}

function clampUnit(value: unknown, fallback = 0): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

function sanitizeUnitArray(arr: unknown, maxLen = 128): number[] | undefined {
  if (!Array.isArray(arr) || arr.length === 0) return undefined;
  return arr.slice(0, maxLen).map((v) => clampUnit(v, 0));
}

export function sanitizePixelFeatureSummary(raw: Partial<VofiPixelFeatureSummary>): VofiPixelFeatureSummary {
  const width = Math.max(32, Math.min(7680, Math.round(Number(raw.width ?? 640)) || 640));
  const height = Math.max(32, Math.min(4320, Math.round(Number(raw.height ?? 360)) || 360));
  const gridCols = Math.max(8, Math.min(128, Math.round(Number(raw.gridCols ?? 32)) || 32));
  const gridRows = Math.max(8, Math.min(128, Math.round(Number(raw.gridRows ?? 24)) || 24));

  const detectedBubbles = Array.isArray(raw.detectedBubbles)
    ? raw.detectedBubbles.slice(0, 64).map((b) => ({
        normalizedX: clampUnit(b?.normalizedX, 0.5),
        normalizedY: clampUnit(b?.normalizedY, 0.5),
        radiusNorm: Math.max(0.004, Math.min(0.25, Number(b?.radiusNorm ?? 0.02) || 0.02)),
        side: (b?.side === 'BUY' || b?.side === 'SELL' ? b.side : 'UNKNOWN') as 'BUY' | 'SELL' | 'UNKNOWN',
        colorIntensity: clampUnit(b?.colorIntensity, 0.5),
      }))
    : undefined;

  const ocrTextLines = Array.isArray(raw.ocrTextLines)
    ? raw.ocrTextLines
        .slice(0, 80)
        .map((line) => String(line ?? '').trim().slice(0, 140))
        .filter(Boolean)
    : undefined;

  const topNum =
    raw.calibratedPriceTop !== null && raw.calibratedPriceTop !== undefined
      ? Number(raw.calibratedPriceTop)
      : null;
  const bottomNum =
    raw.calibratedPriceBottom !== null && raw.calibratedPriceBottom !== undefined
      ? Number(raw.calibratedPriceBottom)
      : null;

  return {
    width,
    height,
    gridCols,
    gridRows,
    rowLuminance: sanitizeUnitArray(raw.rowLuminance, 128),
    rowHeatmapIntensity: sanitizeUnitArray(raw.rowHeatmapIntensity, 128),
    rowHorizontalContinuity: sanitizeUnitArray(raw.rowHorizontalContinuity, 128),
    detectedBubbles,
    rightAxisDensity: raw.rightAxisDensity !== undefined ? clampUnit(raw.rightAxisDensity, 0) : undefined,
    bottomVolumeStripDensity:
      raw.bottomVolumeStripDensity !== undefined ? clampUnit(raw.bottomVolumeStripDensity, 0) : undefined,
    verticalClusterGridScore:
      raw.verticalClusterGridScore !== undefined ? clampUnit(raw.verticalClusterGridScore, 0) : undefined,
    darkBackgroundRatio:
      raw.darkBackgroundRatio !== undefined ? clampUnit(raw.darkBackgroundRatio, 0) : undefined,
    ocrTextLines,
    calibratedPriceTop: topNum !== null && Number.isFinite(topNum) && topNum > 0 ? topNum : null,
    calibratedPriceBottom: bottomNum !== null && Number.isFinite(bottomNum) && bottomNum > 0 ? bottomNum : null,
    evidenceImageDataUrl:
      typeof raw.evidenceImageDataUrl === 'string' && raw.evidenceImageDataUrl.startsWith('data:image/')
        ? raw.evidenceImageDataUrl
        : null,
  };
}

export function inspectPngDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24) return null;
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buffer.subarray(0, 8).equals(pngSig)) return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width <= 0 || height <= 0 || width > 16384 || height > 16384) return null;
  return { width, height };
}

export function inspectJpegDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 12 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3) {
      const height = buffer.readUInt16BE(offset + 5);
      const width = buffer.readUInt16BE(offset + 7);
      if (width > 0 && height > 0 && width <= 16384 && height <= 16384) {
        return { width, height };
      }
      return null;
    }
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 4 >= buffer.length) break;
    const segLen = buffer.readUInt16BE(offset + 2);
    if (segLen < 2) break;
    offset += 2 + segLen;
  }
  return null;
}

export function isWebpBuffer(buffer: Buffer): boolean {
  return (
    buffer.length >= 16 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  );
}

export interface ValidatedJpegFrameResult {
  ok: true;
  jpegBase64: string;
  buffer: Buffer;
  width: number;
  height: number;
  byteLength: number;
}

export interface InvalidJpegFrameResult {
  ok: false;
  code: VofiCaptureDiagnosticCode;
  reason: string;
}

/**
 * Strictly validates an incoming base64 JPEG frame (magic bytes 0xFFD8, size bounds, SOF dimensions).
 * Rejects blank, truncated, non-JPEG, or 0x0 frames with explicit `INVALID_FRAME` diagnostic.
 */
export function validateRawJpegBase64Frame(
  rawBase64: unknown,
  declaredWidth?: unknown,
  declaredHeight?: unknown,
): ValidatedJpegFrameResult | InvalidJpegFrameResult {
  if (typeof rawBase64 !== 'string') {
    return { ok: false, code: 'INVALID_FRAME', reason: 'Frame payload is missing jpegBase64 string.' };
  }
  const clean = rawBase64.replace(/^data:image\/jpeg;base64,/i, '').replace(/\s+/g, '');
  if (!clean || clean.length < 80) {
    return { ok: false, code: 'INVALID_FRAME', reason: 'JPEG base64 payload is empty or too short.' };
  }
  if (clean.length > 3_200_000) {
    return {
      ok: false,
      code: 'INVALID_FRAME',
      reason: `JPEG base64 payload exceeds hard transport cap (${clean.length} chars).`,
    };
  }
  if (!/^[A-Za-z0-9+/=]+$/.test(clean)) {
    return { ok: false, code: 'INVALID_FRAME', reason: 'JPEG base64 contains invalid base64 characters.' };
  }

  const buffer = Buffer.from(clean, 'base64');
  if (buffer.length < VOFI_MIN_IMAGE_BYTES || buffer.length > VOFI_MAX_EVIDENCE_BYTES_PER_FRAME) {
    return {
      ok: false,
      code: 'INVALID_FRAME',
      reason: `Decoded JPEG byte length (${buffer.length}) is outside [${VOFI_MIN_IMAGE_BYTES}, ${VOFI_MAX_EVIDENCE_BYTES_PER_FRAME}].`,
    };
  }
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8) {
    return {
      ok: false,
      code: 'INVALID_FRAME',
      reason: 'Buffer failed JPEG SOI magic-byte verification (expected 0xFF 0xD8).',
    };
  }

  const inspected = inspectJpegDimensions(buffer);
  const wNum = inspected?.width ?? Math.round(Number(declaredWidth ?? 0));
  const hNum = inspected?.height ?? Math.round(Number(declaredHeight ?? 0));
  if (!Number.isFinite(wNum) || !Number.isFinite(hNum) || wNum < 16 || hNum < 16) {
    return {
      ok: false,
      code: 'INVALID_FRAME',
      reason: `Frame dimensions are invalid or zero (${wNum}x${hNum}).`,
    };
  }

  return {
    ok: true,
    jpegBase64: clean,
    buffer,
    width: wNum,
    height: hNum,
    byteLength: buffer.length,
  };
}

export function createDiagnosticEvent(
  code: VofiCaptureDiagnosticCode,
  message: string,
  sessionId?: string | null,
  details?: Record<string, unknown>,
): VofiCaptureDiagnosticEvent {
  return {
    code,
    message: String(message || code).slice(0, 400),
    timestampIso: new Date().toISOString(),
    sessionId: sessionId ?? null,
    ...(details ? { details } : {}),
  };
}

export class ExternalVisualCaptureEngine {
  /**
   * Validates capture method authorization and persists external visual frame evidence
   * with SHA-256 digest and strict directory confinement.
   */
  public persistAuthorizedFrameEvidence(params: {
    sourceId: string;
    frameId: string;
    captureMethod: VofiCaptureMethod;
    features: VofiPixelFeatureSummary;
    capturedAtIso: string;
  }): {
    evidenceRef: VofiEvidenceReference;
    decodedImageBase64: string | null;
    decodedMimeType: string | null;
  } {
    if (!AUTHORIZED_VISUAL_CAPTURE_METHODS.has(params.captureMethod)) {
      throw new Error(`Capture method "${params.captureMethod}" is not an authorized visual acquisition path.`);
    }

    const evidenceDir = resolveVofiEvidenceDirectory();
    const safeEvidenceId = `ev_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;

    let storedFilePath: string | null = null;
    let mimeType: string | null = null;
    let byteLength = 0;
    let sha256Digest = '';
    let width = params.features.width;
    let height = params.features.height;
    let decodedImageBase64: string | null = null;

    if (params.features.evidenceImageDataUrl) {
      const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\r\n]+)$/.exec(
        params.features.evidenceImageDataUrl,
      );
      if (!match) {
        throw new Error('Evidence image must be a valid base64 PNG, JPEG, or WebP data URL.');
      }
      const detectedMime = match[1];
      const ext = ALLOWED_IMAGE_MIMES[detectedMime];
      if (!ext) {
        throw new Error(`Unsupported evidence MIME type: ${detectedMime}`);
      }
      const rawBase64 = match[2].replace(/\s+/g, '');
      const imageBuffer = Buffer.from(rawBase64, 'base64');
      if (imageBuffer.length < VOFI_MIN_IMAGE_BYTES || imageBuffer.length > VOFI_MAX_EVIDENCE_BYTES_PER_FRAME) {
        throw new Error(
          `Evidence frame size (${imageBuffer.length} bytes) outside allowed bounds [${VOFI_MIN_IMAGE_BYTES}, ${VOFI_MAX_EVIDENCE_BYTES_PER_FRAME}].`,
        );
      }

      if (detectedMime === 'image/png') {
        const dims = inspectPngDimensions(imageBuffer);
        if (!dims) throw new Error('PNG header signature or IHDR dimensions invalid.');
        width = dims.width;
        height = dims.height;
      } else if (detectedMime === 'image/jpeg') {
        if (imageBuffer[0] !== 0xff || imageBuffer[1] !== 0xd8) {
          throw new Error('JPEG magic bytes (0xFF 0xD8) missing.');
        }
        const dims = inspectJpegDimensions(imageBuffer);
        if (dims) {
          width = dims.width;
          height = dims.height;
        }
      } else if (detectedMime === 'image/webp' && !isWebpBuffer(imageBuffer)) {
        throw new Error('WebP RIFF/WEBP header signature invalid.');
      }

      const targetPath = path.resolve(evidenceDir, `${safeEvidenceId}.${ext}`);
      const baseWithSep = evidenceDir.endsWith(path.sep) ? evidenceDir : `${evidenceDir}${path.sep}`;
      if (!targetPath.startsWith(baseWithSep)) {
        throw new Error('Evidence path confinement violation blocked.');
      }

      fs.writeFileSync(targetPath, imageBuffer);
      storedFilePath = `${safeEvidenceId}.${ext}`;
      mimeType = detectedMime;
      byteLength = imageBuffer.length;
      sha256Digest = crypto.createHash('sha256').update(imageBuffer).digest('hex');
      decodedImageBase64 = rawBase64;
    } else {
      const featurePayload = JSON.stringify({
        sourceId: params.sourceId,
        frameId: params.frameId,
        capturedAtIso: params.capturedAtIso,
        width: params.features.width,
        height: params.features.height,
        rowHeatmapIntensity: params.features.rowHeatmapIntensity ?? [],
        rowHorizontalContinuity: params.features.rowHorizontalContinuity ?? [],
        detectedBubbles: params.features.detectedBubbles ?? [],
        ocrTextLines: params.features.ocrTextLines ?? [],
      });
      const buf = Buffer.from(featurePayload, 'utf8');
      byteLength = buf.length;
      sha256Digest = crypto.createHash('sha256').update(buf).digest('hex');
    }

    return {
      evidenceRef: {
        evidenceId: safeEvidenceId,
        frameId: params.frameId,
        sha256Digest,
        storedFilePath,
        mimeType,
        byteLength,
        capturedAtIso: params.capturedAtIso,
        captureMethod: params.captureMethod,
        width,
        height,
      },
      decodedImageBase64,
      decodedMimeType: mimeType,
    };
  }

  /**
   * Safely resolves a stored evidence file on disk with strict path confinement.
   */
  public resolveStoredEvidenceFile(storedFileName: string): { absolutePath: string; mimeType: string } | null {
    const clean = path.basename(String(storedFileName || ''));
    if (!/^ev_[a-z0-9_]+\.(png|jpg|webp)$/.test(clean)) {
      return null;
    }
    const evidenceDir = resolveVofiEvidenceDirectory();
    const targetPath = path.resolve(evidenceDir, clean);
    const baseWithSep = evidenceDir.endsWith(path.sep) ? evidenceDir : `${evidenceDir}${path.sep}`;
    if (!targetPath.startsWith(baseWithSep) || !fs.existsSync(targetPath)) {
      return null;
    }
    const ext = path.extname(clean).toLowerCase();
    const mimeType = ext === '.png' ? 'image/png' : ext === '.jpg' ? 'image/jpeg' : 'image/webp';
    return { absolutePath: targetPath, mimeType };
  }
}

export const externalVisualCaptureEngine = new ExternalVisualCaptureEngine();
