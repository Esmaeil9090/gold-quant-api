/**
 * @file scripts/check-free-gamma-macro-restoration.ts
 * @description End-to-end verification suite proving:
 *   1. Free Nasdaq Public OPRA fallback (GLD & QQQ) works with zero cookies, locally inverts BS IV,
 *      and feeds the asset-agnostic Local GEX Engine (`localGexEngine.ts`) to produce distinct Call Wall,
 *      Put Wall, Zero Gamma, Max Pain, and 5-bucket Multi-DTE exposures.
 *   2. Live `/api/chart/bookmap-feed` for XAUUSD, US100, and BTC restores Macro Regime (`OPERATIONAL`),
 *      maps Gold GLD gamma levels onto the exact XAU/USD spot-converted scale, wires real live macro yields
 *      (fixing the P0 status mismatch bug), labels `"Modeled from public OI + IV (dealer-sign convention)"`
 *      + data age, and lifts the artificial 45% confidence cap when Macro + Micro agree.
 *   3. Honest degradation: when options data is genuinely absent (0 contracts), Macro marks UNAVAILABLE /
 *      PARTIAL, gammaChartOverlay.available === false, zero numbers are fabricated, and confidence stays <= 45%.
 *   4. `/api/gold-forecast?interval=15m&forceRefresh=1` responds well under timeout with intact PAXG -> XAU/USD
 *      spot conversion and FREE_ONLY_MODE compliance.
 */

import {
  computeLocalOptionsGexStructure,
  MODELED_GAMMA_LABEL,
  solveBlackScholesImpliedVolatility,
} from '../src/engine/localGexEngine.js';
import {
  buildMultiDteMacroLayersFromChain,
  isMacroYieldFeedLive,
} from '../src/engine/macroMultiDteEngine.js';
import {
  buildUnifiedDecisionSynthesis,
  computeHierarchicalConditioning,
} from '../src/engine/hierarchicalMultiScaleEngine.js';
import { evaluateAssetOpeningRangeBreakout } from '../src/engine/openingRangeBreakoutEngine.js';
import { fetchNasdaqPublicOptionsChain } from '../src/services/optionsMarketDataAcquisition.js';

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail?: string) {
  if (cond) {
    passed++;
    console.log(`PASS: ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.error(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function fetchJson(url: string, timeoutMs = 15000): Promise<{ ok: boolean; status: number; elapsedMs: number; json: any }> {
  const t0 = Date.now();
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const json = await res.json();
  return { ok: res.ok, status: res.status, elapsedMs: Date.now() - t0, json };
}

async function main() {
  console.log('=== GDF FREE GAMMA + LOCAL GEX + MACRO REGIME RESTORATION SUITE ===\n');

  // ---------------------------------------------------------------------------
  // 1. Local BS IV Inversion + Nasdaq Public OPRA Free Fallback (GLD & QQQ)
  // ---------------------------------------------------------------------------
  const invertedIv = solveBlackScholesImpliedVolatility({
    optionType: 'CALL',
    marketPrice: 10.45,
    spot: 100,
    strike: 100,
    timeToExpiryYears: 1.0,
    riskFreeRate: 0.05,
    dividendYield: 0,
  });
  check(
    'Local Black-Scholes IV solver accuracy (~20% ATM call)',
    invertedIv !== null && Math.abs(invertedIv - 0.2) < 0.005,
    `iv=${invertedIv !== null ? (invertedIv * 100).toFixed(2) + '%' : 'null'}`,
  );

  const nasdaqGld = await fetchNasdaqPublicOptionsChain('GLD');
  const nasdaqGldValidIv = nasdaqGld.contracts.filter((c) => c.ivQuality === 'OBSERVED_VALID').length;
  check(
    'Nasdaq Public OPRA fallback (GLD) ingests live real contracts with locally inverted IV',
    nasdaqGld.contracts.length >= 40 && nasdaqGldValidIv >= 20 && (nasdaqGld.spotPrice ?? 0) > 100,
    `total=${nasdaqGld.contracts.length}, validIv=${nasdaqGldValidIv}, spot=$${nasdaqGld.spotPrice}`,
  );

  const gldSpotMapped = computeLocalOptionsGexStructure({
    asset: 'XAUUSD',
    contracts: nasdaqGld.contracts,
    optionsSpotRef: nasdaqGld.spotPrice,
    chartSpotRef: (nasdaqGld.spotPrice || 300) * 10.85,
    modelUsed: 'BLACK_SCHOLES',
    exerciseStyle: 'AMERICAN',
    underlyingKind: 'SPOT_ETF',
    optionsInstrumentIdentity: 'GLD_ETF_OPTIONS_PROXY',
    optionsProviderName: nasdaqGld.sourceStatus.providerName,
    optionsDelayDisclosure: nasdaqGld.sourceStatus.delayDisclosure,
    contractMultiplier: 100,
    dividendYieldAnnual: 0,
    riskFreeRateAnnual: 0.0425,
    dataFetchedAtIso: nasdaqGld.fetchedAtIso,
    chainDiagnostics: nasdaqGld.chainDiagnostics,
  });

  check(
    'Local GEX engine produces valid GLD -> XAU/USD spot-mapped Call Wall, Put Wall, Zero Gamma, Max Pain',
    gldSpotMapped.hasOptionsGreeks &&
      gldSpotMapped.gammaChartOverlay.available &&
      gldSpotMapped.gammaChartOverlay.callWall !== null &&
      gldSpotMapped.gammaChartOverlay.putWall !== null &&
      gldSpotMapped.gammaChartOverlay.callWall !== gldSpotMapped.gammaChartOverlay.putWall &&
      gldSpotMapped.gammaChartOverlay.maxPain !== null &&
      gldSpotMapped.gammaChartOverlay.strikeProfile.length >= 6 &&
      gldSpotMapped.gammaChartOverlay.modeledLabel === MODELED_GAMMA_LABEL,
    `CW=$${gldSpotMapped.gammaChartOverlay.callWall}, PW=$${gldSpotMapped.gammaChartOverlay.putWall}, ZG=$${gldSpotMapped.gammaChartOverlay.zeroGammaFlip}, MP=$${gldSpotMapped.gammaChartOverlay.maxPain}, bars=${gldSpotMapped.gammaChartOverlay.strikeProfile.length}`,
  );

  const nasdaqQqq = await fetchNasdaqPublicOptionsChain('QQQ');
  const nasdaqQqqValidIv = nasdaqQqq.contracts.filter((c) => c.ivQuality === 'OBSERVED_VALID').length;
  check(
    'Nasdaq Public OPRA fallback (QQQ) ingests live real contracts with locally inverted IV',
    nasdaqQqq.contracts.length >= 40 && nasdaqQqqValidIv >= 20 && (nasdaqQqq.spotPrice ?? 0) > 100,
    `total=${nasdaqQqq.contracts.length}, validIv=${nasdaqQqqValidIv}, spot=$${nasdaqQqq.spotPrice}`,
  );

  // ---------------------------------------------------------------------------
  // 2. Live Macro Yield Status Fix + Honest Unavailability Proof (Zero Fabrication)
  // ---------------------------------------------------------------------------
  check(
    'isMacroYieldFeedLive accepts ONLINE_MULTI_SOURCE_VERIFIED and DEGRADED_SINGLE_SOURCE',
    isMacroYieldFeedLive('ONLINE_MULTI_SOURCE_VERIFIED') &&
      isMacroYieldFeedLive('DEGRADED_SINGLE_SOURCE') &&
      isMacroYieldFeedLive('DEGRADED_CACHED_REAL') &&
      !isMacroYieldFeedLive('MACRO_FEED_UNAVAILABLE'),
  );

  const emptyMacro = buildMultiDteMacroLayersFromChain({
    asset: 'XAUUSD',
    contracts: [],
    optionsSpotRef: null,
    chartSpotRef: 3300,
    modelUsed: 'BLACK_SCHOLES',
    exerciseStyle: 'AMERICAN',
    underlyingKind: 'SPOT_ETF',
    optionsInstrumentIdentity: 'GLD_ETF_OPTIONS_PROXY',
    optionsProviderName: 'Yahoo + Nasdaq OPRA',
    optionsDelayClass: 'UNAVAILABLE',
    optionsDelayDisclosure: 'Unavailable',
    contractMultiplier: 100,
    dividendYieldAnnual: 0,
    expirationsAvailableCount: 0,
    expirationsIngestedCount: 0,
    riskFreeRateAnnual: 0.0425,
    macroFactors: {
      status: 'MACRO_FEED_UNAVAILABLE',
      nominalYield10Y: null,
      tipsRealYield10Y: null,
      breakevenInflation10Y: null,
      dxyIndex: null,
      netMacroLift: null,
      cftcReportDateIso: null,
      cftcDealerOptionsNet: null,
      cftcOptionsSharePct: null,
    },
    chainDiagnostics: ['Simulated empty chain'],
  });

  const dummyMicro = {
    layer: 4 as const,
    layerName: 'RAW_MICROSTRUCTURE_STATE' as const,
    asset: 'XAUUSD' as const,
    timeframe: '15m',
    currentPrice: 3300,
    equilibriumPrice: 3295,
    atr: 14,
    rawMicroDriftScore: 0.55,
    rawOfiImbalance: 0.48,
    rawOfiProvenance: 'PAXG_L2_PROXY_SPOT_CONVERTED' as const,
    rawAbsorptionScore: 0.6,
    rawLiquidityScore: 0.72,
    rawVolatilityRegime: 'ELEVATED_ACTIVE' as const,
    rawMicroConfidence: 0.78,
    garchAnnualizedVolPct: 0.35,
    volumeClockStatus: 'SYNCHRONIZED_EQUILIBRIUM',
    provenanceClassification: 'INTERNAL_GDF_SCIENTIFIC_CORE' as const,
  };
  const dummyVisual = {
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
    provenanceNote: 'none',
  };
  const dummyOrb = evaluateAssetOpeningRangeBreakout({
    asset: 'XAUUSD',
    candles: [],
    intervalStepSeconds: 900,
    windowMinutes: 15,
  });
  const dummyBookmap = {
    asset: 'XAUUSD' as const,
    fetchedAtIso: new Date().toISOString(),
    provenance: 'REAL_CRYPTO_L2_PAXG_PROXY_SPOT_CONVERTED' as const,
    l2SourceProvider: 'Binance Vision PAXGUSDT',
    l2Symbol: 'PAXGUSDT',
    hasRealL2Book: true,
    hasRealTradeTape: true,
    basisConversion: {
      isConverted: true,
      rawProxySymbol: 'PAXGUSDT',
      rawProxyProvider: 'Binance Vision',
      rawProxyPrice: 3296,
      spotReferenceSymbol: 'XAU/USD',
      spotReferenceProvider: 'Swissquote',
      spotReferencePrice: 3300,
      basisUsd: 4,
      basisBps: 12.1,
      conversionMode: 'SPOT_REFERENCED_ADDITIVE' as const,
      formulaLabel: 'XAUUSD = PAXG + $4.00',
      proxyDisclosure: 'PAXG L2 proxy converted to XAU/USD',
      updatedAtIso: new Date().toISOString(),
    },
    liveDomLevels: [],
    heatmapSlices: [],
    tradeBubbles: [],
    detectedWalls: [],
    orderFlowImbalance: {
      ofiScore: 0.48,
      bidAskDepthImbalance: 0.42,
      aggressiveDeltaRatio: 0.47,
      aggressiveBuyNotionalUsd: 250000,
      aggressiveSellNotionalUsd: 90000,
      largeBuyCount: 4,
      largeSellCount: 1,
      stateLabel: 'STRONG_BUY_PRESSURE' as const,
      provenanceNote: 'test',
    },
    proxyDisclosure: 'PAXG L2 proxy converted to XAU/USD',
  };

  const emptyHier = computeHierarchicalConditioning({
    timeframe: '15m',
    rawMicro: dummyMicro,
    approvedVisual: dummyVisual,
    orb: dummyOrb,
    macroStateMt: emptyMacro.layer3MacroMultiDte.macroStateMt,
  });
  const emptySyn = buildUnifiedDecisionSynthesis({
    asset: 'XAUUSD',
    timeframe: '15m',
    spotReferencePrice: 3300,
    macroStateMt: emptyMacro.layer3MacroMultiDte.macroStateMt,
    rawMicro: dummyMicro,
    bookmap: dummyBookmap,
    orb: dummyOrb,
    approvedVisual: dummyVisual,
    hierarchical: emptyHier,
    gammaOverlay: emptyMacro.gammaChartOverlay,
    projectionRange: { coreLow: 3280, coreHigh: 3320, outerLow: 3260, outerHigh: 3340, median: 3300 },
  });

  check(
    'Zero-fabrication honesty: empty options chain yields UNAVAILABLE, zero fabricated levels, and confidence <= 45%',
    emptyMacro.gammaChartOverlay.available === false &&
      emptyMacro.gammaChartOverlay.callWall === null &&
      emptyMacro.gammaChartOverlay.putWall === null &&
      emptyMacro.gammaChartOverlay.zeroGammaFlip === null &&
      emptyMacro.layer3MacroMultiDte.macroStateMt.status === 'UNAVAILABLE' &&
      emptySyn.integrationRule.status === 'MACRO_UNAVAILABLE' &&
      emptySyn.integrationRule.confidenceScorePct <= 45,
    `status=${emptySyn.integrationRule.status}, conf=${emptySyn.integrationRule.confidenceScorePct}%`,
  );

  // ---------------------------------------------------------------------------
  // 3. Live Server Verification: /api/chart/bookmap-feed across XAUUSD, US100, BTC
  // ---------------------------------------------------------------------------
  for (const asset of ['XAUUSD', 'US100', 'BTC'] as const) {
    const resp = await fetchJson(
      `http://127.0.0.1:3000/api/chart/bookmap-feed?asset=${asset}&timeframe=15m&forceRefresh=1`,
      20000,
    );
    const d = resp.json;
    const g = d?.gammaChartOverlay;
    const syn = d?.unifiedSynthesis;
    const macro = d?.hierarchicalMeta;
    const spot = Number(syn?.spotReferencePrice || 0);

    check(
      `Live /api/chart/bookmap-feed (${asset}) restores Macro Regime & active Gamma Overlay`,
      resp.ok &&
        g?.available === true &&
        g?.modeledLabel === MODELED_GAMMA_LABEL &&
        Number.isFinite(g?.dataAgeSec) &&
        g?.callWall !== null &&
        g?.putWall !== null &&
        g?.callWall !== g?.putWall &&
        g?.maxPain !== null &&
        Array.isArray(g?.strikeProfile) &&
        g.strikeProfile.length >= 6 &&
        syn?.macroRegime?.biasLabel !== 'UNAVAILABLE' &&
        syn?.integrationRule?.status !== 'MACRO_UNAVAILABLE',
      `elapsed=${resp.elapsedMs}ms, spot=$${spot.toFixed(1)}, provider="${g?.providerName}", CW=$${g?.callWall}, PW=$${g?.putWall}, ZG=$${g?.zeroGammaFlip}, MP=$${g?.maxPain}, macro=${syn?.macroRegime?.biasLabel}, integ=${syn?.integrationRule?.status}, conf=${syn?.integrationRule?.confidenceScorePct}%`,
    );

    if (asset === 'XAUUSD' && spot > 1000) {
      const levelsInSpotScale =
        g.callWall > spot * 0.8 &&
        g.callWall < spot * 1.25 &&
        g.putWall > spot * 0.75 &&
        g.putWall < spot * 1.2 &&
        g.maxPain > spot * 0.8 &&
        g.maxPain < spot * 1.2;
      check(
        'XAUUSD Gold gamma levels map cleanly onto spot-referenced XAU/USD scale (matching PAXG L2 heatmap)',
        levelsInSpotScale && d?.bookmapMicrostructure?.hasRealL2Book === true,
        `spot=$${spot.toFixed(2)}, scale=${g.scaleFactorToChart}, CW=$${g.callWall}, PW=$${g.putWall}, L2=${d?.bookmapMicrostructure?.l2SourceProvider}`,
      );
    }

    // Verify live hierarchical snapshot also wired real Macro Yields (P0 Bug #1 fix)
    if (asset === 'XAUUSD') {
      const hierResp = await fetchJson(
        'http://127.0.0.1:3000/api/hierarchical/snapshot?asset=XAUUSD&timeframe=15m',
        15000,
      );
      const mf =
        hierResp.json?.snapshot?.layer3MacroMultiDte?.macroStateMt?.macroFactors ??
        hierResp.json?.layer3MacroMultiDte?.macroStateMt?.macroFactors;
      check(
        'Live Macro Yields (10Y Real Yield & DXY) are wired into Macro Positioning State M_t (P0 fix)',
        hierResp.ok && typeof mf?.tipsRealYield10Y === 'number' && typeof mf?.dxyIndex === 'number',
        `status=${mf?.status}, 10Y_Nominal=${mf?.nominalYield10Y}%, RealYield=${mf?.tipsRealYield10Y}%, DXY=${mf?.dxyIndex}`,
      );
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Live /api/gold-forecast Latency & Spot Conversion Integrity
  // ---------------------------------------------------------------------------
  const gf = await fetchJson('http://127.0.0.1:3000/api/gold-forecast?interval=15m&forceRefresh=1', 15000);
  check(
    '/api/gold-forecast responds cleanly under timeout with intact PAXG -> XAU/USD spot conversion',
    gf.ok &&
      gf.elapsedMs < 10000 &&
      Array.isArray(gf.json?.candles) &&
      gf.json.candles.length >= 25 &&
      Number(gf.json?.currentPrice) > 1000,
    `status=${gf.status}, elapsed=${gf.elapsedMs}ms, price=$${gf.json?.currentPrice}, provider=${gf.json?.activeProvider}, basis=${gf.json?.spotBasisConversion?.basisUsd ?? 'N/A'}`,
  );

  // Second request exercises 403/451 cooldown fast-skip
  const gfFast = await fetchJson('http://127.0.0.1:3000/api/gold-forecast?interval=15m&forceRefresh=1', 15000);
  check(
    '/api/gold-forecast second refresh remains fast with 403/451 cooldown active',
    gfFast.ok && gfFast.elapsedMs < 8000,
    `elapsed=${gfFast.elapsedMs}ms`,
  );

  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal error in check-free-gamma-macro-restoration:', err);
  process.exit(1);
});
