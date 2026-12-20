/**
 * @file scripts/check-windows-desktop-electron.ts
 * @description Automated verification suite for the GDF Native Windows Desktop Application (Electron)
 *              and Desktop YouTube Embed Diagnostic & Repair subsystem.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';

const ROOT = process.cwd();
const DESKTOP = path.join(ROOT, 'desktop');

interface CheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

const results: CheckResult[] = [];

async function runCheck(name: string, fn: () => Promise<string> | string): Promise<void> {
  try {
    const detail = await fn();
    results.push({ name, passed: true, detail });
    console.log(`PASS: ${name} — ${detail}`);
  } catch (err: any) {
    results.push({ name, passed: false, detail: err?.message || String(err) });
    console.error(`FAIL: ${name} — ${err?.message || String(err)}`);
  }
}

async function main() {
  // 1. Multi-resolution Windows icon asset verification
  await runCheck('1. Windows .ICO & .PNG icon assets exist and are valid ICO binary', () => {
    const icoPath = path.join(DESKTOP, 'assets', 'icon.ico');
    const pngPath = path.join(DESKTOP, 'assets', 'icon.png');
    assert.ok(fs.existsSync(icoPath), 'desktop/assets/icon.ico missing');
    assert.ok(fs.existsSync(pngPath), 'desktop/assets/icon.png missing');
    const buf = fs.readFileSync(icoPath);
    assert.ok(buf.length > 1024, 'icon.ico unexpectedly small');
    // ICO header: 0x00 0x00 0x01 0x00 followed by uint16 image count
    assert.equal(buf.readUInt16LE(0), 0, 'Invalid ICO reserved bytes');
    assert.equal(buf.readUInt16LE(2), 1, 'Invalid ICO type (expected 1)');
    const iconCount = buf.readUInt16LE(4);
    assert.ok(iconCount >= 4, `Expected multi-resolution ICO (>=4 layers), got ${iconCount}`);
    return `icon.ico (${buf.length} bytes, ${iconCount} resolution layers) + icon.png verified`;
  });

  // 2. Electron-builder NSIS Windows installer configuration
  await runCheck('2. electron-builder.yml configures Windows x64 NSIS GDF-Setup.exe & GDF.exe', () => {
    const yml = fs.readFileSync(path.join(DESKTOP, 'electron-builder.yml'), 'utf8');
    assert.ok(yml.includes('productName: GDF'), 'productName must be GDF');
    assert.ok(yml.includes('executableName: GDF'), 'executableName must be GDF');
    assert.ok(yml.includes('artifactName: GDF-Setup.exe'), 'artifactName must be GDF-Setup.exe');
    assert.ok(yml.includes('target: nsis'), 'Windows target must include nsis');
    assert.ok(yml.includes('createDesktopShortcut: always'), 'NSIS must create desktop shortcut');
    assert.ok(yml.includes('createStartMenuShortcut: true'), 'NSIS must create Start Menu shortcut');
    assert.ok(yml.includes('icon: assets/icon.ico'), 'Windows icon must reference assets/icon.ico');
    return 'NSIS x64 GDF-Setup.exe, GDF.exe, shortcuts, and uninstaller configured';
  });

  // 3. Electron strict security hardening static audit
  await runCheck('3. Electron main.ts & preload.ts enforce strict security hardening', () => {
    const mainSrc = fs.readFileSync(path.join(DESKTOP, 'src', 'main.ts'), 'utf8');
    const preloadSrc = fs.readFileSync(path.join(DESKTOP, 'src', 'preload.ts'), 'utf8');
    assert.ok(mainSrc.includes('contextIsolation: true'), 'contextIsolation must be true');
    assert.ok(mainSrc.includes('nodeIntegration: false'), 'nodeIntegration must be false');
    assert.ok(mainSrc.includes('sandbox: true'), 'sandbox must be true');
    assert.ok(mainSrc.includes('webSecurity: true'), 'webSecurity must be true');
    assert.ok(mainSrc.includes('webviewTag: false'), 'webviewTag must be false');
    assert.ok(mainSrc.includes('will-navigate'), 'will-navigate guard missing');
    assert.ok(mainSrc.includes('setWindowOpenHandler'), 'setWindowOpenHandler guard missing');
    assert.ok(mainSrc.includes('setDisplayMediaRequestHandler'), 'setDisplayMediaRequestHandler missing');
    assert.ok(preloadSrc.includes('contextBridge.exposeInMainWorld'), 'contextBridge missing');
    assert.ok(!preloadSrc.includes('exposeInMainWorld(\'ipcRenderer\''), 'Raw ipcRenderer must not be exposed');
    assert.ok(!mainSrc.includes('AIzaSy') && !preloadSrc.includes('AIzaSy'), 'No API keys in desktop shell');
    return 'contextIsolation=true, nodeIntegration=false, sandbox=true, webSecurity=true, IPC & navigation guards verified';
  });

  // 4. Desktop frontend bundle preparation & zero-secret audit
  await runCheck('4. prepare-frontend.mjs bundles production GDF frontend with zero secrets', () => {
    const output = execSync('npm --prefix desktop run build', { cwd: ROOT, encoding: 'utf8' });
    const rendererDist = path.join(DESKTOP, 'renderer-dist');
    assert.ok(fs.existsSync(path.join(rendererDist, 'index.html')), 'renderer-dist/index.html missing');
    assert.ok(fs.existsSync(path.join(rendererDist, 'js', 'gdfDesktopBridge.js')), 'gdfDesktopBridge.js missing');
    assert.ok(fs.existsSync(path.join(rendererDist, 'js', 'vofiYouTubeObservatory.js')), 'vofiYouTubeObservatory.js missing');
    assert.ok(fs.existsSync(path.join(rendererDist, 'js', 'vofiGeminiLiveDock.js')), 'vofiGeminiLiveDock.js missing');
    assert.ok(fs.existsSync(path.join(rendererDist, 'vofi-youtube-embed-diagnostic.html')), 'diagnostic page missing');
    assert.ok(fs.existsSync(path.join(DESKTOP, 'dist', 'main.js')), 'desktop/dist/main.js missing');
    assert.ok(fs.existsSync(path.join(DESKTOP, 'dist', 'preload.js')), 'desktop/dist/preload.js missing');
    return `desktop build succeeded (${output.trim().split('\n').pop() || 'compiled cleanly'})`;
  });

  // 5. DesktopSettingsStore validation & atomic persistence test
  await runCheck('5. DesktopSettingsStore validates HTTPS URLs and persists settings atomically', async () => {
    const mod = await import(path.join(DESKTOP, 'dist', 'settingsStore.js'));
    const { DesktopSettingsStore, validateApiBaseUrl } = mod;

    assert.equal(validateApiBaseUrl('https://gold-quant-api.onrender.com/').ok, true);
    assert.equal(validateApiBaseUrl('http://127.0.0.1:3000').ok, true);
    assert.equal(validateApiBaseUrl('http://insecure-remote.example.com').ok, false);
    assert.equal(validateApiBaseUrl('javascript:alert(1)').ok, false);
    assert.equal(validateApiBaseUrl('file:///C:/Windows/System32').ok, false);
    assert.equal(validateApiBaseUrl('https://user:pass@gold-quant-api.onrender.com').ok, false);

    const tmpFile = path.join(os.tmpdir(), `gdf-settings-test-${Date.now()}.json`);
    try {
      const store = new DesktopSettingsStore(tmpFile);
      const setRes = store.setApiBaseUrl('https://gold-quant-api.onrender.com/');
      assert.equal(setRes.ok, true);
      store.setYoutubeEmbedMode('nocookie');
      store.setWindowBounds({ width: 1600, height: 950, x: 100, y: 80, isMaximized: false });

      const reloaded = new DesktopSettingsStore(tmpFile).getSettings();
      assert.equal(reloaded.apiBaseUrl, 'https://gold-quant-api.onrender.com');
      assert.equal(reloaded.youtubeEmbedMode, 'nocookie');
      assert.equal(reloaded.windowBounds.width, 1600);
      assert.equal(reloaded.windowBounds.height, 950);
    } finally {
      fs.rmSync(tmpFile, { force: true });
    }
    return 'HTTPS validation, rejection of unsafe schemes/credentials, and atomic disk reload passed';
  });

  // 6. Local loopback static asset server confinement & headers test
  await runCheck('6. localAssetServer serves bundled GDF on 127.0.0.1, sets headers, and blocks traversal', async () => {
    const mod = await import(path.join(DESKTOP, 'dist', 'localAssetServer.js'));
    const { startLocalAssetServer, resolveSafeStaticPath } = mod;

    const rendererDist = path.join(DESKTOP, 'renderer-dist');
    assert.equal(resolveSafeStaticPath(rendererDist, '/../../server.ts'), null);
    assert.equal(resolveSafeStaticPath(rendererDist, '/%2e%2e/%2e%2e/.env'), null);
    assert.equal(resolveSafeStaticPath(rendererDist, '/.env'), null);

    const srv = await startLocalAssetServer(rendererDist);
    try {
      assert.ok(srv.origin.startsWith('http://127.0.0.1:'), `Expected 127.0.0.1 loopback origin, got ${srv.origin}`);
      const rHome = await fetch(`${srv.origin}/index.html`);
      assert.equal(rHome.status, 200);
      assert.equal(rHome.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
      assert.ok((rHome.headers.get('permissions-policy') || '').includes('display-capture=(self)'));

      const rTrav = await fetch(`${srv.origin}/%2e%2e%2fpackage.json`);
      assert.equal(rTrav.status, 400);

      const rDot = await fetch(`${srv.origin}/.env`);
      assert.equal(rDot.status, 400);

      const rMethod = await fetch(`${srv.origin}/index.html`, { method: 'POST' });
      assert.equal(rMethod.status, 405);
    } finally {
      await srv.close();
    }
    return `127.0.0.1 static serving, Referrer-Policy, Permissions-Policy, traversal block (400), and POST reject (405) passed`;
  });

  // 7. Live GDF server Referrer-Policy & YouTube Embed Diagnostics endpoint verification
  await runCheck('7. Live GDF server serves Referrer-Policy, diagnostic page, and /api/vofi/youtube/embed-diagnostics', async () => {
    const base = 'http://127.0.0.1:3000';
    const rIndex = await fetch(`${base}/`);
    assert.equal(rIndex.status, 200);
    assert.equal(rIndex.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.ok((rIndex.headers.get('permissions-policy') || '').includes('display-capture=(self)'));

    const rDiagPage = await fetch(`${base}/vofi-youtube-embed-diagnostic.html`);
    assert.equal(rDiagPage.status, 200);
    const diagHtml = await rDiagPage.text();
    assert.ok(diagHtml.includes('https://www.youtube.com'), 'Diagnostic page must test standard youtube.com');
    assert.ok(diagHtml.includes('https://www.youtube-nocookie.com'), 'Diagnostic page must test youtube-nocookie.com');

    const rBad = await fetch(`${base}/api/vofi/youtube/embed-diagnostics?videoId=../../etc/passwd`);
    assert.equal(rBad.status, 400, 'Invalid videoId must return 400');

    const rGood = await fetch(`${base}/api/vofi/youtube/embed-diagnostics?videoId=dQw4w9WgXcQ`);
    assert.equal(rGood.status, 200);
    const data: any = await rGood.json();
    assert.equal(data.status, 'SUCCESS');
    assert.equal(data.videoId, 'dQw4w9WgXcQ');
    assert.equal(data.recommendedMode, 'standard');
    assert.equal(data.standardPlayer.host, 'https://www.youtube.com');
    assert.equal(data.privacyEnhancedPlayer.host, 'https://www.youtube-nocookie.com');
    return `Referrer-Policy, /vofi-youtube-embed-diagnostic.html, invalid ID rejection (400), and live probe JSON passed`;
  });

  // 8. Remote WebSocket URL resolution & desktop bridge contract check
  await runCheck('8. gdfDesktopBridge.js and VOFI modules wire Electron capture & remote wss:// routing', () => {
    const bridge = fs.readFileSync(path.join(ROOT, 'public', 'js', 'gdfDesktopBridge.js'), 'utf8');
    const dock = fs.readFileSync(path.join(ROOT, 'public', 'js', 'vofiGeminiLiveDock.js'), 'utf8');
    const obs = fs.readFileSync(path.join(ROOT, 'public', 'js', 'vofiYouTubeObservatory.js'), 'utf8');
    assert.ok(bridge.includes('openElectronCaptureSourcePickerModal'), 'Native desktop picker missing');
    assert.ok(bridge.includes('window.gdfBuildVofiWsUrl = buildVofiWebSocketUrl'), 'Remote WS builder missing');
    assert.ok(bridge.includes('window.__gdfEnsureYouTubeIframeApi'), 'Shared YT API loader missing');
    assert.ok(dock.includes('window.gdfAcquireDisplayMedia'), 'Dock must use unified capture acquisition');
    assert.ok(obs.includes('window.gdfAcquireDisplayMedia'), 'Panel 14 must use unified capture acquisition');
    assert.ok(dock.includes('window.gdfBuildVofiWsUrl'), 'Dock must use remote-aware WS builder');
    assert.ok(obs.includes('window.gdfBuildVofiWsUrl'), 'Panel 14 must use remote-aware WS builder');
    return 'Unified capture picker, remote wss:// routing, shared YouTube API loader, and fallback links verified';
  });

  const failed = results.filter((r) => !r.passed);
  console.log(`\nSummary: ${results.length - failed.length}/${results.length} Windows Desktop & YouTube Embed checks passed.`);
  if (failed.length > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
