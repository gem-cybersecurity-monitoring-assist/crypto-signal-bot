import { createRealtimeOrderDelivery } from './routes/realtime-order-events'
import worker, { requireApiKey, checkRateLimit, type Env } from './index'
import { evaluatePaperIntentRisk } from './paper-intent-risk'
import { evaluatePaperTraderAccess } from './paper-trader-access'
import { fastPathDecisionMetrics, fastPathFeedRegistry } from './fast-path'
import { buildV2InfrastructureStatus } from './routes/v2-infrastructure'
import { buildV2MarketFeedsStatus } from './routes/v2-market-feeds'
import { buildRealtimeFeedStatus } from './routes/realtime-feed-status'
import {
  handleAgentContextRequest,
  type AgentContextEnv,
} from './agent-context'
import {
  ensureManagementSchema,
  handleManagementRequest,
  type ManagementEnv,
} from './management'
import { hasActiveGlobalReleaseAdmin } from './management-bootstrap-guard'

type AgentEnv = AgentContextEnv & ManagementEnv & Env

type D1ReadonlyRequest = {
  sql?: string
  params?: unknown[]
}

type ManagementMePayload = {
  profile?: {
    actor_id?: string
    status?: string
  }
  roles?: Array<{
    role?: string
    scope_type?: string
    scope_key?: string
  }>
  access_allowed?: boolean
  request_id?: string
  error?: string
  code?: string
}

type PaperIntentInput = {
  symbol?: unknown
  side?: unknown
  quantity?: unknown
  qty?: unknown
  amount?: unknown
  notional_usdt?: unknown
  idempotency_key?: unknown
}

function numberOr(value: unknown, fallback = 0): number {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''))
  return Number.isFinite(parsed) ? parsed : fallback
}

async function workerJson(
  origin: string,
  path: string,
  env: AgentEnv,
  ctx: ExecutionContext,
  init?: RequestInit,
): Promise<{ response: Response; body: Record<string, unknown> | null }> {
  const response = await worker.fetch(new Request(`${origin}${path}`, init), env, ctx)
  const body = await response.clone().json().catch(() => null) as Record<string, unknown> | null
  return { response, body }
}

function finiteNumber(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function isSelectOnly(sql: string): boolean {
  const stripped = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim()
  const firstToken = stripped.split(/\s+/)[0].toUpperCase()
  if (firstToken === 'SELECT') return true
  if (firstToken === 'WITH') {
    const upper = stripped.toUpperCase()
    const hasDml = /\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|REPLACE)\b/.test(upper)
    return !hasDml
  }
  return false
}

function corsHeaders(request: Request, env: Env): Headers {
  const configured = env.CORS_ALLOWED_ORIGINS
    ? env.CORS_ALLOWED_ORIGINS.split(',').map((value) => value.trim()).filter(Boolean)
    : ['*']
  const origin = request.headers.get('Origin') ?? '*'
  const allowedOrigin = configured.includes('*')
    ? origin
    : configured.includes(origin)
      ? origin
      : configured[0] ?? 'null'
  const headers = new Headers({
    'Access-Control-Allow-Origin': allowedOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, X-Request-ID, Idempotency-Key',
    'Access-Control-Expose-Headers': 'X-Request-ID, Retry-After',
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    Vary: 'Origin',
  })
  return headers
}

function jsonResponse(request: Request, env: Env, payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: corsHeaders(request, env),
  })
}

function unauthorizedResponse(request: Request, env: Env): Response {
  return jsonResponse(request, env, { error: 'Unauthorized', code: 401 }, 401)
}

async function handleReadonlyD1Query(request: Request, env: Env): Promise<Response> {
  let body: D1ReadonlyRequest
  try {
    body = await request.json() as D1ReadonlyRequest
  } catch {
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const sql = String(body.sql ?? '').trim()
  if (!sql) {
    return Response.json({ error: 'sql is required' }, { status: 400 })
  }

  if (!isSelectOnly(sql)) {
    return Response.json(
      { error: 'Only SELECT queries are permitted on this endpoint' },
      { status: 400 },
    )
  }

  const params = Array.isArray(body.params) ? body.params : []
  const result = await env.DB.prepare(sql).bind(...params).all()
  return Response.json({ result, readonly: true })
}

async function handleAgentMemory(request: Request, env: AgentEnv, key: string): Promise<Response> {
  if (!env.AGENT_MEMORY) {
    return Response.json({ error: 'AGENT_MEMORY KV namespace not bound' }, { status: 503 })
  }

  if (request.method === 'GET') {
    const value = await env.AGENT_MEMORY.get(key, { type: 'json' })
    return Response.json({ key, value, ts: Date.now() })
  }

  if (request.method === 'POST') {
    const body = await request.json() as { value: unknown }
    await env.AGENT_MEMORY.put(key, JSON.stringify(body.value), {
      expirationTtl: 60 * 60 * 24 * 30,
    })
    return Response.json({ key, value: body.value, ts: Date.now() })
  }

  if (request.method === 'DELETE') {
    await env.AGENT_MEMORY.delete(key)
    return Response.json({ deleted: true, key, ts: Date.now() })
  }

  return Response.json({ error: 'Method not allowed' }, { status: 405 })
}

async function readD1Status(env: Env): Promise<'healthy' | 'unavailable'> {
  try {
    await env.DB.prepare('SELECT 1 AS ok').first()
    return 'healthy'
  } catch {
    return 'unavailable'
  }
}

async function readGuardianSnapshot(env: Env) {
  type GuardianSnapshotRow = { triggered: number | boolean; reason: string | null; drawdown_pct: number; updated_at: string | null }
  let row: GuardianSnapshotRow | null = null
  try {
    row = await env.DB.prepare(
      'SELECT triggered, reason, drawdown_pct, updated_at FROM guardian_state WHERE id = 1 LIMIT 1',
    ).first<GuardianSnapshotRow>()
  } catch {
    // A failed read is unknown Guardian state, never clearance.
  }
  const available = row !== null && [true, false, 0, 1].includes(row.triggered)
  const stamp = row?.updated_at
  const parsed = typeof stamp === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(stamp)
    ? Date.parse(stamp.replace(' ', 'T') + 'Z') : NaN
  const stateUpdatedAt = available && Number.isFinite(parsed) && parsed <= Date.now() &&
    new Date(parsed).toISOString().slice(0, 19).replace('T', ' ') === stamp
    ? new Date(parsed).toISOString() : null
  const rowStatus: 'recorded' | 'unavailable' | 'invalid_timestamp' =
    !available ? 'unavailable' : stateUpdatedAt === null ? 'invalid_timestamp' : 'recorded'
  return {
    stateUpdatedAt,
    rowStatus,
    halted: !available || row?.triggered === true || row?.triggered === 1,
    reason: !available ? 'GUARDIAN_STATE_UNAVAILABLE' : row?.reason ?? null,
    drawdownPct: numberOr(row?.drawdown_pct),
    maxDrawdownPct: numberOr(env.GUARDIAN_MAX_DRAWDOWN_PCT, 15),
  }
}

async function handleV2Infrastructure(request: Request, env: Env): Promise<Response> {
  const [guardian, d1Status] = await Promise.all([
    readGuardianSnapshot(env),
    readD1Status(env),
  ])
  const nowMs = Date.now()
  const payload = buildV2InfrastructureStatus({
    guardian,
    d1Status,
    feeds: fastPathFeedRegistry.list(nowMs),
    metrics: fastPathDecisionMetrics,
    nowMs,
  })
  return jsonResponse(request, env, payload)
}

function handleV2MarketFeeds(request: Request, env: Env): Response {
  const nowMs = Date.now()
  return jsonResponse(
    request,
    env,
    buildV2MarketFeedsStatus(fastPathFeedRegistry.list(nowMs), nowMs),
  )
}

function handleV2DecisionMetrics(request: Request, env: Env): Response {
  const url = new URL(request.url)
  const window = url.searchParams.get('window') ?? '15m'
  return jsonResponse(request, env, fastPathDecisionMetrics.snapshot(window))
}

async function guardInitialManagementBootstrap(
  request: Request,
  env: AgentEnv,
): Promise<Response | null> {
  try {
    await ensureManagementSchema(env)
    if (await hasActiveGlobalReleaseAdmin(env)) {
      return jsonResponse(request, env, {
        error: 'Initial RELEASE_ADMIN bootstrap is closed because an active global release administrator already exists.',
        code: 'BOOTSTRAP_CLOSED',
        live_capabilities_remain_disabled: true,
      }, 409)
    }
    return null
  } catch {
    return jsonResponse(request, env, {
      error: 'Unable to verify management bootstrap state.',
      code: 'DEPENDENCY_UNAVAILABLE',
    }, 503)
  }
}

function requestId(request: Request): string {
  const supplied = request.headers.get('X-Request-ID')?.trim()
  return supplied && supplied.length <= 128 ? supplied : crypto.randomUUID()
}

async function authenticatePaperTrader(
  request: Request,
  env: AgentEnv,
): Promise<{ actorId: string } | { response: Response }> {
  const authorization = request.headers.get('Authorization')?.trim()
  if (!authorization?.toLowerCase().startsWith('bearer ')) {
    return {
      response: jsonResponse(request, env, {
        error: 'A valid authenticated session is required for paper execution.',
        code: 'UNAUTHENTICATED',
        request_id: requestId(request),
      }, 401),
    }
  }

  const authHeaders = new Headers({
    Accept: 'application/json',
    Authorization: authorization,
    'X-Request-ID': requestId(request),
  })
  const origin = request.headers.get('Origin')
  if (origin) authHeaders.set('Origin', origin)

  const authUrl = new URL('/v1/management/me', request.url)
  const authResponse = await handleManagementRequest(
    new Request(authUrl, { method: 'GET', headers: authHeaders }),
    env,
  )
  const payload = await authResponse.clone().json().catch(() => null) as ManagementMePayload | null

  if (!authResponse.ok) {
    return {
      response: jsonResponse(request, env, {
        error: payload?.error ?? 'Authentication failed.',
        code: payload?.code ?? 'UNAUTHENTICATED',
        request_id: payload?.request_id ?? requestId(request),
      }, authResponse.status),
    }
  }

  const access = evaluatePaperTraderAccess(payload)
  if (!access.allowed) {
    return {
      response: jsonResponse(request, env, {
        error: access.error,
        code: access.code,
        ...(access.code === 'TRADER_ROLE_REQUIRED'
          ? { required_role: 'TRADER', required_scope: { type: 'GLOBAL', key: 'global' } }
          : {}),
        request_id: payload?.request_id ?? requestId(request),
      }, access.status),
    }
  }

  return { actorId: access.actorId }
}

function normalizePaperIntent(input: PaperIntentInput): Record<string, unknown> | null {
  const symbol = typeof input.symbol === 'string' ? input.symbol.trim().toUpperCase() : ''
  const side = typeof input.side === 'string' ? input.side.trim().toUpperCase() : ''
  if (!/^[A-Z0-9]{2,20}(?:USDT|USD)?$/.test(symbol)) return null
  if (side !== 'BUY' && side !== 'SELL') return null

  const quantity = numberOr(input.quantity ?? input.qty, 0)
  const notional = numberOr(input.notional_usdt ?? input.amount, 0)
  if (quantity <= 0 && notional <= 0) return null
  if (quantity > 1_000_000 || notional > 1_000_000_000) return null

  const idempotencyKey = typeof input.idempotency_key === 'string'
    ? input.idempotency_key.trim().slice(0, 128)
    : undefined

  return {
    symbol,
    side,
    ...(quantity > 0 ? { quantity } : {}),
    ...(notional > 0 ? { notional_usdt: notional } : {}),
    ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
  }
}

async function recordPaperIntentUsage(request: Request, env: AgentEnv): Promise<void> {
  const authorization = request.headers.get('Authorization')?.trim()
  if (!authorization) return
  const headers = new Headers({
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: authorization,
    'X-Request-ID': requestId(request),
  })
  const origin = request.headers.get('Origin')
  if (origin) headers.set('Origin', origin)
  await handleManagementRequest(
    new Request(new URL('/v1/management/usage/events', request.url), {
      method: 'POST',
      headers,
      body: JSON.stringify({ category: 'paper_intent' }),
    }),
    env,
  ).catch(() => undefined)
}

async function handlePaperIntent(
  request: Request,
  env: AgentEnv,
  ctx: ExecutionContext,
): Promise<Response> {
  // /intent/paper is handled before the Hono app's global rate-limit middleware,
  // so enforce the same per-IP limiter here (fail-closed for mutations).
  const rateLimited = await checkRateLimit(env, request)
  if (!rateLimited) {
    return jsonResponse(request, env, {
      error: 'Rate limit exceeded. Please wait a moment and try again.',
      code: 'RATE_LIMITED',
      retry_after: 60,
      request_id: requestId(request),
    }, 429)
  }

  const auth = await authenticatePaperTrader(request, env)
  if ('response' in auth) return auth.response

  const operatorKey = env.BACKEND_API_KEY?.trim()
  if (!operatorKey) {
    return jsonResponse(request, env, {
      error: 'Server-side paper execution is unavailable because the operator secret is not configured.',
      code: 'DEPENDENCY_UNAVAILABLE',
      request_id: requestId(request),
    }, 503)
  }

  const rawBody = await request.text()
  if (!rawBody || rawBody.length > 16_384) {
    return jsonResponse(request, env, {
      error: 'Paper intent body is missing or exceeds the allowed size.',
      code: 'VALIDATION_ERROR',
      request_id: requestId(request),
    }, 400)
  }

  let input: PaperIntentInput
  try {
    const parsed = JSON.parse(rawBody)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid')
    input = parsed as PaperIntentInput
  } catch {
    return jsonResponse(request, env, {
      error: 'Paper intent must be a valid JSON object.',
      code: 'VALIDATION_ERROR',
      request_id: requestId(request),
    }, 400)
  }

  const normalized = normalizePaperIntent(input)
  if (!normalized) {
    return jsonResponse(request, env, {
      error: 'A valid symbol, BUY/SELL side, and positive quantity or notional are required.',
      code: 'VALIDATION_ERROR',
      request_id: requestId(request),
    }, 400)
  }

  // The authenticated dashboard must pass the same server-side risk gate as
  // the public read-only risk panel. All inputs are fetched from the Worker;
  // browser-provided prices are intentionally discarded by normalizePaperIntent.
  const origin = new URL(request.url).origin
  const symbol = String(normalized.symbol)
  const [signal, guardian, portfolio, market] = await Promise.all([
    workerJson(origin, `/signal/latest?symbol=${encodeURIComponent(symbol)}`, env, ctx),
    workerJson(origin, '/guardian/status', env, ctx),
    workerJson(origin, '/portfolio/summary', env, ctx),
    workerJson(origin, `/market/price/${encodeURIComponent(symbol)}`, env, ctx),
  ])
  const marketPrice = finiteNumber(market.body?.price)
  const equity = finiteNumber(portfolio.body?.equity_usdt ?? portfolio.body?.cash_usdt ?? portfolio.body?.balance_usdt)
  const positionCount = finiteNumber(
    portfolio.body?.position_count
      ?? (Array.isArray(portfolio.body?.open_positions) ? portfolio.body.open_positions.length : undefined)
      ?? (Array.isArray(portfolio.body?.positions) ? portfolio.body.positions.length : 0),
  )
  if (
    !signal.response.ok
    || !guardian.response.ok
    || !portfolio.response.ok
    || !market.response.ok
    || marketPrice === null
    || marketPrice <= 0
    || market.body?.stale === true
    || equity === null
    || positionCount === null
  ) {
    return jsonResponse(request, env, {
      error: 'Risk-gate dependencies are unavailable; paper intent rejected closed.',
      code: 'RISK_DEPENDENCY_UNAVAILABLE',
      request_id: requestId(request),
    }, 503)
  }

  const side = String(normalized.side).toUpperCase()
  const requestedNotional = numberOr(normalized.notional_usdt, 0)
    || numberOr(normalized.quantity, 0) * marketPrice
  const signalSide = String(signal.body?.side ?? signal.body?.action ?? signal.body?.signal ?? 'HOLD').toUpperCase()
  const risk = evaluatePaperIntentRisk({
    side,
    signalSide,
    guardianHalted: guardian.body?.triggered === true || guardian.body?.triggered === 1 || guardian.body?.guardian_triggered === true,
    drawdownPct: numberOr(guardian.body?.drawdown_pct, 0),
    maxDrawdownPct: numberOr(guardian.body?.max_drawdown_pct, 15),
    positionCount,
    equityUsdt: equity,
    requestedNotionalUsdt: requestedNotional,
  })
  if (!risk.approved) {
    return jsonResponse(request, env, {
      error: risk.reasoning,
      code: 'RISK_REJECTED',
      risk_decision: risk,
      request_id: requestId(request),
    }, 403)
  }

  const safeNormalized = side === 'BUY'
    ? { ...normalized, quantity: undefined, notional_usdt: requestedNotional }
    : normalized

  const headers = new Headers({
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'X-API-Key': operatorKey,
    'X-Request-ID': requestId(request),
    // Propagate the true client IP so the internal /orders subrequest counts
    // against the same per-IP rate-limit bucket instead of a shared 'unknown' bucket.
    'CF-Connecting-IP': request.headers.get('CF-Connecting-IP') ?? 'unknown',
  })
  const internalRequest = new Request(new URL('/orders', request.url), {
    method: 'POST',
    headers,
    body: JSON.stringify(safeNormalized),
  })
  const response = await worker.fetch(internalRequest, env, ctx)
  const payload = await response.clone().json().catch(() => null) as Record<string, unknown> | null

  if (response.ok) ctx.waitUntil(recordPaperIntentUsage(request, env))

  return jsonResponse(request, env, {
    ...(payload ?? { error: 'Paper execution returned an invalid response.' }),
    risk_decision: risk,
    certification_mode: true,
    provider_mutation_enabled: false,
    real_funds_enabled: false,
    request_id: requestId(request),
  }, response.status)
}

async function handleRealtimeWebSocket(request: Request, env: AgentEnv): Promise<Response> {
  if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return jsonResponse(request, env, {
      error: 'WebSocket upgrade required.',
      code: 'UPGRADE_REQUIRED',
    }, 426)
  }

  // Defense-in-depth: validate Origin against the configured allowlist when
  // one is set (not '*'). The socket currently serves public data only, but
  // this closes cross-site socket opening before any authenticated message
  // types are introduced.
  const configuredOrigins = env.CORS_ALLOWED_ORIGINS
    ? env.CORS_ALLOWED_ORIGINS.split(',').map((value) => value.trim()).filter(Boolean)
    : ['*']
  if (!configuredOrigins.includes('*')) {
    const origin = request.headers.get('Origin')
    if (!origin || !configuredOrigins.includes(origin)) {
      return jsonResponse(request, env, {
        error: 'Origin not allowed.',
        code: 'ORIGIN_FORBIDDEN',
      }, 403)
    }
  }

  const pair = new WebSocketPair()
  const client = pair[0]
  const server = pair[1]
  server.accept()

  const send = (payload: unknown) => {
    try {
      server.send(JSON.stringify(payload))
    } catch {
      // Socket may already be closed; close/error handlers perform cleanup.
    }
  }

  const orderDelivery = createRealtimeOrderDelivery(request, env, send)
  send({ type: 'status', ws: 'online', backend: 'online' })
  let refreshing = false
  let closed = false
  const refreshStatus = async () => {
    if (refreshing || closed) return
    refreshing = true
    try {
      const guardian = await readGuardianSnapshot(env)
      const feed = buildRealtimeFeedStatus(fastPathFeedRegistry.list(), env.MARKET_DATA_PUBLIC_EXCHANGE || 'coinbase')
      if (closed) return
      send({
        type: 'health',
        kill_switch_active: guardian.halted,
        mode: 'paper',
        api_error_count: null,
        guardian_triggered: guardian.halted,
        market_data_mode: 'live_public_paper',
        market_data_connected: feed.connected,
      })
      send(feed)
    } finally {
      refreshing = false
    }
  }
  await refreshStatus()

  const heartbeat = setInterval(() => {
    send({ type: 'ping' })
    void refreshStatus().catch(() => cleanup())
    void orderDelivery.refresh()
  }, 20_000)
  const cleanup = () => {
    closed = true
    clearInterval(heartbeat)
    orderDelivery.close()
  }
  server.addEventListener('close', cleanup)
  server.addEventListener('error', cleanup)
  server.addEventListener('message', (event) => {
    const text = String(event.data)
    if (text.toLowerCase() === 'ping') send({ type: 'ping' })
    if (text.length > 9000) return
    try {
      const message = JSON.parse(text)
      if (message?.type === 'authenticate_orders') void orderDelivery.authenticate(message)
      if (message?.type === 'next_order_page') void orderDelivery.nextPage(message.after_sequence)
    } catch { /* Public ping/pong frames contain no private authorization. */ }
  })

  return new Response(null, { status: 101, webSocket: client })
}

export default {
  async fetch(request: Request, env: AgentEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)

    const memoryMatch = url.pathname.match(/^\/agent\/memory\/([^/]+)$/)
    const isPrivilegedD1Query = url.pathname === '/d1/query/readonly'
    const isManagementRoute = url.pathname.startsWith('/v1/management/')
    const isManagementBootstrap = url.pathname === '/v1/management/bootstrap'
    const isPaperIntent = url.pathname === '/intent/paper'
    const isRealtimeWebSocket = url.pathname === '/ws/updates'

    if (request.method === 'OPTIONS' && (
      url.pathname.startsWith('/v2/')
      || Boolean(memoryMatch)
      || isPrivilegedD1Query
      || isManagementRoute
      || isPaperIntent
    )) {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) })
    }

    if ((memoryMatch || isPrivilegedD1Query) && !requireApiKey(env, request)) {
      return unauthorizedResponse(request, env)
    }

    if (isManagementBootstrap && !requireApiKey(env, request)) {
      return unauthorizedResponse(request, env)
    }

    if (isManagementBootstrap) {
      const bootstrapBlock = await guardInitialManagementBootstrap(request, env)
      if (bootstrapBlock) return bootstrapBlock
    }

    if (isManagementRoute) {
      return handleManagementRequest(request, env, {
        bootstrapAuthorized: isManagementBootstrap,
      })
    }

    if (isPaperIntent) {
      if (request.method !== 'POST') {
        return jsonResponse(request, env, { error: 'Method not allowed', code: 'METHOD_NOT_ALLOWED' }, 405)
      }
      return handlePaperIntent(request, env, ctx)
    }

    if (isRealtimeWebSocket) {
      return handleRealtimeWebSocket(request, env)
    }

    if (request.method === 'GET' && url.pathname === '/v2/infrastructure/status') {
      return handleV2Infrastructure(request, env)
    }

    if (request.method === 'GET' && url.pathname === '/v2/market/feeds/status') {
      return handleV2MarketFeeds(request, env)
    }

    if (request.method === 'GET' && url.pathname === '/v2/metrics/decision') {
      return handleV2DecisionMetrics(request, env)
    }

    if (memoryMatch) {
      return handleAgentMemory(request, env, decodeURIComponent(memoryMatch[1]))
    }

    if (request.method === 'GET' && url.pathname === '/agent/context') {
      return handleAgentContextRequest(request, env)
    }

    if (request.method === 'POST' && url.pathname === '/d1/query/readonly') {
      return handleReadonlyD1Query(request, env)
    }
    return worker.fetch(request, env, ctx)
  },

  scheduled: worker.scheduled,
}
