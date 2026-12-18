/**
 * GDF — Complete TradingView Removal Regression & Purification Verification Suite
 *
 * Verifies:
 *   1. All TradingView backend services, Pine generators, MCP connectors, obsolete tests,
 *      and TradingView persistence stores have been completely deleted from the repository.
 *   2. Zero TradingView branding, API routes, env vars, DB tables, model specs, CSS rules,
 *      HTML modals/drawers, or JS identifiers remain across server.ts, index.html, src/,
 *      public/, .env.example, and package.json.
 *   3. All inline <script> blocks in index.html parse cleanly with zero syntax errors.
 *   4. Live runtime verification against http://localhost:3000 confirms:
 *      - All former /api/tradingview/* endpoints return 404 JSON (not mounted).
 *      - GET / serves clean HTML free of TradingView components, drawing drawer, or indicator modals.
 *      - Core GDF subsystems (/api/health, /api/dual-gamma/telemetry, /api/vofi/snapshot)
 *        remain 100% operational with zero regressions.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();

async function runCheck(name: string, fn: () => Promise<string> | string): Promise<boolean> {
  try {
    const detail = await fn();
    console.log(`[PASS] ${name}`);
    console.log(`       ${detail}`);
    return true;
  } catch (err: any) {
    console.error(`[FAIL] ${name}`);
    console.error(`       ${err?.message || String(err)}`);
    return false;
  }
}

function collectFiles(dir: string, exts: Set<string>, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, exts, out);
    } else if (exts.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

async function main() {
  console.log('=== GDF Complete TradingView Removal Verification Suite ===\n');
  const results: boolean[] = [];

  // 1. Deleted files must not exist
  results.push(await runCheck('1. Deleted TradingView services, tests & persistence files are absent', () => {
    const deletedPaths = [
      'src/services/tradingViewIngestionService.ts',
      'src/services/tradingViewMcpService.ts',
      'src/services/tradingViewPineGenerator.ts',
      'scripts/check-tradingview-integration.ts',
      'data/tradingview_normalized_store.json',
    ];
    for (const rel of deletedPaths) {
      assert.equal(fs.existsSync(path.join(ROOT, rel)), false, `Expected deleted file still exists: ${rel}`);
    }
    return `Confirmed all ${deletedPaths.length} obsolete TradingView files are physically deleted.`;
  }));

  // 2. Repository-wide code, config, schema, and UI purification audit
  results.push(await runCheck('2. Zero TradingView references, drawing drawers, or indicator modals across codebase', () => {
    const forbiddenPattern =
      /tradingview|trading_view|tvMcp|tvWebhook|pine_script|pinescript|tvDrawing|TV_DRAWING|indicatorsModal|singleIndicatorSettingsModal|masterpiece_drawings|btnTradingView|panelTradingView|tvActiveOfi|tvOfi3d|tvBottomCorner|tv3dGlobe|tv-bottom|tv-draw|tv-square|tv-3d-globe|activeIndicatorsBar|indicatorConfigs|userDrawings|TRADINGVIEW_OFI_FOOTPRINT|gdfTradingView/i;

    const filesToScan = [
      path.join(ROOT, 'index.html'),
      path.join(ROOT, 'server.ts'),
      path.join(ROOT, '.env.example'),
      path.join(ROOT, 'package.json'),
      ...collectFiles(path.join(ROOT, 'src'), new Set(['.ts', '.tsx', '.js', '.json'])),
      ...collectFiles(path.join(ROOT, 'public'), new Set(['.js', '.css', '.html'])),
    ];

    const violations: string[] = [];
    for (const absPath of filesToScan) {
      if (!fs.existsSync(absPath)) continue;
      const rel = path.relative(ROOT, absPath);
      const lines = fs.readFileSync(absPath, 'utf8').split('\n');
      lines.forEach((line, idx) => {
        if (forbiddenPattern.test(line)) {
          violations.push(`${rel}:${idx + 1}: ${line.trim().slice(0, 120)}`);
        }
      });
    }

    assert.equal(
      violations.length,
      0,
      `Found ${violations.length} forbidden TradingView reference(s):\n${violations.slice(0, 10).join('\n')}`,
    );
    return `Scanned ${filesToScan.length} active codebase files — 0 TradingView references found.`;
  }));

  // 3. Inline JavaScript syntax integrity in index.html
  results.push(await runCheck('3. All inline <script> blocks in index.html parse cleanly with zero syntax errors', () => {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const scriptRe = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
    let match: RegExpExecArray | null;
    let count = 0;
    while ((match = scriptRe.exec(html)) !== null) {
      count += 1;
      new vm.Script(match[1], { filename: `index.html#script-${count}` });
    }
    assert.ok(count > 0, 'Expected at least one inline script block in index.html');
    // Confirm native GDF controls remain intact
    assert.ok(html.includes('id="gdfFullscreenCornerBtn"'), 'GDF fullscreen button missing');
    assert.ok(html.includes('id="gdf3dGlobeBtn"'), 'GDF 3D World button missing');
    assert.ok(html.includes('id="settingsModal"'), 'GDF Chart Settings modal missing');
    assert.ok(html.includes('id="panelDualGammaIntelligence"'), 'Dual Gamma panel missing');
    assert.ok(html.includes('id="panelVofiYouTubeObservatory"'), 'VOFI YouTube Observatory panel missing');
    return `${count} inline <script> blocks parsed cleanly; GDF fullscreen, 3D World, Settings, Dual Gamma, and VOFI UI intact.`;
  }));

  // 4. Live HTTP runtime verification against localhost:3000
  results.push(await runCheck('4. Live HTTP audit: /api/tradingview/* returns 404 JSON & core GDF endpoints return 200 OK', async () => {
    const tvEndpoints: Array<{ method: string; url: string }> = [
      { method: 'GET', url: 'http://localhost:3000/api/tradingview/status' },
      { method: 'GET', url: 'http://localhost:3000/api/tradingview/collectors' },
      { method: 'POST', url: 'http://localhost:3000/api/tradingview/webhook' },
    ];
    for (const ep of tvEndpoints) {
      const resp = await fetch(ep.url, {
        method: ep.method,
        headers: ep.method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
        body: ep.method === 'POST' ? JSON.stringify({}) : undefined,
      });
      assert.equal(resp.status, 404, `Expected 404 for removed route ${ep.method} ${ep.url}, got ${resp.status}`);
      const ctype = resp.headers.get('content-type') || '';
      assert.ok(ctype.includes('application/json'), `Expected JSON 404 for ${ep.url}, got ${ctype}`);
    }

    // Verify served root HTML is clean
    const rootResp = await fetch('http://localhost:3000/');
    assert.equal(rootResp.status, 200);
    const rootHtml = await rootResp.text();
    assert.equal(/tradingview|tvDrawingMenuDrawer|indicatorsModal|singleIndicatorSettingsModal/i.test(rootHtml), false);

    // Verify core GDF APIs remain 100% healthy
    const healthResp = await fetch('http://localhost:3000/api/health');
    assert.equal(healthResp.status, 200);
    const healthJson = (await healthResp.json()) as any;
    assert.equal(String(healthJson.status).toUpperCase(), 'OK');

    const gammaResp = await fetch('http://localhost:3000/api/dual-gamma/telemetry');
    assert.equal(gammaResp.status, 200);
    const gammaJson = (await gammaResp.json()) as any;
    assert.equal(gammaJson.status, 'SUCCESS');
    assert.ok(gammaJson.dualGamma?.mathematicalGamma, 'Dual Gamma mathematicalGamma missing');
    assert.ok(gammaJson.dualGamma?.optionsGamma, 'Dual Gamma optionsGamma missing');

    const vofiResp = await fetch('http://localhost:3000/api/vofi/snapshot');
    assert.equal(vofiResp.status, 200);
    const vofiJson = (await vofiResp.json()) as any;
    assert.equal(vofiJson.status, 'SUCCESS');
    assert.equal(vofiJson.snapshot?.architectureGuarantee?.thirdPartyChartingVendorsIncluded, false);

    return 'All /api/tradingview/* routes return 404 JSON; GET / clean; /api/health, /api/dual-gamma/telemetry, and /api/vofi/snapshot return 200 OK.';
  }));

  const passed = results.filter(Boolean).length;
  console.log(`\nSummary: ${passed}/${results.length} TradingView removal verification checks passed.`);
  if (passed !== results.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal verification error:', err);
  process.exit(1);
});
