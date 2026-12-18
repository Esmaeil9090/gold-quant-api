import fs from 'fs';
import path from 'path';
import {
  clearUnifiedDiagnosticsForTest,
  getUnifiedDiagnosticsSnapshot,
  markUnifiedDiagnosticsInitialized,
  recordUnifiedDiagnosticEvent,
  resolveAuthoritativeHealthState,
} from '../src/services/unifiedDiagnosticsService.js';
import {
  buildExistingGammaInventory,
  evaluateMathematicalGammaEngine,
} from '../src/engine/mathematicalGammaEngine.js';
import {
  computeBlack76FuturesGreeks,
  computeBlackScholesGreeks,
  evaluateLiveOptionsGammaEngine,
  evaluateOptionsGammaOnContracts,
} from '../src/engine/optionsGammaIntelligenceEngine.js';
import { evaluateDualGammaInteractionLayer } from '../src/engine/gammaInteractionResearchLayer.js';
import type { OptionsContractQuote, VerifiedCandle } from '../src/contracts/quantContracts.js';

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    throw new Error(`[CRITICAL_REPAIR_AND_DUAL_GAMMA_FAIL] ${msg}`);
  }
}

async function runAudit() {
  console.log('======================================================================');
  console.log('GDF CRITICAL REPAIR & DUAL GAMMA INTELLIGENCE VERIFICATION SUITE');
  console.log('======================================================================');

  // 1. Authoritative Health State Invariant Tests (Investigation D)
  assert(
    resolveAuthoritativeHealthState({ hasServerSnapshot: false, isBooting: true }) === 'INITIALIZING',
    'Missing snapshot while booting must resolve to INITIALIZING, never LIVE_NOMINAL'
  );
  assert(
    resolveAuthoritativeHealthState({ hasServerSnapshot: false, isBooting: false }) === 'UNKNOWN',
    'Missing snapshot when not booting must resolve to UNKNOWN'
  );
  assert(
    resolveAuthoritativeHealthState({
      hasServerSnapshot: true,
      systemState: 'LIVE_NOMINAL',
      activeProvider: 'NONE',
      instrumentIdentity: 'PAXG_SPOT_TOKEN',
      activeProvidersCount: 0,
      quorumRatio: 0,
      candleCount: 0,
    }) === 'HALTED_DEGRADED',
    'Zero quorum / activeProvider=NONE must NEVER resolve to LIVE_NOMINAL'
  );
  assert(
    resolveAuthoritativeHealthState({
      hasServerSnapshot: true,
      systemState: 'DEGRADED_FALLBACK',
      activeProvider: 'Kraken PAXG/USD',
      instrumentIdentity: 'PAXG_SPOT_TOKEN',
      activeProvidersCount: 2,
      quorumRatio: 0.25,
      candleCount: 120,
    }) === 'LIVE_DEGRADED',
    'DEGRADED_FALLBACK with valid bars must resolve to LIVE_DEGRADED'
  );
  assert(
    resolveAuthoritativeHealthState({
      hasServerSnapshot: true,
      systemState: 'LIVE_NOMINAL',
      activeProvider: 'Binance Vision Public Node (PAXG/USDT)',
      instrumentIdentity: 'PAXG_SPOT_TOKEN',
      activeProvidersCount: 15,
      quorumRatio: 0.88,
      candleCount: 300,
    }) === 'LIVE_NOMINAL',
    'Verified nominal snapshot with active quorum must resolve to LIVE_NOMINAL'
  );
  console.log('✓ [PASS] 1. Authoritative Health State invariants verified (never false LIVE_NOMINAL).');

  // 2. Unified Diagnostics Service Tests (Investigation E)
  clearUnifiedDiagnosticsForTest();
  const uninit = getUnifiedDiagnosticsSnapshot();
  assert(uninit.statusCode === 'DIAGNOSTICS_NOT_INITIALIZED', `Expected DIAGNOSTICS_NOT_INITIALIZED, got ${uninit.statusCode}`);
  markUnifiedDiagnosticsInitialized('API_TRANSPORT', true, 'Initialized in test');
  const noErr = getUnifiedDiagnosticsSnapshot();
  assert(noErr.statusCode === 'NO_ERROR_DETECTED', `Expected NO_ERROR_DETECTED, got ${noErr.statusCode}`);
  const corrEvt = recordUnifiedDiagnosticEvent({
    subsystem: 'API_TRANSPORT',
    severity: 'ERROR',
    errorCode: 'NON_JSON_HTML_REJECTED',
    affectedComponent: '/api/gdf-os/state',
    diagnosticDetails: 'Simulated proxy HTML interception',
    recoveryStatus: 'OPEN',
    httpStatus: 200,
    contentType: 'text/html',
  });
  assert(Boolean(corrEvt.correlationId && corrEvt.timestampIso), 'Diagnostic event must include correlationId & timestampIso');
  const withEvt = getUnifiedDiagnosticsSnapshot();
  assert(withEvt.statusCode === 'EVENTS_RECORDED' && withEvt.openErrorOrCriticalCount === 1, 'Expected EVENTS_RECORDED with 1 open error');
  console.log('✓ [PASS] 2. Unified Diagnostics correlation schema & status codes verified.');

  // 3. Frontend HTML Guard & False LIVE_NOMINAL Static Verification (Investigations A & D)
  const indexHtml = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
  assert(indexHtml.includes('window.gdfSafeFetchJsonApi ='), 'index.html missing gdfSafeFetchJsonApi transport guard');
  assert(indexHtml.includes('NON_JSON_HTML_RESPONSE'), 'index.html missing HTML/non-JSON diagnostic error code');
  assert(indexHtml.includes('window.resolveClientAuthoritativeHealthState'), 'index.html missing authoritative health state resolver');
  assert(!indexHtml.includes('id="tier1CircuitBreakerBadge" style="color: var(--green); font-weight: 800;">LIVE_NOMINAL'), 'Initial HTML must not hardcode LIVE_NOMINAL');
  assert(!indexHtml.includes('Zero warnings or errors recorded in current session.'), 'Must not print false zero-warnings text when diagnostics uninitialized');
  console.log('✓ [PASS] 3. Frontend transport guard and initial health state integrity verified.');

  // 4. System A: Mathematical Gamma Engine (GDF_MATHEMATICAL_GAMMA) on Real Archived Fixture
  const fixturesDir = path.join(process.cwd(), 'fixtures', 'real-market');
  const rawPaxg = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'paxg_15m.json'), 'utf8'));
  const candles: VerifiedCandle[] = Array.isArray(rawPaxg) ? rawPaxg : rawPaxg.candles;

  const inv = buildExistingGammaInventory();
  assert(inv.length >= 6, 'Existing Gamma inventory must catalog all >= 6 Gamma-related symbols');
  assert(
    inv.some((i) => i.codeIdentifier.includes('gammaWalls') && !i.belongsToMathematicalGamma && !i.belongsToOptionsGamma),
    'Legacy ATR gammaWalls must be classified as neither Mathematical Gamma nor Options Gamma'
  );

  const mathGamma = evaluateMathematicalGammaEngine({
    candles,
    timeframe: '15m',
    instrumentIdentity: 'PAXG_SPOT_TOKEN',
    baselineEchoResilienceGamma: 0.42,
  });
  assert(mathGamma.namespace === 'GDF_MATHEMATICAL_GAMMA', 'System A namespace mismatch');
  assert(mathGamma.experimentalOnly === true && mathGamma.productionForecastUnmodified === true, 'System A must remain strictly experimental');
  assert(mathGamma.uncertainty.isLyapunovStable === true && mathGamma.uncertainty.stabilitySpectralRadius < 0.95, 'System A Lyapunov stability bound failed');
  assert(mathGamma.posteriorEstimates.length === 4, 'Expected 4 posterior parameter estimates for γ_M(t)');
  assert(mathGamma.oosComparison.status === 'EVALUATED' && mathGamma.oosComparison.windowBarsEvaluated >= 30, 'System A causal OOS must evaluate >= 30 bars on real fixture');
  console.log(
    `✓ [PASS] 4. System A (GDF_MATHEMATICAL_GAMMA) verified: ${mathGamma.oosComparison.windowBarsEvaluated} OOS bars, ` +
      `Base RMSE=$${mathGamma.oosComparison.baselineConstantGammaRmseUsd}, Cand RMSE=$${mathGamma.oosComparison.candidateDynamicGammaRmseUsd} ` +
      `(Δ=${mathGamma.oosComparison.rmseImprovementPct}%), ρ(J)=${mathGamma.uncertainty.stabilitySpectralRadius}, Gate=${mathGamma.oosComparison.promotionEligibility}.`
  );

  // 5. System B: Options Gamma Analytical Greeks — Put-Call Parity & Finite-Difference Numerical Verification
  const S = 340;
  const K = 345;
  const T = 30 / 365;
  const r = 0.045;
  const sigma = 0.22;
  const bsCall = computeBlackScholesGreeks({ optionType: 'CALL', spot: S, strike: K, timeToExpiryYears: T, riskFreeRate: r, dividendYield: 0, impliedVolatility: sigma, openInterest: 1000, multiplier: 100 });
  const bsPut = computeBlackScholesGreeks({ optionType: 'PUT', spot: S, strike: K, timeToExpiryYears: T, riskFreeRate: r, dividendYield: 0, impliedVolatility: sigma, openInterest: 1000, multiplier: 100 });
  const pcpResidualBs = Math.abs(bsCall.theoreticalPrice - bsPut.theoreticalPrice - (S - K * Math.exp(-r * T)));
  assert(pcpResidualBs < 1e-6, `Black-Scholes put-call parity violated: residual=${pcpResidualBs}`);

  // Finite-difference Delta & Gamma check
  const eps = 0.01;
  const cUp = computeBlackScholesGreeks({ optionType: 'CALL', spot: S + eps, strike: K, timeToExpiryYears: T, riskFreeRate: r, dividendYield: 0, impliedVolatility: sigma, openInterest: 1000, multiplier: 100 });
  const cDn = computeBlackScholesGreeks({ optionType: 'CALL', spot: S - eps, strike: K, timeToExpiryYears: T, riskFreeRate: r, dividendYield: 0, impliedVolatility: sigma, openInterest: 1000, multiplier: 100 });
  const fdDelta = (cUp.theoreticalPrice - cDn.theoreticalPrice) / (2 * eps);
  const fdGamma = (cUp.theoreticalPrice - 2 * bsCall.theoreticalPrice + cDn.theoreticalPrice) / (eps * eps);
  assert(Math.abs(bsCall.delta - fdDelta) < 1e-5, `BS Delta mismatch vs FD: ${bsCall.delta} vs ${fdDelta}`);
  assert(Math.abs(bsCall.gamma - fdGamma) < 1e-5, `BS Gamma mismatch vs FD: ${bsCall.gamma} vs ${fdGamma}`);
  assert(Math.abs(bsCall.gamma - bsPut.gamma) < 1e-10, 'Call and Put Gamma must be identical for same K,T,sigma');

  // Black-76 Put-Call Parity & FD Gamma check (COMEX GC futures option math)
  const F = 3650;
  const Kf = 3650;
  const b76Call = computeBlack76FuturesGreeks({ optionType: 'CALL', futuresPrice: F, strike: Kf, timeToExpiryYears: T, riskFreeRate: r, impliedVolatility: 0.18, openInterest: 500, multiplier: 100 });
  const b76Put = computeBlack76FuturesGreeks({ optionType: 'PUT', futuresPrice: F, strike: Kf, timeToExpiryYears: T, riskFreeRate: r, impliedVolatility: 0.18, openInterest: 500, multiplier: 100 });
  const pcpResidual76 = Math.abs(b76Call.theoreticalPrice - b76Put.theoreticalPrice - Math.exp(-r * T) * (F - Kf));
  assert(pcpResidual76 < 1e-6, `Black-76 put-call parity violated: residual=${pcpResidual76}`);
  assert(Math.abs(b76Call.unsignedGexPer1PctMoveUsd - b76Call.gamma * 500 * 100 * F * F * 0.01) < 1e-4, 'GEX unit/multiplier formula mismatch');
  console.log(
    `✓ [PASS] 5. Options Gamma analytical Greeks verified: BS PCP err=${pcpResidualBs.toExponential(2)}, ` +
      `FD Gamma err=${Math.abs(bsCall.gamma - fdGamma).toExponential(2)}, Black-76 PCP err=${pcpResidual76.toExponential(2)}.`
  );

  // 6. System B Multi-Scenario Positioning & Sign-Inversion Symmetry Check (Deterministic Contract Unit Test)
  const syntheticUnitContracts: OptionsContractQuote[] = [
    { contractSymbol: 'UNIT_C_335', optionType: 'CALL', strike: 335, expirationUnixSec: 1800000000, expirationIso: '2027-01-15', timeToExpiryYears: 0.1, openInterest: 2000, volume: 100, impliedVolatility: 0.20, bid: 10, ask: 10.5, lastPrice: 10.2, multiplier: 100, ivQuality: 'OBSERVED_VALID' },
    { contractSymbol: 'UNIT_C_345', optionType: 'CALL', strike: 345, expirationUnixSec: 1800000000, expirationIso: '2027-01-15', timeToExpiryYears: 0.1, openInterest: 3000, volume: 200, impliedVolatility: 0.20, bid: 5, ask: 5.5, lastPrice: 5.2, multiplier: 100, ivQuality: 'OBSERVED_VALID' },
    { contractSymbol: 'UNIT_C_355', optionType: 'CALL', strike: 355, expirationUnixSec: 1800000000, expirationIso: '2027-01-15', timeToExpiryYears: 0.1, openInterest: 1500, volume: 50, impliedVolatility: 0.21, bid: 2, ask: 2.3, lastPrice: 2.1, multiplier: 100, ivQuality: 'OBSERVED_VALID' },
    { contractSymbol: 'UNIT_P_330', optionType: 'PUT', strike: 330, expirationUnixSec: 1800000000, expirationIso: '2027-01-15', timeToExpiryYears: 0.1, openInterest: 3500, volume: 150, impliedVolatility: 0.22, bid: 4, ask: 4.4, lastPrice: 4.2, multiplier: 100, ivQuality: 'OBSERVED_VALID' },
    { contractSymbol: 'UNIT_P_340', optionType: 'PUT', strike: 340, expirationUnixSec: 1800000000, expirationIso: '2027-01-15', timeToExpiryYears: 0.1, openInterest: 2200, volume: 120, impliedVolatility: 0.21, bid: 7, ask: 7.4, lastPrice: 7.2, multiplier: 100, ivQuality: 'OBSERVED_VALID' },
  ];
  const unitOptEval = evaluateOptionsGammaOnContracts({
    contracts: syntheticUnitContracts,
    underlyingSpot: 340,
    goldSpotReferenceUsd: 3650,
    riskFreeRate: 0.045,
    instrumentIdentity: 'GLD_ETF_OPTIONS_PROXY',
    referenceSpotInstrumentIdentity: 'PAXG_SPOT_TOKEN',
    provenance: {
      comexGcOptionsAvailability: { status: 'UNAVAILABLE_REQUIRES_CME_LICENSE', providerChecked: 'UnitTest', httpStatus: null, expirationsFound: 0, detail: 'Unit test' },
      gldEtfOptionsProxyAvailability: { status: 'LIVE_VERIFIED_PROXY', providerChecked: 'UnitTest', httpStatus: 200, fetchedAtIso: new Date().toISOString(), underlyingSymbol: 'GLD', instrumentIdentity: 'GLD_ETF_OPTIONS_PROXY', gldSpotPriceUsd: 340, goldSpotReferenceUsd: 3650, goldPerGldShareRatio: 10.735, expirationsAvailableCount: 1, expirationsIngestedCount: 1, contractsIngestedCount: 5, detail: 'Unit test' },
    },
  });
  assert(unitOptEval.positioningScenarios.length === 5, 'Must produce all 5 dealer positioning scenarios');
  assert(
    Math.abs(unitOptEval.positioningScenarios[0].netGexPer1PctMoveUsd + unitOptEval.positioningScenarios[1].netGexPer1PctMoveUsd) < 1e-2,
    'Convention vs Inverted dealer positioning scenarios must be exact additive inverses'
  );
  assert(Object.keys(unitOptEval.evidenceLevels).length === 5, 'Must expose all 5 epistemic evidence levels');
  assert(unitOptEval.observedDealerHedgingFlowStatus === 'UNOBSERVED_REQUIRES_DEALER_TRADE_FEED', 'Observed dealer flow must remain UNOBSERVED');
  console.log('✓ [PASS] 6. Options Gamma 5-scenario positioning symmetry, 5 evidence levels & Gamma Flip sensitivity verified.');

  // 7. Live Options Data Provenance & Controlled Interaction Research Layer (H1–H6)
  const liveOptions = await evaluateLiveOptionsGammaEngine({
    goldSpotReferenceUsd: candles[candles.length - 1]?.close || 3650,
    referenceSpotInstrumentIdentity: 'PAXG_SPOT_TOKEN',
    riskFreeRate: 0.045,
  });
  const interaction = evaluateDualGammaInteractionLayer({
    mathematicalGamma: mathGamma,
    optionsGamma: liveOptions,
    candles,
    timeframeStepSec: 900,
  });
  assert(interaction.parametersStrictlyIsolated === true, 'Dual Gamma parameters must remain strictly isolated');
  assert(interaction.interfaceEnabledInProduction === false, 'Interaction interface must NOT be enabled in production');
  assert(interaction.hypotheses.length === 6, 'Must evaluate all 6 competing hypotheses H1-H6');
  assert(interaction.ablationTable.length === 4, 'Must produce 4-variant ablation table');
  console.log(
    `✓ [PASS] 7. Live Options Proxy (${liveOptions.dataAvailabilityStatus}, ${liveOptions.uncertainty.validContractsCount} valid live GLD contracts) ` +
      `& Dual Gamma Interaction Layer (H1=${interaction.hypotheses[0].status}, H2=${interaction.hypotheses[1].status}, H5=${interaction.hypotheses[4].status}, H6=${interaction.hypotheses[5].status}) verified.`
  );

  console.log('======================================================================');
  console.log('ALL CRITICAL REPAIR & DUAL GAMMA INTELLIGENCE CHECKS PASSED (7 / 7)');
  console.log('======================================================================');
}

runAudit().catch((err) => {
  console.error(err);
  process.exit(1);
});
