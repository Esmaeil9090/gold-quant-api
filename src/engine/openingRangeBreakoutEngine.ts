/**
 * @file src/engine/openingRangeBreakoutEngine.ts
 * @description Phase 6 — Asset-Specific Opening Range Breakout (ORB) Engine.
 *
 * Strictly computes current-trading-day-only ORB levels and microstructure math features
 * for XAUUSD, US100, and BTC using exact DST-aware America/New_York conversion:
 *   1. XAUUSD: 08:20 ET COMEX/NY Gold Open (15m primary, 30m optional).
 *   2. US100:  09:30 ET NY Cash Equity Open (15m primary, 30m optional).
 *   3. BTC:    09:30 ET NY Institutional-Flow Conventional Open (15m primary, 30m optional;
 *              explicitly disclosed as CONVENTIONAL — NOT A TRUE EXCHANGE SESSION OPEN),
 *              with optional documented 00:00 UTC daily reset alternative.
 *
 * Visual Rules (Backend Contract Only — Frontend Never Recalculates):
 *   - Upper ORB:    Solid Green  (#10b981)
 *   - Lower ORB:    Solid Red    (#ef4444)
 *   - Midpoint ORB: Dotted Yellow (#f5d76e)
 *   - Current trading day / selected date ONLY (zero historical-day clutter lines).
 */

import type { Candle } from '../contracts/quantContracts.js';
import type { GdfSupportedAsset } from '../contracts/vofiContracts.js';
import type {
  AssetOpeningRangeBreakoutSnapshot,
  BtcOrbAnchorMode,
  OrbBreakoutState,
  OrbLifecycleStatus,
} from '../contracts/hierarchicalArchitectureContracts.js';

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const NY_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function getZonedParts(unixSec: number, timeZone: 'America/New_York' | 'UTC'): ZonedParts {
  const date = new Date(unixSec * 1000);
  if (timeZone === 'UTC') {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds(),
    };
  }
  const parts = NY_FORMATTER.formatToParts(date);
  const map: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = Number(p.value);
  }
  return {
    year: map.year || date.getUTCFullYear(),
    month: map.month || date.getUTCMonth() + 1,
    day: map.day || date.getUTCDate(),
    hour: map.hour === 24 ? 0 : map.hour || 0,
    minute: map.minute || 0,
    second: map.second || 0,
  };
}

/**
 * Exact DST-aware wall-clock-to-Unix-seconds converter for America/New_York or UTC.
 */
export function zonedWallClockToUnixSec(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: 'America/New_York' | 'UTC',
): number {
  const naiveUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0);
  if (timeZone === 'UTC') {
    return Math.floor(naiveUtcMs / 1000);
  }
  // Iterative 2-pass offset resolution guarantees exact DST handling even near spring/fall transitions
  let guessSec = Math.floor(naiveUtcMs / 1000);
  for (let i = 0; i < 3; i++) {
    const zp = getZonedParts(guessSec, 'America/New_York');
    const observedAsUtcMs = Date.UTC(zp.year, zp.month - 1, zp.day, zp.hour, zp.minute, zp.second);
    const diffSec = Math.round((naiveUtcMs - observedAsUtcMs) / 1000);
    if (diffSec === 0) break;
    guessSec += diffSec;
  }
  return guessSec;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export interface OrbSessionAnchorConfig {
  asset: GdfSupportedAsset;
  sessionTimezone: 'America/New_York' | 'UTC';
  anchorHour: number;
  anchorMinute: number;
  anchorMode: string;
  anchorLabel: string;
  anchorTimeDisplay: string;
  isConventionalSession: boolean;
  conventionalDisclosure: string | null;
}

export function resolveOrbAnchorConfig(
  asset: GdfSupportedAsset,
  btcAnchorMode: BtcOrbAnchorMode = 'NY_0930_ET_CONVENTIONAL',
): OrbSessionAnchorConfig {
  if (asset === 'XAUUSD') {
    return {
      asset: 'XAUUSD',
      sessionTimezone: 'America/New_York',
      anchorHour: 8,
      anchorMinute: 20,
      anchorMode: 'COMEX_NY_GOLD_0820_ET',
      anchorLabel: 'COMEX / NY Gold Session Open',
      anchorTimeDisplay: '08:20 ET',
      isConventionalSession: false,
      conventionalDisclosure: null,
    };
  }
  if (asset === 'US100') {
    return {
      asset: 'US100',
      sessionTimezone: 'America/New_York',
      anchorHour: 9,
      anchorMinute: 30,
      anchorMode: 'NY_CASH_EQUITY_0930_ET',
      anchorLabel: 'NY Cash Equity Open (NASDAQ-100)',
      anchorTimeDisplay: '09:30 ET',
      isConventionalSession: false,
      conventionalDisclosure: null,
    };
  }
  // BTC
  if (btcAnchorMode === 'UTC_0000_DAILY_RESET') {
    return {
      asset: 'BTC',
      sessionTimezone: 'UTC',
      anchorHour: 0,
      anchorMinute: 0,
      anchorMode: 'UTC_0000_DAILY_RESET',
      anchorLabel: 'BTC 00:00 UTC Daily Reset (Alternative)',
      anchorTimeDisplay: '00:00 UTC',
      isConventionalSession: true,
      conventionalDisclosure:
        'CONVENTIONAL 24/7 CRYPTO DAILY RESET (00:00 UTC) — BTC trades 24/7 with no true exchange session open.',
    };
  }
  return {
    asset: 'BTC',
    sessionTimezone: 'America/New_York',
    anchorHour: 9,
    anchorMinute: 30,
    anchorMode: 'NY_0930_ET_CONVENTIONAL',
    anchorLabel: 'NY Institutional-Flow Conventional Open',
    anchorTimeDisplay: '09:30 ET (Conventional)',
    isConventionalSession: true,
    conventionalDisclosure:
      'CONVENTIONAL NY INSTITUTIONAL-FLOW ANCHOR (09:30 ET) — NOT A TRUE EXCHANGE SESSION OPEN. BTC trades 24/7; this anchor tracks US ETF/CME/institutional flow onset.',
  };
}

/**
 * Evaluates Asset-Specific Opening Range Breakout (ORB) strictly for the current trading day
 * (or most recent trading day present in intraday candles on weekends/holidays).
 */
export function evaluateAssetOpeningRangeBreakout(params: {
  asset: GdfSupportedAsset;
  candles: Candle[];
  intervalStepSeconds: number;
  windowMinutes?: 15 | 30;
  btcAnchorMode?: BtcOrbAnchorMode;
  atr?: number;
  selectedDateIso?: string | null; // Optional YYYY-MM-DD override for testing/inspection
  nowUnixSec?: number;
}): AssetOpeningRangeBreakoutSnapshot {
  const windowMinutes: 15 | 30 = params.windowMinutes === 30 ? 30 : 15;
  const cfg = resolveOrbAnchorConfig(params.asset, params.btcAnchorMode || 'NY_0930_ET_CONVENTIONAL');
  const sortedCandles = [...(params.candles || [])]
    .filter((c) => Number.isFinite(c.time) && Number.isFinite(c.high) && Number.isFinite(c.low) && Number.isFinite(c.close))
    .sort((a, b) => a.time - b.time);

  const nowUnixSec = params.nowUnixSec ?? Math.floor(Date.now() / 1000);
  const latestCandle = sortedCandles.length > 0 ? sortedCandles[sortedCandles.length - 1] : null;
  const referenceUnixSec = latestCandle ? latestCandle.time : nowUnixSec;

  // Determine active trading date in session timezone (current day / latest session day)
  let year: number;
  let month: number;
  let day: number;
  if (params.selectedDateIso && /^\d{4}-\d{2}-\d{2}$/.test(params.selectedDateIso)) {
    const [y, m, d] = params.selectedDateIso.split('-').map(Number);
    year = y;
    month = m;
    day = d;
  } else {
    const refParts = getZonedParts(referenceUnixSec, cfg.sessionTimezone);
    year = refParts.year;
    month = refParts.month;
    day = refParts.day;
  }

  let tradingDateIso = `${year}-${pad2(month)}-${pad2(day)}`;
  let windowStartUnixSec = zonedWallClockToUnixSec(
    year,
    month,
    day,
    cfg.anchorHour,
    cfg.anchorMinute,
    cfg.sessionTimezone,
  );
  let windowEndUnixSec = windowStartUnixSec + windowMinutes * 60;

  // If the current bar is BEFORE today's opening anchor, keep today's PRE_OPEN schedule
  // unless candles exist strictly for today's opening window.
  const barStep = Math.max(60, params.intervalStepSeconds || 900);

  // Higher timeframes (> 30m, e.g., 1h / 4h / 1d / 1w) cannot resolve a 15m/30m opening range accurately
  // unless caller passes intraday candles. We still check if bars intersect the opening window cleanly.
  const canResolveIntradayWindow = barStep <= windowMinutes * 60;

  let openingBars: Candle[] = [];
  let postOpenBars: Candle[] = [];

  if (canResolveIntradayWindow && sortedCandles.length > 0) {
    // Select bars belonging to the exact opening range window: [windowStart, windowEnd)
    openingBars = sortedCandles.filter((c) => {
      const barStart = c.time;
      const barEnd = c.time + barStep;
      return barStart >= windowStartUnixSec && barStart < windowEndUnixSec && barEnd <= windowEndUnixSec + barStep;
    });
    // Strict current-day session boundary: post-open bars on the SAME trading day only (up to +18h from open)
    const sessionDayEndSec = windowStartUnixSec + 18 * 3600;
    postOpenBars = sortedCandles.filter(
      (c) => c.time >= windowEndUnixSec && c.time <= sessionDayEndSec,
    );
  }

  let status: OrbLifecycleStatus;
  if (!canResolveIntradayWindow || sortedCandles.length === 0) {
    status = 'INSUFFICIENT_INTRADAY_DATA';
  } else if (referenceUnixSec < windowStartUnixSec && openingBars.length === 0) {
    status = 'PRE_OPEN';
  } else if (openingBars.length === 0) {
    status = 'INSUFFICIENT_INTRADAY_DATA';
  } else if (Math.max(referenceUnixSec + barStep, nowUnixSec) < windowEndUnixSec) {
    status = 'FORMING';
  } else {
    status = 'FIXED';
  }

  let orbHigh: number | null = null;
  let orbLow: number | null = null;
  let orbMidpoint: number | null = null;
  let orbWidth: number | null = null;

  if (openingBars.length > 0 && (status === 'FORMING' || status === 'FIXED')) {
    orbHigh = Number(Math.max(...openingBars.map((b) => b.high)).toFixed(2));
    orbLow = Number(Math.min(...openingBars.map((b) => b.low)).toFixed(2));
    orbMidpoint = Number(((orbHigh + orbLow) * 0.5).toFixed(2));
    orbWidth = Number(Math.max(0, orbHigh - orbLow).toFixed(2));
  }

  const atr =
    typeof params.atr === 'number' && Number.isFinite(params.atr) && params.atr > 0
      ? params.atr
      : orbWidth && orbWidth > 0
        ? orbWidth
        : latestCandle
          ? Math.max(0.01, (latestCandle.high - latestCandle.low) || latestCandle.close * 0.002)
          : 1;

  // Mathematical Microstructure Features
  let priceRelativeToOrb: AssetOpeningRangeBreakoutSnapshot['mathFeatures']['priceRelativeToOrb'] = 'UNAVAILABLE';
  let breakoutState: OrbBreakoutState = 'NONE';
  let distanceFromMidpointPrice: number | null = null;
  let distanceFromMidpointAtr: number | null = null;
  let orbWidthAtr: number | null = null;
  let breakoutConfirmationScore = 0;
  let orbMicroDriftBias = 0;
  let orbLiquidityInteractionNote =
    status === 'PRE_OPEN'
      ? `Pre-open before ${cfg.anchorTimeDisplay} (${tradingDateIso}). Awaiting opening range formation.`
      : status === 'INSUFFICIENT_INTRADAY_DATA'
        ? `Intraday candles (<= ${windowMinutes}m) required to compute ${cfg.anchorTimeDisplay} ${windowMinutes}m ORB for ${tradingDateIso}.`
        : 'ORB levels active.';

  if (orbHigh !== null && orbLow !== null && orbMidpoint !== null && latestCandle) {
    const px = latestCandle.close;
    distanceFromMidpointPrice = Number((px - orbMidpoint).toFixed(2));
    distanceFromMidpointAtr = Number((distanceFromMidpointPrice / Math.max(1e-6, atr)).toFixed(3));
    orbWidthAtr = Number(((orbWidth ?? 0) / Math.max(1e-6, atr)).toFixed(3));

    if (px > orbHigh) {
      priceRelativeToOrb = 'ABOVE_ORB_HIGH';
    } else if (px < orbLow) {
      priceRelativeToOrb = 'BELOW_ORB_LOW';
    } else {
      priceRelativeToOrb = 'INSIDE_ORB';
    }

    if (status === 'FIXED') {
      const everBrokeAbove = postOpenBars.some((b) => b.high > orbHigh!);
      const everBrokeBelow = postOpenBars.some((b) => b.low < orbLow!);
      const consecutiveClosesAbove = postOpenBars.slice(-3).filter((b) => b.close > orbHigh!).length;
      const consecutiveClosesBelow = postOpenBars.slice(-3).filter((b) => b.close < orbLow!).length;

      if (px > orbHigh) {
        breakoutState = 'BULLISH_BREAKOUT';
        const excursionAtr = (px - orbHigh) / Math.max(1e-6, atr);
        breakoutConfirmationScore = Number(
          clamp(0.45 + 0.15 * consecutiveClosesAbove + 0.25 * Math.min(1, excursionAtr), 0, 1).toFixed(3),
        );
        orbMicroDriftBias = Number(clamp(0.35 + 0.55 * breakoutConfirmationScore, -1, 1).toFixed(4));
        orbLiquidityInteractionNote = `Bullish breakout above fixed ${cfg.anchorTimeDisplay} ORB High ($${orbHigh.toFixed(2)}); ${consecutiveClosesAbove}/3 recent closes holding above upper boundary.`;
      } else if (px < orbLow) {
        breakoutState = 'BEARISH_BREAKOUT';
        const excursionAtr = (orbLow - px) / Math.max(1e-6, atr);
        breakoutConfirmationScore = Number(
          clamp(0.45 + 0.15 * consecutiveClosesBelow + 0.25 * Math.min(1, excursionAtr), 0, 1).toFixed(3),
        );
        orbMicroDriftBias = Number(clamp(-(0.35 + 0.55 * breakoutConfirmationScore), -1, 1).toFixed(4));
        orbLiquidityInteractionNote = `Bearish breakdown below fixed ${cfg.anchorTimeDisplay} ORB Low ($${orbLow.toFixed(2)}); ${consecutiveClosesBelow}/3 recent closes holding below lower boundary.`;
      } else if (everBrokeAbove && px <= orbHigh) {
        breakoutState = 'FAILED_BULLISH_BREAKOUT';
        breakoutConfirmationScore = 0.55;
        orbMicroDriftBias = Number(clamp(-0.35 * (1 - Math.abs(px - orbMidpoint) / Math.max(1e-6, orbWidth || 1)), -0.6, 0).toFixed(4));
        orbLiquidityInteractionNote = `Failed bullish breakout: price probed above ORB High ($${orbHigh.toFixed(2)}) then re-entered range (mean-reversion / upper-liquidity absorption signature).`;
      } else if (everBrokeBelow && px >= orbLow) {
        breakoutState = 'FAILED_BEARISH_BREAKOUT';
        breakoutConfirmationScore = 0.55;
        orbMicroDriftBias = Number(clamp(0.35 * (1 - Math.abs(px - orbMidpoint) / Math.max(1e-6, orbWidth || 1)), 0, 0.6).toFixed(4));
        orbLiquidityInteractionNote = `Failed bearish breakdown: price probed below ORB Low ($${orbLow.toFixed(2)}) then reclaimed range (lower-liquidity absorption signature).`;
      } else {
        breakoutState = 'NONE';
        breakoutConfirmationScore = 0.2;
        orbMicroDriftBias = Number(clamp((px - orbMidpoint) / Math.max(1e-6, (orbWidth || atr) * 1.5), -0.35, 0.35).toFixed(4));
        orbLiquidityInteractionNote = `Price rotating inside fixed ${windowMinutes}m ORB [$${orbLow.toFixed(2)} – $${orbHigh.toFixed(2)}] around midpoint $${orbMidpoint.toFixed(2)}.`;
      }
    } else if (status === 'FORMING') {
      orbMicroDriftBias = Number(clamp((px - orbMidpoint) / Math.max(1e-6, (orbWidth || atr) * 2), -0.25, 0.25).toFixed(4));
      orbLiquidityInteractionNote = `Opening Range actively FORMING (${cfg.anchorTimeDisplay}, ${windowMinutes}m window); levels live-updating until close.`;
    }
  }

  const lineEndUnixSec = latestCandle ? latestCandle.time : null;
  const visualLines: AssetOpeningRangeBreakoutSnapshot['visualLines'] =
    orbHigh !== null && orbLow !== null && orbMidpoint !== null
      ? {
          upper: {
            role: 'ORB_UPPER',
            label: `ORB HIGH (${cfg.anchorTimeDisplay} ${windowMinutes}m${status === 'FORMING' ? ' · LIVE' : ''})`,
            price: orbHigh,
            color: '#10b981',
            lineStyle: 'SOLID',
            startUnixSec: windowStartUnixSec,
            endUnixSec: lineEndUnixSec,
          },
          lower: {
            role: 'ORB_LOWER',
            label: `ORB LOW (${cfg.anchorTimeDisplay} ${windowMinutes}m${status === 'FORMING' ? ' · LIVE' : ''})`,
            price: orbLow,
            color: '#ef4444',
            lineStyle: 'SOLID',
            startUnixSec: windowStartUnixSec,
            endUnixSec: lineEndUnixSec,
          },
          midpoint: {
            role: 'ORB_MIDPOINT',
            label: `ORB MID (${cfg.anchorTimeDisplay})`,
            price: orbMidpoint,
            color: '#f5d76e',
            lineStyle: 'DOTTED',
            startUnixSec: windowStartUnixSec,
            endUnixSec: lineEndUnixSec,
          },
        }
      : { upper: null, lower: null, midpoint: null };

  return {
    layer: 6,
    layerName: 'ASSET_SPECIFIC_OPENING_RANGE_BREAKOUT',
    asset: params.asset,
    currentDayOnly: true,
    tradingDateIso,
    sessionTimezone: cfg.sessionTimezone,
    anchorMode: cfg.anchorMode,
    anchorLabel: cfg.anchorLabel,
    anchorTimeDisplay: cfg.anchorTimeDisplay,
    isConventionalSession: cfg.isConventionalSession,
    conventionalDisclosure: cfg.conventionalDisclosure,
    windowMinutes,
    status,
    windowStartUnixSec,
    windowEndUnixSec,
    barsInOpeningRange: openingBars.length,
    orbHigh,
    orbLow,
    orbMidpoint,
    orbWidth,
    visualLines,
    mathFeatures: {
      priceRelativeToOrb,
      breakoutState,
      distanceFromMidpointPrice,
      distanceFromMidpointAtr,
      orbWidthAtr,
      breakoutConfirmationScore,
      orbMicroDriftBias,
      orbLiquidityInteractionNote,
    },
    provenanceClassification: 'DETERMINISTIC_INTRADAY_SESSION_CALCULATION',
  };
}
