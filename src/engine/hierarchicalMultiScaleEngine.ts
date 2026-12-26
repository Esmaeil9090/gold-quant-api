/**
 * @file src/engine/hierarchicalMultiScaleEngine.ts
 * @description Phases 3, 5, 7, 8 — Hierarchical Microstructure + Macro Consistency Engine.
 *
 * Implements the explicit two-level mathematical hierarchy across XAUUSD, US100, and BTC:
 *   1. Macro Positioning State:
 *        M_t = f(multi-DTE Greeks term structure [5 buckets], macro factors)
 *   2. Conditioned Microstructure State:
 *        X_t = g(internal microstructure + manually approved USER_PROVIDED_EXTERNAL_DATA + asset-specific ORB | M_t)
 *
 * Guarantees:
 * - Preserves existing core engines (`quantEngine`, `scientificCore`, `orderFlowIntelligence`) unmodified.
 * - Full traceability ledger: rawMicro -> macroConditioningDelta -> adjustedMicro.
 * - Deterministic Kalman process/observation noise & shrinkage modulation driven by M_t.
 * - Timeframe dominance switching:
 *     - Low TF (1m, 5m, 15m, 30m, 1h): MICROSTRUCTURE_DOMINANT_HORIZON_ADJUSTED
 *     - High TF (4h, 1d, 1w):          MACRO_MULTI_DTE_DOMINANT
 * - Continuous Consistency & Divergence Diagnostics across micro, visual, ORB, and macro layers.
 * - Strict isolation of all 7 contract layers; frontend never recalculates financial values.
 */

import type { Candle } from '../contracts/quantContracts.js';
import type { GdfSupportedAsset } from '../contracts/vofiContracts.js';
import type {
  ApprovedExternalVisualLayerSnapshot,
  AssetOpeningRangeBreakoutSnapshot,
  BtcOrbAnchorMode,
  HierarchicalConditionedOutput,
  HierarchicalConditioningTraceRow,
  HierarchicalDivergenceDiagnostics,
  HierarchicalDivergenceState,
  HierarchicalFailureDiagnostic,
  HierarchicalMultiScaleSnapshot,
  MacroPositioningStateMt,
  MultiAssetComparisonEntry,
  MultiAssetComparisonSnapshot,
  RawMicrostructureLayerSnapshot,
  TimeframeDominanceMode,
} from '../contracts/hierarchicalArchitectureContracts.js';
import { AdaptiveDPObserver, evaluatePureQuantPipeline } from './quantEngine.js';
import { evaluateMacroMultiDteForAsset } from './macroMultiDteEngine.js';
import { evaluateAssetOpeningRangeBreakout } from './openingRangeBreakoutEngine.js';
import { fetchUnifiedAssetMarketBundle } from '../services/multiAssetMarketService.js';
import { vofiOrchestratorService } from '../services/vofi/vofiOrchestratorService.js';
import { fetchVerifiedMacroWaterfall } from '../services/realDataWaterfall.js';

const HIGHER_TIMEFRAMES = new Set(['4h', '1d', '1w']);

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function resolveTimeframeDominanceMode(timeframe: string): TimeframeDominanceMode {
  return HIGHER_TIMEFRAMES.has(String(timeframe || '15m').toLowerCase())
    ? 'MACRO_MULTI_DTE_DOMINANT'
    : 'MICROSTRUCTURE_DOMINANT_HORIZON_ADJUSTED';
}

/**
 * Pure deterministic Hierarchical Conditioning operator:
 *   X_t = g(rawMicro + approvedVisual + orb | M_t)
 * Exported directly so unit & proof tests can inspect exact mathematical transformations.
 */
export function computeHierarchicalConditioning(params: {
  timeframe: string;
  rawMicro: RawMicrostructureLayerSnapshot;
  approvedVisual: ApprovedExternalVisualLayerSnapshot;
  orb: AssetOpeningRangeBreakoutSnapshot;
  macroStateMt: MacroPositioningStateMt;
}): HierarchicalConditionedOutput {
  const dominanceMode = resolveTimeframeDominanceMode(params.timeframe);
  const macroOperational = params.macroStateMt.status !== 'UNAVAILABLE';
  const macroBias = macroOperational ? clamp(params.macroStateMt.macroBiasScore, -1, 1) : 0;
  const macroConf = macroOperational ? clamp(params.macroStateMt.confidence, 0.1, 0.95) : 0;

  // Timeframe dominance weights
  const baseMacroWeight = dominanceMode === 'MACRO_MULTI_DTE_DOMINANT' ? 0.72 : 0.32;
  const effectiveMacroWeight = macroOperational ? Number((baseMacroWeight * (0.55 + 0.45 * macroConf)).toFixed(3)) : 0;
  const effectiveMicroWeight = Number((1 - effectiveMacroWeight).toFixed(3));

  // Combine internal microstructure + manually approved visual + asset-specific ORB (BEFORE macro conditioning)
  const hasApprovedVisual = params.approvedVisual.approvedCount > 0 && params.approvedVisual.weightedConfidence > 0;
  const rawVisualWeight = hasApprovedVisual ? clamp(0.18 * params.approvedVisual.weightedConfidence, 0.03, 0.18) : 0;
  const hasActiveOrb = params.orb.status === 'FIXED' || params.orb.status === 'FORMING';
  const rawOrbWeight = hasActiveOrb ? (dominanceMode === 'MICROSTRUCTURE_DOMINANT_HORIZON_ADJUSTED' ? 0.22 : 0.08) : 0;
  const internalMicroWeight = Math.max(0.55, 1 - rawVisualWeight - rawOrbWeight);

  const internalMicroComposite = clamp(
    0.55 * params.rawMicro.rawMicroDriftScore + 0.45 * params.rawMicro.rawOfiImbalance,
    -1,
    1,
  );
  const rawCompositeMicroScore = Number(
    clamp(
      internalMicroWeight * internalMicroComposite +
        rawVisualWeight * params.approvedVisual.visualOrderFlowBias +
        rawOrbWeight * params.orb.mathFeatures.orbMicroDriftBias,
      -1,
      1,
    ).toFixed(4),
  );

  // Measure continuous alignment vs divergence between micro composite and Macro State M_t
  const product = rawCompositeMicroScore * macroBias;
  const gap = Math.abs(rawCompositeMicroScore - macroBias);
  let alignmentScore = 0;
  let divergenceState: HierarchicalDivergenceState = 'MACRO_UNAVAILABLE';
  if (macroOperational) {
    alignmentScore = Number(clamp(1 - gap + 0.35 * Math.sign(product) * Math.min(Math.abs(rawCompositeMicroScore), Math.abs(macroBias)), -1, 1).toFixed(3));
    if (product < -0.05 && gap >= 0.45) {
      divergenceState = 'STRUCTURAL_DIVERGENCE';
    } else if (product < 0 || gap >= 0.32) {
      divergenceState = 'MILD_TENSION';
    } else {
      divergenceState = 'ALIGNED';
    }
  }

  const visualConflictDetected =
    macroOperational &&
    hasApprovedVisual &&
    Math.sign(params.approvedVisual.visualOrderFlowBias) !== 0 &&
    Math.sign(macroBias) !== 0 &&
    Math.sign(params.approvedVisual.visualOrderFlowBias) !== Math.sign(macroBias) &&
    Math.abs(params.approvedVisual.visualOrderFlowBias) >= 0.15;

  const orbMacroConflictDetected =
    macroOperational &&
    hasActiveOrb &&
    Math.sign(params.orb.mathFeatures.orbMicroDriftBias) !== 0 &&
    Math.sign(macroBias) !== 0 &&
    Math.sign(params.orb.mathFeatures.orbMicroDriftBias) !== Math.sign(macroBias) &&
    Math.abs(params.orb.mathFeatures.orbMicroDriftBias) >= 0.2;

  // Apply Macro Conditioning controls (Q, R, Shrinkage, Confidence Modulation)
  const ctrl = params.macroStateMt.conditioningControls;
  const conflictPenalty =
    divergenceState === 'STRUCTURAL_DIVERGENCE'
      ? 0.28
      : divergenceState === 'MILD_TENSION'
        ? 0.12
        : 0;

  const appliedShrinkageFactor = Number(clamp(ctrl.shrinkageFactor + conflictPenalty * 0.6, 0.05, 0.65).toFixed(3));
  const adjustedProcessNoiseQMultiplier = Number(
    clamp(
      ctrl.processNoiseMultiplier * (divergenceState === 'STRUCTURAL_DIVERGENCE' ? 1.18 : 1.0),
      0.65,
      1.8,
    ).toFixed(3),
  );
  const adjustedObservationNoiseRMultiplier = Number(
    clamp(
      ctrl.observationNoiseMultiplier * (divergenceState === 'STRUCTURAL_DIVERGENCE' ? 1.2 : 1.0),
      0.75,
      1.75,
    ).toFixed(3),
  );

  // Shrink raw micro toward M_t when fighting macro; blend according to timeframe dominance
  const shrunkMicro = rawCompositeMicroScore * (1 - appliedShrinkageFactor) + macroBias * appliedShrinkageFactor;
  const conditionedCompositeScore = Number(
    clamp(effectiveMicroWeight * shrunkMicro + effectiveMacroWeight * macroBias, -1, 1).toFixed(4),
  );

  // Modulate short-term micro confidence, visual 0DTE weight, and ORB breakout conviction
  const rawMicroConf = clamp(params.rawMicro.rawMicroConfidence, 0.1, 0.95);
  const adjustedMicroConfidence = Number(
    clamp(
      Math.min(ctrl.shortTermConfidenceCap, rawMicroConf * (1 - conflictPenalty)),
      0.1,
      0.95,
    ).toFixed(3),
  );

  const adjustedVisual0DteWeight = Number(
    clamp(
      rawVisualWeight * (visualConflictDetected ? 0.5 : 1.0) * (params.macroStateMt.gammaStabilizationRegime === 'POSITIVE_GAMMA_DAMPING' ? 0.85 : 1.05),
      0,
      0.22,
    ).toFixed(3),
  );

  const rawOrbConviction = params.orb.mathFeatures.breakoutConfirmationScore;
  const gammaOrbMultiplier =
    params.macroStateMt.gammaStabilizationRegime === 'NEGATIVE_GAMMA_AMPLIFYING'
      ? 1.15 // Negative gamma accelerates ORB trend breakouts
      : params.macroStateMt.gammaStabilizationRegime === 'POSITIVE_GAMMA_DAMPING'
        ? 0.78 // Positive gamma resists ORB breakouts & favors mean-reversion
        : 1.0;
  const adjustedOrbBreakoutConviction = Number(
    clamp(rawOrbConviction * gammaOrbMultiplier * (orbMacroConflictDetected ? 0.65 : 1.0), 0, 1).toFixed(3),
  );

  // Build explicit traceability ledger (rawMicro -> macroConditioningDelta -> adjustedValue)
  const traceabilityLedger: HierarchicalConditioningTraceRow[] = [
    {
      metricKey: 'composite_directional_state',
      metricLabel: 'Composite Directional State (X_t)',
      rawMicroValue: rawCompositeMicroScore,
      macroConditioningDelta: Number((conditionedCompositeScore - rawCompositeMicroScore).toFixed(4)),
      adjustedValue: conditionedCompositeScore,
      units: 'normalized [-1, +1]',
      conditioningMechanism: `${dominanceMode} (w_macro=${effectiveMacroWeight}, shrinkage=${appliedShrinkageFactor}, M_t=${macroBias})`,
    },
    {
      metricKey: 'micro_signal_confidence',
      metricLabel: 'Short-Term Micro Confidence',
      rawMicroValue: Number(rawMicroConf.toFixed(3)),
      macroConditioningDelta: Number((adjustedMicroConfidence - rawMicroConf).toFixed(3)),
      adjustedValue: adjustedMicroConfidence,
      units: 'probability [0, 1]',
      conditioningMechanism: `Capped by M_t (${ctrl.shortTermConfidenceCap}) and conflict penalty (${conflictPenalty})`,
    },
    {
      metricKey: 'kalman_process_noise_q',
      metricLabel: 'State-Space Process Noise Multiplier (Q)',
      rawMicroValue: 1.0,
      macroConditioningDelta: Number((adjustedProcessNoiseQMultiplier - 1.0).toFixed(3)),
      adjustedValue: adjustedProcessNoiseQMultiplier,
      units: 'multiplier (x)',
      conditioningMechanism: `Gamma regime=${params.macroStateMt.gammaStabilizationRegime}; divergence=${divergenceState}`,
    },
    {
      metricKey: 'orb_breakout_conviction',
      metricLabel: 'Asset-Specific ORB Breakout Conviction',
      rawMicroValue: Number(rawOrbConviction.toFixed(3)),
      macroConditioningDelta: Number((adjustedOrbBreakoutConviction - rawOrbConviction).toFixed(3)),
      adjustedValue: adjustedOrbBreakoutConviction,
      units: 'score [0, 1]',
      conditioningMechanism: `Gamma multiplier=${gammaOrbMultiplier.toFixed(2)}x${orbMacroConflictDetected ? '; penalized for opposing M_t' : ''}`,
    },
    {
      metricKey: 'visual_external_0dte_weight',
      metricLabel: 'Approved Visual / 0DTE Signal Weight',
      rawMicroValue: Number(rawVisualWeight.toFixed(3)),
      macroConditioningDelta: Number((adjustedVisual0DteWeight - rawVisualWeight).toFixed(3)),
      adjustedValue: adjustedVisual0DteWeight,
      units: 'weight [0, 0.22]',
      conditioningMechanism: visualConflictDetected
        ? 'Down-weighted 50% due to conflict with higher-timeframe Macro State M_t'
        : hasApprovedVisual
          ? 'Modulated by M_t gamma stabilization regime'
          : 'No approved external visual observations active',
    },
  ];

  const explanationEn = !macroOperational
    ? 'Macro state M_t unavailable; microstructure operating unconditioned with zero synthetic macro assumptions.'
    : divergenceState === 'STRUCTURAL_DIVERGENCE'
      ? `STRUCTURAL DIVERGENCE detected between short-term microstructure (${rawCompositeMicroScore >= 0 ? '+' : ''}${rawCompositeMicroScore.toFixed(2)}) and Macro Positioning M_t (${macroBias >= 0 ? '+' : ''}${macroBias.toFixed(2)}, ${params.macroStateMt.gammaStabilizationRegime}). Applied shrinkage=${(appliedShrinkageFactor * 100).toFixed(0)}%, elevated Q=${adjustedProcessNoiseQMultiplier}x, and down-weighted conflicting short-term signals.`
      : divergenceState === 'MILD_TENSION'
        ? `Mild tension between microstructure (${rawCompositeMicroScore >= 0 ? '+' : ''}${rawCompositeMicroScore.toFixed(2)}) and M_t (${macroBias >= 0 ? '+' : ''}${macroBias.toFixed(2)}). Applied moderate shrinkage (${(appliedShrinkageFactor * 100).toFixed(0)}%) and horizon conditioning.`
        : `Microstructure (${rawCompositeMicroScore >= 0 ? '+' : ''}${rawCompositeMicroScore.toFixed(2)}) is ALIGNED with Macro Positioning M_t (${macroBias >= 0 ? '+' : ''}${macroBias.toFixed(2)}, ${params.macroStateMt.gammaStabilizationRegime}) under ${dominanceMode}.`;

  const divergenceDiagnostics: HierarchicalDivergenceDiagnostics = {
    alignmentScore,
    divergenceState,
    microCompositeDirection: rawCompositeMicroScore,
    macroDirectionMt: macroBias,
    visualConflictDetected,
    orbMacroConflictDetected,
    explanationEn,
  };

  return {
    equationSpec: 'M_t = f(multiDteGreeks, macroFactors); X_t = g(micro + approvedVisual + ORB | M_t)',
    timeframeDominanceMode: dominanceMode,
    macroWeightInComposite: effectiveMacroWeight,
    microWeightInComposite: effectiveMicroWeight,
    rawCompositeMicroScore,
    conditionedCompositeScore,
    adjustedProcessNoiseQMultiplier,
    adjustedObservationNoiseRMultiplier,
    appliedShrinkageFactor,
    adjustedMicroConfidence,
    adjustedVisual0DteWeight,
    adjustedOrbBreakoutConviction,
    traceabilityLedger,
    divergenceDiagnostics,
  };
}

/**
 * End-to-end Hierarchical Multi-Scale evaluation across all 7 isolated layers for XAUUSD, US100, or BTC.
 */
export async function evaluateHierarchicalMultiScaleSnapshot(params: {
  asset: GdfSupportedAsset;
  timeframe?: string;
  orbWindowMinutes?: 15 | 30;
  btcOrbAnchorMode?: BtcOrbAnchorMode;
  forceRefresh?: boolean;
}): Promise<HierarchicalMultiScaleSnapshot> {
  const asset: GdfSupportedAsset = params.asset;
  const timeframe = params.timeframe || '15m';
  const orbWindowMinutes: 15 | 30 = params.orbWindowMinutes === 30 ? 30 : 15;
  const btcOrbAnchorMode: BtcOrbAnchorMode = params.btcOrbAnchorMode || 'NY_0930_ET_CONVENTIONAL';
  const failureDiagnostics: HierarchicalFailureDiagnostic[] = [];

  // Layer 1: Raw Free Market Data + Cross-Instrument Basis
  const marketBundle = await fetchUnifiedAssetMarketBundle(asset, timeframe);
  failureDiagnostics.push(...marketBundle.diagnostics);

  // If caller is on a higher timeframe (>30m), also fetch 5m intraday candles purely for current-day ORB resolution!
  let orbCandles: Candle[] = marketBundle.candles;
  let orbStepSec = marketBundle.intervalStepSeconds;
  if (marketBundle.intervalStepSeconds > orbWindowMinutes * 60) {
    try {
      const intradayBundle = await fetchUnifiedAssetMarketBundle(asset, '5m');
      if (intradayBundle.candles.length > 0) {
        orbCandles = intradayBundle.candles;
        orbStepSec = intradayBundle.intervalStepSeconds;
      }
    } catch {
      // Keep original candles; ORB engine will emit honest INSUFFICIENT_INTRADAY_DATA
    }
  }

  const currentPrice = marketBundle.layer1Market.currentPrice;

  // Layers 2 & 3: Local Greeks + 5-Bucket Multi-DTE Macro State M_t
  const [macroMultiDte, liveMacro] = await Promise.all([
    evaluateMacroMultiDteForAsset(asset, currentPrice, Boolean(params.forceRefresh)),
    fetchVerifiedMacroWaterfall().catch(() => null),
  ]);
  failureDiagnostics.push(...macroMultiDte.diagnostics);

  // Layer 4: Raw Internal Microstructure State (uses existing unmodified quantEngine!)
  let layer4RawMicro: RawMicrostructureLayerSnapshot;
  if (marketBundle.candles.length >= 25 && liveMacro) {
    const observerInst = new AdaptiveDPObserver();
    const secondaryBench =
      asset === 'US100'
        ? marketBundle.rawUs100Waterfall?.secondaryBenchmark
          ? {
              provider: marketBundle.rawUs100Waterfall.secondaryBenchmark.provider,
              symbol: marketBundle.rawUs100Waterfall.secondaryBenchmark.symbol,
              candles: marketBundle.rawUs100Waterfall.secondaryBenchmark.candles,
              crossVenueSpreadUsd: marketBundle.rawUs100Waterfall.secondaryBenchmark.spreadVsPrimary,
              crossVenueZScore: 0,
              isOutlierDislocation: Math.abs(marketBundle.rawUs100Waterfall.secondaryBenchmark.spreadPct) > 2.5,
            }
          : null
        : marketBundle.rawGoldOrBtcWaterfall?.secondaryBenchmark ?? null;

    const mappedSystemState =
      marketBundle.layer1Market.systemState === 'OPERATIONAL_LIVE'
        ? 'LIVE_NOMINAL'
        : marketBundle.layer1Market.systemState;

    const quantOut = evaluatePureQuantPipeline(
      marketBundle.candles,
      liveMacro,
      secondaryBench,
      marketBundle.intervalStepSeconds,
      observerInst,
      mappedSystemState,
      'TIER_1_PRIMARY',
      undefined,
    );

    const dpZ = Number(quantOut.directionalPressure?.zScore ?? 0);
    const rawMicroDriftScore = Number(clamp(Math.tanh(dpZ * 0.55), -1, 1).toFixed(4));
    const vpinScore = Number(quantOut.vpinTelemetry?.vpinScore ?? 0.5);
    const shrunkBiasSign = Math.sign(quantOut.vpinTelemetry?.shrunkBias ?? dpZ);
    const rawOfiImbalance = Number(
      clamp((shrunkBiasSign || 1) * clamp((vpinScore - 0.35) * 1.5, -1, 1), -1, 1).toFixed(4),
    );
    const rawAbsorptionScore = Number(
      clamp(Number(quantOut.sweepDiscriminator?.absorptionRatio ?? 0.45), 0, 1).toFixed(3),
    );
    const absZ = Number(quantOut.liquidityEngine?.absorptionScoreZ ?? 0);
    const rawLiquidityScore = Number(
      clamp(0.5 + 0.5 * Math.tanh(absZ * 0.5), 0.1, 0.95).toFixed(3),
    );
    const rawMicroConfidence = Number(
      clamp(0.45 + 0.35 * Math.abs(rawMicroDriftScore) + 0.2 * rawLiquidityScore, 0.2, 0.9).toFixed(3),
    );

    const currentVolPct = Number(quantOut.garchVolatility?.currentVolPct ?? 0);
    const rawVolatilityRegime =
      currentVolPct > 0.65
        ? 'HIGH_TURBULENCE'
        : currentVolPct > 0.28
          ? 'ELEVATED_ACTIVE'
          : 'CALM_LAMINAR';

    layer4RawMicro = {
      layer: 4,
      layerName: 'RAW_MICROSTRUCTURE_STATE',
      asset,
      timeframe,
      currentPrice: quantOut.currentPrice,
      equilibriumPrice: quantOut.equilibriumPrice,
      atr: quantOut.atr,
      rawMicroDriftScore,
      rawOfiImbalance,
      rawOfiProvenance: 'OHLCV_PROXY_ESTIMATE',
      rawAbsorptionScore,
      rawLiquidityScore,
      rawVolatilityRegime,
      rawMicroConfidence,
      garchAnnualizedVolPct: Number.isFinite(currentVolPct) ? Number(currentVolPct.toFixed(2)) : null,
      volumeClockStatus: String(quantOut.volumeClockTelemetry?.clockRegime || 'SYNCHRONIZED_EQUILIBRIUM'),
      provenanceClassification: 'INTERNAL_GDF_SCIENTIFIC_CORE',
    };
  } else {
    layer4RawMicro = {
      layer: 4,
      layerName: 'RAW_MICROSTRUCTURE_STATE',
      asset,
      timeframe,
      currentPrice: currentPrice ?? 0,
      equilibriumPrice: currentPrice ?? 0,
      atr: 0,
      rawMicroDriftScore: 0,
      rawOfiImbalance: 0,
      rawOfiProvenance: 'OHLCV_PROXY_ESTIMATE',
      rawAbsorptionScore: 0,
      rawLiquidityScore: 0,
      rawVolatilityRegime: 'UNAVAILABLE',
      rawMicroConfidence: 0.1,
      garchAnnualizedVolPct: null,
      volumeClockStatus: 'HALTED_INSUFFICIENT_BARS',
      provenanceClassification: 'INTERNAL_GDF_SCIENTIFIC_CORE',
    };
  }

  // Layer 5: Manually Approved External Visual Observations ONLY
  const approvedVisualSummary = vofiOrchestratorService.getApprovedExternalVisualSummaryForAsset(asset);
  if (approvedVisualSummary.pendingExcludedCount > 0 && approvedVisualSummary.approvedCount === 0) {
    failureDiagnostics.push({
      code: 'VISUAL_PENDING_UNAPPROVED',
      severity: 'INFO',
      layer: 5,
      message: approvedVisualSummary.provenanceNote,
    });
  }
  const layer5ApprovedVisual: ApprovedExternalVisualLayerSnapshot = {
    layer: 5,
    layerName: 'EXTERNAL_VISUAL_OBSERVATION_LAYER',
    dataOriginTag: 'USER_PROVIDED_EXTERNAL_DATA',
    asset,
    approvedCount: approvedVisualSummary.approvedCount,
    pendingExcludedCount: approvedVisualSummary.pendingExcludedCount,
    weightedConfidence: approvedVisualSummary.weightedConfidence,
    visualOrderFlowBias: approvedVisualSummary.visualOrderFlowBias,
    basisAdjustedZeroGammaLevel: approvedVisualSummary.basisAdjustedZeroGammaLevel,
    basisAdjustedCallWallLevel: approvedVisualSummary.basisAdjustedCallWallLevel,
    basisAdjustedPutWallLevel: approvedVisualSummary.basisAdjustedPutWallLevel,
    basisLabel: approvedVisualSummary.basisLabel,
    crossMarketDetected: approvedVisualSummary.crossMarketDetected,
    provenanceNote: approvedVisualSummary.provenanceNote,
  };

  // Layer 6: Asset-Specific Opening Range Breakout (Current Trading Day Only)
  const layer6Orb = evaluateAssetOpeningRangeBreakout({
    asset,
    candles: orbCandles,
    intervalStepSeconds: orbStepSec,
    windowMinutes: orbWindowMinutes,
    btcAnchorMode: btcOrbAnchorMode,
    atr: layer4RawMicro.atr > 0 ? layer4RawMicro.atr : undefined,
  });
  if (layer6Orb.status === 'INSUFFICIENT_INTRADAY_DATA') {
    failureDiagnostics.push({
      code: 'MISSING_INTRADAY_ORB_BARS',
      severity: 'INFO',
      layer: 6,
      message: layer6Orb.mathFeatures.orbLiquidityInteractionNote,
    });
  }

  // Layer 7: Hierarchical Conditioning X_t = g(micro + approvedVisual + ORB | M_t)
  const layer7HierarchicalOutput = computeHierarchicalConditioning({
    timeframe,
    rawMicro: layer4RawMicro,
    approvedVisual: layer5ApprovedVisual,
    orb: layer6Orb,
    macroStateMt: macroMultiDte.layer3MacroMultiDte.macroStateMt,
  });

  return {
    schemaVersion: 'GDF-HIERARCHICAL-3.0',
    computedAtIso: new Date().toISOString(),
    asset,
    timeframe,
    timeframeDominanceMode: layer7HierarchicalOutput.timeframeDominanceMode,
    frontendRecalculationForbidden: true,
    layer1Market: marketBundle.layer1Market,
    layer2LocalGreeks: macroMultiDte.layer2LocalGreeks,
    layer3MacroMultiDte: macroMultiDte.layer3MacroMultiDte,
    layer4RawMicro,
    layer5ApprovedVisual,
    layer6Orb,
    layer7HierarchicalOutput,
    failureDiagnostics,
  };
}

/**
 * Secondary Cross-Asset Comparative View across XAUUSD, US100, and BTC.
 * Each asset maintains its own independent mathematical state and options term structure.
 */
export async function evaluateMultiAssetComparisonSnapshot(
  timeframe = '15m',
): Promise<MultiAssetComparisonSnapshot> {
  const assets: GdfSupportedAsset[] = ['XAUUSD', 'US100', 'BTC'];
  const snapshots = await Promise.all(
    assets.map((asset) => evaluateHierarchicalMultiScaleSnapshot({ asset, timeframe })),
  );

  const entries: MultiAssetComparisonEntry[] = snapshots.map((s) => ({
    asset: s.asset,
    instrumentIdentity: s.layer1Market.instrumentIdentity,
    currentPrice: s.layer1Market.currentPrice,
    delayClass: s.layer1Market.delayClass,
    crossInstrumentBasisPct: s.layer1Market.crossInstrumentBasis.basisPct,
    macroRegimeLabel: s.layer3MacroMultiDte.macroStateMt.macroRegimeLabel,
    gammaStabilizationRegime: s.layer3MacroMultiDte.macroStateMt.gammaStabilizationRegime,
    macroBiasScore: s.layer3MacroMultiDte.macroStateMt.macroBiasScore,
    rawMicroScore: s.layer7HierarchicalOutput.rawCompositeMicroScore,
    conditionedScore: s.layer7HierarchicalOutput.conditionedCompositeScore,
    divergenceState: s.layer7HierarchicalOutput.divergenceDiagnostics.divergenceState,
    orbStatus: s.layer6Orb.status,
    orbBreakoutState: s.layer6Orb.mathFeatures.breakoutState,
    approvedVisualCount: s.layer5ApprovedVisual.approvedCount,
  }));

  const alignedCount = entries.filter((e) => e.divergenceState === 'ALIGNED').length;
  const divergentAssets = entries
    .filter((e) => e.divergenceState === 'STRUCTURAL_DIVERGENCE')
    .map((e) => e.asset);

  const crossAssetSummaryEn =
    divergentAssets.length > 0
      ? `Cross-asset scan (${timeframe}): ${alignedCount}/3 assets micro-macro aligned; structural micro–macro divergence active on ${divergentAssets.join(', ')}.`
      : `Cross-asset scan (${timeframe}): ${alignedCount}/3 assets micro-macro aligned across XAUUSD, US100, and BTC (independent state models, zero silent instrument mixing).`;

  return {
    schemaVersion: 'GDF-MULTI-ASSET-COMPARISON-3.0',
    computedAtIso: new Date().toISOString(),
    timeframe,
    assets: entries,
    crossAssetSummaryEn,
  };
}
