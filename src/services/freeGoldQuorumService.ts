/**
 * @file src/services/freeGoldQuorumService.ts
 * @description Free-Only Multi-Identity Gold & Macro Quorum Engine.
 *
 * Strictly enforces instrument identity separation — NEVER blends or averages:
 *   1. XAU/USD (XAUUSD_SPOT)             — Swissquote Public OTC BBO (LIVE FREE)
 *   2. COMEX GC (COMEX_GC_FUTURES)       — Yahoo Finance GC=F (DELAYED-FREE ~15m)
 *   3. COMEX MGC (COMEX_MGC_FUTURES)     — Yahoo Finance MGC=F (DELAYED-FREE ~15m)
 *   4. XAG/USD (XAGUSD_SPOT)             — Swissquote Public OTC BBO (LIVE FREE)
 *   5. COMEX SI (COMEX_SI_FUTURES)       — Yahoo Finance SI=F (DELAYED-FREE ~15m)
 *   6. PAXG (PAXG_SPOT_TOKEN)            — Multi-Venue Free Quorum across identical PAXG venues:
 *                                          Binance Vision, Coinbase Exchange, Kraken, OKX, CoinGecko
 *   7. ICE DXY (ICE_DXY_INDEX)           — Yahoo Finance DX-Y.NYB (DELAYED-FREE ~15m)
 *   8. USD Broad Index (FRED_DTWEXBGS)   — FRED DTWEXBGS (FREE EOD — distinct from ICE DXY)
 *   9. US 10Y Treasury Yield (US10Y)     — Yahoo ^TNX (~15m) + FRED DGS10 (EOD)
 *  10. US 2Y Treasury Yield (US2Y)       — FRED DGS2 (EOD)
 *  11. 10Y Real Yield TIPS (DFII10)      — FRED DFII10 (EOD)
 *  12. Interest-Rate Expectations (DFF)  — FRED DFF (Effective Fed Funds) + computed 2Y-DFF spread
 *
 * Cross-instrument basis diagnostics (GC - XAU/USD, PAXG - XAU/USD, 10Y - 2Y, 2Y - DFF,
 * 10Y - DFII10 Breakeven) are published strictly as separate CALCULATED_LOCAL basis rows.
 * Zero synthetic prices; returns DATA_UNAVAILABLE when all authorized free sources fail.
 */

import {
  authorizedFreeFetch,
  FREE_ONLY_DATA_POLICY,
  type FreeFetchProvenance,
  type ProviderAccessClassification,
  type ProviderDelayClass,
} from './freeMarketDataRegistry.js';

export type SegregatedInstrumentIdentity =
  | 'XAUUSD_SPOT'
  | 'COMEX_GC_FUTURES'
  | 'COMEX_MGC_MICRO_FUTURES'
  | 'XAGUSD_SPOT'
  | 'COMEX_SI_FUTURES'
  | 'PAXG_SPOT_TOKEN'
  | 'ICE_DXY_INDEX'
  | 'FRED_BROAD_USD_INDEX'
  | 'US_TREASURY_10Y_YIELD'
  | 'US_TREASURY_2Y_YIELD'
  | 'US_10Y_TIPS_REAL_YIELD'
  | 'US_EFFECTIVE_FED_FUNDS_RATE';

export type QuorumProvenanceClass =
  | 'ACTUAL_OBSERVED'
  | 'HISTORICAL_OBSERVATION'
  | 'CALCULATED_LOCAL'
  | 'UNAVAILABLE';

export interface QuorumVenueObservation {
  venueId: string;
  providerId: string;
  providerName: string;
  classification: ProviderAccessClassification;
  delayClass: ProviderDelayClass;
  delayDisclosure: string;
  price: number;
  bid: number | null;
  ask: number | null;
  unit: 'USD_PER_OZ' | 'INDEX_POINTS' | 'PERCENT_YIELD';
  sourceTimestampIso: string | null;
  lastReceivedAtIso: string;
  httpStatus: number | null;
  fromCache: boolean;
  isOutlier: boolean;
  deviationFromPrimaryBps: number | null;
}

export interface SegregatedQuorumInstrumentRow {
  instrumentIdentity: SegregatedInstrumentIdentity;
  displayName: string;
  unit: 'USD_PER_OZ' | 'INDEX_POINTS' | 'PERCENT_YIELD';
  status: 'AVAILABLE' | 'PARTIAL' | 'DATA_UNAVAILABLE';
  provenanceClassification: QuorumProvenanceClass;
  primarySource: string | null;
  primaryProviderId: string | null;
  secondarySource: string | null;
  secondaryProviderId: string | null;
  primaryPrice: number | null;
  primaryBid: number | null;
  primaryAsk: number | null;
  secondaryPrice: number | null;
  sourceTimestampIso: string | null;
  lastReceivedAtIso: string;
  discrepancyAbsolute: number | null;
  discrepancyBps: number | null;
  outlierVenuesDetected: string[];
  delayClass: ProviderDelayClass;
  delayDisclosure: string;
  reliabilityScore: number; // [0, 1]
  providerHealth: 'HEALTHY' | 'DEGRADED' | 'UNAVAILABLE';
  segregationGuaranteeNote: string;
  venueObservations: QuorumVenueObservation[];
}

export interface CrossInstrumentBasisDiagnostic {
  basisId: string;
  label: string;
  formula: string;
  value: number | null;
  unit: string;
  provenanceClassification: 'CALCULATED_LOCAL' | 'UNAVAILABLE';
  note: string;
}

export interface FreeGoldQuorumSnapshot {
  schemaVersion: '2026.12.24-v1.0-FREE-GOLD-QUORUM';
  generatedAtIso: string;
  policy: typeof FREE_ONLY_DATA_POLICY;
  strictSegregationEnforced: true;
  blendedOrAveragedAcrossIdentities: false;
  summary: {
    totalInstrumentsTracked: number;
    availableCount: number;
    unavailableCount: number;
    paxgComparableVenuesCount: number;
    paxgMaxCrossVenueDiscrepancyBps: number | null;
  };
  instruments: SegregatedQuorumInstrumentRow[];
  crossInstrumentBasisDiagnostics: CrossInstrumentBasisDiagnostic[];
}

function round4(v: number): number {
  return Number.isFinite(v) ? parseFloat(v.toFixed(4)) : 0;
}

function round2(v: number): number {
  return Number.isFinite(v) ? parseFloat(v.toFixed(2)) : 0;
}

function median(vals: number[]): number | null {
  if (vals.length === 0) return null;
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

async function fetchSwissquoteSpot(
  pair: 'XAU/USD' | 'XAG/USD',
  bypassCache: boolean
): Promise<QuorumVenueObservation | null> {
  const url = `https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/${pair}`;
  try {
    const res = await authorizedFreeFetch({
      providerId: 'SWISSQUOTE_PUBLIC_FX_METALS',
      url,
      cacheTtlMs: 25_000,
      timeoutMs: 5500,
      maxRetries: 1,
      bypassCache,
    });
    if (!res.ok) return null;
    const json = JSON.parse(res.bodyText);
    if (!Array.isArray(json) || json.length === 0) return null;
    const entry = json[0];
    const profiles = Array.isArray(entry?.spreadProfilePrices) ? entry.spreadProfilePrices : [];
    const chosen = profiles.find((p: any) => p?.spreadProfile === 'prime') || profiles[0];
    const bid = Number(chosen?.bid);
    const ask = Number(chosen?.ask);
    if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask <= 0) return null;
    const mid = 0.5 * (bid + ask);
    const tsMs = Number(entry?.ts);
    const sourceTs = Number.isFinite(tsMs) && tsMs > 1_500_000_000_000 ? new Date(tsMs).toISOString() : null;
    return {
      venueId: `SWISSQUOTE_${pair.replace('/', '')}`,
      providerId: res.provenance.providerId,
      providerName: res.provenance.providerName,
      classification: res.provenance.classification,
      delayClass: res.provenance.delayClass,
      delayDisclosure: res.provenance.delayDisclosure,
      price: round4(mid),
      bid: round4(bid),
      ask: round4(ask),
      unit: 'USD_PER_OZ',
      sourceTimestampIso: sourceTs,
      lastReceivedAtIso: res.provenance.fetchedAtIso,
      httpStatus: res.status,
      fromCache: res.provenance.fromCache,
      isOutlier: false,
      deviationFromPrimaryBps: 0,
    };
  } catch {
    return null;
  }
}

async function fetchYahooChartQuote(
  yahooSymbol: string,
  unit: 'USD_PER_OZ' | 'INDEX_POINTS' | 'PERCENT_YIELD',
  bypassCache: boolean
): Promise<QuorumVenueObservation | null> {
  const encoded = encodeURIComponent(yahooSymbol);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encoded}?interval=5m&range=1d`;
  try {
    const res = await authorizedFreeFetch({
      providerId: 'YAHOO_FINANCE_PUBLIC_CHART',
      url,
      cacheTtlMs: 60_000,
      timeoutMs: 6000,
      maxRetries: 1,
      bypassCache,
    });
    if (!res.ok) return null;
    const json = JSON.parse(res.bodyText);
    const meta = json?.chart?.result?.[0]?.meta;
    const price = Number(meta?.regularMarketPrice ?? meta?.chartPreviousClose);
    if (!Number.isFinite(price) || price <= 0) return null;
    const marketTimeSec = Number(meta?.regularMarketTime);
    const sourceTs =
      Number.isFinite(marketTimeSec) && marketTimeSec > 1_500_000_000
        ? new Date(marketTimeSec * 1000).toISOString()
        : null;
    return {
      venueId: `YAHOO_${yahooSymbol}`,
      providerId: res.provenance.providerId,
      providerName: `${res.provenance.providerName} (${yahooSymbol})`,
      classification: res.provenance.classification,
      delayClass: res.provenance.delayClass,
      delayDisclosure: res.provenance.delayDisclosure,
      price: round4(price),
      bid: null,
      ask: null,
      unit,
      sourceTimestampIso: sourceTs,
      lastReceivedAtIso: res.provenance.fetchedAtIso,
      httpStatus: res.status,
      fromCache: res.provenance.fromCache,
      isOutlier: false,
      deviationFromPrimaryBps: 0,
    };
  } catch {
    return null;
  }
}

async function fetchFredSeriesLatest(
  seriesId: 'DGS10' | 'DGS2' | 'DFII10' | 'DFF' | 'DTWEXBGS',
  unit: 'INDEX_POINTS' | 'PERCENT_YIELD',
  bypassCache: boolean
): Promise<QuorumVenueObservation | null> {
  const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${seriesId}`;
  try {
    const res = await authorizedFreeFetch({
      providerId: 'FRED_ST_LOUIS_CSV',
      url,
      cacheTtlMs: 15 * 60_000,
      timeoutMs: 6500,
      maxRetries: 1,
      bypassCache,
    });
    if (!res.ok) return null;
    const lines = res.bodyText.trim().split(/\r?\n/);
    for (let i = lines.length - 1; i >= 1; i--) {
      const parts = lines[i].split(',');
      if (parts.length < 2) continue;
      const dateStr = parts[0].trim();
      const valStr = parts[1].trim();
      if (!valStr || valStr === '.') continue;
      const val = Number(valStr);
      if (Number.isFinite(val)) {
        return {
          venueId: `FRED_${seriesId}`,
          providerId: res.provenance.providerId,
          providerName: `FRED St. Louis (${seriesId})`,
          classification: res.provenance.classification,
          delayClass: res.provenance.delayClass,
          delayDisclosure: res.provenance.delayDisclosure,
          price: round4(val),
          bid: null,
          ask: null,
          unit,
          sourceTimestampIso: `${dateStr}T00:00:00.000Z`,
          lastReceivedAtIso: res.provenance.fetchedAtIso,
          httpStatus: res.status,
          fromCache: res.provenance.fromCache,
          isOutlier: false,
          deviationFromPrimaryBps: null,
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function fetchPaxgComparableVenues(bypassCache: boolean): Promise<QuorumVenueObservation[]> {
  const fetchers: Promise<QuorumVenueObservation | null>[] = [
    // 1. Binance Vision PAXGUSDT bookTicker
    (async () => {
      try {
        const res = await authorizedFreeFetch({
          providerId: 'BINANCE_PUBLIC_VISION',
          url: 'https://data-api.binance.vision/api/v3/ticker/bookTicker?symbol=PAXGUSDT',
          cacheTtlMs: 25_000,
          timeoutMs: 5000,
          maxRetries: 1,
          bypassCache,
        });
        if (!res.ok) return null;
        const j = JSON.parse(res.bodyText);
        const bid = Number(j?.bidPrice);
        const ask = Number(j?.askPrice);
        if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0) return null;
        return {
          venueId: 'BINANCE_VISION_PAXGUSDT',
          providerId: res.provenance.providerId,
          providerName: 'Binance Vision (PAXGUSDT)',
          classification: res.provenance.classification,
          delayClass: res.provenance.delayClass,
          delayDisclosure: res.provenance.delayDisclosure,
          price: round4(0.5 * (bid + ask)),
          bid: round4(bid),
          ask: round4(ask),
          unit: 'USD_PER_OZ',
          sourceTimestampIso: res.provenance.fetchedAtIso,
          lastReceivedAtIso: res.provenance.fetchedAtIso,
          httpStatus: res.status,
          fromCache: res.provenance.fromCache,
          isOutlier: false,
          deviationFromPrimaryBps: null,
        };
      } catch {
        return null;
      }
    })(),

    // 2. Coinbase Exchange PAXG-USD ticker
    (async () => {
      try {
        const res = await authorizedFreeFetch({
          providerId: 'COINBASE_EXCHANGE_PUBLIC',
          url: 'https://api.exchange.coinbase.com/products/PAXG-USD/ticker',
          cacheTtlMs: 25_000,
          timeoutMs: 5000,
          maxRetries: 1,
          bypassCache,
        });
        if (!res.ok) return null;
        const j = JSON.parse(res.bodyText);
        const price = Number(j?.price);
        const bid = Number(j?.bid);
        const ask = Number(j?.ask);
        if (!Number.isFinite(price) || price <= 0) return null;
        return {
          venueId: 'COINBASE_PAXG_USD',
          providerId: res.provenance.providerId,
          providerName: 'Coinbase Exchange (PAXG-USD)',
          classification: res.provenance.classification,
          delayClass: res.provenance.delayClass,
          delayDisclosure: res.provenance.delayDisclosure,
          price: round4(price),
          bid: Number.isFinite(bid) && bid > 0 ? round4(bid) : null,
          ask: Number.isFinite(ask) && ask > 0 ? round4(ask) : null,
          unit: 'USD_PER_OZ',
          sourceTimestampIso: typeof j?.time === 'string' ? j.time : res.provenance.fetchedAtIso,
          lastReceivedAtIso: res.provenance.fetchedAtIso,
          httpStatus: res.status,
          fromCache: res.provenance.fromCache,
          isOutlier: false,
          deviationFromPrimaryBps: null,
        };
      } catch {
        return null;
      }
    })(),

    // 3. Kraken PAXGUSD ticker
    (async () => {
      try {
        const res = await authorizedFreeFetch({
          providerId: 'KRAKEN_PUBLIC_API',
          url: 'https://api.kraken.com/0/public/Ticker?pair=PAXGUSD',
          cacheTtlMs: 25_000,
          timeoutMs: 5000,
          maxRetries: 1,
          bypassCache,
        });
        if (!res.ok) return null;
        const j = JSON.parse(res.bodyText);
        const pairObj = j?.result ? Object.values(j.result)[0] as any : null;
        const ask = Number(pairObj?.a?.[0]);
        const bid = Number(pairObj?.b?.[0]);
        const last = Number(pairObj?.c?.[0]);
        const price = Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 ? 0.5 * (bid + ask) : last;
        if (!Number.isFinite(price) || price <= 0) return null;
        return {
          venueId: 'KRAKEN_PAXGUSD',
          providerId: res.provenance.providerId,
          providerName: 'Kraken Public (PAXGUSD)',
          classification: res.provenance.classification,
          delayClass: res.provenance.delayClass,
          delayDisclosure: res.provenance.delayDisclosure,
          price: round4(price),
          bid: Number.isFinite(bid) && bid > 0 ? round4(bid) : null,
          ask: Number.isFinite(ask) && ask > 0 ? round4(ask) : null,
          unit: 'USD_PER_OZ',
          sourceTimestampIso: res.provenance.fetchedAtIso,
          lastReceivedAtIso: res.provenance.fetchedAtIso,
          httpStatus: res.status,
          fromCache: res.provenance.fromCache,
          isOutlier: false,
          deviationFromPrimaryBps: null,
        };
      } catch {
        return null;
      }
    })(),

    // 4. OKX PAXG-USDT ticker
    (async () => {
      try {
        const res = await authorizedFreeFetch({
          providerId: 'OKX_BYBIT_PUBLIC_EXCHANGES',
          url: 'https://www.okx.com/api/v5/market/ticker?instId=PAXG-USDT',
          cacheTtlMs: 25_000,
          timeoutMs: 5000,
          maxRetries: 1,
          bypassCache,
        });
        if (!res.ok) return null;
        const j = JSON.parse(res.bodyText);
        const d = j?.data?.[0];
        const bid = Number(d?.bidPx);
        const ask = Number(d?.askPx);
        const last = Number(d?.last);
        const price = Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 ? 0.5 * (bid + ask) : last;
        if (!Number.isFinite(price) || price <= 0) return null;
        const tsNum = Number(d?.ts);
        return {
          venueId: 'OKX_PAXG_USDT',
          providerId: res.provenance.providerId,
          providerName: 'OKX Public (PAXG-USDT)',
          classification: res.provenance.classification,
          delayClass: res.provenance.delayClass,
          delayDisclosure: res.provenance.delayDisclosure,
          price: round4(price),
          bid: Number.isFinite(bid) && bid > 0 ? round4(bid) : null,
          ask: Number.isFinite(ask) && ask > 0 ? round4(ask) : null,
          unit: 'USD_PER_OZ',
          sourceTimestampIso: Number.isFinite(tsNum) && tsNum > 1_500_000_000_000 ? new Date(tsNum).toISOString() : res.provenance.fetchedAtIso,
          lastReceivedAtIso: res.provenance.fetchedAtIso,
          httpStatus: res.status,
          fromCache: res.provenance.fromCache,
          isOutlier: false,
          deviationFromPrimaryBps: null,
        };
      } catch {
        return null;
      }
    })(),

    // 5. CoinGecko Free API pax-gold
    (async () => {
      try {
        const res = await authorizedFreeFetch({
          providerId: 'COINGECKO_FREE_API',
          url: 'https://api.coingecko.com/api/v3/simple/price?ids=pax-gold&vs_currencies=usd&include_last_updated_at=true',
          cacheTtlMs: 90_000,
          timeoutMs: 5000,
          maxRetries: 1,
          bypassCache,
        });
        if (!res.ok) return null;
        const j = JSON.parse(res.bodyText);
        const price = Number(j?.['pax-gold']?.usd);
        const updSec = Number(j?.['pax-gold']?.last_updated_at);
        if (!Number.isFinite(price) || price <= 0) return null;
        return {
          venueId: 'COINGECKO_PAXG',
          providerId: res.provenance.providerId,
          providerName: 'CoinGecko Free API (pax-gold)',
          classification: res.provenance.classification,
          delayClass: res.provenance.delayClass,
          delayDisclosure: res.provenance.delayDisclosure,
          price: round4(price),
          bid: null,
          ask: null,
          unit: 'USD_PER_OZ',
          sourceTimestampIso: Number.isFinite(updSec) && updSec > 1_500_000_000 ? new Date(updSec * 1000).toISOString() : res.provenance.fetchedAtIso,
          lastReceivedAtIso: res.provenance.fetchedAtIso,
          httpStatus: res.status,
          fromCache: res.provenance.fromCache,
          isOutlier: false,
          deviationFromPrimaryBps: null,
        };
      } catch {
        return null;
      }
    })(),
  ];

  const settled = await Promise.all(fetchers);
  return settled.filter((x): x is QuorumVenueObservation => x !== null);
}

function buildSegregatedRow(params: {
  instrumentIdentity: SegregatedInstrumentIdentity;
  displayName: string;
  unit: 'USD_PER_OZ' | 'INDEX_POINTS' | 'PERCENT_YIELD';
  observations: QuorumVenueObservation[];
  segregationGuaranteeNote: string;
  outlierThresholdBps?: number;
  nowIso: string;
}): SegregatedQuorumInstrumentRow {
  const { instrumentIdentity, displayName, unit, observations, segregationGuaranteeNote, nowIso } = params;
  const outlierBpsLimit = params.outlierThresholdBps ?? 75;

  if (observations.length === 0) {
    return {
      instrumentIdentity,
      displayName,
      unit,
      status: 'DATA_UNAVAILABLE',
      provenanceClassification: 'UNAVAILABLE',
      primarySource: null,
      primaryProviderId: null,
      secondarySource: null,
      secondaryProviderId: null,
      primaryPrice: null,
      primaryBid: null,
      primaryAsk: null,
      secondaryPrice: null,
      sourceTimestampIso: null,
      lastReceivedAtIso: nowIso,
      discrepancyAbsolute: null,
      discrepancyBps: null,
      outlierVenuesDetected: [],
      delayClass: 'UNAVAILABLE',
      delayDisclosure: 'All authorized free sources unavailable; zero synthetic data generated.',
      reliabilityScore: 0,
      providerHealth: 'UNAVAILABLE',
      segregationGuaranteeNote,
      venueObservations: [],
    };
  }

  const primary = observations[0];
  const secondary = observations.length > 1 ? observations[1] : null;
  const med = median(observations.map((o) => o.price)) ?? primary.price;

  const outliers: string[] = [];
  let maxDiscrepancyAbs: number | null = null;
  let maxDiscrepancyBps: number | null = null;

  const annotated = observations.map((obs) => {
    const absDiff = Math.abs(obs.price - primary.price);
    const bpsFromPrimary =
      unit === 'PERCENT_YIELD'
        ? round2(absDiff * 100) // yield bps (0.01% = 1 bp)
        : primary.price > 0
        ? round2((absDiff / primary.price) * 10_000)
        : null;
    const bpsFromMed =
      unit === 'PERCENT_YIELD'
        ? Math.abs(obs.price - med) * 100
        : med > 0
        ? (Math.abs(obs.price - med) / med) * 10_000
        : 0;
    const isOutlier = observations.length >= 3 && bpsFromMed > outlierBpsLimit;
    if (isOutlier) outliers.push(obs.venueId);

    if (obs.venueId !== primary.venueId && bpsFromPrimary !== null) {
      if (maxDiscrepancyBps === null || bpsFromPrimary > maxDiscrepancyBps) {
        maxDiscrepancyBps = bpsFromPrimary;
        maxDiscrepancyAbs = round4(absDiff);
      }
    }

    return {
      ...obs,
      isOutlier,
      deviationFromPrimaryBps: obs.venueId === primary.venueId ? 0 : bpsFromPrimary,
    };
  });

  const baseRel =
    primary.delayClass === 'REAL_TIME_PUBLIC'
      ? 0.92
      : primary.delayClass === 'DELAYED_15M'
      ? 0.82
      : 0.78;
  const multiVenueBonus = Math.min(0.08, (observations.length - 1) * 0.03);
  const outlierPenalty = outliers.length * 0.08;
  const reliabilityScore = round2(Math.max(0.25, Math.min(0.99, baseRel + multiVenueBonus - outlierPenalty)));

  return {
    instrumentIdentity,
    displayName,
    unit,
    status: outliers.length > 0 ? 'PARTIAL' : 'AVAILABLE',
    provenanceClassification:
      primary.delayClass === 'EOD_DAILY' ? 'HISTORICAL_OBSERVATION' : 'ACTUAL_OBSERVED',
    primarySource: primary.providerName,
    primaryProviderId: primary.providerId,
    secondarySource: secondary ? secondary.providerName : null,
    secondaryProviderId: secondary ? secondary.providerId : null,
    primaryPrice: primary.price,
    primaryBid: primary.bid,
    primaryAsk: primary.ask,
    secondaryPrice: secondary ? secondary.price : null,
    sourceTimestampIso: primary.sourceTimestampIso,
    lastReceivedAtIso: primary.lastReceivedAtIso,
    discrepancyAbsolute: maxDiscrepancyAbs,
    discrepancyBps: maxDiscrepancyBps,
    outlierVenuesDetected: outliers,
    delayClass: primary.delayClass,
    delayDisclosure: primary.delayDisclosure,
    reliabilityScore,
    providerHealth: outliers.length > 0 ? 'DEGRADED' : 'HEALTHY',
    segregationGuaranteeNote,
    venueObservations: annotated,
  };
}

let cachedQuorumSnapshot: { fetchedAtMs: number; snapshot: FreeGoldQuorumSnapshot } | null = null;
const QUORUM_CACHE_TTL_MS = 30_000;

export async function fetchFreeGoldMultiIdentityQuorum(
  forceRefresh: boolean = false
): Promise<FreeGoldQuorumSnapshot> {
  const nowMs = Date.now();
  if (!forceRefresh && cachedQuorumSnapshot && nowMs - cachedQuorumSnapshot.fetchedAtMs < QUORUM_CACHE_TTL_MS) {
    return cachedQuorumSnapshot.snapshot;
  }

  const nowIso = new Date(nowMs).toISOString();

  const [
    xauSpot,
    xagSpot,
    comexGc,
    comexMgc,
    comexSi,
    paxgVenues,
    iceDxy,
    fredBroadUsd,
    yahooTnx,
    fredDgs10,
    fredDgs2,
    fredDfii10,
    fredDff,
  ] = await Promise.all([
    fetchSwissquoteSpot('XAU/USD', forceRefresh),
    fetchSwissquoteSpot('XAG/USD', forceRefresh),
    fetchYahooChartQuote('GC=F', 'USD_PER_OZ', forceRefresh),
    fetchYahooChartQuote('MGC=F', 'USD_PER_OZ', forceRefresh),
    fetchYahooChartQuote('SI=F', 'USD_PER_OZ', forceRefresh),
    fetchPaxgComparableVenues(forceRefresh),
    fetchYahooChartQuote('DX-Y.NYB', 'INDEX_POINTS', forceRefresh),
    fetchFredSeriesLatest('DTWEXBGS', 'INDEX_POINTS', forceRefresh),
    fetchYahooChartQuote('^TNX', 'PERCENT_YIELD', forceRefresh),
    fetchFredSeriesLatest('DGS10', 'PERCENT_YIELD', forceRefresh),
    fetchFredSeriesLatest('DGS2', 'PERCENT_YIELD', forceRefresh),
    fetchFredSeriesLatest('DFII10', 'PERCENT_YIELD', forceRefresh),
    fetchFredSeriesLatest('DFF', 'PERCENT_YIELD', forceRefresh),
  ]);

  const instruments: SegregatedQuorumInstrumentRow[] = [
    buildSegregatedRow({
      instrumentIdentity: 'XAUUSD_SPOT',
      displayName: 'XAU/USD Spot Gold (OTC)',
      unit: 'USD_PER_OZ',
      observations: xauSpot ? [xauSpot] : [],
      segregationGuaranteeNote: 'Strictly OTC XAU/USD spot only; NEVER averaged with COMEX GC or PAXG token.',
      nowIso,
    }),
    buildSegregatedRow({
      instrumentIdentity: 'COMEX_GC_FUTURES',
      displayName: 'COMEX Gold Futures (GC=F)',
      unit: 'USD_PER_OZ',
      observations: comexGc ? [comexGc] : [],
      segregationGuaranteeNote: 'Strictly COMEX 100oz active futures contract (~15m delayed); separate from XAU/USD spot.',
      nowIso,
    }),
    buildSegregatedRow({
      instrumentIdentity: 'COMEX_MGC_MICRO_FUTURES',
      displayName: 'COMEX Micro Gold Futures (MGC=F)',
      unit: 'USD_PER_OZ',
      observations: comexMgc ? [comexMgc] : [],
      segregationGuaranteeNote: 'Strictly COMEX 10oz micro futures contract (~15m delayed); tracked separately from GC=F.',
      nowIso,
    }),
    buildSegregatedRow({
      instrumentIdentity: 'XAGUSD_SPOT',
      displayName: 'XAG/USD Spot Silver (OTC)',
      unit: 'USD_PER_OZ',
      observations: xagSpot ? [xagSpot] : [],
      segregationGuaranteeNote: 'Strictly OTC XAG/USD spot only; separate from COMEX SI futures.',
      nowIso,
    }),
    buildSegregatedRow({
      instrumentIdentity: 'COMEX_SI_FUTURES',
      displayName: 'COMEX Silver Futures (SI=F)',
      unit: 'USD_PER_OZ',
      observations: comexSi ? [comexSi] : [],
      segregationGuaranteeNote: 'Strictly COMEX 5,000oz Silver futures (~15m delayed); separate from XAG/USD spot.',
      nowIso,
    }),
    buildSegregatedRow({
      instrumentIdentity: 'PAXG_SPOT_TOKEN',
      displayName: 'PAX Gold Token (PAXG Multi-Venue Quorum)',
      unit: 'USD_PER_OZ',
      observations: paxgVenues,
      segregationGuaranteeNote:
        'Multi-venue quorum strictly across identical PAXG_SPOT_TOKEN venues (Binance, Coinbase, Kraken, OKX, CoinGecko); NEVER averaged with XAU/USD or GC=F.',
      outlierThresholdBps: 50,
      nowIso,
    }),
    buildSegregatedRow({
      instrumentIdentity: 'ICE_DXY_INDEX',
      displayName: 'US Dollar Index (ICE DXY)',
      unit: 'INDEX_POINTS',
      observations: iceDxy ? [iceDxy] : [],
      segregationGuaranteeNote: 'Strictly ICE DXY 6-currency index (~15m delayed); kept distinct from FRED Broad USD Index.',
      nowIso,
    }),
    buildSegregatedRow({
      instrumentIdentity: 'FRED_BROAD_USD_INDEX',
      displayName: 'FRED Nominal Broad US Dollar Index (DTWEXBGS)',
      unit: 'INDEX_POINTS',
      observations: fredBroadUsd ? [fredBroadUsd] : [],
      segregationGuaranteeNote: 'Official Federal Reserve trade-weighted broad USD index (EOD); separate from ICE DXY.',
      nowIso,
    }),
    buildSegregatedRow({
      instrumentIdentity: 'US_TREASURY_10Y_YIELD',
      displayName: 'US 10-Year Treasury Yield (^TNX / FRED DGS10)',
      unit: 'PERCENT_YIELD',
      observations: [yahooTnx, fredDgs10].filter((x): x is QuorumVenueObservation => x !== null),
      segregationGuaranteeNote: 'Compares 15m-delayed CBOE ^TNX vs official FRED DGS10 EOD (identical 10Y benchmark).',
      outlierThresholdBps: 35,
      nowIso,
    }),
    buildSegregatedRow({
      instrumentIdentity: 'US_TREASURY_2Y_YIELD',
      displayName: 'US 2-Year Treasury Yield (FRED DGS2)',
      unit: 'PERCENT_YIELD',
      observations: fredDgs2 ? [fredDgs2] : [],
      segregationGuaranteeNote: 'Official Federal Reserve Constant Maturity 2-Year Treasury yield (EOD).',
      nowIso,
    }),
    buildSegregatedRow({
      instrumentIdentity: 'US_10Y_TIPS_REAL_YIELD',
      displayName: 'US 10-Year TIPS Real Yield (FRED DFII10)',
      unit: 'PERCENT_YIELD',
      observations: fredDfii10 ? [fredDfii10] : [],
      segregationGuaranteeNote: 'Official Federal Reserve 10-Year inflation-indexed real yield (key macro driver for Gold).',
      nowIso,
    }),
    buildSegregatedRow({
      instrumentIdentity: 'US_EFFECTIVE_FED_FUNDS_RATE',
      displayName: 'US Effective Federal Funds Rate (FRED DFF)',
      unit: 'PERCENT_YIELD',
      observations: fredDff ? [fredDff] : [],
      segregationGuaranteeNote: 'Official Federal Reserve daily effective policy rate (paired with 2Y yield for rate expectations).',
      nowIso,
    }),
  ];

  // Separate Cross-Instrument Basis Diagnostics (STRICTLY CALCULATED_LOCAL — never alters raw identities!)
  const gcMinusXau =
    comexGc && xauSpot ? round2(comexGc.price - xauSpot.price) : null;
  const paxgPrimary = paxgVenues[0] ?? null;
  const paxgMinusXau =
    paxgPrimary && xauSpot ? round2(paxgPrimary.price - xauSpot.price) : null;
  const goldSilverRatio =
    xauSpot && xagSpot && xagSpot.price > 0 ? round2(xauSpot.price / xagSpot.price) : null;
  const us10yVal = yahooTnx?.price ?? fredDgs10?.price ?? null;
  const yieldCurve10s2sBps =
    us10yVal !== null && fredDgs2 !== null ? round2((us10yVal - fredDgs2.price) * 100) : null;
  const rateExpectation2yMinusDffBps =
    fredDgs2 !== null && fredDff !== null ? round2((fredDgs2.price - fredDff.price) * 100) : null;
  const breakeven10yInflationPct =
    us10yVal !== null && fredDfii10 !== null ? round2(us10yVal - fredDfii10.price) : null;

  const crossInstrumentBasisDiagnostics: CrossInstrumentBasisDiagnostic[] = [
    {
      basisId: 'EFP_GC_MINUS_XAUUSD',
      label: 'COMEX GC minus XAU/USD Spot (EFP Futures Basis)',
      formula: 'GC=F (delayed ~15m) - XAU/USD Spot (live)',
      value: gcMinusXau,
      unit: 'USD/oz',
      provenanceClassification: gcMinusXau !== null ? 'CALCULATED_LOCAL' : 'UNAVAILABLE',
      note: 'Diagnostic futures carry/EFP basis; includes ~15m Yahoo chart delay vs live Swissquote spot.',
    },
    {
      basisId: 'TOKEN_PAXG_MINUS_XAUUSD',
      label: 'PAXG Token minus XAU/USD Spot (Tokenized Gold Basis)',
      formula: 'PAXG Primary Venue - XAU/USD Spot',
      value: paxgMinusXau,
      unit: 'USD/oz',
      provenanceClassification: paxgMinusXau !== null ? 'CALCULATED_LOCAL' : 'UNAVAILABLE',
      note: 'Measures crypto-gold token premium/discount relative to institutional OTC XAU/USD spot.',
    },
    {
      basisId: 'GOLD_SILVER_SPOT_RATIO',
      label: 'Gold / Silver Spot Ratio (XAU / XAG)',
      formula: 'XAU/USD Spot / XAG/USD Spot',
      value: goldSilverRatio,
      unit: 'Ratio (oz Ag per oz Au)',
      provenanceClassification: goldSilverRatio !== null ? 'CALCULATED_LOCAL' : 'UNAVAILABLE',
      note: 'Calculated strictly from live Swissquote OTC spot quotes.',
    },
    {
      basisId: 'RATE_EXPECTATIONS_2Y_MINUS_DFF',
      label: 'Interest-Rate Expectations Spread (US 2Y - Effective Fed Funds)',
      formula: '(FRED DGS2 - FRED DFF) * 100',
      value: rateExpectation2yMinusDffBps,
      unit: 'bps',
      provenanceClassification: rateExpectation2yMinusDffBps !== null ? 'CALCULATED_LOCAL' : 'UNAVAILABLE',
      note: 'Negative values imply market pricing of Fed rate cuts over the 2-year policy horizon.',
    },
    {
      basisId: 'US_TREASURY_10S2S_CURVE',
      label: 'US Treasury Yield Curve Slope (10Y - 2Y)',
      formula: '(US 10Y - FRED DGS2) * 100',
      value: yieldCurve10s2sBps,
      unit: 'bps',
      provenanceClassification: yieldCurve10s2sBps !== null ? 'CALCULATED_LOCAL' : 'UNAVAILABLE',
      note: 'Classic macro curve steepness diagnostic.',
    },
    {
      basisId: 'IMPLIED_10Y_BREAKEVEN_INFLATION',
      label: 'Implied 10Y Breakeven Inflation (10Y Nominal - 10Y TIPS Real)',
      formula: 'US 10Y Nominal - FRED DFII10',
      value: breakeven10yInflationPct,
      unit: '% (annualized)',
      provenanceClassification: breakeven10yInflationPct !== null ? 'CALCULATED_LOCAL' : 'UNAVAILABLE',
      note: 'Market-implied 10-year inflation expectation derived from nominal vs real yields.',
    },
  ];

  const paxgRow = instruments.find((i) => i.instrumentIdentity === 'PAXG_SPOT_TOKEN');

  const snapshot: FreeGoldQuorumSnapshot = {
    schemaVersion: '2026.12.24-v1.0-FREE-GOLD-QUORUM',
    generatedAtIso: nowIso,
    policy: FREE_ONLY_DATA_POLICY,
    strictSegregationEnforced: true,
    blendedOrAveragedAcrossIdentities: false,
    summary: {
      totalInstrumentsTracked: instruments.length,
      availableCount: instruments.filter((i) => i.status !== 'DATA_UNAVAILABLE').length,
      unavailableCount: instruments.filter((i) => i.status === 'DATA_UNAVAILABLE').length,
      paxgComparableVenuesCount: paxgVenues.length,
      paxgMaxCrossVenueDiscrepancyBps: paxgRow?.discrepancyBps ?? null,
    },
    instruments,
    crossInstrumentBasisDiagnostics,
  };

  cachedQuorumSnapshot = { fetchedAtMs: nowMs, snapshot };
  return snapshot;
}
