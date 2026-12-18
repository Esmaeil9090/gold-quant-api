/**
 * @file src/services/vofi/youtubeVisualAcquisitionEngine.ts
 * @description YouTubeVisualAcquisitionEngine for GDF VOFI.
 *
 * CRITICAL INVARIANTS:
 * 1. Embedded YouTube iframes (`youtube-nocookie.com/embed/...`) are cross-origin isolated.
 *    Browser JavaScript CANNOT read pixels from an embedded YouTube iframe.
 * 2. Playback availability (`playbackAvailable: true`) is STRICTLY separated from visual frame
 *    acquisition (`visualAnalysisAvailable: true`). A stream playing in an embedded iframe WITHOUT
 *    an active authorized capture method MUST resolve to `EMBEDDED_PLAYBACK_ONLY`.
 * 3. Evidence files are validated (MIME allowlist, size limit, safe IDs) and stored with strict
 *    `path.resolve` + `path.sep` directory confinement.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  VofiCaptureMethod,
  VofiEvidenceReference,
  VofiPixelFeatureSummary,
  VofiSourceKind,
  VofiVisibilityAndAcquisitionState,
} from '../../contracts/vofiContracts.js';

export const VOFI_MAX_EVIDENCE_BYTES_PER_FRAME = 4_000_000; // 4 MB hard cap

const ALLOWED_IMAGE_MIMES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

export const AUTHORIZED_VISUAL_CAPTURE_METHODS = new Set<VofiCaptureMethod>([
  'AUTHORIZED_BROWSER_SCREEN_CAPTURE',
  'USER_AUTHORIZED_LOCAL_CAPTURE',
  'CREATOR_AUTHORIZED_VISUAL_FEED',
  'USER_UPLOADED_RECORDING',
  'AUTHORIZED_VIDEO_PROCESSING_INPUT',
  'AUTHORIZED_IMAGE_FRAME_UPLOAD',
]);

export interface VisibilityResolutionInput {
  sourceKind: VofiSourceKind;
  hasEmbeddableVideoId: boolean;
  captureMethod: VofiCaptureMethod;
  framesIngested: number;
  hasHistoricalSession?: boolean;
}

export interface VisibilityResolutionResult {
  visibilityState: VofiVisibilityAndAcquisitionState;
  playbackAvailable: boolean;
  visualAnalysisAvailable: boolean;
  acquisitionLimitationReason: string | null;
  supportedAcquisitionGuidanceEn: string;
}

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

/**
 * Strictly separates Playback Availability from Visual Analysis Availability.
 * NEVER marks an embedded YouTube player as `VISUAL_ANALYSIS_ACTIVE` unless an authorized
 * capture method is actually providing frames.
 */
export function resolveVisibilityAndAcquisitionState(
  input: VisibilityResolutionInput,
): VisibilityResolutionResult {
  const playbackAvailable =
    input.hasEmbeddableVideoId || input.sourceKind === 'USER_UPLOADED_VIDEO';
  const isAuthorizedCapture = AUTHORIZED_VISUAL_CAPTURE_METHODS.has(input.captureMethod);

  // Case 1: Active authorized visual frame acquisition
  if (isAuthorizedCapture && input.framesIngested > 0) {
    return {
      visibilityState: 'VISUAL_ANALYSIS_ACTIVE',
      playbackAvailable,
      visualAnalysisAvailable: true,
      acquisitionLimitationReason: null,
      supportedAcquisitionGuidanceEn: `Authorized visual frame acquisition active via ${input.captureMethod}.`,
    };
  }

  // Case 2: Eligible historical recording / uploaded file ready for frame sampling
  if (
    input.sourceKind === 'USER_UPLOADED_VIDEO' ||
    input.hasHistoricalSession ||
    input.captureMethod === 'USER_UPLOADED_RECORDING' ||
    input.captureMethod === 'AUTHORIZED_VIDEO_PROCESSING_INPUT'
  ) {
    return {
      visibilityState: 'HISTORICAL_RECORDING_READY',
      playbackAvailable,
      visualAnalysisAvailable: false,
      acquisitionLimitationReason:
        'Historical recording registered. Sample authorized frames in the Historical Recordings tab or ingest frames via authorized capture to produce visual observations.',
      supportedAcquisitionGuidanceEn:
        'Load the local/authorized recording in Historical Recordings to extract timestamped frames and replay events.',
    };
  }

  // Case 3: Embedded YouTube playback works, but cross-origin iframe does NOT expose video frames
  if (playbackAvailable) {
    return {
      visibilityState: 'EMBEDDED_PLAYBACK_ONLY',
      playbackAvailable: true,
      visualAnalysisAvailable: false,
      acquisitionLimitationReason:
        'Playback available via official YouTube embed, but visual frame analysis is UNAVAILABLE: browser security isolates cross-origin YouTube iframes and blocks direct pixel extraction. Start Authorized Browser Screen Capture (getDisplayMedia), upload an authorized recording, or connect a creator-authorized frame feed.',
      supportedAcquisitionGuidanceEn:
        'Click "Start Authorized Screen Capture" in Visual Recognition to grant browser tab/window capture permission, or analyze an eligible recording in Historical Recordings.',
    };
  }

  // Case 4: Channel or metadata-only source without playable video ID
  return {
    visibilityState: 'METADATA_ONLY',
    playbackAvailable: false,
    visualAnalysisAvailable: false,
    acquisitionLimitationReason:
      'Metadata-only YouTube channel or unresolved source. Register a specific live broadcast or recording video ID for embedded playback, then authorize a supported visual capture method.',
    supportedAcquisitionGuidanceEn:
      'Register a specific YouTube video ID from this channel to enable playback and authorized visual capture.',
  };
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

/**
 * Validates and sanitizes an authorized pixel feature summary submitted from browser canvas
 * screen capture, local video frame sampling, or creator-authorized ingestion.
 */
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

/**
 * Inspects PNG header dimensions if buffer is a valid PNG (signature + IHDR).
 */
function inspectPngDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24) return null;
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buffer.subarray(0, 8).equals(pngSig)) return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width <= 0 || height <= 0 || width > 16384 || height > 16384) return null;
  return { width, height };
}

function inspectJpegDimensions(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 12 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    // SOF0..SOF3 (baseline / progressive / lossless)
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

export class YouTubeVisualAcquisitionEngine {
  /**
   * Validates capture method authorization and persists visual evidence with SHA-256 digest
   * and strict directory confinement.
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
      throw new Error(
        `Capture method "${params.captureMethod}" is not an authorized visual acquisition path. ` +
          'Embedded YouTube iframes cannot supply frames directly.',
      );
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
      if (imageBuffer.length === 0 || imageBuffer.length > VOFI_MAX_EVIDENCE_BYTES_PER_FRAME) {
        throw new Error(
          `Evidence frame exceeds hard size cap (${VOFI_MAX_EVIDENCE_BYTES_PER_FRAME} bytes) or is empty.`,
        );
      }

      if (detectedMime === 'image/png') {
        const dims = inspectPngDimensions(imageBuffer);
        if (dims) {
          width = dims.width;
          height = dims.height;
        }
      } else if (detectedMime === 'image/jpeg') {
        const dims = inspectJpegDimensions(imageBuffer);
        if (dims) {
          width = dims.width;
          height = dims.height;
        }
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
      // Feature-only authorized evidence (store canonical JSON digest without inventing image bytes)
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
    const mimeType =
      ext === '.png' ? 'image/png' : ext === '.jpg' ? 'image/jpeg' : 'image/webp';
    return { absolutePath: targetPath, mimeType };
  }
}

export const youtubeVisualAcquisitionEngine = new YouTubeVisualAcquisitionEngine();
