/**
 * @file src/contracts/glrcContracts.ts
 * @description Stage 4 & Stage 5 Authoritative Common Data Contract & GLRC (Gold & Nasdaq Liquidity Reconstruction Core) Schemas.
 *
 * Enforces the strict 6-layer data pipeline contract:
 *   1. RawObservation
 *   2. NormalisedMarketData
 *   3. DerivedMathematicalVariable
 *   4. LatentStateEstimate
 *   5. AnalyticalInterpretation
 *   6. VisualisationPayload
 *
 * Epistemic Policy:
 * - Every market quantity carries an explicit ProvenanceTag: 'OBSERVED' | 'PROXY' | 'ESTIMATED'.
 * - Every GLRC mathematical reconstruction sets is_observed: false and documents explicit assumptions,
 *   uncertainty bounds, and validation hooks.
 * - Real-time CME GC=F / NQ=F L2/L3 exchange depth is NEVER claimed from free APIs.
 */

export type ProvenanceTag = 'OBSERVED' | 'PROXY' | 'ESTIMATED';

export type GlrcAssetKey = 'GOLD' | 'NASDAQ';

export type GlrcDataMode =
  | 'FREE_CRYPTO_L2_PROXY_PLUS_DELAYED_FUTURES'
  | 'FREE_DELAYED_OHLCV_PROXY_ONLY'
  | 'HISTORICAL_L2_RECORDER_REPLAY'
  | 'HALTED_DEGRADED';

export interface TaggedUncertainty {
  stdErr: number | null;
  lower95: number | null;
  upper95: number | null;
  empiricalCoverage90: number | null;
  calibrationMethod: string;
}

export interface TaggedQuantity<T = number> {
  value: T;
  unit?: string;
  provenanceTag: ProvenanceTag;
  isObserved: boolean;
  source: string;
  timestampIso: string;
  delayClass: string;
  method?: string;
  uncertainty?: TaggedUncertainty;
  disclosure?: string;
}

export interface OrderBookLevel {
  price: number;
  size: number;
  notionalUsd: number;
}

export interface OrderBookSnapshotInput {
  timestampMs: number;
  venue: string;
  symbol: string;
  provenanceTag: 'PROXY' | 'OBSERVED';
  isCmeExchangeL2: false;
  delayClass: string;
  disclosure: string;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  sequenceId?: number | null;
}

export interface GlrcCandleBar {
  time: number; // unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface GlrcValidationHook {
  metricName: string;
  empiricalCoverage90: number | null;
  residualVsBaselineDelta: number | null;
  sampleCount: number;
  status: 'VALIDATED' | 'INSUFFICIENT_SAMPLE' | 'UNVALIDATED_PROXY' | 'DEGRADED';
  note: string;
}

export interface GlrcMechanismBase {
  mechanismId:
    | 'M01_OFI'
    | 'M02_LIQUIDITY_DENSITY'
    | 'M03_LARGE_ORDER'
    | 'M04_ABSORPTION'
    | 'M05_ICEBERG_LOWER_BOUND'
    | 'M06_LIQUIDITY_WITHDRAWAL'
    | 'M07_LATENT_INVENTORY'
    | 'M08_INVERSE_IMPACT_LAMBDA'
    | 'M09_DYNAMIC_MICROPRICE'
    | 'M10_LIQUIDITY_REGIME';
  nameEn: string;
  nameFa: string;
  provenanceTag: 'PROXY' | 'ESTIMATED';
  is_observed: false;
  inputMode: 'L2_CRYPTO_PROXY' | 'OHLCV_PROXY' | 'HALTED_DEGRADED';
  assumptions: string[];
  uncertainty: TaggedUncertainty;
  validationHook: GlrcValidationHook;
  timestampIso: string;
}

export interface GlrcOfiOutput extends GlrcMechanismBase {
  mechanismId: 'M01_OFI';
  ofiRaw: number;
  ofiNormalized: number; // [-1, +1]
  multiLevelWeights: number[];
  bidContribution: number;
  askContribution: number;
  zScore: number;
}

export interface LiquidityDensityBin {
  priceCenter: number;
  bidDensity: number;
  askDensity: number;
  netDensity: number;
  provenanceTag: 'PROXY' | 'ESTIMATED';
  isObservedExchangeL2: false;
}

export interface GlrcLiquidityDensityOutput extends GlrcMechanismBase {
  mechanismId: 'M02_LIQUIDITY_DENSITY';
  midPrice: number;
  binWidthUsd: number;
  totalBidDepthNotionalUsd: number;
  totalAskDepthNotionalUsd: number;
  depthImbalanceRatio: number; // [-1, +1]
  peakBidClusterPrice: number | null;
  peakAskClusterPrice: number | null;
  thinAirPocketScore: number; // [0, 1]
  bins: LiquidityDensityBin[];
}

export interface LargeOrderFootprint {
  side: 'BID' | 'ASK' | 'UNKNOWN';
  price: number;
  size: number;
  notionalUsd: number;
  sizeZScore: number;
  timestampIso: string;
  provenanceTag: 'PROXY' | 'ESTIMATED';
}

export interface GlrcLargeOrderOutput extends GlrcMechanismBase {
  mechanismId: 'M03_LARGE_ORDER';
  detectedCount: number;
  maxSizeZScore: number;
  dominantSide: 'BID' | 'ASK' | 'BALANCED' | 'NONE';
  footprints: LargeOrderFootprint[];
}

export interface GlrcAbsorptionOutput extends GlrcMechanismBase {
  mechanismId: 'M04_ABSORPTION';
  absorptionIndex: number; // normalized [0, 1]
  volumePerDollarDisplacement: number;
  restingReplenishmentRatio: number;
  dominantAbsorbingSide: 'BID_ABSORBING_SELLS' | 'ASK_ABSORBING_BUYS' | 'NEUTRAL';
  candidateZonePrice: number | null;
}

export interface GlrcIcebergLowerBoundOutput extends GlrcMechanismBase {
  mechanismId: 'M05_ICEBERG_LOWER_BOUND';
  lowerBoundHiddenVolume: number;
  lowerBoundHiddenNotionalUsd: number;
  refillRatio: number;
  detectedSide: 'BID' | 'ASK' | 'NONE';
  isStrictLowerBoundOnly: true;
  limitationNotice: string;
}

export interface GlrcLiquidityWithdrawalOutput extends GlrcMechanismBase {
  mechanismId: 'M06_LIQUIDITY_WITHDRAWAL';
  withdrawalRate: number; // [0, 1] fraction of top-of-book depth pulled pre-trade
  bidPullNotionalUsd: number;
  askPullNotionalUsd: number;
  fragilityAlert: boolean;
  dominantPulledSide: 'BID' | 'ASK' | 'BOTH' | 'NONE';
}

export interface GlrcLatentInventoryOutput extends GlrcMechanismBase {
  mechanismId: 'M07_LATENT_INVENTORY';
  latentInventoryState: number; // normalized latent MM inventory [-3, +3] sigma
  kalmanGain: number;
  inventorySkewPressureUsd: number;
  meanReversionHalfLifeBars: number;
  isConfirmedDealerPosition: false;
  limitationNotice: string;
}

export interface GlrcInverseImpactOutput extends GlrcMechanismBase {
  mechanismId: 'M08_INVERSE_IMPACT_LAMBDA';
  kylesLambdaUsdPerUnitFlow: number;
  inverseLiquidityElasticity: number;
  regressionR2: number;
  lambdaStdErr: number;
  estimatedSlippagePer1MUsdBps: number;
}

export interface GlrcDynamicMicropriceOutput extends GlrcMechanismBase {
  mechanismId: 'M09_DYNAMIC_MICROPRICE';
  midPrice: number;
  dynamicMicroprice: number;
  micropriceSkewUsd: number;
  micropriceSkewBps: number;
  spreadUsd: number;
  spreadBps: number;
  bookImbalanceTopN: number;
}

export type GlrcLiquidityRegimeId =
  | 'LAMINAR_DEEP'
  | 'THIN_FRAGILE'
  | 'ABSORPTION_PIN'
  | 'SWEEPING_CASCADE'
  | 'HALTED_FROZEN';

export interface GlrcLiquidityRegimeOutput extends GlrcMechanismBase {
  mechanismId: 'M10_LIQUIDITY_REGIME';
  regimeId: GlrcLiquidityRegimeId;
  regimeLabelEn: string;
  regimeLabelFa: string;
  regimePosteriorProbabilities: Record<GlrcLiquidityRegimeId, number>;
  fragilityScore: number; // [0, 1]
  cascadeRiskScore: number; // [0, 1]
}

export interface GlrcWalkForwardComparison {
  status: 'EVALUATED' | 'INSUFFICIENT_SAMPLE' | 'HALTED_DEGRADED';
  sampleBars: number;
  glrcResidualRmseUsd: number | null;
  naiveRandomWalkRmseUsd: number | null;
  emaBaselineRmseUsd: number | null;
  rmseImprovementVsNaivePct: number | null;
  empiricalCoverage90Pct: number | null;
  calibratedNoteEn: string;
  calibratedNoteFa: string;
}

export interface GlrcFullSnapshot {
  schemaVersion: string;
  asset: GlrcAssetKey;
  symbol: string;
  interval: string;
  evaluatedAtIso: string;
  status: 'OPERATIONAL' | 'DEGRADED_OHLCV_PROXY' | 'HALTED_DEGRADED';
  dataMode: GlrcDataMode;
  cmeL2Disclaimer: string;
  dataQuality: {
    barsCount: number;
    l2SnapshotsCount: number;
    staleDataDetected: boolean;
    missingMessagesCount: number;
    lastBarAgeSeconds: number | null;
    haltReason: string | null;
  };
  mechanisms: {
    ofi: GlrcOfiOutput;
    liquidityDensity: GlrcLiquidityDensityOutput;
    largeOrders: GlrcLargeOrderOutput;
    absorption: GlrcAbsorptionOutput;
    icebergLowerBound: GlrcIcebergLowerBoundOutput;
    liquidityWithdrawal: GlrcLiquidityWithdrawalOutput;
    latentInventory: GlrcLatentInventoryOutput;
    inverseImpact: GlrcInverseImpactOutput;
    dynamicMicroprice: GlrcDynamicMicropriceOutput;
    liquidityRegime: GlrcLiquidityRegimeOutput;
  };
  walkForwardBenchmark: GlrcWalkForwardComparison;
  scientificCoreCoupling: {
    enabled: boolean;
    latentToxicityAdjustment: number;
    latentResilienceAdjustment: number;
    micropriceAnchorBiasUsd: number;
    provenanceTag: 'ESTIMATED';
    isObserved: false;
  };
}

// ============================================================================
// STAGE 5: 6-LAYER COMMON DATA CONTRACT
// RawObservation -> NormalisedMarketData -> DerivedMathematicalVariable
// -> LatentStateEstimate -> AnalyticalInterpretation -> VisualisationPayload
// ============================================================================

export interface RawObservation {
  layer: '1_RAW_OBSERVATION';
  observationId: string;
  asset: GlrcAssetKey;
  providerId: string;
  providerName: string;
  endpoint: string;
  symbol: string;
  delayClass: string;
  provenanceTag: 'OBSERVED' | 'PROXY';
  isObserved: boolean;
  retrievedAtIso: string;
  rawBarCount: number;
  rawL2LevelsCount: number;
  licenseAndRateLimit: string;
  disclosure: string;
}

export interface NormalisedMarketData {
  layer: '2_NORMALISED_MARKET_DATA';
  asset: GlrcAssetKey;
  symbol: string;
  interval: string;
  latestPrice: TaggedQuantity<number>;
  latestBid: TaggedQuantity<number | null>;
  latestAsk: TaggedQuantity<number | null>;
  latestSpreadBps: TaggedQuantity<number | null>;
  realizedAtrUsd: TaggedQuantity<number>;
  bars: GlrcCandleBar[];
  l2ProxyBooks: OrderBookSnapshotInput[];
  dataIntegrityStatus: 'VERIFIED_FREE_FEED' | 'DELAYED_FREE_FEED' | 'HALTED_DEGRADED';
}

export interface DerivedMathematicalVariable {
  layer: '3_DERIVED_MATHEMATICAL_VARIABLE';
  ofiNormalized: TaggedQuantity<number>;
  kylesLambda: TaggedQuantity<number>;
  dynamicMicroprice: TaggedQuantity<number>;
  absorptionIndex: TaggedQuantity<number>;
  icebergLowerBoundVolume: TaggedQuantity<number>;
  withdrawalRate: TaggedQuantity<number>;
  depthImbalanceRatio: TaggedQuantity<number>;
  largeOrderMaxZScore: TaggedQuantity<number>;
}

export interface LatentStateEstimate {
  layer: '4_LATENT_STATE_ESTIMATE';
  latentInventoryPressure: TaggedQuantity<number>;
  liquidityRegime: TaggedQuantity<GlrcLiquidityRegimeId>;
  scientificLatentPriceUsd: TaggedQuantity<number | null>;
  scientificLocalDriftUsdPerTau: TaggedQuantity<number | null>;
  scientificLocalVolPct: TaggedQuantity<number | null>;
  scientificPressureToxicity: TaggedQuantity<number | null>;
  scientificLiquidityResilience: TaggedQuantity<number | null>;
}

export interface AnalyticalInterpretation {
  layer: '5_ANALYTICAL_INTERPRETATION';
  headlineEn: string;
  headlineFa: string;
  regimeSummaryEn: string;
  regimeSummaryFa: string;
  calibratedUncertaintySummaryEn: string;
  calibratedUncertaintySummaryFa: string;
  explicitLimitationsEn: string[];
  explicitLimitationsFa: string[];
  walkForwardBenchmark: GlrcWalkForwardComparison;
}

export interface HistoricalPlaybackFrame {
  barIndex: number;
  timeSec: number;
  timestampIso: string;
  observedCloseUsd: number;
  observedVolume: number;
  estimatedMicropriceUsd: number;
  estimatedOfiNormalized: number;
  estimatedAbsorptionIndex: number;
  estimatedLatentInventory: number;
  estimatedRegimeId: GlrcLiquidityRegimeId;
  calibratedLower95Usd: number;
  calibratedUpper95Usd: number;
  provenanceTag: 'OBSERVED' | 'PROXY' | 'ESTIMATED';
}

export interface WorkstationZoneDescriptor {
  zoneId:
    | 'MAIN_MARKET_THEATRE'
    | 'LIQUIDITY_INTELLIGENCE'
    | 'OPTIONS_GAMMA'
    | 'MARKET_DYNAMICS'
    | 'SCIENTIFIC_INTELLIGENCE'
    | 'EVENT_NEWS';
  titleEn: string;
  titleFa: string;
  defaultOrder: number;
  primaryProvenanceTag: ProvenanceTag;
  status: 'ACTIVE' | 'DEGRADED' | 'UNAVAILABLE';
}

export interface VisualisationPayload {
  layer: '6_VISUALISATION_PAYLOAD';
  contractVersion: string;
  generatedAtIso: string;
  asset: GlrcAssetKey;
  interval: string;
  featureFlags: {
    ENABLE_GLRC_CORE: boolean;
    ENABLE_WORKSTATION_V2_UI: boolean;
    FREE_ONLY_MODE: true;
  };
  rawObservations: RawObservation[];
  normalisedMarketData: NormalisedMarketData;
  derivedVariables: DerivedMathematicalVariable;
  latentState: LatentStateEstimate;
  interpretation: AnalyticalInterpretation;
  glrcSnapshot: GlrcFullSnapshot;
  workstationZones: WorkstationZoneDescriptor[];
  historicalPlaybackFrames: HistoricalPlaybackFrame[];
  provenanceBreakdown: {
    observedCount: number;
    proxyCount: number;
    estimatedCount: number;
    frontendRecalculationForbidden: true;
  };
}
