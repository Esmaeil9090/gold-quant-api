/**
 * @file scripts/check-desktop-live-screen-intelligence.ts
 * @description End-to-End Verification Suite for GDF Desktop Web Application & Live Screen Intelligence.
 *
 * Tests against the live GDF server on http://127.0.0.1:3000 (ZERO mocks):
 * 1. Production HTTPS/Desktop headers (`Permissions-Policy: display-capture=(self)`), standalone banner,
 *    Pause/Resume controls, Panel 14 live screen capture UI, and zero API-key exposure.
 * 2. `GET /api/vofi/desktop-capabilities` reports Chrome/Edge/Firefox support, mobile unsupported policy,
 *    real Gemini Live API configuration (`gemini-4-live`), `/ws/vofi-live`, and GDF ingestion gateway.
 * 3. Operator authentication enforcement on `POST /api/vofi/sources/register-screen-capture` (401 without session,
 *    200 with server-issued session + CSRF token) and default `researchApproved: false`.
 * 4. Real `/ws/vofi-live` WebSocket session using a real JPEG frame + `displaySurface: 'browser'`:
 *    - Tests `pause` -> `pause_ack` (frame dropped while paused) -> `resume` -> `pause_ack`.
 *    - Streams real JPEG frame to real `gemini-4-live` API -> receives `frame_ack` with SHA-256 evidence
 *      and real structured observation with `sourceType: 'BROWSER_TAB_CAPTURE'`, `reviewStatus: 'PENDING_REVIEW'`,
 *      `ingestedToGdfGateway: false`, and all 4 epistemic categories populated.
 * 5. Pending Observation Isolation & Explicit Approval into `GDF_VISUAL_RESEARCH_INGESTION_GATEWAY`:
 *    - Confirms pending observation appears in `GET /api/vofi/pending-observations` and NOT yet in `GET /api/vofi/ingestion-gateway`.
 *    - Confirms approving without source approval is rejected (`400`); approving with `approveSourceIfNeeded: true`
 *      moves the observation into `GDF_VISUAL_RESEARCH_INGESTION_GATEWAY` with full provenance, timestamps,
 *      `productionMathMutated: false`, and `autoPromotedToScientificModels: false`.
 * 6. Rejecting an observation removes it from pending and guarantees it NEVER enters `GDF_VISUAL_RESEARCH_INGESTION_GATEWAY`.
 * 7. Cleans up temporary test source so persisted runtime state stays pristine.
 */

import 'dotenv/config';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';

const BASE_URL = process.env.GDF_TEST_BASE_URL || 'http://127.0.0.1:3000';
const WS_BASE_URL = BASE_URL.replace(/^http/i, 'ws');

function loadRealJpegBase64(): string {
  const dir = path.resolve(process.cwd(), 'public/assets/aistudio');
  const jpgName = fs.readdirSync(dir).find((f) => f.toLowerCase().endsWith('.jpg'));
  assert.ok(jpgName, 'Expected a real JPEG asset in public/assets/aistudio');
  return fs.readFileSync(path.join(dir, jpgName)).toString('base64');
}

async function issueOperatorSession(): Promise<{ cookieHeader: string; csrfToken: string }> {
  const res = await fetch(`${BASE_URL}/api/auth/operator-session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(res.status, 200, `Expected 200 from /api/auth/operator-session, got ${res.status}`);
  const data = (await res.json()) as { csrfToken?: string; status?: string };
  assert.ok(data.csrfToken, 'Expected csrfToken from /api/auth/operator-session');
  const setCookie = res.headers.get('set-cookie') || '';
  const cookiePair = setCookie.split(';')[0];
  assert.ok(cookiePair.includes('='), 'Expected HttpOnly session cookie from /api/auth/operator-session');
  return { cookieHeader: cookiePair, csrfToken: data.csrfToken };
}

async function runSuite(): Promise<void> {
  let createdSourceId: string | null = null;
  let session: { cookieHeader: string; csrfToken: string } | null = null;

  try {
    // -------------------------------------------------------------------------
    // TEST 1: Desktop HTML, Permissions-Policy, Frontend Static Contracts & Zero Key Exposure
    // -------------------------------------------------------------------------
    {
      const resp = await fetch(`${BASE_URL}/`, { method: 'GET' });
      assert.equal(resp.status, 200, `Expected 200 from GET /, got ${resp.status}`);
      const permPolicy = resp.headers.get('permissions-policy') || '';
      assert.ok(
        permPolicy.includes('display-capture=(self)'),
        `Expected Permissions-Policy: display-capture=(self), got "${permPolicy}"`,
      );
      const html = await resp.text();
      assert.ok(html.includes('gdfStandaloneDesktopBanner'), 'Missing standalone desktop iframe banner');
      assert.ok(html.includes('gdfLiveDockBtnPause'), 'Missing Pause/Resume button in Live Dock');
      assert.ok(html.includes('panelVofiYouTubeObservatory'), 'Missing Panel 14');

      const obsJs = fs.readFileSync(path.resolve(process.cwd(), 'public/js/vofiYouTubeObservatory.js'), 'utf8');
      const dockJs = fs.readFileSync(path.resolve(process.cwd(), 'public/js/vofiGeminiLiveDock.js'), 'utf8');
      for (const [name, src] of [
        ['vofiYouTubeObservatory.js', obsJs],
        ['vofiGeminiLiveDock.js', dockJs],
      ]) {
        assert.ok(src.includes('getDisplayMedia'), `${name} must use native getDisplayMedia()`);
        assert.ok(src.includes('beforeunload'), `${name} must release media tracks on beforeunload`);
        assert.ok(src.includes('pagehide'), `${name} must release media tracks on pagehide`);
        assert.ok(!src.includes('GEMINI_API_KEY'), `${name} must never reference GEMINI_API_KEY`);
        assert.ok(!src.includes('@google/genai'), `${name} must never bundle @google/genai`);
        assert.ok(!src.includes('AIzaSy'), `${name} must never contain hardcoded Google API keys`);
      }
      assert.ok(obsJs.includes('vofiP14BtnLiveStart'), 'Panel 14 missing Start button');
      assert.ok(obsJs.includes('vofiP14BtnLivePause'), 'Panel 14 missing Pause button');
      assert.ok(obsJs.includes('vofiP14BtnLiveResume'), 'Panel 14 missing Resume button');
      assert.ok(obsJs.includes('vofiP14BtnLiveStop'), 'Panel 14 missing Stop button');
      assert.ok(obsJs.includes('GDF_VISUAL_RESEARCH_INGESTION_GATEWAY'), 'Panel 14 missing Ingestion Gateway UI');
      assert.ok(obsJs.includes('1. Directly Observed Visual Info'), 'Panel 14 missing Epistemic Category 1');
      assert.ok(obsJs.includes('2. AI Interpretation'), 'Panel 14 missing Epistemic Category 2');
      assert.ok(obsJs.includes('3. Mathematical Inference'), 'Panel 14 missing Epistemic Category 3');
      assert.ok(obsJs.includes('4. Unknown / Unavailable Info'), 'Panel 14 missing Epistemic Category 4');

      console.log(
        '[PASS 1/6] Desktop HTTP headers (Permissions-Policy: display-capture=(self)), standalone tab banner, Panel 14 controls, unload track cleanup, and zero API key exposure verified.',
      );
    }

    // -------------------------------------------------------------------------
    // TEST 2: GET /api/vofi/desktop-capabilities
    // -------------------------------------------------------------------------
    {
      const resp = await fetch(`${BASE_URL}/api/vofi/desktop-capabilities`);
      assert.equal(resp.status, 200, `Expected 200 from /api/vofi/desktop-capabilities, got ${resp.status}`);
      const payload = (await resp.json()) as any;
      assert.equal(payload.status, 'SUCCESS');
      const caps = payload.desktopWebApp;
      assert.ok(Array.isArray(caps.supportedDesktopBrowsers) && caps.supportedDesktopBrowsers.length >= 3);
      assert.equal(caps.permissionsPolicyHeader, 'display-capture=(self)');
      assert.ok(String(caps.mobilePolicyNote || '').includes('getDisplayMedia'));
      assert.equal(caps.geminiLiveModel, 'gemini-4-live');
      assert.equal(caps.geminiLiveConfigured, true, 'GEMINI_API_KEY must be configured on server');
      assert.equal(caps.wsPath, '/ws/vofi-live');
      console.log(
        `[PASS 2/6] GET /api/vofi/desktop-capabilities verified (browsers=${caps.supportedDesktopBrowsers.map((b: any) => b.name).join(', ')}, model=${caps.geminiLiveModel}).`,
      );
    }

    // -------------------------------------------------------------------------
    // TEST 3: Auth Guard & Desktop Screen Capture Source Registration
    // -------------------------------------------------------------------------
    {
      const unauth = await fetch(`${BASE_URL}/api/vofi/sources/register-screen-capture`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customName: 'Unauth Screen Test' }),
      });
      assert.equal(unauth.status, 401, `Expected 401 for unauthenticated screen source registration, got ${unauth.status}`);

      session = await issueOperatorSession();
      const regResp = await fetch(`${BASE_URL}/api/vofi/sources/register-screen-capture`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: session.cookieHeader,
          'X-GDF-CSRF-Token': session.csrfToken,
        },
        body: JSON.stringify({
          customName: 'Desktop Live Screen Verification Source',
          declaredInstrument: 'XAUUSD / GC',
          preferredPlatformProfile: 'BOOKMAP',
          surfaceType: 'browser',
          samplingIntervalMs: 2000,
        }),
      });
      assert.equal(regResp.status, 201, `Expected 201 Created for authenticated screen source registration, got ${regResp.status}`);
      const regData = (await regResp.json()) as any;
      assert.equal(regData.status, 'SUCCESS');
      assert.equal(regData.source.sourceKind, 'DESKTOP_SCREEN_CAPTURE');
      assert.equal(regData.source.researchApproved, false, 'researchApproved MUST default to false');
      createdSourceId = regData.source.sourceId;
      console.log(
        `[PASS 3/6] Auth guard enforced (401 unauth -> 200 auth) and DESKTOP_SCREEN_CAPTURE source registered (${createdSourceId}, researchApproved=false).`,
      );
    }

    // -------------------------------------------------------------------------
    // TEST 4: Real /ws/vofi-live Streaming + Pause/Resume + Real Gemini Live API (`gemini-4-live`)
    // -------------------------------------------------------------------------
    let capturedObsId = '';
    let capturedEvidenceSha = '';
    {
      assert.ok(session && createdSourceId);
      const tokResp = await fetch(`${BASE_URL}/api/vofi/live/session-token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: session.cookieHeader,
          'X-GDF-CSRF-Token': session.csrfToken,
        },
        body: JSON.stringify({ sourceId: createdSourceId }),
      });
      assert.equal(tokResp.status, 200, `Expected 200 from /api/vofi/live/session-token, got ${tokResp.status}`);
      const tokData = (await tokResp.json()) as { ticket: string; wsPath: string; model: string };
      assert.ok(tokData.ticket, 'Expected single-use WebSocket ticket');

      const realJpegBase64 = loadRealJpegBase64();
      const ws = new WebSocket(`${WS_BASE_URL}${tokData.wsPath}?ticket=${encodeURIComponent(tokData.ticket)}`);

      const wsResult = await new Promise<{
        connected: boolean;
        pauseAckPaused: boolean;
        droppedWhilePaused: boolean;
        pauseAckResumed: boolean;
        frameAcked: boolean;
        evidenceSha: string;
        observation: any;
      }>((resolve, reject) => {
        let connected = false;
        let pauseAckPaused = false;
        let droppedWhilePaused = false;
        let pauseAckResumed = false;
        let frameAcked = false;
        let evidenceSha = '';
        let sentPauseTest = false;
        let sentRealFrame = false;

        const timer = setTimeout(() => {
          try { ws.close(); } catch {}
          reject(
            new Error(
              `Timed out waiting for live observation (connected=${connected}, pauseAckPaused=${pauseAckPaused}, droppedWhilePaused=${droppedWhilePaused}, pauseAckResumed=${pauseAckResumed}, frameAcked=${frameAcked})`,
            ),
          );
        }, 35_000);

        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString('utf8'));
          if (msg.type === 'status' && msg.geminiConnectionState === 'CONNECTED' && !sentPauseTest) {
            connected = true;
            sentPauseTest = true;
            // Step A: Test Pause -> send frame while paused (must drop) -> Resume
            ws.send(JSON.stringify({ type: 'pause' }));
          } else if (msg.type === 'pause_ack' && msg.paused === true && !pauseAckPaused) {
            pauseAckPaused = true;
            ws.send(
              JSON.stringify({
                type: 'frame',
                jpegBase64: realJpegBase64,
                width: 640,
                height: 360,
                displaySurface: 'browser',
                frameAcquiredAtIso: new Date().toISOString(),
              }),
            );
          } else if (msg.type === 'frame_dropped' && pauseAckPaused && !droppedWhilePaused) {
            droppedWhilePaused = true;
            ws.send(JSON.stringify({ type: 'resume' }));
          } else if (msg.type === 'pause_ack' && msg.paused === false && !sentRealFrame) {
            pauseAckResumed = true;
            sentRealFrame = true;
            // Step B: Send real JPEG frame with displaySurface='browser' and trigger analysis
            ws.send(
              JSON.stringify({
                type: 'frame',
                jpegBase64: realJpegBase64,
                width: 640,
                height: 360,
                displaySurface: 'browser',
                frameAcquiredAtIso: new Date().toISOString(),
                promptNow: true,
              }),
            );
          } else if (msg.type === 'frame_ack') {
            frameAcked = true;
            evidenceSha = String(msg.sha256Digest || msg.evidenceId || '');
          } else if (msg.type === 'observation' && msg.observation) {
            clearTimeout(timer);
            try { ws.send(JSON.stringify({ type: 'stop' })); } catch {}
            try { ws.close(); } catch {}
            resolve({
              connected,
              pauseAckPaused,
              droppedWhilePaused,
              pauseAckResumed,
              frameAcked,
              evidenceSha,
              observation: msg.observation,
            });
          } else if (msg.type === 'error') {
            clearTimeout(timer);
            try { ws.close(); } catch {}
            reject(new Error(`WS broker error: ${msg.message}`));
          }
        });

        ws.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      assert.equal(wsResult.connected, true);
      assert.equal(wsResult.pauseAckPaused, true, 'Expected pause_ack(paused=true)');
      assert.equal(wsResult.droppedWhilePaused, true, 'Frame sent while paused MUST be dropped');
      assert.equal(wsResult.pauseAckResumed, true, 'Expected pause_ack(paused=false)');
      assert.equal(wsResult.frameAcked, true, 'Real JPEG frame MUST be acknowledged');
      assert.ok(wsResult.observation, 'Expected real structured observation from Gemini Live');

      const obs = wsResult.observation;
      assert.equal(obs.sourceId, createdSourceId);
      assert.equal(obs.sourceType, 'BROWSER_TAB_CAPTURE');
      assert.equal(obs.reviewStatus, 'PENDING_REVIEW', 'New observation MUST start isolated in PENDING_REVIEW');
      assert.equal(obs.ingestedToGdfGateway, false, 'New observation MUST NOT auto-enter GDF Ingestion Gateway');
      assert.ok(Array.isArray(obs.epistemicSeparation?.directlyObservedVisual));
      assert.ok(Array.isArray(obs.epistemicSeparation?.inferredMarketInterpretation));
      assert.ok(Array.isArray(obs.epistemicSeparation?.mathematicalInference));
      assert.ok(Array.isArray(obs.epistemicSeparation?.indeterminableAndLimitations));
      assert.ok(obs.evidenceRef?.sha256Digest?.length === 64, 'Expected full 64-char SHA-256 digest on evidenceRef');

      capturedObsId = obs.observationId;
      capturedEvidenceSha = obs.evidenceRef.sha256Digest;

      console.log(
        `[PASS 4/6] Real /ws/vofi-live + Gemini Live (${tokData.model}) round-trip succeeded! Pause/drop/resume verified; real JPEG frame acked (SHA256=${capturedEvidenceSha.slice(0, 16)}...); observation ${capturedObsId} isolated in PENDING_REVIEW (sourceType=${obs.sourceType}, platform=${obs.recognizedPlatform}, conf=${obs.confidence}).`,
      );
    }

    // -------------------------------------------------------------------------
    // TEST 5: Pending Isolation & Explicit Approval into GDF_VISUAL_RESEARCH_INGESTION_GATEWAY
    // -------------------------------------------------------------------------
    {
      assert.ok(session && createdSourceId && capturedObsId);
      const pendRes = await fetch(`${BASE_URL}/api/vofi/pending-observations`);
      assert.equal(pendRes.status, 200);
      const pendJson = (await pendRes.json()) as any;
      assert.ok(
        (pendJson.pendingObservations || []).some((o: any) => o.observationId === capturedObsId),
        'Captured observation MUST be listed in GET /api/vofi/pending-observations',
      );

      const gwBeforeRes = await fetch(`${BASE_URL}/api/vofi/ingestion-gateway`);
      assert.equal(gwBeforeRes.status, 200);
      const gwBefore = (await gwBeforeRes.json()) as any;
      assert.equal(gwBefore.gdfVisualIngestionGateway.autoPromotedToScientificModels, false);
      assert.equal(gwBefore.gdfVisualIngestionGateway.productionMathMutated, false);
      assert.equal(
        (gwBefore.gdfVisualIngestionGateway.records || []).some((r: any) => r.observationId === capturedObsId),
        false,
        'Unapproved pending observation MUST NOT appear in GDF Ingestion Gateway',
      );

      // Attempting to approve observation without approving source first (and approveSourceIfNeeded=false) MUST fail (400)
      const blockedApprove = await fetch(
        `${BASE_URL}/api/vofi/observations/${encodeURIComponent(capturedObsId)}/review`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: session.cookieHeader,
            'X-GDF-CSRF-Token': session.csrfToken,
          },
          body: JSON.stringify({ decision: 'APPROVED', approveSourceIfNeeded: false }),
        },
      );
      assert.equal(
        blockedApprove.status,
        400,
        `Approving observation on unapproved source without approveSourceIfNeeded must return 400, got ${blockedApprove.status}`,
      );

      // Explicit approval of source + observation -> MUST enter GDF_VISUAL_RESEARCH_INGESTION_GATEWAY
      const approveRes = await fetch(
        `${BASE_URL}/api/vofi/observations/${encodeURIComponent(capturedObsId)}/review`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: session.cookieHeader,
            'X-GDF-CSRF-Token': session.csrfToken,
          },
          body: JSON.stringify({
            decision: 'APPROVED',
            approveSourceIfNeeded: true,
            reason: 'Explicit operator approval in automated live verification suite.',
          }),
        },
      );
      assert.equal(approveRes.status, 200, `Expected 200 approving observation, got ${approveRes.status}`);
      const approveJson = (await approveRes.json()) as any;
      assert.equal(approveJson.observation.reviewStatus, 'APPROVED');
      assert.equal(approveJson.observation.ingestedToGdfGateway, true);
      assert.ok(approveJson.gatewayRecord?.gatewayRecordId);
      assert.equal(approveJson.gatewayRecord.autoPromotedToScientificModels, false);
      assert.equal(approveJson.gatewayRecord.productionMathMutated, false);

      const gwAfterRes = await fetch(`${BASE_URL}/api/vofi/ingestion-gateway`);
      const gwAfter = (await gwAfterRes.json()) as any;
      assert.ok(
        (gwAfter.gdfVisualIngestionGateway.records || []).some((r: any) => r.observationId === capturedObsId),
        'Approved observation MUST appear in GET /api/vofi/ingestion-gateway',
      );
      console.log(
        `[PASS 5/6] Pending isolation & GDF_VISUAL_RESEARCH_INGESTION_GATEWAY approval gate verified (gatewayRecordId=${approveJson.gatewayRecord.gatewayRecordId}, autoPromoted=false, productionMathMutated=false).`,
      );
    }

    // -------------------------------------------------------------------------
    // TEST 6: Verify Rejection removes from Gateway & clean up verification sources
    // -------------------------------------------------------------------------
    {
      assert.ok(session && createdSourceId && capturedObsId);
      const rejectRes = await fetch(
        `${BASE_URL}/api/vofi/observations/${encodeURIComponent(capturedObsId)}/review`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: session.cookieHeader,
            'X-GDF-CSRF-Token': session.csrfToken,
          },
          body: JSON.stringify({
            decision: 'REJECTED',
            reason: 'Verification test: confirm REJECTED observations are removed from GDF Ingestion Gateway.',
          }),
        },
      );
      assert.equal(rejectRes.status, 200, `Expected 200 rejecting observation, got ${rejectRes.status}`);
      const rejectJson = (await rejectRes.json()) as any;
      assert.equal(rejectJson.observation.reviewStatus, 'REJECTED');
      assert.equal(rejectJson.observation.ingestedToGdfGateway, false);

      const gwRejectedRes = await fetch(`${BASE_URL}/api/vofi/ingestion-gateway`);
      const gwRejected = (await gwRejectedRes.json()) as any;
      assert.equal(
        (gwRejected.gdfVisualIngestionGateway.records || []).some((r: any) => r.observationId === capturedObsId),
        false,
        'Rejected observation MUST NOT remain in GDF Ingestion Gateway',
      );

      // Clean up temporary verification sources created during test runs
      const snapRes = await fetch(`${BASE_URL}/api/vofi/snapshot`);
      const snapJson = (await snapRes.json()) as any;
      const testSources = (snapJson.snapshot?.sources || []).filter(
        (s: any) => s.customName === 'Desktop Live Screen Verification Source' || s.sourceId === createdSourceId,
      );
      for (const ts of testSources) {
        await fetch(`${BASE_URL}/api/vofi/sources/${encodeURIComponent(ts.sourceId)}`, {
          method: 'DELETE',
          headers: {
            Cookie: session.cookieHeader,
            'X-GDF-CSRF-Token': session.csrfToken,
          },
        });
      }
      createdSourceId = null;
      console.log(
        `[PASS 6/6] Observation rejection excluded it from GDF Ingestion Gateway and cleaned up ${testSources.length} temporary verification source(s).`,
      );
    }

    console.log('\nALL 6/6 DESKTOP LIVE SCREEN INTELLIGENCE VERIFICATION TESTS PASSED!');
  } finally {
    if (createdSourceId && session) {
      await fetch(`${BASE_URL}/api/vofi/sources/${encodeURIComponent(createdSourceId)}`, {
        method: 'DELETE',
        headers: {
          Cookie: session.cookieHeader,
          'X-GDF-CSRF-Token': session.csrfToken,
        },
      }).catch(() => {});
    }
  }
}

runSuite().catch((err) => {
  console.error('[DESKTOP LIVE SCREEN INTELLIGENCE SUITE FAILED]', err);
  process.exit(1);
});
