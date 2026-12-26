/**
 * @file src/contracts/hierarchicalArchitectureContracts.ts
 * @description Strict 7-Layer Isolated Data Contracts for GDF Complete Mathematical &
 * Analytical Architecture Redesign:
 *   Layer 1 — Raw Free Market Observations (XAUUSD, US100, BTC + Cross-Instrument Basis)
 *   Layer 2 — Locally Computed Greeks (Black-Scholes / Black-76 exact model version & inputs)
 *   Layer 3 — Multi-DTE Macro Term Structure (5 buckets: 0-7, 8-45, 46-120, 121-365, 365+ DTE) & Macro State M_t
 *   Layer 4 — Microstructure State (unmodified internal scientific core readings)
 *   Layer 5 — External Visual Observations (strictly USER_PROVIDED_EXTERNAL_DATA, manually approved only)
 *   Layer 6 — Asset-Specific Opening Range Breakout (ORB) State (current trading day only)
 *   Layer 7 — Horizon-Adjusted Hierarchical Output (rawMicro -> macroConditioning -> adjustedMicro + divergence diagnostics)
 *
 * CONSTITUTIONAL INVARIANT:
 * Frontend MUST NEVER recalculate financial values. All values originate from these backend contracts.
 */

import type { Candle } from './quantContracts.js';
import type { GdfSupportedAsset } from './vofiContracts.js';

export type MultiDteBucketKey =
  | '0_7_DTE'
  | '8_45_DTE'
  | '46_120_DTE'
  | '121_365_DTE'
  | '365_PLUS_DTE';

export type TimeframeDominanceMode =
  | 'MICROSTRUCTURE_DOMINANT_HORIZON_ADJUSTED'
  | 'MACRO_MULTI_DTE_DOMINANT';

export type MacroGammaStabilizationRegime =
  | 'POSITIVE_GAMMA_DAMPING'
  | 'NEGATIVE_GAMMA_AMPLIFYING'
  | 'NEUTRAL_OR_UNAVAILABLE';

export type HierarchicalDivergenceState =
  | 'ALIGNED'
  | 'MILD_TENSION'
  | 'STRUCTURAL_DIVERGENCE'
  | 'MACRO_UNAVAILABLE';

export type OrbLifecycleStatus =
  | 'PRE_OPEN'
  | 'FORMING'
  | 'FIXED'
  | 'INSUFFICIENT_INTRADAY_DATA';

export type OrbBreakoutState =
  | 'NONE'
  | 'BULLISH_BREAKOUT'
  | 'BEARISH_BREAKOUT'
  | 'FAILED_BULLISH_BREAKOUT'
  | 'FAILED_BEARISH_BREAKOUT';

export type BtcOrbAnchorMode = 'NY_0930_ET_CONVENTIONAL' | 'UTC_0000_DAILY_RESET';

export interface HierarchicalFailureDiagnostic {
  code:
    | 'MISSING_OPTIONS_DATA'
    | 'INSUFFICIENT_STRIKES'
    | 'MISSING_MACRO_YIELDS'
    | 'MISSING_INTRADAY_ORB_BARS'
    | 'CROSS_INSTRUMENT_BASIS_UNAVAILABLE'
    | 'MARKET_FEED_DEGRADED'
    | 'VISUAL_PENDING_UNAPPROVED';
  severity: 'INFO' | 'WARNING' | 'ERROR';
  layer: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  message: string;
}

// ============================================================================
// Layer 1 — Raw Free Market Observations & Cross-Instrument Basis
// ============================================================================
export interface CrossInstrumentBasisTelemetry {
  primaryInstrumentIdentity: string;
  primarySymbol: string;
  primaryPrice: number | null;
  relatedBenchmarkIdentity: string | null;
  relatedBenchmarkSymbol: string | null;
  relatedBenchmarkPrice: number | null;
  basisSpread: number | null; // relatedBenchmarkPrice - primaryPrice
  basisPct: number | null;
  basisFormulaLabel: string;
  silentPriceMixingPrevented: true;
}

export interface RawFreeMarketLayerSnapshot {
  layer: 1;
  layerName: 'RAW_FREE_MARKET_OBSERVATIONS';
  asset: GdfSupportedAsset;
  timeframe: string;
  intervalStepSeconds: number;
  systemState: 'OPERATIONAL_LIVE' | 'DEGRADED_FALLBACK' | 'HALTED_DEGRADED';
  providerName: string;
  instrumentIdentity: string;
  activeSymbol: string;
  delayClass: 'REAL_TIME_PUBLIC' | 'DELAYED_15M' | 'EOD_DAILY' | 'UNAVAILABLE';
  delayDisclosure: string;
  currentPrice: number | null;
  candleCount: number;
  latestCandleTimeSec: number | null;
  crossInstrumentBasis: CrossInstrumentBasisTelemetry;
  provenanceClassification: 'RAW_EXCHANGE_OR_DELAYED_PUBLIC_FREE_DATA';
}

// ============================================================================
// Layer 2 — Locally Computed Greeks Metadata
// ============================================================================
export interface LocalGreekComputationMetadata {
  layer: 2;
  layerName: 'LOCALLY_COMPUTED_GREEKS';
  modelUsed: 'BLACK_SCHOLES' | 'BLACK_76';
  modelVersion: string;
  exerciseStyle: 'EUROPEAN' | 'AMERICAN';
  optionsInstrumentIdentity: string;
  optionsProviderName: string;
  optionsDelayClass: 'REAL_TIME_PUBLIC' | 'DELAYED_15M' | 'UNAVAILABLE';
  optionsDelayDisclosure: string;
  riskFreeRateAnnual: number;
  dividendYieldAnnual: number;
  contractMultiplier: number;
  spotReferenceUsed: number | null;
  expirationsAvailableCount: number;
  expirationsIngestedCount: number;
  contractsIngested: number;
  contractsWithValidIv: number;
  greeksComputed: string[]; // ['Delta', 'Gamma', 'Theta', 'Vega', 'Charm', 'Vanna', 'Color', 'Speed']
  dealerSignAssumption: string;
  provenanceClassification: 'CALCULATED_LOCALLY_FROM_FREE_OPTIONS_CHAIN';
}

// ============================================================================
// Layer 3 — Multi-DTE Term Structure (5 Buckets) & Macro Positioning State M_t
// ============================================================================
export interface MultiDteBucketMetrics {
  bucketKey: MultiDteBucketKey;
  label: string;
  dteMin: number;
  dteMax: number | null;
  status: 'AVAILABLE' | 'INSUFFICIENT_STRIKES' | 'EMPTY_BUCKET';
  contractCount: number;
  validIvContractCount: number;
  uniqueStrikesCount: number;
  expirationDates: string[];
  totalCallVolume: number;
  totalPutVolume: number;
  totalCallOi: number;
  totalPutOi: number;
  callPutVolumeRatio: number | null;
  callPutOiRatio: number | null;
  volumeWeightedIvPct: number | null;
  oiWeightedIvPct: number | null;
  netGammaExposureUsd: number | null; // per 1% underlying move, explicit dealer-sign convention
  grossGammaExposureUsd: number | null;
  netDeltaExposureUsd: number | null;
  netCharmExposureUsdPerDay: number | null;
  netVannaExposureUsdPer1VolPt: number | null;
  approxZeroGammaFlip: number | null;
  approxZeroGammaFlipChartMapped: number | null; // explicitly ratio/basis mapped when ETF proxy
  zeroGammaDiagnostic: string;
}

export interface MacroPositioningStateMt {
  asset: GdfSupportedAsset;
  computedAtIso: string;
  status: 'OPERATIONAL' | 'PARTIAL_MACRO_ONLY' | 'UNAVAILABLE';
  macroBiasScore: number; // -1 (bearish macro pressure) .. +1 (bullish macro tailwind)
  gammaStabilizationRegime: MacroGammaStabilizationRegime;
  macroRegimeLabel: string;
  dominantDteBucket: MultiDteBucketKey | null;
  totalNetGammaExposureUsd: number | null;
  totalNetDeltaExposureUsd: number | null;
  totalNetCharmExposureUsdPerDay: number | null;
  totalNetVannaExposureUsdPer1VolPt: number | null;
  macroTermStructureSlopeIvPct: number | null; // long-dated IV minus 0-7D IV
  aggregateZeroGammaFlipChartMapped: number | null;
  macroFactors: {
    status: string;
    nominalYield10Y: number | null;
    tipsRealYield10Y: number | null;
    breakevenInflation10Y: number | null;
    dxyIndex: number | null;
    netMacroLift: number | null;
    cftcReportDateIso: string | null;
    cftcDealerOptionsNet: number | null;
    cftcOptionsSharePct: number | null;
  };
  conditioningControls: {
    processNoiseMultiplier: number; // scales Kalman Q (>1 in negative gamma / macro stress, <1 in positive gamma damping)
    observationNoiseMultiplier: number; // scales Kalman R
    shrinkageFactor: number; // 0..1 shrinkage applied to short-term micro drift when fighting macro
    shortTermConfidenceCap: number; // max confidence allowed on conflicting micro signals
  };
  confidence: number; // 0..1
  explanationEn: string;
}

export interface MultiDteMacroLayerSnapshot {
  layer: 3;
  layerName: 'MULTI_DTE_MACRO_TERM_STRUCTURE';
  asset: GdfSupportedAsset;
  buckets: MultiDteBucketMetrics[];
  macroStateMt: MacroPositioningStateMt;
  provenanceClassification: 'LOCAL_MODEL_AGGREGATION_PLUS_FREE_MACRO';
}

// ============================================================================
// Layer 4 — Raw Internal Microstructure State
// ============================================================================
export interface RawMicrostructureLayerSnapshot {
  layer: 4;
  layerName: 'RAW_MICROSTRUCTURE_STATE';
  asset: GdfSupportedAsset;
  timeframe: string;
  currentPrice: number;
  equilibriumPrice: number;
  atr: number;
  rawMicroDriftScore: number; // normalized -1..+1
  rawOfiImbalance: number; // -1..+1 (OHLCV-proxy derived when native L2 absent)
  rawOfiProvenance:
    | 'OHLCV_PROXY_ESTIMATE'
    | 'PAXG_L2_PROXY_SPOT_CONVERTED'
    | 'NATIVE_ORDERBOOK_OBSERVATION';
  rawAbsorptionScore: number; // 0..1
  rawLiquidityScore: number; // 0..1
  rawVolatilityRegime: string;
  rawMicroConfidence: number; // 0..1
  garchAnnualizedVolPct: number | null;
  volumeClockStatus: string;
  provenanceClassification: 'INTERNAL_GDF_SCIENTIFIC_CORE';
}

// ============================================================================
// Layer 5 — Approved External Visual Observations (Manual Gate Enforced)
// ============================================================================
export interface ApprovedExternalVisualLayerSnapshot {
  layer: 5;
  layerName: 'EXTERNAL_VISUAL_OBSERVATION_LAYER';
  dataOriginTag: 'USER_PROVIDED_EXTERNAL_DATA';
  asset: GdfSupportedAsset;
  approvedCount: number;
  pendingExcludedCount: number;
  weightedConfidence: number;
  visualOrderFlowBias: number; // -1..+1
  basisAdjustedZeroGammaLevel: number | null;
  basisAdjustedCallWallLevel: number | null;
  basisAdjustedPutWallLevel: number | null;
  basisLabel: string | null;
  crossMarketDetected: boolean;
  provenanceNote: string;
}

// ============================================================================
// Layer 6 — Asset-Specific Opening Range Breakout (ORB) State (Current Day Only)
// ============================================================================
export interface OrbHorizontalLineSpec {
  role: 'ORB_UPPER' | 'ORB_LOWER' | 'ORB_MIDPOINT';
  label: string;
  price: number;
  color: '#10b981' | '#ef4444' | '#f5d76e';
  lineStyle: 'SOLID' | 'DOTTED';
  startUnixSec: number;
  endUnixSec: number | null;
}

export interface AssetOpeningRangeBreakoutSnapshot {
  layer: 6;
  layerName: 'ASSET_SPECIFIC_OPENING_RANGE_BREAKOUT';
  asset: GdfSupportedAsset;
  currentDayOnly: true;
  tradingDateIso: string; // YYYY-MM-DD in session timezone
  sessionTimezone: 'America/New_York' | 'UTC';
  anchorMode: string;
  anchorLabel: string;
  anchorTimeDisplay: string; // e.g., '08:20 ET', '09:30 ET', '00:00 UTC'
  isConventionalSession: boolean;
  conventionalDisclosure: string | null;
  windowMinutes: 15 | 30;
  status: OrbLifecycleStatus;
  windowStartUnixSec: number;
  windowEndUnixSec: number;
  barsInOpeningRange: number;
  orbHigh: number | null;
  orbLow: number | null;
  orbMidpoint: number | null;
  orbWidth: number | null;
  visualLines: {
    upper: OrbHorizontalLineSpec | null; // Solid green (#10b981)
    lower: OrbHorizontalLineSpec | null; // Solid red (#ef4444)
    midpoint: OrbHorizontalLineSpec | null; // Dotted yellow (#f5d76e)
  };
  mathFeatures: {
    priceRelativeToOrb: 'ABOVE_ORB_HIGH' | 'INSIDE_ORB' | 'BELOW_ORB_LOW' | 'UNAVAILABLE';
    breakoutState: OrbBreakoutState;
    distanceFromMidpointPrice: number | null;
    distanceFromMidpointAtr: number | null;
    orbWidthAtr: number | null;
    breakoutConfirmationScore: number; // 0..1
    orbMicroDriftBias: number; // -1..+1
    orbLiquidityInteractionNote: string;
  };
  provenanceClassification: 'DETERMINISTIC_INTRADAY_SESSION_CALCULATION';
}

// ============================================================================
// Layer 7 — Horizon-Adjusted Hierarchical Output (X_t = g(micro + visual + ORB | M_t))
// ============================================================================
export interface HierarchicalConditioningTraceRow {
  metricKey: string;
  metricLabel: string;
  rawMicroValue: number;
  macroConditioningDelta: number;
  adjustedValue: number;
  units: string;
  conditioningMechanism: string;
}

export interface HierarchicalDivergenceDiagnostics {
  alignmentScore: number; // -1 (direct opposition) .. +1 (full alignment)
  divergenceState: HierarchicalDivergenceState;
  microCompositeDirection: number; // -1..+1
  macroDirectionMt: number; // -1..+1
  visualConflictDetected: boolean;
  orbMacroConflictDetected: boolean;
  explanationEn: string;
}

export interface HierarchicalConditionedOutput {
  equationSpec: 'M_t = f(multiDteGreeks, macroFactors); X_t = g(micro + approvedVisual + ORB | M_t)';
  timeframeDominanceMode: TimeframeDominanceMode;
  macroWeightInComposite: number; // higher on 4h/1d/1w, lower on 1m/5m/15m/1h
  microWeightInComposite: number;
  rawCompositeMicroScore: number; // -1..+1 before macro conditioning
  conditionedCompositeScore: number; // -1..+1 after macro conditioning
  adjustedProcessNoiseQMultiplier: number;
  adjustedObservationNoiseRMultiplier: number;
  appliedShrinkageFactor: number;
  adjustedMicroConfidence: number; // 0..1
  adjustedVisual0DteWeight: number; // modulated down when fighting M_t
  adjustedOrbBreakoutConviction: number; // modulated by M_t gamma regime + macro alignment
  traceabilityLedger: HierarchicalConditioningTraceRow[];
  divergenceDiagnostics: HierarchicalDivergenceDiagnostics;
}

export interface HierarchicalMultiScaleSnapshot {
  schemaVersion: 'GDF-HIERARCHICAL-3.0';
  computedAtIso: string;
  asset: GdfSupportedAsset;
  timeframe: string;
  timeframeDominanceMode: TimeframeDominanceMode;
  frontendRecalculationForbidden: true;
  layer1Market: RawFreeMarketLayerSnapshot;
  layer2LocalGreeks: LocalGreekComputationMetadata;
  layer3MacroMultiDte: MultiDteMacroLayerSnapshot;
  layer4RawMicro: RawMicrostructureLayerSnapshot;
  layer5ApprovedVisual: ApprovedExternalVisualLayerSnapshot;
  layer6Orb: AssetOpeningRangeBreakoutSnapshot;
  layer7HierarchicalOutput: HierarchicalConditionedOutput;
  gammaChartOverlay?: ChartGammaStructureOverlay;
  bookmapMicrostructure?: BookmapMicrostructurePayload;
  unifiedSynthesis?: UnifiedDecisionSynthesis;
  failureDiagnostics: HierarchicalFailureDiagnostic[];
}

export interface MultiAssetComparisonEntry {
  asset: GdfSupportedAsset;
  instrumentIdentity: string;
  currentPrice: number | null;
  delayClass: string;
  crossInstrumentBasisPct: number | null;
  macroRegimeLabel: string;
  gammaStabilizationRegime: MacroGammaStabilizationRegime;
  macroBiasScore: number;
  rawMicroScore: number;
  conditionedScore: number;
  divergenceState: HierarchicalDivergenceState;
  orbStatus: OrbLifecycleStatus;
  orbBreakoutState: OrbBreakoutState;
  approvedVisualCount: number;
}

export interface MultiAssetComparisonSnapshot {
  schemaVersion: 'GDF-MULTI-ASSET-COMPARISON-3.0';
  computedAtIso: string;
  timeframe: string;
  assets: MultiAssetComparisonEntry[];
  crossAssetSummaryEn: string;
}

export interface Us100WaterfallResult {
  systemState: 'OPERATIONAL_LIVE' | 'DEGRADED_FALLBACK' | 'HALTED_DEGRADED';
  activeTier: 'TIER_1_YAHOO_NDX' | 'TIER_2_YAHOO_NQF' | 'TIER_3_YAHOO_QQQ' | 'NONE_HALTED';
  activeProvider: string;
  activeSymbol: string;
  activeEndpoint: string;
  instrumentIdentity: 'US100_CASH_INDEX' | 'CME_NQ_FUTURES' | 'QQQ_ETF_PROXY';
  delayClass: 'DELAYED_15M' | 'UNAVAILABLE';
  delayDisclosure: string;
  candles: Candle[];
  secondaryBenchmark: {
    provider: string;
    symbol: string;
    instrumentIdentity: string;
    latestClose: number;
    spreadVsPrimary: number;
    spreadPct: number;
    candles: Candle[];
  } | null;
  snapshotId: string;
  snapshotTimestampIso: string;
  freshnessAgeSec: number;
  haltReasonEn?: string;
}

// ============================================================================
// BOOKMAP / DEEPCHARTS MICROSTRUCTURE, PAXG->SPOT CONVERSION & UNIFIED SYNTHESIS
// ============================================================================

export type MicrostructureL2Provenance =
  | 'REAL_CRYPTO_L2_PAXG_PROXY_SPOT_CONVERTED'
  | 'REAL_CRYPTO_L2_NATIVE'
  | 'OHLCV_PROXY_NO_FREE_EXCHANGE_L2'
  | 'UNAVAILABLE';

export interface SpotBasisConversionTelemetry {
  isConverted: boolean;
  rawProxySymbol: string;
  rawProxyProvider: string;
  rawProxyPrice: number | null;
  spotReferenceSymbol: string;
  spotReferenceProvider: string;
  spotReferencePrice: number | null;
  basisUsd: number; // spotReferencePrice - rawProxyPrice (0 when native spot or spot unavailable)
  basisBps: number;
  conversionMode: 'SPOT_REFERENCED_ADDITIVE' | 'NATIVE_SPOT' | 'RAW_PROXY_FALLBACK';
  formulaLabel: string;
  proxyDisclosure: string;
  updatedAtIso: string;
}

export interface BookmapHeatmapLevel {
  price: number; // Always in chart spot-referenced price scale
  rawPrice: number;
  side: 'BID' | 'ASK';
  size: number;
  notionalUsd: number;
  intensity: number; // Normalized [0, 1] for Bookmap color scale
  deltaStatus: 'NEW' | 'ADDED' | 'STABLE' | 'PULLED';
}

export interface BookmapHeatmapSlice {
  timestampSec: number;
  midSpotPrice: number;
  levels: BookmapHeatmapLevel[];
}

export interface BookmapAggressiveTradeBubble {
  id: string;
  timeSec: number;
  spotPrice: number; // Always in chart spot-referenced price scale
  rawPrice: number;
  size: number;
  notionalUsd: number;
  side: 'BUY' | 'SELL';
  relativeSizeRatio: number; // Multiple of median trade notional
  isLargeDominant: boolean; // True for top aggressive prints that dominate foreground visual
  tradeCountMerged: number;
}

export interface BookmapDomWall {
  price: number; // Chart spot-referenced price scale
  rawPrice: number;
  side: 'BID' | 'ASK';
  size: number;
  notionalUsd: number;
  intensity: number; // [0, 1]
  persistenceSlices: number;
  status: 'ACTIVE' | 'GROWING' | 'THINNING';
}

export interface BookmapOrderFlowImbalance {
  ofiScore: number; // [-1 (heavy sell), +1 (heavy buy)]
  bidAskDepthImbalance: number; // [-1, +1] from L2 resting top depth
  aggressiveDeltaRatio: number; // [-1, +1] from aggressive trade tape
  aggressiveBuyNotionalUsd: number;
  aggressiveSellNotionalUsd: number;
  largeBuyCount: number;
  largeSellCount: number;
  stateLabel:
    | 'STRONG_BUY_PRESSURE'
    | 'MODERATE_BUY_PRESSURE'
    | 'BALANCED_TWO_SIDED'
    | 'MODERATE_SELL_PRESSURE'
    | 'STRONG_SELL_PRESSURE'
    | 'OHLCV_PROXY_ESTIMATE'
    | 'UNAVAILABLE';
  provenanceNote: string;
}

export interface BookmapMicrostructurePayload {
  asset: GdfSupportedAsset;
  fetchedAtIso: string;
  provenance: MicrostructureL2Provenance;
  l2SourceProvider: string;
  l2Symbol: string;
  hasRealL2Book: boolean;
  hasRealTradeTape: boolean;
  basisConversion: SpotBasisConversionTelemetry;
  heatmapSlices: BookmapHeatmapSlice[];
  liveDomLevels: BookmapHeatmapLevel[];
  detectedWalls: BookmapDomWall[];
  tradeBubbles: BookmapAggressiveTradeBubble[];
  orderFlowImbalance: BookmapOrderFlowImbalance;
  proxyDisclosure: string;
}

export interface ChartGammaStrikeBar {
  price: number; // Mapped to chart spot-referenced price scale
  rawStrike: number;
  netGexUsd: number;
  grossGexUsd: number;
  normalizedStrength: number; // [0, 1]
  polarity: 'POSITIVE' | 'NEGATIVE';
}

export interface ChartGammaStructureOverlay {
  available: boolean;
  sourceIdentity: string;
  providerName: string;
  delayDisclosure: string;
  modeledLabel: string; // 'Modeled from public OI + IV (dealer-sign convention)'
  dealerSignConvention: string;
  dataFetchedAtIso: string;
  dataAgeSec: number;
  isStaleFallback: boolean;
  chainDiagnostics: string[];
  scaleFactorToChart: number;
  zeroGammaFlip: number | null;
  callWall: number | null;
  putWall: number | null;
  maxPain: number | null;
  keyMultiDteLevels: {
    bucketKey: MultiDteBucketKey;
    label: string;
    zeroGammaFlip: number | null;
    callWall: number | null;
    putWall: number | null;
  }[];
  strikeProfile: ChartGammaStrikeBar[];
}

export type AgreementDetectorId =
  | 'MULTI_DTE_MACRO'
  | 'L2_ORDER_FLOW'
  | 'LATENT_STATE_RESIDUAL'
  | 'ORB_STRUCTURE'
  | 'EXTERNAL_VISUAL';

export interface AgreementDetectorItem {
  detectorId: AgreementDetectorId;
  label: string;
  role: 'MACRO_REGIME' | 'MICRO_PRIMARY' | 'SUPPORTING_DETECTOR' | 'SECONDARY_VISUAL';
  directionScore: number; // [-1, +1]
  agreementState: 'AGREE' | 'DISAGREE' | 'NEUTRAL' | 'UNAVAILABLE';
  weight: number;
  provenanceTag: string;
  reasonEn: string;
}

export interface UnifiedDecisionSynthesis {
  schemaVersion: 'GDF-UNIFIED-TWO-REGIME-1.0';
  computedAtIso: string;
  asset: GdfSupportedAsset;
  timeframe: string;
  horizonLabel: string;
  spotReferencePrice: number | null;
  priceUnitLabel: string;
  projectionRange: {
    coreLow: number | null;
    coreHigh: number | null;
    outerLow: number | null;
    outerHigh: number | null;
    median: number | null;
    horizonDescriptionEn: string;
  };
  macroRegime: {
    biasLabel: 'BULLISH_TAILWIND' | 'NEUTRAL_BALANCED' | 'BEARISH_HEADWIND' | 'UNAVAILABLE';
    gammaRegime: MacroGammaStabilizationRegime;
    biasScore: number;
    dominantDteBucket: MultiDteBucketKey | null;
    summaryEn: string;
    keyDrivers: string[];
    gammaModeledLabel?: string;
    gammaDataAgeSec?: number;
    gammaDelayDisclosure?: string;
    gammaDiagnostics?: string[];
  };
  microRegime: {
    stateLabel: string;
    ofiScore: number;
    l2SourceLabel: string;
    liquiditySummaryEn: string;
    wallSummaryEn: string;
    tapeSummaryEn: string;
  };
  integrationRule: {
    status:
      | 'ALIGNED_HIGH_CONVICTION'
      | 'MIXED_CAUTION'
      | 'CONFLICT_REDUCED_CONFIDENCE'
      | 'MACRO_UNAVAILABLE';
    confidenceScorePct: number; // 0..100
    agreementScorePct: number; // 0..100
    macroConditioningSummaryEn: string;
    conflictWarningEn: string | null;
  };
  detectors: AgreementDetectorItem[];
  reasonsEn: string[];
  honestyDisclosures: string[];
}

