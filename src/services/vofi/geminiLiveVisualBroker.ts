/**
 * @file src/services/vofi/geminiLiveVisualBroker.ts
 * @description Real-time Gemini Live API Visual Intelligence Broker for GDF External Visual Capture.
 *
 * ARCHITECTURE & SECURITY INVARIANTS:
 * 1. Reuses the single official Google Gen AI SDK Live API (`liveAi.live.connect`) with
 *    `model: 'gemini-4-live'`, `apiVersion: 'v1beta'`, `'User-Agent': 'aistudio-build'`,
 *    `responseModalities: [Modality.AUDIO]`, `outputAudioTranscription: {}`, and
 *    structured tool calling (`report_visual_market_observation`).
 * 2. Platform-agnostic & zero compulsory registration: accepts real JPEG frames from
 *    Windows Electron desktop capture, browser getDisplayMedia, or Android MediaProjection.
 * 3. Strictly validates every incoming JPEG frame (magic bytes 0xFFD8, size bounds, non-zero
 *    dimensions), emits explicit `frame_ack` or structured `diagnostic` (`INVALID_FRAME`,
 *    `GEMINI_ERROR`, `RATE_LIMITED`, `WEBSOCKET_DISCONNECT`), and persists SHA-256 evidence.
 * 4. Routes validated structured outputs through the 6-stage observation pipeline into
 *    Pending Review tagged `USER_PROVIDED_EXTERNAL_DATA` behind the manual approval gate.
 * 5. Never fabricates frames, never simulates Gemini acknowledgments, and keeps `GEMINI_API_KEY`
 *    strictly server-side.
 */

import crypto from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import { GoogleGenAI, Modality, Type, type FunctionDeclaration } from '@google/genai';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type {
  ExternalCaptureSessionRecord,
  VofiCaptureDiagnosticCode,
  VofiCaptureMetadata,
  VofiCapturePlatform,
  VofiCaptureSurfaceType,
  VofiEventType,
  VofiEvidenceReference,
  VofiGeminiLiveConnectionState,
  VofiGeminiLiveStructuredObservation,
  VofiInstrumentKind,
  VofiPlatformProfileId,
  VofiVisualQualityGrade,
} from '../../contracts/vofiContracts.js';
import {
  captureMethodForPlatform,
  createDiagnosticEvent,
  externalVisualCaptureEngine,
  normalizeCapturePlatform,
  normalizeCaptureSurfaceType,
  validateRawJpegBase64Frame,
} from './externalVisualCapture.js';
import type { ValidatedGeminiObservationInput } from './visualObservationPipeline.js';

export const GEMINI_LIVE_MODEL = 'gemini-4-live';
export const GEMINI_LIVE_MIN_FRAME_INTERVAL_MS = 1000; // Live API video <= 1 FPS
const LIVE_TICKET_TTL_MS = 60_000;
const MAX_WS_PAYLOAD_BYTES = 2_500_000;
const MAX_LIVE_RECONNECT_ATTEMPTS = 3;

const ALLOWED_PLATFORMS = new Set<VofiPlatformProfileId>([
  'BOOKMAP',
  'SIERRA_CHART',
  'ATAS',
  'GENERIC_ORDERFLOW',
  'DOM_DISPLAY',
  'FOOTPRINT_CHART',
  'LIQUIDITY_HEATMAP',
  'UNKNOWN',
]);

const ALLOWED_EVENT_TYPES = new Set<VofiEventType>([
  'LIQUIDITY_APPEARANCE',
  'LIQUIDITY_GROWTH',
  'LIQUIDITY_MOVEMENT',
  'LIQUIDITY_PERSISTENCE',
  'LIQUIDITY_DISAPPEARANCE',
  'EXECUTED_TRADE_CLUSTER',
  'PRICE_APPROACHING_LIQUIDITY',
  'PRICE_INTERACTING_WITH_LIQUIDITY',
  'ABSORPTION_CANDIDATE',
  'LIQUIDITY_SWEEP_CANDIDATE',
  'PRICE_REACTION',
  'FRAME_OBSERVATION_BASELINE',
]);

const ALLOWED_STRENGTHS = new Set(['LOW', 'MEDIUM', 'HIGH', 'EXTREME'] as const);
const ALLOWED_QUALITY_GRADES = new Set<VofiVisualQualityGrade>(['HIGH', 'MEDIUM', 'LOW', 'UNUSABLE']);
const ALLOWED_INSTRUMENT_KINDS = new Set<VofiInstrumentKind>([
  'SPOT',
  'FUTURES',
  'ETF_PROXY',
  'INDEX',
  'PERPETUAL',
  'OPTIONS_OVERLAY',
  'UNKNOWN',
]);
const ALLOWED_LIQ_CHANGES = new Set([
  'NONE_OBSERVED',
  'APPEARED',
  'GREW',
  'MOVED',
  'PERSISTED',
  'THINNED_OR_DISAPPEARED_EXECUTION_UNVERIFIED',
] as const);

export const DEFAULT_DISAPPEARING_LIQUIDITY_DISCLAIMER =
  'Visual heatmap/DOM thinning or disappearance does NOT prove execution; orders may have been cancelled or pulled without filling.';

export function isGeminiLiveConfigured(): boolean {
  return Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 10);
}

// Single dedicated module-scope Live API client configured with v1beta + aistudio-build User-Agent
let cachedLiveAi: GoogleGenAI | null = null;
function getLiveAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }
  if (!cachedLiveAi) {
    cachedLiveAi = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
  }
  return cachedLiveAi;
}

export const REPORT_VISUAL_OBSERVATION_TOOL: FunctionDeclaration = {
  name: 'report_visual_market_observation',
  description:
    'Report a strictly structured visual market observation extracted from the currently visible user-captured external display or application window frame (Bookmap, Sierra Chart, ATAS, DOM, Footprint, or candlestick/orderflow screen). Always call this tool when asked to inspect a frame.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      recognizedPlatform: {
        type: Type.STRING,
        description:
          'One of: BOOKMAP, SIERRA_CHART, ATAS, GENERIC_ORDERFLOW, DOM_DISPLAY, FOOTPRINT_CHART, LIQUIDITY_HEATMAP, UNKNOWN.',
      },
      instrumentIdentity: {
        type: Type.STRING,
        description:
          'Visible instrument/ticker symbol if clearly readable (e.g. "GC", "XAUUSD", "MGC", "ES", "BTCUSD"), or "UNKNOWN" if unreadable.',
      },
      instrumentConfidence: {
        type: Type.NUMBER,
        description: 'Confidence 0.0 to 1.0 in instrument identity.',
      },
      detectedInstrumentKind: {
        type: Type.STRING,
        description:
          'Kind of instrument visible on screen: SPOT, FUTURES, ETF_PROXY, INDEX, PERPETUAL, OPTIONS_OVERLAY, or UNKNOWN.',
      },
      visualQualityGrade: {
        type: Type.STRING,
        description:
          'Visual legibility grade: HIGH (crisp text & numbers), MEDIUM (mostly legible), LOW (blurry/small/compressed/cluttered), or UNUSABLE (numbers unreadable; refuse numeric extraction).',
      },
      legibilityScore: {
        type: Type.NUMBER,
        description: 'Numeric legibility quality score between 0.0 (unreadable) and 1.0 (razor-sharp).',
      },
      qualityIssues: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Specific visual quality problems (e.g., BLUR, COMPRESSION_ARTIFACTS, SMALL_TEXT, UI_CLUTTER, OCCLUSION, UNREADABLE_AXIS).',
      },
      eventType: {
        type: Type.STRING,
        description:
          'One of: LIQUIDITY_APPEARANCE, LIQUIDITY_GROWTH, LIQUIDITY_MOVEMENT, LIQUIDITY_PERSISTENCE, LIQUIDITY_DISAPPEARANCE, EXECUTED_TRADE_CLUSTER, PRICE_APPROACHING_LIQUIDITY, PRICE_INTERACTING_WITH_LIQUIDITY, ABSORPTION_CANDIDATE, LIQUIDITY_SWEEP_CANDIDATE, PRICE_REACTION, FRAME_OBSERVATION_BASELINE.',
      },
      currentPriceUsd: {
        type: Type.NUMBER,
        description: 'Observed current market price if clearly readable on the price axis, or -1 if unreadable.',
      },
      priceAxisTopUsd: {
        type: Type.NUMBER,
        description: 'Highest readable price on vertical axis, or -1 if unreadable.',
      },
      priceAxisBottomUsd: {
        type: Type.NUMBER,
        description: 'Lowest readable price on vertical axis, or -1 if unreadable.',
      },
      visiblePriceLevelsUsd: {
        type: Type.ARRAY,
        items: { type: Type.NUMBER },
        description: 'List of clearly readable numeric price levels on the vertical axis (empty array if unreadable).',
      },
      zeroGammaLevel: {
        type: Type.NUMBER,
        description: 'Visible 0DTE/intraday Zero Gamma or Gamma Flip price level if clearly legible, or -1 if absent/unreadable.',
      },
      callWallLevel: {
        type: Type.NUMBER,
        description: 'Visible Call Wall / Call Gamma Resistance price level if clearly legible, or -1 if absent/unreadable.',
      },
      putWallLevel: {
        type: Type.NUMBER,
        description: 'Visible Put Wall / Put Gamma Support price level if clearly legible, or -1 if absent/unreadable.',
      },
      gammaLevels0Dte: {
        type: Type.ARRAY,
        items: { type: Type.NUMBER },
        description: 'Additional clearly legible 0DTE gamma / GEX line price levels (empty array if absent/unreadable).',
      },
      pocPrice: {
        type: Type.NUMBER,
        description: 'Visible Volume Profile Point of Control (POC) price if legible, or -1.',
      },
      vahPrice: {
        type: Type.NUMBER,
        description: 'Visible Value Area High (VAH) price if legible, or -1.',
      },
      valPrice: {
        type: Type.NUMBER,
        description: 'Visible Value Area Low (VAL) price if legible, or -1.',
      },
      heatmapLiquidityLevels: {
        type: Type.ARRAY,
        items: { type: Type.NUMBER },
        description: 'Clearly legible price levels of intense heatmap/Bookmap resting liquidity bands (empty if unreadable).',
      },
      cvdOrDeltaText: {
        type: Type.STRING,
        description: 'Legible CVD, cumulative delta, or footprint delta readout if visible, or "UNAVAILABLE".',
      },
      orderFlowSummaryNote: {
        type: Type.STRING,
        description: 'Concise factual summary of visible footprint, volume profile, heatmap, or 0DTE gamma structure.',
      },
      bidZones: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            priceUsd: { type: Type.NUMBER, description: 'Estimated price level or -1 if uncalibrated.' },
            relativeStrength: { type: Type.STRING, description: 'LOW, MEDIUM, HIGH, or EXTREME.' },
            estimatedVisualSizeNote: { type: Type.STRING, description: 'Visual estimate only, never exact exchange depth.' },
            persistenceNote: { type: Type.STRING, description: 'Short persistence description.' },
          },
          required: ['relativeStrength'],
        },
        description: 'Visible resting bid-side liquidity zones/heatmap bands.',
      },
      askZones: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            priceUsd: { type: Type.NUMBER, description: 'Estimated price level or -1 if uncalibrated.' },
            relativeStrength: { type: Type.STRING, description: 'LOW, MEDIUM, HIGH, or EXTREME.' },
            estimatedVisualSizeNote: { type: Type.STRING, description: 'Visual estimate only, never exact exchange depth.' },
            persistenceNote: { type: Type.STRING, description: 'Short persistence description.' },
          },
          required: ['relativeStrength'],
        },
        description: 'Visible resting ask-side liquidity zones/heatmap bands.',
      },
      restingLiquidityChange: {
        type: Type.STRING,
        description:
          'One of: NONE_OBSERVED, APPEARED, GREW, MOVED, PERSISTED, THINNED_OR_DISAPPEARED_EXECUTION_UNVERIFIED.',
      },
      bidAskImbalanceNote: {
        type: Type.STRING,
        description:
          'Visible bid/ask imbalance observation if legible, or "UNAVAILABLE" if not visible.',
      },
      largeLiquidityMovementsNote: {
        type: Type.STRING,
        description:
          'Visible large liquidity additions, shifts, or pulling movements if distinguishable, or "NONE_OBSERVED".',
      },
      absorptionOrExecutionNote: {
        type: Type.STRING,
        description:
          'Visible trade bubbles or absorption/execution candidate if distinguishable (always noting disappearing liquidity does NOT prove execution), or "UNAVAILABLE".',
      },
      estimatedVisualQuantityNote: {
        type: Type.STRING,
        description: 'Explicitly qualified visual estimate of sizes/bubbles/DOM numbers (never exact exchange depth).',
      },
      eventDescription: {
        type: Type.STRING,
        description: 'Concise factual summary of what is visually observed in the frame.',
      },
      directlyObservedVisual: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Stage 5 Direct Visual Evidence: Purely visible pixel evidence (colors, bands, bubbles, layout, window content).',
      },
      ocrOrCvExtracted: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Stage 2/5 OCR Text: Legible text or numbers read from the screen (symbol, price axis ticks, DOM numbers, time).',
      },
      inferredMarketInterpretation: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Stage 5 Inferred Interpretation: Cautious AI market hypothesis/candidate.',
      },
      indeterminableAndLimitations: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Unknown or unavailable information that cannot be determined from pixels (exact exchange depth, cancellation vs fill, blur/occlusion).',
      },
      unreadableRegions: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Specific screen regions that are blurry, cropped, occluded, or unreadable.',
      },
      confidence: {
        type: Type.NUMBER,
        description: 'Overall observation confidence between 0.0 and 1.0.',
      },
      uncertainty: {
        type: Type.STRING,
        description: 'Explicit uncertainty statement for this observation.',
      },
      limitations: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'List of concrete visual or epistemic limitations in this frame.',
      },
    },
    required: [
      'recognizedPlatform',
      'eventType',
      'eventDescription',
      'confidence',
      'uncertainty',
      'limitations',
      'directlyObservedVisual',
      'indeterminableAndLimitations',
    ],
  },
};

export function buildGeminiLiveSystemInstruction(context: {
  targetLabel: string;
  capturePlatform: string;
  declaredInstrument: string | null;
  declaredVenue: string | null;
  preferredPlatformProfile: string;
}): string {
  return [
    'You are the GDF (Gold Dynamic Flow) Live External Visual Capture Observer.',
    'You observe real-time video frames streamed from a user-authorized external window or display capture (Windows Desktop capture, browser display/window capture, or Android MediaProjection). Every observation is strictly tagged USER_PROVIDED_EXTERNAL_DATA and enters manual Pending Review.',
    `Context hint (unverified until visually confirmed): target="${context.targetLabel}", capturePlatform="${context.capturePlatform}", declaredInstrument="${context.declaredInstrument || 'UNSPECIFIED'}", declaredVenue="${context.declaredVenue || 'UNSPECIFIED'}", expectedPlatform="${context.preferredPlatformProfile}".`,
    '',
    'CRITICAL SCIENTIFIC & EPISTEMIC RULES:',
    '1. Whenever asked to analyze the latest visible frame, you MUST call the function `report_visual_market_observation` with structured fields.',
    '2. Maximize numerical & structural extraction accuracy ONLY for genuinely legible elements: price levels & axes, DeepCharts/Bookmap/Sierra/ATAS order-flow, volume-profile POC/VAH/VAL, footprint delta/CVD, 0DTE gamma / zero-gamma / call-wall / put-wall lines, and heatmap liquidity concentrations.',
    '3. Explicitly identify the visible instrument AND its kind (`SPOT`, `FUTURES`, `ETF_PROXY`, `INDEX`, `PERPETUAL`, `OPTIONS_OVERLAY`, `UNKNOWN`) — e.g., distinguish COMEX GC futures from XAUUSD spot, NQ futures from US100/NDX cash or QQQ ETF, and BTC perpetual/CME futures from BTC spot.',
    '4. Strictly separate three evidence channels plus limitations:',
    '   - directlyObservedVisual: Purely visible pixel evidence (heatmap bands, bubbles, price line, DOM column, chart layout, or non-trading UI).',
    '   - ocrOrCvExtracted: Legible text/numbers read from axes, headers, tickers, 0DTE gamma labels, or DOM.',
    '   - inferredMarketInterpretation: Cautious market microstructure hypotheses (imbalance, absorption candidate, support/resistance).',
    '   - indeterminableAndLimitations + unreadableRegions: Everything you CANNOT verify from pixels.',
    '5. NEVER guess, interpolate, or invent unreadable numbers. If visual quality is blurred, compressed, low-resolution, cluttered, or occluded, set `visualQualityGrade` to `LOW` or `UNUSABLE`, lower `legibilityScore`, list `qualityIssues` and `unreadableRegions`, set unreadable numeric fields to -1, and keep confidence low (<= 0.35 for LOW, <= 0.15 for UNUSABLE).',
    '6. NEVER present visually estimated quantities as exact exchange order-book depth or verified exchange fills. NEVER assume disappearing liquidity was executed — use `THINNED_OR_DISAPPEARED_EXECUTION_UNVERIFIED`.',
    '7. Keep any spoken reply under 1 short sentence after invoking `report_visual_market_observation`.',
  ].join('\n');
}

export type ValidatedGeminiLivePayload = ValidatedGeminiObservationInput;

export type SchemaValidationResult =
  | { ok: true; value: ValidatedGeminiLivePayload }
  | { ok: false; reasons: string[] };

function parsePositivePriceOrNull(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0 || n > 1_000_000) return null;
  return Number(n.toFixed(4));
}

function sanitizeStringArray(val: unknown, maxItems = 12, maxLen = 200): string[] {
  if (!Array.isArray(val)) return [];
  return val
    .slice(0, maxItems)
    .map((item) => String(item ?? '').trim().slice(0, maxLen))
    .filter(Boolean);
}

function sanitizeZoneArray(
  val: unknown,
): Array<{
  priceUsd: number | null;
  relativeStrength: 'LOW' | 'MEDIUM' | 'HIGH' | 'EXTREME';
  estimatedVisualSizeNote: string | null;
  persistenceNote: string | null;
}> {
  if (!Array.isArray(val)) return [];
  const out: Array<{
    priceUsd: number | null;
    relativeStrength: 'LOW' | 'MEDIUM' | 'HIGH' | 'EXTREME';
    estimatedVisualSizeNote: string | null;
    persistenceNote: string | null;
  }> = [];
  for (const item of val.slice(0, 12)) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawStrength = String(rec.relativeStrength ?? 'MEDIUM').toUpperCase().trim();
    const relativeStrength = (
      ALLOWED_STRENGTHS.has(rawStrength as any) ? rawStrength : 'MEDIUM'
    ) as 'LOW' | 'MEDIUM' | 'HIGH' | 'EXTREME';
    out.push({
      priceUsd: parsePositivePriceOrNull(rec.priceUsd),
      relativeStrength,
      estimatedVisualSizeNote:
        typeof rec.estimatedVisualSizeNote === 'string' && rec.estimatedVisualSizeNote.trim()
          ? rec.estimatedVisualSizeNote.trim().slice(0, 140)
          : null,
      persistenceNote:
        typeof rec.persistenceNote === 'string' && rec.persistenceNote.trim()
          ? rec.persistenceNote.trim().slice(0, 140)
          : null,
    });
  }
  return out;
}

export function validateGeminiLiveObservationPayload(raw: unknown): SchemaValidationResult {
  const reasons: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reasons: ['Payload is not a JSON object.'] };
  }
  const obj = raw as Record<string, unknown>;

  const rawPlatform = String(obj.recognizedPlatform ?? '').toUpperCase().trim();
  if (!ALLOWED_PLATFORMS.has(rawPlatform as VofiPlatformProfileId)) {
    reasons.push(`Invalid recognizedPlatform: "${rawPlatform || '(empty)'}".`);
  }

  const rawEventType = String(obj.eventType ?? '').toUpperCase().trim();
  if (!ALLOWED_EVENT_TYPES.has(rawEventType as VofiEventType)) {
    reasons.push(`Invalid eventType: "${rawEventType || '(empty)'}".`);
  }

  const eventDescription = String(obj.eventDescription ?? '').trim();
  if (eventDescription.length < 8) {
    reasons.push('eventDescription is missing or shorter than 8 characters.');
  }

  const confidenceNum = Number(obj.confidence);
  if (!Number.isFinite(confidenceNum) || confidenceNum < 0 || confidenceNum > 1) {
    reasons.push(`confidence must be a finite number in [0, 1], received "${String(obj.confidence)}".`);
  }

  const uncertainty = String(obj.uncertainty ?? '').trim();
  if (uncertainty.length < 4) {
    reasons.push('uncertainty statement is required.');
  }

  const limitations = sanitizeStringArray(obj.limitations, 12, 220);
  const indeterminableAndLimitations = sanitizeStringArray(obj.indeterminableAndLimitations, 12, 220);
  if (limitations.length === 0 && indeterminableAndLimitations.length === 0) {
    reasons.push('At least one limitation or indeterminable disclosure is required.');
  }

  const directlyObservedVisual = sanitizeStringArray(obj.directlyObservedVisual, 12, 220);
  if (directlyObservedVisual.length === 0) {
    reasons.push('directlyObservedVisual must contain at least one concrete observation.');
  }

  const currentPriceUsd = parsePositivePriceOrNull(obj.currentPriceUsd);
  const priceAxisTopUsd = parsePositivePriceOrNull(obj.priceAxisTopUsd);
  const priceAxisBottomUsd = parsePositivePriceOrNull(obj.priceAxisBottomUsd);
  if (
    priceAxisTopUsd !== null &&
    priceAxisBottomUsd !== null &&
    priceAxisTopUsd <= priceAxisBottomUsd
  ) {
    reasons.push(
      `Invalid vertical price axis bounds: top (${priceAxisTopUsd}) must exceed bottom (${priceAxisBottomUsd}).`,
    );
  }

  if (reasons.length > 0) {
    return { ok: false, reasons };
  }

  const rawInst = String(obj.instrumentIdentity ?? '').trim();
  const instrumentIdentity =
    rawInst && rawInst.toUpperCase() !== 'UNKNOWN' && rawInst.toUpperCase() !== 'NONE'
      ? rawInst.slice(0, 48)
      : null;

  const rawInstConf = Number(obj.instrumentConfidence);
  const instrumentConfidence =
    Number.isFinite(rawInstConf) && rawInstConf >= 0 && rawInstConf <= 1
      ? Number(rawInstConf.toFixed(3))
      : instrumentIdentity
        ? Number(Math.min(0.85, confidenceNum).toFixed(3))
        : 0;

  const visiblePriceLevelsUsd = Array.isArray(obj.visiblePriceLevelsUsd)
    ? obj.visiblePriceLevelsUsd
        .map((n) => parsePositivePriceOrNull(n))
        .filter((n): n is number => n !== null)
        .slice(0, 24)
    : [];

  const rawLiqChange = String(obj.restingLiquidityChange ?? 'NONE_OBSERVED').toUpperCase().trim();
  const restingLiquidityChange = (
    ALLOWED_LIQ_CHANGES.has(rawLiqChange as any) ? rawLiqChange : 'NONE_OBSERVED'
  ) as VofiGeminiLiveStructuredObservation['visibleLiquidityInfo']['restingLiquidityChange'];

  const mergedLimitations = limitations.length > 0 ? limitations : indeterminableAndLimitations;

  const rawQualityGrade = String(obj.visualQualityGrade ?? '').toUpperCase().trim();
  const visualQualityGrade = ALLOWED_QUALITY_GRADES.has(rawQualityGrade as VofiVisualQualityGrade)
    ? (rawQualityGrade as VofiVisualQualityGrade)
    : undefined;

  const rawLegibility = Number(obj.legibilityScore);
  const legibilityScore =
    Number.isFinite(rawLegibility) && rawLegibility >= 0 && rawLegibility <= 1
      ? Number(rawLegibility.toFixed(3))
      : undefined;

  const qualityIssues = sanitizeStringArray(obj.qualityIssues, 10, 64);

  const rawInstKind = String(obj.detectedInstrumentKind ?? '').toUpperCase().trim();
  const detectedInstrumentKind = ALLOWED_INSTRUMENT_KINDS.has(rawInstKind as VofiInstrumentKind)
    ? (rawInstKind as VofiInstrumentKind)
    : undefined;

  const parsePriceArray = (arr: unknown): number[] =>
    Array.isArray(arr)
      ? arr
          .map((n) => parsePositivePriceOrNull(n))
          .filter((n): n is number => n !== null)
          .slice(0, 20)
      : [];

  const structuredNumerical = {
    zeroGammaLevel: parsePositivePriceOrNull(obj.zeroGammaLevel),
    callWallLevel: parsePositivePriceOrNull(obj.callWallLevel),
    putWallLevel: parsePositivePriceOrNull(obj.putWallLevel),
    gammaLevels0Dte: parsePriceArray(obj.gammaLevels0Dte),
    pocPrice: parsePositivePriceOrNull(obj.pocPrice),
    vahPrice: parsePositivePriceOrNull(obj.vahPrice),
    valPrice: parsePositivePriceOrNull(obj.valPrice),
    heatmapLiquidityLevels: parsePriceArray(obj.heatmapLiquidityLevels),
    cvdOrDeltaText:
      typeof obj.cvdOrDeltaText === 'string' &&
      obj.cvdOrDeltaText.trim() &&
      obj.cvdOrDeltaText.trim().toUpperCase() !== 'UNAVAILABLE'
        ? obj.cvdOrDeltaText.trim().slice(0, 140)
        : null,
    orderFlowSummaryNote:
      typeof obj.orderFlowSummaryNote === 'string' && obj.orderFlowSummaryNote.trim()
        ? obj.orderFlowSummaryNote.trim().slice(0, 260)
        : null,
  };

  return {
    ok: true,
    value: {
      recognizedPlatform: rawPlatform as VofiPlatformProfileId,
      instrumentIdentity,
      instrumentConfidence,
      detectedInstrumentKind,
      eventType: rawEventType as VofiEventType,
      observedPriceInfo: {
        currentPriceUsd,
        priceAxisTopUsd,
        priceAxisBottomUsd,
        visiblePriceLevelsUsd,
        priceReadable:
          currentPriceUsd !== null ||
          visiblePriceLevelsUsd.length > 0 ||
          (priceAxisTopUsd !== null && priceAxisBottomUsd !== null),
      },
      visibleLiquidityInfo: {
        bidZones: sanitizeZoneArray(obj.bidZones),
        askZones: sanitizeZoneArray(obj.askZones),
        restingLiquidityChange,
        bidAskImbalanceNote:
          typeof obj.bidAskImbalanceNote === 'string' &&
          obj.bidAskImbalanceNote.trim() &&
          obj.bidAskImbalanceNote.trim().toUpperCase() !== 'UNAVAILABLE'
            ? obj.bidAskImbalanceNote.trim().slice(0, 220)
            : null,
        largeLiquidityMovementsNote:
          typeof obj.largeLiquidityMovementsNote === 'string' &&
          obj.largeLiquidityMovementsNote.trim() &&
          obj.largeLiquidityMovementsNote.trim().toUpperCase() !== 'NONE_OBSERVED'
            ? obj.largeLiquidityMovementsNote.trim().slice(0, 220)
            : null,
        absorptionOrExecutionNote:
          typeof obj.absorptionOrExecutionNote === 'string' &&
          obj.absorptionOrExecutionNote.trim() &&
          obj.absorptionOrExecutionNote.trim().toUpperCase() !== 'UNAVAILABLE'
            ? obj.absorptionOrExecutionNote.trim().slice(0, 240)
            : null,
      },
      estimatedQuantities: {
        isExactExchangeDepth: false,
        visualEstimateNote:
          typeof obj.estimatedVisualQuantityNote === 'string' && obj.estimatedVisualQuantityNote.trim()
            ? obj.estimatedVisualQuantityNote.trim().slice(0, 220)
            : null,
        disappearingLiquidityNonExecutionDisclaimer: DEFAULT_DISAPPEARING_LIQUIDITY_DISCLAIMER,
      },
      structuredNumerical,
      visualQualityGrade,
      legibilityScore,
      qualityIssues,
      eventDescription: eventDescription.slice(0, 400),
      epistemicSeparation: {
        directlyObservedVisual,
        ocrOrCvExtracted: sanitizeStringArray(obj.ocrOrCvExtracted, 12, 220),
        inferredMarketInterpretation: sanitizeStringArray(obj.inferredMarketInterpretation, 12, 220),
        indeterminableAndLimitations:
          indeterminableAndLimitations.length > 0 ? indeterminableAndLimitations : mergedLimitations,
      },
      confidence: Number(confidenceNum.toFixed(3)),
      uncertainty: uncertainty.slice(0, 240),
      limitations: mergedLimitations,
      unreadableRegions: sanitizeStringArray(obj.unreadableRegions, 10, 180),
    },
  };
}

// =========================================================================
// Short-lived Single-Use WebSocket Session Ticket Store (Never Exposes API Key)
// =========================================================================
export interface GeminiLiveSessionTicket {
  ticket: string;
  sessionId: string;
  targetLabel: string;
  capturePlatform: VofiCapturePlatform;
  surfaceType: VofiCaptureSurfaceType;
  actor: string;
  issuedAtIso: string;
  expiresAtMs: number;
}

const activeTickets = new Map<string, GeminiLiveSessionTicket>();

function pruneExpiredTickets(): void {
  const now = Date.now();
  for (const [key, val] of activeTickets.entries()) {
    if (val.expiresAtMs <= now) {
      activeTickets.delete(key);
    }
  }
}

export function issueLiveSessionTicket(params: {
  sessionId: string;
  targetLabel?: string;
  capturePlatform?: VofiCapturePlatform;
  surfaceType?: VofiCaptureSurfaceType;
  actor: string;
}): GeminiLiveSessionTicket {
  pruneExpiredTickets();
  const ticket = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const capturePlatform = normalizeCapturePlatform(params.capturePlatform);
  const surfaceType = normalizeCaptureSurfaceType(params.surfaceType, capturePlatform);
  const entry: GeminiLiveSessionTicket = {
    ticket,
    sessionId: params.sessionId,
    targetLabel: String(params.targetLabel || 'External Display / Window').trim().slice(0, 120),
    capturePlatform,
    surfaceType,
    actor: params.actor.slice(0, 64),
    issuedAtIso: new Date(now).toISOString(),
    expiresAtMs: now + LIVE_TICKET_TTL_MS,
  };
  activeTickets.set(ticket, entry);
  return entry;
}

export function consumeLiveSessionTicket(ticket: string): GeminiLiveSessionTicket | null {
  pruneExpiredTickets();
  if (!ticket || !/^[a-f0-9]{64}$/.test(ticket)) return null;
  const entry = activeTickets.get(ticket);
  if (!entry) return null;
  activeTickets.delete(ticket); // strictly single-use
  if (entry.expiresAtMs <= Date.now()) return null;
  return entry;
}

// =========================================================================
// Direct Runtime Probe for Real Gemini Live Proof Verification (ZERO Mocks)
// =========================================================================
export interface GeminiLiveProbeResult {
  connected: boolean;
  model: string;
  frameSent: boolean;
  toolCallReceived: boolean;
  schemaValidationPassed: boolean;
  validatedPayload: ValidatedGeminiLivePayload | null;
  rejectionReasons: string[];
  outputTranscript: string;
  audioChunksReceived: number;
  latencyMs: number;
  error: string | null;
}

export async function runLiveApiProbe(params: {
  jpegBase64: string;
  targetLabel?: string;
  capturePlatform?: VofiCapturePlatform;
  declaredInstrument?: string | null;
  preferredPlatformProfile?: string;
  timeoutMs?: number;
}): Promise<GeminiLiveProbeResult> {
  const t0 = Date.now();
  const timeoutMs = Math.max(8_000, Math.min(45_000, params.timeoutMs ?? 25_000));

  const frameCheck = validateRawJpegBase64Frame(params.jpegBase64);
  if ('reason' in frameCheck) {
    return {
      connected: false,
      model: GEMINI_LIVE_MODEL,
      frameSent: false,
      toolCallReceived: false,
      schemaValidationPassed: false,
      validatedPayload: null,
      rejectionReasons: [frameCheck.reason],
      outputTranscript: '',
      audioChunksReceived: 0,
      latencyMs: Math.max(1, Date.now() - t0),
      error: `${frameCheck.code}: ${frameCheck.reason}`,
    };
  }

  const ai = getLiveAiClient();
  let connected = false;
  let frameSent = false;
  let toolCallReceived = false;
  let schemaValidationPassed = false;
  let validatedPayload: ValidatedGeminiLivePayload | null = null;
  let rejectionReasons: string[] = [];
  let outputTranscript = '';
  let audioChunksReceived = 0;
  let probeError: string | null = null;
  let liveSession: any = null;

  return new Promise<GeminiLiveProbeResult>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        liveSession?.close?.();
      } catch {
        // ignore
      }
      resolve({
        connected,
        model: GEMINI_LIVE_MODEL,
        frameSent,
        toolCallReceived,
        schemaValidationPassed,
        validatedPayload,
        rejectionReasons,
        outputTranscript: outputTranscript.trim(),
        audioChunksReceived,
        latencyMs: Math.max(1, Date.now() - t0),
        error: probeError,
      });
    };

    const timer = setTimeout(() => {
      if (!probeError && !toolCallReceived && !outputTranscript.trim()) {
        probeError = `Gemini Live API probe timed out after ${timeoutMs}ms waiting for structured response.`;
      }
      finish();
    }, timeoutMs);

    ai.live
      .connect({
        model: GEMINI_LIVE_MODEL,
        config: {
          responseModalities: [Modality.AUDIO],
          outputAudioTranscription: {},
          systemInstruction: buildGeminiLiveSystemInstruction({
            targetLabel: params.targetLabel || 'External Capture Frame',
            capturePlatform: params.capturePlatform || 'BROWSER_DISPLAY_MEDIA',
            declaredInstrument: params.declaredInstrument ?? 'XAUUSD / GC',
            declaredVenue: 'COMEX / Spot Gold',
            preferredPlatformProfile: params.preferredPlatformProfile || 'BOOKMAP',
          }),
          tools: [{ functionDeclarations: [REPORT_VISUAL_OBSERVATION_TOOL] }],
        },
        callbacks: {
          onopen: () => {
            connected = true;
          },
          onmessage: (msg: any) => {
            try {
              const transcript = msg?.serverContent?.outputTranscription?.text;
              if (typeof transcript === 'string' && transcript.length > 0) {
                outputTranscript += transcript;
              }
              const parts = msg?.serverContent?.modelTurn?.parts;
              if (Array.isArray(parts)) {
                for (const p of parts) {
                  if (p?.inlineData?.data) audioChunksReceived += 1;
                }
              }
              const functionCalls = msg?.toolCall?.functionCalls;
              if (Array.isArray(functionCalls) && functionCalls.length > 0) {
                for (const fc of functionCalls) {
                  if (fc?.name === 'report_visual_market_observation') {
                    toolCallReceived = true;
                    const check = validateGeminiLiveObservationPayload(fc.args);
                    if (check.ok) {
                      schemaValidationPassed = true;
                      validatedPayload = check.value;
                    } else {
                      schemaValidationPassed = false;
                      rejectionReasons = 'reasons' in check ? check.reasons : ['Validation failed'];
                    }
                    try {
                      liveSession?.sendToolResponse?.({
                        functionResponses: [
                          {
                            id: fc.id,
                            name: fc.name,
                            response: { accepted: check.ok, quarantined: !check.ok },
                          },
                        ],
                      });
                    } catch {
                      // non-fatal
                    }
                    setTimeout(finish, 250);
                  }
                }
              }
              if (msg?.serverContent?.turnComplete && (toolCallReceived || outputTranscript.trim().length > 0)) {
                setTimeout(finish, 150);
              }
            } catch (err: any) {
              probeError = err?.message || String(err);
              finish();
            }
          },
          onerror: (err: any) => {
            probeError = err?.message || err?.error?.message || String(err || 'Gemini Live WebSocket error');
            finish();
          },
          onclose: (ev: any) => {
            if (!settled && !toolCallReceived && !outputTranscript.trim()) {
              probeError =
                probeError ||
                `Gemini Live session closed before response (code=${ev?.code ?? 'unknown'}, reason=${ev?.reason ?? 'none'}).`;
            }
            finish();
          },
        },
      })
      .then((session) => {
        liveSession = session;
        connected = true;
        session.sendRealtimeInput({
          video: {
            data: frameCheck.jpegBase64,
            mimeType: 'image/jpeg',
          },
        });
        frameSent = true;
        session.sendClientContent({
          turns: [
            {
              role: 'user',
              parts: [
                {
                  text: 'Inspect the captured external screen frame just sent and immediately invoke report_visual_market_observation with your structured visual findings, separating direct visual pixels, OCR text/numbers, cautious interpretation, and limitations.',
                },
              ],
            },
          ],
          turnComplete: true,
        });
      })
      .catch((err: any) => {
        probeError = err?.message || String(err);
        finish();
      });
  });
}

// =========================================================================
// Production WebSocket Bridge (`/ws/vofi-live`) — Platform-Agnostic Capture
// =========================================================================
export interface GeminiLiveBrokerCallbacks {
  ensureCaptureSession: (params: {
    sessionId?: string;
    targetLabel?: string;
    capturePlatform?: VofiCapturePlatform;
    surfaceType?: VofiCaptureSurfaceType;
    declaredInstrument?: string | null;
    declaredVenue?: string | null;
    preferredPlatformProfile?: VofiPlatformProfileId | 'AUTO';
  }) => ExternalCaptureSessionRecord;
  getCaptureSession: (sessionId: string) => ExternalCaptureSessionRecord | null;
  updateCaptureSessionTarget: (
    sessionId: string,
    patch: {
      targetLabel: string;
      capturePlatform?: VofiCapturePlatform;
      surfaceType?: VofiCaptureSurfaceType;
    },
  ) => ExternalCaptureSessionRecord | null;
  updateLiveDiagnostics: (
    sessionId: string,
    patch: {
      geminiLiveState?: VofiGeminiLiveConnectionState;
      sessionState?: ExternalCaptureSessionRecord['state'];
      framesSentDelta?: number;
      framesDroppedDelta?: number;
      lastError?: string | null;
      diagnosticCode?: VofiCaptureDiagnosticCode;
      diagnosticMessage?: string;
      reconnectAttemptsDelta?: number;
      frameAcquiredAtIso?: string;
      frameWidth?: number;
      frameHeight?: number;
    },
  ) => { resizedFrom: { width: number; height: number } | null };
  ingestGeminiLiveObservation: (params: {
    sessionId: string;
    capturePlatform: VofiCapturePlatform;
    surfaceType: VofiCaptureSurfaceType;
    targetLabel: string;
    captureMeta?: VofiCaptureMetadata;
    validated: ValidatedGeminiLivePayload;
    evidenceRef: VofiEvidenceReference;
    frameAcquisitionTimestampIso: string;
    modelUsed: string;
    liveTranscriptSnippet: string | null;
  }) => VofiGeminiLiveStructuredObservation;
  quarantineMalformedObservation: (params: {
    sourceId: string;
    modelUsed: string;
    rejectionReasons: string[];
    rawSnippet: string;
  }) => {
    quarantineId: string;
    rejectionReasons: string[];
    receivedAtIso: string;
  };
}

export function isOriginAllowedForWs(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsedOrigin = new URL(origin);
    const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const hostHeader = forwardedHost || String(req.headers.host || '').trim();
    if (hostHeader && parsedOrigin.host.toLowerCase() === hostHeader.toLowerCase()) {
      return true;
    }
    const originHost = parsedOrigin.hostname.toLowerCase();
    if (
      parsedOrigin.protocol === 'http:' &&
      (originHost === '127.0.0.1' || originHost === 'localhost' || originHost === '::1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function attachGeminiLiveWebSocketServer(
  httpServer: HttpServer,
  callbacks: GeminiLiveBrokerCallbacks,
): WebSocketServer {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_PAYLOAD_BYTES,
  });

  wss.on('error', (err) => {
    console.error('[GDF External Capture WS] Server error:', err?.message || err);
  });

  const rejectUpgrade = (socket: any, statusLine: string, body: string) => {
    try {
      if (socket && socket.writable && !socket.destroyed) {
        socket.write(
          `HTTP/1.1 ${statusLine}\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        );
      }
    } catch {
      // Ignore already-closed client socket
    } finally {
      try {
        socket?.destroy?.();
      } catch {
        // Ignore
      }
    }
  };

  httpServer.on('upgrade', (req: IncomingMessage, socket, head) => {
    socket.on('error', () => {
      try {
        socket.destroy();
      } catch {
        // Ignore
      }
    });

    let pathname = '';
    let ticket = '';
    try {
      const host = req.headers.host || 'localhost';
      const url = new URL(req.url || '/', `http://${host}`);
      pathname = url.pathname;
      ticket = url.searchParams.get('ticket') || '';
    } catch {
      rejectUpgrade(socket, '400 Bad Request', 'Malformed upgrade URL');
      return;
    }

    if (pathname !== '/ws/vofi-live' && pathname !== '/ws/external-visual-live') {
      rejectUpgrade(socket, '404 Not Found', 'WebSocket endpoint not found');
      return;
    }

    if (!isOriginAllowedForWs(req)) {
      rejectUpgrade(socket, '403 Forbidden', 'Origin mismatch');
      return;
    }

    const sessionTicket = consumeLiveSessionTicket(ticket);
    if (!sessionTicket) {
      rejectUpgrade(socket, '401 Unauthorized', 'Invalid or expired Live session ticket');
      return;
    }

    try {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req, sessionTicket);
      });
    } catch {
      rejectUpgrade(socket, '500 Internal Server Error', 'WebSocket upgrade failed');
    }
  });

  wss.on('connection', (clientWs: WebSocket, _req: IncomingMessage, ticketInfo: GeminiLiveSessionTicket) => {
    const captureSession = callbacks.ensureCaptureSession({
      sessionId: ticketInfo.sessionId,
      targetLabel: ticketInfo.targetLabel,
      capturePlatform: ticketInfo.capturePlatform,
      surfaceType: ticketInfo.surfaceType,
    });
    const sessionId = captureSession.sessionId;

    const sendClient = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        try {
          clientWs.send(JSON.stringify(payload));
        } catch {
          // ignore closed socket races
        }
      }
    };

    const sendDiagnostic = (
      code: VofiCaptureDiagnosticCode,
      message: string,
      extra?: Record<string, unknown>,
    ) => {
      const diag = createDiagnosticEvent(code, message, sessionId, extra);
      callbacks.updateLiveDiagnostics(sessionId, {
        diagnosticCode: code,
        diagnosticMessage: message,
        lastError: message,
      });
      sendClient({
        type: 'diagnostic',
        code: diag.code,
        message: diag.message,
        timestampIso: diag.timestampIso,
        sessionId,
        ...(extra || {}),
      });
    };

    if (!isGeminiLiveConfigured()) {
      callbacks.updateLiveDiagnostics(sessionId, {
        geminiLiveState: 'ERROR',
        sessionState: 'ERROR',
        diagnosticCode: 'GEMINI_ERROR',
        diagnosticMessage: 'GEMINI_API_KEY is not configured on the backend server.',
        lastError: 'GEMINI_API_KEY is not configured on the backend server.',
      });
      sendDiagnostic('GEMINI_ERROR', 'GEMINI_API_KEY is not configured on the backend server.');
      sendClient({
        type: 'status',
        sessionId,
        geminiConnectionState: 'ERROR',
        message: 'GEMINI_API_KEY is not configured on the backend server.',
      });
      clientWs.close(1011, 'GEMINI_API_KEY missing');
      return;
    }

    let liveSession: any = null;
    let isClosing = false;
    let capturePaused = false;
    let activePlatform: VofiCapturePlatform = captureSession.capturePlatform;
    let activeSurface: VofiCaptureSurfaceType = captureSession.surfaceType;
    let activeTargetLabel: string = captureSession.targetLabel;
    let geminiState: VofiGeminiLiveConnectionState = 'CONNECTING';
    let reconnectCount = 0;
    let lastFrameSentMs = 0;
    let lastAnalysisPromptMs = 0;
    let framesSent = 0;
    let framesDropped = 0;
    let observationsAccepted = 0;
    let observationsQuarantined = 0;
    let pendingTranscriptBuffer = '';
    let latestEvidenceRef: VofiEvidenceReference | null = null;
    let latestCaptureMeta: VofiCaptureMetadata | undefined;
    let latestFrameAcquiredAtIso: string = new Date().toISOString();
    let awaitingAnalysisResponse = false;

    const setGeminiState = (next: VofiGeminiLiveConnectionState, detail?: string) => {
      geminiState = next;
      callbacks.updateLiveDiagnostics(sessionId, {
        geminiLiveState: next,
        sessionState:
          next === 'CONNECTED'
            ? capturePaused
              ? 'PAUSED'
              : 'ACTIVE'
            : next === 'ERROR'
              ? 'ERROR'
              : next === 'DISCONNECTED'
                ? 'STOPPED'
                : 'ACTIVE',
        ...(detail ? { lastError: next === 'ERROR' ? detail : null } : {}),
      });
      sendClient({
        type: 'status',
        sessionId,
        targetLabel: activeTargetLabel,
        capturePlatform: activePlatform,
        geminiConnectionState: next,
        model: GEMINI_LIVE_MODEL,
        framesSent,
        framesDropped,
        observationsAccepted,
        observationsQuarantined,
        reconnectCount,
        message: detail || `Gemini Live session: ${next}`,
        timestampIso: new Date().toISOString(),
      });
    };

    const closeLiveSessionSafely = () => {
      const s = liveSession;
      liveSession = null;
      if (s) {
        try {
          s.close();
        } catch {
          // ignore
        }
      }
    };

    const connectGeminiLive = async () => {
      if (isClosing) return;
      setGeminiState(
        reconnectCount > 0 ? 'RECONNECTING' : 'CONNECTING',
        'Opening real-time Gemini Live API session...',
      );
      try {
        const ai = getLiveAiClient();
        const latestSession = callbacks.getCaptureSession(sessionId) || captureSession;
        const session = await ai.live.connect({
          model: GEMINI_LIVE_MODEL,
          config: {
            responseModalities: [Modality.AUDIO],
            outputAudioTranscription: {},
            systemInstruction: buildGeminiLiveSystemInstruction({
              targetLabel: activeTargetLabel,
              capturePlatform: activePlatform,
              declaredInstrument: latestSession.declaredInstrument,
              declaredVenue: latestSession.declaredVenue,
              preferredPlatformProfile: latestSession.preferredPlatformProfile,
            }),
            tools: [{ functionDeclarations: [REPORT_VISUAL_OBSERVATION_TOOL] }],
          },
          callbacks: {
            onopen: () => {
              // Wait until `await ai.live.connect(...)` resolves and assigns `liveSession`.
            },
            onmessage: (msg: any) => {
              if (isClosing) return;
              try {
                const transcriptChunk = msg?.serverContent?.outputTranscription?.text;
                if (typeof transcriptChunk === 'string' && transcriptChunk.length > 0) {
                  pendingTranscriptBuffer += transcriptChunk;
                  sendClient({
                    type: 'transcript',
                    text: transcriptChunk,
                    timestampIso: new Date().toISOString(),
                  });
                }

                const functionCalls = msg?.toolCall?.functionCalls;
                if (Array.isArray(functionCalls) && functionCalls.length > 0) {
                  for (const fc of functionCalls) {
                    if (fc?.name !== 'report_visual_market_observation') continue;
                    awaitingAnalysisResponse = false;
                    const validation = validateGeminiLiveObservationPayload(fc.args);
                    if (validation.ok) {
                      const evidenceRef = latestEvidenceRef ?? {
                        evidenceId: `ev_live_${Date.now().toString(36)}`,
                        frameId: `frm_live_${Date.now().toString(36)}`,
                        sha256Digest: crypto.createHash('sha256').update(JSON.stringify(fc.args)).digest('hex'),
                        storedFilePath: null,
                        mimeType: 'image/jpeg',
                        byteLength: 0,
                        capturedAtIso: latestFrameAcquiredAtIso,
                        captureMethod: captureMethodForPlatform(activePlatform),
                        width: latestCaptureMeta?.frameWidth || 0,
                        height: latestCaptureMeta?.frameHeight || 0,
                      };
                      const savedObs = callbacks.ingestGeminiLiveObservation({
                        sessionId,
                        capturePlatform: activePlatform,
                        surfaceType: activeSurface,
                        targetLabel: activeTargetLabel,
                        captureMeta: latestCaptureMeta,
                        validated: validation.value,
                        evidenceRef,
                        frameAcquisitionTimestampIso: latestFrameAcquiredAtIso,
                        modelUsed: GEMINI_LIVE_MODEL,
                        liveTranscriptSnippet: pendingTranscriptBuffer.trim().slice(0, 400) || null,
                      });
                      observationsAccepted += 1;
                      pendingTranscriptBuffer = '';
                      sendClient({
                        type: 'observation',
                        sessionId,
                        observation: savedObs,
                        framesSent,
                        framesDropped,
                        observationsAccepted,
                        observationsQuarantined,
                      });
                      try {
                        session.sendToolResponse({
                          functionResponses: [
                            {
                              id: fc.id,
                              name: fc.name,
                              response: {
                                accepted: true,
                                observationId: savedObs.observationId,
                                dataOriginTag: savedObs.dataOriginTag,
                                reviewStatus: savedObs.reviewStatus,
                                validationStatus: savedObs.validationStatus,
                              },
                            },
                          ],
                        });
                      } catch {
                        // ignore teardown race
                      }
                    } else {
                      observationsQuarantined += 1;
                      const failReasons = 'reasons' in validation ? validation.reasons : ['Validation failed'];
                      const rawSnippet = JSON.stringify(fc.args ?? {}).slice(0, 600);
                      const quarantined = callbacks.quarantineMalformedObservation({
                        sourceId: sessionId,
                        modelUsed: GEMINI_LIVE_MODEL,
                        rejectionReasons: failReasons,
                        rawSnippet,
                      });
                      sendClient({
                        type: 'quarantined',
                        sessionId,
                        quarantineId: quarantined.quarantineId,
                        rejectionReasons: quarantined.rejectionReasons,
                        observationsQuarantined,
                      });
                      try {
                        session.sendToolResponse({
                          functionResponses: [
                            {
                              id: fc.id,
                              name: fc.name,
                              response: {
                                accepted: false,
                                quarantined: true,
                                rejectionReasons: failReasons,
                              },
                            },
                          ],
                        });
                      } catch {
                        // ignore
                      }
                    }
                  }
                }

                if (msg?.serverContent?.turnComplete) {
                  awaitingAnalysisResponse = false;
                  if (pendingTranscriptBuffer.trim()) {
                    sendClient({
                      type: 'turn_complete',
                      transcript: pendingTranscriptBuffer.trim(),
                      timestampIso: new Date().toISOString(),
                    });
                    pendingTranscriptBuffer = '';
                  }
                }
              } catch (err: any) {
                sendDiagnostic('GEMINI_ERROR', `Error handling Gemini Live message: ${err?.message || String(err)}`);
              }
            },
            onerror: (err: any) => {
              if (isClosing) return;
              const rawMsg = err?.message || err?.error?.message || 'Gemini Live API transport error';
              const isRateLimit = /429|RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(rawMsg);
              const friendly = isRateLimit
                ? `Gemini Live rate limit reached (${rawMsg}). Slow down frame cadence or retry shortly.`
                : rawMsg;
              sendDiagnostic(isRateLimit ? 'RATE_LIMITED' : 'GEMINI_ERROR', friendly);
              setGeminiState('ERROR', friendly);
            },
            onclose: (ev: any) => {
              liveSession = null;
              if (isClosing) return;
              const reason = ev?.reason || `code ${ev?.code ?? 'unknown'}`;
              const isRateLimit = /429|RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(String(reason));
              if (reconnectCount < MAX_LIVE_RECONNECT_ATTEMPTS && clientWs.readyState === WebSocket.OPEN) {
                reconnectCount += 1;
                const delayMs = (isRateLimit ? 3000 : 1500) * Math.pow(2, reconnectCount - 1);
                callbacks.updateLiveDiagnostics(sessionId, { reconnectAttemptsDelta: 1 });
                setGeminiState(
                  'RECONNECTING',
                  `Gemini Live closed (${reason}). Reconnecting attempt ${reconnectCount}/${MAX_LIVE_RECONNECT_ATTEMPTS} in ${Math.round(delayMs / 1000)}s...`,
                );
                setTimeout(() => {
                  if (!isClosing && clientWs.readyState === WebSocket.OPEN) {
                    void connectGeminiLive();
                  }
                }, delayMs);
              } else {
                sendDiagnostic('GEMINI_ERROR', `Gemini Live session closed (${reason}).`);
                setGeminiState('DISCONNECTED', `Gemini Live session closed (${reason}).`);
              }
            },
          },
        });
        if (isClosing) {
          session.close();
          return;
        }
        liveSession = session;
        if (geminiState !== 'CONNECTED') {
          setGeminiState('CONNECTED', `Connected to Gemini Live API (${GEMINI_LIVE_MODEL}).`);
        }
      } catch (err: any) {
        const rawMsg = err?.message || String(err);
        const isRateLimit = /429|RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(rawMsg);
        const msg = isRateLimit
          ? `Gemini Live rate limit / quota exceeded: ${rawMsg}`
          : `Failed to open Gemini Live session: ${rawMsg}`;
        sendDiagnostic(isRateLimit ? 'RATE_LIMITED' : 'GEMINI_ERROR', msg);
        setGeminiState('ERROR', msg);
      }
    };

    void connectGeminiLive();

    clientWs.on('message', (raw: RawData) => {
      if (isClosing) return;
      let msg: any = null;
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        msg = JSON.parse(text);
      } catch {
        sendDiagnostic('INVALID_FRAME', 'Malformed JSON WebSocket message received.');
        return;
      }

      if (msg?.type === 'stop') {
        isClosing = true;
        closeLiveSessionSafely();
        setGeminiState('DISCONNECTED', 'Stopped by user.');
        clientWs.close(1000, 'Stopped by user');
        return;
      }

      if (msg?.type === 'pause') {
        capturePaused = true;
        callbacks.updateLiveDiagnostics(sessionId, { sessionState: 'PAUSED' });
        sendClient({
          type: 'pause_ack',
          sessionId,
          paused: true,
          message: 'Frame streaming paused by user. Zero frames transmitted while paused.',
          timestampIso: new Date().toISOString(),
        });
        return;
      }

      if (msg?.type === 'resume') {
        capturePaused = false;
        callbacks.updateLiveDiagnostics(sessionId, { sessionState: 'ACTIVE' });
        sendClient({
          type: 'pause_ack',
          sessionId,
          paused: false,
          message: 'Frame streaming resumed by user.',
          timestampIso: new Date().toISOString(),
        });
        return;
      }

      if (msg?.type === 'target_changed') {
        const nextLabel = String(msg.targetLabel || 'External Display / Window').trim().slice(0, 120);
        if (msg.capturePlatform) activePlatform = normalizeCapturePlatform(msg.capturePlatform);
        if (msg.displaySurface || msg.surfaceType) {
          activeSurface = normalizeCaptureSurfaceType(msg.displaySurface || msg.surfaceType, activePlatform);
        }
        activeTargetLabel = nextLabel;
        callbacks.updateCaptureSessionTarget(sessionId, {
          targetLabel: activeTargetLabel,
          capturePlatform: activePlatform,
          surfaceType: activeSurface,
        });
        sendClient({
          type: 'target_changed_ack',
          sessionId,
          targetLabel: activeTargetLabel,
          capturePlatform: activePlatform,
          surfaceType: activeSurface,
          timestampIso: new Date().toISOString(),
        });
        return;
      }

      if (msg?.type === 'ping') {
        sendClient({ type: 'pong', timestampIso: new Date().toISOString() });
        return;
      }

      if (msg?.type === 'frame') {
        if (capturePaused) {
          framesDropped += 1;
          sendClient({
            type: 'frame_dropped',
            code: 'RATE_LIMITED',
            reason: 'Capture is paused by user.',
            framesSent,
            framesDropped,
          });
          return;
        }

        if (msg.capturePlatform) {
          activePlatform = normalizeCapturePlatform(msg.capturePlatform);
        }
        if (msg.displaySurface || msg.surfaceType) {
          activeSurface = normalizeCaptureSurfaceType(msg.displaySurface || msg.surfaceType, activePlatform);
        }
        if (typeof msg.targetLabel === 'string' && msg.targetLabel.trim()) {
          activeTargetLabel = msg.targetLabel.trim().slice(0, 120);
        }

        const now = Date.now();
        // Enforce <= 1 FPS video rate limit per Gemini Live API rules
        if (!liveSession || geminiState !== 'CONNECTED' || now - lastFrameSentMs < GEMINI_LIVE_MIN_FRAME_INTERVAL_MS - 40) {
          framesDropped += 1;
          callbacks.updateLiveDiagnostics(sessionId, { framesDroppedDelta: 1 });
          const reason =
            !liveSession || geminiState !== 'CONNECTED'
              ? `Gemini Live session is ${geminiState}`
              : 'Rate limited to <= 1 FPS per Gemini Live API guidelines';
          sendClient({
            type: 'frame_dropped',
            code: !liveSession || geminiState !== 'CONNECTED' ? 'GEMINI_ERROR' : 'RATE_LIMITED',
            reason,
            framesSent,
            framesDropped,
          });
          return;
        }

        const frameCheck = validateRawJpegBase64Frame(msg.jpegBase64, msg.width, msg.height);
        if ('reason' in frameCheck) {
          framesDropped += 1;
          callbacks.updateLiveDiagnostics(sessionId, {
            framesDroppedDelta: 1,
            diagnosticCode: frameCheck.code,
            diagnosticMessage: frameCheck.reason,
          });
          sendDiagnostic(frameCheck.code, frameCheck.reason, { framesSent, framesDropped });
          sendClient({
            type: 'frame_dropped',
            code: frameCheck.code,
            reason: frameCheck.reason,
            framesSent,
            framesDropped,
          });
          return;
        }

        const capturedAtMs =
          typeof msg.capturedAtMs === 'number' && Number.isFinite(msg.capturedAtMs) && msg.capturedAtMs > 0
            ? msg.capturedAtMs
            : typeof msg.frameAcquiredAtIso === 'string' && !Number.isNaN(Date.parse(msg.frameAcquiredAtIso))
              ? Date.parse(msg.frameAcquiredAtIso)
              : now;
        const frameAcquiredAtIso = new Date(capturedAtMs).toISOString();
        const frameSeq =
          typeof msg.frameSeq === 'number' && Number.isFinite(msg.frameSeq) && msg.frameSeq > 0
            ? Math.round(msg.frameSeq)
            : framesSent + 1;

        try {
          const frameId = `ext_frm_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
          const captureMethod = captureMethodForPlatform(activePlatform);
          const { evidenceRef } = externalVisualCaptureEngine.persistAuthorizedFrameEvidence({
            sourceId: sessionId,
            frameId,
            captureMethod,
            capturedAtIso: frameAcquiredAtIso,
            features: {
              width: frameCheck.width,
              height: frameCheck.height,
              gridCols: 16,
              gridRows: 12,
              evidenceImageDataUrl: `data:image/jpeg;base64,${frameCheck.jpegBase64}`,
            },
          });

          const { resizedFrom } = callbacks.updateLiveDiagnostics(sessionId, {
            framesSentDelta: 1,
            frameAcquiredAtIso,
            frameWidth: frameCheck.width,
            frameHeight: frameCheck.height,
          });

          latestEvidenceRef = evidenceRef;
          latestFrameAcquiredAtIso = frameAcquiredAtIso;
          latestCaptureMeta = {
            capturePlatform: activePlatform,
            surfaceType: activeSurface,
            targetLabel: activeTargetLabel,
            frameWidth: frameCheck.width,
            frameHeight: frameCheck.height,
            frameSeq,
            capturedAtMs,
            capturedAtIso: frameAcquiredAtIso,
            resizedFrom,
          };

          // Stream real JPEG frame to Gemini Live API via official video input channel
          liveSession.sendRealtimeInput({
            video: {
              data: frameCheck.jpegBase64,
              mimeType: 'image/jpeg',
            },
          });

          lastFrameSentMs = now;
          framesSent += 1;

          sendClient({
            type: 'frame_ack',
            sessionId,
            frameId,
            frameSeq,
            evidenceId: evidenceRef.evidenceId,
            sha256Digest: evidenceRef.sha256Digest,
            frameAcquiredAtIso,
            capturedAtMs,
            ackAtIso: new Date().toISOString(),
            width: frameCheck.width,
            height: frameCheck.height,
            resizedFrom,
            targetLabel: activeTargetLabel,
            capturePlatform: activePlatform,
            framesSent,
            framesDropped,
          });

          const minPromptIntervalMs = Math.max(2500, Math.min(30_000, Number(msg.analysisCadenceMs ?? 4000) || 4000));
          const shouldPrompt =
            Boolean(msg.promptNow) ||
            (!awaitingAnalysisResponse && (framesSent === 1 || now - lastAnalysisPromptMs >= minPromptIntervalMs));

          if (shouldPrompt) {
            awaitingAnalysisResponse = true;
            lastAnalysisPromptMs = now;
            liveSession.sendClientContent({
              turns: [
                {
                  role: 'user',
                  parts: [
                    {
                      text: `Analyze the latest captured external screen frame from "${activeTargetLabel}" acquired at ${frameAcquiredAtIso} (${frameCheck.width}x${frameCheck.height}, frame #${framesSent}). Call report_visual_market_observation with structured fields, clearly separating direct visual pixels, OCR text/numbers, cautious interpretation, and limitations.`,
                    },
                  ],
                },
              ],
              turnComplete: true,
            });
          }
        } catch (err: any) {
          framesDropped += 1;
          const errMsg = `Frame dispatch failed: ${err?.message || String(err)}`;
          callbacks.updateLiveDiagnostics(sessionId, {
            framesDroppedDelta: 1,
            diagnosticCode: 'GEMINI_ERROR',
            diagnosticMessage: errMsg,
            lastError: errMsg,
          });
          sendDiagnostic('GEMINI_ERROR', errMsg, { framesSent, framesDropped });
        }
      }
    });

    clientWs.on('close', () => {
      isClosing = true;
      closeLiveSessionSafely();
      callbacks.updateLiveDiagnostics(sessionId, {
        geminiLiveState: 'DISCONNECTED',
        sessionState: 'STOPPED',
      });
    });

    clientWs.on('error', () => {
      isClosing = true;
      closeLiveSessionSafely();
      callbacks.updateLiveDiagnostics(sessionId, {
        geminiLiveState: 'ERROR',
        sessionState: 'ERROR',
        diagnosticCode: 'WEBSOCKET_DISCONNECT',
        diagnosticMessage: 'Client WebSocket transport error.',
      });
    });
  });

  return wss;
}
