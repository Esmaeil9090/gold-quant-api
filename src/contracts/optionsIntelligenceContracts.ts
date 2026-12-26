/**
 * @file src/contracts/optionsIntelligenceContracts.ts
 * @description Type contracts for GDF Options Market Mathematical Intelligence.
 * Strictly separates observed market data, analytical Greeks, scenario-assumed
 * dealer exposure, theoretical hedging demand, and predictive research outputs.
 */

import type { DualGammaAuditStatus } from './quantContracts.js';

export type OptionsSupportedInstrumentKey = 'GLD' | 'QQQ' | 'NDX' | 'GC' | 'NQ';

export type OptionsAssetClass = 'GOLD_ETF_PROXY' | 'NASDAQ_ETF_PROXY' | 'NASDAQ_INDEX' | 'GOLD_FUTURES' | 'NASDAQ_FUTURES';

export type OptionsExerciseStyle = 'EUROPEAN' | 'AMERICAN';

export type OptionsUnderlyingKind = 'SPOT_ETF' | 'SPOT_INDEX' | 'FUTURES';

export type OptionsCapabilityMaturity =
  | 'IMPLEMENTED'
  | 'OPERATIONAL_WITH_VERIFIED_DATA'
  | 'RESEARCH_ONLY'
  | 'AWAITING_HISTORICAL_VALIDATION'
  | 'VALIDATED_FOR_PRODUCTION_CONSIDERATION';

export interface OptionsInstrumentSpec {
  key: OptionsSupportedInstrumentKey;
  instrumentIdentity:
    | 'GLD_ETF_OPTIONS_PROXY'
    | 'QQQ_ETF_OPTIONS_PROXY'
    | 'NDX_INDEX_OPTIONS'
    | 'COMEX_GC_FUTURES_OPTIONS'
    | 'CME_NQ_FUTURES_OPTIONS';
  displayName: string;
  yahooOptionsSymbol: string | null;
  yahooUnderlyingSymbol: string;
  cftcContractCode: string | null;
  cftcDatasetType: 'DISAGGREGATED' | 'TFF' | null;
  assetClass: OptionsAssetClass;
  underlyingKind: OptionsUnderlyingKind;
  exerciseStyle: OptionsExerciseStyle;
  pricingModel: 'BLACK_SCHOLES' | 'BLACK_76';
  contractMultiplier: number;
  dividendYieldDefault: number;
  segregationNoteEn: string;
}

export interface ExtendedOptionContractGreeks {
  modelUsed: 'BLACK_SCHOLES' | 'BLACK_76';
  exerciseStyle: OptionsExerciseStyle;
  underlyingKind: OptionsUnderlyingKind;
  theoreticalPrice: number;
  americanEarlyExercisePremiumEstimate: number;
  earlyExerciseBoundaryNote: string | null;
  // First-order Greeks
  delta: number;
  vegaPer1VolPt: number;
  thetaPerDay: number;
  rhoPer1RatePt: number;
  // Second-order Greeks
  gamma: number;
  vannaPer1VolPt: number; // d(Delta)/d(sigma) scaled per +1 vol pt (+0.01)
  volgaPer1VolPtSq: number; // d^2(V)/d(sigma)^2 scaled per (1 vol pt)^2
  charmPerDay: number; // -d(Delta)/dt per calendar day (change in delta as 1 day passes)
  // Third-order Greeks
  colorPerDay: number; // -d(Gamma)/dt per calendar day (change in gamma as 1 day passes)
  speed: number; // d(Gamma)/dS = d^3(V)/dS^3
  // Dollar-scaled unsigned exposures (positioning-agnostic magnitude)
  unsignedDeltaNotionalUsd: number;
  unsignedGexPer1PctMoveUsd: number;
  unsignedGexPer1DollarMoveUsd: number;
  unsignedVannaNotionalPer1VolPtUsd: number; // |Vanna_1vp * OI * Mult * S|
  unsignedCharmNotionalPerDayUsd: number; // |Charm_1d * OI * Mult * S|
  unsignedColorGexPerDayUsd: number; // |Color_1d * OI * Mult * S^2 * 0.01|
  unsignedSpeedNotionalPer1PctSqUsd: number; // |0.5 * Speed * OI * Mult * S * (0.01*S)^2|
}

export type ExpirationBucketKey =
  | 'ZERO_DTE'
  | 'DAILY_1_2D'
  | 'WEEKLY_3_10D'
  | 'MONTHLY_11_45D'
  | 'QUARTERLY_46D_PLUS';

export interface OptionsExpirationBucketMetrics {
  bucket: ExpirationBucketKey;
  label: string;
  contractCount: number;
  totalOpenInterest: number;
  totalVolume: number;
  callOpenInterest: number;
  putOpenInterest: number;
  grossGexPer1PctUsd: number;
  netConventionGexPer1PctUsd: number;
  netVannaPer1VolPtUsd: number;
  netCharmPerDayUsd: number;
  shareOfTotalGrossGexPct: number;
  medianDteDays: number | null;
}

export interface OptionsStrikeDynamicProfile {
  strike: number;
  distanceFromSpotPct: number;
  callOpenInterest: number;
  putOpenInterest: number;
  callVolume: number;
  putVolume: number;
  grossGexPer1PctUsd: number;
  netConventionGexPer1PctUsd: number;
  netInvertedGexPer1PctUsd: number;
  netVannaPer1VolPtUsd: number;
  netCharmPerDayUsd: number;
  avgBidAskSpreadPct: number | null;
  callIvPct: number | null;
  putIvPct: number | null;
  dominantPolarity: 'CALL_WALL_CONCENTRATION' | 'PUT_WALL_CONCENTRATION' | 'BALANCED_STRIKE';
}

export interface ImpliedVolatilitySurfaceDynamics {
  status: 'AVAILABLE' | 'PARTIAL' | 'UNAVAILABLE';
  atmIvPct: number | null;
  frontExpiryAtmIvPct: number | null;
  backExpiryAtmIvPct: number | null;
  termStructureSlopePct: number | null; // back - front (+ contango, - backwardation)
  termStructureRegime: 'CONTANGO' | 'BACKWARDATION' | 'FLAT' | 'UNAVAILABLE';
  put25DeltaIvPct: number | null;
  call25DeltaIvPct: number | null;
  skew25DeltaPct: number | null; // Put25D IV - Call25D IV
  smileCurvatureButterflyPct: number | null; // 0.5*(Put25D + Call25D) - ATM IV
  putCallMedianIvSpreadPct: number | null;
  realizedVol20dAnnualizedPct: number | null;
  ivMinusRealizedVolPct: number | null;
  ivToRealizedVolRatio: number | null;
  ivSurfaceDeformationVelocityPct: number | null; // vs prior persisted snapshot
  skewDeformationDeltaPct: number | null;
  eventVolatilityContextEn: string;
}

export interface OptionsLiquidityMechanics {
  status: 'AVAILABLE' | 'PARTIAL' | 'UNAVAILABLE';
  totalValidOpenInterest: number;
  totalValidVolume: number;
  volumeToOiTurnoverRatio: number | null;
  strikeConcentrationHhi: number | null; // 0..1 Herfindahl-Hirschman on gross GEX
  nearExpiryGrossGexSharePct: number | null; // <= 10 DTE share
  medianBidAskSpreadPct: number | null;
  optionsMarketLiquidityScore: number | null; // 0..1
  underlyingEstimatedDailyDollarVolumeUsd: number | null;
  underlyingEstimatedBarDollarVolumeUsd: number | null;
  hedgingDemandToDailyLiquidityPct: number | null;
  hedgingDemandToBarLiquidityPct: number | null;
  marketDepthSensitivityRegime: 'DEEP_MARKET_LOW_IMPACT' | 'MODERATE_IMPACT' | 'THIN_MARKET_HIGH_IMPACT' | 'UNAVAILABLE';
  liquidityAssessmentEn: string;
}

export interface OptionsCalculationAuditEntry {
  metricId: string;
  metricName: string;
  formula: string;
  inputsSummary: string;
  units: string;
  underlyingPrice: number | null;
  multiplier: number;
  positioningAssumption: string;
  provenanceClassification:
    | 'ACTUAL_OBSERVED'
    | 'HISTORICAL_OBSERVATION'
    | 'CALCULATED_LOCAL'
    | 'STATISTICAL_ESTIMATE'
    | 'HYPOTHESIS_OR_INFERRED'
    | 'UNAVAILABLE';
  confidenceAndLimitations: string;
}

export interface OptionsFieldAvailabilityRow {
  fieldName: string;
  category: 'CONTRACT_SPEC' | 'MARKET_QUOTE' | 'VOLATILITY' | 'FIRST_ORDER_GREEK' | 'SECOND_ORDER_GREEK' | 'POSITIONING';
  status: 'OBSERVED_RAW' | 'CALCULATED_LOCALLY' | 'PARTIAL' | 'UNAVAILABLE';
  coveragePct: number;
  source: string;
  note: string;
}

export interface OptionsDataHealthReport {
  instrumentKey: OptionsSupportedInstrumentKey;
  evaluatedAtIso: string;
  overallObservedOrCalculatedCoveragePct: number;
  observedRawFieldsCount: number;
  locallyCalculatedFieldsCount: number;
  unavailableFieldsCount: number;
  totalTrackedFieldsCount: number;
  providerVsLocalSeparationNote: string;
  dealerPositioningExplicitWarning: string;
  fields: OptionsFieldAvailabilityRow[];
}

export interface CboePublicMarketContext {
  fetchedAtIso: string;
  vixLastClose: number | null;
  vixLastDateIso: string | null;
  totalPutCallRatio: number | null;
  equityPutCallRatio: number | null;
  indexPutCallRatio: number | null;
  providerName: string;
  delayDisclosure: string;
}

export interface DynamicGammaExposureStructure {
  status: 'AVAILABLE' | 'POSITIONING_ONLY_NO_STRIKE_CHAIN' | 'UNAVAILABLE';
  netConventionGexPer1PctUsd: number | null;
  netInvertedGexPer1PctUsd: number | null;
  grossGexPer1PctUsd: number | null;
  positiveGammaConcentrationUsd: number | null;
  negativeGammaConcentrationUsd: number | null;
  gammaFlipPrice: number | null;
  zeroGammaPrice: number | null;
  maxPainStrike: number | null;
  maxPainTotalPayoutAtMinimumUsd: number | null;
  callWallStrike: number | null;
  putWallStrike: number | null;
  netDeltaExposureUsd: number | null;
  netDexSharesEquivalent: number | null;
  netVannaPer1VolPtUsd: number | null;
  netCharmPerDayUsd: number | null;
  netColorPerDayGexUsd: number | null;
  netSpeedPer1PctSqUsd: number | null;
  gammaSensitivityToSpotPct: number | null; // % change in net GEX for +1% spot
  gammaSensitivityToIvPct: number | null; // % change in net GEX for +5 vol pts
  gammaSensitivityToTime1dPct: number | null; // % change in net GEX after 1 day decay
  gammaMigrationFromPriorSnapshot: {
    priorSnapshotTimestampIso: string | null;
    netGexChangeUsd: number | null;
    grossGexChangePct: number | null;
    gammaFlipShiftPrice: number | null;
    callWallShiftPrice: number | null;
    putWallShiftPrice: number | null;
    migrationSummaryEn: string;
  };
  strikeProfile: OptionsStrikeDynamicProfile[];
  expirationBuckets: OptionsExpirationBucketMetrics[];
  calculationAuditMetadata: OptionsCalculationAuditEntry[];
}

export interface CftcOptionsOnlyPositioningRecord {
  reportDateIso: string;
  effectivePublicationDateIso: string; // Friday 15:30 ET after Tuesday cutoff (prevents lookahead!)
  contractCode: string;
  marketName: string;
  combinedOpenInterest: number;
  futuresOnlyOpenInterest: number;
  optionsOnlyDeltaAdjustedOi: number;
  optionsShareOfTotalOiPct: number;
  dealerCombinedNet: number;
  dealerFuturesOnlyNet: number;
  dealerOptionsOnlyNet: number;
  speculatorCombinedNet: number;
  speculatorFuturesOnlyNet: number;
  speculatorOptionsOnlyNet: number;
  dealerOptionsNetPctOfOptionsOi: number;
}

export interface FreeOptionsDataSourceStatus {
  sourceId:
    | 'YAHOO_FINANCE_OPTIONS_CHAIN'
    | 'CFTC_PUBLIC_SOCRATA_COT'
    | 'CBOE_PUBLIC_OPTIONS_STATS'
    | 'YAHOO_FINANCE_HISTORICAL_OHLCV'
    | 'CME_GROUP_PUBLIC_DELAYED'
    | 'OCC_PUBLIC_VOLUME_OI'
    | 'DERIBIT_PUBLIC_BTC_OPTIONS'
    | 'NASDAQ_PUBLIC_OPTIONS';
  providerName: string;
  status: 'OPERATIONAL_VERIFIED' | 'PARTIAL' | 'UNAVAILABLE_LICENSED_OR_BLOCKED';
  delayDisclosure: string;
  lastCheckedAtIso: string;
  httpStatus: number | null;
  recordsIngested: number;
  detailEn: string;
}

export interface OptionsMarketStateVector {
  timestampIso: string;
  instrumentKey: OptionsSupportedInstrumentKey;
  spotPrice: number | null;
  aggregateGammaRegimeScore: number; // [-1, +1] posterior-weighted
  strikeGammaConcentrationHhi: number; // [0, 1]
  estimatedDealerPositioningBias: number; // [-1, +1] Bayesian posterior belief on dealer long(+)/short(-) gamma
  positioningUncertaintyStd: number; // [0, 1] epistemic uncertainty across scenarios
  deltaExposureNormalized: number;
  vannaExposureNormalized: number;
  charmExposureNormalized: number;
  ivLevelPct: number | null;
  ivSkew25dPct: number | null;
  ivTermSlopePct: number | null;
  shortExpiryGammaSharePct: number;
  optionsLiquidityScore: number;
  potentialHedgeDemandUsd: number;
  underlyingLiquidityRatioPct: number | null;
  dataReliabilityScore: number; // [0, 1]
}

export interface OptionsStateSpaceEstimate {
  methodologyEn: string;
  stateVector: OptionsMarketStateVector;
  regimePosteriors: {
    positiveGammaStabilizingProb: number;
    negativeGammaAmplifyingProb: number;
    gammaFlipTransitionProb: number;
    expirationPinningProb: number;
  };
  dominantRegime:
    | 'POSITIVE_GAMMA_STABILIZING'
    | 'NEGATIVE_GAMMA_AMPLIFYING'
    | 'GAMMA_FLIP_TRANSITION'
    | 'EXPIRATION_PINNING'
    | 'INDETERMINATE_DATA_OR_SIGN';
  kalmanInnovationZScore: number | null;
  bayesianPositioningEvidenceSource: string;
  stateStabilityNoteEn: string;
}

export interface HedgingScenarioPressureRow {
  scenarioId: string;
  scenarioLabel: string;
  positioningWeight: number;
  onSpotUp1PctHedgeUsd: number; // + = dealer buying, - = dealer selling
  onSpotDown1PctHedgeUsd: number;
  onIvUp3VolPtsHedgeUsd: number;
  onTimeDecay1DayHedgeUsd: number;
  netExpectedNearTermHedgeUsd: number;
}

export interface FutureHedgingPressureEstimate {
  status: 'ESTIMATED_SCENARIO_DEPENDENT' | 'UNAVAILABLE';
  potentialBuyingDemandUsd: number;
  potentialSellingDemandUsd: number;
  expectedNetHedgeAdjustmentUsd: number;
  expectedDirectionLabel: 'NET_BUYING_BIAS' | 'NET_SELLING_BIAS' | 'TWO_SIDED_STABILIZING' | 'TWO_SIDED_AMPLIFYING' | 'INDETERMINATE';
  componentDecompositionUsd: {
    gammaChannelUsd: number;
    speedChannelUsd: number;
    vannaChannelUsd: number;
    charmChannelUsd: number;
  };
  relevantPriceRegions: {
    stabilizationZones: number[];
    accelerationZones: number[];
    gammaFlipZone: number | null;
    highCharmPinStrikes: number[];
  };
  sensitivities: {
    priceMovePlus1PctUsd: number;
    priceMoveMinus1PctUsd: number;
    ivShiftPlus3VolPtsUsd: number;
    timeDecay1DayUsd: number;
  };
  liquidityScaledImpactScore: number; // [0, 1]
  positioningAssumptionConfidence: number; // [0, 1]
  scenarioDisagreementStdUsd: number;
  uncertaintyRangeUsd: [number, number];
  scenarioBreakdown: HedgingScenarioPressureRow[];
  epistemicBoundary: {
    theoreticalHedgeRequirementNote: string;
    estimatedDealerDemandNote: string;
    observedUnderlyingTransactionNote: string;
    actualOrderFlowEvidenceNote: string;
  };
}

export interface OptionsGdfCrossEngineInteractions {
  orderFlowInteraction: {
    orderFlowImbalanceScore: number | null;
    aggressiveFlowAlignment: 'CONFIRMING' | 'CONTRADICTING' | 'NEUTRAL_OR_UNOBSERVED';
    absorptionDetected: boolean;
    summaryEn: string;
  };
  liquidityInteraction: {
    underlyingThinnessFactor: number | null;
    hedgingImpactMultiplier: number;
    summaryEn: string;
  };
  latentCurrentInteraction: {
    mathematicalGammaSpectralRadius: number | null;
    latentResidualExplainedShareEstimate: number | null;
    strictSeparationDisclaimerEn: string;
  };
  eventAndNewsInteraction: {
    upcomingHighImpactEventsCount: number;
    nearestEventLabel: string | null;
    ivEventPremiumNoteEn: string;
  };
  scientificCoreExport: {
    exposedFeatureCount: number;
    features: Record<string, number | null>;
    causalCautionNoteEn: string;
  };
}

export type PredictiveHorizonKey = 'INTRADAY_1H' | 'INTRADAY_4H' | 'SWING_1D' | 'POSITIONING_5D';

export interface OptionsHorizonPrediction {
  horizon: PredictiveHorizonKey;
  expectedMechanism: string;
  estimatedMagnitudeScore: number; // [0, 1]
  expectedDirection:
    | 'UPWARD_PRESSURE'
    | 'DOWNWARD_PRESSURE'
    | 'STABILIZING_MEAN_REVERSION'
    | 'VOLATILITY_AMPLIFICATION'
    | 'NO_RELIABLE_DIRECTIONAL_SIGNAL';
  volatilityEffect: 'DAMPING' | 'AMPLIFYING' | 'NEUTRAL' | 'UNCERTAIN';
  potentialBuyingPressureScore: number; // [0, 1]
  potentialSellingPressureScore: number; // [0, 1]
  stabilizationRegions: number[];
  accelerationRegions: number[];
  expirationEffectNote: string;
  liquidityInteractionNote: string;
  dataQualityScore: number; // [0, 1]
  assumptionSensitivity: 'LOW' | 'MODERATE' | 'HIGH';
  confidence: number; // [0, 1]
  uncertainty: number; // [0, 1]
  maturityStage: OptionsCapabilityMaturity;
}

export interface OptionsPredictiveContribution {
  researchOnly: true;
  productionForecastUnmodified: true;
  promotionStatus: 'RESEARCH_PARALLEL_ONLY_NOT_PROMOTED' | 'ELIGIBLE_FOR_DUAL_CONTROL_REVIEW';
  hasReliableDirectionalSignal: boolean;
  overallSummaryEn: string;
  horizons: OptionsHorizonPrediction[];
}

export interface OptionsSelfResearchCandidate {
  candidateId: string;
  descriptionEn: string;
  parameterAssumptions: string;
  oosRmse: number;
  bic: number;
  logBayesFactorVsBaseline: number;
  beatsBaselineOos: boolean;
  isolatedExperimentStatus: 'ISOLATED_RESEARCH_ONLY' | 'CANDIDATE_FOR_REVIEW' | 'REJECTED_OOS';
}

export interface OptionsSelfResearchReport {
  evaluatedAtIso: string;
  sampleSizeObservations: number;
  meanResidual: number | null;
  systematicBiasDetected: boolean;
  cusumMaxStat: number | null;
  structuralChangePointDetected: boolean;
  changePointDateIso: string | null;
  missingVariableDiagnostics: string[];
  candidateModelComparisons: OptionsSelfResearchCandidate[];
  promotionGateDecision: 'HOLD_RESEARCH_ONLY' | 'RECOMMEND_CONTROLLED_REVIEW';
  recommendationEn: string;
}

export interface OptionsValidationModelMetrics {
  modelId: 'MODEL_A' | 'MODEL_B' | 'MODEL_C' | 'MODEL_D';
  modelLabel: string;
  observationsEvaluated: number;
  directionalAccuracyPct: number;
  returnRmsePct: number;
  volatilityRmsePct: number;
  expectedVsRealizedCorr: number;
  regimeDetectionHitRatePct: number;
  liquidityChangePredictionCorr: number;
  hedgingPressureAlignmentIc: number;
  confidenceCalibration90Pct: number;
  gaussianNll: number;
  bic: number;
  dieboldMarianoTStatVsModelA: number | null;
  calmRegimeRmsePct: number | null;
  elevatedVolRegimeRmsePct: number | null;
  maturityStage: OptionsCapabilityMaturity;
}

export interface OptionsHistoricalValidationReport {
  instrumentKey: 'GC' | 'NQ';
  underlyingSymbol: string;
  cftcContractCode: string;
  evaluatedAtIso: string;
  dataProvenanceEn: string;
  lookAheadBiasProtectionEn: string;
  sampleStartIso: string | null;
  sampleEndIso: string | null;
  totalAlignedWeeklyObservations: number;
  outOfSampleObservations: number;
  status: 'EVALUATED_REAL_HISTORICAL' | 'INSUFFICIENT_HISTORICAL_DATA' | 'DATA_UNAVAILABLE';
  models: OptionsValidationModelMetrics[];
  ablationSummaryEn: string;
  statisticalImprovementOverModelA: boolean;
  selfResearch: OptionsSelfResearchReport;
}

export interface PersistedOptionsHistoryEntry {
  timestampIso: string;
  instrumentKey: OptionsSupportedInstrumentKey;
  spotPrice: number | null;
  netConventionGexPer1PctUsd: number | null;
  grossGexPer1PctUsd: number | null;
  gammaFlipPrice: number | null;
  callWallStrike: number | null;
  putWallStrike: number | null;
  atmIvPct: number | null;
  skew25DeltaPct: number | null;
  netVannaPer1VolPtUsd: number | null;
  netCharmPerDayUsd: number | null;
  dominantRegime: string;
  expectedNetHedgeAdjustmentUsd: number | null;
  dataReliabilityScore: number;
}

export interface GdfOptionsMarketIntelligenceSnapshot {
  schemaVersion: string;
  evaluatedAtIso: string;
  instrumentSpec: OptionsInstrumentSpec;
  dataSources: FreeOptionsDataSourceStatus[];
  spotPrice: number | null;
  referenceGoldSpotUsd: number | null;
  contractsValidCount: number;
  contractsFilteredCount: number;
  expirationsIngestedCount: number;
  expirationsAvailableCount: number;
  dynamicGammaStructure: DynamicGammaExposureStructure;
  ivSurfaceDynamics: ImpliedVolatilitySurfaceDynamics;
  liquidityMechanics: OptionsLiquidityMechanics;
  cftcOptionsPositioningLatest: CftcOptionsOnlyPositioningRecord | null;
  cboeMarketContext: CboePublicMarketContext | null;
  optionsDataHealth: OptionsDataHealthReport;
  stateSpaceEstimate: OptionsStateSpaceEstimate;
  futureHedgingPressure: FutureHedgingPressureEstimate;
  gdfInteractions: OptionsGdfCrossEngineInteractions;
  predictiveContribution: OptionsPredictiveContribution;
  historicalArchiveCount: number;
  auditStatus: DualGammaAuditStatus;
  maturityBreakdown: {
    capability: string;
    stage: OptionsCapabilityMaturity;
    note: string;
  }[];
}
