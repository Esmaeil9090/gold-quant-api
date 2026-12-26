/**
 * @file src/engine/macroMultiDteEngine.ts
 * @description Phase 4 — Multi-Asset Macro & 5-Bucket Multi-DTE Options Greek Layer.
 *
 * Computes for XAUUSD, US100, and BTC using 100% FREE public/delayed data:
 *   - XAUUSD: Free delayed GLD ETF options (Yahoo Finance) + Official CFTC COMEX GC (088691) COT + FRED/Yahoo Macro Yields & DXY
 *   - US100:  Free delayed QQQ / ^NDX options (Yahoo Finance) + Official CFTC CME NQ (209742) COT + Macro Yields & DXY
 *   - BTC:    Free real-time public Deribit BTC European options + Macro Liquidity/Yields & DXY
 *
 * Locally computes exact Black-Scholes / Black-76 Greeks (Delta, Gamma, Theta, Vega, Charm, Vanna, Color, Speed)
 * via audited `computeExtendedOptionGreeks`, recording exact model version and inputs.
 *
 * Aggregates into the 5 mandatory DTE buckets:
 *   1. 0–7 DTE
 *   2. 8–45 DTE
 *   3. 46–120 DTE
 *   4. 121–365 DTE
 *   5. 365+ DTE
 *
 * Combines Multi-DTE Term Structure + free macro factors into Macro Positioning State `M_t`
 * with deterministic conditioning controls for the Hierarchical Micro–Macro Engine.
 * Never fabricates option chains, strikes, or macro prints; reports explicit diagnostics on gaps.
 */

import type { OptionsContractQuote } from '../contracts/quantContracts.js';
import type { GdfSupportedAsset } from '../contracts/vofiContracts.js';
import type {
  ChartGammaStrikeBar,
  ChartGammaStructureOverlay,
  HierarchicalFailureDiagnostic,
  LocalGreekComputationMetadata,
  MacroGammaStabilizationRegime,
  MacroPositioningStateMt,
  MultiDteBucketKey,
  MultiDteBucketMetrics,
  MultiDteMacroLayerSnapshot,
} from '../contracts/hierarchicalArchitectureContracts.js';
import { computeExtendedOptionGreeks } from './optionsGammaIntelligenceEngine.js';
import {
  fetchCftcOptionsOnlyPositioningHistory,
  fetchDeribitPublicBtcOptionsChain,
  fetchYahooOptionsChainForInstrument,
} from '../services/optionsMarketDataAcquisition.js';
import { fetchVerifiedMacroWaterfall } from '../services/realDataWaterfall.js';

export const LOCAL_GREEK_MODEL_VERSION = 'GDF-BS-B76-EXTENDED-3.0';
export const DEALER_SIGN_CONVENTION =
  'DEALER_LONG_CALLS_SHORT_PUTS_CONVENTION (+Call GEX / -Put GEX; explicit structural assumption, NOT directly observed dealer inventory)';

interface BucketSpec {
  key: MultiDteBucketKey;
  label: string;
  dteMin: number;
  dteMax: number | null;
}

export const MANDATORY_FIVE_DTE_BUCKETS: BucketSpec[] = [
  { key: '0_7_DTE', label: '0–7 DTE (Tactical / Weekly)', dteMin: 0, dteMax: 7 },
  { key: '8_45_DTE', label: '8–45 DTE (Monthly Core)', dteMin: 8, dteMax: 45 },
  { key: '46_120_DTE', label: '46–120 DTE (Quarterly Cycle)', dteMin: 46, dteMax: 120 },
  { key: '121_365_DTE', label: '121–365 DTE (Institutional Long-Dated)', dteMin: 121, dteMax: 365 },
  { key: '365_PLUS_DTE', label: '365+ DTE (LEAPS Structural)', dteMin: 366, dteMax: null },
];

export function classifyDteToBucket(dteDays: number): MultiDteBucketKey {
  if (dteDays <= 7) return '0_7_DTE';
  if (dteDays <= 45) return '8_45_DTE';
  if (dteDays <= 120) return '46_120_DTE';
  if (dteDays <= 365) return '121_365_DTE';
  return '365_PLUS_DTE';
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function roundOrNull(v: number | null, digits = 2): number | null {
  if (v === null || !Number.isFinite(v)) return null;
  return Number(v.toFixed(digits));
}

/**
 * Computes approximate zero-gamma flip price by scanning strike-level net GEX
 * for a clean sign transition around spot. Returns null + explicit reason if
 * insufficient strikes exist or net GEX never crosses zero.
 */
function estimateBucketZeroGammaFlip(
  strikeNetGex: Map<number, number>,
  spotRef: number,
): { flipPrice: number | null; diagnostic: string } {
  const strikes = Array.from(strikeNetGex.entries())
    .filter(([k, g]) => Number.isFinite(k) && k > 0 && Number.isFinite(g))
    .sort((a, b) => a[0] - b[0]);

  if (strikes.length < 6) {
    return {
      flipPrice: null,
      diagnostic: `INSUFFICIENT_STRIKES (${strikes.length} valid strikes; minimum 6 required for zero-gamma flip estimation).`,
    };
  }

  // Compute cumulative net GEX profile around spot to locate cleanest crossing near spot
  let bestCrossing: { price: number; dist: number } | null = null;
  for (let i = 0; i < strikes.length - 1; i++) {
    const [k1, g1] = strikes[i];
    const [k2, g2] = strikes[i + 1];
    if (g1 === 0) {
      const dist = Math.abs(k1 - spotRef);
      if (!bestCrossing || dist < bestCrossing.dist) {
        bestCrossing = { price: k1, dist };
      }
      continue;
    }
    if ((g1 < 0 && g2 > 0) || (g1 > 0 && g2 < 0)) {
      const frac = Math.abs(g1) / Math.max(1e-9, Math.abs(g1) + Math.abs(g2));
      const cross = k1 + frac * (k2 - k1);
      const dist = Math.abs(cross - spotRef);
      if (!bestCrossing || dist < bestCrossing.dist) {
        bestCrossing = { price: cross, dist };
      }
    }
  }

  if (!bestCrossing) {
    return {
      flipPrice: null,
      diagnostic: 'No net GEX sign flip across observed strikes in this DTE bucket (single-polarity regime).',
    };
  }
  return {
    flipPrice: Number(bestCrossing.price.toFixed(2)),
    diagnostic: `Interpolated strike-profile net GEX sign crossing near $${bestCrossing.price.toFixed(2)} (${strikes.length} strikes).`,
  };
}

export interface MacroMultiDteEvaluationResult {
  layer2LocalGreeks: LocalGreekComputationMetadata;
  layer3MacroMultiDte: MultiDteMacroLayerSnapshot;
  gammaChartOverlay: ChartGammaStructureOverlay;
  diagnostics: HierarchicalFailureDiagnostic[];
}

const macroMultiDteCache = new Map<
  GdfSupportedAsset,
  { fetchedAtMs: number; chartRefPrice: number | null; result: MacroMultiDteEvaluationResult }
>();
const MACRO_CACHE_TTL_MS = 3 * 60 * 1000;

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
}): MacroMultiDteEvaluationResult {
  const diagnostics: HierarchicalFailureDiagnostic[] = [];
  const nowIso = new Date().toISOString();
  const spotRef =
    params.optionsSpotRef !== null && Number.isFinite(params.optionsSpotRef) && params.optionsSpotRef > 0
      ? params.optionsSpotRef
      : params.chartSpotRef;
  const scaleToChart =
    spotRef !== null &&
    params.chartSpotRef !== null &&
    spotRef > 0 &&
    params.chartSpotRef > 0
      ? params.chartSpotRef / spotRef
      : 1;

  if (!params.contracts.length || !spotRef) {
    diagnostics.push({
      code: 'MISSING_OPTIONS_DATA',
      severity: 'WARNING',
      layer: 2,
      message: `No live options contracts available for ${params.asset} (${params.optionsInstrumentIdentity}). Multi-DTE Greek exposures marked UNAVAILABLE without fabrication.`,
    });
  }

  // Group contracts by mandatory 5 DTE buckets
  const bucketContracts = new Map<MultiDteBucketKey, OptionsContractQuote[]>();
  for (const spec of MANDATORY_FIVE_DTE_BUCKETS) {
    bucketContracts.set(spec.key, []);
  }
  for (const c of params.contracts) {
    const dteDays = Math.max(0, c.timeToExpiryYears * 365);
    const key = classifyDteToBucket(dteDays);
    bucketContracts.get(key)!.push(c);
  }

  let totalContractsValidIv = 0;
  let totalNetGex = 0;
  let totalGrossGex = 0;
  let totalNetDex = 0;
  let totalNetCharm = 0;
  let totalNetVanna = 0;
  const globalStrikeNetGex = new Map<number, number>();
  const globalStrikeGrossGex = new Map<number, number>();
  const globalStrikeCallGex = new Map<number, number>();
  const globalStrikePutGex = new Map<number, number>();
  const globalStrikeOi = new Map<number, { callOi: number; putOi: number }>();
  const keyMultiDteLevels: ChartGammaStructureOverlay['keyMultiDteLevels'] = [];
  const buckets: MultiDteBucketMetrics[] = [];

  for (const spec of MANDATORY_FIVE_DTE_BUCKETS) {
    const list = bucketContracts.get(spec.key) || [];
    if (list.length === 0 || !spotRef) {
      buckets.push({
        bucketKey: spec.key,
        label: spec.label,
        dteMin: spec.dteMin,
        dteMax: spec.dteMax,
        status: 'EMPTY_BUCKET',
        contractCount: 0,
        validIvContractCount: 0,
        uniqueStrikesCount: 0,
        expirationDates: [],
        totalCallVolume: 0,
        totalPutVolume: 0,
        totalCallOi: 0,
        totalPutOi: 0,
        callPutVolumeRatio: null,
        callPutOiRatio: null,
        volumeWeightedIvPct: null,
        oiWeightedIvPct: null,
        netGammaExposureUsd: null,
        grossGammaExposureUsd: null,
        netDeltaExposureUsd: null,
        netCharmExposureUsdPerDay: null,
        netVannaExposureUsdPer1VolPt: null,
        approxZeroGammaFlip: null,
        approxZeroGammaFlipChartMapped: null,
        zeroGammaDiagnostic: 'No contracts ingested in this DTE horizon.',
      });
      continue;
    }

    let validIvCount = 0;
    let callVol = 0;
    let putVol = 0;
    let callOi = 0;
    let putOi = 0;
    let volIvNum = 0;
    let volIvDen = 0;
    let oiIvNum = 0;
    let oiIvDen = 0;
    let netGex = 0;
    let grossGex = 0;
    let netDex = 0;
    let netCharm = 0;
    let netVanna = 0;
    const strikes = new Set<number>();
    const expDates = new Set<string>();
    const strikeNetGex = new Map<number, number>();
    const bucketStrikeCallGex = new Map<number, number>();
    const bucketStrikePutGex = new Map<number, number>();

    for (const c of list) {
      strikes.add(c.strike);
      expDates.add(c.expirationIso);
      if (c.optionType === 'CALL') {
        callVol += c.volume;
        callOi += c.openInterest;
      } else {
        putVol += c.volume;
        putOi += c.openInterest;
      }

      const ivValid = c.ivQuality === 'OBSERVED_VALID' && c.impliedVolatility >= 0.02 && c.impliedVolatility <= 4.5;
      if (!ivValid) continue;
      validIvCount += 1;
      totalContractsValidIv += 1;

      if (c.volume > 0) {
        volIvNum += c.impliedVolatility * 100 * c.volume;
        volIvDen += c.volume;
      }
      if (c.openInterest > 0) {
        oiIvNum += c.impliedVolatility * 100 * c.openInterest;
        oiIvDen += c.openInterest;
      }

      const g = computeExtendedOptionGreeks({
        modelUsed: params.modelUsed,
        exerciseStyle: params.exerciseStyle,
        underlyingKind: params.underlyingKind,
        optionType: c.optionType,
        underlyingPrice: spotRef,
        strike: c.strike,
        timeToExpiryYears: c.timeToExpiryYears,
        riskFreeRate: params.riskFreeRateAnnual,
        dividendYield: params.dividendYieldAnnual,
        impliedVolatility: c.impliedVolatility,
        openInterest: c.openInterest,
        multiplier: c.multiplier || params.contractMultiplier,
      });

      // Explicit dealer positioning convention: +1 for calls (dealer long), -1 for puts (dealer short)
      const sign = c.optionType === 'CALL' ? 1 : -1;
      const signedGex = sign * g.unsignedGexPer1PctMoveUsd;
      const mult = c.multiplier || params.contractMultiplier;
      const signedDex = sign * g.delta * c.openInterest * mult * spotRef;
      const signedCharm = sign * g.charmPerDay * c.openInterest * mult * spotRef;
      const signedVanna = sign * g.vannaPer1VolPt * c.openInterest * mult * spotRef;

      netGex += signedGex;
      grossGex += g.unsignedGexPer1PctMoveUsd;
      netDex += signedDex;
      netCharm += signedCharm;
      netVanna += signedVanna;

      strikeNetGex.set(c.strike, (strikeNetGex.get(c.strike) || 0) + signedGex);
      globalStrikeNetGex.set(c.strike, (globalStrikeNetGex.get(c.strike) || 0) + signedGex);
      globalStrikeGrossGex.set(c.strike, (globalStrikeGrossGex.get(c.strike) || 0) + g.unsignedGexPer1PctMoveUsd);
      if (c.optionType === 'CALL') {
        bucketStrikeCallGex.set(c.strike, (bucketStrikeCallGex.get(c.strike) || 0) + g.unsignedGexPer1PctMoveUsd);
        globalStrikeCallGex.set(c.strike, (globalStrikeCallGex.get(c.strike) || 0) + g.unsignedGexPer1PctMoveUsd);
      } else {
        bucketStrikePutGex.set(c.strike, (bucketStrikePutGex.get(c.strike) || 0) + g.unsignedGexPer1PctMoveUsd);
        globalStrikePutGex.set(c.strike, (globalStrikePutGex.get(c.strike) || 0) + g.unsignedGexPer1PctMoveUsd);
      }
      const oiRow = globalStrikeOi.get(c.strike) || { callOi: 0, putOi: 0 };
      if (c.optionType === 'CALL') oiRow.callOi += c.openInterest;
      else oiRow.putOi += c.openInterest;
      globalStrikeOi.set(c.strike, oiRow);
    }

    totalNetGex += netGex;
    totalGrossGex += grossGex;
    totalNetDex += netDex;
    totalNetCharm += netCharm;
    totalNetVanna += netVanna;

    const zFlip = estimateBucketZeroGammaFlip(strikeNetGex, spotRef);
    const sufficientStrikes = strikes.size >= 6 && validIvCount >= 6;
    if (!sufficientStrikes) {
      diagnostics.push({
        code: 'INSUFFICIENT_STRIKES',
        severity: 'INFO',
        layer: 3,
        message: `${params.asset} bucket ${spec.key}: only ${strikes.size} unique strikes (${validIvCount} valid IV contracts).`,
      });
    }

    // Extract per-bucket Call Wall and Put Wall mapped to chart scale
    let bCallWall: number | null = null;
    let bMaxCallGex = 0;
    for (const [k, v] of bucketStrikeCallGex.entries()) {
      if (k >= spotRef * 0.94 && v > bMaxCallGex) {
        bMaxCallGex = v;
        bCallWall = Number((k * scaleToChart).toFixed(2));
      }
    }
    let bPutWall: number | null = null;
    let bMaxPutGex = 0;
    for (const [k, v] of bucketStrikePutGex.entries()) {
      if (k <= spotRef * 1.06 && v > bMaxPutGex) {
        bMaxPutGex = v;
        bPutWall = Number((k * scaleToChart).toFixed(2));
      }
    }
    keyMultiDteLevels.push({
      bucketKey: spec.key,
      label: spec.label,
      zeroGammaFlip: zFlip.flipPrice !== null ? Number((zFlip.flipPrice * scaleToChart).toFixed(2)) : null,
      callWall: bCallWall,
      putWall: bPutWall,
    });

    buckets.push({
      bucketKey: spec.key,
      label: spec.label,
      dteMin: spec.dteMin,
      dteMax: spec.dteMax,
      status: sufficientStrikes ? 'AVAILABLE' : 'INSUFFICIENT_STRIKES',
      contractCount: list.length,
      validIvContractCount: validIvCount,
      uniqueStrikesCount: strikes.size,
      expirationDates: Array.from(expDates).sort().slice(0, 12),
      totalCallVolume: Math.round(callVol),
      totalPutVolume: Math.round(putVol),
      totalCallOi: Math.round(callOi),
      totalPutOi: Math.round(putOi),
      callPutVolumeRatio: putVol > 0 ? Number((callVol / putVol).toFixed(3)) : null,
      callPutOiRatio: putOi > 0 ? Number((callOi / putOi).toFixed(3)) : null,
      volumeWeightedIvPct: volIvDen > 0 ? Number((volIvNum / volIvDen).toFixed(2)) : null,
      oiWeightedIvPct: oiIvDen > 0 ? Number((oiIvNum / oiIvDen).toFixed(2)) : null,
      netGammaExposureUsd: validIvCount > 0 ? roundOrNull(netGex, 0) : null,
      grossGammaExposureUsd: validIvCount > 0 ? roundOrNull(grossGex, 0) : null,
      netDeltaExposureUsd: validIvCount > 0 ? roundOrNull(netDex, 0) : null,
      netCharmExposureUsdPerDay: validIvCount > 0 ? roundOrNull(netCharm, 0) : null,
      netVannaExposureUsdPer1VolPt: validIvCount > 0 ? roundOrNull(netVanna, 0) : null,
      approxZeroGammaFlip: zFlip.flipPrice,
      approxZeroGammaFlipChartMapped:
        zFlip.flipPrice !== null ? Number((zFlip.flipPrice * scaleToChart).toFixed(2)) : null,
      zeroGammaDiagnostic: zFlip.diagnostic,
    });
  }

  // Determine dominant DTE bucket by gross gamma magnitude
  let dominantDteBucket: MultiDteBucketKey | null = null;
  let maxGrossGex = 0;
  for (const b of buckets) {
    if ((b.grossGammaExposureUsd ?? 0) > maxGrossGex) {
      maxGrossGex = b.grossGammaExposureUsd ?? 0;
      dominantDteBucket = b.bucketKey;
    }
  }

  // Macro Term Structure IV Slope (long-dated 46-365D minus front 0-7D)
  const frontIv = buckets[0]?.oiWeightedIvPct ?? buckets[0]?.volumeWeightedIvPct ?? null;
  const backIv =
    buckets[3]?.oiWeightedIvPct ??
    buckets[2]?.oiWeightedIvPct ??
    buckets[1]?.oiWeightedIvPct ??
    null;
  const macroTermStructureSlopeIvPct =
    frontIv !== null && backIv !== null ? Number((backIv - frontIv).toFixed(2)) : null;

  // Aggregate Zero Gamma Flip
  const aggFlip = spotRef ? estimateBucketZeroGammaFlip(globalStrikeNetGex, spotRef) : { flipPrice: null, diagnostic: 'No spot.' };
  const aggregateZeroGammaFlipChartMapped =
    aggFlip.flipPrice !== null ? Number((aggFlip.flipPrice * scaleToChart).toFixed(2)) : null;

  // Gamma stabilization regime
  const hasOptionsGreeks = totalContractsValidIv >= 8 && totalGrossGex > 0;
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
  const hasMacroYields = params.macroFactors.status === 'LIVE_VERIFIED' && params.macroFactors.tipsRealYield10Y !== null;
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
  let shortTermConfidenceCap = 0.88;

  if (gammaStabilizationRegime === 'POSITIVE_GAMMA_DAMPING') {
    processNoiseMultiplier = 0.82; // Positive dealer gamma dampens realized swings
    observationNoiseMultiplier = 0.95;
    shrinkageFactor = 0.22; // Stronger mean-reversion shrinkage on micro impulses
    shortTermConfidenceCap = 0.82;
  } else if (gammaStabilizationRegime === 'NEGATIVE_GAMMA_AMPLIFYING') {
    processNoiseMultiplier = 1.32; // Negative dealer gamma amplifies trend/breakout variance
    observationNoiseMultiplier = 1.15;
    shrinkageFactor = 0.1; // Allow wider trend persistence while flagging elevated variance
    shortTermConfidenceCap = 0.72;
  }

  const availableBucketsCount = buckets.filter((b) => b.status === 'AVAILABLE').length;
  const macroConfidence = Number(
    clamp(
      (hasOptionsGreeks ? 0.45 + 0.08 * availableBucketsCount : 0.1) +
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
      ? `${params.asset} Macro Positioning M_t = ${macroBiasScore >= 0 ? '+' : ''}${macroBiasScore.toFixed(2)} (${macroRegimeLabel}). Computed locally via ${params.modelUsed} across ${totalContractsValidIv} valid contracts in ${availableBucketsCount}/5 DTE buckets (${params.optionsInstrumentIdentity}). Process noise multiplier Q=${processNoiseMultiplier.toFixed(2)}x, shrinkage=${(shrinkageFactor * 100).toFixed(0)}%.`
      : `${params.asset} Macro Positioning M_t operating in degraded mode (options strike chain unavailable; macro yields ${hasMacroYields ? 'live' : 'unavailable'}). Zero synthetic options fabricated.`,
  };

  // Compute Chart Gamma Structure Overlay (Call Wall, Put Wall, Max Pain, Zero Gamma, Strike Profile)
  let callWallChart: number | null = null;
  let maxCallWallGex = 0;
  let putWallChart: number | null = null;
  let maxPutWallGex = 0;
  let maxPainChart: number | null = null;
  const strikeProfile: ChartGammaStrikeBar[] = [];

  if (hasOptionsGreeks && spotRef) {
    for (const [k, g] of globalStrikeCallGex.entries()) {
      if (k >= spotRef * 0.96 && k <= spotRef * 1.22 && g > maxCallWallGex) {
        maxCallWallGex = g;
        callWallChart = Number((k * scaleToChart).toFixed(2));
      }
    }
    for (const [k, g] of globalStrikePutGex.entries()) {
      if (k <= spotRef * 1.04 && k >= spotRef * 0.78 && g > maxPutWallGex) {
        maxPutWallGex = g;
        putWallChart = Number((k * scaleToChart).toFixed(2));
      }
    }

    // Exact argmin Max Pain across strikes with OI within ±20% of spot
    const oiStrikes = Array.from(globalStrikeOi.entries())
      .filter(([k, r]) => k >= spotRef * 0.8 && k <= spotRef * 1.2 && r.callOi + r.putOi > 0)
      .sort((a, b) => a[0] - b[0]);
    if (oiStrikes.length >= 4) {
      let bestK = oiStrikes[0][0];
      let minPayout = Infinity;
      for (const [candK] of oiStrikes) {
        let payout = 0;
        for (const [k, r] of oiStrikes) {
          if (candK > k) payout += (candK - k) * r.callOi;
          if (candK < k) payout += (k - candK) * r.putOi;
        }
        if (payout < minPayout) {
          minPayout = payout;
          bestK = candK;
        }
      }
      maxPainChart = Number((bestK * scaleToChart).toFixed(2));
    }

    // Build strike gamma profile histogram around spot (±15%) for calm background rendering
    const nearbyStrikes = Array.from(globalStrikeNetGex.entries())
      .filter(([k]) => k >= spotRef * 0.85 && k <= spotRef * 1.15)
      .sort((a, b) => a[0] - b[0]);
    const maxAbsNet = Math.max(1, ...nearbyStrikes.map(([, net]) => Math.abs(net)));
    const stepStride = Math.max(1, Math.ceil(nearbyStrikes.length / 42));
    for (let i = 0; i < nearbyStrikes.length; i += stepStride) {
      const [k, net] = nearbyStrikes[i];
      const gross = globalStrikeGrossGex.get(k) || Math.abs(net);
      strikeProfile.push({
        price: Number((k * scaleToChart).toFixed(2)),
        rawStrike: k,
        netGexUsd: Math.round(net),
        grossGexUsd: Math.round(gross),
        normalizedStrength: Number(clamp(Math.abs(net) / maxAbsNet, 0.05, 1.0).toFixed(3)),
        polarity: net >= 0 ? 'POSITIVE' : 'NEGATIVE',
      });
    }
  }

  const gammaChartOverlay: ChartGammaStructureOverlay = {
    available: hasOptionsGreeks,
    sourceIdentity: params.optionsInstrumentIdentity,
    providerName: params.optionsProviderName,
    delayDisclosure: params.optionsDelayDisclosure,
    scaleFactorToChart: Number(scaleToChart.toFixed(4)),
    zeroGammaFlip: aggregateZeroGammaFlipChartMapped,
    callWall: callWallChart,
    putWall: putWallChart,
    maxPain: maxPainChart,
    keyMultiDteLevels,
    strikeProfile,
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
    nowMs - cached.fetchedAtMs < MACRO_CACHE_TTL_MS &&
    (chartSpotRef === null || cached.chartRefPrice === null || Math.abs(chartSpotRef - cached.chartRefPrice) / Math.max(1, chartSpotRef) < 0.02)
  ) {
    return cached.result;
  }

  const liveMacro = await fetchVerifiedMacroWaterfall().catch(() => null);
  const riskFreeRateAnnual =
    liveMacro && liveMacro.status === 'LIVE_VERIFIED' && Number.isFinite(liveMacro.nominal10Y) && liveMacro.nominal10Y > 0
      ? clamp(liveMacro.nominal10Y / 100, 0.005, 0.12)
      : 0.0425;

  const baseMacroFactors: MacroPositioningStateMt['macroFactors'] = {
    status: liveMacro?.status || 'MACRO_FEED_UNAVAILABLE',
    nominalYield10Y: liveMacro && liveMacro.status === 'LIVE_VERIFIED' ? Number(liveMacro.nominal10Y.toFixed(2)) : null,
    tipsRealYield10Y: liveMacro && liveMacro.status === 'LIVE_VERIFIED' ? Number(liveMacro.tipsRealYield10Y.toFixed(2)) : null,
    breakevenInflation10Y: liveMacro && liveMacro.status === 'LIVE_VERIFIED' ? Number(liveMacro.breakevenInflation10Y.toFixed(2)) : null,
    dxyIndex: liveMacro && liveMacro.status === 'LIVE_VERIFIED' ? Number(liveMacro.dxyIndex.toFixed(2)) : null,
    netMacroLift: liveMacro && liveMacro.status === 'LIVE_VERIFIED' ? Number(liveMacro.netMacroLift.toFixed(3)) : null,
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

    // Fallback to ^NDX index options if QQQ returned 0 contracts
    let activeChain = qqqChain;
    if (activeChain.contracts.length === 0) {
      activeChain = await fetchYahooOptionsChainForInstrument('NDX', forceRefresh);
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
    });
  } else {
    // XAUUSD -> GLD ETF Options Proxy + CFTC COMEX GC (088691) COT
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
    });
  }

  macroMultiDteCache.set(asset, { fetchedAtMs: nowMs, chartRefPrice: chartSpotRef, result });
  return result;
}
