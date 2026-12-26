/**
 * @file public/js/hierarchicalMultiAssetPanel.js
 * @description Backend-Contract-Only Renderer for GDF Hierarchical Micro-Macro,
 * 5-Bucket Multi-DTE Greeks, Asset-Specific ORB, Cross-Instrument Basis & Multi-Asset Comparison.
 *
 * CONSTITUTIONAL INVARIANT:
 * This module NEVER recalculates financial values, Greeks, basis spreads, ORB levels,
 * or hierarchical conditioning math. It exclusively fetches and renders typed backend contracts.
 */
(function initHierarchicalMultiAssetPanel() {
  'use strict';

  function escHtml(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtNum(v, digits = 2, prefix = '') {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    const n = Number(v);
    return prefix + n.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }

  function fmtUsdCompact(v) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—';
    const n = Number(v);
    const abs = Math.abs(n);
    const sign = n < 0 ? '-' : '+';
    if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
    return `${sign}$${abs.toFixed(0)}`;
  }

  function buildApiUrl(path) {
    if (typeof window.buildApiUrl === 'function') return window.buildApiUrl(path);
    return path;
  }

  function normalizeUiAsset(raw) {
    const s = String(raw || 'XAUUSD').toUpperCase();
    if (s === 'BTC') return 'BTC';
    if (s === 'US100' || s === 'NASDAQ' || s === 'NDX') return 'US100';
    return 'XAUUSD';
  }

  const state = {
    activeTab: 'HIERARCHICAL', // HIERARCHICAL | MULTI_DTE | ORB | CROSS_ASSET
    orbMinutes: 15,
    btcOrbAnchor: 'NY_0930_ET_CONVENTIONAL',
    snapshot: null,
    comparison: null,
    loading: false,
    error: null,
  };

  function getActiveAsset() {
    if (typeof window.currentAsset === 'string') return normalizeUiAsset(window.currentAsset);
    const q = new URLSearchParams(window.location.search).get('asset');
    return normalizeUiAsset(q || 'XAUUSD');
  }

  function getActiveTimeframe() {
    if (typeof window.currentTimeframe === 'string' && window.currentTimeframe) return window.currentTimeframe;
    return '15m';
  }

  async function refreshHierarchicalSnapshot(force = false) {
    const asset = getActiveAsset();
    const tf = getActiveTimeframe();
    state.loading = true;
    state.error = null;
    render();
    try {
      const url = buildApiUrl(
        `/api/hierarchical/snapshot?asset=${encodeURIComponent(asset)}&timeframe=${encodeURIComponent(tf)}&orbMinutes=${state.orbMinutes}&btcOrbAnchor=${encodeURIComponent(state.btcOrbAnchor)}${force ? '&forceRefresh=1' : ''}`,
      );
      const res = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' });
      const data = await res.json();
      if (!res.ok || !data?.snapshot) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      state.snapshot = data.snapshot;
      window.__gdfHierarchicalSnapshot = data.snapshot;
      if (data.snapshot.layer6Orb) {
        window.__gdfActiveOrbSnapshot = data.snapshot.layer6Orb;
        if (typeof window.drawChart === 'function') {
          try {
            window.drawChart(true);
          } catch (_) {}
        }
      }
    } catch (err) {
      state.error = err?.message || String(err);
    } finally {
      state.loading = false;
      render();
    }
  }

  async function refreshCrossAssetComparison() {
    const tf = getActiveTimeframe();
    state.loading = true;
    state.error = null;
    render();
    try {
      const url = buildApiUrl(`/api/hierarchical/multi-asset-comparison?timeframe=${encodeURIComponent(tf)}`);
      const res = await fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' });
      const data = await res.json();
      if (!res.ok || !data?.comparison) {
        throw new Error(data?.error || `HTTP ${res.status}`);
      }
      state.comparison = data.comparison;
    } catch (err) {
      state.error = err?.message || String(err);
    } finally {
      state.loading = false;
      render();
    }
  }

  function render() {
    const host = document.getElementById('hierarchicalMultiAssetContent');
    const badge = document.getElementById('hierarchicalHeaderStatusPill');
    if (!host) return;

    const snap = state.snapshot;
    if (badge) {
      if (snap) {
        const divState = snap.layer7HierarchicalOutput?.divergenceDiagnostics?.divergenceState || '—';
        const modeShort =
          snap.timeframeDominanceMode === 'MACRO_MULTI_DTE_DOMINANT' ? 'MACRO DOMINANT' : 'MICRO HORIZON-ADJ';
        badge.textContent = `${snap.asset} · ${snap.timeframe} · ${modeShort} · ${divState}`;
      } else {
        badge.textContent = state.loading ? 'LOADING...' : 'CLICK TO INSPECT';
      }
    }

    const tabs = [
      { id: 'HIERARCHICAL', label: '1. Hierarchical Conditioning & Trace' },
      { id: 'MULTI_DTE', label: '2. 5-Bucket Multi-DTE Greeks (M_t)' },
      { id: 'ORB', label: '3. Asset-Specific ORB & Basis' },
      { id: 'CROSS_ASSET', label: '4. Cross-Asset Matrix (XAUUSD · US100 · BTC)' },
    ];

    const controlsHtml = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${tabs
            .map(
              (t) => `<button type="button" data-hier-tab="${escHtml(t.id)}" style="padding:5px 10px;border-radius:5px;border:1px solid ${
                state.activeTab === t.id ? 'rgba(56,189,248,0.8)' : 'rgba(51,65,85,0.85)'
              };background:${
                state.activeTab === t.id ? 'rgba(56,189,248,0.2)' : 'rgba(15,23,42,0.8)'
              };color:${state.activeTab === t.id ? '#e0f2fe' : '#94a3b8'};font-size:10.5px;font-weight:700;cursor:pointer;">${escHtml(t.label)}</button>`,
            )
            .join('')}
        </div>
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
          <label style="font-size:10px;color:#94a3b8;">ORB Window:
            <select id="hierOrbMinutesSelect" style="margin-left:3px;padding:3px 6px;border-radius:4px;border:1px solid #334155;background:#0f172a;color:#f8fafc;font-size:10px;">
              <option value="15" ${state.orbMinutes === 15 ? 'selected' : ''}>15m (Primary)</option>
              <option value="30" ${state.orbMinutes === 30 ? 'selected' : ''}>30m (Alternative)</option>
            </select>
          </label>
          ${
            getActiveAsset() === 'BTC'
              ? `<label style="font-size:10px;color:#94a3b8;">BTC Anchor:
                  <select id="hierBtcOrbAnchorSelect" style="margin-left:3px;padding:3px 6px;border-radius:4px;border:1px solid #334155;background:#0f172a;color:#f8fafc;font-size:10px;">
                    <option value="NY_0930_ET_CONVENTIONAL" ${state.btcOrbAnchor === 'NY_0930_ET_CONVENTIONAL' ? 'selected' : ''}>09:30 ET (Conventional)</option>
                    <option value="UTC_0000_DAILY_RESET" ${state.btcOrbAnchor === 'UTC_0000_DAILY_RESET' ? 'selected' : ''}>00:00 UTC (Daily Reset)</option>
                  </select>
                </label>`
              : ''
          }
          <button type="button" id="btnHierRefresh" style="padding:5px 10px;border-radius:5px;border:1px solid rgba(16,185,129,0.55);background:rgba(16,185,129,0.16);color:#6ee7b7;font-size:10.5px;font-weight:800;cursor:pointer;">↻ Refresh</button>
        </div>
      </div>
    `;

    let bodyHtml = '';
    if (state.error) {
      bodyHtml = `<div style="padding:10px;border-radius:6px;border:1px solid rgba(244,63,94,0.55);background:rgba(127,29,29,0.25);color:#fecdd3;font-family:monospace;font-size:11px;">Error: ${escHtml(state.error)}</div>`;
    } else if (state.loading && !snap && state.activeTab !== 'CROSS_ASSET') {
      bodyHtml = `<div style="padding:14px;color:#94a3b8;font-size:11.5px;">Computing backend 7-layer Hierarchical Micro–Macro, 5-Bucket Multi-DTE Greeks & ORB contract for ${escHtml(getActiveAsset())}...</div>`;
    } else if (state.activeTab === 'CROSS_ASSET') {
      const comp = state.comparison;
      if (!comp) {
        bodyHtml = `<div style="padding:14px;color:#94a3b8;font-size:11.5px;">${state.loading ? 'Evaluating XAUUSD, US100, and BTC independent models...' : 'Click Refresh to load cross-asset comparison.'}</div>`;
      } else {
        bodyHtml = `
          <div style="font-size:11px;color:#bae6fd;margin-bottom:8px;">${escHtml(comp.crossAssetSummaryEn)}</div>
          <div style="overflow-x:auto;">
            <table style="width:100%;border-collapse:collapse;font-family:monospace;font-size:10.5px;">
              <thead>
                <tr style="border-bottom:1px solid #334155;color:#94a3b8;text-align:left;">
                  <th style="padding:6px;">Asset</th>
                  <th style="padding:6px;">Instrument / Delay</th>
                  <th style="padding:6px;">Price</th>
                  <th style="padding:6px;">Basis %</th>
                  <th style="padding:6px;">Macro M_t / Gamma</th>
                  <th style="padding:6px;">Raw Micro -> Cond X_t</th>
                  <th style="padding:6px;">Divergence</th>
                  <th style="padding:6px;">ORB State</th>
                  <th style="padding:6px;">Action</th>
                </tr>
              </thead>
              <tbody>
                ${comp.assets
                  .map(
                    (a) => `<tr style="border-bottom:1px solid #1e293b;">
                      <td style="padding:6px;font-weight:800;color:#f8fafc;">${escHtml(a.asset)}</td>
                      <td style="padding:6px;color:#cbd5e1;">${escHtml(a.instrumentIdentity)} <span style="color:#64748b;">[${escHtml(a.delayClass)}]</span></td>
                      <td style="padding:6px;color:#f5d76e;">${fmtNum(a.currentPrice, 2, '$')}</td>
                      <td style="padding:6px;color:#94a3b8;">${a.crossInstrumentBasisPct !== null ? `${a.crossInstrumentBasisPct >= 0 ? '+' : ''}${a.crossInstrumentBasisPct.toFixed(3)}%` : '—'}</td>
                      <td style="padding:6px;color:#7dd3fc;">${fmtNum(a.macroBiasScore, 2)} · ${escHtml(a.gammaStabilizationRegime)}</td>
                      <td style="padding:6px;color:#e2e8f0;">${fmtNum(a.rawMicroScore, 2)} → <strong>${fmtNum(a.conditionedScore, 2)}</strong></td>
                      <td style="padding:6px;color:${a.divergenceState === 'STRUCTURAL_DIVERGENCE' ? '#fda4af' : a.divergenceState === 'ALIGNED' ? '#6ee7b7' : '#fde68a'};">${escHtml(a.divergenceState)}</td>
                      <td style="padding:6px;color:#cbd5e1;">${escHtml(a.orbStatus)} / ${escHtml(a.orbBreakoutState)}</td>
                      <td style="padding:6px;"><button type="button" data-hier-switch-asset="${escHtml(a.asset)}" style="padding:3px 8px;border-radius:4px;border:1px solid rgba(56,189,248,0.5);background:rgba(56,189,248,0.14);color:#7dd3fc;font-size:10px;cursor:pointer;">Open Chart</button></td>
                    </tr>`,
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        `;
      }
    } else if (!snap) {
      bodyHtml = `<div style="padding:14px;color:#94a3b8;">Click Refresh to load Hierarchical Micro–Macro snapshot.</div>`;
    } else if (state.activeTab === 'HIERARCHICAL') {
      const h = snap.layer7HierarchicalOutput;
      const div = h.divergenceDiagnostics;
      const mt = snap.layer3MacroMultiDte.macroStateMt;
      const vis = snap.layer5ApprovedVisual;
      const divColor =
        div.divergenceState === 'STRUCTURAL_DIVERGENCE'
          ? '#fda4af'
          : div.divergenceState === 'ALIGNED'
            ? '#6ee7b7'
            : '#fde68a';

      bodyHtml = `
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:8px;margin-bottom:10px;font-family:monospace;font-size:10.5px;">
          <div style="background:#0f172a;border:1px solid #1e293b;border-radius:6px;padding:8px;">
            <div style="font-size:9px;color:#64748b;">TIMEFRAME DOMINANCE</div>
            <div style="color:#7dd3fc;font-weight:800;margin-top:2px;">${escHtml(snap.timeframeDominanceMode)}</div>
            <div style="color:#94a3b8;font-size:9.5px;margin-top:2px;">Macro w=${h.macroWeightInComposite} · Micro w=${h.microWeightInComposite}</div>
          </div>
          <div style="background:#0f172a;border:1px solid #1e293b;border-radius:6px;padding:8px;">
            <div style="font-size:9px;color:#64748b;">MACRO POSITIONING M_t</div>
            <div style="color:#f5d76e;font-weight:800;margin-top:2px;">${mt.macroBiasScore >= 0 ? '+' : ''}${mt.macroBiasScore.toFixed(2)} · ${escHtml(mt.gammaStabilizationRegime)}</div>
            <div style="color:#94a3b8;font-size:9.5px;margin-top:2px;">Conf ${(mt.confidence * 100).toFixed(0)}% · ${escHtml(mt.macroRegimeLabel)}</div>
          </div>
          <div style="background:#0f172a;border:1px solid #1e293b;border-radius:6px;padding:8px;">
            <div style="font-size:9px;color:#64748b;">CONSISTENCY / DIVERGENCE</div>
            <div style="color:${divColor};font-weight:800;margin-top:2px;">${escHtml(div.divergenceState)} (align=${div.alignmentScore})</div>
            <div style="color:#94a3b8;font-size:9.5px;margin-top:2px;">Q=${h.adjustedProcessNoiseQMultiplier}x · R=${h.adjustedObservationNoiseRMultiplier}x · Shrink=${(h.appliedShrinkageFactor * 100).toFixed(0)}%</div>
          </div>
          <div style="background:#0f172a;border:1px solid #1e293b;border-radius:6px;padding:8px;">
            <div style="font-size:9px;color:#64748b;">LAYER 5 VISUAL (MANUAL GATE)</div>
            <div style="color:#cbd5e1;font-weight:800;margin-top:2px;">${vis.approvedCount} Approved · ${vis.pendingExcludedCount} Pending Excluded</div>
            <div style="color:#94a3b8;font-size:9.5px;margin-top:2px;">Tag: ${escHtml(vis.dataOriginTag)}</div>
          </div>
        </div>

        <div style="padding:8px 10px;border-radius:6px;border:1px solid rgba(56,189,248,0.3);background:#070d19;color:#e2e8f0;font-size:11px;margin-bottom:10px;line-height:1.45;">
          <strong>Diagnostic:</strong> ${escHtml(div.explanationEn)}
        </div>

        <div style="overflow-x:auto;">
          <table style="width:100%;border-collapse:collapse;font-family:monospace;font-size:10.5px;">
            <thead>
              <tr style="border-bottom:1px solid #334155;color:#94a3b8;text-align:left;">
                <th style="padding:6px;">Conditioned Metric (Raw → Macro Δ → Adjusted)</th>
                <th style="padding:6px;">Raw Micro</th>
                <th style="padding:6px;">Macro Δ</th>
                <th style="padding:6px;">Adjusted Output</th>
                <th style="padding:6px;">Conditioning Mechanism</th>
              </tr>
            </thead>
            <tbody>
              ${h.traceabilityLedger
                .map(
                  (row) => `<tr style="border-bottom:1px solid #1e293b;">
                    <td style="padding:6px;color:#f8fafc;font-weight:700;">${escHtml(row.metricLabel)}</td>
                    <td style="padding:6px;color:#cbd5e1;">${escHtml(row.rawMicroValue)}</td>
                    <td style="padding:6px;color:${row.macroConditioningDelta >= 0 ? '#6ee7b7' : '#fda4af'};">${row.macroConditioningDelta >= 0 ? '+' : ''}${escHtml(row.macroConditioningDelta)}</td>
                    <td style="padding:6px;color:#f5d76e;font-weight:800;">${escHtml(row.adjustedValue)}</td>
                    <td style="padding:6px;color:#94a3b8;">${escHtml(row.conditioningMechanism)}</td>
                  </tr>`,
                )
                .join('')}
            </tbody>
          </table>
        </div>
      `;
    } else if (state.activeTab === 'MULTI_DTE') {
      const l2 = snap.layer2LocalGreeks;
      const l3 = snap.layer3MacroMultiDte;
      const mf = l3.macroStateMt.macroFactors;
      bodyHtml = `
        <div style="font-family:monospace;font-size:10px;color:#94a3b8;margin-bottom:8px;line-height:1.45;">
          <strong>Model:</strong> ${escHtml(l2.modelUsed)} (${escHtml(l2.modelVersion)}) ·
          <strong>Source:</strong> ${escHtml(l2.optionsInstrumentIdentity)} [${escHtml(l2.optionsDelayClass)}] ·
          <strong>Contracts:</strong> ${l2.contractsWithValidIv}/${l2.contractsIngested} valid IV across ${l2.expirationsIngestedCount} expiries ·
          <strong>r:</strong> ${(l2.riskFreeRateAnnual * 100).toFixed(2)}%<br/>
          <strong>Dealer Sign Assumption:</strong> ${escHtml(l2.dealerSignAssumption)}<br/>
          <strong>Macro Factors:</strong> 10Y Real=${mf.tipsRealYield10Y ?? '—'}% · Nominal=${mf.nominalYield10Y ?? '—'}% · DXY=${mf.dxyIndex ?? '—'} · CFTC Dealer Options Net=${mf.cftcDealerOptionsNet ?? '—'}
        </div>
        <div style="overflow-x:auto;">
          <table style="width:100%;border-collapse:collapse;font-family:monospace;font-size:10px;">
            <thead>
              <tr style="border-bottom:1px solid #334155;color:#94a3b8;text-align:left;">
                <th style="padding:5px;">DTE Bucket</th>
                <th style="padding:5px;">Status / Contracts</th>
                <th style="padding:5px;">Net GEX (1%)</th>
                <th style="padding:5px;">Net DEX</th>
                <th style="padding:5px;">Charm/Day</th>
                <th style="padding:5px;">Vanna/1vp</th>
                <th style="padding:5px;">C/P Vol · OI</th>
                <th style="padding:5px;">Vol/OI IV%</th>
                <th style="padding:5px;">0-Gamma Flip</th>
              </tr>
            </thead>
            <tbody>
              ${l3.buckets
                .map(
                  (b) => `<tr style="border-bottom:1px solid #1e293b;">
                    <td style="padding:5px;color:#f8fafc;font-weight:700;">${escHtml(b.label)}</td>
                    <td style="padding:5px;color:${b.status === 'AVAILABLE' ? '#6ee7b7' : '#94a3b8'};">${escHtml(b.status)} (${b.validIvContractCount}/${b.contractCount})</td>
                    <td style="padding:5px;color:${(b.netGammaExposureUsd || 0) >= 0 ? '#6ee7b7' : '#fda4af'};">${fmtUsdCompact(b.netGammaExposureUsd)}</td>
                    <td style="padding:5px;color:#cbd5e1;">${fmtUsdCompact(b.netDeltaExposureUsd)}</td>
                    <td style="padding:5px;color:#cbd5e1;">${fmtUsdCompact(b.netCharmExposureUsdPerDay)}</td>
                    <td style="padding:5px;color:#cbd5e1;">${fmtUsdCompact(b.netVannaExposureUsdPer1VolPt)}</td>
                    <td style="padding:5px;color:#cbd5e1;">${b.callPutVolumeRatio ?? '—'} · ${b.callPutOiRatio ?? '—'}</td>
                    <td style="padding:5px;color:#f5d76e;">${b.volumeWeightedIvPct ?? '—'}% / ${b.oiWeightedIvPct ?? '—'}%</td>
                    <td style="padding:5px;color:#7dd3fc;">${b.approxZeroGammaFlip !== null ? `$${b.approxZeroGammaFlip}${b.approxZeroGammaFlipChartMapped && b.approxZeroGammaFlipChartMapped !== b.approxZeroGammaFlip ? ` (chart≈$${b.approxZeroGammaFlipChartMapped})` : ''}` : '—'}</td>
                  </tr>`,
                )
                .join('')}
            </tbody>
          </table>
        </div>
      `;
    } else if (state.activeTab === 'ORB') {
      const orb = snap.layer6Orb;
      const basis = snap.layer1Market.crossInstrumentBasis;
      bodyHtml = `
        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:10px;font-family:monospace;font-size:10.5px;">
          <div style="background:#0f172a;border:1px solid #1e293b;border-radius:6px;padding:10px;">
            <div style="font-size:10px;font-weight:800;color:#7dd3fc;margin-bottom:5px;">ASSET-SPECIFIC ORB (CURRENT DAY ONLY: ${escHtml(orb.tradingDateIso)})</div>
            <div>Anchor: <strong style="color:#f8fafc;">${escHtml(orb.anchorLabel)} (${escHtml(orb.anchorTimeDisplay)})</strong> · ${orb.windowMinutes}m</div>
            <div>Status: <strong style="color:#f5d76e;">${escHtml(orb.status)}</strong> · Breakout: <strong style="color:#e2e8f0;">${escHtml(orb.mathFeatures.breakoutState)}</strong></div>
            <div style="margin-top:6px;display:flex;gap:10px;flex-wrap:wrap;">
              <span style="color:#10b981;font-weight:800;">━ UPPER: ${fmtNum(orb.orbHigh, 2, '$')}</span>
              <span style="color:#f5d76e;font-weight:800;">⋯ MID: ${fmtNum(orb.orbMidpoint, 2, '$')}</span>
              <span style="color:#ef4444;font-weight:800;">━ LOWER: ${fmtNum(orb.orbLow, 2, '$')}</span>
            </div>
            <div style="margin-top:6px;color:#cbd5e1;font-size:10px;">Dist from Mid: ${orb.mathFeatures.distanceFromMidpointAtr ?? '—'} ATR · Width: ${orb.mathFeatures.orbWidthAtr ?? '—'} ATR · Conviction: ${orb.mathFeatures.breakoutConfirmationScore}</div>
            <div style="margin-top:5px;color:#94a3b8;font-size:10px;">${escHtml(orb.mathFeatures.orbLiquidityInteractionNote)}</div>
            ${
              orb.conventionalDisclosure
                ? `<div style="margin-top:6px;padding:5px 7px;border-radius:4px;border:1px solid rgba(245,158,11,0.5);background:rgba(120,53,15,0.25);color:#fde68a;font-size:9.5px;">${escHtml(orb.conventionalDisclosure)}</div>`
                : ''
            }
          </div>
          <div style="background:#0f172a;border:1px solid #1e293b;border-radius:6px;padding:10px;">
            <div style="font-size:10px;font-weight:800;color:#7dd3fc;margin-bottom:5px;">CROSS-INSTRUMENT BASIS & PROVENANCE (ZERO SILENT MIXING)</div>
            <div>Primary: <strong style="color:#f8fafc;">${escHtml(basis.primaryInstrumentIdentity)}</strong> (${escHtml(basis.primarySymbol)}) = ${fmtNum(basis.primaryPrice, 2, '$')}</div>
            <div>Benchmark: <strong style="color:#cbd5e1;">${escHtml(basis.relatedBenchmarkIdentity || 'N/A')}</strong> (${escHtml(basis.relatedBenchmarkSymbol || '—')}) = ${fmtNum(basis.relatedBenchmarkPrice, 2, '$')}</div>
            <div style="margin-top:6px;color:#f5d76e;">${escHtml(basis.basisFormulaLabel)}</div>
            <div style="margin-top:6px;color:#94a3b8;font-size:10px;">Delay Class: ${escHtml(snap.layer1Market.delayClass)} — ${escHtml(snap.layer1Market.delayDisclosure)}</div>
          </div>
        </div>
      `;
    }

    const diagHtml =
      snap && Array.isArray(snap.failureDiagnostics) && snap.failureDiagnostics.length > 0
        ? `<div style="margin-top:8px;padding:6px 9px;border-radius:5px;border:1px solid rgba(245,158,11,0.35);background:rgba(30,41,59,0.5);font-family:monospace;font-size:9.5px;color:#fde68a;">
            <strong>Diagnostics:</strong> ${snap.failureDiagnostics.map((d) => `[L${d.layer}:${escHtml(d.code)}] ${escHtml(d.message)}`).join(' · ')}
          </div>`
        : '';

    host.innerHTML = controlsHtml + bodyHtml + diagHtml;

    host.querySelectorAll('[data-hier-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeTab = btn.getAttribute('data-hier-tab') || 'HIERARCHICAL';
        if (state.activeTab === 'CROSS_ASSET' && !state.comparison) {
          void refreshCrossAssetComparison();
        } else {
          render();
        }
      });
    });

    host.querySelector('#hierOrbMinutesSelect')?.addEventListener('change', (e) => {
      state.orbMinutes = Number(e.target.value) === 30 ? 30 : 15;
      window.__gdfOrbWindowMinutes = state.orbMinutes;
      void refreshHierarchicalSnapshot(false);
    });

    host.querySelector('#hierBtcOrbAnchorSelect')?.addEventListener('change', (e) => {
      state.btcOrbAnchor = e.target.value === 'UTC_0000_DAILY_RESET' ? 'UTC_0000_DAILY_RESET' : 'NY_0930_ET_CONVENTIONAL';
      window.__gdfBtcOrbAnchorMode = state.btcOrbAnchor;
      void refreshHierarchicalSnapshot(false);
    });

    host.querySelector('#btnHierRefresh')?.addEventListener('click', () => {
      if (state.activeTab === 'CROSS_ASSET') {
        void refreshCrossAssetComparison();
      } else {
        void refreshHierarchicalSnapshot(true);
      }
    });

    host.querySelectorAll('[data-hier-switch-asset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-hier-switch-asset');
        if (typeof window.switchActiveAsset === 'function') {
          window.switchActiveAsset(target === 'XAUUSD' ? 'GOLD' : target);
        }
      });
    });
  }

  window.GDFHierarchicalPanel = {
    refresh: refreshHierarchicalSnapshot,
    refreshComparison: refreshCrossAssetComparison,
    getOrbMinutes: () => state.orbMinutes,
    getBtcOrbAnchor: () => state.btcOrbAnchor,
  };

  document.addEventListener('DOMContentLoaded', () => {
    render();
    const hdr = document.querySelector('[data-panel="panelHierarchicalMultiScale"]');
    if (hdr) {
      hdr.addEventListener('click', () => {
        if (!state.snapshot && !state.loading) {
          void refreshHierarchicalSnapshot(false);
        }
      });
    }
    // Lightweight initial background fetch so current-day ORB lines and badge populate cleanly
    setTimeout(() => {
      if (!state.snapshot && !state.loading) {
        void refreshHierarchicalSnapshot(false);
      }
    }, 1800);
  });
})();
