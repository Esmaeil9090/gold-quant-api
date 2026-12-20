/**
 * @file src/services/vofi/geminiLiveVisualBroker.ts
 * @description Real-time Gemini Live API Visual Intelligence Broker for GDF VOFI.
 *
 * ARCHITECTURE & SECURITY INVARIANTS:
 * 1. Uses the official Google Gen AI SDK Live API (`liveAi.live.connect`) with
 *    `model: 'gemini-4-live'`, `apiVersion: 'v1beta'`, `'User-Agent': 'aistudio-build'`,
 *    and `responseModalities: [Modality.AUDIO]` + `outputAudioTranscription: {}` +
 *    structured function-calling tool (`report_visual_market_observation`).
 * 2. Keeps `GEMINI_API_KEY` strictly server-side. Clients authenticate over WebSocket
 *    (`/ws/vofi-live?ticket=...`) using single-use, 60-second-TTL tickets minted by
 *    an authenticated `POST /api/vofi/live/session-token` operator endpoint.
 * 3. Accepts ONLY genuinely acquired frames (`image/jpeg`), rate-limited to <= 1 FPS
 *    (`sendRealtimeInput({ video: { data, mimeType: 'image/jpeg' } })`), and persists
 *    cryptographic evidence artifacts via `youtubeVisualAcquisitionEngine`.
 * 4. Strictly validates every structured Gemini Live observation against a schema before
 *    acceptance; malformed or unsupported outputs are rejected into a quarantine log.
 * 5. Never fabricates observations, never claims visually estimated quantities as exact
 *    exchange order-book depth, and never assumes disappearing liquidity was executed.
 */

import crypto from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import { GoogleGenAI, Modality, Type, type FunctionDeclaration } from '@google/genai';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import type {
  VofiCaptureSurfaceType,
  VofiEventType,
  VofiEvidenceReference,
  VofiGeminiLiveConnectionState,
  VofiGeminiLiveStructuredObservation,
  VofiPlatformProfileId,
} from '../../contracts/vofiContracts.js';
import { youtubeVisualAcquisitionEngine } from './youtubeVisualAcquisitionEngine.js';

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

// Dedicated module-scope Live API client configured with v1beta + aistudio-build User-Agent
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
    'Report a strictly structured visual market observation extracted from the currently visible trading livestream video frame (Bookmap, Sierra Chart, ATAS, DOM, Footprint, or generic candlestick/orderflow screen). Always call this tool when asked to inspect a frame.',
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
          'Visible bid/ask imbalance observation if legible (e.g. heavier visible bid stack vs ask stack), or "UNAVAILABLE" if not visible.',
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
        description: 'Category A: Directly observed visual elements (colors, bands, bubbles, layout, candle movement).',
      },
      ocrOrCvExtracted: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Category B: Text or numbers read from the screen (symbol, price axis ticks, DOM numbers, time).',
      },
      inferredMarketInterpretation: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Category C: Cautious AI interpretation (clearly labeled as hypothesis/candidate).',
      },
      indeterminableAndLimitations: {
        type: Type.ARRAY,
        items: { type: Type.STRING },
        description: 'Category D: Unknown or unavailable information that cannot be determined from pixels (exact exchange depth, cancellation vs fill, blur/occlusion, video delay).',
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
  sourceTitle: string;
  declaredInstrument: string | null;
  declaredVenue: string | null;
  preferredPlatformProfile: string;
}): string {
  return [
    'You are the GDF (Gold Dynamic Flow) Live Visual Market Observation Specialist.',
    'You observe real-time video frames streamed from a user-authorized desktop screen capture, browser tab/window capture, or YouTube trading livestream (often Bookmap, Sierra Chart, ATAS, DOM ladders, Footprint charts, or candlestick charts).',
    `Context metadata (treat as unverified hint until visually confirmed): source="${context.sourceTitle}", declaredInstrument="${context.declaredInstrument || 'UNSPECIFIED'}", declaredVenue="${context.declaredVenue || 'UNSPECIFIED'}", expectedPlatform="${context.preferredPlatformProfile}".`,
    '',
    'CRITICAL SCIENTIFIC & EPISTEMIC RULES:',
    '1. Whenever asked to analyze the latest visible frame, you MUST call the function `report_visual_market_observation` with structured fields.',
    '2. Strictly separate four categories:',
    '   - Directly Observed Visual (directlyObservedVisual): Purely visible pixel evidence (heatmap bands, bubble clusters, price line, DOM column, non-trading screen/overlay).',
    '   - OCR / Readable Labels (ocrOrCvExtracted): Legible text/numbers from axes, headers, or DOM.',
    '   - AI Interpretation (inferredMarketInterpretation): Cautious market microstructure hypotheses (bid/ask imbalance, absorption candidate, resting resistance/support, approach).',
    '   - Unknown / Unavailable & Limitations (indeterminableAndLimitations + unreadableRegions): Everything you CANNOT verify from video pixels.',
    '3. NEVER present a visually estimated quantity as exact exchange order-book depth or verified exchange transactions.',
    '4. NEVER assume disappearing or thinning liquidity was executed — it could have been cancelled or pulled. Always use `THINNED_OR_DISAPPEARED_EXECUTION_UNVERIFIED` when resting liquidity shrinks or disappears.',
    '5. If the frame is blurry, paused, occluded, shows a non-trading screen, or the price axis is unreadable, set numeric prices to -1, keep confidence low (<= 0.35), list unreadableRegions, and report the limitation honestly.',
    '6. Keep any spoken reply under 1 short sentence after invoking `report_visual_market_observation`.',
  ].join('\n');
}

export interface ValidatedGeminiLivePayload {
  recognizedPlatform: VofiPlatformProfileId;
  instrumentIdentity: string | null;
  instrumentConfidence: number;
  eventType: VofiEventType;
  observedPriceInfo: VofiGeminiLiveStructuredObservation['observedPriceInfo'];
  visibleLiquidityInfo: VofiGeminiLiveStructuredObservation['visibleLiquidityInfo'];
  estimatedQuantities: VofiGeminiLiveStructuredObservation['estimatedQuantities'];
  eventDescription: string;
  epistemicSeparation: VofiGeminiLiveStructuredObservation['epistemicSeparation'];
  confidence: number;
  uncertainty: string;
  limitations: string[];
  unreadableRegions: string[];
}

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

/**
 * Strict JSON Schema Validator for Gemini Live structured visual observations.
 * Rejects missing required fields, out-of-range confidence, invalid enums, or empty descriptions
 * so malformed outputs are quarantined rather than ingested into GDF VOFI.
 */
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
    reasons.push('directlyObservedVisual (Category A) must contain at least one concrete observation.');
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

  const mergedLimitations =
    limitations.length > 0 ? limitations : indeterminableAndLimitations;

  return {
    ok: true,
    value: {
      recognizedPlatform: rawPlatform as VofiPlatformProfileId,
      instrumentIdentity,
      instrumentConfidence,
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
  sourceId: string;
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
  sourceId: string;
  actor: string;
}): GeminiLiveSessionTicket {
  pruneExpiredTickets();
  const ticket = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const entry: GeminiLiveSessionTicket = {
    ticket,
    sourceId: params.sourceId,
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
// Direct Runtime Probe for Phase 2 Proof-of-Concept Verification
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

/**
 * Opens a genuine Gemini Live API session (`gemini-4-live`), streams a real JPEG frame via
 * `sendRealtimeInput({ video })`, requests a structured visual observation via `sendClientContent`,
 * waits for the tool call / turn completion, validates against strict JSON schema, and closes cleanly.
 * ZERO mock or simulated responses.
 */
export async function runLiveApiProbe(params: {
  jpegBase64: string;
  sourceTitle?: string;
  declaredInstrument?: string | null;
  preferredPlatformProfile?: string;
  timeoutMs?: number;
}): Promise<GeminiLiveProbeResult> {
  const t0 = Date.now();
  const timeoutMs = Math.max(8_000, Math.min(45_000, params.timeoutMs ?? 25_000));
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
        // ignore close errors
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
            sourceTitle: params.sourceTitle || 'GDF Live Visual Proof Frame',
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
              // Capture output audio transcription & audio chunk count
              const transcript = msg?.serverContent?.outputTranscription?.text;
              if (typeof transcript === 'string' && transcript.length > 0) {
                outputTranscript += transcript;
              }
              const parts = msg?.serverContent?.modelTurn?.parts;
              if (Array.isArray(parts)) {
                for (const p of parts) {
                  if (p?.inlineData?.data) {
                    audioChunksReceived += 1;
                  }
                }
              }

              // Capture structured toolCall from Gemini Live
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
                            response: {
                              accepted: check.ok,
                              quarantined: !check.ok,
                            },
                          },
                        ],
                      });
                    } catch {
                      // non-fatal during probe teardown
                    }
                    // Give a brief moment for any trailing metadata then complete cleanly
                    setTimeout(finish, 300);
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
        // 1. Stream real JPEG frame over Live API video channel
        session.sendRealtimeInput({
          video: {
            data: params.jpegBase64,
            mimeType: 'image/jpeg',
          },
        });
        frameSent = true;
        // 2. Request immediate structured visual observation via tool call
        session.sendClientContent({
          turns: [
            {
              role: 'user',
              parts: [
                {
                  text: 'Inspect the video frame just sent and immediately invoke report_visual_market_observation with your structured visual findings, separating directly observed pixels, OCR numbers, cautious interpretation, and limitations.',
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
// Production WebSocket Bridge (`/ws/vofi-live`) for Docked YouTube Observatory
// =========================================================================
export interface GeminiLiveBrokerCallbacks {
  getSource: (sourceId: string) => {
    sourceId: string;
    sourceUrl: string;
    youtubeVideoId: string | null;
    customName: string | null;
    declaredInstrument: string | null;
    declaredVenue: string | null;
    preferredPlatformProfile: string;
    researchApproved: boolean;
    metadata: { title: string };
  } | null;
  updateLiveDiagnostics: (
    sourceId: string,
    patch: {
      geminiLiveState?: VofiGeminiLiveConnectionState;
      framesSentDelta?: number;
      framesDroppedDelta?: number;
      lastError?: string | null;
      reconnectAttemptsDelta?: number;
      frameAcquiredAtIso?: string;
    },
  ) => void;
  ingestGeminiLiveObservation: (params: {
    sourceId: string;
    sourceType?: VofiCaptureSurfaceType;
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
  if (!origin) return true; // non-browser clients (e.g., server-side verification tests)
  try {
    const parsedOrigin = new URL(origin);
    const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const hostHeader = forwardedHost || String(req.headers.host || '').trim();
    if (hostHeader && parsedOrigin.host.toLowerCase() === hostHeader.toLowerCase()) {
      return true;
    }
    // Native GDF Electron desktop app serves frontend locally on loopback http://127.0.0.1:<port>
    // while connecting to the cloud GDF backend over wss:// with a single-use authenticated ticket.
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
    console.error('[GDF Gemini Live WS] Server error:', err?.message || err);
  });

  const rejectUpgrade = (socket: any, statusLine: string, body: string) => {
    try {
      if (socket && socket.writable && !socket.destroyed) {
        socket.write(
          `HTTP/1.1 ${statusLine}\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        );
      }
    } catch {
      // Ignore write failure on already-closed client socket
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
        // Ignore abrupt client disconnect errors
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

    if (pathname !== '/ws/vofi-live') {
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
    const sourceId = ticketInfo.sourceId;
    const source = callbacks.getSource(sourceId);

    const sendClient = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === WebSocket.OPEN) {
        try {
          clientWs.send(JSON.stringify(payload));
        } catch {
          // ignore closed socket send races
        }
      }
    };

    if (!source) {
      sendClient({ type: 'error', message: `VOFI source "${sourceId}" no longer exists.` });
      clientWs.close(1008, 'Unknown sourceId');
      return;
    }

    if (!isGeminiLiveConfigured()) {
      callbacks.updateLiveDiagnostics(sourceId, {
        geminiLiveState: 'ERROR',
        lastError: 'GEMINI_API_KEY is not configured on the backend server.',
      });
      sendClient({
        type: 'status',
        geminiConnectionState: 'ERROR',
        message: 'GEMINI_API_KEY is not configured on the backend server.',
      });
      clientWs.close(1011, 'GEMINI_API_KEY missing');
      return;
    }

    let liveSession: any = null;
    let isClosing = false;
    let capturePaused = false;
    let latestSourceType: VofiCaptureSurfaceType =
      source.youtubeVideoId ? 'YOUTUBE_LIVESTREAM_CAPTURE' : 'DESKTOP_SCREEN_CAPTURE';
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
    let latestFrameAcquiredAtIso: string = new Date().toISOString();
    let awaitingAnalysisResponse = false;

    const setGeminiState = (next: VofiGeminiLiveConnectionState, detail?: string) => {
      geminiState = next;
      callbacks.updateLiveDiagnostics(sourceId, {
        geminiLiveState: next,
        ...(detail ? { lastError: next === 'ERROR' ? detail : null } : {}),
      });
      sendClient({
        type: 'status',
        sourceId,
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
      setGeminiState(reconnectCount > 0 ? 'RECONNECTING' : 'CONNECTING', 'Opening real-time Gemini Live API session...');
      try {
        const ai = getLiveAiClient();
        const latestSource = callbacks.getSource(sourceId) || source;
        const session = await ai.live.connect({
          model: GEMINI_LIVE_MODEL,
          config: {
            responseModalities: [Modality.AUDIO],
            outputAudioTranscription: {},
            systemInstruction: buildGeminiLiveSystemInstruction({
              sourceTitle: latestSource.customName || latestSource.metadata.title,
              declaredInstrument: latestSource.declaredInstrument,
              declaredVenue: latestSource.declaredVenue,
              preferredPlatformProfile: latestSource.preferredPlatformProfile,
            }),
            tools: [{ functionDeclarations: [REPORT_VISUAL_OBSERVATION_TOOL] }],
          },
          callbacks: {
            onopen: () => {
              // Wait until `await ai.live.connect(...)` resolves and assigns `liveSession`
              // before advertising CONNECTED to the client so immediate frame sends never race.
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
                        captureMethod: 'AUTHORIZED_BROWSER_SCREEN_CAPTURE',
                        width: 0,
                        height: 0,
                      };
                      const savedObs = callbacks.ingestGeminiLiveObservation({
                        sourceId,
                        sourceType: latestSourceType,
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
                        sourceId,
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
                                validationStatus: savedObs.validationStatus,
                              },
                            },
                          ],
                        });
                      } catch {
                        // ignore tool response send error on teardown
                      }
                    } else {
                      observationsQuarantined += 1;
                      const failReasons = 'reasons' in validation ? validation.reasons : ['Validation failed'];
                      const rawSnippet = JSON.stringify(fc.args ?? {}).slice(0, 600);
                      const quarantined = callbacks.quarantineMalformedObservation({
                        sourceId,
                        modelUsed: GEMINI_LIVE_MODEL,
                        rejectionReasons: failReasons,
                        rawSnippet,
                      });
                      sendClient({
                        type: 'quarantined',
                        sourceId,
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
                sendClient({
                  type: 'error',
                  message: `Error handling Gemini Live message: ${err?.message || String(err)}`,
                });
              }
            },
            onerror: (err: any) => {
              if (isClosing) return;
              const rawMsg = err?.message || err?.error?.message || 'Gemini Live API transport error';
              const isRateLimit = /429|RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(rawMsg);
              const friendly = isRateLimit
                ? `Gemini Live rate limit reached (${rawMsg}). Slow down frame cadence or retry shortly.`
                : rawMsg;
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
                callbacks.updateLiveDiagnostics(sourceId, { reconnectAttemptsDelta: 1 });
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
        setGeminiState(
          'ERROR',
          isRateLimit
            ? `Gemini Live rate limit / quota exceeded: ${rawMsg}`
            : `Failed to open Gemini Live session: ${rawMsg}`,
        );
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
        sendClient({ type: 'error', message: 'Malformed JSON frame message received.' });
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
        sendClient({
          type: 'pause_ack',
          paused: true,
          message: 'Frame streaming paused by user. Gemini Live session idle until resumed.',
          timestampIso: new Date().toISOString(),
        });
        return;
      }

      if (msg?.type === 'resume') {
        capturePaused = false;
        sendClient({
          type: 'pause_ack',
          paused: false,
          message: 'Frame streaming resumed by user.',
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
            reason: 'Capture is paused by user.',
            framesSent,
            framesDropped,
          });
          return;
        }
        if (typeof msg.displaySurface === 'string') {
          const surf = msg.displaySurface.toLowerCase();
          if (surf === 'browser') latestSourceType = 'BROWSER_TAB_CAPTURE';
          else if (surf === 'window') latestSourceType = 'BROWSER_WINDOW_CAPTURE';
          else if (surf === 'monitor') latestSourceType = 'FULL_SCREEN_CAPTURE';
        } else if (
          msg.sourceType === 'BROWSER_TAB_CAPTURE' ||
          msg.sourceType === 'BROWSER_WINDOW_CAPTURE' ||
          msg.sourceType === 'FULL_SCREEN_CAPTURE' ||
          msg.sourceType === 'YOUTUBE_LIVESTREAM_CAPTURE' ||
          msg.sourceType === 'DESKTOP_SCREEN_CAPTURE'
        ) {
          latestSourceType = msg.sourceType;
        }

        const now = Date.now();
        // Enforce <= 1 FPS video rate limit per Gemini Live API rules
        if (!liveSession || geminiState !== 'CONNECTED' || now - lastFrameSentMs < GEMINI_LIVE_MIN_FRAME_INTERVAL_MS - 40) {
          framesDropped += 1;
          callbacks.updateLiveDiagnostics(sourceId, { framesDroppedDelta: 1 });
          sendClient({
            type: 'frame_dropped',
            reason: !liveSession || geminiState !== 'CONNECTED'
              ? `Gemini Live session is ${geminiState}`
              : 'Rate limited to <= 1 FPS per Gemini Live API guidelines',
            framesSent,
            framesDropped,
          });
          return;
        }

        const jpegBase64 = typeof msg.jpegBase64 === 'string' ? msg.jpegBase64.replace(/\s+/g, '') : '';
        if (!jpegBase64 || jpegBase64.length < 120 || jpegBase64.length > 2_200_000) {
          framesDropped += 1;
          callbacks.updateLiveDiagnostics(sourceId, { framesDroppedDelta: 1 });
          sendClient({
            type: 'frame_dropped',
            reason: 'Invalid or oversized JPEG frame payload.',
            framesSent,
            framesDropped,
          });
          return;
        }

        const frameAcquiredAtIso =
          typeof msg.frameAcquiredAtIso === 'string' && !Number.isNaN(Date.parse(msg.frameAcquiredAtIso))
            ? new Date(msg.frameAcquiredAtIso).toISOString()
            : new Date(now).toISOString();

        const width = Math.max(32, Math.min(3840, Math.round(Number(msg.width ?? 640)) || 640));
        const height = Math.max(32, Math.min(2160, Math.round(Number(msg.height ?? 360)) || 360));

        try {
          // Persist genuine frame evidence artifact for full cryptographic audit trail
          const frameId = `vofi_live_frm_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
          const { evidenceRef } = youtubeVisualAcquisitionEngine.persistAuthorizedFrameEvidence({
            sourceId,
            frameId,
            captureMethod: 'AUTHORIZED_BROWSER_SCREEN_CAPTURE',
            capturedAtIso: frameAcquiredAtIso,
            features: {
              width,
              height,
              gridCols: 16,
              gridRows: 12,
              evidenceImageDataUrl: `data:image/jpeg;base64,${jpegBase64}`,
            },
          });

          latestEvidenceRef = evidenceRef;
          latestFrameAcquiredAtIso = frameAcquiredAtIso;

          // Stream real JPEG frame to Gemini Live API via official video input channel
          liveSession.sendRealtimeInput({
            video: {
              data: jpegBase64,
              mimeType: 'image/jpeg',
            },
          });

          lastFrameSentMs = now;
          framesSent += 1;
          callbacks.updateLiveDiagnostics(sourceId, {
            framesSentDelta: 1,
            frameAcquiredAtIso,
          });

          sendClient({
            type: 'frame_ack',
            frameId,
            evidenceId: evidenceRef.evidenceId,
            sha256Digest: evidenceRef.sha256Digest,
            frameAcquiredAtIso,
            framesSent,
            framesDropped,
          });

          // Trigger structured observation extraction at controlled cadence (never overlapping active turn)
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
                      text: `Analyze the latest visible trading livestream frame acquired at ${frameAcquiredAtIso} (frame #${framesSent}). Call report_visual_market_observation with structured fields. Distinguish directly visible pixels, OCR numbers, cautious interpretation, and limitations.`,
                    },
                  ],
                },
              ],
              turnComplete: true,
            });
          }
        } catch (err: any) {
          framesDropped += 1;
          callbacks.updateLiveDiagnostics(sourceId, {
            framesDroppedDelta: 1,
            lastError: err?.message || String(err),
          });
          sendClient({
            type: 'error',
            message: `Frame dispatch failed: ${err?.message || String(err)}`,
            framesSent,
            framesDropped,
          });
        }
      }
    });

    clientWs.on('close', () => {
      isClosing = true;
      closeLiveSessionSafely();
      callbacks.updateLiveDiagnostics(sourceId, { geminiLiveState: 'DISCONNECTED' });
    });

    clientWs.on('error', () => {
      isClosing = true;
      closeLiveSessionSafely();
      callbacks.updateLiveDiagnostics(sourceId, { geminiLiveState: 'ERROR' });
    });
  });

  return wss;
}
