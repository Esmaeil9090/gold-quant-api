/**
 * @file src/engine/glrc/glrcOrchestrator.ts
 * @description Stage 4 & Stage 5 — GLRC Orchestrator, Causal Walk-Forward Benchmark,
 * and 6-Layer Common Data Contract Builder (RawObservation -> VisualisationPayload).
 *
 * Strictly causal (no future lookahead), zero synthetic fallback, and gated by ENABLE_GLRC_CORE.
 */

import { getFeatureFlags } from '../../config/featureFlags.js';
import {
  computeLiquidityDensityProfile,
  computeOrderFlowImbalance,
  detectAbsorption,
  detectLargeOrders,
  detectLiquidityRegime,
  detectLiquidityWithdrawal,
  estimateDynamicMicroprice,
  estimateIcebergLowerBound,
  estimateInverseImpactKylesLambda,
  estimateLatentInventoryPressure,
} from './glrcMechanisms.js';
import type {
  AnalyticalInterpretation,
  DerivedMathematicalVariable,
  GlrcAssetKey,
  GlrcCandleBar,
  GlrcDataMode,
  GlrcFullSnapshot,
  GlrcWalkForwardComparison,
  HistoricalPlaybackFrame,
  LatentStateEstimate,
  NormalisedMarketData,
  OrderBookSnapshotInput,
  RawObservation,
  TaggedQuantity,
  VisualisationPayload,
  WorkstationZoneDescriptor,
} from '../../contracts/glrcContracts.js';
import type { FreeLiquidityFeedBundle } from '../../services/freeLiquidityDataFeed.js';

function round(v: number, digits: number = 4): number {
  if (!Number.isFinite(v)) return 0;
  return parseFloat(v.toFixed(digits));
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function computeAtr(bars: GlrcCandleBar[], period: number = 14): number {
  if (bars.length === 0) return 0;
  const start = Math.max(0, bars.length - period);
  let sum = 0;
  let cnt = 0;
  for (let i = start; i < bars.length; i++) {
    const b = bars[i];
    const prevClose = i > 0 ? bars[i - 1].close : b.open;
    const tr = Math.max(b.high - b.low, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose));
    sum += tr;
    cnt++;
  }
  return cnt > 0 ? sum / cnt : 0;
}

/**
 * Strictly causal walk-forward 1-step residual benchmark comparing GLRC microprice + latent-inventory
 * adjustment against Naive Random Walk (P_{t+1} = P_t) and EMA-5 baselines.
 */
export function runCausalGlrcWalkForwardBenchmark(bars: GlrcCandleBar[]): GlrcWalkForwardComparison {
  if (!Array.isArray(bars) || bars.length < 25) {
    return {
      status: bars.length === 0 ? 'HALTED_DEGRADED' : 'INSUFFICIENT_SAMPLE',
      sampleBars: bars.length,
      glrcResidualRmseUsd: null,
      naiveRandomWalkRmseUsd: null,
      emaBaselineRmseUsd: null,
      rmseImprovementVsNaivePct: null,
      empiricalCoverage90Pct: null,
      calibratedNoteEn:
        'Insufficient trailing bars (<25) for causal walk-forward residual evaluation; no skill claimed.',
      calibratedNoteFa:
        'تعداد کندل‌ها برای ارزیابی پسماند پیش‌رونده کافی نیست (<۲۵)؛ هیچ ادعای دقت جهتی ثبت نمی‌شود.',
    };
  }

  const warmup = 18;
  let sqErrGlrc = 0;
  let sqErrNaive = 0;
  let sqErrEma = 0;
  let covered90 = 0;
  let count = 0;
  let ema = bars[0].close;

  for (let t = 1; t < bars.length - 1; t++) {
    ema = (2 / 6) * bars[t].close + (4 / 6) * ema;
    if (t < warmup) continue;

    // Strictly causal prefix [0 .. t]
    const prefix = bars.slice(Math.max(0, t - 48), t + 1);
    const atr = Math.max(0.05, computeAtr(prefix, 14));
    const micro = estimateDynamicMicroprice({ bars: prefix });
    const inv = estimateLatentInventoryPressure({ bars: prefix });

    // Conservative shrinkage so GLRC never over-extrapolates noisy OHLCV proxies
    const glrcDelta = clamp(
      0.20 * micro.micropriceSkewUsd + 0.15 * inv.inventorySkewPressureUsd,
      -0.35 * atr,
      0.35 * atr
    );
    const predGlrc = bars[t].close + glrcDelta;
    const predNaive = bars[t].close;
    const predEma = ema;

    const realizedNext = bars[t + 1].close;
    const errGlrc = realizedNext - predGlrc;
    const errNaive = realizedNext - predNaive;
    const errEma = realizedNext - predEma;

    sqErrGlrc += errGlrc * errGlrc;
    sqErrNaive += errNaive * errNaive;
    sqErrEma += errEma * errEma;

    // Empirical 90% band width calibrated to 1.645 * trailing ATR-based sigma
    const sigmaStep = Math.max(0.05, atr * 0.68);
    if (Math.abs(errGlrc) <= 1.6448536 * sigmaStep) {
      covered90++;
    }
    count++;
  }

  if (count < 5) {
    return {
      status: 'INSUFFICIENT_SAMPLE',
      sampleBars: count,
      glrcResidualRmseUsd: null,
      naiveRandomWalkRmseUsd: null,
      emaBaselineRmseUsd: null,
      rmseImprovementVsNaivePct: null,
      empiricalCoverage90Pct: null,
      calibratedNoteEn: 'Insufficient OOS evaluation steps (<5).',
      calibratedNoteFa: 'تعداد گام‌های ارزیابی خارج از نمونه کافی نیست (<۵).',
    };
  }

  const rmseGlrc = Math.sqrt(sqErrGlrc / count);
  const rmseNaive = Math.sqrt(sqErrNaive / count);
  const rmseEma = Math.sqrt(sqErrEma / count);
  const improvPct = rmseNaive > 1e-9 ? ((rmseNaive - rmseGlrc) / rmseNaive) * 100 : 0;
  const cov90Pct = (covered90 / count) * 100;

  return {
    status: 'EVALUATED',
    sampleBars: count,
    glrcResidualRmseUsd: round(rmseGlrc, 4),
    naiveRandomWalkRmseUsd: round(rmseNaive, 4),
    emaBaselineRmseUsd: round(rmseEma, 4),
    rmseImprovementVsNaivePct: round(improvPct, 2),
    empiricalCoverage90Pct: round(cov90Pct, 1),
    calibratedNoteEn: `Causal walk-forward (n=${count}): GLRC RMSE=$${round(rmseGlrc, 3)} vs Naive RW=$${round(rmseNaive, 3)} (${improvPct >= 0 ? '+' : ''}${round(improvPct, 2)}%), empirical 90% coverage=${round(cov90Pct, 1)}%. Calibrated strictly on available free/delayed data.`,
    calibratedNoteFa: `اعتبارسنجی پیش‌رونده علّی (n=${count}): خطای GLRC برابر $${round(rmseGlrc, 3)} در برابر تصادفی ساده $${round(rmseNaive, 3)} (${improvPct >= 0 ? '+' : ''}${round(improvPct, 2)}%)، پوشش تجربی ۹۰٪ برابر ${round(cov90Pct, 1)}٪.`,
  };
}

/**
 * Evaluates all 10 GLRC mechanisms on a given asset feed bundle.
 */
export function evaluateGlrcSnapshot(params: {
  asset: GlrcAssetKey;
  symbol: string;
  interval: string;
  bars: GlrcCandleBar[];
  l2ProxyBooks?: OrderBookSnapshotInput[];
  spotBbo?: { bid: number | null; ask: number | null } | null;
  cmeL2Disclaimer?: string;
  staleDataDetected?: boolean;
  missingMessagesCount?: number;
  lastBarAgeSeconds?: number | null;
  haltReason?: string | null;
  forceHalted?: boolean;
  timestampIso?: string;
}): GlrcFullSnapshot {
  const flags = getFeatureFlags();
  const ts = params.timestampIso || new Date().toISOString();
  const bars = Array.isArray(params.bars) ? params.bars : [];
  const l2 = Array.isArray(params.l2ProxyBooks) ? params.l2ProxyBooks : [];
  const isHalted = Boolean(params.forceHalted) || bars.length === 0;

  const ofi = computeOrderFlowImbalance({
    bars: isHalted ? [] : bars,
    l2Snapshots: isHalted ? [] : l2,
    timestampIso: ts,
  });
  const liquidityDensity = computeLiquidityDensityProfile({
    bars: isHalted ? [] : bars,
    l2Snapshots: isHalted ? [] : l2,
    timestampIso: ts,
  });
  const largeOrders = detectLargeOrders({
    bars: isHalted ? [] : bars,
    l2Snapshots: isHalted ? [] : l2,
    timestampIso: ts,
  });
  const absorption = detectAbsorption({
    bars: isHalted ? [] : bars,
    l2Snapshots: isHalted ? [] : l2,
    timestampIso: ts,
  });
  const icebergLowerBound = estimateIcebergLowerBound({
    bars: isHalted ? [] : bars,
    l2Snapshots: isHalted ? [] : l2,
    timestampIso: ts,
  });
  const liquidityWithdrawal = detectLiquidityWithdrawal({
    bars: isHalted ? [] : bars,
    l2Snapshots: isHalted ? [] : l2,
    timestampIso: ts,
  });
  const latentInventory = estimateLatentInventoryPressure({
    bars: isHalted ? [] : bars,
    ofiOutput: ofi,
    timestampIso: ts,
  });
  const inverseImpact = estimateInverseImpactKylesLambda({
    bars: isHalted ? [] : bars,
    timestampIso: ts,
  });
  const dynamicMicroprice = estimateDynamicMicroprice({
    bars: isHalted ? [] : bars,
    l2Snapshots: isHalted ? [] : l2,
    spotBbo: isHalted ? null : params.spotBbo,
    timestampIso: ts,
  });
  const liquidityRegime = detectLiquidityRegime({
    ofi,
    density: liquidityDensity,
    absorption,
    withdrawal: liquidityWithdrawal,
    inverseImpact,
    isHalted,
    timestampIso: ts,
  });

  const walkForwardBenchmark = isHalted
    ? runCausalGlrcWalkForwardBenchmark([])
    : runCausalGlrcWalkForwardBenchmark(bars);

  // Propagate empirical 90% coverage from walk-forward into mechanism uncertainty calibration
  if (walkForwardBenchmark.empiricalCoverage90Pct !== null) {
    const covFrac = round(walkForwardBenchmark.empiricalCoverage90Pct / 100, 4);
    ofi.uncertainty.empiricalCoverage90 = covFrac;
    latentInventory.uncertainty.empiricalCoverage90 = covFrac;
    dynamicMicroprice.uncertainty.empiricalCoverage90 = covFrac;
    liquidityRegime.uncertainty.empiricalCoverage90 = covFrac;
    if (walkForwardBenchmark.rmseImprovementVsNaivePct !== null) {
      dynamicMicroprice.validationHook.residualVsBaselineDelta = walkForwardBenchmark.rmseImprovementVsNaivePct;
      latentInventory.validationHook.residualVsBaselineDelta = walkForwardBenchmark.rmseImprovementVsNaivePct;
    }
  }

  let dataMode: GlrcDataMode = 'HALTED_DEGRADED';
  if (!isHalted) {
    if (l2.length > 0 && l2[0].delayClass === 'HISTORICAL_ONLY') {
      dataMode = 'HISTORICAL_L2_RECORDER_REPLAY';
    } else if (l2.length > 0) {
      dataMode = 'FREE_CRYPTO_L2_PROXY_PLUS_DELAYED_FUTURES';
    } else {
      dataMode = 'FREE_DELAYED_OHLCV_PROXY_ONLY';
    }
  }

  const status: GlrcFullSnapshot['status'] = isHalted
    ? 'HALTED_DEGRADED'
    : l2.length > 0
    ? 'OPERATIONAL'
    : 'DEGRADED_OHLCV_PROXY';

  // Read-only additive coupling telemetry for scientificCore (never mutates raw observations)
  const couplingEnabled = flags.ENABLE_GLRC_CORE && !isHalted;
  const latentToxicityAdjustment = couplingEnabled
    ? round(clamp(0.18 * ofi.ofiNormalized - 0.12 * liquidityWithdrawal.withdrawalRate, -0.35, 0.35), 4)
    : 0;
  const latentResilienceAdjustment = couplingEnabled
    ? round(clamp(0.15 * absorption.absorptionIndex - 0.22 * liquidityWithdrawal.withdrawalRate, -0.35, 0.25), 4)
    : 0;
  const micropriceAnchorBiasUsd = couplingEnabled ? round(dynamicMicroprice.micropriceSkewUsd, 4) : 0;

  return {
    schemaVersion: 'glrc-v1.0.0',
    asset: params.asset,
    symbol: params.symbol,
    interval: params.interval,
    evaluatedAtIso: ts,
    status,
    dataMode,
    cmeL2Disclaimer:
      params.cmeL2Disclaimer ||
      'Real-time CME GC=F / NQ=F L2/L3 order book is NOT available via free APIs. GLRC uses approved free crypto proxy depth (PAXG) and/or delayed exchange OHLCV bars.',
    dataQuality: {
      barsCount: bars.length,
      l2SnapshotsCount: l2.length,
      staleDataDetected: Boolean(params.staleDataDetected) || isHalted,
      missingMessagesCount: params.missingMessagesCount ?? (isHalted ? 1 : 0),
      lastBarAgeSeconds: params.lastBarAgeSeconds ?? null,
      haltReason: isHalted
        ? params.haltReason || 'No verified free market data available; GLRC halted cleanly with zero synthetic fallback.'
        : null,
    },
    mechanisms: {
      ofi,
      liquidityDensity,
      largeOrders,
      absorption,
      icebergLowerBound,
      liquidityWithdrawal,
      latentInventory,
      inverseImpact,
      dynamicMicroprice,
      liquidityRegime,
    },
    walkForwardBenchmark,
    scientificCoreCoupling: {
      enabled: couplingEnabled,
      latentToxicityAdjustment,
      latentResilienceAdjustment,
      micropriceAnchorBiasUsd,
      provenanceTag: 'ESTIMATED',
      isObserved: false,
    },
  };
}

/**
 * Generates pre-computed, strictly causal historical playback frames for the Workstation scrubber.
 * Frontend consumes these frames directly without recalculating financial variables in browser JS.
 */
function buildCausalHistoricalPlaybackFrames(bars: GlrcCandleBar[], maxFrames: number = 36): HistoricalPlaybackFrame[] {
  if (!Array.isArray(bars) || bars.length < 6) return [];
  const total = bars.length;
  const startIdx = Math.max(5, total - maxFrames);
  const frames: HistoricalPlaybackFrame[] = [];

  for (let i = startIdx; i < total; i++) {
    const prefix = bars.slice(Math.max(0, i - 36), i + 1);
    const bar = bars[i];
    const atr = Math.max(0.05, computeAtr(prefix, 14));
    const ofi = computeOrderFlowImbalance({ bars: prefix });
    const abs = detectAbsorption({ bars: prefix });
    const inv = estimateLatentInventoryPressure({ bars: prefix, ofiOutput: ofi });
    const micro = estimateDynamicMicroprice({ bars: prefix });
    const dens = computeLiquidityDensityProfile({ bars: prefix, binCount: 8 });
    const withd = detectLiquidityWithdrawal({ bars: prefix });
    const imp = estimateInverseImpactKylesLambda({ bars: prefix });
    const reg = detectLiquidityRegime({
      ofi,
      density: dens,
      absorption: abs,
      withdrawal: withd,
      inverseImpact: imp,
    });

    const sigma95 = 1.96 * atr * 0.68;
    frames.push({
      barIndex: i,
      timeSec: bar.time,
      timestampIso: new Date(bar.time * 1000).toISOString(),
      observedCloseUsd: round(bar.close, 2),
      observedVolume: round(bar.volume, 2),
      estimatedMicropriceUsd: round(micro.dynamicMicroprice, 2),
      estimatedOfiNormalized: ofi.ofiNormalized,
      estimatedAbsorptionIndex: abs.absorptionIndex,
      estimatedLatentInventory: inv.latentInventoryState,
      estimatedRegimeId: reg.regimeId,
      calibratedLower95Usd: round(bar.close - sigma95, 2),
      calibratedUpper95Usd: round(bar.close + sigma95, 2),
      provenanceTag: 'ESTIMATED',
    });
  }

  return frames;
}

/**
 * Stage 5 — Builds the complete authoritative 6-Layer Common Data Contract VisualisationPayload.
 */
export function buildWorkstationVisualisationPayload(params: {
  feed: FreeLiquidityFeedBundle;
  scientificSummary?: {
    latentPriceUsd?: number | null;
    localDriftUsdPerTau?: number | null;
    localVolPct?: number | null;
    pressureToxicity?: number | null;
    liquidityResilience?: number | null;
  } | null;
  optionsAvailable?: boolean;
  newsAvailable?: boolean;
}): VisualisationPayload {
  const flags = getFeatureFlags();
  const { feed, scientificSummary } = params;
  const nowIso = new Date().toISOString();

  const glrcSnapshot = evaluateGlrcSnapshot({
    asset: feed.asset,
    symbol: feed.symbol,
    interval: feed.interval,
    bars: feed.bars,
    l2ProxyBooks: feed.l2ProxyBooks,
    spotBbo: feed.spotBbo,
    cmeL2Disclaimer: feed.cmeL2Disclaimer,
    staleDataDetected: feed.staleDataDetected,
    missingMessagesCount: feed.missingMessagesCount,
    lastBarAgeSeconds: feed.lastBarAgeSeconds,
    haltReason: feed.haltReason,
    forceHalted: feed.status === 'HALTED_DEGRADED',
    timestampIso: nowIso,
  });

  const lastBar = feed.bars[feed.bars.length - 1] || null;
  const lastPrice = lastBar ? lastBar.close : 0;
  const atrUsd = computeAtr(feed.bars, 14);
  const primaryObs: RawObservation | null = feed.rawObservations[0] || null;
  const primaryDelay = primaryObs?.delayClass || (feed.status === 'HALTED_DEGRADED' ? 'UNAVAILABLE' : 'DELAYED_15M');
  const primarySource = primaryObs?.providerName || 'Approved Free Market Waterfall';

  const latestBidVal =
    feed.spotBbo?.bid ?? (feed.l2ProxyBooks.length > 0 ? feed.l2ProxyBooks[feed.l2ProxyBooks.length - 1].bids[0]?.price ?? null : null);
  const latestAskVal =
    feed.spotBbo?.ask ?? (feed.l2ProxyBooks.length > 0 ? feed.l2ProxyBooks[feed.l2ProxyBooks.length - 1].asks[0]?.price ?? null : null);
  const spreadBpsVal =
    latestBidVal && latestAskVal && latestAskVal > latestBidVal
      ? round(((latestAskVal - latestBidVal) / (0.5 * (latestBidVal + latestAskVal))) * 10000, 3)
      : null;

  const normalisedMarketData: NormalisedMarketData = {
    layer: '2_NORMALISED_MARKET_DATA',
    asset: feed.asset,
    symbol: feed.symbol,
    interval: feed.interval,
    latestPrice: {
      value: round(lastPrice, 2),
      unit: 'USD',
      provenanceTag: primaryObs?.provenanceTag === 'PROXY' ? 'PROXY' : 'OBSERVED',
      isObserved: feed.status !== 'HALTED_DEGRADED' && primaryObs?.provenanceTag !== 'PROXY',
      source: primarySource,
      timestampIso: lastBar ? new Date(lastBar.time * 1000).toISOString() : nowIso,
      delayClass: primaryDelay,
    },
    latestBid: {
      value: latestBidVal !== null ? round(latestBidVal, 2) : null,
      unit: 'USD',
      provenanceTag: feed.spotBbo ? 'OBSERVED' : 'PROXY',
      isObserved: Boolean(feed.spotBbo),
      source: feed.spotBbo?.source || (feed.l2ProxyBooks[0]?.venue ?? 'UNAVAILABLE'),
      timestampIso: feed.spotBbo?.timestampIso || nowIso,
      delayClass: feed.spotBbo?.delayClass || (feed.l2ProxyBooks[0]?.delayClass ?? 'UNAVAILABLE'),
    },
    latestAsk: {
      value: latestAskVal !== null ? round(latestAskVal, 2) : null,
      unit: 'USD',
      provenanceTag: feed.spotBbo ? 'OBSERVED' : 'PROXY',
      isObserved: Boolean(feed.spotBbo),
      source: feed.spotBbo?.source || (feed.l2ProxyBooks[0]?.venue ?? 'UNAVAILABLE'),
      timestampIso: feed.spotBbo?.timestampIso || nowIso,
      delayClass: feed.spotBbo?.delayClass || (feed.l2ProxyBooks[0]?.delayClass ?? 'UNAVAILABLE'),
    },
    latestSpreadBps: {
      value: spreadBpsVal,
      unit: 'bps',
      provenanceTag: feed.spotBbo ? 'OBSERVED' : 'PROXY',
      isObserved: Boolean(feed.spotBbo),
      source: feed.spotBbo?.source || (feed.l2ProxyBooks[0]?.venue ?? 'UNAVAILABLE'),
      timestampIso: nowIso,
      delayClass: feed.spotBbo?.delayClass || 'UNAVAILABLE',
    },
    realizedAtrUsd: {
      value: round(atrUsd, 3),
      unit: 'USD',
      provenanceTag: 'ESTIMATED',
      isObserved: false,
      source: 'Causal 14-bar True Range Estimator',
      timestampIso: nowIso,
      delayClass: primaryDelay,
      method: 'Wilder/SMA 14-bar True Range on observed bars',
    },
    bars: feed.bars.slice(-120),
    l2ProxyBooks: feed.l2ProxyBooks.slice(-3),
    dataIntegrityStatus:
      feed.status === 'HALTED_DEGRADED'
        ? 'HALTED_DEGRADED'
        : primaryDelay === 'DELAYED_15M'
        ? 'DELAYED_FREE_FEED'
        : 'VERIFIED_FREE_FEED',
  };

  const m = glrcSnapshot.mechanisms;
  const derivedVariables: DerivedMathematicalVariable = {
    layer: '3_DERIVED_MATHEMATICAL_VARIABLE',
    ofiNormalized: {
      value: m.ofi.ofiNormalized,
      unit: 'norm[-1,1]',
      provenanceTag: m.ofi.provenanceTag,
      isObserved: false,
      source: 'GLRC M01 OFI',
      timestampIso: nowIso,
      delayClass: primaryDelay,
      method: m.ofi.inputMode,
      uncertainty: m.ofi.uncertainty,
    },
    kylesLambda: {
      value: m.inverseImpact.kylesLambdaUsdPerUnitFlow,
      unit: 'USD/unit',
      provenanceTag: m.inverseImpact.provenanceTag,
      isObserved: false,
      source: "GLRC M08 Kyle's Lambda",
      timestampIso: nowIso,
      delayClass: primaryDelay,
      method: 'Causal Ridge-OLS ΔP = λ·SignedFlow',
      uncertainty: m.inverseImpact.uncertainty,
    },
    dynamicMicroprice: {
      value: m.dynamicMicroprice.dynamicMicroprice,
      unit: 'USD',
      provenanceTag: m.dynamicMicroprice.provenanceTag,
      isObserved: false,
      source: 'GLRC M09 Dynamic Microprice',
      timestampIso: nowIso,
      delayClass: primaryDelay,
      method: m.dynamicMicroprice.inputMode,
      uncertainty: m.dynamicMicroprice.uncertainty,
    },
    absorptionIndex: {
      value: m.absorption.absorptionIndex,
      unit: '[0,1]',
      provenanceTag: m.absorption.provenanceTag,
      isObserved: false,
      source: 'GLRC M04 Absorption',
      timestampIso: nowIso,
      delayClass: primaryDelay,
      uncertainty: m.absorption.uncertainty,
    },
    icebergLowerBoundVolume: {
      value: m.icebergLowerBound.lowerBoundHiddenVolume,
      unit: 'units(lower-bound)',
      provenanceTag: m.icebergLowerBound.provenanceTag,
      isObserved: false,
      source: 'GLRC M05 Iceberg Lower-Bound',
      timestampIso: nowIso,
      delayClass: primaryDelay,
      uncertainty: m.icebergLowerBound.uncertainty,
      disclosure: m.icebergLowerBound.limitationNotice,
    },
    withdrawalRate: {
      value: m.liquidityWithdrawal.withdrawalRate,
      unit: 'ratio[0,1]',
      provenanceTag: m.liquidityWithdrawal.provenanceTag,
      isObserved: false,
      source: 'GLRC M06 Liquidity Withdrawal',
      timestampIso: nowIso,
      delayClass: primaryDelay,
      uncertainty: m.liquidityWithdrawal.uncertainty,
    },
    depthImbalanceRatio: {
      value: m.liquidityDensity.depthImbalanceRatio,
      unit: 'norm[-1,1]',
      provenanceTag: m.liquidityDensity.provenanceTag,
      isObserved: false,
      source: 'GLRC M02 Liquidity Density',
      timestampIso: nowIso,
      delayClass: primaryDelay,
      uncertainty: m.liquidityDensity.uncertainty,
    },
    largeOrderMaxZScore: {
      value: m.largeOrders.maxSizeZScore,
      unit: 'sigma',
      provenanceTag: m.largeOrders.provenanceTag,
      isObserved: false,
      source: 'GLRC M03 Large-Order Detector',
      timestampIso: nowIso,
      delayClass: primaryDelay,
      uncertainty: m.largeOrders.uncertainty,
    },
  };

  const latentState: LatentStateEstimate = {
    layer: '4_LATENT_STATE_ESTIMATE',
    latentInventoryPressure: {
      value: m.latentInventory.latentInventoryState,
      unit: 'sigma(latent)',
      provenanceTag: 'ESTIMATED',
      isObserved: false,
      source: 'GLRC M07 Causal 1D Kalman Filter',
      timestampIso: nowIso,
      delayClass: primaryDelay,
      uncertainty: m.latentInventory.uncertainty,
      disclosure: m.latentInventory.limitationNotice,
    },
    liquidityRegime: {
      value: m.liquidityRegime.regimeId,
      provenanceTag: 'ESTIMATED',
      isObserved: false,
      source: 'GLRC M10 Regime Classifier',
      timestampIso: nowIso,
      delayClass: primaryDelay,
      uncertainty: m.liquidityRegime.uncertainty,
    },
    scientificLatentPriceUsd: {
      value: scientificSummary?.latentPriceUsd ?? null,
      unit: 'USD',
      provenanceTag: 'ESTIMATED',
      isObserved: false,
      source: 'GDF 6D Scientific Latent Core',
      timestampIso: nowIso,
      delayClass: primaryDelay,
    },
    scientificLocalDriftUsdPerTau: {
      value: scientificSummary?.localDriftUsdPerTau ?? null,
      unit: 'USD/tau',
      provenanceTag: 'ESTIMATED',
      isObserved: false,
      source: 'GDF 6D Scientific Latent Core',
      timestampIso: nowIso,
      delayClass: primaryDelay,
    },
    scientificLocalVolPct: {
      value: scientificSummary?.localVolPct ?? null,
      unit: '%/sqrt(tau)',
      provenanceTag: 'ESTIMATED',
      isObserved: false,
      source: 'GDF 6D Scientific Latent Core',
      timestampIso: nowIso,
      delayClass: primaryDelay,
    },
    scientificPressureToxicity: {
      value: scientificSummary?.pressureToxicity ?? null,
      unit: '[-1,1]',
      provenanceTag: 'ESTIMATED',
      isObserved: false,
      source: 'GDF 6D Scientific Latent Core',
      timestampIso: nowIso,
      delayClass: primaryDelay,
    },
    scientificLiquidityResilience: {
      value: scientificSummary?.liquidityResilience ?? null,
      unit: '[0,1]',
      provenanceTag: 'ESTIMATED',
      isObserved: false,
      source: 'GDF 6D Scientific Latent Core',
      timestampIso: nowIso,
      delayClass: primaryDelay,
    },
  };

  const interpretation: AnalyticalInterpretation = {
    layer: '5_ANALYTICAL_INTERPRETATION',
    headlineEn:
      glrcSnapshot.status === 'HALTED_DEGRADED'
        ? `${feed.asset} (${feed.symbol}) — HALTED / DEGRADED (No verified free feed)`
        : `${feed.asset} (${feed.symbol}) — ${m.liquidityRegime.regimeLabelEn} · Microprice $${m.dynamicMicroprice.dynamicMicroprice.toFixed(2)}`,
    headlineFa:
      glrcSnapshot.status === 'HALTED_DEGRADED'
        ? `${feed.asset} (${feed.symbol}) — متوقف / داده ناقص`
        : `${feed.asset} (${feed.symbol}) — ${m.liquidityRegime.regimeLabelFa} · میکروقیمت $${m.dynamicMicroprice.dynamicMicroprice.toFixed(2)}`,
    regimeSummaryEn: `Regime: ${m.liquidityRegime.regimeId} | Fragility=${(m.liquidityRegime.fragilityScore * 100).toFixed(0)}% | Cascade Risk=${(m.liquidityRegime.cascadeRiskScore * 100).toFixed(0)}% | Data Mode=${glrcSnapshot.dataMode}`,
    regimeSummaryFa: `رژیم: ${m.liquidityRegime.regimeLabelFa} | شکنندگی=${(m.liquidityRegime.fragilityScore * 100).toFixed(0)}٪ | ریسک آبشار=${(m.liquidityRegime.cascadeRiskScore * 100).toFixed(0)}٪`,
    calibratedUncertaintySummaryEn: glrcSnapshot.walkForwardBenchmark.calibratedNoteEn,
    calibratedUncertaintySummaryFa: glrcSnapshot.walkForwardBenchmark.calibratedNoteFa,
    explicitLimitationsEn: [
      'No free real-time CME GC=F or NQ=F L2/L3 order book exists; Gold L2 uses Binance/Kraken PAXG crypto proxy (PROXY) and Nasdaq uses delayed Yahoo OHLCV proxy.',
      'Iceberg / hidden liquidity (M05) is strictly a LOWER-BOUND estimate; true reserve ceilings are unobservable.',
      'Market-maker inventory pressure (M07) is a causal latent Kalman state estimate, NEVER a confirmed dealer position.',
      'Confidence and coverage intervals are calibrated strictly to available free/delayed data and causal out-of-sample walk-forward residuals.',
    ],
    explicitLimitationsFa: [
      'هیچ فید رایگان لحظه‌ای دفتر سفارش L2/L3 برای CME GC=F یا NQ=F وجود ندارد؛ عمق طلا از پروکسی رمزارزی PAXG و نزدک از کندل‌های تأخیری Yahoo استفاده می‌کند.',
      'نقدینگی پنهان آیسبرگ (M05) صرفاً یک برآورد کران پایین است و سقف واقعی آن قابل مشاهده نیست.',
      'فشار موجودی بازارساز (M07) یک برآورد وضعیت نهان کالمن است و هرگز موقعیت تأییدشده معامله‌گران نیست.',
      'بازه عدم قطعیت صرفاً بر اساس داده‌های رایگان موجود و پسماندهای اعتبارسنجی پیش‌رونده کالیبره شده است.',
    ],
    walkForwardBenchmark: glrcSnapshot.walkForwardBenchmark,
  };

  const workstationZones: WorkstationZoneDescriptor[] = [
    {
      zoneId: 'MAIN_MARKET_THEATRE',
      titleEn: 'Main Market Theatre',
      titleFa: 'صحنه اصلی بازار',
      defaultOrder: 1,
      primaryProvenanceTag: normalisedMarketData.latestPrice.provenanceTag,
      status: feed.status === 'HALTED_DEGRADED' ? 'UNAVAILABLE' : 'ACTIVE',
    },
    {
      zoneId: 'LIQUIDITY_INTELLIGENCE',
      titleEn: 'GLRC Liquidity Intelligence (10 Mechanisms)',
      titleFa: 'هوش نقدینگی GLRC (۱۰ مکانیزم)',
      defaultOrder: 2,
      primaryProvenanceTag: glrcSnapshot.dataMode === 'FREE_CRYPTO_L2_PROXY_PLUS_DELAYED_FUTURES' ? 'PROXY' : 'ESTIMATED',
      status: glrcSnapshot.status === 'HALTED_DEGRADED' ? 'DEGRADED' : 'ACTIVE',
    },
    {
      zoneId: 'OPTIONS_GAMMA',
      titleEn: 'Options & Gamma Structure',
      titleFa: 'ساختار آپشن و گاما',
      defaultOrder: 3,
      primaryProvenanceTag: 'ESTIMATED',
      status: params.optionsAvailable === false ? 'DEGRADED' : 'ACTIVE',
    },
    {
      zoneId: 'MARKET_DYNAMICS',
      titleEn: 'Market Dynamics & Macro Transmission',
      titleFa: 'پویایی بازار و انتقال کلان',
      defaultOrder: 4,
      primaryProvenanceTag: 'OBSERVED',
      status: 'ACTIVE',
    },
    {
      zoneId: 'SCIENTIFIC_INTELLIGENCE',
      titleEn: 'Scientific Core & Residual Calibration',
      titleFa: 'هسته علمی و کالیبراسیون پسماند',
      defaultOrder: 5,
      primaryProvenanceTag: 'ESTIMATED',
      status: 'ACTIVE',
    },
    {
      zoneId: 'EVENT_NEWS',
      titleEn: 'Macro Events, News & VOFI Observatory',
      titleFa: 'رویدادهای کلان، اخبار و رصدخانه VOFI',
      defaultOrder: 6,
      primaryProvenanceTag: 'OBSERVED',
      status: params.newsAvailable === false ? 'DEGRADED' : 'ACTIVE',
    },
  ];

  // Count provenance tags across all tagged quantities in layers 2-4
  const allTagged: TaggedQuantity<any>[] = [
    normalisedMarketData.latestPrice,
    normalisedMarketData.latestBid,
    normalisedMarketData.latestAsk,
    normalisedMarketData.latestSpreadBps,
    normalisedMarketData.realizedAtrUsd,
    derivedVariables.ofiNormalized,
    derivedVariables.kylesLambda,
    derivedVariables.dynamicMicroprice,
    derivedVariables.absorptionIndex,
    derivedVariables.icebergLowerBoundVolume,
    derivedVariables.withdrawalRate,
    derivedVariables.depthImbalanceRatio,
    derivedVariables.largeOrderMaxZScore,
    latentState.latentInventoryPressure,
    latentState.liquidityRegime,
  ];
  let observedCount = 0;
  let proxyCount = 0;
  let estimatedCount = 0;
  for (const q of allTagged) {
    if (q.provenanceTag === 'OBSERVED') observedCount++;
    else if (q.provenanceTag === 'PROXY') proxyCount++;
    else estimatedCount++;
  }

  return {
    layer: '6_VISUALISATION_PAYLOAD',
    contractVersion: 'gdf-workstation-contract-v1.0.0',
    generatedAtIso: nowIso,
    asset: feed.asset,
    interval: feed.interval,
    featureFlags: {
      ENABLE_GLRC_CORE: flags.ENABLE_GLRC_CORE,
      ENABLE_WORKSTATION_V2_UI: flags.ENABLE_WORKSTATION_V2_UI,
      FREE_ONLY_MODE: true,
    },
    rawObservations: feed.rawObservations,
    normalisedMarketData,
    derivedVariables,
    latentState,
    interpretation,
    glrcSnapshot,
    workstationZones,
    historicalPlaybackFrames:
      feed.status === 'HALTED_DEGRADED' ? [] : buildCausalHistoricalPlaybackFrames(feed.bars, 36),
    provenanceBreakdown: {
      observedCount,
      proxyCount,
      estimatedCount,
      frontendRecalculationForbidden: true,
    },
  };
}
