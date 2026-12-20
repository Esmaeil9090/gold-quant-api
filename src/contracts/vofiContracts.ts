/**
 * @file src/contracts/vofiContracts.ts
 * @description GDF YouTube Visual Market Intelligence (VOFI) — Normalized Data Contracts.
 *
 * ARCHITECTURAL INVARIANTS:
 * 1. YouTube livestreams and eligible/authorized YouTube recordings are the ONLY video source infrastructure.
 * 2. Bookmap, Sierra Chart, ATAS, DOM, Footprint, and Liquidity Heatmaps are VISUAL RECOGNITION PROFILES
 *    describing software displayed inside video frames — NEVER external network platform integrations.
 * 3. Playback availability (embedded YouTube iframe) is strictly separated from visual frame acquisition.
 *    An embedded YouTube video MUST NEVER be marked as visually monitored unless an authorized frame
 *    capture path is actively delivering frames.
 * 4. Explicit 5-stage operational state ladder:
 *    1) PLAYER_EMBEDDED -> 2) VIDEO_PLAYING -> 3) VISUAL_ACQUISITION_ACTIVE ->
 *    4) FRAME_PROCESSING_SUCCESSFUL -> 5) OBSERVATIONS_VALIDATED.
 *    Higher stages MUST NEVER be claimed unless lower conditions are verified.
 * 5. Unavailable numerical extractions MUST remain `null` (never fabricated or coerced to 0).
 * 6. Direct visual observations are strictly distinguished from reconstructed interpretations.
 * 7. Operates strictly in OBSERVATION-ONLY scientific mode — never mutates production GDF math.
 */

export type VofiAuditStatus = 'PASS' | 'FAIL' | 'NOT VERIFIED' | 'BLOCKED';

export type VofiVisibilityAndAcquisitionState =
  | 'EMBEDDED_PLAYBACK_ONLY'
  | 'VISUAL_ANALYSIS_ACTIVE'
  | 'METADATA_ONLY'
  | 'HISTORICAL_RECORDING_READY';

export type VofiOperationalStage =
  | 'REGISTERED_IDLE'
  | 'PLAYER_EMBEDDED'
  | 'VIDEO_PLAYING'
  | 'VISUAL_ACQUISITION_ACTIVE'
  | 'FRAME_PROCESSING_SUCCESSFUL'
  | 'OBSERVATIONS_VALIDATED';

export interface VofiOperationalStageState {
  currentStage: VofiOperationalStage;
  stageNumber: 0 | 1 | 2 | 3 | 4 | 5;
  stages: {
    playerEmbedded: boolean;
    videoPlaying: boolean;
    visualAcquisitionActive: boolean;
    frameProcessingSuccessful: boolean;
    observationsValidated: boolean;
  };
  stageLimitationNote: string;
}

export interface VofiEightStageStatuses {
  playerReady: boolean;
  screenCaptureAuthorized: boolean;
  frameAcquisitionActive: boolean;
  geminiSessionConnected: boolean;
  frameAnalysisSuccessful: boolean;
  observationReceived: boolean;
  researchApproved: boolean;
  validationPassed: boolean;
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
  | 'YOUTUBE_LIVESTREAM_CAPTURE'
  | 'DESKTOP_SCREEN_CAPTURE';

export interface VofiGeminiLiveStructuredObservation {
  observationId: string;
  sourceId: string;
  sourceType: VofiCaptureSurfaceType;
  sourceUrl: string;
  youtubeVideoId: string | null;
  instrumentIdentity: string | null;
  instrumentConfidence: number; // 0..1
  observationTimestampIso: string;
  frameAcquisitionTimestampIso: string;
  recognizedPlatform: VofiPlatformProfileId;
  eventType: VofiEventType;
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
  observedPriceInfo: VofiGeminiLiveStructuredObservation['observedPriceInfo'];
  visibleLiquidityInfo: VofiGeminiLiveStructuredObservation['visibleLiquidityInfo'];
  epistemicSeparation: VofiGeminiLiveStructuredObservation['epistemicSeparation'];
  evidenceRef: VofiEvidenceReference;
  validationStatus: VofiValidationStatus;
  productionMathMutated: false;
  autoPromotedToScientificModels: false;
}

export interface VofiGdfVisualIngestionGatewaySnapshot {
  gatewayName: 'GDF_VISUAL_RESEARCH_INGESTION_GATEWAY';
  isolationPolicy: 'EXPLICIT_USER_APPROVAL_REQUIRED_NO_AUTO_PROMOTION';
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
  | 'NONE_PLAYBACK_ONLY'
  | 'AUTHORIZED_BROWSER_SCREEN_CAPTURE'
  | 'USER_AUTHORIZED_LOCAL_CAPTURE'
  | 'CREATOR_AUTHORIZED_VISUAL_FEED'
  | 'USER_UPLOADED_RECORDING'
  | 'AUTHORIZED_VIDEO_PROCESSING_INPUT'
  | 'AUTHORIZED_IMAGE_FRAME_UPLOAD';

export type VofiPlatformProfileId =
  | 'BOOKMAP'
  | 'SIERRA_CHART'
  | 'ATAS'
  | 'GENERIC_ORDERFLOW'
  | 'DOM_DISPLAY'
  | 'FOOTPRINT_CHART'
  | 'LIQUIDITY_HEATMAP'
  | 'UNKNOWN';

export type VofiSourceKind =
  | 'YOUTUBE_LIVESTREAM'
  | 'YOUTUBE_RECORDING'
  | 'YOUTUBE_CHANNEL'
  | 'USER_UPLOADED_VIDEO'
  | 'DESKTOP_SCREEN_CAPTURE';

export type VofiLiveBroadcastStatus =
  | 'LIVE'
  | 'UPCOMING'
  | 'COMPLETED_RECORDING'
  | 'OFFLINE_OR_UNAVAILABLE'
  | 'UNKNOWN';

export type VofiApprovalStatus = 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';

export type VofiStreamRunState = 'STOPPED' | 'RUNNING' | 'PAUSED' | 'RECONNECTING' | 'ERROR';

export type VofiMetadataProvenance =
  | 'YOUTUBE_DATA_API_V3'
  | 'YOUTUBE_OEMBED_PUBLIC'
  | 'YOUTUBE_ATOM_FEED'
  | 'USER_REGISTERED_UNVERIFIED'
  | 'LOCAL_FILE_METADATA';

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
  | 'UNVERIFIABLE_NO_PRICE_OCR'
  | 'PLAYBACK_ONLY_NO_FRAMES';

export interface VofiNormalizedRegionBox {
  x: number; // 0..1 left
  y: number; // 0..1 top
  w: number; // 0..1 width
  h: number; // 0..1 height
}

export interface VofiChannelVideoCandidate {
  youtubeVideoId: string;
  title: string;
  publishedAtIso: string | null;
  sourceUrl: string;
  thumbnailUrl: string;
}

export interface VofiSourceMetadata {
  title: string;
  channelTitle: string | null;
  channelId: string | null;
  channelUrl: string | null;
  thumbnailUrl: string | null;
  publishedAtIso: string | null;
  liveBroadcastStatus: VofiLiveBroadcastStatus;
  actualStartTimeIso: string | null;
  scheduledStartTimeIso: string | null;
  concurrentViewers: number | null;
  liveChatId: string | null;
  liveChatAvailable: boolean;
  durationSec: number | null;
  provenance: VofiMetadataProvenance;
  metadataFetchedAtIso: string;
  unavailableFields: string[];
  titleKeywordMatchOnly: boolean;
  trustWarningEn: string;
  recentChannelVideos?: VofiChannelVideoCandidate[];
}

export interface VofiYouTubeSource {
  sourceId: string;
  customName: string | null;
  enabled: boolean;
  selectedForMonitoring: boolean;
  samplingIntervalMs: number;
  sourceKind: VofiSourceKind;
  youtubeVideoId: string | null;
  channelId: string | null;
  sourceUrl: string;
  embedUrl: string | null;
  collectionName: string;
  priority: number; // 1 (highest) to 5 (lowest)
  approvalStatus: VofiApprovalStatus;
  approvedAtIso: string | null;
  approvedBy: string | null;
  /** Separate explicit user approval for GDF mathematical research — ALWAYS defaults to false (OFF). */
  researchApproved: boolean;
  researchApprovedAtIso: string | null;
  researchApprovalHistory: VofiResearchApprovalAuditEntry[];
  declaredInstrument: string | null;
  declaredVenue: string | null;
  preferredPlatformProfile: VofiPlatformProfileId | 'AUTO';
  runState: VofiStreamRunState;
  visibilityState: VofiVisibilityAndAcquisitionState;
  operationalStage: VofiOperationalStageState;
  eightStageStatuses: VofiEightStageStatuses;
  captureMethod: VofiCaptureMethod;
  playbackAvailable: boolean;
  visualAnalysisAvailable: boolean;
  acquisitionLimitationReason: string | null;
  metadata: VofiSourceMetadata;
  diagnostics: {
    framesIngested: number;
    framesFailed: number;
    lastFrameAtIso: string | null;
    lastProcessingLatencyMs: number | null;
    avgProcessingLatencyMs: number | null;
    estimatedVideoDelaySec: number | null;
    reconnectAttempts: number;
    lastError: string | null;
    isolatedFailureActive: boolean;
    queueDepth: number;
    geminiLiveState?: VofiGeminiLiveConnectionState;
    geminiLiveFramesSent?: number;
    geminiLiveFramesDropped?: number;
    geminiLiveObservationsAccepted?: number;
    geminiLiveObservationsQuarantined?: number;
    geminiLiveLastObservationAtIso?: string | null;
  };
  playerState: {
    playerStatus: 'UNLOADED' | 'READY' | 'PLAYING' | 'PAUSED' | 'BUFFERING' | 'ENDED' | 'ERROR';
    playbackPositionSec: number | null;
    lastPlayerError: string | null;
    updatedAtIso: string | null;
  };
  createdAtIso: string;
  updatedAtIso: string;
}

export interface VofiPixelFeatureSummary {
  width: number;
  height: number;
  /** Downsampled RGB/luminance/saturation grid computed on authorized captured frame */
  gridCols: number;
  gridRows: number;
  /** Row-wise mean luminance [0..1] */
  rowLuminance?: number[];
  /** Row-wise warm/heatmap liquidity intensity (yellow/orange/red/cyan-bright streaks) [0..1] */
  rowHeatmapIntensity?: number[];
  /** Row-wise horizontal uniformity/persistence score [0..1] (high for Bookmap liquidity bands) */
  rowHorizontalContinuity?: number[];
  /** Detected circular/compact high-saturation trade bubble candidates */
  detectedBubbles?: Array<{
    normalizedX: number;
    normalizedY: number;
    radiusNorm: number;
    side: 'BUY' | 'SELL' | 'UNKNOWN';
    colorIntensity: number;
  }>;
  /** Detected right-side DOM/price-axis contrast ratio [0..1] */
  rightAxisDensity?: number;
  /** Detected bottom volume/delta bar contrast ratio [0..1] */
  bottomVolumeStripDensity?: number;
  /** Detected vertical column/cluster footprint grid score [0..1] */
  verticalClusterGridScore?: number;
  /** Mean dark-background ratio [0..1] */
  darkBackgroundRatio?: number;
  /** Optional OCR text lines extracted from axis / header (from authorized OCR or calibration) */
  ocrTextLines?: string[];
  /** Optional calibrated price axis bounds provided by OCR or operator axis calibration */
  calibratedPriceTop?: number | null;
  calibratedPriceBottom?: number | null;
  /** Optional raw PNG/JPEG base64 data URL (evidence snapshot, strictly size-bounded) */
  evidenceImageDataUrl?: string | null;
}

export interface VofiDetectedLiquidityBand {
  bandId: string;
  normalizedY: number; // 0 (top) to 1 (bottom)
  estimatedPrice: number | null;
  intensity: number; // 0..1
  horizontalContinuity: number; // 0..1
  relativeThickness: number; // 0..1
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
  relativeSize: number; // 0..1
  colorIntensity: number; // 0..1
  visibleSizeLabel?: string | null;
  extractionSource?: VofiExtractionSourceClass;
}

export interface VofiPlatformRecognitionResult {
  adapterVersion: string;
  recognizedPlatform: VofiPlatformProfileId;
  recognitionConfidence: number; // 0..1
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
  calibrationConfidence: number; // 0..1
  ocrConfidence: number; // 0..1
  ocrMethod: 'GEMINI_VISION_STRUCTURED' | 'AXIS_REGEX_PARSER' | 'OPERATOR_AXIS_CALIBRATION' | 'UNAVAILABLE';
  visionModelUsed?: string | null;
  liquidityBands: VofiDetectedLiquidityBand[];
  tradeClusters: VofiDetectedTradeCluster[];
  footprintImbalanceRatio: number | null;
  estimatedVisualDeltaBias: number | null; // -1..+1 purely visual, null if undetectable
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
  youtubeVideoId: string | null;
  channelId: string | null;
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

export interface VofiHistoricalSession {
  sessionId: string;
  sourceId: string;
  youtubeVideoId: string | null;
  title: string;
  captureMethod: VofiCaptureMethod;
  createdAtIso: string;
  updatedAtIso: string;
  modelVersionUsed: string;
  reprocessedCount: number;
  frameCount: number;
  observationCount: number;
  durationSec: number | null;
  frameIndex: Array<{
    frameId: string;
    videoTimestampSec: number;
    capturedAtIso: string;
    recognizedPlatform: VofiPlatformProfileId;
    eventsEmitted: number;
    evidenceId: string;
    featureSnapshot: VofiPixelFeatureSummary;
  }>;
  historicalComparisonSummary: {
    validatedCount: number;
    alignedCount: number;
    divergentCount: number;
    unverifiableCount: number;
    avgPriceDeviationUsd: number | null;
  };
}

export interface VofiScientificResearchSummary {
  mode: 'OBSERVATION_ONLY';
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
  schemaVersion: 'VOFI-1.0.0';
  generatedAtIso: string;
  architectureGuarantee: {
    sourceInfrastructure: 'YOUTUBE_ONLY';
    externalPlatformNetworkIntegrationsCount: 0;
    thirdPartyChartingVendorsIncluded: false;
    mode: 'OBSERVATION_ONLY';
    embeddedIframeFrameAccessSupported: false;
    supportedAcquisitionPaths: VofiCaptureMethod[];
  };
  capabilities: {
    youtubeDataApiConfigured: boolean;
    youtubeOembedAvailable: boolean;
    geminiVisionOcrAvailable: boolean;
    geminiLiveApiConfigured: boolean;
    geminiLiveModel: string;
    browserScreenCaptureSupportedPath: true;
    localVideoUploadSupportedPath: true;
    authorizedImageFrameUploadSupportedPath: true;
    mobileBrowserScreenCaptureLimitationNote: string;
  };
  resourceUsage: {
    totalSources: number;
    approvedSources: number;
    researchApprovedSources: number;
    runningSources: number;
    activeVisualStreams: number;
    playbackOnlyStreams: number;
    isolatedFailedSources: number;
    totalObservationsStored: number;
    totalGeminiLiveObservations: number;
    totalQuarantinedObservations: number;
    totalEvidenceFiles: number;
    estimatedMemoryBytes: number;
    limits: VofiSystemLimits;
  };
  sources: VofiYouTubeSource[];
  latestFrameBySource: Record<string, VofiLatestFrameSnapshot>;
  recentObservations: VofiNormalizedObservation[];
  recentGeminiLiveObservations: VofiGeminiLiveStructuredObservation[];
  pendingObservations: VofiGeminiLiveStructuredObservation[];
  quarantinedObservations: VofiQuarantinedObservation[];
  externalVisualObservationLayer: VofiExternalVisualObservationLayerSnapshot;
  gdfVisualIngestionGateway: VofiGdfVisualIngestionGatewaySnapshot;
  historicalSessions: Array<Omit<VofiHistoricalSession, 'frameIndex'> & { frameIndexSummaryCount: number }>;
  evidenceArchive: VofiEvidenceReference[];
  scientificResearch: VofiScientificResearchSummary;
}
