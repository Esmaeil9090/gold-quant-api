/**
 * @file scripts/check-options-market-intelligence.ts
 * @description Comprehensive unit, finite-difference mathematical proof,
 * live free-data integration, 2-year causal Model A–D ablation, and HTTP API
 * verification suite for GDF Options Market Mathematical Intelligence.
 */

import assert from 'node:assert/strict';
import { computeExtendedOptionGreeks } from '../src/engine/optionsGammaIntelligenceEngine.js';
import {
  evaluateLiveOptionsMarketIntelligence,
  evaluateOptionsMarketDynamics,
} from '../src/engine/optionsMarketDynamicsEngine.js';
import {
  buildCausalAlignedWeeklyPanel,
  runLiveHistoricalOptionsValidation,
} from '../src/engine/optionsValidationAndSelfResearch.js';
import {
  fetchCftcOptionsOnlyPositioningHistory,
  fetchYahooHistoricalDailyBars,
  OPTIONS_INSTRUMENT_REGISTRY,
} from '../src/services/optionsMarketDataAcquisition.js';
import type { OptionsContractQuote } from '../src/contracts/quantContracts.js';

let passed = 0;
let failed = 0;

function check(label: string, cond: boolean, detail?: string) {
  if (cond) {
    passed++;
    console.log(`  [PASS] ${label}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.error(`  [FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function approxEqual(a: number, b: number, relTol = 0.015, absTol = 1e-4): boolean {
  const diff = Math.abs(a - b);
  return diff <= absTol + relTol * Math.max(Math.abs(a), Math.abs(b));
}

async function runSuite() {
  console.log('\n=== 1. FINITE-DIFFERENCE MATHEMATICAL VERIFICATION OF ALL 10 ANALYTICAL GREEKS ===');

  const testCases: {
    name: string;
    modelUsed: 'BLACK_SCHOLES' | 'BLACK_76';
    exerciseStyle: 'EUROPEAN' | 'AMERICAN';
    underlyingKind: 'SPOT_ETF' | 'SPOT_INDEX' | 'FUTURES';
    optionType: 'CALL' | 'PUT';
    S: number;
    K: number;
    T: number;
    r: number;
    q: number;
    sigma: number;
  }[] = [
    {
      name: 'BS European Index Call (^NDX)',
      modelUsed: 'BLACK_SCHOLES',
      exerciseStyle: 'EUROPEAN',
      underlyingKind: 'SPOT_INDEX',
      optionType: 'CALL',
      S: 20000,
      K: 20500,
      T: 45 / 365,
      r: 0.045,
      q: 0.007,
      sigma: 0.22,
    },
    {
      name: 'BS European Index Put (^NDX)',
      modelUsed: 'BLACK_SCHOLES',
      exerciseStyle: 'EUROPEAN',
      underlyingKind: 'SPOT_INDEX',
      optionType: 'PUT',
      S: 20000,
      K: 19200,
      T: 30 / 365,
      r: 0.045,
      q: 0.007,
      sigma: 0.25,
    },
    {
      name: 'BS American ETF Put (GLD)',
      modelUsed: 'BLACK_SCHOLES',
      exerciseStyle: 'AMERICAN',
      underlyingKind: 'SPOT_ETF',
      optionType: 'PUT',
      S: 330,
      K: 315,
      T: 60 / 365,
      r: 0.043,
      q: 0.0,
      sigma: 0.20,
    },
    {
      name: 'Black-76 Futures Call (COMEX GC)',
      modelUsed: 'BLACK_76',
      exerciseStyle: 'AMERICAN',
      underlyingKind: 'FUTURES',
      optionType: 'CALL',
      S: 3600,
      K: 3700,
      T: 40 / 365,
      r: 0.043,
      q: 0.0,
      sigma: 0.19,
    },
    {
      name: 'Black-76 Futures Put (CME NQ)',
      modelUsed: 'BLACK_76',
      exerciseStyle: 'AMERICAN',
      underlyingKind: 'FUTURES',
      optionType: 'PUT',
      S: 28000,
      K: 27000,
      T: 25 / 365,
      r: 0.043,
      q: 0.0,
      sigma: 0.24,
    },
  ];

  for (const tc of testCases) {
    const evalG = (S: number, T: number, r: number, sigma: number) =>
      computeExtendedOptionGreeks({
        modelUsed: tc.modelUsed,
        exerciseStyle: tc.exerciseStyle,
        underlyingKind: tc.underlyingKind,
        optionType: tc.optionType,
        underlyingPrice: S,
        strike: tc.K,
        timeToExpiryYears: T,
        riskFreeRate: r,
        dividendYield: tc.q,
        impliedVolatility: sigma,
        openInterest: 1000,
        multiplier: 100,
      });

    const base = evalG(tc.S, tc.T, tc.r, tc.sigma);
    const dS = tc.S * 1e-4;
    const dSig = 1e-4;
    const dR = 1e-4;
    const dT = 1e-4;

    const upS = evalG(tc.S + dS, tc.T, tc.r, tc.sigma);
    const dnS = evalG(tc.S - dS, tc.T, tc.r, tc.sigma);
    const upSig = evalG(tc.S, tc.T, tc.r, tc.sigma + dSig);
    const dnSig = evalG(tc.S, tc.T, tc.r, tc.sigma - dSig);
    const upR = evalG(tc.S, tc.T, tc.r + dR, tc.sigma);
    const dnR = evalG(tc.S, tc.T, tc.r - dR, tc.sigma);
    const upT = evalG(tc.S, tc.T + dT, tc.r, tc.sigma);
    const dnT = evalG(tc.S, tc.T - dT, tc.r, tc.sigma);

    const fdDelta = (upS.theoreticalPrice - dnS.theoreticalPrice) / (2 * dS);
    const fdGamma = (upS.delta - dnS.delta) / (2 * dS);
    const fdVega1vp = ((upSig.theoreticalPrice - dnSig.theoreticalPrice) / (2 * dSig)) * 0.01;
    const fdThetaDay = (-(upT.theoreticalPrice - dnT.theoreticalPrice) / (2 * dT)) / 365;
    const fdRho1rp = ((upR.theoreticalPrice - dnR.theoreticalPrice) / (2 * dR)) * 0.01;
    const fdVanna1vp = ((upSig.delta - dnSig.delta) / (2 * dSig)) * 0.01;
    const fdVolga1vpSq = ((upSig.vegaPer1VolPt - dnSig.vegaPer1VolPt) / (2 * dSig)) * 0.01;
    const fdCharmDay = (-(upT.delta - dnT.delta) / (2 * dT)) / 365;
    const fdColorDay = (-(upT.gamma - dnT.gamma) / (2 * dT)) / 365;
    const fdSpeed = (upS.gamma - dnS.gamma) / (2 * dS);

    const allMatch =
      approxEqual(base.delta, fdDelta, 1e-3, 1e-5) &&
      approxEqual(base.gamma, fdGamma, 1e-3, 1e-7) &&
      approxEqual(base.vegaPer1VolPt, fdVega1vp, 1e-3, 1e-5) &&
      approxEqual(base.thetaPerDay, fdThetaDay, 1e-3, 1e-5) &&
      approxEqual(base.rhoPer1RatePt, fdRho1rp, 1e-3, 1e-5) &&
      approxEqual(base.vannaPer1VolPt, fdVanna1vp, 2e-3, 1e-6) &&
      approxEqual(base.volgaPer1VolPtSq, fdVolga1vpSq, 2e-3, 1e-6) &&
      approxEqual(base.charmPerDay, fdCharmDay, 2e-3, 1e-6) &&
      approxEqual(base.colorPerDay, fdColorDay, 2e-3, 1e-8) &&
      approxEqual(base.speed, fdSpeed, 2e-3, 1e-9);

    check(
      `10 Analytical Greeks match finite differences: ${tc.name}`,
      allMatch,
      `Δ=${base.delta.toFixed(4)}/${fdDelta.toFixed(4)}, Vanna=${base.vannaPer1VolPt.toFixed(6)}/${fdVanna1vp.toFixed(6)}, Charm=${base.charmPerDay.toFixed(6)}/${fdCharmDay.toFixed(6)}, Color=${base.colorPerDay.toExponential(3)}/${fdColorDay.toExponential(3)}, Speed=${base.speed.toExponential(3)}/${fdSpeed.toExponential(3)}`
    );
  }

  // Merton zero early-exercise check for non-dividend American call vs positive premium for deep ITM American put
  const amCallZeroDiv = computeExtendedOptionGreeks({
    modelUsed: 'BLACK_SCHOLES',
    exerciseStyle: 'AMERICAN',
    underlyingKind: 'SPOT_ETF',
    optionType: 'CALL',
    underlyingPrice: 330,
    strike: 300,
    timeToExpiryYears: 0.25,
    riskFreeRate: 0.05,
    dividendYield: 0,
    impliedVolatility: 0.2,
    openInterest: 100,
    multiplier: 100,
  });
  const amPutDeepItm = computeExtendedOptionGreeks({
    modelUsed: 'BLACK_SCHOLES',
    exerciseStyle: 'AMERICAN',
    underlyingKind: 'SPOT_ETF',
    optionType: 'PUT',
    underlyingPrice: 280,
    strike: 340,
    timeToExpiryYears: 0.5,
    riskFreeRate: 0.05,
    dividendYield: 0,
    impliedVolatility: 0.18,
    openInterest: 100,
    multiplier: 100,
  });
  check(
    'American early-exercise diagnostic (Merton call=0, deep ITM put>0)',
    amCallZeroDiv.americanEarlyExercisePremiumEstimate === 0 && amPutDeepItm.americanEarlyExercisePremiumEstimate > 0,
    `callPrem=${amCallZeroDiv.americanEarlyExercisePremiumEstimate}, putPrem=${amPutDeepItm.americanEarlyExercisePremiumEstimate}`
  );

  console.log('\n=== 2. DETERMINISTIC DYNAMICS, LIQUIDITY SCALING & HONEST GATING UNIT TESTS ===');
  const unitContracts: OptionsContractQuote[] = [
    // Spanning 0DTE, Weekly, Monthly, Quarterly
    { contractSymbol: 'U1', optionType: 'CALL', strike: 335, expirationUnixSec: 1, expirationIso: '2026-12-24', timeToExpiryYears: 0.5 / 365, openInterest: 5000, volume: 1200, impliedVolatility: 0.20, bid: 1.5, ask: 1.6, lastPrice: 1.55, multiplier: 100, ivQuality: 'OBSERVED_VALID' },
    { contractSymbol: 'U2', optionType: 'PUT', strike: 325, expirationUnixSec: 1, expirationIso: '2026-12-24', timeToExpiryYears: 0.5 / 365, openInterest: 4500, volume: 1000, impliedVolatility: 0.23, bid: 1.4, ask: 1.5, lastPrice: 1.45, multiplier: 100, ivQuality: 'OBSERVED_VALID' },
    { contractSymbol: 'U3', optionType: 'CALL', strike: 340, expirationUnixSec: 2, expirationIso: '2026-12-30', timeToExpiryYears: 7 / 365, openInterest: 9000, volume: 2200, impliedVolatility: 0.18, bid: 2.1, ask: 2.2, lastPrice: 2.15, multiplier: 100, ivQuality: 'OBSERVED_VALID' },
    { contractSymbol: 'U4', optionType: 'PUT', strike: 320, expirationUnixSec: 2, expirationIso: '2026-12-30', timeToExpiryYears: 7 / 365, openInterest: 8500, volume: 2000, impliedVolatility: 0.22, bid: 2.0, ask: 2.15, lastPrice: 2.08, multiplier: 100, ivQuality: 'OBSERVED_VALID' },
    { contractSymbol: 'U5', optionType: 'CALL', strike: 330, expirationUnixSec: 3, expirationIso: '2027-01-22', timeToExpiryYears: 30 / 365, openInterest: 12000, volume: 3000, impliedVolatility: 0.19, bid: 7.5, ask: 7.7, lastPrice: 7.6, multiplier: 100, ivQuality: 'OBSERVED_VALID' },
    { contractSymbol: 'U6', optionType: 'PUT', strike: 330, expirationUnixSec: 3, expirationIso: '2027-01-22', timeToExpiryYears: 30 / 365, openInterest: 11000, volume: 2800, impliedVolatility: 0.20, bid: 7.0, ask: 7.2, lastPrice: 7.1, multiplier: 100, ivQuality: 'OBSERVED_VALID' },
    { contractSymbol: 'U7', optionType: 'CALL', strike: 350, expirationUnixSec: 4, expirationIso: '2027-03-19', timeToExpiryYears: 86 / 365, openInterest: 7000, volume: 800, impliedVolatility: 0.21, bid: 5.5, ask: 5.7, lastPrice: 5.6, multiplier: 100, ivQuality: 'OBSERVED_VALID' },
    { contractSymbol: 'U8', optionType: 'PUT', strike: 310, expirationUnixSec: 4, expirationIso: '2027-03-19', timeToExpiryYears: 86 / 365, openInterest: 6500, volume: 700, impliedVolatility: 0.24, bid: 5.0, ask: 5.2, lastPrice: 5.1, multiplier: 100, ivQuality: 'OBSERVED_VALID' },
  ];

  const thinMarketSnap = evaluateOptionsMarketDynamics({
    instrumentSpec: OPTIONS_INSTRUMENT_REGISTRY.GLD,
    spotPrice: 330,
    contracts: unitContracts,
    expirationsAvailableCount: 4,
    expirationsIngestedCount: 4,
    dataSources: [],
    realizedVol20dAnnualizedPct: 16.5,
    underlyingDailyDollarVolumeUsd: 50_000_000, // Thin $50M ADV
  });

  const deepMarketSnap = evaluateOptionsMarketDynamics({
    instrumentSpec: OPTIONS_INSTRUMENT_REGISTRY.GLD,
    spotPrice: 330,
    contracts: unitContracts,
    expirationsAvailableCount: 4,
    expirationsIngestedCount: 4,
    dataSources: [],
    realizedVol20dAnnualizedPct: 16.5,
    underlyingDailyDollarVolumeUsd: 5_000_000_000, // Deep $5B ADV
    priorPersistedSnapshot: {
      timestampIso: '2026-12-22T12:00:00.000Z',
      instrumentKey: 'GLD',
      spotPrice: 328,
      netConventionGexPer1PctUsd: (thinMarketSnap.dynamicGammaStructure.netConventionGexPer1PctUsd ?? 0) * 0.85,
      grossGexPer1PctUsd: (thinMarketSnap.dynamicGammaStructure.grossGexPer1PctUsd ?? 1) * 0.9,
      gammaFlipPrice: 327.5,
      callWallStrike: 335,
      putWallStrike: 320,
      atmIvPct: 18.0,
      skew25DeltaPct: 2.0,
      netVannaPer1VolPtUsd: 0,
      netCharmPerDayUsd: 0,
      dominantRegime: 'POSITIVE_GAMMA_STABILIZING',
      expectedNetHedgeAdjustmentUsd: 0,
      dataReliabilityScore: 0.7,
    },
  });

  const bucketShareSum = thinMarketSnap.dynamicGammaStructure.expirationBuckets.reduce(
    (a, b) => a + b.shareOfTotalGrossGexPct,
    0
  );
  check('Expiration bucket GEX shares sum to ~100%', Math.abs(bucketShareSum - 100) < 0.5, `sum=${bucketShareSum.toFixed(2)}%`);
  check(
    'Thin market scales hedging impact strictly higher than deep market',
    thinMarketSnap.futureHedgingPressure.liquidityScaledImpactScore >
      deepMarketSnap.futureHedgingPressure.liquidityScaledImpactScore &&
      (thinMarketSnap.liquidityMechanics.hedgingDemandToDailyLiquidityPct ?? 0) >
        (deepMarketSnap.liquidityMechanics.hedgingDemandToDailyLiquidityPct ?? 0),
    `thinImpact=${thinMarketSnap.futureHedgingPressure.liquidityScaledImpactScore} vs deepImpact=${deepMarketSnap.futureHedgingPressure.liquidityScaledImpactScore}`
  );
  check(
    'Honest NO_RELIABLE_DIRECTIONAL_SIGNAL gate activates without dealer positioning evidence',
    !thinMarketSnap.predictiveContribution.hasReliableDirectionalSignal &&
      thinMarketSnap.predictiveContribution.productionForecastUnmodified === true &&
      thinMarketSnap.predictiveContribution.researchOnly === true,
    `hasSignal=${thinMarketSnap.predictiveContribution.hasReliableDirectionalSignal}, posStd=${thinMarketSnap.stateSpaceEstimate.stateVector.positioningUncertaintyStd}`
  );
  check(
    'Gamma migration computed cleanly against prior persisted snapshot',
    deepMarketSnap.dynamicGammaStructure.gammaMigrationFromPriorSnapshot.netGexChangeUsd !== null &&
      deepMarketSnap.ivSurfaceDynamics.ivSurfaceDeformationVelocityPct !== null,
    `ΔNetGEX=${deepMarketSnap.dynamicGammaStructure.gammaMigrationFromPriorSnapshot.netGexChangeUsd}, ΔIV=${deepMarketSnap.ivSurfaceDynamics.ivSurfaceDeformationVelocityPct}v`
  );

  console.log('\n=== 3. LIVE FREE MULTI-INSTRUMENT DATA ACQUISITION & STRICT SEGREGATION ===');
  const [gldLive, qqqLive, ndxLive, gcLive, nqLive] = await Promise.all([
    evaluateLiveOptionsMarketIntelligence({ instrumentKey: 'GLD', persistSnapshot: true }),
    evaluateLiveOptionsMarketIntelligence({ instrumentKey: 'QQQ', persistSnapshot: true }),
    evaluateLiveOptionsMarketIntelligence({ instrumentKey: 'NDX', persistSnapshot: true }),
    evaluateLiveOptionsMarketIntelligence({ instrumentKey: 'GC', persistSnapshot: true }),
    evaluateLiveOptionsMarketIntelligence({ instrumentKey: 'NQ', persistSnapshot: true }),
  ]);

  check(
    'Live GLD ETF options ingested (BS American, multi-expiry, live CFTC 088691)',
    gldLive.instrumentSpec.instrumentIdentity === 'GLD_ETF_OPTIONS_PROXY' &&
      gldLive.contractsValidCount > 50 &&
      gldLive.expirationsIngestedCount >= 3 &&
      gldLive.cftcOptionsPositioningLatest !== null &&
      gldLive.ivSurfaceDynamics.atmIvPct !== null,
    `spot=$${gldLive.spotPrice}, valid=${gldLive.contractsValidCount}, exps=${gldLive.expirationsIngestedCount}, atmIV=${gldLive.ivSurfaceDynamics.atmIvPct}%, skew=${gldLive.ivSurfaceDynamics.skew25DeltaPct}v`
  );
  check(
    'Live QQQ & ^NDX strictly segregated (American ETF vs European Index)',
    qqqLive.instrumentSpec.exerciseStyle === 'AMERICAN' &&
      ndxLive.instrumentSpec.exerciseStyle === 'EUROPEAN' &&
      qqqLive.contractsValidCount > 50 &&
      ndxLive.contractsValidCount > 50,
    `QQQ valid=${qqqLive.contractsValidCount} (spot=$${qqqLive.spotPrice}), ^NDX valid=${ndxLive.contractsValidCount} (spot=$${ndxLive.spotPrice})`
  );
  check(
    'Live GC & NQ futures honestly flag free strike chain unavailable + ingest official CFTC Options-Only',
    gcLive.instrumentSpec.pricingModel === 'BLACK_76' &&
      gcLive.contractsValidCount === 0 &&
      gcLive.cftcOptionsPositioningLatest !== null &&
      gcLive.cftcOptionsPositioningLatest.optionsOnlyDeltaAdjustedOi > 10000 &&
      nqLive.contractsValidCount === 0 &&
      nqLive.cftcOptionsPositioningLatest !== null &&
      nqLive.cftcOptionsPositioningLatest.optionsOnlyDeltaAdjustedOi > 5000,
    `GC Opt-Only OI=${gcLive.cftcOptionsPositioningLatest?.optionsOnlyDeltaAdjustedOi.toLocaleString()} (Dealer Net ${gcLive.cftcOptionsPositioningLatest?.dealerOptionsNetPctOfOptionsOi}%), NQ Opt-Only OI=${nqLive.cftcOptionsPositioningLatest?.optionsOnlyDeltaAdjustedOi.toLocaleString()}`
  );
  const cmeSource = gldLive.dataSources.find((d) => d.sourceId === 'CME_GROUP_PUBLIC_DELAYED');
  const occSource = gldLive.dataSources.find((d) => d.sourceId === 'OCC_PUBLIC_VOLUME_OI');
  check(
    'Honest CME & OCC unavailability provenance reported (zero fabricated records)',
    cmeSource?.status === 'UNAVAILABLE_LICENSED_OR_BLOCKED' &&
      cmeSource?.recordsIngested === 0 &&
      occSource?.status === 'UNAVAILABLE_LICENSED_OR_BLOCKED' &&
      occSource?.recordsIngested === 0,
    `CME HTTP=${cmeSource?.httpStatus}, OCC HTTP=${occSource?.httpStatus}`
  );

  console.log('\n=== 4. REAL 2-YEAR CAUSAL MODEL A–D ABLATION & SELF-RESEARCH (ZERO LOOK-AHEAD) ===');
  const [cftcGc, barsGc, valGc, valNq] = await Promise.all([
    fetchCftcOptionsOnlyPositioningHistory('GC', 120),
    fetchYahooHistoricalDailyBars('GC=F', '2y'),
    runLiveHistoricalOptionsValidation('GC', true),
    runLiveHistoricalOptionsValidation('NQ', true),
  ]);

  const alignedPanelGc = buildCausalAlignedWeeklyPanel(cftcGc.records, barsGc.bars);
  const zeroLookaheadViolations = alignedPanelGc.every(
    (row) => row.entryBarDateIso >= row.effectivePublicationDateIso.slice(0, 10) && row.entryBarDateIso > row.reportDateIso
  );
  check(
    'Zero look-ahead bias verified across 100% of aligned CFTC->OHLCV weeks (Friday release > Tuesday cutoff)',
    alignedPanelGc.length >= 60 && zeroLookaheadViolations,
    `alignedWeeks=${alignedPanelGc.length}, sample=${alignedPanelGc[0]?.reportDateIso}..${alignedPanelGc[alignedPanelGc.length - 1]?.reportDateIso}`
  );
  check(
    'GC (COMEX Gold) 2-Year Model A/B/C/D ablation & Self-Research executed on real data',
    valGc.status === 'EVALUATED_REAL_HISTORICAL' &&
      valGc.models.length === 4 &&
      valGc.outOfSampleObservations >= 40 &&
      valGc.selfResearch.candidateModelComparisons.length === 3,
    `OOS N=${valGc.outOfSampleObservations}, RMSE A=${valGc.models[0]?.returnRmsePct}% / B=${valGc.models[1]?.returnRmsePct}% / C=${valGc.models[2]?.returnRmsePct}% / D=${valGc.models[3]?.returnRmsePct}%, CUSUM=${valGc.selfResearch.cusumMaxStat}, Gate=${valGc.selfResearch.promotionGateDecision}`
  );
  check(
    'NQ (CME E-mini Nasdaq-100) 2-Year Model A/B/C/D ablation & Self-Research executed on real data',
    valNq.status === 'EVALUATED_REAL_HISTORICAL' &&
      valNq.models.length === 4 &&
      valNq.outOfSampleObservations >= 40,
    `OOS N=${valNq.outOfSampleObservations}, RMSE A=${valNq.models[0]?.returnRmsePct}% / B=${valNq.models[1]?.returnRmsePct}% / C=${valNq.models[2]?.returnRmsePct}% / D=${valNq.models[3]?.returnRmsePct}%, CUSUM=${valNq.selfResearch.cusumMaxStat}, Gate=${valNq.selfResearch.promotionGateDecision}`
  );

  // Print concise ablation summary tables for audit transparency
  console.log('\n--- GC (COMEX Gold) 2-Year Causal OOS Ablation Summary ---');
  for (const m of valGc.models) {
    console.log(
      `  ${m.modelId}: DirAcc=${m.directionalAccuracyPct}% | RetRMSE=${m.returnRmsePct}% | VolRMSE=${m.volatilityRmsePct}% | Corr=${m.expectedVsRealizedCorr} | RegHit=${m.regimeDetectionHitRatePct}% | Cal90=${m.confidenceCalibration90Pct}% | BIC=${m.bic} | DMt=${m.dieboldMarianoTStatVsModelA ?? 'BASE'} | ${m.maturityStage}`
    );
  }
  console.log('--- NQ (CME Nasdaq-100) 2-Year Causal OOS Ablation Summary ---');
  for (const m of valNq.models) {
    console.log(
      `  ${m.modelId}: DirAcc=${m.directionalAccuracyPct}% | RetRMSE=${m.returnRmsePct}% | VolRMSE=${m.volatilityRmsePct}% | Corr=${m.expectedVsRealizedCorr} | RegHit=${m.regimeDetectionHitRatePct}% | Cal90=${m.confidenceCalibration90Pct}% | BIC=${m.bic} | DMt=${m.dieboldMarianoTStatVsModelA ?? 'BASE'} | ${m.maturityStage}`
    );
  }

  console.log('\n=== 5. LIVE HTTP API ENDPOINTS VERIFICATION (PORT 3000) ===');
  const baseUrl = 'http://127.0.0.1:3000';
  const [rSnapGld, rSnapNdx, rValGc, rHistGld, rDual] = await Promise.all([
    fetch(`${baseUrl}/api/options-intelligence/snapshot?instrument=GLD`).then((r) => r.json()),
    fetch(`${baseUrl}/api/options-intelligence/snapshot?instrument=NDX`).then((r) => r.json()),
    fetch(`${baseUrl}/api/options-intelligence/validation?instrument=GC`).then((r) => r.json()),
    fetch(`${baseUrl}/api/options-intelligence/history?instrument=GLD&limit=10`).then((r) => r.json()),
    fetch(`${baseUrl}/api/dual-gamma/telemetry?interval=15m`).then((r) => r.json()),
  ]);

  check(
    'GET /api/options-intelligence/snapshot?instrument=GLD returns verified live snapshot',
    rSnapGld.status === 'SUCCESS' &&
      rSnapGld.productionForecastUnmodified === true &&
      rSnapGld.snapshot?.contractsValidCount > 50,
    `contracts=${rSnapGld.snapshot?.contractsValidCount}, regime=${rSnapGld.snapshot?.stateSpaceEstimate?.dominantRegime}`
  );
  check(
    'GET /api/options-intelligence/snapshot?instrument=NDX returns European index snapshot',
    rSnapNdx.status === 'SUCCESS' && rSnapNdx.snapshot?.instrumentSpec?.exerciseStyle === 'EUROPEAN',
    `contracts=${rSnapNdx.snapshot?.contractsValidCount}, spot=$${rSnapNdx.snapshot?.spotPrice}`
  );
  check(
    'GET /api/options-intelligence/validation?instrument=GC returns real 2-year Model A–D report',
    rValGc.status === 'SUCCESS' && rValGc.validation?.models?.length === 4,
    `OOS N=${rValGc.validation?.outOfSampleObservations}, gate=${rValGc.validation?.selfResearch?.promotionGateDecision}`
  );
  check(
    'GET /api/options-intelligence/history?instrument=GLD returns persisted archive records',
    rHistGld.status === 'SUCCESS' && Array.isArray(rHistGld.history) && rHistGld.count >= 1,
    `persistedCount=${rHistGld.count}`
  );
  check(
    'GET /api/dual-gamma/telemetry preserves production isolation + attaches optionsMarketIntelligence',
    rDual.status === 'SUCCESS' &&
      rDual.dualGamma?.productionForecastUnmodified === true &&
      rDual.dualGamma?.parametersIsolated === true &&
      Boolean(rDual.dualGamma?.optionsMarketIntelligence),
    `dualGamma.optionsMarketIntelligence.spot=$${rDual.dualGamma?.optionsMarketIntelligence?.spotPrice}`
  );

  console.log(`\n========================================`);
  console.log(`TOTAL CHECKS: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
  console.log(`========================================\n`);

  assert.equal(failed, 0, `${failed} verification check(s) failed!`);
}

runSuite().catch((err) => {
  console.error('Verification suite crashed:', err);
  process.exit(1);
});
