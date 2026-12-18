import crypto from 'crypto';

export type AuthoritativeHealthState =
  | 'INITIALIZING'
  | 'LIVE_NOMINAL'
  | 'LIVE_DEGRADED'
  | 'HALTED_DEGRADED'
  | 'UNKNOWN';

export type UnifiedDiagnosticSubsystem =
  | 'MARKET_WATERFALL'
  | 'MACRO_WATERFALL'
  | 'NEWS_FEED'
  | 'CIRCUIT_BREAKER'
  | 'API_TRANSPORT'
  | 'GDF_OS_PERSISTENCE'
  | 'GDF_MATHEMATICAL_GAMMA'
  | 'GDF_OPTIONS_GAMMA'
  | 'CLIENT_UI';

export type UnifiedDiagnosticSeverity = 'INFO' | 'WARNING' | 'ERROR' | 'CRITICAL';

export type UnifiedDiagnosticRecoveryStatus =
  | 'OPEN'
  | 'MITIGATED'
  | 'RECOVERED'
  | 'UNRECOVERABLE';

export type UnifiedDiagnosticsStatusCode =
  | 'DIAGNOSTICS_NOT_INITIALIZED'
  | 'SUBSYSTEM_UNAVAILABLE'
  | 'NO_ERROR_DETECTED'
  | 'NO_EVENTS_RECORDED'
  | 'EVENTS_RECORDED';

export interface UnifiedDiagnosticEvent {
  timestampIso: string;
  subsystem: UnifiedDiagnosticSubsystem;
  severity: UnifiedDiagnosticSeverity;
  errorCode: string;
  correlationId: string;
  affectedComponent: string;
  diagnosticDetails: string;
  recoveryStatus: UnifiedDiagnosticRecoveryStatus;
  httpStatus?: number;
  contentType?: string;
}

export interface SubsystemHeartbeatRecord {
  subsystem: UnifiedDiagnosticSubsystem;
  initialized: boolean;
  available: boolean;
  lastUpdatedIso: string;
  detail: string;
}

export interface UnifiedDiagnosticsSnapshot {
  initialized: boolean;
  statusCode: UnifiedDiagnosticsStatusCode;
  statusSummaryEn: string;
  authoritativeHealthState: AuthoritativeHealthState;
  generatedAtIso: string;
  totalEventsRecorded: number;
  openErrorOrCriticalCount: number;
  warningCount: number;
  subsystems: SubsystemHeartbeatRecord[];
  recentEvents: UnifiedDiagnosticEvent[];
}

const MAX_UNIFIED_EVENTS = 150;
const unifiedEventsRing: UnifiedDiagnosticEvent[] = [];
const subsystemHeartbeats = new Map<UnifiedDiagnosticSubsystem, SubsystemHeartbeatRecord>();
let diagnosticsInitialized = false;

export function generateDiagnosticCorrelationId(prefix: string = 'GDF-DIAG'): string {
  const rand = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${rand}`;
}

export function markUnifiedDiagnosticsInitialized(
  subsystem: UnifiedDiagnosticSubsystem,
  available: boolean,
  detail: string
): void {
  diagnosticsInitialized = true;
  subsystemHeartbeats.set(subsystem, {
    subsystem,
    initialized: true,
    available,
    lastUpdatedIso: new Date().toISOString(),
    detail,
  });
}

export function recordUnifiedDiagnosticEvent(
  event: Omit<UnifiedDiagnosticEvent, 'timestampIso' | 'correlationId'> & {
    timestampIso?: string;
    correlationId?: string;
  }
): UnifiedDiagnosticEvent {
  diagnosticsInitialized = true;
  const fullEvent: UnifiedDiagnosticEvent = {
    timestampIso: event.timestampIso || new Date().toISOString(),
    subsystem: event.subsystem,
    severity: event.severity,
    errorCode: event.errorCode,
    correlationId: event.correlationId || generateDiagnosticCorrelationId(event.subsystem.slice(0, 6)),
    affectedComponent: event.affectedComponent,
    diagnosticDetails: event.diagnosticDetails,
    recoveryStatus: event.recoveryStatus,
    ...(event.httpStatus !== undefined ? { httpStatus: event.httpStatus } : {}),
    ...(event.contentType !== undefined ? { contentType: event.contentType } : {}),
  };

  unifiedEventsRing.unshift(fullEvent);
  if (unifiedEventsRing.length > MAX_UNIFIED_EVENTS) {
    unifiedEventsRing.length = MAX_UNIFIED_EVENTS;
  }

  // Update subsystem availability if a critical/error event is open
  const existing = subsystemHeartbeats.get(event.subsystem);
  subsystemHeartbeats.set(event.subsystem, {
    subsystem: event.subsystem,
    initialized: true,
    available:
      event.severity === 'CRITICAL' && event.recoveryStatus === 'OPEN'
        ? false
        : existing
        ? existing.available
        : true,
    lastUpdatedIso: fullEvent.timestampIso,
    detail: `${fullEvent.errorCode}: ${fullEvent.diagnosticDetails}`.slice(0, 220),
  });

  return fullEvent;
}

export function resolveAuthoritativeHealthState(params: {
  hasServerSnapshot: boolean;
  systemState?: string | null;
  activeProvider?: string | null;
  instrumentIdentity?: string | null;
  activeProvidersCount?: number | null;
  quorumRatio?: number | null;
  candleCount?: number | null;
  isTransportError?: boolean;
  isBooting?: boolean;
}): AuthoritativeHealthState {
  if (params.isTransportError) {
    return 'UNKNOWN';
  }
  if (!params.hasServerSnapshot) {
    return params.isBooting ? 'INITIALIZING' : 'UNKNOWN';
  }
  const raw = (params.systemState || '').toUpperCase();
  if (raw === 'HALTED_DEGRADED') {
    return 'HALTED_DEGRADED';
  }
  if (raw === 'INITIALIZING') {
    return 'INITIALIZING';
  }
  if (raw === 'UNKNOWN') {
    return 'UNKNOWN';
  }

  const providerMissing = !params.activeProvider || params.activeProvider.toUpperCase() === 'NONE';
  const identityMissing = !params.instrumentIdentity || params.instrumentIdentity.toUpperCase() === 'NONE';
  const zeroQuorum =
    (typeof params.activeProvidersCount === 'number' && params.activeProvidersCount <= 0) ||
    (typeof params.quorumRatio === 'number' && params.quorumRatio <= 0);
  const zeroBars = typeof params.candleCount === 'number' && params.candleCount <= 0;

  if (providerMissing || identityMissing || zeroQuorum || zeroBars) {
    return 'HALTED_DEGRADED';
  }

  if (raw === 'DEGRADED_FALLBACK' || raw === 'LIVE_DEGRADED') {
    return 'LIVE_DEGRADED';
  }

  if (raw === 'LIVE_NOMINAL' || raw === 'FIXTURE_REPLAY') {
    return 'LIVE_NOMINAL';
  }

  return 'UNKNOWN';
}

export function getUnifiedDiagnosticsSnapshot(
  currentHealthState?: AuthoritativeHealthState
): UnifiedDiagnosticsSnapshot {
  const subsystems = Array.from(subsystemHeartbeats.values());
  const unavailableSubsystems = subsystems.filter((s) => !s.available);
  const openErrors = unifiedEventsRing.filter(
    (e) => (e.severity === 'ERROR' || e.severity === 'CRITICAL') && e.recoveryStatus === 'OPEN'
  );
  const warnings = unifiedEventsRing.filter((e) => e.severity === 'WARNING');

  let statusCode: UnifiedDiagnosticsStatusCode;
  let statusSummaryEn: string;

  if (!diagnosticsInitialized && subsystems.length === 0) {
    statusCode = 'DIAGNOSTICS_NOT_INITIALIZED';
    statusSummaryEn = 'Diagnostics subsystem has not yet recorded an initialization heartbeat.';
  } else if (unavailableSubsystems.length > 0) {
    statusCode = 'SUBSYSTEM_UNAVAILABLE';
    statusSummaryEn = `One or more subsystems report unavailable status: ${unavailableSubsystems
      .map((s) => s.subsystem)
      .join(', ')}.`;
  } else if (unifiedEventsRing.length > 0) {
    statusCode = 'EVENTS_RECORDED';
    statusSummaryEn = `${unifiedEventsRing.length} correlated diagnostic event(s) recorded (${openErrors.length} open error/critical, ${warnings.length} warning).`;
  } else if (subsystems.length > 0) {
    statusCode = 'NO_ERROR_DETECTED';
    statusSummaryEn = `All ${subsystems.length} initialized subsystem(s) nominal; no error events detected.`;
  } else {
    statusCode = 'NO_EVENTS_RECORDED';
    statusSummaryEn = 'Diagnostics initialized with no events recorded yet.';
  }

  const authoritativeHealthState: AuthoritativeHealthState =
    currentHealthState ||
    (!diagnosticsInitialized
      ? 'INITIALIZING'
      : unavailableSubsystems.some((s) => s.subsystem === 'MARKET_WATERFALL' || s.subsystem === 'CIRCUIT_BREAKER')
      ? 'HALTED_DEGRADED'
      : openErrors.length > 0
      ? 'LIVE_DEGRADED'
      : 'LIVE_NOMINAL');

  return {
    initialized: diagnosticsInitialized,
    statusCode,
    statusSummaryEn,
    authoritativeHealthState,
    generatedAtIso: new Date().toISOString(),
    totalEventsRecorded: unifiedEventsRing.length,
    openErrorOrCriticalCount: openErrors.length,
    warningCount: warnings.length,
    subsystems,
    recentEvents: unifiedEventsRing.slice(0, 50),
  };
}

export function clearUnifiedDiagnosticsForTest(): void {
  unifiedEventsRing.length = 0;
  subsystemHeartbeats.clear();
  diagnosticsInitialized = false;
}
