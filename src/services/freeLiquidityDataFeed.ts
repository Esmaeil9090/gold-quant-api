/**
 * @file src/services/freeLiquidityDataFeed.ts
 * @description Stage 3 — Approved Free-Only Multi-Asset Liquidity & Market Data Adapter.
 *
 * Strictly enforces FREE_ONLY_MODE via freeMarketDataRegistry.ts (authorizedFreeFetch / fetchSafeJson).
 * Approved Free Sources Used:
 *   1. Yahoo Finance Public Chart API (DELAYED_15M): GC=F (COMEX Gold Futures), NQ=F (CME Nasdaq-100 Futures), QQQ
 *   2. Swissquote Public Forex BBO (REAL_TIME_PUBLIC): XAU/USD spot best bid/offer
 *   3. Binance Vision Public REST (REAL_TIME_PUBLIC, PROXY): PAXGUSDT L2 depth20 (explicitly tagged CRYPTO PROXY, NOT CME L2/L3)
 *   4. Kraken Public REST (REAL_TIME_PUBLIC, PROXY): PAXGUSD L2 depth20 (explicitly tagged CRYPTO PROXY, NOT CME L2/L3)
 *   5. Local Historical Recorded Binance Vision L2 JSONL (HISTORICAL_L2_RECORDER_REPLAY, optional): real recorded PAXG depth
 *   6. CFTC COT / FRED / CBOE public metadata documented from freeMarketDataRegistry.
 *
 * NEVER claims real-time CME GC=F or NQ=F L2/L3 order book depth.
 * NEVER fabricates synthetic bars or order books on provider failure.
 */

import fs from 'fs';
import path from 'path';
import {
  authorizedFreeFetch,
  FREE_ONLY_DATA_POLICY,
  getFreeProviderDefinition,
} from './freeMarketDataRegistry.js';
import { fetchVerifiedMarketWaterfall } from './realDataWaterfall.js';
import type {
  GlrcAssetKey,
  GlrcCandleBar,
  OrderBookLevel,
  OrderBookSnapshotInput,
  RawObservation,
} from '../contracts/glrcContracts.js';

export interface FreeLiquidityFeedBundle {
  asset: GlrcAssetKey;
  symbol: string;
  interval: string;
  fetchedAtIso: string;
  status: 'OPERATIONAL' | 'DEGRADED_OHLCV_PROXY' | 'HALTED_DEGRADED';
  haltReason: string | null;
  bars: GlrcCandleBar[];
  l2ProxyBooks: OrderBookSnapshotInput[];
  spotBbo: {
    bid: number | null;
    ask: number | null;
    source: string;
    delayClass: string;
    provenanceTag: 'OBSERVED' | 'PROXY';
    timestampIso: string;
  } | null;
  rawObservations: RawObservation[];
  cmeL2Disclaimer: string;
  missingMessagesCount: number;
  staleDataDetected: boolean;
  lastBarAgeSeconds: number | null;
}

const INTERVAL_MAP_YAHOO: Record<string, { interval: string; range: string; stepSec: number }> = {
  '5m': { interval: '5m', range: '5d', stepSec: 300 },
  '15m': { interval: '15m', range: '5d', stepSec: 900 },
  '1h': { interval: '60m', range: '1mo', stepSec: 3600 },
  '4h': { interval: '60m', range: '3mo', stepSec: 14400 },
  '1d': { interval: '1d', range: '1y', stepSec: 86400 },
};

// Keep a tiny rolling in-memory buffer of real observed crypto L2 snapshots per asset so consecutive
// calls compute real snapshot-to-snapshot OFI, withdrawal, and iceberg lower bounds.
const liveL2RingBuffer = new Map<string, OrderBookSnapshotInput[]>();
const MAX_L2_RING = 24;

function pushL2Ring(key: string, snap: OrderBookSnapshotInput): OrderBookSnapshotInput[] {
  const arr = liveL2RingBuffer.get(key) || [];
  if (arr.length === 0 || arr[arr.length - 1].timestampMs !== snap.timestampMs) {
    arr.push(snap);
    while (arr.length > MAX_L2_RING) arr.shift();
    liveL2RingBuffer.set(key, arr);
  }
  return [...arr];
}

function parseBookLevels(raw: unknown): OrderBookLevel[] {
  if (!Array.isArray(raw)) return [];
  const levels: OrderBookLevel[] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 2) continue;
    const price = Number(row[0]);
    const size = Number(row[1]);
    if (Number.isFinite(price) && price > 0 && Number.isFinite(size) && size > 0) {
      levels.push({
        price,
        size,
        notionalUsd: parseFloat((price * size).toFixed(2)),
      });
    }
  }
  return levels;
}

async function fetchAuthorizedJson<T>(params: {
  providerId: string;
  url: string;
  timeoutMs: number;
  cacheTtlMs: number;
}): Promise<T> {
  const res = await authorizedFreeFetch({
    providerId: params.providerId,
    url: params.url,
    timeoutMs: params.timeoutMs,
    cacheTtlMs: params.cacheTtlMs,
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${params.providerId}`);
  }
  return JSON.parse(res.bodyText) as T;
}

/**
 * Fetches live free crypto-gold L2 depth (PAXGUSDT on Binance Vision, PAXGUSD on Kraken).
 * Explicitly tagged PROXY and NOT CME COMEX GC=F L2/L3.
 */
export async function fetchFreeCryptoGoldL2Proxy(): Promise<{
  snapshots: OrderBookSnapshotInput[];
  rawObservations: RawObservation[];
  errors: string[];
}> {
  const snapshots: OrderBookSnapshotInput[] = [];
  const rawObservations: RawObservation[] = [];
  const errors: string[] = [];
  const nowIso = new Date().toISOString();

  // 1. Binance Vision PAXGUSDT depth20 (FREE public endpoint)
  try {
    const url = 'https://data-api.binance.vision/api/v3/depth?symbol=PAXGUSDT&limit=20';
    const data = await fetchAuthorizedJson<{
      lastUpdateId?: number;
      bids?: [string, string][];
      asks?: [string, string][];
    }>({
      providerId: 'BINANCE_PUBLIC_MARKET_DATA',
      url,
      timeoutMs: 6500,
      cacheTtlMs: 4000,
    });
    const bids = parseBookLevels(data?.bids).sort((a, b) => b.price - a.price);
    const asks = parseBookLevels(data?.asks).sort((a, b) => a.price - b.price);
    if (bids.length > 0 && asks.length > 0 && bids[0].price < asks[0].price) {
      const snap: OrderBookSnapshotInput = {
        timestampMs: Date.now(),
        venue: 'Binance Vision Public REST (PAXG/USDT)',
        symbol: 'PAXGUSDT',
        provenanceTag: 'PROXY',
        isCmeExchangeL2: false,
        delayClass: 'REAL_TIME_PUBLIC',
        disclosure:
          'Crypto-gold spot L2 depth proxy (PAXG/USDT on Binance Vision). NOT CME COMEX GC=F exchange L2/L3 order book.',
        bids,
        asks,
        sequenceId: typeof data?.lastUpdateId === 'number' ? data.lastUpdateId : null,
      };
      const ring = pushL2Ring('GOLD_BINANCE_PAXG', snap);
      snapshots.push(...ring);
      const def = getFreeProviderDefinition('BINANCE_PUBLIC_MARKET_DATA');
      rawObservations.push({
        layer: '1_RAW_OBSERVATION',
        observationId: `obs-binance-paxg-l2-${snap.timestampMs}`,
        asset: 'GOLD',
        providerId: 'BINANCE_PUBLIC_MARKET_DATA',
        providerName: def?.providerName || 'Binance Public Market Data',
        endpoint: url,
        symbol: 'PAXGUSDT',
        delayClass: 'REAL_TIME_PUBLIC',
        provenanceTag: 'PROXY',
        isObserved: false,
        retrievedAtIso: nowIso,
        rawBarCount: 0,
        rawL2LevelsCount: bids.length + asks.length,
        licenseAndRateLimit: def?.freeQuota.description || '1200 weight/min public REST',
        disclosure: snap.disclosure,
      });
    }
  } catch (err: any) {
    errors.push(`Binance Vision PAXG L2: ${err?.message || 'unavailable'}`);
  }

  // 2. Kraken Public PAXGUSD depth20 (FREE public backup/cross-venue proxy)
  try {
    const url = 'https://api.kraken.com/0/public/Depth?pair=PAXGUSD&count=20';
    const data = await fetchAuthorizedJson<{
      error?: string[];
      result?: Record<string, { bids?: [string, string, number][]; asks?: [string, string, number][] }>;
    }>({
      providerId: 'KRAKEN_PUBLIC_API',
      url,
      timeoutMs: 6500,
      cacheTtlMs: 5000,
    });
    const pairKey = data?.result ? Object.keys(data.result)[0] : null;
    const book = pairKey && data?.result ? data.result[pairKey] : null;
    const bids = parseBookLevels(book?.bids).sort((a, b) => b.price - a.price);
    const asks = parseBookLevels(book?.asks).sort((a, b) => a.price - b.price);
    if (bids.length > 0 && asks.length > 0 && bids[0].price < asks[0].price) {
      const snap: OrderBookSnapshotInput = {
        timestampMs: Date.now(),
        venue: 'Kraken Public REST (PAXG/USD)',
        symbol: 'PAXGUSD',
        provenanceTag: 'PROXY',
        isCmeExchangeL2: false,
        delayClass: 'REAL_TIME_PUBLIC',
        disclosure:
          'Crypto-gold spot L2 depth proxy (PAXG/USD on Kraken). NOT CME COMEX GC=F exchange L2/L3 order book.',
        bids,
        asks,
        sequenceId: null,
      };
      if (snapshots.length === 0) {
        const ring = pushL2Ring('GOLD_KRAKEN_PAXG', snap);
        snapshots.push(...ring);
      }
      const def = getFreeProviderDefinition('KRAKEN_PUBLIC_API');
      rawObservations.push({
        layer: '1_RAW_OBSERVATION',
        observationId: `obs-kraken-paxg-l2-${snap.timestampMs}`,
        asset: 'GOLD',
        providerId: 'KRAKEN_PUBLIC_API',
        providerName: def?.providerName || 'Kraken Public REST API',
        endpoint: url,
        symbol: 'PAXGUSD',
        delayClass: 'REAL_TIME_PUBLIC',
        provenanceTag: 'PROXY',
        isObserved: false,
        retrievedAtIso: nowIso,
        rawBarCount: 0,
        rawL2LevelsCount: bids.length + asks.length,
        licenseAndRateLimit: def?.freeQuota.description || '~1 req/sec public REST',
        disclosure: snap.disclosure,
      });
    }
  } catch (err: any) {
    errors.push(`Kraken PAXG L2: ${err?.message || 'unavailable'}`);
  }

  return { snapshots, rawObservations, errors };
}

/**
 * Loads real historical Binance Vision PAXG L2 depth snapshots recorded in data/live_recorder/
 * for deterministic historical replay and multi-snapshot delta calibration.
 */
export function loadRecordedCryptoGoldL2History(maxSnapshots: number = 40): OrderBookSnapshotInput[] {
  const recorderPath = path.resolve(process.cwd(), 'data', 'live_recorder', 'l2_depth20_100ms.jsonl');
  if (!fs.existsSync(recorderPath)) return [];
  try {
    const raw = fs.readFileSync(recorderPath, 'utf8');
    const lines = raw.split('\n').filter(l => l.trim().length > 0);
    const slice = lines.slice(-Math.max(1, maxSnapshots));
    const snaps: OrderBookSnapshotInput[] = [];
    for (const line of slice) {
      const parsed = JSON.parse(line);
      const bids = parseBookLevels(parsed.bids || parsed.b).sort((a, b) => b.price - a.price);
      const asks = parseBookLevels(parsed.asks || parsed.a).sort((a, b) => a.price - b.price);
      const tsMs =
        Number(parsed.timestampMs) ||
        Number(parsed.tsMs) ||
        (Number(parsed.timestampSec) ? Number(parsed.timestampSec) * 1000 : 0) ||
        Date.now();
      if (bids.length > 0 && asks.length > 0 && bids[0].price < asks[0].price) {
        snaps.push({
          timestampMs: tsMs,
          venue: 'Binance Vision Recorded L2 (PAXG/USDT)',
          symbol: 'PAXGUSDT',
          provenanceTag: 'PROXY',
          isCmeExchangeL2: false,
          delayClass: 'HISTORICAL_ONLY',
          disclosure:
            'Historical recorded Binance Vision PAXG/USDT L2 proxy depth (NOT CME COMEX GC=F L2/L3).',
          bids,
          asks,
          sequenceId: typeof parsed.lastUpdateId === 'number' ? parsed.lastUpdateId : null,
        });
      }
    }
    return snaps;
  } catch {
    return [];
  }
}

/**
 * Fetches Swissquote public XAU/USD spot BBO (free real-time public quote).
 */
async function fetchSwissquoteGoldBbo(): Promise<{
  bid: number;
  ask: number;
  timestampIso: string;
  rawObs: RawObservation;
} | null> {
  const url = 'https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/XAU/USD';
  try {
    const data = await fetchAuthorizedJson<any[]>({
      providerId: 'SWISSQUOTE_PUBLIC_FOREX_BBO',
      url,
      timeoutMs: 5500,
      cacheTtlMs: 4000,
    });
    const arr = Array.isArray(data) ? data : [];
    for (const entry of arr) {
      const prices = Array.isArray(entry?.spreadProfilePrices) ? entry.spreadProfilePrices : [];
      const standard = prices.find((p: any) => p?.spreadProfile === 'standard') || prices[0];
      const bid = Number(standard?.bid);
      const ask = Number(standard?.ask);
      if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 500 && ask > bid) {
        const tsIso = entry?.ts ? new Date(Number(entry.ts)).toISOString() : new Date().toISOString();
        const def = getFreeProviderDefinition('SWISSQUOTE_PUBLIC_FOREX_BBO');
        return {
          bid,
          ask,
          timestampIso: tsIso,
          rawObs: {
            layer: '1_RAW_OBSERVATION',
            observationId: `obs-swissquote-xauusd-${Date.now()}`,
            asset: 'GOLD',
            providerId: 'SWISSQUOTE_PUBLIC_FOREX_BBO',
            providerName: def?.providerName || 'Swissquote Public Forex BBO',
            endpoint: url,
            symbol: 'XAU/USD',
            delayClass: 'REAL_TIME_PUBLIC',
            provenanceTag: 'OBSERVED',
            isObserved: true,
            retrievedAtIso: new Date().toISOString(),
            rawBarCount: 0,
            rawL2LevelsCount: 2,
            licenseAndRateLimit: def?.freeQuota.description || 'Public BBO quote feed',
            disclosure: 'Real-time public OTC XAU/USD best bid/offer quote (Level 1 only).',
          },
        };
      }
    }
  } catch {
    // Non-fatal; caller tracks provenance honestly
  }
  return null;
}

/**
 * Fetches delayed free OHLCV bars from Yahoo Finance for GC=F, NQ=F, or QQQ.
 */
async function fetchYahooDelayedBars(
  yahooSymbol: string,
  intervalKey: string,
  asset: GlrcAssetKey
): Promise<{ bars: GlrcCandleBar[]; rawObs: RawObservation } | null> {
  const cfg = INTERVAL_MAP_YAHOO[intervalKey] || INTERVAL_MAP_YAHOO['15m'];
  const encoded = encodeURIComponent(yahooSymbol);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encoded}?interval=${cfg.interval}&range=${cfg.range}`;
  try {
    const data = await fetchAuthorizedJson<any>({
      providerId: 'YAHOO_FINANCE_PUBLIC_CHART',
      url,
      timeoutMs: 8000,
      cacheTtlMs: 30000,
    });
    const result = data?.chart?.result?.[0];
    const timestamps: number[] = Array.isArray(result?.timestamp) ? result.timestamp : [];
    const quote = result?.indicators?.quote?.[0] || {};
    const bars: GlrcCandleBar[] = [];
    for (let i = 0; i < timestamps.length; i++) {
      const t = Number(timestamps[i]);
      const o = Number(quote.open?.[i]);
      const h = Number(quote.high?.[i]);
      const l = Number(quote.low?.[i]);
      const c = Number(quote.close?.[i]);
      const v = Number(quote.volume?.[i] ?? 0);
      if (
        Number.isFinite(t) &&
        Number.isFinite(o) &&
        Number.isFinite(h) &&
        Number.isFinite(l) &&
        Number.isFinite(c) &&
        c > 0 &&
        h >= l
      ) {
        bars.push({
          time: t,
          open: o,
          high: h,
          low: l,
          close: c,
          volume: Number.isFinite(v) && v >= 0 ? v : 0,
        });
      }
    }
    if (bars.length === 0) return null;
    const def = getFreeProviderDefinition('YAHOO_FINANCE_PUBLIC_CHART');
    return {
      bars: bars.slice(-240),
      rawObs: {
        layer: '1_RAW_OBSERVATION',
        observationId: `obs-yahoo-${yahooSymbol}-${Date.now()}`,
        asset,
        providerId: 'YAHOO_FINANCE_PUBLIC_CHART',
        providerName: def?.providerName || 'Yahoo Finance Public Chart API',
        endpoint: url,
        symbol: yahooSymbol,
        delayClass: 'DELAYED_15M',
        provenanceTag: 'OBSERVED',
        isObserved: true,
        retrievedAtIso: new Date().toISOString(),
        rawBarCount: Math.min(240, bars.length),
        rawL2LevelsCount: 0,
        licenseAndRateLimit: def?.freeQuota.description || 'Public delayed chart API',
        disclosure: `Delayed free exchange OHLCV bars (${yahooSymbol}, ~10-15m exchange delay). No L2/L3 order book included.`,
      },
    };
  } catch {
    return null;
  }
}

/**
 * Unified free-only multi-asset data loader for GLRC (GOLD and NASDAQ).
 * Enforces FREE_ONLY_DATA_POLICY and returns HALTED_DEGRADED if all approved free sources fail.
 */
export async function fetchFreeLiquidityFeedBundle(params: {
  asset: GlrcAssetKey;
  interval?: string;
  includeRecordedL2Fallback?: boolean;
  simulateProviderFailure?: boolean;
}): Promise<FreeLiquidityFeedBundle> {
  if (!FREE_ONLY_DATA_POLICY.FREE_ONLY_MODE || FREE_ONLY_DATA_POLICY.ALLOW_SYNTHETIC_MARKET_DATA) {
    throw new Error('FREE_ONLY_DATA_POLICY invariant violated.');
  }

  const asset: GlrcAssetKey = params.asset === 'NASDAQ' ? 'NASDAQ' : 'GOLD';
  const interval = params.interval || '15m';
  const fetchedAtIso = new Date().toISOString();
  const rawObservations: RawObservation[] = [];

  const cmeL2Disclaimer =
    asset === 'GOLD'
      ? 'Real-time CME COMEX GC=F L2/L3 order book is NOT available via free APIs. Gold L2 depth uses free Binance Vision / Kraken PAXG spot crypto-gold proxy (tagged PROXY), paired with delayed free Yahoo GC=F / Swissquote XAU/USD.'
      : 'Real-time CME E-mini NQ=F L2/L3 order book is NOT available via free APIs. Nasdaq liquidity reconstruction uses delayed free Yahoo Finance NQ=F / QQQ OHLCV bars in OHLCV_PROXY mode (tagged PROXY/ESTIMATED).';

  if (params.simulateProviderFailure) {
    return {
      asset,
      symbol: asset === 'GOLD' ? 'GC=F / XAUUSD' : 'NQ=F',
      interval,
      fetchedAtIso,
      status: 'HALTED_DEGRADED',
      haltReason: 'ALL_APPROVED_FREE_FEEDS_UNAVAILABLE (simulated provider outage — zero synthetic fallback).',
      bars: [],
      l2ProxyBooks: [],
      spotBbo: null,
      rawObservations: [],
      cmeL2Disclaimer,
      missingMessagesCount: 1,
      staleDataDetected: true,
      lastBarAgeSeconds: null,
    };
  }

  let bars: GlrcCandleBar[] = [];
  let l2ProxyBooks: OrderBookSnapshotInput[] = [];
  let spotBbo: FreeLiquidityFeedBundle['spotBbo'] = null;
  let primarySymbol = asset === 'GOLD' ? 'GC=F' : 'NQ=F';
  let missingMessagesCount = 0;

  if (asset === 'GOLD') {
    const [waterfallRes, yahooGoldRes, l2Res, sqBbo] = await Promise.all([
      fetchVerifiedMarketWaterfall(interval, { asset: 'GOLD' }).catch(() => null),
      fetchYahooDelayedBars('GC=F', interval, 'GOLD'),
      fetchFreeCryptoGoldL2Proxy(),
      fetchSwissquoteGoldBbo(),
    ]);

    if (yahooGoldRes && yahooGoldRes.bars.length > 0) {
      rawObservations.push(yahooGoldRes.rawObs);
    }
    if (waterfallRes && waterfallRes.status !== 'HALTED_DEGRADED' && waterfallRes.candles.length > 0) {
      bars = waterfallRes.candles.map(c => ({
        time: c.time,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
      }));
      primarySymbol = waterfallRes.activeSymbol || 'PAXGUSDT / GC=F';
      rawObservations.push({
        layer: '1_RAW_OBSERVATION',
        observationId: `obs-waterfall-gold-${Date.now()}`,
        asset: 'GOLD',
        providerId: 'GDF_FREE_WATERFALL',
        providerName: waterfallRes.activeProvider,
        endpoint: 'freeMarketDataRegistry://waterfall/GOLD',
        symbol: waterfallRes.activeSymbol,
        delayClass: waterfallRes.instrumentIdentity === 'COMEX_GOLD_FUTURES' ? 'DELAYED_15M' : 'REAL_TIME_PUBLIC',
        provenanceTag: waterfallRes.instrumentIdentity === 'PAXG_SPOT_TOKEN' ? 'PROXY' : 'OBSERVED',
        isObserved: waterfallRes.instrumentIdentity !== 'PAXG_SPOT_TOKEN',
        retrievedAtIso: fetchedAtIso,
        rawBarCount: bars.length,
        rawL2LevelsCount: 0,
        licenseAndRateLimit: 'Aggregated approved free-only public endpoints',
        disclosure: `Active waterfall feed: ${waterfallRes.activeProvider} (${waterfallRes.instrumentIdentity}).`,
      });
    } else if (yahooGoldRes && yahooGoldRes.bars.length > 0) {
      bars = yahooGoldRes.bars;
      primarySymbol = 'GC=F';
    }

    if (sqBbo) {
      spotBbo = {
        bid: sqBbo.bid,
        ask: sqBbo.ask,
        source: 'Swissquote Public Forex BBO (XAU/USD)',
        delayClass: 'REAL_TIME_PUBLIC',
        provenanceTag: 'OBSERVED',
        timestampIso: sqBbo.timestampIso,
      };
      rawObservations.push(sqBbo.rawObs);
    }

    l2ProxyBooks = l2Res.snapshots;
    rawObservations.push(...l2Res.rawObservations);
    if (l2ProxyBooks.length === 0 && params.includeRecordedL2Fallback !== false) {
      const recorded = loadRecordedCryptoGoldL2History(12);
      if (recorded.length > 0) {
        l2ProxyBooks = recorded;
      }
    }
    if (l2Res.errors.length > 0) {
      missingMessagesCount += l2Res.errors.length;
    }
  } else {
    // NASDAQ: NQ=F primary delayed futures, QQQ fallback delayed ETF
    const nqRes = await fetchYahooDelayedBars('NQ=F', interval, 'NASDAQ');
    if (nqRes && nqRes.bars.length > 0) {
      bars = nqRes.bars;
      primarySymbol = 'NQ=F';
      rawObservations.push(nqRes.rawObs);
    } else {
      const qqqRes = await fetchYahooDelayedBars('QQQ', interval, 'NASDAQ');
      if (qqqRes && qqqRes.bars.length > 0) {
        bars = qqqRes.bars;
        primarySymbol = 'QQQ';
        rawObservations.push(qqqRes.rawObs);
      } else {
        missingMessagesCount += 2;
      }
    }
  }

  if (bars.length === 0) {
    return {
      asset,
      symbol: primarySymbol,
      interval,
      fetchedAtIso,
      status: 'HALTED_DEGRADED',
      haltReason: `All approved free market data feeds for ${asset} returned empty or failed. Synthetic fabrication is forbidden.`,
      bars: [],
      l2ProxyBooks,
      spotBbo,
      rawObservations,
      cmeL2Disclaimer,
      missingMessagesCount: Math.max(1, missingMessagesCount),
      staleDataDetected: true,
      lastBarAgeSeconds: null,
    };
  }

  const lastBarTime = bars[bars.length - 1].time;
  const nowSec = Math.floor(Date.now() / 1000);
  const lastBarAgeSeconds = Math.max(0, nowSec - lastBarTime);
  const cfgStep = (INTERVAL_MAP_YAHOO[interval] || INTERVAL_MAP_YAHOO['15m']).stepSec;
  // Weekend / holiday futures gaps can exceed 48h; flag staleness when > max(4 * step, 7200s)
  const staleDataDetected = lastBarAgeSeconds > Math.max(cfgStep * 4, 7200);

  return {
    asset,
    symbol: primarySymbol,
    interval,
    fetchedAtIso,
    status: l2ProxyBooks.length > 0 ? 'OPERATIONAL' : 'DEGRADED_OHLCV_PROXY',
    haltReason: null,
    bars,
    l2ProxyBooks,
    spotBbo,
    rawObservations,
    cmeL2Disclaimer,
    missingMessagesCount,
    staleDataDetected,
    lastBarAgeSeconds,
  };
}
