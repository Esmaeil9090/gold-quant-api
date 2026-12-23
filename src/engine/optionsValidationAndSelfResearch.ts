/**
 * @file src/engine/optionsValidationAndSelfResearch.ts
 * @description Causal Historical Out-of-Sample Validation (MODEL A / B / C / D Ablation)
 * and Isolated Self-Research Engine for GDF Options Market Mathematical Intelligence.
 *
 * Strictly enforces:
 * - Zero synthetic market data for validation: uses only aligned real CFTC Official
 *   Combined-minus-Futures Options-Only positioning + real Yahoo Finance 2-year daily OHLCV.
 * - Zero look-ahead bias: every CFTC Tuesday-close observation is strictly gated by its
 *   Friday 15:30 ET (20:30 UTC) publication timestamp before measuring forward 5-day outcomes.
 * - Strict expanding-window causal estimation (Ridge OLS + causal z-standardization).
 * - Strict promotion gate: never claims superiority unless statistically verified OOS.
 */

import type {
  CftcOptionsOnlyPositioningRecord,
  OptionsCapabilityMaturity,
  OptionsHistoricalValidationReport,
  OptionsSelfResearchCandidate,
  OptionsSelfResearchReport,
  OptionsValidationModelMetrics,
} from '../contracts/optionsIntelligenceContracts.js';
import {
  fetchCftcOptionsOnlyPositioningHistory,
  fetchYahooHistoricalDailyBars,
  type HistoricalDailyBar,
} from '../services/optionsMarketDataAcquisition.js';

interface AlignedWeeklyObservation {
  reportDateIso: string;
  effectivePublicationDateIso: string;
  entryBarDateIso: string;
  exitBarDateIso: string;
  // Causal predictors (all known <= Friday close)
  lagRet5dPct: number;
  lagRv20dPct: number;
  lagLogIlliq: number;
  optOiSharePct: number;
  dealerOptNetPct: number;
  deltaDealerOptNetPct: number;
  ofImbalance5d: number;
  // Strictly forward outcomes (strictly AFTER publication)
  forwardRet5dPct: number;
  forwardRv5dPct: number;
  forwardIlliqChange: number;
  isElevatedVolPrior: boolean;
  isElevatedVolForward: boolean;
}

function round2(v: number): number {
  return Number.isFinite(v) ? parseFloat(v.toFixed(2)) : 0;
}

function round4(v: number): number {
  return Number.isFinite(v) ? parseFloat(v.toFixed(4)) : 0;
}

function mean(arr: number[]): number {
  if (arr.length === 0) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function stdDev(arr: number[]): number {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  const v = arr.reduce((a, b) => a + (b - m) * (b - m), 0) / (arr.length - 1);
  return Math.sqrt(Math.max(0, v));
}

function pearsonCorr(x: number[], y: number[]): number {
  if (x.length !== y.length || x.length < 3) return 0;
  const mx = mean(x);
  const my = mean(y);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < x.length; i++) {
    const a = x[i] - mx;
    const b = y[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  const denom = Math.sqrt(dx * dy);
  return denom > 1e-12 ? num / denom : 0;
}

function spearmanRankCorr(x: number[], y: number[]): number {
  if (x.length !== y.length || x.length < 3) return 0;
  const rank = (arr: number[]): number[] => {
    const idx = arr.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
    const r = new Array<number>(arr.length);
    for (let k = 0; k < idx.length; k++) r[idx[k].i] = k + 1;
    return r;
  };
  return pearsonCorr(rank(x), rank(y));
}

/**
 * Solves linear system A * x = b via Gaussian elimination with partial pivoting.
 */
function solveLinearSystem(A: number[][], b: number[]): number[] | null {
  const n = A.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > maxAbs) {
        maxAbs = Math.abs(M[r][col]);
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-12) return null;
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }
    const diag = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= diag;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let c = col; c <= n; c++) {
        M[r][c] -= factor * M[col][c];
      }
    }
  }
  return M.map((row) => row[n]);
}

/**
 * Fits standardized Ridge OLS strictly on training window (X_train, y_train)
 * and predicts y_hat + residual std s_hat on single causal test feature vector x_test.
 */
function fitPredictCausalRidge(
  xTrainRaw: number[][],
  yTrain: number[],
  xTestRaw: number[],
  lambda: number = 3.0
): { pred: number; trainResidStd: number } {
  const n = xTrainRaw.length;
  const p = xTestRaw.length;
  if (n < p + 4) {
    return { pred: mean(yTrain), trainResidStd: Math.max(0.5, stdDev(yTrain)) };
  }

  // Causal z-score standardization on training window only
  const means = new Array<number>(p).fill(0);
  const stds = new Array<number>(p).fill(1);
  for (let j = 0; j < p; j++) {
    const col = xTrainRaw.map((row) => row[j]);
    means[j] = mean(col);
    const sd = stdDev(col);
    stds[j] = sd > 1e-8 ? sd : 1;
  }

  // Design matrix with unpenalized intercept in column 0
  const dim = p + 1;
  const XtX: number[][] = Array.from({ length: dim }, () => new Array<number>(dim).fill(0));
  const Xty: number[] = new Array<number>(dim).fill(0);

  const zRows: number[][] = new Array(n);
  for (let i = 0; i < n; i++) {
    const z = new Array<number>(dim);
    z[0] = 1;
    for (let j = 0; j < p; j++) {
      z[j + 1] = Math.max(-5, Math.min(5, (xTrainRaw[i][j] - means[j]) / stds[j]));
    }
    zRows[i] = z;
    const yi = yTrain[i];
    for (let a = 0; a < dim; a++) {
      Xty[a] += z[a] * yi;
      for (let b = 0; b < dim; b++) {
        XtX[a][b] += z[a] * z[b];
      }
    }
  }

  // Ridge penalty on non-intercept coefficients (j = 1..p)
  for (let j = 1; j < dim; j++) {
    XtX[j][j] += lambda;
  }

  const beta = solveLinearSystem(XtX, Xty);
  if (!beta) {
    return { pred: mean(yTrain), trainResidStd: Math.max(0.5, stdDev(yTrain)) };
  }

  let sse = 0;
  for (let i = 0; i < n; i++) {
    let yh = 0;
    for (let a = 0; a < dim; a++) yh += zRows[i][a] * beta[a];
    const e = yTrain[i] - yh;
    sse += e * e;
  }
  const trainResidStd = Math.sqrt(Math.max(1e-6, sse / Math.max(1, n - dim)));

  const zTest = new Array<number>(dim);
  zTest[0] = 1;
  for (let j = 0; j < p; j++) {
    zTest[j + 1] = Math.max(-5, Math.min(5, (xTestRaw[j] - means[j]) / stds[j]));
  }
  let pred = 0;
  for (let a = 0; a < dim; a++) pred += zTest[a] * beta[a];

  return { pred: Number.isFinite(pred) ? pred : mean(yTrain), trainResidStd };
}

/**
 * Computes Newey-West HAC Diebold-Mariano t-statistic comparing Model M against Baseline A.
 * Positive DM t => Model M has LOWER squared error than Model A!
 */
function computeDieboldMarianoTStat(errorsBaselineA: number[], errorsCandidateM: number[]): number | null {
  const n = Math.min(errorsBaselineA.length, errorsCandidateM.length);
  if (n < 15) return null;
  const d: number[] = [];
  for (let i = 0; i < n; i++) {
    d.push(errorsBaselineA[i] * errorsBaselineA[i] - errorsCandidateM[i] * errorsCandidateM[i]);
  }
  const dBar = mean(d);
  let gamma0 = 0;
  for (let i = 0; i < n; i++) gamma0 += (d[i] - dBar) * (d[i] - dBar);
  gamma0 /= n;

  // Lag-1 Bartlett Newey-West adjustment (appropriate for weekly non-overlapping 5-day horizon)
  let gamma1 = 0;
  for (let i = 1; i < n; i++) gamma1 += (d[i] - dBar) * (d[i - 1] - dBar);
  gamma1 /= n;

  const longRunVar = Math.max(1e-12, gamma0 + 2 * 0.5 * gamma1);
  const se = Math.sqrt(longRunVar / n);
  const tStat = dBar / se;
  return Number.isFinite(tStat) ? round4(tStat) : null;
}

/**
 * Aligns weekly CFTC official Options-Only records with real daily OHLCV bars,
 * strictly enforcing Friday 15:30 ET release cutoff before measuring forward outcomes.
 */
export function buildCausalAlignedWeeklyPanel(
  cftcRecords: CftcOptionsOnlyPositioningRecord[],
  dailyBars: HistoricalDailyBar[]
): AlignedWeeklyObservation[] {
  if (cftcRecords.length < 15 || dailyBars.length < 60) return [];

  const bars = [...dailyBars].sort((a, b) => a.timestampMs - b.timestampMs);
  const obs: AlignedWeeklyObservation[] = [];

  const computeDailyAmihud = (bar: HistoricalDailyBar): number => {
    const absRet = Math.abs(Math.log(Math.max(1e-6, bar.close) / Math.max(1e-6, bar.open)));
    const dollarVol = Math.max(1e5, bar.close * Math.max(1, bar.volume));
    return (absRet / dollarVol) * 1e9;
  };

  for (let k = 1; k < cftcRecords.length; k++) {
    const rec = cftcRecords[k];
    const prevRec = cftcRecords[k - 1];
    const pubDateStr = rec.effectivePublicationDateIso.slice(0, 10); // Friday YYYY-MM-DD

    // Find the first trading bar on or after publication Friday close (entry price at/after release!)
    const entryIdx = bars.findIndex((b) => b.dateIso >= pubDateStr);
    if (entryIdx < 21 || entryIdx + 5 >= bars.length) continue;

    // Strictly verify entry bar date >= Friday publication date > Tuesday report date
    if (bars[entryIdx].dateIso <= rec.reportDateIso) continue;

    const entryBar = bars[entryIdx];
    const exitBar = bars[entryIdx + 5];

    // Causal lookback predictors (strictly <= entryIdx)
    const lagRet5dPct = Math.log(entryBar.close / bars[entryIdx - 5].close) * 100;

    const rv20Rets: number[] = [];
    for (let j = entryIdx - 19; j <= entryIdx; j++) {
      rv20Rets.push(Math.log(bars[j].close / bars[j - 1].close));
    }
    const lagRv20dPct = stdDev(rv20Rets) * Math.sqrt(252) * 100;

    // 5-day prior Amihud illiquidity & OHLCV order-flow imbalance proxy
    let priorIlliqSum = 0;
    let priorBuyVol = 0;
    let priorTotVol = 0;
    for (let j = entryIdx - 4; j <= entryIdx; j++) {
      const b = bars[j];
      priorIlliqSum += computeDailyAmihud(b);
      const span = Math.max(1e-6, b.high - b.low);
      const bodyFrac = Math.max(-1, Math.min(1, (b.close - b.open) / span));
      const v = Math.max(1, b.volume);
      priorBuyVol += v * (0.5 + 0.45 * bodyFrac);
      priorTotVol += v;
    }
    const priorIlliqAvg = priorIlliqSum / 5;
    const lagLogIlliq = Math.log(1 + priorIlliqAvg);
    const ofImbalance5d = priorTotVol > 0 ? (2 * priorBuyVol - priorTotVol) / priorTotVol : 0;

    // Strictly forward 5-day outcomes (entryIdx+1 .. entryIdx+5)
    const forwardRet5dPct = Math.log(exitBar.close / entryBar.close) * 100;
    const fwdRets: number[] = [];
    let fwdIlliqSum = 0;
    for (let j = entryIdx + 1; j <= entryIdx + 5; j++) {
      fwdRets.push(Math.log(bars[j].close / bars[j - 1].close));
      fwdIlliqSum += computeDailyAmihud(bars[j]);
    }
    const forwardRv5dPct = stdDev(fwdRets) * Math.sqrt(252) * 100;
    const forwardIlliqChange = Math.log(1 + fwdIlliqSum / 5) - lagLogIlliq;

    obs.push({
      reportDateIso: rec.reportDateIso,
      effectivePublicationDateIso: rec.effectivePublicationDateIso,
      entryBarDateIso: entryBar.dateIso,
      exitBarDateIso: exitBar.dateIso,
      lagRet5dPct,
      lagRv20dPct,
      lagLogIlliq,
      optOiSharePct: rec.optionsShareOfTotalOiPct,
      dealerOptNetPct: rec.dealerOptionsNetPctOfOptionsOi,
      deltaDealerOptNetPct: rec.dealerOptionsNetPctOfOptionsOi - prevRec.dealerOptionsNetPctOfOptionsOi,
      ofImbalance5d,
      forwardRet5dPct,
      forwardRv5dPct,
      forwardIlliqChange,
      isElevatedVolPrior: false,
      isElevatedVolForward: false,
    });
  }

  // Assign causal expanding-median volatility regime flags (zero look-ahead)
  for (let i = 0; i < obs.length; i++) {
    const histRvs = obs.slice(0, i + 1).map((o) => o.lagRv20dPct).sort((a, b) => a - b);
    const medRv = histRvs[Math.floor(histRvs.length / 2)] || 15;
    obs[i].isElevatedVolPrior = obs[i].lagRv20dPct > medRv;
    obs[i].isElevatedVolForward = obs[i].forwardRv5dPct > medRv;
  }

  return obs;
}

interface ModelEvalInternal {
  metrics: OptionsValidationModelMetrics;
  oosErrors: number[];
  oosPreds: number[];
  oosActuals: number[];
  oosDates: string[];
  oosResidStds: number[];
}

function evaluateCausalModelVariant(params: {
  modelId: OptionsValidationModelMetrics['modelId'];
  modelLabel: string;
  panel: AlignedWeeklyObservation[];
  warmupCount: number;
  featureExtractor: (o: AlignedWeeklyObservation) => number[];
  hedgeSignalExtractor: (o: AlignedWeeklyObservation) => number;
  baselineAErrors?: number[];
  lambda?: number;
}): ModelEvalInternal {
  const { panel, warmupCount, featureExtractor, hedgeSignalExtractor, lambda = 4.0 } = params;
  const oosErrors: number[] = [];
  const oosPreds: number[] = [];
  const oosActuals: number[] = [];
  const oosDates: string[] = [];
  const oosResidStds: number[] = [];

  const oosVolPreds: number[] = [];
  const oosVolActuals: number[] = [];
  const oosIlliqPreds: number[] = [];
  const oosIlliqActuals: number[] = [];
  const hedgeSignals: number[] = [];

  let dirHits = 0;
  let regimeHits = 0;
  let covered90 = 0;
  let sumNll = 0;
  const calmSqErrs: number[] = [];
  const highVolSqErrs: number[] = [];

  const allX = panel.map(featureExtractor);
  const allYRet = panel.map((o) => o.forwardRet5dPct);
  const allYVol = panel.map((o) => o.forwardRv5dPct);
  const allYIlliq = panel.map((o) => o.forwardIlliqChange);
  const paramCount = allX[0].length + 1;

  for (let t = warmupCount; t < panel.length; t++) {
    const xTrain = allX.slice(0, t);
    const xTest = allX[t];
    const obs = panel[t];

    const retRes = fitPredictCausalRidge(xTrain, allYRet.slice(0, t), xTest, lambda);
    const volRes = fitPredictCausalRidge(xTrain, allYVol.slice(0, t), xTest, lambda);
    const illiqRes = fitPredictCausalRidge(xTrain, allYIlliq.slice(0, t), xTest, lambda);

    const actualRet = obs.forwardRet5dPct;
    const err = actualRet - retRes.pred;
    const sigma = Math.max(0.25, retRes.trainResidStd);

    oosErrors.push(err);
    oosPreds.push(retRes.pred);
    oosActuals.push(actualRet);
    oosDates.push(obs.entryBarDateIso);
    oosResidStds.push(sigma);

    oosVolPreds.push(Math.max(1, volRes.pred));
    oosVolActuals.push(obs.forwardRv5dPct);
    oosIlliqPreds.push(illiqRes.pred);
    oosIlliqActuals.push(obs.forwardIlliqChange);
    hedgeSignals.push(hedgeSignalExtractor(obs));

    if ((retRes.pred >= 0 && actualRet >= 0) || (retRes.pred < 0 && actualRet < 0)) {
      dirHits++;
    }

    // Causal prior-median volatility threshold for regime detection
    const priorVols = allYVol.slice(0, t).sort((a, b) => a - b);
    const medVol = priorVols[Math.floor(priorVols.length / 2)] || 15;
    const predHighVol = volRes.pred > medVol;
    if (predHighVol === obs.isElevatedVolForward) regimeHits++;

    if (Math.abs(err) <= 1.645 * sigma) covered90++;
    sumNll += 0.5 * Math.log(2 * Math.PI * sigma * sigma) + (err * err) / (2 * sigma * sigma);

    if (obs.isElevatedVolPrior) highVolSqErrs.push(err * err);
    else calmSqErrs.push(err * err);
  }

  const nOos = oosErrors.length;
  const returnRmsePct = Math.sqrt(mean(oosErrors.map((e) => e * e)));
  const volErrs = oosVolActuals.map((v, i) => v - oosVolPreds[i]);
  const volatilityRmsePct = Math.sqrt(mean(volErrs.map((e) => e * e)));
  const bic = 2 * sumNll + paramCount * Math.log(Math.max(2, nOos));

  const dmT =
    params.baselineAErrors && params.modelId !== 'MODEL_A'
      ? computeDieboldMarianoTStat(params.baselineAErrors, oosErrors)
      : null;

  const beatsAStatistically =
    dmT !== null && dmT > 1.645 && nOos >= 40;

  const maturityStage: OptionsCapabilityMaturity =
    params.modelId === 'MODEL_A'
      ? 'OPERATIONAL_WITH_VERIFIED_DATA'
      : beatsAStatistically
      ? 'VALIDATED_FOR_PRODUCTION_CONSIDERATION'
      : 'RESEARCH_ONLY';

  return {
    metrics: {
      modelId: params.modelId,
      modelLabel: params.modelLabel,
      observationsEvaluated: nOos,
      directionalAccuracyPct: round2((dirHits / Math.max(1, nOos)) * 100),
      returnRmsePct: round4(returnRmsePct),
      volatilityRmsePct: round4(volatilityRmsePct),
      expectedVsRealizedCorr: round4(pearsonCorr(oosPreds, oosActuals)),
      regimeDetectionHitRatePct: round2((regimeHits / Math.max(1, nOos)) * 100),
      liquidityChangePredictionCorr: round4(pearsonCorr(oosIlliqPreds, oosIlliqActuals)),
      hedgingPressureAlignmentIc: round4(spearmanRankCorr(hedgeSignals, oosActuals)),
      confidenceCalibration90Pct: round2((covered90 / Math.max(1, nOos)) * 100),
      gaussianNll: round2(sumNll),
      bic: round2(bic),
      dieboldMarianoTStatVsModelA: dmT,
      calmRegimeRmsePct: calmSqErrs.length >= 5 ? round4(Math.sqrt(mean(calmSqErrs))) : null,
      elevatedVolRegimeRmsePct: highVolSqErrs.length >= 5 ? round4(Math.sqrt(mean(highVolSqErrs))) : null,
      maturityStage,
    },
    oosErrors,
    oosPreds,
    oosActuals,
    oosDates,
    oosResidStds,
  };
}

/**
 * Isolated Self-Research Engine:
 * - Tracks OOS residuals & systematic bias
 * - Runs Brownian-Bridge CUSUM structural change-point test
 * - Compares 3 isolated candidate model parameterizations via BIC & Log Bayes Factor
 * - Enforces strict non-autonomous promotion gate
 */
function runIsolatedSelfResearch(params: {
  panel: AlignedWeeklyObservation[];
  warmupCount: number;
  modelA: ModelEvalInternal;
  modelC: ModelEvalInternal;
  modelD: ModelEvalInternal;
}): OptionsSelfResearchReport {
  const { panel, warmupCount, modelA, modelC, modelD } = params;
  const evaluatedAtIso = new Date().toISOString();
  const resids = modelC.oosErrors;
  const n = resids.length;

  const mResid = n > 0 ? mean(resids) : null;
  const sdResid = n > 2 ? stdDev(resids) : 1;
  const biasTStat = mResid !== null && sdResid > 1e-8 ? Math.abs(mResid) / (sdResid / Math.sqrt(n)) : 0;
  const systematicBiasDetected = n >= 20 && biasTStat > 1.96;

  // CUSUM structural change-point test on centered standardized residuals:
  // B_k = (1 / sqrt(n)) * sum_{i=1..k} (e_i - mean(e)) / sd(e); 5% Brownian bridge critical value ≈ 1.36
  let cusumMax = 0;
  let changeIdx = -1;
  if (n >= 20 && sdResid > 1e-8 && mResid !== null) {
    let running = 0;
    for (let i = 0; i < n; i++) {
      running += (resids[i] - mResid) / sdResid;
      const stat = Math.abs(running) / Math.sqrt(n);
      if (stat > cusumMax) {
        cusumMax = stat;
        changeIdx = i;
      }
    }
  }
  const structuralChangePointDetected = n >= 20 && cusumMax > 1.36;
  const changePointDateIso =
    structuralChangePointDetected && changeIdx >= 0 ? modelC.oosDates[changeIdx] ?? null : null;

  // 3 Isolated Candidate Parameterizations compared via BIC & Log Bayes Factor vs Model A
  const candSpecs: {
    id: string;
    desc: string;
    assumptions: string;
    extractor: (o: AlignedWeeklyObservation) => number[];
    lambda: number;
  }[] = [
    {
      id: 'CAND_1_LINEAR_CFTC_OPTIONS',
      desc: 'Linear CFTC Options-Only Dealer Positioning + OI Share (High Shrinkage λ=8)',
      assumptions: 'Linear hedging impulse proportional to official weekly CFTC dealer options net %.',
      extractor: (o) => [o.lagRet5dPct, o.lagRv20dPct, o.lagLogIlliq, o.optOiSharePct, o.dealerOptNetPct],
      lambda: 8.0,
    },
    {
      id: 'CAND_2_NONLINEAR_VOL_CONVEXITY',
      desc: 'Nonlinear Volatility-Coupled Options Convexity (Options OI × RV + Momentum, λ=6)',
      assumptions: 'Options hedging feedback intensifies nonlinearly in elevated volatility regimes.',
      extractor: (o) => [
        o.lagRet5dPct,
        o.lagRv20dPct,
        o.lagLogIlliq,
        o.dealerOptNetPct,
        o.deltaDealerOptNetPct,
        o.optOiSharePct * o.lagRv20dPct * 0.01,
      ],
      lambda: 6.0,
    },
    {
      id: 'CAND_3_LIQUIDITY_SCALED_HEDGING',
      desc: 'Liquidity-Scaled Hedging Impact + Order-Flow Alignment (λ=8)',
      assumptions: 'Identical dealer positioning creates larger impact when underlying Amihud illiquidity is high.',
      extractor: (o) => [
        o.lagRet5dPct,
        o.lagRv20dPct,
        o.lagLogIlliq,
        o.dealerOptNetPct * (1 + o.lagLogIlliq),
        o.dealerOptNetPct * o.ofImbalance5d,
      ],
      lambda: 8.0,
    },
  ];

  const candidateModelComparisons: OptionsSelfResearchCandidate[] = candSpecs.map((cs) => {
    const ev = evaluateCausalModelVariant({
      modelId: 'MODEL_C',
      modelLabel: cs.desc,
      panel,
      warmupCount,
      featureExtractor: cs.extractor,
      hedgeSignalExtractor: (o) => o.dealerOptNetPct,
      baselineAErrors: modelA.oosErrors,
      lambda: cs.lambda,
    });
    // Schwarz-Kass approximation: log(BF_10) ≈ -0.5 * (BIC_candidate - BIC_baseline)
    const logBf = round2(-0.5 * (ev.metrics.bic - modelA.metrics.bic));
    const beatsBaselineOos =
      ev.metrics.returnRmsePct < modelA.metrics.returnRmsePct &&
      (ev.metrics.dieboldMarianoTStatVsModelA ?? 0) > 1.0 &&
      logBf > 0;

    return {
      candidateId: cs.id,
      descriptionEn: cs.desc,
      parameterAssumptions: cs.assumptions,
      oosRmse: ev.metrics.returnRmsePct,
      bic: ev.metrics.bic,
      logBayesFactorVsBaseline: logBf,
      beatsBaselineOos,
      isolatedExperimentStatus: beatsBaselineOos
        ? 'CANDIDATE_FOR_REVIEW'
        : ev.metrics.returnRmsePct > modelA.metrics.returnRmsePct * 1.02
        ? 'REJECTED_OOS'
        : 'ISOLATED_RESEARCH_ONLY',
    };
  });

  const bestImproved =
    (modelC.metrics.returnRmsePct < modelA.metrics.returnRmsePct &&
      (modelC.metrics.dieboldMarianoTStatVsModelA ?? 0) > 1.645 &&
      modelC.metrics.bic < modelA.metrics.bic) ||
    (modelD.metrics.returnRmsePct < modelA.metrics.returnRmsePct &&
      (modelD.metrics.dieboldMarianoTStatVsModelA ?? 0) > 1.645 &&
      modelD.metrics.bic < modelA.metrics.bic);

  const promotionGateDecision: OptionsSelfResearchReport['promotionGateDecision'] =
    bestImproved && n >= 40 ? 'RECOMMEND_CONTROLLED_REVIEW' : 'HOLD_RESEARCH_ONLY';

  return {
    evaluatedAtIso,
    sampleSizeObservations: n,
    meanResidual: mResid !== null ? round4(mResid) : null,
    systematicBiasDetected,
    cusumMaxStat: n >= 20 ? round4(cusumMax) : null,
    structuralChangePointDetected,
    changePointDateIso,
    missingVariableDiagnostics: [
      'Unobserved exact dealer strike-by-strike inventory sign (public OI & weekly CFTC aggregate cannot prove intraday strike sign).',
      'Direct COMEX GC / CME NQ intraday strike-level options chains unavailable on free public feeds (requires licensed CME feed).',
      'Weekly CFTC Tuesday-to-Friday publication lag introduces a 3-day information delay relative to intraday dealer hedging.',
    ],
    candidateModelComparisons,
    promotionGateDecision,
    recommendationEn:
      promotionGateDecision === 'RECOMMEND_CONTROLLED_REVIEW'
        ? 'An expanded options-intelligence variant demonstrated statistically significant causal OOS improvement (DM t > 1.645 & lower BIC). Eligible for human-gated dual-control review; production forecasts remain untouched.'
        : 'HOLD_RESEARCH_ONLY: Expanded options models did NOT clear the strict statistical promotion threshold (RMSE improvement + lower BIC + DM t > 1.645) over Baseline Model A on the 2-year weekly CFTC+OHLCV panel. Retain in parallel research mode and continue archiving daily live strike-level snapshots.',
  };
}

/**
 * Pure deterministic evaluator for Model A / B / C / D causal ablation on aligned real history.
 */
export function evaluateOptionsHistoricalValidationOnSeries(params: {
  instrumentKey: 'GC' | 'NQ';
  underlyingSymbol: string;
  cftcContractCode: string;
  cftcRecords: CftcOptionsOnlyPositioningRecord[];
  dailyBars: HistoricalDailyBar[];
}): OptionsHistoricalValidationReport {
  const evaluatedAtIso = new Date().toISOString();
  const panel = buildCausalAlignedWeeklyPanel(params.cftcRecords, params.dailyBars);
  const warmupCount = 35;

  if (panel.length < warmupCount + 15) {
    return {
      instrumentKey: params.instrumentKey,
      underlyingSymbol: params.underlyingSymbol,
      cftcContractCode: params.cftcContractCode,
      evaluatedAtIso,
      dataProvenanceEn: `Real CFTC Official COT (${params.cftcContractCode}) + Yahoo Finance Daily OHLCV (${params.underlyingSymbol}).`,
      lookAheadBiasProtectionEn:
        'Every CFTC Tuesday report is strictly gated by Friday 15:30 ET release before measuring forward 5-day outcomes.',
      sampleStartIso: panel[0]?.reportDateIso ?? null,
      sampleEndIso: panel[panel.length - 1]?.reportDateIso ?? null,
      totalAlignedWeeklyObservations: panel.length,
      outOfSampleObservations: Math.max(0, panel.length - warmupCount),
      status: panel.length === 0 ? 'DATA_UNAVAILABLE' : 'INSUFFICIENT_HISTORICAL_DATA',
      models: [],
      ablationSummaryEn: `Insufficient aligned historical weekly observations (${panel.length} < ${warmupCount + 15}) to run strict causal OOS ablation.`,
      statisticalImprovementOverModelA: false,
      selfResearch: {
        evaluatedAtIso,
        sampleSizeObservations: 0,
        meanResidual: null,
        systematicBiasDetected: false,
        cusumMaxStat: null,
        structuralChangePointDetected: false,
        changePointDateIso: null,
        missingVariableDiagnostics: ['Insufficient aligned historical sample size.'],
        candidateModelComparisons: [],
        promotionGateDecision: 'HOLD_RESEARCH_ONLY',
        recommendationEn: 'HOLD_RESEARCH_ONLY: awaiting sufficient historical panel depth.',
      },
    };
  }

  // MODEL A: Existing GDF Baseline (causal lag return + realized vol + Amihud illiquidity)
  const modelA = evaluateCausalModelVariant({
    modelId: 'MODEL_A',
    modelLabel: 'MODEL A — Existing GDF Baseline (Price/Vol/Liquidity Only)',
    panel,
    warmupCount,
    featureExtractor: (o) => [o.lagRet5dPct, o.lagRv20dPct, o.lagLogIlliq],
    hedgeSignalExtractor: (o) => -o.lagRet5dPct,
    lambda: 4.0,
  });

  // MODEL B: Baseline + Legacy Static Options Gamma Proxy (static options-only OI share)
  const modelB = evaluateCausalModelVariant({
    modelId: 'MODEL_B',
    modelLabel: 'MODEL B — Baseline + Legacy Static Options OI Proxy',
    panel,
    warmupCount,
    featureExtractor: (o) => [o.lagRet5dPct, o.lagRv20dPct, o.lagLogIlliq, o.optOiSharePct],
    hedgeSignalExtractor: (o) => o.optOiSharePct,
    baselineAErrors: modelA.oosErrors,
    lambda: 4.0,
  });

  // MODEL C: Baseline + Expanded Options Market Mathematical Model (positioning + momentum + vol convexity)
  const modelC = evaluateCausalModelVariant({
    modelId: 'MODEL_C',
    modelLabel: 'MODEL C — Baseline + Expanded Options Market Mathematical Model',
    panel,
    warmupCount,
    featureExtractor: (o) => [
      o.lagRet5dPct,
      o.lagRv20dPct,
      o.lagLogIlliq,
      o.optOiSharePct,
      o.dealerOptNetPct,
      o.deltaDealerOptNetPct,
      o.optOiSharePct * o.lagRv20dPct * 0.01,
    ],
    hedgeSignalExtractor: (o) => o.dealerOptNetPct,
    baselineAErrors: modelA.oosErrors,
    lambda: 5.0,
  });

  // MODEL D: Model C + Order-Flow & Underlying Liquidity Interaction
  const modelD = evaluateCausalModelVariant({
    modelId: 'MODEL_D',
    modelLabel: 'MODEL D — Model C + Order Flow & Liquidity Scaling Interaction',
    panel,
    warmupCount,
    featureExtractor: (o) => [
      o.lagRet5dPct,
      o.lagRv20dPct,
      o.lagLogIlliq,
      o.optOiSharePct,
      o.dealerOptNetPct,
      o.deltaDealerOptNetPct,
      o.optOiSharePct * o.lagRv20dPct * 0.01,
      o.ofImbalance5d,
      o.dealerOptNetPct * o.lagLogIlliq,
      o.dealerOptNetPct * o.ofImbalance5d,
    ],
    hedgeSignalExtractor: (o) => o.dealerOptNetPct * (1 + o.lagLogIlliq),
    baselineAErrors: modelA.oosErrors,
    lambda: 6.0,
  });

  const selfResearch = runIsolatedSelfResearch({
    panel,
    warmupCount,
    modelA,
    modelC,
    modelD,
  });

  const statisticalImprovementOverModelA = selfResearch.promotionGateDecision === 'RECOMMEND_CONTROLLED_REVIEW';

  const ablationSummaryEn = `Evaluated ${modelA.metrics.observationsEvaluated} strictly causal out-of-sample weekly windows (${panel[warmupCount].entryBarDateIso} to ${panel[panel.length - 1].exitBarDateIso}). Return RMSE: Model A=${modelA.metrics.returnRmsePct}%, Model B=${modelB.metrics.returnRmsePct}% (DM t=${modelB.metrics.dieboldMarianoTStatVsModelA}), Model C=${modelC.metrics.returnRmsePct}% (DM t=${modelC.metrics.dieboldMarianoTStatVsModelA}), Model D=${modelD.metrics.returnRmsePct}% (DM t=${modelD.metrics.dieboldMarianoTStatVsModelA}). Volatility RMSE: A=${modelA.metrics.volatilityRmsePct}%, C=${modelC.metrics.volatilityRmsePct}%, D=${modelD.metrics.volatilityRmsePct}%. Gate: ${selfResearch.promotionGateDecision}.`;

  return {
    instrumentKey: params.instrumentKey,
    underlyingSymbol: params.underlyingSymbol,
    cftcContractCode: params.cftcContractCode,
    evaluatedAtIso,
    dataProvenanceEn: `Real 2-year aligned panel: CFTC Official ${params.instrumentKey === 'GC' ? 'Disaggregated' : 'TFF'} COT (${params.cftcContractCode}, Combined minus Futures-Only = Official Options-Only positioning) + Yahoo Finance Daily OHLCV (${params.underlyingSymbol}). Zero synthetic data.`,
    lookAheadBiasProtectionEn:
      'Strict publication gating enforced: Tuesday CFTC reports are only available at/after Friday 15:30 ET close; forward 5-trading-day outcomes start strictly after Friday publication close. Standardization and Ridge OLS weights are refitted causally on [0, t-1] for every OOS week t.',
    sampleStartIso: panel[0].reportDateIso,
    sampleEndIso: panel[panel.length - 1].reportDateIso,
    totalAlignedWeeklyObservations: panel.length,
    outOfSampleObservations: modelA.metrics.observationsEvaluated,
    status: 'EVALUATED_REAL_HISTORICAL',
    models: [modelA.metrics, modelB.metrics, modelC.metrics, modelD.metrics],
    ablationSummaryEn,
    statisticalImprovementOverModelA,
    selfResearch,
  };
}

// Live validation cache (30 min TTL)
const validationCache = new Map<string, { fetchedAtMs: number; report: OptionsHistoricalValidationReport }>();
const VALIDATION_CACHE_TTL_MS = 30 * 60 * 1000;

export async function runLiveHistoricalOptionsValidation(
  instrumentKey: 'GC' | 'NQ' = 'GC',
  forceRefresh: boolean = false
): Promise<OptionsHistoricalValidationReport> {
  const nowMs = Date.now();
  const cached = validationCache.get(instrumentKey);
  if (!forceRefresh && cached && nowMs - cached.fetchedAtMs < VALIDATION_CACHE_TTL_MS) {
    return cached.report;
  }

  const underlyingSymbol = instrumentKey === 'GC' ? 'GC=F' : 'NQ=F';
  const cftcContractCode = instrumentKey === 'GC' ? '088691' : '209742';

  const [cftcRes, barsRes] = await Promise.all([
    fetchCftcOptionsOnlyPositioningHistory(instrumentKey, 120, forceRefresh),
    fetchYahooHistoricalDailyBars(underlyingSymbol, '2y', forceRefresh),
  ]);

  const report = evaluateOptionsHistoricalValidationOnSeries({
    instrumentKey,
    underlyingSymbol,
    cftcContractCode,
    cftcRecords: cftcRes.records,
    dailyBars: barsRes.bars,
  });

  validationCache.set(instrumentKey, { fetchedAtMs: nowMs, report });
  return report;
}
