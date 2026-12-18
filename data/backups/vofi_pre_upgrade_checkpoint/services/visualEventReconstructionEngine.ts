/**
 * @file src/services/vofi/visualEventReconstructionEngine.ts
 * @description Temporal Visual Event Reconstruction Engine for GDF VOFI.
 *
 * Tracks sequential frames per source to distinguish:
 * - DIRECT_VISUAL_OBSERVATION: raw detected liquidity appearance, disappearance, growth,
 *   movement, persistence, executed trade clusters, and frame baselines.
 * - RECONSTRUCTED_INTERPRETATION: higher-order temporal inferences such as absorption candidates
 *   and price reactions following liquidity/execution interactions.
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

    // Compute trade centroid Y & estimated price (never invented if uncalibrated)
    let tradeCentroidY: number | null = null;
    let estimatedPriceUsd: number | null = null;
    if (clusters.length > 0) {
      tradeCentroidY = Number(
        (clusters.reduce((acc, c) => acc + c.normalizedY, 0) / clusters.length).toFixed(4),
      );
      const priced = clusters.map((c) => c.estimatedPrice).filter((p): p is number => p !== null);
      if (priced.length > 0) {
        estimatedPriceUsd = Number((priced.reduce((a, b) => a + b, 0) / priced.length).toFixed(2));
      }
    }
    if (estimatedPriceUsd === null && strongestBand?.estimatedPrice !== null && strongestBand?.estimatedPrice !== undefined) {
      estimatedPriceUsd = strongestBand.estimatedPrice;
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
        instrumentIdentity: ctx.instrumentIdentity,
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

    // Match current bands against previously tracked bands
    const nextTracked: TrackedBandState[] = [];
    const matchedPrevIndices = new Set<number>();

    for (const band of bands) {
      let bestPrevIdx = -1;
      let bestDist = 0.09; // tolerance for matching same or slightly moved band
      for (let idx = 0; idx < prev.trackedBands.length; idx++) {
        if (matchedPrevIndices.has(idx)) continue;
        const dist = Math.abs(band.normalizedY - prev.trackedBands[idx].normalizedY);
        if (dist < bestDist) {
          bestDist = dist;
          bestPrevIdx = idx;
        }
      }

      if (bestPrevIdx === -1) {
        // New liquidity band appeared
        nextTracked.push({
          normalizedY: band.normalizedY,
          estimatedPrice: band.estimatedPrice,
          intensity: band.intensity,
          persistenceFrames: 1,
          lastSeenFrameIndex: currentFrameIndex,
        });
        if (band.intensity >= 0.58) {
          pushEvent(
            'LIQUIDITY_APPEARANCE',
            'DIRECT_VISUAL_OBSERVATION',
            rec.recognitionConfidence * 0.9,
            `New ${band.polarityGuess.toLowerCase()} liquidity band appeared at y=${band.normalizedY}${band.estimatedPrice !== null ? ` (~$${band.estimatedPrice})` : ''} with intensity ${band.intensity.toFixed(2)}.`,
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
        });

        if (intensityDelta >= 0.14) {
          pushEvent(
            'LIQUIDITY_GROWTH',
            'DIRECT_VISUAL_OBSERVATION',
            rec.recognitionConfidence * 0.88,
            `Liquidity band strengthened (+${(intensityDelta * 100).toFixed(0)}% intensity) at y=${band.normalizedY}${band.estimatedPrice !== null ? ` (~$${band.estimatedPrice})` : ''}.`,
            { bandPersistenceFrames: persistenceFrames, overrideBand: band },
          );
        }

        if (Math.abs(displacementY) >= 0.03) {
          pushEvent(
            'LIQUIDITY_MOVEMENT',
            'DIRECT_VISUAL_OBSERVATION',
            rec.recognitionConfidence * 0.86,
            `Liquidity band shifted by dy=${displacementY > 0 ? '+' : ''}${displacementY} to y=${band.normalizedY}${band.estimatedPrice !== null ? ` (~$${band.estimatedPrice})` : ''}.`,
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
            `Liquidity band persisted for ${persistenceFrames} consecutive sampled frames at y=${band.normalizedY}${band.estimatedPrice !== null ? ` (~$${band.estimatedPrice})` : ''}.`,
            { bandPersistenceFrames: persistenceFrames, overrideBand: band },
          );
        }
      }
    }

    // Check for disappeared bands (present previously with strong intensity, now absent)
    for (let idx = 0; idx < prev.trackedBands.length; idx++) {
      if (matchedPrevIndices.has(idx)) continue;
      const vanished = prev.trackedBands[idx];
      if (vanished.intensity >= 0.58) {
        pushEvent(
          'LIQUIDITY_DISAPPEARANCE',
          'DIRECT_VISUAL_OBSERVATION',
          rec.recognitionConfidence * 0.85,
          `Previously observed liquidity band at y=${vanished.normalizedY}${vanished.estimatedPrice !== null ? ` (~$${vanished.estimatedPrice})` : ''} disappeared after ${vanished.persistenceFrames} frame(s).`,
          {
            bandPersistenceFrames: vanished.persistenceFrames,
            overrideBand: {
              bandId: `vanished_${idx}`,
              normalizedY: vanished.normalizedY,
              estimatedPrice: vanished.estimatedPrice,
              intensity: vanished.intensity,
              horizontalContinuity: 0,
              relativeThickness: 0,
              polarityGuess: 'UNCLASSIFIED',
            },
          },
        );
      }
    }

    // Executed trade cluster direct visual observation
    if (clusters.length > 0) {
      const largeCount = clusters.filter((c) => c.relativeSize >= 0.35).length;
      pushEvent(
        'EXECUTED_TRADE_CLUSTER',
        'DIRECT_VISUAL_OBSERVATION',
        rec.recognitionConfidence * 0.9,
        `Detected ${clusters.length} executed trade cluster(s) (${buyClusters.length} buy / ${sellClusters.length} sell; ${largeCount} large) on ${rec.recognizedPlatform}.`,
      );
    }

    // Reconstructed Interpretation 1: Absorption Candidate
    // Large trade cluster(s) hitting right next to a persistent surviving liquidity band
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
            `Reconstructed absorption candidate: ${nearBandClusters.length} execution clusters interacted with persistent liquidity band (age=${band.persistenceFrames} frames) at y=${band.normalizedY}${band.estimatedPrice !== null ? ` (~$${band.estimatedPrice})` : ''} while liquidity remained intact.`,
            { bandPersistenceFrames: band.persistenceFrames },
          );
          break;
        }
      }
    }

    // Reconstructed Interpretation 2: Price Reaction after prior frame execution/absorption
    if (
      tradeCentroidY !== null &&
      prev.lastTradeCentroidY !== null &&
      Math.abs(tradeCentroidY - prev.lastTradeCentroidY) >= 0.06
    ) {
      const movedUp = tradeCentroidY < prev.lastTradeCentroidY; // smaller Y is higher price on standard charts
      const deltaY = Number((tradeCentroidY - prev.lastTradeCentroidY).toFixed(4));
      pushEvent(
        'PRICE_REACTION',
        'RECONSTRUCTED_INTERPRETATION',
        rec.recognitionConfidence * 0.64,
        `Reconstructed ${movedUp ? 'upward' : 'downward'} visual price reaction (dy=${deltaY})${
          prev.lastAbsorptionFrameIndex === currentFrameIndex - 1 ? ' immediately following absorption candidate' : ''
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
        `Baseline visual frame captured via ${ctx.captureMethod}; recognized profile ${rec.recognizedPlatform} (${(rec.recognitionConfidence * 100).toFixed(0)}%).`,
      );
    }

    this.statesByKey.set(key, {
      frameIndex: currentFrameIndex,
      trackedBands: nextTracked.slice(0, 12),
      lastTradeCentroidY: tradeCentroidY ?? prev.lastTradeCentroidY,
      lastEstimatedPriceUsd: estimatedPriceUsd ?? prev.lastEstimatedPriceUsd,
      lastAbsorptionFrameIndex: absorptionDetectedThisFrame
        ? currentFrameIndex
        : prev.lastAbsorptionFrameIndex,
    });

    return emitted;
  }
}

export const visualEventReconstructionEngine = new VisualEventReconstructionEngine();
