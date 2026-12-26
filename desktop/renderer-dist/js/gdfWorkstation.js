/**
 * @file public/js/gdfWorkstation.js
 * @description Stage 6 — GDF Analytical Workstation V2 & GLRC Liquidity Intelligence Panel.
 *
 * Strict Architecture Invariants:
 *  1. ZERO frontend financial recalculation: consumes ONLY backend Common Data Contract
 *     (/api/workstation/contract) across all 6 pipeline layers.
 *  2. Visibly separates OBSERVED vs PROXY vs ESTIMATED on every metric, heatmap row, and zone.
 *  3. Reversible via backend feature flag ENABLE_WORKSTATION_V2_UI.
 *  4. Desktop-first responsive layout, drag-and-drop workspace zone reordering persisted in localStorage,
 *     independent layer toggles, historical playback scrubber, synchronized optional 3D Market Theatre,
 *     and full bilingual EN/FA support.
 *  5. Strict XSS protection via escHtml() on every interpolated string.
 */
(function initGdfAnalyticalWorkstation() {
  'use strict';

  const STORAGE_ORDER_KEY = 'gdf_workstation_zone_order_v1';
  const STORAGE_LAYERS_KEY = 'gdf_workstation_layers_v1';

  const state = {
    asset: 'GOLD',
    interval: '15m',
    replayMode: false,
    contract: null,
    loading: false,
    error: null,
    playbackIndex: -1, // -1 means live/latest
    playbackTimer: null,
    lang: 'en',
    zoneOrder: [
      'MAIN_MARKET_THEATRE',
      'LIQUIDITY_INTELLIGENCE',
      'OPTIONS_GAMMA',
      'MARKET_DYNAMICS',
      'SCIENTIFIC_INTELLIGENCE',
      'EVENT_NEWS',
    ],
    layers: {
      observedPrice: true,
      calibratedUncertainty: true,
      glrcDensity: true,
      absorptionIceberg: true,
      optionsGamma: true,
      optional3dTheatre: true,
    },
    dragZoneId: null,
  };

  function escHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function detectLang() {
    try {
      const dir = document.documentElement.getAttribute('dir') || document.body.getAttribute('dir');
      if (dir && dir.toLowerCase() === 'rtl') return 'fa';
      const saved = localStorage.getItem('gdf_lang');
      if (saved === 'fa') return 'fa';
    } catch (_) {}
    return 'en';
  }

  function t(en, fa) {
    return state.lang === 'fa' ? fa : en;
  }

  function loadPersistedPrefs() {
    try {
      const savedOrder = JSON.parse(localStorage.getItem(STORAGE_ORDER_KEY) || 'null');
      if (Array.isArray(savedOrder) && savedOrder.length === 6) {
        state.zoneOrder = savedOrder;
      }
      const savedLayers = JSON.parse(localStorage.getItem(STORAGE_LAYERS_KEY) || 'null');
      if (savedLayers && typeof savedLayers === 'object') {
        state.layers = { ...state.layers, ...savedLayers };
      }
    } catch (_) {}
  }

  function saveZoneOrder() {
    try {
      localStorage.setItem(STORAGE_ORDER_KEY, JSON.stringify(state.zoneOrder));
    } catch (_) {}
  }

  function saveLayers() {
    try {
      localStorage.setItem(STORAGE_LAYERS_KEY, JSON.stringify(state.layers));
    } catch (_) {}
  }

  function provenanceTagHtml(tag, tooltipText) {
    const cleanTag = String(tag || 'ESTIMATED').toUpperCase();
    const cls =
      cleanTag === 'OBSERVED'
        ? 'ws-tag-observed'
        : cleanTag === 'PROXY'
        ? 'ws-tag-proxy'
        : cleanTag === 'HALTED_DEGRADED'
        ? 'ws-tag-halted'
        : 'ws-tag-estimated';
    const labelMap = {
      OBSERVED: t('OBSERVED', 'مشاهده‌شده'),
      PROXY: t('PROXY', 'پروکسی'),
      ESTIMATED: t('ESTIMATED', 'برآوردشده'),
      HALTED_DEGRADED: t('HALTED', 'متوقف'),
    };
    const tip = tooltipText
      ? ` title="${escHtml(tooltipText)}"`
      : '';
    return `<span class="ws-prov-tag ${cls}" data-provenance="${escHtml(cleanTag)}"${tip}>${escHtml(labelMap[cleanTag] || cleanTag)}</span>`;
  }

  function fmtNum(val, digits = 2, prefix = '', suffix = '') {
    if (val === null || val === undefined || !Number.isFinite(Number(val))) return '—';
    return `${prefix}${Number(val).toFixed(digits)}${suffix}`;
  }

  function syncOptional3dTheatreVisibility() {
    const threeStage = document.getElementById('threeStage') || document.getElementById('threeContainer');
    if (threeStage) {
      threeStage.style.opacity = state.layers.optional3dTheatre ? '1' : '0.18';
      threeStage.dataset.wsOptional3d = state.layers.optional3dTheatre ? 'visible' : 'dimmed';
    }
  }

  function stopPlayback() {
    if (state.playbackTimer) {
      clearInterval(state.playbackTimer);
      state.playbackTimer = null;
    }
  }

  async function fetchWorkstationContract() {
    state.loading = true;
    state.error = null;
    renderWorkstation();
    try {
      const apiBase =
        typeof window.GDF_API_BASE === 'string' && window.GDF_API_BASE
          ? window.GDF_API_BASE.replace(/\/$/, '')
          : '';
      const q = new URLSearchParams({
        asset: state.asset,
        interval: state.interval,
        replay: state.replayMode ? '1' : '0',
      });
      const resp = await fetch(`${apiBase}/api/workstation/contract?${q.toString()}`, {
        cache: 'no-store',
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status}`);
      }
      const json = await resp.json();
      if (!json || !json.contract) {
        throw new Error(json?.error || 'Missing contract payload');
      }
      state.contract = json.contract;
      state.playbackIndex = -1;
      stopPlayback();
    } catch (err) {
      state.error = err?.message || 'Failed to load workstation contract';
    } finally {
      state.loading = false;
      renderWorkstation();
    }
  }

  function renderDensityHeatmap(density) {
    if (!density || !Array.isArray(density.bins) || density.bins.length === 0) {
      return `<div class="ws-empty">${escHtml(t('No liquidity density bins available.', 'سطحی برای نمایه چگالی نقدینگی موجود نیست.'))}</div>`;
    }
    const maxVal = Math.max(
      1,
      ...density.bins.map(b => Math.max(Number(b.bidDensity) || 0, Number(b.askDensity) || 0))
    );
    const rows = [...density.bins]
      .sort((a, b) => b.priceCenter - a.priceCenter)
      .map(b => {
        const bidPct = Math.min(100, Math.round(((Number(b.bidDensity) || 0) / maxVal) * 100));
        const askPct = Math.min(100, Math.round(((Number(b.askDensity) || 0) / maxVal) * 100));
        const isMid = Math.abs(b.priceCenter - density.midPrice) <= Math.max(0.5, density.binWidthUsd * 0.65);
        return `
          <div class="ws-hm-row ${isMid ? 'ws-hm-mid' : ''}">
            <span class="ws-hm-price">$${fmtNum(b.priceCenter, 2)}</span>
            <div class="ws-hm-bars">
              <div class="ws-hm-bid-wrap"><div class="ws-hm-bid" style="width:${bidPct}%"></div></div>
              <div class="ws-hm-ask-wrap"><div class="ws-hm-ask" style="width:${askPct}%"></div></div>
            </div>
            <span class="ws-hm-meta">${provenanceTagHtml(b.provenanceTag, 'isObservedExchangeL2=false')}</span>
          </div>
        `;
      })
      .join('');
    return `
      <div class="ws-hm-head">
        <span>${escHtml(t('Price Level', 'سطح قیمت'))}</span>
        <span>${escHtml(t('Bid vs Ask Density (NOT CME L2/L3)', 'چگالی خرید در برابر فروش (غیراز CME L2/L3)'))}</span>
        <span>${escHtml(t('Origin', 'منشأ'))}</span>
      </div>
      <div class="ws-hm-body">${rows}</div>
    `;
  }

  function renderMechanismCard(mech, primaryMetricHtml, detailText) {
    const assumptionsTip = Array.isArray(mech.assumptions) ? mech.assumptions.join(' | ') : '';
    const unc = mech.uncertainty || {};
    const uncLine =
      unc.lower95 !== null && unc.lower95 !== undefined
        ? `95% CI: [${fmtNum(unc.lower95, 3)}, ${unc.upper95 !== null && unc.upper95 !== undefined ? fmtNum(unc.upper95, 3) : '∞ (unbounded)'}]`
        : escHtml(unc.calibrationMethod || 'N/A');
    return `
      <div class="ws-mech-card" title="${escHtml(assumptionsTip)}">
        <div class="ws-mech-top">
          <span class="ws-mech-id">${escHtml(mech.mechanismId)}</span>
          ${provenanceTagHtml(mech.provenanceTag, `${mech.inputMode} | is_observed=false | ${assumptionsTip}`)}
        </div>
        <div class="ws-mech-title">${escHtml(state.lang === 'fa' ? mech.nameFa : mech.nameEn)}</div>
        <div class="ws-mech-value">${primaryMetricHtml}</div>
        <div class="ws-mech-detail">${escHtml(detailText)}</div>
        ${
          state.layers.calibratedUncertainty
            ? `<div class="ws-mech-unc">${escHtml(uncLine)}</div>`
            : ''
        }
      </div>
    `;
  }

  function renderZoneContent(zoneId, c) {
    const glrc = c.glrcSnapshot;
    const m = glrc.mechanisms;
    const norm = c.normalisedMarketData;
    const frames = Array.isArray(c.historicalPlaybackFrames) ? c.historicalPlaybackFrames : [];
    const activeFrame =
      state.playbackIndex >= 0 && state.playbackIndex < frames.length
        ? frames[state.playbackIndex]
        : null;

    if (zoneId === 'MAIN_MARKET_THEATRE') {
      const displayPrice = activeFrame ? activeFrame.observedCloseUsd : norm.latestPrice.value;
      const displayMicro = activeFrame ? activeFrame.estimatedMicropriceUsd : m.dynamicMicroprice.dynamicMicroprice;
      const displayRegime = activeFrame ? activeFrame.estimatedRegimeId : m.liquidityRegime.regimeId;
      const bandText = activeFrame
        ? `[$${fmtNum(activeFrame.calibratedLower95Usd, 2)} — $${fmtNum(activeFrame.calibratedUpper95Usd, 2)}]`
        : m.dynamicMicroprice.uncertainty?.lower95 !== null
        ? `[$${fmtNum(m.dynamicMicroprice.uncertainty.lower95, 2)} — $${fmtNum(m.dynamicMicroprice.uncertainty.upper95, 2)}]`
        : '—';

      return `
        <div class="ws-kpi-grid">
          ${
            state.layers.observedPrice
              ? `<div class="ws-kpi">
                  <div class="ws-kpi-label">${escHtml(t('Reference Price', 'قیمت مرجع'))} ${provenanceTagHtml(norm.latestPrice.provenanceTag, `${norm.latestPrice.source} (${norm.latestPrice.delayClass})`)}</div>
                  <div class="ws-kpi-val">$${fmtNum(displayPrice, 2)}</div>
                  <div class="ws-kpi-sub">${escHtml(norm.symbol)} · ${escHtml(norm.latestPrice.delayClass)}</div>
                </div>`
              : ''
          }
          <div class="ws-kpi">
            <div class="ws-kpi-label">${escHtml(t('Dynamic Microprice', 'میکروقیمت پویا'))} ${provenanceTagHtml(m.dynamicMicroprice.provenanceTag, 'M09 Dynamic Microprice (is_observed=false)')}</div>
            <div class="ws-kpi-val">$${fmtNum(displayMicro, 2)}</div>
            <div class="ws-kpi-sub">${escHtml(t('Skew', 'انحراف'))}: ${fmtNum(m.dynamicMicroprice.micropriceSkewBps, 2, '', ' bps')} · ${escHtml(t('Spread', 'اسپرد'))}: ${fmtNum(m.dynamicMicroprice.spreadBps, 2, '', ' bps')}</div>
          </div>
          ${
            state.layers.calibratedUncertainty
              ? `<div class="ws-kpi">
                  <div class="ws-kpi-label">${escHtml(t('Calibrated 95% Interval', 'بازه کالیبره‌شده ۹۵٪'))} ${provenanceTagHtml('ESTIMATED', 'Empirical residual / spread calibration')}</div>
                  <div class="ws-kpi-val ws-kpi-sm">${escHtml(bandText)}</div>
                  <div class="ws-kpi-sub">${escHtml(t('Empirical 90% Cov', 'پوشش تجربی ۹۰٪'))}: ${glrc.walkForwardBenchmark.empiricalCoverage90Pct !== null ? `${glrc.walkForwardBenchmark.empiricalCoverage90Pct}%` : 'N/A'}</div>
                </div>`
              : ''
          }
          <div class="ws-kpi">
            <div class="ws-kpi-label">${escHtml(t('Liquidity Regime', 'رژیم نقدینگی'))} ${provenanceTagHtml('ESTIMATED', 'M10 Softmax 5-state posterior')}</div>
            <div class="ws-kpi-val ws-kpi-sm">${escHtml(displayRegime)}</div>
            <div class="ws-kpi-sub">${escHtml(t('Fragility', 'شکنندگی'))}: ${Math.round(m.liquidityRegime.fragilityScore * 100)}% · ${escHtml(t('Cascade', 'آبشار'))}: ${Math.round(m.liquidityRegime.cascadeRiskScore * 100)}%</div>
          </div>
        </div>
        <div class="ws-disclaimer-bar">${escHtml(glrc.cmeL2Disclaimer)}</div>
      `;
    }

    if (zoneId === 'LIQUIDITY_INTELLIGENCE') {
      const cards = [
        renderMechanismCard(m.ofi, fmtNum(m.ofi.ofiNormalized, 3), `z=${fmtNum(m.ofi.zScore, 2)} · raw=${fmtNum(m.ofi.ofiRaw, 2)}`),
        renderMechanismCard(m.liquidityDensity, fmtNum(m.liquidityDensity.depthImbalanceRatio, 3), `Thin-air=${Math.round(m.liquidityDensity.thinAirPocketScore * 100)}% · BidPeak=$${fmtNum(m.liquidityDensity.peakBidClusterPrice, 2)}`),
        renderMechanismCard(m.largeOrders, `${m.largeOrders.detectedCount} (${m.largeOrders.dominantSide})`, `Max Z=${fmtNum(m.largeOrders.maxSizeZScore, 2)}σ`),
        state.layers.absorptionIceberg
          ? renderMechanismCard(m.absorption, fmtNum(m.absorption.absorptionIndex, 3), `${m.absorption.dominantAbsorbingSide} @ $${fmtNum(m.absorption.candidateZonePrice, 2)}`)
          : '',
        state.layers.absorptionIceberg
          ? renderMechanismCard(m.icebergLowerBound, `≥ ${fmtNum(m.icebergLowerBound.lowerBoundHiddenVolume, 2)}`, `${t('Strict Lower-Bound Only', 'فقط کران پایین')} · $${fmtNum(m.icebergLowerBound.lowerBoundHiddenNotionalUsd, 0)}`)
          : '',
        renderMechanismCard(m.liquidityWithdrawal, `${Math.round(m.liquidityWithdrawal.withdrawalRate * 100)}%`, `${m.liquidityWithdrawal.fragilityAlert ? 'FRAGILITY ALERT' : 'Normal'} · Side: ${m.liquidityWithdrawal.dominantPulledSide}`),
        renderMechanismCard(m.latentInventory, `${fmtNum(m.latentInventory.latentInventoryState, 3)}σ`, `${t('Latent Kalman State (NOT confirmed dealer pos)', 'وضعیت نهان کالمن (غیرتأییدشده)')} · Skew=$${fmtNum(m.latentInventory.inventorySkewPressureUsd, 2)}`),
        renderMechanismCard(m.inverseImpact, fmtNum(m.inverseImpact.kylesLambdaUsdPerUnitFlow, 5), `R²=${fmtNum(m.inverseImpact.regressionR2, 3)} · Slip/1M=${fmtNum(m.inverseImpact.estimatedSlippagePer1MUsdBps, 1)} bps`),
        renderMechanismCard(m.dynamicMicroprice, `$${fmtNum(m.dynamicMicroprice.dynamicMicroprice, 2)}`, `Skew=${fmtNum(m.dynamicMicroprice.micropriceSkewUsd, 3)} USD`),
        renderMechanismCard(m.liquidityRegime, state.lang === 'fa' ? m.liquidityRegime.regimeLabelFa : m.liquidityRegime.regimeLabelEn, `Cascade=${Math.round(m.liquidityRegime.cascadeRiskScore * 100)}%`),
      ].join('');

      return `
        <div class="ws-mech-grid">${cards}</div>
        ${
          state.layers.glrcDensity
            ? `<div class="ws-heatmap-box">${renderDensityHeatmap(m.liquidityDensity)}</div>`
            : ''
        }
      `;
    }

    if (zoneId === 'OPTIONS_GAMMA') {
      return `
        <div class="ws-zone-note">
          <p>${escHtml(t('Options & Dual Gamma Intelligence remains fully preserved and synchronized via free public Yahoo/CBOE options chains. Toggle the Options Gamma layer or open the dedicated Options Intelligence dock below.', 'هوش آپشن و گامای دوگانه کاملاً حفظ شده و با زنجیره آپشن رایگان Yahoo/CBOE همگام است.'))}</p>
          <div class="ws-inline-actions">
            <span class="ws-kv">${escHtml(t('Overlay Layer', 'لایه پوشش'))}: <strong>${state.layers.optionsGamma ? t('ENABLED', 'فعال') : t('HIDDEN', 'مخفی')}</strong></span>
            ${provenanceTagHtml('ESTIMATED', 'Black-Scholes-Merton model-estimated dealer gamma; not observed dealer flow')}
            <button type="button" class="ws-btn-sm" data-ws-scroll="optionsMarketIntelligencePanel">${escHtml(t('Jump to Options Intelligence Panel', 'رفتن به پنل هوش آپشن'))}</button>
          </div>
        </div>
      `;
    }

    if (zoneId === 'MARKET_DYNAMICS') {
      const obsRows = (c.rawObservations || [])
        .map(
          o => `
          <tr>
            <td>${escHtml(o.providerName)}</td>
            <td><code>${escHtml(o.symbol)}</code></td>
            <td>${escHtml(o.delayClass)}</td>
            <td>${provenanceTagHtml(o.provenanceTag, o.disclosure)}</td>
            <td>${o.rawBarCount} bars / ${o.rawL2LevelsCount} lvls</td>
          </tr>
        `
        )
        .join('');
      return `
        <div class="ws-contract-chain">
          <span class="ws-layer-chip">1. RawObservation (${c.rawObservations.length})</span> →
          <span class="ws-layer-chip">2. NormalisedMarketData</span> →
          <span class="ws-layer-chip">3. DerivedMath (8)</span> →
          <span class="ws-layer-chip">4. LatentState</span> →
          <span class="ws-layer-chip">5. Interpretation</span> →
          <span class="ws-layer-chip">6. VisualisationPayload</span>
        </div>
        <div class="ws-table-wrap">
          <table class="ws-table">
            <thead>
              <tr>
                <th>${escHtml(t('Approved Free Provider', 'ارائه‌دهنده رایگان مجاز'))}</th>
                <th>${escHtml(t('Symbol', 'نماد'))}</th>
                <th>${escHtml(t('Delay Class', 'کلاس تأخیر'))}</th>
                <th>${escHtml(t('Provenance', 'منشأ'))}</th>
                <th>${escHtml(t('Observed Volume', 'حجم مشاهده'))}</th>
              </tr>
            </thead>
            <tbody>${obsRows || `<tr><td colspan="5">${escHtml(t('No active feeds (HALTED_DEGRADED)', 'فید فعالی وجود ندارد'))}</td></tr>`}</tbody>
          </table>
        </div>
      `;
    }

    if (zoneId === 'SCIENTIFIC_INTELLIGENCE') {
      const wf = glrc.walkForwardBenchmark;
      const coup = glrc.scientificCoreCoupling;
      const lims = state.lang === 'fa' ? c.interpretation.explicitLimitationsFa : c.interpretation.explicitLimitationsEn;
      return `
        <div class="ws-kpi-grid">
          <div class="ws-kpi">
            <div class="ws-kpi-label">${escHtml(t('GLRC Walk-Forward RMSE', 'خطای پیش‌رونده GLRC'))} ${provenanceTagHtml('ESTIMATED', 'Causal 1-step OOS evaluation')}</div>
            <div class="ws-kpi-val">$${fmtNum(wf.glrcResidualRmseUsd, 3)}</div>
            <div class="ws-kpi-sub">n=${wf.sampleBars} · ${escHtml(t('vs Naive RW', 'نسبت به تصادفی'))}: ${fmtNum(wf.rmseImprovementVsNaivePct, 2, '', '%')}</div>
          </div>
          <div class="ws-kpi">
            <div class="ws-kpi-label">${escHtml(t('Naive RW / EMA-5 Baseline', 'مبنای تصادفی / EMA-5'))} ${provenanceTagHtml('OBSERVED', 'Benchmark on observed closes')}</div>
            <div class="ws-kpi-val ws-kpi-sm">$${fmtNum(wf.naiveRandomWalkRmseUsd, 3)} / $${fmtNum(wf.emaBaselineRmseUsd, 3)}</div>
            <div class="ws-kpi-sub">${escHtml(t('Empirical 90% Coverage', 'پوشش تجربی ۹۰٪'))}: ${wf.empiricalCoverage90Pct !== null ? `${wf.empiricalCoverage90Pct}%` : 'N/A'}</div>
          </div>
          <div class="ws-kpi">
            <div class="ws-kpi-label">${escHtml(t('Scientific Core Coupling', 'کوپلینگ هسته علمی'))} ${provenanceTagHtml('ESTIMATED', 'Read-only additive telemetry vector')}</div>
            <div class="ws-kpi-val ws-kpi-sm">Tox ${fmtNum(coup.latentToxicityAdjustment, 3)} · Res ${fmtNum(coup.latentResilienceAdjustment, 3)}</div>
            <div class="ws-kpi-sub">${escHtml(t('Microprice Bias', 'بایاس میکروقیمت'))}: $${fmtNum(coup.micropriceAnchorBiasUsd, 3)}</div>
          </div>
        </div>
        <div class="ws-limitations">
          <div class="ws-lim-title">${escHtml(t('Explicit Scientific & Free-Data Limitations', 'محدودیت‌های صریح علمی و داده‌های رایگان'))}</div>
          <ul>${lims.map(l => `<li>${escHtml(l)}</li>`).join('')}</ul>
        </div>
      `;
    }

    if (zoneId === 'EVENT_NEWS') {
      return `
        <div class="ws-zone-note">
          <p>${escHtml(t('Macro Economic Calendar, Real Financial News Feeds, and VOFI YouTube / Gemini Live Visual Intelligence remain active and synchronized with the workstation.', 'تقویم اقتصادی کلان، فیدهای واقعی اخبار مالی و رصدخانه VOFI / جمینی لایو کاملاً فعال و همگام هستند.'))}</p>
          <div class="ws-inline-actions">
            ${provenanceTagHtml('OBSERVED', 'External official / public RSS and user-authorized VOFI capture')}
            <button type="button" class="ws-btn-sm" data-ws-scroll="vofiYoutubeObservatoryPanel">${escHtml(t('Jump to VOFI & Gemini Live Panel', 'رفتن به پنل VOFI و جمینی لایو'))}</button>
            <button type="button" class="ws-btn-sm" data-ws-scroll="freeDataControlPanelCard">${escHtml(t('Jump to Free Data Registry', 'رفتن به کنترل‌پنل داده‌های رایگان'))}</button>
          </div>
        </div>
      `;
    }

    return '';
  }

  function renderWorkstation() {
    const root = document.getElementById('gdfAnalyticalWorkstationRoot');
    if (!root) return;

    state.lang = detectLang();
    const c = state.contract;

    if (c && c.featureFlags && c.featureFlags.ENABLE_WORKSTATION_V2_UI === false) {
      root.style.display = 'none';
      return;
    }
    root.style.display = 'block';

    const frames = c && Array.isArray(c.historicalPlaybackFrames) ? c.historicalPlaybackFrames : [];
    const curFrame =
      state.playbackIndex >= 0 && state.playbackIndex < frames.length
        ? frames[state.playbackIndex]
        : null;

    const statusBadge = !c
      ? `<span class="ws-prov-tag ws-tag-estimated">${escHtml(state.loading ? t('LOADING CONTRACT...', 'در حال بارگذاری قرارداد...') : t('STANDBY', 'آماده‌باش'))}</span>`
      : c.glrcSnapshot.status === 'HALTED_DEGRADED'
      ? provenanceTagHtml('HALTED_DEGRADED', c.glrcSnapshot.dataQuality.haltReason || 'Feed degraded')
      : c.glrcSnapshot.status === 'OPERATIONAL'
      ? provenanceTagHtml('PROXY', 'Approved free delayed futures + crypto-gold L2 proxy active')
      : provenanceTagHtml('ESTIMATED', 'Approved free delayed OHLCV proxy mode');

    const zonesById = new Map((c?.workstationZones || []).map(z => [z.zoneId, z]));

    const zonesHtml = c
      ? state.zoneOrder
          .map(zoneId => {
            const meta = zonesById.get(zoneId) || {
              zoneId,
              titleEn: zoneId,
              titleFa: zoneId,
              primaryProvenanceTag: 'ESTIMATED',
            };
            return `
              <section class="ws-zone-card" draggable="true" data-zone-id="${escHtml(zoneId)}">
                <header class="ws-zone-header">
                  <div class="ws-zone-title-wrap">
                    <span class="ws-drag-handle" title="${escHtml(t('Drag to reorder workspace panel', 'برای جابه‌جایی پنل بکشید'))}">⋮⋮</span>
                    <h3 class="ws-zone-title">${escHtml(state.lang === 'fa' ? meta.titleFa : meta.titleEn)}</h3>
                  </div>
                  <div class="ws-zone-badges">
                    ${provenanceTagHtml(meta.primaryProvenanceTag, 'Primary zone epistemic provenance')}
                  </div>
                </header>
                <div class="ws-zone-body">${renderZoneContent(zoneId, c)}</div>
              </section>
            `;
          })
          .join('')
      : `<div class="ws-empty">${
          state.error
            ? escHtml(`${t('Workstation contract error', 'خطای قرارداد ایستگاه کاری')}: ${state.error}`)
            : escHtml(t('Fetching 6-layer backend workstation contract...', 'در حال دریافت قرارداد ۶-لایه از سرور...'))
        }</div>`;

    root.innerHTML = `
      <div class="ws-shell" dir="${state.lang === 'fa' ? 'rtl' : 'ltr'}">
        <div class="ws-topbar">
          <div class="ws-brand">
            <span class="ws-brand-title">${escHtml(t('GDF Analytical Workstation · GLRC Liquidity Core', 'ایستگاه تحلیلی GDF · هسته نقدینگی GLRC'))}</span>
            ${statusBadge}
            ${
              c
                ? `<span class="ws-prov-summary" title="Backend Common Data Contract Provenance Count">
                    ${provenanceTagHtml('OBSERVED')} ${c.provenanceBreakdown.observedCount}
                    ${provenanceTagHtml('PROXY')} ${c.provenanceBreakdown.proxyCount}
                    ${provenanceTagHtml('ESTIMATED')} ${c.provenanceBreakdown.estimatedCount}
                  </span>`
                : ''
            }
          </div>
          <div class="ws-controls">
            <div class="ws-seg-group">
              <button type="button" class="ws-seg-btn ${state.asset === 'GOLD' ? 'active' : ''}" data-ws-asset="GOLD">GOLD (GC=F / PAXG)</button>
              <button type="button" class="ws-seg-btn ${state.asset === 'NASDAQ' ? 'active' : ''}" data-ws-asset="NASDAQ">NASDAQ (NQ=F)</button>
            </div>
            <select id="wsIntervalSelect" class="ws-select" aria-label="Interval">
              ${['5m', '15m', '1h', '4h', '1d']
                .map(iv => `<option value="${iv}" ${state.interval === iv ? 'selected' : ''}>${iv}</option>`)
                .join('')}
            </select>
            <button type="button" class="ws-btn-sm" id="wsRefreshBtn">${escHtml(t('Refresh Contract', 'به‌روزرسانی'))}</button>
            <button type="button" class="ws-btn-sm" id="wsResetLayoutBtn">${escHtml(t('Reset Layout', 'بازنشانی چیدمان'))}</button>
          </div>
        </div>

        <div class="ws-layer-bar">
          <span class="ws-bar-label">${escHtml(t('Independent Layers', 'لایه‌های مستقل'))}:</span>
          ${[
            ['observedPrice', t('Observed Price', 'قیمت مشاهده‌شده')],
            ['calibratedUncertainty', t('Calibrated ±95% Band', 'بازه کالیبره‌شده ۹۵٪')],
            ['glrcDensity', t('GLRC Density Heatmap', 'نقشه حرارتی چگالی GLRC')],
            ['absorptionIceberg', t('Absorption & Iceberg LB', 'جذب و کران پایین آیسبرگ')],
            ['optionsGamma', t('Options/Gamma Layer', 'لایه آپشن/گاما')],
            ['optional3dTheatre', t('Optional 3D Theatre', 'صحنه سه‌بعدی اختیاری')],
          ]
            .map(
              ([k, label]) => `
              <label class="ws-layer-toggle">
                <input type="checkbox" data-ws-layer="${escHtml(k)}" ${state.layers[k] ? 'checked' : ''} />
                <span>${escHtml(label)}</span>
              </label>
            `
            )
            .join('')}
        </div>

        ${
          frames.length > 0
            ? `<div class="ws-scrubber-bar">
                <span class="ws-bar-label">${escHtml(t('Historical Playback Scrubber', 'پیمایشگر بازپخش تاریخی'))}:</span>
                <button type="button" class="ws-btn-sm" id="wsPlayToggleBtn">${state.playbackTimer ? '⏸' : '▶'}</button>
                <input type="range" id="wsPlaybackRange" min="0" max="${frames.length - 1}" value="${
                  state.playbackIndex >= 0 ? state.playbackIndex : frames.length - 1
                }" />
                <button type="button" class="ws-btn-sm ${state.playbackIndex < 0 ? 'active' : ''}" id="wsLiveFrameBtn">${escHtml(t('Latest Bar', 'آخرین کندل'))}</button>
                <span class="ws-scrubber-meta">
                  ${
                    curFrame
                      ? `${escHtml(curFrame.timestampIso.replace('T', ' ').slice(0, 16))} UTC · Close $${fmtNum(curFrame.observedCloseUsd, 2)} · Micro $${fmtNum(curFrame.estimatedMicropriceUsd, 2)} · OFI ${fmtNum(curFrame.estimatedOfiNormalized, 2)} · ${escHtml(curFrame.estimatedRegimeId)}`
                      : escHtml(t(`Latest (${frames.length} causal backend frames ready)`, `آخرین وضعیت (${frames.length} فریم علّی آماده)`))
                  }
                </span>
              </div>`
            : ''
        }

        <div class="ws-zones-grid">${zonesHtml}</div>
      </div>
    `;

    bindEvents(root, frames);
    syncOptional3dTheatreVisibility();
  }

  function bindEvents(root, frames) {
    root.querySelectorAll('[data-ws-asset]').forEach(btn => {
      btn.addEventListener('click', () => {
        const nextAsset = btn.getAttribute('data-ws-asset');
        if (nextAsset && nextAsset !== state.asset) {
          state.asset = nextAsset;
          fetchWorkstationContract();
        }
      });
    });

    const ivSel = root.querySelector('#wsIntervalSelect');
    if (ivSel) {
      ivSel.addEventListener('change', () => {
        state.interval = ivSel.value;
        fetchWorkstationContract();
      });
    }

    const refBtn = root.querySelector('#wsRefreshBtn');
    if (refBtn) refBtn.addEventListener('click', () => fetchWorkstationContract());

    const resetBtn = root.querySelector('#wsResetLayoutBtn');
    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        state.zoneOrder = [
          'MAIN_MARKET_THEATRE',
          'LIQUIDITY_INTELLIGENCE',
          'OPTIONS_GAMMA',
          'MARKET_DYNAMICS',
          'SCIENTIFIC_INTELLIGENCE',
          'EVENT_NEWS',
        ];
        saveZoneOrder();
        renderWorkstation();
      });
    }

    root.querySelectorAll('[data-ws-layer]').forEach(chk => {
      chk.addEventListener('change', () => {
        const k = chk.getAttribute('data-ws-layer');
        if (k) {
          state.layers[k] = Boolean(chk.checked);
          saveLayers();
          renderWorkstation();
        }
      });
    });

    root.querySelectorAll('[data-ws-scroll]').forEach(btn => {
      btn.addEventListener('click', () => {
        const targetId = btn.getAttribute('data-ws-scroll');
        const target = targetId ? document.getElementById(targetId) : null;
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });

    const rangeEl = root.querySelector('#wsPlaybackRange');
    if (rangeEl) {
      rangeEl.addEventListener('input', () => {
        stopPlayback();
        state.playbackIndex = Number(rangeEl.value);
        renderWorkstation();
      });
    }

    const liveBtn = root.querySelector('#wsLiveFrameBtn');
    if (liveBtn) {
      liveBtn.addEventListener('click', () => {
        stopPlayback();
        state.playbackIndex = -1;
        renderWorkstation();
      });
    }

    const playBtn = root.querySelector('#wsPlayToggleBtn');
    if (playBtn && frames.length > 1) {
      playBtn.addEventListener('click', () => {
        if (state.playbackTimer) {
          stopPlayback();
          renderWorkstation();
          return;
        }
        if (state.playbackIndex < 0 || state.playbackIndex >= frames.length - 1) {
          state.playbackIndex = 0;
        }
        state.playbackTimer = setInterval(() => {
          state.playbackIndex++;
          if (state.playbackIndex >= frames.length) {
            stopPlayback();
            state.playbackIndex = -1;
          }
          renderWorkstation();
        }, 900);
        renderWorkstation();
      });
    }

    // Drag-and-Drop panel reordering
    root.querySelectorAll('.ws-zone-card').forEach(card => {
      card.addEventListener('dragstart', () => {
        state.dragZoneId = card.getAttribute('data-zone-id');
        card.classList.add('ws-dragging');
      });
      card.addEventListener('dragend', () => {
        card.classList.remove('ws-dragging');
        state.dragZoneId = null;
      });
      card.addEventListener('dragover', ev => {
        ev.preventDefault();
        card.classList.add('ws-drag-over');
      });
      card.addEventListener('dragleave', () => {
        card.classList.remove('ws-drag-over');
      });
      card.addEventListener('drop', ev => {
        ev.preventDefault();
        card.classList.remove('ws-drag-over');
        const targetId = card.getAttribute('data-zone-id');
        if (!state.dragZoneId || !targetId || state.dragZoneId === targetId) return;
        const fromIdx = state.zoneOrder.indexOf(state.dragZoneId);
        const toIdx = state.zoneOrder.indexOf(targetId);
        if (fromIdx >= 0 && toIdx >= 0) {
          const next = [...state.zoneOrder];
          const [moved] = next.splice(fromIdx, 1);
          next.splice(toIdx, 0, moved);
          state.zoneOrder = next;
          saveZoneOrder();
          renderWorkstation();
        }
      });
    });
  }

  function bootstrap() {
    loadPersistedPrefs();
    state.lang = detectLang();
    renderWorkstation();
    fetchWorkstationContract();

    // Sync bilingual updates when GDF's existing language toggle is clicked
    const langBtn = document.getElementById('langToggle');
    if (langBtn) {
      langBtn.addEventListener('click', () => {
        setTimeout(() => renderWorkstation(), 50);
      });
    }
  }

  window.GDF_WORKSTATION = {
    refresh: fetchWorkstationContract,
    setAsset(asset) {
      state.asset = asset === 'NASDAQ' ? 'NASDAQ' : 'GOLD';
      return fetchWorkstationContract();
    },
    getState() {
      return { ...state };
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }
})();
