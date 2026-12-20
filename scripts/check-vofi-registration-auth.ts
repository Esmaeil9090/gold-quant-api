import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  getAuthorizedOperatorToken,
  issueOperatorSessionCookieAndCsrf,
  verifyOperatorMutationAuthorization,
  verifyOperatorSessionCookieAndCsrf,
} from '../src/services/gdfOperatingSystem.js';

const ROOT = process.cwd();
const LIVE_BASE_URL = process.env.GDF_TEST_BASE_URL || 'http://127.0.0.1:3000';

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
    console.log(`PASS | ${name} -> ${detail}`);
  } catch (err: any) {
    const detail = err?.message || String(err);
    results.push({ name, passed: false, detail });
    console.error(`FAIL | ${name} -> ${detail}`);
  }
}

function extractCookieValue(setCookieHeader: string | null, cookieName: string): string {
  assert(setCookieHeader, `Expected Set-Cookie header for ${cookieName}`);
  const match = setCookieHeader.match(new RegExp(`${cookieName}=([^;]+)`));
  assert(match && match[1], `Expected ${cookieName}=... in Set-Cookie header`);
  return decodeURIComponent(match[1]);
}

async function main(): Promise<void> {
  console.log('=== GDF VOFI SOURCE REGISTRATION AUTHENTICATION VERIFICATION ===');

  // --------------------------------------------------------------------------
  // PART 1: Production Security Guard & Session Engine (NODE_ENV=production)
  // --------------------------------------------------------------------------
  const origNodeEnv = process.env.NODE_ENV;
  const origOpToken = process.env.GDF_OPERATOR_AUTH_TOKEN;

  try {
    process.env.NODE_ENV = 'production';
    delete process.env.GDF_OPERATOR_AUTH_TOKEN;

    await runCheck('PROD-1: No fallback operator token accepted in production', () => {
      const expected = getAuthorizedOperatorToken();
      assert.equal(expected, '', 'Expected empty authorized token when GDF_OPERATOR_AUTH_TOKEN is unset in production');
      const fallbackAttempt = verifyOperatorMutationAuthorization({
        endpointOrOperation: 'POST /api/vofi/sources/register',
        operatorToken: 'GDF-MMI-LOCAL-OPERATOR-SESSION-V1',
      });
      assert.equal(fallbackAttempt.authorized, false);
      assert.equal(fallbackAttempt.httpStatus, 401);
      assert.match(fallbackAttempt.reason, /Production security guard blocked/);
      return `HTTP ${fallbackAttempt.httpStatus} (${fallbackAttempt.errorCode})`;
    });

    await runCheck('PROD-2: Unauthenticated POST /api/vofi/sources/register rejected', () => {
      const unauth = verifyOperatorMutationAuthorization({
        endpointOrOperation: 'POST /api/vofi/sources/register',
      });
      assert.equal(unauth.authorized, false);
      assert.equal(unauth.httpStatus, 401);
      assert.match(unauth.reason, /Production security guard blocked/);
      return `HTTP ${unauth.httpStatus} (${unauth.errorCode})`;
    });

    await runCheck('PROD-3: Valid server-issued session cookie + CSRF token authorized in production', () => {
      const issued = issueOperatorSessionCookieAndCsrf('OPERATOR_MMI_BROWSER_SESSION');
      const auth = verifyOperatorMutationAuthorization({
        endpointOrOperation: 'POST /api/vofi/sources/register',
        sessionCookie: issued.sessionCookieValue,
        csrfToken: issued.csrfToken,
      });
      assert.equal(auth.authorized, true);
      assert.equal(auth.httpStatus, 200);
      assert.equal(auth.errorCode, 'AUTHORIZED');
      return `HTTP ${auth.httpStatus} (${auth.operatorIdentity})`;
    });

    await runCheck('PROD-4: Valid session cookie with missing or wrong CSRF token rejected (403)', () => {
      const issued = issueOperatorSessionCookieAndCsrf('OPERATOR_MMI_BROWSER_SESSION');
      const missingCsrf = verifyOperatorMutationAuthorization({
        endpointOrOperation: 'POST /api/vofi/sources/register',
        sessionCookie: issued.sessionCookieValue,
      });
      assert.equal(missingCsrf.authorized, false);
      assert.equal(missingCsrf.httpStatus, 403);
      assert.equal(missingCsrf.errorCode, 'FORBIDDEN_CSRF_TOKEN_INVALID');

      const wrongCsrf = verifyOperatorMutationAuthorization({
        endpointOrOperation: 'POST /api/vofi/sources/register',
        sessionCookie: issued.sessionCookieValue,
        csrfToken: 'invalid-csrf-token-value',
      });
      assert.equal(wrongCsrf.authorized, false);
      assert.equal(wrongCsrf.httpStatus, 403);
      assert.equal(wrongCsrf.errorCode, 'FORBIDDEN_CSRF_TOKEN_INVALID');
      return 'Missing CSRF=403, Wrong CSRF=403';
    });

    await runCheck('PROD-5: Expired server-signed session cookie rejected (401)', () => {
      const realDateNow = Date.now;
      let expiredSession: ReturnType<typeof issueOperatorSessionCookieAndCsrf>;
      try {
        // Issue a genuinely signed cookie whose 8-hour TTL is already in the past
        Date.now = () => realDateNow() - 9 * 60 * 60 * 1000;
        expiredSession = issueOperatorSessionCookieAndCsrf('OPERATOR_MMI_BROWSER_SESSION');
      } finally {
        Date.now = realDateNow;
      }
      const cookieCheck = verifyOperatorSessionCookieAndCsrf(
        expiredSession.sessionCookieValue,
        expiredSession.csrfToken
      );
      assert.equal(cookieCheck.valid, false);
      assert.match(cookieCheck.reason, /expired/i);

      const auth = verifyOperatorMutationAuthorization({
        endpointOrOperation: 'POST /api/vofi/sources/register',
        sessionCookie: expiredSession.sessionCookieValue,
        csrfToken: expiredSession.csrfToken,
      });
      assert.equal(auth.authorized, false);
      assert.equal(auth.httpStatus, 401);
      return `Expired cookie rejected: ${cookieCheck.reason}`;
    });

    await runCheck('PROD-6: External auditor role blocked even with valid session + CSRF (403)', () => {
      const issued = issueOperatorSessionCookieAndCsrf('OPERATOR_MMI_BROWSER_SESSION');
      const auth = verifyOperatorMutationAuthorization({
        endpointOrOperation: 'POST /api/vofi/sources/register',
        actorRole: 'EXTERNAL_AUDITOR',
        sessionCookie: issued.sessionCookieValue,
        csrfToken: issued.csrfToken,
      });
      assert.equal(auth.authorized, false);
      assert.equal(auth.httpStatus, 403);
      assert.equal(auth.errorCode, 'FORBIDDEN_EXTERNAL_AUDITOR_READ_ONLY');
      return `HTTP ${auth.httpStatus} (${auth.errorCode})`;
    });
  } finally {
    if (origNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = origNodeEnv;
    }
    if (origOpToken === undefined) {
      delete process.env.GDF_OPERATOR_AUTH_TOKEN;
    } else {
      process.env.GDF_OPERATOR_AUTH_TOKEN = origOpToken;
    }
  }

  // --------------------------------------------------------------------------
  // PART 2: Live Running Backend HTTP Proof (http://127.0.0.1:3000)
  // --------------------------------------------------------------------------
  let sessionCookie = '';
  let csrfToken = '';
  let createdSourceId = '';
  let baselineSourceIds: string[] = [];

  await runCheck('LIVE-1: HTTPS operator-session issues HttpOnly; SameSite=None; Secure; Partitioned cookie + CSRF', async () => {
    const res = await fetch(`${LIVE_BASE_URL}/api/auth/operator-session`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'X-Forwarded-Proto': 'https',
      },
    });
    assert.equal(res.status, 200, `Expected 200 from /api/auth/operator-session, got ${res.status}`);
    const setCookie = res.headers.get('set-cookie');
    assert(setCookie, 'Missing Set-Cookie header');
    assert.match(setCookie, /gdf_operator_session=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=None/i);
    assert.match(setCookie, /Secure/i);
    assert.match(setCookie, /Partitioned/i);
    assert.match(String(res.headers.get('cache-control') || ''), /no-store/i);

    const body = await res.json();
    assert.equal(body.status, 'SUCCESS');
    assert(typeof body.csrfToken === 'string' && body.csrfToken.length >= 24, 'Missing valid csrfToken');
    assert(typeof body.expiresAtIso === 'string' && !Number.isNaN(Date.parse(body.expiresAtIso)), 'Missing valid expiresAtIso');

    sessionCookie = extractCookieValue(setCookie, 'gdf_operator_session');
    csrfToken = body.csrfToken;
    return `Cookie flags verified (HttpOnly; SameSite=None; Secure; Partitioned), expiresAt=${body.expiresAtIso}`;
  });

  await runCheck('LIVE-2: Plain HTTP operator-session uses HttpOnly; SameSite=Lax (localhost dev)', async () => {
    const res = await fetch(`${LIVE_BASE_URL}/api/auth/operator-session`, {
      method: 'POST',
      headers: { Accept: 'application/json' },
    });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get('set-cookie') || '';
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert(!/;\s*Secure/i.test(setCookie), 'Plain HTTP local cookie should not force Secure');
    return 'Plain HTTP cookie flags verified (HttpOnly; SameSite=Lax)';
  });

  await runCheck('LIVE-3: Unauthenticated POST /api/vofi/sources/register rejected with 401 + requiresReauth', async () => {
    const res = await fetch(`${LIVE_BASE_URL}/api/vofi/sources/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
        skipNetworkMetadata: true,
      }),
    });
    assert.equal(res.status, 401, `Expected 401 for unauthenticated register, got ${res.status}`);
    const body = await res.json();
    assert.equal(body.authorized, false);
    assert.equal(body.requiresReauth, true);
    return `HTTP ${res.status} (${body.status}, requiresReauth=${body.requiresReauth})`;
  });

  await runCheck('LIVE-4: Invalid Firebase ID token Bearer JWT rejected with 401', async () => {
    const fakeFirebaseJwt =
      'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJmYWtlLXVzZXIiLCJlbWFpbCI6ImZha2VAZXhhbXBsZS5jb20ifQ.invalid_signature_segment';
    const res = await fetch(`${LIVE_BASE_URL}/api/vofi/sources/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${fakeFirebaseJwt}`,
      },
      body: JSON.stringify({
        input: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
        skipNetworkMetadata: true,
      }),
    });
    assert.equal(res.status, 401, `Expected 401 for invalid Firebase JWT, got ${res.status}`);
    const body = await res.json();
    assert.equal(body.authorized, false);
    return `HTTP ${res.status} (${body.status})`;
  });

  await runCheck('LIVE-5: Invalid/tampered session cookie rejected with 401 + sessionExpired=true', async () => {
    const res = await fetch(`${LIVE_BASE_URL}/api/vofi/sources/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: 'gdf_operator_session=ZXhwaXJlZA.tampered_signature',
        'X-GDF-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        input: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
        skipNetworkMetadata: true,
      }),
    });
    assert.equal(res.status, 401, `Expected 401 for invalid/expired cookie, got ${res.status}`);
    const body = await res.json();
    assert.equal(body.sessionExpired, true);
    assert.equal(body.requiresReauth, true);
    return `HTTP ${res.status} (sessionExpired=${body.sessionExpired}, requiresReauth=${body.requiresReauth})`;
  });

  await runCheck('LIVE-6: Valid session cookie with missing or wrong CSRF token rejected with 403', async () => {
    const resMissing = await fetch(`${LIVE_BASE_URL}/api/vofi/sources/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `gdf_operator_session=${encodeURIComponent(sessionCookie)}`,
      },
      body: JSON.stringify({
        input: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
        skipNetworkMetadata: true,
      }),
    });
    assert.equal(resMissing.status, 403, `Expected 403 for missing CSRF, got ${resMissing.status}`);
    const bodyMissing = await resMissing.json();
    assert.equal(bodyMissing.status, 'FORBIDDEN_CSRF_TOKEN_INVALID');
    assert.equal(bodyMissing.requiresReauth, true);

    const resWrong = await fetch(`${LIVE_BASE_URL}/api/vofi/sources/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `gdf_operator_session=${encodeURIComponent(sessionCookie)}`,
        'X-GDF-CSRF-Token': 'wrong-csrf-token-value',
      },
      body: JSON.stringify({
        input: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
        skipNetworkMetadata: true,
      }),
    });
    assert.equal(resWrong.status, 403, `Expected 403 for wrong CSRF, got ${resWrong.status}`);
    const bodyWrong = await resWrong.json();
    assert.equal(bodyWrong.status, 'FORBIDDEN_CSRF_TOKEN_INVALID');
    return `Missing CSRF=${resMissing.status}, Wrong CSRF=${resWrong.status}`;
  });

  await runCheck('LIVE-7: Authenticated operator registers real YouTube source, persists, preserves existing sources, and cleans up', async () => {
    const beforeRes = await fetch(`${LIVE_BASE_URL}/api/vofi/snapshot`, {
      headers: { Accept: 'application/json' },
    });
    assert.equal(beforeRes.status, 200);
    const beforeSnap = await beforeRes.json();
    const beforeSources = beforeSnap.snapshot?.sources || [];
    baselineSourceIds = Array.isArray(beforeSources)
      ? beforeSources.map((s: any) => String(s.sourceId))
      : [];

    const regRes = await fetch(`${LIVE_BASE_URL}/api/vofi/sources/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Cookie: `gdf_operator_session=${encodeURIComponent(sessionCookie)}`,
        'X-GDF-CSRF-Token': csrfToken,
      },
      body: JSON.stringify({
        input: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
        customName: 'VOFI Auth Proof Verification Stream (Temporary)',
        preferredPlatformProfile: 'BOOKMAP',
        declaredInstrument: 'XAUUSD / GC',
        selectedForMonitoring: false,
        skipNetworkMetadata: true,
      }),
    });
    const regBody = await regRes.json();
    assert.equal(
      regRes.status,
      201,
      `Expected 201 Created from /api/vofi/sources/register, got ${regRes.status} (${regBody?.error || regBody?.status})`
    );
    assert.equal(regBody.status, 'SUCCESS');
    assert(
      regBody.source && typeof regBody.source.sourceId === 'string' && regBody.source.sourceId.startsWith('vofi_yt_'),
      'Expected real server-generated sourceId'
    );
    assert.equal(regBody.source.youtubeVideoId, 'aqz-KE-bpKQ');
    createdSourceId = regBody.source.sourceId;

    try {
      // Verify persistence & existing sources intact
      const afterRes = await fetch(`${LIVE_BASE_URL}/api/vofi/snapshot`, {
        headers: { Accept: 'application/json' },
      });
      assert.equal(afterRes.status, 200);
      const afterSnap = await afterRes.json();
      const afterSources = afterSnap.snapshot?.sources || [];
      const afterIds = afterSources.map((s: any) => String(s.sourceId));
      assert(afterIds.includes(createdSourceId), 'Newly registered source must be persisted in VOFI snapshot');
      for (const existingId of baselineSourceIds) {
        assert(afterIds.includes(existingId), `Existing source ${existingId} must remain intact`);
      }
    } finally {
      // Clean up ONLY the temporary verification source
      if (createdSourceId) {
        const delRes = await fetch(`${LIVE_BASE_URL}/api/vofi/sources/${encodeURIComponent(createdSourceId)}`, {
          method: 'DELETE',
          headers: {
            Accept: 'application/json',
            Cookie: `gdf_operator_session=${encodeURIComponent(sessionCookie)}`,
            'X-GDF-CSRF-Token': csrfToken,
          },
        });
        assert.equal(delRes.status, 200, `Expected 200 when cleaning up temporary source, got ${delRes.status}`);
      }
    }

    const finalRes = await fetch(`${LIVE_BASE_URL}/api/vofi/snapshot`, {
      headers: { Accept: 'application/json' },
    });
    assert.equal(finalRes.status, 200);
    const finalSnap = await finalRes.json();
    const finalSources = finalSnap.snapshot?.sources || [];
    const finalIds = finalSources.map((s: any) => String(s.sourceId));
    assert(!finalIds.includes(createdSourceId), 'Temporary verification source should be cleaned up');
    assert.equal(finalIds.length, baselineSourceIds.length, 'Existing sources count should match pre-test baseline');

    return `Registered sourceId=${createdSourceId} (HTTP 201), verified persisted + ${baselineSourceIds.length} existing sources intact, cleaned up`;
  });

  // --------------------------------------------------------------------------
  // PART 3: Frontend Code Integrity Checks
  // --------------------------------------------------------------------------
  await runCheck('FRONT-1: Operator session bootstrapper & VOFI clients use unified auth without fallback tokens', () => {
    const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const obsJs = fs.readFileSync(path.join(ROOT, 'public/js/vofiYouTubeObservatory.js'), 'utf8');
    const dockJs = fs.readFileSync(path.join(ROOT, 'public/js/vofiGeminiLiveDock.js'), 'utf8');

    // No hardcoded fallback operator tokens anywhere in frontend
    for (const [label, content] of [
      ['index.html', indexHtml],
      ['public/js/vofiYouTubeObservatory.js', obsJs],
      ['public/js/vofiGeminiLiveDock.js', dockJs],
    ] as const) {
      assert(!content.includes('GDF-MMI-LOCAL-OPERATOR-SESSION-V1'), `${label} must not embed dev fallback token`);
    }

    // index.html exposes reauthentication & clear hooks and uses native fetch inside initGdfOperatorSessionClient
    assert(indexHtml.includes('window.ensureGdfOperatorSessionHeaders = async function'));
    assert(indexHtml.includes('window.clearGdfOperatorSession = function'));
    assert(indexHtml.includes('window.reauthenticateGdfOperatorSession = async function'));

    const initStart = indexHtml.indexOf('function initGdfOperatorSessionClient()');
    const initEnd = indexHtml.indexOf('window.reauthenticateGdfOperatorSession = async function');
    assert(initStart > 0 && initEnd > initStart, 'Could not locate initGdfOperatorSessionClient block');
    const initBlock = indexHtml.slice(initStart, initEnd);
    assert(!initBlock.includes('gdfSafeFetchJsonApi'), 'initGdfOperatorSessionClient must not call gdfSafeFetchJsonApi before it is defined');

    // Both VOFI clients use POST /api/vofi/sources/register with requireAuth: true and re-auth UI
    assert(obsJs.includes("'/api/vofi/sources/register'"));
    assert(obsJs.includes('requireAuth: true'));
    assert(obsJs.includes('reauthenticateGdfOperatorSession'));

    assert(dockJs.includes("'/api/vofi/sources/register'"));
    assert(!dockJs.includes("apiJson('/api/vofi/sources',"), 'Dock must not POST to obsolete /api/vofi/sources path');
    assert(dockJs.includes('requireAuth: true'));
    assert(dockJs.includes('reauthenticateGdfOperatorSession'));

    return 'Zero fallback tokens, boot-order fixed, unified /api/vofi/sources/register + re-auth flow verified';
  });

  const failed = results.filter((r) => !r.passed);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} checks passed.`);
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Fatal error in check-vofi-registration-auth:', err);
  process.exit(1);
});
