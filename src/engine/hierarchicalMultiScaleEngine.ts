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
  AgreementDetectorItem,
  ApprovedExternalVisualLayerSnapshot,
  AssetOpeningRangeBreakoutSnapshot,
  BookmapMicrostructurePayload,
  BtcOrbAnchorMode,
  ChartGammaStructureOverlay,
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
  UnifiedDecisionSynthesis,
} from '../contracts/hierarchicalArchitectureContracts.js';
import { AdaptiveDPObserver, evaluatePureQuantPipeline } from './quantEngine.js';
import { evaluateMacroMultiDteForAsset, MODELED_GAMMA_LABEL } from './macroMultiDteEngine.js';
import { evaluateAssetOpeningRangeBreakout } from './openingRangeBreakoutEngine.js';
import { fetchUnifiedAssetMarketBundle } from '../services/multiAssetMarketService.js';
import { vofiOrchestratorService } from '../services/vofi/vofiOrchestratorService.js';
import { fetchVerifiedMacroWaterfall } from '../services/realDataWaterfall.js';
import {
  applySpotBasisToCandles,
  fetchBookmapMicrostructurePayload,
} from '../services/bookmapMicrostructureService.js';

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
 * Pure deterministic Two-Regime + Single Integration Rule synthesizer.
 * Subordinates all existing engines (Multi-DTE Greeks, L2 Order Book + Tape, Latent State / Residual,
 * ORB Structure, Approved Visual Capture) as agreement/disagreement detectors feeding one clear
 * Confidence / Agreement score and plain-language decision cockpit.
 */
export function buildUnifiedDecisionSynthesis(params: {
  asset: GdfSupportedAsset;
  timeframe: string;
  spotReferencePrice: number | null;
  macroStateMt: MacroPositioningStateMt;
  rawMicro: RawMicrostructureLayerSnapshot;
  bookmap: BookmapMicrostructurePayload;
  orb: AssetOpeningRangeBreakoutSnapshot;
  approvedVisual: ApprovedExternalVisualLayerSnapshot;
  hierarchical: HierarchicalConditionedOutput;
  gammaOverlay?: ChartGammaStructureOverlay;
  projectionRange: {
    coreLow: number | null;
    coreHigh: number | null;
    outerLow: number | null;
    outerHigh: number | null;
    median: number | null;
  };
}): UnifiedDecisionSynthesis {
  const macroOperational = params.macroStateMt.status !== 'UNAVAILABLE';
  const hasOptionsGamma =
    params.gammaOverlay !== undefined
      ? params.gammaOverlay.available
      : params.macroStateMt.status === 'OPERATIONAL';
  const macroBias = macroOperational ? clamp(params.macroStateMt.macroBiasScore, -1, 1) : 0;
  const microOfi = params.bookmap.hasRealL2Book
    ? params.bookmap.orderFlowImbalance.ofiScore
    : params.rawMicro.rawOfiImbalance;
  const latentDir = params.rawMicro.rawMicroDriftScore;
  const orbDir = params.orb.mathFeatures.orbMicroDriftBias;
  const visDir = params.approvedVisual.approvedCount > 0 ? params.approvedVisual.visualOrderFlowBias : 0;

  const refDirection = macroOperational && Math.abs(macroBias) >= 0.08 ? Math.sign(macroBias) : Math.sign(params.hierarchical.conditionedCompositeScore || microOfi || 1);

  const classifyAgreement = (score: number, available: boolean): AgreementDetectorItem['agreementState'] => {
    if (!available) return 'UNAVAILABLE';
    if (Math.abs(score) < 0.08) return 'NEUTRAL';
    return Math.sign(score) === refDirection ? 'AGREE' : 'DISAGREE';
  };

  const detectors: AgreementDetectorItem[] = [
    {
      detectorId: 'MULTI_DTE_MACRO',
      label: 'Multi-DTE Options & Macro Regime',
      role: 'MACRO_REGIME',
      directionScore: Number(macroBias.toFixed(3)),
      agreementState: macroOperational ? (Math.abs(macroBias) < 0.08 ? 'NEUTRAL' : 'AGREE') : 'UNAVAILABLE',
      weight: 0.36,
      provenanceTag: '5-BUCKET LOCAL GREEKS + MACRO',
      reasonEn: macroOperational
        ? `${params.macroStateMt.macroRegimeLabel.replace(/_/g, ' ')} (M_t ${macroBias >= 0 ? '+' : ''}${macroBias.toFixed(2)}, ${params.macroStateMt.gammaStabilizationRegime.replace(/_/g, ' ')}).`
        : 'Macro options term structure currently unavailable.',
    },
    {
      detectorId: 'L2_ORDER_FLOW',
      label:
        params.asset === 'XAUUSD'
          ? 'PAXG L2 Order Book & Trade Tape (Spot-Converted)'
          : params.asset === 'BTC'
            ? 'BTCUSDT L2 Order Book & Trade Tape'
            : 'US100 Volume-at-Price Proxy',
      role: 'MICRO_PRIMARY',
      directionScore: Number(microOfi.toFixed(3)),
      agreementState: classifyAgreement(microOfi, params.bookmap.provenance !== 'UNAVAILABLE'),
      weight: 0.28,
      provenanceTag: params.bookmap.hasRealL2Book
        ? params.asset === 'XAUUSD'
          ? 'FREE PAXG L2 PROXY'
          : 'FREE CRYPTO L2'
        : 'OHLCV PROXY',
      reasonEn: params.bookmap.hasRealL2Book
        ? `${params.bookmap.orderFlowImbalance.stateLabel.replace(/_/g, ' ')} (OFI ${microOfi >= 0 ? '+' : ''}${microOfi.toFixed(2)}, ${params.bookmap.orderFlowImbalance.largeBuyCount} large buys vs ${params.bookmap.orderFlowImbalance.largeSellCount} large sells).`
        : 'Derived from delayed OHLCV volume-at-price shelves (no free CME L2).',
    },
    {
      detectorId: 'LATENT_STATE_RESIDUAL',
      label: 'Kalman Latent State & Residual Flow',
      role: 'SUPPORTING_DETECTOR',
      directionScore: Number(latentDir.toFixed(3)),
      agreementState: classifyAgreement(latentDir, params.rawMicro.rawVolatilityRegime !== 'UNAVAILABLE'),
      weight: 0.16,
      provenanceTag: 'FILTERED ESTIMATE',
      reasonEn: `Filtered drift ${latentDir >= 0 ? '+' : ''}${latentDir.toFixed(2)} in ${params.rawMicro.rawVolatilityRegime.replace(/_/g, ' ')} vol regime.`,
    },
    {
      detectorId: 'ORB_STRUCTURE',
      label: `Opening Range (${params.orb.anchorLabel})`,
      role: 'SUPPORTING_DETECTOR',
      directionScore: Number(orbDir.toFixed(3)),
      agreementState: classifyAgreement(orbDir, params.orb.status === 'FIXED' || params.orb.status === 'FORMING'),
      weight: 0.12,
      provenanceTag: params.orb.isConventionalSession ? 'CONVENTIONAL ANCHOR' : 'SESSION ANCHOR',
      reasonEn:
        params.orb.status === 'FIXED' || params.orb.status === 'FORMING'
          ? `${params.orb.mathFeatures.breakoutState.replace(/_/g, ' ')} (${params.orb.status}).`
          : `ORB ${params.orb.status.replace(/_/g, ' ')} for current day.`,
    },
    {
      detectorId: 'EXTERNAL_VISUAL',
      label: 'Approved External Visual Observations',
      role: 'SECONDARY_VISUAL',
      directionScore: Number(visDir.toFixed(3)),
      agreementState: classifyAgreement(visDir, params.approvedVisual.approvedCount > 0),
      weight: 0.08,
      provenanceTag: 'USER_PROVIDED_EXTERNAL_DATA',
      reasonEn:
        params.approvedVisual.approvedCount > 0
          ? `${params.approvedVisual.approvedCount} approved visual observation(s), bias ${visDir >= 0 ? '+' : ''}${visDir.toFixed(2)}.`
          : 'No manually approved external visual observation active (secondary optional input).',
    },
  ];

  let activeWeight = 0;
  let agreedWeight = 0;
  let disagreedWeight = 0;
  for (const d of detectors) {
    if (d.agreementState === 'UNAVAILABLE') continue;
    activeWeight += d.weight;
    if (d.agreementState === 'AGREE') agreedWeight += d.weight;
    else if (d.agreementState === 'DISAGREE') disagreedWeight += d.weight;
    else agreedWeight += d.weight * 0.5;
  }

  const rawAgreementRatio = activeWeight > 0 ? agreedWeight / activeWeight : 0.5;
  const macroMicroConflict =
    macroOperational &&
    Math.abs(macroBias) >= 0.1 &&
    Math.abs(microOfi) >= 0.12 &&
    Math.sign(macroBias) !== Math.sign(microOfi);

  const agreementScorePct = Math.round(clamp(rawAgreementRatio * 100, 5, 98));

  let integrationStatus: UnifiedDecisionSynthesis['integrationRule']['status'] = 'MIXED_CAUTION';
  let confidenceBase = params.hierarchical.adjustedMicroConfidence * 0.55 + rawAgreementRatio * 0.45;
  let conflictWarningEn: string | null = null;

  const chainDiagSummary =
    params.gammaOverlay?.chainDiagnostics && params.gammaOverlay.chainDiagnostics.length > 0
      ? params.gammaOverlay.chainDiagnostics.join(' | ')
      : null;

  if (!macroOperational) {
    integrationStatus = 'MACRO_UNAVAILABLE';
    confidenceBase = Math.min(0.45, confidenceBase);
    conflictWarningEn = chainDiagSummary
      ? `Macro options positioning unavailable (${chainDiagSummary}) — confidence is capped at 45% until Macro Regime is restored.`
      : 'Macro options positioning unavailable — confidence is capped until Macro Regime is restored.';
  } else if (!hasOptionsGamma) {
    integrationStatus = 'MACRO_UNAVAILABLE';
    confidenceBase = Math.min(0.45, confidenceBase);
    conflictWarningEn = chainDiagSummary
      ? `Options gamma chain unavailable (${chainDiagSummary}) — running on macro yields + microstructure with confidence capped at 45% (zero fabrication).`
      : 'Options gamma chain unavailable — confidence capped at 45% until free options data recovers (zero fabrication).';
  } else if (
    params.hierarchical.divergenceDiagnostics.divergenceState === 'STRUCTURAL_DIVERGENCE' ||
    macroMicroConflict
  ) {
    integrationStatus = 'CONFLICT_REDUCED_CONFIDENCE';
    confidenceBase = Math.min(0.52, confidenceBase * 0.72);
    const macroDirWord = macroBias >= 0 ? 'bullish' : 'bearish';
    const microDirWord = microOfi >= 0 ? 'buying' : 'selling';
    conflictWarningEn = `Macro–Micro Conflict: Macro Regime leans ${macroDirWord} (${macroBias >= 0 ? '+' : ''}${macroBias.toFixed(2)}), while short-term microstructure shows ${microDirWord} pressure (${microOfi >= 0 ? '+' : ''}${microOfi.toFixed(2)}). Confidence reduced; short-term moves face background friction.`;
  } else if (agreementScorePct >= 66 && disagreedWeight <= 0.2) {
    integrationStatus = 'ALIGNED_HIGH_CONVICTION';
    confidenceBase = Math.min(0.92, confidenceBase * 1.15);
  }

  const confidenceScorePct = Math.round(clamp(confidenceBase * 100, 12, 92));

  const macroBiasLabel: UnifiedDecisionSynthesis['macroRegime']['biasLabel'] = !macroOperational
    ? 'UNAVAILABLE'
    : macroBias >= 0.12
      ? 'BULLISH_TAILWIND'
      : macroBias <= -0.12
        ? 'BEARISH_HEADWIND'
        : 'NEUTRAL_BALANCED';

  const macroDrivers: string[] = [];
  if (params.macroStateMt.dominantDteBucket) {
    macroDrivers.push(`Dominant gamma horizon: ${params.macroStateMt.dominantDteBucket.replace(/_/g, ' ')}`);
  }
  if (params.macroStateMt.aggregateZeroGammaFlipChartMapped !== null) {
    macroDrivers.push(`Zero Gamma Flip: $${params.macroStateMt.aggregateZeroGammaFlipChartMapped.toFixed(1)}`);
  }
  if (params.gammaOverlay?.available) {
    if (params.gammaOverlay.callWall !== null) {
      macroDrivers.push(`Call Wall: $${params.gammaOverlay.callWall.toFixed(1)}`);
    }
    if (params.gammaOverlay.putWall !== null) {
      macroDrivers.push(`Put Wall: $${params.gammaOverlay.putWall.toFixed(1)}`);
    }
  }
  if (params.macroStateMt.macroFactors.tipsRealYield10Y !== null) {
    macroDrivers.push(`10Y Real Yield: ${params.macroStateMt.macroFactors.tipsRealYield10Y.toFixed(2)}%`);
  }
  if (params.macroStateMt.macroFactors.dxyIndex !== null) {
    macroDrivers.push(`DXY: ${params.macroStateMt.macroFactors.dxyIndex.toFixed(2)}`);
  }

  const bidWalls = params.bookmap.detectedWalls.filter((w) => w.side === 'BID').slice(0, 2);
  const askWalls = params.bookmap.detectedWalls.filter((w) => w.side === 'ASK').slice(0, 2);
  const wallSummaryEn =
    bidWalls.length > 0 || askWalls.length > 0
      ? `Resting walls — Bid: ${bidWalls.map((w) => `$${w.price.toFixed(1)} (${w.status.toLowerCase()})`).join(', ') || 'none'} · Ask: ${askWalls.map((w) => `$${w.price.toFixed(1)} (${w.status.toLowerCase()})`).join(', ') || 'none'}`
      : 'No dominant resting liquidity walls above intensity threshold.';

  const tapeSummaryEn = params.bookmap.hasRealTradeTape
    ? `Aggressive flow: $${Math.round(params.bookmap.orderFlowImbalance.aggressiveBuyNotionalUsd).toLocaleString()} buy vs $${Math.round(params.bookmap.orderFlowImbalance.aggressiveSellNotionalUsd).toLocaleString()} sell (${params.bookmap.orderFlowImbalance.largeBuyCount} large buy / ${params.bookmap.orderFlowImbalance.largeSellCount} large sell prints).`
    : 'Real-time exchange trade tape unavailable on free tier (OHLCV proxy active).';

  const reasonsEn: string[] = [];
  reasonsEn.push(
    macroOperational
      ? `Macro background is ${macroBiasLabel.replace(/_/g, ' ').toLowerCase()} with ${params.macroStateMt.gammaStabilizationRegime === 'POSITIVE_GAMMA_DAMPING' ? 'positive gamma (damping volatility / favoring mean reversion)' : params.macroStateMt.gammaStabilizationRegime === 'NEGATIVE_GAMMA_AMPLIFYING' ? 'negative gamma (amplifying directional expansion)' : 'neutral gamma structure'}.`
      : 'Macro options positioning is unavailable; relying on short-term microstructure with capped confidence.',
  );
  reasonsEn.push(
    params.bookmap.hasRealL2Book
      ? `Microstructure shows ${params.bookmap.orderFlowImbalance.stateLabel.replace(/_/g, ' ').toLowerCase()} (OFI ${microOfi >= 0 ? '+' : ''}${microOfi.toFixed(2)}) with ${params.bookmap.detectedWalls.length} tracked liquidity walls.`
      : `Microstructure uses delayed OHLCV volume-at-price shelves (${params.rawMicro.rawVolatilityRegime.replace(/_/g, ' ').toLowerCase()} volatility).`,
  );
  if (conflictWarningEn) {
    reasonsEn.push(conflictWarningEn);
  } else {
    reasonsEn.push(
      `Integration rule: Macro and microstructure are aligned (${agreementScorePct}% detector agreement), reinforcing ${params.hierarchical.timeframeDominanceMode === 'MACRO_MULTI_DTE_DOMINANT' ? 'higher-timeframe macro positioning' : 'horizon-adjusted tactical flow'}.`,
    );
  }
  if (params.orb.status === 'FIXED' || params.orb.status === 'FORMING') {
    reasonsEn.push(
      `Supporting ORB (${params.orb.anchorLabel}): ${params.orb.mathFeatures.breakoutState.replace(/_/g, ' ').toLowerCase()}.`,
    );
  }
  if (params.approvedVisual.approvedCount > 0) {
    reasonsEn.push(
      `Manual external visual input (${params.approvedVisual.approvedCount} approved): bias ${visDir >= 0 ? '+' : ''}${visDir.toFixed(2)}.`,
    );
  }

  const honestyDisclosures: string[] = [params.bookmap.proxyDisclosure];
  honestyDisclosures.push(
    params.gammaOverlay?.modeledLabel
      ? `${params.gammaOverlay.modeledLabel} (+Call GEX / -Put GEX)`
      : `${MODELED_GAMMA_LABEL} (+Call GEX / -Put GEX)`,
  );
  if (params.asset === 'XAUUSD') {
    honestyDisclosures.push(
      `Gold gamma uses free delayed (~15m) GLD ETF options (${params.gammaOverlay?.providerName || 'Yahoo / Nasdaq OPRA'}) mapped onto the XAU/USD spot scale.`,
    );
  } else if (params.asset === 'US100') {
    honestyDisclosures.push(
      `US100 candles (^NDX) and QQQ/^NDX options (${params.gammaOverlay?.providerName || 'Yahoo / Nasdaq OPRA'}) carry ~15m public delay; no free CME NQ L2 book exists.`,
    );
  } else {
    honestyDisclosures.push(
      'BTC options use free real-time Deribit public Black-76 Greeks; 09:30 ET ORB is a conventional institutional-flow anchor.',
    );
  }

  const tfLabelMap: Record<string, string> = {
    '1m': 'Next 24 min (1m micro)',
    '5m': 'Next 2h (5m tactical)',
    '15m': 'Next 6h (15m intraday)',
    '30m': 'Next 12h (30m intraday)',
    '1h': 'Next 24h (1h swing)',
    '4h': 'Next 4d (4h macro)',
    '1d': 'Next 24d (1D macro)',
  };

  return {
    schemaVersion: 'GDF-UNIFIED-TWO-REGIME-1.0',
    computedAtIso: new Date().toISOString(),
    asset: params.asset,
    timeframe: params.timeframe,
    horizonLabel: tfLabelMap[params.timeframe] || `${params.timeframe} horizon`,
    spotReferencePrice: params.spotReferencePrice,
    priceUnitLabel:
      params.asset === 'XAUUSD'
        ? 'XAU/USD Spot-Referenced (via PAXG L2)'
        : params.asset === 'US100'
          ? 'US100 (^NDX Cash Index)'
          : 'BTC/USD Spot',
    projectionRange: {
      ...params.projectionRange,
      horizonDescriptionEn: `Calibrated P25–P75 core / P5–P95 outer range conditioned by ${params.macroStateMt.gammaStabilizationRegime.replace(/_/g, ' ').toLowerCase()}.`,
    },
    macroRegime: {
      biasLabel: macroBiasLabel,
      gammaRegime: params.macroStateMt.gammaStabilizationRegime,
      biasScore: Number(macroBias.toFixed(3)),
      dominantDteBucket: params.macroStateMt.dominantDteBucket,
      summaryEn: params.macroStateMt.explanationEn,
      keyDrivers: macroDrivers,
      gammaModeledLabel: params.gammaOverlay?.modeledLabel || MODELED_GAMMA_LABEL,
      gammaDataAgeSec: params.gammaOverlay?.dataAgeSec ?? null,
      gammaDelayDisclosure: params.gammaOverlay?.delayDisclosure,
      gammaDiagnostics: params.gammaOverlay?.chainDiagnostics || [],
    },
    microRegime: {
      stateLabel: params.bookmap.orderFlowImbalance.stateLabel,
      ofiScore: Number(microOfi.toFixed(3)),
      l2SourceLabel: params.bookmap.l2SourceProvider,
      liquiditySummaryEn: params.bookmap.orderFlowImbalance.provenanceNote,
      wallSummaryEn,
      tapeSummaryEn,
    },
    integrationRule: {
      status: integrationStatus,
      confidenceScorePct,
      agreementScorePct,
      macroConditioningSummaryEn: `Macro Q=${params.hierarchical.adjustedProcessNoiseQMultiplier.toFixed(2)}x · Shrinkage=${Math.round(params.hierarchical.appliedShrinkageFactor * 100)}% · Macro Weight=${Math.round(params.hierarchical.macroWeightInComposite * 100)}%`,
      conflictWarningEn,
    },
    detectors,
    reasonsEn,
    honestyDisclosures,
  };
}

/**
 * End-to-end Hierarchical Multi-Scale evaluation across all 7 isolated layers for XAUUSD, US100, or BTC.
 * Integrates live free PAXG/BTC L2 Bookmap microstructure, continuous PAXG->XAUUSD spot conversion,
 * background Gamma Structure Overlay, and Unified Two-Regime Decision Synthesis.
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

  // Layer 1 + Live Bookmap L2 Microstructure & PAXG->Spot Basis Conversion (in parallel)
  const [marketBundle, bookmapMicrostructure, liveMacro] = await Promise.all([
    fetchUnifiedAssetMarketBundle(asset, timeframe),
    fetchBookmapMicrostructurePayload({
      asset,
      bypassSpotBasisCache: Boolean(params.forceRefresh),
    }),
    fetchVerifiedMacroWaterfall().catch(() => null),
  ]);
  failureDiagnostics.push(...marketBundle.diagnostics);

  // If US100, rebuild OHLCV volume-at-price shelves using the verified ^NDX candles we just fetched
  const finalBookmap =
    asset === 'US100'
      ? await fetchBookmapMicrostructurePayload({
          asset: 'US100',
          candles: marketBundle.candles,
          timeframeStepSeconds: marketBundle.intervalStepSeconds,
        })
      : bookmapMicrostructure;

  // Continuous PAXG -> XAUUSD Spot Conversion: express Gold candles & currentPrice in spot gold terms!
  const spotBasisUsd =
    asset === 'XAUUSD' && finalBookmap.basisConversion.isConverted
      ? finalBookmap.basisConversion.basisUsd
      : 0;
  const activeCandles: Candle[] =
    spotBasisUsd !== 0 ? applySpotBasisToCandles(marketBundle.candles, spotBasisUsd) : marketBundle.candles;
  const currentPrice =
    activeCandles.length > 0
      ? activeCandles[activeCandles.length - 1].close
      : marketBundle.layer1Market.currentPrice !== null
        ? Number((marketBundle.layer1Market.currentPrice + spotBasisUsd).toFixed(2))
        : null;

  if (spotBasisUsd !== 0) {
    marketBundle.layer1Market.currentPrice = currentPrice;
    marketBundle.layer1Market.instrumentIdentity = 'XAUUSD_SPOT_REFERENCED_VIA_PAXG';
    marketBundle.layer1Market.crossInstrumentBasis.basisFormulaLabel =
      finalBookmap.basisConversion.formulaLabel;
  }

  // If caller is on a higher timeframe (>30m), also fetch 5m intraday candles purely for current-day ORB resolution!
  let orbCandles: Candle[] = activeCandles;
  let orbStepSec = marketBundle.intervalStepSeconds;
  if (marketBundle.intervalStepSeconds > orbWindowMinutes * 60) {
    try {
      const intradayBundle = await fetchUnifiedAssetMarketBundle(asset, '5m');
      if (intradayBundle.candles.length > 0) {
        orbCandles =
          spotBasisUsd !== 0
            ? applySpotBasisToCandles(intradayBundle.candles, spotBasisUsd)
            : intradayBundle.candles;
        orbStepSec = intradayBundle.intervalStepSeconds;
      }
    } catch {
      // Keep original candles; ORB engine will emit honest INSUFFICIENT_INTRADAY_DATA
    }
  }

  // Layers 2 & 3: Local Greeks + 5-Bucket Multi-DTE Macro State M_t + Chart Gamma Overlay (mapped to spot scale!)
  const macroMultiDte = await evaluateMacroMultiDteForAsset(
    asset,
    currentPrice,
    Boolean(params.forceRefresh),
  );
  failureDiagnostics.push(...macroMultiDte.diagnostics);

  // Layer 4: Raw Internal Microstructure State (existing quantEngine + live L2 OFI!)
  let layer4RawMicro: RawMicrostructureLayerSnapshot;
  let projectionRange: UnifiedDecisionSynthesis['projectionRange'] = {
    coreLow: null,
    coreHigh: null,
    outerLow: null,
    outerHigh: null,
    median: currentPrice,
    horizonDescriptionEn: 'Awaiting sufficient bars for horizon range.',
  };

  if (activeCandles.length >= 25 && liveMacro) {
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
      activeCandles,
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
    const ohlcvProxyOfi = Number(
      clamp((shrunkBiasSign || 1) * clamp((vpinScore - 0.35) * 1.5, -1, 1), -1, 1).toFixed(4),
    );
    // Prefer real free L2 + aggTrades OFI whenever available (PAXG for Gold, BTCUSDT for BTC)
    const rawOfiImbalance = finalBookmap.hasRealL2Book
      ? finalBookmap.orderFlowImbalance.ofiScore
      : ohlcvProxyOfi;
    const rawOfiProvenance: RawMicrostructureLayerSnapshot['rawOfiProvenance'] =
      finalBookmap.hasRealL2Book
        ? asset === 'XAUUSD'
          ? 'PAXG_L2_PROXY_SPOT_CONVERTED'
          : 'NATIVE_ORDERBOOK_OBSERVATION'
        : 'OHLCV_PROXY_ESTIMATE';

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

    // Extract horizon-aware projection range (terminal ensemble step in spot-referenced price scale)
    const ens = quantOut.ensemble;
    if (ens && Array.isArray(ens.medianTrack) && ens.medianTrack.length > 0) {
      const idx = ens.medianTrack.length - 1;
      projectionRange = {
        coreLow: Number((ens.lower25?.[idx]?.value ?? quantOut.currentPrice).toFixed(2)),
        coreHigh: Number((ens.upper75?.[idx]?.value ?? quantOut.currentPrice).toFixed(2)),
        outerLow: Number((ens.lower05?.[idx]?.value ?? quantOut.currentPrice).toFixed(2)),
        outerHigh: Number((ens.upper95?.[idx]?.value ?? quantOut.currentPrice).toFixed(2)),
        median: Number((ens.medianTrack[idx]?.value ?? quantOut.currentPrice).toFixed(2)),
        horizonDescriptionEn: `Horizon-aware calibrated quantile corridor (${ens.medianTrack.length} bars ahead).`,
      };
    }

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
      rawOfiProvenance,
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
      rawOfiImbalance: finalBookmap.orderFlowImbalance.ofiScore,
      rawOfiProvenance: finalBookmap.hasRealL2Book
        ? asset === 'XAUUSD'
          ? 'PAXG_L2_PROXY_SPOT_CONVERTED'
          : 'NATIVE_ORDERBOOK_OBSERVATION'
        : 'OHLCV_PROXY_ESTIMATE',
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

  // Layer 6: Asset-Specific Opening Range Breakout (Current Trading Day Only — Spot-Referenced)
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

  // Unified Two-Regime + Single Integration Rule Executive Synthesis
  const unifiedSynthesis = buildUnifiedDecisionSynthesis({
    asset,
    timeframe,
    spotReferencePrice: currentPrice,
    macroStateMt: macroMultiDte.layer3MacroMultiDte.macroStateMt,
    rawMicro: layer4RawMicro,
    bookmap: finalBookmap,
    orb: layer6Orb,
    approvedVisual: layer5ApprovedVisual,
    hierarchical: layer7HierarchicalOutput,
    gammaOverlay: macroMultiDte.gammaChartOverlay,
    projectionRange,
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
    gammaChartOverlay: macroMultiDte.gammaChartOverlay,
    bookmapMicrostructure: finalBookmap,
    unifiedSynthesis,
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
