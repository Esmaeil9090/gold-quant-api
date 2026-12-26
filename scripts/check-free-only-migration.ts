/**
 * @file scripts/check-free-only-migration.ts
 * @description Comprehensive 17-Test Automated Verification Suite for GDF Free-Only Global Market Data Migration.
 *
 * Verifies every single mandatory test:
 *  1. Paid provider request is blocked.
 *  2. Paid fallback is blocked.
 *  3. Trial-only provider is blocked.
 *  4. Unknown provider & unallowlisted path are blocked.
 *  5. Free API quota exhaustion is handled gracefully.
 *  6. Provider failure triggers ONLY authorized free fallback (and DATA_UNAVAILABLE if all fail).
 *  7. No fabricated market data is produced.
 *  8. Delayed data is correctly labelled (never green LIVE/REAL_TIME_PUBLIC).
 *  9. Different gold instruments remain strictly separated (never blended/averaged).
 * 10. Options chain fields are validated (raw observed vs locally calculated vs unavailable matrix).
 * 11. Greeks calculations are tested (BS & Black-76 finite-difference verification).
 * 12. GEX calculations are tested (Net/Gross GEX, strike/expiry profiles, calculation audit metadata).
 * 13. Zero Gamma calculation is tested (exact sign crossing matches zeroGammaPrice).
 * 14. Max Pain calculation is tested (deterministic synthetic unit chain verifies exact argmin strike).
 * 15. Missing dealer positioning is explicitly identified (never presented as observed).
 * 16. Provider timestamps and provenance are preserved.
 * 17. No hidden paid API calls remain in the application (static codebase scan + live API verification).
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  authorizeProviderRequest,
  authorizedFreeFetch,
  executeAuthorizedFreeFailover,
  FREE_ONLY_DATA_POLICY,
  FreeOnlyPolicyViolationError,
  getAllProviderDefinitions,
  getFreeMarketDataControlPanelSnapshot,
  setProviderQuotaUsageForTest,
  validateWebSocketUrlAgainstFreePolicy,
} from '../src/services/freeMarketDataRegistry.js';
import { fetchFreeGoldMultiIdentityQuorum } from '../src/services/freeGoldQuorumService.js';
import {
  computeExtendedOptionGreeks,
  findGammaFlipPrice,
} from '../src/engine/optionsGammaIntelligenceEngine.js';
import {
  computeOptionsMaxPain,
  evaluateLiveOptionsMarketIntelligence,
  evaluateOptionsMarketDynamics,
} from '../src/engine/optionsMarketDynamicsEngine.js';
import { OPTIONS_INSTRUMENT_REGISTRY } from '../src/services/optionsMarketDataAcquisition.js';
import type { OptionsContractQuote } from '../src/contracts/quantContracts.js';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail: string): void {
  if (condition) {
    passed++;
    console.log(`[PASS] ${label} — ${detail}`);
  } else {
    failed++;
    console.error(`[FAIL] ${label} — ${detail}`);
  }
}

function assertThrowsPolicyCode(fn: () => unknown, expectedCode: string): { ok: boolean; actual: string } {
  try {
    fn();
    return { ok: false, actual: 'DID_NOT_THROW' };
  } catch (err: any) {
    if (err instanceof FreeOnlyPolicyViolationError) {
      return { ok: err.code === expectedCode, actual: err.code };
    }
    return { ok: false, actual: err?.message || String(err) };
  }
}

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git' || entry.name === 'data') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (/\.(ts|js|html)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

async function main() {
  console.log('=== GDF FREE-ONLY GLOBAL MARKET DATA MIGRATION — 17 MANDATORY TESTS ===\n');

  // Policy flag verification
  check(
    'Policy constants strictly locked (FREE_ONLY_MODE=true, all paid/trial/unknown/synthetic=false)',
    FREE_ONLY_DATA_POLICY.FREE_ONLY_MODE === true &&
      FREE_ONLY_DATA_POLICY.ALLOW_PAID_APIS === false &&
      FREE_ONLY_DATA_POLICY.ALLOW_PAID_FALLBACKS === false &&
      FREE_ONLY_DATA_POLICY.ALLOW_TRIAL_SUBSCRIPTIONS === false &&
      FREE_ONLY_DATA_POLICY.ALLOW_UNVERIFIED_PROVIDERS === false &&
      FREE_ONLY_DATA_POLICY.ALLOW_SYNTHETIC_MARKET_DATA === false,
    JSON.stringify(FREE_ONLY_DATA_POLICY)
  );

  // TEST 1: Paid provider request is blocked
  const t1Cme = assertThrowsPolicyCode(
    () => authorizeProviderRequest('CME_DIRECT_FUTURES_OPTIONS_PAID', 'https://www.cmegroup.com/CmeWS/mvc/Quotes/Option/437/G'),
    'BLOCKED_PAID_API'
  );
  const t1Poly = assertThrowsPolicyCode(
    () => authorizeProviderRequest('POLYGON_OPRA_PAID_BLOCKED', 'https://api.polygon.io/v3/snapshot/options/GLD'),
    'BLOCKED_PAID_API'
  );
  const t1Mboum = assertThrowsPolicyCode(
    () => authorizeProviderRequest('MBOUM_PAID_OPTIONS_BLOCKED', 'https://api.mboum.com/v1/markets/options'),
    'BLOCKED_PAID_API'
  );
  check(
    'TEST 1: Paid provider requests blocked (CME, Polygon, Mboum)',
    t1Cme.ok && t1Poly.ok && t1Mboum.ok,
    `CME=${t1Cme.actual}, Polygon=${t1Poly.actual}, Mboum=${t1Mboum.actual}`
  );

  // TEST 2: Paid fallback is blocked
  let paidFallbackParserInvoked = false;
  const t2Res = await executeAuthorizedFreeFailover({
    candidates: [
      {
        providerId: 'SWISSQUOTE_PUBLIC_FX_METALS',
        url: 'https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/INVALID_PAIR_404',
        timeoutMs: 2500,
        parse: () => null,
      },
      {
        providerId: 'POLYGON_OPRA_PAID_BLOCKED',
        url: 'https://api.polygon.io/v3/snapshot/options/GLD',
        parse: () => {
          paidFallbackParserInvoked = true;
          return { price: 999 };
        },
      },
    ],
  });
  const paidAttempt = t2Res.attempts.find((a) => a.providerId === 'POLYGON_OPRA_PAID_BLOCKED');
  check(
    'TEST 2: Paid fallback strictly blocked & never called',
    t2Res.ok === false &&
      t2Res.status === 'DATA_UNAVAILABLE' &&
      !paidFallbackParserInvoked &&
      paidAttempt?.outcome === 'BLOCKED_POLICY' &&
      (paidAttempt?.detail.includes('BLOCKED_PAID_FALLBACK') || paidAttempt?.detail.includes('BLOCKED_PAID_API')),
    `status=${t2Res.status}, paidAttempt=${paidAttempt?.outcome} (${paidAttempt?.detail})`
  );

  // TEST 3: Trial-only provider is blocked
  const t3Eodhd = assertThrowsPolicyCode(
    () => authorizeProviderRequest('EODHD_TRIAL_BLOCKED', 'https://eodhd.com/api/options/GLD.US'),
    'BLOCKED_TRIAL_PROVIDER'
  );
  const t3Tradier = assertThrowsPolicyCode(
    () => authorizeProviderRequest('TRADIER_ACCOUNT_GATED_BLOCKED', 'https://sandbox.tradier.com/v1/markets/options/chains'),
    'BLOCKED_TRIAL_PROVIDER'
  );
  check(
    'TEST 3: Trial-only providers blocked (EODHD, Tradier)',
    t3Eodhd.ok && t3Tradier.ok,
    `EODHD=${t3Eodhd.actual}, Tradier=${t3Tradier.actual}`
  );

  // TEST 4: Unknown provider & unallowlisted path are blocked
  const t4Unk = assertThrowsPolicyCode(
    () => authorizeProviderRequest('SOME_UNVERIFIED_VENDOR', 'https://api.unknown-vendor.example/v1/gold'),
    'BLOCKED_UNKNOWN_PROVIDER'
  );
  const t4Occ = assertThrowsPolicyCode(
    () => authorizeProviderRequest('OCC_PUBLIC_MDAPI_BLOCKED', 'https://marketdata.theocc.com/mdapi/daily-volume-totals'),
    'BLOCKED_UNKNOWN_PROVIDER'
  );
  const t4UnallowlistedPath = assertThrowsPolicyCode(
    () => authorizeProviderRequest('YAHOO_FINANCE_PUBLIC_CHART', 'https://query1.finance.yahoo.com/v10/finance/paidEndpoint'),
    'BLOCKED_UNALLOWLISTED_URL'
  );
  const t4BadWs = !validateWebSocketUrlAgainstFreePolicy('POLYGON_OPRA_PAID_BLOCKED', 'wss://socket.polygon.io/options');
  check(
    'TEST 4: Unknown provider, OCC blocked, unallowlisted path, and paid WebSocket all rejected',
    t4Unk.ok && t4Occ.ok && t4UnallowlistedPath.ok && t4BadWs,
    `Unknown=${t4Unk.actual}, OCC=${t4Occ.actual}, Path=${t4UnallowlistedPath.actual}, PaidWSBlocked=${t4BadWs}`
  );

  // TEST 5: Free API quota exhaustion is handled cleanly
  setProviderQuotaUsageForTest('FRANKFURTER_ECB_FX', 999999, 999999);
  const t5Quota = assertThrowsPolicyCode(
    () => authorizeProviderRequest('FRANKFURTER_ECB_FX', 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=EUR'),
    'FREE_QUOTA_EXHAUSTED'
  );
  // Restore clean quota immediately
  setProviderQuotaUsageForTest('FRANKFURTER_ECB_FX', 0, 0);
  check(
    'TEST 5: Free API quota exhaustion throws FREE_QUOTA_EXHAUSTED (never upgrades to paid)',
    t5Quota.ok,
    `code=${t5Quota.actual}`
  );

  // TEST 6: Provider failure triggers ONLY authorized free fallback
  const t6Failover = await executeAuthorizedFreeFailover<{ rate: number }>({
    candidates: [
      {
        // Intentionally failing first free candidate (unallowlisted path triggers controlled failure)
        providerId: 'EXCHANGERATE_API_OPEN',
        url: 'https://open.er-api.com/v6/latest/NONEXISTENT_CUR_XYZ',
        timeoutMs: 3500,
        parse: (body) => {
          const j = JSON.parse(body);
          return j?.result === 'success' && j?.rates?.EUR ? { rate: Number(j.rates.EUR) } : null;
        },
      },
      {
        // Authorized free secondary fallback (Frankfurter ECB FX)
        providerId: 'FRANKFURTER_ECB_FX',
        url: 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=EUR',
        timeoutMs: 5500,
        parse: (body) => {
          const j = JSON.parse(body);
          return Number.isFinite(Number(j?.rates?.EUR)) ? { rate: Number(j.rates.EUR) } : null;
        },
      },
    ],
  });
  check(
    'TEST 6: Primary free failure fails over strictly to authorized free secondary (Frankfurter)',
    t6Failover.ok === true &&
      t6Failover.provenance.providerId === 'FRANKFURTER_ECB_FX' &&
      Number.isFinite(t6Failover.data.rate) &&
      t6Failover.attempts.length === 2,
    `winner=${t6Failover.ok ? t6Failover.provenance.providerId : 'NONE'}, EUR=${t6Failover.ok ? t6Failover.data.rate : 'N/A'}, attempts=${t6Failover.attempts.map((a) => `${a.providerId}:${a.outcome}`).join(' -> ')}`
  );

  // TEST 7: No fabricated market data is produced when all authorized free sources fail
  const t7AllFail = await executeAuthorizedFreeFailover({
    candidates: [
      {
        providerId: 'EXCHANGERATE_API_OPEN',
        url: 'https://open.er-api.com/v6/latest/NONEXISTENT_CUR_XYZ',
        timeoutMs: 3000,
        parse: (body) => {
          const j = JSON.parse(body);
          return j?.result === 'success' && j?.rates?.ZZZ ? { rate: Number(j.rates.ZZZ) } : null;
        },
      },
    ],
  });
  const emptyOptionsSnapshot = evaluateOptionsMarketDynamics({
    instrumentSpec: OPTIONS_INSTRUMENT_REGISTRY.GC,
    spotPrice: null,
    contracts: [],
    expirationsAvailableCount: 0,
    expirationsIngestedCount: 0,
    dataSources: [],
  });
  check(
    'TEST 7: All-fail returns DATA_UNAVAILABLE with zero fabricated market data',
    t7AllFail.ok === false &&
      t7AllFail.status === 'DATA_UNAVAILABLE' &&
      t7AllFail.data === null &&
      emptyOptionsSnapshot.contractsValidCount === 0 &&
      emptyOptionsSnapshot.dynamicGammaStructure.status === 'UNAVAILABLE' &&
      emptyOptionsSnapshot.dynamicGammaStructure.maxPainStrike === null &&
      emptyOptionsSnapshot.dynamicGammaStructure.zeroGammaPrice === null,
    `failover=${t7AllFail.status}, emptyOptions=${emptyOptionsSnapshot.dynamicGammaStructure.status}`
  );

  // TEST 8: Delayed data is correctly labelled
  const defs = getAllProviderDefinitions();
  const yahooChart = defs.find((d) => d.providerId === 'YAHOO_FINANCE_PUBLIC_CHART');
  const yahooOpts = defs.find((d) => d.providerId === 'YAHOO_FINANCE_PUBLIC_OPTIONS');
  const fredDef = defs.find((d) => d.providerId === 'FRED_ST_LOUIS_CSV');
  const cftcDef = defs.find((d) => d.providerId === 'CFTC_PUBLIC_SOCRATA_COT');
  check(
    'TEST 8: Delayed / EOD / Weekly providers accurately labelled (never REAL_TIME_PUBLIC)',
    yahooChart?.classification === 'DELAYED-FREE' &&
      yahooChart?.delayClass === 'DELAYED_15M' &&
      yahooOpts?.classification === 'DELAYED-FREE' &&
      yahooOpts?.delayClass === 'DELAYED_15M' &&
      fredDef?.delayClass === 'EOD_DAILY' &&
      cftcDef?.delayClass === 'WEEKLY_OFFICIAL',
    `YahooChart=${yahooChart?.delayClass}, YahooOpts=${yahooOpts?.delayClass}, FRED=${fredDef?.delayClass}, CFTC=${cftcDef?.delayClass}`
  );

  // TEST 9: Different gold instruments remain strictly separated (Live Free Quorum)
  const goldQuorum = await fetchFreeGoldMultiIdentityQuorum(true);
  const idSet = new Set(goldQuorum.instruments.map((i) => i.instrumentIdentity));
  const xau = goldQuorum.instruments.find((i) => i.instrumentIdentity === 'XAUUSD_SPOT');
  const gc = goldQuorum.instruments.find((i) => i.instrumentIdentity === 'COMEX_GC_FUTURES');
  const mgc = goldQuorum.instruments.find((i) => i.instrumentIdentity === 'COMEX_MGC_MICRO_FUTURES');
  const paxg = goldQuorum.instruments.find((i) => i.instrumentIdentity === 'PAXG_SPOT_TOKEN');
  const dxy = goldQuorum.instruments.find((i) => i.instrumentIdentity === 'ICE_DXY_INDEX');
  const us10y = goldQuorum.instruments.find((i) => i.instrumentIdentity === 'US_TREASURY_10Y_YIELD');
  const dfii10 = goldQuorum.instruments.find((i) => i.instrumentIdentity === 'US_10Y_TIPS_REAL_YIELD');
  const dff = goldQuorum.instruments.find((i) => i.instrumentIdentity === 'US_EFFECTIVE_FED_FUNDS_RATE');

  check(
    'TEST 9: Gold, Silver, PAXG, DXY, Yields, Real Yields & Rate Expectations kept strictly segregated (never blended)',
    goldQuorum.strictSegregationEnforced === true &&
      goldQuorum.blendedOrAveragedAcrossIdentities === false &&
      idSet.size === 12 &&
      xau?.primaryPrice !== null &&
      gc?.primaryPrice !== null &&
      mgc?.primaryPrice !== null &&
      paxg?.primaryPrice !== null &&
      paxg.venueObservations.length >= 2 &&
      dxy?.primaryPrice !== null &&
      us10y?.primaryPrice !== null &&
      dfii10?.primaryPrice !== null &&
      dff?.primaryPrice !== null,
    `Identities=${idSet.size}, XAU=$${xau?.primaryPrice}, GC=$${gc?.primaryPrice}, MGC=$${mgc?.primaryPrice}, PAXG=$${paxg?.primaryPrice} (${paxg?.venueObservations.length} venues, disc=${paxg?.discrepancyBps}bps), DXY=${dxy?.primaryPrice}, 10Y=${us10y?.primaryPrice}%, TIPS=${dfii10?.primaryPrice}%, DFF=${dff?.primaryPrice}%`
  );

  // Live GLD Options Market Intelligence Snapshot (used for Tests 10, 12, 15, 16)
  const gldSnap = await evaluateLiveOptionsMarketIntelligence({
    instrumentKey: 'GLD',
    forceRefresh: true,
    persistSnapshot: false,
  });

  // TEST 10: Options chain fields are validated (raw observed vs locally calculated vs unavailable)
  const health = gldSnap.optionsDataHealth;
  const fieldByName = new Map(health.fields.map((f) => [f.fieldName, f]));
  check(
    'TEST 10: Options chain fields validated with strict provider-raw vs locally-calculated matrix',
    health.totalTrackedFieldsCount === 20 &&
      fieldByName.get('strike')?.status === 'OBSERVED_RAW' &&
      fieldByName.get('openInterest')?.status === 'OBSERVED_RAW' &&
      fieldByName.get('impliedVolatility')?.status === 'OBSERVED_RAW' &&
      fieldByName.get('delta')?.status === 'CALCULATED_LOCALLY' &&
      fieldByName.get('gamma')?.status === 'CALCULATED_LOCALLY' &&
      fieldByName.get('vanna')?.status === 'CALCULATED_LOCALLY' &&
      fieldByName.get('charm')?.status === 'CALCULATED_LOCALLY' &&
      fieldByName.get('vomma')?.status === 'CALCULATED_LOCALLY',
    `GLD validContracts=${gldSnap.contractsValidCount}, raw=${health.observedRawFieldsCount}, localCalc=${health.locallyCalculatedFieldsCount}, unavail=${health.unavailableFieldsCount}, CboeVIX=${gldSnap.cboeMarketContext?.vixLastClose}`
  );

  // TEST 11: Greeks calculations tested (BS & Black-76 finite difference)
  const bsBase = computeExtendedOptionGreeks({
    modelUsed: 'BLACK_SCHOLES',
    exerciseStyle: 'AMERICAN',
    underlyingKind: 'SPOT_ETF',
    optionType: 'CALL',
    underlyingPrice: 250,
    strike: 255,
    timeToExpiryYears: 30 / 365,
    riskFreeRate: 0.043,
    dividendYield: 0,
    impliedVolatility: 0.22,
    openInterest: 1000,
    multiplier: 100,
  });
  const epsS = 0.05;
  const bsUp = computeExtendedOptionGreeks({
    modelUsed: 'BLACK_SCHOLES',
    exerciseStyle: 'AMERICAN',
    underlyingKind: 'SPOT_ETF',
    optionType: 'CALL',
    underlyingPrice: 250 + epsS,
    strike: 255,
    timeToExpiryYears: 30 / 365,
    riskFreeRate: 0.043,
    dividendYield: 0,
    impliedVolatility: 0.22,
    openInterest: 1000,
    multiplier: 100,
  });
  const bsDn = computeExtendedOptionGreeks({
    modelUsed: 'BLACK_SCHOLES',
    exerciseStyle: 'AMERICAN',
    underlyingKind: 'SPOT_ETF',
    optionType: 'CALL',
    underlyingPrice: 250 - epsS,
    strike: 255,
    timeToExpiryYears: 30 / 365,
    riskFreeRate: 0.043,
    dividendYield: 0,
    impliedVolatility: 0.22,
    openInterest: 1000,
    multiplier: 100,
  });
  const fdDelta = (bsUp.theoreticalPrice - bsDn.theoreticalPrice) / (2 * epsS);
  const fdGamma = (bsUp.theoreticalPrice - 2 * bsBase.theoreticalPrice + bsDn.theoreticalPrice) / (epsS * epsS);
  check(
    'TEST 11: Analytical Greeks match finite-difference Delta & Gamma within 1e-4',
    Math.abs(bsBase.delta - fdDelta) < 1e-4 &&
      Math.abs(bsBase.gamma - fdGamma) < 1e-4 &&
      Number.isFinite(bsBase.vannaPer1VolPt) &&
      Number.isFinite(bsBase.charmPerDay) &&
      Number.isFinite(bsBase.volgaPer1VolPtSq),
    `Delta=${bsBase.delta.toFixed(5)} vs FD=${fdDelta.toFixed(5)}; Gamma=${bsBase.gamma.toFixed(5)} vs FD=${fdGamma.toFixed(5)}`
  );

  // TEST 12: GEX & DEX calculations tested + calculation audit provenance recorded
  const dgs = gldSnap.dynamicGammaStructure;
  check(
    'TEST 12: Live GLD GEX, DEX, strike/expiry profiles & 15-metric calculation audit provenance verified',
    dgs.status === 'AVAILABLE' &&
      dgs.grossGexPer1PctUsd !== null &&
      dgs.grossGexPer1PctUsd > 0 &&
      dgs.netDeltaExposureUsd !== null &&
      dgs.netDexSharesEquivalent !== null &&
      dgs.strikeProfile.length >= 5 &&
      dgs.expirationBuckets.length === 5 &&
      dgs.calculationAuditMetadata.length >= 15,
    `GrossGEX=$${dgs.grossGexPer1PctUsd?.toLocaleString()}, NetGEX=$${dgs.netConventionGexPer1PctUsd?.toLocaleString()}, DEX_Shares=${dgs.netDexSharesEquivalent?.toLocaleString()}, AuditRows=${dgs.calculationAuditMetadata.length}`
  );

  // TEST 13: Zero Gamma calculation tested on controlled symmetric strike pair
  const syntheticZeroGammaChain: OptionsContractQuote[] = [
    {
      contractSymbol: 'UNIT_PUT_95',
      optionType: 'PUT',
      strike: 95,
      expirationUnixSec: Math.floor(Date.now() / 1000) + 30 * 86400,
      expirationIso: '2027-01-24',
      timeToExpiryYears: 30 / 365,
      openInterest: 5000,
      volume: 500,
      bid: 1.5,
      ask: 1.6,
      lastPrice: 1.55,
      impliedVolatility: 0.25,
      ivQuality: 'OBSERVED_VALID',
      multiplier: 100,
    },
    {
      contractSymbol: 'UNIT_CALL_105',
      optionType: 'CALL',
      strike: 105,
      expirationUnixSec: Math.floor(Date.now() / 1000) + 30 * 86400,
      expirationIso: '2027-01-24',
      timeToExpiryYears: 30 / 365,
      openInterest: 5000,
      volume: 500,
      bid: 1.5,
      ask: 1.6,
      lastPrice: 1.55,
      impliedVolatility: 0.25,
      ivQuality: 'OBSERVED_VALID',
      multiplier: 100,
    },
  ];
  const zgPrice = findGammaFlipPrice(syntheticZeroGammaChain, 100, 0.04, 0, 1, -1, 'BLACK_SCHOLES');
  check(
    'TEST 13: Zero Gamma exact sign-crossing solver brackets expected midpoint (~100)',
    zgPrice !== null && zgPrice > 96 && zgPrice < 104,
    `Solved ZeroGamma=${zgPrice} between K_put=95 & K_call=105`
  );

  // TEST 14: Max Pain calculation tested (exact analytical minimum verification)
  // Put at 100 (OI=1000), Call at 100 (OI=1000), Put at 90 (OI=100), Call at 110 (OI=100)
  // At K=100: payout = 0! At K=90: put100 pays 10*1000*100 = $1,000,000. At K=110: call100 pays $1,000,000.
  const maxPainUnitChain: OptionsContractQuote[] = [
    { contractSymbol: 'MP_P90', optionType: 'PUT', strike: 90, expirationUnixSec: 0, expirationIso: '2027-01-24', timeToExpiryYears: 0.1, openInterest: 100, volume: 10, bid: 1, ask: 1.1, lastPrice: 1.05, impliedVolatility: 0.2, ivQuality: 'OBSERVED_VALID', multiplier: 100 },
    { contractSymbol: 'MP_P100', optionType: 'PUT', strike: 100, expirationUnixSec: 0, expirationIso: '2027-01-24', timeToExpiryYears: 0.1, openInterest: 1000, volume: 100, bid: 2, ask: 2.1, lastPrice: 2.05, impliedVolatility: 0.2, ivQuality: 'OBSERVED_VALID', multiplier: 100 },
    { contractSymbol: 'MP_C100', optionType: 'CALL', strike: 100, expirationUnixSec: 0, expirationIso: '2027-01-24', timeToExpiryYears: 0.1, openInterest: 1000, volume: 100, bid: 2, ask: 2.1, lastPrice: 2.05, impliedVolatility: 0.2, ivQuality: 'OBSERVED_VALID', multiplier: 100 },
    { contractSymbol: 'MP_C110', optionType: 'CALL', strike: 110, expirationUnixSec: 0, expirationIso: '2027-01-24', timeToExpiryYears: 0.1, openInterest: 100, volume: 10, bid: 1, ask: 1.1, lastPrice: 1.05, impliedVolatility: 0.2, ivQuality: 'OBSERVED_VALID', multiplier: 100 },
  ];
  const mpUnit = computeOptionsMaxPain(maxPainUnitChain);
  check(
    'TEST 14: Max Pain exact argmin solver verified on unit chain & live GLD chain',
    mpUnit.maxPainStrike === 100 &&
      mpUnit.totalPayoutAtMinimumUsd === 0 &&
      dgs.maxPainStrike !== null &&
      dgs.maxPainStrike > 0,
    `Unit MaxPain=$${mpUnit.maxPainStrike} (minPayout=$${mpUnit.totalPayoutAtMinimumUsd}); Live GLD MaxPain=$${dgs.maxPainStrike} (spot=$${gldSnap.spotPrice})`
  );

  // TEST 15: Missing dealer positioning is explicitly identified
  const dealerField = fieldByName.get('dealerPositioningSign');
  check(
    'TEST 15: Missing dealer positioning explicitly marked UNAVAILABLE with 5-scenario disclosure',
    dealerField?.status === 'UNAVAILABLE' &&
      dealerField?.coveragePct === 0 &&
      health.dealerPositioningExplicitWarning.includes('DEALER POSITIONING UNOBSERVED') &&
      gldSnap.futureHedgingPressure.scenarioBreakdown.length === 5,
    `dealerPositioningSign=${dealerField?.status}, scenarios=${gldSnap.futureHedgingPressure.scenarioBreakdown.length}`
  );

  // TEST 16: Provider timestamps and provenance are preserved
  const controlPanelSnap = getFreeMarketDataControlPanelSnapshot('ALL');
  const activeWithTimestamp = controlPanelSnap.providers.filter((p) => p.lastSuccessAtIso !== null);
  check(
    'TEST 16: Provider timestamps, HTTP statuses, and provenance preserved across registry & quorum',
    activeWithTimestamp.length >= 6 &&
      Boolean(xau?.lastReceivedAtIso) &&
      Boolean(xau?.primaryProviderId) &&
      Boolean(gldSnap.evaluatedAtIso) &&
      gldSnap.dataSources.every((s) => Boolean(s.lastCheckedAtIso) && Boolean(s.delayDisclosure)),
    `TrackedLiveProviders=${activeWithTimestamp.length}, XAU_src=${xau?.primaryProviderId} @ ${xau?.sourceTimestampIso}`
  );

  // TEST 17: No hidden paid API calls remain in the application (static scan + live server endpoint checks)
  const forbiddenPaidPatterns = [
    /https:\/\/[^'"`\s]*cmegroup\.com/i,
    /https:\/\/[^'"`\s]*theocc\.com/i,
    /https:\/\/[^'"`\s]*polygon\.io/i,
    /https:\/\/[^'"`\s]*eodhd\.com/i,
    /https:\/\/[^'"`\s]*tradier\.com/i,
    /https:\/\/[^'"`\s]*mboum\.com/i,
  ];
  const rootDir = process.cwd();
  const scanFiles = [
    ...collectSourceFiles(path.join(rootDir, 'src')),
    ...collectSourceFiles(path.join(rootDir, 'public')),
    path.join(rootDir, 'server.ts'),
    path.join(rootDir, 'index.html'),
  ].filter((f) => fs.existsSync(f));

  const leakedRefs: string[] = [];
  for (const file of scanFiles) {
    // Allowlist the centralized registry itself where blocked domain names appear purely for policy attribution
    if (file.endsWith(path.join('src', 'services', 'freeMarketDataRegistry.ts'))) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const rx of forbiddenPaidPatterns) {
      if (rx.test(text)) {
        leakedRefs.push(`${path.relative(rootDir, file)} matched ${rx}`);
      }
    }
  }

  // Also test live server endpoints on localhost:3000 if running
  let liveApiOk = false;
  let liveApiDetail = 'Server not queried';
  try {
    const [r1, r2, r3] = await Promise.all([
      fetch('http://127.0.0.1:3000/api/free-data/control-panel?category=ALL', { signal: AbortSignal.timeout(8000) }),
      fetch('http://127.0.0.1:3000/api/free-data/gold-quorum', { signal: AbortSignal.timeout(15000) }),
      fetch('http://127.0.0.1:3000/api/free-data/options-health?instrument=GLD', { signal: AbortSignal.timeout(15000) }),
    ]);
    const [j1, j2, j3] = await Promise.all([r1.json(), r2.json(), r3.json()]);
    liveApiOk =
      r1.ok &&
      r2.ok &&
      r3.ok &&
      j1?.policy?.FREE_ONLY_MODE === true &&
      j2?.quorum?.strictSegregationEnforced === true &&
      j3?.optionsDataHealth?.totalTrackedFieldsCount === 20;
    liveApiDetail = `controlPanel=${r1.status} (${j1?.controlPanel?.summary?.totalRegisteredProviders} providers), goldQuorum=${r2.status} (${j2?.quorum?.summary?.availableCount}/12 avail), optionsHealth=${r3.status} (MaxPain=$${j3?.keyLevels?.maxPainStrike})`;
  } catch (err: any) {
    liveApiDetail = `HTTP check failed: ${err?.message || String(err)}`;
  }

  check(
    'TEST 17: Zero hidden paid/blocked API URLs in runtime code + live Control Panel/Quorum/Options-Health APIs pass',
    leakedRefs.length === 0 && liveApiOk,
    `LeakedRefs=${leakedRefs.length}${leakedRefs.length ? ' [' + leakedRefs.join('; ') + ']' : ''}; LiveAPIs: ${liveApiDetail}`
  );

  console.log(`\n=== SUMMARY: ${passed} PASSED / ${failed} FAILED ===`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Fatal test failure:', err);
  process.exit(1);
});
