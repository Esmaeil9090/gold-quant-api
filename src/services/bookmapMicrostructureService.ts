/**
 * @file src/services/bookmapMicrostructureService.ts
 * @description Live Free-Only L2 Order Book, Aggressive Trade Tape, Rolling Liquidity Heatmap
 * and Continuous PAXG -> XAUUSD Spot Basis Conversion Service.
 *
 * Strictly enforces FREE_ONLY_MODE:
 * - XAUUSD: Real free Binance Vision PAXGUSDT L2 depth100 + aggTrades (Kraken PAXGUSD fallback),
 *           continuously converted to XAU/USD spot price terms using Swissquote live public XAU/USD BBO
 *           (basisUsd = XAUUSD_spot_mid - PAXG_mid). Explicitly tagged as PAXG proxy converted to spot.
 * - BTC:    Real free Binance Vision BTCUSDT L2 depth100 + aggTrades (native spot, basis = 0).
 * - US100:  No free exchange L2 exists; derives honest OHLCV volume-at-price liquidity shelves from
 *           real delayed ^NDX candles and NEVER fabricates L2 order book depth or trade bubbles.
 */

import type { Candle } from '../contracts/quantContracts.js';
import type { GdfSupportedAsset } from '../contracts/vofiContracts.js';
import type {
  BookmapAggressiveTradeBubble,
  BookmapDomWall,
  BookmapHeatmapLevel,
  BookmapHeatmapSlice,
  BookmapMicrostructurePayload,
  BookmapOrderFlowImbalance,
  SpotBasisConversionTelemetry,
} from '../contracts/hierarchicalArchitectureContracts.js';
import {
  authorizedFreeFetch,
  FREE_ONLY_DATA_POLICY,
} from './freeMarketDataRegistry.js';

interface RawDepthLevel {
  price: number;
  size: number;
}

interface RawAggTrade {
  id: string;
  timeSec: number;
  price: number;
  qty: number;
  side: 'BUY' | 'SELL';
}

const MAX_HEATMAP_SLICES = 48;
const heatmapBuffers = new Map<GdfSupportedAsset, BookmapHeatmapSlice[]>();
const lastBasisCache: {
  basisUsd: number;
  spotMid: number | null;
  paxgMid: number | null;
  spotProvider: string;
  updatedAtIso: string;
  fetchedAtMs: number;
} = {
  basisUsd: 0,
  spotMid: null,
  paxgMid: null,
  spotProvider: 'Swissquote Public FX/Metals BBO (XAU/USD)',
  updatedAtIso: new Date(0).toISOString(),
  fetchedAtMs: 0,
};

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function round2(v: number): number {
  return Number.isFinite(v) ? Number(v.toFixed(2)) : 0;
}

function round4(v: number): number {
  return Number.isFinite(v) ? Number(v.toFixed(4)) : 0;
}

/**
 * Fetches live free Swissquote public XAU/USD OTC spot BBO (real-time Level 1).
 */
export async function fetchLiveSwissquoteXauUsdMid(
  bypassCache = false,
): Promise<{ mid: number; bid: number; ask: number; timestampIso: string } | null> {
  const url = 'https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/XAU/USD';
  try {
    const res = await authorizedFreeFetch({
      providerId: 'SWISSQUOTE_PUBLIC_FX_METALS',
      url,
      timeoutMs: 5000,
      cacheTtlMs: 12_000,
      bypassCache,
    });
    if (!res.ok) return null;
    const arr = JSON.parse(res.bodyText);
    if (!Array.isArray(arr) || arr.length === 0) return null;
    for (const entry of arr) {
      const profiles = Array.isArray(entry?.spreadProfilePrices) ? entry.spreadProfilePrices : [];
      const chosen =
        profiles.find((p: any) => p?.spreadProfile === 'prime') ||
        profiles.find((p: any) => p?.spreadProfile === 'standard') ||
        profiles[0];
      const bid = Number(chosen?.bid);
      const ask = Number(chosen?.ask);
      if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 500 && ask >= bid) {
        const tsMs = Number(entry?.ts);
        return {
          bid: round2(bid),
          ask: round2(ask),
          mid: round2(0.5 * (bid + ask)),
          timestampIso:
            Number.isFinite(tsMs) && tsMs > 1_500_000_000_000
              ? new Date(tsMs).toISOString()
              : new Date().toISOString(),
        };
      }
    }
  } catch {
    // Non-fatal: caller transparently discloses fallback mode
  }
  return null;
}

/**
 * Computes transparent PAXG -> XAUUSD spot basis conversion.
 * Returns additive basis: spotPrice = paxgPrice + basisUsd.
 */
export async function computePaxgToXauUsdSpotBasis(
  paxgMidHint: number | null,
  bypassCache = false,
): Promise<SpotBasisConversionTelemetry> {
  const nowIso = new Date().toISOString();
  const sq = await fetchLiveSwissquoteXauUsdMid(bypassCache);

  // If no paxgMidHint was provided, grab live Binance Vision PAXGUSDT price
  let paxgMid = paxgMidHint && Number.isFinite(paxgMidHint) && paxgMidHint > 500 ? paxgMidHint : null;
  let paxgProvider = 'Binance Vision Public REST (PAXG/USDT)';
  if (paxgMid === null) {
    try {
      const res = await authorizedFreeFetch({
        providerId: 'BINANCE_PUBLIC_VISION',
        url: 'https://data-api.binance.vision/api/v3/ticker/price?symbol=PAXGUSDT',
        timeoutMs: 4500,
        cacheTtlMs: 8000,
        bypassCache,
      });
      if (res.ok) {
        const j = JSON.parse(res.bodyText);
        const p = Number(j?.price);
        if (Number.isFinite(p) && p > 500) paxgMid = round2(p);
      }
    } catch {
      // ignore
    }
  }

  if (sq && paxgMid !== null) {
    const rawBasis = sq.mid - paxgMid;
    // Sanity guard: PAXG tracks 1 troy oz physical gold; reject obviously corrupted prints (> 6% off)
    const basisPct = Math.abs(rawBasis) / Math.max(1, sq.mid);
    if (basisPct <= 0.06) {
      const basisUsd = round2(rawBasis);
      const basisBps = round2((rawBasis / Math.max(1, sq.mid)) * 10_000);
      lastBasisCache.basisUsd = basisUsd;
      lastBasisCache.spotMid = sq.mid;
      lastBasisCache.paxgMid = paxgMid;
      lastBasisCache.updatedAtIso = sq.timestampIso;
      lastBasisCache.fetchedAtMs = Date.now();
      return {
        isConverted: true,
        rawProxySymbol: 'PAXGUSDT',
        rawProxyProvider: paxgProvider,
        rawProxyPrice: paxgMid,
        spotReferenceSymbol: 'XAU/USD',
        spotReferenceProvider: 'Swissquote Public OTC Spot BBO',
        spotReferencePrice: sq.mid,
        basisUsd,
        basisBps,
        conversionMode: 'SPOT_REFERENCED_ADDITIVE',
        formulaLabel: `XAU/USD Spot ($${sq.mid.toFixed(2)}) - PAXG ($${paxgMid.toFixed(2)}) = ${basisUsd >= 0 ? '+' : ''}$${basisUsd.toFixed(2)} (${basisBps >= 0 ? '+' : ''}${basisBps.toFixed(1)} bps)`,
        proxyDisclosure:
          'Microstructure depth & trade tape are observed from free PAXG crypto-gold L2 (proxy) and shifted continuously by the live XAU/USD - PAXG basis so the chart displays in spot gold terms. Not CME COMEX GC L2/L3.',
        updatedAtIso: sq.timestampIso,
      };
    }
  }

  // Fallback if Swissquote temporarily unreachable but recent basis exists (< 10 min)
  if (lastBasisCache.spotMid !== null && Date.now() - lastBasisCache.fetchedAtMs < 10 * 60 * 1000 && paxgMid !== null) {
    const basisUsd = lastBasisCache.basisUsd;
    const estSpot = round2(paxgMid + basisUsd);
    const basisBps = round2((basisUsd / Math.max(1, estSpot)) * 10_000);
    return {
      isConverted: true,
      rawProxySymbol: 'PAXGUSDT',
      rawProxyProvider: paxgProvider,
      rawProxyPrice: paxgMid,
      spotReferenceSymbol: 'XAU/USD',
      spotReferenceProvider: 'Swissquote Public OTC Spot BBO (Recent Cached Basis)',
      spotReferencePrice: estSpot,
      basisUsd,
      basisBps,
      conversionMode: 'SPOT_REFERENCED_ADDITIVE',
      formulaLabel: `Cached basis: ${basisUsd >= 0 ? '+' : ''}$${basisUsd.toFixed(2)} (${basisBps >= 0 ? '+' : ''}${basisBps.toFixed(1)} bps) applied to PAXG $${paxgMid.toFixed(2)}`,
      proxyDisclosure:
        'Using recent live XAU/USD - PAXG basis to display PAXG L2 microstructure in spot gold terms (Swissquote live quote temporarily cached).',
      updatedAtIso: lastBasisCache.updatedAtIso,
    };
  }

  // Transparent raw proxy fallback if spot reference unavailable
  return {
    isConverted: false,
    rawProxySymbol: 'PAXGUSDT',
    rawProxyProvider: paxgProvider,
    rawProxyPrice: paxgMid,
    spotReferenceSymbol: 'XAU/USD',
    spotReferenceProvider: 'Swissquote Public OTC Spot BBO (Unavailable)',
    spotReferencePrice: paxgMid,
    basisUsd: 0,
    basisBps: 0,
    conversionMode: 'RAW_PROXY_FALLBACK',
    formulaLabel: 'Spot reference temporarily unavailable — showing raw PAXG/USDT proxy scale (basis = $0.00)',
    proxyDisclosure:
      'PAXG is a crypto-gold proxy for spot gold microstructure. Spot reference quote was unavailable, so raw PAXG prices are shown honestly without fabricated basis.',
    updatedAtIso: nowIso,
  };
}

/**
 * Pure helper to convert PAXG candles into XAUUSD spot-referenced candles using exact additive basis.
 */
export function applySpotBasisToCandles(candles: Candle[], basisUsd: number): Candle[] {
  if (!Number.isFinite(basisUsd) || Math.abs(basisUsd) < 1e-6) return candles;
  return candles.map((c) => ({
    ...c,
    open: round2(c.open + basisUsd),
    high: round2(c.high + basisUsd),
    low: round2(c.low + basisUsd),
    close: round2(c.close + basisUsd),
  }));
}

async function fetchBinanceDepthAndTrades(
  symbol: 'PAXGUSDT' | 'BTCUSDT',
): Promise<{
  bids: RawDepthLevel[];
  asks: RawDepthLevel[];
  trades: RawAggTrade[];
  providerName: string;
} | null> {
  const depthLimit = symbol === 'BTCUSDT' ? 500 : 100;
  const depthUrl = `https://data-api.binance.vision/api/v3/depth?symbol=${symbol}&limit=${depthLimit}`;
  const tradesUrl = `https://data-api.binance.vision/api/v3/aggTrades?symbol=${symbol}&limit=250`;

  const [depthRes, tradesRes] = await Promise.all([
    authorizedFreeFetch({
      providerId: 'BINANCE_PUBLIC_VISION',
      url: depthUrl,
      timeoutMs: 6000,
      cacheTtlMs: 3500,
    }).catch(() => null),
    authorizedFreeFetch({
      providerId: 'BINANCE_PUBLIC_VISION',
      url: tradesUrl,
      timeoutMs: 6000,
      cacheTtlMs: 3500,
    }).catch(() => null),
  ]);

  if (!depthRes?.ok) return null;
  const depthJson = JSON.parse(depthRes.bodyText);
  const parseSide = (raw: unknown): RawDepthLevel[] => {
    if (!Array.isArray(raw)) return [];
    const out: RawDepthLevel[] = [];
    for (const r of raw) {
      if (!Array.isArray(r) || r.length < 2) continue;
      const p = Number(r[0]);
      const q = Number(r[1]);
      if (Number.isFinite(p) && p > 0 && Number.isFinite(q) && q > 0) {
        out.push({ price: p, size: q });
      }
    }
    return out;
  };
  const bids = parseSide(depthJson?.bids).sort((a, b) => b.price - a.price);
  const asks = parseSide(depthJson?.asks).sort((a, b) => a.price - b.price);
  if (bids.length === 0 || asks.length === 0) return null;

  const trades: RawAggTrade[] = [];
  if (tradesRes?.ok) {
    try {
      const rawTrades = JSON.parse(tradesRes.bodyText);
      if (Array.isArray(rawTrades)) {
        for (const t of rawTrades) {
          const p = Number(t?.p);
          const q = Number(t?.q);
          const tsMs = Number(t?.T);
          // Binance aggTrades: m === true means buyer is market maker -> seller is aggressor!
          const isBuyerMaker = Boolean(t?.m);
          if (Number.isFinite(p) && p > 0 && Number.isFinite(q) && q > 0 && Number.isFinite(tsMs)) {
            trades.push({
              id: String(t?.a ?? `${tsMs}_${p}`),
              timeSec: Math.floor(tsMs / 1000),
              price: p,
              qty: q,
              side: isBuyerMaker ? 'SELL' : 'BUY',
            });
          }
        }
      }
    } catch {
      // trades non-fatal if depth succeeded
    }
  }

  return {
    bids,
    asks,
    trades,
    providerName: `Binance Vision Public REST (${symbol})`,
  };
}

async function fetchKrakenPaxgFallback(): Promise<{
  bids: RawDepthLevel[];
  asks: RawDepthLevel[];
  trades: RawAggTrade[];
  providerName: string;
} | null> {
  try {
    const [depthRes, tradesRes] = await Promise.all([
      authorizedFreeFetch({
        providerId: 'KRAKEN_PUBLIC_API',
        url: 'https://api.kraken.com/0/public/Depth?pair=PAXGUSD&count=60',
        timeoutMs: 6000,
        cacheTtlMs: 4500,
      }).catch(() => null),
      authorizedFreeFetch({
        providerId: 'KRAKEN_PUBLIC_API',
        url: 'https://api.kraken.com/0/public/Trades?pair=PAXGUSD&count=120',
        timeoutMs: 6000,
        cacheTtlMs: 4500,
      }).catch(() => null),
    ]);
    if (!depthRes?.ok) return null;
    const dJson = JSON.parse(depthRes.bodyText);
    const key = dJson?.result ? Object.keys(dJson.result)[0] : null;
    const book = key ? dJson.result[key] : null;
    if (!book) return null;

    const parseK = (arr: any): RawDepthLevel[] =>
      Array.isArray(arr)
        ? arr
            .map((r: any) => ({ price: Number(r[0]), size: Number(r[1]) }))
            .filter((x: RawDepthLevel) => Number.isFinite(x.price) && x.price > 0 && Number.isFinite(x.size) && x.size > 0)
        : [];
    const bids = parseK(book.bids).sort((a, b) => b.price - a.price);
    const asks = parseK(book.asks).sort((a, b) => a.price - b.price);
    if (bids.length === 0 || asks.length === 0) return null;

    const trades: RawAggTrade[] = [];
    if (tradesRes?.ok) {
      try {
        const tJson = JSON.parse(tradesRes.bodyText);
        const tKey = tJson?.result ? Object.keys(tJson.result).find((k) => k !== 'last') : null;
        const rows = tKey ? tJson.result[tKey] : [];
        if (Array.isArray(rows)) {
          for (let i = 0; i < rows.length; i++) {
            const r = rows[i];
            const p = Number(r[0]);
            const q = Number(r[1]);
            const tsSec = Math.floor(Number(r[2]));
            const side: 'BUY' | 'SELL' = r[3] === 's' ? 'SELL' : 'BUY';
            if (Number.isFinite(p) && p > 0 && Number.isFinite(q) && q > 0) {
              trades.push({ id: `krk_${tsSec}_${i}`, timeSec: tsSec, price: p, qty: q, side });
            }
          }
        }
      } catch {
        // non-fatal
      }
    }

    return { bids, asks, trades, providerName: 'Kraken Public REST (PAXG/USD)' };
  } catch {
    return null;
  }
}

/**
 * Aggregates raw L2 levels into clean price buckets suitable for Bookmap horizontal liquidity bands,
 * applying additive basis conversion (`spotPrice = rawPrice + basisUsd`) and comparing against the
 * previous heatmap slice to classify NEW / ADDED / STABLE / PULLED liquidity!
 */
function buildSpotConvertedHeatmapSlice(params: {
  asset: GdfSupportedAsset;
  bids: RawDepthLevel[];
  asks: RawDepthLevel[];
  basisUsd: number;
  prevSlice: BookmapHeatmapSlice | null;
}): {
  slice: BookmapHeatmapSlice;
  liveDomLevels: BookmapHeatmapLevel[];
  bidAskDepthImbalance: number;
} {
  const bestBidRaw = params.bids[0].price;
  const bestAskRaw = params.asks[0].price;
  const midRaw = 0.5 * (bestBidRaw + bestAskRaw);
  const midSpot = round2(midRaw + params.basisUsd);

  // Price bucket width tuned cleanly per asset so Bookmap rows align across time slices
  const bucketStep = params.asset === 'BTC' ? 2.0 : 0.5;
  const binPrice = (p: number) => Math.round(p / bucketStep) * bucketStep;

  const prevByKey = new Map<string, number>();
  if (params.prevSlice) {
    for (const lv of params.prevSlice.levels) {
      prevByKey.set(`${lv.side}:${lv.price.toFixed(2)}`, lv.notionalUsd);
    }
  }

  const bucketed = new Map<
    string,
    { price: number; rawPrice: number; side: 'BID' | 'ASK'; size: number; notionalUsd: number }
  >();

  const ingestSide = (arr: RawDepthLevel[], side: 'BID' | 'ASK') => {
    for (const lv of arr) {
      const spotP = lv.price + params.basisUsd;
      const bSpot = round2(binPrice(spotP));
      const bRaw = round2(bSpot - params.basisUsd);
      const key = `${side}:${bSpot.toFixed(2)}`;
      const notional = lv.price * lv.size;
      const existing = bucketed.get(key);
      if (existing) {
        existing.size += lv.size;
        existing.notionalUsd += notional;
      } else {
        bucketed.set(key, {
          price: bSpot,
          rawPrice: bRaw,
          side,
          size: lv.size,
          notionalUsd: notional,
        });
      }
    }
  };

  ingestSide(params.bids, 'BID');
  ingestSide(params.asks, 'ASK');

  const allBuckets = Array.from(bucketed.values());
  const notionals = allBuckets.map((b) => b.notionalUsd).sort((a, b) => a - b);
  const p92 = notionals.length > 0 ? notionals[Math.floor(notionals.length * 0.92)] : 1;
  const normScale = Math.max(1, p92);

  let topBidNotional = 0;
  let topAskNotional = 0;
  for (const lv of params.bids.slice(0, 20)) topBidNotional += lv.price * lv.size;
  for (const lv of params.asks.slice(0, 20)) topAskNotional += lv.price * lv.size;
  const bidAskDepthImbalance = round4(
    (topBidNotional - topAskNotional) / Math.max(1, topBidNotional + topAskNotional),
  );

  const levels: BookmapHeatmapLevel[] = allBuckets
    .map((b) => {
      const key = `${b.side}:${b.price.toFixed(2)}`;
      const prevNotional = prevByKey.get(key);
      let deltaStatus: BookmapHeatmapLevel['deltaStatus'] = 'STABLE';
      if (prevNotional === undefined) {
        deltaStatus = params.prevSlice ? 'NEW' : 'STABLE';
      } else if (b.notionalUsd > prevNotional * 1.18) {
        deltaStatus = 'ADDED';
      } else if (b.notionalUsd < prevNotional * 0.82) {
        deltaStatus = 'PULLED';
      }
      // Smooth non-linear Bookmap intensity scaling so large walls pop clearly
      const intensity = round4(clamp(Math.pow(b.notionalUsd / normScale, 0.72), 0.05, 1.0));
      return {
        price: b.price,
        rawPrice: b.rawPrice,
        side: b.side,
        size: round4(b.size),
        notionalUsd: round2(b.notionalUsd),
        intensity,
        deltaStatus,
      };
    })
    .sort((a, b) => b.price - a.price);

  // Keep top 44 strongest/nearest levels per slice to keep payload lean and fast on mobile
  const nearAndStrong = levels
    .sort((a, b) => {
      const scoreA = a.intensity * 0.7 + (1 / (1 + Math.abs(a.price - midSpot) / Math.max(1, bucketStep * 10))) * 0.3;
      const scoreB = b.intensity * 0.7 + (1 / (1 + Math.abs(b.price - midSpot) / Math.max(1, bucketStep * 10))) * 0.3;
      return scoreB - scoreA;
    })
    .slice(0, 44)
    .sort((a, b) => b.price - a.price);

  const slice: BookmapHeatmapSlice = {
    timestampSec: Math.floor(Date.now() / 1000),
    midSpotPrice: midSpot,
    levels: nearAndStrong,
  };

  return {
    slice,
    liveDomLevels: nearAndStrong,
    bidAskDepthImbalance,
  };
}

/**
 * Extracts dominant liquidity walls from rolling heatmap slices and tracks persistence/growth/thinning.
 */
function detectLiquidityWalls(slices: BookmapHeatmapSlice[]): BookmapDomWall[] {
  if (slices.length === 0) return [];
  const latest = slices[slices.length - 1];
  const recentSlices = slices.slice(-8);

  const walls: BookmapDomWall[] = [];
  for (const lv of latest.levels) {
    if (lv.intensity < 0.42) continue;
    let persistence = 0;
    let firstNotional: number | null = null;
    for (const sl of recentSlices) {
      const match = sl.levels.find(
        (x) => x.side === lv.side && Math.abs(x.price - lv.price) <= 0.01,
      );
      if (match && match.intensity >= 0.32) {
        persistence++;
        if (firstNotional === null) firstNotional = match.notionalUsd;
      }
    }
    let status: BookmapDomWall['status'] = 'ACTIVE';
    if (firstNotional !== null && recentSlices.length >= 2) {
      if (lv.notionalUsd > firstNotional * 1.15 || lv.deltaStatus === 'ADDED') status = 'GROWING';
      else if (lv.notionalUsd < firstNotional * 0.85 || lv.deltaStatus === 'PULLED') status = 'THINNING';
    }
    walls.push({
      price: lv.price,
      rawPrice: lv.rawPrice,
      side: lv.side,
      size: lv.size,
      notionalUsd: lv.notionalUsd,
      intensity: lv.intensity,
      persistenceSlices: persistence,
      status,
    });
  }

  return walls.sort((a, b) => b.notionalUsd - a.notionalUsd).slice(0, 8);
}

/**
 * Clusters raw aggressive trades into crisp Bookmap-style trade bubbles (size = volume, color = aggression),
 * marking large prints as visually dominant (`isLargeDominant = true`).
 */
function buildAggressiveTradeBubbles(
  trades: RawAggTrade[],
  basisUsd: number,
  clusterWindowSec: number,
): {
  bubbles: BookmapAggressiveTradeBubble[];
  aggressiveBuyNotionalUsd: number;
  aggressiveSellNotionalUsd: number;
  aggressiveDeltaRatio: number;
  largeBuyCount: number;
  largeSellCount: number;
} {
  if (trades.length === 0) {
    return {
      bubbles: [],
      aggressiveBuyNotionalUsd: 0,
      aggressiveSellNotionalUsd: 0,
      aggressiveDeltaRatio: 0,
      largeBuyCount: 0,
      largeSellCount: 0,
    };
  }

  let aggressiveBuyNotionalUsd = 0;
  let aggressiveSellNotionalUsd = 0;

  // Cluster trades that hit within the same short time bucket & same side so big sweeps form one clear bubble
  const clusters = new Map<
    string,
    {
      id: string;
      timeSec: number;
      weightedRawPriceNum: number;
      totalQty: number;
      totalNotional: number;
      side: 'BUY' | 'SELL';
      count: number;
    }
  >();

  const win = Math.max(1, clusterWindowSec);
  for (const t of trades) {
    const notional = t.price * t.qty;
    if (t.side === 'BUY') aggressiveBuyNotionalUsd += notional;
    else aggressiveSellNotionalUsd += notional;

    const bucketT = Math.floor(t.timeSec / win) * win;
    const key = `${bucketT}:${t.side}`;
    const ex = clusters.get(key);
    if (ex) {
      ex.weightedRawPriceNum += t.price * t.qty;
      ex.totalQty += t.qty;
      ex.totalNotional += notional;
      ex.count += 1;
      ex.timeSec = Math.max(ex.timeSec, t.timeSec);
    } else {
      clusters.set(key, {
        id: `bbl_${bucketT}_${t.side}_${t.id}`,
        timeSec: t.timeSec,
        weightedRawPriceNum: t.price * t.qty,
        totalQty: t.qty,
        totalNotional: notional,
        side: t.side,
        count: 1,
      });
    }
  }

  const list = Array.from(clusters.values()).sort((a, b) => a.timeSec - b.timeSec);
  const notionals = list.map((c) => c.totalNotional).sort((a, b) => a - b);
  const medianNotional = notionals.length > 0 ? Math.max(1, notionals[Math.floor(notionals.length * 0.5)]) : 1;
  const p78Notional = notionals.length > 0 ? notionals[Math.floor(notionals.length * 0.78)] : medianNotional * 2;

  let largeBuyCount = 0;
  let largeSellCount = 0;

  const bubbles: BookmapAggressiveTradeBubble[] = list
    .map((c) => {
      const rawPrice = round2(c.weightedRawPriceNum / Math.max(1e-9, c.totalQty));
      const spotPrice = round2(rawPrice + basisUsd);
      const rel = round2(c.totalNotional / medianNotional);
      const isLargeDominant = c.totalNotional >= p78Notional && rel >= 1.6;
      if (isLargeDominant) {
        if (c.side === 'BUY') largeBuyCount++;
        else largeSellCount++;
      }
      return {
        id: c.id,
        timeSec: c.timeSec,
        spotPrice,
        rawPrice,
        size: round4(c.totalQty),
        notionalUsd: round2(c.totalNotional),
        side: c.side,
        relativeSizeRatio: rel,
        isLargeDominant,
        tradeCountMerged: c.count,
      };
    })
    // Keep last 45 clustered bubbles with priority to large dominant prints
    .slice(-45);

  const aggressiveDeltaRatio = round4(
    (aggressiveBuyNotionalUsd - aggressiveSellNotionalUsd) /
      Math.max(1, aggressiveBuyNotionalUsd + aggressiveSellNotionalUsd),
  );

  return {
    bubbles,
    aggressiveBuyNotionalUsd: round2(aggressiveBuyNotionalUsd),
    aggressiveSellNotionalUsd: round2(aggressiveSellNotionalUsd),
    aggressiveDeltaRatio,
    largeBuyCount,
    largeSellCount,
  };
}

function classifyOfiState(ofiScore: number): BookmapOrderFlowImbalance['stateLabel'] {
  if (ofiScore >= 0.35) return 'STRONG_BUY_PRESSURE';
  if (ofiScore >= 0.12) return 'MODERATE_BUY_PRESSURE';
  if (ofiScore <= -0.35) return 'STRONG_SELL_PRESSURE';
  if (ofiScore <= -0.12) return 'MODERATE_SELL_PRESSURE';
  return 'BALANCED_TWO_SIDED';
}

/**
 * Honest OHLCV-proxy liquidity profile for US100 (since free real-time CME NQ L2 does not exist).
 * Strictly tagged OHLCV_PROXY_NO_FREE_EXCHANGE_L2 with zero fabricated resting L2 depth or trade bubbles.
 */
function buildHonestUs100OhlcvProxyPayload(candles: Candle[], fetchedAtIso: string): BookmapMicrostructurePayload {
  const recent = candles.slice(-60);
  const lastPrice = recent.length > 0 ? recent[recent.length - 1].close : null;
  const levels: BookmapHeatmapLevel[] = [];
  const walls: BookmapDomWall[] = [];

  if (recent.length >= 10 && lastPrice !== null) {
    const minP = Math.min(...recent.map((c) => c.low));
    const maxP = Math.max(...recent.map((c) => c.high));
    const step = Math.max(5, Math.round((maxP - minP) / 28));
    const bins = new Map<number, { vol: number; buyVol: number; sellVol: number }>();

    for (const c of recent) {
      const b = Math.round(c.close / step) * step;
      const v = Math.max(1, c.volume || 1);
      const fracBuy = c.high > c.low ? clamp((c.close - c.low) / (c.high - c.low), 0.1, 0.9) : 0.5;
      const ex = bins.get(b) || { vol: 0, buyVol: 0, sellVol: 0 };
      ex.vol += v;
      ex.buyVol += v * fracBuy;
      ex.sellVol += v * (1 - fracBuy);
      bins.set(b, ex);
    }

    const maxVol = Math.max(1, ...Array.from(bins.values()).map((x) => x.vol));
    for (const [price, data] of Array.from(bins.entries()).sort((a, b) => b[0] - a[0])) {
      const side: 'BID' | 'ASK' = price <= lastPrice ? 'BID' : 'ASK';
      const intensity = round4(clamp(data.vol / maxVol, 0.08, 1.0));
      levels.push({
        price: round2(price),
        rawPrice: round2(price),
        side,
        size: round2(data.vol),
        notionalUsd: round2(data.vol),
        intensity,
        deltaStatus: 'STABLE',
      });
      if (intensity >= 0.58) {
        walls.push({
          price: round2(price),
          rawPrice: round2(price),
          side,
          size: round2(data.vol),
          notionalUsd: round2(data.vol),
          intensity,
          persistenceSlices: 1,
          status: 'ACTIVE',
        });
      }
    }
  }

  // Approximate bar-level buying vs selling pressure strictly labelled OHLCV_PROXY_ESTIMATE
  let buyApprox = 0;
  let sellApprox = 0;
  for (const c of recent.slice(-12)) {
    const v = Math.max(1, c.volume || 1);
    const frac = c.high > c.low ? clamp((c.close - c.low) / (c.high - c.low), 0.05, 0.95) : 0.5;
    buyApprox += v * frac;
    sellApprox += v * (1 - frac);
  }
  const proxyOfi = round4((buyApprox - sellApprox) / Math.max(1, buyApprox + sellApprox));

  return {
    asset: 'US100',
    fetchedAtIso,
    provenance: 'OHLCV_PROXY_NO_FREE_EXCHANGE_L2',
    l2SourceProvider: 'Yahoo Finance Public ^NDX OHLCV (Volume-at-Price Proxy)',
    l2Symbol: '^NDX',
    hasRealL2Book: false,
    hasRealTradeTape: false,
    basisConversion: {
      isConverted: false,
      rawProxySymbol: '^NDX',
      rawProxyProvider: 'Yahoo Finance Public Chart (~15m delayed)',
      rawProxyPrice: lastPrice,
      spotReferenceSymbol: 'US100 (^NDX)',
      spotReferenceProvider: 'Yahoo Finance Public Chart (~15m delayed)',
      spotReferencePrice: lastPrice,
      basisUsd: 0,
      basisBps: 0,
      conversionMode: 'NATIVE_SPOT',
      formulaLabel: 'Native ^NDX Cash Index scale (CME NQ=F futures basis tracked separately).',
      proxyDisclosure:
        'Free real-time CME NQ/Nasdaq L2 order book is unavailable under FREE_ONLY_MODE. Displaying honest Volume-at-Price shelves from delayed ^NDX OHLCV bars; zero L2 book or trade bubbles fabricated.',
      updatedAtIso: fetchedAtIso,
    },
    heatmapSlices:
      lastPrice !== null && levels.length > 0
        ? [{ timestampSec: Math.floor(Date.now() / 1000), midSpotPrice: lastPrice, levels }]
        : [],
    liveDomLevels: levels,
    detectedWalls: walls.slice(0, 6),
    tradeBubbles: [],
    orderFlowImbalance: {
      ofiScore: proxyOfi,
      bidAskDepthImbalance: 0,
      aggressiveDeltaRatio: proxyOfi,
      aggressiveBuyNotionalUsd: 0,
      aggressiveSellNotionalUsd: 0,
      largeBuyCount: 0,
      largeSellCount: 0,
      stateLabel: 'OHLCV_PROXY_ESTIMATE',
      provenanceNote:
        'OHLCV bar-range proxy only (no free exchange L2/tape for US100). Use External Visual Capture for live NQ/Bookmap order flow.',
    },
    proxyDisclosure:
      'US100 uses delayed Yahoo Finance ^NDX OHLCV Volume-at-Price shelves (no free exchange L2/tape). Zero synthetic orders or trades fabricated.',
  };
}

/**
 * Primary live entry point: fetches Bookmap/DeepCharts microstructure payload for XAUUSD, BTC, or US100.
 */
export async function fetchBookmapMicrostructurePayload(params: {
  asset: GdfSupportedAsset;
  candles?: Candle[];
  timeframeStepSeconds?: number;
  bypassSpotBasisCache?: boolean;
}): Promise<BookmapMicrostructurePayload> {
  if (!FREE_ONLY_DATA_POLICY.FREE_ONLY_MODE || FREE_ONLY_DATA_POLICY.ALLOW_SYNTHETIC_MARKET_DATA) {
    throw new Error('FREE_ONLY_DATA_POLICY invariant violated in bookmapMicrostructureService.');
  }

  const fetchedAtIso = new Date().toISOString();
  const asset = params.asset;

  if (asset === 'US100') {
    return buildHonestUs100OhlcvProxyPayload(params.candles || [], fetchedAtIso);
  }

  const symbol: 'PAXGUSDT' | 'BTCUSDT' = asset === 'BTC' ? 'BTCUSDT' : 'PAXGUSDT';
  let feed = await fetchBinanceDepthAndTrades(symbol);
  if (!feed && asset === 'XAUUSD') {
    feed = await fetchKrakenPaxgFallback();
  }

  if (!feed) {
    const fallbackBasis: SpotBasisConversionTelemetry =
      asset === 'XAUUSD'
        ? await computePaxgToXauUsdSpotBasis(null, false)
        : {
            isConverted: false,
            rawProxySymbol: 'BTCUSDT',
            rawProxyProvider: 'Binance Vision Public REST (Unavailable)',
            rawProxyPrice: null,
            spotReferenceSymbol: 'BTC/USD',
            spotReferenceProvider: 'Binance Vision Public REST (Unavailable)',
            spotReferencePrice: null,
            basisUsd: 0,
            basisBps: 0,
            conversionMode: 'NATIVE_SPOT',
            formulaLabel: 'BTC L2 temporarily unavailable',
            proxyDisclosure: 'Free public BTCUSDT L2 feed temporarily unavailable; zero synthetic depth fabricated.',
            updatedAtIso: fetchedAtIso,
          };

    return {
      asset,
      fetchedAtIso,
      provenance: 'UNAVAILABLE',
      l2SourceProvider: 'UNAVAILABLE',
      l2Symbol: symbol,
      hasRealL2Book: false,
      hasRealTradeTape: false,
      basisConversion: fallbackBasis,
      heatmapSlices: heatmapBuffers.get(asset) || [],
      liveDomLevels: [],
      detectedWalls: [],
      tradeBubbles: [],
      orderFlowImbalance: {
        ofiScore: 0,
        bidAskDepthImbalance: 0,
        aggressiveDeltaRatio: 0,
        aggressiveBuyNotionalUsd: 0,
        aggressiveSellNotionalUsd: 0,
        largeBuyCount: 0,
        largeSellCount: 0,
        stateLabel: 'UNAVAILABLE',
        provenanceNote: 'Live free L2 order book temporarily unreachable; zero order book fabricated.',
      },
      proxyDisclosure: fallbackBasis.proxyDisclosure,
    };
  }

  const rawMid = round2(0.5 * (feed.bids[0].price + feed.asks[0].price));

  // Continuous PAXG -> XAUUSD spot basis conversion for Gold; native spot for BTC
  const basisConversion: SpotBasisConversionTelemetry =
    asset === 'XAUUSD'
      ? await computePaxgToXauUsdSpotBasis(rawMid, Boolean(params.bypassSpotBasisCache))
      : {
          isConverted: false,
          rawProxySymbol: 'BTCUSDT',
          rawProxyProvider: feed.providerName,
          rawProxyPrice: rawMid,
          spotReferenceSymbol: 'BTC/USD',
          spotReferenceProvider: feed.providerName,
          spotReferencePrice: rawMid,
          basisUsd: 0,
          basisBps: 0,
          conversionMode: 'NATIVE_SPOT',
          formulaLabel: `Native Binance Vision BTC/USDT spot order book ($${rawMid.toFixed(2)})`,
          proxyDisclosure: 'Real-time free public Binance Vision BTC/USDT spot L2 depth and aggressive trade tape.',
          updatedAtIso: fetchedAtIso,
        };

  const basisUsd = basisConversion.basisUsd;
  const buf = heatmapBuffers.get(asset) || [];
  const prevSlice = buf.length > 0 ? buf[buf.length - 1] : null;

  const { slice, liveDomLevels, bidAskDepthImbalance } = buildSpotConvertedHeatmapSlice({
    asset,
    bids: feed.bids,
    asks: feed.asks,
    basisUsd,
    prevSlice,
  });

  // Push new slice if at least 4s elapsed since previous slice so heatmap reflects true time evolution
  if (!prevSlice || slice.timestampSec - prevSlice.timestampSec >= 4) {
    buf.push(slice);
    while (buf.length > MAX_HEATMAP_SLICES) buf.shift();
    heatmapBuffers.set(asset, buf);
  } else {
    buf[buf.length - 1] = slice;
  }

  const detectedWalls = detectLiquidityWalls(buf);
  const clusterWindowSec = Math.max(15, Math.min(180, Math.round((params.timeframeStepSeconds || 900) / 10)));
  const tape = buildAggressiveTradeBubbles(feed.trades, basisUsd, clusterWindowSec);

  const ofiScore = round4(
    clamp(0.45 * bidAskDepthImbalance + 0.55 * tape.aggressiveDeltaRatio, -1, 1),
  );

  return {
    asset,
    fetchedAtIso,
    provenance:
      asset === 'XAUUSD'
        ? 'REAL_CRYPTO_L2_PAXG_PROXY_SPOT_CONVERTED'
        : 'REAL_CRYPTO_L2_NATIVE',
    l2SourceProvider: feed.providerName,
    l2Symbol: symbol,
    hasRealL2Book: true,
    hasRealTradeTape: feed.trades.length > 0,
    basisConversion,
    heatmapSlices: [...buf],
    liveDomLevels,
    detectedWalls,
    tradeBubbles: tape.bubbles,
    orderFlowImbalance: {
      ofiScore,
      bidAskDepthImbalance,
      aggressiveDeltaRatio: tape.aggressiveDeltaRatio,
      aggressiveBuyNotionalUsd: tape.aggressiveBuyNotionalUsd,
      aggressiveSellNotionalUsd: tape.aggressiveSellNotionalUsd,
      largeBuyCount: tape.largeBuyCount,
      largeSellCount: tape.largeSellCount,
      stateLabel: classifyOfiState(ofiScore),
      provenanceNote:
        asset === 'XAUUSD'
          ? 'Real free PAXG L2 depth + aggTrades proxy, continuously spot-referenced to XAU/USD.'
          : 'Real free Binance Vision BTC/USDT L2 depth + aggTrades.',
    },
    proxyDisclosure: basisConversion.proxyDisclosure,
  };
}

let backgroundSamplerTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Starts a polite, free-tier-safe background sampler (every 12s) for PAXGUSDT L2
 * so the Bookmap liquidity heatmap accumulates genuine multi-minute depth history
 * without ever hammering free public APIs.
 */
export function startPoliteBookmapHeatmapSampler(): void {
  if (backgroundSamplerTimer) return;
  // Seed initial PAXG L2 slice immediately on boot
  void fetchBookmapMicrostructurePayload({ asset: 'XAUUSD' }).catch(() => {});
  backgroundSamplerTimer = setInterval(() => {
    void fetchBookmapMicrostructurePayload({ asset: 'XAUUSD' }).catch(() => {});
  }, 15_000);
  if (typeof backgroundSamplerTimer.unref === 'function') {
    backgroundSamplerTimer.unref();
  }
}

export function stopPoliteBookmapHeatmapSampler(): void {
  if (backgroundSamplerTimer) {
    clearInterval(backgroundSamplerTimer);
    backgroundSamplerTimer = null;
  }
}
