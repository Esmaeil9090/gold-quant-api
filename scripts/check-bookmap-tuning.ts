/**
 * @file scripts/check-bookmap-tuning.ts
 * @description End-to-end live verification for GDF Architectural Tuning:
 *  1. Live PAXG L2 -> XAU/USD continuous transparent spot basis conversion
 *  2. /api/gold-forecast spot-referenced mode vs ?rawPaxg=1 raw proxy mode
 *  3. /api/chart/bookmap-feed for XAUUSD, US100, and BTC (L2 heatmap, trade bubbles, OFI, gamma overlay, unified synthesis)
 *  4. Pure unit proof of Two-Regime + Single Integration Rule (agreement raises confidence; conflict lowers confidence + warns)
 *  5. Frontend Bookmap 3-layer order, clean default layers, Executive Cockpit mount, and JS syntax check
 */

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import {
  computePaxgToXauUsdSpotBasis,
  applySpotBasisToCandles,
} from '../src/services/bookmapMicrostructureService.js';
import { buildUnifiedDecisionSynthesis } from '../src/engine/hierarchicalMultiScaleEngine.js';

const BASE_URL = process.env.GDF_TEST_BASE_URL || 'http://127.0.0.1:3000';

let passed = 0;
let failed = 0;

function assert(cond: boolean, label: string, detail?: string): void {
  if (cond) {
    passed++;
    console.log(`  [PASS] ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.error(`  [FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

async function fetchJson(urlPath: string): Promise<{ status: number; data: any }> {
  const res = await fetch(`${BASE_URL}${urlPath}`, {
    headers: { Accept: 'application/json' },
  });
  const data = await res.json();
  return { status: res.status, data };
}

async function main(): Promise<void> {
  console.log('=== GDF ARCHITECTURAL TUNING + BOOKMAP CHART VERIFICATION ===\n');

  // 1. Live PAXG -> XAU/USD Spot Basis Conversion Unit + Live Check
  console.log('1. PAXG -> XAU/USD Continuous Transparent Spot Conversion');
  const basis = await computePaxgToXauUsdSpotBasis(3000);
  assert(
    typeof basis.basisUsd === 'number' && Number.isFinite(basis.basisUsd),
    'computePaxgToXauUsdSpotBasis returns finite basisUsd',
    `mode=${basis.conversionMode}, rawPaxg=$${basis.rawProxyPrice}, spot=$${basis.spotReferencePrice}, basis=${basis.basisUsd >= 0 ? '+' : ''}$${basis.basisUsd.toFixed(2)}`,
  );
  assert(
    basis.proxyDisclosure.toLowerCase().includes('paxg'),
    'PAXG proxy disclosure explicitly states PAXG is a gold proxy',
  );
  const shifted = applySpotBasisToCandles(
    [{ time: 1700000000, open: 3000, high: 3010, low: 2995, close: 3005, volume: 100 }],
    12.5,
  );
  assert(
    shifted[0].close === 3017.5 && shifted[0].open === 3012.5,
    'applySpotBasisToCandles shifts OHLC cleanly without mutating volume',
    `open=${shifted[0].open}, close=${shifted[0].close}`,
  );

  // 2. Two-Regime + Single Integration Rule Deterministic Unit Proof
  console.log('\n2. Two-Regime + Single Integration Rule (Aligned vs Conflicting)');
  const baseParams = (macroBias: number, microOfi: number, microDrift: number) => ({
    asset: 'XAUUSD' as const,
    timeframe: '15m',
    spotReferencePrice: 3020,
    macroStateMt: {
      asset: 'XAUUSD' as const,
      computedAtIso: new Date().toISOString(),
      status: 'OPERATIONAL' as const,
      macroBiasScore: macroBias,
      gammaStabilizationRegime: 'POSITIVE_GAMMA_DAMPING' as const,
      macroRegimeLabel: macroBias >= 0 ? 'Positive Gamma Bullish Tailwind' : 'Bearish Macro Headwind',
      dominantDteBucket: '8_45_DTE' as const,
      totalNetGammaExposureUsd: 120_000_000,
      totalNetDeltaExposureUsd: 45_000_000,
      totalNetCharmExposureUsdPerDay: 5_000_000,
      totalNetVannaExposureUsdPer1VolPt: 4_000_000,
      macroTermStructureSlopeIvPct: 0.4,
      aggregateZeroGammaFlipChartMapped: 3010,
      macroFactors: {
        status: 'LIVE',
        nominalYield10Y: 4.2,
        tipsRealYield10Y: 1.9,
        breakevenInflation10Y: 2.3,
        dxyIndex: 103.5,
        netMacroLift: macroBias,
        cftcReportDateIso: '2026-12-22',
        cftcDealerOptionsNet: 12000,
        cftcOptionsSharePct: 18.5,
      },
      conditioningControls: {
        processNoiseMultiplier: 0.85,
        observationNoiseMultiplier: 1.0,
        shrinkageFactor: 0.25,
        shortTermConfidenceCap: 0.92,
      },
      confidence: 0.85,
      explanationEn: 'Multi-DTE test macro fixture',
    },
    rawMicro: {
      layer: 4 as const,
      layerName: 'RAW_MICROSTRUCTURE_STATE' as const,
      asset: 'XAUUSD' as const,
      timeframe: '15m',
      currentPrice: 3020,
      equilibriumPrice: 3018,
      atr: 10,
      rawMicroDriftScore: microDrift,
      rawOfiImbalance: microOfi,
      rawOfiProvenance: 'PAXG_L2_PROXY_SPOT_CONVERTED' as const,
      rawAbsorptionScore: 0.55,
      rawLiquidityScore: 0.72,
      rawVolatilityRegime: 'NORMAL_FLOW',
      rawMicroConfidence: 0.78,
      garchAnnualizedVolPct: 14.5,
      volumeClockStatus: 'NOMINAL',
      provenanceClassification: 'INTERNAL_GDF_SCIENTIFIC_CORE' as const,
    },
    bookmap: {
      asset: 'XAUUSD' as const,
      fetchedAtIso: new Date().toISOString(),
      l2SourceProvider: 'BINANCE_PUBLIC_VISION',
      l2Symbol: 'PAXGUSDT',
      provenance: 'REAL_CRYPTO_L2_PAXG_PROXY_SPOT_CONVERTED' as const,
      hasRealL2Book: true,
      hasRealTradeTape: true,
      basisConversion: basis,
      liveDomLevels: [],
      heatmapSlices: [],
      detectedWalls: [
        { side: 'BID' as const, price: 3015, rawPrice: 3015, size: 50, notionalUsd: 150000, intensity: 0.9, persistenceSlices: 4, status: 'ACTIVE' as const },
        { side: 'ASK' as const, price: 3026, rawPrice: 3026, size: 40, notionalUsd: 120000, intensity: 0.8, persistenceSlices: 3, status: 'ACTIVE' as const },
      ],
      tradeBubbles: [],
      orderFlowImbalance: {
        ofiScore: microOfi,
        bidAskDepthImbalance: microOfi,
        aggressiveDeltaRatio: microOfi,
        aggressiveBuyNotionalUsd: microOfi >= 0 ? 500000 : 120000,
        aggressiveSellNotionalUsd: microOfi >= 0 ? 120000 : 500000,
        largeBuyCount: microOfi >= 0 ? 5 : 1,
        largeSellCount: microOfi >= 0 ? 1 : 5,
        stateLabel: microOfi >= 0 ? ('STRONG_BUY_PRESSURE' as const) : ('STRONG_SELL_PRESSURE' as const),
        provenanceNote: 'PAXG L2 test',
      },
      proxyDisclosure: 'PAXG proxy test disclosure',
    },
    approvedVisual: {
      layer: 5 as const,
      layerName: 'EXTERNAL_VISUAL_OBSERVATION_LAYER' as const,
      dataOriginTag: 'USER_PROVIDED_EXTERNAL_DATA' as const,
      asset: 'XAUUSD' as const,
      approvedCount: 0,
      pendingExcludedCount: 0,
      weightedConfidence: 0,
      visualOrderFlowBias: 0,
      basisAdjustedZeroGammaLevel: null,
      basisAdjustedCallWallLevel: null,
      basisAdjustedPutWallLevel: null,
      basisLabel: null,
      crossMarketDetected: false,
      provenanceNote: 'None',
    },
    orb: {
      layer: 6 as const,
      layerName: 'ASSET_SPECIFIC_OPENING_RANGE_BREAKOUT' as const,
      asset: 'XAUUSD' as const,
      currentDayOnly: true as const,
      tradingDateIso: '2026-12-26',
      sessionTimezone: 'America/New_York' as const,
      anchorMode: 'COMEX_NY_GOLD_OPEN',
      anchorLabel: '08:20 ET COMEX Gold Open',
      anchorTimeDisplay: '08:20 ET',
      isConventionalSession: false,
      conventionalDisclosure: null,
      windowMinutes: 15 as const,
      status: 'FIXED' as const,
      windowStartUnixSec: 1700000000,
      windowEndUnixSec: 1700000900,
      barsInOpeningRange: 3,
      orbHigh: 3015,
      orbLow: 3005,
      orbMidpoint: 3010,
      orbWidth: 10,
      visualLines: { upper: null, lower: null, midpoint: null },
      mathFeatures: {
        priceRelativeToOrb: 'ABOVE_ORB_HIGH' as const,
        breakoutState: 'BULLISH_BREAKOUT' as const,
        distanceFromMidpointPrice: 10,
        distanceFromMidpointAtr: 1.0,
        orbWidthAtr: 1.0,
        breakoutConfirmationScore: 0.72,
        orbMicroDriftBias: 0.45,
        orbLiquidityInteractionNote: 'Above ORB high',
      },
      provenanceClassification: 'DETERMINISTIC_INTRADAY_SESSION_CALCULATION' as const,
    },
    hierarchical: {
      equationSpec: 'M_t = f(multiDteGreeks, macroFactors); X_t = g(micro + approvedVisual + ORB | M_t)' as const,
      timeframeDominanceMode: 'MICROSTRUCTURE_DOMINANT_HORIZON_ADJUSTED' as const,
      macroWeightInComposite: 0.32,
      microWeightInComposite: 0.68,
      rawCompositeMicroScore: microOfi,
      conditionedCompositeScore: macroBias * 0.32 + microOfi * 0.68,
      adjustedProcessNoiseQMultiplier: 0.85,
      adjustedObservationNoiseRMultiplier: 1.0,
      appliedShrinkageFactor: 0.25,
      adjustedMicroConfidence: macroBias * microOfi >= 0 ? 0.84 : 0.42,
      adjustedVisual0DteWeight: 0.5,
      adjustedOrbBreakoutConviction: 0.72,
      traceabilityLedger: [],
      divergenceDiagnostics: {
        alignmentScore: macroBias * microOfi >= 0 ? 0.85 : -0.78,
        divergenceState: macroBias * microOfi >= 0 ? ('ALIGNED' as const) : ('STRUCTURAL_DIVERGENCE' as const),
        microCompositeDirection: microOfi,
        macroDirectionMt: macroBias,
        visualConflictDetected: false,
        orbMacroConflictDetected: false,
        explanationEn: macroBias * microOfi >= 0 ? 'Aligned micro and macro regimes.' : 'Short-term order flow opposes macro backdrop.',
      },
    },
    projectionRange: {
      coreLow: 3012,
      coreHigh: 3028,
      outerLow: 3004,
      outerHigh: 3036,
      median: 3022,
    },
  });

  const alignedSyn = buildUnifiedDecisionSynthesis(baseParams(0.55, 0.52, 0.48));
  const conflictSyn = buildUnifiedDecisionSynthesis(baseParams(0.55, -0.58, -0.42));

  assert(
    alignedSyn.integrationRule.status === 'ALIGNED_HIGH_CONVICTION',
    'Aligned Macro (+0.55) + Micro (+0.52) yields ALIGNED_HIGH_CONVICTION',
    `confidence=${alignedSyn.integrationRule.confidenceScorePct}%, agreement=${alignedSyn.integrationRule.agreementScorePct}%`,
  );
  assert(
    conflictSyn.integrationRule.status === 'CONFLICT_REDUCED_CONFIDENCE',
    'Conflicting Macro (+0.55) vs Micro (-0.58) yields CONFLICT_REDUCED_CONFIDENCE',
    `confidence=${conflictSyn.integrationRule.confidenceScorePct}%, agreement=${conflictSyn.integrationRule.agreementScorePct}%`,
  );
  assert(
    alignedSyn.integrationRule.confidenceScorePct > conflictSyn.integrationRule.confidenceScorePct + 15,
    'Conflict sharply reduces unified confidence vs aligned state',
    `${alignedSyn.integrationRule.confidenceScorePct}% > ${conflictSyn.integrationRule.confidenceScorePct}%`,
  );
  assert(
    Boolean(conflictSyn.integrationRule.conflictWarningEn && conflictSyn.integrationRule.conflictWarningEn.length > 20),
    'Conflicting regime surfaces explicit plain-language conflictWarningEn',
    conflictSyn.integrationRule.conflictWarningEn || 'none',
  );
  assert(
    alignedSyn.detectors.length === 5,
    'Unified synthesis reports all 5 Agreement/Disagreement detectors',
  );

  // 3. Live /api/gold-forecast Spot Reference vs ?rawPaxg=1
  console.log('\n3. Live /api/gold-forecast Continuous Spot Conversion Check');
  const goldSpot = await fetchJson('/api/gold-forecast?timeframe=15m');
  const goldRaw = await fetchJson('/api/gold-forecast?timeframe=15m&rawPaxg=1');
  assert(goldSpot.status === 200 && goldRaw.status === 200, 'Both spot-referenced and rawPaxg /api/gold-forecast return HTTP 200');
  assert(
    goldSpot.data.priceReferenceMode === 'XAUUSD_SPOT_REFERENCED_VIA_PAXG' &&
      Boolean(goldSpot.data.spotBasisConversion),
    'Default /api/gold-forecast exposes XAUUSD_SPOT_REFERENCED_VIA_PAXG & spotBasisConversion',
    `spot=$${goldSpot.data.currentPrice}, rawPaxg=$${goldSpot.data.rawPaxgPrice}, basis=${goldSpot.data.spotBasisConversion?.basisUsd}`,
  );
  assert(
    goldRaw.data.priceReferenceMode === 'RAW_PRIMARY_FEED' &&
      goldRaw.data.spotBasisConversion === null,
    '?rawPaxg=1 returns unshifted RAW_PRIMARY_FEED with null spotBasisConversion',
    `raw=$${goldRaw.data.currentPrice}, mode=${goldRaw.data.priceReferenceMode}`,
  );
  if (goldSpot.data.spotBasisConversion?.isConverted) {
    const diff = Number((goldSpot.data.currentPrice - goldRaw.data.currentPrice).toFixed(2));
    assert(
      Math.abs(diff - goldSpot.data.spotBasisConversion.basisUsd) < 1.5,
      'Spot-referenced Gold price equals raw PAXG + live basisUsd (zero silent mismatch)',
      `observedDiff=${diff}, reportedBasis=${goldSpot.data.spotBasisConversion.basisUsd}`,
    );
  }

  // 4. Live /api/chart/bookmap-feed across XAUUSD, US100, and BTC
  console.log('\n4. Live /api/chart/bookmap-feed Across All 3 Assets (XAUUSD, US100, BTC)');
  for (const asset of ['XAUUSD', 'US100', 'BTC'] as const) {
    const { status, data } = await fetchJson(`/api/chart/bookmap-feed?asset=${asset}&timeframe=15m`);
    assert(status === 200 && data.status === 'SUCCESS', `${asset} /api/chart/bookmap-feed returns HTTP 200 SUCCESS`);

    const bm = data.bookmapMicrostructure;
    const syn = data.unifiedSynthesis;
    const gam = data.gammaChartOverlay;

    assert(Boolean(bm && syn), `${asset} includes bookmapMicrostructure + unifiedSynthesis`);
    assert(
      syn.projectionRange.coreLow !== null &&
        syn.projectionRange.coreHigh !== null &&
        syn.projectionRange.coreLow < syn.projectionRange.coreHigh,
      `${asset} unifiedSynthesis has valid Horizon Projection Range`,
      `$${syn.projectionRange.coreLow} – $${syn.projectionRange.coreHigh}`,
    );
    assert(
      Array.isArray(syn.reasonsEn) && syn.reasonsEn.length >= 2 && syn.detectors.length === 5,
      `${asset} unifiedSynthesis has plain-language reasons (${syn.reasonsEn?.length}) & 5 detectors`,
      `conf=${syn.integrationRule.confidenceScorePct}%, status=${syn.integrationRule.status}`,
    );

    if (asset === 'XAUUSD') {
      assert(
        bm.provenance === 'REAL_CRYPTO_L2_PAXG_PROXY_SPOT_CONVERTED' && bm.hasRealL2Book === true,
        'XAUUSD uses real PAXG L2 book spot-converted to XAU/USD',
        `provider=${bm.l2SourceProvider}, domLevels=${bm.liveDomLevels.length}, bubbles=${bm.tradeBubbles.length}, slices=${bm.heatmapSlices.length}`,
      );
      assert(
        bm.liveDomLevels.length >= 10,
        'XAUUSD live PAXG L2 depth populated (>= 10 price levels)',
        `levels=${bm.liveDomLevels.length}`,
      );
      assert(
        bm.basisConversion?.proxyDisclosure?.toLowerCase().includes('paxg'),
        'XAUUSD discloses PAXG proxy honestly',
      );
    } else if (asset === 'BTC') {
      assert(
        bm.provenance === 'REAL_CRYPTO_L2_NATIVE' && bm.hasRealL2Book === true,
        'BTC uses real native BTCUSDT L2 book + aggressive trade tape',
        `provider=${bm.l2SourceProvider}, domLevels=${bm.liveDomLevels.length}, bubbles=${bm.tradeBubbles.length}`,
      );
      assert(
        Boolean(gam && gam.available && gam.zeroGammaFlip !== null),
        'BTC gammaChartOverlay populated from live Deribit options chain',
        `zeroGamma=${gam?.zeroGammaFlip}, callWall=${gam?.callWall}, putWall=${gam?.putWall}, maxPain=${gam?.maxPain}`,
      );
    } else if (asset === 'US100') {
      assert(
        bm.provenance === 'OHLCV_PROXY_NO_FREE_EXCHANGE_L2' &&
          bm.hasRealL2Book === false &&
          bm.hasRealTradeTape === false &&
          bm.tradeBubbles.length === 0,
        'US100 honestly reports OHLCV_PROXY_NO_FREE_EXCHANGE_L2 with zero fabricated L2/trade bubbles',
        `shelves=${bm.liveDomLevels.length}, bubbles=${bm.tradeBubbles.length}`,
      );
    }
  }

  // 5. Frontend Layer Ordering, Clean Defaults, Cockpit Mount & JS Syntax
  console.log('\n5. Frontend Bookmap Layer Hierarchy & JS Syntax Verification');
  const indexHtml = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
  const idxGamma = indexHtml.indexOf('renderGammaBackgroundLayer');
  const idxHeatmap = indexHtml.indexOf('renderBookmapHeatmapLayer');
  const idxBubbles = indexHtml.indexOf('renderForegroundTradeBubblesAndOfi');
  assert(
    idxGamma > 0 && idxHeatmap > idxGamma && idxBubbles > idxHeatmap,
    'Canvas layers execute strictly back-to-front: Gamma (back) -> L2 Heatmap (mid) -> Trade Bubbles + OFI (front)',
    `offsets: gamma=${idxGamma}, heatmap=${idxHeatmap}, bubbles=${idxBubbles}`,
  );
  assert(
    indexHtml.includes('id="gdfUnifiedExecutiveCockpit"') &&
      indexHtml.includes('/js/gdfBookmapChartEngine.js'),
    'index.html mounts #gdfUnifiedExecutiveCockpit and loads /js/gdfBookmapChartEngine.js',
  );
  assert(
    indexHtml.includes('particles: false,') &&
      indexHtml.includes('isobars: false,') &&
      indexHtml.includes('experimentalDrift: false,') &&
      indexHtml.includes('parallelCandidate: false,'),
    'Noisy legacy overlays default OFF while Bookmap core layers default ON',
  );
  try {
    execSync('node --check public/js/gdfBookmapChartEngine.js', { stdio: 'pipe' });
    assert(true, 'public/js/gdfBookmapChartEngine.js passes node --check syntax validation');
  } catch (err: any) {
    assert(false, 'public/js/gdfBookmapChartEngine.js passes node --check syntax validation', err?.message);
  }

  console.log(`\n=== SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal error running check-bookmap-tuning:', err);
  process.exit(1);
});
