/**
 * @file src/engine/optionsMarketDynamicsEngine.ts
 * @description GDF Options Market Mathematical Intelligence Engine.
 *
 * Evolves GDF's Options Gamma layer into a dynamic, state-space, multi-horizon
 * Options Market Mathematical Model integrating:
 *   1. Extended analytical Black-Scholes / Black-76 Greeks (1st, 2nd, 3rd order)
 *   2. Dynamic multi-expiry GEX structure, sensitivities, and snapshot-to-snapshot migration
 *   3. Implied Volatility surface dynamics (ATM IV, 25Δ skew, butterfly smile, term structure, RV spread)
 *   4. Options & underlying liquidity mechanics (thin vs deep market impact scaling)
 *   5. Bayesian-updated State-Space Model (regimes, positioning belief, Kalman innovation)
 *   6. Scenario-dependent Future Hedging Pressure Estimator (Gamma/Speed/Vanna/Charm channels)
 *   7. Cross-engine GDF intelligence links (Order Flow, Liquidity, Latent Current, Macro Events, Scientific Core)
 *   8. Research-only Multi-Horizon Predictive Contributor with honest NO_RELIABLE_DIRECTIONAL_SIGNAL gating
 *
 * Strictly enforces:
 *   - Zero modification of production forecasts (`productionForecastUnmodified: true`, `researchOnly: true`)
 *   - Strict segregation from `GDF_MATHEMATICAL_GAMMA`
 *   - Zero fabricated options data or ungrounded dealer inventory claims
 */

import type {
  Candle,
  GdfMathematicalGammaTelemetry,
  OptionsContractQuote,
  StructuredMacroEvent,
} from '../contracts/quantContracts.js';
import type {
  CboePublicMarketContext,
  CftcOptionsOnlyPositioningRecord,
  DynamicGammaExposureStructure,
  ExpirationBucketKey,
  ExtendedOptionContractGreeks,
  FreeOptionsDataSourceStatus,
  FutureHedgingPressureEstimate,
  GdfOptionsMarketIntelligenceSnapshot,
  HedgingScenarioPressureRow,
  ImpliedVolatilitySurfaceDynamics,
  OptionsCalculationAuditEntry,
  OptionsCapabilityMaturity,
  OptionsDataHealthReport,
  OptionsExpirationBucketMetrics,
  OptionsFieldAvailabilityRow,
  OptionsGdfCrossEngineInteractions,
  OptionsHorizonPrediction,
  OptionsInstrumentSpec,
  OptionsLiquidityMechanics,
  OptionsMarketStateVector,
  OptionsPredictiveContribution,
  OptionsStateSpaceEstimate,
  OptionsStrikeDynamicProfile,
  OptionsSupportedInstrumentKey,
  PersistedOptionsHistoryEntry,
  PredictiveHorizonKey,
} from '../contracts/optionsIntelligenceContracts.js';
import {
  computeExtendedOptionGreeks,
  findGammaFlipPrice,
} from './optionsGammaIntelligenceEngine.js';
import { evaluateOrderFlowIntelligence } from './orderFlowIntelligence.js';
import { OFFICIAL_STRUCTURED_MACRO_CALENDAR_EVENTS } from '../services/macroCalendarService.js';
import {
  appendPersistedOptionsHistory,
  fetchCboePublicOptionsStats,
  fetchCftcOptionsOnlyPositioningHistory,
  fetchYahooHistoricalDailyBars,
  fetchYahooOptionsChainForInstrument,
  getLatestPriorPersistedSnapshot,
  normalizeSupportedInstrumentKey,
  OPTIONS_INSTRUMENT_REGISTRY,
  probeCmeAndOccAvailability,
} from '../services/optionsMarketDataAcquisition.js';

export const OPTIONS_MARKET_INTELLIGENCE_SCHEMA_VERSION = '2026.12.23-v2.0-OPTIONS-MATHEMATICAL-INTELLIGENCE';

interface EvaluatedContractRow {
  quote: OptionsContractQuote;
  greeks: ExtendedOptionContractGreeks;
  dteDays: number;
  bucket: ExpirationBucketKey;
}

function classifyExpirationBucket(dteDays: number): ExpirationBucketKey {
  if (dteDays <= 1.0) return 'ZERO_DTE';
  if (dteDays <= 2.5) return 'DAILY_1_2D';
  if (dteDays <= 10.5) return 'WEEKLY_3_10D';
  if (dteDays <= 45.5) return 'MONTHLY_11_45D';
  return 'QUARTERLY_46D_PLUS';
}

const BUCKET_LABELS: Record<ExpirationBucketKey, string> = {
  ZERO_DTE: '0DTE (<= 1d)',
  DAILY_1_2D: 'Daily (1–2d)',
  WEEKLY_3_10D: 'Weekly (3–10d)',
  MONTHLY_11_45D: 'Monthly (11–45d)',
  QUARTERLY_46D_PLUS: 'Quarterly / Back (46d+)',
};

const BUCKET_ORDER: ExpirationBucketKey[] = [
  'ZERO_DTE',
  'DAILY_1_2D',
  'WEEKLY_3_10D',
  'MONTHLY_11_45D',
  'QUARTERLY_46D_PLUS',
];

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round2(v: number): number {
  return Number.isFinite(v) ? parseFloat(v.toFixed(2)) : 0;
}

function round4(v: number): number {
  return Number.isFinite(v) ? parseFloat(v.toFixed(4)) : 0;
}

function computeNetConventionGexUnderShift(
  quotes: OptionsContractQuote[],
  spec: OptionsInstrumentSpec,
  spot: number,
  riskFreeRate: number,
  spotMultiplier: number,
  ivShiftDecimal: number,
  daysElapsed: number
): number {
  const shiftedSpot = Math.max(1e-4, spot * spotMultiplier);
  let netGex = 0;
  for (const q of quotes) {
    if (q.openInterest <= 0 || q.ivQuality !== 'OBSERVED_VALID') continue;
    const remT = q.timeToExpiryYears - daysElapsed / 365;
    if (remT <= 1 / (365 * 24)) continue; // Expired after time shift
    const adjIv = Math.max(0.02, Math.min(3.5, q.impliedVolatility + ivShiftDecimal));
    const g = computeExtendedOptionGreeks({
      modelUsed: spec.pricingModel,
      exerciseStyle: spec.exerciseStyle,
      underlyingKind: spec.underlyingKind,
      optionType: q.optionType,
      underlyingPrice: shiftedSpot,
      strike: q.strike,
      timeToExpiryYears: remT,
      riskFreeRate,
      dividendYield: spec.dividendYieldDefault,
      impliedVolatility: adjIv,
      openInterest: q.openInterest,
      multiplier: q.multiplier,
    });
    const sign = q.optionType === 'CALL' ? 1 : -1;
    netGex += sign * g.unsignedGexPer1PctMoveUsd;
  }
  return netGex;
}

/**
 * Exact deterministic Max Pain computation across observed option strikes.
 * Formula: K* = argmin_{K_c} [ sum_{calls} max(0, K_c - K_i)*OI_i*M + sum_{puts} max(0, K_i - K_c)*OI_i*M ]
 * Strictly relies ONLY on observed strike & open interest; returns null when chain has no positive OI.
 */
export function computeOptionsMaxPain(
  quotes: OptionsContractQuote[]
): { maxPainStrike: number | null; totalPayoutAtMinimumUsd: number | null; candidateStrikesEvaluated: number } {
  const active = quotes.filter((q) => Number.isFinite(q.strike) && q.strike > 0 && q.openInterest > 0);
  if (active.length === 0) {
    return { maxPainStrike: null, totalPayoutAtMinimumUsd: null, candidateStrikesEvaluated: 0 };
  }
  const uniqueStrikes = Array.from(new Set(active.map((q) => q.strike))).sort((a, b) => a - b);
  let bestStrike: number | null = null;
  let minPayoutUsd = Number.POSITIVE_INFINITY;

  for (const candidateK of uniqueStrikes) {
    let totalPayout = 0;
    for (const q of active) {
      const intrinsic =
        q.optionType === 'CALL'
          ? Math.max(0, candidateK - q.strike)
          : Math.max(0, q.strike - candidateK);
      if (intrinsic > 0) {
        totalPayout += intrinsic * q.openInterest * q.multiplier;
      }
    }
    if (totalPayout < minPayoutUsd) {
      minPayoutUsd = totalPayout;
      bestStrike = candidateK;
    }
  }

  return {
    maxPainStrike: bestStrike,
    totalPayoutAtMinimumUsd: Number.isFinite(minPayoutUsd) ? round2(minPayoutUsd) : null,
    candidateStrikesEvaluated: uniqueStrikes.length,
  };
}

function buildOptionsDataHealthReport(params: {
  spec: OptionsInstrumentSpec;
  evaluatedAtIso: string;
  allContracts: OptionsContractQuote[];
  validContractsCount: number;
  hasStrikeChain: boolean;
  realizedVolAvailable: boolean;
}): OptionsDataHealthReport {
  const { spec, evaluatedAtIso, allContracts, validContractsCount, hasStrikeChain, realizedVolAvailable } = params;
  const total = allContracts.length;
  const pct = (count: number) => (total > 0 ? round2((count / total) * 100) : 0);

  const strikeCov = pct(allContracts.filter((c) => Number.isFinite(c.strike) && c.strike > 0).length);
  const expCov = pct(allContracts.filter((c) => Boolean(c.expirationIso) && c.timeToExpiryYears > 0).length);
  const bidCov = pct(allContracts.filter((c) => c.bid !== null && Number.isFinite(c.bid)).length);
  const askCov = pct(allContracts.filter((c) => c.ask !== null && Number.isFinite(c.ask)).length);
  const lastCov = pct(allContracts.filter((c) => c.lastPrice !== null && Number.isFinite(c.lastPrice)).length);
  const volCov = pct(allContracts.filter((c) => Number.isFinite(c.volume) && c.volume > 0).length);
  const oiCov = pct(allContracts.filter((c) => Number.isFinite(c.openInterest) && c.openInterest > 0).length);
  const ivCov = pct(allContracts.filter((c) => c.ivQuality === 'OBSERVED_VALID' && c.impliedVolatility >= 0.02).length);
  const localGreekCov = total > 0 && hasStrikeChain ? round2((validContractsCount / total) * 100) : 0;

  const rawSource = spec.yahooOptionsSymbol
    ? `Yahoo Finance Public Options (${spec.yahooOptionsSymbol}, ~15m delayed)`
    : 'Unavailable on free feed (futures options require paid CME license)';
  const localModelSource = `GDF Analytical ${spec.pricingModel} Engine (locally calculated from observed IV/spot/strike/T)`;

  const rawField = (
    fieldName: string,
    category: OptionsFieldAvailabilityRow['category'],
    coverage: number,
    note: string
  ): OptionsFieldAvailabilityRow => ({
    fieldName,
    category,
    status: !hasStrikeChain || coverage === 0 ? 'UNAVAILABLE' : coverage >= 50 ? 'OBSERVED_RAW' : 'PARTIAL',
    coveragePct: hasStrikeChain ? coverage : 0,
    source: rawSource,
    note,
  });

  const localGreekField = (
    fieldName: string,
    category: 'FIRST_ORDER_GREEK' | 'SECOND_ORDER_GREEK',
    note: string
  ): OptionsFieldAvailabilityRow => ({
    fieldName,
    category,
    status: hasStrikeChain && localGreekCov > 0 ? 'CALCULATED_LOCALLY' : 'UNAVAILABLE',
    coveragePct: localGreekCov,
    source: localModelSource,
    note: hasStrikeChain
      ? `Not returned raw by Yahoo public chain; ${note}`
      : 'Cannot compute without active strike-level options chain.',
  });

  const fields: OptionsFieldAvailabilityRow[] = [
    rawField('strike', 'CONTRACT_SPEC', strikeCov, 'Exchange-listed option strike price.'),
    rawField('expiration', 'CONTRACT_SPEC', expCov, 'Contract expiration date and exact year-fraction T.'),
    {
      fieldName: 'contractMultiplier',
      category: 'CONTRACT_SPEC',
      status: hasStrikeChain ? 'OBSERVED_RAW' : 'PARTIAL',
      coveragePct: 100,
      source: 'Instrument Contract Specification Registry',
      note: `Contract multiplier = ${spec.contractMultiplier} (${spec.instrumentIdentity}).`,
    },
    {
      fieldName: 'exerciseAndSettlementStyle',
      category: 'CONTRACT_SPEC',
      status: 'OBSERVED_RAW',
      coveragePct: 100,
      source: 'Instrument Contract Specification Registry',
      note: `${spec.exerciseStyle} exercise, ${spec.underlyingKind} underlying, priced with ${spec.pricingModel}.`,
    },
    rawField('bid', 'MARKET_QUOTE', bidCov, 'Delayed public bid quote.'),
    rawField('ask', 'MARKET_QUOTE', askCov, 'Delayed public ask quote.'),
    rawField('lastPrice', 'MARKET_QUOTE', lastCov, 'Last traded option premium.'),
    rawField('volume', 'MARKET_QUOTE', volCov, 'Intraday/session contract volume (>0 contracts).'),
    rawField('openInterest', 'MARKET_QUOTE', oiCov, 'Prior-session official open interest (>0 contracts).'),
    rawField('impliedVolatility', 'VOLATILITY', ivCov, 'Provider-reported implied volatility filtered for valid bounds.'),
    {
      fieldName: 'historicalVolatility',
      category: 'VOLATILITY',
      status: realizedVolAvailable ? 'CALCULATED_LOCALLY' : 'UNAVAILABLE',
      coveragePct: realizedVolAvailable ? 100 : 0,
      source: 'GDF 20-Day Annualized Realized Volatility (Yahoo Daily OHLCV)',
      note: realizedVolAvailable
        ? 'Locally calculated 20-day close-to-close log-return volatility.'
        : 'Underlying daily history unavailable.',
    },
    localGreekField('delta', 'FIRST_ORDER_GREEK', 'analytically calculated ∂V/∂S.'),
    localGreekField('gamma', 'SECOND_ORDER_GREEK', 'analytically calculated ∂²V/∂S².'),
    localGreekField('theta', 'FIRST_ORDER_GREEK', 'analytically calculated ∂V/∂t per calendar day.'),
    localGreekField('vega', 'FIRST_ORDER_GREEK', 'analytically calculated ∂V/∂σ per +1 vol pt.'),
    localGreekField('rho', 'FIRST_ORDER_GREEK', 'analytically calculated ∂V/∂r per +1% rate.'),
    localGreekField('vanna', 'SECOND_ORDER_GREEK', 'analytically calculated ∂Δ/∂σ per +1 vol pt.'),
    localGreekField('charm', 'SECOND_ORDER_GREEK', 'analytically calculated -∂Δ/∂t per calendar day.'),
    localGreekField('vomma', 'SECOND_ORDER_GREEK', 'analytically calculated ∂²V/∂σ² (Volga).'),
    {
      fieldName: 'dealerPositioningSign',
      category: 'POSITIONING',
      status: 'UNAVAILABLE',
      coveragePct: 0,
      source: 'UNOBSERVED IN PUBLIC MARKET DATA',
      note: 'Public open interest does NOT reveal whether dealers are long or short each strike. GDF models 5 competing scenarios + weekly CFTC Options-Only COT.',
    },
  ];

  const observedRawFieldsCount = fields.filter((f) => f.status === 'OBSERVED_RAW' || f.status === 'PARTIAL').length;
  const locallyCalculatedFieldsCount = fields.filter((f) => f.status === 'CALCULATED_LOCALLY').length;
  const unavailableFieldsCount = fields.filter((f) => f.status === 'UNAVAILABLE').length;
  const totalTrackedFieldsCount = fields.length;
  const overallObservedOrCalculatedCoveragePct = round2(
    ((observedRawFieldsCount + locallyCalculatedFieldsCount) / totalTrackedFieldsCount) * 100
  );

  return {
    instrumentKey: spec.key,
    evaluatedAtIso,
    overallObservedOrCalculatedCoveragePct,
    observedRawFieldsCount,
    locallyCalculatedFieldsCount,
    unavailableFieldsCount,
    totalTrackedFieldsCount,
    providerVsLocalSeparationNote:
      'STRICT SEPARATION: Raw strikes, expiries, bid/ask, last, volume, open interest, and implied volatility come from delayed public exchange feeds; ALL Greeks (Delta, Gamma, Theta, Vega, Rho, Vanna, Charm, Vomma), GEX, DEX, Zero Gamma, and Max Pain are locally calculated by GDF.',
    dealerPositioningExplicitWarning:
      'DEALER POSITIONING UNOBSERVED: Strike-level dealer inventory sign (long vs short) is NOT reported by any free public options feed. All signed GEX/DEX/hedging figures are explicitly tagged as assumption-based scenarios, never direct observations.',
    fields,
  };
}

export interface EvaluateOptionsMarketDynamicsParams {
  instrumentSpec: OptionsInstrumentSpec;
  spotPrice: number | null;
  referenceGoldSpotUsd?: number | null;
  contracts: OptionsContractQuote[];
  expirationsAvailableCount: number;
  expirationsIngestedCount: number;
  dataSources: FreeOptionsDataSourceStatus[];
  riskFreeRate?: number;
  realizedVol20dAnnualizedPct?: number | null;
  underlyingDailyDollarVolumeUsd?: number | null;
  underlyingCandles?: Candle[];
  cftcOptionsPositioningLatest?: CftcOptionsOnlyPositioningRecord | null;
  cboeMarketContext?: CboePublicMarketContext | null;
  priorPersistedSnapshot?: PersistedOptionsHistoryEntry | null;
  mathematicalGammaTelemetry?: GdfMathematicalGammaTelemetry | null;
  macroEvents?: StructuredMacroEvent[];
  historicalArchiveCount?: number;
  nowMs?: number;
}

/**
 * Pure deterministic core of the Options Market Mathematical Model.
 * Operates strictly on passed verified inputs with zero network or disk side effects.
 */
export function evaluateOptionsMarketDynamics(
  params: EvaluateOptionsMarketDynamicsParams
): GdfOptionsMarketIntelligenceSnapshot {
  const nowMs = params.nowMs ?? Date.now();
  const evaluatedAtIso = new Date(nowMs).toISOString();
  const spec = params.instrumentSpec;
  const r = params.riskFreeRate ?? 0.043;
  const spot = params.spotPrice && params.spotPrice > 0 ? params.spotPrice : null;

  const validQuotes = params.contracts.filter(
    (c) => c.openInterest > 0 && c.ivQuality === 'OBSERVED_VALID' && c.impliedVolatility >= 0.02
  );
  const filteredCount = Math.max(0, params.contracts.length - validQuotes.length);

  // Macro events within next 72 hours (upcoming high-impact events)
  const macroList = params.macroEvents ?? OFFICIAL_STRUCTURED_MACRO_CALENDAR_EVENTS;
  const nowSec = Math.floor(nowMs / 1000);
  const upcomingHighImpact = macroList
    .filter((ev) => ev.importance === 'HIGH' && ev.scheduledTimestampSec >= nowSec - 3600 && ev.scheduledTimestampSec <= nowSec + 72 * 3600)
    .sort((a, b) => a.scheduledTimestampSec - b.scheduledTimestampSec);
  const nearestMacroEvent = upcomingHighImpact[0] || null;

  // Evaluate extended analytical Greeks across all valid contracts
  const evaluatedRows: EvaluatedContractRow[] = [];
  if (spot !== null) {
    for (const q of validQuotes) {
      const greeks = computeExtendedOptionGreeks({
        modelUsed: spec.pricingModel,
        exerciseStyle: spec.exerciseStyle,
        underlyingKind: spec.underlyingKind,
        optionType: q.optionType,
        underlyingPrice: spot,
        strike: q.strike,
        timeToExpiryYears: q.timeToExpiryYears,
        riskFreeRate: r,
        dividendYield: spec.dividendYieldDefault,
        impliedVolatility: q.impliedVolatility,
        openInterest: q.openInterest,
        multiplier: q.multiplier,
      });
      const dteDays = q.timeToExpiryYears * 365;
      evaluatedRows.push({
        quote: q,
        greeks,
        dteDays,
        bucket: classifyExpirationBucket(dteDays),
      });
    }
  }

  const hasStrikeChain = spot !== null && evaluatedRows.length >= 5;

  // ============================================================================
  // 1. Dynamic Gamma Exposure Structure, Expiration Buckets & Strike Profiles
  // ============================================================================
  const bucketMap = new Map<ExpirationBucketKey, EvaluatedContractRow[]>();
  for (const bk of BUCKET_ORDER) bucketMap.set(bk, []);

  const strikeMap = new Map<
    number,
    {
      callOi: number;
      putOi: number;
      callVol: number;
      putVol: number;
      grossGex: number;
      netConvGex: number;
      netInvGex: number;
      netVanna: number;
      netCharm: number;
      spreads: number[];
      callIvs: number[];
      putIvs: number[];
      callGex: number;
      putGex: number;
    }
  >();

  let grossGexTotal = 0;
  let netConvGexTotal = 0;
  let netInvGexTotal = 0;
  let posGammaConc = 0;
  let negGammaConc = 0;
  let netDeltaTotal = 0;
  let netVannaTotal = 0;
  let netCharmTotal = 0;
  let netColorTotal = 0;
  let netSpeedTotal = 0;
  let totalValidOi = 0;
  let totalValidVol = 0;
  const allSpreadsPct: number[] = [];

  for (const row of evaluatedRows) {
    const { quote, greeks, bucket } = row;
    bucketMap.get(bucket)!.push(row);

    const convSign = quote.optionType === 'CALL' ? 1 : -1;
    const gex1Pct = greeks.unsignedGexPer1PctMoveUsd;
    const convGex = convSign * gex1Pct;
    const invGex = -convSign * gex1Pct;

    // Signed convention exposures for Delta, Vanna, Charm, Color, Speed (dealer = +1 on calls, -1 on puts)
    const multS = quote.openInterest * quote.multiplier * (spot ?? 0);
    const dS1Pct = (spot ?? 0) * 0.01;
    const signedDeltaUsd = convSign * greeks.delta * multS;
    const signedVannaUsd = convSign * greeks.vannaPer1VolPt * multS;
    const signedCharmUsd = convSign * greeks.charmPerDay * multS;
    const signedColorUsd = convSign * greeks.colorPerDay * multS * dS1Pct;
    const signedSpeedUsd = convSign * 0.5 * greeks.speed * multS * dS1Pct * dS1Pct;

    grossGexTotal += gex1Pct;
    netConvGexTotal += convGex;
    netInvGexTotal += invGex;
    if (convGex >= 0) posGammaConc += convGex;
    else negGammaConc += Math.abs(convGex);

    netDeltaTotal += signedDeltaUsd;
    netVannaTotal += signedVannaUsd;
    netCharmTotal += signedCharmUsd;
    netColorTotal += signedColorUsd;
    netSpeedTotal += signedSpeedUsd;
    totalValidOi += quote.openInterest;
    totalValidVol += quote.volume;

    let spreadPct: number | null = null;
    if (quote.bid !== null && quote.ask !== null && quote.ask > quote.bid && quote.ask > 0) {
      const mid = 0.5 * (quote.bid + quote.ask);
      if (mid > 0.02) {
        spreadPct = ((quote.ask - quote.bid) / mid) * 100;
        if (spreadPct <= 100) allSpreadsPct.push(spreadPct);
      }
    }

    const st = strikeMap.get(quote.strike) || {
      callOi: 0,
      putOi: 0,
      callVol: 0,
      putVol: 0,
      grossGex: 0,
      netConvGex: 0,
      netInvGex: 0,
      netVanna: 0,
      netCharm: 0,
      spreads: [],
      callIvs: [],
      putIvs: [],
      callGex: 0,
      putGex: 0,
    };
    st.grossGex += gex1Pct;
    st.netConvGex += convGex;
    st.netInvGex += invGex;
    st.netVanna += signedVannaUsd;
    st.netCharm += signedCharmUsd;
    if (spreadPct !== null) st.spreads.push(spreadPct);
    if (quote.optionType === 'CALL') {
      st.callOi += quote.openInterest;
      st.callVol += quote.volume;
      st.callIvs.push(quote.impliedVolatility * 100);
      st.callGex += gex1Pct;
    } else {
      st.putOi += quote.openInterest;
      st.putVol += quote.volume;
      st.putIvs.push(quote.impliedVolatility * 100);
      st.putGex += gex1Pct;
    }
    strikeMap.set(quote.strike, st);
  }

  const expirationBuckets: OptionsExpirationBucketMetrics[] = BUCKET_ORDER.map((bk) => {
    const rows = bucketMap.get(bk) || [];
    let bOi = 0;
    let bVol = 0;
    let cOi = 0;
    let pOi = 0;
    let bGross = 0;
    let bNet = 0;
    let bVanna = 0;
    let bCharm = 0;
    const dtes: number[] = [];
    for (const rRow of rows) {
      const convSign = rRow.quote.optionType === 'CALL' ? 1 : -1;
      const multS = rRow.quote.openInterest * rRow.quote.multiplier * (spot ?? 0);
      bOi += rRow.quote.openInterest;
      bVol += rRow.quote.volume;
      if (rRow.quote.optionType === 'CALL') cOi += rRow.quote.openInterest;
      else pOi += rRow.quote.openInterest;
      bGross += rRow.greeks.unsignedGexPer1PctMoveUsd;
      bNet += convSign * rRow.greeks.unsignedGexPer1PctMoveUsd;
      bVanna += convSign * rRow.greeks.vannaPer1VolPt * multS;
      bCharm += convSign * rRow.greeks.charmPerDay * multS;
      dtes.push(rRow.dteDays);
    }
    const sharePct = grossGexTotal > 0 ? (bGross / grossGexTotal) * 100 : 0;
    const medDte = median(dtes);
    return {
      bucket: bk,
      label: BUCKET_LABELS[bk],
      contractCount: rows.length,
      totalOpenInterest: bOi,
      totalVolume: bVol,
      callOpenInterest: cOi,
      putOpenInterest: pOi,
      grossGexPer1PctUsd: round2(bGross),
      netConventionGexPer1PctUsd: round2(bNet),
      netVannaPer1VolPtUsd: round2(bVanna),
      netCharmPerDayUsd: round2(bCharm),
      shareOfTotalGrossGexPct: round2(sharePct),
      medianDteDays: medDte !== null ? round2(medDte) : null,
    };
  });

  const strikeEntries = Array.from(strikeMap.entries());
  const strikeProfile: OptionsStrikeDynamicProfile[] = strikeEntries
    .sort((a, b) => b[1].grossGex - a[1].grossGex)
    .slice(0, 12)
    .map(([strike, st]) => ({
      strike,
      distanceFromSpotPct: spot ? round2(((strike - spot) / spot) * 100) : 0,
      callOpenInterest: st.callOi,
      putOpenInterest: st.putOi,
      callVolume: st.callVol,
      putVolume: st.putVol,
      grossGexPer1PctUsd: round2(st.grossGex),
      netConventionGexPer1PctUsd: round2(st.netConvGex),
      netInvertedGexPer1PctUsd: round2(st.netInvGex),
      netVannaPer1VolPtUsd: round2(st.netVanna),
      netCharmPerDayUsd: round2(st.netCharm),
      avgBidAskSpreadPct: st.spreads.length > 0 ? round2(st.spreads.reduce((a, b) => a + b, 0) / st.spreads.length) : null,
      callIvPct: st.callIvs.length > 0 ? round2(median(st.callIvs)!) : null,
      putIvPct: st.putIvs.length > 0 ? round2(median(st.putIvs)!) : null,
      dominantPolarity:
        st.callGex > st.putGex * 1.25
          ? 'CALL_WALL_CONCENTRATION'
          : st.putGex > st.callGex * 1.25
          ? 'PUT_WALL_CONCENTRATION'
          : 'BALANCED_STRIKE',
    }));

  // Call Wall (largest call GEX above/at spot) & Put Wall (largest put GEX below/at spot)
  let callWallStrike: number | null = null;
  let maxCallWallGex = -1;
  let putWallStrike: number | null = null;
  let maxPutWallGex = -1;
  for (const [strike, st] of strikeEntries) {
    if (spot !== null && strike >= spot * 0.99 && st.callGex > maxCallWallGex) {
      maxCallWallGex = st.callGex;
      callWallStrike = strike;
    }
    if (spot !== null && strike <= spot * 1.01 && st.putGex > maxPutWallGex) {
      maxPutWallGex = st.putGex;
      putWallStrike = strike;
    }
  }

  const gammaFlipPrice = hasStrikeChain
    ? findGammaFlipPrice(validQuotes, spot!, r, 0, 1, -1, spec.pricingModel)
    : null;
  const zeroGammaPrice = gammaFlipPrice;

  const maxPainResult = hasStrikeChain
    ? computeOptionsMaxPain(validQuotes)
    : { maxPainStrike: null, totalPayoutAtMinimumUsd: null, candidateStrikesEvaluated: 0 };

  const netDexSharesEquivalent =
    hasStrikeChain && spot !== null && spot > 0 ? round2(netDeltaTotal / spot) : null;

  // Dynamic GEX sensitivities (spot +1%, IV +5v, 1d time decay)
  let gammaSensSpotPct: number | null = null;
  let gammaSensIvPct: number | null = null;
  let gammaSensTime1dPct: number | null = null;
  if (hasStrikeChain && grossGexTotal > 1e-3) {
    const denom = Math.max(Math.abs(netConvGexTotal), grossGexTotal * 0.1);
    const gSpotUp = computeNetConventionGexUnderShift(validQuotes, spec, spot!, r, 1.01, 0, 0);
    const gIvUp = computeNetConventionGexUnderShift(validQuotes, spec, spot!, r, 1.0, 0.05, 0);
    const gTime1d = computeNetConventionGexUnderShift(validQuotes, spec, spot!, r, 1.0, 0, 1);
    gammaSensSpotPct = round2(((gSpotUp - netConvGexTotal) / denom) * 100);
    gammaSensIvPct = round2(((gIvUp - netConvGexTotal) / denom) * 100);
    gammaSensTime1dPct = round2(((gTime1d - netConvGexTotal) / denom) * 100);
  }

  // Gamma migration vs prior persisted snapshot
  const prior = params.priorPersistedSnapshot ?? null;
  const netGexChangeUsd =
    hasStrikeChain && prior && prior.netConventionGexPer1PctUsd !== null
      ? round2(netConvGexTotal - prior.netConventionGexPer1PctUsd)
      : null;
  const grossGexChangePct =
    hasStrikeChain && prior && prior.grossGexPer1PctUsd && prior.grossGexPer1PctUsd > 0
      ? round2(((grossGexTotal - prior.grossGexPer1PctUsd) / prior.grossGexPer1PctUsd) * 100)
      : null;
  const gammaFlipShiftPrice =
    gammaFlipPrice !== null && prior && prior.gammaFlipPrice !== null
      ? round2(gammaFlipPrice - prior.gammaFlipPrice)
      : null;
  const callWallShiftPrice =
    callWallStrike !== null && prior && prior.callWallStrike !== null
      ? round2(callWallStrike - prior.callWallStrike)
      : null;
  const putWallShiftPrice =
    putWallStrike !== null && prior && prior.putWallStrike !== null
      ? round2(putWallStrike - prior.putWallStrike)
      : null;

  const mult = spec.contractMultiplier;
  const convAssumption =
    'Standard convention (+1 Calls, -1 Puts); competing Inverted / Long-All / Short-All / Mixed scenarios computed separately because dealer inventory sign is unobserved.';

  const calculationAuditMetadata: OptionsCalculationAuditEntry[] = [
    {
      metricId: 'NET_GEX',
      metricName: 'Net Gamma Exposure (Net GEX per +1% move)',
      formula: 'Σ_i sign_i * Γ_i * OI_i * M * S^2 * 0.01',
      inputsSummary: `S=${spot ?? 'N/A'}, M=${mult}, r=${r}, validContracts=${evaluatedRows.length}`,
      units: 'USD per +1% underlying move',
      underlyingPrice: spot,
      multiplier: mult,
      positioningAssumption: convAssumption,
      provenanceClassification: hasStrikeChain ? 'HYPOTHESIS_OR_INFERRED' : 'UNAVAILABLE',
      confidenceAndLimitations: 'Sign depends on assumed dealer inventory; gross magnitude is positioning-agnostic.',
    },
    {
      metricId: 'GAMMA_BY_STRIKE',
      metricName: 'Gamma Exposure by Strike',
      formula: 'GEX(K) = Σ_{i: K_i=K} sign_i * Γ_i * OI_i * M * S^2 * 0.01',
      inputsSummary: `${strikeEntries.length} unique strikes evaluated; top 12 returned`,
      units: 'USD per +1% move per strike',
      underlyingPrice: spot,
      multiplier: mult,
      positioningAssumption: 'Both unsigned Gross GEX and Convention/Inverted Net GEX reported per strike.',
      provenanceClassification: hasStrikeChain ? 'CALCULATED_LOCAL' : 'UNAVAILABLE',
      confidenceAndLimitations: 'Based on ~15m delayed public OI and locally computed analytical Gamma.',
    },
    {
      metricId: 'GAMMA_BY_EXPIRATION',
      metricName: 'Gamma Exposure by Expiration Bucket',
      formula: 'GEX(bucket) = Σ_{i ∈ bucket} Γ_i * OI_i * M * S^2 * 0.01',
      inputsSummary: 'Buckets: 0DTE, 1–2D, Weekly 3–10D, Monthly 11–45D, Quarterly 46D+',
      units: 'USD per +1% move & % share of Gross GEX',
      underlyingPrice: spot,
      multiplier: mult,
      positioningAssumption: 'Both Gross and Convention Net GEX reported per expiration bucket.',
      provenanceClassification: hasStrikeChain ? 'CALCULATED_LOCAL' : 'UNAVAILABLE',
      confidenceAndLimitations: 'Ingests up to 6 multi-horizon expirations from public free chain.',
    },
    {
      metricId: 'ZERO_GAMMA',
      metricName: 'Zero Gamma Level',
      formula: 'S* such that NetGEX_convention(S*) = 0 via bracketing & bisection',
      inputsSummary: `Bracketed around spot S=${spot ?? 'N/A'} across valid chain`,
      units: 'Underlying price (USD)',
      underlyingPrice: spot,
      multiplier: mult,
      positioningAssumption: 'Convention (+1 Calls, -1 Puts); shifts if actual dealer sign differs.',
      provenanceClassification: zeroGammaPrice !== null ? 'HYPOTHESIS_OR_INFERRED' : 'UNAVAILABLE',
      confidenceAndLimitations: 'Null if Net GEX does not cross zero within ±35% of spot.',
    },
    {
      metricId: 'GAMMA_FLIP',
      metricName: 'Gamma Flip Level',
      formula: 'Regime transition boundary where NetGEX(S) changes sign (identically S* = Zero Gamma)',
      inputsSummary: `Zero crossing S*=${gammaFlipPrice ?? 'N/A'}`,
      units: 'Underlying price (USD)',
      underlyingPrice: spot,
      multiplier: mult,
      positioningAssumption: convAssumption,
      provenanceClassification: gammaFlipPrice !== null ? 'HYPOTHESIS_OR_INFERRED' : 'UNAVAILABLE',
      confidenceAndLimitations: 'Sensitive to dealer positioning assumption and OI staleness.',
    },
    {
      metricId: 'CALL_WALL',
      metricName: 'Call Wall Strike',
      formula: 'argmax_{K >= 0.99*S} Σ_{calls at K} Γ_i * OI_i * M * S^2 * 0.01',
      inputsSummary: `Evaluated across ${strikeEntries.length} strikes; Call Wall=${callWallStrike ?? 'N/A'}`,
      units: 'Strike price (USD)',
      underlyingPrice: spot,
      multiplier: mult,
      positioningAssumption: 'Unsigned Call Gamma concentration (positioning-agnostic magnitude).',
      provenanceClassification: callWallStrike !== null ? 'CALCULATED_LOCAL' : 'UNAVAILABLE',
      confidenceAndLimitations: 'Highlights highest call gamma strike, not guaranteed resistance.',
    },
    {
      metricId: 'PUT_WALL',
      metricName: 'Put Wall Strike',
      formula: 'argmax_{K <= 1.01*S} Σ_{puts at K} Γ_i * OI_i * M * S^2 * 0.01',
      inputsSummary: `Evaluated across ${strikeEntries.length} strikes; Put Wall=${putWallStrike ?? 'N/A'}`,
      units: 'Strike price (USD)',
      underlyingPrice: spot,
      multiplier: mult,
      positioningAssumption: 'Unsigned Put Gamma concentration (positioning-agnostic magnitude).',
      provenanceClassification: putWallStrike !== null ? 'CALCULATED_LOCAL' : 'UNAVAILABLE',
      confidenceAndLimitations: 'Highlights highest put gamma strike, not guaranteed support.',
    },
    {
      metricId: 'MAX_PAIN',
      metricName: 'Max Pain Strike',
      formula: 'argmin_{K_c} [ Σ_{calls} max(0, K_c - K_i)*OI_i*M + Σ_{puts} max(0, K_i - K_c)*OI_i*M ]',
      inputsSummary: `Evaluated ${maxPainResult.candidateStrikesEvaluated} candidate strikes; Max Pain=${maxPainResult.maxPainStrike ?? 'N/A'}`,
      units: 'Strike price (USD) & minimum total intrinsic payout (USD)',
      underlyingPrice: spot,
      multiplier: mult,
      positioningAssumption: 'Positioning-agnostic settlement payout minimization across observed OI.',
      provenanceClassification: maxPainResult.maxPainStrike !== null ? 'CALCULATED_LOCAL' : 'UNAVAILABLE',
      confidenceAndLimitations: 'Purely arithmetic OI payoff minimum; NOT a deterministic price magnet.',
    },
    {
      metricId: 'DELTA_EXPOSURE_DEX',
      metricName: 'Delta Exposure (DEX)',
      formula: 'NetDEX_USD = Σ_i sign_i * Δ_i * OI_i * M * S; NetDEX_Shares = NetDEX_USD / S',
      inputsSummary: `NetDEX_USD=${hasStrikeChain ? round2(netDeltaTotal) : 'N/A'}, SharesEq=${netDexSharesEquivalent ?? 'N/A'}`,
      units: 'USD notional & underlying shares/contracts equivalent',
      underlyingPrice: spot,
      multiplier: mult,
      positioningAssumption: convAssumption,
      provenanceClassification: hasStrikeChain ? 'HYPOTHESIS_OR_INFERRED' : 'UNAVAILABLE',
      confidenceAndLimitations: 'Sign requires assumed dealer inventory; unhedged raw delta differs from delta-hedged dealer book.',
    },
    {
      metricId: 'VANNA_EXPOSURE',
      metricName: 'Vanna Exposure (∂Δ/∂σ)',
      formula: 'NetVanna = Σ_i sign_i * (∂Δ_i/∂σ * 0.01) * OI_i * M * S',
      inputsSummary: `Scaled per +1 implied volatility point (+0.01)`,
      units: 'USD delta change per +1 vol pt',
      underlyingPrice: spot,
      multiplier: mult,
      positioningAssumption: convAssumption,
      provenanceClassification: hasStrikeChain ? 'HYPOTHESIS_OR_INFERRED' : 'UNAVAILABLE',
      confidenceAndLimitations: 'Second-order Black-Scholes/Black-76 analytical derivative; sensitive to skew & dealer sign.',
    },
    {
      metricId: 'CHARM_EXPOSURE',
      metricName: 'Charm Exposure (-∂Δ/∂t)',
      formula: 'NetCharm = Σ_i sign_i * (-∂Δ_i/∂t * 1/365) * OI_i * M * S',
      inputsSummary: 'Scaled per 1 calendar day passage of time',
      units: 'USD delta drift per calendar day',
      underlyingPrice: spot,
      multiplier: mult,
      positioningAssumption: convAssumption,
      provenanceClassification: hasStrikeChain ? 'HYPOTHESIS_OR_INFERRED' : 'UNAVAILABLE',
      confidenceAndLimitations: 'Accelerates sharply near 0DTE/weekly expirations.',
    },
    {
      metricId: 'IV_SKEW_AND_TERM',
      metricName: 'IV Skew (25Δ) & Term Structure Slope',
      formula: 'Skew25D = IV(Put 25Δ) - IV(Call 25Δ); TermSlope = ATM_IV(Back) - ATM_IV(Front)',
      inputsSummary: `Observed provider IV filtered across ${evaluatedRows.length} valid contracts`,
      units: 'Implied volatility points (%)',
      underlyingPrice: spot,
      multiplier: mult,
      positioningAssumption: 'Positioning-agnostic market-implied surface metric.',
      provenanceClassification: hasStrikeChain ? 'CALCULATED_LOCAL' : 'UNAVAILABLE',
      confidenceAndLimitations: 'Derived from delayed public IV quotes; thin far-OTM strikes filtered out.',
    },
    {
      metricId: 'GAMMA_CONCENTRATION_HHI',
      metricName: 'Strike Gamma Concentration (HHI)',
      formula: 'HHI = Σ_K (GrossGEX(K) / TotalGrossGEX)^2',
      inputsSummary: `Computed across ${strikeEntries.length} strikes`,
      units: 'Dimensionless index [0, 1]',
      underlyingPrice: spot,
      multiplier: mult,
      positioningAssumption: 'Positioning-agnostic concentration index.',
      provenanceClassification: hasStrikeChain ? 'CALCULATED_LOCAL' : 'UNAVAILABLE',
      confidenceAndLimitations: 'Higher HHI implies gamma clustered on fewer strikes.',
    },
    {
      metricId: 'EXPIRATION_GAMMA_CHANGES',
      metricName: 'Expiration-Related Gamma Roll & 1-Day Decay Sensitivity',
      formula: 'ΔNetGEX(t+1d) = NetGEX(T - 1/365) - NetGEX(T), dropping expired contracts',
      inputsSummary: 'Full chain re-valuation after 1 calendar day decay',
      units: '% change in Net GEX & USD Color per day',
      underlyingPrice: spot,
      multiplier: mult,
      positioningAssumption: convAssumption,
      provenanceClassification: hasStrikeChain ? 'CALCULATED_LOCAL' : 'UNAVAILABLE',
      confidenceAndLimitations: 'Assumes constant OI and IV during 1-day roll.',
    },
    {
      metricId: 'DEALER_POSITIONING_SCENARIOS',
      metricName: '5-Scenario Dealer Positioning & Bayesian Belief Weighting',
      formula: 'E[ΔH] = Σ_{s=1..5} w_s(CFTC, Flow) * ΔH_s(ΔS, Δσ, Δt)',
      inputsSummary: 'Scenarios: Convention, Inverted, Long-All, Short-All, Mixed 25%',
      units: 'USD hedging demand & scenario disagreement std (USD)',
      underlyingPrice: spot,
      multiplier: mult,
      positioningAssumption: 'Explicit multi-scenario epistemic uncertainty — direct dealer sign is UNAVAILABLE.',
      provenanceClassification: hasStrikeChain ? 'STATISTICAL_ESTIMATE' : 'UNAVAILABLE',
      confidenceAndLimitations: 'Strictly research-only; never claims observed dealer inventory.',
    },
  ];

  const dynamicGammaStructure: DynamicGammaExposureStructure = {
    status: hasStrikeChain
      ? 'AVAILABLE'
      : params.cftcOptionsPositioningLatest
      ? 'POSITIONING_ONLY_NO_STRIKE_CHAIN'
      : 'UNAVAILABLE',
    netConventionGexPer1PctUsd: hasStrikeChain ? round2(netConvGexTotal) : null,
    netInvertedGexPer1PctUsd: hasStrikeChain ? round2(netInvGexTotal) : null,
    grossGexPer1PctUsd: hasStrikeChain ? round2(grossGexTotal) : null,
    positiveGammaConcentrationUsd: hasStrikeChain ? round2(posGammaConc) : null,
    negativeGammaConcentrationUsd: hasStrikeChain ? round2(negGammaConc) : null,
    gammaFlipPrice,
    zeroGammaPrice,
    maxPainStrike: maxPainResult.maxPainStrike,
    maxPainTotalPayoutAtMinimumUsd: maxPainResult.totalPayoutAtMinimumUsd,
    callWallStrike,
    putWallStrike,
    netDeltaExposureUsd: hasStrikeChain ? round2(netDeltaTotal) : null,
    netDexSharesEquivalent,
    netVannaPer1VolPtUsd: hasStrikeChain ? round2(netVannaTotal) : null,
    netCharmPerDayUsd: hasStrikeChain ? round2(netCharmTotal) : null,
    netColorPerDayGexUsd: hasStrikeChain ? round2(netColorTotal) : null,
    netSpeedPer1PctSqUsd: hasStrikeChain ? round2(netSpeedTotal) : null,
    gammaSensitivityToSpotPct: gammaSensSpotPct,
    gammaSensitivityToIvPct: gammaSensIvPct,
    gammaSensitivityToTime1dPct: gammaSensTime1dPct,
    gammaMigrationFromPriorSnapshot: {
      priorSnapshotTimestampIso: prior?.timestampIso ?? null,
      netGexChangeUsd,
      grossGexChangePct,
      gammaFlipShiftPrice,
      callWallShiftPrice,
      putWallShiftPrice,
      migrationSummaryEn: prior
        ? hasStrikeChain
          ? `Compared vs ${prior.timestampIso}: Net GEX Δ=${netGexChangeUsd !== null ? '$' + netGexChangeUsd.toLocaleString() : 'N/A'}, Gross GEX Δ=${grossGexChangePct ?? 'N/A'}%, Flip shift=${gammaFlipShiftPrice ?? 'N/A'}, Call Wall shift=${callWallShiftPrice ?? 'N/A'}, Put Wall shift=${putWallShiftPrice ?? 'N/A'}.`
          : 'Prior snapshot archived; strike-level chain unavailable for futures without CME license.'
        : 'Baseline snapshot recorded; Gamma migration activates automatically on subsequent snapshots.',
    },
    strikeProfile,
    expirationBuckets,
    calculationAuditMetadata,
  };

  // ============================================================================
  // 2. Implied Volatility Surface Dynamics
  // ============================================================================
  let atmIvPct: number | null = null;
  let frontExpiryAtmIvPct: number | null = null;
  let backExpiryAtmIvPct: number | null = null;
  let put25DeltaIvPct: number | null = null;
  let call25DeltaIvPct: number | null = null;
  let putCallMedianIvSpreadPct: number | null = null;

  if (hasStrikeChain && spot !== null) {
    // Group by expirationIso sorted ascending
    const byExp = new Map<string, EvaluatedContractRow[]>();
    for (const row of evaluatedRows) {
      const list = byExp.get(row.quote.expirationIso) || [];
      list.push(row);
      byExp.set(row.quote.expirationIso, list);
    }
    const sortedExpKeys = Array.from(byExp.keys()).sort();

    const extractAtmIvForRows = (rows: EvaluatedContractRow[]): number | null => {
      const nearAtm = [...rows]
        .sort((a, b) => Math.abs(a.quote.strike - spot) - Math.abs(b.quote.strike - spot))
        .slice(0, 4)
        .map((rRow) => rRow.quote.impliedVolatility * 100);
      return median(nearAtm);
    };

    const frontRows = sortedExpKeys.length > 0 ? byExp.get(sortedExpKeys[0]) || [] : [];
    const backRows = sortedExpKeys.length > 1 ? byExp.get(sortedExpKeys[sortedExpKeys.length - 1]) || [] : [];
    frontExpiryAtmIvPct = extractAtmIvForRows(frontRows);
    backExpiryAtmIvPct = backRows.length > 0 ? extractAtmIvForRows(backRows) : null;

    // Overall ATM IV from near-term to monthly rows (prefer 7–45 DTE if available, else all)
    const coreRows = evaluatedRows.filter((rRow) => rRow.dteDays >= 5 && rRow.dteDays <= 45);
    const ivSurfaceRows = coreRows.length >= 10 ? coreRows : evaluatedRows;
    atmIvPct = extractAtmIvForRows(ivSurfaceRows);

    // 25-Delta Put and Call IV
    const putsNear25 = ivSurfaceRows
      .filter((rRow) => rRow.quote.optionType === 'PUT' && Math.abs(Math.abs(rRow.greeks.delta) - 0.25) <= 0.12)
      .sort((a, b) => Math.abs(Math.abs(a.greeks.delta) - 0.25) - Math.abs(Math.abs(b.greeks.delta) - 0.25))
      .slice(0, 3);
    const callsNear25 = ivSurfaceRows
      .filter((rRow) => rRow.quote.optionType === 'CALL' && Math.abs(Math.abs(rRow.greeks.delta) - 0.25) <= 0.12)
      .sort((a, b) => Math.abs(Math.abs(a.greeks.delta) - 0.25) - Math.abs(Math.abs(b.greeks.delta) - 0.25))
      .slice(0, 3);

    put25DeltaIvPct = putsNear25.length > 0 ? median(putsNear25.map((x) => x.quote.impliedVolatility * 100)) : null;
    call25DeltaIvPct = callsNear25.length > 0 ? median(callsNear25.map((x) => x.quote.impliedVolatility * 100)) : null;

    const allPutIv = median(ivSurfaceRows.filter((x) => x.quote.optionType === 'PUT').map((x) => x.quote.impliedVolatility * 100));
    const allCallIv = median(ivSurfaceRows.filter((x) => x.quote.optionType === 'CALL').map((x) => x.quote.impliedVolatility * 100));
    if (allPutIv !== null && allCallIv !== null) {
      putCallMedianIvSpreadPct = round2(allPutIv - allCallIv);
    }
  }

  const termStructureSlopePct =
    frontExpiryAtmIvPct !== null && backExpiryAtmIvPct !== null
      ? round2(backExpiryAtmIvPct - frontExpiryAtmIvPct)
      : null;
  const termStructureRegime: ImpliedVolatilitySurfaceDynamics['termStructureRegime'] =
    termStructureSlopePct === null
      ? 'UNAVAILABLE'
      : termStructureSlopePct > 0.75
      ? 'CONTANGO'
      : termStructureSlopePct < -0.75
      ? 'BACKWARDATION'
      : 'FLAT';

  const skew25DeltaPct =
    put25DeltaIvPct !== null && call25DeltaIvPct !== null ? round2(put25DeltaIvPct - call25DeltaIvPct) : null;
  const smileCurvatureButterflyPct =
    put25DeltaIvPct !== null && call25DeltaIvPct !== null && atmIvPct !== null
      ? round2(0.5 * (put25DeltaIvPct + call25DeltaIvPct) - atmIvPct)
      : null;

  const rv20 = params.realizedVol20dAnnualizedPct ?? null;
  const ivMinusRv = atmIvPct !== null && rv20 !== null ? round2(atmIvPct - rv20) : null;
  const ivToRvRatio = atmIvPct !== null && rv20 !== null && rv20 > 0 ? round4(atmIvPct / rv20) : null;

  const ivDeformVel =
    atmIvPct !== null && prior && prior.atmIvPct !== null ? round2(atmIvPct - prior.atmIvPct) : null;
  const skewDeformDelta =
    skew25DeltaPct !== null && prior && prior.skew25DeltaPct !== null ? round2(skew25DeltaPct - prior.skew25DeltaPct) : null;

  const ivSurfaceDynamics: ImpliedVolatilitySurfaceDynamics = {
    status: hasStrikeChain && atmIvPct !== null ? 'AVAILABLE' : 'UNAVAILABLE',
    atmIvPct: atmIvPct !== null ? round2(atmIvPct) : null,
    frontExpiryAtmIvPct: frontExpiryAtmIvPct !== null ? round2(frontExpiryAtmIvPct) : null,
    backExpiryAtmIvPct: backExpiryAtmIvPct !== null ? round2(backExpiryAtmIvPct) : null,
    termStructureSlopePct,
    termStructureRegime,
    put25DeltaIvPct: put25DeltaIvPct !== null ? round2(put25DeltaIvPct) : null,
    call25DeltaIvPct: call25DeltaIvPct !== null ? round2(call25DeltaIvPct) : null,
    skew25DeltaPct,
    smileCurvatureButterflyPct,
    putCallMedianIvSpreadPct,
    realizedVol20dAnnualizedPct: rv20,
    ivMinusRealizedVolPct: ivMinusRv,
    ivToRealizedVolRatio: ivToRvRatio,
    ivSurfaceDeformationVelocityPct: ivDeformVel,
    skewDeformationDeltaPct: skewDeformDelta,
    eventVolatilityContextEn: nearestMacroEvent
      ? `Upcoming high-impact event within 72h: ${nearestMacroEvent.eventName} (${nearestMacroEvent.scheduledTimeUtc}). Front-expiry IV term structure (${termStructureRegime}) reflects event-variance pricing.`
      : termStructureRegime === 'BACKWARDATION'
      ? 'Front-expiry IV exceeds back-expiry IV (term backwardation), signaling elevated near-term stress or event risk.'
      : termStructureRegime === 'CONTANGO'
      ? 'Normal upward-sloping IV term structure (contango) with no imminent scheduled high-impact macro catalyst in the 72h window.'
      : 'IV surface term structure unavailable or flat.',
  };

  // ============================================================================
  // 3. Options & Underlying Liquidity Mechanics (Thin vs Deep Market Scaling)
  // ============================================================================
  let strikeConcentrationHhi: number | null = null;
  if (hasStrikeChain && grossGexTotal > 0) {
    let hhi = 0;
    for (const [, st] of strikeEntries) {
      const share = st.grossGex / grossGexTotal;
      hhi += share * share;
    }
    strikeConcentrationHhi = round4(clamp(hhi, 0, 1));
  }

  const nearExpiryGross = expirationBuckets
    .filter((b) => b.bucket === 'ZERO_DTE' || b.bucket === 'DAILY_1_2D' || b.bucket === 'WEEKLY_3_10D')
    .reduce((a, b) => a + b.grossGexPer1PctUsd, 0);
  const nearExpirySharePct = hasStrikeChain && grossGexTotal > 0 ? round2((nearExpiryGross / grossGexTotal) * 100) : null;
  const medianSpreadPct = median(allSpreadsPct);
  const turnoverRatio = totalValidOi > 0 ? round4(totalValidVol / totalValidOi) : null;

  let optionsLiquidityScore: number | null = null;
  if (hasStrikeChain) {
    const oiFactor = clamp(Math.log10(Math.max(10, totalValidOi)) / 6, 0, 1);
    const spreadFactor = medianSpreadPct !== null ? clamp(1 - medianSpreadPct / 25, 0.1, 1) : 0.5;
    const turnoverFactor = turnoverRatio !== null ? clamp(turnoverRatio / 0.35, 0.15, 1) : 0.4;
    optionsLiquidityScore = round4(0.45 * oiFactor + 0.35 * spreadFactor + 0.2 * turnoverFactor);
  }

  // Underlying daily and intraday bar dollar volume
  const dailyAdvUsd = params.underlyingDailyDollarVolumeUsd ?? null;
  const candles = params.underlyingCandles ?? [];
  let barDollarVolUsd: number | null = null;
  if (candles.length >= 5) {
    const recentBars = candles.slice(-20).filter((c) => c.volume > 0 && c.close > 0);
    if (recentBars.length >= 3) {
      barDollarVolUsd = round2(recentBars.reduce((a, b) => a + b.close * b.volume, 0) / recentBars.length);
    }
  }
  if (barDollarVolUsd === null && dailyAdvUsd !== null) {
    // Approximate 15-min US regular session bar = 1/26 of daily dollar volume
    barDollarVolUsd = round2(dailyAdvUsd / 26);
  }

  const referenceHedgeMagnitudeUsd = hasStrikeChain ? Math.abs(netConvGexTotal) : 0;
  const hedgeToDailyPct =
    hasStrikeChain && dailyAdvUsd && dailyAdvUsd > 0 ? round2((referenceHedgeMagnitudeUsd / dailyAdvUsd) * 100) : null;
  const hedgeToBarPct =
    hasStrikeChain && barDollarVolUsd && barDollarVolUsd > 0
      ? round2((referenceHedgeMagnitudeUsd / barDollarVolUsd) * 100)
      : null;

  const marketDepthSensitivityRegime: OptionsLiquidityMechanics['marketDepthSensitivityRegime'] =
    hedgeToDailyPct === null
      ? 'UNAVAILABLE'
      : hedgeToDailyPct >= 12 || (hedgeToBarPct !== null && hedgeToBarPct >= 180)
      ? 'THIN_MARKET_HIGH_IMPACT'
      : hedgeToDailyPct >= 3 || (hedgeToBarPct !== null && hedgeToBarPct >= 50)
      ? 'MODERATE_IMPACT'
      : 'DEEP_MARKET_LOW_IMPACT';

  const liquidityMechanics: OptionsLiquidityMechanics = {
    status: hasStrikeChain ? 'AVAILABLE' : dailyAdvUsd ? 'PARTIAL' : 'UNAVAILABLE',
    totalValidOpenInterest: totalValidOi,
    totalValidVolume: totalValidVol,
    volumeToOiTurnoverRatio: turnoverRatio,
    strikeConcentrationHhi,
    nearExpiryGrossGexSharePct: nearExpirySharePct,
    medianBidAskSpreadPct: medianSpreadPct !== null ? round2(medianSpreadPct) : null,
    optionsMarketLiquidityScore: optionsLiquidityScore,
    underlyingEstimatedDailyDollarVolumeUsd: dailyAdvUsd,
    underlyingEstimatedBarDollarVolumeUsd: barDollarVolUsd,
    hedgingDemandToDailyLiquidityPct: hedgeToDailyPct,
    hedgingDemandToBarLiquidityPct: hedgeToBarPct,
    marketDepthSensitivityRegime,
    liquidityAssessmentEn:
      marketDepthSensitivityRegime === 'THIN_MARKET_HIGH_IMPACT'
        ? `Estimated 1%-move hedging demand ($${Math.round(referenceHedgeMagnitudeUsd / 1e6)}M) represents ${hedgeToDailyPct}% of 20d underlying ADV — elevated price-impact sensitivity in thinner liquidity.`
        : marketDepthSensitivityRegime === 'MODERATE_IMPACT'
        ? `Estimated 1%-move hedging demand represents ${hedgeToDailyPct}% of 20d underlying ADV — moderate microstructure impact near concentrated strikes.`
        : marketDepthSensitivityRegime === 'DEEP_MARKET_LOW_IMPACT'
        ? `Estimated 1%-move hedging demand represents ${hedgeToDailyPct}% of 20d underlying ADV — deep underlying liquidity absorbs routine rebalancing unless strikes cluster tightly.`
        : 'Strike-level hedging-to-liquidity ratio unavailable without active option chain.',
  };

  // ============================================================================
  // 4. Order Flow & Cross-Engine Context (needed for Bayesian belief update)
  // ============================================================================
  const orderFlow =
    candles.length >= 10
      ? evaluateOrderFlowIntelligence({
          candles,
          instrumentIdentity: spec.instrumentIdentity,
          symbol: spec.yahooUnderlyingSymbol,
          timeframe: '15m',
        })
      : null;

  const ofImbalance = orderFlow ? orderFlow.currentBar.deltaIntensity : null;
  const ofAbsorption = orderFlow ? orderFlow.currentBar.absorptionScore >= 0.6 : false;

  // ============================================================================
  // 5. Options-Market Dynamic State-Space Model (Bayesian Belief + Regimes)
  // ============================================================================
  const cftc = params.cftcOptionsPositioningLatest ?? null;

  // Bayesian Dealer Positioning Belief:
  // Prior: uninformative neutral (mean = 0, std = 0.65) because public OI lacks dealer sign.
  // Likelihood update ONLY from genuine observed evidence:
  //   (a) Official CFTC Dealer / Swap-Dealer Options-Only Net % of Options OI (shrinkage weight 0.35)
  //   (b) Order-flow absorption near high-GEX walls (weak shrinkage weight 0.12)
  let priorMean = 0.0;
  let priorVar = 0.65 * 0.65;
  const evidenceNotes: string[] = [];

  if (cftc && Number.isFinite(cftc.dealerOptionsNetPctOfOptionsOi)) {
    const cftcSignal = clamp(cftc.dealerOptionsNetPctOfOptionsOi / 25, -0.75, 0.75);
    const obsVar = 0.45 * 0.45;
    const postVar = 1 / (1 / priorVar + 1 / obsVar);
    priorMean = postVar * (priorMean / priorVar + cftcSignal / obsVar);
    priorVar = postVar;
    evidenceNotes.push(
      `CFTC ${cftc.contractCode} (${cftc.reportDateIso}) Dealer Options-Only Net=${cftc.dealerOptionsNetPctOfOptionsOi}% of Options OI`
    );
  }

  if (hasStrikeChain && ofAbsorption && netConvGexTotal !== 0) {
    const convDir = netConvGexTotal > 0 ? 0.2 : -0.2;
    const obsVar = 0.7 * 0.7;
    const postVar = 1 / (1 / priorVar + 1 / obsVar);
    priorMean = postVar * (priorMean / priorVar + convDir / obsVar);
    priorVar = postVar;
    evidenceNotes.push('OHLCV order-flow absorption detected near active strike zone');
  }

  const estimatedDealerPositioningBias = round4(clamp(priorMean, -0.85, 0.85));
  const positioningUncertaintyStd = round4(clamp(Math.sqrt(priorVar), 0.25, 0.85));

  // Normalize GEX / Vanna / Charm relative to gross GEX scale
  const gexScale = Math.max(1, grossGexTotal);
  const convGexRatio = hasStrikeChain ? clamp(netConvGexTotal / gexScale, -1, 1) : 0;

  // Posterior-weighted aggregate Gamma regime score:
  // Blends structural call-vs-put balance with Bayesian dealer positioning belief (never overconfident!)
  const aggregateGammaRegimeScore = hasStrikeChain
    ? round4(clamp(0.55 * convGexRatio + 0.45 * estimatedDealerPositioningBias, -1, 1))
    : cftc
    ? round4(clamp(estimatedDealerPositioningBias * 0.6, -1, 1))
    : 0;

  const distToFlipPct =
    spot !== null && gammaFlipPrice !== null ? Math.abs((spot - gammaFlipPrice) / spot) * 100 : null;
  const nearFlipFactor = distToFlipPct !== null ? clamp(1 - distToFlipPct / 2.5, 0, 1) : 0.15;
  const pinFactor =
    hasStrikeChain && nearExpirySharePct !== null && strikeConcentrationHhi !== null
      ? clamp((nearExpirySharePct / 100) * 0.7 + strikeConcentrationHhi * 0.6, 0, 1)
      : 0.05;

  // Softmax-like normalized regime posteriors
  let wPos = Math.max(0.05, 0.3 + 0.55 * Math.max(0, aggregateGammaRegimeScore));
  let wNeg = Math.max(0.05, 0.3 + 0.55 * Math.max(0, -aggregateGammaRegimeScore));
  let wFlip = Math.max(0.05, 0.15 + 0.55 * nearFlipFactor);
  let wPin = Math.max(0.03, 0.08 + 0.5 * pinFactor);
  if (!hasStrikeChain) {
    wPos = 0.28 + 0.2 * Math.max(0, aggregateGammaRegimeScore);
    wNeg = 0.28 + 0.2 * Math.max(0, -aggregateGammaRegimeScore);
    wFlip = 0.24;
    wPin = 0.2;
  }
  const wSum = wPos + wNeg + wFlip + wPin;
  const regimePosteriors = {
    positiveGammaStabilizingProb: round4(wPos / wSum),
    negativeGammaAmplifyingProb: round4(wNeg / wSum),
    gammaFlipTransitionProb: round4(wFlip / wSum),
    expirationPinningProb: round4(wPin / wSum),
  };

  let dominantRegime: OptionsStateSpaceEstimate['dominantRegime'] = 'INDETERMINATE_DATA_OR_SIGN';
  if (hasStrikeChain) {
    const entries: [OptionsStateSpaceEstimate['dominantRegime'], number][] = [
      ['POSITIVE_GAMMA_STABILIZING', regimePosteriors.positiveGammaStabilizingProb],
      ['NEGATIVE_GAMMA_AMPLIFYING', regimePosteriors.negativeGammaAmplifyingProb],
      ['GAMMA_FLIP_TRANSITION', regimePosteriors.gammaFlipTransitionProb],
      ['EXPIRATION_PINNING', regimePosteriors.expirationPinningProb],
    ];
    entries.sort((a, b) => b[1] - a[1]);
    dominantRegime = entries[0][1] >= 0.34 ? entries[0][0] : 'INDETERMINATE_DATA_OR_SIGN';
  }

  // Kalman-style innovation z-score against prior snapshot
  const kalmanInnovationZScore =
    hasStrikeChain && prior && prior.netConventionGexPer1PctUsd !== null && grossGexTotal > 0
      ? round4((netConvGexTotal - prior.netConventionGexPer1PctUsd) / Math.max(grossGexTotal * 0.15, 1))
      : null;

  // Data reliability score [0, 1]
  const dataReliabilityScore = round4(
    (hasStrikeChain ? 0.55 : 0.0) +
      (cftc ? 0.25 : 0.0) +
      (rv20 !== null ? 0.1 : 0.0) +
      (optionsLiquidityScore !== null ? 0.1 * optionsLiquidityScore : 0.0)
  );

  // ============================================================================
  // 6. Future Hedging Pressure Estimator (Continuous Multi-Scenario)
  //    DeltaH(dS, dSigma, dt) = -DealerSign * (GEX_$1 * dS + 0.5*SpeedEX*(dS)^2 + VannaEX*dSigma + CharmEX*dt)
  // ============================================================================
  let futureHedgingPressure: FutureHedgingPressureEstimate;

  if (hasStrikeChain && spot !== null) {
    // 5 positioning scenarios weighted by Bayesian belief
    const bias = estimatedDealerPositioningBias; // [-0.85, +0.85]
    const rawWeights = [
      0.34 + 0.22 * bias, // Convention (+call, -put)
      0.24 - 0.18 * bias, // Inverted (-call, +put)
      0.16 + 0.14 * Math.max(0, bias), // Net Long All (+1, +1)
      0.16 + 0.14 * Math.max(0, -bias), // Net Short All (-1, -1)
      0.1, // Neutral Balanced (0.25, -0.25)
    ].map((w) => Math.max(0.05, w));
    const totalW = rawWeights.reduce((a, b) => a + b, 0);
    const normWeights = rawWeights.map((w) => w / totalW);

    const scenarioConfigs = [
      { id: 'CONVENTION_LONG_CALL_SHORT_PUT', label: 'Dealer Long Calls / Short Puts (Standard Convention)', callS: 1, putS: -1, w: normWeights[0] },
      { id: 'INVERTED_SHORT_CALL_LONG_PUT', label: 'Dealer Short Calls / Long Puts (Inverted Flow)', callS: -1, putS: 1, w: normWeights[1] },
      { id: 'DEALER_LONG_ALL_GAMMA', label: 'Dealer Net Long Gamma (All Strikes)', callS: 1, putS: 1, w: normWeights[2] },
      { id: 'DEALER_SHORT_ALL_GAMMA', label: 'Dealer Net Short Gamma (All Strikes)', callS: -1, putS: -1, w: normWeights[3] },
      { id: 'DAMPED_MIXED_INVENTORY', label: 'Mixed / Partially Hedged Dealer Inventory (25% Net)', callS: 0.25, putS: -0.25, w: normWeights[4] },
    ];

    const dS1Pct = spot * 0.01;
    const scenarioBreakdown: HedgingScenarioPressureRow[] = [];

    let weightedUp1 = 0;
    let weightedDown1 = 0;
    let weightedIvUp3 = 0;
    let weightedTime1d = 0;
    let weightedGammaCh = 0;
    let weightedSpeedCh = 0;
    let weightedVannaCh = 0;
    let weightedCharmCh = 0;

    for (const sc of scenarioConfigs) {
      let scGex1Pct = 0;
      let scSpeed1PctSq = 0;
      let scVanna1Vp = 0;
      let scCharm1d = 0;

      for (const row of evaluatedRows) {
        const sgn = row.quote.optionType === 'CALL' ? sc.callS : sc.putS;
        const multS = row.quote.openInterest * row.quote.multiplier * spot;
        scGex1Pct += sgn * row.greeks.unsignedGexPer1PctMoveUsd;
        scSpeed1PctSq += sgn * 0.5 * row.greeks.speed * multS * dS1Pct * dS1Pct;
        scVanna1Vp += sgn * row.greeks.vannaPer1VolPt * multS;
        scCharm1d += sgn * row.greeks.charmPerDay * multS;
      }

      // Delta-neutralizing hedge trade is OPPOSITE to the change in dealer option delta!
      // On +1% spot move: dDelta = +scGex1Pct + scSpeed1PctSq -> dealer trades -(scGex1Pct + scSpeed1PctSq)
      const hedgeOnSpotUp1 = -(scGex1Pct + scSpeed1PctSq);
      // On -1% spot move: dDelta = -scGex1Pct + scSpeed1PctSq -> dealer trades -(-scGex1Pct + scSpeed1PctSq)
      const hedgeOnSpotDown1 = scGex1Pct - scSpeed1PctSq;
      // On +3 vol pt IV rise: dDelta = 3 * scVanna1Vp -> dealer trades -3 * scVanna1Vp
      const hedgeOnIvUp3 = -(3 * scVanna1Vp);
      // On 1 calendar day passage: dDelta = scCharm1d -> dealer trades -scCharm1d
      const hedgeOnTime1d = -scCharm1d;

      // Near-term unconditional baseline expectation (charm + asymmetric convexity/speed + modest vol mean-reversion)
      const ivMeanRevShockVp = ivMinusRv !== null ? clamp(-0.15 * ivMinusRv, -2.5, 2.5) : 0;
      const netExpected = hedgeOnTime1d - scSpeed1PctSq - ivMeanRevShockVp * scVanna1Vp;

      scenarioBreakdown.push({
        scenarioId: sc.id,
        scenarioLabel: sc.label,
        positioningWeight: round4(sc.w),
        onSpotUp1PctHedgeUsd: round2(hedgeOnSpotUp1),
        onSpotDown1PctHedgeUsd: round2(hedgeOnSpotDown1),
        onIvUp3VolPtsHedgeUsd: round2(hedgeOnIvUp3),
        onTimeDecay1DayHedgeUsd: round2(hedgeOnTime1d),
        netExpectedNearTermHedgeUsd: round2(netExpected),
      });

      weightedUp1 += sc.w * hedgeOnSpotUp1;
      weightedDown1 += sc.w * hedgeOnSpotDown1;
      weightedIvUp3 += sc.w * hedgeOnIvUp3;
      weightedTime1d += sc.w * hedgeOnTime1d;
      weightedGammaCh += sc.w * (-scGex1Pct);
      weightedSpeedCh += sc.w * (-scSpeed1PctSq);
      weightedVannaCh += sc.w * (-ivMeanRevShockVp * scVanna1Vp);
      weightedCharmCh += sc.w * hedgeOnTime1d;
    }

    const expectedNet = weightedCharmCh + weightedSpeedCh + weightedVannaCh;
    const scenarioNets = scenarioBreakdown.map((s) => s.netExpectedNearTermHedgeUsd);
    const meanNet = scenarioBreakdown.reduce((a, b) => a + b.positioningWeight * b.netExpectedNearTermHedgeUsd, 0);
    const varNet = scenarioBreakdown.reduce(
      (a, b) => a + b.positioningWeight * Math.pow(b.netExpectedNearTermHedgeUsd - meanNet, 2),
      0
    );
    const scenarioDisagreementStdUsd = round2(Math.sqrt(Math.max(0, varNet)));

    // Separate buying vs selling potential across ±1% price moves + time/vol shifts
    const candidateFlows = [weightedUp1, weightedDown1, weightedIvUp3, weightedTime1d];
    const potentialBuyingDemandUsd = round2(
      candidateFlows.filter((x) => x > 0).reduce((a, b) => a + b, 0)
    );
    const potentialSellingDemandUsd = round2(
      Math.abs(candidateFlows.filter((x) => x < 0).reduce((a, b) => a + b, 0))
    );

    const stabilizationZones = strikeProfile
      .filter((s) => s.netConventionGexPer1PctUsd > 0)
      .slice(0, 3)
      .map((s) => s.strike);
    const accelerationZones = strikeProfile
      .filter((s) => s.netConventionGexPer1PctUsd < 0)
      .slice(0, 3)
      .map((s) => s.strike);
    const highCharmPinStrikes = [...strikeProfile]
      .sort((a, b) => Math.abs(b.netCharmPerDayUsd) - Math.abs(a.netCharmPerDayUsd))
      .slice(0, 3)
      .map((s) => s.strike);

    const liquidityScaledImpactScore =
      hedgeToDailyPct !== null ? round4(clamp(hedgeToDailyPct / 15, 0.02, 1.0)) : 0.25;
    const positioningAssumptionConfidence = round4(clamp(1 - positioningUncertaintyStd, 0.15, 0.75));

    let expectedDirectionLabel: FutureHedgingPressureEstimate['expectedDirectionLabel'] = 'INDETERMINATE';
    if (weightedUp1 < 0 && weightedDown1 > 0 && Math.abs(weightedUp1) > scenarioDisagreementStdUsd * 0.25) {
      expectedDirectionLabel = 'TWO_SIDED_STABILIZING';
    } else if (weightedUp1 > 0 && weightedDown1 < 0 && Math.abs(weightedUp1) > scenarioDisagreementStdUsd * 0.25) {
      expectedDirectionLabel = 'TWO_SIDED_AMPLIFYING';
    } else if (expectedNet > scenarioDisagreementStdUsd * 0.65) {
      expectedDirectionLabel = 'NET_BUYING_BIAS';
    } else if (expectedNet < -scenarioDisagreementStdUsd * 0.65) {
      expectedDirectionLabel = 'NET_SELLING_BIAS';
    }

    futureHedgingPressure = {
      status: 'ESTIMATED_SCENARIO_DEPENDENT',
      potentialBuyingDemandUsd,
      potentialSellingDemandUsd,
      expectedNetHedgeAdjustmentUsd: round2(expectedNet),
      expectedDirectionLabel,
      componentDecompositionUsd: {
        gammaChannelUsd: round2(weightedGammaCh),
        speedChannelUsd: round2(weightedSpeedCh),
        vannaChannelUsd: round2(weightedVannaCh),
        charmChannelUsd: round2(weightedCharmCh),
      },
      relevantPriceRegions: {
        stabilizationZones,
        accelerationZones,
        gammaFlipZone: gammaFlipPrice,
        highCharmPinStrikes,
      },
      sensitivities: {
        priceMovePlus1PctUsd: round2(weightedUp1),
        priceMoveMinus1PctUsd: round2(weightedDown1),
        ivShiftPlus3VolPtsUsd: round2(weightedIvUp3),
        timeDecay1DayUsd: round2(weightedTime1d),
      },
      liquidityScaledImpactScore,
      positioningAssumptionConfidence,
      scenarioDisagreementStdUsd,
      uncertaintyRangeUsd: [round2(Math.min(...scenarioNets)), round2(Math.max(...scenarioNets))],
      scenarioBreakdown,
      epistemicBoundary: {
        theoreticalHedgeRequirementNote:
          'Exact continuous Black-Scholes/Black-76 delta-hedging Taylor expansion: ΔH = -Sign*(GEX*ΔS + 0.5*SpeedEX*(ΔS)^2 + VannaEX*Δσ + CharmEX*Δt).',
        estimatedDealerDemandNote:
          'Weighted across 5 competing dealer sign scenarios via Bayesian belief; public OI does NOT reveal actual dealer inventory sign.',
        observedUnderlyingTransactionNote:
          'Underlying liquidity depth is measured from real Yahoo 20-day ADV and GDF verified OHLCV bars.',
        actualOrderFlowEvidenceNote:
          orderFlow
            ? `GDF OHLCV order-flow proxy reports deltaIntensity=${orderFlow.currentBar.deltaIntensity}, state=${orderFlow.currentBar.dominantFlowState}. Direct dealer hedge tickets remain UNOBSERVED.`
            : 'Actual dealer hedge executions are UNOBSERVED without private dealer/exchange clearing trade attribution.',
      },
    };
  } else {
    futureHedgingPressure = {
      status: 'UNAVAILABLE',
      potentialBuyingDemandUsd: 0,
      potentialSellingDemandUsd: 0,
      expectedNetHedgeAdjustmentUsd: 0,
      expectedDirectionLabel: 'INDETERMINATE',
      componentDecompositionUsd: { gammaChannelUsd: 0, speedChannelUsd: 0, vannaChannelUsd: 0, charmChannelUsd: 0 },
      relevantPriceRegions: { stabilizationZones: [], accelerationZones: [], gammaFlipZone: null, highCharmPinStrikes: [] },
      sensitivities: { priceMovePlus1PctUsd: 0, priceMoveMinus1PctUsd: 0, ivShiftPlus3VolPtsUsd: 0, timeDecay1DayUsd: 0 },
      liquidityScaledImpactScore: 0,
      positioningAssumptionConfidence: round4(clamp(1 - positioningUncertaintyStd, 0.1, 0.5)),
      scenarioDisagreementStdUsd: 0,
      uncertaintyRangeUsd: [0, 0],
      scenarioBreakdown: [],
      epistemicBoundary: {
        theoreticalHedgeRequirementNote: 'Requires strike-level options chain (unavailable on free feed for futures).',
        estimatedDealerDemandNote: cftc
          ? `CFTC weekly official Options-Only Dealer Net = ${cftc.dealerOptionsOnlyNet.toLocaleString()} contracts (${cftc.dealerOptionsNetPctOfOptionsOi}% of Options OI), but strike-level Gamma is unavailable.`
          : 'No strike-level or CFTC positioning data available.',
        observedUnderlyingTransactionNote: dailyAdvUsd
          ? `20d underlying ADV ≈ $${Math.round(dailyAdvUsd / 1e6)}M.`
          : 'Underlying volume data unavailable.',
        actualOrderFlowEvidenceNote: 'Actual dealer hedge executions are UNOBSERVED.',
      },
    };
  }

  // Build State-Space Vector & Estimate
  const stateVector: OptionsMarketStateVector = {
    timestampIso: evaluatedAtIso,
    instrumentKey: spec.key,
    spotPrice: spot,
    aggregateGammaRegimeScore,
    strikeGammaConcentrationHhi: strikeConcentrationHhi ?? 0,
    estimatedDealerPositioningBias,
    positioningUncertaintyStd,
    deltaExposureNormalized: hasStrikeChain ? round4(clamp(netDeltaTotal / Math.max(gexScale * 10, 1), -5, 5)) : 0,
    vannaExposureNormalized: hasStrikeChain ? round4(clamp(netVannaTotal / Math.max(gexScale, 1), -5, 5)) : 0,
    charmExposureNormalized: hasStrikeChain ? round4(clamp(netCharmTotal / Math.max(gexScale, 1), -5, 5)) : 0,
    ivLevelPct: ivSurfaceDynamics.atmIvPct,
    ivSkew25dPct: ivSurfaceDynamics.skew25DeltaPct,
    ivTermSlopePct: ivSurfaceDynamics.termStructureSlopePct,
    shortExpiryGammaSharePct: nearExpirySharePct ?? 0,
    optionsLiquidityScore: optionsLiquidityScore ?? 0,
    potentialHedgeDemandUsd: round2(
      Math.max(futureHedgingPressure.potentialBuyingDemandUsd, futureHedgingPressure.potentialSellingDemandUsd)
    ),
    underlyingLiquidityRatioPct: hedgeToDailyPct,
    dataReliabilityScore,
  };

  const stateSpaceEstimate: OptionsStateSpaceEstimate = {
    methodologyEn:
      'Structured 14-dimensional options state vector with Bayesian shrinkage update on dealer sign belief (neutral prior updated strictly by official CFTC Dealer Options-Only positioning and OHLCV absorption) + Kalman snapshot innovation.',
    stateVector,
    regimePosteriors,
    dominantRegime,
    kalmanInnovationZScore,
    bayesianPositioningEvidenceSource:
      evidenceNotes.length > 0
        ? evidenceNotes.join(' + ')
        : 'Neutral uninformative prior (0.0 ± 0.65); no direct dealer sign evidence available.',
    stateStabilityNoteEn:
      positioningUncertaintyStd >= 0.55
        ? 'High positioning-sign uncertainty: dealer gamma sign cannot be proven from public OI alone.'
        : 'Moderate positioning-sign uncertainty: informed by official CFTC weekly Options-Only Dealer net positioning, still subject to strike-distribution and intraday basis uncertainty.',
  };

  // ============================================================================
  // 7. Cross-Engine GDF Intelligence Integration
  // ============================================================================
  let aggressiveFlowAlignment: OptionsGdfCrossEngineInteractions['orderFlowInteraction']['aggressiveFlowAlignment'] =
    'NEUTRAL_OR_UNOBSERVED';
  if (orderFlow && hasStrikeChain) {
    const netExp = futureHedgingPressure.expectedNetHedgeAdjustmentUsd;
    if (Math.abs(ofImbalance ?? 0) >= 0.12 && Math.abs(netExp) > futureHedgingPressure.scenarioDisagreementStdUsd * 0.4) {
      aggressiveFlowAlignment = (ofImbalance ?? 0) * netExp > 0 ? 'CONFIRMING' : 'CONTRADICTING';
    }
  }

  const thinnessFactor =
    hedgeToDailyPct !== null ? round4(clamp(hedgeToDailyPct / 8, 0.2, 2.5)) : null;
  const hedgingImpactMultiplier = thinnessFactor !== null ? round4(clamp(0.75 + 0.5 * thinnessFactor, 0.75, 2.25)) : 1.0;

  const mathSpectralRadius = params.mathematicalGammaTelemetry?.uncertainty?.stabilitySpectralRadius ?? null;
  // Strictly isolated explanatory check: never claims residuals ARE dealer hedging!
  const latentResidualExplainedShareEstimate =
    mathSpectralRadius !== null && hasStrikeChain
      ? round4(clamp(0.15 * Math.abs(aggregateGammaRegimeScore) * (1 - positioningUncertaintyStd), 0, 0.25))
      : null;

  const exportedFeatures: Record<string, number | null> = {
    opt_gamma_regime_score: stateVector.aggregateGammaRegimeScore,
    opt_dealer_positioning_bias: stateVector.estimatedDealerPositioningBias,
    opt_positioning_uncertainty_std: stateVector.positioningUncertaintyStd,
    opt_strike_hhi: stateVector.strikeGammaConcentrationHhi,
    opt_short_expiry_gex_share_pct: stateVector.shortExpiryGammaSharePct,
    opt_atm_iv_pct: stateVector.ivLevelPct,
    opt_skew_25d_pct: stateVector.ivSkew25dPct,
    opt_iv_term_slope_pct: stateVector.ivTermSlopePct,
    opt_iv_minus_rv_pct: ivSurfaceDynamics.ivMinusRealizedVolPct,
    opt_vanna_norm: stateVector.vannaExposureNormalized,
    opt_charm_norm: stateVector.charmExposureNormalized,
    opt_hedge_to_adv_pct: stateVector.underlyingLiquidityRatioPct,
    opt_liquidity_impact_score: futureHedgingPressure.liquidityScaledImpactScore,
    opt_cftc_dealer_opt_net_pct: cftc ? cftc.dealerOptionsNetPctOfOptionsOi : null,
    opt_cftc_options_oi_share_pct: cftc ? cftc.optionsShareOfTotalOiPct : null,
  };

  const gdfInteractions: OptionsGdfCrossEngineInteractions = {
    orderFlowInteraction: {
      orderFlowImbalanceScore: ofImbalance,
      aggressiveFlowAlignment,
      absorptionDetected: ofAbsorption,
      summaryEn: orderFlow
        ? `Order Flow (${orderFlow.currentBar.dominantFlowState}, deltaIntensity=${ofImbalance}, absorption=${orderFlow.currentBar.absorptionScore}) is ${aggressiveFlowAlignment} vs estimated options hedging pressure.`
        : 'Intraday underlying candles not supplied; order-flow cross-check inactive.',
    },
    liquidityInteraction: {
      underlyingThinnessFactor: thinnessFactor,
      hedgingImpactMultiplier,
      summaryEn: `Underlying liquidity impact multiplier=${hedgingImpactMultiplier}x (${marketDepthSensitivityRegime}). Same hedging notional creates larger price displacement in thinner sessions.`,
    },
    latentCurrentInteraction: {
      mathematicalGammaSpectralRadius: mathSpectralRadius,
      latentResidualExplainedShareEstimate,
      strictSeparationDisclaimerEn:
        'STRICT ISOLATION: GDF_MATHEMATICAL_GAMMA (latent state-transition matrix) and GDF_OPTIONS_GAMMA (derivatives Greeks) share zero mutable parameters. Unexplained underlying residuals are NEVER automatically attributed to dealer hedging.',
    },
    eventAndNewsInteraction: {
      upcomingHighImpactEventsCount: upcomingHighImpact.length,
      nearestEventLabel: nearestMacroEvent ? `${nearestMacroEvent.eventName} (${nearestMacroEvent.scheduledTimeUtc})` : null,
      ivEventPremiumNoteEn: ivSurfaceDynamics.eventVolatilityContextEn,
    },
    scientificCoreExport: {
      exposedFeatureCount: Object.keys(exportedFeatures).length,
      features: exportedFeatures,
      causalCautionNoteEn:
        'Features exported strictly as candidate research covariates for causal OOS testing; never auto-injected into production forecasts.',
    },
  };

  // ============================================================================
  // 8. Multi-Horizon Predictive Options-Market Contributor (Strictly Research-Only)
  // ============================================================================
  const horizonSpecs: {
    horizon: PredictiveHorizonKey;
    mechanism: string;
    expiryNote: string;
    baseHorizonUncertainty: number;
    directionalWeight: number;
  }[] = [
    {
      horizon: 'INTRADAY_1H',
      mechanism: 'Short-expiry Gamma/Charm pinning & immediate liquidity-scaled dealer delta rebalancing around active strikes.',
      expiryNote:
        nearExpirySharePct !== null && nearExpirySharePct >= 35
          ? `High near-expiry concentration (${nearExpirySharePct}% of gross GEX <= 10 DTE) elevates pinning/acceleration sensitivity.`
          : 'Moderate near-expiry concentration; intraday options effect likely secondary to spot order flow.',
      baseHorizonUncertainty: 0.42,
      directionalWeight: 0.35,
    },
    {
      horizon: 'INTRADAY_4H',
      mechanism: 'Session Gamma flip transition, Vanna volatility-feedback, and Charm drift into US/COMEX close.',
      expiryNote: `Charm 1d drift ≈ $${Math.round(futureHedgingPressure.componentDecompositionUsd.charmChannelUsd / 1e6)}M; Vanna shock (+3v) ≈ $${Math.round(futureHedgingPressure.sensitivities.ivShiftPlus3VolPtsUsd / 1e6)}M.`,
      baseHorizonUncertainty: 0.38,
      directionalWeight: 0.45,
    },
    {
      horizon: 'SWING_1D',
      mechanism: 'Overnight IV-vs-RV compression/expansion (Vanna), 25Δ skew pressure, and call/put wall migration.',
      expiryNote: `IV-RV spread = ${ivMinusRv !== null ? ivMinusRv + 'v' : 'N/A'}, 25Δ Skew = ${skew25DeltaPct !== null ? skew25DeltaPct + 'v' : 'N/A'}.`,
      baseHorizonUncertainty: 0.35,
      directionalWeight: 0.55,
    },
    {
      horizon: 'POSITIONING_5D',
      mechanism: 'Weekly CFTC Official Options-Only Dealer positioning regimes & multi-expiry Gamma migration.',
      expiryNote: cftc
        ? `CFTC ${cftc.contractCode} Options-Only OI=${cftc.optionsOnlyDeltaAdjustedOi.toLocaleString()} (${cftc.optionsShareOfTotalOiPct}% of total OI), Dealer Options Net=${cftc.dealerOptionsNetPctOfOptionsOi}%.`
        : 'Weekly CFTC Options-Only positioning unavailable for this instrument.',
      baseHorizonUncertainty: 0.32,
      directionalWeight: 0.65,
    },
  ];

  const buyScore =
    hasStrikeChain && grossGexTotal > 0
      ? round4(clamp(futureHedgingPressure.potentialBuyingDemandUsd / Math.max(grossGexTotal * 1.5, 1), 0, 1))
      : 0;
  const sellScore =
    hasStrikeChain && grossGexTotal > 0
      ? round4(clamp(futureHedgingPressure.potentialSellingDemandUsd / Math.max(grossGexTotal * 1.5, 1), 0, 1))
      : 0;

  let anyReliableDirectional = false;

  const horizons: OptionsHorizonPrediction[] = horizonSpecs.map((hs) => {
    const isWeeklyCftcOnly = !hasStrikeChain && hs.horizon === 'POSITIONING_5D' && cftc !== null;
    const usable = hasStrikeChain || isWeeklyCftcOnly;

    const uncertainty = round4(
      clamp(
        hs.baseHorizonUncertainty +
          0.45 * positioningUncertaintyStd +
          (usable ? 0 : 0.35) +
          (upcomingHighImpact.length > 0 && hs.horizon !== 'POSITIONING_5D' ? 0.08 : 0),
        0.2,
        0.95
      )
    );
    const confidence = round4(clamp((1 - uncertainty) * dataReliabilityScore, 0.05, 0.72));

    const signalToNoise =
      hasStrikeChain && futureHedgingPressure.scenarioDisagreementStdUsd > 0
        ? Math.abs(futureHedgingPressure.expectedNetHedgeAdjustmentUsd) /
          futureHedgingPressure.scenarioDisagreementStdUsd
        : isWeeklyCftcOnly && cftc
        ? Math.abs(cftc.dealerOptionsNetPctOfOptionsOi) / 20
        : 0;

    // Volatility effect (more reliably inferable structurally than spot direction)
    let volatilityEffect: OptionsHorizonPrediction['volatilityEffect'] = 'UNCERTAIN';
    if (usable && positioningUncertaintyStd < 0.58) {
      if (dominantRegime === 'POSITIVE_GAMMA_STABILIZING' || dominantRegime === 'EXPIRATION_PINNING') {
        volatilityEffect = 'DAMPING';
      } else if (dominantRegime === 'NEGATIVE_GAMMA_AMPLIFYING') {
        volatilityEffect = 'AMPLIFYING';
      } else {
        volatilityEffect = 'NEUTRAL';
      }
    }

    // Strict honesty gate: NEVER emit a directional claim when sign uncertainty is high or S/N is weak!
    let expectedDirection: OptionsHorizonPrediction['expectedDirection'] = 'NO_RELIABLE_DIRECTIONAL_SIGNAL';
    if (usable && confidence >= 0.35 && positioningUncertaintyStd <= 0.48 && signalToNoise >= 0.85) {
      if (futureHedgingPressure.expectedDirectionLabel === 'NET_BUYING_BIAS') {
        expectedDirection = 'UPWARD_PRESSURE';
        anyReliableDirectional = true;
      } else if (futureHedgingPressure.expectedDirectionLabel === 'NET_SELLING_BIAS') {
        expectedDirection = 'DOWNWARD_PRESSURE';
        anyReliableDirectional = true;
      } else if (volatilityEffect === 'DAMPING') {
        expectedDirection = 'STABILIZING_MEAN_REVERSION';
      } else if (volatilityEffect === 'AMPLIFYING') {
        expectedDirection = 'VOLATILITY_AMPLIFICATION';
      }
    } else if (usable && confidence >= 0.3 && volatilityEffect === 'DAMPING' && positioningUncertaintyStd <= 0.52) {
      expectedDirection = 'STABILIZING_MEAN_REVERSION';
    } else if (usable && confidence >= 0.3 && volatilityEffect === 'AMPLIFYING' && positioningUncertaintyStd <= 0.52) {
      expectedDirection = 'VOLATILITY_AMPLIFICATION';
    }

    const assumptionSensitivity: OptionsHorizonPrediction['assumptionSensitivity'] =
      positioningUncertaintyStd >= 0.55 ? 'HIGH' : positioningUncertaintyStd >= 0.4 ? 'MODERATE' : 'LOW';

    const maturityStage: OptionsCapabilityMaturity =
      hs.horizon === 'POSITIONING_5D' && cftc
        ? 'RESEARCH_ONLY'
        : hasStrikeChain
        ? 'AWAITING_HISTORICAL_VALIDATION'
        : 'RESEARCH_ONLY';

    return {
      horizon: hs.horizon,
      expectedMechanism: hs.mechanism,
      estimatedMagnitudeScore: round4(
        clamp(
          hs.directionalWeight * futureHedgingPressure.liquidityScaledImpactScore * (usable ? 1 : 0.1),
          0,
          1
        )
      ),
      expectedDirection,
      volatilityEffect,
      potentialBuyingPressureScore: buyScore,
      potentialSellingPressureScore: sellScore,
      stabilizationRegions: futureHedgingPressure.relevantPriceRegions.stabilizationZones,
      accelerationRegions: futureHedgingPressure.relevantPriceRegions.accelerationZones,
      expirationEffectNote: hs.expiryNote,
      liquidityInteractionNote: liquidityMechanics.liquidityAssessmentEn,
      dataQualityScore: dataReliabilityScore,
      assumptionSensitivity,
      confidence,
      uncertainty,
      maturityStage,
    };
  });

  const predictiveContribution: OptionsPredictiveContribution = {
    researchOnly: true,
    productionForecastUnmodified: true,
    promotionStatus: 'RESEARCH_PARALLEL_ONLY_NOT_PROMOTED',
    hasReliableDirectionalSignal: anyReliableDirectional,
    overallSummaryEn: anyReliableDirectional
      ? 'Research-only parallel options signal active with Bayesian positioning evidence; production GDF forecasts remain unmodified.'
      : 'NO_RELIABLE_DIRECTIONAL_SIGNAL: Dealer inventory sign uncertainty or scenario disagreement exceeds strict directional gating threshold. Structural volatility/pinning zones are reported transparently in research mode only.',
    horizons,
  };

  // Maturity classification breakdown (100% honest)
  const maturityBreakdown: GdfOptionsMarketIntelligenceSnapshot['maturityBreakdown'] = [
    {
      capability: 'Analytical Black-Scholes / Black-76 Greeks (1st–3rd order + BAW American Diagnostic)',
      stage: hasStrikeChain ? 'OPERATIONAL_WITH_VERIFIED_DATA' : 'IMPLEMENTED',
      note: hasStrikeChain
        ? `Verified against ${evaluatedRows.length} live ${spec.key} option contracts.`
        : 'Implemented & unit-verified; awaiting strike-level futures chain feed.',
    },
    {
      capability: 'Dynamic Multi-Expiry GEX, IV Surface, & Liquidity Mechanics',
      stage: hasStrikeChain ? 'OPERATIONAL_WITH_VERIFIED_DATA' : 'IMPLEMENTED',
      note: hasStrikeChain
        ? `Live multi-expiry structure across ${params.expirationsIngestedCount} expiries + 20d real ADV/RV.`
        : 'Requires strike-level chain; futures currently use CFTC official weekly Options-Only positioning.',
    },
    {
      capability: 'CFTC Official Weekly Options-Only Positioning (GC 088691 / NQ 209742)',
      stage: cftc ? 'OPERATIONAL_WITH_VERIFIED_DATA' : 'IMPLEMENTED',
      note: cftc
        ? `Live CFTC Combined-minus-Futures positioning ingested through ${cftc.reportDateIso}.`
        : 'Not attached to current snapshot.',
    },
    {
      capability: 'State-Space Model & Scenario-Dependent Future Hedging Pressure',
      stage: 'RESEARCH_ONLY',
      note: 'Operational with live data; remains RESEARCH_ONLY due to unobserved strike-level dealer sign.',
    },
    {
      capability: 'Multi-Horizon Predictive Options Contributor (Parallel Mode)',
      stage: 'AWAITING_HISTORICAL_VALIDATION',
      note: 'Strictly non-mutating (`productionForecastUnmodified: true`); requires statistically significant OOS validation.',
    },
  ];

  const optionsDataHealth = buildOptionsDataHealthReport({
    spec,
    evaluatedAtIso,
    allContracts: params.contracts,
    validContractsCount: evaluatedRows.length,
    hasStrikeChain,
    realizedVolAvailable: rv20 !== null,
  });

  return {
    schemaVersion: OPTIONS_MARKET_INTELLIGENCE_SCHEMA_VERSION,
    evaluatedAtIso,
    instrumentSpec: spec,
    dataSources: params.dataSources,
    spotPrice: spot,
    referenceGoldSpotUsd: params.referenceGoldSpotUsd ?? null,
    contractsValidCount: evaluatedRows.length,
    contractsFilteredCount: filteredCount,
    expirationsIngestedCount: params.expirationsIngestedCount,
    expirationsAvailableCount: params.expirationsAvailableCount,
    dynamicGammaStructure,
    ivSurfaceDynamics,
    liquidityMechanics,
    cftcOptionsPositioningLatest: cftc,
    cboeMarketContext: params.cboeMarketContext ?? null,
    optionsDataHealth,
    stateSpaceEstimate,
    futureHedgingPressure,
    gdfInteractions,
    predictiveContribution,
    historicalArchiveCount: params.historicalArchiveCount ?? 0,
    auditStatus: hasStrikeChain || cftc ? 'PASS' : 'BLOCKED',
    maturityBreakdown,
  };
}

// ============================================================================
// Live Orchestrator (Acquires Free Real Data + Persists Snapshot History)
// ============================================================================
export async function evaluateLiveOptionsMarketIntelligence(params: {
  instrumentKey?: string;
  referenceGoldSpotUsd?: number | null;
  underlyingCandles?: Candle[];
  mathematicalGammaTelemetry?: GdfMathematicalGammaTelemetry | null;
  riskFreeRate?: number;
  forceRefresh?: boolean;
  persistSnapshot?: boolean;
}): Promise<GdfOptionsMarketIntelligenceSnapshot> {
  const key: OptionsSupportedInstrumentKey = normalizeSupportedInstrumentKey(params.instrumentKey);
  const spec = OPTIONS_INSTRUMENT_REGISTRY[key];
  const cftcInstrument: 'GC' | 'NQ' = spec.cftcContractCode === '209742' ? 'NQ' : 'GC';

  const [chainRes, dailyRes, cftcRes, cboeRes, cmeOccStatuses] = await Promise.all([
    fetchYahooOptionsChainForInstrument(key, Boolean(params.forceRefresh)),
    fetchYahooHistoricalDailyBars(spec.yahooUnderlyingSymbol, '6mo', Boolean(params.forceRefresh)),
    fetchCftcOptionsOnlyPositioningHistory(cftcInstrument, 120, Boolean(params.forceRefresh)),
    fetchCboePublicOptionsStats(),
    probeCmeAndOccAvailability(false),
  ]);

  const spotPrice =
    chainRes.spotPrice ??
    (dailyRes.bars.length > 0 ? dailyRes.bars[dailyRes.bars.length - 1].close : null);

  const latestCftc = cftcRes.records.length > 0 ? cftcRes.records[cftcRes.records.length - 1] : null;
  const nowMs = Date.now();
  const priorSnapshot = getLatestPriorPersistedSnapshot(key, nowMs);

  const dataSources: FreeOptionsDataSourceStatus[] = [
    chainRes.sourceStatus,
    cftcRes.sourceStatus,
    cboeRes.sourceStatus,
    dailyRes.sourceStatus,
    ...cmeOccStatuses,
  ];

  const cboeMarketContext: CboePublicMarketContext = {
    fetchedAtIso: cboeRes.fetchedAtIso,
    vixLastClose: cboeRes.vixLastClose,
    vixLastDateIso: cboeRes.vixLastDateIso,
    totalPutCallRatio: cboeRes.totalPutCallRatio,
    equityPutCallRatio: cboeRes.equityPutCallRatio,
    indexPutCallRatio: cboeRes.indexPutCallRatio,
    providerName: cboeRes.sourceStatus.providerName,
    delayDisclosure: cboeRes.sourceStatus.delayDisclosure,
  };

  const snapshot = evaluateOptionsMarketDynamics({
    instrumentSpec: spec,
    spotPrice,
    referenceGoldSpotUsd: params.referenceGoldSpotUsd ?? null,
    contracts: chainRes.contracts,
    expirationsAvailableCount: chainRes.expirationsAvailableCount,
    expirationsIngestedCount: chainRes.expirationsIngestedCount,
    dataSources,
    riskFreeRate: params.riskFreeRate ?? 0.043,
    realizedVol20dAnnualizedPct: dailyRes.realizedVol20dAnnualizedPct,
    underlyingDailyDollarVolumeUsd: dailyRes.avgDailyDollarVolume20dUsd,
    underlyingCandles: params.underlyingCandles,
    cftcOptionsPositioningLatest: latestCftc,
    cboeMarketContext,
    priorPersistedSnapshot: priorSnapshot,
    mathematicalGammaTelemetry: params.mathematicalGammaTelemetry,
    nowMs,
  });

  if (params.persistSnapshot !== false && (snapshot.contractsValidCount > 0 || latestCftc !== null)) {
    const archiveCount = appendPersistedOptionsHistory({
      timestampIso: snapshot.evaluatedAtIso,
      instrumentKey: key,
      spotPrice: snapshot.spotPrice,
      netConventionGexPer1PctUsd: snapshot.dynamicGammaStructure.netConventionGexPer1PctUsd,
      grossGexPer1PctUsd: snapshot.dynamicGammaStructure.grossGexPer1PctUsd,
      gammaFlipPrice: snapshot.dynamicGammaStructure.gammaFlipPrice,
      callWallStrike: snapshot.dynamicGammaStructure.callWallStrike,
      putWallStrike: snapshot.dynamicGammaStructure.putWallStrike,
      atmIvPct: snapshot.ivSurfaceDynamics.atmIvPct,
      skew25DeltaPct: snapshot.ivSurfaceDynamics.skew25DeltaPct,
      netVannaPer1VolPtUsd: snapshot.dynamicGammaStructure.netVannaPer1VolPtUsd,
      netCharmPerDayUsd: snapshot.dynamicGammaStructure.netCharmPerDayUsd,
      dominantRegime: snapshot.stateSpaceEstimate.dominantRegime,
      expectedNetHedgeAdjustmentUsd:
        snapshot.futureHedgingPressure.status === 'ESTIMATED_SCENARIO_DEPENDENT'
          ? snapshot.futureHedgingPressure.expectedNetHedgeAdjustmentUsd
          : null,
      dataReliabilityScore: snapshot.stateSpaceEstimate.stateVector.dataReliabilityScore,
    });
    snapshot.historicalArchiveCount = archiveCount;
  }

  return snapshot;
}
