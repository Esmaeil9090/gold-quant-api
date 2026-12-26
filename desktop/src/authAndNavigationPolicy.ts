/**
 * @file desktop/src/authAndNavigationPolicy.ts
 * @description Security-hardened URL classification, User-Agent sanitization,
 * and display-capture origin authorization policies for the GDF Windows Desktop Application.
 *
 * Kept free of Electron runtime imports so every policy invariant can be verified
 * deterministically by automated unit tests across platforms.
 */

export type NavigationActionKind = 'LOCAL_APP' | 'DENIED';

export interface NavigationDecision {
  kind: NavigationActionKind;
  normalizedUrl: string | null;
  reason: string;
}

export interface CaptureOriginCheckResult {
  authorized: boolean;
  matchedOrigin: string | null;
  reason: string;
}

/**
 * Strips Electron and app-specific tokens from the Chromium User-Agent string
 * while preserving the authentic Chromium/Chrome version.
 */
export function sanitizeDesktopUserAgent(rawUa: string): string {
  const input = String(rawUa || '').trim();
  if (!input) {
    return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
  }
  const cleaned = input
    .replace(/\s+Electron\/[^\s]+/gi, '')
    .replace(/\s+gdf-desktop\/[^\s]+/gi, '')
    .replace(/\s+GDF\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || input;
}

/**
 * Classifies navigation requests from the main GDF desktop window.
 * Only GDF's own local loopback origin is permitted inside the Electron window.
 */
export function classifyNavigationUrl(rawUrl: string, localOrigin: string | null): NavigationDecision {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { kind: 'DENIED', normalizedUrl: null, reason: 'Empty navigation URL.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { kind: 'DENIED', normalizedUrl: null, reason: 'Malformed navigation URL.' };
  }

  if (localOrigin) {
    try {
      const localParsed = new URL(localOrigin);
      if (parsed.origin === localParsed.origin) {
        return {
          kind: 'LOCAL_APP',
          normalizedUrl: parsed.toString(),
          reason: 'Matches GDF local application origin.',
        };
      }
    } catch {
      // ignore malformed localOrigin
    }
  }

  return {
    kind: 'DENIED',
    normalizedUrl: null,
    reason: `External origin "${parsed.origin}" blocked by GDF desktop navigation policy.`,
  };
}

/**
 * Verifies whether a `setDisplayMediaRequestHandler` request originates from GDF's
 * trusted local loopback origin. Checks BOTH `request.securityOrigin` AND `request.frame?.url`
 * because in sandboxed Electron renderers `request.frame` may be null or unavailable while
 * `request.securityOrigin` reliably carries the requesting origin.
 */
export function isCaptureOriginAuthorized(
  requestSecurityOrigin: string | null | undefined,
  requestFrameUrl: string | null | undefined,
  localOrigin: string | null | undefined,
): CaptureOriginCheckResult {
  if (!localOrigin) {
    return {
      authorized: false,
      matchedOrigin: null,
      reason: 'Local desktop asset server origin is not initialized.',
    };
  }

  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(localOrigin).origin;
  } catch {
    return {
      authorized: false,
      matchedOrigin: null,
      reason: `Invalid local desktop origin "${localOrigin}".`,
    };
  }

  const candidates = [requestSecurityOrigin, requestFrameUrl]
    .map((v) => String(v || '').trim())
    .filter(Boolean);

  for (const candidate of candidates) {
    try {
      const parsed = new URL(candidate);
      if (parsed.origin === expectedOrigin) {
        return {
          authorized: true,
          matchedOrigin: parsed.origin,
          reason: `Display capture authorized for local GDF origin ${parsed.origin}.`,
        };
      }
    } catch {
      // ignore unparseable candidate and check next
    }
  }

  return {
    authorized: false,
    matchedOrigin: null,
    reason: `Display capture request origin mismatch (securityOrigin="${requestSecurityOrigin || 'empty'}", frameUrl="${requestFrameUrl || 'empty'}", expected="${expectedOrigin}").`,
  };
}
