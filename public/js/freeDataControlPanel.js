/* ============================================================================
 * GDF Panel 15 — Data Sources & Free API Control Panel
 * Includes:
 *   1. Free-Only Market Data Registry & Quota Monitor (all 10 asset categories)
 *   2. Free-Only Gold & Macro Multi-Identity Quorum (strict identity separation)
 *   3. Options Data Health Matrix & Gamma Calculation Provenance Audit
 *
 * Strict UI Honesty Rules:
 *   - NEVER displays a green "LIVE" badge for delayed, EOD, weekly, stale,
 *     disabled, or unavailable feeds.
 *   - Escapes all dynamic content via escHtml().
 * ============================================================================ */
(function initFreeDataControlPanel() {
  const CATEGORIES = [
    { key: 'ALL', label: 'All Sources' },
    { key: 'STOCKS', label: 'Stocks' },
    { key: 'FOREX', label: 'Forex' },
    { key: 'CRYPTO', label: 'Crypto' },
    { key: 'GOLD_COMMODITIES', label: 'Gold & Commodities' },
    { key: 'FUTURES', label: 'Futures' },
    { key: 'OPTIONS', label: 'Options' },
    { key: 'GAMMA', label: 'Gamma' },
    { key: 'BONDS', label: 'Bonds' },
    { key: 'MACROECONOMICS', label: 'Macroeconomics' },
    { key: 'NEWS', label: 'News' },
  ];

  let activeView = 'providers'; // 'providers' | 'gold_quorum' | 'options_health'
  let activeCategory = 'ALL';
  let activeOptInst = 'GLD';
  let cachedControlPanel = null;
  let cachedGoldQuorum = null;
  const cachedOptionsHealth = {};

  function escHtml(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function apiUrl(path) {
    return typeof window.buildApiUrl === 'function' ? window.buildApiUrl(path) : path;
  }

  async function safeGetJson(path, timeoutMs) {
    if (typeof window.gdfSafeFetchJsonApi === 'function') {
      return await window.gdfSafeFetchJsonApi(apiUrl(path), { cache: 'no-store' }, { timeoutMs: timeoutMs || 15000 });
    }
    const res = await fetch(apiUrl(path), { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  }

  // Strictly truthful badge styling: GREEN ONLY for HEALTHY + REAL_TIME_PUBLIC!
  function renderTruthfulDelayBadge(delayClass, connectionHealth) {
    if (connectionHealth === 'DISABLED_POLICY') {
      return '<span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 6px;border-radius:4px;background:rgba(255,61,90,0.16);color:#ff6b81;border:1px solid rgba(255,61,90,0.45);">DISABLED · POLICY</span>';
    }
    if (connectionHealth === 'QUOTA_EXHAUSTED') {
      return '<span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 6px;border-radius:4px;background:rgba(255,145,0,0.16);color:#ffab40;border:1px solid rgba(255,145,0,0.45);">QUOTA EXHAUSTED</span>';
    }
    if (connectionHealth === 'CIRCUIT_OPEN' || connectionHealth === 'DEGRADED') {
      return '<span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 6px;border-radius:4px;background:rgba(255,61,90,0.14);color:#ff8a80;border:1px solid rgba(255,61,90,0.4);">' + escHtml(connectionHealth) + '</span>';
    }
    if (connectionHealth === 'INACTIVE_NO_KEY') {
      return '<span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 6px;border-radius:4px;background:rgba(148,163,184,0.15);color:#94a3b8;border:1px solid rgba(148,163,184,0.35);">INACTIVE (NO FREE KEY)</span>';
    }
    if (delayClass === 'REAL_TIME_PUBLIC' && connectionHealth === 'HEALTHY') {
      return '<span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 6px;border-radius:4px;background:rgba(0,230,118,0.14);color:#00e676;border:1px solid rgba(0,230,118,0.45);">LIVE PUBLIC FREE</span>';
    }
    if (delayClass === 'REAL_TIME_PUBLIC') {
      return '<span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 6px;border-radius:4px;background:rgba(56,189,248,0.14);color:#7dd3fc;border:1px solid rgba(56,189,248,0.4);">PUBLIC FREE · IDLE</span>';
    }
    if (delayClass === 'DELAYED_15M') {
      return '<span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 6px;border-radius:4px;background:rgba(255,179,0,0.14);color:#ffd54f;border:1px solid rgba(255,179,0,0.45);">DELAYED ~15M</span>';
    }
    if (delayClass === 'EOD_DAILY' || delayClass === 'WEEKLY_OFFICIAL' || delayClass === 'HISTORICAL_ONLY') {
      return '<span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 6px;border-radius:4px;background:rgba(167,139,250,0.15);color:#c4b5fd;border:1px solid rgba(167,139,250,0.4);">' + escHtml(delayClass.replace(/_/g, ' ')) + '</span>';
    }
    return '<span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 6px;border-radius:4px;background:rgba(148,163,184,0.15);color:#94a3b8;border:1px solid rgba(148,163,184,0.35);">UNAVAILABLE</span>';
  }

  function renderClassificationPill(cls) {
    const map = {
      'FREE': { bg: 'rgba(16,185,129,0.15)', fg: '#6ee7b7', bd: 'rgba(16,185,129,0.4)' },
      'FREE-TIER': { bg: 'rgba(56,189,248,0.15)', fg: '#7dd3fc', bd: 'rgba(56,189,248,0.4)' },
      'DELAYED-FREE': { bg: 'rgba(245,158,11,0.16)', fg: '#fcd34d', bd: 'rgba(245,158,11,0.45)' },
      'HISTORICAL-FREE': { bg: 'rgba(139,92,246,0.16)', fg: '#c4b5fd', bd: 'rgba(139,92,246,0.45)' },
      'TRIAL-ONLY': { bg: 'rgba(255,61,90,0.16)', fg: '#ff6b81', bd: 'rgba(255,61,90,0.45)' },
      'PAID': { bg: 'rgba(255,61,90,0.22)', fg: '#ff5252', bd: 'rgba(255,61,90,0.6)' },
      'UNKNOWN': { bg: 'rgba(148,163,184,0.18)', fg: '#cbd5e1', bd: 'rgba(148,163,184,0.45)' },
    };
    const st = map[cls] || map['UNKNOWN'];
    return '<span style="font-family:monospace;font-size:10px;font-weight:800;padding:2px 6px;border-radius:4px;background:' + st.bg + ';color:' + st.fg + ';border:1px solid ' + st.bd + ';">' + escHtml(cls) + '</span>';
  }

  function fmtUsd(v) {
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return 'N/A';
    const n = Number(v);
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + n.toLocaleString(undefined, { maximumFractionDigits: 2 });
    return '$' + n.toFixed(2);
  }

  function renderTabs() {
    const bar = document.getElementById('freeDataTabBar');
    if (!bar) return;
    const views = [
      { id: 'providers', label: '🛡️ Provider Registry & Quotas' },
      { id: 'gold_quorum', label: '🥇 Free Gold Multi-Identity Quorum' },
      { id: 'options_health', label: '📊 Options Data Health & Gamma Audit' },
    ];
    bar.innerHTML = views
      .map(function (v) {
        const isAct = activeView === v.id;
        return (
          '<button type="button" class="btn" data-fd-view="' +
          escHtml(v.id) +
          '" style="font-size:11px;padding:6px 12px;border-color:' +
          (isAct ? 'rgba(0,230,118,0.75)' : 'rgba(71,85,105,0.55)') +
          ';background:' +
          (isAct ? 'rgba(0,230,118,0.14)' : 'rgba(15,23,42,0.7)') +
          ';color:' +
          (isAct ? '#6ee7b7' : '#cbd5e1') +
          ';font-weight:' +
          (isAct ? '800' : '600') +
          ';">' +
          escHtml(v.label) +
          '</button>'
        );
      })
      .join('');
  }

  function renderProvidersView(area) {
    if (!cachedControlPanel) {
      area.innerHTML = '<div style="padding:12px;color:#94a3b8;font-family:monospace;">Loading Free-Only Market Data Registry...</div>';
      return;
    }
    const cp = cachedControlPanel;
    const s = cp.summary || {};
    const pol = cp.policy || {};

    const policyBanner =
      '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:8px;margin-bottom:12px;padding:10px 12px;border-radius:8px;background:rgba(6,18,32,0.88);border:1px solid rgba(16,185,129,0.4);">' +
      '<div><div style="font-size:9px;color:#94a3b8;font-weight:800;">FREE-ONLY POLICY LOCK</div><div style="font-family:monospace;font-size:11px;font-weight:800;color:#6ee7b7;">FREE_ONLY_MODE = ' + escHtml(String(pol.FREE_ONLY_MODE)) + '</div><div style="font-size:10px;color:#94a3b8;">ALLOW_PAID_APIS=' + escHtml(String(pol.ALLOW_PAID_APIS)) + ' · FALLBACKS=' + escHtml(String(pol.ALLOW_PAID_FALLBACKS)) + '</div></div>' +
      '<div><div style="font-size:9px;color:#94a3b8;font-weight:800;">AUTHORIZED FREE PROVIDERS</div><div style="font-family:monospace;font-size:13px;font-weight:800;color:#7dd3fc;">' + escHtml(s.authorizedActiveCount) + ' Active · ' + escHtml(s.authorizedKeyRequiredInactiveCount) + ' Key-Optional</div><div style="font-size:10px;color:#94a3b8;">Healthy Observed: ' + escHtml(s.healthyActiveCount) + ' · Cache Keys: ' + escHtml(s.sharedCacheEntriesCount) + '</div></div>' +
      '<div><div style="font-size:9px;color:#94a3b8;font-weight:800;">BLOCKED PAID / TRIAL / UNKNOWN</div><div style="font-family:monospace;font-size:13px;font-weight:800;color:#ff8a80;">' + escHtml((s.blockedPaidCount || 0) + (s.blockedTrialCount || 0) + (s.blockedUnknownCount || 0)) + ' Disabled</div><div style="font-size:10px;color:#94a3b8;">Runtime Policy Blocks: ' + escHtml(s.totalGlobalPolicyBlocks) + ' · Zero Synthetic Data</div></div>' +
      '</div>';

    const catBar =
      '<div style="display:flex;gap:5px;flex-wrap:wrap;margin-bottom:10px;" id="freeDataCatBar">' +
      CATEGORIES.map(function (c) {
        const isAct = activeCategory === c.key;
        return (
          '<button type="button" data-fd-cat="' +
          escHtml(c.key) +
          '" style="cursor:pointer;font-family:monospace;font-size:10px;padding:4px 8px;border-radius:5px;border:1px solid ' +
          (isAct ? 'rgba(56,189,248,0.8)' : 'rgba(71,85,105,0.5)') +
          ';background:' +
          (isAct ? 'rgba(56,189,248,0.18)' : 'rgba(15,23,42,0.6)') +
          ';color:' +
          (isAct ? '#7dd3fc' : '#cbd5e1') +
          ';font-weight:' +
          (isAct ? '800' : '600') +
          ';">' +
          escHtml(c.label) +
          '</button>'
        );
      }).join('') +
      '</div>';

    const rows = (cp.providers || [])
      .map(function (p) {
        const quotaPct = p.quotaLimitDay > 0 ? Math.min(100, Math.round((p.requestsUsedDay / p.quotaLimitDay) * 100)) : 0;
        const cats = (p.categories || []).join(', ');
        const lastTime = p.lastSuccessAtIso ? p.lastSuccessAtIso.replace('T', ' ').slice(0, 19) + 'Z' : 'Not called yet';
        return (
          '<tr>' +
          '<td><b>' + escHtml(p.providerName) + '</b><div style="font-size:9.5px;color:#94a3b8;font-family:monospace;">' + escHtml(p.providerId) + ' · ' + escHtml(cats) + '</div></td>' +
          '<td>' + renderClassificationPill(p.classification) + '<div style="font-size:9px;color:#94a3b8;margin-top:2px;">' + escHtml(p.authorizationStatus) + '</div></td>' +
          '<td>' + renderTruthfulDelayBadge(p.delayClass, p.connectionHealth) + '<div style="font-size:9px;color:#94a3b8;margin-top:2px;">' + escHtml(p.delayDisclosure) + '</div></td>' +
          '<td style="font-family:monospace;font-size:10px;">Min: ' + escHtml(p.requestsUsedMinute) + '/' + escHtml(p.quotaLimitMinute) + '<br/>Day: ' + escHtml(p.requestsUsedDay) + '/' + escHtml(p.quotaLimitDay) + ' (' + escHtml(quotaPct) + '%)<br/><span style="color:#6ee7b7;">Cache hits: ' + escHtml(p.cacheHits) + '</span></td>' +
          '<td style="font-family:monospace;font-size:10px;">' + escHtml(lastTime) + (p.lastHttpStatus ? '<br/>HTTP ' + escHtml(p.lastHttpStatus) + (p.lastLatencyMs !== null ? ' (' + escHtml(p.lastLatencyMs) + 'ms)' : '') : '') + '</td>' +
          '<td style="font-size:10px;color:' + (p.paidEndpointDetectedOrBlocked ? '#ff8a80' : '#cbd5e1') + ';">' + escHtml(p.failureReason || p.auditDispositionNote) + '</td>' +
          '</tr>'
        );
      })
      .join('');

    const wsRows = (cp.websocketFeeds || [])
      .map(function (ws) {
        const stColor = ws.status === 'CONNECTED' ? '#00e676' : ws.status === 'BLOCKED_POLICY' ? '#ff6b81' : '#fcd34d';
        return (
          '<tr><td style="font-family:monospace;">' + escHtml(ws.feedId) + '</td>' +
          '<td style="font-family:monospace;">' + escHtml(ws.instrumentIdentity) + '</td>' +
          '<td>' + renderClassificationPill(ws.classification) + '</td>' +
          '<td style="font-family:monospace;font-weight:800;color:' + stColor + ';">' + escHtml(ws.status) + '</td>' +
          '<td style="font-family:monospace;">' + escHtml(ws.messagesReceived) + '</td>' +
          '<td style="font-family:monospace;font-size:10px;">' + escHtml(ws.url) + '</td></tr>'
        );
      })
      .join('');

    area.innerHTML =
      policyBanner +
      catBar +
      '<div style="overflow-x:auto;"><table class="quant-table" style="width:100%;font-size:11px;">' +
      '<thead><tr><th>Provider &amp; Categories</th><th>Tier / Auth</th><th>Status &amp; Delay Disclosure</th><th>Quota &amp; Cache</th><th>Last Update</th><th>Health / Audit Note</th></tr></thead>' +
      '<tbody>' + (rows || '<tr><td colspan="6" style="color:#94a3b8;">No providers in this category.</td></tr>') + '</tbody>' +
      '</table></div>' +
      '<div style="margin-top:14px;"><div style="font-size:10.5px;font-weight:800;color:#7dd3fc;margin-bottom:6px;">FREE PUBLIC WEBSOCKET STREAMS (POLICY-VALIDATED)</div>' +
      '<div style="overflow-x:auto;"><table class="quant-table" style="width:100%;font-size:10.5px;"><thead><tr><th>Feed ID</th><th>Instrument Identity</th><th>Tier</th><th>State</th><th>Frames</th><th>Endpoint</th></tr></thead><tbody>' + wsRows + '</tbody></table></div></div>';
  }

  function renderGoldQuorumView(area) {
    if (!cachedGoldQuorum) {
      area.innerHTML = '<div style="padding:12px;color:#94a3b8;font-family:monospace;">Fetching Free-Only Multi-Identity Gold &amp; Macro Quorum...</div>';
      return;
    }
    const q = cachedGoldQuorum;
    const sum = q.summary || {};

    const banner =
      '<div style="padding:10px 12px;margin-bottom:10px;border-radius:8px;background:rgba(15,23,42,0.85);border:1px solid rgba(245,215,110,0.4);font-size:11px;">' +
      '<b style="color:#f5d76e;">STRICT MULTI-IDENTITY SEGREGATION ENFORCED:</b> ' +
      'XAU/USD Spot, COMEX GC, COMEX MGC, XAG/USD, COMEX SI, PAXG Token, ICE DXY, FRED Broad USD, US 10Y, US 2Y, 10Y TIPS Real Yield, and Fed Funds are <b>NEVER averaged or blended</b> across identities. ' +
      '<span style="font-family:monospace;color:#7dd3fc;">Available: ' + escHtml(sum.availableCount) + '/' + escHtml(sum.totalInstrumentsTracked) + ' · PAXG Comparable Venues: ' + escHtml(sum.paxgComparableVenuesCount) + ' (Max Discrepancy: ' + escHtml(sum.paxgMaxCrossVenueDiscrepancyBps !== null ? sum.paxgMaxCrossVenueDiscrepancyBps + ' bps' : 'N/A') + ')</span>' +
      '</div>';

    const instRows = (q.instruments || [])
      .map(function (it) {
        const priceStr =
          it.primaryPrice === null
            ? 'DATA_UNAVAILABLE'
            : it.unit === 'USD_PER_OZ'
            ? '$' + Number(it.primaryPrice).toFixed(2)
            : it.unit === 'PERCENT_YIELD'
            ? Number(it.primaryPrice).toFixed(3) + '%'
            : Number(it.primaryPrice).toFixed(3);
        const secStr =
          it.secondaryPrice === null
            ? '—'
            : it.unit === 'USD_PER_OZ'
            ? '$' + Number(it.secondaryPrice).toFixed(2)
            : it.unit === 'PERCENT_YIELD'
            ? Number(it.secondaryPrice).toFixed(3) + '%'
            : Number(it.secondaryPrice).toFixed(3);
        const discStr = it.discrepancyBps !== null ? escHtml(it.discrepancyBps) + ' bps' : 'Single-source';
        const srcTs = it.sourceTimestampIso ? it.sourceTimestampIso.replace('T', ' ').slice(0, 19) + 'Z' : 'N/A';
        return (
          '<tr>' +
          '<td><b>' + escHtml(it.displayName) + '</b><div style="font-family:monospace;font-size:9.5px;color:#94a3b8;">' + escHtml(it.instrumentIdentity) + ' · ' + escHtml(it.provenanceClassification) + '</div></td>' +
          '<td style="font-family:monospace;font-weight:800;color:' + (it.primaryPrice !== null ? '#f5d76e' : '#ff8a80') + ';">' + escHtml(priceStr) + (it.primaryBid && it.primaryAsk ? '<div style="font-size:9.5px;color:#94a3b8;">B:' + escHtml(it.primaryBid) + ' / A:' + escHtml(it.primaryAsk) + '</div>' : '') + '</td>' +
          '<td style="font-size:10px;"><b>' + escHtml(it.primarySource || 'UNAVAILABLE') + '</b>' + (it.secondarySource ? '<div style="color:#94a3b8;">2nd: ' + escHtml(it.secondarySource) + ' (' + escHtml(secStr) + ')</div>' : '') + '</td>' +
          '<td style="font-family:monospace;font-size:10px;">' + discStr + (it.outlierVenuesDetected && it.outlierVenuesDetected.length ? '<div style="color:#ff8a80;">Outlier: ' + escHtml(it.outlierVenuesDetected.join(', ')) + '</div>' : '') + '</td>' +
          '<td>' + renderTruthfulDelayBadge(it.delayClass, it.providerHealth) + '<div style="font-family:monospace;font-size:9.5px;color:#94a3b8;margin-top:2px;">Src: ' + escHtml(srcTs) + ' · Rel: ' + escHtml(it.reliabilityScore) + '</div></td>' +
          '</tr>'
        );
      })
      .join('');

    const basisRows = (q.crossInstrumentBasisDiagnostics || [])
      .map(function (b) {
        return (
          '<tr>' +
          '<td><b>' + escHtml(b.label) + '</b><div style="font-family:monospace;font-size:9.5px;color:#94a3b8;">' + escHtml(b.formula) + '</div></td>' +
          '<td style="font-family:monospace;font-weight:800;color:#7dd3fc;">' + escHtml(b.value !== null ? b.value + ' ' + b.unit : 'UNAVAILABLE') + '</td>' +
          '<td><span style="font-family:monospace;font-size:10px;padding:2px 6px;border-radius:4px;background:rgba(56,189,248,0.14);color:#7dd3fc;border:1px solid rgba(56,189,248,0.35);">' + escHtml(b.provenanceClassification) + '</span></td>' +
          '<td style="font-size:10px;color:#cbd5e1;">' + escHtml(b.note) + '</td>' +
          '</tr>'
        );
      })
      .join('');

    area.innerHTML =
      banner +
      '<div style="overflow-x:auto;"><table class="quant-table" style="width:100%;font-size:11px;">' +
      '<thead><tr><th>Segregated Instrument Identity</th><th>Primary Quote</th><th>Primary &amp; Secondary Free Source</th><th>Discrepancy</th><th>Delay &amp; Health</th></tr></thead>' +
      '<tbody>' + instRows + '</tbody></table></div>' +
      '<div style="margin-top:14px;"><div style="font-size:10.5px;font-weight:800;color:#7dd3fc;margin-bottom:6px;">SEPARATE CROSS-INSTRUMENT BASIS DIAGNOSTICS (CALCULATED_LOCAL — NEVER AVERAGED)</div>' +
      '<div style="overflow-x:auto;"><table class="quant-table" style="width:100%;font-size:10.5px;"><thead><tr><th>Diagnostic Basis</th><th>Computed Value</th><th>Classification</th><th>Methodology Note</th></tr></thead><tbody>' + basisRows + '</tbody></table></div></div>';
  }

  function renderOptionsHealthView(area) {
    const data = cachedOptionsHealth[activeOptInst];
    const selectorHtml =
      '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;">' +
      '<span style="font-size:10.5px;font-weight:800;color:#cbd5e1;">Instrument:</span>' +
      ['GLD', 'QQQ', 'NDX', 'GC', 'NQ']
        .map(function (k) {
          const act = activeOptInst === k;
          return (
            '<button type="button" data-fd-opt="' +
            escHtml(k) +
            '" style="cursor:pointer;font-family:monospace;font-size:10.5px;padding:4px 9px;border-radius:5px;border:1px solid ' +
            (act ? 'rgba(245,215,110,0.8)' : 'rgba(71,85,105,0.5)') +
            ';background:' +
            (act ? 'rgba(245,215,110,0.16)' : 'rgba(15,23,42,0.65)') +
            ';color:' +
            (act ? '#f5d76e' : '#cbd5e1') +
            ';font-weight:' +
            (act ? '800' : '600') +
            ';">' +
            escHtml(k) +
            '</button>'
          );
        })
        .join('') +
      '</div>';

    if (!data) {
      area.innerHTML = selectorHtml + '<div style="padding:12px;color:#94a3b8;font-family:monospace;">Loading Options Data Health &amp; Gamma Audit for ' + escHtml(activeOptInst) + '...</div>';
      return;
    }

    const kl = data.keyLevels || {};
    const health = data.optionsDataHealth || {};
    const cboe = data.cboeMarketContext || {};

    const metricsGrid =
      '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin-bottom:10px;">' +
      '<div style="padding:8px 10px;border-radius:7px;background:rgba(15,23,42,0.85);border:1px solid rgba(56,189,248,0.35);"><div style="font-size:9px;color:#94a3b8;">ZERO GAMMA / FLIP</div><div style="font-family:monospace;font-size:13px;font-weight:800;color:#7dd3fc;">' + escHtml(kl.zeroGammaPrice !== null && kl.zeroGammaPrice !== undefined ? '$' + kl.zeroGammaPrice : 'UNAVAILABLE') + '</div></div>' +
      '<div style="padding:8px 10px;border-radius:7px;background:rgba(15,23,42,0.85);border:1px solid rgba(245,215,110,0.35);"><div style="font-size:9px;color:#94a3b8;">MAX PAIN STRIKE</div><div style="font-family:monospace;font-size:13px;font-weight:800;color:#f5d76e;">' + escHtml(kl.maxPainStrike !== null && kl.maxPainStrike !== undefined ? '$' + kl.maxPainStrike : 'UNAVAILABLE') + '</div></div>' +
      '<div style="padding:8px 10px;border-radius:7px;background:rgba(15,23,42,0.85);border:1px solid rgba(16,185,129,0.35);"><div style="font-size:9px;color:#94a3b8;">CALL / PUT WALL</div><div style="font-family:monospace;font-size:13px;font-weight:800;color:#6ee7b7;">' + escHtml((kl.callWallStrike ? '$' + kl.callWallStrike : 'N/A') + ' / ' + (kl.putWallStrike ? '$' + kl.putWallStrike : 'N/A')) + '</div></div>' +
      '<div style="padding:8px 10px;border-radius:7px;background:rgba(15,23,42,0.85);border:1px solid rgba(167,139,250,0.35);"><div style="font-size:9px;color:#94a3b8;">NET GEX / DEX</div><div style="font-family:monospace;font-size:12px;font-weight:800;color:#c4b5fd;">' + escHtml(fmtUsd(kl.netConventionGexPer1PctUsd)) + ' · DEX ' + escHtml(fmtUsd(kl.netDeltaExposureUsd)) + '</div></div>' +
      '<div style="padding:8px 10px;border-radius:7px;background:rgba(15,23,42,0.85);border:1px solid rgba(245,158,11,0.35);"><div style="font-size:9px;color:#94a3b8;">CBOE EOD VIX &amp; P/C</div><div style="font-family:monospace;font-size:12px;font-weight:800;color:#fcd34d;">VIX ' + escHtml(cboe.vixLastClose !== null && cboe.vixLastClose !== undefined ? cboe.vixLastClose : 'N/A') + ' · P/C ' + escHtml(cboe.totalPutCallRatio !== null && cboe.totalPutCallRatio !== undefined ? cboe.totalPutCallRatio : 'N/A') + '</div></div>' +
      '</div>';

    const warningBox =
      '<div style="padding:9px 11px;margin-bottom:10px;border-radius:7px;background:rgba(255,179,0,0.1);border:1px solid rgba(255,179,0,0.4);font-size:10.5px;color:#fde68a;">' +
      '<div><b>' + escHtml(health.dealerPositioningExplicitWarning || '') + '</b></div>' +
      '<div style="margin-top:4px;color:#cbd5e1;">' + escHtml(health.providerVsLocalSeparationNote || '') + '</div>' +
      '</div>';

    const fieldRows = (health.fields || [])
      .map(function (f) {
        const stColor =
          f.status === 'OBSERVED_RAW'
            ? '#6ee7b7'
            : f.status === 'CALCULATED_LOCALLY'
            ? '#7dd3fc'
            : f.status === 'PARTIAL'
            ? '#fcd34d'
            : '#ff8a80';
        return (
          '<tr>' +
          '<td style="font-family:monospace;font-weight:700;">' + escHtml(f.fieldName) + '</td>' +
          '<td style="font-family:monospace;font-size:10px;">' + escHtml(f.category) + '</td>' +
          '<td style="font-family:monospace;font-weight:800;color:' + stColor + ';">' + escHtml(f.status) + '</td>' +
          '<td style="font-family:monospace;">' + escHtml(f.coveragePct) + '%</td>' +
          '<td style="font-size:10px;">' + escHtml(f.source) + '</td>' +
          '<td style="font-size:10px;color:#cbd5e1;">' + escHtml(f.note) + '</td>' +
          '</tr>'
        );
      })
      .join('');

    const auditRows = (data.calculationAuditMetadata || [])
      .map(function (m) {
        return (
          '<tr>' +
          '<td><b>' + escHtml(m.metricName) + '</b></td>' +
          '<td style="font-family:monospace;font-size:10px;color:#7dd3fc;">' + escHtml(m.formula) + '</td>' +
          '<td style="font-size:10px;">' + escHtml(m.units) + '</td>' +
          '<td style="font-family:monospace;font-size:10px;">' + escHtml(m.provenanceClassification) + '</td>' +
          '<td style="font-size:10px;color:#cbd5e1;">' + escHtml(m.positioningAssumption) + '</td>' +
          '</tr>'
        );
      })
      .join('');

    area.innerHTML =
      selectorHtml +
      metricsGrid +
      warningBox +
      '<div style="font-size:10.5px;font-weight:800;color:#7dd3fc;margin-bottom:6px;">OPTIONS CHAIN FIELD AVAILABILITY MATRIX (' +
      escHtml(health.observedRawFieldsCount) + ' Raw · ' + escHtml(health.locallyCalculatedFieldsCount) + ' Local Calc · ' + escHtml(health.unavailableFieldsCount) + ' Unavailable)</div>' +
      '<div style="overflow-x:auto;margin-bottom:14px;"><table class="quant-table" style="width:100%;font-size:10.5px;"><thead><tr><th>Field</th><th>Category</th><th>Status</th><th>Coverage</th><th>Source</th><th>Detail</th></tr></thead><tbody>' + fieldRows + '</tbody></table></div>' +
      '<div style="font-size:10.5px;font-weight:800;color:#f5d76e;margin-bottom:6px;">GAMMA &amp; OPTIONS CALCULATION AUDIT PROVENANCE (FORMULAS, UNITS, ASSUMPTIONS)</div>' +
      '<div style="overflow-x:auto;"><table class="quant-table" style="width:100%;font-size:10.5px;"><thead><tr><th>Metric</th><th>Formula</th><th>Units</th><th>Provenance</th><th>Positioning Assumption</th></tr></thead><tbody>' + auditRows + '</tbody></table></div>';
  }

  function render() {
    renderTabs();
    const area = document.getElementById('freeDataContentArea');
    if (!area) return;
    if (activeView === 'providers') renderProvidersView(area);
    else if (activeView === 'gold_quorum') renderGoldQuorumView(area);
    else renderOptionsHealthView(area);
  }

  async function loadControlPanel(category) {
    const badge = document.getElementById('freeDataHeaderAuditBadge');
    if (badge) badge.textContent = 'SYNCING...';
    try {
      const resp = await safeGetJson('/api/free-data/control-panel?category=' + encodeURIComponent(category || 'ALL') + '&_t=' + Date.now(), 12000);
      cachedControlPanel = resp.controlPanel;
      if (badge) badge.textContent = 'FREE-ONLY LOCKED';
      render();
    } catch (err) {
      if (badge) badge.textContent = 'ERROR';
      const area = document.getElementById('freeDataContentArea');
      if (area) area.innerHTML = '<div style="padding:10px;color:#ff8a80;font-family:monospace;">Control panel unavailable: ' + escHtml(err && err.message ? err.message : String(err)) + '</div>';
    }
  }

  async function loadGoldQuorum(forceRefresh) {
    try {
      const resp = await safeGetJson('/api/free-data/gold-quorum?refresh=' + (forceRefresh ? '1' : '0') + '&_t=' + Date.now(), 18000);
      cachedGoldQuorum = resp.quorum;
      render();
    } catch (err) {
      const area = document.getElementById('freeDataContentArea');
      if (area) area.innerHTML = '<div style="padding:10px;color:#ff8a80;font-family:monospace;">Gold Quorum unavailable: ' + escHtml(err && err.message ? err.message : String(err)) + '</div>';
    }
  }

  async function loadOptionsHealth(instKey, forceRefresh) {
    try {
      const resp = await safeGetJson('/api/free-data/options-health?instrument=' + encodeURIComponent(instKey) + '&refresh=' + (forceRefresh ? '1' : '0') + '&_t=' + Date.now(), 18000);
      cachedOptionsHealth[instKey] = resp;
      render();
    } catch (err) {
      const area = document.getElementById('freeDataContentArea');
      if (area) area.innerHTML = '<div style="padding:10px;color:#ff8a80;font-family:monospace;">Options Health unavailable: ' + escHtml(err && err.message ? err.message : String(err)) + '</div>';
    }
  }

  document.addEventListener('click', function (e) {
    const viewBtn = e.target && e.target.closest ? e.target.closest('button[data-fd-view]') : null;
    if (viewBtn) {
      activeView = viewBtn.getAttribute('data-fd-view') || 'providers';
      render();
      if (activeView === 'providers' && !cachedControlPanel) loadControlPanel(activeCategory);
      if (activeView === 'gold_quorum' && !cachedGoldQuorum) loadGoldQuorum(false);
      if (activeView === 'options_health' && !cachedOptionsHealth[activeOptInst]) loadOptionsHealth(activeOptInst, false);
      return;
    }

    const catBtn = e.target && e.target.closest ? e.target.closest('button[data-fd-cat]') : null;
    if (catBtn) {
      activeCategory = catBtn.getAttribute('data-fd-cat') || 'ALL';
      loadControlPanel(activeCategory);
      return;
    }

    const optBtn = e.target && e.target.closest ? e.target.closest('button[data-fd-opt]') : null;
    if (optBtn) {
      activeOptInst = optBtn.getAttribute('data-fd-opt') || 'GLD';
      render();
      if (!cachedOptionsHealth[activeOptInst]) loadOptionsHealth(activeOptInst, false);
      return;
    }
  });

  const refreshBtn = document.getElementById('btnFreeDataRefresh');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', function () {
      if (activeView === 'providers') loadControlPanel(activeCategory);
      else if (activeView === 'gold_quorum') loadGoldQuorum(true);
      else loadOptionsHealth(activeOptInst, true);
    });
  }

  const header = document.querySelector('[data-panel="panelFreeDataControl"]');
  if (header) {
    header.addEventListener('click', function () {
      if (!cachedControlPanel) loadControlPanel(activeCategory);
    });
  }

  renderTabs();
})();
