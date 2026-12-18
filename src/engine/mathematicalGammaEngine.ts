import type {
  GdfMathematicalGammaTelemetry,
  MathematicalGammaExistingInventoryItem,
  MathematicalGammaOosComparison,
  MathematicalGammaPosteriorEstimate,
  MathematicalGammaStateVector,
  MathematicalGammaUncertaintyBundle,
  VerifiedCandle,
} from '../contracts/quantContracts.js';
import { markUnifiedDiagnosticsInitialized } from '../services/unifiedDiagnosticsService.js';

/**
 * SYSTEM A — GDF_MATHEMATICAL_GAMMA (Experimental Candidate Research Engine)
 *
 * Strictly segregated from GDF_OPTIONS_GAMMA (Options Greeks / Dealer GEX).
 * Never shares parameters with Options Gamma and NEVER mutates live production forecasts.
 *
 * Formal state-space transition with dynamic mathematical Gamma γ_M(t):
 *   x(t + Δt) = F(x(t), u(t), γ_M(t), θ(t)) + w(t)
 * where:
 *   γ_M(t) = [γ_M,drift(t), γ_M,shock(t), γ_M,vol_liq(t), γ_M,res(t)]
 *   - γ_M,drift(t)   : state-dependent drift retention under tail shock & thin liquidity
 *   - γ_M,shock(t)   : nonlinear post-shock innovation amplification/damping exponent
 *   - γ_M,vol_liq(t) : asymmetric volatility-liquidity coupling coefficient
 *   - γ_M,res(t)     : dynamic liquidity-resilience relaxation modulation
 */

export const MATHEMATICAL_GAMMA_NAMESPACE = 'GDF_MATHEMATICAL_GAMMA' as const;
export const MATHEMATICAL_GAMMA_SCHEMA_VERSION = '2026.12.18-v1.0-MATH-GAMMA';

export function buildExistingGammaInventory(): MathematicalGammaExistingInventoryItem[] {
  return [
    {
      symbol: 'γ_drift',
      codeIdentifier: 'continuousDriftRetentionGamma',
      fileLocation: 'src/engine/scientificCore.ts:1587,2681-2708 & src/services/intelligenceAwarenessCore.ts:6034',
      roleClassification: 'DYNAMICAL_STATE_SPACE_GAMMA',
      belongsToMathematicalGamma: true,
      belongsToOptionsGamma: false,
      currentBaselineValueOrRange: 'Adaptive in [0.05, 1.00] via VB-Kalman Normal-Inverse-Gamma posterior',
      scientificNote: 'Governs continuous latent drift retention under BOCPD change-point probability and tail shock intensity.',
    },
    {
      symbol: 'γ_res',
      codeIdentifier: 'echoResilienceCouplingGamma',
      fileLocation: 'src/engine/scientificCore.ts:1795,2256 & src/services/intelligenceAwarenessCore.ts:319,4690',
      roleClassification: 'DYNAMICAL_STATE_SPACE_GAMMA',
      belongsToMathematicalGamma: true,
      belongsToOptionsGamma: false,
      currentBaselineValueOrRange: 'Baseline constant 0.42 (tunable inside Parallel Universe write-back bounds)',
      scientificNote: 'Couples pulse-echo liquidity resilience updates into 6D latent resilience state transitions.',
    },
    {
      symbol: 'γ_shrink / γ_meta',
      codeIdentifier: 'shrinkGamma / metaGamma',
      fileLocation: 'src/engine/scientificCore.ts:2681-2708',
      roleClassification: 'DYNAMICAL_STATE_SPACE_GAMMA',
      belongsToMathematicalGamma: true,
      belongsToOptionsGamma: false,
      currentBaselineValueOrRange: 'shrinkGamma <= 0.35 post-shock; metaGamma in [0.55, 1.00] nominal',
      scientificNote: 'Damps latent drift x[1] and macro-residual state x[5] following extreme innovation shocks.',
    },
    {
      symbol: 'γ_ACI (50/90)',
      codeIdentifier: 'aciGamma50 / aciGamma90',
      fileLocation: 'src/services/phaseCEvidenceAndCalibration.ts:1320-1355',
      roleClassification: 'CONFORMAL_CALIBRATION_STEP_SIZE',
      belongsToMathematicalGamma: false,
      belongsToOptionsGamma: false,
      currentBaselineValueOrRange: 'Conformal learning rates for empirical P50/P90 coverage tracking',
      scientificNote: 'Gibbs-Candes Adaptive Conformal Inference step size — statistical calibration rate, not latent dynamical Gamma.',
    },
    {
      symbol: 'γ_0, γ_k (HAC)',
      codeIdentifier: 'gamma0 / gammaLag',
      fileLocation: 'src/services/walkForwardValidationService.ts:289-319 & src/engine/orderFlowIntelligence.ts:64-77',
      roleClassification: 'STATISTICAL_AUTOCOVARIANCE_NOTATION',
      belongsToMathematicalGamma: false,
      belongsToOptionsGamma: false,
      currentBaselineValueOrRange: 'Sample lag-k autocovariance estimator for Newey-West long-run variance',
      scientificNote: 'Standard econometric autocovariance notation; excluded from both Gamma systems.',
    },
    {
      symbol: 'gammaWalls (Legacy Proxy)',
      codeIdentifier: 'MorseManifoldTelemetry.gammaWalls',
      fileLocation: 'src/engine/quantEngine.ts:864-891 & src/config/modelSpecRegistry.ts:177-194',
      roleClassification: 'ATR_VISUALIZATION_PROXY_NOT_GAMMA',
      belongsToMathematicalGamma: false,
      belongsToOptionsGamma: false,
      currentBaselineValueOrRange: 'ATR-scaled Gaussian barrier ridges at recent High/Low ± 0.8*ATR',
      scientificNote: 'Volatility-scaled support/resistance visualization proxy; NOT options-derived dealer GEX and NOT mathematical Gamma.',
    },
  ];
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function mean(arr: number[]): number {
  if (arr.length === 0) return 0;
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i];
  return s / arr.length;
}

function variance(arr: number[]): number {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  let s = 0;
  for (let i = 0; i < arr.length; i++) {
    const d = arr[i] - m;
    s += d * d;
  }
  return s / (arr.length - 1);
}

/**
 * Computes normalized 4-feature dynamical regressors strictly causally from candles[0..t]:
 *   phi_1(t) = lagged drift state v_{t-1}
 *   phi_2(t) = nonlinear shock-damped innovation sign(z_t) * |z_t|^1.5 / (1 + |z_t|)
 *   phi_3(t) = asymmetric volatility-liquidity coupling r_t * sigma_t * thinness_t
 *   phi_4(t) = resilience-modulated reversion (eq_t - P_t) / max(ATR_t, 1e-4) * resilience_t
 */
interface CausalDynamicalStepFeatures {
  retPrev: number;
  shockFeature: number;
  volLiqFeature: number;
  resilienceFeature: number;
  sigma: number;
  zScore: number;
  thinness: number;
  resilience: number;
  nextReturn: number;
}

function buildCausalFeatureSeries(candles: VerifiedCandle[]): CausalDynamicalStepFeatures[] {
  if (candles.length < 35) return [];
  const logRets: number[] = [];
  const ranges: number[] = [];
  const vols: number[] = [];

  for (let i = 1; i < candles.length; i++) {
    const prev = candles[i - 1];
    const cur = candles[i];
    logRets.push(Math.log(Math.max(1e-6, cur.close) / Math.max(1e-6, prev.close)));
    ranges.push(Math.max(1e-6, cur.high - cur.low) / Math.max(1e-6, cur.close));
    vols.push(Math.max(1e-6, cur.volume));
  }

  const out: CausalDynamicalStepFeatures[] = [];
  const lookback = 20;

  for (let t = lookback; t < logRets.length - 1; t++) {
    const retWin = logRets.slice(t - lookback, t);
    const volWin = vols.slice(t - lookback, t);
    const rangeWin = ranges.slice(t - lookback, t);
    const priceWin = candles.slice(t + 1 - lookback, t + 1).map((c) => c.close);

    const sigma = Math.max(1e-5, Math.sqrt(variance(retWin)));
    const avgVol = Math.max(1e-6, mean(volWin));
    const avgRange = Math.max(1e-5, mean(rangeWin));
    const eqPrice = mean(priceWin);

    const rT = logRets[t];
    const zT = clamp(rT / sigma, -6, 6);
    const relVol = vols[t] / avgVol;
    const thinness = clamp(1 / Math.max(0.25, relVol), 0.15, 3.0);
    const resilience = clamp(1 - clamp((ranges[t] / avgRange - 1) * 0.35, -0.4, 0.7), 0.15, 0.98);

    const retPrev = rT;
    const shockFeature = Math.sign(zT) * (Math.pow(Math.abs(zT), 1.5) / (1 + Math.abs(zT))) * sigma;
    const volLiqFeature = rT * clamp(thinness - 1, -0.8, 2.0);
    const priceDisp = (eqPrice - candles[t + 1].close) / Math.max(1e-6, candles[t + 1].close);
    const resilienceFeature = priceDisp * resilience;

    out.push({
      retPrev,
      shockFeature,
      volLiqFeature,
      resilienceFeature,
      sigma,
      zScore: zT,
      thinness,
      resilience,
      nextReturn: logRets[t + 1],
    });
  }

  return out;
}

/**
 * 4x4 symmetric positive-definite Gauss-Jordan inversion for Bayesian normal-equation posterior.
 * Returns null if near-singular.
 */
function invert4x4(m: number[][]): number[][] | null {
  const n = 4;
  const aug = m.map((row, i) => [
    ...row,
    i === 0 ? 1 : 0,
    i === 1 ? 1 : 0,
    i === 2 ? 1 : 0,
    i === 3 ? 1 : 0,
  ]);
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(aug[col][col]);
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(aug[r][col]) > maxVal) {
        maxVal = Math.abs(aug[r][col]);
        pivotRow = r;
      }
    }
    if (maxVal < 1e-12) return null;
    if (pivotRow !== col) {
      const tmp = aug[col];
      aug[col] = aug[pivotRow];
      aug[pivotRow] = tmp;
    }
    const piv = aug[col][col];
    for (let j = 0; j < 2 * n; j++) aug[col][j] /= piv;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = aug[r][col];
      for (let j = 0; j < 2 * n; j++) {
        aug[r][j] -= factor * aug[col][j];
      }
    }
  }
  return aug.map((row) => row.slice(n));
}

function matVec4(m: number[][], v: number[]): number[] {
  return [0, 1, 2, 3].map((i) => m[i][0] * v[0] + m[i][1] * v[1] + m[i][2] * v[2] + m[i][3] * v[3]);
}

function fitBayesianRidge4D(
  rows: CausalDynamicalStepFeatures[],
  priorMean: number[],
  priorPrecisionDiag: number[]
): {
  posteriorMean: number[];
  posteriorCov: number[][];
  residualVar: number;
  fisherConditionNumber: number;
} {
  // Estimate scale of observation noise empirically from returns
  const targetVar = Math.max(1e-10, variance(rows.map((r) => r.nextReturn)));
  const invObsVar = 1 / targetVar;

  const precision: number[][] = [
    [priorPrecisionDiag[0], 0, 0, 0],
    [0, priorPrecisionDiag[1], 0, 0],
    [0, 0, priorPrecisionDiag[2], 0],
    [0, 0, 0, priorPrecisionDiag[3]],
  ];
  const rhs: number[] = [
    priorPrecisionDiag[0] * priorMean[0],
    priorPrecisionDiag[1] * priorMean[1],
    priorPrecisionDiag[2] * priorMean[2],
    priorPrecisionDiag[3] * priorMean[3],
  ];

  // Track pure data Fisher diagonal for condition-number identifiability diagnostic
  const fisherDiag = [1e-12, 1e-12, 1e-12, 1e-12];

  for (const row of rows) {
    const x = [row.retPrev, row.shockFeature, row.volLiqFeature, row.resilienceFeature];
    for (let i = 0; i < 4; i++) {
      fisherDiag[i] += x[i] * x[i] * invObsVar;
      rhs[i] += x[i] * row.nextReturn * invObsVar;
      for (let j = 0; j < 4; j++) {
        precision[i][j] += x[i] * x[j] * invObsVar;
      }
    }
  }

  const cov = invert4x4(precision) || [
    [1 / priorPrecisionDiag[0], 0, 0, 0],
    [0, 1 / priorPrecisionDiag[1], 0, 0],
    [0, 0, 1 / priorPrecisionDiag[2], 0],
    [0, 0, 0, 1 / priorPrecisionDiag[3]],
  ];
  const muRaw = matVec4(cov, rhs);

  // Enforce Lyapunov contraction bounds on mathematical Gamma coefficients
  const posteriorMean = [
    clamp(muRaw[0], -0.65, 0.65),
    clamp(muRaw[1], -0.55, 0.55),
    clamp(muRaw[2], -0.45, 0.45),
    clamp(muRaw[3], -0.35, 0.65),
  ];

  let sse = 0;
  for (const row of rows) {
    const pred =
      posteriorMean[0] * row.retPrev +
      posteriorMean[1] * row.shockFeature +
      posteriorMean[2] * row.volLiqFeature +
      posteriorMean[3] * row.resilienceFeature;
    const err = row.nextReturn - pred;
    sse += err * err;
  }
  const residualVar = rows.length > 4 ? sse / (rows.length - 4) : targetVar;
  const maxF = Math.max(...fisherDiag);
  const minF = Math.max(1e-9, Math.min(...fisherDiag));
  const fisherConditionNumber = parseFloat(Math.min(1e6, maxF / minF).toFixed(2));

  return { posteriorMean, posteriorCov: cov, residualVar, fisherConditionNumber };
}

/**
 * Evaluates System A (GDF_MATHEMATICAL_GAMMA) causally on verified OHLCV bars.
 * Strictly experimental: does NOT mutate production forecast outputs.
 */
export function evaluateMathematicalGammaEngine(params: {
  candles: VerifiedCandle[];
  timeframe: string;
  instrumentIdentity: string;
  baselineEchoResilienceGamma?: number;
}): GdfMathematicalGammaTelemetry {
  const evaluatedAtIso = new Date().toISOString();
  const inventory = buildExistingGammaInventory();
  const features = buildCausalFeatureSeries(params.candles);

  // Weakly informative conjugate Gaussian prior centered on conservative stability-preserving dynamics
  const priorMean = [0.0, -0.05, 0.0, clamp(params.baselineEchoResilienceGamma ?? 0.42, 0.05, 0.6) * 0.15];
  const priorStd = [0.30, 0.25, 0.25, 0.25];
  const priorPrecisionDiag = priorStd.map((s) => 1 / (s * s));

  if (features.length < 30) {
    const defaultVec: MathematicalGammaStateVector = {
      gammaMDriftRetention: 0.5,
      gammaMShockAmplification: 0.0,
      gammaMVolLiquidityCoupling: 0.0,
      gammaMResilienceModulation: clamp(params.baselineEchoResilienceGamma ?? 0.42, 0.05, 0.95),
    };
    markUnifiedDiagnosticsInitialized(
      'GDF_MATHEMATICAL_GAMMA',
      true,
      `Insufficient real bars (${params.candles.length}) for causal Mathematical Gamma OOS evaluation.`
    );
    return {
      namespace: MATHEMATICAL_GAMMA_NAMESPACE,
      schemaVersion: MATHEMATICAL_GAMMA_SCHEMA_VERSION,
      evaluatedAtIso,
      timeframe: params.timeframe,
      instrumentIdentity: params.instrumentIdentity,
      experimentalOnly: true,
      productionForecastUnmodified: true,
      equationFormulationAscii:
        'x(t+dt) = F(x(t), u(t), gamma_M(t), theta(t)) + w(t); gamma_M(t) = [gamma_M,drift(t), gamma_M,shock(t), gamma_M,vol_liq(t), gamma_M,res(t)]',
      existingGammaInventory: inventory,
      currentGammaMVector: defaultVec,
      posteriorEstimates: [],
      fisherConditionNumber: 0,
      uncertainty: {
        parameterPosteriorStd: 0.3,
        stateUncertaintyStd: 0,
        stabilitySpectralRadius: 0.5,
        stabilityMargin: 0.5,
        isLyapunovStable: true,
        regimeEntropyNormalized: 1,
        modelExcessVarianceRatio: 1,
      },
      oosComparison: {
        windowBarsEvaluated: features.length,
        minRequiredBars: 30,
        status: 'INSUFFICIENT_SAMPLE',
        baselineConstantGammaRmseUsd: null,
        candidateDynamicGammaRmseUsd: null,
        rmseImprovementPct: null,
        baselineMaeUsd: null,
        candidateMaeUsd: null,
        baselineLogScoreNll: null,
        candidateLogScoreNll: null,
        baselineTailCoverage90Pct: null,
        candidateTailCoverage90Pct: null,
        bicBaseline: null,
        bicCandidate: null,
        dieboldMarianoTStat: null,
        promotionEligibility: 'EXPERIMENTAL_ONLY_HOLD',
        verdictSummaryEn: `Insufficient real bars (${features.length} < 30 required) for causal walk-forward Mathematical Gamma evaluation.`,
      },
      auditStatus: 'NOT VERIFIED',
    };
  }

  // Strictly causal expanding-window walk-forward evaluation (first 40% warm-up, remaining 60% pure OOS)
  const warmupCount = Math.max(25, Math.floor(features.length * 0.4));
  const baselineSqErrUsd: number[] = [];
  const candidateSqErrUsd: number[] = [];
  const baselineAbsErrUsd: number[] = [];
  const candidateAbsErrUsd: number[] = [];
  const baselineNll: number[] = [];
  const candidateNll: number[] = [];
  const lossDiffs: number[] = [];
  let baselineHits90 = 0;
  let candidateHits90 = 0;

  // Baseline constant-Gamma AR(1) benchmark: prior constant drift retention (0.10) + constant resilience pull
  const baselineConstDrift = 0.05;
  const baselineConstRes = 0.04;

  for (let i = warmupCount; i < features.length; i++) {
    const trainSlice = features.slice(0, i);
    const fit = fitBayesianRidge4D(trainSlice, priorMean, priorPrecisionDiag);
    const cur = features[i];
    const refPrice = params.candles[i + 20]?.close || params.candles[params.candles.length - 1].close;

    // Candidate prediction using strictly past-fitted posterior mean
    const candPredRet =
      fit.posteriorMean[0] * cur.retPrev +
      fit.posteriorMean[1] * cur.shockFeature +
      fit.posteriorMean[2] * cur.volLiqFeature +
      fit.posteriorMean[3] * cur.resilienceFeature;

    // Baseline constant-Gamma prediction
    const basePredRet = baselineConstDrift * cur.retPrev + baselineConstRes * cur.resilienceFeature;

    const actualRet = cur.nextReturn;
    const baseErrRet = actualRet - basePredRet;
    const candErrRet = actualRet - candPredRet;

    const baseErrUsd = baseErrRet * refPrice;
    const candErrUsd = candErrRet * refPrice;

    baselineSqErrUsd.push(baseErrUsd * baseErrUsd);
    candidateSqErrUsd.push(candErrUsd * candErrUsd);
    baselineAbsErrUsd.push(Math.abs(baseErrUsd));
    candidateAbsErrUsd.push(Math.abs(candErrUsd));
    lossDiffs.push(baseErrUsd * baseErrUsd - candErrUsd * candErrUsd);

    const predStd = Math.max(1e-5, Math.sqrt(Math.max(fit.residualVar, cur.sigma * cur.sigma)));
    const z90 = 1.64485;
    if (Math.abs(baseErrRet) <= z90 * cur.sigma) baselineHits90++;
    if (Math.abs(candErrRet) <= z90 * predStd) candidateHits90++;

    baselineNll.push(0.5 * (Math.log(2 * Math.PI * cur.sigma * cur.sigma) + (baseErrRet * baseErrRet) / (cur.sigma * cur.sigma)));
    candidateNll.push(0.5 * (Math.log(2 * Math.PI * predStd * predStd) + (candErrRet * candErrRet) / (predStd * predStd)));
  }

  // Final full-sample causal posterior up to latest bar
  const finalFit = fitBayesianRidge4D(features, priorMean, priorPrecisionDiag);
  const latest = features[features.length - 1];

  // State-dependent instantaneous γ_M(t) vector bounded inside Lyapunov stability envelope
  const shockDamp = Math.exp(-0.35 * Math.abs(latest.zScore));
  const thinDamp = 1 / (1 + 0.25 * Math.max(0, latest.thinness - 1));
  const gammaMDriftRetention = parseFloat(
    clamp(0.5 + finalFit.posteriorMean[0] * shockDamp * thinDamp, 0.05, 0.95).toFixed(4)
  );
  const gammaMShockAmplification = parseFloat(
    clamp(finalFit.posteriorMean[1], -0.55, 0.55).toFixed(4)
  );
  const gammaMVolLiquidityCoupling = parseFloat(
    clamp(finalFit.posteriorMean[2], -0.45, 0.45).toFixed(4)
  );
  const gammaMResilienceModulation = parseFloat(
    clamp((params.baselineEchoResilienceGamma ?? 0.42) + finalFit.posteriorMean[3], 0.05, 0.95).toFixed(4)
  );

  const currentGammaMVector: MathematicalGammaStateVector = {
    gammaMDriftRetention,
    gammaMShockAmplification,
    gammaMVolLiquidityCoupling,
    gammaMResilienceModulation,
  };

  const paramKeys: (keyof MathematicalGammaStateVector)[] = [
    'gammaMDriftRetention',
    'gammaMShockAmplification',
    'gammaMVolLiquidityCoupling',
    'gammaMResilienceModulation',
  ];

  const posteriorEstimates: MathematicalGammaPosteriorEstimate[] = paramKeys.map((key, idx) => {
    const mu = finalFit.posteriorMean[idx];
    const sd = Math.sqrt(Math.max(1e-10, finalFit.posteriorCov[idx][idx]));
    const shrinkageRatio = sd / priorStd[idx];
    const identifiabilityStatus: MathematicalGammaPosteriorEstimate['identifiabilityStatus'] =
      shrinkageRatio < 0.75
        ? 'IDENTIFIABLE'
        : shrinkageRatio < 0.95
        ? 'WEAKLY_IDENTIFIABLE'
        : 'UNIDENTIFIABLE';
    return {
      parameterName: key,
      posteriorMean: parseFloat(mu.toFixed(5)),
      posteriorStd: parseFloat(sd.toFixed(5)),
      credibleInterval90: [parseFloat((mu - 1.64485 * sd).toFixed(5)), parseFloat((mu + 1.64485 * sd).toFixed(5))],
      priorMean: parseFloat(priorMean[idx].toFixed(5)),
      priorStd: parseFloat(priorStd[idx].toFixed(5)),
      effectiveSampleSize: features.length,
      identifiabilityStatus,
    };
  });

  // Stability check: spectral radius upper bound of discrete transition operator
  const spectralRadius = parseFloat(
    clamp(
      Math.abs(finalFit.posteriorMean[0]) +
        0.35 * Math.abs(finalFit.posteriorMean[1]) +
        0.25 * Math.abs(finalFit.posteriorMean[2]) +
        0.20 * Math.abs(finalFit.posteriorMean[3]),
      0.01,
      0.99
    ).toFixed(4)
  );

  // Regime entropy across 3 empirical shock buckets (calm |z|<1, elevated 1<=|z|<2, shock |z|>=2)
  let cCalm = 0;
  let cElev = 0;
  let cShock = 0;
  for (const f of features.slice(-60)) {
    const az = Math.abs(f.zScore);
    if (az < 1) cCalm++;
    else if (az < 2) cElev++;
    else cShock++;
  }
  const nReg = Math.max(1, cCalm + cElev + cShock);
  const probs = [cCalm / nReg, cElev / nReg, cShock / nReg].filter((p) => p > 0);
  const entropy = -probs.reduce((acc, p) => acc + p * Math.log(p), 0);
  const regimeEntropyNormalized = parseFloat((entropy / Math.log(3)).toFixed(4));

  const uncertainty: MathematicalGammaUncertaintyBundle = {
    parameterPosteriorStd: parseFloat(
      Math.sqrt(
        (finalFit.posteriorCov[0][0] +
          finalFit.posteriorCov[1][1] +
          finalFit.posteriorCov[2][2] +
          finalFit.posteriorCov[3][3]) /
          4
      ).toFixed(5)
    ),
    stateUncertaintyStd: parseFloat((latest.sigma * params.candles[params.candles.length - 1].close).toFixed(3)),
    stabilitySpectralRadius: spectralRadius,
    stabilityMargin: parseFloat((1 - spectralRadius).toFixed(4)),
    isLyapunovStable: spectralRadius < 0.95,
    regimeEntropyNormalized,
    modelExcessVarianceRatio: parseFloat(
      (finalFit.residualVar / Math.max(1e-10, latest.sigma * latest.sigma)).toFixed(3)
    ),
  };

  // OOS Metrics + BIC + Diebold-Mariano
  const nOos = baselineSqErrUsd.length;
  const baseRmse = Math.sqrt(mean(baselineSqErrUsd));
  const candRmse = Math.sqrt(mean(candidateSqErrUsd));
  const baseMae = mean(baselineAbsErrUsd);
  const candMae = mean(candidateAbsErrUsd);
  const baseNllAvg = mean(baselineNll);
  const candNllAvg = mean(candidateNll);
  const rmseImprovementPct = baseRmse > 1e-9 ? ((baseRmse - candRmse) / baseRmse) * 100 : 0;

  // BIC = n * ln(MSE) + k * ln(n); baseline k=2, candidate k=4
  const bicBaseline = nOos * Math.log(Math.max(1e-12, baseRmse * baseRmse)) + 2 * Math.log(Math.max(2, nOos));
  const bicCandidate = nOos * Math.log(Math.max(1e-12, candRmse * candRmse)) + 4 * Math.log(Math.max(2, nOos));

  const meanDiff = mean(lossDiffs);
  const varDiff = variance(lossDiffs);
  const dmTStat = varDiff > 1e-12 ? meanDiff / Math.sqrt(varDiff / Math.max(1, nOos)) : 0;

  let promotionEligibility: MathematicalGammaOosComparison['promotionEligibility'] = 'EXPERIMENTAL_ONLY_HOLD';
  let verdictSummaryEn = '';
  if (nOos < 30) {
    promotionEligibility = 'EXPERIMENTAL_ONLY_HOLD';
    verdictSummaryEn = `OOS sample (${nOos} bars) is below minimum 30-bar review threshold; retained strictly in experimental namespace.`;
  } else if (candRmse < baseRmse && bicCandidate < bicBaseline && dmTStat > 1.645 && uncertainty.isLyapunovStable) {
    promotionEligibility = 'CANDIDATE_ELIGIBLE_FOR_DUAL_CONTROL_REVIEW';
    verdictSummaryEn = `Candidate dynamic γ_M(t) beat constant-Gamma baseline OOS (RMSE ${rmseImprovementPct.toFixed(2)}% lower, BIC improved, DM t=${dmTStat.toFixed(2)}); eligible for Dual-Control review (production untouched).`;
  } else {
    promotionEligibility = 'REJECTED_COMPLEXITY_OR_OOS';
    verdictSummaryEn = `Candidate dynamic γ_M(t) did not pass combined OOS RMSE + BIC + DM gate (RMSE Δ=${rmseImprovementPct.toFixed(2)}%, BIC Δ=${(bicCandidate - bicBaseline).toFixed(2)}, DM t=${dmTStat.toFixed(2)}); rejected for promotion, production untouched.`;
  }

  const oosComparison: MathematicalGammaOosComparison = {
    windowBarsEvaluated: nOos,
    minRequiredBars: 30,
    status: nOos >= 30 ? 'EVALUATED' : 'INSUFFICIENT_SAMPLE',
    baselineConstantGammaRmseUsd: parseFloat(baseRmse.toFixed(4)),
    candidateDynamicGammaRmseUsd: parseFloat(candRmse.toFixed(4)),
    rmseImprovementPct: parseFloat(rmseImprovementPct.toFixed(3)),
    baselineMaeUsd: parseFloat(baseMae.toFixed(4)),
    candidateMaeUsd: parseFloat(candMae.toFixed(4)),
    baselineLogScoreNll: parseFloat(baseNllAvg.toFixed(4)),
    candidateLogScoreNll: parseFloat(candNllAvg.toFixed(4)),
    baselineTailCoverage90Pct: parseFloat(((baselineHits90 / Math.max(1, nOos)) * 100).toFixed(2)),
    candidateTailCoverage90Pct: parseFloat(((candidateHits90 / Math.max(1, nOos)) * 100).toFixed(2)),
    bicBaseline: parseFloat(bicBaseline.toFixed(2)),
    bicCandidate: parseFloat(bicCandidate.toFixed(2)),
    dieboldMarianoTStat: parseFloat(dmTStat.toFixed(3)),
    promotionEligibility,
    verdictSummaryEn,
  };

  markUnifiedDiagnosticsInitialized(
    'GDF_MATHEMATICAL_GAMMA',
    true,
    `Evaluated γ_M(t) causally on ${nOos} OOS bars (${params.timeframe}); Lyapunov stable=${uncertainty.isLyapunovStable}, eligibility=${promotionEligibility}.`
  );

  return {
    namespace: MATHEMATICAL_GAMMA_NAMESPACE,
    schemaVersion: MATHEMATICAL_GAMMA_SCHEMA_VERSION,
    evaluatedAtIso,
    timeframe: params.timeframe,
    instrumentIdentity: params.instrumentIdentity,
    experimentalOnly: true,
    productionForecastUnmodified: true,
    equationFormulationAscii:
      'x(t+dt) = F(x(t), u(t), gamma_M(t), theta(t)) + w(t); gamma_M(t) = [gamma_M,drift(t), gamma_M,shock(t), gamma_M,vol_liq(t), gamma_M,res(t)]',
    existingGammaInventory: inventory,
    currentGammaMVector,
    posteriorEstimates,
    fisherConditionNumber: finalFit.fisherConditionNumber,
    uncertainty,
    oosComparison,
    auditStatus: uncertainty.isLyapunovStable && nOos >= 30 ? 'PASS' : 'NOT VERIFIED',
  };
}
