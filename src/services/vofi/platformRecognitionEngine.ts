/**
 * @file src/services/vofi/platformRecognitionEngine.ts
 * @description Visual Platform Recognition Adapters & Bookmap Visual Intelligence Engine for GDF VOFI.
 *
 * Recognizes software visually displayed INSIDE user-captured external visual frames
 * (Windows desktop capture, browser getDisplayMedia, Android MediaProjection, or uploaded frames):
 * - BOOKMAP (dark canvas + horizontal continuous liquidity heatmap streaks + circular trade bubbles + right DOM)
 * - SIERRA_CHART (high-contrast right price axis + footprint/cluster columns + volume/delta strip + numbers bars)
 * - ATAS (order-flow cluster grid + distinct bid/ask footprint imbalances + right DOM + bottom delta bars)
 * - DOM_DISPLAY, FOOTPRINT_CHART, LIQUIDITY_HEATMAP, GENERIC_ORDERFLOW, UNKNOWN
 *
 * STRICT EPISTEMIC HONESTY:
 * - Never invents prices when axis OCR/calibration is absent (leaves calibratedPriceTop/Bottom & estimatedPrice as null).
 * - Separates DIRECTLY_VISIBLE_TEXT, CV_EXTRACTED, MODEL_INFERRED, and INDETERMINABLE limitations.
 * - Server-side Gemini Vision structured Bookmap extraction runs ONLY via @google/genai `ai.interactions.create`
 *   (`gemini-4-hydrogen`, `store: false`, `User-Agent: 'aistudio-build'`) when `process.env.GEMINI_API_KEY` is configured,
 *   `enableVisionOcr === true`, and a verified image buffer is attached.
 */

import { GoogleGenAI } from '@google/genai';
import type {
  VofiDetectedLiquidityBand,
  VofiDetectedTradeCluster,
  VofiNormalizedRegionBox,
  VofiPixelFeatureSummary,
  VofiPlatformProfileId,
  VofiPlatformRecognitionResult,
} from '../../contracts/vofiContracts.js';

export const VOFI_RECOGNITION_MODEL_STANDARD = 'VOFI-CV-1.0.0';
export const VOFI_RECOGNITION_MODEL_ENHANCED = 'VOFI-CV-1.1.0-ENHANCED';

interface GeminiVisionBookmapPayload {
  isBookmapOrOrderFlowChart?: boolean;
  recognizedPlatformHint?: string;
  detectedInstrumentText?: string | null;
  axisPriceTicks?: number[];
  topAxisPrice?: number | null;
  bottomAxisPrice?: number | null;
  observedCurrentPrice?: number | null;
  chartRegionNorm?: VofiNormalizedRegionBox | null;
  priceAxisRegionNorm?: VofiNormalizedRegionBox | null;
  timeAxisRegionNorm?: VofiNormalizedRegionBox | null;
  domColumnRegionNorm?: VofiNormalizedRegionBox | null;
  visibleLiquidityZones?: Array<{
    normalizedY: number;
    estimatedPrice?: number | null;
    visibleSizeLabel?: string | null;
    polarity?: 'ASK_RESISTANCE' | 'BID_SUPPORT' | 'UNCLASSIFIED';
    intensity?: number;
    confidence?: number;
  }>;
  visibleVolumeBubbles?: Array<{
    normalizedX: number;
    normalizedY: number;
    estimatedPrice?: number | null;
    side?: 'BUY' | 'SELL' | 'UNKNOWN';
    relativeSize?: number;
    visibleSizeLabel?: string | null;
  }>;
  ocrConfidence?: number;
  limitations?: string[];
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

function sanitizeRegionBox(box: unknown): VofiNormalizedRegionBox | null {
  if (!box || typeof box !== 'object') return null;
  const b = box as Record<string, unknown>;
  const x = Number(b.x);
  const y = Number(b.y);
  const w = Number(b.w);
  const h = Number(b.h);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) {
    return null;
  }
  if (w <= 0.01 || h <= 0.01) return null;
  return {
    x: Number(clamp01(x).toFixed(4)),
    y: Number(clamp01(y).toFixed(4)),
    w: Number(Math.max(0.01, Math.min(1 - clamp01(x), w)).toFixed(4)),
    h: Number(Math.max(0.01, Math.min(1 - clamp01(y), h)).toFixed(4)),
  };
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

  if (lower.includes('bookmap') || (lower.includes('cvd') && lower.includes('cob'))) {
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
  if (lower.includes('dom') || lower.includes('depth of market') || (lower.includes('bid') && lower.includes('ask'))) {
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

  // Parse price ticks (decimal numbers >= 10 or formatted like 2,945.50 / 3012.4 / 85,200.0)
  const rawNums: number[] = [];
  const priceTokenRegex = /\b(\d{1,3}(?:,\d{3})+|\d{2,6})(?:\.(\d{1,2}))\b/g;
  let m: RegExpExecArray | null;
  while ((m = priceTokenRegex.exec(joined)) !== null) {
    const clean = Number(`${m[1].replace(/,/g, '')}.${m[2]}`);
    if (Number.isFinite(clean) && clean >= 10 && clean <= 500_000) {
      rawNums.push(clean);
    }
  }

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
 * Server-side Gemini Vision structured Bookmap / Order-Flow visual recognition
 * using official @google/genai Interactions API (`gemini-4-hydrogen`, `store: false`).
 * Strictly guarded by process.env.GEMINI_API_KEY and explicit caller opt-in.
 */
async function runOptionalGeminiVisionBookmapExtraction(params: {
  imageBase64: string;
  mimeType: string;
}): Promise<{ payload: GeminiVisionBookmapPayload | null; errorNote: string | null }> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return { payload: null, errorNote: 'GEMINI_API_KEY not configured on server.' };

  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    const boxSchema = {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        w: { type: 'number' },
        h: { type: 'number' },
      },
      required: ['x', 'y', 'w', 'h'],
    };

    const schema = {
      type: 'object',
      properties: {
        isBookmapOrOrderFlowChart: { type: 'boolean' },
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
        detectedInstrumentText: { type: ['string', 'null'] },
        axisPriceTicks: { type: 'array', items: { type: 'number' } },
        topAxisPrice: { type: ['number', 'null'] },
        bottomAxisPrice: { type: ['number', 'null'] },
        observedCurrentPrice: { type: ['number', 'null'] },
        chartRegionNorm: { anyOf: [boxSchema, { type: 'null' }] },
        priceAxisRegionNorm: { anyOf: [boxSchema, { type: 'null' }] },
        timeAxisRegionNorm: { anyOf: [boxSchema, { type: 'null' }] },
        domColumnRegionNorm: { anyOf: [boxSchema, { type: 'null' }] },
        visibleLiquidityZones: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              normalizedY: { type: 'number' },
              estimatedPrice: { type: ['number', 'null'] },
              visibleSizeLabel: { type: ['string', 'null'] },
              polarity: { type: 'string', enum: ['ASK_RESISTANCE', 'BID_SUPPORT', 'UNCLASSIFIED'] },
              intensity: { type: 'number' },
              confidence: { type: 'number' },
            },
            required: ['normalizedY', 'polarity', 'intensity', 'confidence'],
          },
        },
        visibleVolumeBubbles: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              normalizedX: { type: 'number' },
              normalizedY: { type: 'number' },
              estimatedPrice: { type: ['number', 'null'] },
              side: { type: 'string', enum: ['BUY', 'SELL', 'UNKNOWN'] },
              relativeSize: { type: 'number' },
              visibleSizeLabel: { type: ['string', 'null'] },
            },
            required: ['normalizedX', 'normalizedY', 'side', 'relativeSize'],
          },
        },
        ocrConfidence: { type: 'number' },
        limitations: { type: 'array', items: { type: 'string' } },
        notes: { type: 'string' },
      },
      required: ['isBookmapOrOrderFlowChart', 'recognizedPlatformHint', 'axisPriceTicks', 'ocrConfidence', 'limitations'],
    };

    const interaction = await ai.interactions.create({
      model: 'gemini-4-hydrogen',
      generation_config: { thinking_level: 'low' },
      input: [
        {
          type: 'image',
          mime_type: params.mimeType,
          data: params.imageBase64,
        },
        {
          type: 'text',
          text:
            'You are a strict forensic visual market-intelligence observer analyzing a single user-captured external visual frame (USER_PROVIDED_EXTERNAL_DATA).\n' +
            'RULES (ZERO FABRICATION):\n' +
            '1. Determine whether this frame genuinely shows Bookmap, Sierra Chart, ATAS, DOM, Footprint, or Liquidity Heatmap software. If it is NOT a market chart (e.g. a blank screen, logo, generic browser UI only), set isBookmapOrOrderFlowChart=false and recognizedPlatformHint="UNKNOWN", leave all prices null and arrays empty, and state the reason in limitations.\n' +
            '2. Read ONLY clearly readable instrument text (e.g. GC, XAUUSD, ES, NQ, BTCUSDT) and vertical price-axis ticks. If numbers are blurry, occluded, or absent, return empty axisPriceTicks and null bounds.\n' +
            '3. Identify normalized bounding boxes (0..1 relative to full frame) for chartRegionNorm (main heatmap/chart canvas), priceAxisRegionNorm (vertical price scale), timeAxisRegionNorm (bottom time scale), and domColumnRegionNorm (right-side resting order-book column if present).\n' +
            '4. List ONLY clearly visible horizontal heatmap liquidity concentrations in visibleLiquidityZones (strong bright yellow/orange/white/cyan resting bands). Include visibleSizeLabel ONLY if an actual contract/size number is visibly printed next to that band (e.g. "450" or "1.2K"), otherwise null.\n' +
            '5. List ONLY clearly visible executed-volume bubbles/dots (green/cyan buy bubbles or red/magenta sell bubbles on Bookmap) in visibleVolumeBubbles.\n' +
            '6. Never guess hidden order-book depth, never assume disappeared liquidity was executed, and explicitly report any blur, low resolution, cropping, or unreadable text in limitations.',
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
    if (!rawText) return { payload: null, errorNote: 'Gemini Vision returned empty text response.' };
    const parsed = JSON.parse(rawText) as GeminiVisionBookmapPayload;
    return { payload: parsed, errorNote: null };
  } catch (err) {
    return {
      payload: null,
      errorNote: `Gemini Vision extraction unavailable: ${err instanceof Error ? err.message : 'request error'}`,
    };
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
    const peakCont = maxVal(cont);

    const directlyVisibleItems: string[] = [];
    const cvExtractedItems: string[] = [];
    const modelInferredItems: string[] = [];
    const indeterminableItems: string[] = [];
    const extractionLimitations: string[] = [];
    const notes: string[] = [];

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
    if (extractedPriceAxisTicks.length >= 2) {
      directlyVisibleItems.push(
        `Parsed ${extractedPriceAxisTicks.length} price-axis ticks (${extractedPriceAxisTicks[extractedPriceAxisTicks.length - 1]}–${extractedPriceAxisTicks[0]})`,
      );
    }

    // 2. Server-side Gemini Vision structured Bookmap extraction (when enabled + real image attached)
    let geminiHint: VofiPlatformProfileId | null = null;
    let geminiTop: number | null = null;
    let geminiBottom: number | null = null;
    let observedCurrentPriceUsd: number | null = null;
    let detectedInstrumentText: string | null = null;
    let visionModelUsed: string | null = null;
    let detectedRegions: VofiPlatformRecognitionResult['detectedRegions'] = {
      chartArea: null,
      priceAxisArea: null,
      timeAxisArea: null,
      domColumnArea: null,
    };
    const visionBands: VofiDetectedLiquidityBand[] = [];
    const visionBubbles: VofiDetectedTradeCluster[] = [];
    let visionExplicitlyRejectedChart = false;

    if (
      params.enableVisionOcr &&
      params.decodedImageBase64 &&
      params.decodedMimeType &&
      this.isGeminiVisionConfigured()
    ) {
      const { payload: vision, errorNote } = await runOptionalGeminiVisionBookmapExtraction({
        imageBase64: params.decodedImageBase64,
        mimeType: params.decodedMimeType,
      });
      if (errorNote) {
        extractionLimitations.push(errorNote);
        notes.push(errorNote);
      }
      if (vision) {
        visionModelUsed = 'gemini-4-hydrogen';
        if (vision.isBookmapOrOrderFlowChart === false) {
          visionExplicitlyRejectedChart = true;
          indeterminableItems.push('Frame does not show a recognizable Bookmap/order-flow chart interface.');
        }

        const validTicks = (vision.axisPriceTicks ?? [])
          .filter((n) => Number.isFinite(n) && n >= 10 && n <= 500_000)
          .sort((a, b) => b - a);
        if (validTicks.length >= 2) {
          extractedPriceAxisTicks = validTicks;
          ocrMethod = 'GEMINI_VISION_STRUCTURED';
          ocrConfidence = clamp01(Number(vision.ocrConfidence ?? 0.78));
          directlyVisibleItems.push(
            `Gemini Vision read ${validTicks.length} vertical price ticks (${validTicks[validTicks.length - 1]}–${validTicks[0]})`,
          );
        }

        if (typeof vision.topAxisPrice === 'number' && Number.isFinite(vision.topAxisPrice) && vision.topAxisPrice > 0) {
          geminiTop = vision.topAxisPrice;
        }
        if (typeof vision.bottomAxisPrice === 'number' && Number.isFinite(vision.bottomAxisPrice) && vision.bottomAxisPrice > 0) {
          geminiBottom = vision.bottomAxisPrice;
        }
        if (
          typeof vision.observedCurrentPrice === 'number' &&
          Number.isFinite(vision.observedCurrentPrice) &&
          vision.observedCurrentPrice > 0
        ) {
          observedCurrentPriceUsd = Number(vision.observedCurrentPrice.toFixed(2));
          directlyVisibleItems.push(`Observed current visible price: ${observedCurrentPriceUsd}`);
        }
        if (typeof vision.detectedInstrumentText === 'string' && vision.detectedInstrumentText.trim()) {
          detectedInstrumentText = vision.detectedInstrumentText.trim().slice(0, 64);
          directlyVisibleItems.push(`Visible instrument label: ${detectedInstrumentText}`);
        }

        detectedRegions = {
          chartArea: sanitizeRegionBox(vision.chartRegionNorm),
          priceAxisArea: sanitizeRegionBox(vision.priceAxisRegionNorm),
          timeAxisArea: sanitizeRegionBox(vision.timeAxisRegionNorm),
          domColumnArea: sanitizeRegionBox(vision.domColumnRegionNorm),
        };
        if (detectedRegions.chartArea) {
          modelInferredItems.push(
            `Chart canvas region box (${Math.round(detectedRegions.chartArea.w * 100)}%×${Math.round(detectedRegions.chartArea.h * 100)}%)`,
          );
        }

        if (vision.recognizedPlatformHint && vision.recognizedPlatformHint !== 'UNKNOWN') {
          geminiHint = vision.recognizedPlatformHint as VofiPlatformProfileId;
          modelInferredItems.push(`Platform profile classified as ${geminiHint} via multimodal frame inspection`);
        }

        if (Array.isArray(vision.visibleLiquidityZones)) {
          vision.visibleLiquidityZones.slice(0, 12).forEach((z, idx) => {
            const ny = clamp01(Number(z.normalizedY));
            const intensity = clamp01(Number(z.intensity ?? 0.72));
            const conf = clamp01(Number(z.confidence ?? 0.7));
            const estPrice =
              typeof z.estimatedPrice === 'number' && Number.isFinite(z.estimatedPrice) && z.estimatedPrice > 0
                ? Number(z.estimatedPrice.toFixed(2))
                : null;
            const sizeLbl =
              typeof z.visibleSizeLabel === 'string' && z.visibleSizeLabel.trim()
                ? z.visibleSizeLabel.trim().slice(0, 24)
                : null;
            const polarity =
              z.polarity === 'ASK_RESISTANCE' || z.polarity === 'BID_SUPPORT'
                ? z.polarity
                : 'UNCLASSIFIED';
            visionBands.push({
              bandId: `vband_${idx}_${Math.round(ny * 1000)}`,
              normalizedY: Number(ny.toFixed(4)),
              estimatedPrice: estPrice,
              intensity: Number(intensity.toFixed(4)),
              horizontalContinuity: Number(clamp01(0.75 + intensity * 0.2).toFixed(4)),
              relativeThickness: Number(clamp01(0.06 + intensity * 0.08).toFixed(4)),
              polarityGuess: polarity,
              visibleSizeLabel: sizeLbl,
              extractionSource: sizeLbl ? 'DIRECTLY_VISIBLE_TEXT' : 'MODEL_INFERRED',
              confidence: Number(conf.toFixed(4)),
            });
          });
          if (visionBands.length > 0) {
            modelInferredItems.push(`Identified ${visionBands.length} visible heatmap liquidity zone(s)`);
          }
        }

        if (Array.isArray(vision.visibleVolumeBubbles)) {
          vision.visibleVolumeBubbles.slice(0, 16).forEach((b, idx) => {
            const nx = clamp01(Number(b.normalizedX));
            const ny = clamp01(Number(b.normalizedY));
            const relSize = clamp01(Number(b.relativeSize ?? 0.4));
            const estPrice =
              typeof b.estimatedPrice === 'number' && Number.isFinite(b.estimatedPrice) && b.estimatedPrice > 0
                ? Number(b.estimatedPrice.toFixed(2))
                : null;
            const sizeLbl =
              typeof b.visibleSizeLabel === 'string' && b.visibleSizeLabel.trim()
                ? b.visibleSizeLabel.trim().slice(0, 24)
                : null;
            const side = b.side === 'BUY' || b.side === 'SELL' ? b.side : 'UNKNOWN';
            visionBubbles.push({
              clusterId: `vbub_${idx}_${Math.round(nx * 100)}_${Math.round(ny * 100)}`,
              normalizedX: Number(nx.toFixed(4)),
              normalizedY: Number(ny.toFixed(4)),
              estimatedPrice: estPrice,
              side,
              relativeSize: Number(relSize.toFixed(4)),
              colorIntensity: Number(clamp01(0.65 + relSize * 0.3).toFixed(4)),
              visibleSizeLabel: sizeLbl,
              extractionSource: sizeLbl ? 'DIRECTLY_VISIBLE_TEXT' : 'MODEL_INFERRED',
            });
          });
          if (visionBubbles.length > 0) {
            modelInferredItems.push(`Identified ${visionBubbles.length} visible executed-volume bubble(s)`);
          }
        }

        if (Array.isArray(vision.limitations)) {
          for (const lim of vision.limitations.slice(0, 8)) {
            const clean = String(lim || '').trim();
            if (clean) {
              extractionLimitations.push(clean);
              indeterminableItems.push(clean);
            }
          }
        }
        if (vision.notes) notes.push(`Gemini Vision: ${vision.notes}`);
      }
    } else if (params.enableVisionOcr && !params.decodedImageBase64) {
      extractionLimitations.push('Vision OCR enabled, but no raw frame image buffer was attached to this request.');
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
      directlyVisibleItems.push(`Operator axis calibration: ${calibratedPriceBottom}–${calibratedPriceTop}`);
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
      const msg =
        'Price axis uncalibrated (no readable axis OCR ticks or operator bounds). Price values intentionally remain null.';
      notes.push(msg);
      extractionLimitations.push(msg);
      indeterminableItems.push('Exact price levels (price scale unreadable or uncalibrated)');
    }

    // Backfill missing estimated prices on Vision bands/bubbles from calibrated scale if calibrated
    for (const vb of visionBands) {
      if (vb.estimatedPrice === null) {
        vb.estimatedPrice = interpolatePrice(vb.normalizedY, calibratedPriceTop, calibratedPriceBottom);
      }
    }
    for (const vc of visionBubbles) {
      if (vc.estimatedPrice === null) {
        vc.estimatedPrice = interpolatePrice(vc.normalizedY, calibratedPriceTop, calibratedPriceBottom);
      }
    }

    // 4. Platform Recognition Scoring across visual profiles
    const effectiveBubbleCount = Math.max(bubbles.length, visionBubbles.length);
    const bubbleScore = clamp01(effectiveBubbleCount / 5);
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
          (effectiveBubbleCount > 0 ? 0.1 : 0) +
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
      UNKNOWN: visionExplicitlyRejectedChart ? 0.85 : 0.22,
    };

    if (geminiHint && geminiHint in scores && !visionExplicitlyRejectedChart) {
      scores[geminiHint] = clamp01(Math.max(scores[geminiHint] + 0.28, 0.72));
    }

    if (enhanced && !visionExplicitlyRejectedChart) {
      if (peakCont >= 0.65 && effectiveBubbleCount >= 2) {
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

    if (
      !visionExplicitlyRejectedChart &&
      params.preferredProfile &&
      params.preferredProfile !== 'AUTO' &&
      params.preferredProfile !== 'UNKNOWN' &&
      scores[params.preferredProfile] >= 0.35
    ) {
      recognizedPlatform = params.preferredProfile;
      bestScore = Math.max(bestScore, clamp01(scores[params.preferredProfile] + 0.1));
      notes.push(`Operator profile preference (${params.preferredProfile}) corroborated by visual features.`);
    }

    // 5. Extract Deterministic CV Liquidity Bands + Fuse with Vision Bands (without double counting)
    const cvBands: VofiDetectedLiquidityBand[] = [];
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
        cvBands.push({
          bandId: `band_${i}_${Math.round(normalizedY * 1000)}`,
          normalizedY,
          estimatedPrice,
          intensity: Number(h.toFixed(4)),
          horizontalContinuity: Number(c.toFixed(4)),
          relativeThickness: Number(clamp01((1 / Math.max(6, rows)) * (1 + combined)).toFixed(4)),
          polarityGuess,
          visibleSizeLabel: null,
          extractionSource: 'CV_EXTRACTED',
          confidence: Number(clamp01(combined).toFixed(4)),
        });
      }
    }
    if (cvBands.length > 0) {
      cvExtractedItems.push(`Deterministic canvas CV detected ${cvBands.length} horizontal heatmap intensity band(s)`);
    }

    // Fuse Vision bands (higher semantic richness) with non-overlapping CV bands
    const mergedBands: VofiDetectedLiquidityBand[] = [...visionBands];
    for (const cb of cvBands) {
      const overlapsVision = visionBands.some((vb) => Math.abs(vb.normalizedY - cb.normalizedY) <= 0.045);
      if (!overlapsVision) {
        mergedBands.push(cb);
      }
    }
    mergedBands.sort((a, b) => b.intensity - a.intensity);
    const topBands = mergedBands.slice(0, enhanced ? 12 : 8);

    // 6. Extract Deterministic CV Trade Clusters + Fuse with Vision Bubbles
    const cvClusters: VofiDetectedTradeCluster[] = bubbles.map((b, idx) => ({
      clusterId: `cl_${idx}_${Math.round(b.normalizedX * 100)}_${Math.round(b.normalizedY * 100)}`,
      normalizedX: Number(b.normalizedX.toFixed(4)),
      normalizedY: Number(b.normalizedY.toFixed(4)),
      estimatedPrice: interpolatePrice(b.normalizedY, calibratedPriceTop, calibratedPriceBottom),
      side: b.side,
      relativeSize: Number(clamp01(b.radiusNorm * 10).toFixed(4)),
      colorIntensity: Number(b.colorIntensity.toFixed(4)),
      visibleSizeLabel: null,
      extractionSource: 'CV_EXTRACTED',
    }));
    if (cvClusters.length > 0) {
      cvExtractedItems.push(`Deterministic canvas CV detected ${cvClusters.length} high-saturation trade bubble candidate(s)`);
    }

    const tradeClusters: VofiDetectedTradeCluster[] = [...visionBubbles];
    for (const cc of cvClusters) {
      const overlaps = visionBubbles.some(
        (vc) => Math.abs(vc.normalizedX - cc.normalizedX) <= 0.05 && Math.abs(vc.normalizedY - cc.normalizedY) <= 0.05,
      );
      if (!overlaps) {
        tradeClusters.push(cc);
      }
    }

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

    // Fallback default geometric hints ONLY for chart annotation when CV confirmed Bookmap/OrderFlow
    // without explicit Vision boxes (marked clearly as CV-derived heuristics if regions absent)
    if (!detectedRegions.chartArea && recognizedPlatform !== 'UNKNOWN' && (topBands.length > 0 || rightAxis >= 0.45)) {
      detectedRegions = {
        chartArea: { x: 0.02, y: 0.06, w: 0.82, h: 0.84 },
        priceAxisArea: rightAxis >= 0.3 ? { x: 0.85, y: 0.06, w: 0.13, h: 0.84 } : null,
        timeAxisArea: bottomVol >= 0.22 ? { x: 0.02, y: 0.91, w: 0.82, h: 0.08 } : null,
        domColumnArea: rightAxis >= 0.55 ? { x: 0.78, y: 0.06, w: 0.07, h: 0.84 } : null,
      };
    }

    if (indeterminableItems.length === 0 && !visionModelUsed) {
      indeterminableItems.push(
        'Visual-only observation: exact exchange queue position, hidden iceberg orders, and off-screen depth are not observable from video pixels.',
      );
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
        priceAxisDetected:
          Boolean(detectedRegions.priceAxisArea) || rightAxis >= 0.3 || extractedPriceAxisTicks.length >= 2,
        timeAxisDetected: Boolean(detectedRegions.timeAxisArea) || bottomVol >= 0.22 || f.width >= 320,
        liquidityHeatmapDetected: topBands.length > 0 || meanHeat >= 0.35,
        tradeBubblesDetected: tradeClusters.length > 0,
        domLadderDetected: Boolean(detectedRegions.domColumnArea) || rightAxis >= 0.55,
        footprintImbalanceDetected: ocrParsed.footprintImbalanceRatio !== null || clusterGrid >= 0.6,
        volumeDeltaStripDetected: bottomVol >= 0.4,
        largeExecutionMarkersCount: tradeClusters.filter((c) => c.relativeSize >= 0.35).length,
      },
      detectedRegions,
      detectedInstrumentText,
      observedCurrentPriceUsd,
      extractedPriceAxisTicks,
      calibratedPriceTop,
      calibratedPriceBottom,
      calibrationConfidence: Number(clamp01(calibrationConfidence).toFixed(4)),
      ocrConfidence: Number(clamp01(ocrConfidence).toFixed(4)),
      ocrMethod,
      visionModelUsed,
      liquidityBands: topBands,
      tradeClusters,
      footprintImbalanceRatio: ocrParsed.footprintImbalanceRatio,
      estimatedVisualDeltaBias,
      epistemicBreakdown: {
        directlyVisibleItems,
        cvExtractedItems,
        modelInferredItems,
        indeterminableItems,
      },
      extractionLimitations,
      notes,
    };
  }
}

export const platformRecognitionEngine = new PlatformRecognitionEngine();
