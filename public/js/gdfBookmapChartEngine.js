/**
 * @file public/js/gdfBookmapChartEngine.js
 * @description Redesigned Bookmap / DeepCharts Layered Canvas Renderer + Unified Two-Regime Executive Cockpit.
 *
 * STRICT ARCHITECTURAL INVARIANTS:
 * - Zero frontend financial recalculations: exclusively renders typed backend contracts from /api/chart/bookmap-feed.
 * - Strict Back-to-Front Visual Hierarchy:
 *     1. Background (low opacity, calm): Gamma profile histogram, Zero Gamma, Call Wall, Put Wall, Max Pain, multi-DTE levels.
 *     2. Middle (core visual): Bookmap-style time x price L2 Liquidity Heatmap (PAXG spot-converted for Gold, native BTC L2, honest US100 OHLCV shelves) + live DOM wall bars.
 *     3. Foreground (dominant & clear): Spot-referenced price (rendered by host canvas), visually dominant aggressive trade bubbles, live Order-Flow Imbalance (OFI) gauge, supporting current-day ORB lines.
 * - Transparent PAXG -> XAU/USD spot basis inspection without silently mixing futures, spot, and token prices.
 */
(function initGdfBookmapChartEngine() {
  'use strict';

  function escHtml(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtPrice(v, digits = 2) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    return Number(v).toLocaleString('en-US', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  }

  function fmtCompactUsd(v) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '$0';
    const abs = Math.abs(Number(v));
    if (abs >= 1e6) return `$${(abs / 1e6).toFixed(1)}M`;
    if (abs >= 1e3) return `$${Math.round(abs / 1e3)}K`;
    return `$${Math.round(abs)}`;
  }

  function buildApiUrl(path) {
    if (typeof window.buildApiUrl === 'function') return window.buildApiUrl(path);
    return path;
  }

  function normalizeAsset(raw) {
    const s = String(raw || 'XAUUSD').toUpperCase();
    if (s === 'BTC') return 'BTC';
    if (s === 'US100' || s === 'NASDAQ' || s === 'NDX') return 'US100';
    return 'XAUUSD';
  }

  function getActiveAsset() {
    if (typeof window.currentAsset === 'string') return normalizeAsset(window.currentAsset);
    const q = new URLSearchParams(window.location.search).get('asset');
    return normalizeAsset(q || 'XAUUSD');
  }

  function getActiveTimeframe() {
    if (typeof window.currentTimeframe === 'string' && window.currentTimeframe) return window.currentTimeframe;
    return '15m';
  }

  // Bookmap classic thermal liquidity color ramp (deep indigo -> royal blue -> cyan -> amber -> bright gold)
  function bookmapHeatColor(intensity, alphaScale = 1.0) {
    const t = Math.max(0, Math.min(1, Number(intensity) || 0));
    let r, g, b, a;
    if (t < 0.25) {
      const u = t / 0.25;
      r = Math.round(12 + u * 16);
      g = Math.round(24 + u * 44);
      b = Math.round(68 + u * 96);
      a = (0.14 + u * 0.14) * alphaScale;
    } else if (t < 0.55) {
      const u = (t - 0.25) / 0.30;
      r = Math.round(28 - u * 16);
      g = Math.round(68 + u * 116);
      b = Math.round(164 + u * 52);
      a = (0.28 + u * 0.18) * alphaScale;
    } else if (t < 0.80) {
      const u = (t - 0.55) / 0.25;
      r = Math.round(12 + u * 233);
      g = Math.round(184 - u * 26);
      b = Math.round(216 - u * 200);
      a = (0.46 + u * 0.22) * alphaScale;
    } else {
      const u = (t - 0.80) / 0.20;
      r = Math.round(245 + u * 10);
      g = Math.round(158 + u * 84);
      b = Math.round(16 + u * 130);
      a = (0.68 + u * 0.22) * alphaScale;
    }
    return `rgba(${r}, ${g}, ${b}, ${Math.min(0.92, a).toFixed(3)})`;
  }

  const state = {
    feed: null,
    asset: null,
    timeframe: null,
    loading: false,
    error: null,
    basisInspectorOpen: false,
    detectorsExpanded: false,
    pollTimer: null,
    inFlightKey: null,
  };

  function requestHostRedraw() {
    if (typeof window.markStaticChartDirty === 'function') {
      try {
        window.markStaticChartDirty();
      } catch (_) {}
    } else if (typeof window.drawChart === 'function') {
      try {
        window.drawChart(true);
      } catch (_) {}
    }
  }

  async function refreshBookmapFeed(force = false) {
    const asset = getActiveAsset();
    const tf = getActiveTimeframe();
    const key = `${asset}:${tf}`;
    if (state.inFlightKey === key && !force) return;
    state.inFlightKey = key;
    state.loading = !state.feed || state.asset !== asset;
    if (state.loading) renderExecutiveCockpit();

    try {
      const url = buildApiUrl(
        `/api/chart/bookmap-feed?asset=${encodeURIComponent(asset)}&timeframe=${encodeURIComponent(tf)}${force ? '&forceRefresh=1' : ''}`,
      );
      const res = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' });
      const data = await res.json();
      if (!res.ok || data.status !== 'SUCCESS') {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      // Guard against stale async responses after an asset switch
      if (getActiveAsset() !== asset) return;

      state.feed = data;
      state.asset = asset;
      state.timeframe = tf;
      state.error = null;
      window.__gdfBookmapFeed = data;
      if (data.orbSnapshot) {
        window.__gdfActiveOrbSnapshot = data.orbSnapshot;
      }
      renderExecutiveCockpit();
      requestHostRedraw();
    } catch (err) {
      state.error = err?.message || String(err);
      renderExecutiveCockpit();
    } finally {
      state.loading = false;
      state.inFlightKey = null;
    }
  }

  // ============================================================================
  // LAYER 1 (BACKGROUND — LOW OPACITY, CALM): GAMMA STRUCTURE OVERLAY
  // ============================================================================
  function renderGammaBackgroundLayer(ctx, geom) {
    const feed = state.feed;
    if (!feed || !feed.gammaChartOverlay || !feed.gammaChartOverlay.available) return;
    const gamma = feed.gammaChartOverlay;
    const { minP, maxP, mainWidth, mainHeight, priceToY } = geom;

    ctx.save();

    // 1A. Subtle Strike Gamma Exposure Histogram anchored cleanly to the left margin (max 11% chart width)
    const maxBarW = Math.min(84, mainWidth * 0.11);
    const strikes = Array.isArray(gamma.strikeProfile) ? gamma.strikeProfile : [];
    if (strikes.length > 0) {
      const barH = Math.max(3, Math.min(10, Math.round((mainHeight / Math.max(12, strikes.length)) * 0.62)));
      for (const s of strikes) {
        if (s.price < minP || s.price > maxP) continue;
        const y = priceToY(s.price, minP, maxP, mainHeight);
        if (y < 6 || y > mainHeight - 6) continue;
        const bw = Math.max(4, s.normalizedStrength * maxBarW);
        ctx.fillStyle =
          s.polarity === 'POSITIVE'
            ? 'rgba(45, 212, 191, 0.16)'
            : 'rgba(244, 63, 94, 0.15)';
        ctx.fillRect(0, y - barH * 0.5, bw, barH);
      }
    }

    // Helper for calm horizontal gamma reference bands/lines
    const drawStructuralLevel = (price, label, strokeStyle, bandFill, dash, textColor) => {
      if (price === null || price === undefined || !Number.isFinite(price)) return;
      if (price < minP || price > maxP) return;
      const y = priceToY(price, minP, maxP, mainHeight);
      if (y < 8 || y > mainHeight - 8) return;

      if (bandFill) {
        ctx.fillStyle = bandFill;
        ctx.fillRect(0, y - 5, mainWidth, 10);
      }
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = 1.1;
      ctx.setLineDash(dash || []);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(mainWidth, y);
      ctx.stroke();
      ctx.setLineDash([]);

      // Quiet left-aligned label so it stays clear of right-side DOM/ORB/price tags
      ctx.font = '600 9px "JetBrains Mono", monospace';
      const txt = `${label} ${fmtPrice(price, price >= 1000 ? 1 : 2)}`;
      const tw = ctx.measureText(txt).width + 10;
      const lx = 6;
      const ly = Math.max(12, y - 4);
      ctx.fillStyle = 'rgba(10, 15, 26, 0.72)';
      ctx.fillRect(lx, ly - 9, tw, 12);
      ctx.fillStyle = textColor;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(txt, lx + 5, ly - 3);
    };

    // Key multi-DTE subtle reference ticks (ultra-calm background)
    if (Array.isArray(gamma.keyMultiDteLevels)) {
      for (const b of gamma.keyMultiDteLevels) {
        if (b.bucketKey !== '8_45_DTE' && b.bucketKey !== '46_120_DTE') continue;
        if (b.zeroGammaFlip && b.zeroGammaFlip >= minP && b.zeroGammaFlip <= maxP) {
          const y = priceToY(b.zeroGammaFlip, minP, maxP, mainHeight);
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.16)';
          ctx.lineWidth = 0.8;
          ctx.setLineDash([2, 6]);
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(mainWidth * 0.6, y);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }
    }

    // Call Wall, Put Wall, Zero Gamma, Max Pain — calm structural anchors
    drawStructuralLevel(
      gamma.callWall,
      'CALL WALL',
      'rgba(45, 212, 191, 0.42)',
      'rgba(45, 212, 191, 0.055)',
      [6, 4],
      'rgba(94, 234, 212, 0.85)',
    );
    drawStructuralLevel(
      gamma.putWall,
      'PUT WALL',
      'rgba(244, 63, 94, 0.42)',
      'rgba(244, 63, 94, 0.055)',
      [6, 4],
      'rgba(253, 164, 175, 0.85)',
    );
    drawStructuralLevel(
      gamma.zeroGammaFlip,
      'ZERO GAMMA',
      'rgba(167, 139, 250, 0.50)',
      null,
      [4, 4],
      'rgba(196, 181, 253, 0.88)',
    );
    drawStructuralLevel(
      gamma.maxPain,
      'MAX PAIN',
      'rgba(234, 179, 8, 0.34)',
      null,
      [2, 5],
      'rgba(253, 224, 71, 0.78)',
    );

    // Quiet bottom-left background caption: explicit modeled label + live data age/delay
    if (mainWidth >= 320 && mainHeight >= 160) {
      const ageSec = Number.isFinite(gamma.dataAgeSec) ? Math.max(0, Math.round(gamma.dataAgeSec)) : null;
      const ageLabel =
        ageSec === null
          ? ''
          : ageSec < 60
            ? `${ageSec}s ago`
            : `${Math.round(ageSec / 60)}m ago`;
      const staleTag = gamma.isStaleFallback ? ' · STALE CACHE' : '';
      const srcTag = gamma.sourceIdentity ? gamma.sourceIdentity.replace(/_/g, ' ') : 'PUBLIC OPTIONS';
      const caption = `GAMMA (${srcTag}${ageLabel ? ` · ${ageLabel}` : ''}${staleTag}) · ${gamma.modeledLabel || 'Modeled from public OI + IV (dealer-sign convention)'}`;
      ctx.font = '500 8.5px "JetBrains Mono", monospace';
      const cw = Math.min(mainWidth - 16, ctx.measureText(caption).width + 12);
      const cx = 6;
      const cy = mainHeight - 16;
      ctx.fillStyle = 'rgba(10, 15, 26, 0.68)';
      ctx.fillRect(cx, cy - 1, cw, 13);
      ctx.fillStyle = gamma.isStaleFallback ? 'rgba(251, 191, 36, 0.85)' : 'rgba(148, 163, 184, 0.78)';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(caption, cx + 6, cy + 5.5, mainWidth - 26);
    }

    ctx.restore();
  }

  // ============================================================================
  // LAYER 2 (MIDDLE — CORE VISUAL): BOOKMAP L2 LIQUIDITY HEATMAP + LIVE DOM BARS
  // ============================================================================
  function renderBookmapHeatmapLayer(ctx, geom) {
    const feed = state.feed;
    const micro = feed && feed.bookmapMicrostructure;
    if (!micro) return;
    const { minP, maxP, candleAreaWidth, mainWidth, mainHeight, priceToY } = geom;

    const slices = Array.isArray(micro.heatmapSlices) ? micro.heatmapSlices : [];
    const liveDom = Array.isArray(micro.liveDomLevels) ? micro.liveDomLevels : [];
    if (slices.length === 0 && liveDom.length === 0) return;

    ctx.save();
    const isProxyOhlcv = !micro.hasRealL2Book;
    const bandHalfH = Math.max(3, Math.min(9, Math.round(mainHeight / 78)));

    // 2A. Horizontal Time x Price Bookmap Liquidity Heatmap across candle zone
    if (slices.length >= 2) {
      // Spread accumulated slices cleanly across the recent 70% of the candle area
      const heatStartX = Math.max(0, candleAreaWidth * 0.12);
      const heatSpanW = Math.max(30, candleAreaWidth - heatStartX);
      const colW = Math.max(4, heatSpanW / slices.length);

      for (let i = 0; i < slices.length; i++) {
        const sl = slices[i];
        const x = heatStartX + i * colW;
        const ageFactor = 0.52 + 0.48 * ((i + 1) / slices.length);
        for (const lv of sl.levels) {
          if (lv.price < minP || lv.price > maxP) continue;
          const y = priceToY(lv.price, minP, maxP, mainHeight);
          if (y < 4 || y > mainHeight - 4) continue;
          const h = Math.max(3, bandHalfH * (0.8 + lv.intensity * 0.75));
          ctx.fillStyle = bookmapHeatColor(lv.intensity, (isProxyOhlcv ? 0.42 : 0.78) * ageFactor);
          ctx.fillRect(x, y - h * 0.5, colW + 0.8, h);

          // Highlight liquidity appearance / additions vs pulls on strong walls
          if (lv.intensity >= 0.62 && lv.deltaStatus === 'ADDED') {
            ctx.fillStyle = 'rgba(254, 240, 138, 0.55)';
            ctx.fillRect(x, y - h * 0.5, colW, 1.3);
          } else if (lv.intensity >= 0.55 && lv.deltaStatus === 'PULLED') {
            ctx.fillStyle = 'rgba(148, 163, 184, 0.25)';
            ctx.fillRect(x, y - 0.5, colW, 1);
          }
        }
      }
    } else if (liveDom.length > 0) {
      // Single initial snapshot or US100 OHLCV shelves: draw clean horizontal fading liquidity bands
      const x0 = Math.max(0, candleAreaWidth * 0.16);
      const x1 = candleAreaWidth;
      for (const lv of liveDom) {
        if (lv.price < minP || lv.price > maxP) continue;
        const y = priceToY(lv.price, minP, maxP, mainHeight);
        if (y < 4 || y > mainHeight - 4) continue;
        const h = Math.max(3, bandHalfH * (0.85 + lv.intensity * 0.7));
        const grad = ctx.createLinearGradient(x0, y, x1, y);
        grad.addColorStop(0, bookmapHeatColor(lv.intensity, isProxyOhlcv ? 0.12 : 0.24));
        grad.addColorStop(1, bookmapHeatColor(lv.intensity, isProxyOhlcv ? 0.38 : 0.78));
        ctx.fillStyle = grad;
        ctx.fillRect(x0, y - h * 0.5, x1 - x0, h);
      }
    }

    // 2B. Live Right-Side Resting DOM Profile Bars anchored immediately at candleAreaWidth ("NOW" line)
    if (liveDom.length > 0) {
      const domMaxW = Math.min(68, Math.max(28, (mainWidth - candleAreaWidth) * 0.26));
      for (const lv of liveDom) {
        if (lv.price < minP || lv.price > maxP) continue;
        const y = priceToY(lv.price, minP, maxP, mainHeight);
        if (y < 4 || y > mainHeight - 4) continue;
        const bw = Math.max(3, lv.intensity * domMaxW);
        const bh = Math.max(2.5, Math.min(6.5, bandHalfH * 0.72));
        ctx.fillStyle =
          lv.side === 'BID'
            ? `rgba(34, 211, 238, ${(0.22 + lv.intensity * 0.52).toFixed(2)})`
            : `rgba(251, 146, 60, ${(0.22 + lv.intensity * 0.52).toFixed(2)})`;
        ctx.fillRect(candleAreaWidth + 2, y - bh * 0.5, bw, bh);

        // Label top resting walls directly next to their DOM bar
        if (lv.intensity >= 0.74 && !isProxyOhlcv) {
          ctx.font = '600 8.5px "JetBrains Mono", monospace';
          ctx.fillStyle = lv.side === 'BID' ? 'rgba(165, 243, 252, 0.92)' : 'rgba(254, 215, 170, 0.92)';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(fmtCompactUsd(lv.notionalUsd), candleAreaWidth + bw + 5, y);
        }
      }
    }

    // Honest corner source disclosure caption (subtle unboxed typography)
    ctx.font = '600 9px "JetBrains Mono", monospace';
    ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const caption =
      micro.provenance === 'REAL_CRYPTO_L2_PAXG_PROXY_SPOT_CONVERTED'
        ? `HEATMAP: PAXG L2 PROXY -> XAU/USD SPOT (${slices.length} slices · basis ${micro.basisConversion.basisUsd >= 0 ? '+' : ''}$${micro.basisConversion.basisUsd.toFixed(2)})`
        : micro.provenance === 'REAL_CRYPTO_L2_NATIVE'
          ? `HEATMAP: BTC/USDT NATIVE L2 (${slices.length} slices)`
          : 'SHELVES: US100 DELAYED OHLCV PROXY (NO FREE CME L2)';
    ctx.fillText(caption, 8, 8);

    ctx.restore();
  }

  // ============================================================================
  // LAYER 3 (FOREGROUND — VISUALLY DOMINANT): AGGRESSIVE TRADE BUBBLES + LIVE OFI GAUGE
  // ============================================================================
  function renderForegroundTradeBubblesAndOfi(ctx, geom) {
    const feed = state.feed;
    const micro = feed && feed.bookmapMicrostructure;
    if (!micro) return;
    const {
      minP,
      maxP,
      candleAreaWidth,
      mainWidth,
      mainHeight,
      candles,
      candleStep,
      priceToY,
      showTradeBubbles,
    } = geom;

    ctx.save();

    // 3A. Visually Dominant Aggressive Trade Bubbles (size = volume, color = buy/sell aggression)
    const bubbles = Array.isArray(micro.tradeBubbles) ? micro.tradeBubbles : [];
    if (showTradeBubbles !== false && bubbles.length > 0 && candles.length > 0) {
      const firstCandleTime = candles[0].time;
      const lastCandleTime = candles[candles.length - 1].time;
      const stepSec = Math.max(60, (lastCandleTime - firstCandleTime) / Math.max(1, candles.length - 1));
      const bubbleSpanStartX = Math.max(candleAreaWidth * 0.55, candleAreaWidth - candleStep * 14);
      const bubbleSpanW = Math.max(24, candleAreaWidth - bubbleSpanStartX - 4);
      const minT = bubbles[0].timeSec;
      const maxT = Math.max(minT + 1, bubbles[bubbles.length - 1].timeSec);

      // Draw regular bubbles first, then large dominant bubbles on top so big trades dominate!
      const ordered = [
        ...bubbles.filter((b) => !b.isLargeDominant),
        ...bubbles.filter((b) => b.isLargeDominant),
      ];

      for (const b of ordered) {
        if (b.spotPrice < minP || b.spotPrice > maxP) continue;
        const y = priceToY(b.spotPrice, minP, maxP, mainHeight);
        if (y < 10 || y > mainHeight - 10) continue;

        // Place by real candle timestamp if within candle window; otherwise spread cleanly across live tape zone
        let x;
        if (b.timeSec >= firstCandleTime && b.timeSec <= lastCandleTime + stepSec) {
          const frac = (b.timeSec - firstCandleTime) / Math.max(1, lastCandleTime - firstCandleTime + stepSec);
          x = Math.min(candleAreaWidth - 4, Math.max(8, frac * candleAreaWidth));
        } else {
          const tFrac = (b.timeSec - minT) / Math.max(1, maxT - minT);
          x = bubbleSpanStartX + tFrac * bubbleSpanW;
        }

        const radius = b.isLargeDominant
          ? Math.max(7.5, Math.min(19, 6 + Math.sqrt(Math.max(1, b.relativeSizeRatio)) * 3.8))
          : Math.max(3.2, Math.min(6.5, 2.8 + Math.sqrt(Math.max(0.5, b.relativeSizeRatio)) * 1.4));

        const isBuy = b.side === 'BUY';
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fillStyle = isBuy
          ? b.isLargeDominant
            ? 'rgba(16, 185, 129, 0.56)'
            : 'rgba(16, 185, 129, 0.34)'
          : b.isLargeDominant
            ? 'rgba(239, 68, 68, 0.56)'
            : 'rgba(239, 68, 68, 0.34)';
        ctx.fill();

        ctx.lineWidth = b.isLargeDominant ? 1.8 : 0.9;
        ctx.strokeStyle = isBuy
          ? b.isLargeDominant
            ? '#6ee7b7'
            : 'rgba(52, 211, 153, 0.72)'
          : b.isLargeDominant
            ? '#fca5a5'
            : 'rgba(248, 113, 113, 0.72)';
        ctx.stroke();

        // Compact notional text inside dominant large bubbles
        if (b.isLargeDominant && radius >= 10) {
          ctx.font = '700 8px "JetBrains Mono", monospace';
          ctx.fillStyle = '#f8fafc';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(fmtCompactUsd(b.notionalUsd), x, y);
        }
      }
    }

    // 3B. Live Order-Flow Imbalance (OFI) Indicator (clean compact gauge top-right inside chart)
    const ofi = micro.orderFlowImbalance;
    if (ofi && mainWidth >= 340) {
      const boxW = mainWidth < 540 ? 132 : 164;
      const boxH = 44;
      const bx = mainWidth - boxW - 10;
      const by = 8;

      ctx.fillStyle = 'rgba(11, 17, 29, 0.86)';
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
      ctx.lineWidth = 1;
      ctx.fillRect(bx, by, boxW, boxH);
      ctx.strokeRect(bx, by, boxW, boxH);

      const score = Math.max(-1, Math.min(1, Number(ofi.ofiScore) || 0));
      const isPos = score >= 0;
      const ofiColor =
        score >= 0.12 ? '#34d399' : score <= -0.12 ? '#f87171' : '#cbd5e1';

      ctx.font = '600 8.5px "JetBrains Mono", monospace';
      ctx.fillStyle = 'rgba(148, 163, 184, 0.9)';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText('ORDER FLOW (OFI)', bx + 8, by + 6);

      ctx.textAlign = 'right';
      ctx.fillStyle = ofiColor;
      ctx.font = '700 9.5px "JetBrains Mono", monospace';
      ctx.fillText(`${score >= 0 ? '+' : ''}${(score * 100).toFixed(0)}%`, bx + boxW - 8, by + 5);

      // Horizontal centered balance bar
      const barX = bx + 8;
      const barY = by + 21;
      const barW = boxW - 16;
      const barH = 6;
      const midX = barX + barW * 0.5;
      ctx.fillStyle = 'rgba(30, 41, 59, 0.9)';
      ctx.fillRect(barX, barY, barW, barH);

      const fillW = Math.abs(score) * (barW * 0.5);
      ctx.fillStyle = ofiColor;
      if (isPos) ctx.fillRect(midX, barY, fillW, barH);
      else ctx.fillRect(midX - fillW, barY, fillW, barH);

      // Center zero tick
      ctx.fillStyle = 'rgba(226, 232, 240, 0.6)';
      ctx.fillRect(midX - 0.5, barY - 1, 1, barH + 2);

      // Sub-caption: big prints or proxy label
      ctx.font = '500 8px "JetBrains Mono", monospace';
      ctx.fillStyle = 'rgba(148, 163, 184, 0.82)';
      ctx.textAlign = 'left';
      const subText = micro.hasRealTradeTape
        ? `BIG PRINTS: ${ofi.largeBuyCount}B / ${ofi.largeSellCount}S`
        : 'OHLCV PROXY (NO FREE L2)';
      ctx.fillText(subText, bx + 8, by + 31);
    }

    ctx.restore();
  }

  // ============================================================================
  // UNIFIED TWO-REGIME EXECUTIVE COCKPIT (5 PRIORITY OUTPUTS, ZERO CLUTTER)
  // ============================================================================
  function renderExecutiveCockpit() {
    const host = document.getElementById('gdfUnifiedExecutiveCockpit');
    if (!host) return;

    if (state.loading && !state.feed) {
      host.innerHTML = `
        <div class="gdf-exec-shell">
          <div class="gdf-exec-loading">Synchronizing Macro Regime, L2 Liquidity Heatmap &amp; Spot Conversion…</div>
        </div>`;
      return;
    }

    const syn = state.feed?.unifiedSynthesis;
    const micro = state.feed?.bookmapMicrostructure;
    const gamma = state.feed?.gammaChartOverlay;
    const basis = state.feed?.basisConversion || micro?.basisConversion;

    if (!syn) {
      host.innerHTML = `
        <div class="gdf-exec-shell">
          <div class="gdf-exec-loading">
            ${state.error ? `Feed temporarily unavailable: ${escHtml(state.error)}` : 'Awaiting live two-regime synthesis…'}
            <button type="button" class="gdf-exec-btn" id="gdfExecRetryBtn">Refresh</button>
          </div>
        </div>`;
      const btn = document.getElementById('gdfExecRetryBtn');
      if (btn) btn.addEventListener('click', () => refreshBookmapFeed(true));
      return;
    }

    const integ = syn.integrationRule;
    const confColor =
      integ.status === 'ALIGNED_HIGH_CONVICTION'
        ? '#10b981'
        : integ.status === 'CONFLICT_REDUCED_CONFIDENCE'
          ? '#ef4444'
          : '#f59e0b';
    const statusText =
      integ.status === 'ALIGNED_HIGH_CONVICTION'
        ? 'Aligned · High Conviction'
        : integ.status === 'CONFLICT_REDUCED_CONFIDENCE'
          ? 'Macro–Micro Conflict · Reduced Confidence'
          : integ.status === 'MACRO_UNAVAILABLE'
            ? 'Macro Unavailable · Confidence Capped'
            : 'Mixed · Moderate Caution';

    const macroColor =
      syn.macroRegime.biasLabel === 'BULLISH_TAILWIND'
        ? '#34d399'
        : syn.macroRegime.biasLabel === 'BEARISH_HEADWIND'
          ? '#f87171'
          : '#cbd5e1';

    const microColor =
      syn.microRegime.ofiScore >= 0.12
        ? '#34d399'
        : syn.microRegime.ofiScore <= -0.12
          ? '#f87171'
          : '#cbd5e1';

    const pr = syn.projectionRange;
    const digits = (syn.spotReferencePrice || 0) >= 1000 ? 1 : 2;
    const coreRangeStr =
      pr.coreLow !== null && pr.coreHigh !== null
        ? `$${fmtPrice(pr.coreLow, digits)} – $${fmtPrice(pr.coreHigh, digits)}`
        : '—';
    const outerRangeStr =
      pr.outerLow !== null && pr.outerHigh !== null
        ? `$${fmtPrice(pr.outerLow, digits)} – $${fmtPrice(pr.outerHigh, digits)}`
        : '—';

    const gammaAgeSec =
      gamma && Number.isFinite(gamma.dataAgeSec)
        ? Math.max(0, Math.round(gamma.dataAgeSec))
        : syn.macroRegime.gammaDataAgeSec ?? null;
    const gammaAgeText =
      gammaAgeSec === null
        ? ''
        : gammaAgeSec < 60
          ? `${gammaAgeSec}s ago`
          : `${Math.round(gammaAgeSec / 60)}m ago`;
    const gammaModeledTag =
      gamma?.modeledLabel ||
      syn.macroRegime.gammaModeledLabel ||
      'Modeled from public OI + IV (dealer-sign convention)';
    const gammaDiagnosticsList =
      (Array.isArray(gamma?.chainDiagnostics) && gamma.chainDiagnostics.length > 0
        ? gamma.chainDiagnostics
        : syn.macroRegime.gammaDiagnostics) || [];

    const gammaLevelsLine = gamma?.available
      ? [
          gamma.zeroGammaFlip !== null ? `Zero Gamma $${fmtPrice(gamma.zeroGammaFlip, digits)}` : null,
          gamma.callWall !== null ? `Call Wall $${fmtPrice(gamma.callWall, digits)}` : null,
          gamma.putWall !== null ? `Put Wall $${fmtPrice(gamma.putWall, digits)}` : null,
          gamma.maxPain !== null ? `Max Pain $${fmtPrice(gamma.maxPain, digits)}` : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : gammaDiagnosticsList.length > 0
        ? `Options levels unavailable (zero fabrication) — ${gammaDiagnosticsList[0]}`
        : 'Options levels unavailable (zero fabrication)';

    const gammaProvenanceSubline = gamma?.available
      ? `${gammaModeledTag}${gammaAgeText ? ` · fetched ${gammaAgeText}` : ''}${gamma.isStaleFallback ? ' · STALE CACHE FALLBACK' : ''}${gamma.providerName ? ` · ${gamma.providerName}` : ''}`
      : gammaDiagnosticsList.length > 1
        ? gammaDiagnosticsList.slice(1).join(' | ')
        : 'Free options providers checked (zero synthetic gamma)';

    const conflictBanner = integ.conflictWarningEn
      ? `<div class="gdf-exec-conflict" role="alert">
           <span class="gdf-exec-conflict-label">Conflict Alert</span>
           <span>${escHtml(integ.conflictWarningEn)}</span>
         </div>`
      : '';

    const basisDrawer =
      state.basisInspectorOpen && basis
        ? `<div class="gdf-exec-drawer">
             <div class="gdf-exec-drawer-row">
               <span><b>Conversion Mode:</b> ${escHtml(basis.conversionMode.replace(/_/g, ' '))}</span>
               <span><b>Raw Proxy (${escHtml(basis.rawProxySymbol)}):</b> $${fmtPrice(basis.rawProxyPrice, 2)}</span>
               <span><b>Spot Reference (${escHtml(basis.spotReferenceSymbol)}):</b> $${fmtPrice(basis.spotReferencePrice, 2)}</span>
               <span><b>Basis:</b> ${basis.basisUsd >= 0 ? '+' : ''}$${fmtPrice(basis.basisUsd, 2)} (${basis.basisBps >= 0 ? '+' : ''}${fmtPrice(basis.basisBps, 1)} bps)</span>
             </div>
             <div class="gdf-exec-drawer-note">${escHtml(basis.formulaLabel)} — ${escHtml(basis.proxyDisclosure)}</div>
           </div>`
        : '';

    const detectorsDrawer = state.detectorsExpanded
      ? `<div class="gdf-exec-drawer">
           <div class="gdf-exec-detectors-grid">
             ${syn.detectors
               .map((d) => {
                 const col =
                   d.agreementState === 'AGREE'
                     ? '#34d399'
                     : d.agreementState === 'DISAGREE'
                       ? '#f87171'
                       : '#94a3b8';
                 return `<div class="gdf-exec-detector-row">
                   <div class="gdf-exec-det-head">
                     <span>${escHtml(d.label)}</span>
                     <span style="color:${col};font-weight:700;font-family:'JetBrains Mono',monospace;">${escHtml(d.agreementState)} (${d.directionScore >= 0 ? '+' : ''}${d.directionScore.toFixed(2)})</span>
                   </div>
                   <div class="gdf-exec-det-sub">${escHtml(d.reasonEn)} <span class="gdf-exec-muted">· ${escHtml(d.provenanceTag)}</span></div>
                 </div>`;
               })
               .join('')}
           </div>
         </div>`
      : '';

    host.innerHTML = `
      <div class="gdf-exec-shell">
        <div class="gdf-exec-topbar">
          <div class="gdf-exec-title-line">
            <span class="gdf-exec-asset">${escHtml(syn.asset)}</span>
            <span class="gdf-exec-sep">·</span>
            <span class="gdf-exec-price">$${fmtPrice(syn.spotReferencePrice, 2)}</span>
            <span class="gdf-exec-sep">·</span>
            <span class="gdf-exec-unit">${escHtml(syn.priceUnitLabel)}</span>
            <span class="gdf-exec-sep">·</span>
            <span class="gdf-exec-muted">${escHtml(syn.horizonLabel)}</span>
          </div>
          <div class="gdf-exec-actions">
            ${
              basis && (syn.asset === 'XAUUSD' || basis.isConverted)
                ? `<button type="button" class="gdf-exec-btn" id="gdfToggleBasisBtn">
                     ${state.basisInspectorOpen ? 'Hide Basis' : `Inspect Basis (${basis.basisUsd >= 0 ? '+' : ''}$${basis.basisUsd.toFixed(2)})`}
                   </button>`
                : ''
            }
            <button type="button" class="gdf-exec-btn" id="gdfToggleDetectorsBtn">
              ${state.detectorsExpanded ? 'Hide Agreement Details' : `Agreement Details (${syn.detectors.filter((d) => d.agreementState === 'AGREE').length}/${syn.detectors.filter((d) => d.agreementState !== 'UNAVAILABLE').length})`}
            </button>
            <button type="button" class="gdf-exec-btn" id="gdfRefreshExecBtn">Refresh</button>
          </div>
        </div>

        ${conflictBanner}

        <div class="gdf-exec-grid">
          <div class="gdf-exec-cell">
            <div class="gdf-exec-kicker">Horizon Projection Range</div>
            <div class="gdf-exec-metric">${escHtml(coreRangeStr)}</div>
            <div class="gdf-exec-sub">50% core · 90% outer: <span class="gdf-mono">${escHtml(outerRangeStr)}</span></div>
            <div class="gdf-exec-sub gdf-exec-muted">${escHtml(pr.horizonDescriptionEn)}</div>
          </div>

          <div class="gdf-exec-cell">
            <div class="gdf-exec-kicker">Macro Regime (Background Force Field)</div>
            <div class="gdf-exec-metric" style="color:${macroColor};">
              ${escHtml(syn.macroRegime.biasLabel.replace(/_/g, ' '))}
              <span class="gdf-mono gdf-exec-small">(${syn.macroRegime.biasScore >= 0 ? '+' : ''}${syn.macroRegime.biasScore.toFixed(2)})</span>
            </div>
            <div class="gdf-exec-sub">${escHtml(syn.macroRegime.gammaRegime.replace(/_/g, ' '))}</div>
            <div class="gdf-exec-sub gdf-exec-muted">${escHtml(gammaLevelsLine)}</div>
            <div class="gdf-exec-sub gdf-exec-muted" style="font-size:10px;opacity:0.86;">${escHtml(gammaProvenanceSubline)}</div>
          </div>

          <div class="gdf-exec-cell">
            <div class="gdf-exec-kicker">Microstructure Regime (Liquidity + Flow)</div>
            <div class="gdf-exec-metric" style="color:${microColor};">
              ${escHtml(syn.microRegime.stateLabel.replace(/_/g, ' '))}
              <span class="gdf-mono gdf-exec-small">(OFI ${syn.microRegime.ofiScore >= 0 ? '+' : ''}${(syn.microRegime.ofiScore * 100).toFixed(0)}%)</span>
            </div>
            <div class="gdf-exec-sub">${escHtml(syn.microRegime.wallSummaryEn)}</div>
            <div class="gdf-exec-sub gdf-exec-muted">${escHtml(syn.microRegime.tapeSummaryEn)}</div>
          </div>

          <div class="gdf-exec-cell">
            <div class="gdf-exec-kicker">Integrated Confidence &amp; Agreement</div>
            <div class="gdf-exec-metric" style="color:${confColor};">
              ${integ.confidenceScorePct}% <span class="gdf-exec-small" style="color:#cbd5e1;font-weight:500;">· ${escHtml(statusText)}</span>
            </div>
            <div class="gdf-exec-bar-track" aria-label="Confidence score ${integ.confidenceScorePct}%">
              <div class="gdf-exec-bar-fill" style="width:${integ.confidenceScorePct}%;background:${confColor};"></div>
            </div>
            <div class="gdf-exec-sub gdf-exec-muted">Agreement ${integ.agreementScorePct}% · ${escHtml(integ.macroConditioningSummaryEn)}</div>
          </div>
        </div>

        ${basisDrawer}
        ${detectorsDrawer}

        <div class="gdf-exec-reasons">
          <div class="gdf-exec-kicker" style="margin-bottom:4px;">Why the system reads this state</div>
          <ul class="gdf-exec-reason-list">
            ${syn.reasonsEn
              .slice(0, 4)
              .map((r) => `<li>${escHtml(r)}</li>`)
              .join('')}
          </ul>
          <div class="gdf-exec-disclosure">
            ${escHtml(syn.honestyDisclosures.join(' · '))}
          </div>
        </div>
      </div>`;

    const basisBtn = document.getElementById('gdfToggleBasisBtn');
    if (basisBtn) {
      basisBtn.addEventListener('click', () => {
        state.basisInspectorOpen = !state.basisInspectorOpen;
        renderExecutiveCockpit();
      });
    }
    const detBtn = document.getElementById('gdfToggleDetectorsBtn');
    if (detBtn) {
      detBtn.addEventListener('click', () => {
        state.detectorsExpanded = !state.detectorsExpanded;
        renderExecutiveCockpit();
      });
    }
    const refBtn = document.getElementById('gdfRefreshExecBtn');
    if (refBtn) {
      refBtn.addEventListener('click', () => refreshBookmapFeed(true));
    }
  }

  function startAutoPolling() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshBookmapFeed(false);
      }
    }, 15_000);
  }

  window.GDFBookmap = {
    refresh: refreshBookmapFeed,
    getState: () => state,
    renderGammaBackgroundLayer,
    renderBookmapHeatmapLayer,
    renderForegroundTradeBubblesAndOfi,
    renderExecutiveCockpit,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      void refreshBookmapFeed(false);
      startAutoPolling();
    });
  } else {
    void refreshBookmapFeed(false);
    startAutoPolling();
  }
})();
