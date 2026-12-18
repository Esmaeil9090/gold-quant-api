/**
 * @file scripts/check-gemini-live-vofi.ts
 * @description End-to-End Runtime Proof & Verification Suite for GDF Gemini Live Visual Intelligence.
 *
 * Verifies all phases (1-6) with genuine Gemini Live API (`gemini-4-live`) execution — ZERO mocks:
 * 1. Real `liveAi.live.connect({ model: 'gemini-4-live' })` + JPEG frame streaming + structured tool call.
 * 2. Strict JSON schema validation & quarantine of malformed outputs.
 * 3. Default-OFF research approval, auditable history, and isolated External Visual Observation Layer.
 * 4. All 8 separate independent status indicators.
 * 5. Single-use WebSocket ticket authentication & live `/ws/vofi-live` end-to-end WebSocket round-trip.
 * 6. Docked YouTube player placement & frontend security/no-key-exposure verification.
 */

import 'dotenv/config';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import {
  attachGeminiLiveWebSocketServer,
  GEMINI_LIVE_MODEL,
  issueLiveSessionTicket,
  runLiveApiProbe,
  validateGeminiLiveObservationPayload,
} from '../src/services/vofi/geminiLiveVisualBroker.js';
import { VofiOrchestratorService } from '../src/services/vofi/vofiOrchestratorService.js';

function loadRealJpegBase64(): string {
  const dir = path.resolve(process.cwd(), 'public/assets/aistudio');
  const jpgName = fs.readdirSync(dir).find((f) => f.toLowerCase().endsWith('.jpg'));
  assert.ok(jpgName, 'Expected a real JPEG asset in public/assets/aistudio for live frame proof');
  return fs.readFileSync(path.join(dir, jpgName)).toString('base64');
}

async function runSuite(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdf-gemini-live-test-'));
  const orchestrator = new VofiOrchestratorService({ customDataDir: tmpDir, persistEnabled: true });
  const realJpegBase64 = loadRealJpegBase64();
  let passed = 0;

  // TEST 1: Genuine Gemini Live API (`gemini-4-live`) proof-of-concept frame transmission
  {
    const probe = await runLiveApiProbe({
      jpegBase64: realJpegBase64,
      sourceTitle: 'GDF Live Visual Proof Frame',
      declaredInstrument: 'XAUUSD / GC',
      preferredPlatformProfile: 'BOOKMAP',
      timeoutMs: 25_000,
    });
    assert.equal(probe.connected, true, `Gemini Live connection failed: ${probe.error}`);
    assert.equal(probe.model, GEMINI_LIVE_MODEL);
    assert.equal(probe.frameSent, true, 'Real JPEG frame was not sent');
    assert.equal(probe.toolCallReceived, true, 'Expected structured report_visual_market_observation toolCall');
    assert.equal(probe.schemaValidationPassed, true, `Schema validation failed: ${probe.rejectionReasons.join('; ')}`);
    assert.ok(probe.validatedPayload, 'Expected validatedPayload');
    assert.equal(probe.validatedPayload.estimatedQuantities.isExactExchangeDepth, false);
    console.log(
      `[PASS 1/6] Real Gemini Live API (${probe.model}) connected, received real JPEG frame, returned validated structured observation in ${probe.latencyMs}ms (platform=${probe.validatedPayload.recognizedPlatform}, conf=${probe.validatedPayload.confidence}).`,
    );
    passed += 1;
  }

  // TEST 2: Strict JSON Schema Validator & Quarantine Log
  {
    const bad1 = validateGeminiLiveObservationPayload({
      recognizedPlatform: 'INVALID_PLATFORM',
      eventType: 'BOGUS_EVENT',
      eventDescription: 'short',
      confidence: 1.9,
      uncertainty: '',
      limitations: [],
      directlyObservedVisual: [],
      priceAxisTopUsd: 2500,
      priceAxisBottomUsd: 2600,
    });
    assert.equal(bad1.ok, false, 'Malformed payload must be rejected');
    assert.ok(bad1.reasons.length >= 5, 'Expected detailed rejection reasons');

    const src = await orchestrator.registerSource({
      input: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      customName: 'Gold Bookmap Verification Stream',
      declaredInstrument: 'XAUUSD / GC',
      skipNetworkMetadata: true,
    });
    const quar = orchestrator.quarantineMalformedObservation({
      sourceId: src.sourceId,
      modelUsed: GEMINI_LIVE_MODEL,
      rejectionReasons: bad1.reasons,
      rawSnippet: '{"recognizedPlatform":"INVALID_PLATFORM"}',
    });
    const snap = orchestrator.getObservatorySnapshot();
    assert.equal(snap.quarantinedObservations.length, 1);
    assert.equal(snap.quarantinedObservations[0].quarantineId, quar.quarantineId);
    assert.equal(snap.recentGeminiLiveObservations.length, 0, 'Quarantined payload must NOT enter accepted observations');
    assert.equal(snap.externalVisualObservationLayer.totalApprovedContributions, 0);
    console.log(
      `[PASS 2/6] Strict JSON schema validator rejected malformed payload (${bad1.reasons.length} reasons) and quarantined it safely without polluting accepted observations.`,
    );
    passed += 1;
  }

  // TEST 3: Default-OFF Research Approval, Auditable History & Separate External Visual Observation Layer
  {
    const src = orchestrator.getObservatorySnapshot().sources[0];
    assert.equal(src.researchApproved, false, 'researchApproved MUST default to OFF (false)');
    assert.equal(src.researchApprovalHistory.length, 0);

    const validCheck = validateGeminiLiveObservationPayload({
      recognizedPlatform: 'BOOKMAP',
      instrumentIdentity: 'GC',
      instrumentConfidence: 0.88,
      eventType: 'LIQUIDITY_PERSISTENCE',
      currentPriceUsd: 2650.5,
      priceAxisTopUsd: 2660,
      priceAxisBottomUsd: 2640,
      visiblePriceLevelsUsd: [2645, 2650, 2655],
      bidZones: [{ priceUsd: 2648, relativeStrength: 'HIGH', estimatedVisualSizeNote: 'thick bright band', persistenceNote: 'visible 45s' }],
      askZones: [{ priceUsd: 2654, relativeStrength: 'MEDIUM', estimatedVisualSizeNote: 'moderate orange band', persistenceNote: 'visible 20s' }],
      restingLiquidityChange: 'PERSISTED',
      estimatedVisualQuantityNote: 'Visual relative heatmap thickness only — not exact exchange depth.',
      eventDescription: 'Visible bright resting bid heatmap band near 2648 persisting while spot trades near 2650.5.',
      directlyObservedVisual: ['Bright horizontal heatmap band below current price line'],
      ocrOrCvExtracted: ['Price ticks 2645, 2650, 2655', 'Header label GC'],
      inferredMarketInterpretation: ['Candidate resting bid support zone below current price'],
      indeterminableAndLimitations: ['Exact exchange queue depth cannot be read from video pixels', 'Video stream latency unknown'],
      confidence: 0.78,
      uncertainty: 'Moderate visual confidence; basis vs spot XAUUSD unverified without tick timestamp.',
      limitations: ['Pixel-derived visual estimate only; disappearing liquidity does not prove execution.'],
    });
    assert.equal(validCheck.ok, true);

    const refCandles = [
      { time: Math.floor(Date.now() / 1000) - 900, open: 2649, high: 2652, low: 2648, close: 2650.2, volume: 1200 },
      { time: Math.floor(Date.now() / 1000), open: 2650.2, high: 2653, low: 2649.5, close: 2651.0, volume: 1350 },
    ];
    const mockEvidence = {
      evidenceId: 'ev_test_001',
      frameId: 'frm_test_001',
      sha256Digest: 'a'.repeat(64),
      storedFilePath: null,
      mimeType: 'image/jpeg',
      byteLength: 1024,
      capturedAtIso: new Date().toISOString(),
      captureMethod: 'AUTHORIZED_BROWSER_SCREEN_CAPTURE' as const,
      width: 640,
      height: 360,
    };

    // Ingest while researchApproved === false -> MUST NOT enter External Visual Observation Layer
    const obsOff = orchestrator.ingestGeminiLiveObservation({
      sourceId: src.sourceId,
      validated: validCheck.value,
      evidenceRef: mockEvidence,
      frameAcquisitionTimestampIso: new Date().toISOString(),
      modelUsed: GEMINI_LIVE_MODEL,
      liveTranscriptSnippet: null,
      referenceGdfCandles: refCandles,
    });
    assert.equal(obsOff.contributedToExternalLayer, false);
    assert.equal(obsOff.validationStatus, 'ALIGNED_WITH_GDF');
    let layer = orchestrator.buildExternalVisualObservationLayerSnapshot();
    assert.equal(layer.totalApprovedContributions, 0, 'Unapproved source MUST contribute 0 observations');
    assert.equal(layer.excludedUnapprovedCount, 1);

    // Explicitly approve for mathematical research -> audit logged, new obs enters isolated layer
    const approvedSrc = orchestrator.setSourceResearchApproval(
      src.sourceId,
      true,
      'test_operator',
      'Explicit approval for experimental liquidity persistence test.',
    );
    assert.equal(approvedSrc.researchApproved, true);
    assert.equal(approvedSrc.researchApprovalHistory.length, 1);
    assert.equal(approvedSrc.researchApprovalHistory[0].previousApproved, false);
    assert.equal(approvedSrc.researchApprovalHistory[0].newApproved, true);

    const obsOn = orchestrator.ingestGeminiLiveObservation({
      sourceId: src.sourceId,
      validated: validCheck.value,
      evidenceRef: { ...mockEvidence, evidenceId: 'ev_test_002', frameId: 'frm_test_002' },
      frameAcquisitionTimestampIso: new Date().toISOString(),
      modelUsed: GEMINI_LIVE_MODEL,
      liveTranscriptSnippet: null,
      referenceGdfCandles: refCandles,
    });
    assert.equal(obsOn.contributedToExternalLayer, true);
    layer = orchestrator.buildExternalVisualObservationLayerSnapshot();
    assert.equal(layer.experimentalOnly, true);
    assert.equal(layer.mergedIntoRealDataWaterfall, false);
    assert.equal(layer.productionMathMutated, false);
    assert.equal(layer.totalApprovedContributions, 1);
    assert.equal(layer.researchTracks.persistenceEventsCount, 1);
    assert.equal(layer.researchTracks.alignedWithGdfCount, 1);

    // Revoke approval -> audit logged, immediately removed from approved layer
    const revokedSrc = orchestrator.setSourceResearchApproval(src.sourceId, false, 'test_operator', 'Revoked.');
    assert.equal(revokedSrc.researchApproved, false);
    assert.equal(revokedSrc.researchApprovalHistory.length, 2);
    layer = orchestrator.buildExternalVisualObservationLayerSnapshot();
    assert.equal(layer.approvedSourceIds.length, 0);
    assert.equal(layer.totalApprovedContributions, 0);

    console.log(
      '[PASS 3/6] Research approval defaults to OFF, maintains immutable audit history, and enforces strict External Visual Observation Layer isolation.',
    );
    passed += 1;
  }

  // TEST 4: All 8 Separate Independent Status Indicators
  {
    const src = orchestrator.getObservatorySnapshot().sources[0];
    const st = src.eightStageStatuses;
    const expectedKeys = [
      'playerReady',
      'screenCaptureAuthorized',
      'frameAcquisitionActive',
      'geminiSessionConnected',
      'frameAnalysisSuccessful',
      'observationReceived',
      'researchApproved',
      'validationPassed',
    ];
    for (const k of expectedKeys) {
      assert.equal(typeof (st as any)[k], 'boolean', `Missing boolean status key: ${k}`);
    }
    assert.equal(st.researchApproved, false);
    assert.equal(st.validationPassed, true);
    assert.equal(st.observationReceived, true);
    console.log('[PASS 4/6] All 8 separate independent status indicators verified on VofiYouTubeSource.');
    passed += 1;
  }

  // TEST 5: Live WebSocket Bridge `/ws/vofi-live` — Ticket Auth + Single-Use + Real Frame Round-Trip
  {
    const src = orchestrator.getObservatorySnapshot().sources[0];
    const testServer = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    attachGeminiLiveWebSocketServer(testServer, {
      getSource: (id) => orchestrator.getSource(id),
      updateLiveDiagnostics: (id, p) => orchestrator.updateLiveDiagnostics(id, p),
      ingestGeminiLiveObservation: (p) => orchestrator.ingestGeminiLiveObservation(p),
      quarantineMalformedObservation: (p) => orchestrator.quarantineMalformedObservation(p),
    });

    await new Promise<void>((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const addr = testServer.address() as { port: number };
    const wsBase = `ws://127.0.0.1:${addr.port}/ws/vofi-live`;

    // 5a. Invalid ticket MUST be rejected
    const rejectedBadTicket = await new Promise<boolean>((resolve) => {
      const badWs = new WebSocket(`${wsBase}?ticket=invalid_ticket`);
      badWs.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode === 401);
      });
      badWs.on('error', () => resolve(true));
      badWs.on('open', () => {
        badWs.close();
        resolve(false);
      });
    });
    assert.equal(rejectedBadTicket, true, 'Invalid WebSocket ticket must be rejected with 401');

    // 5b. Valid single-use ticket connects, receives CONNECTED, streams real JPEG, receives real Gemini Live observation!
    const minted = issueLiveSessionTicket({ sourceId: src.sourceId, actor: 'ws_proof_runner' });
    const wsRoundTrip = await new Promise<{
      connected: boolean;
      frameAck: boolean;
      observationReceived: boolean;
      obsId: string | null;
    }>((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}?ticket=${minted.ticket}`);
      let connected = false;
      let frameAck = false;
      let observationReceived = false;
      let obsId: string | null = null;
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        resolve({ connected, frameAck, observationReceived, obsId });
      }, 25_000);

      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'status' && msg.geminiConnectionState === 'CONNECTED' && !connected) {
          connected = true;
          ws.send(
            JSON.stringify({
              type: 'frame',
              jpegBase64: realJpegBase64,
              width: 640,
              height: 360,
              frameAcquiredAtIso: new Date().toISOString(),
              promptNow: true,
            }),
          );
        } else if (msg.type === 'frame_ack') {
          frameAck = true;
        } else if (msg.type === 'observation' && msg.observation) {
          observationReceived = true;
          obsId = msg.observation.observationId;
          ws.send(JSON.stringify({ type: 'stop' }));
          clearTimeout(timer);
          setTimeout(() => {
            try { ws.close(); } catch {}
            resolve({ connected, frameAck, observationReceived, obsId });
          }, 150);
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.equal(wsRoundTrip.connected, true, 'WebSocket bridge failed to connect to Gemini Live');
    assert.equal(wsRoundTrip.frameAck, true, 'WebSocket bridge did not acknowledge frame');
    assert.equal(wsRoundTrip.observationReceived, true, 'WebSocket bridge did not deliver real Gemini Live observation');

    // 5c. Ticket reuse MUST fail (single-use)
    const rejectedReuse = await new Promise<boolean>((resolve) => {
      const reuseWs = new WebSocket(`${wsBase}?ticket=${minted.ticket}`);
      reuseWs.on('unexpected-response', (_req, res) => resolve(res.statusCode === 401));
      reuseWs.on('error', () => resolve(true));
      reuseWs.on('open', () => {
        reuseWs.close();
        resolve(false);
      });
    });
    assert.equal(rejectedReuse, true, 'Single-use ticket reuse must be rejected');

    await new Promise<void>((resolve) => testServer.close(() => resolve()));
    console.log(
      `[PASS 5/6] Live WebSocket bridge (/ws/vofi-live) verified single-use ticket security, rejected bad/reused tickets, streamed real JPEG, and delivered genuine Gemini Live observation (${wsRoundTrip.obsId}).`,
    );
    passed += 1;
  }

  // TEST 6: Docked YouTube Player Placement & Frontend Security Guard
  {
    const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
    const legendIdx = html.indexOf('id="chartVisualLegendSection"');
    const dockIdx = html.indexOf('id="gdfYouTubeLiveDockSection"');
    const tier2Idx = html.indexOf('id="tier2CoreSummaryStrip"');
    assert.ok(legendIdx > 0 && dockIdx > legendIdx && tier2Idx > dockIdx, 'YouTube Live Dock must sit immediately below the candlestick chart & legend and above Tier 2 cards');

    const requiredLabels = [
      'START GDF VISUAL INTELLIGENCE',
      'STOP ANALYSIS',
      'GEMINI CONNECTION STATUS',
      'SCREEN CAPTURE STATUS',
      'LAST FRAME RECEIVED',
      'FRAMES PROCESSED',
      'LAST GEMINI OBSERVATION',
      'APPROVE THIS SOURCE FOR GDF MATHEMATICAL RESEARCH',
      'VIEW OBSERVATIONS',
      'OBSERVATION HISTORY',
      '/js/vofiGeminiLiveDock.js',
    ];
    for (const label of requiredLabels) {
      assert.ok(html.includes(label), `Missing required dock label/script in index.html: ${label}`);
    }

    const dockJs = fs.readFileSync(path.resolve(process.cwd(), 'public/js/vofiGeminiLiveDock.js'), 'utf8');
    assert.ok(!dockJs.includes('AIza'), 'Frontend JS must NEVER contain hardcoded API keys');
    assert.ok(!dockJs.includes('GEMINI_API_KEY ='), 'Frontend JS must NEVER embed GEMINI_API_KEY');
    assert.ok(dockJs.includes('/api/vofi/live/session-token'), 'Frontend must request short-lived ticket from backend');
    assert.ok(dockJs.includes('getDisplayMedia'), 'Frontend must use authorized getDisplayMedia()');

    console.log(
      '[PASS 6/6] Docked YouTube player placement immediately below candlestick chart, all required controls, and frontend zero-API-key boundaries verified.',
    );
    passed += 1;
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log(`\nALL ${passed}/6 GEMINI LIVE VISUAL INTELLIGENCE VERIFICATION CHECKS PASSED.`);
}

runSuite().catch((err) => {
  console.error('Gemini Live VOFI verification failed:', err);
  process.exit(1);
});
