import type {
  GdfOptionsGammaTelemetry,
  MorseManifoldTelemetry,
  OptionsContractGreeks,
  OptionsContractQuote,
  OptionsDataProvenanceReport,
  OptionsDealerPositioningScenario,
  OptionsGammaSensitivityPoint,
  OptionsGammaStrikeLevel,
} from '../contracts/quantContracts.js';
import {
  markUnifiedDiagnosticsInitialized,
  recordUnifiedDiagnosticEvent,
} from '../services/unifiedDiagnosticsService.js';
import {
  authorizeProviderRequest,
  recordRegistryObservedCall,
} from '../services/freeMarketDataRegistry.js';

/**
 * SYSTEM B — GDF_OPTIONS_GAMMA (Options Greeks & Dealer Gamma Exposure Intelligence Engine)
 *
 * Strictly segregated from GDF_MATHEMATICAL_GAMMA.
 * - Never fabricates options chains, open interest, implied volatility, or dealer positioning.
 * - Strictly separates GLD ETF options proxy (GLD_ETF_OPTIONS_PROXY) from COMEX GC futures options
 *   and PAXG / XAUUSD spot instruments.
 * - Explicitly separates 5 epistemic evidence levels:
 *     1. OBSERVED_OPTIONS_DATA
 *     2. CALCULATED_GREEKS
 *     3. ESTIMATED_DEALER_EXPOSURE (multi-scenario sign assumptions!)
 *     4. INFERRED_HEDGING_PRESSURE (theoretical only)
 *     5. ACTUALLY_OBSERVED_HEDGING_FLOW (unobserved without dealer trade feed)
 */

export const OPTIONS_GAMMA_NAMESPACE = 'GDF_OPTIONS_GAMMA' as const;
export const OPTIONS_GAMMA_SCHEMA_VERSION = '2026.12.18-v1.0-OPTIONS-GAMMA';

// ============================================================================
// Exact Standard Normal PDF & CDF (Abramowitz & Stegun 7.1.26, error < 1.5e-7)
// ============================================================================
export function standardNormalPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

export function standardNormalCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const erf = 1 - poly * Math.exp(-ax * ax);
  return 0.5 * (1 + sign * erf);
}

// ============================================================================
// Exact Analytical Black-Scholes (ETF/Spot) & Black-76 (Futures Options) Greeks
// ============================================================================
export function computeBlackScholesGreeks(params: {
  optionType: 'CALL' | 'PUT';
  spot: number;
  strike: number;
  timeToExpiryYears: number;
  riskFreeRate: number;
  dividendYield?: number;
  impliedVolatility: number;
  openInterest: number;
  multiplier: number;
}): OptionsContractGreeks {
  const S = Math.max(1e-6, params.spot);
  const K = Math.max(1e-6, params.strike);
  const T = Math.max(1e-6, params.timeToExpiryYears);
  const r = params.riskFreeRate;
  const q = params.dividendYield ?? 0;
  const sigma = Math.max(1e-4, Math.min(5.0, params.impliedVolatility));
  const sqrtT = Math.sqrt(T);

  const d1 = (Math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const discR = Math.exp(-r * T);
  const discQ = Math.exp(-q * T);
  const pdfD1 = standardNormalPdf(d1);
  const cdfD1 = standardNormalCdf(d1);
  const cdfD2 = standardNormalCdf(d2);

  let theoreticalPrice: number;
  let delta: number;
  let thetaAnnual: number;

  if (params.optionType === 'CALL') {
    theoreticalPrice = S * discQ * cdfD1 - K * discR * cdfD2;
    delta = discQ * cdfD1;
    thetaAnnual =
      (-S * discQ * pdfD1 * sigma) / (2 * sqrtT) -
      r * K * discR * cdfD2 +
      q * S * discQ * cdfD1;
  } else {
    const cdfNegD1 = standardNormalCdf(-d1);
    const cdfNegD2 = standardNormalCdf(-d2);
    theoreticalPrice = K * discR * cdfNegD2 - S * discQ * cdfNegD1;
    delta = discQ * (cdfD1 - 1);
    thetaAnnual =
      (-S * discQ * pdfD1 * sigma) / (2 * sqrtT) +
      r * K * discR * cdfNegD2 -
      q * S * discQ * cdfNegD1;
  }

  const gamma = (discQ * pdfD1) / (S * sigma * sqrtT);
  const vegaPer1VolPt = (S * discQ * pdfD1 * sqrtT) * 0.01;
  const thetaPerDay = thetaAnnual / 365;

  // Documented GEX convention:
  //   Per 1% spot move:    GEX_1pct = Gamma * OI * Multiplier * S^2 * 0.01
  //   Per $1 spot move:    GEX_$1   = Gamma * OI * Multiplier * S
  const oi = Math.max(0, params.openInterest);
  const mult = Math.max(1, params.multiplier);
  const unsignedGexPer1PctMoveUsd = gamma * oi * mult * S * S * 0.01;
  const unsignedGexPer1DollarMoveUsd = gamma * oi * mult * S;

  return {
    modelUsed: 'BLACK_SCHOLES',
    theoreticalPrice,
    delta,
    gamma,
    vegaPer1VolPt,
    thetaPerDay,
    unsignedGexPer1PctMoveUsd,
    unsignedGexPer1DollarMoveUsd,
  };
}

export function computeBlack76FuturesGreeks(params: {
  optionType: 'CALL' | 'PUT';
  futuresPrice: number;
  strike: number;
  timeToExpiryYears: number;
  riskFreeRate: number;
  impliedVolatility: number;
  openInterest: number;
  multiplier: number;
}): OptionsContractGreeks {
  const F = Math.max(1e-6, params.futuresPrice);
  const K = Math.max(1e-6, params.strike);
  const T = Math.max(1e-6, params.timeToExpiryYears);
  const r = params.riskFreeRate;
  const sigma = Math.max(1e-4, Math.min(5.0, params.impliedVolatility));
  const sqrtT = Math.sqrt(T);

  const d1 = (Math.log(F / K) + 0.5 * sigma * sigma * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const discR = Math.exp(-r * T);
  const pdfD1 = standardNormalPdf(d1);
  const cdfD1 = standardNormalCdf(d1);
  const cdfD2 = standardNormalCdf(d2);

  let theoreticalPrice: number;
  let delta: number;
  let thetaAnnual: number;

  if (params.optionType === 'CALL') {
    theoreticalPrice = discR * (F * cdfD1 - K * cdfD2);
    delta = discR * cdfD1;
    thetaAnnual =
      (-discR * F * pdfD1 * sigma) / (2 * sqrtT) +
      r * theoreticalPrice;
  } else {
    const cdfNegD1 = standardNormalCdf(-d1);
    const cdfNegD2 = standardNormalCdf(-d2);
    theoreticalPrice = discR * (K * cdfNegD2 - F * cdfNegD1);
    delta = discR * (cdfD1 - 1);
    thetaAnnual =
      (-discR * F * pdfD1 * sigma) / (2 * sqrtT) +
      r * theoreticalPrice;
  }

  const gamma = (discR * pdfD1) / (F * sigma * sqrtT);
  const vegaPer1VolPt = discR * F * pdfD1 * sqrtT * 0.01;
  const thetaPerDay = thetaAnnual / 365;

  const oi = Math.max(0, params.openInterest);
  const mult = Math.max(1, params.multiplier);
  const unsignedGexPer1PctMoveUsd = gamma * oi * mult * F * F * 0.01;
  const unsignedGexPer1DollarMoveUsd = gamma * oi * mult * F;

  return {
    modelUsed: 'BLACK_76',
    theoreticalPrice,
    delta,
    gamma,
    vegaPer1VolPt,
    thetaPerDay,
    unsignedGexPer1PctMoveUsd,
    unsignedGexPer1DollarMoveUsd,
  };
}

// ============================================================================
// Extended Analytical Higher-Order Greeks (Black-Scholes & Black-76)
// Delta, Gamma, Vega, Theta, Rho, Vanna, Volga/Vomma, Charm, Color, Speed
// + Barone-Adesi-Whaley (1987) American Early-Exercise Premium Diagnostic
// ============================================================================
function estimateAmericanEarlyExercisePremium(params: {
  optionType: 'CALL' | 'PUT';
  S: number;
  K: number;
  T: number;
  r: number;
  q: number;
  sigma: number;
  europeanPrice: number;
  exerciseStyle: 'EUROPEAN' | 'AMERICAN';
  modelUsed: 'BLACK_SCHOLES' | 'BLACK_76';
}): { premium: number; note: string | null } {
  if (params.exerciseStyle !== 'AMERICAN') {
    return { premium: 0, note: null };
  }
  const { optionType, S, K, T, r, q, sigma, europeanPrice, modelUsed } = params;
  // Intrinsic value bound: American option >= max(European, Intrinsic)
  const intrinsic = optionType === 'CALL' ? Math.max(0, S - K) : Math.max(0, K - S);
  const intrinsicExcess = Math.max(0, intrinsic - europeanPrice);

  // Non-dividend-paying American call on spot ETF (q <= 0) has zero early-exercise premium (Merton theorem)
  if (modelUsed === 'BLACK_SCHOLES' && optionType === 'CALL' && q <= 1e-8) {
    return { premium: intrinsicExcess, note: null };
  }

  // Barone-Adesi-Whaley (1987) quadratic approximation for American put / futures option / dividend call
  const b = modelUsed === 'BLACK_76' ? 0 : r - q;
  const sig2 = sigma * sigma;
  const M = (2 * r) / Math.max(1e-8, sig2);
  const N = (2 * b) / Math.max(1e-8, sig2);
  const Ktau = 1 - Math.exp(-r * T);
  if (Ktau < 1e-7) {
    return { premium: intrinsicExcess, note: null };
  }

  const disc = (N - 1) * (N - 1) + (4 * M) / Ktau;
  if (disc <= 0) {
    return { premium: intrinsicExcess, note: null };
  }

  // For American put: q1 < 0; solve critical boundary S* approximately via 4 Newton iterations
  if (optionType === 'PUT') {
    const q1 = 0.5 * (-(N - 1) - Math.sqrt(disc));
    const q1Inf = 0.5 * (-(N - 1) - Math.sqrt((N - 1) * (N - 1) + 4 * M));
    const sInf = K / (1 - 1 / q1Inf);
    const h1 = (b * T - 2 * sigma * Math.sqrt(T)) * (K / Math.max(1e-6, K - sInf));
    let sStar = sInf + (K - sInf) * Math.exp(h1);
    sStar = Math.max(1e-4, Math.min(K * 0.9999, sStar));

    const sqrtT = Math.sqrt(T);
    for (let iter = 0; iter < 4; iter++) {
      const d1s = (Math.log(sStar / K) + (b + 0.5 * sig2) * T) / (sigma * sqrtT);
      const d2s = d1s - sigma * sqrtT;
      const pEuroS =
        K * Math.exp(-r * T) * standardNormalCdf(-d2s) -
        sStar * Math.exp((b - r) * T) * standardNormalCdf(-d1s);
      const rhs = pEuroS - (1 - Math.exp((b - r) * T) * standardNormalCdf(-d1s)) * (sStar / q1);
      const bi =
        -Math.exp((b - r) * T) * standardNormalCdf(-d1s) * (1 - 1 / q1) -
        (1 + (Math.exp((b - r) * T) * standardNormalPdf(d1s)) / (sigma * sqrtT)) / q1;
      const denom = 1 - bi;
      if (Math.abs(denom) < 1e-8) break;
      const next = (K - rhs + bi * sStar) / denom;
      if (!Number.isFinite(next) || next <= 0 || next >= K) break;
      if (Math.abs(next - sStar) < 1e-5 * K) {
        sStar = next;
        break;
      }
      sStar = next;
    }

    if (S <= sStar) {
      return {
        premium: Math.max(intrinsicExcess, intrinsic - europeanPrice),
        note: `Spot ($${S.toFixed(2)}) is at/below estimated American put early-exercise boundary S*≈$${sStar.toFixed(2)}; delta approaches -1 and charm distorts near early exercise.`,
      };
    }

    const d1Star = (Math.log(sStar / K) + (b + 0.5 * sig2) * T) / (sigma * Math.sqrt(T));
    const A1 = -(sStar / q1) * (1 - Math.exp((b - r) * T) * standardNormalCdf(-d1Star));
    const bawPremium = Math.max(intrinsicExcess, A1 * Math.pow(S / sStar, q1));
    const note =
      bawPremium > 0.01 * europeanPrice && europeanPrice > 0.05
        ? `Estimated American early-exercise premium ≈ $${bawPremium.toFixed(3)} (boundary S*≈$${sStar.toFixed(2)}).`
        : null;
    return { premium: Number.isFinite(bawPremium) ? bawPremium : intrinsicExcess, note };
  }

  return { premium: intrinsicExcess, note: null };
}

export function computeExtendedOptionGreeks(params: {
  modelUsed: 'BLACK_SCHOLES' | 'BLACK_76';
  exerciseStyle: 'EUROPEAN' | 'AMERICAN';
  underlyingKind: 'SPOT_ETF' | 'SPOT_INDEX' | 'FUTURES';
  optionType: 'CALL' | 'PUT';
  underlyingPrice: number;
  strike: number;
  timeToExpiryYears: number;
  riskFreeRate: number;
  dividendYield?: number;
  impliedVolatility: number;
  openInterest: number;
  multiplier: number;
}): import('../contracts/optionsIntelligenceContracts.js').ExtendedOptionContractGreeks {
  const S = Math.max(1e-6, params.underlyingPrice);
  const K = Math.max(1e-6, params.strike);
  const T = Math.max(1e-6, params.timeToExpiryYears);
  const r = params.riskFreeRate;
  const q = params.modelUsed === 'BLACK_76' ? r : (params.dividendYield ?? 0);
  const sigma = Math.max(1e-4, Math.min(5.0, params.impliedVolatility));
  const sqrtT = Math.sqrt(T);
  const b = params.modelUsed === 'BLACK_76' ? 0 : r - q;

  // Unified generalized Black-Scholes / Black-76 parameterization:
  //   Black-Scholes spot/ETF/index: b = r - q, discCarry = exp(-q*T)
  //   Black-76 futures option:      b = 0,     discCarry = exp(-r*T)
  const d1 = (Math.log(S / K) + (b + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const discR = Math.exp(-r * T);
  const discCarry = Math.exp((b - r) * T);
  const pdfD1 = standardNormalPdf(d1);
  const cdfD1 = standardNormalCdf(d1);
  const cdfD2 = standardNormalCdf(d2);
  const cdfNegD1 = standardNormalCdf(-d1);
  const cdfNegD2 = standardNormalCdf(-d2);

  let theoreticalPrice: number;
  let delta: number;
  let thetaAnnual: number;
  let rhoAnnual: number;

  if (params.optionType === 'CALL') {
    theoreticalPrice = S * discCarry * cdfD1 - K * discR * cdfD2;
    delta = discCarry * cdfD1;
    thetaAnnual =
      (-S * discCarry * pdfD1 * sigma) / (2 * sqrtT) -
      (b - r) * S * discCarry * cdfD1 -
      r * K * discR * cdfD2;
    rhoAnnual =
      params.modelUsed === 'BLACK_76'
        ? -T * theoreticalPrice
        : K * T * discR * cdfD2;
  } else {
    theoreticalPrice = K * discR * cdfNegD2 - S * discCarry * cdfNegD1;
    delta = discCarry * (cdfD1 - 1);
    thetaAnnual =
      (-S * discCarry * pdfD1 * sigma) / (2 * sqrtT) +
      (b - r) * S * discCarry * cdfNegD1 +
      r * K * discR * cdfNegD2;
    rhoAnnual =
      params.modelUsed === 'BLACK_76'
        ? -T * theoreticalPrice
        : -K * T * discR * cdfNegD2;
  }

  // Exact analytical 2nd-order Greeks
  const gamma = (discCarry * pdfD1) / (S * sigma * sqrtT);
  const vegaRaw = S * discCarry * pdfD1 * sqrtT; // per +1.00 (100 vol pts)
  const vegaPer1VolPt = vegaRaw * 0.01;
  const thetaPerDay = thetaAnnual / 365;
  const rhoPer1RatePt = rhoAnnual * 0.01;

  // Vanna = d(Delta)/d(sigma) = d(Vega)/dS = -discCarry * phi(d1) * d2 / sigma
  const vannaRaw = (-discCarry * pdfD1 * d2) / sigma;
  const vannaPer1VolPt = vannaRaw * 0.01;

  // Volga / Vomma = d^2(V)/d(sigma)^2 = Vega * d1 * d2 / sigma (scaled per (0.01)^2 = 1e-4)
  const volgaRaw = (vegaRaw * d1 * d2) / sigma;
  const volgaPer1VolPtSq = volgaRaw * 0.0001;

  // Charm = -d(Delta)/dt (calendar-time change in Delta as t increases / T decreases by dT = -dt)
  // Since Delta_call = exp((b-r)*T) * N(d1):
  //   d(Delta_call)/dT = (b-r)*exp((b-r)*T)*N(d1) + exp((b-r)*T)*phi(d1) * (2*b*T - d2*sigma*sqrtT)/(2*T*sigma*sqrtT)
  //   Charm = -d(Delta)/dt = -d(Delta)/d(-T) -> wait: as 1 day passes, T decreases by 1/365:
  //   Delta(T - dt) - Delta(T) = -(dDelta/dT) * dt
  const dDeltaCommon = (discCarry * pdfD1 * (2 * b * T - d2 * sigma * sqrtT)) / (2 * T * sigma * sqrtT);
  const dDeltaCall_dT = (b - r) * discCarry * cdfD1 + dDeltaCommon;
  const dDeltaPut_dT = -(b - r) * discCarry * cdfNegD1 + dDeltaCommon;
  const charmAnnual = params.optionType === 'CALL' ? -dDeltaCall_dT : -dDeltaPut_dT;
  const charmPerDay = charmAnnual / 365;

  // Color = d(Gamma)/dt = -(dGamma/dT) (change in Gamma as 1 calendar day passes, T -> T - dt)
  // Exact analytical derivative:
  //   dGamma/dT = Gamma * [ (b - r) - 1/(2*T) - d1 * (2*b*T - d2*sigma*sqrtT)/(2*T*sigma*sqrtT) ]
  //   dGamma/dt = -dGamma/dT
  const dGamma_dT =
    gamma * ((b - r) - 1 / (2 * T) - (d1 * (2 * b * T - d2 * sigma * sqrtT)) / (2 * T * sigma * sqrtT));
  const colorPerDay = -dGamma_dT / 365;

  // Speed = d(Gamma)/dS = -(Gamma / S) * (d1 / (sigma * sqrtT) + 1)
  const speed = (-gamma / S) * (d1 / (sigma * sqrtT) + 1);

  const americanCheck = estimateAmericanEarlyExercisePremium({
    optionType: params.optionType,
    S,
    K,
    T,
    r,
    q,
    sigma,
    europeanPrice: theoreticalPrice,
    exerciseStyle: params.exerciseStyle,
    modelUsed: params.modelUsed,
  });

  const oi = Math.max(0, params.openInterest);
  const mult = Math.max(1, params.multiplier);
  const dS1Pct = S * 0.01;

  const unsignedDeltaNotionalUsd = Math.abs(delta) * oi * mult * S;
  const unsignedGexPer1PctMoveUsd = gamma * oi * mult * S * dS1Pct;
  const unsignedGexPer1DollarMoveUsd = gamma * oi * mult * S;
  const unsignedVannaNotionalPer1VolPtUsd = Math.abs(vannaPer1VolPt) * oi * mult * S;
  const unsignedCharmNotionalPerDayUsd = Math.abs(charmPerDay) * oi * mult * S;
  const unsignedColorGexPerDayUsd = Math.abs(colorPerDay) * oi * mult * S * dS1Pct;
  const unsignedSpeedNotionalPer1PctSqUsd = 0.5 * Math.abs(speed) * oi * mult * S * dS1Pct * dS1Pct;

  return {
    modelUsed: params.modelUsed,
    exerciseStyle: params.exerciseStyle,
    underlyingKind: params.underlyingKind,
    theoreticalPrice,
    americanEarlyExercisePremiumEstimate: parseFloat(americanCheck.premium.toFixed(6)),
    earlyExerciseBoundaryNote: americanCheck.note,
    delta,
    vegaPer1VolPt,
    thetaPerDay,
    rhoPer1RatePt,
    gamma,
    vannaPer1VolPt,
    volgaPer1VolPtSq,
    charmPerDay,
    colorPerDay,
    speed,
    unsignedDeltaNotionalUsd,
    unsignedGexPer1PctMoveUsd,
    unsignedGexPer1DollarMoveUsd,
    unsignedVannaNotionalPer1VolPtUsd,
    unsignedCharmNotionalPerDayUsd,
    unsignedColorGexPerDayUsd,
    unsignedSpeedNotionalPer1PctSqUsd,
  };
}

// ============================================================================
// Real Live Options Chain Acquisition (Yahoo Finance Crumb+Cookie Session)
// ============================================================================
interface CachedLiveOptionsChain {
  fetchedAtMs: number;
  fetchedAtIso: string;
  provenance: OptionsDataProvenanceReport;
  contracts: OptionsContractQuote[];
  gldSpotPriceUsd: number | null;
}

const OPTIONS_CACHE_TTL_MS = 5 * 60 * 1000; // 5-minute TTL
let cachedLiveOptions: CachedLiveOptionsChain | null = null;

async function fetchYahooCrumbAndCookie(timeoutMs: number = 4500): Promise<{ cookie: string; crumb: string } | null> {
  authorizeProviderRequest('YAHOO_FINANCE_PUBLIC_OPTIONS', 'https://fc.yahoo.com');
  authorizeProviderRequest('YAHOO_FINANCE_PUBLIC_OPTIONS', 'https://query1.finance.yahoo.com/v1/test/getcrumb');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r0 = await fetch('https://fc.yahoo.com', {
      signal: ac.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; GDF-Research/1.0)' },
      redirect: 'manual',
    });
    const setCookies =
      typeof (r0.headers as any).getSetCookie === 'function'
        ? ((r0.headers as any).getSetCookie() as string[])
        : [r0.headers.get('set-cookie') || ''];
    const cookie = setCookies
      .map((c) => c.split(';')[0]?.trim())
      .filter(Boolean)
      .join('; ');
    if (!cookie) return null;

    const r1 = await fetch('https://query1.finance.yahoo.com/v1/test/getcrumb', {
      signal: ac.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; GDF-Research/1.0)',
        Cookie: cookie,
      },
    });
    if (!r1.ok) return null;
    const crumb = (await r1.text()).trim();
    if (!crumb || crumb.includes('<') || crumb.length > 64) return null;
    return { cookie, crumb };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchYahooOptionsJson(
  symbol: string,
  auth: { cookie: string; crumb: string },
  expirationUnixSec?: number,
  timeoutMs: number = 5000
): Promise<{ httpStatus: number; json: any | null; error: string | null }> {
  const dateParam = expirationUnixSec ? `&date=${expirationUnixSec}` : '';
  const url = `https://query1.finance.yahoo.com/v7/finance/options/${encodeURIComponent(
    symbol
  )}?crumb=${encodeURIComponent(auth.crumb)}${dateParam}`;
  authorizeProviderRequest('YAHOO_FINANCE_PUBLIC_OPTIONS', url);
  const startMs = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; GDF-Research/1.0)',
        Accept: 'application/json',
        Cookie: auth.cookie,
      },
    });
    const ct = res.headers.get('content-type') || '';
    const text = await res.text();
    recordRegistryObservedCall({
      url,
      ok: res.ok,
      httpStatus: res.status,
      latencyMs: Date.now() - startMs,
      errorReason: res.ok ? null : `HTTP ${res.status}`,
    });
    if (!res.ok) {
      return { httpStatus: res.status, json: null, error: `HTTP ${res.status} (${ct})` };
    }
    if (!ct.toLowerCase().includes('json') || text.trim().startsWith('<')) {
      return { httpStatus: res.status, json: null, error: `NON_JSON_HTML_RESPONSE (${ct})` };
    }
    return { httpStatus: res.status, json: JSON.parse(text), error: null };
  } catch (err: any) {
    recordRegistryObservedCall({
      url,
      ok: false,
      httpStatus: null,
      latencyMs: Date.now() - startMs,
      errorReason: err?.message || 'Network/timeout error',
    });
    return { httpStatus: 0, json: null, error: err?.message || 'Network/timeout error' };
  } finally {
    clearTimeout(timer);
  }
}

function parseYahooOptionsSide(
  rawList: any[],
  optionType: 'CALL' | 'PUT',
  nowSec: number,
  multiplier: number
): OptionsContractQuote[] {
  if (!Array.isArray(rawList)) return [];
  const parsed: OptionsContractQuote[] = [];
  for (const item of rawList) {
    const strike = Number(item?.strike);
    const expSec = Number(item?.expiration);
    const oi = Number(item?.openInterest ?? 0);
    const vol = Number(item?.volume ?? 0);
    const rawIv = Number(item?.impliedVolatility);
    if (!Number.isFinite(strike) || strike <= 0 || !Number.isFinite(expSec) || expSec <= 0) continue;
    const tYears = Math.max(1 / (365 * 24), (expSec - nowSec) / (365 * 86400));
    const ivValid = Number.isFinite(rawIv) && rawIv >= 0.02 && rawIv <= 3.0;
    parsed.push({
      contractSymbol: String(item?.contractSymbol || `${optionType}_${strike}_${expSec}`),
      optionType,
      strike,
      expirationUnixSec: expSec,
      expirationIso: new Date(expSec * 1000).toISOString().slice(0, 10),
      timeToExpiryYears: tYears,
      openInterest: Number.isFinite(oi) && oi >= 0 ? oi : 0,
      volume: Number.isFinite(vol) && vol >= 0 ? vol : 0,
      impliedVolatility: ivValid ? rawIv : 0,
      bid: Number.isFinite(Number(item?.bid)) ? Number(item.bid) : null,
      ask: Number.isFinite(Number(item?.ask)) ? Number(item.ask) : null,
      lastPrice: Number.isFinite(Number(item?.lastPrice)) ? Number(item.lastPrice) : null,
      multiplier,
      ivQuality: ivValid ? 'OBSERVED_VALID' : 'DISTORTED_OR_FLOOR_CLAMPED',
    });
  }
  return parsed;
}

export async function fetchLiveOptionsChainSnapshot(
  goldSpotReferenceUsd: number | null,
  forceRefresh: boolean = false
): Promise<CachedLiveOptionsChain> {
  const nowMs = Date.now();
  if (!forceRefresh && cachedLiveOptions && nowMs - cachedLiveOptions.fetchedAtMs < OPTIONS_CACHE_TTL_MS) {
    // Update goldSpotReferenceUsd ratio cleanly without re-fetching upstream
    const gldSpot = cachedLiveOptions.gldSpotPriceUsd;
    if (gldSpot && goldSpotReferenceUsd && goldSpotReferenceUsd > 0) {
      cachedLiveOptions.provenance.gldEtfOptionsProxyAvailability.goldSpotReferenceUsd = goldSpotReferenceUsd;
      cachedLiveOptions.provenance.gldEtfOptionsProxyAvailability.goldPerGldShareRatio = parseFloat(
        (goldSpotReferenceUsd / gldSpot).toFixed(5)
      );
    }
    return cachedLiveOptions;
  }

  const fetchedAtIso = new Date(nowMs).toISOString();
  const nowSec = Math.floor(nowMs / 1000);

  const auth = await fetchYahooCrumbAndCookie();
  if (!auth) {
    const prov: OptionsDataProvenanceReport = {
      comexGcOptionsAvailability: {
        status: 'UNAVAILABLE_REQUIRES_CME_LICENSE',
        providerChecked: 'Yahoo Finance Options API (GC=F)',
        httpStatus: null,
        expirationsFound: 0,
        detail: 'Upstream crumb handshake unavailable; COMEX GC futures options require licensed CME Market Data feed.',
      },
      gldEtfOptionsProxyAvailability: {
        status: 'UNAVAILABLE_BLOCKED',
        providerChecked: 'Yahoo Finance Options API (GLD)',
        httpStatus: null,
        fetchedAtIso,
        underlyingSymbol: 'GLD',
        instrumentIdentity: 'GLD_ETF_OPTIONS_PROXY',
        gldSpotPriceUsd: null,
        goldSpotReferenceUsd,
        goldPerGldShareRatio: null,
        expirationsAvailableCount: 0,
        expirationsIngestedCount: 0,
        contractsIngestedCount: 0,
        detail: 'Failed to obtain Yahoo Finance crumb/session cookie; zero options contracts fabricated.',
      },
    };
    recordUnifiedDiagnosticEvent({
      subsystem: 'GDF_OPTIONS_GAMMA',
      severity: 'WARNING',
      errorCode: 'OPTIONS_FEED_AUTH_HANDSHAKE_UNAVAILABLE',
      affectedComponent: 'Yahoo Finance GLD/GC=F Options',
      diagnosticDetails: prov.gldEtfOptionsProxyAvailability.detail,
      recoveryStatus: 'OPEN',
    });
    return { fetchedAtMs: nowMs, fetchedAtIso, provenance: prov, contracts: [], gldSpotPriceUsd: null };
  }

  const [gldFront, gcCheck] = await Promise.all([
    fetchYahooOptionsJson('GLD', auth),
    fetchYahooOptionsJson('GC=F', auth),
  ]);

  const gcRes = gcCheck.json?.optionChain?.result?.[0];
  const gcExps = Array.isArray(gcRes?.expirationDates) ? gcRes.expirationDates.length : 0;

  const comexGcOptionsAvailability: OptionsDataProvenanceReport['comexGcOptionsAvailability'] = {
    status: 'UNAVAILABLE_REQUIRES_CME_LICENSE',
    providerChecked: 'Yahoo Finance Options API (GC=F)',
    httpStatus: gcCheck.httpStatus,
    expirationsFound: gcExps,
    detail:
      gcExps === 0
        ? 'Yahoo Finance returned HTTP 200 with 0 expirations for GC=F. Direct COMEX Gold Futures options require a licensed CME Group / OPRA derivatives feed.'
        : `Yahoo Finance returned ${gcExps} GC=F expirations.`,
  };

  const gldRes = gldFront.json?.optionChain?.result?.[0];
  const gldSpotRaw = Number(gldRes?.quote?.regularMarketPrice);
  const gldSpot = Number.isFinite(gldSpotRaw) && gldSpotRaw > 0 ? gldSpotRaw : null;
  const allExps: number[] = Array.isArray(gldRes?.expirationDates) ? gldRes.expirationDates : [];

  if (!gldFront.json || !gldSpot || allExps.length === 0) {
    const prov: OptionsDataProvenanceReport = {
      comexGcOptionsAvailability,
      gldEtfOptionsProxyAvailability: {
        status: 'UNAVAILABLE_BLOCKED',
        providerChecked: 'Yahoo Finance Options API (GLD)',
        httpStatus: gldFront.httpStatus,
        fetchedAtIso,
        underlyingSymbol: 'GLD',
        instrumentIdentity: 'GLD_ETF_OPTIONS_PROXY',
        gldSpotPriceUsd: gldSpot,
        goldSpotReferenceUsd,
        goldPerGldShareRatio: null,
        expirationsAvailableCount: allExps.length,
        expirationsIngestedCount: 0,
        contractsIngestedCount: 0,
        detail: gldFront.error || 'GLD options chain returned empty payload; zero contracts fabricated.',
      },
    };
    return { fetchedAtMs: nowMs, fetchedAtIso, provenance: prov, contracts: [], gldSpotPriceUsd: null };
  }

  // Ingest front expiration + next 2 near-term expirations (3 expirations total for realistic gamma profile)
  const frontOpt = gldRes?.options?.[0] || {};
  const contracts: OptionsContractQuote[] = [
    ...parseYahooOptionsSide(frontOpt.calls || [], 'CALL', nowSec, 100),
    ...parseYahooOptionsSide(frontOpt.puts || [], 'PUT', nowSec, 100),
  ];
  let ingestedExps = 1;

  const additionalExps = allExps.slice(1, 3);
  if (additionalExps.length > 0) {
    const extraResults = await Promise.all(
      additionalExps.map((exp) => fetchYahooOptionsJson('GLD', auth, exp, 4500))
    );
    for (const er of extraResults) {
      const eo = er.json?.optionChain?.result?.[0]?.options?.[0];
      if (eo) {
        contracts.push(
          ...parseYahooOptionsSide(eo.calls || [], 'CALL', nowSec, 100),
          ...parseYahooOptionsSide(eo.puts || [], 'PUT', nowSec, 100)
        );
        ingestedExps++;
      }
    }
  }

  const ratio =
    goldSpotReferenceUsd && goldSpotReferenceUsd > 0 ? parseFloat((goldSpotReferenceUsd / gldSpot).toFixed(5)) : null;

  const provenance: OptionsDataProvenanceReport = {
    comexGcOptionsAvailability,
    gldEtfOptionsProxyAvailability: {
      status: 'LIVE_VERIFIED_PROXY',
      providerChecked: 'Yahoo Finance Options API (GLD · SPDR Gold Shares ETF)',
      httpStatus: gldFront.httpStatus,
      fetchedAtIso,
      underlyingSymbol: 'GLD',
      instrumentIdentity: 'GLD_ETF_OPTIONS_PROXY',
      gldSpotPriceUsd: gldSpot,
      goldSpotReferenceUsd,
      goldPerGldShareRatio: ratio,
      expirationsAvailableCount: allExps.length,
      expirationsIngestedCount: ingestedExps,
      contractsIngestedCount: contracts.length,
      detail: `Ingested ${contracts.length} live timestamped GLD ETF option contracts across ${ingestedExps}/${allExps.length} near-term expirations (strictly segregated as GLD_ETF_OPTIONS_PROXY).`,
    },
  };

  cachedLiveOptions = {
    fetchedAtMs: nowMs,
    fetchedAtIso,
    provenance,
    contracts,
    gldSpotPriceUsd: gldSpot,
  };
  return cachedLiveOptions;
}

// ============================================================================
// Pure Deterministic Options Gamma & Multi-Scenario GEX Computation Engine
// ============================================================================
function computeScenarioNetGexAtSpot(
  contracts: OptionsContractQuote[],
  underlyingSpot: number,
  riskFreeRate: number,
  ivShiftDecimal: number,
  callSign: number,
  putSign: number,
  modelType: 'BLACK_SCHOLES' | 'BLACK_76' = 'BLACK_SCHOLES'
): { netGex: number; callGex: number; putGex: number; unsignedTotal: number } {
  let callGex = 0;
  let putGex = 0;
  let unsignedTotal = 0;

  for (const c of contracts) {
    if (c.openInterest <= 0 || c.ivQuality !== 'OBSERVED_VALID') continue;
    const adjIv = Math.max(0.02, c.impliedVolatility + ivShiftDecimal);
    const g =
      modelType === 'BLACK_76'
        ? computeBlack76FuturesGreeks({
            optionType: c.optionType,
            futuresPrice: underlyingSpot,
            strike: c.strike,
            timeToExpiryYears: c.timeToExpiryYears,
            riskFreeRate,
            impliedVolatility: adjIv,
            openInterest: c.openInterest,
            multiplier: c.multiplier,
          })
        : computeBlackScholesGreeks({
            optionType: c.optionType,
            spot: underlyingSpot,
            strike: c.strike,
            timeToExpiryYears: c.timeToExpiryYears,
            riskFreeRate,
            dividendYield: 0,
            impliedVolatility: adjIv,
            openInterest: c.openInterest,
            multiplier: c.multiplier,
          });

    unsignedTotal += g.unsignedGexPer1PctMoveUsd;
    if (c.optionType === 'CALL') {
      callGex += callSign * g.unsignedGexPer1PctMoveUsd;
    } else {
      putGex += putSign * g.unsignedGexPer1PctMoveUsd;
    }
  }
  return { netGex: callGex + putGex, callGex, putGex, unsignedTotal };
}

export function findGammaFlipPrice(
  contracts: OptionsContractQuote[],
  underlyingSpot: number,
  riskFreeRate: number,
  ivShiftDecimal: number,
  callSign: number,
  putSign: number,
  modelType: 'BLACK_SCHOLES' | 'BLACK_76' = 'BLACK_SCHOLES'
): number | null {
  if (callSign === putSign) return null; // All same sign -> no zero-crossing possible
  const lo = underlyingSpot * 0.85;
  const hi = underlyingSpot * 1.15;
  const steps = 30;
  let prevPrice = lo;
  let prevVal = computeScenarioNetGexAtSpot(contracts, lo, riskFreeRate, ivShiftDecimal, callSign, putSign, modelType).netGex;

  for (let i = 1; i <= steps; i++) {
    const p = lo + ((hi - lo) * i) / steps;
    const val = computeScenarioNetGexAtSpot(contracts, p, riskFreeRate, ivShiftDecimal, callSign, putSign, modelType).netGex;
    if (prevVal === 0) return parseFloat(prevPrice.toFixed(2));
    if ((prevVal < 0 && val > 0) || (prevVal > 0 && val < 0)) {
      const frac = Math.abs(prevVal) / Math.max(1e-12, Math.abs(prevVal) + Math.abs(val));
      return parseFloat((prevPrice + frac * (p - prevPrice)).toFixed(2));
    }
    prevPrice = p;
    prevVal = val;
  }
  return null;
}

export function evaluateOptionsGammaOnContracts(params: {
  contracts: OptionsContractQuote[];
  underlyingSpot: number;
  goldSpotReferenceUsd: number | null;
  riskFreeRate: number;
  instrumentIdentity: 'GLD_ETF_OPTIONS_PROXY' | 'COMEX_GC_OPTIONS';
  referenceSpotInstrumentIdentity: string;
  provenance: OptionsDataProvenanceReport;
  legacyMorseManifold?: MorseManifoldTelemetry | null;
}): GdfOptionsGammaTelemetry {
  const evaluatedAtIso = new Date().toISOString();
  const modelType: 'BLACK_SCHOLES' | 'BLACK_76' =
    params.instrumentIdentity === 'COMEX_GC_OPTIONS' ? 'BLACK_76' : 'BLACK_SCHOLES';
  const ratio =
    params.instrumentIdentity === 'COMEX_GC_OPTIONS'
      ? 1.0
      : params.goldSpotReferenceUsd && params.underlyingSpot > 0
      ? params.goldSpotReferenceUsd / params.underlyingSpot
      : 10.0;

  const validContracts = params.contracts.filter((c) => c.openInterest > 0 && c.ivQuality === 'OBSERVED_VALID');
  const distortedOrZeroIvCount = params.contracts.length - validContracts.length;

  const legacyWalls = (params.legacyMorseManifold?.gammaWalls || []).map((w) => ({
    price: w.price,
    polarity: w.polarity,
    amplitude: w.amplitude,
    widthSigma: w.widthSigma,
  }));

  if (validContracts.length < 5) {
    return buildBlockedOptionsGammaTelemetry({
      evaluatedAtIso,
      referenceSpotInstrumentIdentity: params.referenceSpotInstrumentIdentity,
      provenance: params.provenance,
      legacyWalls,
      reason: `Insufficient valid options contracts with non-zero OI and valid IV (${validContracts.length} < 5).`,
    });
  }

  // Evaluate 5 explicit dealer positioning scenarios (never assuming a single sign convention!)
  const scenarioDefs: {
    scenarioId: OptionsDealerPositioningScenario['scenarioId'];
    labelEn: string;
    assumptionWarningEn: string;
    callSign: number;
    putSign: number;
    unsignedOnly?: boolean;
  }[] = [
    {
      scenarioId: 'DEALER_LONG_CALL_SHORT_PUT_CONVENTION',
      labelEn: 'Dealer Long Calls / Short Puts (Standard Academic Convention)',
      assumptionWarningEn:
        'ASSUMPTION ONLY: Assumes customers sell covered calls & buy protective puts. Actual dealer inventory is NOT observable from public OI.',
      callSign: 1,
      putSign: -1,
    },
    {
      scenarioId: 'DEALER_SHORT_CALL_LONG_PUT_INVERTED',
      labelEn: 'Dealer Short Calls / Long Puts (Inverted Stress Scenario)',
      assumptionWarningEn:
        'ASSUMPTION ONLY: Reversed dealer sign assumption (e.g., call-buying momentum mania). Demonstrates full sign-reversal sensitivity.',
      callSign: -1,
      putSign: 1,
    },
    {
      scenarioId: 'DEALER_NET_LONG_ALL_OI',
      labelEn: 'Dealer Net Long All Open Interest (Stabilizing Upper Bound)',
      assumptionWarningEn: 'BOUNDARY SCENARIO: Upper theoretical stabilizing bound if dealers were long all observed OI.',
      callSign: 1,
      putSign: 1,
    },
    {
      scenarioId: 'DEALER_NET_SHORT_ALL_OI',
      labelEn: 'Dealer Net Short All Open Interest (Amplifying Lower Bound)',
      assumptionWarningEn: 'BOUNDARY SCENARIO: Lower theoretical destabilizing bound if dealers were short all observed OI.',
      callSign: -1,
      putSign: -1,
    },
    {
      scenarioId: 'UNSIGNED_GAMMA_MAGNITUDE_CONCENTRATION',
      labelEn: 'Unsigned Raw Gamma Concentration (Zero Positioning Assumption)',
      assumptionWarningEn:
        'POSITIONING-AGNOSTIC: Measures total |Gamma| * OI * Mult * S^2 * 0.01 without assuming dealer sign.',
      callSign: 1,
      putSign: 1,
      unsignedOnly: true,
    },
  ];

  const positioningScenarios: OptionsDealerPositioningScenario[] = scenarioDefs.map((sd) => {
    const res = computeScenarioNetGexAtSpot(
      validContracts,
      params.underlyingSpot,
      params.riskFreeRate,
      0,
      sd.callSign,
      sd.putSign,
      modelType
    );
    const flipUnderlying = sd.unsignedOnly
      ? null
      : findGammaFlipPrice(validContracts, params.underlyingSpot, params.riskFreeRate, 0, sd.callSign, sd.putSign, modelType);
    const flipGold = flipUnderlying !== null ? parseFloat((flipUnderlying * ratio).toFixed(2)) : null;

    const regimeClassification: OptionsDealerPositioningScenario['regimeClassification'] = sd.unsignedOnly
      ? 'UNSIGNED_MAGNITUDE_ONLY'
      : res.netGex > 1e5
      ? 'POSITIVE_GAMMA_STABILIZING'
      : res.netGex < -1e5
      ? 'NEGATIVE_GAMMA_AMPLIFYING'
      : 'INDETERMINATE';

    return {
      scenarioId: sd.scenarioId,
      labelEn: sd.labelEn,
      assumptionWarningEn: sd.assumptionWarningEn,
      netGexPer1PctMoveUsd: parseFloat((sd.unsignedOnly ? res.unsignedTotal : res.netGex).toFixed(2)),
      callGexPer1PctMoveUsd: parseFloat(res.callGex.toFixed(2)),
      putGexPer1PctMoveUsd: parseFloat(res.putGex.toFixed(2)),
      gammaFlipPriceUnderlying: flipUnderlying,
      gammaFlipPriceGoldEquiv: flipGold,
      regimeClassification,
    };
  });

  // Gamma Flip & Net GEX Sensitivity Grid (spot ±2%, IV ±5 vol pts, convention vs inverted)
  const sensitivitySpecs = [
    { shockLabel: 'Base (Spot 0%, IV 0v)', spotPct: 0, ivPts: 0 },
    { shockLabel: 'Spot -2%, IV +5v', spotPct: -2, ivPts: 5 },
    { shockLabel: 'Spot +2%, IV -5v', spotPct: 2, ivPts: -5 },
    { shockLabel: 'Spot 0%, IV +5v', spotPct: 0, ivPts: 5 },
    { shockLabel: 'Spot 0%, IV -5v', spotPct: 0, ivPts: -5 },
  ];
  const gammaFlipSensitivityGrid: OptionsGammaSensitivityPoint[] = sensitivitySpecs.map((sp) => {
    const shockedSpot = params.underlyingSpot * (1 + sp.spotPct / 100);
    const conv = computeScenarioNetGexAtSpot(
      validContracts,
      shockedSpot,
      params.riskFreeRate,
      sp.ivPts / 100,
      1,
      -1,
      modelType
    );
    const inv = computeScenarioNetGexAtSpot(
      validContracts,
      shockedSpot,
      params.riskFreeRate,
      sp.ivPts / 100,
      -1,
      1,
      modelType
    );
    const flip = findGammaFlipPrice(
      validContracts,
      shockedSpot,
      params.riskFreeRate,
      sp.ivPts / 100,
      1,
      -1,
      modelType
    );
    return {
      shockLabel: sp.shockLabel,
      underlyingSpotShiftPct: sp.spotPct,
      ivShiftVolPts: sp.ivPts,
      netGexConventionPer1PctUsd: parseFloat(conv.netGex.toFixed(2)),
      netGexInvertedPer1PctUsd: parseFloat(inv.netGex.toFixed(2)),
      gammaFlipUnderlying: flip,
    };
  });

  // Strike-level aggregation for Options-Derived Gamma Walls
  const byStrike = new Map<
    number,
    { callOi: number; putOi: number; unsignedGex: number; signedConvGex: number; callGex: number; putGex: number }
  >();
  const ivList: number[] = [];

  for (const c of validContracts) {
    ivList.push(c.impliedVolatility * 100);
    const g =
      modelType === 'BLACK_76'
        ? computeBlack76FuturesGreeks({
            optionType: c.optionType,
            futuresPrice: params.underlyingSpot,
            strike: c.strike,
            timeToExpiryYears: c.timeToExpiryYears,
            riskFreeRate: params.riskFreeRate,
            impliedVolatility: c.impliedVolatility,
            openInterest: c.openInterest,
            multiplier: c.multiplier,
          })
        : computeBlackScholesGreeks({
            optionType: c.optionType,
            spot: params.underlyingSpot,
            strike: c.strike,
            timeToExpiryYears: c.timeToExpiryYears,
            riskFreeRate: params.riskFreeRate,
            dividendYield: 0,
            impliedVolatility: c.impliedVolatility,
            openInterest: c.openInterest,
            multiplier: c.multiplier,
          });
    const entry = byStrike.get(c.strike) || {
      callOi: 0,
      putOi: 0,
      unsignedGex: 0,
      signedConvGex: 0,
      callGex: 0,
      putGex: 0,
    };
    entry.unsignedGex += g.unsignedGexPer1PctMoveUsd;
    if (c.optionType === 'CALL') {
      entry.callOi += c.openInterest;
      entry.callGex += g.unsignedGexPer1PctMoveUsd;
      entry.signedConvGex += g.unsignedGexPer1PctMoveUsd;
    } else {
      entry.putOi += c.openInterest;
      entry.putGex += g.unsignedGexPer1PctMoveUsd;
      entry.signedConvGex -= g.unsignedGexPer1PctMoveUsd;
    }
    byStrike.set(c.strike, entry);
  }

  const optionsDerivedGammaWalls: OptionsGammaStrikeLevel[] = Array.from(byStrike.entries())
    .sort((a, b) => b[1].unsignedGex - a[1].unsignedGex)
    .slice(0, 8)
    .map(([strike, agg]) => ({
      strikeUnderlying: strike,
      strikeGoldEquiv: parseFloat((strike * ratio).toFixed(2)),
      callOpenInterest: agg.callOi,
      putOpenInterest: agg.putOi,
      unsignedGexPer1PctUsd: parseFloat(agg.unsignedGex.toFixed(2)),
      signedConventionGexPer1PctUsd: parseFloat(agg.signedConvGex.toFixed(2)),
      dominantPolarity:
        agg.callGex > agg.putGex * 1.25
          ? 'CALL_DOMINANT_WALL'
          : agg.putGex > agg.callGex * 1.25
          ? 'PUT_DOMINANT_WALL'
          : 'BALANCED_STRIKE',
      sourceClassification:
        params.instrumentIdentity === 'COMEX_GC_OPTIONS'
          ? 'OPTIONS_DERIVED_COMEX_GC'
          : 'OPTIONS_DERIVED_GLD_ETF_PROXY',
    }));

  // IV median & IQR
  ivList.sort((a, b) => a - b);
  const ivMedian = ivList.length > 0 ? parseFloat(ivList[Math.floor(ivList.length * 0.5)].toFixed(2)) : null;
  const ivQ25 = ivList.length > 3 ? ivList[Math.floor(ivList.length * 0.25)] : null;
  const ivQ75 = ivList.length > 3 ? ivList[Math.floor(ivList.length * 0.75)] : null;
  const ivIqr = ivQ25 !== null && ivQ75 !== null ? parseFloat((ivQ75 - ivQ25).toFixed(2)) : null;

  const signedVals = positioningScenarios
    .filter((s) => s.scenarioId !== 'UNSIGNED_GAMMA_MAGNITUDE_CONCENTRATION')
    .map((s) => s.netGexPer1PctMoveUsd);
  const minSigned = Math.min(...signedVals);
  const maxSigned = Math.max(...signedVals);
  const convGex = positioningScenarios[0]?.netGexPer1PctMoveUsd ?? null;

  markUnifiedDiagnosticsInitialized(
    'GDF_OPTIONS_GAMMA',
    true,
    `Computed Black-Scholes/76 Greeks & 5 GEX scenarios on ${validContracts.length} live ${params.instrumentIdentity} contracts.`
  );

  return {
    namespace: OPTIONS_GAMMA_NAMESPACE,
    schemaVersion: OPTIONS_GAMMA_SCHEMA_VERSION,
    evaluatedAtIso,
    dataAvailabilityStatus: 'LIVE_GLD_PROXY_VERIFIED',
    instrumentIdentity: params.instrumentIdentity,
    referenceSpotInstrumentIdentity: params.referenceSpotInstrumentIdentity,
    strictSegregationDisclosureEn:
      params.instrumentIdentity === 'GLD_ETF_OPTIONS_PROXY'
        ? `Derived from live SPDR Gold Shares ETF options (GLD_ETF_OPTIONS_PROXY, spot=$${params.underlyingSpot.toFixed(
            2
          )}, gold/GLD ratio=${ratio.toFixed(4)}). Strictly segregated from PAXG_SPOT_TOKEN and COMEX_GC_OPTIONS (which require licensed CME feed).`
        : 'Derived from COMEX GC futures options via Black-76.',
    gexFormulaAndUnitsEn:
      'GEX_i = sign_i * Gamma_i * OI_i * Multiplier_i * S^2 * 0.01 (USD notional delta-hedging per 1% underlying move; Multiplier=100 shares/contract for GLD).',
    provenance: params.provenance,
    evidenceLevels: {
      OBSERVED_OPTIONS_DATA: {
        status: 'OBSERVED',
        summaryEn: `${validContracts.length} valid live contracts observed (${distortedOrZeroIvCount} filtered for zero OI or floor-clamped IV).`,
      },
      CALCULATED_GREEKS: {
        status: 'COMPUTED',
        summaryEn: `Exact analytical ${modelType} Delta, Gamma, Vega, and Theta evaluated per contract.`,
      },
      ESTIMATED_DEALER_EXPOSURE: {
        status: 'SCENARIO_ASSUMED',
        summaryEn: `Multi-scenario range across positioning assumptions: [$${minSigned.toLocaleString()} to $${maxSigned.toLocaleString()}] per 1% move (dealer sign NOT observed).`,
      },
      INFERRED_HEDGING_PRESSURE: {
        status: 'THEORETICAL_INFERENCE',
        summaryEn: `Theoretical hedging notional under standard convention: $${(convGex ?? 0).toLocaleString()} per 1% move (subject to full sign reversal).`,
      },
      ACTUALLY_OBSERVED_HEDGING_FLOW: {
        status: 'UNOBSERVED_BLOCKED',
        summaryEn: 'Actual dealer delta-hedging executions are NOT observable from public options OI or exchange snapshots.',
      },
    },
    positioningScenarios,
    gammaFlipSensitivityGrid,
    optionsDerivedGammaWalls,
    legacyAtrVisualizationProxyWalls: {
      classification: 'ATR_VISUALIZATION_PROXY',
      isOptionsDerived: false,
      noteEn:
        'Existing Morse Manifold "Gamma Walls" are ATR-scaled support/resistance visualization proxies — strictly separate from options-derived GEX strikes.',
      levels: legacyWalls,
    },
    theoreticalHedgingDemandPer1PctGoldMoveUsd: convGex,
    observedDealerHedgingFlowStatus: 'UNOBSERVED_REQUIRES_DEALER_TRADE_FEED',
    uncertainty: {
      optionsDataUncertaintyNote: `Ingested ${params.provenance.gldEtfOptionsProxyAvailability.expirationsIngestedCount}/${params.provenance.gldEtfOptionsProxyAvailability.expirationsAvailableCount} near-term GLD expiries; ${distortedOrZeroIvCount} contracts excluded for missing OI/distorted IV.`,
      validContractsCount: validContracts.length,
      filteredOrDistortedIvContractsCount: distortedOrZeroIvCount,
      ivMedianPct: ivMedian,
      ivIqrPct: ivIqr,
      positioningScenarioRangeUsd: [parseFloat(minSigned.toFixed(2)), parseFloat(maxSigned.toFixed(2))],
      positioningSignUncertain: minSigned < 0 && maxSigned > 0,
      aggregationCoverageNote:
        'Covers listed GLD ETF near-term expirations only; OTC LBMA options and COMEX GC futures options are NOT included.',
      hedgingInferenceUncertaintyNote:
        'Assumes continuous frictionless delta-hedging; real dealer rebalancing is discrete, netted across books, and unobservable.',
      marketTransmissionBasisNote:
        'GLD ETF options transmit to spot gold / PAXG via authorized-participant arbitrage with ETF basis and trading-hour constraints.',
    },
    auditStatus: 'PASS',
  };
}

function buildBlockedOptionsGammaTelemetry(params: {
  evaluatedAtIso: string;
  referenceSpotInstrumentIdentity: string;
  provenance: OptionsDataProvenanceReport;
  legacyWalls: { price: number; polarity: string; amplitude: number; widthSigma: number }[];
  reason: string;
}): GdfOptionsGammaTelemetry {
  return {
    namespace: OPTIONS_GAMMA_NAMESPACE,
    schemaVersion: OPTIONS_GAMMA_SCHEMA_VERSION,
    evaluatedAtIso: params.evaluatedAtIso,
    dataAvailabilityStatus: 'DATA_UNAVAILABLE_BLOCKED',
    instrumentIdentity: 'NONE',
    referenceSpotInstrumentIdentity: params.referenceSpotInstrumentIdentity,
    strictSegregationDisclosureEn: `Options chain data unavailable (${params.reason}). Zero synthetic options chains or GEX levels fabricated.`,
    gexFormulaAndUnitsEn:
      'GEX_i = sign_i * Gamma_i * OI_i * Multiplier_i * S^2 * 0.01 (not evaluated while live options chain is unavailable).',
    provenance: params.provenance,
    evidenceLevels: {
      OBSERVED_OPTIONS_DATA: { status: 'UNOBSERVED_BLOCKED', summaryEn: params.reason },
      CALCULATED_GREEKS: { status: 'UNOBSERVED_BLOCKED', summaryEn: 'Blocked — no live contracts available.' },
      ESTIMATED_DEALER_EXPOSURE: { status: 'UNOBSERVED_BLOCKED', summaryEn: 'Blocked — no live contracts available.' },
      INFERRED_HEDGING_PRESSURE: { status: 'UNOBSERVED_BLOCKED', summaryEn: 'Blocked — no live contracts available.' },
      ACTUALLY_OBSERVED_HEDGING_FLOW: {
        status: 'UNOBSERVED_BLOCKED',
        summaryEn: 'Actual dealer hedging flow requires licensed dealer trade feed.',
      },
    },
    positioningScenarios: [],
    gammaFlipSensitivityGrid: [],
    optionsDerivedGammaWalls: [],
    legacyAtrVisualizationProxyWalls: {
      classification: 'ATR_VISUALIZATION_PROXY',
      isOptionsDerived: false,
      noteEn:
        'Existing Morse Manifold "Gamma Walls" are ATR-scaled visualization proxies — NOT options-derived GEX.',
      levels: params.legacyWalls,
    },
    theoreticalHedgingDemandPer1PctGoldMoveUsd: null,
    observedDealerHedgingFlowStatus: 'UNOBSERVED_REQUIRES_DEALER_TRADE_FEED',
    uncertainty: {
      optionsDataUncertaintyNote: params.reason,
      validContractsCount: 0,
      filteredOrDistortedIvContractsCount: 0,
      ivMedianPct: null,
      ivIqrPct: null,
      positioningScenarioRangeUsd: null,
      positioningSignUncertain: true,
      aggregationCoverageNote: 'No live options chain ingested.',
      hedgingInferenceUncertaintyNote: 'Unavailable.',
      marketTransmissionBasisNote: 'Unavailable.',
    },
    auditStatus: 'BLOCKED',
  };
}

export async function evaluateLiveOptionsGammaEngine(params: {
  goldSpotReferenceUsd: number | null;
  referenceSpotInstrumentIdentity: string;
  riskFreeRate?: number;
  legacyMorseManifold?: MorseManifoldTelemetry | null;
  forceRefresh?: boolean;
}): Promise<GdfOptionsGammaTelemetry> {
  const snapshot = await fetchLiveOptionsChainSnapshot(params.goldSpotReferenceUsd, params.forceRefresh);
  const legacyWalls = (params.legacyMorseManifold?.gammaWalls || []).map((w) => ({
    price: w.price,
    polarity: w.polarity,
    amplitude: w.amplitude,
    widthSigma: w.widthSigma,
  }));

  if (
    snapshot.provenance.gldEtfOptionsProxyAvailability.status !== 'LIVE_VERIFIED_PROXY' ||
    !snapshot.gldSpotPriceUsd ||
    snapshot.contracts.length === 0
  ) {
    return buildBlockedOptionsGammaTelemetry({
      evaluatedAtIso: new Date().toISOString(),
      referenceSpotInstrumentIdentity: params.referenceSpotInstrumentIdentity,
      provenance: snapshot.provenance,
      legacyWalls,
      reason: snapshot.provenance.gldEtfOptionsProxyAvailability.detail,
    });
  }

  return evaluateOptionsGammaOnContracts({
    contracts: snapshot.contracts,
    underlyingSpot: snapshot.gldSpotPriceUsd,
    goldSpotReferenceUsd: params.goldSpotReferenceUsd,
    riskFreeRate: params.riskFreeRate ?? 0.045,
    instrumentIdentity: 'GLD_ETF_OPTIONS_PROXY',
    referenceSpotInstrumentIdentity: params.referenceSpotInstrumentIdentity,
    provenance: snapshot.provenance,
    legacyMorseManifold: params.legacyMorseManifold,
  });
}
