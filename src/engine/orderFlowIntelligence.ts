/**
 * @file src/engine/orderFlowIntelligence.ts
 * @description GDF-owned independent OHLCV Order Flow Intelligence engine.
 * Computes volume-weighted delta proxies, absorption/exhaustion diagnostics,
 * POC/VAH/VAL proxies, and strictly causal Spearman Rank-IC / Newey-West validation.
 */

import type {
  Candle,
  OrderFlowIntelligenceTelemetry,
} from '../contracts/quantContracts.js';

function mean(arr: number[]): number {
  if (arr.length === 0) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function stdDev(arr: number[]): number {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  const v = arr.reduce((s, x) => s + (x - m) ** 2, 0) / (arr.length - 1);
  return Math.sqrt(Math.max(0, v));
}

function averageRanks(values: number[]): number[] {
  const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(values.length);
  let i = 0;
  while (i < indexed.length) {
    let j = i;
    while (j + 1 < indexed.length && indexed[j + 1].v === indexed[i].v) {
      j++;
    }
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) {
      ranks[indexed[k].i] = avgRank;
    }
    i = j + 1;
  }
  return ranks;
}

function spearmanRankIc(x: number[], y: number[]): number {
  if (x.length < 6 || x.length !== y.length) return 0;
  const rx = averageRanks(x);
  const ry = averageRanks(y);
  const mx = mean(rx);
  const my = mean(ry);
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < rx.length; i++) {
    const a = rx[i] - mx;
    const b = ry[i] - my;
    num += a * b;
    dx2 += a * a;
    dy2 += b * b;
  }
  const denom = Math.sqrt(dx2 * dy2);
  return denom > 1e-12 ? num / denom : 0;
}

function neweyWestTStatOnProducts(series: number[], maxLag = 3): number {
  const n = series.length;
  if (n < 8) return 0;
  const m = mean(series);
  const centered = series.map((v) => v - m);
  let gamma0 = 0;
  for (const c of centered) gamma0 += c * c;
  gamma0 /= n;

  let lrv = gamma0;
  const lagLimit = Math.min(maxLag, Math.floor(n / 4));
  for (let lag = 1; lag <= lagLimit; lag++) {
    const w = 1 - lag / (lagLimit + 1);
    let gammaLag = 0;
    for (let t = lag; t < n; t++) {
      gammaLag += centered[t] * centered[t - lag];
    }
    gammaLag /= n;
    lrv += 2 * w * gammaLag;
  }
  const se = Math.sqrt(Math.max(1e-12, lrv / n));
  return m / se;
}

interface InternalFlowBar {
  barTimeUnixSec: number;
  barTimeUtcIso: string;
  open: number;
  high: number;
  low: number;
  close: number;
  totalVolume: number;
  buyVolume: number;
  sellVolume: number;
  delta: number;
  pocPrice: number | null;
  vahPrice: number | null;
  valPrice: number | null;
  stackedBuyImbalances: number;
  stackedSellImbalances: number;
}

export function evaluateOrderFlowIntelligence(params: {
  candles: Candle[];
  instrumentIdentity: string;
  symbol: string;
  timeframe: string;
}): OrderFlowIntelligenceTelemetry {
  const { candles = [], instrumentIdentity, symbol, timeframe } = params;

  const bars: InternalFlowBar[] = candles.slice(-80).map((c) => {
    const span = Math.max(1e-6, c.high - c.low);
    const bodyFrac = (c.close - c.open) / span;
    const vol = Math.max(0, c.volume || 0);
    const buyV = vol * (0.5 + 0.45 * Math.max(-1, Math.min(1, bodyFrac)));
    const sellV = Math.max(0, vol - buyV);
    return {
      barTimeUnixSec: c.time,
      barTimeUtcIso: new Date(c.time * 1000).toISOString(),
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      totalVolume: vol,
      buyVolume: buyV,
      sellVolume: sellV,
      delta: buyV - sellV,
      pocPrice: (c.high + c.low + c.close) / 3,
      vahPrice: c.high - span * 0.15,
      valPrice: c.low + span * 0.15,
      stackedBuyImbalances: 0,
      stackedSellImbalances: 0,
    };
  });

  const n = bars.length;
  const last = bars[n - 1];
  const prev = n >= 2 ? bars[n - 2] : last;

  if (!last) {
    return {
      evaluatedAtIso: new Date().toISOString(),
      instrumentIdentity,
      symbol,
      timeframe,
      sampleBarsCount: 0,
      dataSourceMode: 'OHLCV_HEURISTIC_PROXY',
      dataOriginClassification: 'INFERRED',
      currentBar: {
        barTimeUtcIso: new Date().toISOString(),
        totalVolume: null,
        buyVolume: null,
        sellVolume: null,
        delta: null,
        deltaIntensity: 0,
        deltaAcceleration: 0,
        cumulativeDeltaCvd: 0,
        stackedBuyImbalances: 0,
        stackedSellImbalances: 0,
        priceDeltaDivergenceZ: 0,
        pocPrice: null,
        vahPrice: null,
        valPrice: null,
        pocMigrationUsd: 0,
        vahMigrationUsd: 0,
        valMigrationUsd: 0,
        volumeConcentrationRatio: 0,
        absorptionScore: 0,
        exhaustionScore: 0,
        dominantFlowState: 'BALANCED_AUCTION',
      },
      oosValidation: {
        status: 'INSUFFICIENT_SAMPLE',
        directionalGatePassed: false,
        sampleSizeN: 0,
        minRequiredSampleN: 30,
        incrementalRankIc: 0,
        neweyWestTStat: 0,
        evaluationNoteEn: 'Awaiting verified GDF OHLCV bars before OFI skill testing.',
        evaluationNoteFa: 'در انتظار دریافت کندل‌های واقعی GDF برای ارزیابی جریان سفارشات.',
      },
    };
  }

  const deltaIntensities = bars.map((b) => (b.totalVolume > 0 ? b.delta / b.totalVolume : 0));
  const priceChanges = bars.map((b, idx) =>
    idx === 0 ? b.close - b.open : b.close - bars[idx - 1].close,
  );

  const curIntensity = deltaIntensities[n - 1] ?? 0;
  const prevIntensity = n >= 2 ? deltaIntensities[n - 2] : 0;
  const deltaAcceleration = curIntensity - prevIntensity;
  const cvd = bars.reduce((acc, b) => acc + b.delta, 0);

  const priceStd = Math.max(1e-6, stdDev(priceChanges.slice(-30)));
  const deltaStd = Math.max(1e-6, stdDev(deltaIntensities.slice(-30)));
  const zPrice = (priceChanges[n - 1] - mean(priceChanges.slice(-30))) / priceStd;
  const zDelta = (curIntensity - mean(deltaIntensities.slice(-30))) / deltaStd;
  const priceDeltaDivergenceZ = Number((zDelta - zPrice).toFixed(4));

  const pocMigrationUsd =
    last.pocPrice !== null && prev.pocPrice !== null
      ? Number((last.pocPrice - prev.pocPrice).toFixed(4))
      : 0;
  const vahMigrationUsd =
    last.vahPrice !== null && prev.vahPrice !== null
      ? Number((last.vahPrice - prev.vahPrice).toFixed(4))
      : 0;
  const valMigrationUsd =
    last.valPrice !== null && prev.valPrice !== null
      ? Number((last.valPrice - prev.valPrice).toFixed(4))
      : 0;

  const avgVol = Math.max(1e-6, mean(bars.slice(-20).map((b) => b.totalVolume)));
  const volumeConcentrationRatio = Number((last.totalVolume / avgVol).toFixed(4));

  const relPriceMove = Math.abs(priceChanges[n - 1]) / priceStd;
  const absorptionScore = Number(
    Math.min(1, Math.max(0, (Math.abs(zDelta) * 0.45 * volumeConcentrationRatio) / (1 + relPriceMove))).toFixed(4),
  );

  const exhaustionScore = Number(
    Math.min(
      1,
      Math.max(
        0,
        (Math.sign(curIntensity) !== Math.sign(deltaAcceleration) ? Math.abs(deltaAcceleration) * 1.4 : 0) +
          (Math.abs(priceDeltaDivergenceZ) > 1.2 ? 0.35 : 0),
      ),
    ).toFixed(4),
  );

  let dominantFlowState: OrderFlowIntelligenceTelemetry['currentBar']['dominantFlowState'] =
    'BALANCED_AUCTION';
  if (absorptionScore >= 0.62) {
    dominantFlowState = curIntensity < 0 ? 'BUY_ABSORPTION' : 'SELL_ABSORPTION';
  } else if (exhaustionScore >= 0.65) {
    dominantFlowState = 'EXHAUSTION_REVERSAL_RISK';
  } else if (curIntensity >= 0.18 && priceChanges[n - 1] > 0) {
    dominantFlowState = 'BULLISH_INITIATION';
  } else if (curIntensity <= -0.18 && priceChanges[n - 1] < 0) {
    dominantFlowState = 'BEARISH_INITIATION';
  }

  const signals: number[] = [];
  const nextReturns: number[] = [];
  for (let i = 1; i < bars.length - 1; i++) {
    const b = bars[i];
    const nextB = bars[i + 1];
    if (b.totalVolume <= 0 || b.close <= 0 || nextB.close <= 0) continue;
    const sig = b.delta / b.totalVolume;
    const ret = Math.log(nextB.close / b.close);
    if (Number.isFinite(sig) && Number.isFinite(ret)) {
      signals.push(sig);
      nextReturns.push(ret);
    }
  }

  const sampleSizeN = signals.length;
  const minRequiredSampleN = 30;
  const rankIc = Number(spearmanRankIc(signals, nextReturns).toFixed(4));
  const prodSeries = signals.map((s, idx) => s * nextReturns[idx]);
  const nwTStat = Number(neweyWestTStatOnProducts(prodSeries).toFixed(4));
  const directionalGatePassed =
    sampleSizeN >= minRequiredSampleN && rankIc > 0.04 && nwTStat > 1.96;

  const status: OrderFlowIntelligenceTelemetry['oosValidation']['status'] =
    sampleSizeN < minRequiredSampleN
      ? 'INSUFFICIENT_SAMPLE'
      : directionalGatePassed
        ? 'VALIDATED'
        : 'NO DEMONSTRATED DIRECTIONAL SKILL';

  const evaluationNoteEn =
    sampleSizeN < minRequiredSampleN
      ? `OHLCV proxy telemetry (${sampleSizeN}/${minRequiredSampleN} causal GDF bars collected).`
      : directionalGatePassed
        ? `OOS validated on ${sampleSizeN} GDF OHLCV bars (Rank-IC=${rankIc.toFixed(3)}, t_NW=${nwTStat.toFixed(2)}).`
        : `NO DEMONSTRATED DIRECTIONAL SKILL on ${sampleSizeN} GDF OHLCV bars (Rank-IC=${rankIc.toFixed(3)}, t_NW=${nwTStat.toFixed(2)}).`;

  const evaluationNoteFa =
    sampleSizeN < minRequiredSampleN
      ? `تله‌متری پروکسی OHLCV (${sampleSizeN} از ${minRequiredSampleN} کندل علّی GDF).`
      : directionalGatePassed
        ? `تأییدشده روی ${sampleSizeN} کندل GDF (Rank-IC=${rankIc.toFixed(3)}, t=${nwTStat.toFixed(2)}).`
        : `بدون مهارت جهتی اثبات‌شده روی ${sampleSizeN} کندل GDF (Rank-IC=${rankIc.toFixed(3)}, t=${nwTStat.toFixed(2)}).`;

  return {
    evaluatedAtIso: new Date().toISOString(),
    instrumentIdentity,
    symbol,
    timeframe,
    sampleBarsCount: n,
    dataSourceMode: 'OHLCV_HEURISTIC_PROXY',
    dataOriginClassification: 'INFERRED',
    currentBar: {
      barTimeUtcIso: last.barTimeUtcIso,
      totalVolume: Number(last.totalVolume.toFixed(2)),
      buyVolume: Number(last.buyVolume.toFixed(2)),
      sellVolume: Number(last.sellVolume.toFixed(2)),
      delta: Number(last.delta.toFixed(2)),
      deltaIntensity: Number(curIntensity.toFixed(4)),
      deltaAcceleration: Number(deltaAcceleration.toFixed(4)),
      cumulativeDeltaCvd: Number(cvd.toFixed(2)),
      stackedBuyImbalances: last.stackedBuyImbalances,
      stackedSellImbalances: last.stackedSellImbalances,
      priceDeltaDivergenceZ,
      pocPrice: last.pocPrice,
      vahPrice: last.vahPrice,
      valPrice: last.valPrice,
      pocMigrationUsd,
      vahMigrationUsd,
      valMigrationUsd,
      volumeConcentrationRatio,
      absorptionScore,
      exhaustionScore,
      dominantFlowState,
    },
    oosValidation: {
      status,
      directionalGatePassed,
      sampleSizeN,
      minRequiredSampleN,
      incrementalRankIc: rankIc,
      neweyWestTStat: nwTStat,
      evaluationNoteEn,
      evaluationNoteFa,
    },
  };
}
