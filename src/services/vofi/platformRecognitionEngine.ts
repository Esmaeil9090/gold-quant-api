/**
 * @file src/services/vofi/platformRecognitionEngine.ts
 * @description Visual Platform Recognition Adapters for GDF VOFI.
 *
 * Recognizes software visually displayed INSIDE YouTube video frames:
 * - BOOKMAP (dark canvas + horizontal continuous liquidity heatmap streaks + circular trade bubbles + right DOM)
 * - SIERRA_CHART (high-contrast right price axis + footprint/cluster columns + volume/delta strip + numbers bars)
 * - ATAS (order-flow cluster grid + distinct bid/ask footprint imbalances + right DOM + bottom delta bars)
 * - DOM_DISPLAY, FOOTPRINT_CHART, LIQUIDITY_HEATMAP, GENERIC_ORDERFLOW, UNKNOWN
 *
 * STRICT HONESTY:
 * - Never invents prices when axis OCR/calibration is absent (leaves calibratedPriceTop/Bottom & estimatedPrice as null).
 * - Optional server-side Gemini Vision structured OCR runs ONLY when `process.env.GEMINI_API_KEY` is configured,
 *   `enableVisionOcr === true`, and a verified image buffer is attached.
 */

import { GoogleGenAI } from '@google/genai';
import type {
  VofiDetectedLiquidityBand,
  VofiDetectedTradeCluster,
  VofiPixelFeatureSummary,
  VofiPlatformProfileId,
  VofiPlatformRecognitionResult,
} from '../../contracts/vofiContracts.js';

export const VOFI_RECOGNITION_MODEL_STANDARD = 'VOFI-CV-1.0.0';
export const VOFI_RECOGNITION_MODEL_ENHANCED = 'VOFI-CV-1.1.0-ENHANCED';

interface GeminiVisionOcrPayload {
  recognizedPlatformHint?: string;
  axisPriceTicks?: number[];
  topAxisPrice?: number | null;
  bottomAxisPrice?: number | null;
  detectedInstrumentText?: string | null;
  ocrConfidence?: number;
  notes?: string;
}

function clamp01(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(1, val));
}

function mean(arr: number[] | undefined): number {
  if (!arr || arr.length === 0) return 0;
  let sum = 0;
  for (const v of arr) sum += v;
  return sum / arr.length;
}

function maxVal(arr: number[] | undefined): number {
  if (!arr || arr.length === 0) return 0;
  let m = 0;
  for (const v of arr) if (v > m) m = v;
  return m;
}

/**
 * Extracts plausible financial price axis ticks from OCR text lines (e.g. Gold 2000-6000, BTC 10000-250000, ES/NQ/etc.).
 * Filters out timestamps, small integer counts, and non-monotonic noise.
 */
export function extractAxisPriceTicksFromOcrLines(lines: string[] | undefined): {
  ticks: number[];
  footprintImbalanceRatio: number | null;
  platformKeywordHints: Partial<Record<VofiPlatformProfileId, number>>;
} {
  if (!lines || lines.length === 0) {
    return { ticks: [], footprintImbalanceRatio: null, platformKeywordHints: {} };
  }

  const joined = lines.join(' \n ');
  const lower = joined.toLowerCase();
  const hints: Partial<Record<VofiPlatformProfileId, number>> = {};

  if (lower.includes('bookmap') || lower.includes('cvd') && lower.includes('cob')) {
    hints.BOOKMAP = 0.28;
  }
  if (lower.includes('sierra chart') || lower.includes('sierrachart') || lower.includes('numbers bars')) {
    hints.SIERRA_CHART = 0.28;
  }
  if (lower.includes('atas') || lower.includes('big trades') || lower.includes('cluster search')) {
    hints.ATAS = 0.28;
  }
  if (lower.includes('footprint') || lower.includes('imbalance')) {
    hints.FOOTPRINT_CHART = 0.16;
  }
  if (lower.includes('dom') || lower.includes('depth of market') || lower.includes('bid') && lower.includes('ask')) {
    hints.DOM_DISPLAY = 0.14;
  }
  if (lower.includes('heatmap') || lower.includes('liquidity')) {
    hints.LIQUIDITY_HEATMAP = 0.14;
  }

  // Parse footprint "bid x ask" clusters like "142 x 38" or "25x110"
  const bidAskRegex = /\b(\d{1,5})\s*[x×]\s*(\d{1,5})\b/gi;
  let imbalanceHits = 0;
  let totalPairs = 0;
  let pairMatch: RegExpExecArray | null;
  while ((pairMatch = bidAskRegex.exec(joined)) !== null) {
    const bidVol = Number(pairMatch[1]);
    const askVol = Number(pairMatch[2]);
    if (bidVol > 0 || askVol > 0) {
      totalPairs += 1;
      const hi = Math.max(bidVol, askVol);
      const lo = Math.max(1, Math.min(bidVol, askVol));
      if (hi / lo >= 2.5) imbalanceHits += 1;
    }
  }
  const footprintImbalanceRatio =
    totalPairs >= 2 ? Number((imbalanceHits / totalPairs).toFixed(4)) : null;

  // Parse price ticks (decimal numbers >= 100 or formatted like 2,945.50 / 3012.4)
  const rawNums: number[] = [];
  const priceTokenRegex = /\b(\d{1,3}(?:,\d{3})+|\d{3,6})(?:\.(\d{1,2}))\b/g;
  let m: RegExpExecArray | null;
  while ((m = priceTokenRegex.exec(joined)) !== null) {
    const clean = Number(`${m[1].replace(/,/g, '')}.${m[2]}`);
    if (Number.isFinite(clean) && clean >= 100 && clean <= 500_000) {
      rawNums.push(clean);
    }
  }

  // Cluster around median to reject stray non-axis numbers (like year/volume)
  if (rawNums.length === 0) {
    return { ticks: [], footprintImbalanceRatio, platformKeywordHints: hints };
  }
  const sorted = [...rawNums].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const consistent = sorted.filter((n) => Math.abs(n - median) / Math.max(1, median) <= 0.12);
  const uniqueSorted = Array.from(new Set(consistent.map((n) => Number(n.toFixed(2))))).sort((a, b) => b - a);

  return {
    ticks: uniqueSorted.slice(0, 24),
    footprintImbalanceRatio,
    platformKeywordHints: hints,
  };
}

function interpolatePrice(
  normalizedY: number,
  topPrice: number | null,
  bottomPrice: number | null,
): number | null {
  if (
    topPrice === null ||
    bottomPrice === null ||
    !Number.isFinite(topPrice) ||
    !Number.isFinite(bottomPrice) ||
    topPrice <= bottomPrice
  ) {
    return null;
  }
  const p = topPrice - clamp01(normalizedY) * (topPrice - bottomPrice);
  return Number(p.toFixed(2));
}

/**
 * Optional server-side Gemini Vision structured OCR using official @google/genai Interactions API.
 * Strictly guarded by process.env.GEMINI_API_KEY and explicit caller opt-in.
 */
async function runOptionalGeminiVisionOcr(params: {
  imageBase64: string;
  mimeType: string;
}): Promise<GeminiVisionOcrPayload | null> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    const schema = {
      type: 'object',
      properties: {
        recognizedPlatformHint: {
          type: 'string',
          enum: [
            'BOOKMAP',
            'SIERRA_CHART',
            'ATAS',
            'GENERIC_ORDERFLOW',
            'DOM_DISPLAY',
            'FOOTPRINT_CHART',
            'LIQUIDITY_HEATMAP',
            'UNKNOWN',
          ],
        },
        axisPriceTicks: { type: 'array', items: { type: 'number' } },
        topAxisPrice: { type: ['number', 'null'] },
        bottomAxisPrice: { type: ['number', 'null'] },
        detectedInstrumentText: { type: ['string', 'null'] },
        ocrConfidence: { type: 'number' },
        notes: { type: 'string' },
      },
      required: ['recognizedPlatformHint', 'axisPriceTicks', 'ocrConfidence'],
    };

    const interaction = await ai.interactions.create({
      model: 'gemini-4-hydrogen',
      input: [
        {
          type: 'image',
          mime_type: params.mimeType,
          data: params.imageBase64,
        },
        {
          type: 'text',
          text:
            'Inspect this market chart frame from an authorized YouTube visual capture. ' +
            'Identify which visual trading software is displayed (BOOKMAP, SIERRA_CHART, ATAS, DOM_DISPLAY, FOOTPRINT_CHART, LIQUIDITY_HEATMAP, GENERIC_ORDERFLOW, or UNKNOWN). ' +
            'Read ONLY clearly visible price numbers on the vertical price axis. If price numbers are unreadable or absent, return an empty array and null bounds. Never guess or fabricate prices.',
        },
      ],
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema,
      },
      store: false,
    });

    const rawText = (interaction as { output_text?: string }).output_text;
    if (!rawText) return null;
    const parsed = JSON.parse(rawText) as GeminiVisionOcrPayload;
    return parsed;
  } catch {
    return null;
  }
}

export class PlatformRecognitionEngine {
  public isGeminiVisionConfigured(): boolean {
    return Boolean(process.env.GEMINI_API_KEY?.trim());
  }

  public async recognizeFrame(params: {
    features: VofiPixelFeatureSummary;
    preferredProfile?: VofiPlatformProfileId | 'AUTO';
    modelVersion?: string;
    enableVisionOcr?: boolean;
    decodedImageBase64?: string | null;
    decodedMimeType?: string | null;
  }): Promise<VofiPlatformRecognitionResult> {
    const adapterVersion =
      params.modelVersion === VOFI_RECOGNITION_MODEL_ENHANCED
        ? VOFI_RECOGNITION_MODEL_ENHANCED
        : VOFI_RECOGNITION_MODEL_STANDARD;
    const enhanced = adapterVersion === VOFI_RECOGNITION_MODEL_ENHANCED;
    const f = params.features;

    const heat = f.rowHeatmapIntensity ?? [];
    const cont = f.rowHorizontalContinuity ?? [];
    const bubbles = f.detectedBubbles ?? [];
    const rightAxis = clamp01(f.rightAxisDensity ?? 0);
    const bottomVol = clamp01(f.bottomVolumeStripDensity ?? 0);
    const clusterGrid = clamp01(f.verticalClusterGridScore ?? 0);
    const darkBg = clamp01(f.darkBackgroundRatio ?? 0.5);

    const meanHeat = mean(heat);
    const peakHeat = maxVal(heat);
    const meanCont = mean(cont);
    const peakCont = maxVal(cont);

    // 1. Parse OCR text lines deterministically
    const ocrParsed = extractAxisPriceTicksFromOcrLines(f.ocrTextLines);
    let extractedPriceAxisTicks = [...ocrParsed.ticks];
    let ocrMethod: VofiPlatformRecognitionResult['ocrMethod'] =
      extractedPriceAxisTicks.length >= 2 ? 'AXIS_REGEX_PARSER' : 'UNAVAILABLE';
    let ocrConfidence =
      extractedPriceAxisTicks.length >= 3
        ? 0.78
        : extractedPriceAxisTicks.length === 2
          ? 0.62
          : 0;
    const notes: string[] = [];

    // 2. Optional server-side Gemini Vision structured OCR (strictly opt-in & key-gated)
    let geminiHint: VofiPlatformProfileId | null = null;
    let geminiTop: number | null = null;
    let geminiBottom: number | null = null;
    if (
      params.enableVisionOcr &&
      params.decodedImageBase64 &&
      params.decodedMimeType &&
      this.isGeminiVisionConfigured()
    ) {
      const vision = await runOptionalGeminiVisionOcr({
        imageBase64: params.decodedImageBase64,
        mimeType: params.decodedMimeType,
      });
      if (vision) {
        const validTicks = (vision.axisPriceTicks ?? [])
          .filter((n) => Number.isFinite(n) && n >= 100 && n <= 500_000)
          .sort((a, b) => b - a);
        if (validTicks.length >= 2) {
          extractedPriceAxisTicks = validTicks;
          ocrMethod = 'GEMINI_VISION_STRUCTURED';
          ocrConfidence = clamp01(Number(vision.ocrConfidence ?? 0.75));
        }
        if (typeof vision.topAxisPrice === 'number' && Number.isFinite(vision.topAxisPrice)) {
          geminiTop = vision.topAxisPrice;
        }
        if (typeof vision.bottomAxisPrice === 'number' && Number.isFinite(vision.bottomAxisPrice)) {
          geminiBottom = vision.bottomAxisPrice;
        }
        if (vision.recognizedPlatformHint && vision.recognizedPlatformHint !== 'UNKNOWN') {
          geminiHint = vision.recognizedPlatformHint as VofiPlatformProfileId;
        }
        if (vision.notes) notes.push(`Gemini Vision OCR: ${vision.notes}`);
      }
    }

    // 3. Axis Calibration (Operator explicit > Gemini structured > Regex ticks > null)
    let calibratedPriceTop: number | null = null;
    let calibratedPriceBottom: number | null = null;
    let calibrationConfidence = 0;

    if (
      f.calibratedPriceTop !== null &&
      f.calibratedPriceTop !== undefined &&
      f.calibratedPriceBottom !== null &&
      f.calibratedPriceBottom !== undefined &&
      f.calibratedPriceTop > f.calibratedPriceBottom
    ) {
      calibratedPriceTop = Number(f.calibratedPriceTop.toFixed(2));
      calibratedPriceBottom = Number(f.calibratedPriceBottom.toFixed(2));
      calibrationConfidence = enhanced ? 0.94 : 0.9;
      if (ocrMethod === 'UNAVAILABLE') {
        ocrMethod = 'OPERATOR_AXIS_CALIBRATION';
        ocrConfidence = Math.max(ocrConfidence, 0.85);
      }
    } else if (geminiTop !== null && geminiBottom !== null && geminiTop > geminiBottom) {
      calibratedPriceTop = Number(geminiTop.toFixed(2));
      calibratedPriceBottom = Number(geminiBottom.toFixed(2));
      calibrationConfidence = clamp01(ocrConfidence * 0.95);
    } else if (extractedPriceAxisTicks.length >= 2) {
      calibratedPriceTop = extractedPriceAxisTicks[0];
      calibratedPriceBottom = extractedPriceAxisTicks[extractedPriceAxisTicks.length - 1];
      calibrationConfidence = clamp01(
        (enhanced ? 0.65 : 0.55) + Math.min(0.3, extractedPriceAxisTicks.length * 0.05),
      );
    } else {
      notes.push(
        'Price axis uncalibrated (no readable axis OCR ticks or operator bounds). Price values intentionally remain null.',
      );
    }

    // 4. Platform Recognition Scoring across visual profiles
    const bubbleScore = clamp01(bubbles.length / 5);
    const heatmapSignal = clamp01(peakHeat * 0.55 + peakCont * 0.45);

    const scores: Record<VofiPlatformProfileId, number> = {
      BOOKMAP: clamp01(
        darkBg * 0.18 +
          peakHeat * 0.25 +
          peakCont * 0.25 +
          bubbleScore * 0.22 +
          rightAxis * 0.1 +
          (ocrParsed.platformKeywordHints.BOOKMAP ?? 0),
      ),
      SIERRA_CHART: clamp01(
        rightAxis * 0.28 +
          clusterGrid * 0.28 +
          bottomVol * 0.22 +
          (1 - bubbleScore) * 0.1 +
          (ocrParsed.footprintImbalanceRatio !== null ? 0.14 : 0) +
          (ocrParsed.platformKeywordHints.SIERRA_CHART ?? 0),
      ),
      ATAS: clamp01(
        clusterGrid * 0.3 +
          rightAxis * 0.22 +
          bottomVol * 0.2 +
          (ocrParsed.footprintImbalanceRatio !== null ? 0.18 : 0) +
          (bubbles.length > 0 ? 0.1 : 0) +
          (ocrParsed.platformKeywordHints.ATAS ?? 0),
      ),
      DOM_DISPLAY: clamp01(
        rightAxis * 0.48 +
          (1 - peakCont) * 0.2 +
          (1 - clusterGrid) * 0.15 +
          (ocrParsed.platformKeywordHints.DOM_DISPLAY ?? 0),
      ),
      FOOTPRINT_CHART: clamp01(
        clusterGrid * 0.44 +
          (ocrParsed.footprintImbalanceRatio !== null ? 0.28 : 0) +
          rightAxis * 0.16 +
          (ocrParsed.platformKeywordHints.FOOTPRINT_CHART ?? 0),
      ),
      LIQUIDITY_HEATMAP: clamp01(
        heatmapSignal * 0.62 +
          darkBg * 0.18 +
          rightAxis * 0.1 +
          (ocrParsed.platformKeywordHints.LIQUIDITY_HEATMAP ?? 0),
      ),
      GENERIC_ORDERFLOW: clamp01(
        rightAxis * 0.25 + bottomVol * 0.25 + Math.max(heatmapSignal, clusterGrid) * 0.32,
      ),
      UNKNOWN: 0.22,
    };

    if (geminiHint && geminiHint in scores) {
      scores[geminiHint] = clamp01(scores[geminiHint] + 0.24);
    }

    // Enhanced v1.1.0 model sharpens discrimination between Bookmap (continuous heatmap + bubbles)
    // vs Sierra Chart / ATAS (vertical cluster columns + footprint imbalance)
    if (enhanced) {
      if (peakCont >= 0.65 && bubbles.length >= 2) {
        scores.BOOKMAP = clamp01(scores.BOOKMAP + 0.08);
      }
      if (clusterGrid >= 0.65 && peakCont < 0.45) {
        scores.SIERRA_CHART = clamp01(scores.SIERRA_CHART + 0.06);
        scores.ATAS = clamp01(scores.ATAS + 0.06);
      }
    }

    let recognizedPlatform: VofiPlatformProfileId = 'UNKNOWN';
    let bestScore = scores.UNKNOWN;
    for (const key of Object.keys(scores) as VofiPlatformProfileId[]) {
      if (key === 'UNKNOWN') continue;
      if (scores[key] > bestScore) {
        bestScore = scores[key];
        recognizedPlatform = key;
      }
    }

    // Honor explicit operator preferredProfile if signal supports it (>= 0.35)
    if (
      params.preferredProfile &&
      params.preferredProfile !== 'AUTO' &&
      params.preferredProfile !== 'UNKNOWN' &&
      scores[params.preferredProfile] >= 0.35
    ) {
      recognizedPlatform = params.preferredProfile;
      bestScore = Math.max(bestScore, clamp01(scores[params.preferredProfile] + 0.1));
      notes.push(`Operator profile preference (${params.preferredProfile}) corroborated by visual features.`);
    }

    // 5. Extract Liquidity Bands (local peaks in heatmap * continuity)
    const liquidityBands: VofiDetectedLiquidityBand[] = [];
    const bandThreshold = enhanced ? 0.44 : 0.5;
    const rows = Math.max(heat.length, cont.length);
    for (let i = 0; i < rows; i++) {
      const h = clamp01(heat[i] ?? 0);
      const c = clamp01(cont[i] ?? h * 0.8);
      const combined = h * 0.6 + c * 0.4;
      const prev = i > 0 ? clamp01(heat[i - 1] ?? 0) * 0.6 + clamp01(cont[i - 1] ?? 0) * 0.4 : 0;
      const next = i < rows - 1 ? clamp01(heat[i + 1] ?? 0) * 0.6 + clamp01(cont[i + 1] ?? 0) * 0.4 : 0;

      if (combined >= bandThreshold && combined >= prev && combined >= next) {
        const normalizedY = rows > 1 ? Number((i / (rows - 1)).toFixed(4)) : 0.5;
        const estimatedPrice = interpolatePrice(normalizedY, calibratedPriceTop, calibratedPriceBottom);
        const polarityGuess: VofiDetectedLiquidityBand['polarityGuess'] =
          normalizedY <= 0.45 ? 'ASK_RESISTANCE' : normalizedY >= 0.55 ? 'BID_SUPPORT' : 'UNCLASSIFIED';
        liquidityBands.push({
          bandId: `band_${i}_${Math.round(normalizedY * 1000)}`,
          normalizedY,
          estimatedPrice,
          intensity: Number(h.toFixed(4)),
          horizontalContinuity: Number(c.toFixed(4)),
          relativeThickness: Number(clamp01(1 / Math.max(6, rows) * (1 + combined)).toFixed(4)),
          polarityGuess,
        });
      }
    }
    liquidityBands.sort((a, b) => b.intensity - a.intensity);
    const topBands = liquidityBands.slice(0, enhanced ? 10 : 6);

    // 6. Extract Trade Clusters / Bubbles
    const tradeClusters: VofiDetectedTradeCluster[] = bubbles.map((b, idx) => ({
      clusterId: `cl_${idx}_${Math.round(b.normalizedX * 100)}_${Math.round(b.normalizedY * 100)}`,
      normalizedX: Number(b.normalizedX.toFixed(4)),
      normalizedY: Number(b.normalizedY.toFixed(4)),
      estimatedPrice: interpolatePrice(b.normalizedY, calibratedPriceTop, calibratedPriceBottom),
      side: b.side,
      relativeSize: Number(clamp01(b.radiusNorm * 10).toFixed(4)),
      colorIntensity: Number(b.colorIntensity.toFixed(4)),
    }));

    // Visual delta bias strictly from detected BUY vs SELL bubble weights (null if none)
    let estimatedVisualDeltaBias: number | null = null;
    if (tradeClusters.length > 0) {
      let buyWeight = 0;
      let sellWeight = 0;
      for (const tc of tradeClusters) {
        const w = Math.max(0.05, tc.relativeSize * tc.colorIntensity);
        if (tc.side === 'BUY') buyWeight += w;
        else if (tc.side === 'SELL') sellWeight += w;
      }
      if (buyWeight + sellWeight > 0) {
        estimatedVisualDeltaBias = Number(((buyWeight - sellWeight) / (buyWeight + sellWeight)).toFixed(4));
      }
    }

    const roundedScores = Object.fromEntries(
      Object.entries(scores).map(([k, v]) => [k, Number(clamp01(v).toFixed(4))]),
    ) as Record<VofiPlatformProfileId, number>;

    return {
      adapterVersion,
      recognizedPlatform,
      recognitionConfidence: Number(clamp01(bestScore).toFixed(4)),
      candidateScores: roundedScores,
      detectedElements: {
        priceAxisDetected: rightAxis >= 0.3 || extractedPriceAxisTicks.length >= 2,
        timeAxisDetected: bottomVol >= 0.22 || f.width >= 320,
        liquidityHeatmapDetected: topBands.length > 0 || meanHeat >= 0.35,
        tradeBubblesDetected: tradeClusters.length > 0,
        domLadderDetected: rightAxis >= 0.55,
        footprintImbalanceDetected: ocrParsed.footprintImbalanceRatio !== null || clusterGrid >= 0.6,
        volumeDeltaStripDetected: bottomVol >= 0.4,
        largeExecutionMarkersCount: tradeClusters.filter((c) => c.relativeSize >= 0.35).length,
      },
      extractedPriceAxisTicks,
      calibratedPriceTop,
      calibratedPriceBottom,
      calibrationConfidence: Number(clamp01(calibrationConfidence).toFixed(4)),
      ocrConfidence: Number(clamp01(ocrConfidence).toFixed(4)),
      ocrMethod,
      liquidityBands: topBands,
      tradeClusters,
      footprintImbalanceRatio: ocrParsed.footprintImbalanceRatio,
      estimatedVisualDeltaBias,
      notes,
    };
  }
}

export const platformRecognitionEngine = new PlatformRecognitionEngine();
