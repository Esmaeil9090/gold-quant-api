/**
 * @file src/services/vofi/vofiOrchestratorService.ts
 * @description GDF VOFI (YouTube Visual Market Intelligence) Multi-Stream Orchestrator,
 * Historical Recording Analyzer, Independent GDF Validator & Observation-Only Research Hub.
 *
 * ARCHITECTURAL GUARANTEES:
 * - YouTube-only video source infrastructure (zero external Bookmap/Sierra/ATAS network connectors, zero third-party charting vendor dependencies).
 * - Strict separation of Playback Availability vs Visual Frame Acquisition.
 * - Independent per-source failure isolation, reconnection tracking, and hard resource limits.
 * - Atomic disk persistence under data/vofi/ + append-only JSONL observation archive.
 * - Strict OBSERVATION-ONLY scientific integration: productionMathMutated is ALWAYS false.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Candle } from '../../contracts/quantContracts.js';
import type {
  VofiApprovalStatus,
  VofiCaptureMethod,
  VofiCaptureSurfaceType,
  VofiEightStageStatuses,
  VofiEvidenceReference,
  VofiExternalVisualObservationLayerSnapshot,
  VofiGdfIngestionGatewayRecord,
  VofiGdfVisualIngestionGatewaySnapshot,
  VofiGeminiLiveConnectionState,
  VofiGeminiLiveStructuredObservation,
  VofiHistoricalSession,
  VofiLatestFrameSnapshot,
  VofiNormalizedObservation,
  VofiObservationReviewStatus,
  VofiObservatorySnapshot,
  VofiOperationalStage,
  VofiOperationalStageState,
  VofiPixelFeatureSummary,
  VofiPlatformProfileId,
  VofiPlatformRecognitionResult,
  VofiQuarantinedObservation,
  VofiResearchApprovalAuditEntry,
  VofiScientificResearchSummary,
  VofiSourceKind,
  VofiSystemLimits,
  VofiYouTubeSource,
} from '../../contracts/vofiContracts.js';
import { getLatestWaterfallSnapshot } from '../realDataWaterfall.js';
import {
  detectTitleKeywordTrap,
  parseYouTubeSourceInput,
  youtubeSourceDiscoveryEngine,
} from './youtubeSourceDiscoveryEngine.js';
import {
  AUTHORIZED_VISUAL_CAPTURE_METHODS,
  resolveVisibilityAndAcquisitionState,
  resolveVofiDataDirectory,
  sanitizePixelFeatureSummary,
  VOFI_MAX_EVIDENCE_BYTES_PER_FRAME,
  youtubeVisualAcquisitionEngine,
} from './youtubeVisualAcquisitionEngine.js';
import {
  platformRecognitionEngine,
  VOFI_RECOGNITION_MODEL_ENHANCED,
  VOFI_RECOGNITION_MODEL_STANDARD,
} from './platformRecognitionEngine.js';
import { visualEventReconstructionEngine } from './visualEventReconstructionEngine.js';
import {
  GEMINI_LIVE_MODEL,
  isGeminiLiveConfigured,
  type ValidatedGeminiLivePayload,
} from './geminiLiveVisualBroker.js';

export const DEFAULT_VOFI_LIMITS: VofiSystemLimits = {
  maxConcurrentVisualStreams: 4,
  maxFpsPerStream: 2,
  maxStoredObservations: 5000,
  maxEvidenceBytesPerFrame: VOFI_MAX_EVIDENCE_BYTES_PER_FRAME,
  maxRetainedEvidenceFiles: 500,
};

interface PersistedVofiStore {
  schemaVersion: 'VOFI-1.0.0';
  updatedAtIso: string;
  sources: VofiYouTubeSource[];
  observations: VofiNormalizedObservation[];
  geminiLiveObservations?: VofiGeminiLiveStructuredObservation[];
  gdfIngestionGatewayRecords?: VofiGdfIngestionGatewayRecord[];
  quarantinedObservations?: VofiQuarantinedObservation[];
  historicalSessions: VofiHistoricalSession[];
  evidenceArchive: VofiEvidenceReference[];
  latestFrameBySource?: Record<string, VofiLatestFrameSnapshot>;
}

export interface RegisterSourceRequest {
  input: string;
  customName?: string | null;
  sourceKindOverride?: 'USER_UPLOADED_VIDEO';
  collectionName?: string;
  priority?: number;
  declaredInstrument?: string | null;
  declaredVenue?: string | null;
  preferredPlatformProfile?: VofiPlatformProfileId | 'AUTO';
  userSuppliedTitle?: string | null;
  durationSec?: number | null;
  samplingIntervalMs?: number;
  selectedForMonitoring?: boolean;
  skipNetworkMetadata?: boolean;
}

export interface UpdateSourceSettingsRequest {
  customName?: string | null;
  enabled?: boolean;
  selectedForMonitoring?: boolean;
  declaredInstrument?: string | null;
  declaredVenue?: string | null;
  preferredPlatformProfile?: VofiPlatformProfileId | 'AUTO';
  samplingIntervalMs?: number;
  priority?: number;
  collectionName?: string;
}

export interface IngestFrameRequest {
  sourceId: string;
  sessionId?: string | null;
  captureMethod: VofiCaptureMethod;
  capturedAtIso?: string;
  videoPlaybackPositionSec?: number | null;
  estimatedVideoDelaySec?: number | null;
  enableVisionOcr?: boolean;
  modelVersion?: string;
  features: Partial<VofiPixelFeatureSummary>;
  /** Optional verified GDF reference candles for deterministic historical/test validation */
  referenceGdfCandles?: Candle[];
}

export interface IngestFrameResult {
  source: VofiYouTubeSource;
  recognition: VofiPlatformRecognitionResult;
  observations: VofiNormalizedObservation[];
  evidenceRef: VofiEvidenceReference;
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
  private readonly sources = new Map<string, VofiYouTubeSource>();
  private readonly observations: VofiNormalizedObservation[] = [];
  private readonly geminiLiveObservations: VofiGeminiLiveStructuredObservation[] = [];
  private readonly gdfIngestionGatewayRecords: VofiGdfIngestionGatewayRecord[] = [];
  private readonly quarantinedObservations: VofiQuarantinedObservation[] = [];
  private readonly historicalSessions = new Map<string, VofiHistoricalSession>();
  private readonly evidenceArchive: VofiEvidenceReference[] = [];
  private readonly latestFrameBySource = new Map<string, VofiLatestFrameSnapshot>();
  private readonly perSourceQueues = new Map<string, Promise<unknown>>();
  private readonly lastFrameIngestTsBySource = new Map<string, number>();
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
      const parsed = JSON.parse(raw) as Partial<PersistedVofiStore>;
      if (Array.isArray(parsed.observations)) {
        this.observations.push(...parsed.observations.slice(-this.limits.maxStoredObservations));
      }
      if (Array.isArray(parsed.geminiLiveObservations)) {
        for (const rawObs of parsed.geminiLiveObservations.slice(-this.limits.maxStoredObservations)) {
          const obs = { ...rawObs } as VofiGeminiLiveStructuredObservation;
          if (!obs.sourceType) {
            obs.sourceType = obs.youtubeVideoId
              ? 'YOUTUBE_LIVESTREAM_CAPTURE'
              : 'DESKTOP_SCREEN_CAPTURE';
          }
          if (!obs.reviewStatus) {
            obs.reviewStatus = obs.ingestedToGdfGateway ? 'APPROVED' : 'PENDING_REVIEW';
          }
          if (obs.reviewedAtIso === undefined) obs.reviewedAtIso = null;
          if (obs.reviewedBy === undefined) obs.reviewedBy = null;
          if (obs.reviewReason === undefined) obs.reviewReason = null;
          if (typeof obs.ingestedToGdfGateway !== 'boolean') obs.ingestedToGdfGateway = false;
          if (obs.ingestedToGdfGatewayAtIso === undefined) obs.ingestedToGdfGatewayAtIso = null;
          this.geminiLiveObservations.push(obs);
        }
      }
      if (Array.isArray(parsed.gdfIngestionGatewayRecords)) {
        this.gdfIngestionGatewayRecords.push(
          ...parsed.gdfIngestionGatewayRecords.slice(-this.limits.maxStoredObservations),
        );
      }
      if (Array.isArray(parsed.quarantinedObservations)) {
        this.quarantinedObservations.push(...parsed.quarantinedObservations.slice(-500));
      }
      if (Array.isArray(parsed.historicalSessions)) {
        for (const sess of parsed.historicalSessions) {
          if (sess?.sessionId) {
            this.historicalSessions.set(sess.sessionId, sess);
          }
        }
      }
      if (Array.isArray(parsed.evidenceArchive)) {
        this.evidenceArchive.push(...parsed.evidenceArchive.slice(-this.limits.maxRetainedEvidenceFiles));
      }
      if (parsed.latestFrameBySource && typeof parsed.latestFrameBySource === 'object') {
        for (const [sid, snap] of Object.entries(parsed.latestFrameBySource)) {
          if (sid && snap?.evidenceRef) {
            this.latestFrameBySource.set(sid, snap);
          }
        }
      }
      if (Array.isArray(parsed.sources)) {
        for (const src of parsed.sources) {
          if (src?.sourceId) {
            // Backward-compatible hydration for upgraded VOFI fields
            if (src.customName === undefined) src.customName = null;
            if (typeof src.enabled !== 'boolean') src.enabled = true;
            if (typeof src.selectedForMonitoring !== 'boolean') src.selectedForMonitoring = Boolean(src.embedUrl);
            if (!Number.isFinite(src.samplingIntervalMs) || src.samplingIntervalMs < 1000) {
              src.samplingIntervalMs = 3000;
            }
            // Strict default OFF for mathematical research approval
            if (typeof src.researchApproved !== 'boolean') src.researchApproved = false;
            if (src.researchApprovedAtIso === undefined) src.researchApprovedAtIso = null;
            if (!Array.isArray(src.researchApprovalHistory)) src.researchApprovalHistory = [];
            if (src.diagnostics) {
              src.diagnostics.geminiLiveState = 'DISCONNECTED';
              if (typeof src.diagnostics.geminiLiveFramesSent !== 'number') src.diagnostics.geminiLiveFramesSent = 0;
              if (typeof src.diagnostics.geminiLiveFramesDropped !== 'number') src.diagnostics.geminiLiveFramesDropped = 0;
              if (typeof src.diagnostics.geminiLiveObservationsAccepted !== 'number') {
                src.diagnostics.geminiLiveObservationsAccepted = 0;
              }
              if (typeof src.diagnostics.geminiLiveObservationsQuarantined !== 'number') {
                src.diagnostics.geminiLiveObservationsQuarantined = 0;
              }
              if (src.diagnostics.geminiLiveLastObservationAtIso === undefined) {
                src.diagnostics.geminiLiveLastObservationAtIso = null;
              }
            }
            this.recomputeSourceVisibility(src);
            this.sources.set(src.sourceId, src);
          }
        }
      }
    } catch {
      // Non-fatal: start fresh if store file was empty or malformed
    }
  }

  private saveToDisk(): void {
    if (!this.persistEnabled) return;
    try {
      const latestFramesObj: Record<string, VofiLatestFrameSnapshot> = {};
      for (const [k, v] of this.latestFrameBySource.entries()) {
        if (this.sources.has(k)) {
          latestFramesObj[k] = v;
        }
      }
      const payload: PersistedVofiStore = {
        schemaVersion: 'VOFI-1.0.0',
        updatedAtIso: new Date().toISOString(),
        sources: Array.from(this.sources.values()),
        observations: this.observations.slice(-this.limits.maxStoredObservations),
        geminiLiveObservations: this.geminiLiveObservations.slice(-this.limits.maxStoredObservations),
        gdfIngestionGatewayRecords: this.gdfIngestionGatewayRecords.slice(-this.limits.maxStoredObservations),
        quarantinedObservations: this.quarantinedObservations.slice(-500),
        historicalSessions: Array.from(this.historicalSessions.values()),
        evidenceArchive: this.evidenceArchive.slice(-this.limits.maxRetainedEvidenceFiles),
        latestFrameBySource: latestFramesObj,
      };
      const tmpPath = `${this.storeFilePath}.tmp_${process.pid}_${Date.now()}`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.storeFilePath);
    } catch {
      // Swallow disk write failure without crashing live streams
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
   * Independent per-source serialized execution queue.
   * Ensures errors or latency in one source NEVER block or corrupt sibling streams.
   */
  private enqueueForSource<T>(sourceId: string, task: () => Promise<T>): Promise<T> {
    const src = this.sources.get(sourceId);
    if (src) {
      src.diagnostics.queueDepth += 1;
    }
    const previous = this.perSourceQueues.get(sourceId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(async () => {
        try {
          return await task();
        } finally {
          const s = this.sources.get(sourceId);
          if (s && s.diagnostics.queueDepth > 0) {
            s.diagnostics.queueDepth -= 1;
          }
        }
      });
    this.perSourceQueues.set(sourceId, next);
    return next;
  }

  /**
   * Computes the strict 5-stage operational status ladder for a source.
   * NEVER claims a higher stage than is genuinely verified by telemetry and ingested frames.
   */
  public computeOperationalStage(src: VofiYouTubeSource): VofiOperationalStageState {
    const playerEmbedded =
      Boolean(src.playbackAvailable) &&
      (src.sourceKind === 'USER_UPLOADED_VIDEO' ||
        ['READY', 'PLAYING', 'PAUSED', 'BUFFERING', 'ENDED'].includes(src.playerState?.playerStatus));
    const videoPlaying = src.playerState?.playerStatus === 'PLAYING';
    const visualAcquisitionActive =
      AUTHORIZED_VISUAL_CAPTURE_METHODS.has(src.captureMethod) &&
      (src.runState === 'RUNNING' || src.diagnostics.framesIngested > 0);
    const frameProcessingSuccessful =
      visualAcquisitionActive &&
      src.diagnostics.framesIngested > 0 &&
      !src.diagnostics.isolatedFailureActive;
    const observationsValidated =
      frameProcessingSuccessful &&
      this.observations.some(
        (o) =>
          o.sourceId === src.sourceId &&
          (o.validationStatus === 'ALIGNED_WITH_GDF' || o.validationStatus === 'DIVERGENT_FROM_GDF'),
      );

    let currentStage: VofiOperationalStage = 'REGISTERED_IDLE';
    let stageNumber: 0 | 1 | 2 | 3 | 4 | 5 = 0;
    let stageLimitationNote =
      'Source registered. Approve and open in Livestream Observatory to mount official YouTube player.';

    if (observationsValidated) {
      currentStage = 'OBSERVATIONS_VALIDATED';
      stageNumber = 5;
      stageLimitationNote =
        'Real visual frames processed and extracted prices cross-checked against independent GDF market data (observation-only).';
    } else if (frameProcessingSuccessful) {
      currentStage = 'FRAME_PROCESSING_SUCCESSFUL';
      stageNumber = 4;
      stageLimitationNote =
        'Authorized visual frames processed successfully. Calibrate or OCR price axis (and sync GDF market data) to achieve Stage 5 numerical validation.';
    } else if (visualAcquisitionActive) {
      currentStage = 'VISUAL_ACQUISITION_ACTIVE';
      stageNumber = 3;
      stageLimitationNote =
        'Authorized visual acquisition active; awaiting first processed frame.';
    } else if (videoPlaying) {
      currentStage = 'VIDEO_PLAYING';
      stageNumber = 2;
      stageLimitationNote =
        'Official YouTube player is playing, but visual frame acquisition is NOT active. Cross-origin YouTube iframes block direct pixel access — start Authorized Screen Capture (Desktop) or Upload Authorized Frames / Recording (Mobile & Desktop).';
    } else if (playerEmbedded) {
      currentStage = 'PLAYER_EMBEDDED';
      stageNumber = 1;
      stageLimitationNote =
        'Official YouTube player embedded. Press Play and authorize a supported visual capture method to extract market observations.';
    } else if (!src.enabled) {
      stageLimitationNote = 'Source is currently disabled by operator.';
    } else if (src.metadata?.liveBroadcastStatus === 'OFFLINE_OR_UNAVAILABLE') {
      stageLimitationNote = 'YouTube reported this stream/video as offline, private, or unavailable.';
    }

    return {
      currentStage,
      stageNumber,
      stages: {
        playerEmbedded,
        videoPlaying,
        visualAcquisitionActive,
        frameProcessingSuccessful,
        observationsValidated,
      },
      stageLimitationNote,
    };
  }

  /**
   * Computes the 8 strictly separated independent status indicators (never collapsed into a single READY badge).
   */
  public computeEightStageStatuses(src: VofiYouTubeSource): VofiEightStageStatuses {
    const playerReady =
      Boolean(src.playbackAvailable) &&
      (src.sourceKind === 'USER_UPLOADED_VIDEO' ||
        ['READY', 'PLAYING', 'PAUSED', 'BUFFERING', 'ENDED'].includes(src.playerState?.playerStatus));
    const screenCaptureAuthorized =
      AUTHORIZED_VISUAL_CAPTURE_METHODS.has(src.captureMethod) &&
      (src.runState === 'RUNNING' ||
        (src.diagnostics.geminiLiveFramesSent ?? 0) > 0 ||
        src.diagnostics.framesIngested > 0);
    const frameAcquisitionActive =
      screenCaptureAuthorized &&
      (src.diagnostics.geminiLiveState === 'CONNECTED' ||
        src.runState === 'RUNNING' ||
        (src.diagnostics.geminiLiveFramesSent ?? 0) > 0 ||
        src.diagnostics.framesIngested > 0);
    const geminiSessionConnected = src.diagnostics.geminiLiveState === 'CONNECTED';
    const hasAcceptedLiveObs =
      (src.diagnostics.geminiLiveObservationsAccepted ?? 0) > 0 ||
      this.geminiLiveObservations.some((o) => o.sourceId === src.sourceId);
    const frameAnalysisSuccessful =
      hasAcceptedLiveObs ||
      (src.diagnostics.framesIngested > 0 && !src.diagnostics.isolatedFailureActive);
    const observationReceived =
      hasAcceptedLiveObs || this.observations.some((o) => o.sourceId === src.sourceId);
    const researchApproved = Boolean(src.researchApproved);
    const validationPassed =
      this.geminiLiveObservations.some(
        (o) =>
          o.sourceId === src.sourceId &&
          o.schemaValidated &&
          o.validationStatus === 'ALIGNED_WITH_GDF',
      ) ||
      this.observations.some(
        (o) => o.sourceId === src.sourceId && o.validationStatus === 'ALIGNED_WITH_GDF',
      );

    return {
      playerReady,
      screenCaptureAuthorized,
      frameAcquisitionActive,
      geminiSessionConnected,
      frameAnalysisSuccessful,
      observationReceived,
      researchApproved,
      validationPassed,
    };
  }

  private recomputeSourceVisibility(src: VofiYouTubeSource): void {
    const hasSession = Array.from(this.historicalSessions.values()).some(
      (s) => s.sourceId === src.sourceId,
    );
    const resolved = resolveVisibilityAndAcquisitionState({
      sourceKind: src.sourceKind,
      hasEmbeddableVideoId: Boolean(src.youtubeVideoId && src.embedUrl),
      captureMethod: src.captureMethod,
      framesIngested: src.diagnostics.framesIngested,
      hasHistoricalSession: hasSession,
    });
    src.visibilityState = resolved.visibilityState;
    src.playbackAvailable = resolved.playbackAvailable;
    src.visualAnalysisAvailable = resolved.visualAnalysisAvailable;
    src.acquisitionLimitationReason = resolved.acquisitionLimitationReason;
    src.operationalStage = this.computeOperationalStage(src);
    src.eightStageStatuses = this.computeEightStageStatuses(src);
  }

  private getActiveVisualStreamCount(excludeSourceId?: string): number {
    let count = 0;
    for (const s of this.sources.values()) {
      if (excludeSourceId && s.sourceId === excludeSourceId) continue;
      if (s.runState === 'RUNNING' && s.visibilityState === 'VISUAL_ANALYSIS_ACTIVE') {
        count += 1;
      }
    }
    return count;
  }

  /**
   * Registers a YouTube video URL/ID, YouTube channel URL/ID/@handle, or eligible local uploaded recording.
   * Always initializes YouTube sources in `PENDING_REVIEW` (anti-auto-trust) and enforces strict visibility separation.
   */
  public async registerSource(req: RegisterSourceRequest): Promise<VofiYouTubeSource> {
    const nowIso = new Date().toISOString();
    const collectionName = String(req.collectionName || 'Gold & Macro Order Flow').trim().slice(0, 64) || 'Default';
    const priority = Math.max(1, Math.min(5, Math.round(Number(req.priority ?? 3)) || 3));
    const preferredPlatformProfile: VofiPlatformProfileId | 'AUTO' = req.preferredPlatformProfile ?? 'AUTO';
    const customName =
      typeof req.customName === 'string' && req.customName.trim().length > 0
        ? req.customName.trim().slice(0, 80)
        : null;
    const samplingIntervalMs = Math.max(
      1000,
      Math.min(30_000, Math.round(Number(req.samplingIntervalMs ?? 3000)) || 3000),
    );

    // Branch A: User-uploaded local/authorized historical recording
    if (req.sourceKindOverride === 'USER_UPLOADED_VIDEO') {
      const cleanTitle = String(req.userSuppliedTitle || customName || req.input || 'User Uploaded Recording')
        .trim()
        .slice(0, 140);
      const kw = detectTitleKeywordTrap(cleanTitle);
      const sourceId = makeId('vofi_rec');
      const src: VofiYouTubeSource = {
        sourceId,
        customName,
        enabled: true,
        selectedForMonitoring: req.selectedForMonitoring !== false,
        samplingIntervalMs,
        sourceKind: 'USER_UPLOADED_VIDEO',
        youtubeVideoId: null,
        channelId: null,
        sourceUrl: `local-recording://${sourceId}`,
        embedUrl: null,
        collectionName,
        priority,
        approvalStatus: 'APPROVED',
        approvedAtIso: nowIso,
        approvedBy: 'local_operator_upload',
        researchApproved: false,
        researchApprovedAtIso: null,
        researchApprovalHistory: [],
        declaredInstrument: req.declaredInstrument?.trim().slice(0, 32) || 'XAUUSD / GC',
        declaredVenue: req.declaredVenue?.trim().slice(0, 32) || null,
        preferredPlatformProfile,
        runState: 'STOPPED',
        visibilityState: 'HISTORICAL_RECORDING_READY',
        operationalStage: {
          currentStage: 'REGISTERED_IDLE',
          stageNumber: 0,
          stages: {
            playerEmbedded: false,
            videoPlaying: false,
            visualAcquisitionActive: false,
            frameProcessingSuccessful: false,
            observationsValidated: false,
          },
          stageLimitationNote: '',
        },
        eightStageStatuses: {
          playerReady: false,
          screenCaptureAuthorized: false,
          frameAcquisitionActive: false,
          geminiSessionConnected: false,
          frameAnalysisSuccessful: false,
          observationReceived: false,
          researchApproved: false,
          validationPassed: false,
        },
        captureMethod: 'USER_UPLOADED_RECORDING',
        playbackAvailable: true,
        visualAnalysisAvailable: false,
        acquisitionLimitationReason: null,
        metadata: {
          title: cleanTitle,
          channelTitle: 'User-Authorized Local Recording',
          channelId: null,
          channelUrl: null,
          thumbnailUrl: null,
          publishedAtIso: nowIso,
          liveBroadcastStatus: 'COMPLETED_RECORDING',
          actualStartTimeIso: null,
          scheduledStartTimeIso: null,
          concurrentViewers: null,
          liveChatId: null,
          liveChatAvailable: false,
          durationSec:
            req.durationSec !== null && req.durationSec !== undefined && Number.isFinite(req.durationSec)
              ? Math.max(0, Number(req.durationSec))
              : null,
          provenance: 'LOCAL_FILE_METADATA',
          metadataFetchedAtIso: nowIso,
          unavailableFields: ['youtubeVideoId (local recording)'],
          titleKeywordMatchOnly: kw.titleKeywordMatchOnly,
          trustWarningEn:
            'User-supplied local recording. Verify instrument, venue, and timestamp alignment before drawing historical conclusions.',
        },
        diagnostics: {
          framesIngested: 0,
          framesFailed: 0,
          lastFrameAtIso: null,
          lastProcessingLatencyMs: null,
          avgProcessingLatencyMs: null,
          estimatedVideoDelaySec: 0,
          reconnectAttempts: 0,
          lastError: null,
          isolatedFailureActive: false,
          queueDepth: 0,
        },
        playerState: {
          playerStatus: 'UNLOADED',
          playbackPositionSec: 0,
          lastPlayerError: null,
          updatedAtIso: nowIso,
        },
        createdAtIso: nowIso,
        updatedAtIso: nowIso,
      };
      this.recomputeSourceVisibility(src);
      this.sources.set(src.sourceId, src);
      this.saveToDisk();
      return src;
    }

    // Branch B: Strict YouTube URL / ID / Channel parsing (rejects non-YouTube domains)
    const parsed = parseYouTubeSourceInput(req.input);
    if (!parsed.valid) {
      throw new Error(parsed.error || 'Invalid YouTube source input');
    }

    // Deduplicate existing YouTube video/channel source if already registered
    for (const existing of this.sources.values()) {
      if (
        (parsed.youtubeVideoId && existing.youtubeVideoId === parsed.youtubeVideoId) ||
        (!parsed.youtubeVideoId && parsed.channelId && existing.channelId === parsed.channelId) ||
        (!parsed.youtubeVideoId && !parsed.channelId && existing.sourceUrl === parsed.canonicalSourceUrl)
      ) {
        if (customName !== null) existing.customName = customName;
        existing.collectionName = collectionName;
        existing.priority = priority;
        existing.samplingIntervalMs = samplingIntervalMs;
        if (req.declaredInstrument !== undefined) existing.declaredInstrument = req.declaredInstrument;
        if (req.declaredVenue !== undefined) existing.declaredVenue = req.declaredVenue;
        if (req.preferredPlatformProfile) existing.preferredPlatformProfile = req.preferredPlatformProfile;
        existing.updatedAtIso = nowIso;
        this.recomputeSourceVisibility(existing);
        this.saveToDisk();
        return existing;
      }
    }

    const { metadata, inferredSourceKind } =
      await youtubeSourceDiscoveryEngine.fetchMetadataForParsedSource(parsed, {
        skipNetwork: req.skipNetworkMetadata,
        userSuppliedTitle: req.userSuppliedTitle ?? customName,
      });

    const sourceId = makeId('vofi_yt');
    const sourceKind: VofiSourceKind = inferredSourceKind;

    const src: VofiYouTubeSource = {
      sourceId,
      customName,
      enabled: true,
      selectedForMonitoring: req.selectedForMonitoring ?? Boolean(parsed.embedUrl),
      samplingIntervalMs,
      sourceKind,
      youtubeVideoId: parsed.youtubeVideoId,
      channelId: metadata.channelId ?? parsed.channelId,
      sourceUrl: parsed.canonicalSourceUrl,
      embedUrl: parsed.embedUrl,
      collectionName,
      priority,
      // CRITICAL ANTI-AUTO-TRUST: Always starts in PENDING_REVIEW & researchApproved=false!
      approvalStatus: 'PENDING_REVIEW',
      approvedAtIso: null,
      approvedBy: null,
      researchApproved: false,
      researchApprovedAtIso: null,
      researchApprovalHistory: [],
      declaredInstrument: req.declaredInstrument?.trim().slice(0, 32) || null,
      declaredVenue: req.declaredVenue?.trim().slice(0, 32) || null,
      preferredPlatformProfile,
      runState: 'STOPPED',
      visibilityState: parsed.embedUrl ? 'EMBEDDED_PLAYBACK_ONLY' : 'METADATA_ONLY',
      operationalStage: {
        currentStage: 'REGISTERED_IDLE',
        stageNumber: 0,
        stages: {
          playerEmbedded: false,
          videoPlaying: false,
          visualAcquisitionActive: false,
          frameProcessingSuccessful: false,
          observationsValidated: false,
        },
        stageLimitationNote: '',
      },
      eightStageStatuses: {
        playerReady: false,
        screenCaptureAuthorized: false,
        frameAcquisitionActive: false,
        geminiSessionConnected: false,
        frameAnalysisSuccessful: false,
        observationReceived: false,
        researchApproved: false,
        validationPassed: false,
      },
      captureMethod: 'NONE_PLAYBACK_ONLY',
      playbackAvailable: Boolean(parsed.embedUrl),
      visualAnalysisAvailable: false,
      acquisitionLimitationReason: null,
      metadata,
      diagnostics: {
        framesIngested: 0,
        framesFailed: 0,
        lastFrameAtIso: null,
        lastProcessingLatencyMs: null,
        avgProcessingLatencyMs: null,
        estimatedVideoDelaySec: null,
        reconnectAttempts: 0,
        lastError: null,
        isolatedFailureActive: false,
        queueDepth: 0,
        geminiLiveState: 'DISCONNECTED',
        geminiLiveFramesSent: 0,
        geminiLiveFramesDropped: 0,
        geminiLiveObservationsAccepted: 0,
        geminiLiveObservationsQuarantined: 0,
        geminiLiveLastObservationAtIso: null,
      },
      playerState: {
        playerStatus: 'UNLOADED',
        playbackPositionSec: null,
        lastPlayerError: null,
        updatedAtIso: nowIso,
      },
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };

    this.recomputeSourceVisibility(src);
    this.sources.set(src.sourceId, src);
    this.saveToDisk();
    return src;
  }

  /**
   * Registers an explicit user-authorized Desktop Live Screen / Tab / Window Capture source
   * for Panel 14 (`navigator.mediaDevices.getDisplayMedia()`).
   * CRITICAL INVARIANT: `researchApproved` ALWAYS defaults to `false` (OFF), and all captured
   * observations remain isolated in `PENDING_REVIEW` until explicitly approved by the user.
   */
  public registerDesktopScreenCaptureSource(req: {
    customName?: string | null;
    displaySurface?: 'browser' | 'window' | 'monitor' | 'unknown';
    declaredInstrument?: string | null;
    declaredVenue?: string | null;
    preferredPlatformProfile?: VofiPlatformProfileId | 'AUTO';
    samplingIntervalMs?: number;
    actor?: string;
  }): VofiYouTubeSource {
    const nowIso = new Date().toISOString();
    const surface = req.displaySurface || 'browser';
    const surfaceLabel =
      surface === 'browser'
        ? 'Browser Tab'
        : surface === 'window'
          ? 'Browser Window'
          : surface === 'monitor'
            ? 'Entire Screen'
            : 'Desktop Display';
    const cleanName =
      typeof req.customName === 'string' && req.customName.trim().length > 0
        ? req.customName.trim().slice(0, 80)
        : `Desktop Screen Capture (${surfaceLabel})`;
    const samplingIntervalMs = Math.max(
      1000,
      Math.min(30_000, Math.round(Number(req.samplingIntervalMs ?? 2000)) || 2000),
    );
    const sourceId = makeId('vofi_scr');
    const src: VofiYouTubeSource = {
      sourceId,
      customName: cleanName,
      enabled: true,
      selectedForMonitoring: true,
      samplingIntervalMs,
      sourceKind: 'DESKTOP_SCREEN_CAPTURE',
      youtubeVideoId: null,
      channelId: null,
      sourceUrl: `desktop-capture://${surface}/${sourceId}`,
      embedUrl: null,
      collectionName: 'Desktop Live Screen Capture',
      priority: 1,
      approvalStatus: 'APPROVED',
      approvedAtIso: nowIso,
      approvedBy: String(req.actor || 'desktop_operator').slice(0, 48),
      // CRITICAL: Research contribution ALWAYS defaults to OFF (false)
      researchApproved: false,
      researchApprovedAtIso: null,
      researchApprovalHistory: [],
      declaredInstrument: req.declaredInstrument?.trim().slice(0, 32) || 'XAUUSD / GC',
      declaredVenue: req.declaredVenue?.trim().slice(0, 32) || null,
      preferredPlatformProfile: req.preferredPlatformProfile ?? 'AUTO',
      runState: 'STOPPED',
      visibilityState: 'METADATA_ONLY',
      operationalStage: {
        currentStage: 'REGISTERED_IDLE',
        stageNumber: 0,
        stages: {
          playerEmbedded: false,
          videoPlaying: false,
          visualAcquisitionActive: false,
          frameProcessingSuccessful: false,
          observationsValidated: false,
        },
        stageLimitationNote: '',
      },
      eightStageStatuses: {
        playerReady: false,
        screenCaptureAuthorized: false,
        frameAcquisitionActive: false,
        geminiSessionConnected: false,
        frameAnalysisSuccessful: false,
        observationReceived: false,
        researchApproved: false,
        validationPassed: false,
      },
      captureMethod: 'AUTHORIZED_BROWSER_SCREEN_CAPTURE',
      playbackAvailable: false,
      visualAnalysisAvailable: false,
      acquisitionLimitationReason: 'Awaiting user-authorized MediaStream frames.',
      metadata: {
        title: cleanName,
        channelTitle: `Desktop ${surfaceLabel} (getDisplayMedia)`,
        channelId: null,
        channelUrl: null,
        thumbnailUrl: null,
        publishedAtIso: nowIso,
        liveBroadcastStatus: 'LIVE',
        actualStartTimeIso: nowIso,
        scheduledStartTimeIso: null,
        concurrentViewers: null,
        liveChatId: null,
        liveChatAvailable: false,
        durationSec: null,
        provenance: 'USER_REGISTERED_UNVERIFIED',
        metadataFetchedAtIso: nowIso,
        unavailableFields: ['youtubeVideoId (direct desktop screen capture)'],
        titleKeywordMatchOnly: false,
        trustWarningEn:
          'User-authorized desktop screen/tab/window capture. Observations remain isolated in Pending Review until explicitly approved for GDF research.',
      },
      diagnostics: {
        framesIngested: 0,
        framesFailed: 0,
        lastFrameAtIso: null,
        lastProcessingLatencyMs: null,
        avgProcessingLatencyMs: null,
        estimatedVideoDelaySec: 0,
        reconnectAttempts: 0,
        lastError: null,
        isolatedFailureActive: false,
        queueDepth: 0,
        geminiLiveState: 'DISCONNECTED',
        geminiLiveFramesSent: 0,
        geminiLiveFramesDropped: 0,
        geminiLiveObservationsAccepted: 0,
        geminiLiveObservationsQuarantined: 0,
        geminiLiveLastObservationAtIso: null,
      },
      playerState: {
        playerStatus: 'UNLOADED',
        playbackPositionSec: null,
        lastPlayerError: null,
        updatedAtIso: nowIso,
      },
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
    };

    this.recomputeSourceVisibility(src);
    this.sources.set(src.sourceId, src);
    this.saveToDisk();
    return src;
  }

  public updateSourceSettings(sourceId: string, patch: UpdateSourceSettingsRequest): VofiYouTubeSource {
    const src = this.sources.get(sourceId);
    if (!src) throw new Error(`VOFI source "${sourceId}" not found.`);
    const nowIso = new Date().toISOString();

    if (patch.customName !== undefined) {
      src.customName =
        typeof patch.customName === 'string' && patch.customName.trim().length > 0
          ? patch.customName.trim().slice(0, 80)
          : null;
    }
    if (typeof patch.enabled === 'boolean') {
      src.enabled = patch.enabled;
      if (!patch.enabled) {
        src.runState = 'STOPPED';
        src.selectedForMonitoring = false;
      }
    }
    if (typeof patch.selectedForMonitoring === 'boolean') {
      src.selectedForMonitoring = patch.selectedForMonitoring && src.enabled;
    }
    if (patch.declaredInstrument !== undefined) {
      src.declaredInstrument = patch.declaredInstrument?.trim().slice(0, 32) || null;
    }
    if (patch.declaredVenue !== undefined) {
      src.declaredVenue = patch.declaredVenue?.trim().slice(0, 32) || null;
    }
    if (patch.preferredPlatformProfile) {
      src.preferredPlatformProfile = patch.preferredPlatformProfile;
    }
    if (patch.samplingIntervalMs !== undefined && Number.isFinite(patch.samplingIntervalMs)) {
      src.samplingIntervalMs = Math.max(1000, Math.min(30_000, Math.round(patch.samplingIntervalMs)));
    }
    if (patch.priority !== undefined && Number.isFinite(patch.priority)) {
      src.priority = Math.max(1, Math.min(5, Math.round(patch.priority)));
    }
    if (typeof patch.collectionName === 'string' && patch.collectionName.trim()) {
      src.collectionName = patch.collectionName.trim().slice(0, 64);
    }

    this.recomputeSourceVisibility(src);
    src.updatedAtIso = nowIso;
    this.saveToDisk();
    return src;
  }

  public async refreshSourceStatus(sourceId: string): Promise<VofiYouTubeSource> {
    const src = this.sources.get(sourceId);
    if (!src) throw new Error(`VOFI source "${sourceId}" not found.`);
    if (src.sourceKind === 'USER_UPLOADED_VIDEO') {
      return src;
    }
    const parsed = parseYouTubeSourceInput(src.sourceUrl);
    if (!parsed.valid) {
      return src;
    }
    const { metadata, inferredSourceKind } =
      await youtubeSourceDiscoveryEngine.fetchMetadataForParsedSource(parsed, {
        userSuppliedTitle: src.customName || src.metadata.title,
      });
    src.metadata = metadata;
    src.sourceKind = inferredSourceKind;
    if (metadata.channelId) src.channelId = metadata.channelId;
    this.recomputeSourceVisibility(src);
    src.updatedAtIso = new Date().toISOString();
    this.saveToDisk();
    return src;
  }

  public approveSource(
    sourceId: string,
    decision: Exclude<VofiApprovalStatus, 'PENDING_REVIEW'>,
    operatorName = 'gdf_operator',
    overrides?: { declaredInstrument?: string | null; declaredVenue?: string | null },
  ): VofiYouTubeSource {
    const src = this.sources.get(sourceId);
    if (!src) throw new Error(`VOFI source "${sourceId}" not found.`);
    const nowIso = new Date().toISOString();
    src.approvalStatus = decision;
    src.approvedAtIso = decision === 'APPROVED' ? nowIso : null;
    src.approvedBy = decision === 'APPROVED' ? operatorName.slice(0, 48) : null;
    if (overrides?.declaredInstrument !== undefined) {
      src.declaredInstrument = overrides.declaredInstrument?.trim().slice(0, 32) || null;
    }
    if (overrides?.declaredVenue !== undefined) {
      src.declaredVenue = overrides.declaredVenue?.trim().slice(0, 32) || null;
    }
    if (decision === 'REJECTED') {
      src.runState = 'STOPPED';
    }
    src.updatedAtIso = nowIso;
    this.saveToDisk();
    return src;
  }

  /**
   * Independent stream lifecycle controls with failure isolation and hard concurrency limits.
   */
  public controlSource(
    sourceId: string,
    action:
      | 'START'
      | 'PAUSE'
      | 'STOP'
      | 'RECONNECT'
      | 'ISOLATE_ERROR'
      | 'SET_PRIORITY'
      | 'SET_COLLECTION'
      | 'SET_PROFILE',
    payload?: {
      errorMessage?: string;
      priority?: number;
      collectionName?: string;
      preferredPlatformProfile?: VofiPlatformProfileId | 'AUTO';
    },
  ): VofiYouTubeSource {
    const src = this.sources.get(sourceId);
    if (!src) throw new Error(`VOFI source "${sourceId}" not found.`);
    const nowIso = new Date().toISOString();

    if (action === 'START') {
      if (src.approvalStatus !== 'APPROVED') {
        throw new Error(
          `Source "${src.metadata.title}" is ${src.approvalStatus}. Manual approval is required before starting monitoring.`,
        );
      }
      if (
        src.visibilityState === 'VISUAL_ANALYSIS_ACTIVE' &&
        this.getActiveVisualStreamCount(sourceId) >= this.limits.maxConcurrentVisualStreams
      ) {
        throw new Error(
          `Concurrent visual stream limit (${this.limits.maxConcurrentVisualStreams}) reached. Pause or stop another visual stream first.`,
        );
      }
      src.runState = 'RUNNING';
      src.diagnostics.isolatedFailureActive = false;
      src.diagnostics.lastError = null;
    } else if (action === 'PAUSE') {
      src.runState = 'PAUSED';
    } else if (action === 'STOP') {
      src.runState = 'STOPPED';
      if (src.captureMethod === 'AUTHORIZED_BROWSER_SCREEN_CAPTURE') {
        src.captureMethod = 'NONE_PLAYBACK_ONLY';
      }
    } else if (action === 'RECONNECT') {
      src.diagnostics.reconnectAttempts += 1;
      src.diagnostics.isolatedFailureActive = false;
      src.diagnostics.lastError = null;
      src.runState = src.approvalStatus === 'APPROVED' ? 'RUNNING' : 'RECONNECTING';
    } else if (action === 'ISOLATE_ERROR') {
      // Strictly isolates failure to THIS source without touching sibling streams
      src.runState = 'ERROR';
      src.diagnostics.isolatedFailureActive = true;
      src.diagnostics.lastError =
        String(payload?.errorMessage || 'Isolated stream acquisition error').slice(0, 240);
      src.diagnostics.framesFailed += 1;
    } else if (action === 'SET_PRIORITY') {
      src.priority = Math.max(1, Math.min(5, Math.round(Number(payload?.priority ?? src.priority)) || 3));
    } else if (action === 'SET_COLLECTION') {
      src.collectionName = String(payload?.collectionName || src.collectionName).trim().slice(0, 64) || 'Default';
    } else if (action === 'SET_PROFILE' && payload?.preferredPlatformProfile) {
      src.preferredPlatformProfile = payload.preferredPlatformProfile;
    }

    this.recomputeSourceVisibility(src);
    src.updatedAtIso = nowIso;
    this.saveToDisk();
    return src;
  }

  /**
   * Synchronizes official YouTube IFrame Player telemetry (status, playback position, errors).
   * CRITICAL: Never upgrades visibilityState to VISUAL_ANALYSIS_ACTIVE just because the embedded
   * YouTube player is PLAYING!
   */
  public updatePlayerState(
    sourceId: string,
    update: {
      playerStatus: VofiYouTubeSource['playerState']['playerStatus'];
      playbackPositionSec?: number | null;
      lastPlayerError?: string | null;
    },
  ): VofiYouTubeSource {
    const src = this.sources.get(sourceId);
    if (!src) throw new Error(`VOFI source "${sourceId}" not found.`);
    const nowIso = new Date().toISOString();

    src.playerState = {
      playerStatus: update.playerStatus,
      playbackPositionSec:
        update.playbackPositionSec !== undefined && update.playbackPositionSec !== null && Number.isFinite(update.playbackPositionSec)
          ? Math.max(0, Number(update.playbackPositionSec))
          : src.playerState.playbackPositionSec,
      lastPlayerError: update.lastPlayerError ?? null,
      updatedAtIso: nowIso,
    };

    if (update.playerStatus === 'ERROR' && update.lastPlayerError) {
      src.diagnostics.lastError = `YouTube Player Error: ${update.lastPlayerError}`;
    }

    // Recompute visibility: playing in an embedded iframe without authorized capture stays EMBEDDED_PLAYBACK_ONLY!
    this.recomputeSourceVisibility(src);
    src.updatedAtIso = nowIso;
    this.saveToDisk();
    return src;
  }

  public deleteSource(sourceId: string): boolean {
    const existed = this.sources.delete(sourceId);
    if (existed) {
      visualEventReconstructionEngine.resetSourceState(`src:${sourceId}`);
      this.perSourceQueues.delete(sourceId);
      this.lastFrameIngestTsBySource.delete(sourceId);
      this.latestFrameBySource.delete(sourceId);
      this.saveToDisk();
    }
    return existed;
  }

  public getSource(sourceId: string): VofiYouTubeSource | null {
    return this.sources.get(sourceId) ?? null;
  }

  /**
   * Creates an eligible historical video analysis session (completed YouTube recording or user-uploaded video).
   */
  public createHistoricalSession(params: {
    sourceId: string;
    title?: string;
    captureMethod?: VofiCaptureMethod;
    durationSec?: number | null;
  }): VofiHistoricalSession {
    const src = this.sources.get(params.sourceId);
    if (!src) throw new Error(`VOFI source "${params.sourceId}" not found.`);

    const captureMethod = params.captureMethod ?? 'USER_UPLOADED_RECORDING';
    if (!AUTHORIZED_VISUAL_CAPTURE_METHODS.has(captureMethod)) {
      throw new Error(`Historical session requires an authorized capture method, received "${captureMethod}".`);
    }

    const nowIso = new Date().toISOString();
    const session: VofiHistoricalSession = {
      sessionId: makeId('vofi_hist'),
      sourceId: src.sourceId,
      youtubeVideoId: src.youtubeVideoId,
      title: params.title?.trim().slice(0, 140) || `Historical Analysis — ${src.metadata.title}`,
      captureMethod,
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
      modelVersionUsed: VOFI_RECOGNITION_MODEL_STANDARD,
      reprocessedCount: 0,
      frameCount: 0,
      observationCount: 0,
      durationSec: params.durationSec ?? src.metadata.durationSec ?? null,
      frameIndex: [],
      historicalComparisonSummary: {
        validatedCount: 0,
        alignedCount: 0,
        divergentCount: 0,
        unverifiableCount: 0,
        avgPriceDeviationUsd: null,
      },
    };

    this.historicalSessions.set(session.sessionId, session);
    this.recomputeSourceVisibility(src);
    this.saveToDisk();
    return session;
  }

  public getHistoricalSession(sessionId: string): {
    session: VofiHistoricalSession;
    observations: VofiNormalizedObservation[];
  } | null {
    const session = this.historicalSessions.get(sessionId);
    if (!session) return null;
    const obs = this.observations.filter((o) => o.sessionId === sessionId);
    return { session, observations: obs };
  }

  /**
   * Independent GDF market-data validation (Phase 9).
   * Compares visually extracted price & timing against independent GDF market candles (never self-referential).
   */
  private validateObservationAgainstIndependentGdfData(
    obs: VofiNormalizedObservation,
    explicitCandles?: Candle[],
  ): void {
    const estimatedPrice = obs.numericalExtraction.estimatedPriceUsd;
    if (estimatedPrice === null || !Number.isFinite(estimatedPrice)) {
      obs.validationStatus = 'UNVERIFIABLE_NO_PRICE_OCR';
      obs.validationDetails = {
        gdfReferencePriceUsd: null,
        gdfReferenceTimestampIso: null,
        gdfInstrumentIdentity: null,
        priceDeviationUsd: null,
        priceDeviationPct: null,
        postEventForwardReturnBps: null,
        validationNote: 'Price axis uncalibrated in visual frame; cannot numerically cross-check against GDF.',
      };
      return;
    }

    const asset = inferGdfAssetFromInstrument(obs.instrumentIdentity);
    let candles: Candle[] = explicitCandles ?? [];
    let gdfInstrumentIdentity = asset === 'BTC' ? 'BTC-USD (GDF Waterfall)' : 'XAUUSD / GC (GDF Waterfall)';

    if (candles.length === 0) {
      const snap = getLatestWaterfallSnapshot('15m', asset) ?? getLatestWaterfallSnapshot('1h', asset);
      if (snap && Array.isArray(snap.candles) && snap.candles.length > 0) {
        candles = snap.candles;
        gdfInstrumentIdentity = `${snap.activeSymbol || asset} (${snap.activeProvider || snap.activeTier || 'GDF Verified Waterfall'})`;
      }
    }

    if (candles.length === 0) {
      obs.validationStatus = 'PENDING_VALIDATION';
      obs.validationDetails = {
        gdfReferencePriceUsd: null,
        gdfReferenceTimestampIso: null,
        gdfInstrumentIdentity,
        priceDeviationUsd: null,
        priceDeviationPct: null,
        postEventForwardReturnBps: null,
        validationNote: 'No live GDF market candle snapshot cached yet for independent cross-check.',
      };
      return;
    }

    // Match nearest causal GDF candle at or before observation timestamp (or latest candle if live)
    const targetSec = Math.floor(
      Date.parse(obs.estimatedMarketTimestampIso ?? obs.captureTimestampIso) / 1000,
    );
    let matchedIdx = candles.length - 1;
    let bestDiff = Number.POSITIVE_INFINITY;
    for (let i = 0; i < candles.length; i++) {
      const diff = Math.abs(candles[i].time - targetSec);
      if (diff < bestDiff) {
        bestDiff = diff;
        matchedIdx = i;
      }
    }

    const refCandle = candles[matchedIdx];
    const refPrice = Number(refCandle.close);
    const deviationUsd = Number((estimatedPrice - refPrice).toFixed(2));
    const deviationPct = Number(((Math.abs(deviationUsd) / Math.max(1e-6, refPrice)) * 100).toFixed(4));

    // Causal forward return strictly using a subsequent candle (matchedIdx + 1) if available
    let postEventForwardReturnBps: number | null = null;
    if (matchedIdx + 1 < candles.length) {
      const nextClose = Number(candles[matchedIdx + 1].close);
      if (Number.isFinite(nextClose) && refPrice > 0) {
        postEventForwardReturnBps = Number((((nextClose - refPrice) / refPrice) * 10_000).toFixed(2));
      }
    }

    const aligned = deviationPct <= 0.65; // within 0.65% accounts for futures/spot basis (e.g. COMEX GC vs XAUUSD)
    obs.validationStatus = aligned ? 'ALIGNED_WITH_GDF' : 'DIVERGENT_FROM_GDF';
    obs.validationDetails = {
      gdfReferencePriceUsd: Number(refPrice.toFixed(2)),
      gdfReferenceTimestampIso: new Date(refCandle.time * 1000).toISOString(),
      gdfInstrumentIdentity,
      priceDeviationUsd: deviationUsd,
      priceDeviationPct: deviationPct,
      postEventForwardReturnBps,
      validationNote: aligned
        ? `Visually extracted price ($${estimatedPrice}) aligns with independent GDF ${gdfInstrumentIdentity} ($${refPrice.toFixed(2)}, delta ${deviationUsd >= 0 ? '+' : ''}$${deviationUsd} / ${deviationPct}%).`
        : `Visual price ($${estimatedPrice}) diverges from independent GDF ${gdfInstrumentIdentity} ($${refPrice.toFixed(2)}, delta ${deviationPct}%). Check instrument/contract basis or axis OCR calibration.`,
    };
  }

  private recomputeHistoricalSummary(session: VofiHistoricalSession): void {
    const sessObs = this.observations.filter((o) => o.sessionId === session.sessionId);
    let validatedCount = 0;
    let alignedCount = 0;
    let divergentCount = 0;
    let unverifiableCount = 0;
    const devs: number[] = [];

    for (const o of sessObs) {
      if (o.validationStatus === 'ALIGNED_WITH_GDF') {
        validatedCount += 1;
        alignedCount += 1;
        if (o.validationDetails.priceDeviationUsd !== null) {
          devs.push(Math.abs(o.validationDetails.priceDeviationUsd));
        }
      } else if (o.validationStatus === 'DIVERGENT_FROM_GDF') {
        validatedCount += 1;
        divergentCount += 1;
        if (o.validationDetails.priceDeviationUsd !== null) {
          devs.push(Math.abs(o.validationDetails.priceDeviationUsd));
        }
      } else if (o.validationStatus === 'UNVERIFIABLE_NO_PRICE_OCR') {
        unverifiableCount += 1;
      }
    }

    session.observationCount = sessObs.length;
    session.historicalComparisonSummary = {
      validatedCount,
      alignedCount,
      divergentCount,
      unverifiableCount,
      avgPriceDeviationUsd:
        devs.length > 0 ? Number((devs.reduce((a, b) => a + b, 0) / devs.length).toFixed(2)) : null,
    };
  }

  /**
   * Ingests an authorized visual frame (from browser getDisplayMedia screen capture,
   * local recording sampler, or creator-authorized feed), preserves evidence, runs platform
   * recognition + event reconstruction + independent GDF market validation.
   */
  public async ingestAuthorizedFrame(req: IngestFrameRequest): Promise<IngestFrameResult> {
    const src = this.sources.get(req.sourceId);
    if (!src) throw new Error(`VOFI source "${req.sourceId}" not found.`);

    if (!AUTHORIZED_VISUAL_CAPTURE_METHODS.has(req.captureMethod)) {
      throw new Error(
        `Capture method "${req.captureMethod}" is not authorized for visual analysis. Embedded YouTube iframes cannot be scraped.`,
      );
    }

    if (src.approvalStatus !== 'APPROVED') {
      throw new Error(
        `Source "${src.metadata.title}" must be manually APPROVED before visual frame analysis (current status: ${src.approvalStatus}).`,
      );
    }

    // Enforce concurrent visual stream resource cap
    const isHistorical = Boolean(req.sessionId);
    if (
      !isHistorical &&
      src.visibilityState !== 'VISUAL_ANALYSIS_ACTIVE' &&
      this.getActiveVisualStreamCount(src.sourceId) >= this.limits.maxConcurrentVisualStreams
    ) {
      throw new Error(
        `Hard resource limit reached: max ${this.limits.maxConcurrentVisualStreams} concurrent visual streams active. Stop another stream before activating visual analysis on this source.`,
      );
    }

    return this.enqueueForSource(req.sourceId, async () => {
      const t0 = Date.now();
      const capturedAtIso =
        req.capturedAtIso && !Number.isNaN(Date.parse(req.capturedAtIso))
          ? new Date(req.capturedAtIso).toISOString()
          : new Date().toISOString();

      try {
        const sanitizedFeatures = sanitizePixelFeatureSummary(req.features ?? {});
        const frameId = makeId('vofi_frm');

        // 1. Preserve original evidence artifact + SHA-256 digest
        const { evidenceRef, decodedImageBase64, decodedMimeType } =
          youtubeVisualAcquisitionEngine.persistAuthorizedFrameEvidence({
            sourceId: src.sourceId,
            frameId,
            captureMethod: req.captureMethod,
            features: sanitizedFeatures,
            capturedAtIso,
          });

        // 2. Run Visual Platform Recognition Adapter
        const recognition = await platformRecognitionEngine.recognizeFrame({
          features: sanitizedFeatures,
          preferredProfile: src.preferredPlatformProfile,
          modelVersion: req.modelVersion ?? VOFI_RECOGNITION_MODEL_STANDARD,
          enableVisionOcr: Boolean(req.enableVisionOcr),
          decodedImageBase64,
          decodedMimeType,
        });

        // 3. Run Temporal Visual Event Reconstruction
        const observations = visualEventReconstructionEngine.reconstructEvents({
          sourceId: src.sourceId,
          sessionId: req.sessionId ?? null,
          youtubeVideoId: src.youtubeVideoId,
          channelId: src.channelId,
          sourceUrl: src.sourceUrl,
          captureMethod: req.captureMethod,
          instrumentIdentity: src.declaredInstrument,
          venueIdentity: src.declaredVenue,
          captureTimestampIso: capturedAtIso,
          estimatedVideoDelaySec: req.estimatedVideoDelaySec ?? src.diagnostics.estimatedVideoDelaySec,
          videoPlaybackPositionSec: req.videoPlaybackPositionSec ?? src.playerState.playbackPositionSec,
          evidenceRef,
          recognition,
        });

        // 4. Phase 9 Independent GDF Market Data Validation
        for (const obs of observations) {
          this.validateObservationAgainstIndependentGdfData(obs, req.referenceGdfCandles);
        }

        // 5. Commit evidence, observations, source diagnostics & optional historical frame index
        this.evidenceArchive.push(evidenceRef);
        if (this.evidenceArchive.length > this.limits.maxRetainedEvidenceFiles) {
          this.evidenceArchive.splice(0, this.evidenceArchive.length - this.limits.maxRetainedEvidenceFiles);
        }

        this.observations.push(...observations);
        if (this.observations.length > this.limits.maxStoredObservations) {
          this.observations.splice(0, this.observations.length - this.limits.maxStoredObservations);
        }
        this.appendObservationsJsonl(observations);

        const latencyMs = Math.max(1, Date.now() - t0);
        src.captureMethod = req.captureMethod;
        src.runState = isHistorical ? src.runState : 'RUNNING';
        src.diagnostics.framesIngested += 1;
        src.diagnostics.lastFrameAtIso = capturedAtIso;
        src.diagnostics.lastProcessingLatencyMs = latencyMs;
        src.diagnostics.avgProcessingLatencyMs =
          src.diagnostics.avgProcessingLatencyMs === null
            ? latencyMs
            : Number((src.diagnostics.avgProcessingLatencyMs * 0.8 + latencyMs * 0.2).toFixed(1));
        if (req.estimatedVideoDelaySec !== undefined && req.estimatedVideoDelaySec !== null) {
          src.diagnostics.estimatedVideoDelaySec = Number(req.estimatedVideoDelaySec);
        }
        src.diagnostics.isolatedFailureActive = false;
        src.diagnostics.lastError = null;
        this.latestFrameBySource.set(src.sourceId, {
          sourceId: src.sourceId,
          capturedAtIso,
          captureMethod: req.captureMethod,
          processingLatencyMs: latencyMs,
          evidenceRef,
          recognition,
          emittedObservationIds: observations.map((o) => o.observationId),
        });
        this.recomputeSourceVisibility(src);
        src.updatedAtIso = new Date().toISOString();
        this.lastFrameIngestTsBySource.set(src.sourceId, Date.now());

        if (req.sessionId) {
          const session = this.historicalSessions.get(req.sessionId);
          if (session) {
            // Strip base64 data URL from in-memory session feature snapshot (original file stays in evidenceArchive)
            const compactFeatures: VofiPixelFeatureSummary = {
              ...sanitizedFeatures,
              evidenceImageDataUrl: null,
            };
            session.frameIndex.push({
              frameId,
              videoTimestampSec: Number(req.videoPlaybackPositionSec ?? session.frameIndex.length * 2),
              capturedAtIso,
              recognizedPlatform: recognition.recognizedPlatform,
              eventsEmitted: observations.length,
              evidenceId: evidenceRef.evidenceId,
              featureSnapshot: compactFeatures,
            });
            session.frameCount = session.frameIndex.length;
            session.updatedAtIso = new Date().toISOString();
            this.recomputeHistoricalSummary(session);
          }
        }

        this.saveToDisk();

        return {
          source: src,
          recognition,
          observations,
          evidenceRef,
          processingLatencyMs: latencyMs,
        };
      } catch (err) {
        // Strict failure isolation: only this source enters ERROR state
        src.diagnostics.framesFailed += 1;
        src.diagnostics.isolatedFailureActive = true;
        src.diagnostics.lastError = err instanceof Error ? err.message : 'Frame processing error';
        src.runState = 'ERROR';
        src.updatedAtIso = new Date().toISOString();
        this.saveToDisk();
        throw err;
      }
    });
  }

  /**
   * Reprocesses all stored frames in a historical recording session with an improved recognition model
   * (e.g. VOFI-CV-1.1.0-ENHANCED) while preserving original evidence references and provenance.
   */
  public async reprocessHistoricalSession(
    sessionId: string,
    options?: { targetModelVersion?: string; referenceGdfCandles?: Candle[] },
  ): Promise<{
    session: VofiHistoricalSession;
    reprocessedObservations: VofiNormalizedObservation[];
    previousModelVersion: string;
    newModelVersion: string;
  }> {
    const session = this.historicalSessions.get(sessionId);
    if (!session) throw new Error(`Historical session "${sessionId}" not found.`);
    const src = this.sources.get(session.sourceId);
    if (!src) throw new Error(`Parent source "${session.sourceId}" not found.`);

    const previousModelVersion = session.modelVersionUsed;
    const newModelVersion = options?.targetModelVersion ?? VOFI_RECOGNITION_MODEL_ENHANCED;

    // Remove previous observations for this session cleanly before re-emitting with upgraded model
    for (let i = this.observations.length - 1; i >= 0; i--) {
      if (this.observations[i].sessionId === sessionId) {
        this.observations.splice(i, 1);
      }
    }

    const tempKey = `reprocess:${sessionId}:${Date.now()}`;
    visualEventReconstructionEngine.resetSourceState(tempKey);

    const reprocessedObservations: VofiNormalizedObservation[] = [];

    for (const frameEntry of session.frameIndex) {
      const evidenceRef =
        this.evidenceArchive.find((e) => e.evidenceId === frameEntry.evidenceId) ?? {
          evidenceId: frameEntry.evidenceId,
          frameId: frameEntry.frameId,
          sha256Digest: 'retained_reference',
          storedFilePath: null,
          mimeType: null,
          byteLength: 0,
          capturedAtIso: frameEntry.capturedAtIso,
          captureMethod: session.captureMethod,
          width: frameEntry.featureSnapshot.width,
          height: frameEntry.featureSnapshot.height,
        };

      const recognition = await platformRecognitionEngine.recognizeFrame({
        features: frameEntry.featureSnapshot,
        preferredProfile: src.preferredPlatformProfile,
        modelVersion: newModelVersion,
        enableVisionOcr: false,
      });

      const emitted = visualEventReconstructionEngine.reconstructEvents(
        {
          sourceId: src.sourceId,
          sessionId: session.sessionId,
          youtubeVideoId: src.youtubeVideoId,
          channelId: src.channelId,
          sourceUrl: src.sourceUrl,
          captureMethod: session.captureMethod,
          instrumentIdentity: src.declaredInstrument,
          venueIdentity: src.declaredVenue,
          captureTimestampIso: frameEntry.capturedAtIso,
          estimatedVideoDelaySec: 0,
          videoPlaybackPositionSec: frameEntry.videoTimestampSec,
          evidenceRef,
          recognition,
        },
        tempKey,
      );

      for (const obs of emitted) {
        this.validateObservationAgainstIndependentGdfData(obs, options?.referenceGdfCandles);
      }

      frameEntry.recognizedPlatform = recognition.recognizedPlatform;
      frameEntry.eventsEmitted = emitted.length;
      reprocessedObservations.push(...emitted);
    }

    visualEventReconstructionEngine.resetSourceState(tempKey);

    this.observations.push(...reprocessedObservations);
    if (this.observations.length > this.limits.maxStoredObservations) {
      this.observations.splice(0, this.observations.length - this.limits.maxStoredObservations);
    }
    this.appendObservationsJsonl(reprocessedObservations);

    session.modelVersionUsed = newModelVersion;
    session.reprocessedCount += 1;
    session.updatedAtIso = new Date().toISOString();
    this.recomputeHistoricalSummary(session);
    this.saveToDisk();

    return {
      session,
      reprocessedObservations,
      previousModelVersion,
      newModelVersion,
    };
  }

  /**
   * Builds Phase 10 Scientific Integration Summary (strictly OBSERVATION-ONLY).
   * Never mutates production GDF weights, equations, or forecasts.
   */
  public buildScientificResearchSummary(): VofiScientificResearchSummary {
    const total = this.observations.length;
    const direct = this.observations.filter((o) => o.epistemicKind === 'DIRECT_VISUAL_OBSERVATION').length;
    const reconstructed = total - direct;
    const validated = this.observations.filter(
      (o) => o.validationStatus === 'ALIGNED_WITH_GDF' || o.validationStatus === 'DIVERGENT_FROM_GDF',
    );
    const aligned = validated.filter((o) => o.validationStatus === 'ALIGNED_WITH_GDF');

    // Causal OOS evaluation on observations that have both visualDeltaBias & strict post-event forward returns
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
    let oosNote = `Sample size N=${scored.length} < ${minRequiredSampleN} causal out-of-sample validated visual observations. Retaining OBSERVATION-ONLY status; no directional skill claimed.`;
    if (scored.length >= minRequiredSampleN) {
      if (rankIc !== null && Math.abs(rankIc) >= 0.08) {
        oosStatus = 'CANDIDATE_INCREMENTAL_SIGNAL';
        oosNote = `Causal OOS Rank-IC=${rankIc} across N=${scored.length} validated visual events. Candidate remains isolated in OBSERVATION-ONLY research until formal Scientific Discovery ablation passes.`;
      } else {
        oosStatus = 'NO DEMONSTRATED DIRECTIONAL SKILL';
        oosNote = `Causal OOS Rank-IC=${rankIc ?? 'N/A'} across N=${scored.length} events shows NO DEMONSTRATED DIRECTIONAL SKILL over independent GDF market data.`;
      }
    }

    // Read-only cross-reference against live GDF snapshot (Liquidity / Gamma)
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
          'READ_ONLY_BRIDGE_ACTIVE (normalized visual liquidity/delta observations archived separately from native GDF L2/VPIN order flow)',
        liquidityEngineOverlapCount: liquidityOverlapCount,
        awarenessCoreFindingsEmitted: total > 0 ? 1 : 0,
        scientificDiscoveryHypothesesRegistered: [
          'H_VOFI_01: Persistent visual Bookmap/heatmap liquidity bands preceding GDF local price rejection',
          'H_VOFI_02: Visual absorption clusters coinciding with GDF Liquidity Engine HVN/POC zones',
          'H_VOFI_03: Visual liquidity disappearance (pulling) ahead of GDF Mathematical Gamma nonlinear acceleration',
          'H_VOFI_04: Visual resting liquidity clustering near GDF Options Gamma (GEX) flip/pin strikes',
        ],
        mathematicalGammaCrossRefNote:
          'GDF_MATHEMATICAL_GAMMA (γ_M) read-only research cross-reference: tests whether visual liquidity thinning correlates with elevated nonlinear curvature/bifurcation without altering γ_M estimation.',
        optionsGammaCrossRefNote:
          'GDF_OPTIONS_GAMMA (GEX) read-only research cross-reference: tests whether visual resting heatmap bands cluster near dealer gamma walls/flip zones without altering GEX estimation.',
      },
    };
  }

  /**
   * Compact read-only telemetry summary consumed by GDF Intelligence Awareness Core.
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
    const sources = Array.from(this.sources.values());
    const activeVisualStreams = sources.filter((s) => s.visibilityState === 'VISUAL_ANALYSIS_ACTIVE').length;
    const playbackOnlyStreams = sources.filter((s) => s.visibilityState === 'EMBEDDED_PLAYBACK_ONLY').length;
    const alignedWithGdfCount = this.observations.filter((o) => o.validationStatus === 'ALIGNED_WITH_GDF').length;
    const latest = this.observations[this.observations.length - 1] ?? null;

    return {
      mode: 'OBSERVATION_ONLY',
      totalSources: sources.length,
      activeVisualStreams,
      playbackOnlyStreams,
      totalObservations: this.observations.length,
      alignedWithGdfCount,
      latestObservationSummaryEn: latest
        ? `[${latest.platformRecognition} · ${latest.eventType} · ${latest.epistemicKind}] ${latest.summaryEn}`
        : null,
    };
  }

  /**
   * Explicit user-controlled toggle: APPROVE THIS SOURCE FOR GDF MATHEMATICAL RESEARCH.
   * Defaults to OFF (false). Records an immutable audit trail entry on every toggle.
   */
  public setSourceResearchApproval(
    sourceId: string,
    approved: boolean,
    actor = 'gdf_operator',
    reason = '',
  ): VofiYouTubeSource {
    const src = this.sources.get(sourceId);
    if (!src) throw new Error(`VOFI source "${sourceId}" not found.`);
    const nowIso = new Date().toISOString();
    const previousApproved = Boolean(src.researchApproved);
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
          ? 'Operator explicitly approved this source for the separate GDF External Visual Observation Layer.'
          : 'Operator revoked mathematical research approval for this source.'),
    };

    src.researchApproved = nextApproved;
    src.researchApprovedAtIso = nextApproved ? nowIso : null;
    if (!Array.isArray(src.researchApprovalHistory)) src.researchApprovalHistory = [];
    src.researchApprovalHistory.push(auditEntry);
    if (src.researchApprovalHistory.length > 100) {
      src.researchApprovalHistory.splice(0, src.researchApprovalHistory.length - 100);
    }

    this.recomputeSourceVisibility(src);
    src.updatedAtIso = nowIso;
    this.saveToDisk();
    return src;
  }

  /**
   * Updates real-time Gemini Live connection and frame telemetry for a source.
   */
  public updateLiveDiagnostics(
    sourceId: string,
    patch: {
      geminiLiveState?: VofiGeminiLiveConnectionState;
      framesSentDelta?: number;
      framesDroppedDelta?: number;
      lastError?: string | null;
      reconnectAttemptsDelta?: number;
      frameAcquiredAtIso?: string;
    },
  ): void {
    const src = this.sources.get(sourceId);
    if (!src) return;
    if (patch.geminiLiveState) {
      src.diagnostics.geminiLiveState = patch.geminiLiveState;
      if (patch.geminiLiveState === 'CONNECTED') {
        src.captureMethod = 'AUTHORIZED_BROWSER_SCREEN_CAPTURE';
        src.runState = 'RUNNING';
        src.diagnostics.isolatedFailureActive = false;
      } else if (patch.geminiLiveState === 'DISCONNECTED' && src.runState === 'RUNNING') {
        src.runState = 'STOPPED';
      }
    }
    if (patch.framesSentDelta) {
      src.diagnostics.geminiLiveFramesSent =
        (src.diagnostics.geminiLiveFramesSent ?? 0) + patch.framesSentDelta;
      src.diagnostics.framesIngested += patch.framesSentDelta;
      src.captureMethod = 'AUTHORIZED_BROWSER_SCREEN_CAPTURE';
    }
    if (patch.framesDroppedDelta) {
      src.diagnostics.geminiLiveFramesDropped =
        (src.diagnostics.geminiLiveFramesDropped ?? 0) + patch.framesDroppedDelta;
    }
    if (patch.reconnectAttemptsDelta) {
      src.diagnostics.reconnectAttempts += patch.reconnectAttemptsDelta;
    }
    if (patch.frameAcquiredAtIso) {
      src.diagnostics.lastFrameAtIso = patch.frameAcquiredAtIso;
    }
    if (patch.lastError !== undefined) {
      src.diagnostics.lastError = patch.lastError;
    }
    this.recomputeSourceVisibility(src);
    src.updatedAtIso = new Date().toISOString();
    this.saveToDisk();
  }

  /**
   * Records a malformed or unsupported Gemini Live output in the dedicated quarantine log.
   * Quarantined items NEVER enter accepted observations or the External Visual Observation Layer.
   */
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
    const src = this.sources.get(params.sourceId);
    if (src) {
      src.diagnostics.geminiLiveObservationsQuarantined =
        (src.diagnostics.geminiLiveObservationsQuarantined ?? 0) + 1;
      src.updatedAtIso = entry.receivedAtIso;
      this.recomputeSourceVisibility(src);
    }
    this.saveToDisk();
    return entry;
  }

  /**
   * Ingests a strictly schema-validated Gemini Live visual observation, independently validates
   * extracted prices against GDF's own market candles, persists cryptographic evidence, and
   * routes to the separate External Visual Observation Layer ONLY when `src.researchApproved === true`.
   */
  public ingestGeminiLiveObservation(params: {
    sourceId: string;
    sourceType?: VofiCaptureSurfaceType;
    validated: ValidatedGeminiLivePayload;
    evidenceRef: VofiEvidenceReference;
    frameAcquisitionTimestampIso: string;
    modelUsed: string;
    liveTranscriptSnippet: string | null;
    referenceGdfCandles?: Candle[];
  }): VofiGeminiLiveStructuredObservation {
    const src = this.sources.get(params.sourceId);
    if (!src) throw new Error(`VOFI source "${params.sourceId}" not found.`);

    const nowIso = new Date().toISOString();
    const observationId = makeId('vofi_live_obs');
    const instrumentIdentity = params.validated.instrumentIdentity || src.declaredInstrument || null;
    const resolvedSourceType: VofiCaptureSurfaceType =
      params.sourceType ||
      (src.youtubeVideoId ? 'YOUTUBE_LIVESTREAM_CAPTURE' : 'DESKTOP_SCREEN_CAPTURE');

    // Build unified normalized observation so existing validation logic & timeline remain aligned
    const normalized: VofiNormalizedObservation = {
      observationId,
      sourceId: src.sourceId,
      sessionId: null,
      youtubeVideoId: src.youtubeVideoId,
      channelId: src.channelId,
      sourceUrl: src.sourceUrl,
      captureMethod: 'AUTHORIZED_BROWSER_SCREEN_CAPTURE',
      platformRecognition: params.validated.recognizedPlatform,
      instrumentIdentity,
      venueIdentity: src.declaredVenue,
      captureTimestampIso: params.frameAcquisitionTimestampIso,
      estimatedMarketTimestampIso: params.frameAcquisitionTimestampIso,
      estimatedVideoDelaySec: src.diagnostics.estimatedVideoDelaySec,
      videoPlaybackPositionSec: src.playerState.playbackPositionSec,
      eventType: params.validated.eventType,
      epistemicKind:
        params.validated.epistemicSeparation.inferredMarketInterpretation.length > 0 &&
        params.validated.eventType !== 'FRAME_OBSERVATION_BASELINE'
          ? 'RECONSTRUCTED_INTERPRETATION'
          : 'DIRECT_VISUAL_OBSERVATION',
      visualMeasurements: {
        liquidityBandsCount:
          params.validated.visibleLiquidityInfo.bidZones.length +
          params.validated.visibleLiquidityInfo.askZones.length,
        strongestBandNormalizedY: null,
        strongestBandIntensity: null,
        tradeClustersCount: 0,
        buyClustersCount: params.validated.visibleLiquidityInfo.bidZones.length,
        sellClustersCount: params.validated.visibleLiquidityInfo.askZones.length,
        bandPersistenceFrames: null,
        bandDisplacementNormalizedY: null,
        visualDeltaBias: null,
        footprintImbalanceRatio: null,
      },
      numericalExtraction: {
        estimatedPriceUsd: params.validated.observedPriceInfo.currentPriceUsd,
        strongestLiquidityPriceUsd:
          params.validated.visibleLiquidityInfo.bidZones[0]?.priceUsd ??
          params.validated.visibleLiquidityInfo.askZones[0]?.priceUsd ??
          null,
        priceAxisTopUsd: params.validated.observedPriceInfo.priceAxisTopUsd,
        priceAxisBottomUsd: params.validated.observedPriceInfo.priceAxisBottomUsd,
        extractedAxisTicksUsd: params.validated.observedPriceInfo.visiblePriceLevelsUsd,
        estimatedVolumeProxy: null,
        estimatedDeltaProxy: null,
      },
      ocrConfidence: params.validated.observedPriceInfo.priceReadable ? params.validated.confidence : 0,
      recognitionConfidence: params.validated.confidence,
      calibrationConfidence: params.validated.observedPriceInfo.priceReadable ? params.validated.confidence : 0,
      interpretationConfidence: params.validated.confidence,
      validationStatus: 'PENDING_VALIDATION',
      validationDetails: {
        gdfReferencePriceUsd: null,
        gdfReferenceTimestampIso: null,
        gdfInstrumentIdentity: null,
        priceDeviationUsd: null,
        priceDeviationPct: null,
        postEventForwardReturnBps: null,
        validationNote: 'Awaiting independent GDF candle cross-check.',
      },
      originalEvidenceRef: params.evidenceRef,
      summaryEn: params.validated.eventDescription,
      recognitionModelVersion: `GEMINI-LIVE:${params.modelUsed}`,
    };

    // Independent GDF market-data validation (never self-referential)
    this.validateObservationAgainstIndependentGdfData(normalized, params.referenceGdfCandles);

    // Explicitly separate Mathematical Inference (computed from GDF independent candles) from Visual Pixels & AI Interpretation
    const mathematicalInference: string[] = [];
    if (normalized.validationDetails.gdfReferencePriceUsd !== null) {
      mathematicalInference.push(
        `Independent GDF reference (${normalized.validationDetails.gdfInstrumentIdentity || 'GDF Waterfall'}): $${normalized.validationDetails.gdfReferencePriceUsd} (delta ${normalized.validationDetails.priceDeviationUsd !== null ? `${normalized.validationDetails.priceDeviationUsd >= 0 ? '+' : ''}$${normalized.validationDetails.priceDeviationUsd}` : 'N/A'} / ${normalized.validationDetails.priceDeviationPct ?? 'N/A'}%).`,
      );
      if (normalized.validationDetails.postEventForwardReturnBps !== null) {
        mathematicalInference.push(
          `Causal post-event forward return on subsequent GDF candle: ${normalized.validationDetails.postEventForwardReturnBps} bps (observation-only metric).`,
        );
      }
    } else {
      mathematicalInference.push(
        'No mathematical cross-check computed: legible visual price axis or live GDF reference candle unavailable (strictly no fabricated math).',
      );
    }

    const researchApprovedAtIngestion = Boolean(src.researchApproved);
    const liveObs: VofiGeminiLiveStructuredObservation = {
      observationId,
      sourceId: src.sourceId,
      sourceType: resolvedSourceType,
      sourceUrl: src.sourceUrl,
      youtubeVideoId: src.youtubeVideoId,
      instrumentIdentity,
      instrumentConfidence: params.validated.instrumentConfidence,
      observationTimestampIso: nowIso,
      frameAcquisitionTimestampIso: params.frameAcquisitionTimestampIso,
      recognizedPlatform: params.validated.recognizedPlatform,
      eventType: params.validated.eventType,
      observedPriceInfo: params.validated.observedPriceInfo,
      visibleLiquidityInfo: params.validated.visibleLiquidityInfo,
      estimatedQuantities: params.validated.estimatedQuantities,
      eventDescription: params.validated.eventDescription,
      epistemicSeparation: {
        ...params.validated.epistemicSeparation,
        mathematicalInference,
      },
      confidence: params.validated.confidence,
      uncertainty: params.validated.uncertainty,
      limitations: params.validated.limitations,
      unreadableRegions: params.validated.unreadableRegions || [],
      evidenceRef: params.evidenceRef,
      schemaValidated: true,
      modelUsed: params.modelUsed,
      liveTranscriptSnippet: params.liveTranscriptSnippet,
      // All screen-derived observations start isolated in PENDING_REVIEW until explicitly approved/rejected by user
      reviewStatus: 'PENDING_REVIEW',
      reviewedAtIso: null,
      reviewedBy: null,
      reviewReason: null,
      ingestedToGdfGateway: false,
      ingestedToGdfGatewayAtIso: null,
      researchApprovedAtIngestion,
      contributedToExternalLayer: researchApprovedAtIngestion,
      validationStatus: normalized.validationStatus,
      validationDetails: normalized.validationDetails,
    };

    // Persist evidence + observations
    if (!this.evidenceArchive.some((e) => e.evidenceId === params.evidenceRef.evidenceId)) {
      this.evidenceArchive.push(params.evidenceRef);
      if (this.evidenceArchive.length > this.limits.maxRetainedEvidenceFiles) {
        this.evidenceArchive.splice(0, this.evidenceArchive.length - this.limits.maxRetainedEvidenceFiles);
      }
    }

    this.geminiLiveObservations.push(liveObs);
    if (this.geminiLiveObservations.length > this.limits.maxStoredObservations) {
      this.geminiLiveObservations.splice(
        0,
        this.geminiLiveObservations.length - this.limits.maxStoredObservations,
      );
    }
    this.appendGeminiLiveObservationJsonl(liveObs);

    this.observations.push(normalized);
    if (this.observations.length > this.limits.maxStoredObservations) {
      this.observations.splice(0, this.observations.length - this.limits.maxStoredObservations);
    }
    this.appendObservationsJsonl([normalized]);

    src.diagnostics.geminiLiveObservationsAccepted =
      (src.diagnostics.geminiLiveObservationsAccepted ?? 0) + 1;
    src.diagnostics.geminiLiveLastObservationAtIso = nowIso;
    src.diagnostics.lastFrameAtIso = params.frameAcquisitionTimestampIso;
    src.diagnostics.isolatedFailureActive = false;
    src.captureMethod = 'AUTHORIZED_BROWSER_SCREEN_CAPTURE';
    this.recomputeSourceVisibility(src);
    src.updatedAtIso = nowIso;
    this.saveToDisk();

    return liveObs;
  }

  /**
   * Explicit user review workflow for isolated screen-derived observations (Approve or Reject).
   * - APPROVED: Requires explicit source research approval (or operator confirmation to approve source & contribution together),
   *   then routes the observation into the designated GDF Visual Research Ingestion Gateway with full provenance & zero auto-promotion.
   * - REJECTED: Marks observation REJECTED and permanently excludes it from both the External Visual Layer and GDF Ingestion Gateway.
   */
  public reviewGeminiLiveObservation(params: {
    observationId: string;
    decision: Exclude<VofiObservationReviewStatus, 'PENDING_REVIEW'>;
    actor?: string;
    reason?: string;
    approveSourceIfNeeded?: boolean;
  }): {
    observation: VofiGeminiLiveStructuredObservation;
    source: VofiYouTubeSource;
    gatewayRecord: VofiGdfIngestionGatewayRecord | null;
    gatewaySnapshot: VofiGdfVisualIngestionGatewaySnapshot;
  } {
    const obs = this.geminiLiveObservations.find((o) => o.observationId === params.observationId);
    if (!obs) {
      throw new Error(`Visual observation "${params.observationId}" not found.`);
    }
    const src = this.sources.get(obs.sourceId);
    if (!src) {
      throw new Error(`Parent VOFI source "${obs.sourceId}" not found.`);
    }

    const nowIso = new Date().toISOString();
    const actor = String(params.actor || 'gdf_operator').trim().slice(0, 64) || 'gdf_operator';
    const reason =
      String(params.reason || '').trim().slice(0, 240) ||
      (params.decision === 'APPROVED'
        ? 'Operator explicitly approved screen-derived observation for designated GDF Visual Research Ingestion Gateway.'
        : 'Operator rejected screen-derived observation; excluded from GDF research pipeline.');

    if (params.decision === 'REJECTED') {
      obs.reviewStatus = 'REJECTED';
      obs.reviewedAtIso = nowIso;
      obs.reviewedBy = actor;
      obs.reviewReason = reason;
      obs.ingestedToGdfGateway = false;
      obs.ingestedToGdfGatewayAtIso = null;
      obs.contributedToExternalLayer = false;

      // Remove from gateway records if previously approved and later rejected
      for (let i = this.gdfIngestionGatewayRecords.length - 1; i >= 0; i--) {
        if (this.gdfIngestionGatewayRecords[i].observationId === obs.observationId) {
          this.gdfIngestionGatewayRecords.splice(i, 1);
        }
      }

      this.recomputeSourceVisibility(src);
      this.saveToDisk();
      return {
        observation: obs,
        source: src,
        gatewayRecord: null,
        gatewaySnapshot: this.buildGdfVisualIngestionGatewaySnapshot(),
      };
    }

    // APPROVED path: enforce explicit source approval + explicit contribution approval
    if (!src.researchApproved) {
      if (params.approveSourceIfNeeded) {
        this.setSourceResearchApproval(
          src.sourceId,
          true,
          actor,
          `Explicitly approved source and observation ${obs.observationId} together for GDF Visual Research Ingestion Gateway.`,
        );
      } else {
        throw new Error(
          `Source "${src.customName || src.metadata.title}" is not yet approved for GDF research contribution. Approve the source first (or confirm source + observation approval).`,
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
        sourceId: src.sourceId,
        sourceType: obs.sourceType,
        sourceTitle: src.customName || src.metadata.title,
        sourceUrl: src.sourceUrl,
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
        observedPriceInfo: obs.observedPriceInfo,
        visibleLiquidityInfo: obs.visibleLiquidityInfo,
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

    this.recomputeSourceVisibility(src);
    this.saveToDisk();

    return {
      observation: obs,
      source: src,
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

  public buildGdfVisualIngestionGatewaySnapshot(): VofiGdfVisualIngestionGatewaySnapshot {
    const approvedSourceSet = new Set(
      Array.from(this.sources.values())
        .filter((s) => Boolean(s.researchApproved))
        .map((s) => s.sourceId),
    );
    const activeRecords = this.gdfIngestionGatewayRecords.filter((r) =>
      approvedSourceSet.has(r.sourceId),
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
      productionMathMutated: false,
      autoPromotedToScientificModels: false,
      pendingCount,
      approvedIngestedCount: activeRecords.length,
      rejectedCount,
      records: activeRecords.slice(-100).reverse(),
    };
  }

  /**
   * Builds the strictly separated External Visual Observation Layer snapshot.
   * ONLY sources with `researchApproved === true` contribute observations here (excluding explicitly REJECTED observations).
   * NEVER merged into GDF's real-data waterfall and NEVER mutates production GDF math.
   */
  public buildExternalVisualObservationLayerSnapshot(): VofiExternalVisualObservationLayerSnapshot {
    const approvedSourceIds = Array.from(this.sources.values())
      .filter((s) => Boolean(s.researchApproved))
      .map((s) => s.sourceId);
    const approvedSet = new Set(approvedSourceIds);

    const eligible = this.geminiLiveObservations.filter(
      (o) =>
        o.schemaValidated &&
        o.reviewStatus !== 'REJECTED' &&
        (o.ingestedToGdfGateway || o.researchApprovedAtIngestion) &&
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
      'No sources are currently approved for GDF mathematical research (all sources default to OFF). Enable "APPROVE THIS SOURCE FOR GDF MATHEMATICAL RESEARCH" and approve pending observations to allow validated observations into this isolated experimental layer.';

    if (approvedSourceIds.length > 0 && eligible.length < 30) {
      incrementalInformationStatus = 'INSUFFICIENT_APPROVED_SAMPLE';
      incrementalInformationNoteEn = `${approvedSourceIds.length} source(s) explicitly approved. Collected N=${eligible.length} validated observation(s) (< 30 required for incremental information testing). Layer remains strictly experimental and isolated from production GDF math.`;
    } else if (approvedSourceIds.length > 0 && eligible.length >= 30) {
      incrementalInformationStatus = 'EVALUATING_EXPERIMENTAL_LAYER';
      incrementalInformationNoteEn = `Evaluating N=${eligible.length} validated visual observations across ${approvedSourceIds.length} approved source(s) in parallel experimental mode (never merged into real-data waterfall).`;
    }

    return {
      layerName: 'EXTERNAL_VISUAL_OBSERVATION_LAYER',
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

  public getObservatorySnapshot(): VofiObservatorySnapshot {
    const sources = Array.from(this.sources.values()).sort((a, b) => a.priority - b.priority);
    const activeVisualStreams = sources.filter((s) => s.visibilityState === 'VISUAL_ANALYSIS_ACTIVE').length;
    const playbackOnlyStreams = sources.filter((s) => s.visibilityState === 'EMBEDDED_PLAYBACK_ONLY').length;
    const isolatedFailedSources = sources.filter((s) => s.diagnostics.isolatedFailureActive).length;

    const historicalSummaries = Array.from(this.historicalSessions.values())
      .map((s) => {
        const { frameIndex, ...rest } = s;
        return {
          ...rest,
          frameIndexSummaryCount: frameIndex.length,
        };
      })
      .sort((a, b) => Date.parse(b.updatedAtIso) - Date.parse(a.updatedAtIso));

    const recentObservations = this.observations.slice(-120).reverse();
    const recentGeminiLiveObservations = this.geminiLiveObservations.slice(-120).reverse();
    const pendingObservations = this.getPendingGeminiLiveObservations();
    const recentQuarantined = this.quarantinedObservations.slice(-60).reverse();
    const recentEvidence = this.evidenceArchive.slice(-80).reverse();
    const externalVisualObservationLayer = this.buildExternalVisualObservationLayerSnapshot();
    const gdfVisualIngestionGateway = this.buildGdfVisualIngestionGatewaySnapshot();

    const latestFrameObj: Record<string, VofiLatestFrameSnapshot> = {};
    for (const src of sources) {
      src.operationalStage = this.computeOperationalStage(src);
      src.eightStageStatuses = this.computeEightStageStatuses(src);
      const lf = this.latestFrameBySource.get(src.sourceId);
      if (lf) latestFrameObj[src.sourceId] = lf;
    }

    return {
      schemaVersion: 'VOFI-1.0.0',
      generatedAtIso: new Date().toISOString(),
      architectureGuarantee: {
        sourceInfrastructure: 'YOUTUBE_ONLY',
        externalPlatformNetworkIntegrationsCount: 0,
        thirdPartyChartingVendorsIncluded: false,
        mode: 'OBSERVATION_ONLY',
        embeddedIframeFrameAccessSupported: false,
        supportedAcquisitionPaths: [
          'AUTHORIZED_BROWSER_SCREEN_CAPTURE',
          'AUTHORIZED_IMAGE_FRAME_UPLOAD',
          'USER_AUTHORIZED_LOCAL_CAPTURE',
          'CREATOR_AUTHORIZED_VISUAL_FEED',
          'USER_UPLOADED_RECORDING',
          'AUTHORIZED_VIDEO_PROCESSING_INPUT',
        ],
      },
      capabilities: {
        youtubeDataApiConfigured: youtubeSourceDiscoveryEngine.isYouTubeDataApiConfigured(),
        youtubeOembedAvailable: true,
        geminiVisionOcrAvailable: platformRecognitionEngine.isGeminiVisionConfigured(),
        geminiLiveApiConfigured: isGeminiLiveConfigured(),
        geminiLiveModel: GEMINI_LIVE_MODEL,
        browserScreenCaptureSupportedPath: true,
        localVideoUploadSupportedPath: true,
        authorizedImageFrameUploadSupportedPath: true,
        mobileBrowserScreenCaptureLimitationNote:
          'Mobile browsers (Android Chrome / iOS Safari) do not expose getDisplayMedia() tab/screen capture. On mobile devices, use Authorized Screenshot/Frame Upload or Phone Screen-Recording Video Sampling; on Desktop Chrome/Edge/Firefox, live Authorized Browser Screen Capture (getDisplayMedia) streaming to Gemini Live API is supported.',
      },
      resourceUsage: {
        totalSources: sources.length,
        approvedSources: sources.filter((s) => s.approvalStatus === 'APPROVED').length,
        researchApprovedSources: sources.filter((s) => Boolean(s.researchApproved)).length,
        runningSources: sources.filter((s) => s.runState === 'RUNNING').length,
        activeVisualStreams,
        playbackOnlyStreams,
        isolatedFailedSources,
        totalObservationsStored: this.observations.length,
        totalGeminiLiveObservations: this.geminiLiveObservations.length,
        totalQuarantinedObservations: this.quarantinedObservations.length,
        totalEvidenceFiles: this.evidenceArchive.length,
        estimatedMemoryBytes:
          Buffer.byteLength(
            JSON.stringify({
              s: sources.length,
              o: recentObservations.length,
              g: recentGeminiLiveObservations.length,
              h: historicalSummaries.length,
            }),
            'utf8',
          ) * 16,
        limits: { ...this.limits },
      },
      sources,
      latestFrameBySource: latestFrameObj,
      recentObservations,
      recentGeminiLiveObservations,
      pendingObservations,
      quarantinedObservations: recentQuarantined,
      externalVisualObservationLayer,
      gdfVisualIngestionGateway,
      historicalSessions: historicalSummaries,
      evidenceArchive: recentEvidence,
      scientificResearch: this.buildScientificResearchSummary(),
    };
  }
}

export const vofiOrchestratorService = new VofiOrchestratorService();
