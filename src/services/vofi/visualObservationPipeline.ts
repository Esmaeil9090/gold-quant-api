/**
 * @file src/services/vofi/visualObservationPipeline.ts
 * @description Clean 6-Stage External Visual Observation Pipeline for GDF.
 *
 * Explicitly separates and instruments every stage:
 *   Stage 1 — Frame Acquisition (validate bytes, dimensions, timestamp, SHA-256 evidence)
 *   Stage 2 — Image Preprocessing / OCR (sanitize pixel features, deterministic OCR tick/label extraction)
 *   Stage 3 — Platform Recognition (Bookmap / Sierra Chart / ATAS / DOM / Footprint / Heatmap / Unknown)
 *   Stage 4 — Visual Event Reconstruction (temporal liquidity/trade event tracking across frames)
 *   Stage 5 — Structured Observation Extraction (strict separation of directVisualEvidence, ocrText, inferredInterpretation)
 *   Stage 6 — Observation Validation & Manual Approval Gate (independent GDF price cross-check + USER_PROVIDED_EXTERNAL_DATA + PENDING_REVIEW)
 */

import crypto from 'node:crypto';
import type { Candle } from '../../contracts/quantContracts.js';
import type {
  GdfSupportedAsset,
  VofiCaptureMetadata,
  VofiCaptureMethod,
  VofiCapturePlatform,
  VofiCaptureSurfaceType,
  VofiCrossMarketBasisMapping,
  VofiDataOriginTag,
  VofiEvidenceReference,
  VofiGeminiLiveStructuredObservation,
  VofiInstrumentKind,
  VofiNormalizedObservation,
  VofiPixelFeatureSummary,
  VofiPlatformProfileId,
  VofiPlatformRecognitionResult,
  VofiSixStageEntry,
  VofiSixStagePipelineTrace,
  VofiStructuredNumericalExtraction,
  VofiVisualLegibilityAssessment,
  VofiVisualQualityGrade,
} from '../../contracts/vofiContracts.js';
import {
  captureMethodForPlatform,
  externalVisualCaptureEngine,
  sanitizePixelFeatureSummary,
} from './externalVisualCapture.js';
import {
  extractAxisPriceTicksFromOcrLines,
  platformRecognitionEngine,
  VOFI_RECOGNITION_MODEL_STANDARD,
} from './platformRecognitionEngine.js';
import { visualEventReconstructionEngine } from './visualEventReconstructionEngine.js';

export const USER_PROVIDED_EXTERNAL_DATA_TAG: VofiDataOriginTag = 'USER_PROVIDED_EXTERNAL_DATA';

export interface ValidatedGeminiObservationInput {
  recognizedPlatform: VofiPlatformProfileId;
  instrumentIdentity: string | null;
  instrumentConfidence: number;
  detectedInstrumentKind?: VofiInstrumentKind;
  eventType: VofiGeminiLiveStructuredObservation['eventType'];
  observedPriceInfo: VofiGeminiLiveStructuredObservation['observedPriceInfo'];
  visibleLiquidityInfo: VofiGeminiLiveStructuredObservation['visibleLiquidityInfo'];
  estimatedQuantities: VofiGeminiLiveStructuredObservation['estimatedQuantities'];
  structuredNumerical?: VofiStructuredNumericalExtraction;
  visualQualityGrade?: VofiVisualQualityGrade;
  legibilityScore?: number;
  qualityIssues?: string[];
  eventDescription: string;
  epistemicSeparation: VofiGeminiLiveStructuredObservation['epistemicSeparation'];
  confidence: number;
  uncertainty: string;
  limitations: string[];
  unreadableRegions: string[];
}

export interface IndependentGdfValidatorFn {
  (obs: VofiNormalizedObservation, referenceGdfCandles?: Candle[]): void;
}

function makeObsId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function dedupeStrings(items: string[], max = 16): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const clean = String(raw || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

function emptyStructuredNumerical(): VofiStructuredNumericalExtraction {
  return {
    zeroGammaLevel: null,
    callWallLevel: null,
    putWallLevel: null,
    gammaLevels0Dte: [],
    pocPrice: null,
    vahPrice: null,
    valPrice: null,
    heatmapLiquidityLevels: [],
    cvdOrDeltaText: null,
    orderFlowSummaryNote: null,
  };
}

export function normalizeSupportedChartAsset(raw: unknown): GdfSupportedAsset {
  const s = String(raw || 'XAUUSD').trim().toUpperCase();
  if (s === 'BTC' || s === 'BTCUSD' || s === 'BTCUSDT') return 'BTC';
  if (s === 'US100' || s === 'NASDAQ' || s === 'NDX' || s === '^NDX' || s === 'NQ' || s === 'QQQ') {
    return 'US100';
  }
  return 'XAUUSD';
}

export function inferDetectedInstrumentKind(
  instrumentIdentity: string | null,
  explicitKind?: VofiInstrumentKind,
  ocrLines?: string[],
): VofiInstrumentKind {
  if (explicitKind && explicitKind !== 'UNKNOWN') return explicitKind;
  const corpus = [instrumentIdentity || '', ...(ocrLines || [])].join(' ').toUpperCase();
  if (!corpus.trim()) return 'UNKNOWN';
  if (/\b(GC=F|GC\d|MGC|COMEX|NQ=F|NQ\d|MNQ|ES=F|CME\s+BTC|FUTURES|FUT)\b/.test(corpus)) {
    return 'FUTURES';
  }
  if (/\b(PERP|SWAP|USDT\.P|USDTM|PERPETUAL)\b/.test(corpus)) {
    return 'PERPETUAL';
  }
  if (/\b(GLD|QQQ|SPY|IAU|SLV|ETF)\b/.test(corpus)) {
    return 'ETF_PROXY';
  }
  if (/\b(\^NDX|NDX|US100|NAS100|SPX|INDEX)\b/.test(corpus)) {
    return 'INDEX';
  }
  if (/\b(0DTE|GEX|GAMMA|CALL\s*WALL|PUT\s*WALL)\b/.test(corpus) && !/\b(XAU|BTC|NQ|GC)\b/.test(corpus)) {
    return 'OPTIONS_OVERLAY';
  }
  if (/\b(XAUUSD|XAU\/USD|PAXG|BTCUSD|BTC\/USD|BTCUSDT|SPOT)\b/.test(corpus)) {
    return 'SPOT';
  }
  return 'UNKNOWN';
}

/**
 * Deterministic server-side Phase 2 legibility & quality gate:
 * - Refuses unverified numeric extraction on UNUSABLE frames (legibilityScore < 0.25 or grade === 'UNUSABLE').
 * - Aggressively down-weights confidence on LOW quality frames (legibilityScore < 0.55 or grade === 'LOW').
 */
export function evaluateVisualLegibilityAndGate(params: {
  validated: ValidatedGeminiObservationInput;
  frameWidth: number;
  frameHeight: number;
  frameByteLength: number;
}): {
  assessment: VofiVisualLegibilityAssessment;
  gatedObservedPriceInfo: VofiGeminiLiveStructuredObservation['observedPriceInfo'];
  gatedStructuredNumerical: VofiStructuredNumericalExtraction;
  gatedConfidence: number;
  addedLimitations: string[];
} {
  const rawConf = Math.max(0, Math.min(1, Number(params.validated.confidence) || 0));
  const issues = new Set<string>(
    (params.validated.qualityIssues || [])
      .map((s) => String(s || '').trim().toUpperCase())
      .filter(Boolean),
  );

  if (params.frameWidth > 0 && params.frameHeight > 0 && (params.frameWidth < 320 || params.frameHeight < 180)) {
    issues.add('LOW_RESOLUTION_FRAME');
  }
  if (params.frameByteLength > 0 && params.frameByteLength < 2_500) {
    issues.add('HIGH_COMPRESSION_OR_BLANK_FRAME');
  }
  if ((params.validated.unreadableRegions || []).length >= 3) {
    issues.add('EXTENSIVE_UNREADABLE_REGIONS');
  }
  if (!params.validated.observedPriceInfo.priceReadable) {
    issues.add('UNREADABLE_PRICE_AXIS');
  }

  let legibilityScore =
    typeof params.validated.legibilityScore === 'number' && Number.isFinite(params.validated.legibilityScore)
      ? Math.max(0, Math.min(1, params.validated.legibilityScore))
      : params.validated.observedPriceInfo.priceReadable
        ? Math.max(0.45, Math.min(0.95, rawConf))
        : Math.min(0.42, rawConf);

  if (issues.has('LOW_RESOLUTION_FRAME')) legibilityScore = Math.min(legibilityScore, 0.35);
  if (issues.has('HIGH_COMPRESSION_OR_BLANK_FRAME')) legibilityScore = Math.min(legibilityScore, 0.22);
  if (issues.has('BLUR') || issues.has('SEVERE_BLUR')) legibilityScore = Math.min(legibilityScore, 0.35);
  if (issues.has('OCCLUSION')) legibilityScore = Math.min(legibilityScore, 0.45);

  let qualityGrade: VofiVisualQualityGrade;
  if (params.validated.visualQualityGrade === 'UNUSABLE' || legibilityScore < 0.25) {
    qualityGrade = 'UNUSABLE';
  } else if (params.validated.visualQualityGrade === 'LOW' || legibilityScore < 0.55) {
    qualityGrade = 'LOW';
  } else if (params.validated.visualQualityGrade === 'MEDIUM' || legibilityScore < 0.78) {
    qualityGrade = 'MEDIUM';
  } else {
    qualityGrade = 'HIGH';
  }

  const baseNum: VofiStructuredNumericalExtraction = {
    ...emptyStructuredNumerical(),
    ...(params.validated.structuredNumerical || {}),
    gammaLevels0Dte: [...(params.validated.structuredNumerical?.gammaLevels0Dte || [])],
    heatmapLiquidityLevels: [...(params.validated.structuredNumerical?.heatmapLiquidityLevels || [])],
  };

  let gatedObservedPriceInfo = {
    ...params.validated.observedPriceInfo,
    visiblePriceLevelsUsd: [...params.validated.observedPriceInfo.visiblePriceLevelsUsd],
  };
  let gatedStructuredNumerical = baseNum;
  let gatedConfidence = rawConf;
  let extractionRefused = false;
  let refusalReason: string | null = null;
  let downweightApplied = false;
  const addedLimitations: string[] = [];

  if (qualityGrade === 'UNUSABLE') {
    extractionRefused = true;
    refusalReason = `Visual quality graded UNUSABLE (legibilityScore=${legibilityScore.toFixed(2)}, issues=${Array.from(issues).join(', ') || 'LOW_LEGIBILITY'}); numeric extraction refused to prevent hallucinated levels.`;
    gatedObservedPriceInfo = {
      currentPriceUsd: null,
      priceAxisTopUsd: null,
      priceAxisBottomUsd: null,
      visiblePriceLevelsUsd: [],
      priceReadable: false,
    };
    gatedStructuredNumerical = emptyStructuredNumerical();
    gatedConfidence = Number(Math.min(rawConf, 0.15).toFixed(3));
    downweightApplied = gatedConfidence < rawConf;
    addedLimitations.push(refusalReason);
  } else if (qualityGrade === 'LOW') {
    const cap = Math.max(0.15, Math.min(0.4, legibilityScore * 0.65));
    gatedConfidence = Number(Math.min(rawConf, cap).toFixed(3));
    downweightApplied = gatedConfidence < rawConf;
    addedLimitations.push(
      `Low visual legibility (grade=LOW, score=${legibilityScore.toFixed(2)}, issues=${Array.from(issues).join(', ') || 'DEGRADED_CLARITY'}); observation confidence aggressively down-weighted from ${rawConf.toFixed(2)} to ${gatedConfidence.toFixed(2)}.`,
    );
  } else if (qualityGrade === 'MEDIUM' && issues.size > 0) {
    const cap = Math.min(0.75, legibilityScore * 0.95);
    gatedConfidence = Number(Math.min(rawConf, cap).toFixed(3));
    downweightApplied = gatedConfidence < rawConf;
  }

  return {
    assessment: {
      qualityGrade,
      legibilityScore: Number(legibilityScore.toFixed(3)),
      qualityIssues: Array.from(issues),
      extractionRefused,
      refusalReason,
      confidenceBeforeGating: Number(rawConf.toFixed(3)),
      confidenceAfterGating: gatedConfidence,
      downweightApplied,
    },
    gatedObservedPriceInfo,
    gatedStructuredNumerical,
    gatedConfidence,
    addedLimitations,
  };
}

/**
 * Computes explicit Cross-Market Basis Mapping between the visually captured instrument
 * (e.g., COMEX GC futures, CME NQ futures, GLD/QQQ ETF, BTC perp) and the user's selected
 * GDF chart asset (XAUUSD, US100, BTC). Never silently overwrites raw extracted prices.
 */
export function computeCrossMarketBasisMapping(params: {
  detectedInstrumentSymbol: string | null;
  detectedInstrumentKind: VofiInstrumentKind;
  detectedReferencePrice: number | null;
  selectedChartAsset: GdfSupportedAsset;
  selectedChartReferencePrice: number | null;
  selectedChartInstrumentIdentity: string | null;
  observedPriceInfo: VofiGeminiLiveStructuredObservation['observedPriceInfo'];
  structuredNumerical: VofiStructuredNumericalExtraction;
}): VofiCrossMarketBasisMapping {
  const detPrice =
    params.detectedReferencePrice !== null && Number.isFinite(params.detectedReferencePrice) && params.detectedReferencePrice > 0
      ? params.detectedReferencePrice
      : null;
  const chartPrice =
    params.selectedChartReferencePrice !== null &&
    Number.isFinite(params.selectedChartReferencePrice) &&
    params.selectedChartReferencePrice > 0
      ? params.selectedChartReferencePrice
      : null;

  const isSameKindSpot =
    (params.selectedChartAsset === 'XAUUSD' && params.detectedInstrumentKind === 'SPOT') ||
    (params.selectedChartAsset === 'BTC' && params.detectedInstrumentKind === 'SPOT') ||
    (params.selectedChartAsset === 'US100' && params.detectedInstrumentKind === 'INDEX');

  const basisSpread = detPrice !== null && chartPrice !== null ? Number((detPrice - chartPrice).toFixed(4)) : null;
  const basisPct =
    basisSpread !== null && chartPrice !== null
      ? Number(((basisSpread / Math.max(1e-6, chartPrice)) * 100).toFixed(4))
      : null;

  const crossMarketDetected =
    params.detectedInstrumentKind !== 'UNKNOWN' &&
    (!isSameKindSpot || (basisPct !== null && Math.abs(basisPct) >= 0.08));

  // Only apply additive basis offset when instruments share price scale (e.g., GC vs XAUUSD, NQ vs US100, CME BTC vs BTC Spot).
  // For ETF proxies (e.g., GLD ~$250 vs XAUUSD ~$2700 or QQQ ~$500 vs US100 ~$21000), use ratio scaling instead of additive subtraction!
  const isScaleRatioProxy =
    params.detectedInstrumentKind === 'ETF_PROXY' ||
    (detPrice !== null && chartPrice !== null && (detPrice / chartPrice < 0.5 || detPrice / chartPrice > 2.0));

  const mapLevel = (rawVal: number | null): number | null => {
    if (rawVal === null || !Number.isFinite(rawVal) || rawVal <= 0) return null;
    if (detPrice === null || chartPrice === null) return null;
    if (isScaleRatioProxy) {
      const ratio = chartPrice / detPrice;
      return Number((rawVal * ratio).toFixed(2));
    }
    return Number((rawVal - (detPrice - chartPrice)).toFixed(2));
  };

  const mapList = (vals: number[]): number[] =>
    vals.map((v) => mapLevel(v)).filter((v): v is number => v !== null);

  let basisLabel: string;
  if (detPrice === null || chartPrice === null) {
    basisLabel = `Basis unavailable (visual price=${detPrice ?? 'N/A'}, ${params.selectedChartAsset} chart ref=${chartPrice ?? 'N/A'}). Raw prices NOT mixed.`;
  } else if (isScaleRatioProxy) {
    const ratio = (chartPrice / detPrice).toFixed(4);
    basisLabel = `Cross-market ETF/Proxy scaling: ${params.detectedInstrumentSymbol || params.detectedInstrumentKind} ($${detPrice.toFixed(2)}) -> ${params.selectedChartAsset} ($${chartPrice.toFixed(2)}), ratio=${ratio}x (explicitly labelled; raw proxy values preserved separately).`;
  } else if (crossMarketDetected) {
    const sign = (basisSpread ?? 0) >= 0 ? '+' : '';
    basisLabel = `Cross-market basis (${params.detectedInstrumentSymbol || params.detectedInstrumentKind} vs ${params.selectedChartAsset}): ${sign}$${basisSpread?.toFixed(2)} (${sign}${basisPct?.toFixed(3)}%). Adjusted levels explicitly mapped via level - basis; raw values never silently mixed.`;
  } else {
    const sign = (basisSpread ?? 0) >= 0 ? '+' : '';
    basisLabel = `Same-market alignment (${params.detectedInstrumentSymbol || params.selectedChartAsset}): spread ${sign}$${basisSpread?.toFixed(2)} (${sign}${basisPct?.toFixed(3)}%).`;
  }

  return {
    detectedInstrumentSymbol: params.detectedInstrumentSymbol,
    detectedInstrumentKind: params.detectedInstrumentKind,
    detectedReferencePrice: detPrice,
    selectedChartAsset: params.selectedChartAsset,
    selectedChartReferencePrice: chartPrice,
    selectedChartInstrumentIdentity: params.selectedChartInstrumentIdentity,
    crossMarketDetected,
    basisSpread,
    basisPct,
    basisLabel,
    basisAdjustedLevels: {
      currentPrice: mapLevel(params.observedPriceInfo.currentPriceUsd),
      zeroGammaLevel: mapLevel(params.structuredNumerical.zeroGammaLevel),
      callWallLevel: mapLevel(params.structuredNumerical.callWallLevel),
      putWallLevel: mapLevel(params.structuredNumerical.putWallLevel),
      visiblePriceLevels: mapList(params.observedPriceInfo.visiblePriceLevelsUsd),
      heatmapLiquidityLevels: mapList(params.structuredNumerical.heatmapLiquidityLevels),
      gammaLevels0Dte: mapList(params.structuredNumerical.gammaLevels0Dte),
    },
    silentMixingPrevented: true,
  };
}

/**
 * Runs the complete 6-stage pipeline for a Gemini Live structured visual observation
 * produced from a genuinely captured external frame (Windows desktop, Browser getDisplayMedia,
 * or Android MediaProjection).
 */
export function runSixStagePipelineForGeminiLiveObservation(params: {
  sessionId: string;
  targetLabel: string;
  capturePlatform: VofiCapturePlatform;
  surfaceType: VofiCaptureSurfaceType;
  declaredInstrument: string | null;
  declaredVenue: string | null;
  selectedChartAsset?: GdfSupportedAsset;
  selectedChartReferencePrice?: number | null;
  selectedChartInstrumentIdentity?: string | null;
  evidenceRef: VofiEvidenceReference;
  captureMeta?: VofiCaptureMetadata;
  frameAcquisitionTimestampIso: string;
  validated: ValidatedGeminiObservationInput;
  modelUsed: string;
  liveTranscriptSnippet: string | null;
  researchApprovedAtIngestion: boolean;
  validateAgainstGdf: IndependentGdfValidatorFn;
  referenceGdfCandles?: Candle[];
}): {
  liveObservation: VofiGeminiLiveStructuredObservation;
  normalizedObservation: VofiNormalizedObservation;
  pipelineStages: VofiSixStagePipelineTrace;
} {
  const stages: VofiSixStageEntry[] = [];
  const nowIso = new Date().toISOString();
  const captureMethod: VofiCaptureMethod = captureMethodForPlatform(params.capturePlatform);
  const sourceUrl = `external-capture://${params.capturePlatform.toLowerCase()}/${params.sessionId}`;

  // STAGE 1: Frame Acquisition
  const s1Start = Date.now();
  const frameWidth = params.captureMeta?.frameWidth || params.evidenceRef.width;
  const frameHeight = params.captureMeta?.frameHeight || params.evidenceRef.height;
  stages.push({
    stageNumber: 1,
    stageName: 'FRAME_ACQUISITION',
    status: params.evidenceRef.byteLength > 0 ? 'COMPLETED' : 'DEGRADED',
    latencyMs: Math.max(0, Date.now() - s1Start),
    summary: `Acquired ${frameWidth}x${frameHeight} (${params.evidenceRef.byteLength}B, sha256:${params.evidenceRef.sha256Digest.slice(0, 12)}) via ${params.capturePlatform}.`,
  });

  // STAGE 2: Image Preprocessing / OCR
  const s2Start = Date.now();
  const rawOcrLines = dedupeStrings([
    ...params.validated.epistemicSeparation.ocrOrCvExtracted,
    ...(params.validated.instrumentIdentity ? [`Instrument: ${params.validated.instrumentIdentity}`] : []),
    ...(params.validated.observedPriceInfo.visiblePriceLevelsUsd.length > 0
      ? [`Price ticks: ${params.validated.observedPriceInfo.visiblePriceLevelsUsd.join(', ')}`]
      : []),
  ]);
  const deterministicOcr = extractAxisPriceTicksFromOcrLines(rawOcrLines);
  stages.push({
    stageNumber: 2,
    stageName: 'IMAGE_PREPROCESSING_AND_OCR',
    status: rawOcrLines.length > 0 ? 'COMPLETED' : 'DEGRADED',
    latencyMs: Math.max(0, Date.now() - s2Start),
    summary:
      rawOcrLines.length > 0
        ? `Extracted ${rawOcrLines.length} OCR text item(s) and ${Math.max(params.validated.observedPriceInfo.visiblePriceLevelsUsd.length, deterministicOcr.ticks.length)} axis price tick(s).`
        : 'No legible OCR text or axis ticks detected in frame.',
  });

  // STAGE 3: Platform Recognition
  const s3Start = Date.now();
  const recognizedPlatform = params.validated.recognizedPlatform;
  stages.push({
    stageNumber: 3,
    stageName: 'PLATFORM_RECOGNITION',
    status: recognizedPlatform !== 'UNKNOWN' ? 'COMPLETED' : 'DEGRADED',
    latencyMs: Math.max(0, Date.now() - s3Start),
    summary: `Classified visual interface as ${recognizedPlatform} (confidence ${Math.round(params.validated.confidence * 100)}%).`,
  });

  // STAGE 4: Visual Event Reconstruction (temporal context)
  const s4Start = Date.now();
  const bidCount = params.validated.visibleLiquidityInfo.bidZones.length;
  const askCount = params.validated.visibleLiquidityInfo.askZones.length;
  const liqChange = params.validated.visibleLiquidityInfo.restingLiquidityChange;
  stages.push({
    stageNumber: 4,
    stageName: 'VISUAL_EVENT_RECONSTRUCTION',
    status: 'COMPLETED',
    latencyMs: Math.max(0, Date.now() - s4Start),
    summary: `Reconstructed event ${params.validated.eventType} (${bidCount} bid zone(s), ${askCount} ask zone(s), liquidity change=${liqChange}).`,
  });

  // STAGE 5: Structured Observation Extraction (strictly separated fields)
  const s5Start = Date.now();
  const directVisualEvidence = dedupeStrings([
    ...params.validated.epistemicSeparation.directlyObservedVisual,
    `Frame ${frameWidth}x${frameHeight} acquired at ${params.frameAcquisitionTimestampIso} from "${params.targetLabel}" (${params.capturePlatform})`,
  ]);
  const ocrText = rawOcrLines;
  const inferredInterpretation = dedupeStrings([
    ...params.validated.epistemicSeparation.inferredMarketInterpretation,
    ...(params.validated.visibleLiquidityInfo.bidAskImbalanceNote
      ? [`Bid/Ask Imbalance: ${params.validated.visibleLiquidityInfo.bidAskImbalanceNote}`]
      : []),
    ...(params.validated.visibleLiquidityInfo.largeLiquidityMovementsNote
      ? [`Liquidity Movement: ${params.validated.visibleLiquidityInfo.largeLiquidityMovementsNote}`]
      : []),
    ...(params.validated.visibleLiquidityInfo.absorptionOrExecutionNote
      ? [`Absorption/Execution Note: ${params.validated.visibleLiquidityInfo.absorptionOrExecutionNote}`]
      : []),
  ]);

  const observationId = makeObsId('ext_obs');
  const instrumentIdentity = params.validated.instrumentIdentity || params.declaredInstrument || null;

  // Deterministic Phase 2 Visual Legibility & Quality Gating
  const legibilityGate = evaluateVisualLegibilityAndGate({
    validated: params.validated,
    frameWidth,
    frameHeight,
    frameByteLength: params.evidenceRef.byteLength,
  });

  const selectedChartAsset = normalizeSupportedChartAsset(
    params.selectedChartAsset || params.declaredInstrument || instrumentIdentity || 'XAUUSD',
  );
  const detectedInstrumentKind = inferDetectedInstrumentKind(
    instrumentIdentity,
    params.validated.detectedInstrumentKind,
    ocrText,
  );
  const latestCandlePrice =
    params.referenceGdfCandles && params.referenceGdfCandles.length > 0
      ? params.referenceGdfCandles[params.referenceGdfCandles.length - 1].close
      : null;
  const chartReferencePrice =
    typeof params.selectedChartReferencePrice === 'number' && Number.isFinite(params.selectedChartReferencePrice)
      ? params.selectedChartReferencePrice
      : latestCandlePrice;

  const crossMarketBasis = computeCrossMarketBasisMapping({
    detectedInstrumentSymbol: instrumentIdentity,
    detectedInstrumentKind,
    detectedReferencePrice: legibilityGate.gatedObservedPriceInfo.currentPriceUsd,
    selectedChartAsset,
    selectedChartReferencePrice: chartReferencePrice,
    selectedChartInstrumentIdentity: params.selectedChartInstrumentIdentity || selectedChartAsset,
    observedPriceInfo: legibilityGate.gatedObservedPriceInfo,
    structuredNumerical: legibilityGate.gatedStructuredNumerical,
  });

  const mergedLimitations = dedupeStrings([
    ...params.validated.limitations,
    ...legibilityGate.addedLimitations,
    ...(crossMarketBasis.crossMarketDetected ? [crossMarketBasis.basisLabel] : []),
  ]);

  const normalizedObservation: VofiNormalizedObservation = {
    observationId,
    sourceId: params.sessionId,
    sessionId: params.sessionId,
    dataOriginTag: USER_PROVIDED_EXTERNAL_DATA_TAG,
    sourceUrl,
    captureMethod,
    platformRecognition: recognizedPlatform,
    instrumentIdentity,
    venueIdentity: params.declaredVenue,
    captureTimestampIso: params.frameAcquisitionTimestampIso,
    estimatedMarketTimestampIso: params.frameAcquisitionTimestampIso,
    estimatedVideoDelaySec: 0,
    videoPlaybackPositionSec: null,
    eventType: params.validated.eventType,
    epistemicKind:
      inferredInterpretation.length > 0 && params.validated.eventType !== 'FRAME_OBSERVATION_BASELINE'
        ? 'RECONSTRUCTED_INTERPRETATION'
        : 'DIRECT_VISUAL_OBSERVATION',
    directVisualEvidence,
    ocrText,
    inferredInterpretation,
    visualMeasurements: {
      liquidityBandsCount: bidCount + askCount,
      strongestBandNormalizedY: null,
      strongestBandIntensity: null,
      tradeClustersCount: 0,
      buyClustersCount: bidCount,
      sellClustersCount: askCount,
      bandPersistenceFrames: null,
      bandDisplacementNormalizedY: null,
      visualDeltaBias: null,
      footprintImbalanceRatio: deterministicOcr.footprintImbalanceRatio,
    },
    numericalExtraction: {
      estimatedPriceUsd: legibilityGate.gatedObservedPriceInfo.currentPriceUsd,
      strongestLiquidityPriceUsd:
        legibilityGate.assessment.extractionRefused
          ? null
          : params.validated.visibleLiquidityInfo.bidZones[0]?.priceUsd ??
            params.validated.visibleLiquidityInfo.askZones[0]?.priceUsd ??
            legibilityGate.gatedStructuredNumerical.heatmapLiquidityLevels[0] ??
            null,
      priceAxisTopUsd: legibilityGate.gatedObservedPriceInfo.priceAxisTopUsd,
      priceAxisBottomUsd: legibilityGate.gatedObservedPriceInfo.priceAxisBottomUsd,
      extractedAxisTicksUsd: legibilityGate.gatedObservedPriceInfo.visiblePriceLevelsUsd,
      estimatedVolumeProxy: null,
      estimatedDeltaProxy: null,
    },
    ocrConfidence: legibilityGate.gatedObservedPriceInfo.priceReadable ? legibilityGate.gatedConfidence : 0,
    recognitionConfidence: legibilityGate.gatedConfidence,
    calibrationConfidence: legibilityGate.gatedObservedPriceInfo.priceReadable ? legibilityGate.gatedConfidence : 0,
    interpretationConfidence: legibilityGate.gatedConfidence,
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

  stages.push({
    stageNumber: 5,
    stageName: 'STRUCTURED_OBSERVATION_EXTRACTION',
    status: 'COMPLETED',
    latencyMs: Math.max(0, Date.now() - s5Start),
    summary: `Extracted structured observation tagged ${USER_PROVIDED_EXTERNAL_DATA_TAG} (${directVisualEvidence.length} visual, ${ocrText.length} OCR, ${inferredInterpretation.length} inferred).`,
  });

  // STAGE 6: Observation Validation & Manual Approval Gate
  const s6Start = Date.now();
  params.validateAgainstGdf(normalizedObservation, params.referenceGdfCandles);

  const mathematicalInference: string[] = [];
  if (normalizedObservation.validationDetails.gdfReferencePriceUsd !== null) {
    mathematicalInference.push(
      `Independent GDF reference (${normalizedObservation.validationDetails.gdfInstrumentIdentity || 'GDF Waterfall'}): $${normalizedObservation.validationDetails.gdfReferencePriceUsd} (delta ${normalizedObservation.validationDetails.priceDeviationUsd !== null ? `${normalizedObservation.validationDetails.priceDeviationUsd >= 0 ? '+' : ''}$${normalizedObservation.validationDetails.priceDeviationUsd}` : 'N/A'} / ${normalizedObservation.validationDetails.priceDeviationPct ?? 'N/A'}%).`,
    );
    if (normalizedObservation.validationDetails.postEventForwardReturnBps !== null) {
      mathematicalInference.push(
        `Causal post-event forward return on subsequent GDF candle: ${normalizedObservation.validationDetails.postEventForwardReturnBps} bps (observation-only).`,
      );
    }
  } else {
    mathematicalInference.push(
      'No mathematical cross-check computed: legible visual price axis or live GDF reference candle unavailable.',
    );
  }

  stages.push({
    stageNumber: 6,
    stageName: 'OBSERVATION_VALIDATION_AND_MANUAL_APPROVAL_GATE',
    status: 'COMPLETED',
    latencyMs: Math.max(0, Date.now() - s6Start),
    summary: `Validation=${normalizedObservation.validationStatus}; queued in PENDING_REVIEW behind manual approval gate (${USER_PROVIDED_EXTERNAL_DATA_TAG}).`,
  });

  const pipelineStages: VofiSixStagePipelineTrace = {
    pipelineVersion: 'EXTERNAL-CAPTURE-6STAGE-1.0',
    executedAtIso: nowIso,
    stages,
  };

  const liveObservation: VofiGeminiLiveStructuredObservation = {
    observationId,
    sourceId: params.sessionId,
    dataOriginTag: USER_PROVIDED_EXTERNAL_DATA_TAG,
    sourceType: params.surfaceType,
    sourceUrl,
    targetLabel: params.targetLabel,
    capturePlatform: params.capturePlatform,
    captureMeta: params.captureMeta,
    instrumentIdentity,
    instrumentConfidence: params.validated.instrumentConfidence,
    observationTimestampIso: nowIso,
    frameAcquisitionTimestampIso: params.frameAcquisitionTimestampIso,
    recognizedPlatform,
    eventType: params.validated.eventType,
    directVisualEvidence,
    ocrText,
    inferredInterpretation,
    pipelineStages,
    observedPriceInfo: legibilityGate.gatedObservedPriceInfo,
    visibleLiquidityInfo: params.validated.visibleLiquidityInfo,
    estimatedQuantities: params.validated.estimatedQuantities,
    eventDescription: params.validated.eventDescription,
    epistemicSeparation: {
      directlyObservedVisual: directVisualEvidence,
      ocrOrCvExtracted: ocrText,
      inferredMarketInterpretation: inferredInterpretation,
      mathematicalInference: [
        ...mathematicalInference,
        crossMarketBasis.basisLabel,
      ],
      indeterminableAndLimitations: dedupeStrings([
        ...params.validated.epistemicSeparation.indeterminableAndLimitations,
        ...legibilityGate.addedLimitations,
      ]),
    },
    confidence: legibilityGate.gatedConfidence,
    uncertainty: legibilityGate.assessment.extractionRefused
      ? `REFUSED NUMERIC EXTRACTION: ${legibilityGate.assessment.refusalReason}`
      : params.validated.uncertainty,
    limitations: mergedLimitations,
    unreadableRegions: params.validated.unreadableRegions || [],
    selectedChartAsset,
    legibilityAssessment: legibilityGate.assessment,
    structuredNumerical: legibilityGate.gatedStructuredNumerical,
    crossMarketBasis,
    evidenceRef: params.evidenceRef,
    schemaValidated: true,
    modelUsed: params.modelUsed,
    liveTranscriptSnippet: params.liveTranscriptSnippet,
    // MANDATORY MANUAL APPROVAL GATE: Always starts in PENDING_REVIEW
    reviewStatus: 'PENDING_REVIEW',
    reviewedAtIso: null,
    reviewedBy: null,
    reviewReason: null,
    ingestedToGdfGateway: false,
    ingestedToGdfGatewayAtIso: null,
    researchApprovedAtIngestion: params.researchApprovedAtIngestion,
    contributedToExternalLayer: false,
    validationStatus: normalizedObservation.validationStatus,
    validationDetails: normalizedObservation.validationDetails,
  };

  return {
    liveObservation,
    normalizedObservation,
    pipelineStages,
  };
}

/**
 * Runs the complete 6-stage pipeline for an uploaded/CV-processed authorized external frame
 * (HTTP POST /api/vofi/frames/ingest).
 */
export async function runSixStagePipelineForUploadedFrame(params: {
  sessionId: string;
  targetLabel: string;
  capturePlatform: VofiCapturePlatform;
  captureMethod: VofiCaptureMethod;
  declaredInstrument: string | null;
  declaredVenue: string | null;
  preferredPlatformProfile: VofiPlatformProfileId | 'AUTO';
  capturedAtIso: string;
  enableVisionOcr?: boolean;
  modelVersion?: string;
  features: Partial<VofiPixelFeatureSummary>;
  validateAgainstGdf: IndependentGdfValidatorFn;
  referenceGdfCandles?: Candle[];
}): Promise<{
  evidenceRef: VofiEvidenceReference;
  recognition: VofiPlatformRecognitionResult;
  observations: VofiNormalizedObservation[];
  pipelineStages: VofiSixStagePipelineTrace;
}> {
  const stages: VofiSixStageEntry[] = [];
  const frameId = makeObsId('ext_frm');
  const sourceUrl = `external-capture://${params.capturePlatform.toLowerCase()}/${params.sessionId}`;

  // Stage 1: Frame Acquisition
  const s1Start = Date.now();
  const sanitized = sanitizePixelFeatureSummary(params.features);
  const { evidenceRef, decodedImageBase64, decodedMimeType } =
    externalVisualCaptureEngine.persistAuthorizedFrameEvidence({
      sourceId: params.sessionId,
      frameId,
      captureMethod: params.captureMethod,
      features: sanitized,
      capturedAtIso: params.capturedAtIso,
    });
  stages.push({
    stageNumber: 1,
    stageName: 'FRAME_ACQUISITION',
    status: 'COMPLETED',
    latencyMs: Math.max(0, Date.now() - s1Start),
    summary: `Acquired ${evidenceRef.width}x${evidenceRef.height} (${evidenceRef.byteLength}B, sha256:${evidenceRef.sha256Digest.slice(0, 12)}) via ${params.captureMethod}.`,
  });

  // Stage 2: Image Preprocessing / OCR
  const s2Start = Date.now();
  const ocrParsed = extractAxisPriceTicksFromOcrLines(sanitized.ocrTextLines);
  stages.push({
    stageNumber: 2,
    stageName: 'IMAGE_PREPROCESSING_AND_OCR',
    status: (sanitized.ocrTextLines?.length ?? 0) > 0 ? 'COMPLETED' : 'DEGRADED',
    latencyMs: Math.max(0, Date.now() - s2Start),
    summary: `Preprocessed pixel summary (${sanitized.gridCols}x${sanitized.gridRows}) and extracted ${ocrParsed.ticks.length} OCR price tick(s).`,
  });

  // Stage 3: Platform Recognition
  const s3Start = Date.now();
  const recognition = await platformRecognitionEngine.recognizeFrame({
    features: sanitized,
    preferredProfile: params.preferredPlatformProfile,
    modelVersion: params.modelVersion || VOFI_RECOGNITION_MODEL_STANDARD,
    enableVisionOcr: params.enableVisionOcr,
    decodedImageBase64,
    decodedMimeType,
  });
  stages.push({
    stageNumber: 3,
    stageName: 'PLATFORM_RECOGNITION',
    status: recognition.recognizedPlatform !== 'UNKNOWN' ? 'COMPLETED' : 'DEGRADED',
    latencyMs: Math.max(0, Date.now() - s3Start),
    summary: `Recognized platform ${recognition.recognizedPlatform} (conf=${Math.round(recognition.recognitionConfidence * 100)}%, bands=${recognition.liquidityBands.length}, bubbles=${recognition.tradeClusters.length}).`,
  });

  // Stage 4: Visual Event Reconstruction
  const s4Start = Date.now();
  const observations = visualEventReconstructionEngine.reconstructEvents({
    sourceId: params.sessionId,
    sessionId: params.sessionId,
    sourceUrl,
    captureMethod: params.captureMethod,
    instrumentIdentity: params.declaredInstrument,
    venueIdentity: params.declaredVenue,
    captureTimestampIso: params.capturedAtIso,
    estimatedVideoDelaySec: 0,
    videoPlaybackPositionSec: null,
    evidenceRef,
    recognition,
  });
  stages.push({
    stageNumber: 4,
    stageName: 'VISUAL_EVENT_RECONSTRUCTION',
    status: 'COMPLETED',
    latencyMs: Math.max(0, Date.now() - s4Start),
    summary: `Reconstructed ${observations.length} visual event(s) from sequential frame state.`,
  });

  // Stage 5: Structured Observation Extraction
  const s5Start = Date.now();
  const directVisualEvidence = dedupeStrings([
    ...(recognition.epistemicBreakdown?.cvExtractedItems || []),
    `Frame ${evidenceRef.width}x${evidenceRef.height} captured from "${params.targetLabel}"`,
  ]);
  const ocrText = dedupeStrings([
    ...(sanitized.ocrTextLines || []),
    ...(recognition.epistemicBreakdown?.directlyVisibleItems || []),
  ]);
  const inferredInterpretation = dedupeStrings([
    ...(recognition.epistemicBreakdown?.modelInferredItems || []),
  ]);
  for (const obs of observations) {
    obs.dataOriginTag = USER_PROVIDED_EXTERNAL_DATA_TAG;
    obs.directVisualEvidence = directVisualEvidence;
    obs.ocrText = ocrText;
    obs.inferredInterpretation = inferredInterpretation;
  }
  stages.push({
    stageNumber: 5,
    stageName: 'STRUCTURED_OBSERVATION_EXTRACTION',
    status: 'COMPLETED',
    latencyMs: Math.max(0, Date.now() - s5Start),
    summary: `Tagged ${observations.length} observation(s) as ${USER_PROVIDED_EXTERNAL_DATA_TAG}.`,
  });

  // Stage 6: Observation Validation
  const s6Start = Date.now();
  for (const obs of observations) {
    params.validateAgainstGdf(obs, params.referenceGdfCandles);
  }
  stages.push({
    stageNumber: 6,
    stageName: 'OBSERVATION_VALIDATION_AND_MANUAL_APPROVAL_GATE',
    status: 'COMPLETED',
    latencyMs: Math.max(0, Date.now() - s6Start),
    summary: `Validated ${observations.length} observation(s) against independent GDF market data.`,
  });

  return {
    evidenceRef,
    recognition,
    observations,
    pipelineStages: {
      pipelineVersion: 'EXTERNAL-CAPTURE-6STAGE-1.0',
      executedAtIso: new Date().toISOString(),
      stages,
    },
  };
}
