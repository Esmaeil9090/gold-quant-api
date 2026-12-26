/**
 * @file src/contracts/vofiContracts.ts
 * @description GDF External Visual Capture & Observation Intelligence (VOFI) — Normalized Data Contracts.
 *
 * ARCHITECTURAL INVARIANTS:
 * 1. Platform-agnostic external visual capture: Windows Desktop (Electron desktopCapturer),
 *    Desktop Browser (getDisplayMedia), Native Android (MediaProjection bridge), or explicit
 *    user-uploaded frames. Zero YouTube-specific source registration or embed dependencies.
 * 2. Bookmap, Sierra Chart, ATAS, DOM, Footprint, and Liquidity Heatmaps are VISUAL RECOGNITION
 *    PROFILES describing software visible in user-captured frames — NEVER external vendor connectors.
 * 3. Every observation produced from external capture MUST carry `dataOriginTag: 'USER_PROVIDED_EXTERNAL_DATA'`
 *    and enter `PENDING_REVIEW` behind the mandatory manual approval gate.
 * 4. Strictly separates:
 *    - Direct visual evidence (`directVisualEvidence`)
 *    - OCR / text extraction (`ocrText`)
 *    - Inferred market interpretation (`inferredInterpretation`)
 *    - Limitations & unreadable regions (`limitations`, `unreadableRegions`)
 * 5. Operates strictly in OBSERVATION-ONLY scientific mode — never mutates production GDF math.
 */

export type VofiAuditStatus = 'PASS' | 'FAIL' | 'NOT VERIFIED' | 'BLOCKED';

export type VofiDataOriginTag = 'USER_PROVIDED_EXTERNAL_DATA';

export type VofiCapturePlatform =
  | 'WINDOWS_ELECTRON_DESKTOP'
  | 'BROWSER_DISPLAY_MEDIA'
  | 'ANDROID_MEDIA_PROJECTION'
  | 'UPLOADED_FRAME';

export type GdfSupportedAsset = 'XAUUSD' | 'US100' | 'BTC';

export type VofiVisualQualityGrade = 'HIGH' | 'MEDIUM' | 'LOW' | 'UNUSABLE';

export type VofiInstrumentKind =
  | 'SPOT'
  | 'FUTURES'
  | 'ETF_PROXY'
  | 'INDEX'
  | 'PERPETUAL'
  | 'OPTIONS_OVERLAY'
  | 'UNKNOWN';

export interface VofiVisualLegibilityAssessment {
  qualityGrade: VofiVisualQualityGrade;
  legibilityScore: number; // 0..1
  qualityIssues: string[];
  extractionRefused: boolean;
  refusalReason: string | null;
  confidenceBeforeGating: number;
  confidenceAfterGating: number;
  downweightApplied: boolean;
}

export interface VofiStructuredNumericalExtraction {
  zeroGammaLevel: number | null;
  callWallLevel: number | null;
  putWallLevel: number | null;
  gammaLevels0Dte: number[];
  pocPrice: number | null;
  vahPrice: number | null;
  valPrice: number | null;
  heatmapLiquidityLevels: number[];
  cvdOrDeltaText: string | null;
  orderFlowSummaryNote: string | null;
}

export interface VofiCrossMarketBasisMapping {
  detectedInstrumentSymbol: string | null;
  detectedInstrumentKind: VofiInstrumentKind;
  detectedReferencePrice: number | null;
  selectedChartAsset: GdfSupportedAsset;
  selectedChartReferencePrice: number | null;
  selectedChartInstrumentIdentity: string | null;
  crossMarketDetected: boolean;
  basisSpread: number | null; // detectedReferencePrice - selectedChartReferencePrice
  basisPct: number | null;
  basisLabel: string;
  basisAdjustedLevels: {
    currentPrice: number | null;
    zeroGammaLevel: number | null;
    callWallLevel: number | null;
    putWallLevel: number | null;
    visiblePriceLevels: number[];
    heatmapLiquidityLevels: number[];
    gammaLevels0Dte: number[];
  };
  silentMixingPrevented: true;
}

export type VofiCaptureDiagnosticCode =
  | 'PERMISSION_DENIED'
  | 'STREAM_ENDED'
  | 'INVALID_FRAME'
  | 'LOW_VISUAL_QUALITY'
  | 'WEBSOCKET_DISCONNECT'
  | 'GEMINI_ERROR'
  | 'ANDROID_BRIDGE_UNAVAILABLE'
  | 'UNSUPPORTED_CAPTURE_ENVIRONMENT'
  | 'ORIGIN_REJECTED'
  | 'RATE_LIMITED';

export type VofiVisibilityAndAcquisitionState =
  | 'VISUAL_ANALYSIS_ACTIVE'
  | 'CAPTURE_PAUSED'
  | 'CAPTURE_IDLE'
  | 'HISTORICAL_RECORDING_READY';

export type VofiOperationalStage =
  | 'CAPTURE_IDLE'
  | 'CAPTURE_AUTHORIZED'
  | 'VISUAL_ACQUISITION_ACTIVE'
  | 'FRAME_PROCESSING_SUCCESSFUL'
  | 'OBSERVATIONS_VALIDATED';

export interface VofiOperationalStageState {
  currentStage: VofiOperationalStage;
  stageNumber: 0 | 1 | 2 | 3 | 4 | 5;
  stages: {
    captureAuthorized: boolean;
    visualAcquisitionActive: boolean;
    frameProcessingSuccessful: boolean;
    observationsValidated: boolean;
  };
  stageLimitationNote: string;
}

export interface VofiSixStageEntry {
  stageNumber: 1 | 2 | 3 | 4 | 5 | 6;
  stageName:
    | 'FRAME_ACQUISITION'
    | 'IMAGE_PREPROCESSING_AND_OCR'
    | 'PLATFORM_RECOGNITION'
    | 'VISUAL_EVENT_RECONSTRUCTION'
    | 'STRUCTURED_OBSERVATION_EXTRACTION'
    | 'OBSERVATION_VALIDATION_AND_MANUAL_APPROVAL_GATE';
  status: 'COMPLETED' | 'DEGRADED' | 'SKIPPED';
  latencyMs: number;
  summary: string;
}

export interface VofiSixStagePipelineTrace {
  pipelineVersion: 'EXTERNAL-CAPTURE-6STAGE-1.0';
  executedAtIso: string;
  stages: VofiSixStageEntry[];
}

export interface VofiResearchApprovalAuditEntry {
  auditId: string;
  timestampIso: string;
  actor: string;
  previousApproved: boolean;
  newApproved: boolean;
  reason: string;
}

export type VofiGeminiLiveConnectionState =
  | 'DISCONNECTED'
  | 'CONNECTING'
  | 'CONNECTED'
  | 'RECONNECTING'
  | 'ERROR';

export type VofiObservationReviewStatus = 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';

export type VofiCaptureSurfaceType =
  | 'BROWSER_TAB_CAPTURE'
  | 'BROWSER_WINDOW_CAPTURE'
  | 'FULL_SCREEN_CAPTURE'
  | 'DESKTOP_SCREEN_CAPTURE'
  | 'ANDROID_MEDIA_PROJECTION_CAPTURE'
  | 'AUTHORIZED_IMAGE_FRAME';

export interface VofiCaptureMetadata {
  capturePlatform: VofiCapturePlatform;
  surfaceType: VofiCaptureSurfaceType;
  targetLabel: string;
  frameWidth: number;
  frameHeight: number;
  frameSeq: number;
  capturedAtMs: number;
  capturedAtIso: string;
  resizedFrom: { width: number; height: number } | null;
}

export interface VofiCaptureDiagnosticEvent {
  code: VofiCaptureDiagnosticCode;
  message: string;
  timestampIso: string;
  sessionId?: string | null;
  details?: Record<string, unknown>;
}

export interface ExternalCaptureSessionRecord {
  sessionId: string;
  targetLabel: string;
  capturePlatform: VofiCapturePlatform;
  surfaceType: VofiCaptureSurfaceType;
  declaredInstrument: string | null;
  declaredVenue: string | null;
  selectedChartAsset?: GdfSupportedAsset;
  preferredPlatformProfile: VofiPlatformProfileId | 'AUTO';
  state: 'ACTIVE' | 'PAUSED' | 'STOPPED' | 'ERROR';
  geminiLiveState: VofiGeminiLiveConnectionState;
  researchApproved: boolean;
  researchApprovedAtIso: string | null;
  researchApprovalHistory: VofiResearchApprovalAuditEntry[];
  startedAtIso: string;
  updatedAtIso: string;
  lastFrameAtIso: string | null;
  lastWidth: number;
  lastHeight: number;
  resizeCount: number;
  targetSwitchCount: number;
  framesSent: number;
  framesDropped: number;
  observationsAccepted: number;
  observationsQuarantined: number;
  reconnectAttempts: number;
  lastError: string | null;
  lastDiagnostic: VofiCaptureDiagnosticEvent | null;
}

export interface VofiGeminiLiveStructuredObservation {
  observationId: string;
  sourceId: string;
  dataOriginTag: VofiDataOriginTag;
  sourceType: VofiCaptureSurfaceType;
  sourceUrl: string;
  targetLabel: string;
  capturePlatform: VofiCapturePlatform;
  captureMeta?: VofiCaptureMetadata;
  instrumentIdentity: string | null;
  instrumentConfidence: number; // 0..1
  observationTimestampIso: string;
  frameAcquisitionTimestampIso: string;
  recognizedPlatform: VofiPlatformProfileId;
  eventType: VofiEventType;
  /** Strictly separated Stage 5 evidence fields */
  directVisualEvidence: string[];
  ocrText: string[];
  inferredInterpretation: string[];
  pipelineStages: VofiSixStagePipelineTrace;
  observedPriceInfo: {
    currentPriceUsd: number | null;
    priceAxisTopUsd: number | null;
    priceAxisBottomUsd: number | null;
    visiblePriceLevelsUsd: number[];
    priceReadable: boolean;
  };
  visibleLiquidityInfo: {
    bidZones: Array<{
      priceUsd: number | null;
      relativeStrength: 'LOW' | 'MEDIUM' | 'HIGH' | 'EXTREME';
      estimatedVisualSizeNote: string | null;
      persistenceNote: string | null;
    }>;
    askZones: Array<{
      priceUsd: number | null;
      relativeStrength: 'LOW' | 'MEDIUM' | 'HIGH' | 'EXTREME';
      estimatedVisualSizeNote: string | null;
      persistenceNote: string | null;
    }>;
    restingLiquidityChange:
      | 'NONE_OBSERVED'
      | 'APPEARED'
      | 'GREW'
      | 'MOVED'
      | 'PERSISTED'
      | 'THINNED_OR_DISAPPEARED_EXECUTION_UNVERIFIED';
    bidAskImbalanceNote?: string | null;
    largeLiquidityMovementsNote?: string | null;
    absorptionOrExecutionNote?: string | null;
  };
  estimatedQuantities: {
    isExactExchangeDepth: false;
    visualEstimateNote: string | null;
    disappearingLiquidityNonExecutionDisclaimer: string;
  };
  eventDescription: string;
  epistemicSeparation: {
    directlyObservedVisual: string[];
    ocrOrCvExtracted: string[];
    inferredMarketInterpretation: string[];
    mathematicalInference?: string[];
    indeterminableAndLimitations: string[];
  };
  confidence: number; // 0..1
  uncertainty: string;
  limitations: string[];
  unreadableRegions?: string[];
  selectedChartAsset?: GdfSupportedAsset;
  legibilityAssessment?: VofiVisualLegibilityAssessment;
  structuredNumerical?: VofiStructuredNumericalExtraction;
  crossMarketBasis?: VofiCrossMarketBasisMapping;
  evidenceRef: VofiEvidenceReference;
  schemaValidated: true;
  modelUsed: string;
  liveTranscriptSnippet: string | null;
  reviewStatus: VofiObservationReviewStatus;
  reviewedAtIso: string | null;
  reviewedBy: string | null;
  reviewReason: string | null;
  ingestedToGdfGateway: boolean;
  ingestedToGdfGatewayAtIso: string | null;
  researchApprovedAtIngestion: boolean;
  contributedToExternalLayer: boolean;
  validationStatus: VofiValidationStatus;
  validationDetails: VofiNormalizedObservation['validationDetails'];
}

export interface VofiGdfIngestionGatewayRecord {
  gatewayRecordId: string;
  observationId: string;
  sourceId: string;
  dataOriginTag: VofiDataOriginTag;
  sourceType: VofiCaptureSurfaceType;
  sourceTitle: string;
  sourceUrl: string;
  observationTimestampIso: string;
  frameAcquisitionTimestampIso: string;
  approvedAtIso: string;
  approvedBy: string;
  approvalReason: string;
  recognizedPlatform: VofiPlatformProfileId;
  instrumentIdentity: string | null;
  eventType: VofiEventType;
  confidence: number;
  uncertainty: string;
  directVisualEvidence: string[];
  ocrText: string[];
  inferredInterpretation: string[];
  observedPriceInfo: VofiGeminiLiveStructuredObservation['observedPriceInfo'];
  visibleLiquidityInfo: VofiGeminiLiveStructuredObservation['visibleLiquidityInfo'];
  legibilityAssessment?: VofiVisualLegibilityAssessment;
  structuredNumerical?: VofiStructuredNumericalExtraction;
  crossMarketBasis?: VofiCrossMarketBasisMapping;
  selectedChartAsset?: GdfSupportedAsset;
  epistemicSeparation: VofiGeminiLiveStructuredObservation['epistemicSeparation'];
  evidenceRef: VofiEvidenceReference;
  validationStatus: VofiValidationStatus;
  productionMathMutated: false;
  autoPromotedToScientificModels: false;
}

export interface VofiGdfVisualIngestionGatewaySnapshot {
  gatewayName: 'GDF_VISUAL_RESEARCH_INGESTION_GATEWAY';
  isolationPolicy: 'EXPLICIT_USER_APPROVAL_REQUIRED_NO_AUTO_PROMOTION';
  dataOriginTag: VofiDataOriginTag;
  productionMathMutated: false;
  autoPromotedToScientificModels: false;
  pendingCount: number;
  approvedIngestedCount: number;
  rejectedCount: number;
  records: VofiGdfIngestionGatewayRecord[];
}

export interface VofiQuarantinedObservation {
  quarantineId: string;
  sourceId: string;
  receivedAtIso: string;
  modelUsed: string;
  rejectionReasons: string[];
  rawSnippet: string;
}

export interface VofiExternalVisualObservationLayerSnapshot {
  layerName: 'EXTERNAL_VISUAL_OBSERVATION_LAYER';
  dataOriginTag: VofiDataOriginTag;
  experimentalOnly: true;
  mergedIntoRealDataWaterfall: false;
  productionMathMutated: false;
  approvedSourceIds: string[];
  totalApprovedContributions: number;
  excludedUnapprovedCount: number;
  quarantinedCount: number;
  researchTracks: {
    liquidityStructureChangesCount: number;
    priceLiquidityInteractionsCount: number;
    absorptionCandidatesCount: number;
    persistenceEventsCount: number;
    divergencesFromGdfCount: number;
    alignedWithGdfCount: number;
    incrementalInformationStatus:
      | 'NO_APPROVED_SOURCES'
      | 'INSUFFICIENT_APPROVED_SAMPLE'
      | 'EVALUATING_EXPERIMENTAL_LAYER';
    incrementalInformationNoteEn: string;
  };
  contributedObservations: VofiGeminiLiveStructuredObservation[];
}

export type VofiCaptureMethod =
  | 'AUTHORIZED_BROWSER_SCREEN_CAPTURE'
  | 'WINDOWS_ELECTRON_DESKTOP_CAPTURE'
  | 'ANDROID_MEDIA_PROJECTION_CAPTURE'
  | 'USER_AUTHORIZED_LOCAL_CAPTURE'
  | 'AUTHORIZED_IMAGE_FRAME_UPLOAD'
  | 'USER_UPLOADED_RECORDING';

export type VofiPlatformProfileId =
  | 'BOOKMAP'
  | 'SIERRA_CHART'
  | 'ATAS'
  | 'GENERIC_ORDERFLOW'
  | 'DOM_DISPLAY'
  | 'FOOTPRINT_CHART'
  | 'LIQUIDITY_HEATMAP'
  | 'UNKNOWN';

export type VofiEventType =
  | 'LIQUIDITY_APPEARANCE'
  | 'LIQUIDITY_GROWTH'
  | 'LIQUIDITY_MOVEMENT'
  | 'LIQUIDITY_PERSISTENCE'
  | 'LIQUIDITY_DISAPPEARANCE'
  | 'EXECUTED_TRADE_CLUSTER'
  | 'PRICE_APPROACHING_LIQUIDITY'
  | 'PRICE_INTERACTING_WITH_LIQUIDITY'
  | 'ABSORPTION_CANDIDATE'
  | 'LIQUIDITY_SWEEP_CANDIDATE'
  | 'PRICE_REACTION'
  | 'FRAME_OBSERVATION_BASELINE';

export type VofiEpistemicObservationKind =
  | 'DIRECT_VISUAL_OBSERVATION'
  | 'RECONSTRUCTED_INTERPRETATION';

export type VofiExtractionSourceClass =
  | 'DIRECTLY_VISIBLE_TEXT'
  | 'CV_EXTRACTED'
  | 'MODEL_INFERRED';

export type VofiValidationStatus =
  | 'PENDING_VALIDATION'
  | 'ALIGNED_WITH_GDF'
  | 'DIVERGENT_FROM_GDF'
  | 'UNVERIFIABLE_NO_PRICE_OCR';

export interface VofiNormalizedRegionBox {
  x: number; // 0..1 left
  y: number; // 0..1 top
  w: number; // 0..1 width
  h: number; // 0..1 height
}

export interface VofiPixelFeatureSummary {
  width: number;
  height: number;
  gridCols: number;
  gridRows: number;
  rowLuminance?: number[];
  rowHeatmapIntensity?: number[];
  rowHorizontalContinuity?: number[];
  detectedBubbles?: Array<{
    normalizedX: number;
    normalizedY: number;
    radiusNorm: number;
    side: 'BUY' | 'SELL' | 'UNKNOWN';
    colorIntensity: number;
  }>;
  rightAxisDensity?: number;
  bottomVolumeStripDensity?: number;
  verticalClusterGridScore?: number;
  darkBackgroundRatio?: number;
  ocrTextLines?: string[];
  calibratedPriceTop?: number | null;
  calibratedPriceBottom?: number | null;
  evidenceImageDataUrl?: string | null;
}

export interface VofiDetectedLiquidityBand {
  bandId: string;
  normalizedY: number;
  estimatedPrice: number | null;
  intensity: number;
  horizontalContinuity: number;
  relativeThickness: number;
  polarityGuess: 'BID_SUPPORT' | 'ASK_RESISTANCE' | 'UNCLASSIFIED';
  visibleSizeLabel?: string | null;
  extractionSource?: VofiExtractionSourceClass;
  confidence?: number;
}

export interface VofiDetectedTradeCluster {
  clusterId: string;
  normalizedX: number;
  normalizedY: number;
  estimatedPrice: number | null;
  side: 'BUY' | 'SELL' | 'UNKNOWN';
  relativeSize: number;
  colorIntensity: number;
  visibleSizeLabel?: string | null;
  extractionSource?: VofiExtractionSourceClass;
}

export interface VofiPlatformRecognitionResult {
  adapterVersion: string;
  recognizedPlatform: VofiPlatformProfileId;
  recognitionConfidence: number;
  candidateScores: Record<VofiPlatformProfileId, number>;
  detectedElements: {
    priceAxisDetected: boolean;
    timeAxisDetected: boolean;
    liquidityHeatmapDetected: boolean;
    tradeBubblesDetected: boolean;
    domLadderDetected: boolean;
    footprintImbalanceDetected: boolean;
    volumeDeltaStripDetected: boolean;
    largeExecutionMarkersCount: number;
  };
  detectedRegions?: {
    chartArea: VofiNormalizedRegionBox | null;
    priceAxisArea: VofiNormalizedRegionBox | null;
    timeAxisArea: VofiNormalizedRegionBox | null;
    domColumnArea: VofiNormalizedRegionBox | null;
  };
  detectedInstrumentText?: string | null;
  observedCurrentPriceUsd?: number | null;
  extractedPriceAxisTicks: number[];
  calibratedPriceTop: number | null;
  calibratedPriceBottom: number | null;
  calibrationConfidence: number;
  ocrConfidence: number;
  ocrMethod: 'GEMINI_VISION_STRUCTURED' | 'AXIS_REGEX_PARSER' | 'OPERATOR_AXIS_CALIBRATION' | 'UNAVAILABLE';
  visionModelUsed?: string | null;
  liquidityBands: VofiDetectedLiquidityBand[];
  tradeClusters: VofiDetectedTradeCluster[];
  footprintImbalanceRatio: number | null;
  estimatedVisualDeltaBias: number | null;
  epistemicBreakdown?: {
    directlyVisibleItems: string[];
    cvExtractedItems: string[];
    modelInferredItems: string[];
    indeterminableItems: string[];
  };
  extractionLimitations?: string[];
  notes: string[];
}

export interface VofiEvidenceReference {
  evidenceId: string;
  frameId: string;
  sha256Digest: string;
  storedFilePath: string | null;
  mimeType: string | null;
  byteLength: number;
  capturedAtIso: string;
  captureMethod: VofiCaptureMethod;
  width: number;
  height: number;
}

export interface VofiLatestFrameSnapshot {
  sourceId: string;
  capturedAtIso: string;
  captureMethod: VofiCaptureMethod;
  processingLatencyMs: number;
  evidenceRef: VofiEvidenceReference;
  recognition: VofiPlatformRecognitionResult;
  emittedObservationIds: string[];
}

export interface VofiNormalizedObservation {
  observationId: string;
  sourceId: string;
  sessionId: string | null;
  dataOriginTag: VofiDataOriginTag;
  sourceUrl: string;
  captureMethod: VofiCaptureMethod;
  platformRecognition: VofiPlatformProfileId;
  instrumentIdentity: string | null;
  venueIdentity: string | null;
  captureTimestampIso: string;
  estimatedMarketTimestampIso: string | null;
  estimatedVideoDelaySec: number | null;
  videoPlaybackPositionSec: number | null;
  eventType: VofiEventType;
  epistemicKind: VofiEpistemicObservationKind;
  directVisualEvidence?: string[];
  ocrText?: string[];
  inferredInterpretation?: string[];
  visualMeasurements: {
    liquidityBandsCount: number;
    strongestBandNormalizedY: number | null;
    strongestBandIntensity: number | null;
    tradeClustersCount: number;
    buyClustersCount: number;
    sellClustersCount: number;
    bandPersistenceFrames: number | null;
    bandDisplacementNormalizedY: number | null;
    visualDeltaBias: number | null;
    footprintImbalanceRatio: number | null;
  };
  numericalExtraction: {
    estimatedPriceUsd: number | null;
    strongestLiquidityPriceUsd: number | null;
    priceAxisTopUsd: number | null;
    priceAxisBottomUsd: number | null;
    extractedAxisTicksUsd: number[];
    estimatedVolumeProxy: number | null;
    estimatedDeltaProxy: number | null;
  };
  ocrConfidence: number;
  recognitionConfidence: number;
  calibrationConfidence: number;
  interpretationConfidence: number;
  validationStatus: VofiValidationStatus;
  validationDetails: {
    gdfReferencePriceUsd: number | null;
    gdfReferenceTimestampIso: string | null;
    gdfInstrumentIdentity: string | null;
    priceDeviationUsd: number | null;
    priceDeviationPct: number | null;
    postEventForwardReturnBps: number | null;
    validationNote: string;
  };
  originalEvidenceRef: VofiEvidenceReference;
  summaryEn: string;
  recognitionModelVersion: string;
}

export interface VofiScientificResearchSummary {
  mode: 'OBSERVATION_ONLY';
  dataOriginTag: VofiDataOriginTag;
  productionMathMutated: false;
  totalObservations: number;
  directObservationsCount: number;
  reconstructedInterpretationsCount: number;
  validatedAgainstGdfCount: number;
  alignedWithGdfCount: number;
  oosSkillEvaluation: {
    status: 'INSUFFICIENT_SAMPLE' | 'NO DEMONSTRATED DIRECTIONAL SKILL' | 'CANDIDATE_INCREMENTAL_SIGNAL';
    sampleSizeN: number;
    minRequiredSampleN: number;
    rankIc: number | null;
    absorptionHitRate: number | null;
    noteEn: string;
  };
  integrationHooks: {
    orderFlowIntelligenceStatus: string;
    liquidityEngineOverlapCount: number;
    awarenessCoreFindingsEmitted: number;
    scientificDiscoveryHypothesesRegistered: string[];
    mathematicalGammaCrossRefNote: string;
    optionsGammaCrossRefNote: string;
  };
}

export interface VofiSystemLimits {
  maxConcurrentVisualStreams: number;
  maxFpsPerStream: number;
  maxStoredObservations: number;
  maxEvidenceBytesPerFrame: number;
  maxRetainedEvidenceFiles: number;
}

export interface VofiObservatorySnapshot {
  schemaVersion: 'VOFI-2.0.0-EXTERNAL-CAPTURE';
  generatedAtIso: string;
  architectureGuarantee: {
    sourceInfrastructure: 'EXTERNAL_VISUAL_CAPTURE_PLATFORM_AGNOSTIC';
    dataOriginTag: VofiDataOriginTag;
    youtubeIntelligenceRemoved: true;
    compulsorySourceRegistrationRequired: false;
    externalPlatformNetworkIntegrationsCount: 0;
    thirdPartyChartingVendorsIncluded: false;
    mode: 'OBSERVATION_ONLY';
    supportedCapturePlatforms: VofiCapturePlatform[];
    supportedAcquisitionPaths: VofiCaptureMethod[];
  };
  capabilities: {
    geminiVisionOcrAvailable: boolean;
    geminiLiveApiConfigured: boolean;
    geminiLiveModel: string;
    windowsElectronDesktopCapturePath: true;
    browserDisplayMediaCapturePath: true;
    androidMediaProjectionBridgeContractPath: true;
    authorizedImageFrameUploadSupportedPath: true;
    androidCaptureRequirementNote: string;
  };
  resourceUsage: {
    totalCaptureSessions: number;
    activeCaptureSessions: number;
    approvedSessions: number;
    totalObservationsStored: number;
    totalGeminiLiveObservations: number;
    pendingReviewCount: number;
    totalQuarantinedObservations: number;
    totalEvidenceFiles: number;
    estimatedMemoryBytes: number;
    limits: VofiSystemLimits;
  };
  captureSessions: ExternalCaptureSessionRecord[];
  latestFrameBySession: Record<string, VofiLatestFrameSnapshot>;
  recentObservations: VofiNormalizedObservation[];
  recentGeminiLiveObservations: VofiGeminiLiveStructuredObservation[];
  pendingObservations: VofiGeminiLiveStructuredObservation[];
  quarantinedObservations: VofiQuarantinedObservation[];
  externalVisualObservationLayer: VofiExternalVisualObservationLayerSnapshot;
  gdfVisualIngestionGateway: VofiGdfVisualIngestionGatewaySnapshot;
  evidenceArchive: VofiEvidenceReference[];
  scientificResearch: VofiScientificResearchSummary;
}
