/**
 * @file public/js/gdfBookmapChartEngine.js
 * @description Institutional Bookmap / DeepCharts Layered Canvas Renderer + Unified Two-Regime Executive Cockpit.
 *
 * STRICT ARCHITECTURAL INVARIANTS:
 * - Zero frontend financial recalculations: exclusively renders typed backend contracts from /api/chart/bookmap-feed.
 * - Strict Back-to-Front Visual Hierarchy:
 *     1. Background (lowest opacity, calm): Multi-DTE Gamma profile, Zero Gamma, Call Wall, Put Wall, Max Pain, evidence-backed range bands.
 *     2. Middle (core visual): Clean Bookmap-style diverging L2 Liquidity Heatmap (cool slate-teal bids vs warm amber-coral asks) + live DOM bars.
 *     3. Foreground (crisp & dominant): Spot-referenced price candles, spatially clustered & area-scaled non-overlapping trade bubbles, compact OFI gauge, interactive crosshair & hover tooltip.
 * - Transparent PAXG -> XAU/USD spot basis inspection & honest modeled gamma attribution.
 */
(function initGdfBookmapChartEngine() {
  'use strict';

  const FONT_MONO = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
  const FONT_SANS = '"Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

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

  /**
   * Calm institutional diverging liquidity palette:
   * - Resting Bids: deep slate-teal -> crisp cyan-teal
   * - Resting Asks: deep warm amber-slate -> muted coral-amber
   * Keeps opacity controlled so candles and trade clusters always remain sharp.
   */
  function bookmapHeatColor(intensity, alphaScale = 1.0, side = null) {
    const t = Math.max(0, Math.min(1, Number(intensity) || 0));
    const curved = Math.pow(t, 0.85);
    let r, g, b, baseAlpha;

    if (side === 'BID') {
      r = Math.round(14 + curved * 30);
      g = Math.round(88 + curved * 124);
      b = Math.round(112 + curved * 84);
      baseAlpha = 0.07 + curved * 0.36;
    } else if (side === 'ASK') {
      r = Math.round(146 + curved * 104);
      g = Math.round(68 + curved * 76);
      b = Math.round(28 + curved * 32);
      baseAlpha = 0.07 + curved * 0.36;
    } else {
      // Neutral fallback gradient when side is unspecified
      r = Math.round(30 + curved * 52);
      g = Math.round(74 + curved * 108);
      b = Math.round(126 + curved * 96);
      baseAlpha = 0.06 + curved * 0.32;
    }

    const alpha = Math.max(0.03, Math.min(0.56, baseAlpha * alphaScale));
    return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(3)})`;
  }

  function drawRoundedRectPath(ctx, x, y, w, h, r) {
    const rad = Math.min(r, w * 0.5, h * 0.5);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.lineTo(x + w - rad, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
    ctx.lineTo(x + w, y + h - rad);
    ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
    ctx.lineTo(x + rad, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
    ctx.lineTo(x, y + rad);
    ctx.quadraticCurveTo(x, y, x + rad, y);
    ctx.closePath();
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
    lastRenderedClusters: [],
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
  // LAYER 1 (BACKGROUND — LOWEST OPACITY, CALM): GAMMA STRUCTURE OVERLAY
  // ============================================================================
  function renderGammaBackgroundLayer(ctx, geom) {
    const feed = state.feed;
    if (!feed || !feed.gammaChartOverlay || !feed.gammaChartOverlay.available) return;
    const gamma = feed.gammaChartOverlay;
    const { minP, maxP, mainWidth, mainHeight, priceToY } = geom;

    ctx.save();

    // 1A. Ultra-calm Strike Gamma Exposure Histogram anchored on left edge (max 8% width)
    const maxBarW = Math.min(64, mainWidth * 0.08);
    const strikes = Array.isArray(gamma.strikeProfile) ? gamma.strikeProfile : [];
    if (strikes.length > 0) {
      const barH = Math.max(2.5, Math.min(7, Math.round((mainHeight / Math.max(14, strikes.length)) * 0.52)));
      for (const s of strikes) {
        if (s.price < minP || s.price > maxP) continue;
        const y = priceToY(s.price, minP, maxP, mainHeight);
        if (y < 10 || y > mainHeight - 18) continue;
        const bw = Math.max(3, s.normalizedStrength * maxBarW);
        ctx.fillStyle =
          s.polarity === 'POSITIVE'
            ? 'rgba(45, 212, 191, 0.11)'
            : 'rgba(244, 63, 94, 0.10)';
        ctx.fillRect(0, y - barH * 0.5, bw, barH);
      }
    }

    // 1B. Multi-DTE secondary ticks (whisper-quiet dashed reference)
    if (Array.isArray(gamma.keyMultiDteLevels)) {
      for (const b of gamma.keyMultiDteLevels) {
        if (b.bucketKey !== '8_45_DTE' && b.bucketKey !== '46_120_DTE') continue;
        if (b.zeroGammaFlip && b.zeroGammaFlip >= minP && b.zeroGammaFlip <= maxP) {
          const y = priceToY(b.zeroGammaFlip, minP, maxP, mainHeight);
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.11)';
          ctx.lineWidth = 0.75;
          ctx.setLineDash([2, 6]);
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(mainWidth * 0.56, y);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }
    }

    // 1C. Key Structural Levels with Vertical Anti-Collision Label Solver
    const rawLevels = [
      {
        price: gamma.callWall,
        label: 'CALL WALL',
        stroke: 'rgba(45, 212, 191, 0.34)',
        band: 'rgba(45, 212, 191, 0.032)',
        dash: [6, 5],
        text: 'rgba(94, 234, 212, 0.82)',
        priority: 1,
      },
      {
        price: gamma.putWall,
        label: 'PUT WALL',
        stroke: 'rgba(244, 63, 94, 0.34)',
        band: 'rgba(244, 63, 94, 0.032)',
        dash: [6, 5],
        text: 'rgba(253, 164, 175, 0.82)',
        priority: 1,
      },
      {
        price: gamma.zeroGammaFlip,
        label: 'ZERO GAMMA',
        stroke: 'rgba(167, 139, 250, 0.42)',
        band: null,
        dash: [4, 4],
        text: 'rgba(196, 181, 253, 0.86)',
        priority: 0,
      },
      {
        price: gamma.maxPain,
        label: 'MAX PAIN',
        stroke: 'rgba(234, 179, 8, 0.28)',
        band: null,
        dash: [2, 5],
        text: 'rgba(253, 224, 71, 0.72)',
        priority: 2,
      },
    ].filter((lv) => lv.price !== null && lv.price !== undefined && Number.isFinite(lv.price) && lv.price >= minP && lv.price <= maxP);

    // Draw all lines & soft zones first
    for (const lv of rawLevels) {
      const y = priceToY(lv.price, minP, maxP, mainHeight);
      if (y < 10 || y > mainHeight - 20) continue;
      if (lv.band) {
        ctx.fillStyle = lv.band;
        ctx.fillRect(0, y - 4, mainWidth, 8);
      }
      ctx.strokeStyle = lv.stroke;
      ctx.lineWidth = 0.9;
      ctx.setLineDash(lv.dash || []);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(mainWidth, y);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Place left-aligned labels with minimum 16px vertical spacing so labels never overlap
    const placedYs = [];
    const sortedForLabels = [...rawLevels].sort((a, b) => a.priority - b.priority);
    ctx.font = `600 9px ${FONT_MONO}`;
    for (const lv of sortedForLabels) {
      const y = priceToY(lv.price, minP, maxP, mainHeight);
      if (y < 14 || y > mainHeight - 24) continue;
      let ly = Math.max(24, Math.min(mainHeight - 28, y - 7));
      let tries = 0;
      while (placedYs.some((py) => Math.abs(py - ly) < 16) && tries < 6) {
        ly += (tries % 2 === 0 ? 1 : -1) * (16 * (Math.floor(tries / 2) + 1));
        tries++;
      }
      ly = Math.max(22, Math.min(mainHeight - 28, ly));
      placedYs.push(ly);

      const txt = `${lv.label} ${fmtPrice(lv.price, lv.price >= 1000 ? 1 : 2)}`;
      const tw = ctx.measureText(txt).width + 10;
      const lx = 8;
      ctx.fillStyle = 'rgba(7, 11, 18, 0.78)';
      drawRoundedRectPath(ctx, lx, ly - 6.5, tw, 13, 3);
      ctx.fill();
      ctx.fillStyle = lv.text;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(txt, lx + 5, ly);
    }

    // Quiet bottom-left attribution: live data age + explicit modeled label
    if (mainWidth >= 300 && mainHeight >= 150) {
      const ageSec = Number.isFinite(gamma.dataAgeSec) ? Math.max(0, Math.round(gamma.dataAgeSec)) : null;
      const ageLabel =
        ageSec === null
          ? ''
          : ageSec < 60
            ? `${ageSec}s ago`
            : `${Math.round(ageSec / 60)}m ago`;
      const staleTag = gamma.isStaleFallback ? ' · STALE CACHE' : '';
      const srcTag = gamma.sourceIdentity ? gamma.sourceIdentity.replace(/_/g, ' ') : 'PUBLIC OPTIONS';
      const caption = `GAMMA · ${srcTag}${ageLabel ? ` · ${ageLabel}` : ''}${staleTag} · ${gamma.modeledLabel || 'Modeled from public OI + IV'}`;
      ctx.font = `500 8.5px ${FONT_MONO}`;
      const cw = Math.min(mainWidth - 16, ctx.measureText(caption).width + 10);
      const cx = 8;
      const cy = mainHeight - 16;
      ctx.fillStyle = 'rgba(7, 11, 18, 0.74)';
      drawRoundedRectPath(ctx, cx, cy - 1, cw, 13, 3);
      ctx.fill();
      ctx.fillStyle = gamma.isStaleFallback ? 'rgba(251, 191, 36, 0.84)' : 'rgba(148, 163, 184, 0.68)';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(caption, cx + 5, cy + 5.5, mainWidth - 26);
    }

    ctx.restore();
  }

  // ============================================================================
  // LAYER 2 (MIDDLE — CLEAN BOOKMAP LIQUIDITY HEATMAP + LIVE DOM BARS)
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
    const bandHalfH = Math.max(2.5, Math.min(7.5, Math.round(mainHeight / 92)));
    const spotRef = feed.unifiedSynthesis?.spotReferencePrice || (minP + maxP) * 0.5;

    // 2A. Horizontal Time x Price Liquidity Heatmap across candle zone
    if (slices.length >= 2) {
      const heatStartX = Math.max(0, candleAreaWidth * 0.10);
      const heatSpanW = Math.max(30, candleAreaWidth - heatStartX);
      const colW = Math.max(4, heatSpanW / slices.length);

      for (let i = 0; i < slices.length; i++) {
        const sl = slices[i];
        const x = heatStartX + i * colW;
        const ageFactor = 0.44 + 0.56 * ((i + 1) / slices.length);
        for (const lv of sl.levels) {
          if (lv.price < minP || lv.price > maxP) continue;
          if (lv.intensity < 0.14) continue; // Suppress low-value background dust
          const y = priceToY(lv.price, minP, maxP, mainHeight);
          if (y < 6 || y > mainHeight - 16) continue;
          const side = lv.side || (lv.price <= spotRef ? 'BID' : 'ASK');
          const h = Math.max(2.5, bandHalfH * (0.72 + lv.intensity * 0.68));
          ctx.fillStyle = bookmapHeatColor(lv.intensity, (isProxyOhlcv ? 0.36 : 0.78) * ageFactor, side);
          ctx.fillRect(x, y - h * 0.5, colW + 0.6, h);

          // Crisp 1px resting wall crest highlight for major liquidity shelves
          if (lv.intensity >= 0.72) {
            ctx.fillStyle =
              side === 'BID'
                ? `rgba(94, 234, 212, ${(0.32 * ageFactor).toFixed(2)})`
                : `rgba(253, 186, 116, ${(0.32 * ageFactor).toFixed(2)})`;
            ctx.fillRect(x, y - 0.5, colW + 0.4, 1);
          }
        }
      }
    } else if (liveDom.length > 0) {
      const x0 = Math.max(0, candleAreaWidth * 0.14);
      const x1 = candleAreaWidth;
      for (const lv of liveDom) {
        if (lv.price < minP || lv.price > maxP) continue;
        if (lv.intensity < 0.16) continue;
        const y = priceToY(lv.price, minP, maxP, mainHeight);
        if (y < 6 || y > mainHeight - 16) continue;
        const side = lv.side || (lv.price <= spotRef ? 'BID' : 'ASK');
        const h = Math.max(2.5, bandHalfH * (0.76 + lv.intensity * 0.65));
        const grad = ctx.createLinearGradient(x0, y, x1, y);
        grad.addColorStop(0, bookmapHeatColor(lv.intensity, isProxyOhlcv ? 0.08 : 0.16, side));
        grad.addColorStop(1, bookmapHeatColor(lv.intensity, isProxyOhlcv ? 0.34 : 0.74, side));
        ctx.fillStyle = grad;
        ctx.fillRect(x0, y - h * 0.5, x1 - x0, h);
      }
    }

    // 2B. Live Right-Side Resting DOM Profile Bars at candleAreaWidth ("NOW" divider)
    if (liveDom.length > 0) {
      const domMaxW = Math.min(62, Math.max(24, (mainWidth - candleAreaWidth) * 0.24));
      const placedWallYs = [];

      // Sort strongest walls first for anti-overlapping notional tags
      const sortedDom = [...liveDom].sort((a, b) => (b.intensity || 0) - (a.intensity || 0));
      for (const lv of sortedDom) {
        if (lv.price < minP || lv.price > maxP) continue;
        const y = priceToY(lv.price, minP, maxP, mainHeight);
        if (y < 8 || y > mainHeight - 16) continue;
        const bw = Math.max(2.5, lv.intensity * domMaxW);
        const bh = Math.max(2.2, Math.min(5.5, bandHalfH * 0.68));
        const isBid = lv.side === 'BID';

        ctx.fillStyle = isBid
          ? `rgba(45, 212, 191, ${(0.18 + lv.intensity * 0.46).toFixed(2)})`
          : `rgba(251, 146, 60, ${(0.18 + lv.intensity * 0.46).toFixed(2)})`;
        ctx.fillRect(candleAreaWidth + 3, y - bh * 0.5, bw, bh);

        // Non-overlapping wall notional label for top resting liquidity shelves
        if (lv.intensity >= 0.72 && !isProxyOhlcv && !placedWallYs.some((py) => Math.abs(py - y) < 15)) {
          placedWallYs.push(y);
          ctx.font = `600 8.5px ${FONT_MONO}`;
          ctx.fillStyle = isBid ? 'rgba(153, 246, 228, 0.88)' : 'rgba(254, 215, 170, 0.88)';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(fmtCompactUsd(lv.notionalUsd), candleAreaWidth + bw + 7, y);
        }
      }
    }

    // Subtle top-left provenance caption
    ctx.font = `500 9px ${FONT_MONO}`;
    ctx.fillStyle = 'rgba(148, 163, 184, 0.64)';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const caption =
      micro.provenance === 'REAL_CRYPTO_L2_PAXG_PROXY_SPOT_CONVERTED'
        ? `L2 HEATMAP · PAXG -> XAU/USD SPOT (${slices.length} slices · basis ${micro.basisConversion.basisUsd >= 0 ? '+' : ''}$${micro.basisConversion.basisUsd.toFixed(2)})`
        : micro.provenance === 'REAL_CRYPTO_L2_NATIVE'
          ? `L2 HEATMAP · BTC/USDT NATIVE L2 (${slices.length} slices)`
          : 'LIQUIDITY SHELVES · US100 DELAYED OHLCV PROXY';
    ctx.fillText(caption, 10, 8);

    ctx.restore();
  }

  // ============================================================================
  // LAYER 3 (FOREGROUND — CLUSTERED, SCALED, NON-OVERLAPPING TRADE BUBBLES + OFI)
  // ============================================================================
  function renderForegroundTradeBubblesAndOfi(ctx, geom) {
    const feed = state.feed;
    const micro = feed && feed.bookmapMicrostructure;
    state.lastRenderedClusters = [];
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

    // 3A. Spatially & Temporally Clustered Aggressive Trade Bubbles
    // Prevents overlapping muddy blobs and scales radius by sqrt(area) with strict cap.
    const bubbles = Array.isArray(micro.tradeBubbles) ? micro.tradeBubbles : [];
    if (showTradeBubbles !== false && bubbles.length > 0 && candles.length > 0) {
      const firstCandleTime = candles[0].time;
      const lastCandleTime = candles[candles.length - 1].time;
      const stepSec = Math.max(60, (lastCandleTime - firstCandleTime) / Math.max(1, candles.length - 1));
      const bubbleSpanStartX = Math.max(candleAreaWidth * 0.56, candleAreaWidth - candleStep * 12);
      const bubbleSpanW = Math.max(24, candleAreaWidth - bubbleSpanStartX - 6);
      const minT = bubbles[0].timeSec;
      const maxT = Math.max(minT + 1, bubbles[bubbles.length - 1].timeSec);

      const isCompact = mainWidth < 520;
      const cellPx = isCompact ? 16 : 19;
      const cellMap = new Map();

      for (const b of bubbles) {
        if (b.spotPrice < minP || b.spotPrice > maxP) continue;
        const y = priceToY(b.spotPrice, minP, maxP, mainHeight);
        if (y < 14 || y > mainHeight - 20) continue;

        let x;
        if (b.timeSec >= firstCandleTime && b.timeSec <= lastCandleTime + stepSec) {
          const frac = (b.timeSec - firstCandleTime) / Math.max(1, lastCandleTime - firstCandleTime + stepSec);
          x = Math.min(candleAreaWidth - 6, Math.max(10, frac * candleAreaWidth));
        } else {
          const tFrac = (b.timeSec - minT) / Math.max(1, maxT - minT);
          x = bubbleSpanStartX + tFrac * bubbleSpanW;
        }

        const notional = Math.max(1, Number(b.notionalUsd) || 1);
        const gx = Math.floor(x / cellPx);
        const gy = Math.floor(y / cellPx);
        const key = `${gx}:${gy}`;
        let cell = cellMap.get(key);
        if (!cell) {
          cell = {
            wx: 0,
            wy: 0,
            wPrice: 0,
            totalNotional: 0,
            buyNotional: 0,
            sellNotional: 0,
            count: 0,
            timeSec: b.timeSec,
            hasDominant: false,
          };
          cellMap.set(key, cell);
        }
        cell.wx += x * notional;
        cell.wy += y * notional;
        cell.wPrice += b.spotPrice * notional;
        cell.totalNotional += notional;
        if (b.side === 'BUY') cell.buyNotional += notional;
        else cell.sellNotional += notional;
        cell.count += 1;
        cell.timeSec = Math.max(cell.timeSec, b.timeSec);
        if (b.isLargeDominant) cell.hasDominant = true;
      }

      const clusters = Array.from(cellMap.values()).map((c) => {
        const isBuy = c.buyNotional >= c.sellNotional;
        const dominance = Math.abs(c.buyNotional - c.sellNotional) / Math.max(1, c.totalNotional);
        return {
          x: c.wx / c.totalNotional,
          y: c.wy / c.totalNotional,
          spotPrice: c.wPrice / c.totalNotional,
          totalNotional: c.totalNotional,
          buyNotional: c.buyNotional,
          sellNotional: c.sellNotional,
          count: c.count,
          timeSec: c.timeSec,
          side: isBuy ? 'BUY' : 'SELL',
          dominance,
          hasDominant: c.hasDominant,
        };
      });

      if (clusters.length > 0) {
        // Compute 85th-percentile notional as a robust scale reference (prevents one outlier crushing everything)
        const sortedNotionals = clusters.map((c) => c.totalNotional).sort((a, b) => a - b);
        const p85 = sortedNotionals[Math.min(sortedNotionals.length - 1, Math.floor(sortedNotionals.length * 0.85))] || 1;
        const p50 = sortedNotionals[Math.floor(sortedNotionals.length * 0.5)] || 1;
        const refNotional = Math.max(1, p85 * 0.85 + p50 * 0.15);

        const minR = 3.0;
        const maxR = isCompact ? 9.5 : 11.5;

        for (const cl of clusters) {
          const ratio = cl.totalNotional / refNotional;
          // True area-proportional scaling (sqrt) clamped to clean institutional bounds
          cl.radius = Math.max(minR, Math.min(maxR, 3.2 + Math.sqrt(Math.max(0.12, ratio)) * 3.9));
          cl.isWhale = ratio >= 1.9 || (cl.hasDominant && cl.radius >= maxR * 0.78);
        }

        // Light single-pass center repulsion if two large bubbles still sit very close
        for (let i = 0; i < clusters.length; i++) {
          for (let j = i + 1; j < clusters.length; j++) {
            const a = clusters[i];
            const b = clusters[j];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const dist = Math.hypot(dx, dy);
            const minDist = (a.radius + b.radius) * 0.68;
            if (dist > 0.1 && dist < minDist) {
              const push = (minDist - dist) * 0.35;
              const ux = dx / dist;
              const uy = dy / dist;
              a.x = Math.max(8, Math.min(candleAreaWidth - 6, a.x - ux * push));
              b.x = Math.max(8, Math.min(candleAreaWidth - 6, b.x + ux * push));
              a.y = Math.max(14, Math.min(mainHeight - 20, a.y - uy * push));
              b.y = Math.max(14, Math.min(mainHeight - 20, b.y + uy * push));
            }
          }
        }

        // Draw largest translucent clusters first so smaller prints stay clearly visible on top
        clusters.sort((a, b) => b.radius - a.radius);
        state.lastRenderedClusters = clusters;

        for (const cl of clusters) {
          const isBuy = cl.side === 'BUY';
          const fillAlpha = cl.isWhale ? 0.36 : 0.24 + cl.dominance * 0.10;

          // Subtle outer ring halo ONLY for standout whale clusters
          if (cl.isWhale) {
            ctx.beginPath();
            ctx.arc(cl.x, cl.y, cl.radius + 2.6, 0, Math.PI * 2);
            ctx.strokeStyle = isBuy ? 'rgba(52, 211, 153, 0.32)' : 'rgba(251, 113, 133, 0.32)';
            ctx.lineWidth = 1.0;
            ctx.stroke();
          }

          ctx.beginPath();
          ctx.arc(cl.x, cl.y, cl.radius, 0, Math.PI * 2);
          ctx.fillStyle = isBuy
            ? `rgba(16, 185, 129, ${fillAlpha.toFixed(2)})`
            : `rgba(244, 63, 94, ${fillAlpha.toFixed(2)})`;
          ctx.fill();

          ctx.lineWidth = cl.isWhale ? 1.5 : 1.05;
          ctx.strokeStyle = isBuy
            ? cl.isWhale
              ? '#6ee7b7'
              : 'rgba(52, 211, 153, 0.85)'
            : cl.isWhale
              ? '#fda4af'
              : 'rgba(251, 113, 133, 0.85)';
          ctx.stroke();
        }

        // 2D Bounding-Box Anti-Overlap Notional Labels (Top 5 standout clusters max)
        const labelCandidates = clusters
          .filter((cl) => cl.radius >= (isCompact ? 7.6 : 8.4))
          .sort((a, b) => b.totalNotional - a.totalNotional)
          .slice(0, 5);

        const placedBoxes = [];
        ctx.font = `700 8px ${FONT_MONO}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';

        for (const cl of labelCandidates) {
          const text = fmtCompactUsd(cl.totalNotional);
          const tw = ctx.measureText(text).width + 6;
          const th = 12;
          const box = {
            x1: cl.x - tw * 0.5,
            y1: cl.y - th * 0.5,
            x2: cl.x + tw * 0.5,
            y2: cl.y + th * 0.5,
          };
          const overlaps = placedBoxes.some(
            (b) => !(box.x2 + 4 < b.x1 || box.x1 - 4 > b.x2 || box.y2 + 3 < b.y1 || box.y1 - 3 > b.y2),
          );
          if (overlaps) continue;
          placedBoxes.push(box);

          ctx.fillStyle = 'rgba(7, 11, 18, 0.78)';
          drawRoundedRectPath(ctx, box.x1, box.y1, tw, th, 3);
          ctx.fill();
          ctx.fillStyle = cl.side === 'BUY' ? '#d1fae5' : '#ffe4e6';
          ctx.fillText(text, cl.x, cl.y + 0.5);
        }
      }
    }

    // 3B. Compact Minimal Order-Flow Imbalance (OFI) Widget (Top-Right inside chart)
    const ofi = micro.orderFlowImbalance;
    if (ofi && mainWidth >= 320) {
      const boxW = mainWidth < 540 ? 132 : 158;
      const boxH = 42;
      const bx = mainWidth - boxW - 10;
      const by = 8;

      ctx.fillStyle = 'rgba(13, 19, 31, 0.88)';
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)';
      ctx.lineWidth = 1;
      drawRoundedRectPath(ctx, bx, by, boxW, boxH, 6);
      ctx.fill();
      ctx.stroke();

      const score = Math.max(-1, Math.min(1, Number(ofi.ofiScore) || 0));
      const isPos = score >= 0;
      const ofiColor = score >= 0.12 ? '#34d399' : score <= -0.12 ? '#fb7185' : '#cbd5e1';

      ctx.font = `600 8.5px ${FONT_MONO}`;
      ctx.fillStyle = '#94a3b8';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText('OFI', bx + 9, by + 6);

      ctx.textAlign = 'right';
      ctx.fillStyle = ofiColor;
      ctx.font = `700 9.5px ${FONT_MONO}`;
      ctx.fillText(`${score >= 0 ? '+' : ''}${(score * 100).toFixed(0)}%`, bx + boxW - 9, by + 5.5);

      const barX = bx + 9;
      const barY = by + 20;
      const barW = boxW - 18;
      const barH = 4.5;
      const midX = barX + barW * 0.5;
      ctx.fillStyle = 'rgba(30, 41, 59, 0.95)';
      drawRoundedRectPath(ctx, barX, barY, barW, barH, 2);
      ctx.fill();

      const fillW = Math.abs(score) * (barW * 0.5);
      ctx.fillStyle = ofiColor;
      if (isPos) ctx.fillRect(midX, barY, fillW, barH);
      else ctx.fillRect(midX - fillW, barY, fillW, barH);

      ctx.fillStyle = 'rgba(226, 232, 240, 0.55)';
      ctx.fillRect(midX - 0.5, barY - 1, 1, barH + 2);

      ctx.font = `500 8px ${FONT_MONO}`;
      ctx.fillStyle = '#64748b';
      ctx.textAlign = 'left';
      const subText = micro.hasRealTradeTape
        ? `PRINTS ${ofi.largeBuyCount}B / ${ofi.largeSellCount}S`
        : 'OHLCV PROXY';
      ctx.fillText(subText, bx + 9, by + 29);
    }

    ctx.restore();
  }

  // ============================================================================
  // PRECISION INTERACTIVE CROSSHAIR & CONTEXT-AWARE FLOATING TOOLTIP
  // ============================================================================
  function renderCrosshairAndTooltip(ctx, geom, hover) {
    if (!hover || !hover.active || !geom) return;
    const {
      w,
      h,
      mainWidth,
      mainHeight,
      priceBarWidth,
      timeBarHeight,
      minP,
      maxP,
      candleAreaWidth,
      forecastAreaWidth,
      candles,
      candleStep,
      ensemble,
      nowTimeSec,
      stepSec,
      priceToY,
    } = geom;

    const hx = hover.x;
    const hy = hover.y;
    if (hx < 0 || hx > mainWidth || hy < 0 || hy > mainHeight) return;

    const hoverPrice = maxP - (hy / Math.max(1, mainHeight)) * (maxP - minP);
    const digits = Math.abs(hoverPrice) >= 1000 ? 1 : 2;

    ctx.save();

    // 1. Hairline Dashed Crosshair Axes
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.36)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(0, hy + 0.5);
    ctx.lineTo(mainWidth, hy + 0.5);
    ctx.moveTo(hx + 0.5, 0);
    ctx.lineTo(hx + 0.5, mainHeight);
    ctx.stroke();
    ctx.setLineDash([]);

    // 2. Right Price-Axis Active Badge
    const priceStr = fmtPrice(hoverPrice, digits);
    ctx.fillStyle = '#1e293b';
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.65)';
    ctx.lineWidth = 1;
    const tagY = Math.max(9, Math.min(mainHeight - 9, hy));
    drawRoundedRectPath(ctx, mainWidth + 2, tagY - 9, priceBarWidth - 4, 18, 3);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#f8fafc';
    ctx.font = `600 9.5px ${FONT_MONO}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(priceStr, mainWidth + 6, tagY + 0.5);

    // 3. Determine Hovered Candle or Forecast Step + Time Tag
    let timeLabel = '';
    let hoveredCandle = null;
    let hoveredForecast = null;

    if (hx <= candleAreaWidth && Array.isArray(candles) && candles.length > 0 && candleStep > 0) {
      const cIdx = Math.max(0, Math.min(candles.length - 1, Math.floor(hx / candleStep)));
      hoveredCandle = candles[cIdx];
      const d = new Date(hoveredCandle.time * 1000);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      timeLabel =
        stepSec >= 86400
          ? d.toLocaleDateString([], { month: 'short', day: 'numeric' })
          : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${hh}:${mm}`;
    } else if (hx > candleAreaWidth && ensemble && Array.isArray(ensemble.medianTrack) && ensemble.medianTrack.length > 0) {
      const nSteps = ensemble.medianTrack.length;
      const stepIdx = Math.max(0, Math.min(nSteps - 1, Math.floor(((hx - candleAreaWidth) / Math.max(1, forecastAreaWidth)) * nSteps)));
      const tSec = ensemble.medianTrack[stepIdx]?.time || (nowTimeSec + (stepIdx + 1) * stepSec);
      const d = new Date(tSec * 1000);
      timeLabel = `Proj ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      hoveredForecast = {
        median: ensemble.medianTrack[stepIdx]?.value,
        p75: ensemble.upper75?.[stepIdx]?.value,
        p25: ensemble.lower25?.[stepIdx]?.value,
        p95: ensemble.upper95?.[stepIdx]?.value,
        p05: ensemble.lower05?.[stepIdx]?.value,
      };
    }

    if (timeLabel) {
      ctx.font = `600 9.5px ${FONT_MONO}`;
      const tw = ctx.measureText(timeLabel).width + 12;
      const tx = Math.max(4, Math.min(mainWidth - tw - 4, hx - tw * 0.5));
      ctx.fillStyle = '#1e293b';
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.65)';
      drawRoundedRectPath(ctx, tx, mainHeight + 4, tw, timeBarHeight - 8, 3);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#f8fafc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(timeLabel, tx + tw * 0.5, mainHeight + timeBarHeight * 0.5 + 0.5);
    }

    // 4. Context-Aware Tooltip Lines (Candle/Forecast + Hovered Bubble + Nearest L2 Wall + Nearest Gamma)
    const rows = [];

    if (hoveredCandle) {
      const isUp = hoveredCandle.close >= hoveredCandle.open;
      rows.push({
        label: timeLabel,
        value: `${isUp ? '▲' : '▼'} $${fmtPrice(hoveredCandle.close, digits)}`,
        color: isUp ? '#34d399' : '#fb7185',
        bold: true,
      });
      rows.push({
        label: 'O / H / L',
        value: `${fmtPrice(hoveredCandle.open, digits)} · ${fmtPrice(hoveredCandle.high, digits)} · ${fmtPrice(hoveredCandle.low, digits)}`,
        color: '#cbd5e1',
      });
      if (Number.isFinite(hoveredCandle.volume) && hoveredCandle.volume > 0) {
        rows.push({
          label: 'Volume',
          value: Math.round(hoveredCandle.volume).toLocaleString('en-US'),
          color: '#94a3b8',
        });
      }
    } else if (hoveredForecast && Number.isFinite(hoveredForecast.median)) {
      rows.push({
        label: timeLabel,
        value: `P50 $${fmtPrice(hoveredForecast.median, digits)}`,
        color: '#e2e8f0',
        bold: true,
      });
      if (Number.isFinite(hoveredForecast.p25) && Number.isFinite(hoveredForecast.p75)) {
        rows.push({
          label: '50% Core',
          value: `$${fmtPrice(hoveredForecast.p25, digits)} – $${fmtPrice(hoveredForecast.p75, digits)}`,
          color: '#fde047',
        });
      }
      if (Number.isFinite(hoveredForecast.p05) && Number.isFinite(hoveredForecast.p95)) {
        rows.push({
          label: '90% Outer',
          value: `$${fmtPrice(hoveredForecast.p05, digits)} – $${fmtPrice(hoveredForecast.p95, digits)}`,
          color: '#7dd3fc',
        });
      }
    }

    // Check hovered trade bubble cluster
    let nearestCluster = null;
    let bestDist = Infinity;
    for (const cl of state.lastRenderedClusters) {
      const d = Math.hypot(hx - cl.x, hy - cl.y);
      const hitR = Math.max(12, cl.radius + 5);
      if (d <= hitR && d < bestDist) {
        bestDist = d;
        nearestCluster = cl;
      }
    }
    if (nearestCluster) {
      // Crisp selection ring on hovered bubble cluster
      ctx.beginPath();
      ctx.arc(nearestCluster.x, nearestCluster.y, nearestCluster.radius + 3.5, 0, Math.PI * 2);
      ctx.strokeStyle = '#f8fafc';
      ctx.lineWidth = 1.25;
      ctx.stroke();

      rows.push({
        label: `${nearestCluster.side} Cluster (${nearestCluster.count}x)`,
        value: `${fmtCompactUsd(nearestCluster.totalNotional)} @ $${fmtPrice(nearestCluster.spotPrice, digits)}`,
        color: nearestCluster.side === 'BUY' ? '#34d399' : '#fb7185',
      });
    }

    // Check nearest L2 resting liquidity wall within 12px vertically
    const liveDom = state.feed?.bookmapMicrostructure?.liveDomLevels;
    if (Array.isArray(liveDom) && liveDom.length > 0) {
      let bestWall = null;
      let bestDy = 12;
      for (const lv of liveDom) {
        const wy = priceToY(lv.price, minP, maxP, mainHeight);
        const dy = Math.abs(wy - hy);
        if (dy < bestDy && lv.intensity >= 0.35) {
          bestDy = dy;
          bestWall = lv;
        }
      }
      if (bestWall) {
        rows.push({
          label: `L2 ${bestWall.side} Wall`,
          value: `${fmtCompactUsd(bestWall.notionalUsd)} @ $${fmtPrice(bestWall.price, digits)}`,
          color: bestWall.side === 'BID' ? '#5eead4' : '#fdba74',
        });
      }
    }

    // Check nearest Gamma structural anchor within 14px vertically
    const gamma = state.feed?.gammaChartOverlay;
    if (gamma && gamma.available) {
      const gCandidates = [
        { name: 'Call Wall', price: gamma.callWall, color: '#5eead4' },
        { name: 'Put Wall', price: gamma.putWall, color: '#fda4af' },
        { name: 'Zero Gamma', price: gamma.zeroGammaFlip, color: '#c4b5fd' },
        { name: 'Max Pain', price: gamma.maxPain, color: '#fde047' },
      ];
      let bestG = null;
      let bestGDy = 14;
      for (const g of gCandidates) {
        if (!Number.isFinite(g.price)) continue;
        const gy = priceToY(g.price, minP, maxP, mainHeight);
        const dy = Math.abs(gy - hy);
        if (dy < bestGDy) {
          bestGDy = dy;
          bestG = g;
        }
      }
      if (bestG) {
        rows.push({
          label: `Gamma ${bestG.name}`,
          value: `$${fmtPrice(bestG.price, digits)}`,
          color: bestG.color,
        });
      }
    }

    if (rows.length > 0 && mainWidth >= 260) {
      const padX = 10;
      const padY = 8;
      const rowH = 15.5;
      ctx.font = `600 10px ${FONT_MONO}`;
      let maxRowW = 160;
      for (const r of rows) {
        const lw = ctx.measureText(`${r.label}   ${r.value}`).width;
        if (lw > maxRowW) maxRowW = lw;
      }
      const boxW = Math.min(mainWidth - 20, maxRowW + padX * 2 + 8);
      const boxH = rows.length * rowH + padY * 2 - 2;

      // Auto-flip tooltip so it stays cleanly inside the plot region and clear of the pointer
      const preferRight = hx + 16 + boxW < mainWidth - 8;
      const bx = preferRight ? hx + 14 : Math.max(8, hx - boxW - 14);
      const by = Math.max(10, Math.min(mainHeight - boxH - 10, hy - boxH * 0.5));

      ctx.fillStyle = 'rgba(9, 14, 24, 0.94)';
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.24)';
      ctx.lineWidth = 1;
      drawRoundedRectPath(ctx, bx, by, boxW, boxH, 7);
      ctx.fill();
      ctx.stroke();

      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const ry = by + padY + i * rowH + 6;
        ctx.font = `${r.bold ? '700' : '500'} 9.5px ${FONT_SANS}`;
        ctx.fillStyle = '#94a3b8';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(r.label, bx + padX, ry);

        ctx.font = `${r.bold ? '700' : '600'} 10px ${FONT_MONO}`;
        ctx.fillStyle = r.color || '#f1f5f9';
        ctx.textAlign = 'right';
        ctx.fillText(r.value, bx + boxW - padX, ry);
      }
    }

    ctx.restore();
  }

  // ============================================================================
  // UNIFIED TWO-REGIME EXECUTIVE COCKPIT (5 PRIORITY OUTPUTS, INSTITUTIONAL LAYOUT)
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
          ? '#f43f5e'
          : '#f59e0b';
    const statusText =
      integ.status === 'ALIGNED_HIGH_CONVICTION'
        ? 'Aligned · High Conviction'
        : integ.status === 'CONFLICT_REDUCED_CONFIDENCE'
          ? 'Macro–Micro Conflict'
          : integ.status === 'MACRO_UNAVAILABLE'
            ? 'Macro Unavailable · Capped'
            : 'Mixed · Moderate Caution';

    const macroColor =
      syn.macroRegime.biasLabel === 'BULLISH_TAILWIND'
        ? '#34d399'
        : syn.macroRegime.biasLabel === 'BEARISH_HEADWIND'
          ? '#fb7185'
          : '#e2e8f0';

    const microColor =
      syn.microRegime.ofiScore >= 0.12
        ? '#34d399'
        : syn.microRegime.ofiScore <= -0.12
          ? '#fb7185'
          : '#e2e8f0';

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

    const gammaLevelsHtml = gamma?.available
      ? `<div class="gdf-exec-gamma-kv">
           ${gamma.zeroGammaFlip !== null ? `<div class="gdf-exec-gamma-kv-item"><span>Zero Γ</span><span>$${fmtPrice(gamma.zeroGammaFlip, digits)}</span></div>` : ''}
           ${gamma.callWall !== null ? `<div class="gdf-exec-gamma-kv-item"><span>Call Wall</span><span style="color:#5eead4;">$${fmtPrice(gamma.callWall, digits)}</span></div>` : ''}
           ${gamma.putWall !== null ? `<div class="gdf-exec-gamma-kv-item"><span>Put Wall</span><span style="color:#fda4af;">$${fmtPrice(gamma.putWall, digits)}</span></div>` : ''}
           ${gamma.maxPain !== null ? `<div class="gdf-exec-gamma-kv-item"><span>Max Pain</span><span style="color:#fde047;">$${fmtPrice(gamma.maxPain, digits)}</span></div>` : ''}
         </div>`
      : `<div class="gdf-exec-sub gdf-exec-muted">${escHtml(
          gammaDiagnosticsList.length > 0
            ? `Options levels unavailable (zero fabrication) — ${gammaDiagnosticsList[0]}`
            : 'Options levels unavailable (zero fabrication)',
        )}</div>`;

    const gammaProvenanceSubline = gamma?.available
      ? `${gammaModeledTag}${gammaAgeText ? ` · ${gammaAgeText}` : ''}${gamma.isStaleFallback ? ' · STALE CACHE' : ''}${gamma.providerName ? ` · ${gamma.providerName}` : ''}`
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
               <span><b>Mode:</b> ${escHtml(basis.conversionMode.replace(/_/g, ' '))}</span>
               <span><b>Proxy (${escHtml(basis.rawProxySymbol)}):</b> $${fmtPrice(basis.rawProxyPrice, 2)}</span>
               <span><b>Spot (${escHtml(basis.spotReferenceSymbol)}):</b> $${fmtPrice(basis.spotReferencePrice, 2)}</span>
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
                       ? '#fb7185'
                       : '#94a3b8';
                 return `<div class="gdf-exec-detector-row">
                   <div class="gdf-exec-det-head">
                     <span>${escHtml(d.label)}</span>
                     <span style="color:${col};font-weight:700;font-family:${FONT_MONO};">${escHtml(d.agreementState)} (${d.directionScore >= 0 ? '+' : ''}${d.directionScore.toFixed(2)})</span>
                   </div>
                   <div class="gdf-exec-det-sub">${escHtml(d.reasonEn)} <span class="gdf-exec-muted">· ${escHtml(d.provenanceTag)}</span></div>
                 </div>`;
               })
               .join('')}
           </div>
         </div>`
      : '';

    const agreeCount = syn.detectors.filter((d) => d.agreementState === 'AGREE').length;
    const activeCount = syn.detectors.filter((d) => d.agreementState !== 'UNAVAILABLE').length;

    host.innerHTML = `
      <div class="gdf-exec-shell">
        <div class="gdf-exec-topbar">
          <div class="gdf-exec-title-line">
            <span class="gdf-exec-asset">${escHtml(syn.asset)}</span>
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
                     ${state.basisInspectorOpen ? 'Hide Basis' : `Basis ${basis.basisUsd >= 0 ? '+' : ''}$${basis.basisUsd.toFixed(2)}`}
                   </button>`
                : ''
            }
            <button type="button" class="gdf-exec-btn" id="gdfToggleDetectorsBtn">
              ${state.detectorsExpanded ? 'Hide Agreement' : `Agreement (${agreeCount}/${activeCount})`}
            </button>
            <button type="button" class="gdf-exec-btn" id="gdfRefreshExecBtn">Refresh</button>
          </div>
        </div>

        ${conflictBanner}

        <div class="gdf-exec-grid">
          <div class="gdf-exec-cell">
            <div class="gdf-exec-kicker">Horizon Projection Range</div>
            <div class="gdf-exec-metric">${escHtml(coreRangeStr)}</div>
            <div class="gdf-exec-sub">50% core · 90% outer <span class="gdf-mono">${escHtml(outerRangeStr)}</span></div>
            <div class="gdf-exec-provenance">${escHtml(pr.horizonDescriptionEn)}</div>
          </div>

          <div class="gdf-exec-cell">
            <div class="gdf-exec-kicker">Macro Regime</div>
            <div class="gdf-exec-metric" style="color:${macroColor};">
              ${escHtml(syn.macroRegime.biasLabel.replace(/_/g, ' '))}
              <span class="gdf-mono gdf-exec-small">(${syn.macroRegime.biasScore >= 0 ? '+' : ''}${syn.macroRegime.biasScore.toFixed(2)})</span>
            </div>
            <div class="gdf-exec-sub">${escHtml(syn.macroRegime.gammaRegime.replace(/_/g, ' '))}</div>
            ${gammaLevelsHtml}
            <div class="gdf-exec-provenance">${escHtml(gammaProvenanceSubline)}</div>
          </div>

          <div class="gdf-exec-cell">
            <div class="gdf-exec-kicker">Microstructure Regime</div>
            <div class="gdf-exec-metric" style="color:${microColor};">
              ${escHtml(syn.microRegime.stateLabel.replace(/_/g, ' '))}
              <span class="gdf-mono gdf-exec-small">(OFI ${syn.microRegime.ofiScore >= 0 ? '+' : ''}${(syn.microRegime.ofiScore * 100).toFixed(0)}%)</span>
            </div>
            <div class="gdf-exec-sub">${escHtml(syn.microRegime.wallSummaryEn)}</div>
            <div class="gdf-exec-provenance">${escHtml(syn.microRegime.tapeSummaryEn)}</div>
          </div>

          <div class="gdf-exec-cell">
            <div class="gdf-exec-kicker">Integrated Confidence</div>
            <div class="gdf-exec-metric" style="color:${confColor};">
              ${integ.confidenceScorePct}% <span class="gdf-exec-small" style="color:#cbd5e1;font-weight:500;">· ${escHtml(statusText)}</span>
            </div>
            <div class="gdf-exec-bar-track" aria-label="Confidence score ${integ.confidenceScorePct}%">
              <div class="gdf-exec-bar-fill" style="width:${integ.confidenceScorePct}%;background:${confColor};"></div>
            </div>
            <div class="gdf-exec-sub">Agreement <span class="gdf-mono">${integ.agreementScorePct}%</span></div>
            <div class="gdf-exec-provenance">${escHtml(integ.macroConditioningSummaryEn)}</div>
          </div>
        </div>

        ${basisDrawer}
        ${detectorsDrawer}

        <div class="gdf-exec-reasons">
          <div class="gdf-exec-kicker" style="margin-bottom:6px;">Why the system reads this state</div>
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
    renderCrosshairAndTooltip,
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
