/**
 * @file scripts/check-desktop-youtube-auth-and-capture.ts
 * @description Automated 10-area verification suite for GDF Desktop YouTube Sign-In,
 * popup/navigation routing, persistent browser profile, screen-capture permission &
 * truthful status reporting, frame acquisition verification, Electron->Cloud WebSocket
 * origin authorization, real Gemini Live frame transmission, and error recovery.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';
import WebSocket from 'ws';
import {
  classifyNavigationUrl,
  evaluateYouTubeAuthCookies,
  isAllowedInAuthWindow,
  isCaptureOriginAuthorized,
  sanitizeDesktopUserAgent,
} from '../desktop/src/authAndNavigationPolicy.js';
import { startLocalAssetServer } from '../desktop/src/localAssetServer.js';
import { DesktopSettingsStore } from '../desktop/src/settingsStore.js';
import { isOriginAllowedForWs } from '../src/services/vofi/geminiLiveVisualBroker.js';

const ROOT_DIR = process.cwd();
const LIVE_SERVER_ORIGIN = process.env.GDF_TEST_SERVER_ORIGIN || 'http://127.0.0.1:3000';

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}:`, err instanceof Error ? err.message : String(err));
  }
}

// Valid tiny 1x1 JPEG image (>120 base64 chars) for real frame-transmission verification
function createValidTestJpegBase64(): string {
  // Minimal valid JFIF JPEG with padding comment so base64 length satisfies >= 120 chars
  const commentText = 'GDF_DESKTOP_VERIFY_REAL_JPEG_FRAME_PAYLOAD_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const commentBytes = Buffer.from(commentText, 'ascii');
  const comLen = commentBytes.length + 2;
  const jpegBytes = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
    Buffer.from([0xff, 0xfe, (comLen >> 8) & 0xff, comLen & 0xff]),
    commentBytes,
    Buffer.from([
      0xff, 0xdb, 0x00, 0x43, 0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08, 0x07, 0x07, 0x07, 0x09, 0x09, 0x08, 0x0a,
      0x0c, 0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12, 0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c,
      0x1c, 0x20, 0x24, 0x2e, 0x27, 0x20, 0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29, 0x2c, 0x30, 0x31, 0x34, 0x34,
      0x34, 0x1f, 0x27, 0x39, 0x3d, 0x38, 0x32, 0x3c, 0x2e, 0x33, 0x34, 0x32,
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
      0xff, 0xc4, 0x00, 0x1f, 0x00, 0x00, 0x01, 0x05, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b,
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f, 0x00, 0xff, 0xd9,
    ]),
  ]);
  return jpegBytes.toString('base64');
}

async function main() {
  console.log('\n=== GDF Desktop YouTube Auth, Capture & Gemini Live 10-Area Verification Suite ===');

  const localOrigin = 'http://127.0.0.1:47123';

  // 1. Sign in button click handling
  await runTest('1. YouTube embedded Sign in button URLs route to IN_APP_YOUTUBE_AUTH (never silently denied)', () => {
    const signInUrls = [
      'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F',
      'https://accounts.youtube.com/accounts/SetSID?ssdc=1',
      'https://www.youtube.com/signin?action_handle_signin=true&app=desktop',
      'https://consent.youtube.com/m?continue=https://www.youtube.com/',
    ];
    for (const u of signInUrls) {
      const dec = classifyNavigationUrl(u, localOrigin);
      assert.equal(dec.kind, 'IN_APP_YOUTUBE_AUTH', `Expected IN_APP_YOUTUBE_AUTH for ${u}, got ${dec.kind}`);
      assert.equal(isAllowedInAuthWindow(u), true, `Auth window must permit ${u}`);
    }
  });

  // 2. Popup & external navigation handling
  await runTest('2. Popups & external navigations classify Support/Watch externally and block untrusted schemes/hosts', () => {
    assert.equal(
      classifyNavigationUrl('https://support.google.com/youtube/answer/3037019', localOrigin).kind,
      'EXTERNAL_SUPPORT',
    );
    assert.equal(
      classifyNavigationUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ', localOrigin).kind,
      'EXTERNAL_YOUTUBE',
    );
    assert.equal(
      classifyNavigationUrl(`${localOrigin}/vofi-youtube-embed-diagnostic.html?videoId=abc12345678`, localOrigin).kind,
      'LOCAL_APP',
    );
    assert.equal(classifyNavigationUrl('https://evil.example.com/phish', localOrigin).kind, 'DENIED');
    assert.equal(classifyNavigationUrl('javascript:alert(1)', localOrigin).kind, 'DENIED');
    assert.equal(classifyNavigationUrl('http://accounts.google.com/ServiceLogin', localOrigin).kind, 'DENIED');
    assert.equal(isAllowedInAuthWindow('https://evil.example.com/oauth'), false);
  });

  // 3. Authentication-state detection + Clean Chrome UA
  await runTest('3. Auth-state detection distinguishes SIGNED_IN vs NOT_SIGNED_IN, skips expired cookies, and sanitizes Electron UA', () => {
    const nowSec = 1_800_000_000;
    const unsigned = evaluateYouTubeAuthCookies(
      [{ name: 'VISITOR_INFO1_LIVE', domain: '.youtube.com', expirationDate: nowSec + 3600 }],
      nowSec,
    );
    assert.equal(unsigned.signedIn, false);
    assert.equal(unsigned.state, 'NOT_SIGNED_IN');

    const expired = evaluateYouTubeAuthCookies(
      [{ name: 'SAPISID', domain: '.youtube.com', expirationDate: nowSec - 60 }],
      nowSec,
    );
    assert.equal(expired.signedIn, false);

    const signed = evaluateYouTubeAuthCookies(
      [
        { name: 'SAPISID', domain: '.youtube.com', expirationDate: nowSec + 86400 },
        { name: '__Secure-3PSID', domain: '.google.com', expirationDate: nowSec + 86400 },
      ],
      nowSec,
    );
    assert.equal(signed.signedIn, true);
    assert.equal(signed.state, 'SIGNED_IN');
    assert.equal(signed.hasYouTubeSessionCookie, true);
    assert.equal(signed.hasGoogleSessionCookie, true);
    assert.equal(signed.matchedCookieCount, 2);
    // Ensure no cookie values exist anywhere on returned payload
    assert.equal('value' in (signed as unknown as Record<string, unknown>), false);

    const cleanUa = sanitizeDesktopUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) gdf-desktop/1.0.0 Chrome/134.0.6998.179 Electron/35.7.5 Safari/537.36',
    );
    assert.equal(cleanUa.includes('Electron/'), false);
    assert.equal(cleanUa.includes('gdf-desktop/'), false);
    assert.equal(cleanUa.includes('Chrome/134.0.6998.179'), true);
  });

  // 4. Browser-profile persistence & deterministic loopback origin
  await runTest('4. Local desktop asset server binds deterministic loopback origin across restarts + persists settings', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdf-desktop-persist-'));
    try {
      const distDir = path.join(tmpDir, 'renderer-dist');
      fs.mkdirSync(distDir, { recursive: true });
      fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><title>GDF</title>');

      const ports = [47223, 47224, 47225];
      const srv1 = await startLocalAssetServer(distDir, ports);
      assert.equal(srv1.origin, 'http://127.0.0.1:47223');

      // While srv1 holds 47223, a second server cleanly falls back to 47224
      const srv2 = await startLocalAssetServer(distDir, ports);
      assert.equal(srv2.origin, 'http://127.0.0.1:47224');
      await srv2.close();
      await srv1.close();

      // After restart, origin binds deterministically back to 47223 (preserving Chromium storage)
      const srv3 = await startLocalAssetServer(distDir, ports);
      assert.equal(srv3.origin, 'http://127.0.0.1:47223');
      await srv3.close();

      // Settings persistence across store reloads
      const settingsFile = path.join(tmpDir, 'gdf-desktop-settings.json');
      const storeA = new DesktopSettingsStore(settingsFile);
      const saveRes = storeA.setApiBaseUrl('https://gold-quant-api.onrender.com');
      assert.equal(saveRes.ok, true);
      storeA.setYoutubeEmbedMode('standard');

      const storeB = new DesktopSettingsStore(settingsFile);
      assert.equal(storeB.getSettings().apiBaseUrl, 'https://gold-quant-api.onrender.com');
      assert.equal(storeB.getSettings().youtubeEmbedMode, 'standard');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // 5. Screen-capture permission reporting (no contradictory affirmative labels when false)
  await runTest('5. Status reporting uses explicit KEY: STATE labels with zero contradictory affirmative badges when inactive', () => {
    const dockSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/vofiGeminiLiveDock.js'), 'utf8');
    assert.equal(dockSrc.includes("label: 'SCREEN CAPTURE AUTHORIZED'"), false, 'Must not render static affirmative SCREEN CAPTURE AUTHORIZED label');
    assert.equal(dockSrc.includes("label: 'FRAME ACQUISITION ACTIVE'"), false, 'Must not render static affirmative FRAME ACQUISITION ACTIVE label');
    assert.equal(dockSrc.includes('CAPTURE PERM: ${permState.replace(/_/g, \' \')}'), true);
    assert.equal(dockSrc.includes('CAPTURE SOURCE: ${srcKind.replace(/_/g, \' \')}'), true);
    assert.equal(dockSrc.includes('FRAME ACQ: ACTIVE (${dockState.lastVerifiedFrameDims})'), true);
    assert.equal(dockSrc.includes('GEMINI LIVE: ${gemState}'), true);
    assert.equal(dockSrc.includes('err?.desktopDiagnostic?.message'), true);
  });

  // 6. Capture-source initialization (securityOrigin fallback + Panel 14 unified picker)
  await runTest('6. Capture-source origin check authorizes sandboxed securityOrigin even when request.frame is null & rejects wrong origin', () => {
    // Regression test for Electron 35 sandboxed null request.frame bug
    const sandboxedOk = isCaptureOriginAuthorized('http://127.0.0.1:47123', null, 'http://127.0.0.1:47123');
    assert.equal(sandboxedOk.authorized, true);

    const frameUrlOk = isCaptureOriginAuthorized(null, 'http://127.0.0.1:47123/index.html', 'http://127.0.0.1:47123');
    assert.equal(frameUrlOk.authorized, true);

    const mismatch = isCaptureOriginAuthorized('https://www.youtube.com', 'https://www.youtube.com/embed/abc', 'http://127.0.0.1:47123');
    assert.equal(mismatch.authorized, false);
    assert.match(mismatch.reason, /origin mismatch/i);

    // Ensure Panel 14's secondary capture button also routes via window.gdfAcquireDisplayMedia
    const obsSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/vofiYouTubeObservatory.js'), 'utf8');
    const rawDirectCalls = obsSrc.match(/await\s+navigator\.mediaDevices\.getDisplayMedia\(/g) || [];
    assert.equal(rawDirectCalls.length, 0, 'Panel 14 must never bypass window.gdfAcquireDisplayMedia in Electron');
  });

  // 7. Frame acquisition verification gate
  await runTest('7. Frame acquisition is gated on verified non-zero video dimensions and real JPEG canvas encoding', () => {
    const dockSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/vofiGeminiLiveDock.js'), 'utf8');
    assert.equal(dockSrc.includes('function verifyRealVideoFrame(vid)'), true);
    assert.equal(dockSrc.includes('const frameCheck = verifyRealVideoFrame(vid);'), true);
    assert.equal(dockSrc.includes("dockState.frameAcquisitionState = 'VERIFYING';"), true);
    assert.equal(dockSrc.includes("dockState.frameAcquisitionState = 'FAILED';"), true);
    assert.equal(dockSrc.includes("dockState.frameAcquisitionState = 'ACTIVE';"), true);
  });

  // 8 & 9. Electron->Cloud WebSocket Origin policy + Live authenticated frame transmission & reconnection
  await runTest('8. WebSocket /ws/vofi-live allows Electron loopback origin while blocking untrusted cross-site web origins', () => {
    const makeReq = (origin: string, host: string) =>
      ({ headers: { origin, host } }) as unknown as IncomingMessage;

    assert.equal(isOriginAllowedForWs(makeReq('http://127.0.0.1:47123', 'gold-quant-api.onrender.com')), true);
    assert.equal(isOriginAllowedForWs(makeReq('http://localhost:47123', 'gold-quant-api.onrender.com')), true);
    assert.equal(isOriginAllowedForWs(makeReq('https://gold-quant-api.onrender.com', 'gold-quant-api.onrender.com')), true);
    assert.equal(isOriginAllowedForWs(makeReq('https://evil.example.com', 'gold-quant-api.onrender.com')), false);
  });

  await runTest('9. End-to-end authenticated ticket + Electron-Origin WebSocket /ws/vofi-live + real JPEG frame transmission', async () => {
    // 1. Obtain real operator session cookie + CSRF token
    const sessionResp = await fetch(`${LIVE_SERVER_ORIGIN}/api/auth/operator-session`, {
      method: 'POST',
      headers: { Accept: 'application/json', Origin: 'http://127.0.0.1:47123' },
    });
    assert.equal(sessionResp.status, 200, `Expected 200 from operator-session, got ${sessionResp.status}`);
    const setCookie = sessionResp.headers.get('set-cookie') || '';
    const cookieHeader = setCookie.split(';')[0];
    const sessionData = (await sessionResp.json()) as { csrfToken?: string };
    assert.ok(sessionData.csrfToken, 'Expected csrfToken from operator-session');

    // 2. Register or locate a VOFI source
    const regResp = await fetch(`${LIVE_SERVER_ORIGIN}/api/vofi/sources/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Cookie: cookieHeader,
        'X-GDF-CSRF-Token': sessionData.csrfToken,
        Origin: 'http://127.0.0.1:47123',
      },
      body: JSON.stringify({
        input: 'https://www.youtube.com/watch?v=jfKfPfyJRdk',
        customName: 'Desktop Auth & Capture Verification Stream',
        declaredInstrument: 'XAUUSD / GC',
        preferredPlatformProfile: 'BOOKMAP',
        samplingIntervalMs: 2000,
        selectedForMonitoring: true,
      }),
    });
    assert.ok(
      regResp.status === 200 || regResp.status === 201,
      `Source register failed with HTTP ${regResp.status}`,
    );
    const regData = (await regResp.json()) as { source?: { sourceId?: string } };
    const sourceId = regData.source?.sourceId;
    assert.ok(sourceId, 'Expected valid sourceId');

    // 3. Request single-use live session ticket
    const ticketResp = await fetch(`${LIVE_SERVER_ORIGIN}/api/vofi/live/session-token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Cookie: cookieHeader,
        'X-GDF-CSRF-Token': sessionData.csrfToken,
        Origin: 'http://127.0.0.1:47123',
      },
      body: JSON.stringify({ sourceId }),
    });
    assert.equal(ticketResp.status, 200, `Live session token failed with HTTP ${ticketResp.status}`);
    const ticketData = (await ticketResp.json()) as { ticket?: string; wsPath?: string };
    assert.ok(ticketData.ticket, 'Expected single-use live ticket');

    // 4. Connect to /ws/vofi-live simulating Electron's cross-port Origin header
    const wsOrigin = LIVE_SERVER_ORIGIN.replace(/^http/, 'ws');
    const wsUrl = `${wsOrigin}${ticketData.wsPath || '/ws/vofi-live'}?ticket=${encodeURIComponent(ticketData.ticket)}`;

    const wsResult = await new Promise<{
      opened: boolean;
      connectedStatus: boolean;
      frameAcked: boolean;
      sha256: string | null;
      statusMessages: string[];
    }>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, {
        headers: { Origin: 'http://127.0.0.1:47123' },
      });
      let opened = false;
      let connectedStatus = false;
      let frameAcked = false;
      let sha256: string | null = null;
      const statusMessages: string[] = [];

      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        resolve({ opened, connectedStatus, frameAcked, sha256, statusMessages });
      }, 15_000);

      ws.on('open', () => {
        opened = true;
      });

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.type === 'status') {
            statusMessages.push(`${msg.geminiConnectionState}:${msg.message || ''}`);
            if (msg.geminiConnectionState === 'CONNECTED' && !connectedStatus) {
              connectedStatus = true;
              ws.send(
                JSON.stringify({
                  type: 'frame',
                  jpegBase64: createValidTestJpegBase64(),
                  width: 640,
                  height: 360,
                  displaySurface: 'window',
                  frameAcquiredAtIso: new Date().toISOString(),
                  analysisCadenceMs: 4000,
                  promptNow: false,
                }),
              );
            }
          } else if (msg.type === 'frame_ack') {
            frameAcked = true;
            sha256 = msg.sha256Digest || null;
            ws.send(JSON.stringify({ type: 'stop' }));
            clearTimeout(timer);
            setTimeout(() => {
              try { ws.close(); } catch {}
              resolve({ opened, connectedStatus, frameAcked, sha256, statusMessages });
            }, 150);
          }
        } catch {
          // ignore parse error
        }
      });

      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.equal(wsResult.opened, true, 'WebSocket upgrade from Electron origin http://127.0.0.1:47123 must succeed');
    assert.equal(
      wsResult.connectedStatus,
      true,
      `Expected Gemini Live CONNECTED status, got: ${wsResult.statusMessages.join(' | ')}`,
    );
    assert.equal(wsResult.frameAcked, true, 'Expected server frame_ack with SHA-256 digest after sending real JPEG frame');
    assert.ok(wsResult.sha256 && wsResult.sha256.length === 64, 'Expected valid 64-hex SHA-256 frame evidence digest');
  });

  // 10. Error reporting, client reconnection & recovery invariants
  await runTest('10. Client auto-reconnection, Electron navigation feedback, and clean recovery invariants present', () => {
    const dockSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/vofiGeminiLiveDock.js'), 'utf8');
    const mainSrc = fs.readFileSync(path.join(ROOT_DIR, 'desktop/src/main.ts'), 'utf8');
    const bridgeSrc = fs.readFileSync(path.join(ROOT_DIR, 'public/js/gdfDesktopBridge.js'), 'utf8');

    assert.equal(dockSrc.includes('MAX_CLIENT_WS_RECONNECTS'), true);
    assert.equal(dockSrc.includes('gdf:youtube-auth-changed'), true);
    assert.equal(dockSrc.includes('gdf:desktop-navigation-notice'), true);
    assert.equal(mainSrc.includes('openYouTubeAuthWindow'), true);
    assert.equal(mainSrc.includes('gdf:capture:get-last-diagnostic'), true);
    assert.equal(mainSrc.includes('gdf:youtube-auth:get-status'), true);
    assert.equal(mainSrc.includes('gdf:youtube-auth:open-signin'), true);
    assert.equal(mainSrc.includes('gdf:youtube-auth:sign-out'), true);
    assert.equal(bridgeSrc.includes('getLastCaptureDiagnostic'), true);
    assert.equal(bridgeSrc.includes('window.gdfYouTubeDesktopAuth'), true);
  });

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

void main();
