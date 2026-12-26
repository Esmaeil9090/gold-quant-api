/**
 * @file src/engine/localGexEngine.ts
 * @description Reusable, Asset-Agnostic Local Options GEX Engine for GDF.
 *
 * Computes strictly locally from real free public options chains (zero paid APIs, zero fabricated OI/IV):
 *   - Net GEX & Gross GEX by strike
 *   - Call Wall (distinct resistance peak at/above spot)
 *   - Put Wall (distinct support peak at/below spot)
 *   - Zero Gamma / Gamma Flip level (exact strike-profile sign crossing near spot)
 *   - Max Pain (exact argmin total OI payout solver)
 *   - 5-Bucket Multi-DTE Term Structure aggregation (0-7D, 8-45D, 46-120D, 121-365D, 365+D)
 *   - Local Black-Scholes IV inversion from real observed bid/ask/last prices (for zero-IV public chains like Nasdaq OPRA)
 *   - Spot-referenced price mapping (e.g., GLD strikes -> XAU/USD spot scale matching PAXG L2 heatmap & trade bubbles)
 *
 * Explicit Dealer-Sign Convention:
 *   +Call GEX / -Put GEX (Dealers assumed net long calls / net short puts;
 *   clearly disclosed as a structural modeling convention, NOT observed dealer inventory).
 */

import type { OptionsContractQuote } from '../contracts/quantContracts.js';
import type { GdfSupportedAsset } from '../contracts/vofiContracts.js';
import type {
  ChartGammaStrikeBar,
  ChartGammaStructureOverlay,
  HierarchicalFailureDiagnostic,
  MultiDteBucketKey,
  MultiDteBucketMetrics,
} from '../contracts/hierarchicalArchitectureContracts.js';
import { computeExtendedOptionGreeks } from './optionsGammaIntelligenceEngine.js';

export const MODELED_GAMMA_LABEL = 'Modeled from public OI + IV (dealer-sign convention)';
export const LOCAL_GEX_MODEL_VERSION = 'GDF-BS-B76-LOCAL-GEX-3.1';
export const LOCAL_GEX_DEALER_SIGN_CONVENTION =
  'DEALER_LONG_CALLS_SHORT_PUTS_CONVENTION (+Call GEX / -Put GEX; Modeled from public OI + IV — NOT directly observed dealer inventory)';

export interface DteBucketSpec {
  key: MultiDteBucketKey;
  label: string;
  dteMin: number;
  dteMax: number | null;
}

export const MANDATORY_FIVE_DTE_BUCKETS: DteBucketSpec[] = [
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

// Fast accurate standard normal CDF (Abramowitz & Stegun 7.1.26)
function normCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1.0 / (1.0 + 0.3275911 * ax);
  const y =
    1.0 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-ax * ax);
  return 0.5 * (1.0 + sign * y);
}

function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

/**
 * Generalized Black-Scholes European option price used for local IV inversion
 * when a free public OPRA feed (e.g., Nasdaq API) supplies real observed bid/ask/last + OI without IV.
 */
export function priceBlackScholesOption(params: {
  optionType: 'CALL' | 'PUT';
  spot: number;
  strike: number;
  timeToExpiryYears: number;
  riskFreeRate: number;
  dividendYield: number;
  sigma: number;
}): number {
  const { optionType, spot, strike, timeToExpiryYears: T, riskFreeRate: r, dividendYield: q, sigma } = params;
  if (spot <= 0 || strike <= 0 || T <= 0 || sigma <= 0) return 0;
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(spot / strike) + (r - q + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const discR = Math.exp(-r * T);
  const discQ = Math.exp(-q * T);
  if (optionType === 'CALL') {
    return spot * discQ * normCdf(d1) - strike * discR * normCdf(d2);
  }
  return strike * discR * normCdf(-d2) - spot * discQ * normCdf(-d1);
}

/**
 * Deterministic Black-Scholes Implied Volatility solver (Newton-Raphson with bracketed bisection fallback).
 * Strictly operates on real observed option prices; returns null if the observed price violates
 * no-arbitrage intrinsic bounds or fails convergence (NEVER fabricates IV).
 */
export function solveBlackScholesImpliedVolatility(params: {
  optionType: 'CALL' | 'PUT';
  marketPrice: number;
  spot: number;
  strike: number;
  timeToExpiryYears: number;
  riskFreeRate: number;
  dividendYield: number;
}): number | null {
  const { optionType, marketPrice, spot, strike, timeToExpiryYears: T, riskFreeRate: r, dividendYield: q } = params;
  if (
    !Number.isFinite(marketPrice) ||
    marketPrice <= 0.005 ||
    !Number.isFinite(spot) ||
    spot <= 0 ||
    !Number.isFinite(strike) ||
    strike <= 0 ||
    !Number.isFinite(T) ||
    T <= 1e-5
  ) {
    return null;
  }

  const discR = Math.exp(-r * T);
  const discQ = Math.exp(-q * T);
  const intrinsic =
    optionType === 'CALL'
      ? Math.max(0, spot * discQ - strike * discR)
      : Math.max(0, strike * discR - spot * discQ);
  const upperBound = optionType === 'CALL' ? spot * discQ : strike * discR;

  // Reject stale deep-ITM quotes below intrinsic or above no-arbitrage cap
  if (marketPrice <= intrinsic + 1e-4 || marketPrice >= upperBound * 0.999) {
    return null;
  }

  let lo = 0.02;
  let hi = 3.0;
  const priceLo = priceBlackScholesOption({ optionType, spot, strike, timeToExpiryYears: T, riskFreeRate: r, dividendYield: q, sigma: lo });
  const priceHi = priceBlackScholesOption({ optionType, spot, strike, timeToExpiryYears: T, riskFreeRate: r, dividendYield: q, sigma: hi });
  if (marketPrice < priceLo || marketPrice > priceHi) {
    return null;
  }

  // Initial guess + Newton-Raphson safeguarded by [lo, hi] bracket
  let sigma = clamp(Math.sqrt((2 * Math.PI) / T) * (marketPrice / spot), 0.08, 1.5);
  const sqrtT = Math.sqrt(T);

  for (let iter = 0; iter < 32; iter++) {
    const modelP = priceBlackScholesOption({
      optionType,
      spot,
      strike,
      timeToExpiryYears: T,
      riskFreeRate: r,
      dividendYield: q,
      sigma,
    });
    const diff = modelP - marketPrice;
    if (Math.abs(diff) < 1e-4) {
      return Number(sigma.toFixed(5));
    }
    if (diff < 0) lo = sigma;
    else hi = sigma;

    const d1 = (Math.log(spot / strike) + (r - q + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
    const vega = spot * discQ * normPdf(d1) * sqrtT;
    let nextSigma = vega > 1e-6 ? sigma - diff / vega : 0.5 * (lo + hi);
    if (!Number.isFinite(nextSigma) || nextSigma <= lo || nextSigma >= hi) {
      nextSigma = 0.5 * (lo + hi);
    }
    sigma = nextSigma;
    if (hi - lo < 1e-4) {
      return Number((0.5 * (lo + hi)).toFixed(5));
    }
  }

  return Number((0.5 * (lo + hi)).toFixed(5));
}

/**
 * Exact sign-crossing interpolation on strike-level net GEX around spot.
 * Returns null + explicit diagnostic if fewer than 6 strikes exist or polarity never flips.
 */
export function estimateStrikeZeroGammaFlip(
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

/**
 * Selects structurally distinct Call Wall (resistance peak at/above spot) and Put Wall (support peak at/below spot).
 * Prevents ATM overlap collapse where both walls accidentally report the exact same strike.
 */
function selectDistinctCallAndPutWalls(
  callGexByStrike: Map<number, number>,
  putGexByStrike: Map<number, number>,
  spotRef: number,
  scaleToChart: number,
): { callWallChart: number | null; putWallChart: number | null } {
  const pickPeak = (
    map: Map<number, number>,
    minK: number,
    maxK: number,
    excludeStrike?: number | null,
  ): { strike: number; gex: number } | null => {
    let best: { strike: number; gex: number } | null = null;
    for (const [k, g] of map.entries()) {
      if (k < minK || k > maxK || g <= 0) continue;
      if (excludeStrike !== undefined && excludeStrike !== null && Math.abs(k - excludeStrike) < 1e-6) continue;
      if (!best || g > best.gex) best = { strike: k, gex: g };
    }
    return best;
  };

  // Primary structural zones: Call Wall >= spot (up to +22%), Put Wall <= spot (down to -22%)
  let callPeak =
    pickPeak(callGexByStrike, spotRef, spotRef * 1.22) ||
    pickPeak(callGexByStrike, spotRef * 0.96, spotRef * 1.22);
  let putPeak =
    pickPeak(putGexByStrike, spotRef * 0.78, spotRef) ||
    pickPeak(putGexByStrike, spotRef * 0.78, spotRef * 1.04);

  // If both peaks landed on the exact ATM strike, push the weaker side strictly away from spot
  if (callPeak && putPeak && Math.abs(callPeak.strike - putPeak.strike) < 1e-6) {
    const strictAboveCall = pickPeak(callGexByStrike, spotRef * 1.0001, spotRef * 1.22, putPeak.strike);
    const strictBelowPut = pickPeak(putGexByStrike, spotRef * 0.78, spotRef * 0.9999, callPeak.strike);
    if (strictAboveCall && strictBelowPut) {
      if (callPeak.gex >= putPeak.gex) {
        putPeak = strictBelowPut;
      } else {
        callPeak = strictAboveCall;
      }
    } else if (strictAboveCall) {
      callPeak = strictAboveCall;
    } else if (strictBelowPut) {
      putPeak = strictBelowPut;
    }
  }

  return {
    callWallChart: callPeak ? Number((callPeak.strike * scaleToChart).toFixed(2)) : null,
    putWallChart: putPeak ? Number((putPeak.strike * scaleToChart).toFixed(2)) : null,
  };
}

/**
 * Exact argmin Max Pain solver across observed strikes with open interest within ±20% of spot.
 */
function solveExactMaxPain(
  strikeOi: Map<number, { callOi: number; putOi: number }>,
  spotRef: number,
  scaleToChart: number,
): number | null {
  const oiStrikes = Array.from(strikeOi.entries())
    .filter(([k, r]) => k >= spotRef * 0.8 && k <= spotRef * 1.2 && r.callOi + r.putOi > 0)
    .sort((a, b) => a[0] - b[0]);

  if (oiStrikes.length < 4) return null;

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
  return Number((bestK * scaleToChart).toFixed(2));
}

export interface LocalGexComputationInput {
  asset: GdfSupportedAsset;
  contracts: OptionsContractQuote[];
  optionsSpotRef: number | null;
  chartSpotRef: number | null;
  modelUsed: 'BLACK_SCHOLES' | 'BLACK_76';
  exerciseStyle: 'EUROPEAN' | 'AMERICAN';
  underlyingKind: 'SPOT_ETF' | 'SPOT_INDEX' | 'FUTURES';
  optionsInstrumentIdentity: string;
  optionsProviderName: string;
  optionsDelayDisclosure: string;
  contractMultiplier: number;
  dividendYieldAnnual: number;
  riskFreeRateAnnual: number;
  dataFetchedAtIso?: string;
  isStaleFallback?: boolean;
  chainDiagnostics?: string[];
}

export interface LocalGexComputationOutput {
  hasOptionsGreeks: boolean;
  totalContractsValidIv: number;
  totalNetGex: number;
  totalGrossGex: number;
  totalNetDex: number;
  totalNetCharm: number;
  totalNetVanna: number;
  scaleToChart: number;
  spotRefUsed: number | null;
  buckets: MultiDteBucketMetrics[];
  dominantDteBucket: MultiDteBucketKey | null;
  macroTermStructureSlopeIvPct: number | null;
  aggregateZeroGammaFlipChartMapped: number | null;
  gammaChartOverlay: ChartGammaStructureOverlay;
  diagnostics: HierarchicalFailureDiagnostic[];
}

/**
 * Asset-agnostic local GEX calculation engine.
 * Works identically for GLD (Gold proxy -> XAU/USD spot), QQQ/^NDX (US100), and Deribit BTC.
 */
export function computeLocalOptionsGexStructure(
  params: LocalGexComputationInput,
): LocalGexComputationOutput {
  const diagnostics: HierarchicalFailureDiagnostic[] = [];
  const fetchedIso = params.dataFetchedAtIso || new Date().toISOString();
  const dataAgeSec = Math.max(0, Math.round((Date.now() - Date.parse(fetchedIso)) / 1000));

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

      // Explicit Dealer-Sign Convention: +1 for calls (dealer long), -1 for puts (dealer short)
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

    const zFlip = estimateStrikeZeroGammaFlip(strikeNetGex, spotRef);
    const sufficientStrikes = strikes.size >= 6 && validIvCount >= 6;
    if (!sufficientStrikes) {
      diagnostics.push({
        code: 'INSUFFICIENT_STRIKES',
        severity: 'INFO',
        layer: 3,
        message: `${params.asset} bucket ${spec.key}: only ${strikes.size} unique strikes (${validIvCount} valid IV contracts).`,
      });
    }

    const bucketWalls = selectDistinctCallAndPutWalls(
      bucketStrikeCallGex,
      bucketStrikePutGex,
      spotRef,
      scaleToChart,
    );
    keyMultiDteLevels.push({
      bucketKey: spec.key,
      label: spec.label,
      zeroGammaFlip: zFlip.flipPrice !== null ? Number((zFlip.flipPrice * scaleToChart).toFixed(2)) : null,
      callWall: bucketWalls.callWallChart,
      putWall: bucketWalls.putWallChart,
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

  let dominantDteBucket: MultiDteBucketKey | null = null;
  let maxGrossGex = 0;
  for (const b of buckets) {
    if ((b.grossGammaExposureUsd ?? 0) > maxGrossGex) {
      maxGrossGex = b.grossGammaExposureUsd ?? 0;
      dominantDteBucket = b.bucketKey;
    }
  }

  const frontIv = buckets[0]?.oiWeightedIvPct ?? buckets[0]?.volumeWeightedIvPct ?? null;
  const backIv =
    buckets[3]?.oiWeightedIvPct ??
    buckets[2]?.oiWeightedIvPct ??
    buckets[1]?.oiWeightedIvPct ??
    null;
  const macroTermStructureSlopeIvPct =
    frontIv !== null && backIv !== null ? Number((backIv - frontIv).toFixed(2)) : null;

  const hasOptionsGreeks = totalContractsValidIv >= 8 && totalGrossGex > 0;
  const aggFlip =
    hasOptionsGreeks && spotRef
      ? estimateStrikeZeroGammaFlip(globalStrikeNetGex, spotRef)
      : { flipPrice: null, diagnostic: 'No options chain.' };
  const aggregateZeroGammaFlipChartMapped =
    aggFlip.flipPrice !== null ? Number((aggFlip.flipPrice * scaleToChart).toFixed(2)) : null;

  let callWallChart: number | null = null;
  let putWallChart: number | null = null;
  let maxPainChart: number | null = null;
  const strikeProfile: ChartGammaStrikeBar[] = [];

  if (hasOptionsGreeks && spotRef) {
    const walls = selectDistinctCallAndPutWalls(
      globalStrikeCallGex,
      globalStrikePutGex,
      spotRef,
      scaleToChart,
    );
    callWallChart = walls.callWallChart;
    putWallChart = walls.putWallChart;
    maxPainChart = solveExactMaxPain(globalStrikeOi, spotRef, scaleToChart);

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
    modeledLabel: MODELED_GAMMA_LABEL,
    dealerSignConvention: LOCAL_GEX_DEALER_SIGN_CONVENTION,
    dataFetchedAtIso: fetchedIso,
    dataAgeSec,
    isStaleFallback: Boolean(params.isStaleFallback),
    chainDiagnostics: params.chainDiagnostics || [],
    scaleFactorToChart: Number(scaleToChart.toFixed(4)),
    zeroGammaFlip: aggregateZeroGammaFlipChartMapped,
    callWall: callWallChart,
    putWall: putWallChart,
    maxPain: maxPainChart,
    keyMultiDteLevels,
    strikeProfile,
  };

  return {
    hasOptionsGreeks,
    totalContractsValidIv,
    totalNetGex,
    totalGrossGex,
    totalNetDex,
    totalNetCharm,
    totalNetVanna,
    scaleToChart,
    spotRefUsed: spotRef,
    buckets,
    dominantDteBucket,
    macroTermStructureSlopeIvPct,
    aggregateZeroGammaFlipChartMapped,
    gammaChartOverlay,
    diagnostics,
  };
}
