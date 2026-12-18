/**
 * @file scripts/check-vofi-youtube-intelligence.ts
 * @description Comprehensive verification suite for GDF VOFI (YouTube Visual Market Intelligence).
 * Covers all Section 12 verification checks with honest PASS/FAIL reporting.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Candle } from '../src/contracts/quantContracts.js';
import {
  parseYouTubeSourceInput,
  youtubeSourceDiscoveryEngine,
} from '../src/services/vofi/youtubeSourceDiscoveryEngine.js';
import {
  resolveVisibilityAndAcquisitionState,
  youtubeVisualAcquisitionEngine,
} from '../src/services/vofi/youtubeVisualAcquisitionEngine.js';
import {
  platformRecognitionEngine,
  VOFI_RECOGNITION_MODEL_ENHANCED,
  VOFI_RECOGNITION_MODEL_STANDARD,
} from '../src/services/vofi/platformRecognitionEngine.js';
import { VofiOrchestratorService } from '../src/services/vofi/vofiOrchestratorService.js';

// Valid 1x1 PNG image (base64) for real PNG evidence pipeline & header verification
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function makeReferenceGoldCandles(baseTsSec: number): Candle[] {
  const prices = [3020.0, 3022.5, 3025.0, 3028.0, 3031.5, 3034.0];
  return prices.map((close, idx) => ({
    time: baseTsSec + idx * 60,
    open: close - 1.2,
    high: close + 2.0,
    low: close - 2.2,
    close,
    volume: 1200 + idx * 150,
  }));
}

async function run(): Promise<void> {
  const results: Array<{ name: string; status: 'PASS' | 'FAIL'; detail: string }> = [];
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdf-vofi-test-'));
  const svc = new VofiOrchestratorService({ customDataDir: tempDir, persistEnabled: true });

  async function check(name: string, fn: () => Promise<string> | string): Promise<void> {
    try {
      const detail = await fn();
      results.push({ name, status: 'PASS', detail });
      console.log(`  [PASS] ${name} — ${detail}`);
    } catch (err: any) {
      results.push({ name, status: 'FAIL', detail: err?.message || String(err) });
      console.error(`  [FAIL] ${name} — ${err?.message || String(err)}`);
    }
  }

  console.log('\n=== GDF VOFI — YouTube Visual Market Intelligence Verification Suite ===\n');

  // 1. URL / ID / Channel Parsing + SSRF / Non-YouTube Rejection
  await check('1. YouTube URL/ID/Channel parser & non-YouTube SSRF block', () => {
    const p1 = parseYouTubeSourceInput('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.equal(p1.valid, true);
    assert.equal(p1.youtubeVideoId, 'dQw4w9WgXcQ');
    assert.equal(
      p1.embedUrl,
      'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?enablejsapi=1&rel=0&modestbranding=1',
    );

    const p2 = parseYouTubeSourceInput('https://youtu.be/M7lc1UVf-VE');
    assert.equal(p2.valid, true);
    assert.equal(p2.youtubeVideoId, 'M7lc1UVf-VE');

    const p3 = parseYouTubeSourceInput('https://www.youtube.com/channel/UC_x5XG1OV2P6uZZ5FSM9Ttw');
    assert.equal(p3.valid, true);
    assert.equal(p3.sourceKind, 'YOUTUBE_CHANNEL');
    assert.equal(p3.channelId, 'UC_x5XG1OV2P6uZZ5FSM9Ttw');

    const p4 = parseYouTubeSourceInput('@GoogleDevelopers');
    assert.equal(p4.valid, true);
    assert.equal(p4.sourceKind, 'YOUTUBE_CHANNEL');

    // Non-YouTube / SSRF / External platform URLs MUST be rejected
    const bad1 = parseYouTubeSourceInput('https://bookmap.com/live/gold');
    const bad2 = parseYouTubeSourceInput('http://169.254.169.254/latest/meta-data/');
    const bad3 = parseYouTubeSourceInput('https://www.tradingview.com/chart/');
    assert.equal(bad1.valid, false);
    assert.equal(bad2.valid, false);
    assert.equal(bad3.valid, false);

    return 'Video URLs, youtu.be, UC channels, @handles accepted; non-YouTube/SSRF hosts rejected.';
  });

  // 2. Real Official YouTube Metadata Retrieval (oEmbed) + Anti-Auto-Trust Manual Approval Gate
  await check('2. Official YouTube metadata retrieval, anti-auto-trust & manual approval gate', async () => {
    const liveSrc = await svc.registerSource({
      input: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
      declaredInstrument: 'XAUUSD / GC',
      collectionName: 'Gold Verification',
      priority: 1,
    });
    assert.equal(liveSrc.approvalStatus, 'PENDING_REVIEW');
    assert.ok(
      ['YOUTUBE_DATA_API_V3', 'YOUTUBE_OEMBED_PUBLIC', 'USER_REGISTERED_UNVERIFIED'].includes(
        liveSrc.metadata.provenance,
      ),
    );

    // Anti-auto-trust title keyword test
    const keywordSrc = await svc.registerSource({
      input: 'abcDEF12345',
      userSuppliedTitle: 'LIVE Bookmap Gold COMEX GC Order Flow Heatmap 24/7',
      skipNetworkMetadata: true,
    });
    assert.equal(keywordSrc.approvalStatus, 'PENDING_REVIEW', 'Keyword title must NEVER auto-approve');
    assert.equal(keywordSrc.metadata.titleKeywordMatchOnly, true);

    // Unapproved source MUST be blocked from starting or ingesting frames
    assert.throws(() => svc.controlSource(keywordSrc.sourceId, 'START'), /Manual approval is required/i);
    await assert.rejects(
      () =>
        svc.ingestAuthorizedFrame({
          sourceId: keywordSrc.sourceId,
          captureMethod: 'AUTHORIZED_BROWSER_SCREEN_CAPTURE',
          features: { width: 640, height: 360 },
        }),
      /manually APPROVED/i,
    );

    // Honest search check when YOUTUBE_DATA_API_KEY is absent
    const searchResp = await youtubeSourceDiscoveryEngine.searchPublicYouTubeStreams('Gold Bookmap live');
    if (!youtubeSourceDiscoveryEngine.isYouTubeDataApiConfigured()) {
      assert.equal(searchResp.supported, false);
      assert.equal(searchResp.results.length, 0);
      assert.ok(searchResp.limitationReason && searchResp.limitationReason.includes('YOUTUBE_DATA_API_KEY'));
    }

    return `Provenance=${liveSrc.metadata.provenance} ("${liveSrc.metadata.title.slice(0, 32)}"), keyword trap flagged & manual approval enforced.`;
  });

  // 3. CRITICAL TEST: Playback Works (`PLAYING`) While Visual Frame Acquisition Does NOT
  await check('3. CRITICAL: Embedded playback available while visual frame acquisition UNAVAILABLE', async () => {
    const src = await svc.registerSource({
      input: 'dQw4w9WgXcQ',
      skipNetworkMetadata: true,
      userSuppliedTitle: 'Embedded Playback Only Verification Stream',
    });
    svc.approveSource(src.sourceId, 'APPROVED', 'test_auditor');
    const updated = svc.updatePlayerState(src.sourceId, {
      playerStatus: 'PLAYING',
      playbackPositionSec: 42.5,
    });

    assert.equal(updated.playerState.playerStatus, 'PLAYING');
    assert.equal(updated.playbackAvailable, true, 'Playback MUST be marked available');
    assert.equal(updated.visualAnalysisAvailable, false, 'Visual analysis MUST be marked UNAVAILABLE');
    assert.equal(
      updated.visibilityState,
      'EMBEDDED_PLAYBACK_ONLY',
      'Embedded iframe playback without authorized capture MUST stay EMBEDDED_PLAYBACK_ONLY',
    );
    assert.ok(
      updated.acquisitionLimitationReason && updated.acquisitionLimitationReason.includes('cross-origin'),
      'Must clearly explain cross-origin iframe limitation',
    );

    // Direct helper check & rejection of NONE_PLAYBACK_ONLY ingestion
    const directCheck = resolveVisibilityAndAcquisitionState({
      sourceKind: 'YOUTUBE_LIVESTREAM',
      hasEmbeddableVideoId: true,
      captureMethod: 'NONE_PLAYBACK_ONLY',
      framesIngested: 0,
    });
    assert.equal(directCheck.visibilityState, 'EMBEDDED_PLAYBACK_ONLY');
    assert.equal(directCheck.visualAnalysisAvailable, false);

    await assert.rejects(
      () =>
        svc.ingestAuthorizedFrame({
          sourceId: src.sourceId,
          captureMethod: 'NONE_PLAYBACK_ONLY',
          features: { width: 640, height: 360 },
        }),
      /not authorized/i,
    );

    return 'playerStatus=PLAYING correctly held at EMBEDDED_PLAYBACK_ONLY (playbackAvailable=true, visualAnalysisAvailable=false).';
  });

  // 4. Platform Recognition Adapters (Bookmap, Sierra Chart, ATAS) + Uncalibrated Null Honesty
  await check('4. Visual platform recognition (Bookmap / Sierra Chart / ATAS) & uncalibrated null honesty', async () => {
    const bookmapRec = await platformRecognitionEngine.recognizeFrame({
      features: {
        width: 1280,
        height: 720,
        gridCols: 32,
        gridRows: 12,
        darkBackgroundRatio: 0.88,
        rightAxisDensity: 0.72,
        bottomVolumeStripDensity: 0.45,
        verticalClusterGridScore: 0.25,
        rowHeatmapIntensity: [0.1, 0.12, 0.85, 0.2, 0.15, 0.18, 0.14, 0.78, 0.2, 0.1, 0.1, 0.1],
        rowHorizontalContinuity: [0.1, 0.1, 0.9, 0.15, 0.1, 0.1, 0.1, 0.86, 0.15, 0.1, 0.1, 0.1],
        detectedBubbles: [
          { normalizedX: 0.62, normalizedY: 0.5, radiusNorm: 0.045, side: 'BUY', colorIntensity: 0.88 },
          { normalizedX: 0.68, normalizedY: 0.48, radiusNorm: 0.052, side: 'BUY', colorIntensity: 0.91 },
          { normalizedX: 0.71, normalizedY: 0.52, radiusNorm: 0.038, side: 'SELL', colorIntensity: 0.76 },
        ],
        ocrTextLines: ['Bookmap GC Gold', '3035.00', '3030.00', '3025.00', '3020.00', '3015.00'],
      },
    });
    assert.equal(bookmapRec.recognizedPlatform, 'BOOKMAP');
    assert.equal(bookmapRec.calibratedPriceTop, 3035);
    assert.equal(bookmapRec.calibratedPriceBottom, 3015);
    assert.ok(bookmapRec.liquidityBands.length >= 2);
    assert.equal(bookmapRec.tradeClusters.length, 3);

    const sierraRec = await platformRecognitionEngine.recognizeFrame({
      features: {
        width: 1280,
        height: 720,
        gridCols: 32,
        gridRows: 12,
        darkBackgroundRatio: 0.65,
        rightAxisDensity: 0.86,
        bottomVolumeStripDensity: 0.82,
        verticalClusterGridScore: 0.85,
        rowHeatmapIntensity: Array(12).fill(0.18),
        rowHorizontalContinuity: Array(12).fill(0.15),
        detectedBubbles: [],
        ocrTextLines: ['Sierra Chart Numbers Bars', '180 x 40', '220 x 55', '3032.50', '3022.50'],
      },
    });
    assert.equal(sierraRec.recognizedPlatform, 'SIERRA_CHART');
    assert.ok(sierraRec.footprintImbalanceRatio !== null && sierraRec.footprintImbalanceRatio >= 0.5);

    const atasRec = await platformRecognitionEngine.recognizeFrame({
      features: {
        width: 1280,
        height: 720,
        gridCols: 32,
        gridRows: 12,
        darkBackgroundRatio: 0.72,
        rightAxisDensity: 0.75,
        bottomVolumeStripDensity: 0.78,
        verticalClusterGridScore: 0.88,
        rowHeatmapIntensity: Array(12).fill(0.22),
        rowHorizontalContinuity: Array(12).fill(0.2),
        detectedBubbles: [{ normalizedX: 0.55, normalizedY: 0.45, radiusNorm: 0.04, side: 'SELL', colorIntensity: 0.8 }],
        ocrTextLines: ['ATAS Cluster Search', '310 x 45', '40 x 210', '3030.00', '3018.00'],
      },
    });
    assert.equal(atasRec.recognizedPlatform, 'ATAS');

    // Uncalibrated frame MUST keep prices null (never invent numbers)
    const uncalibRec = await platformRecognitionEngine.recognizeFrame({
      features: {
        width: 640,
        height: 360,
        gridCols: 16,
        gridRows: 12,
        rowHeatmapIntensity: [0.1, 0.1, 0.82, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
        rowHorizontalContinuity: [0.1, 0.1, 0.88, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
      },
    });
    assert.equal(uncalibRec.calibratedPriceTop, null);
    assert.equal(uncalibRec.calibratedPriceBottom, null);
    assert.equal(uncalibRec.liquidityBands[0]?.estimatedPrice ?? null, null);

    return `BOOKMAP (${(bookmapRec.recognitionConfidence * 100).toFixed(0)}%), SIERRA_CHART (${(sierraRec.recognitionConfidence * 100).toFixed(0)}%), ATAS (${(atasRec.recognitionConfidence * 100).toFixed(0)}%); uncalibrated prices strictly null.`;
  });

  // 5. Authorized Visual Capture, Real PNG Evidence Storage, Path Traversal Defense & Multi-Stream Failure Isolation
  await check('5. Multi-stream concurrency (4 active + 5th capped), failure isolation & confined PNG evidence', async () => {
    const baseTsSec = Math.floor(Date.now() / 1000) - 300;
    const refCandles = makeReferenceGoldCandles(baseTsSec);
    const streamIds: string[] = [];

    for (let i = 1; i <= 5; i++) {
      const s = await svc.registerSource({
        input: `ytStream00${i}`,
        userSuppliedTitle: `Gold Stream #${i}`,
        declaredInstrument: 'XAUUSD / GC',
        priority: i,
        skipNetworkMetadata: true,
      });
      svc.approveSource(s.sourceId, 'APPROVED', 'test_auditor');
      streamIds.push(s.sourceId);
    }

    // Activate 4 concurrent authorized visual streams
    let savedEvidenceFile = '';
    for (let i = 0; i < 4; i++) {
      const res = await svc.ingestAuthorizedFrame({
        sourceId: streamIds[i],
        captureMethod: 'AUTHORIZED_BROWSER_SCREEN_CAPTURE',
        capturedAtIso: new Date((baseTsSec + 60) * 1000).toISOString(),
        estimatedVideoDelaySec: 3,
        referenceGdfCandles: refCandles,
        features: {
          width: 1280,
          height: 720,
          darkBackgroundRatio: 0.85,
          rightAxisDensity: 0.7,
          rowHeatmapIntensity: [0.1, 0.1, 0.82, 0.1, 0.1, 0.1, 0.1, 0.78, 0.1, 0.1, 0.1, 0.1],
          rowHorizontalContinuity: [0.1, 0.1, 0.88, 0.1, 0.1, 0.1, 0.1, 0.84, 0.1, 0.1, 0.1, 0.1],
          calibratedPriceTop: 3035,
          calibratedPriceBottom: 3015,
          evidenceImageDataUrl: i === 0 ? TINY_PNG_DATA_URL : null,
        },
      });
      assert.equal(res.source.visibilityState, 'VISUAL_ANALYSIS_ACTIVE');
      assert.equal(res.source.visualAnalysisAvailable, true);
      if (i === 0) {
        assert.ok(res.evidenceRef.storedFilePath && res.evidenceRef.sha256Digest.length === 64);
        savedEvidenceFile = res.evidenceRef.storedFilePath;
      }
    }

    // 5th concurrent visual stream MUST be blocked by hard resource cap (maxConcurrentVisualStreams = 4)
    await assert.rejects(
      () =>
        svc.ingestAuthorizedFrame({
          sourceId: streamIds[4],
          captureMethod: 'AUTHORIZED_BROWSER_SCREEN_CAPTURE',
          features: { width: 640, height: 360 },
        }),
      /Hard resource limit reached/i,
    );

    // Path traversal check on evidence resolver
    assert.equal(youtubeVisualAcquisitionEngine.resolveStoredEvidenceFile('../../../etc/passwd'), null);
    assert.ok(youtubeVisualAcquisitionEngine.resolveStoredEvidenceFile(savedEvidenceFile) !== null);

    // Source failure isolation: failing stream 0 MUST NOT affect streams 1, 2, 3
    svc.controlSource(streamIds[0], 'ISOLATE_ERROR', { errorMessage: 'Simulated dropped tab capture' });
    assert.equal(svc.getSource(streamIds[0])?.runState, 'ERROR');
    assert.equal(svc.getSource(streamIds[0])?.diagnostics.isolatedFailureActive, true);
    for (let i = 1; i < 4; i++) {
      assert.equal(svc.getSource(streamIds[i])?.runState, 'RUNNING');
      assert.equal(svc.getSource(streamIds[i])?.diagnostics.isolatedFailureActive, false);
    }

    // Stop stream 0 so we have headroom for subsequent tests
    svc.controlSource(streamIds[0], 'STOP');
    svc.controlSource(streamIds[1], 'STOP');

    return '4 concurrent visual streams active, 5th blocked by resource cap, stream-0 fault isolated, PNG SHA-256 archived & traversal blocked.';
  });

  // 6. Temporal Visual Event Reconstruction (All Core Lifecycle Events + Observation vs Interpretation Separation)
  await check('6. Temporal event reconstruction & Direct Observation vs Reconstructed Interpretation separation', async () => {
    const baseTsSec = Math.floor(Date.now() / 1000) - 240;
    const refCandles = makeReferenceGoldCandles(baseTsSec);

    const src = await svc.registerSource({
      input: 'tempSeq0001',
      userSuppliedTitle: 'Bookmap Gold Sequential Event Stream',
      declaredInstrument: 'XAUUSD / GC',
      skipNetworkMetadata: true,
    });
    svc.approveSource(src.sourceId, 'APPROVED', 'test_auditor');

    const emittedEventTypes = new Set<string>();
    const emittedEpistemicKinds = new Set<string>();

    const frames: Array<Parameters<VofiOrchestratorService['ingestAuthorizedFrame']>[0]['features']> = [
      // Frame 1: Liquidity band appears at row 3 (y≈0.273)
      {
        width: 1280,
        height: 720,
        darkBackgroundRatio: 0.85,
        rightAxisDensity: 0.72,
        rowHeatmapIntensity: [0.1, 0.1, 0.1, 0.65, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
        rowHorizontalContinuity: [0.1, 0.1, 0.1, 0.82, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
        calibratedPriceTop: 3035,
        calibratedPriceBottom: 3015,
      },
      // Frame 2: Same band grows strongly (+0.23 intensity) + trade clusters hit right at y=0.27 -> ABSORPTION_CANDIDATE
      {
        width: 1280,
        height: 720,
        darkBackgroundRatio: 0.85,
        rightAxisDensity: 0.72,
        rowHeatmapIntensity: [0.1, 0.1, 0.1, 0.88, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
        rowHorizontalContinuity: [0.1, 0.1, 0.1, 0.9, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
        detectedBubbles: [
          { normalizedX: 0.6, normalizedY: 0.27, radiusNorm: 0.05, side: 'BUY', colorIntensity: 0.9 },
          { normalizedX: 0.64, normalizedY: 0.28, radiusNorm: 0.048, side: 'BUY', colorIntensity: 0.88 },
        ],
        calibratedPriceTop: 3035,
        calibratedPriceBottom: 3015,
      },
      // Frame 3: Band persists for 3rd frame + price reacts downward (trades shift to y=0.45 -> PRICE_REACTION)
      {
        width: 1280,
        height: 720,
        darkBackgroundRatio: 0.85,
        rightAxisDensity: 0.72,
        rowHeatmapIntensity: [0.1, 0.1, 0.1, 0.86, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
        rowHorizontalContinuity: [0.1, 0.1, 0.1, 0.89, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
        detectedBubbles: [
          { normalizedX: 0.68, normalizedY: 0.45, radiusNorm: 0.045, side: 'SELL', colorIntensity: 0.86 },
        ],
        calibratedPriceTop: 3035,
        calibratedPriceBottom: 3015,
      },
      // Frame 4: Band disappears completely (LIQUIDITY_DISAPPEARANCE)
      {
        width: 1280,
        height: 720,
        darkBackgroundRatio: 0.85,
        rightAxisDensity: 0.72,
        rowHeatmapIntensity: Array(12).fill(0.12),
        rowHorizontalContinuity: Array(12).fill(0.12),
        calibratedPriceTop: 3035,
        calibratedPriceBottom: 3015,
      },
    ];

    for (let i = 0; i < frames.length; i++) {
      const r = await svc.ingestAuthorizedFrame({
        sourceId: src.sourceId,
        captureMethod: 'AUTHORIZED_BROWSER_SCREEN_CAPTURE',
        capturedAtIso: new Date((baseTsSec + i * 60) * 1000).toISOString(),
        referenceGdfCandles: refCandles,
        features: frames[i],
      });
      for (const o of r.observations) {
        emittedEventTypes.add(o.eventType);
        emittedEpistemicKinds.add(o.epistemicKind);
      }
    }

    assert.ok(emittedEventTypes.has('LIQUIDITY_APPEARANCE'), 'Missing LIQUIDITY_APPEARANCE');
    assert.ok(emittedEventTypes.has('LIQUIDITY_GROWTH'), 'Missing LIQUIDITY_GROWTH');
    assert.ok(emittedEventTypes.has('LIQUIDITY_PERSISTENCE'), 'Missing LIQUIDITY_PERSISTENCE');
    assert.ok(emittedEventTypes.has('LIQUIDITY_DISAPPEARANCE'), 'Missing LIQUIDITY_DISAPPEARANCE');
    assert.ok(emittedEventTypes.has('EXECUTED_TRADE_CLUSTER'), 'Missing EXECUTED_TRADE_CLUSTER');
    assert.ok(emittedEventTypes.has('ABSORPTION_CANDIDATE'), 'Missing ABSORPTION_CANDIDATE');
    assert.ok(emittedEventTypes.has('PRICE_REACTION'), 'Missing PRICE_REACTION');
    assert.ok(emittedEpistemicKinds.has('DIRECT_VISUAL_OBSERVATION'));
    assert.ok(emittedEpistemicKinds.has('RECONSTRUCTED_INTERPRETATION'));

    return `Reconstructed ${emittedEventTypes.size} distinct event classes across Direct Observations & Reconstructed Interpretations.`;
  });

  // 7. Historical Recording Analysis, GDF Validation & Improved Model Reprocessing
  await check('7. Historical video ingestion, GDF comparison & reprocessing with improved model', async () => {
    const baseTsSec = Math.floor(Date.now() / 1000) - 300;
    const refCandles = makeReferenceGoldCandles(baseTsSec);

    const recSrc = await svc.registerSource({
      input: 'gold_session_recording.mp4',
      sourceKindOverride: 'USER_UPLOADED_VIDEO',
      userSuppliedTitle: 'COMEX Gold Bookmap Historical Session',
      declaredInstrument: 'XAUUSD / GC',
      durationSec: 180,
    });
    assert.equal(recSrc.visibilityState, 'HISTORICAL_RECORDING_READY');

    const session = svc.createHistoricalSession({
      sourceId: recSrc.sourceId,
      title: 'Gold Historical Replay Audit',
      captureMethod: 'USER_UPLOADED_RECORDING',
      durationSec: 180,
    });
    assert.equal(session.modelVersionUsed, VOFI_RECOGNITION_MODEL_STANDARD);

    // Ingest 3 historical frames (2 aligned with GDF ~3024, 1 divergent ~3180)
    const histPrices = [
      { top: 3032, bot: 3016, ts: 15 },
      { top: 3034, bot: 3018, ts: 60 },
      { top: 3190, bot: 3170, ts: 120 },
    ];
    for (let i = 0; i < histPrices.length; i++) {
      await svc.ingestAuthorizedFrame({
        sourceId: recSrc.sourceId,
        sessionId: session.sessionId,
        captureMethod: 'USER_UPLOADED_RECORDING',
        capturedAtIso: new Date((baseTsSec + i * 60) * 1000).toISOString(),
        videoPlaybackPositionSec: histPrices[i].ts,
        referenceGdfCandles: refCandles,
        features: {
          width: 1280,
          height: 720,
          darkBackgroundRatio: 0.84,
          rightAxisDensity: 0.72,
          rowHeatmapIntensity: [0.1, 0.1, 0.48, 0.1, 0.1, 0.76, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
          rowHorizontalContinuity: [0.1, 0.1, 0.62, 0.1, 0.1, 0.85, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
          calibratedPriceTop: histPrices[i].top,
          calibratedPriceBottom: histPrices[i].bot,
        },
      });
    }

    const detailBefore = svc.getHistoricalSession(session.sessionId);
    assert.ok(detailBefore && detailBefore.session.frameCount === 3);
    assert.ok(detailBefore.session.historicalComparisonSummary.alignedCount >= 1);
    assert.ok(detailBefore.session.historicalComparisonSummary.divergentCount >= 1);

    // Reprocess entire historical session with improved model VOFI-CV-1.1.0-ENHANCED
    const reproc = await svc.reprocessHistoricalSession(session.sessionId, {
      targetModelVersion: VOFI_RECOGNITION_MODEL_ENHANCED,
      referenceGdfCandles: refCandles,
    });
    assert.equal(reproc.previousModelVersion, VOFI_RECOGNITION_MODEL_STANDARD);
    assert.equal(reproc.newModelVersion, VOFI_RECOGNITION_MODEL_ENHANCED);
    assert.equal(reproc.session.reprocessedCount, 1);
    assert.ok(reproc.reprocessedObservations.every((o) => o.recognitionModelVersion === VOFI_RECOGNITION_MODEL_ENHANCED));

    return `3 historical frames replayed & reprocessed (${reproc.previousModelVersion} → ${reproc.newModelVersion}); aligned=${reproc.session.historicalComparisonSummary.alignedCount}, divergent=${reproc.session.historicalComparisonSummary.divergentCount}.`;
  });

  // 8. Observation-Only Scientific Integration & Zero External Platform / TradingView Contamination
  await check('8. Observation-only research isolation & zero TradingView / external platform connectors in VOFI', () => {
    const snap = svc.getObservatorySnapshot();
    assert.equal(snap.architectureGuarantee.sourceInfrastructure, 'YOUTUBE_ONLY');
    assert.equal(snap.architectureGuarantee.externalPlatformNetworkIntegrationsCount, 0);
    assert.equal(snap.architectureGuarantee.thirdPartyChartingVendorsIncluded, false);
    assert.equal(snap.architectureGuarantee.mode, 'OBSERVATION_ONLY');
    assert.equal(snap.scientificResearch.mode, 'OBSERVATION_ONLY');
    assert.equal(snap.scientificResearch.productionMathMutated, false);
    assert.ok(snap.scientificResearch.integrationHooks.mathematicalGammaCrossRefNote.includes('GDF_MATHEMATICAL_GAMMA'));
    assert.ok(snap.scientificResearch.integrationHooks.optionsGammaCrossRefNote.includes('GDF_OPTIONS_GAMMA'));

    // Verify zero TradingView imports/API calls in VOFI files
    const vofiFiles = [
      'src/contracts/vofiContracts.ts',
      'src/services/vofi/youtubeSourceDiscoveryEngine.ts',
      'src/services/vofi/youtubeVisualAcquisitionEngine.ts',
      'src/services/vofi/platformRecognitionEngine.ts',
      'src/services/vofi/visualEventReconstructionEngine.ts',
      'src/services/vofi/vofiOrchestratorService.ts',
      'public/js/vofiYouTubeObservatory.js',
    ];
    for (const rel of vofiFiles) {
      const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
      assert.equal(
        /tradingview\.com|mcp\.tradingview|tradingViewIngestionService/i.test(content),
        false,
        `Forbidden TradingView reference found in ${rel}`,
      );
    }

    return 'OBSERVATION_ONLY verified (productionMathMutated=false), YOUTUBE_ONLY architecture intact, zero TradingView/external platform connectors.';
  });

  // 9. Live HTTP API & UI Integration Check against localhost:3000
  await check('9. Live HTTP /api/vofi/* endpoints & native UI Observatory mount check', async () => {
    const snapResp = await fetch('http://localhost:3000/api/vofi/snapshot');
    assert.equal(snapResp.status, 200);
    const snapJson = (await snapResp.json()) as any;
    assert.equal(snapJson.status, 'SUCCESS');
    assert.equal(snapJson.snapshot?.architectureGuarantee?.sourceInfrastructure, 'YOUTUBE_ONLY');

    const resResp = await fetch('http://localhost:3000/api/vofi/scientific-research');
    assert.equal(resResp.status, 200);
    const resJson = (await resResp.json()) as any;
    assert.equal(resJson.research?.productionMathMutated, false);

    const searchResp = await fetch('http://localhost:3000/api/vofi/search?q=Gold+Bookmap');
    assert.equal(searchResp.status, 200);
    const searchJson = (await searchResp.json()) as any;
    assert.equal(searchJson.status, 'SUCCESS');

    const htmlResp = await fetch('http://localhost:3000/');
    assert.equal(htmlResp.status, 200);
    const html = await htmlResp.text();
    assert.ok(html.includes('id="panelVofiYouTubeObservatory"'));
    assert.ok(html.includes('data-model-spec="VOFI_YOUTUBE_VISUAL_INTELLIGENCE"'));
    assert.ok(html.includes('/js/vofiYouTubeObservatory.js'));

    const jsResp = await fetch('http://localhost:3000/js/vofiYouTubeObservatory.js');
    assert.equal(jsResp.status, 200);
    const jsText = await jsResp.text();
    assert.ok(jsText.includes('ensureGdfOperatorSessionHeaders'), 'UI must attach operator auth headers on mutations');
    assert.ok(jsText.includes('buildApiUrl'), 'UI must resolve API URLs via buildApiUrl with fallback');
    assert.ok(jsText.includes('AUTHORIZED_IMAGE_FRAME_UPLOAD'), 'UI must support mobile/desktop real image frame upload');

    return 'GET /api/vofi/snapshot, /api/vofi/scientific-research, /api/vofi/search, / (Panel 14), and upgraded /js/vofiYouTubeObservatory.js all verified.';
  });

  // 10. Explicit 5-Stage Operational Ladder, Custom Names, Enable/Disable & Non-Execution Honesty
  await check('10. 5-Stage Operational Ladder, customName/enable/monitor settings & disappearance non-execution honesty', async () => {
    const baseTsSec = Math.floor(Date.now() / 1000) - 180;
    const refCandles = makeReferenceGoldCandles(baseTsSec);

    const src = await svc.registerSource({
      input: 'https://www.youtube.com/watch?v=M7lc1UVf-VE',
      customName: 'Gold Bookmap Primary Desk',
      declaredInstrument: 'XAUUSD / GC',
      preferredPlatformProfile: 'BOOKMAP',
      samplingIntervalMs: 3000,
      skipNetworkMetadata: true,
    });
    assert.equal(src.customName, 'Gold Bookmap Primary Desk');
    assert.equal(src.enabled, true);
    assert.equal(src.operationalStage.stageNumber, 0);
    assert.equal(src.operationalStage.currentStage, 'REGISTERED_IDLE');

    svc.approveSource(src.sourceId, 'APPROVED', 'test_auditor');

    // Stage 1: PLAYER_EMBEDDED
    const s1 = svc.updatePlayerState(src.sourceId, { playerStatus: 'READY', playbackPositionSec: 0 });
    assert.equal(s1.operationalStage.stageNumber, 1);
    assert.equal(s1.operationalStage.currentStage, 'PLAYER_EMBEDDED');

    // Stage 2: VIDEO_PLAYING (MUST NOT jump to Stage 3+ without authorized capture)
    const s2 = svc.updatePlayerState(src.sourceId, { playerStatus: 'PLAYING', playbackPositionSec: 12 });
    assert.equal(s2.operationalStage.stageNumber, 2);
    assert.equal(s2.operationalStage.currentStage, 'VIDEO_PLAYING');
    assert.equal(s2.operationalStage.stages.visualAcquisitionActive, false);

    // Stage 4: FRAME_PROCESSING_SUCCESSFUL (uncalibrated real image upload -> Stage 4, NOT Stage 5)
    const rUncalib = await svc.ingestAuthorizedFrame({
      sourceId: src.sourceId,
      captureMethod: 'AUTHORIZED_IMAGE_FRAME_UPLOAD',
      features: {
        width: 1280,
        height: 720,
        darkBackgroundRatio: 0.85,
        rightAxisDensity: 0.72,
        rowHeatmapIntensity: [0.1, 0.1, 0.85, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
        rowHorizontalContinuity: [0.1, 0.1, 0.9, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
      },
    });
    assert.equal(rUncalib.source.operationalStage.stageNumber, 4);
    assert.equal(rUncalib.source.operationalStage.currentStage, 'FRAME_PROCESSING_SUCCESSFUL');

    // Stage 5: OBSERVATIONS_VALIDATED (calibrated frame cross-checked vs GDF candles + disappearance honesty check)
    const rCalib = await svc.ingestAuthorizedFrame({
      sourceId: src.sourceId,
      captureMethod: 'AUTHORIZED_IMAGE_FRAME_UPLOAD',
      capturedAtIso: new Date((baseTsSec + 60) * 1000).toISOString(),
      referenceGdfCandles: refCandles,
      features: {
        width: 1280,
        height: 720,
        darkBackgroundRatio: 0.85,
        rightAxisDensity: 0.72,
        rowHeatmapIntensity: Array(12).fill(0.1),
        rowHorizontalContinuity: Array(12).fill(0.1),
        detectedBubbles: [
          { normalizedX: 0.65, normalizedY: 0.5, radiusNorm: 0.04, side: 'BUY', colorIntensity: 0.85 },
        ],
        calibratedPriceTop: 3035,
        calibratedPriceBottom: 3015,
      },
    });
    assert.equal(rCalib.source.operationalStage.stageNumber, 5);
    assert.equal(rCalib.source.operationalStage.currentStage, 'OBSERVATIONS_VALIDATED');
    const disapp = rCalib.observations.find((o) => o.eventType === 'LIQUIDITY_DISAPPEARANCE');
    assert.ok(disapp && /execution is NOT assumed/i.test(disapp.summaryEn), 'Disappearance must disclaim execution');

    // Update settings (rename + disable)
    const updated = svc.updateSourceSettings(src.sourceId, {
      customName: 'Renamed Bookmap Desk',
      enabled: false,
      samplingIntervalMs: 5000,
    });
    assert.equal(updated.customName, 'Renamed Bookmap Desk');
    assert.equal(updated.enabled, false);
    assert.equal(updated.selectedForMonitoring, false);
    assert.equal(updated.samplingIntervalMs, 5000);

    return '5-stage ladder (0→1→2→4→5) strictly monotonic, customName/enable/disable/interval verified, disappearance non-execution disclaimer enforced.';
  });

  // Cleanup temp directory
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {}

  const failed = results.filter((r) => r.status === 'FAIL');
  console.log(`\n=== VOFI Verification Summary: ${results.length - failed.length}/${results.length} PASSED ===\n`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

run().catch((err) => {
  console.error('VOFI verification runner fatal error:', err);
  process.exit(1);
});
