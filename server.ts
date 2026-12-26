import express, { type Request, type Response } from 'express';
import http from 'node:http';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { fileURLToPath, pathToFileURL } from 'url';
import { ZipArchive } from 'archiver';
import type { EmpiricalCalibrationBundle } from './src/config/parameterRegistry.js';
import type { ProviderTier } from './src/services/realDataWaterfall.js';

export type * from './src/contracts/quantContracts.js';

const __filename = fileURLToPath(import.meta.url);
const rawDirname = path.dirname(__filename);
const __dirname =
  path.basename(rawDirname) === 'dist' && fs.existsSync(path.join(path.dirname(rawDirname), 'index.html'))
    ? path.dirname(rawDirname)
    : rawDirname;

if (!process.execArgv.some((arg) => arg.includes('tsx'))) {
  try {
    await import('tsx/esm');
  } catch {
    const nodeModule = (await import('node:module')) as any;
    if (typeof nodeModule.registerHooks === 'function') {
      nodeModule.registerHooks({
        resolve(specifier: string, context: any, nextResolve: any) {
          if (specifier.startsWith('./src/') && specifier.endsWith('.js')) {
            const distCandidate = path.join(__dirname, 'dist', specifier.slice(2));
            if (fs.existsSync(distCandidate)) {
              return nextResolve(pathToFileURL(distCandidate).href, context);
            }
          }
          return nextResolve(specifier, context);
        },
      });
    }
  }
}

const { getFeatureFlags } = await import('./src/config/featureFlags.js');
const { buildEmpiricalCalibrationBundle } = await import('./src/config/parameterRegistry.js');
const { MODEL_SPEC_REGISTRY, getModelSpecList } = await import('./src/config/modelSpecRegistry.js');
const { BILINGUAL_STYLE_POLICY, FINANCIAL_TERMINOLOGY_DICTIONARY, getAllConcepts } = await import(
  './src/config/financialDictionary.js'
);
const {
  AUTHORITATIVE_API_CONTRACT_VERSION,
  AUTHORITATIVE_CLIENT_VERSION,
  AUTHORITATIVE_SERVER_VERSION,
  buildAuthoritativeClientReleaseManifest,
} = await import('./src/config/clientReleaseManifest.js');
const {
  assertVerifiedProvenance,
  bootstrapMultiTimeframeWaterfallCache,
  fetchCrossAssetTickerSummary,
  fetchVerifiedMacroNews,
  fetchVerifiedMacroWaterfall,
  fetchVerifiedMarketWaterfall,
  getLatestWaterfallSnapshot,
  getMultiTimeframeBootstrapState,
  getProviderHttpDiagnostics,
  getSystemWarningErrorLog,
  sanitizeUserFacingHaltReason,
  triggerNonBlockingMultiTimeframeBootstrap,
} = await import('./src/services/realDataWaterfall.js');
const {
  fetchFreeLiquidityFeedBundle,
  loadRecordedCryptoGoldL2History,
} = await import('./src/services/freeLiquidityDataFeed.js');
const {
  buildWorkstationVisualisationPayload,
  evaluateGlrcSnapshot,
} = await import('./src/engine/glrc/glrcOrchestrator.js');
const {
  AdaptiveDPObserver,
  computeCointegrationBasis,
  computeOrthogonalMacroFactors,
  evaluatePureQuantPipeline,
} = await import('./src/engine/quantEngine.js');
const { resolveAssetClass } = await import('./src/services/assetSessionRouter.js');
const {
  runBtcForecastEngine,
  fetchVerifiedBtcDerivativesSeries,
} = await import('./src/engine/btcEngineEntry.js');
const {
  fetchUnifiedAssetMarketBundle,
  fetchVerifiedUs100Waterfall,
} = await import('./src/services/multiAssetMarketService.js');
const { evaluateMacroMultiDteForAsset } = await import('./src/engine/macroMultiDteEngine.js');
const { evaluateAssetOpeningRangeBreakout } = await import('./src/engine/openingRangeBreakoutEngine.js');
const {
  evaluateHierarchicalMultiScaleSnapshot,
  evaluateMultiAssetComparisonSnapshot,
} = await import('./src/engine/hierarchicalMultiScaleEngine.js');
const {
  applySpotBasisToCandles,
  computePaxgToXauUsdSpotBasis,
  fetchBookmapMicrostructurePayload,
  startPoliteBookmapHeatmapSampler,
} = await import('./src/services/bookmapMicrostructureService.js');
const { normalizeSupportedChartAsset } = await import('./src/services/vofi/visualObservationPipeline.js');
const {
  buildDiagnosisReport,
  buildHaltedDegradedForecastPayload,
  computeDataReliability,
} = await import('./src/services/telemetryService.js');
const {
  evaluateCausalWalkForwardValidation,
  getLatestValidationScorecard,
} = await import('./src/services/walkForwardValidationService.js');
const {
  evaluateParallelUniverseAndAwarenessCore,
  executeLevel5BayesianCausalMetaCycle,
  executeSymbolicDiscoveryStep,
  getArchitecturePersistenceHealth,
  getIntelligenceCoreStateSnapshot,
  promoteCandidateArchitecture,
  reloadArchitectureStoreFromDisk,
  rollbackLatentMathWriteBack,
  setAutoPromotionRuntimeMode,
  triggerSymbolicDiscoveryAuditStep,
  writeBackValidatedMathToLatentModel,
} = await import('./src/services/intelligenceAwarenessCore.js');
const {
  executeEightStepScientificDiscoveryCycle,
  getScientificDiscoveryCycleTelemetry,
  reloadScientificCycleStoreFromDisk,
  runMonitorStage,
} = await import('./src/services/scientificDiscoveryCycleService.js');
const {
  buildExternalAuditorPacket,
  evaluateDualControlPromotionGate,
  evaluateProofReportFreshness,
  hydrateGdfOsRegistryFromCloudSqlIfAvailable,
  issueOperatorSessionCookieAndCsrf,
  loadOrInitializeGdfOsRegistry,
  recordSecurityAuditEvent,
  runGdfAuditAndLoopback,
  runGdfProofSuite,
  syncGdfOsRegistryToCloudSqlImmediate,
  triggerLoopbackUpgrade,
  upsertInterviewRecord,
  verifyOperatorMutationAuthorization,
} = await import('./src/services/gdfOperatingSystem.js');
const { adminAuth } = await import('./src/lib/firebase-admin.js');
const { getOrCreateUser, isCloudSqlConfigured } = await import('./src/db/gdfRepository.js');
const {
  EXPERT_COUNCIL_ROSTER,
  buildLiveExpertSpecialistRoster,
  executeGetLiveMarketAndEngineTelemetry,
  runExpertCouncilConsultation,
} = await import('./src/services/expertCouncilService.js');
const {
  getVerifiedMacroCalendarFeed,
  OFFICIAL_STRUCTURED_MACRO_CALENDAR_EVENTS,
  VERIFIED_2026_POLITICAL_INTELLIGENCE,
} = await import('./src/services/macroCalendarService.js');
const {
  evaluateMacroTransmissionMechanisms,
} = await import('./src/services/macroTransmissionEngine.js');
const {
  appendPointInTimeForecastLedgerEntry,
  evaluateLedgerLiveAccuracy,
  segregateFixtureEntriesFromLiveLedger,
} = await import('./src/services/pointInTimeForecastLedger.js');
const {
  liveMicrostructureRecorder,
} = await import('./src/services/liveMicrostructureRecorder.js');
const {
  FREE_ONLY_DATA_POLICY,
  getFreeMarketDataControlPanelSnapshot,
} = await import('./src/services/freeMarketDataRegistry.js');
const {
  fetchFreeGoldMultiIdentityQuorum,
} = await import('./src/services/freeGoldQuorumService.js');
const {
  getUnifiedDiagnosticsSnapshot,
  markUnifiedDiagnosticsInitialized,
  recordUnifiedDiagnosticEvent,
  resolveAuthoritativeHealthState,
} = await import('./src/services/unifiedDiagnosticsService.js');
const { buildDualGammaIntelligenceBundle } = await import('./src/engine/gammaInteractionResearchLayer.js');
const { evaluateLiveOptionsMarketIntelligence } = await import('./src/engine/optionsMarketDynamicsEngine.js');
const { runLiveHistoricalOptionsValidation } = await import('./src/engine/optionsValidationAndSelfResearch.js');
const {
  normalizeSupportedInstrumentKey,
  readPersistedOptionsHistory,
} = await import('./src/services/optionsMarketDataAcquisition.js');


const {
  vofiOrchestratorService,
} = await import('./src/services/vofi/vofiOrchestratorService.js');
const {
  externalVisualCaptureEngine,
} = await import('./src/services/vofi/externalVisualCapture.js');
const {
  attachGeminiLiveWebSocketServer,
  GEMINI_LIVE_MODEL,
  isGeminiLiveConfigured,
  issueLiveSessionTicket,
} = await import('./src/services/vofi/geminiLiveVisualBroker.js');

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

app.use(
  cors({
    origin: true,
    credentials: true,
  }),
);
app.use(express.json({ limit: '10mb' }));

// Self-Updating PWA Mechanism & Desktop Display-Capture Permissions Policy
const APP_VERSION = AUTHORITATIVE_SERVER_VERSION;
const BUILD_TIME = Date.now();

app.use((req, res, next) => {
  const p = req.path;
  if (p === '/' || p === '/index.html') {
    res.setHeader('Permissions-Policy', 'display-capture=(self)');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  }
  if (
    p === '/sw.js' ||
    p === '/index.html' ||
    p === '/js/gdfClientCore.js' ||
    p === '/js/gdfDesktopBridge.js' ||
    p === '/js/externalVisualCaptureController.js' ||
    p === '/' ||
    p.startsWith('/api/') ||
    p.endsWith('.webmanifest') ||
    p.endsWith('.json')
  ) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

app.get(['/api/health', '/healthz'], (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  const wfLatest = getLatestWaterfallSnapshot('15m');
  const authHealth = resolveAuthoritativeHealthState({
    hasServerSnapshot: Boolean(wfLatest),
    systemState: wfLatest?.systemState,
    activeProvider: wfLatest?.activeProvider,
    instrumentIdentity: wfLatest?.instrumentIdentity,
    candleCount: wfLatest?.candles?.length,
    isBooting: !wfLatest,
  });
  const unifiedDiag = getUnifiedDiagnosticsSnapshot(authHealth);
  res.status(200).json({
    status: 'OK',
    appName: 'GDF',
    serverVersion: APP_VERSION,
    authoritativeHealthState: authHealth,
    diagnosticsStatusCode: unifiedDiag.statusCode,
    port: PORT,
    timestamp: Date.now(),
    timestampIso: new Date().toISOString(),
  });
});

app.get('/api/diagnostics/unified', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  const wfLatest = getLatestWaterfallSnapshot('15m');
  const authHealth = resolveAuthoritativeHealthState({
    hasServerSnapshot: Boolean(wfLatest),
    systemState: wfLatest?.systemState,
    activeProvider: wfLatest?.activeProvider,
    instrumentIdentity: wfLatest?.instrumentIdentity,
    candleCount: wfLatest?.candles?.length,
    isBooting: !wfLatest,
  });
  res.json({
    status: 'SUCCESS',
    version: APP_VERSION,
    unifiedDiagnostics: getUnifiedDiagnosticsSnapshot(authHealth),
  });
});

app.get('/api/app-version', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  const manifest = buildAuthoritativeClientReleaseManifest({
    rootDir: __dirname,
    serverVersion: APP_VERSION,
    serverBuildTime: BUILD_TIME,
  });
  res.json({
    appName: 'GDF',
    version: manifest.latestClientVersion || AUTHORITATIVE_CLIENT_VERSION,
    clientVersion: manifest.latestClientVersion || AUTHORITATIVE_CLIENT_VERSION,
    clientBuildId: manifest.latestClientBuildId,
    serverVersion: APP_VERSION,
    apiContractVersion: AUTHORITATIVE_API_CONTRACT_VERSION,
    isVerified: manifest.isVerified,
    bundleIntegritySha256: manifest.bundleIntegritySha256,
    buildTime: BUILD_TIME,
    timestamp: Date.now(),
    serverTime: new Date().toISOString(),
    featureFlags: getFeatureFlags(),
  });
});

app.get('/api/release-manifest', (req: Request, res: Response) => {
  const ph = getArchitecturePersistenceHealth();
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  const installedClientVersion =
    typeof req.query.installedClientVersion === 'string' && req.query.installedClientVersion.trim().length > 0
      ? req.query.installedClientVersion.trim()
      : undefined;
  const installedClientBuildId =
    typeof req.query.installedBuildId === 'string' && req.query.installedBuildId.trim().length > 0
      ? req.query.installedBuildId.trim()
      : undefined;

  const manifest = buildAuthoritativeClientReleaseManifest({
    rootDir: __dirname,
    serverVersion: APP_VERSION,
    serverBuildTime: BUILD_TIME,
    installedClientVersion,
    installedClientBuildId,
  });

  res.json({
    ...manifest,
    appName: 'GDF (Gold Dynamic Flow)',
    buildTime: BUILD_TIME,
    buildTimestampIso: new Date(BUILD_TIME).toISOString(),
    environment: {
      platform: process.platform,
      nodeVersion: process.version,
      isRender: Boolean(process.env.RENDER || process.env.RENDER_SERVICE_ID),
      persistenceStatus: ph.statusLabel,
      persistenceSource: ph.resolvedSource,
    },
  });
});

app.get('/api/download/source', (req: Request, res: Response) => {
  const zipFileName = `gdf-gold-quant-source-${APP_VERSION}.zip`;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${zipFileName}"`);
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

  const archive = new ZipArchive({
    zlib: { level: 9 },
  });

  archive.on('warning', (err: any) => {
    if (err.code === 'ENOENT') {
      console.warn('[GDF Archive Warning]', err);
    } else {
      throw err;
    }
  });

  archive.on('error', (err: any) => {
    console.error('[GDF Archive Error]', err);
    if (!res.headersSent) {
      res.status(500).json({ status: 'ERROR', error: 'Failed to create source archive' });
    }
  });

  archive.pipe(res);

  // Append key project files
  const rootFiles = [
    'server.ts',
    'index.html',
    'sw.js',
    'package.json',
    'tsconfig.json',
    'render.yaml',
    'Procfile',
    'README.md',
    'metadata.json',
    '.env.example',
    'REMEDIATION_MANIFEST.md'
  ];

  for (const file of rootFiles) {
    const fullPath = path.join(__dirname, file);
    if (fs.existsSync(fullPath)) {
      archive.file(fullPath, { name: file });
    }
  }

  // Append essential directories, ignoring node_modules, .git, and secrets
  const directoriesToInclude = ['src', 'public', 'fixtures', 'data', 'scripts', 'playbooks', 'toolbox'];
  for (const dir of directoriesToInclude) {
    const dirPath = path.join(__dirname, dir);
    if (fs.existsSync(dirPath)) {
      archive.directory(dirPath, dir, (entry) => {
        if (entry.name.includes('.env') || entry.name.endsWith('.tmp') || entry.name.includes('.DS_Store')) {
          return false;
        }
        return entry;
      });
    }
  }

  archive.finalize();
});

app.get('/api/download/release-bundle', (req: Request, res: Response) => {
  const zipFileName = `gdf-release-bundle-${APP_VERSION}.zip`;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${zipFileName}"`);
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');

  const archive = new ZipArchive({
    zlib: { level: 9 },
  });

  archive.on('error', (err: any) => {
    console.error('[GDF Release Bundle Error]', err);
    if (!res.headersSent) {
      res.status(500).json({ status: 'ERROR', error: 'Failed to create release bundle' });
    }
  });

  archive.pipe(res);

  const releaseFiles = [
    'server.ts',
    'index.html',
    'sw.js',
    'package.json',
    'tsconfig.json',
    'render.yaml',
    'Procfile',
    'README.md',
    'metadata.json'
  ];

  for (const file of releaseFiles) {
    const fullPath = path.join(__dirname, file);
    if (fs.existsSync(fullPath)) {
      archive.file(fullPath, { name: file });
    }
  }

  const releaseDirs = ['src', 'public'];
  for (const dir of releaseDirs) {
    const dirPath = path.join(__dirname, dir);
    if (fs.existsSync(dirPath)) {
      archive.directory(dirPath, dir);
    }
  }

  archive.finalize();
});

app.get('/api/feature-flags', (req: Request, res: Response) => {
  res.json({
    status: 'SUCCESS',
    version: APP_VERSION,
    flags: getFeatureFlags(),
  });
});

app.get('/api/model-specs', (req: Request, res: Response) => {
  res.json({
    status: 'SUCCESS',
    version: APP_VERSION,
    terminologyVersion: BILINGUAL_STYLE_POLICY.version,
    totalSpecs: getModelSpecList().length,
    registry: MODEL_SPEC_REGISTRY,
  });
});

app.get('/api/terminology', (req: Request, res: Response) => {
  res.json({
    status: 'SUCCESS',
    version: APP_VERSION,
    terminologyVersion: BILINGUAL_STYLE_POLICY.version,
    stylePolicy: BILINGUAL_STYLE_POLICY,
    totalConcepts: getAllConcepts().length,
    dictionary: FINANCIAL_TERMINOLOGY_DICTIONARY,
  });
});

// Phase 1/2 Bug-Fix Diagnostic Endpoint: Inspect exact HTTP status, Content-Type, and HTML rejection events per provider
app.get('/api/provider-diagnostics', async (req: Request, res: Response) => {
  const probe = req.query.probe === '1' || req.query.probe === 'true';
  const intervalQuery = (req.query.interval as string) || '15m';
  const interval = VALID_INTERVALS[intervalQuery] ? intervalQuery : '15m';
  const wf = probe
    ? await fetchVerifiedMarketWaterfall(interval)
    : getLatestWaterfallSnapshot(interval) || (await fetchVerifiedMarketWaterfall(interval));
  const latestWaterfall = wf
    ? {
        snapshotId: wf.snapshotId,
        snapshotTimestampIso: wf.snapshotTimestampIso,
        systemState: wf.systemState,
        activeTier: wf.activeTier,
        activeProvider: wf.activeProvider,
        activeSymbol: wf.activeSymbol,
        instrumentIdentity: wf.instrumentIdentity || 'PAXG_SPOT_TOKEN',
        freshnessAgeSec: wf.freshnessAgeSec,
        tierDiagnostics: wf.diagnostics,
      }
    : null;
  const httpEvents = getProviderHttpDiagnostics();
  const htmlRejectedEvents = httpEvents.filter(e => e.isHtmlOrNonJson || e.outcome === 'NON_JSON_HTML_REJECTED');
  const authHealth = resolveAuthoritativeHealthState({
    hasServerSnapshot: Boolean(wf),
    systemState: wf?.systemState,
    activeProvider: wf?.activeProvider,
    instrumentIdentity: wf?.instrumentIdentity,
    candleCount: wf?.candles?.length,
    isBooting: !wf,
  });
  markUnifiedDiagnosticsInitialized(
    'API_TRANSPORT',
    true,
    `Served /api/provider-diagnostics (interval=${interval}, authHealth=${authHealth}).`
  );
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.json({
    status: 'SUCCESS',
    version: APP_VERSION,
    buildTime: BUILD_TIME,
    timestampIso: new Date().toISOString(),
    snapshotId: wf?.snapshotId || null,
    authoritativeHealthState: authHealth,
    totalHttpEventsLogged: httpEvents.length,
    htmlOrNonJsonRejectionsCount: htmlRejectedEvents.length,
    htmlRejectedProviders: Array.from(new Set(htmlRejectedEvents.map(e => e.providerName))),
    latestWaterfall,
    recentProviderEvents: httpEvents.slice(0, 30),
    systemWarningsErrors: getSystemWarningErrorLog().slice(0, 40),
    unifiedDiagnostics: getUnifiedDiagnosticsSnapshot(authHealth),
  });
});

// Phase 5 Validation Layer Endpoint: Retrieve Causal Walk-Forward Evaluation Scorecard
app.get('/api/validation-scorecard', async (req: Request, res: Response) => {
  const intervalQuery = (req.query.interval as string) || '15m';
  const interval = VALID_INTERVALS[intervalQuery] ? intervalQuery : '15m';
  const assetQuery = ((req.query.asset || req.query.symbol || '') as string).toUpperCase();
  const activeAsset = resolveAssetClass({ asset: assetQuery, symbol: assetQuery });
  let scorecard = getLatestValidationScorecard(interval, activeAsset);
  if (!scorecard) {
    const [wf, macro] = await Promise.all([
      fetchVerifiedMarketWaterfall(interval, { asset: activeAsset }),
      fetchVerifiedMacroWaterfall(),
    ]);
    if (wf.candles.length >= 26) {
      scorecard = evaluateCausalWalkForwardValidation({
        candles: wf.candles,
        liveMacro: macro,
        assetClass: activeAsset,
        instrumentIdentity:
          wf.instrumentIdentity || (activeAsset === 'BTC' ? 'BTC_SPOT_USD' : 'PAXG_SPOT_TOKEN'),
        timeframe: interval,
        intervalStepSeconds: VALID_INTERVALS[interval],
      });
    }
  }
  res.json({
    status: 'SUCCESS',
    version: APP_VERSION,
    assetClass: activeAsset,
    timeframe: interval,
    scorecard,
  });
});

// Block direct HTTP access to server source code, scripts, fixtures, and configuration files
app.use((req, res, next) => {
  const lowerPath = req.path.toLowerCase();
  if (
    lowerPath === '/server.ts' ||
    lowerPath === '/package.json' ||
    lowerPath === '/tsconfig.json' ||
    lowerPath === '/render.yaml' ||
    lowerPath === '/procfile' ||
    lowerPath.startsWith('/src/') ||
    lowerPath.startsWith('/scripts/') ||
    lowerPath.startsWith('/data/') ||
    lowerPath.startsWith('/fixtures/') ||
    lowerPath.startsWith('/.env') ||
    lowerPath.startsWith('/.git') ||
    lowerPath.endsWith('.ts')
  ) {
    return res.status(403).json({
      status: 'FORBIDDEN',
      error: 'Direct HTTP access to internal source, scripts, or configuration files is forbidden.',
    });
  }
  next();
});

app.get('/sw.js', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.sendFile(path.join(__dirname, 'sw.js'));
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/index.html', (req: Request, res: Response) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const observer = new AdaptiveDPObserver();
const btcObserver = new AdaptiveDPObserver();

const VALID_INTERVALS: Record<string, number> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
};

interface CachedForecast {
  timestamp: number;
  data: any;
}
const forecastCache = new Map<string, CachedForecast>();
let lastVerifiedCalibration: EmpiricalCalibrationBundle | null = null;

app.get('/api/parameter-registry', async (req: Request, res: Response) => {
  if (!lastVerifiedCalibration) {
    const wf = await fetchVerifiedMarketWaterfall('15m');
    if (wf.candles.length >= 20) {
      lastVerifiedCalibration = buildEmpiricalCalibrationBundle(wf.candles);
    }
  }
  res.json({
    status: 'SUCCESS',
    version: APP_VERSION,
    calibration: lastVerifiedCalibration,
    modelSpecRegistry: MODEL_SPEC_REGISTRY,
  });
});

app.get('/api/diagnosis', async (req: Request, res: Response) => {
  const nowIso = new Date().toISOString().replace('T', ' ').substring(0, 19) + ' UTC';
  const [wf, macro, news] = await Promise.all([
    fetchVerifiedMarketWaterfall('15m'),
    fetchVerifiedMacroWaterfall(),
    fetchVerifiedMacroNews(),
  ]);
  const basis = computeCointegrationBasis(
    wf.candles[wf.candles.length - 1]?.close || observer.lastPrice,
    wf.candles,
    wf.secondaryBenchmark
  );
  const pca = computeOrthogonalMacroFactors(macro, wf.candles, basis);
  const report = buildDiagnosisReport({
    nowIso,
    wf,
    macro,
    news,
    basis,
    pca,
    observerInst: observer,
  });

  res.json({
    status: 'SUCCESS',
    systemState: wf.systemState,
    activeTier: wf.activeTier,
    activeProvider: wf.activeProvider,
    report,
  });
});

async function handleForecastRequest(req: Request, res: Response) {
  const intervalQuery = (req.query.interval as string) || '15m';
  const interval = VALID_INTERVALS[intervalQuery] ? intervalQuery : '15m';
  const intervalStepSeconds = VALID_INTERVALS[interval];
  const simulateFailure = (req.query.simulateFailure as string) || '';
  const fixtureReplay = req.query.fixtureReplay === '1' || req.query.fixtureReplay === 'true';
  const forceRefresh = req.query.forceRefresh === '1' || req.query.forceRefresh === 'true';
  const assetQuery = ((req.query.asset || req.query.symbol || '') as string).toUpperCase();
  const activeAsset = resolveAssetClass({
    asset: req.path === '/api/btc-forecast' ? 'BTC' : assetQuery,
    symbol: assetQuery,
  });
  const rawPaxgRequested = req.query.rawPaxg === '1' || req.query.rawPaxg === 'true';
  const cacheKey =
    activeAsset === 'BTC'
      ? `BTC:${interval}`
      : rawPaxgRequested
        ? `RAW_PAXG:${interval}`
        : interval;
  const activeObserver = activeAsset === 'BTC' ? btcObserver : observer;

  const cached = forecastCache.get(cacheKey);
  if (!simulateFailure && !fixtureReplay && !forceRefresh && cached && Date.now() - cached.timestamp < 10000) {
    return res.json(cached.data);
  }

  const softTimeout = <T,>(p: Promise<T>, ms: number, fallback: T): Promise<T> =>
    Promise.race([
      p.catch(() => fallback),
      new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
    ]);

  try {
    const fallbackNewsFeed = {
      status: 'NEWS_FEED_UNAVAILABLE' as const,
      events: [],
      diagnostics: [],
      fetchedAtIso: new Date().toISOString(),
    };
    const [waterfall, liveMacro, realNewsFeed] = await Promise.all([
      fetchVerifiedMarketWaterfall(interval, { simulateFailure, fixtureReplay, asset: activeAsset }),
      fetchVerifiedMacroWaterfall({ simulateFailure }),
      softTimeout(fetchVerifiedMacroNews({ simulateFailure }), 3200, fallbackNewsFeed as any),
    ]);

    if (waterfall.systemState === 'HALTED_DEGRADED' || waterfall.candles.length === 0) {
      const haltedPayload = {
        ...buildHaltedDegradedForecastPayload({
          waterfall,
          liveMacro,
          realNewsFeed,
          observerInst: activeObserver,
          interval,
          intervalStepSeconds,
          appVersion: APP_VERSION,
          cachedData: cached?.data,
        }),
        asset: activeAsset,
        activeAsset,
        buildTime: BUILD_TIME,
        systemWarningsErrors: getSystemWarningErrorLog().slice(0, 40),
      };
      return res.json(haltedPayload);
    }

    const candles = waterfall.candles;
    assertVerifiedProvenance(candles, {
      providerName: waterfall.activeProvider,
      symbol: waterfall.activeSymbol,
      endpoint: waterfall.activeEndpoint,
      tier: waterfall.activeTier as ProviderTier,
    });

    const quantOut = evaluatePureQuantPipeline(
      candles,
      liveMacro,
      waterfall.secondaryBenchmark,
      intervalStepSeconds,
      activeObserver,
      waterfall.systemState,
      waterfall.activeTier,
      waterfall.htfDailyCandles
    );

    if (activeAsset === 'GOLD') {
      lastVerifiedCalibration = quantOut.calibration;
    }

    const resolvedInstrumentIdentity =
      waterfall.instrumentIdentity || (activeAsset === 'BTC' ? 'BTC_SPOT_USD' : 'PAXG_SPOT_TOKEN');

    const validationScorecard = evaluateCausalWalkForwardValidation({
      candles,
      liveMacro,
      assetClass: activeAsset,
      instrumentIdentity: resolvedInstrumentIdentity,
      timeframe: interval,
      intervalStepSeconds,
    });

    const dataReliability = computeDataReliability(
      waterfall,
      activeObserver,
      quantOut.vpinTelemetry,
      quantOut.pcaFactors,
      liveMacro,
      quantOut.cointegrationBasis,
      realNewsFeed,
      candles,
      intervalStepSeconds
    );

    if (!simulateFailure && activeAsset === 'GOLD') {
      triggerNonBlockingMultiTimeframeBootstrap({ fixtureReplay });
    }

    const parallelUniverse = evaluateParallelUniverseAndAwarenessCore({
      candles,
      liveMacro,
      secondaryBenchmark: waterfall.secondaryBenchmark,
      verifiedVenueCameras: waterfall.verifiedVenueCameras,
      macroNews: realNewsFeed.events,
      htfDailyCandles: waterfall.htfDailyCandles,
      interval,
      intervalStepSeconds,
      snapshotId: waterfall.snapshotId || `gdf-snap-${activeAsset === 'BTC' ? 'btc-' : ''}${interval}-${Date.now()}`,
      instrumentIdentity: waterfall.instrumentIdentity || (activeAsset === 'BTC' ? 'BTC_SPOT_USD' : 'PAXG_SPOT_TOKEN'),
      systemState: waterfall.systemState,
      activeProvider: waterfall.activeProvider,
      activeSymbol: waterfall.activeSymbol,
      activeEndpoint: waterfall.activeEndpoint,
      activeTier: waterfall.activeTier,
    });

    // Ensure Eight-Step Scientific Discovery Cycle telemetry is populated on the active snapshot
    let sciCycleTel = getScientificDiscoveryCycleTelemetry();
    if (activeAsset === 'GOLD') {
      if (!sciCycleTel.activeCase && candles.length >= 25) {
        try {
          sciCycleTel = executeEightStepScientificDiscoveryCycle({
            timeframe: interval,
            candles,
            liveMacro,
            secondaryBenchmark: waterfall.secondaryBenchmark,
            verifiedVenueCameras: waterfall.verifiedVenueCameras,
            systemState: waterfall.systemState,
            authorizeIntegrationMode: 'NONE',
          }).telemetry;
        } catch {
          sciCycleTel = getScientificDiscoveryCycleTelemetry();
        }
      } else if (sciCycleTel.machineState === 'MONITORING' && candles.length >= 25) {
        try {
          runMonitorStage(sciCycleTel.activeCase, {
            timeframe: interval,
            candles,
            liveMacro,
            secondaryBenchmark: waterfall.secondaryBenchmark,
            verifiedVenueCameras: waterfall.verifiedVenueCameras,
            systemState: waterfall.systemState,
          });
          sciCycleTel = getScientificDiscoveryCycleTelemetry();
        } catch {
          // Keep current telemetry
        }
      }
    }
    parallelUniverse.scientificDiscoveryCycle = sciCycleTel;

    // Dedicated BDF-B (Bitcoin Full Brain) execution when AssetClass === 'BTC'
    let bdfBEngine = null;
    if (activeAsset === 'BTC') {
      const leverageSeries = !simulateFailure && !fixtureReplay
        ? await fetchVerifiedBtcDerivativesSeries(candles)
        : undefined;
      bdfBEngine = runBtcForecastEngine({
        candles,
        intervalStepSeconds,
        horizonSteps: 24,
        leverageSeries,
      });
      parallelUniverse.liveEnsemble = bdfBEngine.liveEnsemblePlume;
      parallelUniverse.candidateEnsemble = bdfBEngine.candidateEnsemblePlume;
    }

    const activeLiveEnsemble =
      bdfBEngine
        ? bdfBEngine.liveEnsemblePlume
        : parallelUniverse.liveEnsemble && parallelUniverse.liveEnsemble.medianTrack.length > 0
        ? parallelUniverse.liveEnsemble
        : quantOut.ensemble;

    // Append point-in-time live forecast to immutable append-only ledger (Phase A.6)
    try {
      const originBar = candles[candles.length - 1];
      if (originBar && activeLiveEnsemble?.medianTrack?.length > 0) {
        const snapId =
          waterfall.snapshotId ||
          `gdf-snap-${activeAsset === 'BTC' ? 'btc-' : ''}${interval}-${originBar.time}`;
        for (const hStep of [1, 5, 15]) {
          const idx = hStep - 1;
          if (idx < activeLiveEnsemble.medianTrack.length) {
            const q50 = activeLiveEnsemble.medianTrack[idx]?.value ?? originBar.close;
            const q05 = activeLiveEnsemble.lower05[idx]?.value ?? q50 * 0.99;
            const q25 = activeLiveEnsemble.lower25[idx]?.value ?? q50 * 0.995;
            const q75 = activeLiveEnsemble.upper75[idx]?.value ?? q50 * 1.005;
            const q95 = activeLiveEnsemble.upper95[idx]?.value ?? q50 * 1.01;
            const meanLogReturn = Math.log(Math.max(1e-6, q50) / Math.max(1e-6, originBar.close));
            const stdLogReturn = Math.max(
              1e-6,
              Math.log(Math.max(1e-6, q75) / Math.max(1e-6, q25)) / (2 * 0.6744897501960817)
            );
            appendPointInTimeForecastLedgerEntry({
              originTimestampSec: originBar.time,
              horizonBars: hStep,
              horizonStepSeconds: intervalStepSeconds,
              assetClass: activeAsset,
              instrumentIdentity: resolvedInstrumentIdentity,
              timeframe: interval,
              dataSnapshotId: snapId,
              modelVersion: APP_VERSION,
              trackRole: 'INCUMBENT_LIVE',
              entrySourceType:
                fixtureReplay || simulateFailure || waterfall.isFixtureReplay || waterfall.systemState === 'FIXTURE_REPLAY'
                  ? 'FIXTURE_OR_BACKTEST'
                  : 'LIVE_PROSPECTIVE',
              originClose: originBar.close,
              predictiveDistribution: {
                meanLogReturn: 0,
                stdLogReturn,
                degreesOfFreedom: null,
                pointPrice: originBar.close,
                q05,
                q25,
                q50: originBar.close,
                q75,
                q95,
                probUp: 0.5,
              },
            });
          }
        }
      }
    } catch {
      // Non-fatal ledger write guard
    }

    const prospectiveLedgerAccuracy = evaluateLedgerLiveAccuracy({
      namespaceKey: `${activeAsset}:${resolvedInstrumentIdentity}:${interval}`,
      enforceMinSamplePublicationGate: true,
    }).scorecard;

    const macroCalendar = getVerifiedMacroCalendarFeed();
    const macroTransmission = evaluateMacroTransmissionMechanisms({
      currentGoldPriceUsd: quantOut.currentPrice,
      currentTipsRealYield10Y: liveMacro ? liveMacro.tipsRealYield10Y : 2.65,
      currentDxyIndex: liveMacro ? liveMacro.dxyIndex : 103.42,
      events: macroCalendar.events,
      politicalIntelligence: macroCalendar.politicalIntelligence,
    });

    // Continuous transparent PAXG -> XAUUSD Spot Conversion for Gold default chart view
    const rawPaxgMode = req.query.rawPaxg === '1' || req.query.rawPaxg === 'true';
    const isPaxgGoldFeed =
      activeAsset === 'GOLD' &&
      !fixtureReplay &&
      !simulateFailure &&
      !rawPaxgMode &&
      (waterfall.instrumentIdentity === 'PAXG_SPOT_TOKEN' || String(waterfall.activeSymbol || '').toUpperCase().includes('PAXG'));

    // Run auxiliary cross-asset summary and PAXG -> XAUUSD spot basis conversion in parallel with strict time bounds
    const [crossAssetTickers, spotBasisConversion] = await Promise.all([
      !simulateFailure && !fixtureReplay
        ? softTimeout(fetchCrossAssetTickerSummary(interval), 2400, null)
        : Promise.resolve(null),
      isPaxgGoldFeed
        ? softTimeout(computePaxgToXauUsdSpotBasis(quantOut.currentPrice, false), 2800, null)
        : Promise.resolve(null),
    ]);
    const spotShiftUsd =
      spotBasisConversion && spotBasisConversion.isConverted ? spotBasisConversion.basisUsd : 0;

    const shiftTrack = (track: any[] | undefined) =>
      Array.isArray(track) && spotShiftUsd !== 0
        ? track.map((pt) => ({ ...pt, value: Number((pt.value + spotShiftUsd).toFixed(2)) }))
        : track;

    const displayCandles = spotShiftUsd !== 0 ? applySpotBasisToCandles(candles, spotShiftUsd) : candles;
    const displayCurrentPrice = Number((quantOut.currentPrice + spotShiftUsd).toFixed(2));
    const baseEquilibrium =
      activeAsset === 'BTC' && bdfBEngine
        ? bdfBEngine.equilibriumAnchorUsd
        : activeAsset === 'GOLD' &&
          parallelUniverse.liveArchitecture.promotionMode !== 'INITIAL_BASELINE' &&
          parallelUniverse.liveArchitecture.compositeEquilibriumAnchor > 0
        ? parallelUniverse.liveArchitecture.compositeEquilibriumAnchor
        : quantOut.equilibriumPrice;
    const displayEquilibriumPrice = Number((baseEquilibrium + spotShiftUsd).toFixed(2));
    const displayEnsemble =
      activeLiveEnsemble && spotShiftUsd !== 0
        ? {
            ...activeLiveEnsemble,
            medianTrack: shiftTrack(activeLiveEnsemble.medianTrack),
            upper75: shiftTrack(activeLiveEnsemble.upper75),
            lower25: shiftTrack(activeLiveEnsemble.lower25),
            upper95: shiftTrack(activeLiveEnsemble.upper95),
            lower05: shiftTrack(activeLiveEnsemble.lower05),
            experimentalDriftTrack: shiftTrack(activeLiveEnsemble.experimentalDriftTrack),
          }
        : activeLiveEnsemble;
    const displayIsobars =
      Array.isArray(quantOut.isobars) && spotShiftUsd !== 0
        ? quantOut.isobars.map((iso: any) => ({ ...iso, price: Number((iso.price + spotShiftUsd).toFixed(2)) }))
        : quantOut.isobars;

    const payload = {
      status: 'SUCCESS',
      snapshotId: waterfall.snapshotId,
      snapshotTimestampIso: waterfall.snapshotTimestampIso,
      systemState: waterfall.systemState,
      isHalted: false,
      isSynthetic: false,
      isFixtureReplay: Boolean(waterfall.isFixtureReplay || waterfall.systemState === 'FIXTURE_REPLAY'),
      instrumentIdentity: waterfall.instrumentIdentity || (activeAsset === 'BTC' ? 'BTC_SPOT_USD' : 'PAXG_SPOT_TOKEN'),
      priceReferenceMode:
        spotShiftUsd !== 0
          ? 'XAUUSD_SPOT_REFERENCED_VIA_PAXG'
          : activeAsset === 'BTC'
            ? 'BTC_SPOT_NATIVE'
            : 'RAW_PRIMARY_FEED',
      rawPaxgPrice: isPaxgGoldFeed ? quantOut.currentPrice : null,
      spotBasisConversion,
      asset: activeAsset,
      activeAsset,
      assetClass: activeAsset,
      engineId: activeAsset === 'BTC' ? 'BDF-B' : 'GDF-G',
      bdfBEngine,
      crossAssetTickers,
      activeTier: waterfall.activeTier,
      activeProvider: waterfall.activeProvider,
      activeSymbol: waterfall.activeSymbol,
      haltReasonEn: waterfall.haltReasonEn ? sanitizeUserFacingHaltReason(waterfall.haltReasonEn, 'en') : null,
      haltReasonFa: waterfall.haltReasonFa ? sanitizeUserFacingHaltReason(waterfall.haltReasonFa, 'fa') : null,
      providerDiagnostics: waterfall.diagnostics,
      systemWarningsErrors: getSystemWarningErrorLog().slice(0, 40),
      version: APP_VERSION,
      buildTime: BUILD_TIME,
      timestamp: Math.floor(Date.now() / 1000),
      timeframe: interval,
      timeframeStepSeconds: intervalStepSeconds,
      currentPrice: displayCurrentPrice,
      equilibriumPrice: displayEquilibriumPrice,
      atr: quantOut.atr,
      atmosphericState: quantOut.atmosphericState,
      barometerStatus: quantOut.barometerStatus,
      macroYieldFeed: liveMacro,
      multiTimeframeMatrix: quantOut.multiTimeframe.matrix,
      multiTimeframeSummary: quantOut.multiTimeframe.confluenceSummary,
      multiTimeframeConfluenceScore: quantOut.multiTimeframe.confluenceScore,
      directionalPressure: quantOut.directionalPressure,
      macroWindVector: quantOut.macroWindVector,
      vpinTelemetry: quantOut.vpinTelemetry,
      volumeClockTelemetry: quantOut.volumeClockTelemetry,
      sweepDiscriminator: quantOut.sweepDiscriminator,
      liquidityEngine: quantOut.liquidityEngine,
      morseManifold: quantOut.morseManifold,
      cointegrationBasis: quantOut.cointegrationBasis,
      pcaMacroFactors: quantOut.pcaFactors,
      observerTelemetry: quantOut.observerTelemetry,
      garchVolatility: quantOut.garchVolatility,
      parameterRegistry: quantOut.calibration.registry,
      modelSpecRegistry: MODEL_SPEC_REGISTRY,
      isobars: displayIsobars,
      flowField: quantOut.flowField,
      ensemble: displayEnsemble,
      macroNews: realNewsFeed.events,
      macroNewsStatus: realNewsFeed,
      macroCalendar: macroCalendar.events,
      macroCalendarStatus: macroCalendar,
      politicalIntelligence: macroCalendar.politicalIntelligence,
      macroTransmission,
      candles: displayCandles,
      dataReliability,
      validationScorecard,
      prospectiveLedgerAccuracy,
      liveRecorderStatus: liveMicrostructureRecorder.getStatus(),
      productHonestyPolicy: {
        defaultLiveDrift: 0,
        directionalCallsEnabled: false,
        accuracySource: 'PROSPECTIVE_LIVE_LEDGER_ONLY',
        minRequiredLiveSamplePerCell: 197,
      },
      parallelUniverse,
      scientificCore: parallelUniverse.scientificCore,
      scientificScoreboard: parallelUniverse.scientificCore?.scientificScoreboard,
      orbSnapshot: evaluateAssetOpeningRangeBreakout({
        asset: activeAsset === 'BTC' ? 'BTC' : 'XAUUSD',
        candles: displayCandles,
        intervalStepSeconds,
        windowMinutes: req.query.orbMinutes === '30' ? 30 : 15,
        btcAnchorMode:
          req.query.btcOrbAnchor === 'UTC_0000_DAILY_RESET'
            ? 'UTC_0000_DAILY_RESET'
            : 'NY_0930_ET_CONVENTIONAL',
        atr: quantOut.atr,
      }),
    };

    if (!simulateFailure && !fixtureReplay) {
      forecastCache.set(cacheKey, { timestamp: Date.now(), data: payload });
    }
    res.json(payload);
  } catch (err: any) {
    console.warn('Forecast waterfall critical error (logged server-side):', err?.message);
    const fallbackHalted = buildHaltedDegradedForecastPayload({
      waterfall: {
        systemState: 'HALTED_DEGRADED',
        activeTier: 'NONE_HALTED',
        activeProvider: 'ALL_PROVIDERS_FAILED',
        activeSymbol: 'NONE',
        activeEndpoint: 'NONE',
        candles: [],
        secondaryBenchmark: null,
        diagnostics: [],
        haltReasonEn: sanitizeUserFacingHaltReason(err?.message, 'en'),
        haltReasonFa: sanitizeUserFacingHaltReason(err?.message, 'fa'),
        freshnessAgeSec: 999999,
      },
      liveMacro: {
        status: 'MACRO_FEED_UNAVAILABLE',
        source: 'UNAVAILABLE',
        respondingSources: [],
        nominal10Y: 0,
        tipsRealYield10Y: 0,
        breakevenInflation10Y: 0,
        dxyIndex: 0,
        realYieldGravity: 0,
        dollarDrag: 0,
        centralBankTide: 0,
        netMacroLift: 0,
        lastUpdated: new Date().toISOString(),
        sanityCheckZScore: 0,
        outliersRejected: [],
      },
      realNewsFeed: {
        status: 'UNAVAILABLE',
        activeSources: [],
        failedSources: [],
        events: [],
        lastFetchedIso: new Date().toISOString(),
        unavailableMessageEn: 'News feed unavailable during system halt.',
        unavailableMessageFa: 'جریان اخبار در زمان توقف سیستم در دسترس نیست.',
      },
      observerInst: activeObserver,
      interval,
      intervalStepSeconds,
      appVersion: APP_VERSION,
      cachedData: cached?.data,
    });
    res.status(503).json({
      ...fallbackHalted,
      asset: activeAsset,
      activeAsset,
      buildTime: BUILD_TIME,
      systemWarningsErrors: getSystemWarningErrorLog().slice(0, 40),
    });
  }
}

app.get('/api/market-tickers', async (req: Request, res: Response) => {
  const intervalQuery = (req.query.interval as string) || '15m';
  const interval = VALID_INTERVALS[intervalQuery] ? intervalQuery : '15m';
  try {
    const summary = await fetchCrossAssetTickerSummary(interval);
    res.json({
      status: 'SUCCESS',
      timeframe: interval,
      gold: summary.gold,
      btc: summary.btc,
      timestampIso: new Date().toISOString(),
    });
  } catch (err: any) {
    res.status(500).json({
      status: 'ERROR',
      error: err?.message || 'Failed to fetch cross-asset tickers',
    });
  }
});

app.get('/api/gold-forecast', handleForecastRequest);
app.get('/api/btc-forecast', handleForecastRequest);
app.get('/api/forecast', handleForecastRequest);

// Dedicated independent US100 (Nasdaq-100) primary chart forecast endpoint (free delayed ^NDX / NQ=F / QQQ)
const us100Observer = new AdaptiveDPObserver();
app.get('/api/us100-forecast', async (req: Request, res: Response) => {
  const intervalQuery = (req.query.interval as string) || '15m';
  const interval = VALID_INTERVALS[intervalQuery] ? intervalQuery : '15m';
  const intervalStepSeconds = VALID_INTERVALS[interval];
  const forceRefresh = req.query.forceRefresh === '1' || req.query.forceRefresh === 'true';
  try {
    const [us100, liveMacro, realNewsFeed] = await Promise.all([
      fetchVerifiedUs100Waterfall(interval, forceRefresh),
      fetchVerifiedMacroWaterfall({}),
      fetchVerifiedMacroNews({}),
    ]);

    if (us100.systemState === 'HALTED_DEGRADED' || us100.candles.length === 0) {
      return res.status(503).json({
        status: 'HALTED_DEGRADED',
        systemState: 'HALTED_DEGRADED',
        isHalted: true,
        isSynthetic: false,
        asset: 'US100',
        activeAsset: 'US100',
        assetClass: 'US100',
        instrumentIdentity: us100.instrumentIdentity,
        activeProvider: us100.activeProvider,
        activeSymbol: us100.activeSymbol,
        haltReasonEn: us100.haltReasonEn || 'US100 free feeds unavailable; zero synthetic candles fabricated.',
        timeframe: interval,
        timeframeStepSeconds: intervalStepSeconds,
        candles: [],
      });
    }

    const candles = us100.candles;
    const secondaryBenchForQuant = us100.secondaryBenchmark
      ? {
          provider: us100.secondaryBenchmark.provider,
          symbol: us100.secondaryBenchmark.symbol,
          candles: us100.secondaryBenchmark.candles,
          crossVenueSpreadUsd: us100.secondaryBenchmark.spreadVsPrimary,
          crossVenueZScore: 0,
          isOutlierDislocation: Math.abs(us100.secondaryBenchmark.spreadPct) > 2.5,
        }
      : null;

    const quantOut = evaluatePureQuantPipeline(
      candles,
      liveMacro,
      secondaryBenchForQuant,
      intervalStepSeconds,
      us100Observer,
      us100.systemState === 'OPERATIONAL_LIVE' ? 'LIVE_NOMINAL' : us100.systemState,
      us100.activeTier as any,
      undefined,
    );

    const orbSnapshot = evaluateAssetOpeningRangeBreakout({
      asset: 'US100',
      candles,
      intervalStepSeconds,
      windowMinutes: req.query.orbMinutes === '30' ? 30 : 15,
      atr: quantOut.atr,
    });

    res.json({
      status: 'SUCCESS',
      snapshotId: us100.snapshotId,
      snapshotTimestampIso: us100.snapshotTimestampIso,
      systemState: us100.systemState,
      isHalted: false,
      isSynthetic: false,
      isFixtureReplay: false,
      instrumentIdentity: us100.instrumentIdentity,
      asset: 'US100',
      activeAsset: 'US100',
      assetClass: 'US100',
      engineId: 'GDF-US100',
      activeTier: us100.activeTier,
      activeProvider: us100.activeProvider,
      activeSymbol: us100.activeSymbol,
      delayClass: us100.delayClass,
      delayDisclosure: us100.delayDisclosure,
      secondaryBenchmark: us100.secondaryBenchmark
        ? {
            provider: us100.secondaryBenchmark.provider,
            symbol: us100.secondaryBenchmark.symbol,
            instrumentIdentity: us100.secondaryBenchmark.instrumentIdentity,
            latestClose: us100.secondaryBenchmark.latestClose,
            spreadVsPrimary: us100.secondaryBenchmark.spreadVsPrimary,
            spreadPct: us100.secondaryBenchmark.spreadPct,
          }
        : null,
      version: APP_VERSION,
      buildTime: BUILD_TIME,
      timestamp: Math.floor(Date.now() / 1000),
      timeframe: interval,
      timeframeStepSeconds: intervalStepSeconds,
      currentPrice: quantOut.currentPrice,
      equilibriumPrice: quantOut.equilibriumPrice,
      atr: quantOut.atr,
      atmosphericState: quantOut.atmosphericState,
      barometerStatus: quantOut.barometerStatus,
      macroYieldFeed: liveMacro,
      multiTimeframeMatrix: quantOut.multiTimeframe.matrix,
      multiTimeframeSummary: quantOut.multiTimeframe.confluenceSummary,
      multiTimeframeConfluenceScore: quantOut.multiTimeframe.confluenceScore,
      directionalPressure: quantOut.directionalPressure,
      macroWindVector: quantOut.macroWindVector,
      vpinTelemetry: quantOut.vpinTelemetry,
      volumeClockTelemetry: quantOut.volumeClockTelemetry,
      sweepDiscriminator: quantOut.sweepDiscriminator,
      liquidityEngine: quantOut.liquidityEngine,
      morseManifold: quantOut.morseManifold,
      cointegrationBasis: quantOut.cointegrationBasis,
      pcaMacroFactors: quantOut.pcaFactors,
      observerTelemetry: quantOut.observerTelemetry,
      garchVolatility: quantOut.garchVolatility,
      isobars: quantOut.isobars,
      flowField: quantOut.flowField,
      ensemble: quantOut.ensemble,
      macroNews: realNewsFeed.events,
      macroNewsStatus: realNewsFeed,
      candles,
      orbSnapshot,
      dataReliability: {
        overallGrade: 'DELAYED_FREE_PUBLIC',
        compositeScore: 84,
        summaryEn: `${us100.activeSymbol} (${us100.instrumentIdentity}) free delayed public feed verified (${candles.length} bars).`,
      },
      productHonestyPolicy: {
        defaultLiveDrift: 0,
        directionalCallsEnabled: false,
        accuracySource: 'PROSPECTIVE_LIVE_LEDGER_ONLY',
        minRequiredLiveSamplePerCell: 197,
      },
    });
  } catch (err: any) {
    res.status(503).json({
      status: 'ERROR',
      asset: 'US100',
      error: err?.message || 'Failed to evaluate US100 forecast.',
    });
  }
});

app.get('/api/btc-engine', async (req: Request, res: Response) => {
  const intervalQuery = (req.query.interval as string) || '15m';
  const interval = VALID_INTERVALS[intervalQuery] ? intervalQuery : '15m';
  const intervalStepSeconds = VALID_INTERVALS[interval];
  const simulateFailure = (req.query.simulateFailure as string) || '';
  const fixtureReplay = req.query.fixtureReplay === '1' || req.query.fixtureReplay === 'true';
  try {
    const waterfall = await fetchVerifiedMarketWaterfall(interval, {
      simulateFailure,
      fixtureReplay,
      asset: 'BTC',
    });
    if (waterfall.systemState === 'HALTED_DEGRADED' || waterfall.candles.length === 0) {
      return res.status(503).json({
        ok: false,
        assetClass: 'BTC',
        version: 'BDF-B-1.0.0',
        error: waterfall.haltReasonEn || 'BTC spot waterfall unavailable',
      });
    }
    const leverageSeries = !simulateFailure && !fixtureReplay
      ? await fetchVerifiedBtcDerivativesSeries(waterfall.candles)
      : undefined;
    const out = runBtcForecastEngine({
      candles: waterfall.candles,
      intervalStepSeconds,
      horizonSteps: 24,
      leverageSeries,
    });
    res.json(out);
  } catch (err: any) {
    res.status(500).json({
      ok: false,
      assetClass: 'BTC',
      version: 'BDF-B-1.0.0',
      error: err?.message || 'BDF-B execution error',
    });
  }
});

// Intelligence & Awareness Core + Parallel Universe + Scientific Core MMI Endpoints
app.get('/api/scientific-core', (req: Request, res: Response) => {
  const snapshot = getIntelligenceCoreStateSnapshot();
  res.json({
    status: 'SUCCESS',
    version: APP_VERSION,
    buildTime: BUILD_TIME,
    timestampIso: new Date().toISOString(),
    scientificCore: snapshot.scientificCore || null,
    scientificScoreboard: snapshot.scientificCore?.scientificScoreboard || null,
    latentMathWriteBack: snapshot.latentMathWriteBack,
    persistedResidualCount: snapshot.persistedResidualCount,
  });
});

app.get('/api/pulse-intelligence', (_req: Request, res: Response) => {
  const snapshot = getIntelligenceCoreStateSnapshot();
  res.json({
    status: 'SUCCESS',
    version: APP_VERSION,
    buildTime: BUILD_TIME,
    timestampIso: new Date().toISOString(),
    pulseIntelligence: snapshot.pulseIntelligence || null,
    scientificCore: snapshot.scientificCore || null,
    marketAwarenessState: snapshot.marketAwarenessState || null,
  });
});

app.get('/api/intelligence-core', (req: Request, res: Response) => {
  res.json({
    status: 'SUCCESS',
    version: APP_VERSION,
    buildTime: BUILD_TIME,
    timestampIso: new Date().toISOString(),
    ...getIntelligenceCoreStateSnapshot(),
    scientificDiscoveryCycle: getScientificDiscoveryCycleTelemetry(),
  });
});

app.get('/api/intelligence-core/persistence-health', (req: Request, res: Response) => {
  const persistenceHealth = getArchitecturePersistenceHealth();
  const mtfBootstrap = getMultiTimeframeBootstrapState();
  res.json({
    status: 'SUCCESS',
    version: APP_VERSION,
    buildTime: BUILD_TIME,
    timestampIso: new Date().toISOString(),
    persistenceHealth,
    mtfBootstrap,
  });
});

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx > 0) {
      const key = part.slice(0, eqIdx).trim();
      const val = part.slice(eqIdx + 1).trim();
      if (key) {
        try {
          out[key] = decodeURIComponent(val);
        } catch {
          out[key] = val;
        }
      }
    }
  }
  return out;
}

const handleOperatorSessionEndpoint = async (req: Request, res: Response) => {
  try {
    const authHeader = (req.headers['authorization'] as string) || '';
    const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : undefined;

    let operatorIdentity = 'OPERATOR_MMI_BROWSER_SESSION';
    let firebaseUserRecord: any = null;

    if (bearerToken && bearerToken.split('.').length === 3) {
      try {
        const decoded = await adminAuth.verifyIdToken(bearerToken);
        operatorIdentity = `FIREBASE_OPERATOR:${decoded.email || decoded.uid}`;
        if (isCloudSqlConfigured()) {
          firebaseUserRecord = await getOrCreateUser(decoded.uid, decoded.email || `${decoded.uid}@firebase.local`, decoded.name);
        }
      } catch {
        // Fallback to standard operator browser session if token is not a Firebase JWT
      }
    }

    const session = issueOperatorSessionCookieAndCsrf(operatorIdentity);
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
    const isSecure = Boolean(req.secure || forwardedProto.includes('https'));
    const cookieFlags = [
      `gdf_operator_session=${encodeURIComponent(session.sessionCookieValue)}`,
      'Path=/',
      'HttpOnly',
      // Use SameSite=None; Secure; Partitioned over HTTPS so cross-site embedded contexts
      // (such as AI Studio preview iframes) store and transmit the HttpOnly session cookie,
      // while CSRF protection remains strictly enforced by the server-bound X-GDF-CSRF-Token.
      isSecure ? 'SameSite=None' : 'SameSite=Lax',
      'Max-Age=28800',
    ];
    if (isSecure) {
      cookieFlags.push('Secure', 'Partitioned');
    }
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Set-Cookie', cookieFlags.join('; '));
    res.json({
      status: 'SUCCESS',
      csrfToken: session.csrfToken,
      expiresAtIso: session.expiresAtIso,
      operatorIdentity,
      firebaseUser: firebaseUserRecord,
      cloudSqlConfigured: isCloudSqlConfigured(),
    });
  } catch (err: any) {
    res.status(500).json({
      status: 'ERROR',
      error: err?.message || 'Failed to establish operator session.',
    });
  }
};

app.get('/api/auth/operator-session', handleOperatorSessionEndpoint);
app.post('/api/auth/operator-session', handleOperatorSessionEndpoint);

function requireOperatorMutationAuth(endpointPath: string) {
  return async (req: Request, res: Response, next: () => void) => {
    const authHeader = (req.headers['authorization'] as string) || '';
    const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : undefined;
    const actorRole =
      (req.headers['x-gdf-actor-role'] as string) ||
      req.body?.actorRole ||
      req.body?.externalAgentRole ||
      (req.query?.actorRole as string) ||
      undefined;

    let firebaseUser: { uid: string; email?: string } | null = null;
    if (bearerToken && bearerToken.split('.').length === 3) {
      try {
        const decoded = await adminAuth.verifyIdToken(bearerToken);
        firebaseUser = { uid: decoded.uid, email: decoded.email };
        if (isCloudSqlConfigured()) {
          await getOrCreateUser(decoded.uid, decoded.email || `${decoded.uid}@firebase.local`, decoded.name).catch(() => {});
        }
      } catch {
        // Not a valid Firebase ID token; fall through to operatorToken / session cookie checks
      }
    }

    const cookies = parseCookies(req.headers.cookie);
    const sessionCookieValue = cookies['gdf_operator_session'] || undefined;
    const csrfTokenHeader =
      (req.headers['x-gdf-csrf-token'] as string) ||
      req.body?.csrfToken ||
      undefined;

    const operatorToken =
      (req.headers['x-gdf-operator-token'] as string) ||
      (!firebaseUser ? bearerToken : undefined) ||
      req.body?.operatorToken ||
      undefined;

    const authCheck = verifyOperatorMutationAuthorization({
      endpointOrOperation: `${req.method} ${endpointPath}`,
      actorRole,
      operatorToken,
      sessionCookie: sessionCookieValue,
      csrfToken: csrfTokenHeader,
      firebaseUser,
      requestedBy: req.body?.requestedBy || undefined,
    });
    if (!authCheck.authorized) {
      const errStatus =
        authCheck.httpStatus === 403
          ? authCheck.reason.includes('CSRF')
            ? 'FORBIDDEN_CSRF_TOKEN_INVALID'
            : 'FORBIDDEN_READ_ONLY_AUDITOR'
          : 'UNAUTHORIZED_OPERATOR_TOKEN';
      const sessionExpired = Boolean(sessionCookieValue && authCheck.httpStatus === 401);
      const requiresReauth =
        authCheck.httpStatus === 401 || errStatus === 'FORBIDDEN_CSRF_TOKEN_INVALID';
      return res.status(authCheck.httpStatus).json({
        status: errStatus,
        promoted: false,
        authorized: false,
        sessionExpired,
        requiresReauth,
        actorRole: actorRole || authCheck.operatorIdentity,
        error: authCheck.reason,
        reason: authCheck.reason,
        reasonEn: authCheck.reason,
        reasonFa: authCheck.reason,
      });
    }
    (req as any).gdfOperatorIdentity = authCheck.operatorIdentity;
    (req as any).gdfActorRole = actorRole || 'OPERATOR_MMI';
    next();
  };
}

app.post(
  '/api/intelligence-core/bootstrap-mtf',
  requireOperatorMutationAuth('/api/intelligence-core/bootstrap-mtf'),
  async (req: Request, res: Response) => {
    const fixtureReplay = Boolean(req.body?.fixtureReplay);
    const force = Boolean(req.body?.force);
    const mtfBootstrap = await bootstrapMultiTimeframeWaterfallCache({ fixtureReplay, force });
    forecastCache.clear();
    res.json({
      status: 'SUCCESS',
      mtfBootstrap,
      ...getIntelligenceCoreStateSnapshot(),
    });
  }
);

app.post(
  '/api/intelligence-core/reload-store',
  requireOperatorMutationAuth('/api/intelligence-core/reload-store'),
  (req: Request, res: Response) => {
    const persistenceHealth = reloadArchitectureStoreFromDisk();
    forecastCache.clear();
    res.json({
      status: 'SUCCESS',
      persistenceHealth,
      ...getIntelligenceCoreStateSnapshot(),
    });
  }
);

app.post(
  '/api/intelligence-core/promote',
  requireOperatorMutationAuth('/api/intelligence-core/promote'),
  (req: Request, res: Response) => {
    const modeRaw = String(req.body?.mode || 'MANUAL_MMI').toUpperCase();
    const mode: 'MANUAL_MMI' | 'AUTOMATIC_VERIFIED' =
      modeRaw === 'AUTOMATIC_VERIFIED' ? 'AUTOMATIC_VERIFIED' : 'MANUAL_MMI';
    const operatorNote = typeof req.body?.operatorNote === 'string' ? req.body.operatorNote.trim() : undefined;
    const operatorAuthorization =
      (req as any).gdfOperatorIdentity ||
      (typeof req.body?.operatorAuthorization === 'string' ? req.body.operatorAuthorization.trim() : 'OPERATOR_MMI_AUTHENTICATED');
    const actorRole = (req as any).gdfActorRole || 'OPERATOR_MMI';

    const result = promoteCandidateArchitecture({
      mode,
      operatorNote,
      operatorAuthorization,
      actorRole,
    });
    if (result.promoted) {
      forecastCache.clear();
    }
    const osGate = evaluateDualControlPromotionGate(mode, {
      candidateArchitectureId: result.candidateArchitecture.architectureId,
      operatorAuthorization,
      actorRole,
      dryRun: true,
    });
    res.status(result.promoted ? 200 : 409).json({
      status: result.promoted ? 'SUCCESS' : 'PROMOTION_REJECTED',
      reason: result.reasonEn,
      gdfOsDualControlGate: osGate,
      liveVersionTag: result.liveArchitecture.versionTag,
      liveArchitectureId: result.liveArchitecture.architectureId,
      candidateVersionTag: result.candidateArchitecture.versionTag,
      candidateArchitectureId: result.candidateArchitecture.architectureId,
      ...result,
    });
  }
);

app.post(
  '/api/intelligence-core/writeback-math',
  requireOperatorMutationAuth('/api/intelligence-core/writeback-math'),
  (req: Request, res: Response) => {
    const modeRaw = String(req.body?.mode || 'MANUAL_MMI').toUpperCase();
    const mode: 'MANUAL_MMI' | 'AUTOMATIC_VERIFIED' =
      modeRaw === 'AUTOMATIC_VERIFIED' ? 'AUTOMATIC_VERIFIED' : 'MANUAL_MMI';
    const operatorNote = typeof req.body?.operatorNote === 'string' ? req.body.operatorNote.trim() : undefined;
    const dryRun = Boolean(req.body?.dryRun);
    const requireFullGateVerification = Boolean(req.body?.requireFullGateVerification);
    const confirmedByOperator = Boolean(req.body?.confirmedByOperator);

    const result = writeBackValidatedMathToLatentModel({
      mode,
      operatorNote,
      dryRun,
      requireFullGateVerification,
      confirmedByOperator,
    });

    if (result.writtenBack) {
      forecastCache.clear();
    }

    const httpStatus = dryRun ? (result.eligible ? 200 : 409) : result.writtenBack ? 200 : 409;
    const responseStatus = dryRun
      ? result.eligible
        ? 'DRY_RUN_ELIGIBLE'
        : 'WRITEBACK_REJECTED'
      : result.writtenBack
        ? 'SUCCESS'
        : 'WRITEBACK_REJECTED';

    res.status(httpStatus).json({
      status: responseStatus,
      ...result,
      ...getIntelligenceCoreStateSnapshot(),
    });
  }
);

app.post(
  '/api/intelligence-core/auto-promote-mode',
  requireOperatorMutationAuth('/api/intelligence-core/auto-promote-mode'),
  (req: Request, res: Response) => {
    const enabled = Boolean(req.body?.enabled);
    const result = setAutoPromotionRuntimeMode(enabled);
    forecastCache.clear();
    res.json({
      status: 'SUCCESS',
      ...result,
    });
  }
);

app.post(
  '/api/intelligence-core/discover-step',
  requireOperatorMutationAuth('/api/intelligence-core/discover-step'),
  (req: Request, res: Response) => {
    const note = typeof req.body?.note === 'string' ? req.body.note.trim() : undefined;
    const timeframe = typeof req.body?.timeframe === 'string' ? req.body.timeframe.trim() : undefined;
    const result = executeSymbolicDiscoveryStep({ note, timeframe });
    // Also advance the connected Eight-Step Scientific Discovery Cycle on the active timeframe
    let cycleResult = null;
    if (result.synthesisExecuted) {
      try {
        cycleResult = executeEightStepScientificDiscoveryCycle({
          timeframe,
          operatorNote: note,
          authorizeIntegrationMode: 'NONE',
        });
      } catch {
        cycleResult = null;
      }
      forecastCache.clear();
    }
    const httpStatus = result.synthesisExecuted ? 200 : 409;
    res.status(httpStatus).json({
      status: result.synthesisExecuted ? 'SUCCESS' : 'SYNTHESIS_REJECTED',
      ...result,
      ...getIntelligenceCoreStateSnapshot(),
      scientificDiscoveryCycle: cycleResult?.telemetry || getScientificDiscoveryCycleTelemetry(),
    });
  }
);

app.post(
  '/api/intelligence-core/level5-meta-cycle',
  requireOperatorMutationAuth('/api/intelligence-core/level5-meta-cycle'),
  (req: Request, res: Response) => {
    const note = typeof req.body?.note === 'string' ? req.body.note.trim() : undefined;
    const timeframe = typeof req.body?.timeframe === 'string' ? req.body.timeframe.trim() : undefined;
    const result = executeLevel5BayesianCausalMetaCycle({ note });
    let cycleResult: any = null;
    if (result.synthesisExecuted) {
      try {
        cycleResult = executeEightStepScientificDiscoveryCycle({
          timeframe,
          operatorNote:
            note ||
            'Level-5 Bayesian Meta-Learning & Open-Ended Causal Discovery (Granger + PC + DAG + SINDy) cycle.',
          authorizeIntegrationMode: 'NONE',
        });
      } catch {
        cycleResult = null;
      }
      forecastCache.clear();
    }
    const httpStatus = result.synthesisExecuted ? 200 : 409;
    res.status(httpStatus).json({
      status: result.synthesisExecuted ? 'SUCCESS' : 'SYNTHESIS_REJECTED',
      ...result,
      ...getIntelligenceCoreStateSnapshot(),
      scientificDiscoveryCycle: cycleResult?.telemetry || getScientificDiscoveryCycleTelemetry(),
    });
  }
);

app.get('/api/intelligence-core/scientific-cycle', (req: Request, res: Response) => {
  res.json({
    status: 'SUCCESS',
    version: APP_VERSION,
    timestampIso: new Date().toISOString(),
    scientificDiscoveryCycle: getScientificDiscoveryCycleTelemetry(),
    ...getIntelligenceCoreStateSnapshot(),
  });
});

app.post('/api/intelligence-core/scientific-cycle', requireOperatorMutationAuth('/api/intelligence-core/scientific-cycle'), (req: Request, res: Response) => {
  const timeframe = typeof req.body?.timeframe === 'string' ? req.body.timeframe.trim() : undefined;
  const operatorNote = typeof req.body?.operatorNote === 'string' ? req.body.operatorNote.trim() : undefined;
  const authModeRaw = String(req.body?.authorizeIntegrationMode || 'NONE').toUpperCase();
  const authorizeIntegrationMode:
    | 'SCIENTIFICALLY_VERIFIED_PROMOTION'
    | 'MANUAL_MMI_UNVALIDATED_OVERRIDE'
    | 'NONE' =
    authModeRaw === 'SCIENTIFICALLY_VERIFIED_PROMOTION'
      ? 'SCIENTIFICALLY_VERIFIED_PROMOTION'
      : authModeRaw === 'MANUAL_MMI_UNVALIDATED_OVERRIDE'
      ? 'MANUAL_MMI_UNVALIDATED_OVERRIDE'
      : 'NONE';

  const out = executeEightStepScientificDiscoveryCycle({
    timeframe,
    operatorNote,
    authorizeIntegrationMode,
  });
  if (out.executed) {
    forecastCache.clear();
  }
  const httpStatus = out.concurrencyBlocked ? 429 : out.executed ? 200 : 409;
  res.status(httpStatus).json({
    status: out.concurrencyBlocked
      ? 'CONCURRENT_EXECUTION_BLOCKED'
      : out.executed
      ? 'SUCCESS'
      : 'CYCLE_BLOCKED',
    ...out,
    ...getIntelligenceCoreStateSnapshot(),
    scientificDiscoveryCycle: out.telemetry,
  });
});

app.post('/api/intelligence-core/scientific-cycle/monitor', requireOperatorMutationAuth('/api/intelligence-core/scientific-cycle/monitor'), (req: Request, res: Response) => {
  const timeframe = typeof req.body?.timeframe === 'string' ? req.body.timeframe.trim() : undefined;
  const monitorRecord = runMonitorStage(undefined, { timeframe });
  if (monitorRecord.rollbackTriggered) {
    forecastCache.clear();
  }
  res.json({
    status: 'SUCCESS',
    monitorRecord,
    scientificDiscoveryCycle: getScientificDiscoveryCycleTelemetry(),
    ...getIntelligenceCoreStateSnapshot(),
  });
});

app.post('/api/intelligence-core/writeback-rollback', requireOperatorMutationAuth('/api/intelligence-core/writeback-rollback'), (req: Request, res: Response) => {
  const operatorNote = typeof req.body?.operatorNote === 'string' ? req.body.operatorNote.trim() : undefined;
  const rb = rollbackLatentMathWriteBack(operatorNote);
  if (rb.rolledBack) {
    forecastCache.clear();
  }
  res.status(rb.rolledBack ? 200 : 409).json({
    status: rb.rolledBack ? 'SUCCESS' : 'ROLLBACK_SKIPPED',
    ...rb,
    ...getIntelligenceCoreStateSnapshot(),
    scientificDiscoveryCycle: getScientificDiscoveryCycleTelemetry(),
  });
});

app.post('/api/gold-predictions', async (req: Request, res: Response) => {
  res.redirect(307, '/api/gold-forecast');
});

// =========================================================================
// GDF 5-Step AI Delegation, Playbook, Toolbox, Proof & Audit OS Endpoints
// =========================================================================
function collectLiveGdfOsContext() {
  return {
    waterfallSnapshot: getLatestWaterfallSnapshot('15m'),
    intelligenceSnapshot: getIntelligenceCoreStateSnapshot(),
    persistenceHealth: getArchitecturePersistenceHealth(),
    scientificCycle: getScientificDiscoveryCycleTelemetry(),
  };
}

app.get('/api/gdf-os/state', (req: Request, res: Response) => {
  try {
    // Do NOT automatically run the proof suite or audit suite on state-loading requests.
    const registry = loadOrInitializeGdfOsRegistry();
    const latestProof = registry.proofReports[0] || null;
    const proofFreshness = evaluateProofReportFreshness(latestProof);
    res.json({
      status: 'SUCCESS',
      version: APP_VERSION,
      timestampIso: new Date().toISOString(),
      proofFreshness,
      registry,
    });
  } catch (err: any) {
    res.status(500).json({
      status: 'ERROR',
      error: err?.message || 'Failed to load GDF Operating System state.',
      timestampIso: new Date().toISOString(),
    });
  }
});

app.post(
  '/api/gdf-os/interview',
  requireOperatorMutationAuth('/api/gdf-os/interview'),
  (req: Request, res: Response) => {
    try {
      const record = upsertInterviewRecord(req.body || {});
      const registry = loadOrInitializeGdfOsRegistry();
      res.json({
        status: 'SUCCESS',
        interview: record,
        proofFreshness: evaluateProofReportFreshness(registry.proofReports[0] || null),
        registry,
      });
    } catch (err: any) {
      res.status(500).json({
        status: 'ERROR',
        error: err?.message || 'Failed to update interview record.',
      });
    }
  }
);

app.get('/api/gdf-os/playbooks', (req: Request, res: Response) => {
  const registry = loadOrInitializeGdfOsRegistry();
  res.json({
    status: 'SUCCESS',
    playbooks: registry.playbooks,
  });
});

app.get('/api/gdf-os/toolbox', (req: Request, res: Response) => {
  const registry = loadOrInitializeGdfOsRegistry();
  res.json({
    status: 'SUCCESS',
    toolbox: registry.toolbox,
  });
});

app.post(
  '/api/gdf-os/run-proof',
  requireOperatorMutationAuth('/api/gdf-os/run-proof'),
  (req: Request, res: Response) => {
    try {
      const requestedBy = typeof req.body?.requestedBy === 'string' ? req.body.requestedBy : 'OPERATOR_MMI';
      const taskDescription = typeof req.body?.taskDescription === 'string' ? req.body.taskDescription : undefined;
      const proofReport = runGdfProofSuite({
        requestedBy,
        taskDescription,
        liveContext: collectLiveGdfOsContext(),
      });
      const registry = loadOrInitializeGdfOsRegistry();
      const proofFreshness = evaluateProofReportFreshness(registry.proofReports[0] || null);
      res.json({
        status: 'SUCCESS',
        proofReport,
        proofFreshness,
        registry,
      });
    } catch (err: any) {
      res.status(500).json({
        status: 'ERROR',
        error: err?.message || 'Failed to execute GDF live proof suite.',
      });
    }
  }
);

app.post(
  '/api/gdf-os/audit',
  requireOperatorMutationAuth('/api/gdf-os/audit'),
  (req: Request, res: Response) => {
    try {
      const autoLoopbackOnFindings = req.body?.autoLoopbackOnFindings !== false;
      const auditReport = runGdfAuditAndLoopback({
        autoLoopbackOnFindings,
        liveContext: collectLiveGdfOsContext(),
      });
      const registry = loadOrInitializeGdfOsRegistry();
      const proofFreshness = evaluateProofReportFreshness(registry.proofReports[0] || null);
      res.json({
        status: 'SUCCESS',
        auditReport,
        proofFreshness,
        registry,
      });
    } catch (err: any) {
      res.status(500).json({
        status: 'ERROR',
        error: err?.message || 'Failed to execute GDF 6-point audit.',
      });
    }
  }
);

app.post(
  '/api/gdf-os/loopback',
  requireOperatorMutationAuth('/api/gdf-os/loopback'),
  (req: Request, res: Response) => {
    try {
      const playbookId = typeof req.body?.playbookId === 'string' ? req.body.playbookId.trim() : 'PB-001';
      const reason =
        typeof req.body?.reason === 'string' && req.body.reason.trim().length > 0
          ? req.body.reason.trim()
          : 'Operator-initiated Loopback SOP refinement.';
      const addedFailureModeOrStep =
        typeof req.body?.addedFailureModeOrStep === 'string' && req.body.addedFailureModeOrStep.trim().length > 0
          ? req.body.addedFailureModeOrStep.trim()
          : `Operator Loopback (${new Date().toISOString().slice(0, 19)}Z): Verified lesson learned committed to SOP.`;
      const loopbackEvent = triggerLoopbackUpgrade({
        playbookId,
        reason,
        addedFailureModeOrStep,
      });
      if (!loopbackEvent) {
        return res.status(404).json({
          status: 'NOT_FOUND',
          error: `Playbook ${playbookId} not found.`,
        });
      }
      const registry = loadOrInitializeGdfOsRegistry();
      res.json({
        status: 'SUCCESS',
        loopbackEvent,
        proofFreshness: evaluateProofReportFreshness(registry.proofReports[0] || null),
        registry,
      });
    } catch (err: any) {
      res.status(500).json({
        status: 'ERROR',
        error: err?.message || 'Failed to execute Playbook loopback upgrade.',
      });
    }
  }
);

app.all('/api/gdf-os/auditor-packet', (req: Request, res: Response, next: () => void) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    recordSecurityAuditEvent({
      endpointOrOperation: `${req.method} /api/gdf-os/auditor-packet`,
      actorRole: (req.headers['x-gdf-actor-role'] as string) || 'EXTERNAL_AUDITOR',
      outcome: 'BLOCKED_EXTERNAL_AUDITOR_READ_ONLY',
      reason: `Method ${req.method} is forbidden on read-only External Auditor Packet endpoint.`,
    });
    return res.status(403).json({
      status: 'FORBIDDEN_READ_ONLY_AUDITOR',
      error: 'External Auditor Packet endpoint is strictly read-only (GET only).',
    });
  }
  next();
});

app.get('/api/gdf-os/auditor-packet', (req: Request, res: Response) => {
  const packet = buildExternalAuditorPacket(collectLiveGdfOsContext());
  res.json({
    status: 'SUCCESS',
    packet,
  });
});

// =========================================================================
// GDF Multi-Disciplinary AI Council of Experts (Read-Only Repo & Live Telemetry)
// =========================================================================
app.get('/api/gdf-os/expert-council/roster', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  const interval = typeof req.query?.interval === 'string' ? req.query.interval.trim() : '15m';
  const liveTelemetry = executeGetLiveMarketAndEngineTelemetry(interval);
  const liveRoster = buildLiveExpertSpecialistRoster(interval, liveTelemetry);
  res.json({
    status: 'SUCCESS',
    roster: liveRoster,
    liveTelemetry,
  });
});

const handleExpertCouncilChatRequest = async (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  try {
    const rawMsg = req.method === 'GET' ? req.query?.message : req.body?.message;
    const message = typeof rawMsg === 'string' ? rawMsg.trim() : '';
    if (!message) {
      return res.status(400).json({
        status: 'ERROR',
        error: 'Message is required for Expert Council consultation.',
      });
    }
    const rawExpert = req.method === 'GET' ? req.query?.expertId : req.body?.expertId;
    const expertId = typeof rawExpert === 'string' && rawExpert.trim() ? rawExpert.trim() : 'COUNCIL_ALL';
    const rawInterval = req.method === 'GET' ? req.query?.interval : req.body?.interval;
    const interval = typeof rawInterval === 'string' && rawInterval.trim() ? rawInterval.trim() : '15m';
    const rawLang = req.method === 'GET' ? req.query?.language : req.body?.language;
    const language = rawLang === 'fa' ? 'fa' : 'en';
    const rawAsset = req.method === 'GET' ? req.query?.asset : req.body?.asset;
    const asset: 'GOLD' | 'BTC' = typeof rawAsset === 'string' && rawAsset.toUpperCase().includes('BTC') ? 'BTC' : 'GOLD';
    const history = Array.isArray(req.body?.history) ? req.body.history : [];

    const consultation = await runExpertCouncilConsultation({
      message,
      expertId: expertId as any,
      interval,
      language,
      history,
      asset,
    });
    res.json(consultation);
  } catch (err: any) {
    res.status(500).json({
      status: 'ERROR',
      error: err?.message || 'Expert Council consultation failed.',
    });
  }
};

app.get('/api/gdf-os/expert-council/chat', handleExpertCouncilChatRequest);
app.post('/api/gdf-os/expert-council/chat', handleExpertCouncilChatRequest);


app.get('/api/recorder-status', (_req: Request, res: Response) => {
  res.json({
    status: 'SUCCESS',
    recorder: liveMicrostructureRecorder.getStatus(),
  });
});

app.get('/api/phase-c-evidence', (_req: Request, res: Response) => {
  const reportPath = path.join(__dirname, 'data/phase_c_evidence_and_calibration_report.json');
  if (!fs.existsSync(reportPath)) {
    return res.status(404).json({
      status: 'NOT_FOUND',
      error: 'Phase C evidence report not found.',
    });
  }
  res.json(JSON.parse(fs.readFileSync(reportPath, 'utf-8')));
});

// =========================================================================
// GDF Dual Gamma Intelligence Endpoint (Experimental · Read-Only Research)
// Strictly segregates GDF_MATHEMATICAL_GAMMA vs GDF_OPTIONS_GAMMA & H1–H6
// =========================================================================
app.get('/api/dual-gamma/telemetry', async (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  try {
    const intervalQuery = (req.query.interval as string) || '15m';
    const interval = VALID_INTERVALS[intervalQuery] ? intervalQuery : '15m';
    const forceRefreshOptions = req.query.refreshOptions === '1' || req.query.refreshOptions === 'true';
    const wf = getLatestWaterfallSnapshot(interval) || (await fetchVerifiedMarketWaterfall(interval));
    const lastClose = wf.candles.length > 0 ? wf.candles[wf.candles.length - 1].close : null;

    // Pull existing ATR-based Morse manifold proxy walls for explicit side-by-side segregation
    const cachedForecastEntry = forecastCache.get(`GOLD_${interval}`) || forecastCache.get(interval);
    const legacyMorseManifold = cachedForecastEntry?.data?.morseManifold || null;

    const bundle = await buildDualGammaIntelligenceBundle({
      candles: wf.candles,
      timeframe: interval,
      timeframeStepSec: VALID_INTERVALS[interval],
      instrumentIdentity: wf.instrumentIdentity || 'PAXG_SPOT_TOKEN',
      goldSpotReferenceUsd: lastClose,
      riskFreeRate: 0.045,
      baselineEchoResilienceGamma: 0.42,
      legacyMorseManifold,
      forceRefreshOptions,
    });

    res.json({
      status: 'SUCCESS',
      version: APP_VERSION,
      timeframe: interval,
      dualGamma: bundle,
    });
  } catch (err: any) {
    const evt = recordUnifiedDiagnosticEvent({
      subsystem: 'GDF_MATHEMATICAL_GAMMA',
      severity: 'ERROR',
      errorCode: 'DUAL_GAMMA_ENDPOINT_EXCEPTION',
      affectedComponent: 'GET /api/dual-gamma/telemetry',
      diagnosticDetails: err?.message || 'Unexpected error computing Dual Gamma telemetry.',
      recoveryStatus: 'OPEN',
    });
    res.status(500).json({
      status: 'ERROR',
      correlationId: evt.correlationId,
      error: err?.message || 'Failed to compute Dual Gamma telemetry.',
      timestampIso: new Date().toISOString(),
    });
  }
});

// =========================================================================
// GDF Options Market Mathematical Intelligence Endpoints (Read-Only Research)
// Supports multi-instrument free real data: GLD | QQQ | NDX | GC | NQ
// =========================================================================
app.get('/api/options-intelligence/snapshot', async (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  try {
    const instrumentKey = normalizeSupportedInstrumentKey(req.query.instrument);
    const intervalQuery = (req.query.interval as string) || '15m';
    const interval = VALID_INTERVALS[intervalQuery] ? intervalQuery : '15m';
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';

    // Attach verified GDF gold candles only when viewing gold instruments (strict segregation!)
    let underlyingCandles: any[] | undefined;
    let referenceGoldSpotUsd: number | null = null;
    if (instrumentKey === 'GLD' || instrumentKey === 'GC') {
      const wf = getLatestWaterfallSnapshot(interval) || (await fetchVerifiedMarketWaterfall(interval));
      underlyingCandles = wf.candles;
      referenceGoldSpotUsd = wf.candles.length > 0 ? wf.candles[wf.candles.length - 1].close : null;
    }

    const snapshot = await evaluateLiveOptionsMarketIntelligence({
      instrumentKey,
      referenceGoldSpotUsd,
      underlyingCandles,
      forceRefresh,
      persistSnapshot: true,
    });

    res.json({
      status: 'SUCCESS',
      version: APP_VERSION,
      instrumentKey,
      productionForecastUnmodified: true,
      snapshot,
    });
  } catch (err: any) {
    res.status(500).json({
      status: 'ERROR',
      error: err?.message || 'Failed to evaluate Options Market Mathematical Intelligence snapshot.',
      timestampIso: new Date().toISOString(),
    });
  }
});

app.get('/api/options-intelligence/validation', async (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  try {
    const rawInst = String(req.query.instrument || 'GC').trim().toUpperCase();
    const validationKey: 'GC' | 'NQ' = rawInst === 'NQ' || rawInst === 'QQQ' || rawInst === 'NDX' ? 'NQ' : 'GC';
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const report = await runLiveHistoricalOptionsValidation(validationKey, forceRefresh);
    res.json({
      status: 'SUCCESS',
      version: APP_VERSION,
      instrumentKey: validationKey,
      productionForecastUnmodified: true,
      validation: report,
    });
  } catch (err: any) {
    res.status(500).json({
      status: 'ERROR',
      error: err?.message || 'Failed to execute causal historical Options Model A–D validation.',
      timestampIso: new Date().toISOString(),
    });
  }
});

app.get('/api/options-intelligence/history', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  const instrumentKey = req.query.instrument ? normalizeSupportedInstrumentKey(req.query.instrument) : undefined;
  const rawLimit = Number(req.query.limit ?? 30);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 30;
  const history = readPersistedOptionsHistory(instrumentKey, limit);
  res.json({
    status: 'SUCCESS',
    instrumentKey: instrumentKey ?? 'ALL',
    count: history.length,
    history,
  });
});

// =========================================================================
// GDF Free-Only Global Market Data Control Panel, Gold Quorum & Options Health
// Strictly enforces FREE_ONLY_MODE = true (zero paid/trial/unknown providers)
// =========================================================================
app.get('/api/free-data/control-panel', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  const category = typeof req.query.category === 'string' ? req.query.category : 'ALL';
  const controlPanel = getFreeMarketDataControlPanelSnapshot(category);
  res.json({
    status: 'SUCCESS',
    version: APP_VERSION,
    policy: FREE_ONLY_DATA_POLICY,
    controlPanel,
  });
});

app.get('/api/free-data/gold-quorum', async (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  try {
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const quorum = await fetchFreeGoldMultiIdentityQuorum(forceRefresh);
    res.json({
      status: 'SUCCESS',
      version: APP_VERSION,
      quorum,
    });
  } catch (err: any) {
    res.status(500).json({
      status: 'DATA_UNAVAILABLE',
      error: err?.message || 'Failed to collect Free-Only Gold Multi-Identity Quorum.',
      timestampIso: new Date().toISOString(),
    });
  }
});

// =========================================================================
// Stage 4 & Stage 5: GLRC (Gold & Nasdaq Liquidity Reconstruction Core)
// & 6-Layer Authoritative Workstation Common Data Contract
// Read-only backend contracts — frontend must NEVER recalculate metrics.
// =========================================================================
const ALLOWED_GLRC_INTERVALS = new Set(['5m', '15m', '1h', '4h', '1d']);

function normalizeGlrcAsset(raw: unknown): 'GOLD' | 'NASDAQ' {
  const s = String(raw || 'GOLD').trim().toUpperCase();
  if (s === 'NASDAQ' || s === 'NQ' || s === 'NQ=F' || s === 'NDX' || s === 'QQQ') {
    return 'NASDAQ';
  }
  return 'GOLD';
}

function normalizeGlrcInterval(raw: unknown): string {
  const s = String(raw || '15m').trim().toLowerCase();
  return ALLOWED_GLRC_INTERVALS.has(s) ? s : '15m';
}

app.get('/api/glrc/snapshot', async (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  try {
    const flags = getFeatureFlags();
    const asset = normalizeGlrcAsset(req.query.asset);
    const interval = normalizeGlrcInterval(req.query.interval);
    const useReplay = req.query.replay === '1' || req.query.replay === 'true';
    const simulateFailure = req.query.simulateFailure === '1' || req.query.simulateFailure === 'true';

    if (!flags.ENABLE_GLRC_CORE) {
      return res.json({
        status: 'DISABLED_BY_FEATURE_FLAG',
        featureFlag: 'ENABLE_GLRC_CORE',
        asset,
        interval,
        timestampIso: new Date().toISOString(),
      });
    }

    const feed = await fetchFreeLiquidityFeedBundle({
      asset,
      interval,
      includeRecordedL2Fallback: true,
      simulateProviderFailure: simulateFailure,
    });
    const l2Books =
      useReplay && asset === 'GOLD'
        ? loadRecordedCryptoGoldL2History(24)
        : feed.l2ProxyBooks;

    const snapshot = evaluateGlrcSnapshot({
      asset: feed.asset,
      symbol: feed.symbol,
      interval: feed.interval,
      bars: feed.bars,
      l2ProxyBooks: l2Books,
      spotBbo: feed.spotBbo,
      cmeL2Disclaimer: feed.cmeL2Disclaimer,
      staleDataDetected: feed.staleDataDetected,
      missingMessagesCount: feed.missingMessagesCount,
      lastBarAgeSeconds: feed.lastBarAgeSeconds,
      haltReason: feed.haltReason,
      forceHalted: feed.status === 'HALTED_DEGRADED',
    });

    res.json({
      status: 'SUCCESS',
      version: APP_VERSION,
      policy: FREE_ONLY_DATA_POLICY,
      snapshot,
    });
  } catch (err: any) {
    res.status(500).json({
      status: 'HALTED_DEGRADED',
      error: err?.message || 'Failed to compute GLRC snapshot.',
      timestampIso: new Date().toISOString(),
    });
  }
});

app.get('/api/workstation/contract', async (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  try {
    const asset = normalizeGlrcAsset(req.query.asset);
    const interval = normalizeGlrcInterval(req.query.interval);
    const useReplay = req.query.replay === '1' || req.query.replay === 'true';
    const simulateFailure = req.query.simulateFailure === '1' || req.query.simulateFailure === 'true';

    const feed = await fetchFreeLiquidityFeedBundle({
      asset,
      interval,
      includeRecordedL2Fallback: true,
      simulateProviderFailure: simulateFailure,
    });
    if (useReplay && asset === 'GOLD') {
      const recorded = loadRecordedCryptoGoldL2History(24);
      if (recorded.length > 0) {
        feed.l2ProxyBooks = recorded;
      }
    }

    const payload = buildWorkstationVisualisationPayload({
      feed,
      scientificSummary: null,
      optionsAvailable: true,
      newsAvailable: true,
    });

    res.json({
      status: 'SUCCESS',
      version: APP_VERSION,
      policy: FREE_ONLY_DATA_POLICY,
      contract: payload,
    });
  } catch (err: any) {
    res.status(500).json({
      status: 'HALTED_DEGRADED',
      error: err?.message || 'Failed to build 6-layer Workstation Common Data Contract.',
      timestampIso: new Date().toISOString(),
    });
  }
});

app.get('/api/free-data/options-health', async (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  try {
    const instrumentKey = normalizeSupportedInstrumentKey(req.query.instrument);
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const snapshot = await evaluateLiveOptionsMarketIntelligence({
      instrumentKey,
      forceRefresh,
      persistSnapshot: false,
    });
    res.json({
      status: 'SUCCESS',
      version: APP_VERSION,
      policy: FREE_ONLY_DATA_POLICY,
      instrumentKey,
      evaluatedAtIso: snapshot.evaluatedAtIso,
      spotPrice: snapshot.spotPrice,
      contractsValidCount: snapshot.contractsValidCount,
      contractsFilteredCount: snapshot.contractsFilteredCount,
      expirationsIngestedCount: snapshot.expirationsIngestedCount,
      expirationsAvailableCount: snapshot.expirationsAvailableCount,
      keyLevels: {
        zeroGammaPrice: snapshot.dynamicGammaStructure.zeroGammaPrice,
        gammaFlipPrice: snapshot.dynamicGammaStructure.gammaFlipPrice,
        maxPainStrike: snapshot.dynamicGammaStructure.maxPainStrike,
        maxPainTotalPayoutAtMinimumUsd: snapshot.dynamicGammaStructure.maxPainTotalPayoutAtMinimumUsd,
        callWallStrike: snapshot.dynamicGammaStructure.callWallStrike,
        putWallStrike: snapshot.dynamicGammaStructure.putWallStrike,
        netConventionGexPer1PctUsd: snapshot.dynamicGammaStructure.netConventionGexPer1PctUsd,
        grossGexPer1PctUsd: snapshot.dynamicGammaStructure.grossGexPer1PctUsd,
        netDeltaExposureUsd: snapshot.dynamicGammaStructure.netDeltaExposureUsd,
        netDexSharesEquivalent: snapshot.dynamicGammaStructure.netDexSharesEquivalent,
        netVannaPer1VolPtUsd: snapshot.dynamicGammaStructure.netVannaPer1VolPtUsd,
        netCharmPerDayUsd: snapshot.dynamicGammaStructure.netCharmPerDayUsd,
      },
      cboeMarketContext: snapshot.cboeMarketContext,
      optionsDataHealth: snapshot.optionsDataHealth,
      calculationAuditMetadata: snapshot.dynamicGammaStructure.calculationAuditMetadata,
      dataSources: snapshot.dataSources,
    });
  } catch (err: any) {
    res.status(500).json({
      status: 'DATA_UNAVAILABLE',
      error: err?.message || 'Failed to compute Options Data Health & Gamma Audit.',
      timestampIso: new Date().toISOString(),
    });
  }
});

// =========================================================================
// GDF VOFI — Platform-Agnostic External Visual Capture & Pending Review
// (Zero YouTube Intelligence · Zero Compulsory Source Registration)
// =========================================================================
app.get('/api/vofi/snapshot', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json({
    status: 'SUCCESS',
    snapshot: vofiOrchestratorService.getObservatorySnapshot(),
  });
});

app.post(
  '/api/vofi/capture/sessions',
  requireOperatorMutationAuth('/api/vofi/capture/sessions'),
  (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const session = vofiOrchestratorService.ensureExternalCaptureSession({
        sessionId: typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined,
        targetLabel: typeof body.targetLabel === 'string' ? body.targetLabel : undefined,
        capturePlatform: typeof body.capturePlatform === 'string' ? (body.capturePlatform as any) : undefined,
        surfaceType: typeof body.surfaceType === 'string' ? (body.surfaceType as any) : undefined,
        declaredInstrument: typeof body.declaredInstrument === 'string' ? body.declaredInstrument : null,
        declaredVenue: typeof body.declaredVenue === 'string' ? body.declaredVenue : null,
        preferredPlatformProfile:
          typeof body.preferredPlatformProfile === 'string'
            ? (body.preferredPlatformProfile as any)
            : 'AUTO',
      });
      res.status(201).json({
        status: 'SUCCESS',
        session,
        snapshot: vofiOrchestratorService.getObservatorySnapshot(),
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'ERROR',
        error: err?.message || 'Failed to create or attach external visual capture session.',
      });
    }
  },
);

app.delete(
  '/api/vofi/capture/sessions/:sessionId',
  requireOperatorMutationAuth('/api/vofi/capture/sessions/:sessionId'),
  (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId ?? '').trim();
    const deleted = vofiOrchestratorService.deleteCaptureSession(sessionId);
    if (!deleted) {
      return res.status(404).json({
        status: 'NOT_FOUND',
        error: `External visual capture session "${sessionId}" not found.`,
      });
    }
    res.json({
      status: 'SUCCESS',
      deletedSessionId: sessionId,
      snapshot: vofiOrchestratorService.getObservatorySnapshot(),
    });
  },
);

app.post(
  '/api/vofi/frames/ingest',
  requireOperatorMutationAuth('/api/vofi/frames/ingest'),
  async (req: Request, res: Response) => {
    try {
      const body = req.body ?? {};
      const result = await vofiOrchestratorService.ingestAuthorizedFrame({
        sessionId: typeof body.sessionId === 'string' ? body.sessionId : null,
        targetLabel: typeof body.targetLabel === 'string' ? body.targetLabel : undefined,
        capturePlatform: typeof body.capturePlatform === 'string' ? (body.capturePlatform as any) : undefined,
        captureMethod: typeof body.captureMethod === 'string' ? (body.captureMethod as any) : undefined,
        declaredInstrument: typeof body.declaredInstrument === 'string' ? body.declaredInstrument : null,
        declaredVenue: typeof body.declaredVenue === 'string' ? body.declaredVenue : null,
        preferredPlatformProfile:
          typeof body.preferredPlatformProfile === 'string'
            ? (body.preferredPlatformProfile as any)
            : 'AUTO',
        capturedAtIso: typeof body.capturedAtIso === 'string' ? body.capturedAtIso : undefined,
        enableVisionOcr: body.enableVisionOcr === true,
        modelVersion: typeof body.modelVersion === 'string' ? body.modelVersion : undefined,
        features: body.features ?? {},
      });
      res.status(201).json({
        status: 'SUCCESS',
        result,
      });
    } catch (err: any) {
      res.status(400).json({
        status: 'ERROR',
        error: err?.message || 'Authorized external frame ingestion failed.',
      });
    }
  },
);

app.get('/api/vofi/evidence/:storedFileName', (req: Request, res: Response) => {
  const storedFileName = String(req.params.storedFileName ?? '');
  const resolved = externalVisualCaptureEngine.resolveStoredEvidenceFile(storedFileName);
  if (!resolved) {
    return res.status(404).json({
      status: 'NOT_FOUND',
      error: 'Evidence artifact not found.',
    });
  }
  res.setHeader('Content-Type', resolved.mimeType);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(resolved.absolutePath);
});

app.get('/api/vofi/scientific-research', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json({
    status: 'SUCCESS',
    research: vofiOrchestratorService.buildScientificResearchSummary(),
  });
});

app.get('/api/vofi/external-research-layer', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  const snap = vofiOrchestratorService.getObservatorySnapshot();
  res.json({
    status: 'SUCCESS',
    externalVisualObservationLayer: snap.externalVisualObservationLayer,
    quarantinedObservations: snap.quarantinedObservations,
  });
});

app.post(
  '/api/vofi/live/session-token',
  requireOperatorMutationAuth('/api/vofi/live/session-token'),
  (req: Request, res: Response) => {
    try {
      if (!isGeminiLiveConfigured()) {
        return res.status(503).json({
          status: 'ERROR',
          errorCode: 'GEMINI_ERROR',
          error: 'GEMINI_API_KEY is not configured on the backend server.',
        });
      }
      const body = req.body ?? {};
      const requestedId = String(body.sessionId ?? body.sourceId ?? '').trim() || undefined;
      const captureSession = vofiOrchestratorService.ensureExternalCaptureSession({
        sessionId: requestedId,
        targetLabel: typeof body.targetLabel === 'string' ? body.targetLabel : undefined,
        capturePlatform: typeof body.capturePlatform === 'string' ? (body.capturePlatform as any) : undefined,
        surfaceType: typeof body.surfaceType === 'string' ? (body.surfaceType as any) : undefined,
        declaredInstrument: typeof body.declaredInstrument === 'string' ? body.declaredInstrument : null,
        declaredVenue: typeof body.declaredVenue === 'string' ? body.declaredVenue : null,
        preferredPlatformProfile:
          typeof body.preferredPlatformProfile === 'string'
            ? (body.preferredPlatformProfile as any)
            : 'AUTO',
      });
      const actor = String((req as any).gdfOperatorIdentity || 'gdf_operator');
      const minted = issueLiveSessionTicket({
        sessionId: captureSession.sessionId,
        targetLabel: captureSession.targetLabel,
        capturePlatform: captureSession.capturePlatform,
        surfaceType: captureSession.surfaceType,
        actor,
      });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        status: 'SUCCESS',
        ticket: minted.ticket,
        sessionId: minted.sessionId,
        targetLabel: minted.targetLabel,
        capturePlatform: minted.capturePlatform,
        surfaceType: minted.surfaceType,
        wsPath: '/ws/vofi-live',
        model: GEMINI_LIVE_MODEL,
        dataOriginTag: 'USER_PROVIDED_EXTERNAL_DATA',
        issuedAtIso: minted.issuedAtIso,
        expiresAtMs: minted.expiresAtMs,
      });
    } catch (err: any) {
      return res.status(400).json({
        status: 'ERROR',
        error: err?.message || 'Failed to mint Gemini Live session ticket.',
      });
    }
  },
);

app.get('/api/vofi/desktop-capabilities', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  const isHttps = Boolean(req.secure || forwardedProto.includes('https'));
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const originUrl = host ? `${isHttps ? 'https' : 'http'}://${host}` : null;
  res.json({
    status: 'SUCCESS',
    externalVisualCapture: {
      youtubeIntelligenceRemoved: true,
      compulsorySourceRegistrationRequired: false,
      dataOriginTag: 'USER_PROVIDED_EXTERNAL_DATA',
      manualApprovalGateRequired: true,
      httpsDetected: isHttps,
      originUrl,
      permissionsPolicyHeader: 'display-capture=(self)',
      platforms: {
        windowsDesktopElectron: {
          supported: true,
          mechanism: 'Electron desktopCapturer + pendingCaptureSelection + setDisplayMediaRequestHandler',
          supportsWindowsAndMonitors: true,
        },
        desktopBrowser: {
          supported: true,
          mechanism: 'navigator.mediaDevices.getDisplayMedia (Chrome, Edge, Firefox)',
          supportsWindowsAndMonitors: true,
        },
        androidNative: {
          supportedViaNativeBridge: true,
          mechanism: 'Android MediaProjection foreground service bridged to window.GdfAndroidMediaProjection',
          mobileBrowserLimitation:
            'Standard mobile browsers do not expose getDisplayMedia; Android live capture requires the native GdfAndroidMediaProjection WebView bridge (otherwise returns ANDROID_BRIDGE_UNAVAILABLE honestly).',
        },
      },
      geminiLiveConfigured: isGeminiLiveConfigured(),
      geminiLiveModel: GEMINI_LIVE_MODEL,
      wsPath: '/ws/vofi-live',
    },
    // Backwards-compatible shape for desktop Settings connectivity probe
    desktopWebApp: {
      httpsDetected: isHttps,
      originUrl,
      permissionsPolicyHeader: 'display-capture=(self)',
      geminiLiveConfigured: isGeminiLiveConfigured(),
      geminiLiveModel: GEMINI_LIVE_MODEL,
      wsPath: '/ws/vofi-live',
    },
  });
});

app.get('/api/vofi/pending-observations', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json({
    status: 'SUCCESS',
    dataOriginTag: 'USER_PROVIDED_EXTERNAL_DATA',
    pendingObservations: vofiOrchestratorService.getPendingGeminiLiveObservations(),
  });
});

app.get('/api/vofi/ingestion-gateway', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.json({
    status: 'SUCCESS',
    dataOriginTag: 'USER_PROVIDED_EXTERNAL_DATA',
    gdfVisualIngestionGateway: vofiOrchestratorService.buildGdfVisualIngestionGatewaySnapshot(),
  });
});

app.post(
  '/api/vofi/observations/:observationId/review',
  requireOperatorMutationAuth('/api/vofi/observations/:observationId/review'),
  (req: Request, res: Response) => {
    try {
      const observationId = String(req.params.observationId ?? '').trim();
      const rawDecision = String(req.body?.decision ?? '').toUpperCase().trim();
      if (rawDecision !== 'APPROVED' && rawDecision !== 'REJECTED') {
        return res.status(400).json({
          status: 'ERROR',
          error: 'Field "decision" must be "APPROVED" or "REJECTED".',
        });
      }
      const actor = String(
        req.body?.actor || (req as any).gdfOperatorIdentity || 'gdf_operator',
      );
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : '';
      const result = vofiOrchestratorService.reviewGeminiLiveObservation({
        observationId,
        decision: rawDecision,
        actor,
        reason,
      });
      return res.json({
        status: 'SUCCESS',
        ...result,
        snapshot: vofiOrchestratorService.getObservatorySnapshot(),
      });
    } catch (err: any) {
      return res.status(400).json({
        status: 'ERROR',
        error: err?.message || 'Failed to review visual observation.',
      });
    }
  },
);

const handleSessionResearchApproval = (req: Request, res: Response) => {
  try {
    const sessionId = String(req.params.sessionId ?? req.params.sourceId ?? '').trim();
    if (typeof req.body?.approved !== 'boolean') {
      return res.status(400).json({
        status: 'ERROR',
        error: 'Field "approved" (boolean) is required.',
      });
    }
    const actor = String(
      req.body?.actor || (req as any).gdfOperatorIdentity || 'gdf_operator',
    );
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : '';
    const updated = vofiOrchestratorService.setSessionResearchApproval(
      sessionId,
      req.body.approved,
      actor,
      reason,
    );
    return res.json({
      status: 'SUCCESS',
      session: updated,
      externalVisualObservationLayer:
        vofiOrchestratorService.buildExternalVisualObservationLayerSnapshot(),
      gdfVisualIngestionGateway:
        vofiOrchestratorService.buildGdfVisualIngestionGatewaySnapshot(),
    });
  } catch (err: any) {
    return res.status(400).json({
      status: 'ERROR',
      error: err?.message || 'Failed to update capture session research approval.',
    });
  }
};

app.post(
  '/api/vofi/capture/sessions/:sessionId/research-approval',
  requireOperatorMutationAuth('/api/vofi/capture/sessions/:sessionId/research-approval'),
  handleSessionResearchApproval,
);

app.post(
  '/api/vofi/sources/:sourceId/research-approval',
  requireOperatorMutationAuth('/api/vofi/sources/:sourceId/research-approval'),
  handleSessionResearchApproval,
);

// ============================================================================
// GDF Hierarchical Micro-Macro, 5-Bucket Multi-DTE, Multi-Asset & ORB API
// ============================================================================
app.get('/api/hierarchical/snapshot', async (req: Request, res: Response) => {
  try {
    const asset = normalizeSupportedChartAsset(req.query.asset || 'XAUUSD');
    const timeframeQuery = String(req.query.timeframe || req.query.interval || '15m');
    const timeframe = VALID_INTERVALS[timeframeQuery] ? timeframeQuery : '15m';
    const orbWindowMinutes: 15 | 30 = String(req.query.orbMinutes || '15') === '30' ? 30 : 15;
    const btcOrbAnchorMode =
      String(req.query.btcOrbAnchor || '') === 'UTC_0000_DAILY_RESET'
        ? 'UTC_0000_DAILY_RESET'
        : 'NY_0930_ET_CONVENTIONAL';
    const forceRefresh = req.query.forceRefresh === '1' || req.query.forceRefresh === 'true';

    const snapshot = await evaluateHierarchicalMultiScaleSnapshot({
      asset,
      timeframe,
      orbWindowMinutes,
      btcOrbAnchorMode,
      forceRefresh,
    });
    res.json({ status: 'SUCCESS', snapshot });
  } catch (err: any) {
    res.status(500).json({
      status: 'ERROR',
      error: err?.message || 'Failed to compute hierarchical multi-scale snapshot.',
    });
  }
});

app.get('/api/hierarchical/multi-asset-comparison', async (req: Request, res: Response) => {
  try {
    const timeframeQuery = String(req.query.timeframe || req.query.interval || '15m');
    const timeframe = VALID_INTERVALS[timeframeQuery] ? timeframeQuery : '15m';
    const comparison = await evaluateMultiAssetComparisonSnapshot(timeframe);
    res.json({ status: 'SUCCESS', comparison });
  } catch (err: any) {
    res.status(500).json({
      status: 'ERROR',
      error: err?.message || 'Failed to compute multi-asset comparison.',
    });
  }
});

app.get('/api/macro-multi-dte', async (req: Request, res: Response) => {
  try {
    const asset = normalizeSupportedChartAsset(req.query.asset || 'XAUUSD');
    const forceRefresh = req.query.forceRefresh === '1' || req.query.forceRefresh === 'true';
    const market = await fetchUnifiedAssetMarketBundle(asset, '15m');
    const evaluation = await evaluateMacroMultiDteForAsset(
      asset,
      market.layer1Market.currentPrice,
      forceRefresh,
    );
    res.json({
      status: 'SUCCESS',
      asset,
      chartReferencePrice: market.layer1Market.currentPrice,
      layer2LocalGreeks: evaluation.layer2LocalGreeks,
      layer3MacroMultiDte: evaluation.layer3MacroMultiDte,
      failureDiagnostics: evaluation.diagnostics,
    });
  } catch (err: any) {
    res.status(500).json({
      status: 'ERROR',
      error: err?.message || 'Failed to evaluate multi-DTE macro layer.',
    });
  }
});

app.get('/api/orb/snapshot', async (req: Request, res: Response) => {
  try {
    const asset = normalizeSupportedChartAsset(req.query.asset || 'XAUUSD');
    const timeframeQuery = String(req.query.timeframe || req.query.interval || '5m');
    const timeframe = VALID_INTERVALS[timeframeQuery] ? timeframeQuery : '5m';
    const orbWindowMinutes: 15 | 30 = String(req.query.orbMinutes || '15') === '30' ? 30 : 15;
    const btcOrbAnchorMode =
      String(req.query.btcOrbAnchor || '') === 'UTC_0000_DAILY_RESET'
        ? 'UTC_0000_DAILY_RESET'
        : 'NY_0930_ET_CONVENTIONAL';
    const selectedDateIso =
      typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
        ? req.query.date
        : null;

    const market = await fetchUnifiedAssetMarketBundle(asset, timeframe);
    const orb = evaluateAssetOpeningRangeBreakout({
      asset,
      candles: market.candles,
      intervalStepSeconds: market.intervalStepSeconds,
      windowMinutes: orbWindowMinutes,
      btcAnchorMode: btcOrbAnchorMode,
      selectedDateIso,
    });
    res.json({
      status: 'SUCCESS',
      asset,
      timeframe,
      orb,
    });
  } catch (err: any) {
    res.status(500).json({
      status: 'ERROR',
      error: err?.message || 'Failed to compute asset-specific ORB snapshot.',
    });
  }
});

// Unified Bookmap / DeepCharts Chart Overlay + Two-Regime Executive Synthesis Endpoint
app.get('/api/chart/bookmap-feed', async (req: Request, res: Response) => {
  try {
    const asset = normalizeSupportedChartAsset(req.query.asset || 'XAUUSD');
    const timeframeQuery = String(req.query.timeframe || req.query.interval || '15m');
    const timeframe = VALID_INTERVALS[timeframeQuery] ? timeframeQuery : '15m';
    const orbWindowMinutes: 15 | 30 = String(req.query.orbMinutes || '15') === '30' ? 30 : 15;
    const btcOrbAnchorMode =
      String(req.query.btcOrbAnchor || '') === 'UTC_0000_DAILY_RESET'
        ? 'UTC_0000_DAILY_RESET'
        : 'NY_0930_ET_CONVENTIONAL';
    const forceRefresh = req.query.forceRefresh === '1' || req.query.forceRefresh === 'true';

    const snapshot = await evaluateHierarchicalMultiScaleSnapshot({
      asset,
      timeframe,
      orbWindowMinutes,
      btcOrbAnchorMode,
      forceRefresh,
    });

    res.json({
      status: 'SUCCESS',
      asset,
      timeframe,
      computedAtIso: snapshot.computedAtIso,
      bookmapMicrostructure: snapshot.bookmapMicrostructure ?? null,
      gammaChartOverlay: snapshot.gammaChartOverlay ?? null,
      unifiedSynthesis: snapshot.unifiedSynthesis ?? null,
      orbSnapshot: snapshot.layer6Orb,
      basisConversion: snapshot.bookmapMicrostructure?.basisConversion ?? null,
      hierarchicalOutput: snapshot.layer7HierarchicalOutput,
    });
  } catch (err: any) {
    res.status(500).json({
      status: 'ERROR',
      error: err?.message || 'Failed to compute Bookmap chart & unified synthesis feed.',
    });
  }
});

// Strict API 404 JSON Guard: Never allow unknown /api/* routes to fall through to the HTML SPA catch-all
app.all('/api/*', (req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(404).json({
    status: 'NOT_FOUND',
    error: `API endpoint not found: ${req.method} ${req.path}`,
    timestampIso: new Date().toISOString(),
  });
});

// Global JSON Error Handler for /api/* so uncaught Express errors NEVER return HTML error pages
app.use('/api', (err: any, req: Request, res: Response, _next: any) => {
  const evt = recordUnifiedDiagnosticEvent({
    subsystem: 'API_TRANSPORT',
    severity: 'CRITICAL',
    errorCode: 'UNHANDLED_API_EXCEPTION',
    affectedComponent: `${req.method} ${req.originalUrl}`,
    diagnosticDetails: err?.message || String(err),
    recoveryStatus: 'OPEN',
    httpStatus: 500,
    contentType: 'application/json; charset=utf-8',
  });
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(err?.status && Number.isInteger(err.status) ? err.status : 500).json({
    status: 'ERROR',
    errorCode: evt.errorCode,
    correlationId: evt.correlationId,
    error: err?.message || 'Internal server error while processing API request.',
    timestampIso: evt.timestampIso,
  });
});

app.get('*', (req: Request, res: Response) => {
  if (/\.(js|css|map|png|jpg|jpeg|svg|ico|webp|woff2?)$/i.test(req.path)) {
    return res.status(404).end();
  }
  res.sendFile(path.join(__dirname, 'index.html'));
});

process.on('unhandledRejection', (reason: unknown) => {
  console.error('[GDF Process Guard] Unhandled promise rejection (kept alive):', reason);
});

process.on('uncaughtException', (err: Error) => {
  console.error('[GDF Process Guard] Uncaught exception (kept alive):', err?.stack || err?.message || err);
});

const httpServer = http.createServer(app);
// Keep Node's upstream keep-alive longer than nginx/Cloud Run idle timeout to prevent 502 Bad Gateway races
httpServer.keepAliveTimeout = 65_000;
httpServer.headersTimeout = 66_000;
httpServer.requestTimeout = 120_000;

httpServer.on('error', (err: Error) => {
  console.error('[GDF HTTP Server Error]:', err?.message || err);
});

httpServer.on('clientError', (_err: Error, socket) => {
  try {
    if (socket.writable && !socket.destroyed) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    }
  } catch {
    // Ignore client socket close errors
  }
});

attachGeminiLiveWebSocketServer(httpServer, {
  ensureCaptureSession: (params) =>
    vofiOrchestratorService.ensureExternalCaptureSession(params),
  getCaptureSession: (sessionId) =>
    vofiOrchestratorService.getCaptureSession(sessionId),
  updateCaptureSessionTarget: (sessionId, patch) =>
    vofiOrchestratorService.updateCaptureSessionTarget(sessionId, patch),
  updateLiveDiagnostics: (sessionId, patch) =>
    vofiOrchestratorService.updateLiveDiagnostics(sessionId, patch),
  ingestGeminiLiveObservation: (params) =>
    vofiOrchestratorService.ingestGeminiLiveObservation(params),
  quarantineMalformedObservation: (params) =>
    vofiOrchestratorService.quarantineMalformedObservation(params),
});

httpServer.listen(PORT, '0.0.0.0', () => {
  const ph = getArchitecturePersistenceHealth();
  console.log(`GDF Quant Terminal (Phase 2 Modularized Architecture) running on http://0.0.0.0:${PORT}`);
  console.log(`[GDF Gemini Live WS] Real-time visual bridge ready on /ws/vofi-live (model=${GEMINI_LIVE_MODEL})`);
  console.log(`[GDF Persistence] ${ph.humanReadableStatusEn}`);
  if (ph.warningEn) {
    console.warn(`[GDF Persistence] ${ph.warningEn}`);
    if (ph.remediationInstructionsEn) {
      console.warn(`[GDF Persistence] ${ph.remediationInstructionsEn}`);
    }
  }
  try {
    segregateFixtureEntriesFromLiveLedger();
    liveMicrostructureRecorder.start();
    startPoliteBookmapHeatmapSampler();
  } catch {
    // Non-fatal startup guard
  }
  if (isCloudSqlConfigured()) {
    hydrateGdfOsRegistryFromCloudSqlIfAvailable()
      .then(() => syncGdfOsRegistryToCloudSqlImmediate())
      .catch(() => {});
  }
  // Proactively and non-blockingly bootstrap the 5 multi-timeframe discovery series (5m, 15m, 1h, 4h, 1d)
  setTimeout(() => {
    triggerNonBlockingMultiTimeframeBootstrap();
  }, 1000);
});
