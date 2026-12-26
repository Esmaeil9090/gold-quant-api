/**
 * @file src/services/vofi/vofiOrchestratorService.ts
 * @description Platform-Agnostic External Visual Capture Orchestrator, 6-Stage Pipeline Coordinator,
 * Independent GDF Validator & Pending Review / Manual Approval Gateway.
 *
 * ARCHITECTURAL GUARANTEES:
 * - Zero YouTube-specific source registration, embed player, or discovery dependencies.
 * - On-demand capture sessions auto-created when user starts capturing (Windows Electron desktop,
 *   Browser getDisplayMedia, Native Android MediaProjection, or uploaded external frame).
 * - Every observation is tagged `USER_PROVIDED_EXTERNAL_DATA` and enters `PENDING_REVIEW`
 *   behind the mandatory manual approval gate.
 * - Strict separation of Direct Visual Evidence, OCR Text, and Inferred Interpretation.
 * - Strict OBSERVATION-ONLY scientific integration: `productionMathMutated` is ALWAYS false.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Candle } from '../../contracts/quantContracts.js';
import type {
  ExternalCaptureSessionRecord,
  GdfSupportedAsset,
  VofiCaptureDiagnosticCode,
  VofiCaptureMetadata,
  VofiCaptureMethod,
  VofiCapturePlatform,
  VofiCaptureSurfaceType,
  VofiEvidenceReference,
  VofiExternalVisualObservationLayerSnapshot,
  VofiGdfIngestionGatewayRecord,
  VofiGdfVisualIngestionGatewaySnapshot,
  VofiGeminiLiveConnectionState,
  VofiGeminiLiveStructuredObservation,
  VofiLatestFrameSnapshot,
  VofiNormalizedObservation,
  VofiObservationReviewStatus,
  VofiObservatorySnapshot,
  VofiPixelFeatureSummary,
  VofiPlatformProfileId,
  VofiPlatformRecognitionResult,
  VofiQuarantinedObservation,
  VofiResearchApprovalAuditEntry,
  VofiScientificResearchSummary,
  VofiSixStagePipelineTrace,
  VofiSystemLimits,
} from '../../contracts/vofiContracts.js';
import { getLatestWaterfallSnapshot } from '../realDataWaterfall.js';
import {
  createDiagnosticEvent,
  normalizeCapturePlatform,
  normalizeCaptureSurfaceType,
  resolveVofiDataDirectory,
  VOFI_MAX_EVIDENCE_BYTES_PER_FRAME,
} from './externalVisualCapture.js';
import {
  GEMINI_LIVE_MODEL,
  isGeminiLiveConfigured,
  type ValidatedGeminiLivePayload,
} from './geminiLiveVisualBroker.js';
import { platformRecognitionEngine } from './platformRecognitionEngine.js';
import {
  normalizeSupportedChartAsset,
  runSixStagePipelineForGeminiLiveObservation,
  runSixStagePipelineForUploadedFrame,
  USER_PROVIDED_EXTERNAL_DATA_TAG,
} from './visualObservationPipeline.js';
import { visualEventReconstructionEngine } from './visualEventReconstructionEngine.js';

export const DEFAULT_VOFI_LIMITS: VofiSystemLimits = {
  maxConcurrentVisualStreams: 4,
  maxFpsPerStream: 1,
  maxStoredObservations: 5000,
  maxEvidenceBytesPerFrame: VOFI_MAX_EVIDENCE_BYTES_PER_FRAME,
  maxRetainedEvidenceFiles: 500,
};

interface PersistedExternalCaptureStore {
  schemaVersion: 'VOFI-2.0.0-EXTERNAL-CAPTURE';
  updatedAtIso: string;
  captureSessions: ExternalCaptureSessionRecord[];
  observations: VofiNormalizedObservation[];
  geminiLiveObservations: VofiGeminiLiveStructuredObservation[];
  gdfIngestionGatewayRecords: VofiGdfIngestionGatewayRecord[];
  quarantinedObservations: VofiQuarantinedObservation[];
  evidenceArchive: VofiEvidenceReference[];
  latestFrameBySession?: Record<string, VofiLatestFrameSnapshot>;
}

export interface IngestExternalFrameRequest {
  sessionId?: string | null;
  targetLabel?: string;
  capturePlatform?: VofiCapturePlatform;
  captureMethod?: VofiCaptureMethod;
  declaredInstrument?: string | null;
  declaredVenue?: string | null;
  preferredPlatformProfile?: VofiPlatformProfileId | 'AUTO';
  capturedAtIso?: string;
  enableVisionOcr?: boolean;
  modelVersion?: string;
  features: Partial<VofiPixelFeatureSummary>;
  referenceGdfCandles?: Candle[];
}

export interface IngestExternalFrameResult {
  session: ExternalCaptureSessionRecord;
  recognition: VofiPlatformRecognitionResult;
  observations: VofiNormalizedObservation[];
  evidenceRef: VofiEvidenceReference;
  pipelineStages: VofiSixStagePipelineTrace;
  processingLatencyMs: number;
}

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function inferGdfAssetFromInstrument(instrument: string | null): 'GOLD' | 'BTC' {
  const up = String(instrument || '').toUpperCase();
  if (up.includes('BTC') || up.includes('BITCOIN') || up.includes('XBT')) {
    return 'BTC';
  }
  return 'GOLD';
}

function computeSpearmanRankIc(xs: number[], ys: number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 5) return null;

  const rank = (arr: number[]): number[] => {
    const indexed = arr.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
    const ranks = new Array<number>(arr.length).fill(0);
    for (let i = 0; i < indexed.length; i++) {
      ranks[indexed[i].i] = i + 1;
    }
    return ranks;
  };

  const rx = rank(xs.slice(0, n));
  const ry = rank(ys.slice(0, n));
  const meanX = rx.reduce((a, b) => a + b, 0) / n;
  const meanY = ry.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < n; i++) {
    const dx = rx[i] - meanX;
    const dy = ry[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  if (denX <= 0 || denY <= 0) return null;
  return Number((num / Math.sqrt(denX * denY)).toFixed(4));
}

export class VofiOrchestratorService {
  private readonly captureSessions = new Map<string, ExternalCaptureSessionRecord>();
  private readonly observations: VofiNormalizedObservation[] = [];
  private readonly geminiLiveObservations: VofiGeminiLiveStructuredObservation[] = [];
  private readonly gdfIngestionGatewayRecords: VofiGdfIngestionGatewayRecord[] = [];
  private readonly quarantinedObservations: VofiQuarantinedObservation[] = [];
  private readonly evidenceArchive: VofiEvidenceReference[] = [];
  private readonly latestFrameBySession = new Map<string, VofiLatestFrameSnapshot>();
  private readonly limits: VofiSystemLimits = { ...DEFAULT_VOFI_LIMITS };
  private readonly storeFilePath: string;
  private readonly jsonlFilePath: string;
  private readonly liveJsonlFilePath: string;
  private readonly gatewayJsonlFilePath: string;
  private readonly persistEnabled: boolean;

  constructor(options?: { customDataDir?: string; persistEnabled?: boolean }) {
    this.persistEnabled = options?.persistEnabled !== false;
    const baseDir = options?.customDataDir
      ? path.resolve(options.customDataDir)
      : resolveVofiDataDirectory();
    if (this.persistEnabled) {
      fs.mkdirSync(baseDir, { recursive: true });
    }
    this.storeFilePath = path.resolve(baseDir, 'vofi_store.json');
    this.jsonlFilePath = path.resolve(baseDir, 'vofi_observations.jsonl');
    this.liveJsonlFilePath = path.resolve(baseDir, 'vofi_gemini_live_observations.jsonl');
    this.gatewayJsonlFilePath = path.resolve(baseDir, 'vofi_ingestion_gateway.jsonl');
    if (this.persistEnabled) {
      this.loadFromDisk();
    }
  }

  private loadFromDisk(): void {
    try {
      if (!fs.existsSync(this.storeFilePath)) return;
      const raw = fs.readFileSync(this.storeFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedExternalCaptureStore>;

      if (Array.isArray(parsed.captureSessions)) {
        for (const sess of parsed.captureSessions) {
          if (!sess?.sessionId) continue;
          this.captureSessions.set(sess.sessionId, {
            ...sess,
            geminiLiveState: 'DISCONNECTED',
            state: sess.state === 'ACTIVE' ? 'STOPPED' : sess.state || 'STOPPED',
            researchApproved: Boolean(sess.researchApproved),
            researchApprovalHistory: Array.isArray(sess.researchApprovalHistory)
              ? sess.researchApprovalHistory
              : [],
          });
        }
      }

      if (Array.isArray(parsed.observations)) {
        for (const rawObs of parsed.observations.slice(-this.limits.maxStoredObservations)) {
          const obs = {
            ...rawObs,
            dataOriginTag: USER_PROVIDED_EXTERNAL_DATA_TAG,
          } as VofiNormalizedObservation;
          this.observations.push(obs);
        }
      }

      if (Array.isArray(parsed.geminiLiveObservations)) {
        for (const rawObs of parsed.geminiLiveObservations.slice(-this.limits.maxStoredObservations)) {
          const obs = {
            ...rawObs,
            dataOriginTag: USER_PROVIDED_EXTERNAL_DATA_TAG,
            directVisualEvidence: Array.isArray(rawObs.directVisualEvidence)
              ? rawObs.directVisualEvidence
              : rawObs.epistemicSeparation?.directlyObservedVisual || [],
            ocrText: Array.isArray(rawObs.ocrText)
              ? rawObs.ocrText
              : rawObs.epistemicSeparation?.ocrOrCvExtracted || [],
            inferredInterpretation: Array.isArray(rawObs.inferredInterpretation)
              ? rawObs.inferredInterpretation
              : rawObs.epistemicSeparation?.inferredMarketInterpretation || [],
            targetLabel: rawObs.targetLabel || 'External Capture Target',
            capturePlatform: normalizeCapturePlatform(rawObs.capturePlatform),
            reviewStatus: rawObs.reviewStatus || (rawObs.ingestedToGdfGateway ? 'APPROVED' : 'PENDING_REVIEW'),
          } as VofiGeminiLiveStructuredObservation;
          this.geminiLiveObservations.push(obs);
        }
      }

      if (Array.isArray(parsed.gdfIngestionGatewayRecords)) {
        for (const rec of parsed.gdfIngestionGatewayRecords.slice(-this.limits.maxStoredObservations)) {
          this.gdfIngestionGatewayRecords.push({
            ...rec,
            dataOriginTag: USER_PROVIDED_EXTERNAL_DATA_TAG,
            directVisualEvidence: Array.isArray(rec.directVisualEvidence)
              ? rec.directVisualEvidence
              : rec.epistemicSeparation?.directlyObservedVisual || [],
            ocrText: Array.isArray(rec.ocrText)
              ? rec.ocrText
              : rec.epistemicSeparation?.ocrOrCvExtracted || [],
            inferredInterpretation: Array.isArray(rec.inferredInterpretation)
              ? rec.inferredInterpretation
              : rec.epistemicSeparation?.inferredMarketInterpretation || [],
          });
        }
      }

      if (Array.isArray(parsed.quarantinedObservations)) {
        this.quarantinedObservations.push(...parsed.quarantinedObservations.slice(-500));
      }

      if (Array.isArray(parsed.evidenceArchive)) {
        this.evidenceArchive.push(...parsed.evidenceArchive.slice(-this.limits.maxRetainedEvidenceFiles));
      }

      if (parsed.latestFrameBySession && typeof parsed.latestFrameBySession === 'object') {
        for (const [sid, snap] of Object.entries(parsed.latestFrameBySession)) {
          if (sid && snap?.evidenceRef) {
            this.latestFrameBySession.set(sid, snap);
          }
        }
      }
    } catch {
      // Non-fatal: start fresh if previous store file was incompatible
    }
  }

  private saveToDisk(): void {
    if (!this.persistEnabled) return;
    try {
      const latestObj: Record<string, VofiLatestFrameSnapshot> = {};
      for (const [k, v] of this.latestFrameBySession.entries()) {
        latestObj[k] = v;
      }
      const payload: PersistedExternalCaptureStore = {
        schemaVersion: 'VOFI-2.0.0-EXTERNAL-CAPTURE',
        updatedAtIso: new Date().toISOString(),
        captureSessions: Array.from(this.captureSessions.values()).slice(-100),
        observations: this.observations.slice(-this.limits.maxStoredObservations),
        geminiLiveObservations: this.geminiLiveObservations.slice(-this.limits.maxStoredObservations),
        gdfIngestionGatewayRecords: this.gdfIngestionGatewayRecords.slice(-this.limits.maxStoredObservations),
        quarantinedObservations: this.quarantinedObservations.slice(-500),
        evidenceArchive: this.evidenceArchive.slice(-this.limits.maxRetainedEvidenceFiles),
        latestFrameBySession: latestObj,
      };
      const tmpPath = `${this.storeFilePath}.tmp_${process.pid}_${Date.now()}`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.storeFilePath);
    } catch {
      // Swallow disk write failure without crashing live capture
    }
  }

  private appendGeminiLiveObservationJsonl(item: VofiGeminiLiveStructuredObservation): void {
    if (!this.persistEnabled) return;
    try {
      fs.appendFileSync(this.liveJsonlFilePath, JSON.stringify(item) + '\n', 'utf8');
    } catch {
      // Non-fatal
    }
  }

  private appendGatewayRecordJsonl(item: VofiGdfIngestionGatewayRecord): void {
    if (!this.persistEnabled) return;
    try {
      fs.appendFileSync(this.gatewayJsonlFilePath, JSON.stringify(item) + '\n', 'utf8');
    } catch {
      // Non-fatal
    }
  }

  private appendObservationsJsonl(items: VofiNormalizedObservation[]): void {
    if (!this.persistEnabled || items.length === 0) return;
    try {
      const lines = items.map((item) => JSON.stringify(item)).join('\n') + '\n';
      fs.appendFileSync(this.jsonlFilePath, lines, 'utf8');
    } catch {
      // Non-fatal
    }
  }

  /**
   * Ensures an on-demand external capture session exists without requiring any prior
   * YouTube or manual source registration gate.
   */
  public ensureExternalCaptureSession(params?: {
    sessionId?: string | null;
    targetLabel?: string;
    capturePlatform?: VofiCapturePlatform;
    surfaceType?: VofiCaptureSurfaceType;
    declaredInstrument?: string | null;
    declaredVenue?: string | null;
    selectedChartAsset?: GdfSupportedAsset;
    preferredPlatformProfile?: VofiPlatformProfileId | 'AUTO';
  }): ExternalCaptureSessionRecord {
    const cleanId =
      typeof params?.sessionId === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(params.sessionId.trim())
        ? params.sessionId.trim()
        : '';

    if (cleanId && this.captureSessions.has(cleanId)) {
      const existing = this.captureSessions.get(cleanId)!;
      if (params?.targetLabel && params.targetLabel.trim()) {
        existing.targetLabel = params.targetLabel.trim().slice(0, 120);
      }
      if (params?.capturePlatform) {
        existing.capturePlatform = normalizeCapturePlatform(params.capturePlatform);
      }
      if (params?.surfaceType) {
        existing.surfaceType = normalizeCaptureSurfaceType(params.surfaceType, existing.capturePlatform);
      }
      if (params?.declaredInstrument !== undefined) {
        existing.declaredInstrument = params.declaredInstrument?.trim().slice(0, 32) || null;
      }
      if (params?.declaredVenue !== undefined) {
        existing.declaredVenue = params.declaredVenue?.trim().slice(0, 32) || null;
      }
      if (params?.preferredPlatformProfile) {
        existing.preferredPlatformProfile = params.preferredPlatformProfile;
      }
      existing.updatedAtIso = new Date().toISOString();
      this.saveToDisk();
      return existing;
    }

    const nowIso = new Date().toISOString();
    const sessionId = cleanId || makeId('ext_cap');
    const capturePlatform = normalizeCapturePlatform(params?.capturePlatform);
    const surfaceType = normalizeCaptureSurfaceType(params?.surfaceType, capturePlatform);
    const targetLabel =
      typeof params?.targetLabel === 'string' && params.targetLabel.trim()
        ? params.targetLabel.trim().slice(0, 120)
        : capturePlatform === 'WINDOWS_ELECTRON_DESKTOP'
          ? 'Windows Desktop Window / Display'
          : capturePlatform === 'ANDROID_MEDIA_PROJECTION'
            ? 'Android Screen Capture (MediaProjection)'
            : 'Browser Display / Window Capture';

    const record: ExternalCaptureSessionRecord = {
      sessionId,
      targetLabel,
      capturePlatform,
      surfaceType,
      declaredInstrument: params?.declaredInstrument?.trim().slice(0, 32) || 'XAUUSD / GC',
      declaredVenue: params?.declaredVenue?.trim().slice(0, 32) || null,
      selectedChartAsset: params?.selectedChartAsset
        ? normalizeSupportedChartAsset(params.selectedChartAsset)
        : 'XAUUSD',
      preferredPlatformProfile: params?.preferredPlatformProfile ?? 'AUTO',
      state: 'ACTIVE',
      geminiLiveState: 'DISCONNECTED',
      // Default OFF — explicit operator approval required before observations leave Pending Review
      researchApproved: false,
      researchApprovedAtIso: null,
      researchApprovalHistory: [],
      startedAtIso: nowIso,
      updatedAtIso: nowIso,
      lastFrameAtIso: null,
      lastWidth: 0,
      lastHeight: 0,
      resizeCount: 0,
      targetSwitchCount: 0,
      framesSent: 0,
      framesDropped: 0,
      observationsAccepted: 0,
      observationsQuarantined: 0,
      reconnectAttempts: 0,
      lastError: null,
      lastDiagnostic: null,
    };

    this.captureSessions.set(sessionId, record);
    this.saveToDisk();
    return record;
  }

  public getCaptureSession(sessionId: string): ExternalCaptureSessionRecord | null {
    return this.captureSessions.get(sessionId) ?? null;
  }

  public deleteCaptureSession(sessionId: string): boolean {
    const existed = this.captureSessions.delete(sessionId);
    if (existed) {
      visualEventReconstructionEngine.resetSourceState(`sess:${sessionId}`);
      this.latestFrameBySession.delete(sessionId);
      this.saveToDisk();
    }
    return existed;
  }

  public updateCaptureSessionTarget(
    sessionId: string,
    patch: {
      targetLabel: string;
      capturePlatform?: VofiCapturePlatform;
      surfaceType?: VofiCaptureSurfaceType;
    },
  ): ExternalCaptureSessionRecord | null {
    const sess = this.captureSessions.get(sessionId);
    if (!sess) return null;
    sess.targetLabel = String(patch.targetLabel || sess.targetLabel).trim().slice(0, 120);
    if (patch.capturePlatform) sess.capturePlatform = normalizeCapturePlatform(patch.capturePlatform);
    if (patch.surfaceType) sess.surfaceType = normalizeCaptureSurfaceType(patch.surfaceType, sess.capturePlatform);
    sess.targetSwitchCount += 1;
    sess.updatedAtIso = new Date().toISOString();
    this.saveToDisk();
    return sess;
  }

  public updateLiveDiagnostics(
    sessionId: string,
    patch: {
      geminiLiveState?: VofiGeminiLiveConnectionState;
      sessionState?: ExternalCaptureSessionRecord['state'];
      framesSentDelta?: number;
      framesDroppedDelta?: number;
      lastError?: string | null;
      diagnosticCode?: VofiCaptureDiagnosticCode;
      diagnosticMessage?: string;
      reconnectAttemptsDelta?: number;
      frameAcquiredAtIso?: string;
      frameWidth?: number;
      frameHeight?: number;
    },
  ): { resizedFrom: { width: number; height: number } | null } {
    const sess = this.captureSessions.get(sessionId);
    if (!sess) return { resizedFrom: null };

    let resizedFrom: { width: number; height: number } | null = null;
    if (
      typeof patch.frameWidth === 'number' &&
      typeof patch.frameHeight === 'number' &&
      patch.frameWidth > 0 &&
      patch.frameHeight > 0
    ) {
      if (
        sess.lastWidth > 0 &&
        sess.lastHeight > 0 &&
        (sess.lastWidth !== patch.frameWidth || sess.lastHeight !== patch.frameHeight)
      ) {
        resizedFrom = { width: sess.lastWidth, height: sess.lastHeight };
        sess.resizeCount += 1;
      }
      sess.lastWidth = patch.frameWidth;
      sess.lastHeight = patch.frameHeight;
    }

    if (patch.geminiLiveState) sess.geminiLiveState = patch.geminiLiveState;
    if (patch.sessionState) sess.state = patch.sessionState;
    if (patch.framesSentDelta) sess.framesSent += patch.framesSentDelta;
    if (patch.framesDroppedDelta) sess.framesDropped += patch.framesDroppedDelta;
    if (patch.reconnectAttemptsDelta) sess.reconnectAttempts += patch.reconnectAttemptsDelta;
    if (patch.frameAcquiredAtIso) sess.lastFrameAtIso = patch.frameAcquiredAtIso;
    if (patch.lastError !== undefined) sess.lastError = patch.lastError;
    if (patch.diagnosticCode && patch.diagnosticMessage) {
      sess.lastDiagnostic = createDiagnosticEvent(
        patch.diagnosticCode,
        patch.diagnosticMessage,
        sessionId,
      );
    }

    sess.updatedAtIso = new Date().toISOString();
    this.saveToDisk();
    return { resizedFrom };
  }

  /**
   * Independent GDF market-data cross-check (read-only; NEVER mutates GDF math).
   */
  public validateObservationAgainstIndependentGdfData(
    obs: VofiNormalizedObservation,
    referenceGdfCandles?: Candle[],
  ): void {
    const estPrice = obs.numericalExtraction.estimatedPriceUsd;
    if (estPrice === null || !Number.isFinite(estPrice) || estPrice <= 0) {
      obs.validationStatus = 'UNVERIFIABLE_NO_PRICE_OCR';
      obs.validationDetails = {
        gdfReferencePriceUsd: null,
        gdfReferenceTimestampIso: null,
        gdfInstrumentIdentity: null,
        priceDeviationUsd: null,
        priceDeviationPct: null,
        postEventForwardReturnBps: null,
        validationNote:
          'Price axis unreadable or uncalibrated in captured frame; independent GDF price comparison skipped.',
      };
      return;
    }

    let candles: Candle[] | undefined = referenceGdfCandles;
    const asset = inferGdfAssetFromInstrument(obs.instrumentIdentity);
    if (!candles || candles.length === 0) {
      const snap = getLatestWaterfallSnapshot('15m', asset) || getLatestWaterfallSnapshot('5m', asset);
      candles = snap?.candles;
    }

    if (!candles || candles.length === 0) {
      obs.validationStatus = 'PENDING_VALIDATION';
      obs.validationDetails = {
        gdfReferencePriceUsd: null,
        gdfReferenceTimestampIso: null,
        gdfInstrumentIdentity: asset === 'BTC' ? 'BTCUSD' : 'XAUUSD',
        priceDeviationUsd: null,
        priceDeviationPct: null,
        postEventForwardReturnBps: null,
        validationNote: 'Independent GDF reference candles are not yet populated for cross-check.',
      };
      return;
    }

    const obsTsMs = Date.parse(obs.captureTimestampIso);
    let nearestIdx = candles.length - 1;
    let bestDiff = Infinity;
    for (let i = 0; i < candles.length; i++) {
      const cTimeMs = candles[i].time * 1000;
      const diff = Math.abs(cTimeMs - obsTsMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        nearestIdx = i;
      }
    }

    const refCandle = candles[nearestIdx];
    const refPrice = refCandle.close;
    const devUsd = Number((estPrice - refPrice).toFixed(2));
    const devPct = Number(((Math.abs(devUsd) / Math.max(1e-6, refPrice)) * 100).toFixed(4));
    const aligned = devPct <= 1.5;

    let forwardReturnBps: number | null = null;
    if (nearestIdx + 1 < candles.length) {
      const nextClose = candles[nearestIdx + 1].close;
      forwardReturnBps = Number((((nextClose - refPrice) / Math.max(1e-6, refPrice)) * 10_000).toFixed(2));
    }

    obs.validationStatus = aligned ? 'ALIGNED_WITH_GDF' : 'DIVERGENT_FROM_GDF';
    obs.validationDetails = {
      gdfReferencePriceUsd: Number(refPrice.toFixed(2)),
      gdfReferenceTimestampIso: new Date(refCandle.time * 1000).toISOString(),
      gdfInstrumentIdentity: asset === 'BTC' ? 'BTCUSD' : 'XAUUSD',
      priceDeviationUsd: devUsd,
      priceDeviationPct: devPct,
      postEventForwardReturnBps: forwardReturnBps,
      validationNote: aligned
        ? `Visual price ($${estPrice}) aligned within ${devPct}% of independent GDF ${asset} reference ($${refPrice.toFixed(2)}).`
        : `Visual price ($${estPrice}) diverged by ${devPct}% from independent GDF ${asset} reference ($${refPrice.toFixed(2)}).`,
    };
  }

  /**
   * Ingests a single authorized external frame via HTTP POST /api/vofi/frames/ingest
   * through the clean 6-stage visual observation pipeline.
   */
  public async ingestAuthorizedFrame(req: IngestExternalFrameRequest): Promise<IngestExternalFrameResult> {
    const t0 = Date.now();
    const capturePlatform = normalizeCapturePlatform(req.capturePlatform || 'UPLOADED_FRAME');
    const session = this.ensureExternalCaptureSession({
      sessionId: req.sessionId,
      targetLabel: req.targetLabel || 'Uploaded External Visual Frame',
      capturePlatform,
      surfaceType: 'AUTHORIZED_IMAGE_FRAME',
      declaredInstrument: req.declaredInstrument,
      declaredVenue: req.declaredVenue,
      preferredPlatformProfile: req.preferredPlatformProfile,
    });

    const captureMethod: VofiCaptureMethod = req.captureMethod || 'AUTHORIZED_IMAGE_FRAME_UPLOAD';
    const capturedAtIso =
      req.capturedAtIso && !Number.isNaN(Date.parse(req.capturedAtIso))
        ? new Date(req.capturedAtIso).toISOString()
        : new Date().toISOString();

    const result = await runSixStagePipelineForUploadedFrame({
      sessionId: session.sessionId,
      targetLabel: session.targetLabel,
      capturePlatform: session.capturePlatform,
      captureMethod,
      declaredInstrument: session.declaredInstrument,
      declaredVenue: session.declaredVenue,
      preferredPlatformProfile: session.preferredPlatformProfile,
      capturedAtIso,
      enableVisionOcr: req.enableVisionOcr,
      modelVersion: req.modelVersion,
      features: req.features,
      validateAgainstGdf: (o, candles) => this.validateObservationAgainstIndependentGdfData(o, candles),
      referenceGdfCandles: req.referenceGdfCandles,
    });

    const latencyMs = Math.max(1, Date.now() - t0);

    if (!this.evidenceArchive.some((e) => e.evidenceId === result.evidenceRef.evidenceId)) {
      this.evidenceArchive.push(result.evidenceRef);
      if (this.evidenceArchive.length > this.limits.maxRetainedEvidenceFiles) {
        this.evidenceArchive.splice(0, this.evidenceArchive.length - this.limits.maxRetainedEvidenceFiles);
      }
    }

    this.observations.push(...result.observations);
    if (this.observations.length > this.limits.maxStoredObservations) {
      this.observations.splice(0, this.observations.length - this.limits.maxStoredObservations);
    }
    this.appendObservationsJsonl(result.observations);

    this.latestFrameBySession.set(session.sessionId, {
      sourceId: session.sessionId,
      capturedAtIso,
      captureMethod,
      processingLatencyMs: latencyMs,
      evidenceRef: result.evidenceRef,
      recognition: result.recognition,
      emittedObservationIds: result.observations.map((o) => o.observationId),
    });

    this.updateLiveDiagnostics(session.sessionId, {
      framesSentDelta: 1,
      frameAcquiredAtIso: capturedAtIso,
      frameWidth: result.evidenceRef.width,
      frameHeight: result.evidenceRef.height,
    });

    this.saveToDisk();
    return {
      session,
      recognition: result.recognition,
      observations: result.observations,
      evidenceRef: result.evidenceRef,
      pipelineStages: result.pipelineStages,
      processingLatencyMs: latencyMs,
    };
  }

  /**
   * Ingests a strictly schema-validated Gemini Live visual observation through the
   * 6-stage pipeline, tagging it `USER_PROVIDED_EXTERNAL_DATA` and placing it in
   * `PENDING_REVIEW` behind the mandatory manual approval gate.
   */
  public ingestGeminiLiveObservation(params: {
    sessionId: string;
    capturePlatform: VofiCapturePlatform;
    surfaceType: VofiCaptureSurfaceType;
    targetLabel: string;
    captureMeta?: VofiCaptureMetadata;
    validated: ValidatedGeminiLivePayload;
    evidenceRef: VofiEvidenceReference;
    frameAcquisitionTimestampIso: string;
    modelUsed: string;
    liveTranscriptSnippet: string | null;
    referenceGdfCandles?: Candle[];
    selectedChartAsset?: GdfSupportedAsset;
    selectedChartReferencePrice?: number | null;
    selectedChartInstrumentIdentity?: string | null;
  }): VofiGeminiLiveStructuredObservation {
    const sess = this.ensureExternalCaptureSession({
      sessionId: params.sessionId,
      targetLabel: params.targetLabel,
      capturePlatform: params.capturePlatform,
      surfaceType: params.surfaceType,
      selectedChartAsset: params.selectedChartAsset,
    });

    const targetAsset = normalizeSupportedChartAsset(
      params.selectedChartAsset || sess.selectedChartAsset || params.validated.instrumentIdentity || sess.declaredInstrument || 'XAUUSD',
    );
    let fallbackChartRefPrice = params.selectedChartReferencePrice ?? null;
    let fallbackChartIdentity = params.selectedChartInstrumentIdentity ?? null;
    if (fallbackChartRefPrice === null && (targetAsset === 'XAUUSD' || targetAsset === 'BTC')) {
      const snap =
        getLatestWaterfallSnapshot('15m', targetAsset === 'BTC' ? 'BTC' : 'GOLD') ||
        getLatestWaterfallSnapshot('5m', targetAsset === 'BTC' ? 'BTC' : 'GOLD');
      if (snap && snap.candles && snap.candles.length > 0) {
        fallbackChartRefPrice = snap.candles[snap.candles.length - 1].close;
        fallbackChartIdentity = snap.instrumentIdentity || targetAsset;
      }
    }

    const { liveObservation, normalizedObservation } = runSixStagePipelineForGeminiLiveObservation({
      sessionId: sess.sessionId,
      targetLabel: params.targetLabel || sess.targetLabel,
      capturePlatform: params.capturePlatform,
      surfaceType: params.surfaceType,
      declaredInstrument: sess.declaredInstrument,
      declaredVenue: sess.declaredVenue,
      selectedChartAsset: targetAsset,
      selectedChartReferencePrice: fallbackChartRefPrice,
      selectedChartInstrumentIdentity: fallbackChartIdentity,
      evidenceRef: params.evidenceRef,
      captureMeta: params.captureMeta,
      frameAcquisitionTimestampIso: params.frameAcquisitionTimestampIso,
      validated: params.validated,
      modelUsed: params.modelUsed,
      liveTranscriptSnippet: params.liveTranscriptSnippet,
      researchApprovedAtIngestion: Boolean(sess.researchApproved),
      validateAgainstGdf: (o, candles) => this.validateObservationAgainstIndependentGdfData(o, candles),
      referenceGdfCandles: params.referenceGdfCandles,
    });

    if (
      liveObservation.legibilityAssessment &&
      (liveObservation.legibilityAssessment.qualityGrade === 'LOW' ||
        liveObservation.legibilityAssessment.qualityGrade === 'UNUSABLE')
    ) {
      sess.lastDiagnostic = createDiagnosticEvent(
        'LOW_VISUAL_QUALITY',
        liveObservation.legibilityAssessment.refusalReason ||
          `Low visual legibility (${liveObservation.legibilityAssessment.qualityGrade}, score=${liveObservation.legibilityAssessment.legibilityScore}). Confidence down-weighted.`,
        sess.sessionId,
      );
    }

    if (!this.evidenceArchive.some((e) => e.evidenceId === params.evidenceRef.evidenceId)) {
      this.evidenceArchive.push(params.evidenceRef);
      if (this.evidenceArchive.length > this.limits.maxRetainedEvidenceFiles) {
        this.evidenceArchive.splice(0, this.evidenceArchive.length - this.limits.maxRetainedEvidenceFiles);
      }
    }

    this.geminiLiveObservations.push(liveObservation);
    if (this.geminiLiveObservations.length > this.limits.maxStoredObservations) {
      this.geminiLiveObservations.splice(
        0,
        this.geminiLiveObservations.length - this.limits.maxStoredObservations,
      );
    }
    this.appendGeminiLiveObservationJsonl(liveObservation);

    this.observations.push(normalizedObservation);
    if (this.observations.length > this.limits.maxStoredObservations) {
      this.observations.splice(0, this.observations.length - this.limits.maxStoredObservations);
    }
    this.appendObservationsJsonl([normalizedObservation]);

    sess.observationsAccepted += 1;
    sess.lastFrameAtIso = params.frameAcquisitionTimestampIso;
    sess.updatedAtIso = new Date().toISOString();
    this.saveToDisk();

    return liveObservation;
  }

  public quarantineMalformedObservation(params: {
    sourceId: string;
    modelUsed: string;
    rejectionReasons: string[];
    rawSnippet: string;
  }): VofiQuarantinedObservation {
    const entry: VofiQuarantinedObservation = {
      quarantineId: makeId('vofi_quar'),
      sourceId: params.sourceId,
      receivedAtIso: new Date().toISOString(),
      modelUsed: params.modelUsed,
      rejectionReasons: params.rejectionReasons.slice(0, 12),
      rawSnippet: String(params.rawSnippet || '').slice(0, 600),
    };
    this.quarantinedObservations.push(entry);
    if (this.quarantinedObservations.length > 500) {
      this.quarantinedObservations.splice(0, this.quarantinedObservations.length - 500);
    }
    const sess = this.captureSessions.get(params.sourceId);
    if (sess) {
      sess.observationsQuarantined += 1;
      sess.updatedAtIso = entry.receivedAtIso;
    }
    this.saveToDisk();
    return entry;
  }

  public setSessionResearchApproval(
    sessionId: string,
    approved: boolean,
    actor = 'gdf_operator',
    reason = '',
  ): ExternalCaptureSessionRecord {
    const sess = this.captureSessions.get(sessionId);
    if (!sess) throw new Error(`External capture session "${sessionId}" not found.`);
    const nowIso = new Date().toISOString();
    const previousApproved = Boolean(sess.researchApproved);
    const nextApproved = Boolean(approved);

    const auditEntry: VofiResearchApprovalAuditEntry = {
      auditId: makeId('vofi_raudit'),
      timestampIso: nowIso,
      actor: String(actor || 'gdf_operator').trim().slice(0, 64),
      previousApproved,
      newApproved: nextApproved,
      reason:
        String(reason || '').trim().slice(0, 240) ||
        (nextApproved
          ? 'Operator explicitly approved external visual capture session for the isolated GDF External Visual Observation Layer.'
          : 'Operator revoked mathematical research approval for this capture session.'),
    };

    sess.researchApproved = nextApproved;
    sess.researchApprovedAtIso = nextApproved ? nowIso : null;
    sess.researchApprovalHistory.push(auditEntry);
    if (sess.researchApprovalHistory.length > 100) {
      sess.researchApprovalHistory.splice(0, sess.researchApprovalHistory.length - 100);
    }
    sess.updatedAtIso = nowIso;
    this.saveToDisk();
    return sess;
  }

  /**
   * Mandatory Manual Approval Gate (Stage 6):
   * - APPROVED: Moves observation from PENDING_REVIEW into the designated isolated GDF Visual Research Ingestion Gateway.
   * - REJECTED: Marks REJECTED and excludes from both External Visual Layer and Gateway.
   */
  public reviewGeminiLiveObservation(params: {
    observationId: string;
    decision: Exclude<VofiObservationReviewStatus, 'PENDING_REVIEW'>;
    actor?: string;
    reason?: string;
    approveSourceIfNeeded?: boolean;
  }): {
    observation: VofiGeminiLiveStructuredObservation;
    session: ExternalCaptureSessionRecord;
    gatewayRecord: VofiGdfIngestionGatewayRecord | null;
    gatewaySnapshot: VofiGdfVisualIngestionGatewaySnapshot;
  } {
    const obs = this.geminiLiveObservations.find((o) => o.observationId === params.observationId);
    if (!obs) {
      throw new Error(`Visual observation "${params.observationId}" not found.`);
    }
    const sess = this.ensureExternalCaptureSession({
      sessionId: obs.sourceId,
      targetLabel: obs.targetLabel,
      capturePlatform: obs.capturePlatform,
      surfaceType: obs.sourceType,
    });

    const nowIso = new Date().toISOString();
    const actor = String(params.actor || 'gdf_operator').trim().slice(0, 64) || 'gdf_operator';
    const reason =
      String(params.reason || '').trim().slice(0, 240) ||
      (params.decision === 'APPROVED'
        ? 'Operator explicitly approved USER_PROVIDED_EXTERNAL_DATA observation for isolated GDF Research Gateway.'
        : 'Operator rejected USER_PROVIDED_EXTERNAL_DATA observation; excluded from GDF research pipeline.');

    if (params.decision === 'REJECTED') {
      obs.reviewStatus = 'REJECTED';
      obs.reviewedAtIso = nowIso;
      obs.reviewedBy = actor;
      obs.reviewReason = reason;
      obs.ingestedToGdfGateway = false;
      obs.ingestedToGdfGatewayAtIso = null;
      obs.contributedToExternalLayer = false;

      for (let i = this.gdfIngestionGatewayRecords.length - 1; i >= 0; i--) {
        if (this.gdfIngestionGatewayRecords[i].observationId === obs.observationId) {
          this.gdfIngestionGatewayRecords.splice(i, 1);
        }
      }
      this.saveToDisk();
      return {
        observation: obs,
        session: sess,
        gatewayRecord: null,
        gatewaySnapshot: this.buildGdfVisualIngestionGatewaySnapshot(),
      };
    }

    if (!sess.researchApproved) {
      if (params.approveSourceIfNeeded !== false) {
        this.setSessionResearchApproval(
          sess.sessionId,
          true,
          actor,
          `Explicitly approved capture session & observation ${obs.observationId} via manual review gate.`,
        );
      } else {
        throw new Error(
          `Capture session "${sess.targetLabel}" is not approved for GDF research contribution. Confirm session + observation approval to proceed.`,
        );
      }
    }

    obs.reviewStatus = 'APPROVED';
    obs.reviewedAtIso = nowIso;
    obs.reviewedBy = actor;
    obs.reviewReason = reason;
    obs.ingestedToGdfGateway = true;
    obs.ingestedToGdfGatewayAtIso = nowIso;
    obs.contributedToExternalLayer = true;

    let gatewayRecord =
      this.gdfIngestionGatewayRecords.find((r) => r.observationId === obs.observationId) ?? null;
    if (!gatewayRecord) {
      gatewayRecord = {
        gatewayRecordId: makeId('gdf_vig'),
        observationId: obs.observationId,
        sourceId: sess.sessionId,
        dataOriginTag: USER_PROVIDED_EXTERNAL_DATA_TAG,
        sourceType: obs.sourceType,
        sourceTitle: obs.targetLabel || sess.targetLabel,
        sourceUrl: obs.sourceUrl,
        observationTimestampIso: obs.observationTimestampIso,
        frameAcquisitionTimestampIso: obs.frameAcquisitionTimestampIso,
        approvedAtIso: nowIso,
        approvedBy: actor,
        approvalReason: reason,
        recognizedPlatform: obs.recognizedPlatform,
        instrumentIdentity: obs.instrumentIdentity,
        eventType: obs.eventType,
        confidence: obs.confidence,
        uncertainty: obs.uncertainty,
        directVisualEvidence: obs.directVisualEvidence,
        ocrText: obs.ocrText,
        inferredInterpretation: obs.inferredInterpretation,
        observedPriceInfo: obs.observedPriceInfo,
        visibleLiquidityInfo: obs.visibleLiquidityInfo,
        legibilityAssessment: obs.legibilityAssessment,
        structuredNumerical: obs.structuredNumerical,
        crossMarketBasis: obs.crossMarketBasis,
        selectedChartAsset: obs.selectedChartAsset,
        epistemicSeparation: obs.epistemicSeparation,
        evidenceRef: obs.evidenceRef,
        validationStatus: obs.validationStatus,
        productionMathMutated: false,
        autoPromotedToScientificModels: false,
      };
      this.gdfIngestionGatewayRecords.push(gatewayRecord);
      if (this.gdfIngestionGatewayRecords.length > this.limits.maxStoredObservations) {
        this.gdfIngestionGatewayRecords.splice(
          0,
          this.gdfIngestionGatewayRecords.length - this.limits.maxStoredObservations,
        );
      }
      this.appendGatewayRecordJsonl(gatewayRecord);
    }

    this.saveToDisk();
    return {
      observation: obs,
      session: sess,
      gatewayRecord,
      gatewaySnapshot: this.buildGdfVisualIngestionGatewaySnapshot(),
    };
  }

  public getPendingGeminiLiveObservations(): VofiGeminiLiveStructuredObservation[] {
    return this.geminiLiveObservations
      .filter((o) => o.reviewStatus === 'PENDING_REVIEW')
      .slice(-120)
      .reverse();
  }

  /**
   * Returns ONLY manually APPROVED `USER_PROVIDED_EXTERNAL_DATA` observations mapped to the
   * requested chart asset (XAUUSD, US100, BTC) for Phase 3 & 5 microstructure augmentation.
   * Never exposes PENDING_REVIEW or REJECTED observations.
   */
  public getApprovedExternalVisualSummaryForAsset(
    asset: GdfSupportedAsset,
    maxAgeMinutes = 180,
  ): {
    asset: GdfSupportedAsset;
    dataOriginTag: 'USER_PROVIDED_EXTERNAL_DATA';
    approvedCount: number;
    pendingExcludedCount: number;
    latestApprovedObservation: VofiGdfIngestionGatewayRecord | null;
    weightedConfidence: number;
    visualOrderFlowBias: number; // -1..+1 purely from approved visual bid/ask zones
    basisAdjustedZeroGammaLevel: number | null;
    basisAdjustedCallWallLevel: number | null;
    basisAdjustedPutWallLevel: number | null;
    basisLabel: string | null;
    crossMarketDetected: boolean;
    provenanceNote: string;
  } {
    const normalizedAsset = normalizeSupportedChartAsset(asset);
    const cutoffMs = Date.now() - maxAgeMinutes * 60 * 1000;
    const approvedSessions = new Set(
      Array.from(this.captureSessions.values())
        .filter((s) => Boolean(s.researchApproved))
        .map((s) => s.sessionId),
    );

    const matchingApproved = this.gdfIngestionGatewayRecords.filter((rec) => {
      if (!approvedSessions.has(rec.sourceId)) return false;
      const recAsset = normalizeSupportedChartAsset(
        rec.selectedChartAsset || rec.crossMarketBasis?.selectedChartAsset || rec.instrumentIdentity || 'XAUUSD',
      );
      if (recAsset !== normalizedAsset) return false;
      if (rec.legibilityAssessment?.extractionRefused) return false;
      const ts = Date.parse(rec.approvedAtIso || rec.observationTimestampIso);
      return Number.isFinite(ts) && ts >= cutoffMs;
    });

    const pendingExcludedCount = this.geminiLiveObservations.filter((o) => {
      if (o.reviewStatus !== 'PENDING_REVIEW') return false;
      const oAsset = normalizeSupportedChartAsset(
        o.selectedChartAsset || o.crossMarketBasis?.selectedChartAsset || o.instrumentIdentity || 'XAUUSD',
      );
      return oAsset === normalizedAsset;
    }).length;

    if (matchingApproved.length === 0) {
      return {
        asset: normalizedAsset,
        dataOriginTag: USER_PROVIDED_EXTERNAL_DATA_TAG,
        approvedCount: 0,
        pendingExcludedCount,
        latestApprovedObservation: null,
        weightedConfidence: 0,
        visualOrderFlowBias: 0,
        basisAdjustedZeroGammaLevel: null,
        basisAdjustedCallWallLevel: null,
        basisAdjustedPutWallLevel: null,
        basisLabel: null,
        crossMarketDetected: false,
        provenanceNote:
          pendingExcludedCount > 0
            ? `${pendingExcludedCount} external visual observation(s) are waiting in PENDING_REVIEW and are strictly excluded until manually approved.`
            : 'No manually approved USER_PROVIDED_EXTERNAL_DATA visual observations active for this asset.',
      };
    }

    const latest = matchingApproved[matchingApproved.length - 1];
    let weightedBiasNum = 0;
    let weightSum = 0;
    const strengthWeight: Record<string, number> = { LOW: 0.25, MEDIUM: 0.5, HIGH: 0.85, EXTREME: 1.0 };

    for (const rec of matchingApproved.slice(-10)) {
      const conf = Math.max(0.05, Math.min(1, rec.confidence || 0.25));
      const bidScore = (rec.visibleLiquidityInfo?.bidZones || []).reduce(
        (acc, z) => acc + (strengthWeight[z.relativeStrength] || 0.4),
        0,
      );
      const askScore = (rec.visibleLiquidityInfo?.askZones || []).reduce(
        (acc, z) => acc + (strengthWeight[z.relativeStrength] || 0.4),
        0,
      );
      const localBias = bidScore + askScore > 0 ? (bidScore - askScore) / (bidScore + askScore) : 0;
      weightedBiasNum += localBias * conf;
      weightSum += conf;
    }

    const weightedConfidence = Number((weightSum / Math.min(10, matchingApproved.length)).toFixed(3));
    const visualOrderFlowBias = Number(
      Math.max(-1, Math.min(1, weightSum > 0 ? weightedBiasNum / weightSum : 0)).toFixed(4),
    );

    return {
      asset: normalizedAsset,
      dataOriginTag: USER_PROVIDED_EXTERNAL_DATA_TAG,
      approvedCount: matchingApproved.length,
      pendingExcludedCount,
      latestApprovedObservation: latest,
      weightedConfidence,
      visualOrderFlowBias,
      basisAdjustedZeroGammaLevel:
        latest.crossMarketBasis?.basisAdjustedLevels?.zeroGammaLevel ??
        latest.structuredNumerical?.zeroGammaLevel ??
        null,
      basisAdjustedCallWallLevel:
        latest.crossMarketBasis?.basisAdjustedLevels?.callWallLevel ??
        latest.structuredNumerical?.callWallLevel ??
        null,
      basisAdjustedPutWallLevel:
        latest.crossMarketBasis?.basisAdjustedLevels?.putWallLevel ??
        latest.structuredNumerical?.putWallLevel ??
        null,
      basisLabel: latest.crossMarketBasis?.basisLabel ?? null,
      crossMarketDetected: Boolean(latest.crossMarketBasis?.crossMarketDetected),
      provenanceNote: `Augmenting ${normalizedAsset} microstructure with ${matchingApproved.length} manually approved USER_PROVIDED_EXTERNAL_DATA observation(s) (avg conf=${weightedConfidence}).`,
    };
  }

  public buildGdfVisualIngestionGatewaySnapshot(): VofiGdfVisualIngestionGatewaySnapshot {
    const approvedSessionSet = new Set(
      Array.from(this.captureSessions.values())
        .filter((s) => Boolean(s.researchApproved))
        .map((s) => s.sessionId),
    );
    const activeRecords = this.gdfIngestionGatewayRecords.filter((r) =>
      approvedSessionSet.has(r.sourceId),
    );
    const pendingCount = this.geminiLiveObservations.filter(
      (o) => o.reviewStatus === 'PENDING_REVIEW',
    ).length;
    const rejectedCount = this.geminiLiveObservations.filter(
      (o) => o.reviewStatus === 'REJECTED',
    ).length;

    return {
      gatewayName: 'GDF_VISUAL_RESEARCH_INGESTION_GATEWAY',
      isolationPolicy: 'EXPLICIT_USER_APPROVAL_REQUIRED_NO_AUTO_PROMOTION',
      dataOriginTag: USER_PROVIDED_EXTERNAL_DATA_TAG,
      productionMathMutated: false,
      autoPromotedToScientificModels: false,
      pendingCount,
      approvedIngestedCount: activeRecords.length,
      rejectedCount,
      records: activeRecords.slice(-100).reverse(),
    };
  }

  public buildExternalVisualObservationLayerSnapshot(): VofiExternalVisualObservationLayerSnapshot {
    const approvedSourceIds = Array.from(this.captureSessions.values())
      .filter((s) => Boolean(s.researchApproved))
      .map((s) => s.sessionId);
    const approvedSet = new Set(approvedSourceIds);

    const eligible = this.geminiLiveObservations.filter(
      (o) =>
        o.schemaValidated &&
        o.reviewStatus === 'APPROVED' &&
        o.ingestedToGdfGateway &&
        approvedSet.has(o.sourceId),
    );
    const excludedUnapprovedCount = this.geminiLiveObservations.length - eligible.length;

    const liquidityStructureChangesCount = eligible.filter((o) =>
      [
        'LIQUIDITY_APPEARANCE',
        'LIQUIDITY_GROWTH',
        'LIQUIDITY_MOVEMENT',
        'LIQUIDITY_DISAPPEARANCE',
      ].includes(o.eventType),
    ).length;
    const priceLiquidityInteractionsCount = eligible.filter((o) =>
      [
        'PRICE_APPROACHING_LIQUIDITY',
        'PRICE_INTERACTING_WITH_LIQUIDITY',
        'PRICE_REACTION',
        'LIQUIDITY_SWEEP_CANDIDATE',
      ].includes(o.eventType),
    ).length;
    const absorptionCandidatesCount = eligible.filter(
      (o) => o.eventType === 'ABSORPTION_CANDIDATE',
    ).length;
    const persistenceEventsCount = eligible.filter(
      (o) => o.eventType === 'LIQUIDITY_PERSISTENCE',
    ).length;
    const alignedWithGdfCount = eligible.filter(
      (o) => o.validationStatus === 'ALIGNED_WITH_GDF',
    ).length;
    const divergencesFromGdfCount = eligible.filter(
      (o) => o.validationStatus === 'DIVERGENT_FROM_GDF',
    ).length;

    let incrementalInformationStatus: VofiExternalVisualObservationLayerSnapshot['researchTracks']['incrementalInformationStatus'] =
      'NO_APPROVED_SOURCES';
    let incrementalInformationNoteEn =
      'No external capture observations are currently approved (all observations enter PENDING_REVIEW by default and are tagged USER_PROVIDED_EXTERNAL_DATA).';

    if (approvedSourceIds.length > 0 && eligible.length < 30) {
      incrementalInformationStatus = 'INSUFFICIENT_APPROVED_SAMPLE';
      incrementalInformationNoteEn = `Collected N=${eligible.length} manually approved USER_PROVIDED_EXTERNAL_DATA observation(s) (< 30 required for incremental information testing). Strictly isolated from production GDF math.`;
    } else if (approvedSourceIds.length > 0 && eligible.length >= 30) {
      incrementalInformationStatus = 'EVALUATING_EXPERIMENTAL_LAYER';
      incrementalInformationNoteEn = `Evaluating N=${eligible.length} manually approved USER_PROVIDED_EXTERNAL_DATA observations in parallel experimental mode (never merged into GDF real-data waterfall).`;
    }

    return {
      layerName: 'EXTERNAL_VISUAL_OBSERVATION_LAYER',
      dataOriginTag: USER_PROVIDED_EXTERNAL_DATA_TAG,
      experimentalOnly: true,
      mergedIntoRealDataWaterfall: false,
      productionMathMutated: false,
      approvedSourceIds,
      totalApprovedContributions: eligible.length,
      excludedUnapprovedCount,
      quarantinedCount: this.quarantinedObservations.length,
      researchTracks: {
        liquidityStructureChangesCount,
        priceLiquidityInteractionsCount,
        absorptionCandidatesCount,
        persistenceEventsCount,
        divergencesFromGdfCount,
        alignedWithGdfCount,
        incrementalInformationStatus,
        incrementalInformationNoteEn,
      },
      contributedObservations: eligible.slice(-100).reverse(),
    };
  }

  public buildScientificResearchSummary(): VofiScientificResearchSummary {
    const total = this.observations.length;
    const direct = this.observations.filter((o) => o.epistemicKind === 'DIRECT_VISUAL_OBSERVATION').length;
    const reconstructed = total - direct;
    const validated = this.observations.filter(
      (o) => o.validationStatus === 'ALIGNED_WITH_GDF' || o.validationStatus === 'DIVERGENT_FROM_GDF',
    );
    const aligned = validated.filter((o) => o.validationStatus === 'ALIGNED_WITH_GDF');

    const scored = validated.filter(
      (o) =>
        o.visualMeasurements.visualDeltaBias !== null &&
        o.validationDetails.postEventForwardReturnBps !== null,
    );
    const minRequiredSampleN = 30;
    const rankIc =
      scored.length >= 5
        ? computeSpearmanRankIc(
            scored.map((o) => o.visualMeasurements.visualDeltaBias as number),
            scored.map((o) => o.validationDetails.postEventForwardReturnBps as number),
          )
        : null;

    const absorptionObs = validated.filter(
      (o) =>
        o.eventType === 'ABSORPTION_CANDIDATE' &&
        o.validationDetails.postEventForwardReturnBps !== null,
    );
    const absorptionHitRate =
      absorptionObs.length >= 5
        ? Number(
            (
              absorptionObs.filter(
                (o) => Math.abs(o.validationDetails.postEventForwardReturnBps as number) >= 3,
              ).length / absorptionObs.length
            ).toFixed(4),
          )
        : null;

    let oosStatus: VofiScientificResearchSummary['oosSkillEvaluation']['status'] = 'INSUFFICIENT_SAMPLE';
    let oosNote = `Sample size N=${scored.length} < ${minRequiredSampleN} validated USER_PROVIDED_EXTERNAL_DATA observations. Retaining OBSERVATION-ONLY status.`;
    if (scored.length >= minRequiredSampleN) {
      if (rankIc !== null && Math.abs(rankIc) >= 0.08) {
        oosStatus = 'CANDIDATE_INCREMENTAL_SIGNAL';
        oosNote = `Causal OOS Rank-IC=${rankIc} across N=${scored.length} validated external visual observations (strictly OBSERVATION-ONLY).`;
      } else {
        oosStatus = 'NO DEMONSTRATED DIRECTIONAL SKILL';
        oosNote = `Causal OOS Rank-IC=${rankIc ?? 'N/A'} across N=${scored.length} events shows NO DEMONSTRATED DIRECTIONAL SKILL.`;
      }
    }

    const goldSnap = getLatestWaterfallSnapshot('15m', 'GOLD');
    const liveSpot = goldSnap?.candles?.[goldSnap.candles.length - 1]?.close ?? null;
    const liquidityOverlapCount =
      liveSpot !== null
        ? aligned.filter(
            (o) =>
              o.numericalExtraction.strongestLiquidityPriceUsd !== null &&
              Math.abs(o.numericalExtraction.strongestLiquidityPriceUsd - liveSpot) / liveSpot <= 0.005,
          ).length
        : 0;

    return {
      mode: 'OBSERVATION_ONLY',
      dataOriginTag: USER_PROVIDED_EXTERNAL_DATA_TAG,
      productionMathMutated: false,
      totalObservations: total,
      directObservationsCount: direct,
      reconstructedInterpretationsCount: reconstructed,
      validatedAgainstGdfCount: validated.length,
      alignedWithGdfCount: aligned.length,
      oosSkillEvaluation: {
        status: oosStatus,
        sampleSizeN: scored.length,
        minRequiredSampleN,
        rankIc,
        absorptionHitRate,
        noteEn: oosNote,
      },
      integrationHooks: {
        orderFlowIntelligenceStatus:
          'READ_ONLY_BRIDGE_ACTIVE (USER_PROVIDED_EXTERNAL_DATA observations archived separately from native GDF feeds)',
        liquidityEngineOverlapCount: liquidityOverlapCount,
        awarenessCoreFindingsEmitted: total > 0 ? 1 : 0,
        scientificDiscoveryHypothesesRegistered: [
          'H_VOFI_01: Persistent visual heatmap liquidity bands preceding GDF local price rejection',
          'H_VOFI_02: Visual absorption clusters coinciding with GDF Liquidity Engine HVN/POC zones',
          'H_VOFI_03: Visual liquidity thinning ahead of GDF Mathematical Gamma acceleration',
          'H_VOFI_04: Visual resting liquidity clustering near GDF Options Gamma (GEX) flip/pin strikes',
        ],
        mathematicalGammaCrossRefNote:
          'GDF_MATHEMATICAL_GAMMA read-only research cross-reference (never alters production math).',
        optionsGammaCrossRefNote:
          'GDF_OPTIONS_GAMMA (GEX) read-only research cross-reference (never alters GEX estimation).',
      },
    };
  }

  /**
   * Compact read-only telemetry summary consumed by GDF Intelligence Awareness Core.
   * Preserves exact return contract so `intelligenceAwarenessCore.ts` requires ZERO edits.
   */
  public getAwarenessCoreReadOnlySummary(): {
    mode: 'OBSERVATION_ONLY';
    totalSources: number;
    activeVisualStreams: number;
    playbackOnlyStreams: number;
    totalObservations: number;
    alignedWithGdfCount: number;
    latestObservationSummaryEn: string | null;
  } {
    const sessions = Array.from(this.captureSessions.values());
    const activeVisualStreams = sessions.filter((s) => s.state === 'ACTIVE').length;
    const alignedWithGdfCount = this.observations.filter((o) => o.validationStatus === 'ALIGNED_WITH_GDF').length;
    const latest = this.observations[this.observations.length - 1] ?? null;

    return {
      mode: 'OBSERVATION_ONLY',
      totalSources: sessions.length,
      activeVisualStreams,
      playbackOnlyStreams: 0,
      totalObservations: this.observations.length,
      alignedWithGdfCount,
      latestObservationSummaryEn: latest
        ? `[USER_PROVIDED_EXTERNAL_DATA · ${latest.platformRecognition} · ${latest.eventType}] ${latest.summaryEn}`
        : null,
    };
  }

  public getObservatorySnapshot(): VofiObservatorySnapshot {
    const captureSessions = Array.from(this.captureSessions.values()).sort(
      (a, b) => Date.parse(b.updatedAtIso) - Date.parse(a.updatedAtIso),
    );
    const activeCaptureSessions = captureSessions.filter((s) => s.state === 'ACTIVE').length;
    const recentObservations = this.observations.slice(-120).reverse();
    const recentGeminiLiveObservations = this.geminiLiveObservations.slice(-120).reverse();
    const pendingObservations = this.getPendingGeminiLiveObservations();
    const recentQuarantined = this.quarantinedObservations.slice(-60).reverse();
    const recentEvidence = this.evidenceArchive.slice(-80).reverse();
    const externalVisualObservationLayer = this.buildExternalVisualObservationLayerSnapshot();
    const gdfVisualIngestionGateway = this.buildGdfVisualIngestionGatewaySnapshot();

    const latestFrameBySession: Record<string, VofiLatestFrameSnapshot> = {};
    for (const [sid, snap] of this.latestFrameBySession.entries()) {
      latestFrameBySession[sid] = snap;
    }

    return {
      schemaVersion: 'VOFI-2.0.0-EXTERNAL-CAPTURE',
      generatedAtIso: new Date().toISOString(),
      architectureGuarantee: {
        sourceInfrastructure: 'EXTERNAL_VISUAL_CAPTURE_PLATFORM_AGNOSTIC',
        dataOriginTag: USER_PROVIDED_EXTERNAL_DATA_TAG,
        youtubeIntelligenceRemoved: true,
        compulsorySourceRegistrationRequired: false,
        externalPlatformNetworkIntegrationsCount: 0,
        thirdPartyChartingVendorsIncluded: false,
        mode: 'OBSERVATION_ONLY',
        supportedCapturePlatforms: [
          'WINDOWS_ELECTRON_DESKTOP',
          'BROWSER_DISPLAY_MEDIA',
          'ANDROID_MEDIA_PROJECTION',
          'UPLOADED_FRAME',
        ],
        supportedAcquisitionPaths: [
          'WINDOWS_ELECTRON_DESKTOP_CAPTURE',
          'AUTHORIZED_BROWSER_SCREEN_CAPTURE',
          'ANDROID_MEDIA_PROJECTION_CAPTURE',
          'AUTHORIZED_IMAGE_FRAME_UPLOAD',
        ],
      },
      capabilities: {
        geminiVisionOcrAvailable: platformRecognitionEngine.isGeminiVisionConfigured(),
        geminiLiveApiConfigured: isGeminiLiveConfigured(),
        geminiLiveModel: GEMINI_LIVE_MODEL,
        windowsElectronDesktopCapturePath: true,
        browserDisplayMediaCapturePath: true,
        androidMediaProjectionBridgeContractPath: true,
        authorizedImageFrameUploadSupportedPath: true,
        androidCaptureRequirementNote:
          'Android live screen capture requires the native Android MediaProjection bridge (window.GdfAndroidMediaProjection) inside the GDF Android WebView host. Standard mobile browsers without MediaProjection return ANDROID_BRIDGE_UNAVAILABLE and never simulate success.',
      },
      resourceUsage: {
        totalCaptureSessions: captureSessions.length,
        activeCaptureSessions,
        approvedSessions: captureSessions.filter((s) => s.researchApproved).length,
        totalObservationsStored: this.observations.length,
        totalGeminiLiveObservations: this.geminiLiveObservations.length,
        pendingReviewCount: pendingObservations.length,
        totalQuarantinedObservations: this.quarantinedObservations.length,
        totalEvidenceFiles: this.evidenceArchive.length,
        estimatedMemoryBytes:
          Buffer.byteLength(
            JSON.stringify({
              s: captureSessions.length,
              o: recentObservations.length,
              g: recentGeminiLiveObservations.length,
            }),
            'utf8',
          ) * 16,
        limits: { ...this.limits },
      },
      captureSessions,
      latestFrameBySession,
      recentObservations,
      recentGeminiLiveObservations,
      pendingObservations,
      quarantinedObservations: recentQuarantined,
      externalVisualObservationLayer,
      gdfVisualIngestionGateway,
      evidenceArchive: recentEvidence,
      scientificResearch: this.buildScientificResearchSummary(),
    };
  }
}

export const vofiOrchestratorService = new VofiOrchestratorService();
