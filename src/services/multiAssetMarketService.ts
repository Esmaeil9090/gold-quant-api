/**
 * @file src/services/multiAssetMarketService.ts
 * @description Unified Free-Only Multi-Asset Market Data & Cross-Instrument Basis Service
 * supporting XAUUSD, US100, and BTC without silent price mixing or synthetic fabrication.
 *
 * Strictly enforces:
 * - FREE_ONLY_MODE via centralized freeMarketDataRegistry.ts allowlist.
 * - Independent primary candles + explicit related-instrument basis spread:
 *     - XAUUSD: PAXG/XAUUSD spot primary vs COMEX GC=F futures benchmark
 *     - US100:  ^NDX cash index primary vs CME NQ=F futures benchmark (QQQ ETF tertiary fallback)
 *     - BTC:    BTC_SPOT_USD primary vs CME BTC futures / perp benchmark
 * - Never blends futures prices into spot/index candles; basis is always explicitly calculated & labelled.
 */

import type { Candle } from '../contracts/quantContracts.js';
import type { GdfSupportedAsset } from '../contracts/vofiContracts.js';
import type {
  CrossInstrumentBasisTelemetry,
  HierarchicalFailureDiagnostic,
  RawFreeMarketLayerSnapshot,
  Us100WaterfallResult,
} from '../contracts/hierarchicalArchitectureContracts.js';
import {
  authorizeProviderRequest,
  recordRegistryObservedCall,
} from './freeMarketDataRegistry.js';
import {
  fetchVerifiedMarketWaterfall,
  type VerifiedMarketWaterfallResult,
} from './realDataWaterfall.js';

const YAHOO_INTERVAL_MAP: Record<string, { interval: string; range: string; stepSec: number }> = {
  '1m': { interval: '1m', range: '5d', stepSec: 60 },
  '5m': { interval: '5m', range: '5d', stepSec: 300 },
  '15m': { interval: '15m', range: '1mo', stepSec: 900 },
  '30m': { interval: '30m', range: '1mo', stepSec: 1800 },
  '1h': { interval: '60m', range: '3mo', stepSec: 3600 },
  '4h': { interval: '60m', range: '6mo', stepSec: 14400 },
  '1d': { interval: '1d', range: '2y', stepSec: 86400 },
  '1w': { interval: '1wk', range: '5y', stepSec: 604800 },
};

function aggregateHourlyTo4h(hourly: Candle[]): Candle[] {
  if (hourly.length === 0) return [];
  const buckets = new Map<number, Candle>();
  for (const c of hourly) {
    const bucketTime = Math.floor(c.time / 14400) * 14400;
    const existing = buckets.get(bucketTime);
    if (!existing) {
      buckets.set(bucketTime, { ...c, time: bucketTime });
    } else {
      existing.high = Math.max(existing.high, c.high);
      existing.low = Math.min(existing.low, c.low);
      existing.close = c.close;
      existing.volume = Number((existing.volume + c.volume).toFixed(4));
    }
  }
  return Array.from(buckets.values()).sort((a, b) => a.time - b.time);
}

async function fetchYahooPublicCandles(
  yahooSymbol: string,
  timeframe: string,
): Promise<{ candles: Candle[]; endpointUrl: string; error: string | null }> {
  const cfg = YAHOO_INTERVAL_MAP[timeframe] || YAHOO_INTERVAL_MAP['15m'];
  const endpointUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    yahooSymbol,
  )}?interval=${encodeURIComponent(cfg.interval)}&range=${encodeURIComponent(cfg.range)}&includePrePost=true`;

  authorizeProviderRequest('YAHOO_FINANCE_PUBLIC_CHART', endpointUrl);
  const startMs = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 6500);
  try {
    const res = await fetch(endpointUrl, {
      signal: ac.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; GDF-MultiAsset/3.0)',
        Accept: 'application/json',
      },
    });
    recordRegistryObservedCall({
      url: endpointUrl,
      ok: res.ok,
      httpStatus: res.status,
      latencyMs: Date.now() - startMs,
      errorReason: res.ok ? null : `HTTP ${res.status}`,
    });
    if (!res.ok) {
      return { candles: [], endpointUrl, error: `HTTP ${res.status}` };
    }
    const json: any = await res.json();
    const result = json?.chart?.result?.[0];
    const timestamps: number[] = Array.isArray(result?.timestamp) ? result.timestamp : [];
    const quote = result?.indicators?.quote?.[0];
    if (!quote || timestamps.length === 0) {
      return { candles: [], endpointUrl, error: 'Empty Yahoo chart series' };
    }

    const rawCandles: Candle[] = [];
    for (let i = 0; i < timestamps.length; i++) {
      const t = Number(timestamps[i]);
      const o = Number(quote.open?.[i]);
      const h = Number(quote.high?.[i]);
      const l = Number(quote.low?.[i]);
      const c = Number(quote.close?.[i]);
      const v = Number(quote.volume?.[i] ?? 0);
      if (
        !Number.isFinite(t) ||
        !Number.isFinite(o) ||
        !Number.isFinite(h) ||
        !Number.isFinite(l) ||
        !Number.isFinite(c) ||
        c <= 0
      ) {
        continue;
      }
      rawCandles.push({
        time: Math.floor(t),
        open: Number(o.toFixed(2)),
        high: Number(Math.max(h, o, c).toFixed(2)),
        low: Number(Math.min(l, o, c).toFixed(2)),
        close: Number(c.toFixed(2)),
        volume: Number.isFinite(v) && v >= 0 ? v : 0,
      });
    }

    const finalCandles = timeframe === '4h' ? aggregateHourlyTo4h(rawCandles) : rawCandles;
    return { candles: finalCandles.slice(-450), endpointUrl, error: null };
  } catch (err: any) {
    recordRegistryObservedCall({
      url: endpointUrl,
      ok: false,
      httpStatus: null,
      latencyMs: Date.now() - startMs,
      errorReason: err?.message || 'Timeout/Network error',
    });
    return { candles: [], endpointUrl, error: err?.message || 'Network/timeout error' };
  } finally {
    clearTimeout(timer);
  }
}

const us100Cache = new Map<string, { fetchedAtMs: number; data: Us100WaterfallResult }>();
const US100_CACHE_TTL_MS = 35_000;

export function getLatestUs100WaterfallSnapshot(timeframe = '15m'): Us100WaterfallResult | null {
  return us100Cache.get(timeframe)?.data ?? us100Cache.get('15m')?.data ?? null;
}

/**
 * Fetches verified free US100 (Nasdaq-100) candles via Yahoo Finance public chart API:
 *   Tier 1: ^NDX (US100_CASH_INDEX — 15m delayed public index)
 *   Benchmark: NQ=F (CME_NQ_FUTURES — separate futures series for explicit NQ - NDX basis!)
 *   Tier 2 fallback: NQ=F if ^NDX returns insufficient intraday bars
 *   Tier 3 fallback: QQQ (QQQ_ETF_PROXY — strictly labelled ETF proxy)
 */
export async function fetchVerifiedUs100Waterfall(
  timeframe: string = '15m',
  forceRefresh = false,
): Promise<Us100WaterfallResult> {
  const tf = YAHOO_INTERVAL_MAP[timeframe] ? timeframe : '15m';
  const nowMs = Date.now();
  const cached = us100Cache.get(tf);
  if (!forceRefresh && cached && nowMs - cached.fetchedAtMs < US100_CACHE_TTL_MS) {
    return cached.data;
  }

  const [ndxRes, nqfRes] = await Promise.all([
    fetchYahooPublicCandles('^NDX', tf),
    fetchYahooPublicCandles('NQ=F', tf),
  ]);

  const nowIso = new Date(nowMs).toISOString();
  const nowSec = Math.floor(nowMs / 1000);

  if (ndxRes.candles.length >= 20) {
    const primaryClose = ndxRes.candles[ndxRes.candles.length - 1].close;
    const latestTime = ndxRes.candles[ndxRes.candles.length - 1].time;
    let secondaryBenchmark: Us100WaterfallResult['secondaryBenchmark'] = null;
    if (nqfRes.candles.length >= 5) {
      const nqfClose = nqfRes.candles[nqfRes.candles.length - 1].close;
      const spread = Number((nqfClose - primaryClose).toFixed(2));
      const spreadPct = Number(((spread / Math.max(1e-6, primaryClose)) * 100).toFixed(4));
      secondaryBenchmark = {
        provider: 'Yahoo Finance Public Chart (CME NQ=F)',
        symbol: 'NQ=F',
        instrumentIdentity: 'CME_NQ_FUTURES',
        latestClose: nqfClose,
        spreadVsPrimary: spread,
        spreadPct,
        candles: nqfRes.candles,
      };
    }

    const result: Us100WaterfallResult = {
      systemState: 'OPERATIONAL_LIVE',
      activeTier: 'TIER_1_YAHOO_NDX',
      activeProvider: 'Yahoo Finance Public Chart (Nasdaq-100 Cash ^NDX)',
      activeSymbol: '^NDX',
      activeEndpoint: ndxRes.endpointUrl,
      instrumentIdentity: 'US100_CASH_INDEX',
      delayClass: 'DELAYED_15M',
      delayDisclosure: 'Delayed ~15 minutes per NASDAQ public index rules; NQ=F futures kept strictly separate for explicit basis calculation.',
      candles: ndxRes.candles,
      secondaryBenchmark,
      snapshotId: `gdf-snap-us100-${tf}-${nowMs}`,
      snapshotTimestampIso: nowIso,
      freshnessAgeSec: Math.max(0, nowSec - latestTime),
    };
    us100Cache.set(tf, { fetchedAtMs: nowMs, data: result });
    return result;
  }

  if (nqfRes.candles.length >= 20) {
    const latestTime = nqfRes.candles[nqfRes.candles.length - 1].time;
    const result: Us100WaterfallResult = {
      systemState: 'DEGRADED_FALLBACK',
      activeTier: 'TIER_2_YAHOO_NQF',
      activeProvider: 'Yahoo Finance Public Chart (CME E-mini Nasdaq-100 NQ=F)',
      activeSymbol: 'NQ=F',
      activeEndpoint: nqfRes.endpointUrl,
      instrumentIdentity: 'CME_NQ_FUTURES',
      delayClass: 'DELAYED_15M',
      delayDisclosure: 'Delayed ~10–15 minutes CME futures series (fallback while ^NDX cash intraday bars unavailable). Strictly tagged CME_NQ_FUTURES.',
      candles: nqfRes.candles,
      secondaryBenchmark: null,
      snapshotId: `gdf-snap-us100-nqf-${tf}-${nowMs}`,
      snapshotTimestampIso: nowIso,
      freshnessAgeSec: Math.max(0, nowSec - latestTime),
    };
    us100Cache.set(tf, { fetchedAtMs: nowMs, data: result });
    return result;
  }

  const qqqRes = await fetchYahooPublicCandles('QQQ', tf);
  if (qqqRes.candles.length >= 20) {
    const latestTime = qqqRes.candles[qqqRes.candles.length - 1].time;
    const result: Us100WaterfallResult = {
      systemState: 'DEGRADED_FALLBACK',
      activeTier: 'TIER_3_YAHOO_QQQ',
      activeProvider: 'Yahoo Finance Public Chart (QQQ ETF Proxy)',
      activeSymbol: 'QQQ',
      activeEndpoint: qqqRes.endpointUrl,
      instrumentIdentity: 'QQQ_ETF_PROXY',
      delayClass: 'DELAYED_15M',
      delayDisclosure: 'Delayed ~15 minutes QQQ ETF proxy fallback; strictly tagged QQQ_ETF_PROXY (never mislabelled as ^NDX index points).',
      candles: qqqRes.candles,
      secondaryBenchmark: null,
      snapshotId: `gdf-snap-us100-qqq-${tf}-${nowMs}`,
      snapshotTimestampIso: nowIso,
      freshnessAgeSec: Math.max(0, nowSec - latestTime),
    };
    us100Cache.set(tf, { fetchedAtMs: nowMs, data: result });
    return result;
  }

  return {
    systemState: 'HALTED_DEGRADED',
    activeTier: 'NONE_HALTED',
    activeProvider: 'ALL_US100_FREE_PROVIDERS_FAILED',
    activeSymbol: '^NDX',
    activeEndpoint: ndxRes.endpointUrl,
    instrumentIdentity: 'US100_CASH_INDEX',
    delayClass: 'UNAVAILABLE',
    delayDisclosure: 'All free US100 feeds (^NDX, NQ=F, QQQ) unreachable; zero synthetic candles fabricated.',
    candles: [],
    secondaryBenchmark: null,
    snapshotId: `gdf-snap-us100-halted-${tf}-${nowMs}`,
    snapshotTimestampIso: nowIso,
    freshnessAgeSec: 999999,
    haltReasonEn: `US100 free feeds failed (^NDX: ${ndxRes.error || 'empty'}, NQ=F: ${nqfRes.error || 'empty'}, QQQ: ${qqqRes.error || 'empty'}).`,
  };
}

export interface UnifiedAssetMarketBundle {
  asset: GdfSupportedAsset;
  timeframe: string;
  intervalStepSeconds: number;
  candles: Candle[];
  layer1Market: RawFreeMarketLayerSnapshot;
  rawGoldOrBtcWaterfall?: VerifiedMarketWaterfallResult;
  rawUs100Waterfall?: Us100WaterfallResult;
  diagnostics: HierarchicalFailureDiagnostic[];
}

export async function fetchUnifiedAssetMarketBundle(
  asset: GdfSupportedAsset,
  timeframe: string = '15m',
): Promise<UnifiedAssetMarketBundle> {
  const stepSec = YAHOO_INTERVAL_MAP[timeframe]?.stepSec ?? 900;
  const diagnostics: HierarchicalFailureDiagnostic[] = [];

  if (asset === 'US100') {
    const us100 = await fetchVerifiedUs100Waterfall(timeframe);
    const latestClose = us100.candles.length > 0 ? us100.candles[us100.candles.length - 1].close : null;
    const latestTime = us100.candles.length > 0 ? us100.candles[us100.candles.length - 1].time : null;
    const bench = us100.secondaryBenchmark;

    if (us100.systemState === 'HALTED_DEGRADED') {
      diagnostics.push({
        code: 'MARKET_FEED_DEGRADED',
        severity: 'ERROR',
        layer: 1,
        message: us100.haltReasonEn || 'US100 free market feeds unavailable.',
      });
    }
    if (!bench) {
      diagnostics.push({
        code: 'CROSS_INSTRUMENT_BASIS_UNAVAILABLE',
        severity: 'INFO',
        layer: 1,
        message: 'Secondary CME NQ=F benchmark unavailable for US100 futures-vs-cash basis spread.',
      });
    }

    const crossInstrumentBasis: CrossInstrumentBasisTelemetry = {
      primaryInstrumentIdentity: us100.instrumentIdentity,
      primarySymbol: us100.activeSymbol,
      primaryPrice: latestClose,
      relatedBenchmarkIdentity: bench?.instrumentIdentity ?? null,
      relatedBenchmarkSymbol: bench?.symbol ?? null,
      relatedBenchmarkPrice: bench?.latestClose ?? null,
      basisSpread: bench?.spreadVsPrimary ?? null,
      basisPct: bench?.spreadPct ?? null,
      basisFormulaLabel: bench
        ? `${bench.symbol} (${bench.latestClose.toFixed(2)}) - ${us100.activeSymbol} (${latestClose?.toFixed(2)}) = ${bench.spreadVsPrimary >= 0 ? '+' : ''}${bench.spreadVsPrimary.toFixed(2)} pts (${bench.spreadPct >= 0 ? '+' : ''}${bench.spreadPct.toFixed(3)}%)`
        : 'Futures-vs-cash basis unavailable (single instrument active).',
      silentPriceMixingPrevented: true,
    };

    return {
      asset: 'US100',
      timeframe,
      intervalStepSeconds: stepSec,
      candles: us100.candles,
      rawUs100Waterfall: us100,
      layer1Market: {
        layer: 1,
        layerName: 'RAW_FREE_MARKET_OBSERVATIONS',
        asset: 'US100',
        timeframe,
        intervalStepSeconds: stepSec,
        systemState: us100.systemState,
        providerName: us100.activeProvider,
        instrumentIdentity: us100.instrumentIdentity,
        activeSymbol: us100.activeSymbol,
        delayClass: us100.delayClass,
        delayDisclosure: us100.delayDisclosure,
        currentPrice: latestClose,
        candleCount: us100.candles.length,
        latestCandleTimeSec: latestTime,
        crossInstrumentBasis,
        provenanceClassification: 'RAW_EXCHANGE_OR_DELAYED_PUBLIC_FREE_DATA',
      },
      diagnostics,
    };
  }

  // XAUUSD or BTC -> delegate cleanly to existing verified waterfalls
  const wf = await fetchVerifiedMarketWaterfall(timeframe, {
    asset: asset === 'BTC' ? 'BTC' : 'GOLD',
  });
  const candles = Array.isArray(wf.candles) ? wf.candles : [];
  const latestClose = candles.length > 0 ? candles[candles.length - 1].close : null;
  const latestTime = candles.length > 0 ? candles[candles.length - 1].time : null;
  const bench = wf.secondaryBenchmark ?? null;
  const benchClose =
    bench && Array.isArray(bench.candles) && bench.candles.length > 0
      ? bench.candles[bench.candles.length - 1].close
      : null;
  const basisSpread =
    benchClose !== null && latestClose !== null ? Number((benchClose - latestClose).toFixed(2)) : null;
  const basisPct =
    basisSpread !== null && latestClose !== null
      ? Number(((basisSpread / Math.max(1e-6, latestClose)) * 100).toFixed(4))
      : null;

  if (wf.systemState === 'HALTED_DEGRADED') {
    diagnostics.push({
      code: 'MARKET_FEED_DEGRADED',
      severity: 'ERROR',
      layer: 1,
      message: wf.haltReasonEn || `${asset} free market feeds unavailable.`,
    });
  }

  const isDelayed = String(wf.activeProvider || '').toLowerCase().includes('yahoo');
  const crossInstrumentBasis: CrossInstrumentBasisTelemetry = {
    primaryInstrumentIdentity: wf.instrumentIdentity || (asset === 'BTC' ? 'BTC_SPOT_USD' : 'PAXG_SPOT_TOKEN'),
    primarySymbol: wf.activeSymbol || asset,
    primaryPrice: latestClose,
    relatedBenchmarkIdentity: bench
      ? asset === 'BTC'
        ? 'CME_BTC_FUTURES'
        : 'COMEX_GC_FUTURES'
      : null,
    relatedBenchmarkSymbol: bench?.symbol ?? null,
    relatedBenchmarkPrice: benchClose,
    basisSpread,
    basisPct,
    basisFormulaLabel:
      bench && benchClose !== null && latestClose !== null && basisSpread !== null && basisPct !== null
        ? `${bench.symbol} ($${benchClose.toFixed(2)}) - ${wf.activeSymbol} ($${latestClose.toFixed(2)}) = ${basisSpread >= 0 ? '+' : ''}$${basisSpread.toFixed(2)} (${basisPct >= 0 ? '+' : ''}${basisPct.toFixed(3)}%)`
        : `${asset} primary venue active; secondary futures benchmark unavailable.`,
    silentPriceMixingPrevented: true,
  };

  return {
    asset,
    timeframe,
    intervalStepSeconds: stepSec,
    candles,
    rawGoldOrBtcWaterfall: wf,
    layer1Market: {
      layer: 1,
      layerName: 'RAW_FREE_MARKET_OBSERVATIONS',
      asset,
      timeframe,
      intervalStepSeconds: stepSec,
      systemState:
        wf.systemState === 'HALTED_DEGRADED'
          ? 'HALTED_DEGRADED'
          : wf.systemState === 'DEGRADED_FALLBACK'
            ? 'DEGRADED_FALLBACK'
            : 'OPERATIONAL_LIVE',
      providerName: wf.activeProvider || 'Free Public Market Feed',
      instrumentIdentity: wf.instrumentIdentity || (asset === 'BTC' ? 'BTC_SPOT_USD' : 'PAXG_SPOT_TOKEN'),
      activeSymbol: wf.activeSymbol || asset,
      delayClass: isDelayed ? 'DELAYED_15M' : 'REAL_TIME_PUBLIC',
      delayDisclosure: isDelayed
        ? 'Delayed ~10–15 minutes Yahoo Finance public chart.'
        : 'Real-time public exchange spot feed (strictly segregated from futures benchmarks).',
      currentPrice: latestClose,
      candleCount: candles.length,
      latestCandleTimeSec: latestTime,
      crossInstrumentBasis,
      provenanceClassification: 'RAW_EXCHANGE_OR_DELAYED_PUBLIC_FREE_DATA',
    },
    diagnostics,
  };
}
