/**
 * @file src/services/vofi/visualEventReconstructionEngine.ts
 * @description Temporal Visual Event Reconstruction Engine for GDF VOFI.
 *
 * Tracks sequential frames per source (using calibrated price when available, or normalizedY when uncalibrated)
 * and strictly distinguishes:
 * - DIRECT_VISUAL_OBSERVATION: raw detected liquidity appearance, disappearance (with explicit non-execution
 *   honesty disclaimer), growth, movement, persistence, executed trade clusters, and frame baselines.
 * - RECONSTRUCTED_INTERPRETATION: higher-order temporal inferences such as price approaching liquidity,
 *   price interacting with liquidity, absorption candidates, liquidity sweep candidates, and price reactions.
 */

import crypto from 'node:crypto';
import type {
  VofiCaptureMethod,
  VofiDetectedLiquidityBand,
  VofiEpistemicObservationKind,
  VofiEventType,
  VofiEvidenceReference,
  VofiNormalizedObservation,
  VofiPlatformRecognitionResult,
} from '../../contracts/vofiContracts.js';

interface TrackedBandState {
  normalizedY: number;
  estimatedPrice: number | null;
  intensity: number;
  persistenceFrames: number;
  lastSeenFrameIndex: number;
  visibleSizeLabel?: string | null;
}

interface SourceTemporalState {
  frameIndex: number;
  trackedBands: TrackedBandState[];
  lastTradeCentroidY: number | null;
  lastEstimatedPriceUsd: number | null;
  lastAbsorptionFrameIndex: number | null;
}

export interface ReconstructionContext {
  sourceId: string;
  sessionId: string | null;
  youtubeVideoId: string | null;
  channelId: string | null;
  sourceUrl: string;
  captureMethod: VofiCaptureMethod;
  instrumentIdentity: string | null;
  venueIdentity: string | null;
  captureTimestampIso: string;
  estimatedVideoDelaySec: number | null;
  videoPlaybackPositionSec: number | null;
  evidenceRef: VofiEvidenceReference;
  recognition: VofiPlatformRecognitionResult;
}

function makeObservationId(): string {
  return `vofi_obs_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export class VisualEventReconstructionEngine {
  private readonly statesByKey = new Map<string, SourceTemporalState>();

  public resetSourceState(stateKey: string): void {
    this.statesByKey.delete(stateKey);
  }

  public reconstructEvents(
    ctx: ReconstructionContext,
    stateKeyOverride?: string,
  ): VofiNormalizedObservation[] {
    const key = stateKeyOverride ?? (ctx.sessionId ? `sess:${ctx.sessionId}` : `src:${ctx.sourceId}`);
    const prev: SourceTemporalState = this.statesByKey.get(key) ?? {
      frameIndex: 0,
      trackedBands: [],
      lastTradeCentroidY: null,
      lastEstimatedPriceUsd: null,
      lastAbsorptionFrameIndex: null,
    };

    const currentFrameIndex = prev.frameIndex + 1;
    const rec = ctx.recognition;
    const bands = rec.liquidityBands;
    const clusters = rec.tradeClusters;

    const strongestBand: VofiDetectedLiquidityBand | null = bands[0] ?? null;
    const buyClusters = clusters.filter((c) => c.side === 'BUY');
    const sellClusters = clusters.filter((c) => c.side === 'SELL');

    // Determine observed current price (Vision observedCurrentPrice > trade bubble centroid > strongest band; NEVER invented)
    let tradeCentroidY: number | null = null;
    let estimatedPriceUsd: number | null =
      rec.observedCurrentPriceUsd !== null &&
      rec.observedCurrentPriceUsd !== undefined &&
      Number.isFinite(rec.observedCurrentPriceUsd)
        ? Number(rec.observedCurrentPriceUsd.toFixed(2))
        : null;

    if (clusters.length > 0) {
      tradeCentroidY = Number(
        (clusters.reduce((acc, c) => acc + c.normalizedY, 0) / clusters.length).toFixed(4),
      );
      if (estimatedPriceUsd === null) {
        const priced = clusters.map((c) => c.estimatedPrice).filter((p): p is number => p !== null);
        if (priced.length > 0) {
          estimatedPriceUsd = Number((priced.reduce((a, b) => a + b, 0) / priced.length).toFixed(2));
        }
      }
    }
    if (
      estimatedPriceUsd === null &&
      strongestBand?.estimatedPrice !== null &&
      strongestBand?.estimatedPrice !== undefined
    ) {
      estimatedPriceUsd = strongestBand.estimatedPrice;
    }

    // If we have an observed price & calibrated axis but no bubbles, derive current price normalizedY for interaction checks
    let activePriceY: number | null = tradeCentroidY;
    if (
      activePriceY === null &&
      estimatedPriceUsd !== null &&
      rec.calibratedPriceTop !== null &&
      rec.calibratedPriceBottom !== null &&
      rec.calibratedPriceTop > rec.calibratedPriceBottom
    ) {
      const span = rec.calibratedPriceTop - rec.calibratedPriceBottom;
      activePriceY = Number(
        Math.max(0, Math.min(1, (rec.calibratedPriceTop - estimatedPriceUsd) / span)).toFixed(4),
      );
    }

    const estimatedMarketTimestampIso =
      ctx.estimatedVideoDelaySec !== null && Number.isFinite(ctx.estimatedVideoDelaySec)
        ? new Date(
            Date.parse(ctx.captureTimestampIso) - Math.max(0, ctx.estimatedVideoDelaySec) * 1000,
          ).toISOString()
        : null;

    const emitted: VofiNormalizedObservation[] = [];

    const pushEvent = (
      eventType: VofiEventType,
      epistemicKind: VofiEpistemicObservationKind,
      interpretationConfidence: number,
      summaryEn: string,
      extras?: {
        bandPersistenceFrames?: number | null;
        bandDisplacementNormalizedY?: number | null;
        overrideBand?: VofiDetectedLiquidityBand | null;
      },
    ) => {
      const refBand = extras?.overrideBand !== undefined ? extras.overrideBand : strongestBand;
      const estimatedVolumeProxy =
        clusters.length > 0
          ? Number(clusters.reduce((s, c) => s + c.relativeSize, 0).toFixed(4))
          : null;
      const estimatedDeltaProxy =
        rec.estimatedVisualDeltaBias !== null && estimatedVolumeProxy !== null
          ? Number((rec.estimatedVisualDeltaBias * estimatedVolumeProxy).toFixed(4))
          : null;

      emitted.push({
        observationId: makeObservationId(),
        sourceId: ctx.sourceId,
        sessionId: ctx.sessionId,
        youtubeVideoId: ctx.youtubeVideoId,
        channelId: ctx.channelId,
        sourceUrl: ctx.sourceUrl,
        captureMethod: ctx.captureMethod,
        platformRecognition: rec.recognizedPlatform,
        instrumentIdentity: ctx.instrumentIdentity ?? rec.detectedInstrumentText ?? null,
        venueIdentity: ctx.venueIdentity,
        captureTimestampIso: ctx.captureTimestampIso,
        estimatedMarketTimestampIso,
        estimatedVideoDelaySec: ctx.estimatedVideoDelaySec,
        videoPlaybackPositionSec: ctx.videoPlaybackPositionSec,
        eventType,
        epistemicKind,
        visualMeasurements: {
          liquidityBandsCount: bands.length,
          strongestBandNormalizedY: refBand ? refBand.normalizedY : null,
          strongestBandIntensity: refBand ? refBand.intensity : null,
          tradeClustersCount: clusters.length,
          buyClustersCount: buyClusters.length,
          sellClustersCount: sellClusters.length,
          bandPersistenceFrames: extras?.bandPersistenceFrames ?? null,
          bandDisplacementNormalizedY: extras?.bandDisplacementNormalizedY ?? null,
          visualDeltaBias: rec.estimatedVisualDeltaBias,
          footprintImbalanceRatio: rec.footprintImbalanceRatio,
        },
        numericalExtraction: {
          estimatedPriceUsd,
          strongestLiquidityPriceUsd: refBand?.estimatedPrice ?? null,
          priceAxisTopUsd: rec.calibratedPriceTop,
          priceAxisBottomUsd: rec.calibratedPriceBottom,
          extractedAxisTicksUsd: rec.extractedPriceAxisTicks,
          estimatedVolumeProxy,
          estimatedDeltaProxy,
        },
        ocrConfidence: rec.ocrConfidence,
        recognitionConfidence: rec.recognitionConfidence,
        calibrationConfidence: rec.calibrationConfidence,
        interpretationConfidence: Number(Math.max(0, Math.min(1, interpretationConfidence)).toFixed(4)),
        validationStatus:
          estimatedPriceUsd !== null ? 'PENDING_VALIDATION' : 'UNVERIFIABLE_NO_PRICE_OCR',
        validationDetails: {
          gdfReferencePriceUsd: null,
          gdfReferenceTimestampIso: null,
          gdfInstrumentIdentity: null,
          priceDeviationUsd: null,
          priceDeviationPct: null,
          postEventForwardReturnBps: null,
          validationNote:
            estimatedPriceUsd !== null
              ? 'Awaiting cross-check against independent GDF market data.'
              : 'Price axis uncalibrated in visual frame; numerical price validation unavailable.',
        },
        originalEvidenceRef: ctx.evidenceRef,
        summaryEn,
        recognitionModelVersion: rec.adapterVersion,
      });
    };

    // Match current bands against previously tracked bands (prefer calibrated price match when available, else normalizedY)
    const nextTracked: TrackedBandState[] = [];
    const matchedPrevIndices = new Set<number>();

    for (const band of bands) {
      let bestPrevIdx = -1;
      let bestDist = 0.09;
      for (let idx = 0; idx < prev.trackedBands.length; idx++) {
        if (matchedPrevIndices.has(idx)) continue;
        const prevBand = prev.trackedBands[idx];
        let dist = Math.abs(band.normalizedY - prevBand.normalizedY);
        if (
          band.estimatedPrice !== null &&
          prevBand.estimatedPrice !== null &&
          rec.calibratedPriceTop !== null &&
          rec.calibratedPriceBottom !== null &&
          rec.calibratedPriceTop > rec.calibratedPriceBottom
        ) {
          const priceSpan = Math.max(1e-6, rec.calibratedPriceTop - rec.calibratedPriceBottom);
          const normPriceDist = Math.abs(band.estimatedPrice - prevBand.estimatedPrice) / priceSpan;
          dist = Math.min(dist, normPriceDist);
        }
        if (dist < bestDist) {
          bestDist = dist;
          bestPrevIdx = idx;
        }
      }

      const sizeTxt = band.visibleSizeLabel ? ` [visible size: ${band.visibleSizeLabel}]` : '';

      if (bestPrevIdx === -1) {
        nextTracked.push({
          normalizedY: band.normalizedY,
          estimatedPrice: band.estimatedPrice,
          intensity: band.intensity,
          persistenceFrames: 1,
          lastSeenFrameIndex: currentFrameIndex,
          visibleSizeLabel: band.visibleSizeLabel ?? null,
        });
        if (band.intensity >= 0.58) {
          pushEvent(
            'LIQUIDITY_APPEARANCE',
            'DIRECT_VISUAL_OBSERVATION',
            rec.recognitionConfidence * 0.9,
            `New ${band.polarityGuess.toLowerCase()} liquidity zone appeared at y=${band.normalizedY}${
              band.estimatedPrice !== null ? ` (~$${band.estimatedPrice})` : ''
            }${sizeTxt} with intensity ${band.intensity.toFixed(2)}.`,
            { bandPersistenceFrames: 1, overrideBand: band },
          );
        }
      } else {
        matchedPrevIndices.add(bestPrevIdx);
        const old = prev.trackedBands[bestPrevIdx];
        const persistenceFrames = old.persistenceFrames + 1;
        const displacementY = Number((band.normalizedY - old.normalizedY).toFixed(4));
        const intensityDelta = band.intensity - old.intensity;

        nextTracked.push({
          normalizedY: band.normalizedY,
          estimatedPrice: band.estimatedPrice,
          intensity: band.intensity,
          persistenceFrames,
          lastSeenFrameIndex: currentFrameIndex,
          visibleSizeLabel: band.visibleSizeLabel ?? old.visibleSizeLabel ?? null,
        });

        if (intensityDelta >= 0.14) {
          pushEvent(
            'LIQUIDITY_GROWTH',
            'DIRECT_VISUAL_OBSERVATION',
            rec.recognitionConfidence * 0.88,
            `Liquidity zone strengthened (+${(intensityDelta * 100).toFixed(0)}% intensity) at y=${band.normalizedY}${
              band.estimatedPrice !== null ? ` (~$${band.estimatedPrice})` : ''
            }${sizeTxt}.`,
            { bandPersistenceFrames: persistenceFrames, overrideBand: band },
          );
        }

        if (Math.abs(displacementY) >= 0.03) {
          pushEvent(
            'LIQUIDITY_MOVEMENT',
            'DIRECT_VISUAL_OBSERVATION',
            rec.recognitionConfidence * 0.86,
            `Liquidity zone shifted by dy=${displacementY > 0 ? '+' : ''}${displacementY} to y=${band.normalizedY}${
              band.estimatedPrice !== null ? ` (~$${band.estimatedPrice})` : ''
            }${sizeTxt}.`,
            {
              bandPersistenceFrames: persistenceFrames,
              bandDisplacementNormalizedY: displacementY,
              overrideBand: band,
            },
          );
        } else if (persistenceFrames === 3 || (persistenceFrames > 3 && persistenceFrames % 5 === 0)) {
          pushEvent(
            'LIQUIDITY_PERSISTENCE',
            'DIRECT_VISUAL_OBSERVATION',
            rec.recognitionConfidence * 0.92,
            `Liquidity zone persisted across ${persistenceFrames} consecutive sampled frames at y=${band.normalizedY}${
              band.estimatedPrice !== null ? ` (~$${band.estimatedPrice})` : ''
            }${sizeTxt}.`,
            { bandPersistenceFrames: persistenceFrames, overrideBand: band },
          );
        }
      }
    }

    // Check for disappeared bands (present previously with strong intensity, now absent)
    // CRITICAL HONESTY: Never assume disappeared liquidity was executed!
    for (let idx = 0; idx < prev.trackedBands.length; idx++) {
      if (matchedPrevIndices.has(idx)) continue;
      const vanished = prev.trackedBands[idx];
      if (vanished.intensity >= 0.58) {
        const vanishedBandObj: VofiDetectedLiquidityBand = {
          bandId: `vanished_${idx}`,
          normalizedY: vanished.normalizedY,
          estimatedPrice: vanished.estimatedPrice,
          intensity: vanished.intensity,
          horizontalContinuity: 0,
          relativeThickness: 0,
          polarityGuess: 'UNCLASSIFIED',
          visibleSizeLabel: vanished.visibleSizeLabel ?? null,
        };
        pushEvent(
          'LIQUIDITY_DISAPPEARANCE',
          'DIRECT_VISUAL_OBSERVATION',
          rec.recognitionConfidence * 0.85,
          `Previously visible liquidity zone at y=${vanished.normalizedY}${
            vanished.estimatedPrice !== null ? ` (~$${vanished.estimatedPrice})` : ''
          } disappeared after ${vanished.persistenceFrames} frame(s). Note: visual disappearance may reflect order cancellation, liquidity movement, display/scale shift, or recognition error; execution is NOT assumed.`,
          {
            bandPersistenceFrames: vanished.persistenceFrames,
            overrideBand: vanishedBandObj,
          },
        );

        // If trade clusters simultaneously hit right at the vanished zone's level, log as RECONSTRUCTED sweep candidate
        const nearVanishedClusters = clusters.filter(
          (c) => Math.abs(c.normalizedY - vanished.normalizedY) <= 0.08,
        );
        if (nearVanishedClusters.length >= 1) {
          pushEvent(
            'LIQUIDITY_SWEEP_CANDIDATE',
            'RECONSTRUCTED_INTERPRETATION',
            rec.recognitionConfidence * 0.62,
            `Reconstructed sweep candidate: ${nearVanishedClusters.length} visible trade bubble(s) coincided with liquidity disappearance at y=${vanished.normalizedY}${
              vanished.estimatedPrice !== null ? ` (~$${vanished.estimatedPrice})` : ''
            }. Unconfirmed visual candidate (cancellation vs fill cannot be distinguished from video alone).`,
            {
              bandPersistenceFrames: vanished.persistenceFrames,
              overrideBand: vanishedBandObj,
            },
          );
        }
      }
    }

    // Executed trade cluster direct visual observation
    if (clusters.length > 0) {
      const largeCount = clusters.filter((c) => c.relativeSize >= 0.35).length;
      pushEvent(
        'EXECUTED_TRADE_CLUSTER',
        'DIRECT_VISUAL_OBSERVATION',
        rec.recognitionConfidence * 0.9,
        `Detected ${clusters.length} visible executed-volume bubble(s) (${buyClusters.length} buy / ${sellClusters.length} sell; ${largeCount} large) on ${rec.recognizedPlatform}.`,
      );
    }

    // Reconstructed Interpretation: Price Approaching or Interacting with Visible Liquidity
    if (activePriceY !== null && nextTracked.length > 0) {
      const primaryZone = nextTracked[0];
      const currentDistY = Math.abs(activePriceY - primaryZone.normalizedY);
      if (currentDistY <= 0.045) {
        pushEvent(
          'PRICE_INTERACTING_WITH_LIQUIDITY',
          'RECONSTRUCTED_INTERPRETATION',
          rec.recognitionConfidence * 0.72,
          `Reconstructed interaction: observed price/activity (y=${activePriceY}${
            estimatedPriceUsd !== null ? `, ~$${estimatedPriceUsd}` : ''
          }) is actively touching visible liquidity zone at y=${primaryZone.normalizedY}${
            primaryZone.estimatedPrice !== null ? ` (~$${primaryZone.estimatedPrice})` : ''
          }.`,
          { bandPersistenceFrames: primaryZone.persistenceFrames },
        );
      } else if (
        prev.lastTradeCentroidY !== null &&
        currentDistY <= 0.14 &&
        currentDistY < Math.abs(prev.lastTradeCentroidY - primaryZone.normalizedY) - 0.025
      ) {
        pushEvent(
          'PRICE_APPROACHING_LIQUIDITY',
          'RECONSTRUCTED_INTERPRETATION',
          rec.recognitionConfidence * 0.68,
          `Reconstructed approach: observed price/activity moved closer (distY=${currentDistY.toFixed(3)}) toward visible liquidity zone at y=${primaryZone.normalizedY}${
            primaryZone.estimatedPrice !== null ? ` (~$${primaryZone.estimatedPrice})` : ''
          }.`,
          { bandPersistenceFrames: primaryZone.persistenceFrames },
        );
      }
    }

    // Reconstructed Interpretation: Absorption Candidate
    let absorptionDetectedThisFrame = false;
    if (clusters.length >= 2 && nextTracked.length > 0) {
      for (const band of nextTracked) {
        if (band.persistenceFrames < 2 || band.intensity < 0.6) continue;
        const nearBandClusters = clusters.filter((c) => Math.abs(c.normalizedY - band.normalizedY) <= 0.08);
        if (nearBandClusters.length >= 2) {
          absorptionDetectedThisFrame = true;
          pushEvent(
            'ABSORPTION_CANDIDATE',
            'RECONSTRUCTED_INTERPRETATION',
            rec.recognitionConfidence * 0.68,
            `Reconstructed absorption candidate: ${nearBandClusters.length} execution clusters interacted with persistent liquidity band (age=${band.persistenceFrames} frames) at y=${band.normalizedY}${
              band.estimatedPrice !== null ? ` (~$${band.estimatedPrice})` : ''
            } while liquidity remained intact.`,
            { bandPersistenceFrames: band.persistenceFrames },
          );
          break;
        }
      }
    }

    // Reconstructed Interpretation: Price Reaction after prior frame execution/absorption
    if (
      tradeCentroidY !== null &&
      prev.lastTradeCentroidY !== null &&
      Math.abs(tradeCentroidY - prev.lastTradeCentroidY) >= 0.06
    ) {
      const movedUp = tradeCentroidY < prev.lastTradeCentroidY;
      const deltaY = Number((tradeCentroidY - prev.lastTradeCentroidY).toFixed(4));
      pushEvent(
        'PRICE_REACTION',
        'RECONSTRUCTED_INTERPRETATION',
        rec.recognitionConfidence * 0.64,
        `Reconstructed ${movedUp ? 'upward' : 'downward'} visual price reaction (dy=${deltaY})${
          prev.lastAbsorptionFrameIndex === currentFrameIndex - 1
            ? ' immediately following absorption candidate'
            : ''
        }.`,
        { bandDisplacementNormalizedY: deltaY },
      );
    }

    // Baseline observation if no specific delta event fired
    if (emitted.length === 0) {
      pushEvent(
        'FRAME_OBSERVATION_BASELINE',
        'DIRECT_VISUAL_OBSERVATION',
        rec.recognitionConfidence * 0.8,
        `Baseline visual frame captured via ${ctx.captureMethod}; recognized profile ${rec.recognizedPlatform} (${(
          rec.recognitionConfidence * 100
        ).toFixed(0)}%).`,
      );
    }

    this.statesByKey.set(key, {
      frameIndex: currentFrameIndex,
      trackedBands: nextTracked.slice(0, 12),
      lastTradeCentroidY: activePriceY ?? prev.lastTradeCentroidY,
      lastEstimatedPriceUsd: estimatedPriceUsd ?? prev.lastEstimatedPriceUsd,
      lastAbsorptionFrameIndex: absorptionDetectedThisFrame
        ? currentFrameIndex
        : prev.lastAbsorptionFrameIndex,
    });

    return emitted;
  }
}

export const visualEventReconstructionEngine = new VisualEventReconstructionEngine();
