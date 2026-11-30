const WORKER = 'https://crypto-signal-bot-api.analyzer-d94.workers.dev';
const CANONICAL_FRONTEND_ORIGIN = 'https://crypto-signal-bot-indol.vercel.app';
const REQUEST_TIMEOUT_MS = 8000;

const PUBLIC_MANAGEMENT_CODES = new Set([
  'AUTH_PROVIDER_UNCONFIGURED',
  'DATABASE_SCHEMA_INITIALIZATION_FAILED',
  'DEPENDENCY_UNAVAILABLE',
  'METHOD_NOT_ALLOWED',
  'RATE_LIMITED',
  'UNAUTHENTICATED',
]);

function permittedOrigin(response) {
  const origin = response?.headers.get('access-control-allow-origin');
  return origin === CANONICAL_FRONTEND_ORIGIN || origin === '*' ? origin : null;
}

async function probeManagement() {
  const startedAt = Date.now();
  const [getResult, preflightResult] = await Promise.allSettled([
    fetch(`${WORKER}/v1/management/me`, {
      method: 'GET',
      headers: { accept: 'application/json', origin: CANONICAL_FRONTEND_ORIGIN },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'error',
      cache: 'no-store',
    }).then(async (response) => ({ response, body: await response.json().catch(() => null) })),
    fetch(`${WORKER}/v1/management/me`, {
      method: 'OPTIONS',
      headers: {
        origin: CANONICAL_FRONTEND_ORIGIN,
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization,x-request-id',
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'error',
      cache: 'no-store',
    }),
  ]);

  const { response, body } = getResult.status === 'fulfilled' ? getResult.value : {};
  const preflight = preflightResult.status === 'fulfilled' ? preflightResult.value : null;
  const code = PUBLIC_MANAGEMENT_CODES.has(body?.code) ? body.code : null;
  const authEnforced = response?.status === 401 && code === 'UNAUTHENTICATED';
  const allowOrigin = permittedOrigin(response);
  const preflightAllowOrigin = permittedOrigin(preflight);

  return {
    route_present: response?.status === 404 ? false : code !== null ? true : null,
    identity_provider_configured: authEnforced ? true : code === 'AUTH_PROVIDER_UNCONFIGURED' ? false : null,
    authentication_enforced: authEnforced,
    canonical_cors_allowed: Boolean(allowOrigin && preflight?.status === 204 && preflightAllowOrigin),
    status: response?.status ?? null,
    code,
    latency_ms: Date.now() - startedAt,
    content_type: response?.headers.get('content-type')?.includes('application/json') ? 'application/json' : null,
    access_control_allow_origin: allowOrigin,
    preflight_status: preflight?.status ?? null,
    preflight_allow_origin: preflightAllowOrigin,
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex');

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ ok: false, error: 'method_not_allowed' });
  }

  const management = await probeManagement();
  const ok = management.route_present === true
    && management.identity_provider_configured === true
    && management.authentication_enforced
    && management.canonical_cors_allowed;

  return res.status(ok ? 200 : 503).json({
    ok,
    generated_at: new Date().toISOString(),
    worker: WORKER,
    canonical_frontend_origin: CANONICAL_FRONTEND_ORIGIN,
    management,
    expected_anonymous_posture: '401 UNAUTHENTICATED with the canonical origin permitted by GET and OPTIONS CORS responses',
  });
}
