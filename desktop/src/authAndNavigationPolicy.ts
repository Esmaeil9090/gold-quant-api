/**
 * @file desktop/src/authAndNavigationPolicy.ts
 * @description Pure, security-hardened URL classification, User-Agent sanitization,
 * persistent YouTube/Google authentication state detection, and display-capture origin
 * authorization policies for the GDF Windows Desktop Application.
 *
 * Kept free of Electron runtime imports so every policy invariant can be verified
 * deterministically by automated unit tests across platforms.
 */

export type NavigationActionKind =
  | 'LOCAL_APP'
  | 'IN_APP_YOUTUBE_AUTH'
  | 'EXTERNAL_YOUTUBE'
  | 'EXTERNAL_SUPPORT'
  | 'DENIED';

export interface NavigationDecision {
  kind: NavigationActionKind;
  normalizedUrl: string | null;
  reason: string;
}

export interface CookieSummaryInput {
  name?: string;
  domain?: string;
  expirationDate?: number;
  session?: boolean;
}

export interface YouTubeAuthStatus {
  signedIn: boolean;
  state: 'SIGNED_IN' | 'NOT_SIGNED_IN';
  hasGoogleSessionCookie: boolean;
  hasYouTubeSessionCookie: boolean;
  matchedCookieCount: number;
  checkedAtIso: string;
}

export interface CaptureOriginCheckResult {
  authorized: boolean;
  matchedOrigin: string | null;
  reason: string;
}

const YOUTUBE_GOOGLE_AUTH_HOSTS = new Set([
  'accounts.google.com',
  'accounts.youtube.com',
  'myaccount.google.com',
  'consent.youtube.com',
  'consent.google.com',
  'gds.google.com',
  'ogs.google.com',
  'signin.google.com',
]);

const YOUTUBE_PUBLIC_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'youtu.be',
  'studio.youtube.com',
]);

const GOOGLE_SUPPORT_HOSTS = new Set([
  'support.google.com',
  'policies.google.com',
]);

// Auth cookie names used by Google/YouTube sessions (checked for presence ONLY; values never read/logged)
const GOOGLE_AUTH_COOKIE_NAMES = new Set([
  'SAPISID',
  '__Secure-3PAPISID',
  '__Secure-1PAPISID',
  'SSID',
  'HSID',
  'SID',
  '__Secure-3PSID',
  '__Secure-1PSID',
]);

const YOUTUBE_AUTH_COOKIE_NAMES = new Set([
  'LOGIN_INFO',
  'SAPISID',
  '__Secure-3PAPISID',
  '__Secure-1PAPISID',
  '__Secure-3PSID',
  '__Secure-1PSID',
]);

/**
 * Strips Electron and app-specific tokens from the Chromium User-Agent string
 * while preserving the authentic Chromium/Chrome version so Google/YouTube do
 * not reject the embedded desktop browser profile as an unsupported/automated client.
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
 * Normalizes and classifies any popup or navigation target URL requested by the
 * main GDF window or its embedded YouTube player iframe.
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

  // All non-local navigations MUST be strict HTTPS
  if (parsed.protocol !== 'https:') {
    return {
      kind: 'DENIED',
      normalizedUrl: null,
      reason: `Non-HTTPS protocol "${parsed.protocol}" is blocked.`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();

  // 1. Google / YouTube authentication & consent flows -> open in managed in-app GDF Sign-In window
  //    sharing the EXACT same persistent Electron session as the embedded YouTube player.
  if (YOUTUBE_GOOGLE_AUTH_HOSTS.has(host)) {
    return {
      kind: 'IN_APP_YOUTUBE_AUTH',
      normalizedUrl: parsed.toString(),
      reason: `Google/YouTube authentication host "${host}" routed to in-app GDF persistent-profile sign-in window.`,
    };
  }

  if (
    YOUTUBE_PUBLIC_HOSTS.has(host) &&
    (pathname.startsWith('/signin') ||
      pathname.startsWith('/sign_in') ||
      pathname.startsWith('/account') ||
      pathname.startsWith('/logout') ||
      pathname.startsWith('/switch_accounts'))
  ) {
    return {
      kind: 'IN_APP_YOUTUBE_AUTH',
      normalizedUrl: parsed.toString(),
      reason: `YouTube account/sign-in route "${host}${pathname}" routed to in-app GDF persistent-profile sign-in window.`,
    };
  }

  // 2. Official YouTube watch / channel links -> open in user's external browser safely
  if (YOUTUBE_PUBLIC_HOSTS.has(host)) {
    return {
      kind: 'EXTERNAL_YOUTUBE',
      normalizedUrl: parsed.toString(),
      reason: `Official YouTube URL "${host}" allowed to open externally.`,
    };
  }

  // 3. Google / YouTube help ("Learn more") links -> open safely in external browser
  if (GOOGLE_SUPPORT_HOSTS.has(host)) {
    return {
      kind: 'EXTERNAL_SUPPORT',
      normalizedUrl: parsed.toString(),
      reason: `Official Google Support URL "${host}" allowed to open externally.`,
    };
  }

  return {
    kind: 'DENIED',
    normalizedUrl: null,
    reason: `Untrusted external host "${host}" blocked by GDF desktop navigation policy.`,
  };
}

/**
 * Validates whether a URL is allowed to load inside the managed in-app YouTube/Google
 * authentication BrowserWindow (strict HTTPS allowlist for Google/YouTube auth & landing).
 */
export function isAllowedInAuthWindow(rawUrl: string): boolean {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return false;
  if (trimmed === 'about:blank') return true;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (
    YOUTUBE_GOOGLE_AUTH_HOSTS.has(host) ||
    YOUTUBE_PUBLIC_HOSTS.has(host) ||
    GOOGLE_SUPPORT_HOSTS.has(host)
  ) {
    return true;
  }
  // Allow Google sign-in regional/verification subdomains (*.google.com, *.youtube.com, *.gstatic.com)
  if (
    host.endsWith('.accounts.google.com') ||
    host.endsWith('.youtube.com') ||
    host === 'www.google.com' ||
    host === 'google.com' ||
    host === 'challenges.cloudflare.com' ||
    host.endsWith('.gstatic.com')
  ) {
    return true;
  }
  return false;
}

/**
 * Evaluates cookie presence ONLY (never inspects or returns cookie values/secrets)
 * to determine whether the persistent Electron Chromium profile holds an active
 * YouTube / Google signed-in session.
 */
export function evaluateYouTubeAuthCookies(
  cookies: CookieSummaryInput[],
  nowEpochSec: number = Math.floor(Date.now() / 1000),
): YouTubeAuthStatus {
  let hasGoogleSessionCookie = false;
  let hasYouTubeSessionCookie = false;
  const matchedNames = new Set<string>();

  for (const cookie of cookies || []) {
    if (!cookie || typeof cookie.name !== 'string') continue;
    // Skip expired persistent cookies
    if (
      typeof cookie.expirationDate === 'number' &&
      Number.isFinite(cookie.expirationDate) &&
      cookie.expirationDate > 0 &&
      cookie.expirationDate <= nowEpochSec
    ) {
      continue;
    }

    const name = cookie.name.trim();
    const domain = String(cookie.domain || '').toLowerCase();
    const isGoogleDomain = domain === 'google.com' || domain.endsWith('.google.com');
    const isYouTubeDomain = domain === 'youtube.com' || domain.endsWith('.youtube.com');

    if (isGoogleDomain && GOOGLE_AUTH_COOKIE_NAMES.has(name)) {
      hasGoogleSessionCookie = true;
      matchedNames.add(`google:${name}`);
    }
    if (isYouTubeDomain && YOUTUBE_AUTH_COOKIE_NAMES.has(name)) {
      hasYouTubeSessionCookie = true;
      matchedNames.add(`youtube:${name}`);
    }
  }

  // Require at least one real YouTube session cookie OR strong Google auth cookie
  // (`SAPISID` / `__Secure-3PAPISID` / `__Secure-3PSID` / `LOGIN_INFO`).
  const signedIn = hasYouTubeSessionCookie || hasGoogleSessionCookie;

  return {
    signedIn,
    state: signedIn ? 'SIGNED_IN' : 'NOT_SIGNED_IN',
    hasGoogleSessionCookie,
    hasYouTubeSessionCookie,
    matchedCookieCount: matchedNames.size,
    checkedAtIso: new Date(nowEpochSec * 1000).toISOString(),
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
