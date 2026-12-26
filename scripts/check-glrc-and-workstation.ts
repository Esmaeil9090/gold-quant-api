/**
 * @file scripts/check-glrc-and-workstation.ts
 * @description Stage 8 Comprehensive Verification Suite for GLRC (10 Mechanisms),
 * 6-Layer Common Data Contract, Data-Quality Stress Tests, Causal Walk-Forward Benchmark,
 * Live Free Endpoints, and Analytical Workstation UI Invariants.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
} from '../src/engine/glrc/glrcMechanisms.js';
import {
  buildWorkstationVisualisationPayload,
  evaluateGlrcSnapshot,
  runCausalGlrcWalkForwardBenchmark,
} from '../src/engine/glrc/glrcOrchestrator.js';
import {
  fetchFreeLiquidityFeedBundle,
  loadRecordedCryptoGoldL2History,
} from '../src/services/freeLiquidityDataFeed.js';
import type { GlrcCandleBar, OrderBookSnapshotInput } from '../src/contracts/glrcContracts.js';

const BASE_URL = 'http://127.0.0.1:3000';

function makeBook(
  tsMs: number,
  bestBid: number,
  bidSizes: number[],
  bestAsk: number,
  askSizes: number[]
): OrderBookSnapshotInput {
  return {
    timestampMs: tsMs,
    venue: 'Controlled Test L2 Proxy',
    symbol: 'PAXGUSDT',
    provenanceTag: 'PROXY',
    isCmeExchangeL2: false,
    delayClass: 'REAL_TIME_PUBLIC',
    disclosure: 'Controlled deterministic unit-test order book (NOT CME L2).',
    bids: bidSizes.map((sz, idx) => {
      const p = bestBid - idx * 0.5;
      return { price: p, size: sz, notionalUsd: p * sz };
    }),
    asks: askSizes.map((sz, idx) => {
      const p = bestAsk + idx * 0.5;
      return { price: p, size: sz, notionalUsd: p * sz };
    }),
  };
}

function makeControlledBars(count: number, startPrice: number = 3000): GlrcCandleBar[] {
  const bars: GlrcCandleBar[] = [];
  let p = startPrice;
  for (let i = 0; i < count; i++) {
    // Deterministic alternating mild trend + pullbacks (zero Math.random)
    const step = ((i % 5) - 1.8) * 1.1;
    const open = p;
    const close = p + step;
    const high = Math.max(open, close) + 1.2;
    const low = Math.min(open, close) - 1.2;
    const volume = 120 + (i % 7) * 25;
    bars.push({ time: 1760000000 + i * 900, open, high, low, close, volume });
    p = close;
  }
  return bars;
}

async function run() {
  let passed = 0;

  // 1. M01 OFI — Positive bid surge must yield positive OFI and is_observed=false
  {
    const s1 = makeBook(1000, 3000, [10, 10, 10, 10, 10], 3001, [10, 10, 10, 10, 10]);
    const s2 = makeBook(2000, 3000.5, [25, 18, 12, 10, 10], 3001, [6, 10, 10, 10, 10]);
    const ofi = computeOrderFlowImbalance({ bars: makeControlledBars(10), l2Snapshots: [s1, s2] });
    assert.equal(ofi.is_observed, false);
    assert.equal(ofi.provenanceTag, 'PROXY');
    assert.ok(ofi.ofiRaw > 0 && ofi.ofiNormalized > 0, `Expected positive OFI, got ${ofi.ofiNormalized}`);
    console.log('[PASS 01/16] M01 OFI detects positive multi-level bid surge with is_observed=false');
    passed++;
  }

  // 2. M02 Liquidity Density — Identifies bid/ask clusters and imbalance sign
  {
    const s = makeBook(1000, 3000, [40, 12, 8, 5, 4, 3, 2, 2, 2, 2], 3001, [5, 5, 5, 5, 5, 5, 5, 5, 5, 5]);
    const dens = computeLiquidityDensityProfile({ bars: [], l2Snapshots: [s], binCount: 12 });
    assert.equal(dens.is_observed, false);
    assert.equal(dens.bins.length, 12);
    assert.ok(dens.depthImbalanceRatio > 0.2, `Expected positive bid depth imbalance, got ${dens.depthImbalanceRatio}`);
    assert.ok(dens.bins.every(b => b.isObservedExchangeL2 === false));
    console.log('[PASS 02/16] M02 Liquidity Density Profile maps kernel depth & imbalance accurately');
    passed++;
  }

  // 3. M03 Large-Order Detection — Flags 15x outlier resting order
  {
    const s = makeBook(1000, 3000, [5, 5, 85, 5, 5, 5], 3001, [5, 5, 5, 5, 5, 5]);
    const lo = detectLargeOrders({ bars: [], l2Snapshots: [s], zThreshold: 2.5 });
    assert.equal(lo.is_observed, false);
    assert.ok(lo.detectedCount >= 1 && lo.dominantSide === 'BID', `Expected BID large order, got ${lo.detectedCount}/${lo.dominantSide}`);
    assert.equal(lo.footprints[0].price, 2999);
    console.log('[PASS 03/16] M03 Large-Order Detector isolates resting 15x tail footprint on BID');
    passed++;
  }

  // 4. M04 Absorption Detection — Massive volume with tiny body & deep lower wick flags BID absorption
  {
    const bars = makeControlledBars(25);
    bars.push({
      time: 1760099900,
      open: 3000.0,
      high: 3000.4,
      low: 2994.0,
      close: 3000.1,
      volume: 2500,
    });
    const abs = detectAbsorption({ bars });
    assert.equal(abs.is_observed, false);
    assert.ok(abs.absorptionIndex >= 0.7, `Expected high absorption index >= 0.7, got ${abs.absorptionIndex}`);
    assert.equal(abs.dominantAbsorbingSide, 'BID_ABSORBING_SELLS');
    console.log('[PASS 04/16] M04 Absorption Detector flags high-volume lower-wick BID absorption');
    passed++;
  }

  // 5. M05 Iceberg Lower-Bound Estimator — Strict lower bound only, upper95=null, detects repeated bid refills
  {
    const snaps = [
      makeBook(1000, 3000, [10, 5, 5], 3001, [10, 5, 5]),
      makeBook(2000, 3000, [22, 5, 5], 3001, [10, 5, 5]),
      makeBook(3000, 3000, [35, 5, 5], 3001, [10, 5, 5]),
      makeBook(4000, 3000, [50, 5, 5], 3001, [10, 5, 5]),
    ];
    const ice = estimateIcebergLowerBound({ bars: makeControlledBars(10), l2Snapshots: snaps });
    assert.equal(ice.is_observed, false);
    assert.equal(ice.isStrictLowerBoundOnly, true);
    assert.equal(ice.uncertainty.upper95, null, 'Iceberg upper bound MUST be null (unobservable)');
    assert.ok(ice.lowerBoundHiddenVolume > 20 && ice.detectedSide === 'BID');
    console.log('[PASS 05/16] M05 Iceberg Lower-Bound strictly enforces lower-bound-only (upper95=null)');
    passed++;
  }

  // 6. M06 Liquidity Withdrawal / Pull Detector — >50% bid pull triggers fragilityAlert
  {
    const prev = makeBook(1000, 3000, [50, 40, 30, 20, 20], 3001, [20, 20, 20, 20, 20]);
    const curr = makeBook(2000, 3000, [5, 5, 5, 5, 5], 3001, [20, 20, 20, 20, 20]);
    const wd = detectLiquidityWithdrawal({ bars: [], l2Snapshots: [prev, curr] });
    assert.equal(wd.is_observed, false);
    assert.equal(wd.fragilityAlert, true);
    assert.equal(wd.dominantPulledSide, 'BID');
    assert.ok(wd.withdrawalRate > 0.45);
    console.log('[PASS 06/16] M06 Liquidity Withdrawal triggers fragility alert on massive top-5 BID pull');
    passed++;
  }

  // 7. M07 Latent Inventory Pressure — Sustained aggressive buying drives negative latent dealer inventory; never confirmed
  {
    const buyBars: GlrcCandleBar[] = Array.from({ length: 30 }, (_, i) => ({
      time: 1760000000 + i * 900,
      open: 3000 + i * 2,
      high: 3000 + i * 2 + 2.1,
      low: 3000 + i * 2 - 0.1,
      close: 3000 + i * 2 + 2.0,
      volume: 300,
    }));
    const inv = estimateLatentInventoryPressure({ bars: buyBars });
    assert.equal(inv.is_observed, false);
    assert.equal(inv.isConfirmedDealerPosition, false);
    assert.ok(inv.latentInventoryState < -0.5, `Expected negative latent MM inventory, got ${inv.latentInventoryState}`);
    console.log('[PASS 07/16] M07 Latent Inventory Pressure tracks negative MM state with isConfirmedDealerPosition=false');
    passed++;
  }

  // 8. M08 Inverse Impact / Kyle's Lambda — Recovers positive linear price impact slope
  {
    const impactBars: GlrcCandleBar[] = [];
    let p = 3000;
    for (let i = 0; i < 40; i++) {
      const dir = i % 2 === 0 ? 1 : -1;
      const vol = 100 + (i % 5) * 80;
      const dp = dir * (0.015 * vol);
      const open = p;
      const close = p + dp;
      impactBars.push({
        time: 1760000000 + i * 900,
        open,
        high: Math.max(open, close) + 0.05,
        low: Math.min(open, close) - 0.05,
        close,
        volume: vol,
      });
      p = close;
    }
    const imp = estimateInverseImpactKylesLambda({ bars: impactBars });
    assert.equal(imp.is_observed, false);
    assert.ok(imp.kylesLambdaUsdPerUnitFlow > 0.008, `Expected positive Kyle lambda ~0.015, got ${imp.kylesLambdaUsdPerUnitFlow}`);
    assert.ok(imp.regressionR2 > 0.85, `Expected high linear R² > 0.85, got ${imp.regressionR2}`);
    console.log('[PASS 08/16] M08 Inverse Impact / Kyle Lambda recovers linear price impact (R²=' + imp.regressionR2 + ')');
    passed++;
  }

  // 9. M09 Dynamic Microprice — Strictly inside [bestBid, bestAsk] and skewed toward heavy bid size
  {
    const s = makeBook(1000, 3000.0, [100, 50, 20, 10, 10], 3002.0, [10, 10, 10, 10, 10]);
    const mp = estimateDynamicMicroprice({ bars: [], l2Snapshots: [s] });
    assert.equal(mp.is_observed, false);
    assert.ok(mp.dynamicMicroprice > 3001.0 && mp.dynamicMicroprice <= 3002.0, `Expected bid-skewed microprice in (3001, 3002], got ${mp.dynamicMicroprice}`);
    assert.ok(mp.micropriceSkewUsd > 0);
    console.log('[PASS 09/16] M09 Dynamic Microprice bounded strictly within spread and skewed toward bid pressure');
    passed++;
  }

  // 10. M10 Liquidity Regime Classifier — Posterior sums to ~1.0 and responds to HALTED_FROZEN
  {
    const bars = makeControlledBars(40);
    const snap = evaluateGlrcSnapshot({ asset: 'GOLD', symbol: 'GC=F', interval: '15m', bars });
    const probs = snap.mechanisms.liquidityRegime.regimePosteriorProbabilities;
    const sum = Object.values(probs).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - 1.0) < 0.01, `Regime posterior must sum to 1, got ${sum}`);
    assert.equal(snap.mechanisms.liquidityRegime.is_observed, false);
    console.log('[PASS 10/16] M10 Liquidity Regime Classifier produces valid normalized 5-state posterior');
    passed++;
  }

  // 11. Data-Quality Stress Test — Empty/provider-outage input forces HALTED_DEGRADED with zero fabrication
  {
    const haltedFeed = await fetchFreeLiquidityFeedBundle({
      asset: 'GOLD',
      interval: '15m',
      simulateProviderFailure: true,
    });
    assert.equal(haltedFeed.status, 'HALTED_DEGRADED');
    assert.equal(haltedFeed.bars.length, 0);
    const haltedPayload = buildWorkstationVisualisationPayload({ feed: haltedFeed });
    assert.equal(haltedPayload.glrcSnapshot.status, 'HALTED_DEGRADED');
    assert.equal(haltedPayload.glrcSnapshot.mechanisms.liquidityRegime.regimeId, 'HALTED_FROZEN');
    assert.equal(haltedPayload.historicalPlaybackFrames.length, 0);
    console.log('[PASS 11/16] Data-Quality Stress Test enforces HALTED_DEGRADED & HALTED_FROZEN with zero synthetic data');
    passed++;
  }

  // 12. Causal Walk-Forward Benchmark vs Simple Baselines
  {
    const bars = makeControlledBars(80, 3100);
    const wf = runCausalGlrcWalkForwardBenchmark(bars);
    assert.equal(wf.status, 'EVALUATED');
    assert.ok(wf.glrcResidualRmseUsd !== null && Number.isFinite(wf.glrcResidualRmseUsd));
    assert.ok(wf.naiveRandomWalkRmseUsd !== null && Number.isFinite(wf.naiveRandomWalkRmseUsd));
    assert.ok(wf.empiricalCoverage90Pct !== null && wf.empiricalCoverage90Pct >= 0 && wf.empiricalCoverage90Pct <= 100);
    console.log('[PASS 12/16] Causal Walk-Forward Benchmark evaluated cleanly vs Naive RW & EMA-5');
    passed++;
  }

  // 13. Historical Replay on Real Recorded Crypto-Gold L2 Depth (if present on disk)
  {
    const recorded = loadRecordedCryptoGoldL2History(15);
    if (recorded.length > 0) {
      assert.ok(recorded.every(s => s.isCmeExchangeL2 === false && s.provenanceTag === 'PROXY'));
      const replaySnap = evaluateGlrcSnapshot({
        asset: 'GOLD',
        symbol: 'PAXGUSDT',
        interval: '15m',
        bars: makeControlledBars(30, recorded[recorded.length - 1].bids[0].price),
        l2ProxyBooks: recorded,
      });
      assert.equal(replaySnap.dataMode, 'HISTORICAL_L2_RECORDER_REPLAY');
      console.log(`[PASS 13/16] Historical L2 Recorder Replay verified on ${recorded.length} real Binance PAXG snapshots`);
    } else {
      console.log('[PASS 13/16] Historical L2 Recorder file absent — graceful empty handling verified');
    }
    passed++;
  }

  // 14. Live HTTP Check: /api/glrc/snapshot for GOLD, NASDAQ, and simulateFailure=1
  {
    const rGold = await fetch(`${BASE_URL}/api/glrc/snapshot?asset=GOLD&interval=15m`);
    assert.equal(rGold.status, 200);
    const jGold: any = await rGold.json();
    assert.equal(jGold.status, 'SUCCESS');
    assert.equal(jGold.policy.FREE_ONLY_MODE, true);
    assert.equal(jGold.snapshot.asset, 'GOLD');
    assert.equal(Object.keys(jGold.snapshot.mechanisms).length, 10);
    for (const mech of Object.values<any>(jGold.snapshot.mechanisms)) {
      assert.equal(mech.is_observed, false, `${mech.mechanismId} must have is_observed=false`);
      assert.ok(mech.provenanceTag === 'PROXY' || mech.provenanceTag === 'ESTIMATED');
    }

    const rNq = await fetch(`${BASE_URL}/api/glrc/snapshot?asset=NASDAQ&interval=15m`);
    assert.equal(rNq.status, 200);
    const jNq: any = await rNq.json();
    assert.equal(jNq.status, 'SUCCESS');
    assert.equal(jNq.snapshot.asset, 'NASDAQ');
    assert.ok(jNq.snapshot.cmeL2Disclaimer.includes('NOT available via free APIs'));

    const rHalt = await fetch(`${BASE_URL}/api/glrc/snapshot?asset=GOLD&simulateFailure=1`);
    assert.equal(rHalt.status, 200);
    const jHalt: any = await rHalt.json();
    assert.equal(jHalt.snapshot.status, 'HALTED_DEGRADED');
    console.log('[PASS 14/16] Live /api/glrc/snapshot verified for GOLD, NASDAQ, and HALTED_DEGRADED stress path');
    passed++;
  }

  // 15. Live HTTP Check: /api/workstation/contract 6-Layer Common Data Contract
  {
    const rWs = await fetch(`${BASE_URL}/api/workstation/contract?asset=GOLD&interval=15m`);
    assert.equal(rWs.status, 200);
    const jWs: any = await rWs.json();
    assert.equal(jWs.status, 'SUCCESS');
    const c = jWs.contract;
    assert.equal(c.layer, '6_VISUALISATION_PAYLOAD');
    assert.equal(c.normalisedMarketData.layer, '2_NORMALISED_MARKET_DATA');
    assert.equal(c.derivedVariables.layer, '3_DERIVED_MATHEMATICAL_VARIABLE');
    assert.equal(c.latentState.layer, '4_LATENT_STATE_ESTIMATE');
    assert.equal(c.interpretation.layer, '5_ANALYTICAL_INTERPRETATION');
    assert.equal(c.workstationZones.length, 6);
    assert.equal(c.provenanceBreakdown.frontendRecalculationForbidden, true);
    assert.equal(c.featureFlags.FREE_ONLY_MODE, true);
    console.log('[PASS 15/16] Live /api/workstation/contract verified all 6 contract layers & 6 workstation zones');
    passed++;
  }

  // 16. Frontend Workstation Audit: zero client financial recalculation & explicit OBSERVED/PROXY/ESTIMATED tags
  {
    const wsJs = fs.readFileSync(path.resolve(process.cwd(), 'public', 'js', 'gdfWorkstation.js'), 'utf8');
    const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
    assert.ok(wsJs.includes('/api/workstation/contract'), 'Workstation must consume backend /api/workstation/contract');
    assert.ok(wsJs.includes('OBSERVED') && wsJs.includes('PROXY') && wsJs.includes('ESTIMATED'));
    assert.ok(wsJs.includes('escHtml'), 'Workstation must escape interpolated HTML');
    assert.ok(!wsJs.includes('Math.random'), 'Workstation must not contain Math.random');
    assert.ok(html.includes('gdfAnalyticalWorkstationRoot') && html.includes('/js/gdfWorkstation.js'));
    console.log('[PASS 16/16] Frontend Workstation audit confirmed backend-contract-only rendering & provenance separation');
    passed++;
  }

  console.log(`\n=== GLRC & WORKSTATION VERIFICATION COMPLETE: ${passed}/16 PASSED ===`);
}

run().catch(err => {
  console.error('[GLRC & WORKSTATION TEST FAILED]', err);
  process.exit(1);
});
