/**
 * @file src/services/optionsMarketDataAcquisition.ts
 * @description Modular free real-market options & positioning data acquisition layer
 * plus path-confined historical persistence for GDF Options Market Mathematical Intelligence.
 *
 * Strictly enforces:
 * - Zero paid APIs, zero fabricated options data, zero synthetic market evidence.
 * - Strict instrument segregation (GLD ETF vs COMEX GC futures; QQQ ETF vs ^NDX index vs CME NQ futures).
 * - Strict HTTPS host allowlist and request timeouts.
 * - Look-ahead-safe CFTC Friday 15:30 ET (20:30 UTC) publication alignment.
 * - Path-confined NDJSON archival under <workspace>/data/options-intelligence-history.ndjson.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { OptionsContractQuote } from '../contracts/quantContracts.js';
import type {
  CftcOptionsOnlyPositioningRecord,
  FreeOptionsDataSourceStatus,
  OptionsInstrumentSpec,
  OptionsSupportedInstrumentKey,
  PersistedOptionsHistoryEntry,
} from '../contracts/optionsIntelligenceContracts.js';
import {
  authorizedFreeFetch,
  authorizeProviderRequest,
  getFreeProviderDefinition,
  recordRegistryObservedCall,
} from './freeMarketDataRegistry.js';
import { solveBlackScholesImpliedVolatility } from '../engine/localGexEngine.js';

export interface HistoricalDailyBar {
  dateIso: string;
  timestampMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface MultiExpiryOptionsAcquisitionResult {
  instrumentSpec: OptionsInstrumentSpec;
  fetchedAtIso: string;
  spotPrice: number | null;
  expirationsAvailableCount: number;
  expirationsIngestedCount: number;
  contracts: OptionsContractQuote[];
  sourceStatus: FreeOptionsDataSourceStatus;
  isStaleFallback?: boolean;
  chainDiagnostics?: string[];
}

export interface DailyOhlcvAcquisitionResult {
  yahooSymbol: string;
  fetchedAtIso: string;
  bars: HistoricalDailyBar[];
  realizedVol20dAnnualizedPct: number | null;
  avgDailyDollarVolume20dUsd: number | null;
  sourceStatus: FreeOptionsDataSourceStatus;
}

export interface CftcAcquisitionResult {
  instrumentKey: 'GC' | 'NQ';
  contractCode: string;
  fetchedAtIso: string;
  records: CftcOptionsOnlyPositioningRecord[];
  sourceStatus: FreeOptionsDataSourceStatus;
}

// ============================================================================
// Strict Instrument Registry (Never conflates ETF, Index, Spot, or Futures)
// ============================================================================
export const OPTIONS_INSTRUMENT_REGISTRY: Record<OptionsSupportedInstrumentKey, OptionsInstrumentSpec> = {
  GLD: {
    key: 'GLD',
    instrumentIdentity: 'GLD_ETF_OPTIONS_PROXY',
    displayName: 'GLD (SPDR Gold Shares ETF Options Proxy)',
    yahooOptionsSymbol: 'GLD',
    yahooUnderlyingSymbol: 'GLD',
    cftcContractCode: '088691',
    cftcDatasetType: 'DISAGGREGATED',
    assetClass: 'GOLD_ETF_PROXY',
    underlyingKind: 'SPOT_ETF',
    exerciseStyle: 'AMERICAN',
    pricingModel: 'BLACK_SCHOLES',
    contractMultiplier: 100,
    dividendYieldDefault: 0,
    segregationNoteEn:
      'GLD ETF American-style equity options (100 shares/contract). Strictly segregated from COMEX GC futures options and PAXG/XAUUSD spot; accompanied by official CFTC COMEX Gold (088691) weekly options-only positioning as a separate macro reference.',
  },
  QQQ: {
    key: 'QQQ',
    instrumentIdentity: 'QQQ_ETF_OPTIONS_PROXY',
    displayName: 'QQQ (Invesco Nasdaq-100 ETF Options Proxy)',
    yahooOptionsSymbol: 'QQQ',
    yahooUnderlyingSymbol: 'QQQ',
    cftcContractCode: '209742',
    cftcDatasetType: 'TFF',
    assetClass: 'NASDAQ_ETF_PROXY',
    underlyingKind: 'SPOT_ETF',
    exerciseStyle: 'AMERICAN',
    pricingModel: 'BLACK_SCHOLES',
    contractMultiplier: 100,
    dividendYieldDefault: 0.006,
    segregationNoteEn:
      'QQQ ETF American-style equity options (100 shares/contract, ~0.6% dividend yield). Strictly segregated from ^NDX European index options and CME NQ futures options.',
  },
  NDX: {
    key: 'NDX',
    instrumentIdentity: 'NDX_INDEX_OPTIONS',
    displayName: '^NDX (Nasdaq-100 European Cash-Settled Index Options)',
    yahooOptionsSymbol: '^NDX',
    yahooUnderlyingSymbol: '^NDX',
    cftcContractCode: '209742',
    cftcDatasetType: 'TFF',
    assetClass: 'NASDAQ_INDEX',
    underlyingKind: 'SPOT_INDEX',
    exerciseStyle: 'EUROPEAN',
    pricingModel: 'BLACK_SCHOLES',
    contractMultiplier: 100,
    dividendYieldDefault: 0.007,
    segregationNoteEn:
      '^NDX European-style cash-settled index options ($100 multiplier, no early exercise). Strictly segregated from QQQ ETF and CME NQ futures.',
  },
  GC: {
    key: 'GC',
    instrumentIdentity: 'COMEX_GC_FUTURES_OPTIONS',
    displayName: 'COMEX GC (Gold Futures Options — Black-76 & CFTC Official Positioning)',
    yahooOptionsSymbol: null,
    yahooUnderlyingSymbol: 'GC=F',
    cftcContractCode: '088691',
    cftcDatasetType: 'DISAGGREGATED',
    assetClass: 'GOLD_FUTURES',
    underlyingKind: 'FUTURES',
    exerciseStyle: 'AMERICAN',
    pricingModel: 'BLACK_76',
    contractMultiplier: 100,
    dividendYieldDefault: 0,
    segregationNoteEn:
      'COMEX Gold Futures (GC=F, 100 troy oz/contract). Strike-level COMEX options require a licensed CME feed (unavailable on free endpoints); official weekly delta-adjusted Options-Only OI & Swap Dealer positioning are ingested live from CFTC Disaggregated COT (088691).',
  },
  NQ: {
    key: 'NQ',
    instrumentIdentity: 'CME_NQ_FUTURES_OPTIONS',
    displayName: 'CME NQ (E-mini Nasdaq-100 Futures Options — Black-76 & CFTC Official Positioning)',
    yahooOptionsSymbol: null,
    yahooUnderlyingSymbol: 'NQ=F',
    cftcContractCode: '209742',
    cftcDatasetType: 'TFF',
    assetClass: 'NASDAQ_FUTURES',
    underlyingKind: 'FUTURES',
    exerciseStyle: 'AMERICAN',
    pricingModel: 'BLACK_76',
    contractMultiplier: 20,
    dividendYieldDefault: 0,
    segregationNoteEn:
      'CME E-mini Nasdaq-100 Futures (NQ=F, $20/point). Strike-level CME futures options require a licensed CME feed; official weekly delta-adjusted Options-Only OI & Dealer positioning are ingested live from CFTC TFF COT (209742).',
  },
};

export function normalizeSupportedInstrumentKey(raw: unknown): OptionsSupportedInstrumentKey {
  const s = String(raw || 'GLD').trim().toUpperCase();
  if (s === 'QQQ') return 'QQQ';
  if (s === 'NDX' || s === '^NDX') return 'NDX';
  if (s === 'GC' || s === 'GC=F' || s === 'XAU') return 'GC';
  if (s === 'NQ' || s === 'NQ=F') return 'NQ';
  return 'GLD';
}

// ============================================================================
// Centralized Free-Only Registry Fetch Bridge (Zero Unverified / Paid Egress)
// ============================================================================
async function safeRegistryFetch(
  providerId: string,
  urlStr: string,
  init: RequestInit = {},
  timeoutMs: number = 6000
): Promise<Response> {
  authorizeProviderRequest(providerId, urlStr);
  const startMs = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(urlStr, {
      ...init,
      signal: ac.signal,
    });
    recordRegistryObservedCall({
      url: urlStr,
      ok: res.ok,
      httpStatus: res.status,
      latencyMs: Date.now() - startMs,
      errorReason: res.ok ? null : `HTTP ${res.status}`,
    });
    return res;
  } catch (err: any) {
    recordRegistryObservedCall({
      url: urlStr,
      ok: false,
      httpStatus: null,
      latencyMs: Date.now() - startMs,
      errorReason: err?.message || 'Network/timeout error',
    });
    throw err;
  }
}

// ============================================================================
// Yahoo Finance Crumb + Cookie Session (Dual-Host query1/query2 · Auto-Retry)
// ============================================================================
const PUBLIC_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36';
const YAHOO_HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'] as const;

let cachedYahooAuth: { cookie: string; crumb: string; fetchedAtMs: number } | null = null;
const YAHOO_AUTH_TTL_MS = 10 * 60 * 1000;

async function getYahooSessionAuth(forceRefresh: boolean = false): Promise<{ cookie: string; crumb: string } | null> {
  const now = Date.now();
  if (!forceRefresh && cachedYahooAuth && now - cachedYahooAuth.fetchedAtMs < YAHOO_AUTH_TTL_MS) {
    return { cookie: cachedYahooAuth.cookie, crumb: cachedYahooAuth.crumb };
  }
  if (forceRefresh) {
    cachedYahooAuth = null;
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r0 = await safeRegistryFetch(
        'YAHOO_FINANCE_PUBLIC_OPTIONS',
        'https://fc.yahoo.com',
        {
          headers: { 'User-Agent': PUBLIC_BROWSER_UA, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
          redirect: 'manual',
        },
        4500
      );
      const setCookies =
        typeof (r0.headers as any).getSetCookie === 'function'
          ? ((r0.headers as any).getSetCookie() as string[])
          : [r0.headers.get('set-cookie') || ''];
      const cookie = setCookies
        .map((c) => c.split(';')[0]?.trim())
        .filter(Boolean)
        .join('; ');
      if (!cookie) continue;

      for (const host of YAHOO_HOSTS) {
        try {
          const r1 = await safeRegistryFetch(
            'YAHOO_FINANCE_PUBLIC_OPTIONS',
            `https://${host}/v1/test/getcrumb`,
            {
              headers: {
                'User-Agent': PUBLIC_BROWSER_UA,
                Accept: 'text/plain,*/*',
                Cookie: cookie,
              },
            },
            4500
          );
          if (!r1.ok) continue;
          const crumb = (await r1.text()).trim();
          if (!crumb || crumb.includes('<') || crumb.length > 64) continue;
          cachedYahooAuth = { cookie, crumb, fetchedAtMs: Date.now() };
          return { cookie, crumb };
        } catch {
          // Try next Yahoo host
        }
      }
    } catch {
      // Retry handshake once
    }
  }
  return null;
}

async function fetchYahooOptionsPage(
  yahooSymbol: string,
  auth: { cookie: string; crumb: string },
  expirationUnixSec?: number,
  allowCrumbRetry: boolean = true
): Promise<{ httpStatus: number; json: any | null; error: string | null; hostUsed?: string; authUsed?: { cookie: string; crumb: string } }> {
  const dateParam = expirationUnixSec ? `&date=${expirationUnixSec}` : '';
  let lastStatus = 0;
  let lastError: string | null = null;

  for (const host of YAHOO_HOSTS) {
    try {
      const url = `https://${host}/v7/finance/options/${encodeURIComponent(
        yahooSymbol
      )}?crumb=${encodeURIComponent(auth.crumb)}${dateParam}`;
      const res = await safeRegistryFetch(
        'YAHOO_FINANCE_PUBLIC_OPTIONS',
        url,
        {
          headers: {
            'User-Agent': PUBLIC_BROWSER_UA,
            Accept: 'application/json',
            Cookie: auth.cookie,
          },
        },
        6000
      );
      lastStatus = res.status;
      const ct = res.headers.get('content-type') || '';
      const text = await res.text();
      if (res.ok && ct.toLowerCase().includes('json') && !text.trim().startsWith('<')) {
        return { httpStatus: res.status, json: JSON.parse(text), error: null, hostUsed: host, authUsed: auth };
      }
      lastError = `HTTP ${res.status} on ${host} (${ct})`;
      // On 401/403 (crumb expired/rejected), refresh crumb once and retry
      if ((res.status === 401 || res.status === 403) && allowCrumbRetry) {
        const freshAuth = await getYahooSessionAuth(true);
        if (freshAuth) {
          return fetchYahooOptionsPage(yahooSymbol, freshAuth, expirationUnixSec, false);
        }
      }
    } catch (err: any) {
      lastError = `${host}: ${err?.message || 'Network/timeout error'}`;
    }
  }

  return { httpStatus: lastStatus, json: null, error: lastError || 'Yahoo options hosts failed' };
}

function parseYahooOptionContracts(
  rawList: any[],
  optionType: 'CALL' | 'PUT',
  nowSec: number,
  multiplier: number
): OptionsContractQuote[] {
  if (!Array.isArray(rawList)) return [];
  const out: OptionsContractQuote[] = [];
  for (const item of rawList) {
    const strike = Number(item?.strike);
    const expSec = Number(item?.expiration);
    const oi = Number(item?.openInterest ?? 0);
    const vol = Number(item?.volume ?? 0);
    const rawIv = Number(item?.impliedVolatility);
    if (!Number.isFinite(strike) || strike <= 0 || !Number.isFinite(expSec) || expSec <= 0) continue;
    const tYears = Math.max(1 / (365 * 24), (expSec - nowSec) / (365 * 86400));
    const ivValid = Number.isFinite(rawIv) && rawIv >= 0.02 && rawIv <= 3.0;
    const bidNum = Number(item?.bid);
    const askNum = Number(item?.ask);
    const lastNum = Number(item?.lastPrice);
    out.push({
      contractSymbol: String(item?.contractSymbol || `${optionType}_${strike}_${expSec}`),
      optionType,
      strike,
      expirationUnixSec: expSec,
      expirationIso: new Date(expSec * 1000).toISOString().slice(0, 10),
      timeToExpiryYears: tYears,
      openInterest: Number.isFinite(oi) && oi >= 0 ? oi : 0,
      volume: Number.isFinite(vol) && vol >= 0 ? vol : 0,
      impliedVolatility: ivValid ? rawIv : 0,
      bid: Number.isFinite(bidNum) && bidNum >= 0 ? bidNum : null,
      ask: Number.isFinite(askNum) && askNum >= 0 ? askNum : null,
      lastPrice: Number.isFinite(lastNum) && lastNum >= 0 ? lastNum : null,
      multiplier,
      ivQuality: ivValid ? 'OBSERVED_VALID' : 'DISTORTED_OR_FLOOR_CLAMPED',
    });
  }
  return out;
}

/**
 * Selects representative expirations spanning ALL 5 macro multi-DTE term-structure buckets:
 *   - 0–7 DTE (front + 2nd nearest)
 *   - 8–45 DTE (near-monthly)
 *   - 46–120 DTE (quarterly)
 *   - 121–365 DTE (long-dated)
 *   - 365+ DTE (LEAPS)
 */
function selectMultiHorizonExpirations(allExps: number[], nowSec: number): number[] {
  if (allExps.length <= 1) return [];
  const chosen = new Set<number>();
  const rest = allExps.slice(1);

  // Include 2nd nearest for 0-7 DTE depth
  if (rest[0]) chosen.add(rest[0]);

  const targetBuckets: [number, number][] = [
    [1, 7],
    [8, 45],
    [46, 120],
    [121, 365],
    [366, 1500],
  ];
  for (const [minD, maxD] of targetBuckets) {
    const match = rest.find((e) => {
      const dte = (e - nowSec) / 86400;
      return dte >= minD && dte <= maxD && !chosen.has(e);
    });
    if (match) chosen.add(match);
  }

  // Add one extra 8-45 DTE monthly expiry if space remains for richer skew/surface
  const extraMonthly = rest.find((e) => {
    const dte = (e - nowSec) / 86400;
    return dte >= 18 && dte <= 45 && !chosen.has(e);
  });
  if (extraMonthly) chosen.add(extraMonthly);

  return Array.from(chosen).slice(0, 7); // + front expiry = max 8 expirations spanning full term structure
}

export interface DeribitBtcOptionsAcquisitionResult {
  fetchedAtIso: string;
  spotPriceUsd: number | null;
  expirationsAvailableCount: number;
  expirationsIngestedCount: number;
  contracts: OptionsContractQuote[];
  providerName: string;
  delayClass: 'REAL_TIME_PUBLIC';
  delayDisclosure: string;
  sourceStatus: FreeOptionsDataSourceStatus;
  isStaleFallback?: boolean;
  chainDiagnostics?: string[];
}

const DERIBIT_MONTH_MAP: Record<string, number> = {
  JAN: 0,
  FEB: 1,
  MAR: 2,
  APR: 3,
  MAY: 4,
  JUN: 5,
  JUL: 6,
  AUG: 7,
  SEP: 8,
  OCT: 9,
  NOV: 10,
  DEC: 11,
};

function parseDeribitInstrumentName(
  name: string,
): { expirationUnixSec: number; expirationIso: string; strike: number; optionType: 'CALL' | 'PUT' } | null {
  // Format: BTC-27MAR26-100000-C or BTC-2JAN26-90000-P
  const m = /^BTC-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:\.\d+)?)-([CP])$/i.exec(String(name || '').trim());
  if (!m) return null;
  const day = Number(m[1]);
  const monthIdx = DERIBIT_MONTH_MAP[m[2].toUpperCase()];
  const year = 2000 + Number(m[3]);
  const strike = Number(m[4]);
  const optionType: 'CALL' | 'PUT' = m[5].toUpperCase() === 'C' ? 'CALL' : 'PUT';
  if (monthIdx === undefined || !Number.isFinite(day) || !Number.isFinite(strike) || strike <= 0) {
    return null;
  }
  // Deribit options expire at 08:00 UTC on the expiration date
  const expMs = Date.UTC(year, monthIdx, day, 8, 0, 0);
  if (!Number.isFinite(expMs)) return null;
  return {
    expirationUnixSec: Math.floor(expMs / 1000),
    expirationIso: new Date(expMs).toISOString().slice(0, 10),
    strike,
    optionType,
  };
}

let cachedDeribitBtcOptions: { fetchedAtMs: number; result: DeribitBtcOptionsAcquisitionResult } | null = null;
const MAX_STALE_OPTIONS_AGE_MS = 25 * 60 * 1000;

export async function fetchDeribitPublicBtcOptionsChain(
  forceRefresh = false,
): Promise<DeribitBtcOptionsAcquisitionResult> {
  const nowMs = Date.now();
  if (!forceRefresh && cachedDeribitBtcOptions && nowMs - cachedDeribitBtcOptions.fetchedAtMs < 5 * 60 * 1000) {
    return cachedDeribitBtcOptions.result;
  }

  const fetchedAtIso = new Date(nowMs).toISOString();
  const nowSec = Math.floor(nowMs / 1000);
  const url = 'https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=BTC&kind=option';
  const diagnostics: string[] = [];

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await safeRegistryFetch(
        'DERIBIT_PUBLIC_BTC_OPTIONS',
        url,
        { headers: { Accept: 'application/json', 'User-Agent': PUBLIC_BROWSER_UA } },
        7000,
      );
      if (!res.ok) {
        diagnostics.push(`Deribit attempt ${attempt}: HTTP ${res.status}`);
        continue;
      }
      const json: any = await res.json();
      const rows: any[] = Array.isArray(json?.result) ? json.result : [];
      const contracts: OptionsContractQuote[] = [];
      const expirySet = new Set<number>();
      const underlyingPrices: number[] = [];

      for (const row of rows) {
        const parsed = parseDeribitInstrumentName(row?.instrument_name);
        if (!parsed) continue;
        if (parsed.expirationUnixSec <= nowSec + 60) continue;

        const uPrice = Number(row?.underlying_price ?? row?.estimated_delivery_price);
        if (Number.isFinite(uPrice) && uPrice > 1000) {
          underlyingPrices.push(uPrice);
        }

        const oi = Number(row?.open_interest ?? 0);
        const vol = Number(row?.volume ?? 0);
        const rawIvPct = Number(row?.mark_iv); // Deribit mark_iv is in percent (e.g., 58.4 -> 0.584)
        const ivDecimal = Number.isFinite(rawIvPct) && rawIvPct >= 2 && rawIvPct <= 500 ? rawIvPct / 100 : 0;
        const tYears = Math.max(1 / (365 * 24), (parsed.expirationUnixSec - nowSec) / (365 * 86400));
        const bidBtc = Number(row?.bid_price);
        const askBtc = Number(row?.ask_price);
        const lastBtc = Number(row?.last);
        const refSpot = Number.isFinite(uPrice) && uPrice > 1000 ? uPrice : 0;

        expirySet.add(parsed.expirationUnixSec);
        contracts.push({
          contractSymbol: String(row.instrument_name),
          optionType: parsed.optionType,
          strike: parsed.strike,
          expirationUnixSec: parsed.expirationUnixSec,
          expirationIso: parsed.expirationIso,
          timeToExpiryYears: tYears,
          openInterest: Number.isFinite(oi) && oi >= 0 ? oi : 0,
          volume: Number.isFinite(vol) && vol >= 0 ? vol : 0,
          impliedVolatility: ivDecimal,
          bid: Number.isFinite(bidBtc) && bidBtc > 0 && refSpot > 0 ? Number((bidBtc * refSpot).toFixed(2)) : null,
          ask: Number.isFinite(askBtc) && askBtc > 0 && refSpot > 0 ? Number((askBtc * refSpot).toFixed(2)) : null,
          lastPrice: Number.isFinite(lastBtc) && lastBtc > 0 && refSpot > 0 ? Number((lastBtc * refSpot).toFixed(2)) : null,
          multiplier: 1, // 1 Deribit BTC option contract = 1 BTC underlying
          ivQuality: ivDecimal > 0 ? 'OBSERVED_VALID' : 'DISTORTED_OR_FLOOR_CLAMPED',
        });
      }

      underlyingPrices.sort((a, b) => a - b);
      const medianSpot =
        underlyingPrices.length > 0 ? underlyingPrices[Math.floor(underlyingPrices.length / 2)] : null;

      diagnostics.push(`Deribit primary OK: ${contracts.length} contracts across ${expirySet.size} expirations`);

      const result: DeribitBtcOptionsAcquisitionResult = {
        fetchedAtIso,
        spotPriceUsd: medianSpot ? Number(medianSpot.toFixed(2)) : null,
        expirationsAvailableCount: expirySet.size,
        expirationsIngestedCount: expirySet.size,
        contracts,
        providerName: 'Deribit Public BTC Options API (Free Unauthenticated)',
        delayClass: 'REAL_TIME_PUBLIC',
        delayDisclosure: 'Real-time public Deribit BTC European options snapshot (1 BTC multiplier, Black-76 local Greeks).',
        isStaleFallback: false,
        chainDiagnostics: diagnostics,
        sourceStatus: {
          sourceId: 'DERIBIT_PUBLIC_BTC_OPTIONS',
          providerName: 'Deribit Public BTC Options API',
          status: contracts.length > 0 ? 'OPERATIONAL_VERIFIED' : 'UNAVAILABLE_LICENSED_OR_BLOCKED',
          delayDisclosure: 'Real-time public exchange snapshot (zero paid API key)',
          lastCheckedAtIso: fetchedAtIso,
          httpStatus: 200,
          recordsIngested: contracts.length,
          detailEn:
            contracts.length > 0
              ? `Ingested ${contracts.length} live Deribit BTC option contracts across ${expirySet.size} expiration(s) (median underlying=$${medianSpot?.toFixed(2) ?? 'N/A'}).`
              : 'Deribit returned 0 active BTC option contracts.',
        },
      };
      if (contracts.length > 0) {
        cachedDeribitBtcOptions = { fetchedAtMs: nowMs, result };
      }
      return result;
    } catch (err: any) {
      diagnostics.push(`Deribit attempt ${attempt}: ${err?.message || 'Network/timeout error'}`);
    }
  }

  // Serve recent verified Deribit snapshot only within strict staleness window with explicit stale tag
  if (
    cachedDeribitBtcOptions &&
    cachedDeribitBtcOptions.result.contracts.length > 0 &&
    nowMs - cachedDeribitBtcOptions.fetchedAtMs < MAX_STALE_OPTIONS_AGE_MS
  ) {
    const ageMin = Math.max(1, Math.round((nowMs - cachedDeribitBtcOptions.fetchedAtMs) / 60000));
    return {
      ...cachedDeribitBtcOptions.result,
      isStaleFallback: true,
      delayDisclosure: `Stale cached Deribit snapshot (${ageMin}m old — live refresh failed, zero synthetic data).`,
      chainDiagnostics: [...diagnostics, `Serving verified cached Deribit chain (${ageMin}m old).`],
    };
  }

  return {
    fetchedAtIso,
    spotPriceUsd: null,
    expirationsAvailableCount: 0,
    expirationsIngestedCount: 0,
    contracts: [],
    providerName: 'Deribit Public BTC Options API (Free Unauthenticated)',
    delayClass: 'REAL_TIME_PUBLIC',
    delayDisclosure: 'Unavailable due to network/rate error; zero contracts fabricated.',
    isStaleFallback: false,
    chainDiagnostics: diagnostics,
    sourceStatus: {
      sourceId: 'DERIBIT_PUBLIC_BTC_OPTIONS',
      providerName: 'Deribit Public BTC Options API',
      status: 'UNAVAILABLE_LICENSED_OR_BLOCKED',
      delayDisclosure: 'Real-time public exchange snapshot unavailable',
      lastCheckedAtIso: fetchedAtIso,
      httpStatus: null,
      recordsIngested: 0,
      detailEn: `Deribit public BTC options fetch failed (${diagnostics.join('; ')}). Zero synthetic contracts fabricated.`,
    },
  };
}

const OPTIONS_CHAIN_CACHE_TTL_MS = 5 * 60 * 1000;
const optionsChainCache = new Map<OptionsSupportedInstrumentKey, { fetchedAtMs: number; result: MultiExpiryOptionsAcquisitionResult }>();

function parseNasdaqNumeric(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).replace(/[$,%\s,]/g, '').trim();
  if (!cleaned || cleaned === '--' || cleaned === 'N/A') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseNasdaqExpiryFromDrillDown(drillDownUrl: unknown): { expirationUnixSec: number; expirationIso: string } | null {
  // Format example: /market-activity/etf/gld/option-chain/call-put-options/gld---261228c00300000
  const m = /-(\d{2})(\d{2})(\d{2})[cp]\d+/i.exec(String(drillDownUrl || ''));
  if (!m) return null;
  const year = 2000 + Number(m[1]);
  const month = Number(m[2]) - 1;
  const day = Number(m[3]);
  // US equity/index options expire at 16:00 ET (~21:00 UTC)
  const expMs = Date.UTC(year, month, day, 21, 0, 0);
  if (!Number.isFinite(expMs)) return null;
  return {
    expirationUnixSec: Math.floor(expMs / 1000),
    expirationIso: new Date(expMs).toISOString().slice(0, 10),
  };
}

/**
 * Free zero-cookie secondary options chain source via Nasdaq Public OPRA API.
 * Strictly operates on real observed strikes, OI, volume, bid, ask, and last price;
 * locally inverts Black-Scholes IV from real observed mid/last prices (NEVER fabricates OI or IV).
 */
export async function fetchNasdaqPublicOptionsChain(
  key: 'GLD' | 'QQQ' | 'NDX',
  riskFreeRateAnnual: number = 0.0425,
): Promise<MultiExpiryOptionsAcquisitionResult> {
  const spec = OPTIONS_INSTRUMENT_REGISTRY[key];
  const nowMs = Date.now();
  const fetchedAtIso = new Date(nowMs).toISOString();
  const nowSec = Math.floor(nowMs / 1000);
  const nasdaqSymbol = key === 'NDX' ? 'NDX' : key;
  const assetClass = key === 'NDX' ? 'index' : 'etf';
  const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(
    nasdaqSymbol
  )}/option-chain?assetclass=${assetClass}&limit=450&fromdate=all&todate=undefined&excode=oprac&callput=callput&money=at&type=all`;

  try {
    const res = await safeRegistryFetch(
      'NASDAQ_PUBLIC_OPTIONS',
      url,
      {
        headers: {
          'User-Agent': PUBLIC_BROWSER_UA,
          Accept: 'application/json, text/plain, */*',
        },
      },
      7500
    );
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const json: any = await res.json();
    const lastTradeText = String(json?.data?.lastTrade || '');
    const spotMatch = /\$([\d,]+\.\d+)|VALUE:\s*([\d,]+\.\d+)/i.exec(lastTradeText);
    const spotPrice = parseNasdaqNumeric(spotMatch?.[1] || spotMatch?.[2]);
    const rows: any[] = Array.isArray(json?.data?.table?.rows) ? json.data.table.rows : [];

    if (!spotPrice || spotPrice <= 0 || rows.length === 0) {
      throw new Error(`Empty Nasdaq options payload (rows=${rows.length}, spot=${spotPrice ?? 'null'})`);
    }

    const contracts: OptionsContractQuote[] = [];
    const expirySet = new Set<number>();

    const ingestLeg = (
      optionType: 'CALL' | 'PUT',
      strike: number,
      exp: { expirationUnixSec: number; expirationIso: string },
      bid: number | null,
      ask: number | null,
      last: number | null,
      volume: number,
      openInterest: number,
    ) => {
      const tYears = Math.max(1 / (365 * 24), (exp.expirationUnixSec - nowSec) / (365 * 86400));
      const midPrice =
        bid !== null && ask !== null && bid > 0 && ask >= bid
          ? 0.5 * (bid + ask)
          : last !== null && last > 0
            ? last
            : ask !== null && ask > 0
              ? ask
              : null;

      const invertedIv =
        midPrice !== null
          ? solveBlackScholesImpliedVolatility({
              optionType,
              marketPrice: midPrice,
              spot: spotPrice,
              strike,
              timeToExpiryYears: tYears,
              riskFreeRate: riskFreeRateAnnual,
              dividendYield: spec.dividendYieldDefault,
            })
          : null;

      contracts.push({
        contractSymbol: `${nasdaqSymbol}_${exp.expirationIso}_${optionType[0]}_${strike}`,
        optionType,
        strike,
        expirationUnixSec: exp.expirationUnixSec,
        expirationIso: exp.expirationIso,
        timeToExpiryYears: tYears,
        openInterest,
        volume,
        impliedVolatility: invertedIv ?? 0,
        bid,
        ask,
        lastPrice: last,
        multiplier: spec.contractMultiplier,
        ivQuality: invertedIv !== null ? 'OBSERVED_VALID' : 'DISTORTED_OR_FLOOR_CLAMPED',
      });
    };

    for (const row of rows) {
      const strike = parseNasdaqNumeric(row?.strike);
      if (!strike || strike <= 0) continue;
      const exp = parseNasdaqExpiryFromDrillDown(row?.drillDownURL);
      if (!exp || exp.expirationUnixSec <= nowSec + 60) continue;
      expirySet.add(exp.expirationUnixSec);

      const cBid = parseNasdaqNumeric(row?.c_Bid);
      const cAsk = parseNasdaqNumeric(row?.c_Ask);
      const cLast = parseNasdaqNumeric(row?.c_Last);
      const cVol = parseNasdaqNumeric(row?.c_Volume) ?? 0;
      const cOi = parseNasdaqNumeric(row?.c_Openinterest) ?? 0;
      if (cOi > 0 || cVol > 0 || (cBid !== null && cAsk !== null)) {
        ingestLeg('CALL', strike, exp, cBid, cAsk, cLast, cVol, cOi);
      }

      const pBid = parseNasdaqNumeric(row?.p_Bid);
      const pAsk = parseNasdaqNumeric(row?.p_Ask);
      const pLast = parseNasdaqNumeric(row?.p_Last);
      const pVol = parseNasdaqNumeric(row?.p_Volume) ?? 0;
      const pOi = parseNasdaqNumeric(row?.p_Openinterest) ?? 0;
      if (pOi > 0 || pVol > 0 || (pBid !== null && pAsk !== null)) {
        ingestLeg('PUT', strike, exp, pBid, pAsk, pLast, pVol, pOi);
      }
    }

    const validIvCount = contracts.filter((c) => c.ivQuality === 'OBSERVED_VALID').length;
    return {
      instrumentSpec: spec,
      fetchedAtIso,
      spotPrice,
      expirationsAvailableCount: expirySet.size,
      expirationsIngestedCount: expirySet.size,
      contracts,
      isStaleFallback: false,
      chainDiagnostics: [
        `Nasdaq Public OPRA fallback OK (${nasdaqSymbol}): ${contracts.length} quotes (${validIvCount} local BS-inverted IVs) across ${expirySet.size} expirations.`,
      ],
      sourceStatus: {
        sourceId: 'NASDAQ_PUBLIC_OPTIONS',
        providerName: `Nasdaq Public Delayed Options (${nasdaqSymbol})`,
        status: validIvCount >= 8 ? 'OPERATIONAL_VERIFIED' : 'PARTIAL',
        delayDisclosure: 'Free public OPRA delayed (~15m) chain via Nasdaq API; IV inverted locally via Black-Scholes from observed mid/last quotes.',
        lastCheckedAtIso: fetchedAtIso,
        httpStatus: 200,
        recordsIngested: contracts.length,
        detailEn: `Ingested ${contracts.length} real Nasdaq OPRA option quotes (${validIvCount} converged local Black-Scholes IVs) for ${nasdaqSymbol} (spot=$${spotPrice.toFixed(2)}).`,
      },
    };
  } catch (err: any) {
    return {
      instrumentSpec: spec,
      fetchedAtIso,
      spotPrice: null,
      expirationsAvailableCount: 0,
      expirationsIngestedCount: 0,
      contracts: [],
      isStaleFallback: false,
      chainDiagnostics: [`Nasdaq Public OPRA fallback failed (${nasdaqSymbol}): ${err?.message || 'network error'}`],
      sourceStatus: {
        sourceId: 'NASDAQ_PUBLIC_OPTIONS',
        providerName: `Nasdaq Public Delayed Options (${nasdaqSymbol})`,
        status: 'UNAVAILABLE_LICENSED_OR_BLOCKED',
        delayDisclosure: 'Delayed ~15 min public OPRA options chain unavailable',
        lastCheckedAtIso: fetchedAtIso,
        httpStatus: null,
        recordsIngested: 0,
        detailEn: `Nasdaq Public OPRA fetch failed for ${nasdaqSymbol}: ${err?.message || 'network error'}. Zero contracts fabricated.`,
      },
    };
  }
}

export async function fetchYahooOptionsChainForInstrument(
  key: OptionsSupportedInstrumentKey,
  forceRefresh: boolean = false
): Promise<MultiExpiryOptionsAcquisitionResult> {
  const spec = OPTIONS_INSTRUMENT_REGISTRY[key];
  const nowMs = Date.now();
  const cached = optionsChainCache.get(key);
  if (
    !forceRefresh &&
    cached &&
    cached.result.contracts.length > 0 &&
    nowMs - cached.fetchedAtMs < OPTIONS_CHAIN_CACHE_TTL_MS
  ) {
    return cached.result;
  }

  const fetchedAtIso = new Date(nowMs).toISOString();
  const nowSec = Math.floor(nowMs / 1000);
  const chainDiagnostics: string[] = [];

  // Futures (GC, NQ): probe Yahoo explicitly and report honest unavailability of strike chain
  if (!spec.yahooOptionsSymbol) {
    const auth = await getYahooSessionAuth(false);
    let httpStatus: number | null = null;
    let spotPrice: number | null = null;
    if (auth) {
      const check = await fetchYahooOptionsPage(spec.yahooUnderlyingSymbol, auth);
      httpStatus = check.httpStatus;
      const q = check.json?.optionChain?.result?.[0]?.quote;
      const sp = Number(q?.regularMarketPrice);
      if (Number.isFinite(sp) && sp > 0) spotPrice = sp;
    }
    const result: MultiExpiryOptionsAcquisitionResult = {
      instrumentSpec: spec,
      fetchedAtIso,
      spotPrice,
      expirationsAvailableCount: 0,
      expirationsIngestedCount: 0,
      contracts: [],
      isStaleFallback: false,
      chainDiagnostics: [`${spec.yahooUnderlyingSymbol}: strike-level CME/COMEX futures options unavailable on free endpoints.`],
      sourceStatus: {
        sourceId: 'YAHOO_FINANCE_OPTIONS_CHAIN',
        providerName: `Yahoo Finance Options API (${spec.yahooUnderlyingSymbol})`,
        status: 'UNAVAILABLE_LICENSED_OR_BLOCKED',
        delayDisclosure: 'Strike-level CME/COMEX futures options unavailable on free Yahoo endpoint',
        lastCheckedAtIso: fetchedAtIso,
        httpStatus,
        recordsIngested: 0,
        detailEn: `Yahoo Finance returned 0 strike-level expirations for futures contract ${spec.yahooUnderlyingSymbol}${
          spotPrice ? ` (live futures spot=$${spotPrice.toFixed(2)})` : ''
        }. Direct COMEX/CME futures option chains require a licensed CME Market Data feed; zero contracts fabricated.`,
      },
    };
    optionsChainCache.set(key, { fetchedAtMs: nowMs, result });
    return result;
  }

  // Primary free source: Yahoo Finance dual-host (query1 + query2) with crumb auto-refresh
  let yahooSuccessResult: MultiExpiryOptionsAcquisitionResult | null = null;
  let lastYahooHttpStatus: number | null = null;

  const auth = await getYahooSessionAuth(forceRefresh);
  if (!auth) {
    chainDiagnostics.push(`Yahoo Finance (${spec.yahooOptionsSymbol}): session crumb/cookie handshake failed.`);
  } else {
    const front = await fetchYahooOptionsPage(spec.yahooOptionsSymbol, auth);
    lastYahooHttpStatus = front.httpStatus || null;
    const activeAuth = front.authUsed || auth;
    const res0 = front.json?.optionChain?.result?.[0];
    const spotRaw = Number(res0?.quote?.regularMarketPrice);
    const spotPrice = Number.isFinite(spotRaw) && spotRaw > 0 ? spotRaw : null;
    const allExps: number[] = Array.isArray(res0?.expirationDates) ? res0.expirationDates : [];

    if (!front.json || !spotPrice || allExps.length === 0) {
      chainDiagnostics.push(
        `Yahoo Finance (${spec.yahooOptionsSymbol}): ${front.error || `empty chain (exps=${allExps.length}, spot=${spotPrice ?? 'null'})`}.`
      );
    } else {
      const frontOpt = res0?.options?.[0] || {};
      const contracts: OptionsContractQuote[] = [
        ...parseYahooOptionContracts(frontOpt.calls || [], 'CALL', nowSec, spec.contractMultiplier),
        ...parseYahooOptionContracts(frontOpt.puts || [], 'PUT', nowSec, spec.contractMultiplier),
      ];
      let ingestedExps = 1;

      const extraExps = selectMultiHorizonExpirations(allExps, nowSec);
      if (extraExps.length > 0) {
        const pages = await Promise.all(
          extraExps.map((exp) => fetchYahooOptionsPage(spec.yahooOptionsSymbol!, activeAuth, exp, false))
        );
        for (const p of pages) {
          const eo = p.json?.optionChain?.result?.[0]?.options?.[0];
          if (eo) {
            contracts.push(
              ...parseYahooOptionContracts(eo.calls || [], 'CALL', nowSec, spec.contractMultiplier),
              ...parseYahooOptionContracts(eo.puts || [], 'PUT', nowSec, spec.contractMultiplier)
            );
            ingestedExps++;
          }
        }
      }

      if (contracts.length > 0) {
        chainDiagnostics.push(
          `Yahoo Finance primary OK (${front.hostUsed || 'query1'}): ${contracts.length} quotes across ${ingestedExps}/${allExps.length} expirations.`
        );
        yahooSuccessResult = {
          instrumentSpec: spec,
          fetchedAtIso,
          spotPrice,
          expirationsAvailableCount: allExps.length,
          expirationsIngestedCount: ingestedExps,
          contracts,
          isStaleFallback: false,
          chainDiagnostics,
          sourceStatus: {
            sourceId: 'YAHOO_FINANCE_OPTIONS_CHAIN',
            providerName: `Yahoo Finance Public Options (${spec.yahooOptionsSymbol})`,
            status: 'OPERATIONAL_VERIFIED',
            delayDisclosure: 'Free public OPRA-derived snapshot (~15 min delayed during US market hours; EOD after close)',
            lastCheckedAtIso: fetchedAtIso,
            httpStatus: front.httpStatus,
            recordsIngested: contracts.length,
            detailEn: `Ingested ${contracts.length} real option quotes for ${spec.yahooOptionsSymbol} (spot=$${spotPrice.toFixed(
              2
            )}) across ${ingestedExps}/${allExps.length} multi-horizon expirations (0DTE/Weekly/Monthly/Quarterly).`,
          },
        };
      }
    }
  }

  if (yahooSuccessResult) {
    optionsChainCache.set(key, { fetchedAtMs: nowMs, result: yahooSuccessResult });
    return yahooSuccessResult;
  }

  // Secondary free zero-cookie fallback: Nasdaq Public OPRA Options Chain (GLD, QQQ, NDX)
  if (key === 'GLD' || key === 'QQQ' || key === 'NDX') {
    const nasdaqRes = await fetchNasdaqPublicOptionsChain(key);
    const mergedDiag = [...chainDiagnostics, ...(nasdaqRes.chainDiagnostics || [])];
    if (nasdaqRes.contracts.filter((c) => c.ivQuality === 'OBSERVED_VALID').length >= 8) {
      const recovered = { ...nasdaqRes, chainDiagnostics: mergedDiag };
      optionsChainCache.set(key, { fetchedAtMs: nowMs, result: recovered });
      return recovered;
    }
    chainDiagnostics.push(...(nasdaqRes.chainDiagnostics || []));
  }

  // Verified stale-while-error fallback (strictly capped at 25m age with explicit stale disclosure)
  if (
    cached &&
    cached.result.contracts.length > 0 &&
    nowMs - cached.fetchedAtMs < MAX_STALE_OPTIONS_AGE_MS
  ) {
    const ageMin = Math.max(1, Math.round((nowMs - cached.fetchedAtMs) / 60000));
    return {
      ...cached.result,
      isStaleFallback: true,
      chainDiagnostics: [...chainDiagnostics, `Serving last verified public options chain (${ageMin}m old) while upstream recovers.`],
      sourceStatus: {
        ...cached.result.sourceStatus,
        delayDisclosure: `Stale cached public chain (${ageMin}m old — upstream refresh failed, zero fabricated data).`,
      },
    };
  }

  // Honest UNAVAILABLE when both primary and fallback fail and no recent verified chain exists
  return {
    instrumentSpec: spec,
    fetchedAtIso,
    spotPrice: null,
    expirationsAvailableCount: 0,
    expirationsIngestedCount: 0,
    contracts: [],
    isStaleFallback: false,
    chainDiagnostics,
    sourceStatus: {
      sourceId: 'YAHOO_FINANCE_OPTIONS_CHAIN',
      providerName: `Yahoo Finance + Nasdaq Public Options (${spec.yahooOptionsSymbol})`,
      status: 'UNAVAILABLE_LICENSED_OR_BLOCKED',
      delayDisclosure: 'Delayed ~15 min public equity/index options feed unavailable',
      lastCheckedAtIso: fetchedAtIso,
      httpStatus: lastYahooHttpStatus,
      recordsIngested: 0,
      detailEn: `All free public options sources failed (${chainDiagnostics.join(' | ')}); zero synthetic options contracts fabricated.`,
    },
  };
}

// ============================================================================
// CFTC Public Reporting Socrata API (Official Weekly Options-Only Positioning)
// ============================================================================
const CFTC_CACHE_TTL_MS = 30 * 60 * 1000; // Weekly data -> 30-min cache
const cftcCache = new Map<string, { fetchedAtMs: number; result: CftcAcquisitionResult }>();

function computeFridayReleaseIsoFromTuesdayReport(reportDateIso: string): string {
  // CFTC Commitments of Traders positions are as-of Tuesday close and published Friday 15:30 ET (~20:30 UTC).
  // Adding 3 calendar days to Tuesday yields Friday 20:30:00Z, strictly preventing look-ahead bias!
  const base = new Date(`${reportDateIso.slice(0, 10)}T20:30:00Z`);
  if (Number.isNaN(base.getTime())) return `${reportDateIso.slice(0, 10)}T20:30:00Z`;
  base.setUTCDate(base.getUTCDate() + 3);
  return base.toISOString();
}

export async function fetchCftcOptionsOnlyPositioningHistory(
  instrumentKey: 'GC' | 'NQ',
  limit: number = 120,
  forceRefresh: boolean = false
): Promise<CftcAcquisitionResult> {
  const safeLimit = Math.max(20, Math.min(200, Math.floor(limit)));
  const cacheKey = `${instrumentKey}_${safeLimit}`;
  const nowMs = Date.now();
  const cached = cftcCache.get(cacheKey);
  if (!forceRefresh && cached && nowMs - cached.fetchedAtMs < CFTC_CACHE_TTL_MS) {
    return cached.result;
  }

  const fetchedAtIso = new Date(nowMs).toISOString();
  const isGc = instrumentKey === 'GC';
  const contractCode = isGc ? '088691' : '209742';
  const combinedResource = isGc ? 'kh3c-gbw2.json' : 'yw9f-hn96.json';
  const futuresOnlyResource = isGc ? '72hh-3qpy.json' : 'gpe5-46if.json';

  const combUrl = `https://publicreporting.cftc.gov/resource/${combinedResource}?cftc_contract_market_code=${contractCode}&$order=report_date_as_yyyy_mm_dd%20DESC&$limit=${safeLimit}`;
  const futUrl = `https://publicreporting.cftc.gov/resource/${futuresOnlyResource}?cftc_contract_market_code=${contractCode}&$order=report_date_as_yyyy_mm_dd%20DESC&$limit=${safeLimit}`;

  try {
    const [rComb, rFut] = await Promise.all([
      safeRegistryFetch('CFTC_PUBLIC_SOCRATA_COT', combUrl, { headers: { Accept: 'application/json' } }, 7000),
      safeRegistryFetch('CFTC_PUBLIC_SOCRATA_COT', futUrl, { headers: { Accept: 'application/json' } }, 7000),
    ]);

    if (!rComb.ok || !rFut.ok) {
      return {
        instrumentKey,
        contractCode,
        fetchedAtIso,
        records: [],
        sourceStatus: {
          sourceId: 'CFTC_PUBLIC_SOCRATA_COT',
          providerName: `CFTC Public Reporting API (${contractCode})`,
          status: 'UNAVAILABLE_LICENSED_OR_BLOCKED',
          delayDisclosure: 'Official weekly CFTC COT (Tuesday close, released Friday 15:30 ET)',
          lastCheckedAtIso: fetchedAtIso,
          httpStatus: !rComb.ok ? rComb.status : rFut.status,
          recordsIngested: 0,
          detailEn: `CFTC Socrata API returned HTTP ${rComb.status}/${rFut.status}; zero positioning records fabricated.`,
        },
      };
    }

    const combRows: any[] = await rComb.json();
    const futRows: any[] = await rFut.json();
    const futByDate = new Map<string, any>();
    for (const f of Array.isArray(futRows) ? futRows : []) {
      const d = String(f?.report_date_as_yyyy_mm_dd || '').slice(0, 10);
      if (d) futByDate.set(d, f);
    }

    const records: CftcOptionsOnlyPositioningRecord[] = [];
    for (const c of Array.isArray(combRows) ? combRows : []) {
      const d = String(c?.report_date_as_yyyy_mm_dd || '').slice(0, 10);
      const f = futByDate.get(d);
      if (!d || !f) continue;

      const combOi = Number(c?.open_interest_all);
      const futOi = Number(f?.open_interest_all);
      if (!Number.isFinite(combOi) || !Number.isFinite(futOi) || combOi <= 0) continue;

      const optionsOnlyOi = Math.max(0, combOi - futOi);
      const optionsSharePct = (optionsOnlyOi / combOi) * 100;

      // Exact CFTC Disaggregated (Gold) vs TFF (Nasdaq-100) column mapping
      // Note: CFTC Disaggregated uses double underscore on swap__positions_short_all!
      const dealerCombLong = isGc ? Number(c?.swap_positions_long_all ?? 0) : Number(c?.dealer_positions_long_all ?? 0);
      const dealerCombShort = isGc
        ? Number(c?.swap__positions_short_all ?? c?.swap_positions_short_all ?? 0)
        : Number(c?.dealer_positions_short_all ?? 0);
      const dealerFutLong = isGc ? Number(f?.swap_positions_long_all ?? 0) : Number(f?.dealer_positions_long_all ?? 0);
      const dealerFutShort = isGc
        ? Number(f?.swap__positions_short_all ?? f?.swap_positions_short_all ?? 0)
        : Number(f?.dealer_positions_short_all ?? 0);

      const specCombLong = isGc ? Number(c?.m_money_positions_long_all ?? 0) : Number(c?.lev_money_positions_long ?? 0);
      const specCombShort = isGc ? Number(c?.m_money_positions_short_all ?? 0) : Number(c?.lev_money_positions_short ?? 0);
      const specFutLong = isGc ? Number(f?.m_money_positions_long_all ?? 0) : Number(f?.lev_money_positions_long ?? 0);
      const specFutShort = isGc ? Number(f?.m_money_positions_short_all ?? 0) : Number(f?.lev_money_positions_short ?? 0);

      const dealerCombinedNet = dealerCombLong - dealerCombShort;
      const dealerFuturesOnlyNet = dealerFutLong - dealerFutShort;
      const dealerOptionsOnlyNet = dealerCombinedNet - dealerFuturesOnlyNet;

      const speculatorCombinedNet = specCombLong - specCombShort;
      const speculatorFuturesOnlyNet = specFutLong - specFutShort;
      const speculatorOptionsOnlyNet = speculatorCombinedNet - speculatorFuturesOnlyNet;

      const dealerOptionsNetPct = optionsOnlyOi > 0 ? (dealerOptionsOnlyNet / optionsOnlyOi) * 100 : 0;

      records.push({
        reportDateIso: d,
        effectivePublicationDateIso: computeFridayReleaseIsoFromTuesdayReport(d),
        contractCode,
        marketName: String(c?.market_and_exchange_names || (isGc ? 'GOLD - COMEX' : 'NASDAQ-100 E-MINI - CME')),
        combinedOpenInterest: combOi,
        futuresOnlyOpenInterest: futOi,
        optionsOnlyDeltaAdjustedOi: optionsOnlyOi,
        optionsShareOfTotalOiPct: parseFloat(optionsSharePct.toFixed(2)),
        dealerCombinedNet,
        dealerFuturesOnlyNet,
        dealerOptionsOnlyNet,
        speculatorCombinedNet,
        speculatorFuturesOnlyNet,
        speculatorOptionsOnlyNet,
        dealerOptionsNetPctOfOptionsOi: parseFloat(dealerOptionsNetPct.toFixed(2)),
      });
    }

    // Sort chronologically ascending (oldest -> newest) for causal modeling
    records.sort((a, b) => a.reportDateIso.localeCompare(b.reportDateIso));

    const latest = records[records.length - 1] || null;
    const result: CftcAcquisitionResult = {
      instrumentKey,
      contractCode,
      fetchedAtIso,
      records,
      sourceStatus: {
        sourceId: 'CFTC_PUBLIC_SOCRATA_COT',
        providerName: `CFTC Official ${isGc ? 'Disaggregated' : 'TFF'} COT (${contractCode})`,
        status: records.length > 0 ? 'OPERATIONAL_VERIFIED' : 'PARTIAL',
        delayDisclosure: 'Official weekly Tuesday-close positioning, released Friday 15:30 ET (strictly publication-aligned)',
        lastCheckedAtIso: fetchedAtIso,
        httpStatus: 200,
        recordsIngested: records.length,
        detailEn: latest
          ? `Ingested ${records.length} weekly CFTC Combined-minus-Futures official Options-Only records (${records[0].reportDateIso} to ${latest.reportDateIso}). Latest Options-Only OI=${latest.optionsOnlyDeltaAdjustedOi.toLocaleString()} (${latest.optionsShareOfTotalOiPct}% of total OI), Dealer Options-Only Net=${latest.dealerOptionsOnlyNet.toLocaleString()}.`
          : 'No aligned Combined/Futures-Only CFTC rows found.',
      },
    };
    cftcCache.set(cacheKey, { fetchedAtMs: nowMs, result });
    return result;
  } catch (err: any) {
    return {
      instrumentKey,
      contractCode,
      fetchedAtIso,
      records: [],
      sourceStatus: {
        sourceId: 'CFTC_PUBLIC_SOCRATA_COT',
        providerName: `CFTC Public Reporting API (${contractCode})`,
        status: 'UNAVAILABLE_LICENSED_OR_BLOCKED',
        delayDisclosure: 'Official weekly CFTC COT (Tuesday close, released Friday 15:30 ET)',
        lastCheckedAtIso: fetchedAtIso,
        httpStatus: 0,
        recordsIngested: 0,
        detailEn: `CFTC fetch failed (${err?.message || 'network error'}); zero synthetic records fabricated.`,
      },
    };
  }
}

// ============================================================================
// Yahoo Finance Historical Daily OHLCV (Realized Vol, ADV, Causal Validation)
// ============================================================================
const DAILY_BARS_CACHE_TTL_MS = 15 * 60 * 1000;
const dailyBarsCache = new Map<string, { fetchedAtMs: number; result: DailyOhlcvAcquisitionResult }>();

export async function fetchYahooHistoricalDailyBars(
  yahooSymbol: string,
  range: '6mo' | '1y' | '2y' = '2y',
  forceRefresh: boolean = false
): Promise<DailyOhlcvAcquisitionResult> {
  const cacheKey = `${yahooSymbol}_${range}`;
  const nowMs = Date.now();
  const cached = dailyBarsCache.get(cacheKey);
  if (!forceRefresh && cached && nowMs - cached.fetchedAtMs < DAILY_BARS_CACHE_TTL_MS) {
    return cached.result;
  }

  const fetchedAtIso = new Date(nowMs).toISOString();
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    yahooSymbol
  )}?range=${encodeURIComponent(range)}&interval=1d`;

  try {
    const res = await safeRegistryFetch(
      'YAHOO_FINANCE_PUBLIC_CHART',
      url,
      {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; GDF-OptionsIntelligence/2.0)',
          Accept: 'application/json',
        },
      },
      6000
    );
    if (!res.ok) {
      return {
        yahooSymbol,
        fetchedAtIso,
        bars: [],
        realizedVol20dAnnualizedPct: null,
        avgDailyDollarVolume20dUsd: null,
        sourceStatus: {
          sourceId: 'YAHOO_FINANCE_HISTORICAL_OHLCV',
          providerName: `Yahoo Finance Daily Chart (${yahooSymbol})`,
          status: 'UNAVAILABLE_LICENSED_OR_BLOCKED',
          delayDisclosure: 'Free historical daily OHLCV',
          lastCheckedAtIso: fetchedAtIso,
          httpStatus: res.status,
          recordsIngested: 0,
          detailEn: `HTTP ${res.status} fetching ${yahooSymbol} historical daily bars.`,
        },
      };
    }

    const data: any = await res.json();
    const r0 = data?.chart?.result?.[0];
    const ts: number[] = Array.isArray(r0?.timestamp) ? r0.timestamp : [];
    const q = r0?.indicators?.quote?.[0] || {};
    const bars: HistoricalDailyBar[] = [];

    for (let i = 0; i < ts.length; i++) {
      const c = Number(q.close?.[i]);
      const o = Number(q.open?.[i] ?? c);
      const h = Number(q.high?.[i] ?? c);
      const l = Number(q.low?.[i] ?? c);
      const v = Number(q.volume?.[i] ?? 0);
      if (!Number.isFinite(c) || c <= 0) continue;
      const tMs = ts[i] * 1000;
      bars.push({
        dateIso: new Date(tMs).toISOString().slice(0, 10),
        timestampMs: tMs,
        open: Number.isFinite(o) && o > 0 ? o : c,
        high: Number.isFinite(h) && h > 0 ? h : c,
        low: Number.isFinite(l) && l > 0 ? l : c,
        close: c,
        volume: Number.isFinite(v) && v >= 0 ? v : 0,
      });
    }

    // 20-day annualized realized vol (252 trading days)
    let realizedVol20dAnnualizedPct: number | null = null;
    if (bars.length >= 21) {
      const recent = bars.slice(-21);
      const rets: number[] = [];
      for (let i = 1; i < recent.length; i++) {
        rets.push(Math.log(recent[i].close / recent[i - 1].close));
      }
      const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
      const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Math.max(1, rets.length - 1);
      realizedVol20dAnnualizedPct = parseFloat((Math.sqrt(variance * 252) * 100).toFixed(2));
    }

    // 20-day Average Daily Dollar Volume (non-zero volume days)
    const volDays = bars.slice(-20).filter((b) => b.volume > 0);
    const contractMult = yahooSymbol === 'GC=F' ? 100 : yahooSymbol === 'NQ=F' ? 20 : 1;
    const avgDailyDollarVolume20dUsd =
      volDays.length >= 5
        ? parseFloat(
            (volDays.reduce((a, b) => a + b.close * b.volume * contractMult, 0) / volDays.length).toFixed(0)
          )
        : null;

    const result: DailyOhlcvAcquisitionResult = {
      yahooSymbol,
      fetchedAtIso,
      bars,
      realizedVol20dAnnualizedPct,
      avgDailyDollarVolume20dUsd,
      sourceStatus: {
        sourceId: 'YAHOO_FINANCE_HISTORICAL_OHLCV',
        providerName: `Yahoo Finance Daily OHLCV (${yahooSymbol})`,
        status: bars.length > 0 ? 'OPERATIONAL_VERIFIED' : 'PARTIAL',
        delayDisclosure: 'Free historical daily OHLCV (252 trading days/yr convention)',
        lastCheckedAtIso: fetchedAtIso,
        httpStatus: 200,
        recordsIngested: bars.length,
        detailEn:
          bars.length > 0
            ? `Ingested ${bars.length} real daily bars (${bars[0].dateIso} to ${bars[bars.length - 1].dateIso}); 20d RV=${
                realizedVol20dAnnualizedPct ?? 'N/A'
              }%, 20d ADV=${avgDailyDollarVolume20dUsd ? '$' + Math.round(avgDailyDollarVolume20dUsd / 1e6) + 'M' : 'N/A'}.`
            : `No daily bars returned for ${yahooSymbol}.`,
      },
    };
    dailyBarsCache.set(cacheKey, { fetchedAtMs: nowMs, result });
    return result;
  } catch (err: any) {
    return {
      yahooSymbol,
      fetchedAtIso,
      bars: [],
      realizedVol20dAnnualizedPct: null,
      avgDailyDollarVolume20dUsd: null,
      sourceStatus: {
        sourceId: 'YAHOO_FINANCE_HISTORICAL_OHLCV',
        providerName: `Yahoo Finance Daily OHLCV (${yahooSymbol})`,
        status: 'UNAVAILABLE_LICENSED_OR_BLOCKED',
        delayDisclosure: 'Free historical daily OHLCV',
        lastCheckedAtIso: fetchedAtIso,
        httpStatus: 0,
        recordsIngested: 0,
        detailEn: `Fetch failed (${err?.message || 'network error'}).`,
      },
    };
  }
}

// ============================================================================
// Policy-Disabled Paid / Unverified Options Sources (ZERO Outgoing Requests!)
// + Verified Free Cboe Public VIX & Put/Call Statistics Adapter
// ============================================================================
export interface CboePublicOptionsStatsSnapshot {
  fetchedAtIso: string;
  vixLastClose: number | null;
  vixLastDateIso: string | null;
  totalPutCallRatio: number | null;
  equityPutCallRatio: number | null;
  indexPutCallRatio: number | null;
  sourceStatus: FreeOptionsDataSourceStatus;
}

export async function fetchCboePublicOptionsStats(): Promise<CboePublicOptionsStatsSnapshot> {
  const nowIso = new Date().toISOString();
  let vixLastClose: number | null = null;
  let vixLastDateIso: string | null = null;
  let totalPcr: number | null = null;
  let equityPcr: number | null = null;
  let indexPcr: number | null = null;
  let httpStatus: number | null = null;

  try {
    const vixRes = await authorizedFreeFetch({
      providerId: 'CBOE_PUBLIC_OPTIONS_STATS',
      url: 'https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv',
      cacheTtlMs: 30 * 60 * 1000,
      timeoutMs: 5000,
    });
    httpStatus = vixRes.status;
    if (vixRes.ok && vixRes.bodyText.includes('DATE,OPEN')) {
      const lines = vixRes.bodyText.trim().split('\n');
      const last = lines[lines.length - 1]?.split(',');
      if (last && last.length >= 5) {
        vixLastDateIso = last[0]?.trim() || null;
        const c = Number(last[4]);
        if (Number.isFinite(c) && c > 0) vixLastClose = parseFloat(c.toFixed(2));
      }
    }
  } catch {
    // Graceful degradation
  }

  // Try latest recent weekday for Cboe official daily put/call JSON
  for (let offsetDays = 1; offsetDays <= 4; offsetDays++) {
    const dt = new Date(Date.now() - offsetDays * 86400_000);
    const day = dt.getUTCDay();
    if (day === 0 || day === 6) continue;
    const dStr = dt.toISOString().slice(0, 10);
    try {
      const pcrRes = await authorizedFreeFetch({
        providerId: 'CBOE_PUBLIC_OPTIONS_STATS',
        url: `https://cdn.cboe.com/data/us/options/market_statistics/daily/${dStr}_daily_options`,
        cacheTtlMs: 30 * 60 * 1000,
        timeoutMs: 4500,
      });
      if (pcrRes.ok) {
        const parsed: any = JSON.parse(pcrRes.bodyText);
        const ratios: any[] = Array.isArray(parsed?.ratios) ? parsed.ratios : [];
        for (const r of ratios) {
          const nm = String(r?.name || '').toUpperCase();
          const val = Number(r?.value);
          if (!Number.isFinite(val)) continue;
          if (nm.includes('TOTAL PUT/CALL')) totalPcr = val;
          else if (nm.includes('EQUITY PUT/CALL')) equityPcr = val;
          else if (nm.includes('INDEX PUT/CALL')) indexPcr = val;
        }
        if (totalPcr !== null) break;
      }
    } catch {
      // Try prior business day
    }
  }

  return {
    fetchedAtIso: nowIso,
    vixLastClose,
    vixLastDateIso,
    totalPutCallRatio: totalPcr,
    equityPutCallRatio: equityPcr,
    indexPutCallRatio: indexPcr,
    sourceStatus: {
      sourceId: 'CBOE_PUBLIC_OPTIONS_STATS',
      providerName: 'Cboe Public Options Statistics (VIX History & Daily Put/Call Ratios)',
      status: vixLastClose !== null || totalPcr !== null ? 'OPERATIONAL_VERIFIED' : 'PARTIAL',
      delayDisclosure: 'Official Cboe EOD daily statistics (FREE)',
      lastCheckedAtIso: nowIso,
      httpStatus,
      recordsIngested: (vixLastClose !== null ? 1 : 0) + (totalPcr !== null ? 1 : 0),
      detailEn: `Cboe official EOD VIX=${vixLastClose ?? 'N/A'} (${vixLastDateIso ?? 'N/A'}), Total P/C=${totalPcr ?? 'N/A'}, Equity P/C=${equityPcr ?? 'N/A'}, Index P/C=${indexPcr ?? 'N/A'}.`,
    },
  };
}

/**
 * FREE_ONLY_MODE compliance:
 * NEVER sends outgoing HTTP requests to PAID (CME Direct) or UNKNOWN/WAF-blocked (OCC mdapi) endpoints.
 * Reports their policy-disabled provenance strictly from the centralized Free Market Data Registry.
 */
export async function probeCmeAndOccAvailability(_forceRefresh: boolean = false): Promise<FreeOptionsDataSourceStatus[]> {
  const checkedIso = new Date().toISOString();
  const cmeDef = getFreeProviderDefinition('CME_DIRECT_FUTURES_OPTIONS_PAID');
  const occDef = getFreeProviderDefinition('OCC_PUBLIC_MDAPI_BLOCKED');

  return [
    {
      sourceId: 'CME_GROUP_PUBLIC_DELAYED',
      providerName: cmeDef?.providerName || 'CME Group Direct Futures Options Quotes (DISABLED — PAID)',
      status: 'UNAVAILABLE_LICENSED_OR_BLOCKED',
      delayDisclosure: 'DISABLED by FREE_ONLY_MODE (ALLOW_PAID_APIS = false); zero outgoing requests sent',
      lastCheckedAtIso: checkedIso,
      httpStatus: null,
      recordsIngested: 0,
      detailEn:
        'Permanently disabled by GDF Free-Only Policy (classified PAID). Direct strike-level COMEX GC / CME NQ chains require a paid CME license; GDF uses official free CFTC Options-Only COT instead.',
    },
    {
      sourceId: 'OCC_PUBLIC_VOLUME_OI',
      providerName: occDef?.providerName || 'OCC Public Daily Volume / OI API (DISABLED — UNKNOWN/WAF)',
      status: 'UNAVAILABLE_LICENSED_OR_BLOCKED',
      delayDisclosure: 'DISABLED by ALLOW_UNVERIFIED_PROVIDERS = false; zero outgoing requests sent',
      lastCheckedAtIso: checkedIso,
      httpStatus: null,
      recordsIngested: 0,
      detailEn:
        'Permanently disabled by GDF Free-Only Policy (classified UNKNOWN after HTTP 406 WAF challenge). Listed equity/index options use verified free Yahoo Finance + Cboe public statistics.',
    },
  ];
}

// ============================================================================
// Path-Confined Historical Persistence (data/options-intelligence-history.ndjson)
// ============================================================================
const DATA_DIR_ROOT = path.resolve(process.cwd(), 'data');
const HISTORY_FILE_PATH = path.resolve(DATA_DIR_ROOT, 'options-intelligence-history.ndjson');
const MAX_HISTORY_LINES = 2000;

function ensureConfinedHistoryFile(): string {
  const rel = path.relative(DATA_DIR_ROOT, HISTORY_FILE_PATH);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Path traversal rejected for options intelligence history store.');
  }
  if (!fs.existsSync(DATA_DIR_ROOT)) {
    fs.mkdirSync(DATA_DIR_ROOT, { recursive: true });
  }
  return HISTORY_FILE_PATH;
}

export function readPersistedOptionsHistory(
  instrumentKey?: OptionsSupportedInstrumentKey,
  limit: number = 60
): PersistedOptionsHistoryEntry[] {
  try {
    const filePath = ensureConfinedHistoryFile();
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8');
    const lines = raw.split('\n').filter((l) => l.trim().length > 0);
    const parsed: PersistedOptionsHistoryEntry[] = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line) as PersistedOptionsHistoryEntry;
        if (!obj || typeof obj.timestampIso !== 'string' || typeof obj.instrumentKey !== 'string') continue;
        if (instrumentKey && obj.instrumentKey !== instrumentKey) continue;
        parsed.push(obj);
      } catch {
        // Ignore corrupt single line
      }
    }
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    return parsed.slice(-safeLimit);
  } catch {
    return [];
  }
}

export function getLatestPriorPersistedSnapshot(
  instrumentKey: OptionsSupportedInstrumentKey,
  beforeMs?: number
): PersistedOptionsHistoryEntry | null {
  const rows = readPersistedOptionsHistory(instrumentKey, 50);
  if (rows.length === 0) return null;
  if (!beforeMs) return rows[rows.length - 1];
  for (let i = rows.length - 1; i >= 0; i--) {
    const t = Date.parse(rows[i].timestampIso);
    if (Number.isFinite(t) && t < beforeMs - 1000) {
      return rows[i];
    }
  }
  return null;
}

export function appendPersistedOptionsHistory(entry: PersistedOptionsHistoryEntry): number {
  try {
    const filePath = ensureConfinedHistoryFile();
    const existing = readPersistedOptionsHistory(undefined, MAX_HISTORY_LINES);
    const entryMs = Date.parse(entry.timestampIso);

    // Deduplicate writes within 60 seconds for the same instrument
    for (let i = existing.length - 1; i >= 0; i--) {
      if (existing[i].instrumentKey === entry.instrumentKey) {
        const prevMs = Date.parse(existing[i].timestampIso);
        if (Number.isFinite(prevMs) && Number.isFinite(entryMs) && Math.abs(entryMs - prevMs) < 60_000) {
          return existing.filter((e) => e.instrumentKey === entry.instrumentKey).length;
        }
        break;
      }
    }

    const updated = [...existing, entry].slice(-MAX_HISTORY_LINES);
    const payload = updated.map((e) => JSON.stringify(e)).join('\n') + '\n';
    fs.writeFileSync(filePath, payload, 'utf8');
    return updated.filter((e) => e.instrumentKey === entry.instrumentKey).length;
  } catch {
    return 0;
  }
}
