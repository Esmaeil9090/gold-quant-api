/**
 * @file src/engine/macroMultiDteEngine.ts
 * @description Phase 4 — Multi-Asset Macro & 5-Bucket Multi-DTE Options Greek Layer.
 *
 * Computes for XAUUSD, US100, and BTC using 100% FREE public/delayed data:
 *   - XAUUSD: Free delayed GLD ETF options (Yahoo Finance dual-host -> Nasdaq Public OPRA fallback)
 *             + Official CFTC COMEX GC (088691) COT + FRED/Yahoo Macro Yields & DXY
 *   - US100:  Free delayed QQQ / ^NDX options (Yahoo Finance dual-host -> Nasdaq Public OPRA fallback)
 *             + Official CFTC CME NQ (209742) COT + Macro Yields & DXY
 *   - BTC:    Free real-time public Deribit BTC European options + Macro Liquidity/Yields & DXY
 *
 * Delegates all strike-level GEX, distinct Call/Put Wall selection, Zero Gamma Flip, exact Max Pain,
 * and 5-bucket Multi-DTE aggregation to the reusable asset-agnostic `localGexEngine.ts`.
 *
 * Combines Multi-DTE Term Structure + free macro factors into Macro Positioning State `M_t`
 * with deterministic conditioning controls for the Hierarchical Micro–Macro Engine.
 * Never fabricates option chains, strikes, or macro prints; reports explicit diagnostics on gaps.
 */

import type { OptionsContractQuote } from '../contracts/quantContracts.js';
import type { GdfSupportedAsset } from '../contracts/vofiContracts.js';
import type {
  ChartGammaStructureOverlay,
  HierarchicalFailureDiagnostic,
  LocalGreekComputationMetadata,
  MacroGammaStabilizationRegime,
  MacroPositioningStateMt,
  MultiDteMacroLayerSnapshot,
} from '../contracts/hierarchicalArchitectureContracts.js';
import {
  classifyDteToBucket,
  computeLocalOptionsGexStructure,
  LOCAL_GEX_DEALER_SIGN_CONVENTION,
  LOCAL_GEX_MODEL_VERSION,
  MANDATORY_FIVE_DTE_BUCKETS,
  MODELED_GAMMA_LABEL,
} from './localGexEngine.js';
import {
  fetchCftcOptionsOnlyPositioningHistory,
  fetchDeribitPublicBtcOptionsChain,
  fetchYahooOptionsChainForInstrument,
} from '../services/optionsMarketDataAcquisition.js';
import { fetchVerifiedMacroWaterfall } from '../services/realDataWaterfall.js';

export {
  classifyDteToBucket,
  MANDATORY_FIVE_DTE_BUCKETS,
  MODELED_GAMMA_LABEL,
};
export const LOCAL_GREEK_MODEL_VERSION = LOCAL_GEX_MODEL_VERSION;
export const DEALER_SIGN_CONVENTION = LOCAL_GEX_DEALER_SIGN_CONVENTION;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function roundOrNull(v: number | null, digits = 2): number | null {
  if (v === null || !Number.isFinite(v)) return null;
  return Number(v.toFixed(digits));
}

/**
 * Recognizes all live/verified macro waterfall statuses emitted by `realDataWaterfall.ts`
 * (and legacy unit-test fixture status `'LIVE_VERIFIED'`).
 */
export function isMacroYieldFeedLive(status: string | null | undefined): boolean {
  return (
    status === 'ONLINE_MULTI_SOURCE_VERIFIED' ||
    status === 'DEGRADED_SINGLE_SOURCE' ||
    status === 'DEGRADED_CACHED_REAL' ||
    status === 'LIVE_VERIFIED'
  );
}

export interface MacroMultiDteEvaluationResult {
  layer2LocalGreeks: LocalGreekComputationMetadata;
  layer3MacroMultiDte: MultiDteMacroLayerSnapshot;
  gammaChartOverlay: ChartGammaStructureOverlay;
  diagnostics: HierarchicalFailureDiagnostic[];
}

const macroMultiDteCache = new Map<
  GdfSupportedAsset,
  {
    fetchedAtMs: number;
    ttlMs: number;
    chartRefPrice: number | null;
    result: MacroMultiDteEvaluationResult;
  }
>();
const MACRO_HEALTHY_CACHE_TTL_MS = 3 * 60 * 1000;
const MACRO_FAILED_CACHE_TTL_MS = 15 * 1000; // Never lock into UNAVAILABLE for 3 full minutes

/**
 * Core deterministic builder from an options chain + macro inputs (purely testable and auditable).
 */
export function buildMultiDteMacroLayersFromChain(params: {
  asset: GdfSupportedAsset;
  contracts: OptionsContractQuote[];
  optionsSpotRef: number | null;
  chartSpotRef: number | null;
  modelUsed: 'BLACK_SCHOLES' | 'BLACK_76';
  exerciseStyle: 'EUROPEAN' | 'AMERICAN';
  underlyingKind: 'SPOT_ETF' | 'SPOT_INDEX' | 'FUTURES';
  optionsInstrumentIdentity: string;
  optionsProviderName: string;
  optionsDelayClass: 'REAL_TIME_PUBLIC' | 'DELAYED_15M' | 'UNAVAILABLE';
  optionsDelayDisclosure: string;
  contractMultiplier: number;
  dividendYieldAnnual: number;
  expirationsAvailableCount: number;
  expirationsIngestedCount: number;
  riskFreeRateAnnual: number;
  macroFactors: MacroPositioningStateMt['macroFactors'];
  dataFetchedAtIso?: string;
  isStaleFallback?: boolean;
  chainDiagnostics?: string[];
}): MacroMultiDteEvaluationResult {
  const nowIso = new Date().toISOString();

  // Delegate strike-level GEX, distinct Call/Put Walls, Zero Gamma Flip, Max Pain, & 5-Bucket Multi-DTE
  // to the asset-agnostic Local GEX Engine.
  const localGex = computeLocalOptionsGexStructure({
    asset: params.asset,
    contracts: params.contracts,
    optionsSpotRef: params.optionsSpotRef,
    chartSpotRef: params.chartSpotRef,
    modelUsed: params.modelUsed,
    exerciseStyle: params.exerciseStyle,
    underlyingKind: params.underlyingKind,
    optionsInstrumentIdentity: params.optionsInstrumentIdentity,
    optionsProviderName: params.optionsProviderName,
    optionsDelayDisclosure: params.optionsDelayDisclosure,
    contractMultiplier: params.contractMultiplier,
    dividendYieldAnnual: params.dividendYieldAnnual,
    riskFreeRateAnnual: params.riskFreeRateAnnual,
    dataFetchedAtIso: params.dataFetchedAtIso,
    isStaleFallback: params.isStaleFallback,
    chainDiagnostics: params.chainDiagnostics,
  });

  const diagnostics: HierarchicalFailureDiagnostic[] = [...localGex.diagnostics];
  const {
    hasOptionsGreeks,
    totalContractsValidIv,
    totalNetGex,
    totalGrossGex,
    totalNetDex,
    totalNetCharm,
    totalNetVanna,
    spotRefUsed: spotRef,
    buckets,
    dominantDteBucket,
    macroTermStructureSlopeIvPct,
    aggregateZeroGammaFlipChartMapped,
    gammaChartOverlay,
  } = localGex;

  // Gamma stabilization regime
  const netToGrossGexRatio = hasOptionsGreeks ? clamp(totalNetGex / Math.max(1, totalGrossGex), -1, 1) : 0;
  let gammaStabilizationRegime: MacroGammaStabilizationRegime = 'NEUTRAL_OR_UNAVAILABLE';
  if (hasOptionsGreeks) {
    if (netToGrossGexRatio >= 0.05) {
      gammaStabilizationRegime = 'POSITIVE_GAMMA_DAMPING';
    } else if (netToGrossGexRatio <= -0.05) {
      gammaStabilizationRegime = 'NEGATIVE_GAMMA_AMPLIFYING';
    }
  }

  // Combine Multi-DTE Positioning + Free Macro Inputs into normalized Macro Bias Score M_t in [-1, +1]
  let optionsPositioningComponent = 0;
  if (hasOptionsGreeks) {
    const dexScale = Math.tanh(totalNetDex / Math.max(1e6, totalGrossGex * 8));
    const vannaSign = Math.tanh(totalNetVanna / Math.max(1e5, totalGrossGex * 0.5));
    const charmSign = Math.tanh(totalNetCharm / Math.max(1e5, totalGrossGex * 0.25));
    // Contango term structure (+slope) supports calm drift; backwardation (-slope) reflects stress
    const slopeTilt = macroTermStructureSlopeIvPct !== null ? clamp(macroTermStructureSlopeIvPct / 15, -0.4, 0.4) : 0;
    optionsPositioningComponent = clamp(0.4 * dexScale + 0.25 * vannaSign + 0.15 * charmSign + 0.2 * slopeTilt, -1, 1);
  }

  // Asset-specific macro yield / DXY transmission
  let macroYieldComponent = 0;
  const hasMacroYields =
    isMacroYieldFeedLive(params.macroFactors.status) &&
    params.macroFactors.tipsRealYield10Y !== null &&
    Number.isFinite(params.macroFactors.tipsRealYield10Y);
  if (!hasMacroYields) {
    diagnostics.push({
      code: 'MISSING_MACRO_YIELDS',
      severity: 'INFO',
      layer: 3,
      message: 'Live FRED/Yahoo macro yields unavailable; macro state relies on options term structure & CFTC positioning.',
    });
  } else {
    const realYield = params.macroFactors.tipsRealYield10Y ?? 2.0;
    const dxy = params.macroFactors.dxyIndex ?? 103.0;
    // Higher real yields & stronger USD create headwind for XAUUSD, US100 (duration), and BTC (liquidity)
    const yieldDrag = clamp((2.0 - realYield) / 2.2, -1, 1);
    const dxyTilt = clamp((103.5 - dxy) / 8.0, -1, 1);
    if (params.asset === 'XAUUSD') {
      macroYieldComponent = clamp(0.6 * yieldDrag + 0.4 * dxyTilt, -1, 1);
    } else if (params.asset === 'US100') {
      macroYieldComponent = clamp(0.75 * yieldDrag + 0.25 * dxyTilt, -1, 1);
    } else {
      macroYieldComponent = clamp(0.45 * yieldDrag + 0.55 * dxyTilt, -1, 1);
    }
  }

  let cftcComponent = 0;
  if (typeof params.macroFactors.cftcDealerOptionsNet === 'number' && Number.isFinite(params.macroFactors.cftcDealerOptionsNet)) {
    cftcComponent = clamp(Math.tanh(params.macroFactors.cftcDealerOptionsNet / 50_000), -0.5, 0.5);
  }

  const macroBiasScore = Number(
    clamp(
      (hasOptionsGreeks ? 0.55 * optionsPositioningComponent : 0) +
        (hasMacroYields ? 0.35 * macroYieldComponent : 0) +
        0.1 * cftcComponent,
      -1,
      1,
    ).toFixed(4),
  );

  // Deterministic hierarchical conditioning controls driven by M_t
  let processNoiseMultiplier = 1.0;
  let observationNoiseMultiplier = 1.0;
  let shrinkageFactor = 0.15;
  let shortTermConfidenceCap = hasOptionsGreeks ? 0.88 : 0.45;

  if (gammaStabilizationRegime === 'POSITIVE_GAMMA_DAMPING') {
    processNoiseMultiplier = 0.82; // Positive dealer gamma dampens realized swings
    observationNoiseMultiplier = 0.95;
    shrinkageFactor = 0.22; // Stronger mean-reversion shrinkage on micro impulses
    shortTermConfidenceCap = 0.84;
  } else if (gammaStabilizationRegime === 'NEGATIVE_GAMMA_AMPLIFYING') {
    processNoiseMultiplier = 1.32; // Negative dealer gamma amplifies trend/breakout variance
    observationNoiseMultiplier = 1.15;
    shrinkageFactor = 0.1; // Allow wider trend persistence while flagging elevated variance
    shortTermConfidenceCap = 0.76;
  }

  const availableBucketsCount = buckets.filter((b) => b.status === 'AVAILABLE').length;
  const stalePenalty = params.isStaleFallback ? 0.08 : 0;
  const macroConfidence = Number(
    clamp(
      (hasOptionsGreeks ? 0.48 + 0.08 * availableBucketsCount - stalePenalty : 0.15) +
        (hasMacroYields ? 0.18 : 0) +
        (params.macroFactors.cftcDealerOptionsNet !== null ? 0.08 : 0),
      0.1,
      0.95,
    ).toFixed(3),
  );

  const macroRegimeLabel = !hasOptionsGreeks && !hasMacroYields
    ? 'MACRO_DATA_UNAVAILABLE'
    : gammaStabilizationRegime === 'POSITIVE_GAMMA_DAMPING'
      ? macroBiasScore >= 0.15
        ? 'CONSTRUCTIVE_POSITIVE_GAMMA_DAMPING'
        : macroBiasScore <= -0.15
          ? 'DEFENSIVE_POSITIVE_GAMMA_DAMPING'
          : 'BALANCED_POSITIVE_GAMMA_PINNING'
      : gammaStabilizationRegime === 'NEGATIVE_GAMMA_AMPLIFYING'
        ? macroBiasScore >= 0.15
          ? 'EXPANSIVE_NEGATIVE_GAMMA_UPSIDE_VOL'
          : macroBiasScore <= -0.15
            ? 'STRESSED_NEGATIVE_GAMMA_DOWNSIDE_VOL'
            : 'VOLATILE_NEGATIVE_GAMMA_AMPLIFICATION'
        : macroBiasScore >= 0.15
          ? 'MACRO_TAILWIND_NEUTRAL_GAMMA'
          : macroBiasScore <= -0.15
            ? 'MACRO_HEADWIND_NEUTRAL_GAMMA'
            : 'NEUTRAL_MACRO_EQUILIBRIUM';

  const layer2LocalGreeks: LocalGreekComputationMetadata = {
    layer: 2,
    layerName: 'LOCALLY_COMPUTED_GREEKS',
    modelUsed: params.modelUsed,
    modelVersion: LOCAL_GREEK_MODEL_VERSION,
    exerciseStyle: params.exerciseStyle,
    optionsInstrumentIdentity: params.optionsInstrumentIdentity,
    optionsProviderName: params.optionsProviderName,
    optionsDelayClass: params.optionsDelayClass,
    optionsDelayDisclosure: params.optionsDelayDisclosure,
    riskFreeRateAnnual: Number(params.riskFreeRateAnnual.toFixed(4)),
    dividendYieldAnnual: Number(params.dividendYieldAnnual.toFixed(4)),
    contractMultiplier: params.contractMultiplier,
    spotReferenceUsed: spotRef ? Number(spotRef.toFixed(2)) : null,
    expirationsAvailableCount: params.expirationsAvailableCount,
    expirationsIngestedCount: params.expirationsIngestedCount,
    contractsIngested: params.contracts.length,
    contractsWithValidIv: totalContractsValidIv,
    greeksComputed: ['Delta', 'Gamma', 'Theta', 'Vega', 'Charm', 'Vanna', 'Color', 'Speed'],
    dealerSignAssumption: DEALER_SIGN_CONVENTION,
    provenanceClassification: 'CALCULATED_LOCALLY_FROM_FREE_OPTIONS_CHAIN',
  };

  const failureDetailStr =
    !hasOptionsGreeks && params.chainDiagnostics && params.chainDiagnostics.length > 0
      ? ` Diagnostics: ${params.chainDiagnostics.join(' | ')}`
      : '';

  const macroStateMt: MacroPositioningStateMt = {
    asset: params.asset,
    computedAtIso: nowIso,
    status: hasOptionsGreeks ? 'OPERATIONAL' : hasMacroYields ? 'PARTIAL_MACRO_ONLY' : 'UNAVAILABLE',
    macroBiasScore,
    gammaStabilizationRegime,
    macroRegimeLabel,
    dominantDteBucket,
    totalNetGammaExposureUsd: hasOptionsGreeks ? roundOrNull(totalNetGex, 0) : null,
    totalNetDeltaExposureUsd: hasOptionsGreeks ? roundOrNull(totalNetDex, 0) : null,
    totalNetCharmExposureUsdPerDay: hasOptionsGreeks ? roundOrNull(totalNetCharm, 0) : null,
    totalNetVannaExposureUsdPer1VolPt: hasOptionsGreeks ? roundOrNull(totalNetVanna, 0) : null,
    macroTermStructureSlopeIvPct,
    aggregateZeroGammaFlipChartMapped,
    macroFactors: params.macroFactors,
    conditioningControls: {
      processNoiseMultiplier,
      observationNoiseMultiplier,
      shrinkageFactor,
      shortTermConfidenceCap,
    },
    confidence: macroConfidence,
    explanationEn: hasOptionsGreeks
      ? `${params.asset} Macro Positioning M_t = ${macroBiasScore >= 0 ? '+' : ''}${macroBiasScore.toFixed(2)} (${macroRegimeLabel}). ${MODELED_GAMMA_LABEL} via ${params.modelUsed} across ${totalContractsValidIv} valid contracts in ${availableBucketsCount}/5 DTE buckets (${params.optionsProviderName}). Process noise Q=${processNoiseMultiplier.toFixed(2)}x, shrinkage=${(shrinkageFactor * 100).toFixed(0)}%.`
      : `${params.asset} Macro Positioning M_t operating in degraded mode (options strike chain unavailable; macro yields ${hasMacroYields ? 'live' : 'unavailable'}). Zero synthetic options fabricated.${failureDetailStr}`,
  };

  return {
    layer2LocalGreeks,
    layer3MacroMultiDte: {
      layer: 3,
      layerName: 'MULTI_DTE_MACRO_TERM_STRUCTURE',
      asset: params.asset,
      buckets,
      macroStateMt,
      provenanceClassification: 'LOCAL_MODEL_AGGREGATION_PLUS_FREE_MACRO',
    },
    gammaChartOverlay,
    diagnostics,
  };
}

/**
 * Live free-data orchestrator for Phase 4 across XAUUSD, US100, and BTC.
 */
export async function evaluateMacroMultiDteForAsset(
  asset: GdfSupportedAsset,
  chartSpotRef: number | null,
  forceRefresh = false,
): Promise<MacroMultiDteEvaluationResult> {
  const nowMs = Date.now();
  const cached = macroMultiDteCache.get(asset);
  if (
    !forceRefresh &&
    cached &&
    nowMs - cached.fetchedAtMs < cached.ttlMs &&
    (chartSpotRef === null ||
      cached.chartRefPrice === null ||
      Math.abs(chartSpotRef - cached.chartRefPrice) / Math.max(1, chartSpotRef) < 0.02)
  ) {
    // Refresh live age counter on cached gamma overlay without mutating original snapshot
    const ageSec = Math.max(
      0,
      Math.round((nowMs - Date.parse(cached.result.gammaChartOverlay.dataFetchedAtIso)) / 1000),
    );
    return {
      ...cached.result,
      gammaChartOverlay: {
        ...cached.result.gammaChartOverlay,
        dataAgeSec: Number.isFinite(ageSec) ? ageSec : cached.result.gammaChartOverlay.dataAgeSec,
      },
    };
  }

  const liveMacro = await fetchVerifiedMacroWaterfall().catch(() => null);
  const macroLive = Boolean(liveMacro && isMacroYieldFeedLive(liveMacro.status));
  const riskFreeRateAnnual =
    macroLive && liveMacro && Number.isFinite(liveMacro.nominal10Y) && liveMacro.nominal10Y > 0
      ? clamp(liveMacro.nominal10Y / 100, 0.005, 0.12)
      : 0.0425;

  const baseMacroFactors: MacroPositioningStateMt['macroFactors'] = {
    status: liveMacro?.status || 'MACRO_FEED_UNAVAILABLE',
    nominalYield10Y:
      macroLive && liveMacro && Number.isFinite(liveMacro.nominal10Y)
        ? Number(liveMacro.nominal10Y.toFixed(2))
        : null,
    tipsRealYield10Y:
      macroLive && liveMacro && Number.isFinite(liveMacro.tipsRealYield10Y)
        ? Number(liveMacro.tipsRealYield10Y.toFixed(2))
        : null,
    breakevenInflation10Y:
      macroLive && liveMacro && Number.isFinite(liveMacro.breakevenInflation10Y)
        ? Number(liveMacro.breakevenInflation10Y.toFixed(2))
        : null,
    dxyIndex:
      macroLive && liveMacro && Number.isFinite(liveMacro.dxyIndex)
        ? Number(liveMacro.dxyIndex.toFixed(2))
        : null,
    netMacroLift:
      macroLive && liveMacro && Number.isFinite(liveMacro.netMacroLift)
        ? Number(liveMacro.netMacroLift.toFixed(3))
        : null,
    cftcReportDateIso: null,
    cftcDealerOptionsNet: null,
    cftcOptionsSharePct: null,
  };

  let result: MacroMultiDteEvaluationResult;

  if (asset === 'BTC') {
    const deribit = await fetchDeribitPublicBtcOptionsChain(forceRefresh);
    result = buildMultiDteMacroLayersFromChain({
      asset: 'BTC',
      contracts: deribit.contracts,
      optionsSpotRef: deribit.spotPriceUsd,
      chartSpotRef,
      modelUsed: 'BLACK_76',
      exerciseStyle: 'EUROPEAN',
      underlyingKind: 'FUTURES',
      optionsInstrumentIdentity: 'DERIBIT_BTC_EUROPEAN_OPTIONS',
      optionsProviderName: deribit.providerName,
      optionsDelayClass: deribit.contracts.length > 0 ? 'REAL_TIME_PUBLIC' : 'UNAVAILABLE',
      optionsDelayDisclosure: deribit.delayDisclosure,
      contractMultiplier: 1,
      dividendYieldAnnual: 0,
      expirationsAvailableCount: deribit.expirationsAvailableCount,
      expirationsIngestedCount: deribit.expirationsIngestedCount,
      riskFreeRateAnnual,
      macroFactors: baseMacroFactors,
      dataFetchedAtIso: deribit.fetchedAtIso,
      isStaleFallback: deribit.isStaleFallback,
      chainDiagnostics: deribit.chainDiagnostics,
    });
  } else if (asset === 'US100') {
    const [qqqChain, cftcNq] = await Promise.all([
      fetchYahooOptionsChainForInstrument('QQQ', forceRefresh),
      fetchCftcOptionsOnlyPositioningHistory('NQ', 24, forceRefresh).catch(() => null),
    ]);
    const latestCftc = cftcNq?.records && cftcNq.records.length > 0 ? cftcNq.records[cftcNq.records.length - 1] : null;
    if (latestCftc) {
      baseMacroFactors.cftcReportDateIso = latestCftc.reportDateIso;
      baseMacroFactors.cftcDealerOptionsNet = latestCftc.dealerOptionsOnlyNet;
      baseMacroFactors.cftcOptionsSharePct = Number(latestCftc.optionsShareOfTotalOiPct.toFixed(2));
    }

    // Fallback to ^NDX index options (Yahoo + Nasdaq OPRA) if QQQ returned 0 contracts
    let activeChain = qqqChain;
    if (activeChain.contracts.length === 0) {
      const ndxChain = await fetchYahooOptionsChainForInstrument('NDX', forceRefresh);
      if (ndxChain.contracts.length > 0) {
        activeChain = {
          ...ndxChain,
          chainDiagnostics: [
            ...(qqqChain.chainDiagnostics || []),
            ...(ndxChain.chainDiagnostics || []),
          ],
        };
      } else {
        activeChain = {
          ...qqqChain,
          chainDiagnostics: [
            ...(qqqChain.chainDiagnostics || []),
            ...(ndxChain.chainDiagnostics || []),
          ],
        };
      }
    }

    result = buildMultiDteMacroLayersFromChain({
      asset: 'US100',
      contracts: activeChain.contracts,
      optionsSpotRef: activeChain.spotPrice,
      chartSpotRef,
      modelUsed: activeChain.instrumentSpec.pricingModel,
      exerciseStyle: activeChain.instrumentSpec.exerciseStyle,
      underlyingKind: activeChain.instrumentSpec.underlyingKind,
      optionsInstrumentIdentity: activeChain.instrumentSpec.instrumentIdentity,
      optionsProviderName: activeChain.sourceStatus.providerName,
      optionsDelayClass: activeChain.contracts.length > 0 ? 'DELAYED_15M' : 'UNAVAILABLE',
      optionsDelayDisclosure: activeChain.sourceStatus.delayDisclosure,
      contractMultiplier: activeChain.instrumentSpec.contractMultiplier,
      dividendYieldAnnual: activeChain.instrumentSpec.dividendYieldDefault,
      expirationsAvailableCount: activeChain.expirationsAvailableCount,
      expirationsIngestedCount: activeChain.expirationsIngestedCount,
      riskFreeRateAnnual,
      macroFactors: baseMacroFactors,
      dataFetchedAtIso: activeChain.fetchedAtIso,
      isStaleFallback: activeChain.isStaleFallback,
      chainDiagnostics: activeChain.chainDiagnostics,
    });
  } else {
    // XAUUSD -> GLD ETF Options Proxy (Yahoo dual-host + Nasdaq Public OPRA fallback) + CFTC COMEX GC (088691) COT
    const [gldChain, cftcGc] = await Promise.all([
      fetchYahooOptionsChainForInstrument('GLD', forceRefresh),
      fetchCftcOptionsOnlyPositioningHistory('GC', 24, forceRefresh).catch(() => null),
    ]);
    const latestCftc = cftcGc?.records && cftcGc.records.length > 0 ? cftcGc.records[cftcGc.records.length - 1] : null;
    if (latestCftc) {
      baseMacroFactors.cftcReportDateIso = latestCftc.reportDateIso;
      baseMacroFactors.cftcDealerOptionsNet = latestCftc.dealerOptionsOnlyNet;
      baseMacroFactors.cftcOptionsSharePct = Number(latestCftc.optionsShareOfTotalOiPct.toFixed(2));
    }

    result = buildMultiDteMacroLayersFromChain({
      asset: 'XAUUSD',
      contracts: gldChain.contracts,
      optionsSpotRef: gldChain.spotPrice,
      chartSpotRef,
      modelUsed: gldChain.instrumentSpec.pricingModel,
      exerciseStyle: gldChain.instrumentSpec.exerciseStyle,
      underlyingKind: gldChain.instrumentSpec.underlyingKind,
      optionsInstrumentIdentity: gldChain.instrumentSpec.instrumentIdentity,
      optionsProviderName: gldChain.sourceStatus.providerName,
      optionsDelayClass: gldChain.contracts.length > 0 ? 'DELAYED_15M' : 'UNAVAILABLE',
      optionsDelayDisclosure: gldChain.sourceStatus.delayDisclosure,
      contractMultiplier: gldChain.instrumentSpec.contractMultiplier,
      dividendYieldAnnual: gldChain.instrumentSpec.dividendYieldDefault,
      expirationsAvailableCount: gldChain.expirationsAvailableCount,
      expirationsIngestedCount: gldChain.expirationsIngestedCount,
      riskFreeRateAnnual,
      macroFactors: baseMacroFactors,
      dataFetchedAtIso: gldChain.fetchedAtIso,
      isStaleFallback: gldChain.isStaleFallback,
      chainDiagnostics: gldChain.chainDiagnostics,
    });
  }

  const ttlMs = result.gammaChartOverlay.available ? MACRO_HEALTHY_CACHE_TTL_MS : MACRO_FAILED_CACHE_TTL_MS;
  macroMultiDteCache.set(asset, { fetchedAtMs: nowMs, ttlMs, chartRefPrice: chartSpotRef, result });
  return result;
}
