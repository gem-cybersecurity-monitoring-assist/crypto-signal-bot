import { appendAuditEvent } from '../src/live/audit-chain.ts'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { routeReviewedOperation } from '../src/live/reviewed-operations-gateway.ts'
import { sha256Hex } from '../src/live/operator-read-auth.ts'
import { ExchangeAccountCoordinator } from '../src/live/observed-account-coordinator.ts'
import { FillAccountingSerialQueue } from '../src/live/fill-accounting-serialization.ts'
import { asDecimalString } from '../src/live/decimal.ts'
import { buildReservationJournal } from '../src/live/ledger.ts'
import { recordAuthorizationDecision, evaluateAuthorization } from '../src/live/authorization.ts'
import { persistSpotFillAccountingVerified, type VerifiedSpotFillAccountingInput } from '../src/live/fill-accounting-service.ts'
import { persistReservationSettlement } from '../src/live/reservation-settlement-store.ts'
const ACCOUNT = 'bitget-account-ref'
const TOKEN = 'local-test-completion-token'
class SqliteD1 {
  readonly sql = new DatabaseSync(':memory:')
  failFill: string | null = null
  failDispatch = false
  constructor() {
    this.sql.exec('PRAGMA foreign_keys=ON')
    const root = new URL('../migrations/', import.meta.url)
    for (const file of fs.readdirSync(root).filter((name) => (/^(00[3-9]|01\d|02\d|030)_.*\.sql$/.test(name) || name === '033_live_zero_fill_reservation_release.sql' || name === '034_live_partial_fill_reservation_release.sql')).sort()) {
      this.sql.exec(fs.readFileSync(new URL(file, root), 'utf8'))
    }
    this.sql.prepare(`INSERT INTO live_exchange_accounts
      (exchange_account_id,exchange_name,external_account_ref_hash,status)
      VALUES (?,'BITGET',?,'READ_ONLY')`).run(ACCOUNT, 'a'.repeat(64))
    for (const [id, asset, type] of [
      ['base-inventory', 'BTC', 'INVENTORY_AVAILABLE'], ['base-reserved', 'BTC', 'INVENTORY_RESERVED'],
      ['base-clearing', 'BTC', 'EXCHANGE_CLEARING'], ['quote-available', 'USDT', 'CASH_AVAILABLE'],
      ['quote-reserved', 'USDT', 'CASH_RESERVED'], ['quote-clearing', 'USDT', 'EXCHANGE_CLEARING'],
      ['fee-expense', 'USDT', 'FEES_EXPENSE'],
    ]) this.sql.prepare(`INSERT INTO ledger_accounts
      (ledger_account_id,exchange_account_id,asset,account_type) VALUES (?,?,?,?)`).run(id, ACCOUNT, asset, type)
    for (const [id, side] of [['buy-order', 'BUY'], ['sell-order', 'SELL']]) {
      this.sql.prepare(`INSERT INTO live_orders (internal_order_id,exchange_account_id,
        exchange_order_id,product_id,side,order_type,state,requested_base_quantity,
        configuration_version,created_at,updated_at)
        VALUES (?, ?, ?, 'BTC-USDT', ?, 'LIMIT', 'RECOVERY_REQUIRED', '0.01', 'test', ?, ?)`)
        .run(id, ACCOUNT, `exchange-${id}`, side, new Date().toISOString(), new Date().toISOString())
    }
  }
  prepare(sql: string): D1PreparedStatement {
    const owner = this
    const create = (params: unknown[] = []): object => ({
      sql, params, bind: (...values: unknown[]) => create(values),
      first: async () => owner.sql.prepare(sql).get(...params as never[]) ?? null,
      all: async () => ({ results: owner.sql.prepare(sql).all(...params as never[]) }),
      run: async () => ({ meta: { changes: Number(owner.sql.prepare(sql).run(...params as never[]).changes) } }),
    })
    return create() as D1PreparedStatement
  }
  async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    const pending = statements as unknown as { sql: string; params: unknown[]; run(): Promise<D1Result> }[]
    if (pending.some((s) => s.sql.includes('INSERT OR IGNORE INTO live_fills') && s.params[0] === this.failFill)) {
      throw new Error('Injected accounting persistence outage')
    }
    if (this.failDispatch && pending.some((s) => s.sql.includes('INSERT INTO live_recovery_accounting_dispatches'))) {
      throw new Error('Injected dispatch receipt persistence outage')
    }
    this.sql.exec('BEGIN IMMEDIATE')
    try {
      const results = []
      for (const s of pending) results.push(await s.run())
      this.sql.exec('COMMIT')
      return results
    } catch (error) { this.sql.exec('ROLLBACK'); throw error }
  }
  env() { return { DB: this as unknown as D1Database, CANDIDATE_ACCOUNTING_TOKEN: TOKEN } }
  count(table: string): number { return Number(this.sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n) }
}

function command(side: 'BUY' | 'SELL'): VerifiedSpotFillAccountingInput {
  const id = side === 'BUY' ? 'buy-order' : 'sell-order'
  return {
    exchangeName: 'BITGET', exchangeAccountId: ACCOUNT, internalOrderId: id, correlationId: id,
    baseAsset: 'BTC', quoteAsset: 'USDT', rawResponseHash: 'b'.repeat(64),
    feeQuoteValue: asDecimalString(side === 'BUY' ? '1' : '0.2'),
    fill: { fillId: `fill-${id}`, tradeId: `trade-${id}`, exchangeOrderId: `exchange-${id}`,
      productId: 'BTC-USDT', side, price: asDecimalString(side === 'BUY' ? '50000' : '60000'),
      baseSize: asDecimalString(side === 'BUY' ? '0.01' : '0.004'),
      commission: asDecimalString(side === 'BUY' ? '1' : '0.2'), commissionAsset: 'USDT',
      tradeTime: side === 'BUY' ? '2026-10-04T01:00:00.000Z' : '2026-10-04T01:01:00.000Z',
      sequenceTimestamp: side === 'BUY' ? '2026-10-04T01:00:01.000Z' : '2026-10-04T01:01:01.000Z' },
    accounts: { baseInventoryAccountId: 'base-inventory', baseReservedAccountId: 'base-reserved',
      baseClearingAccountId: 'base-clearing', quoteAvailableAccountId: 'quote-available',
      quoteReservedAccountId: 'quote-reserved', quoteClearingAccountId: 'quote-clearing',
      feeExpenseAccountId: 'fee-expense', feeSourceAccountId: 'quote-available' },
  }
}



async function prepared(options: { type?: string; age?: number; audience?: string; scope?: string; expiredRole?: boolean } = {}) {
  const db = new SqliteD1()
  const now = Date.now()
  const issuedAt = new Date(now - 600_000).toISOString()
  const expiresAt = new Date(now + 300_000).toISOString()
  const evaluatedAt = new Date(now - (options.age ?? 10_000)).toISOString()
  const scope = options.scope ?? ACCOUNT
  db.sql.prepare(`INSERT INTO live_actor_roles (actor_id,role,scope_type,scope_key,granted_by,granted_at,expires_at)
    VALUES ('reviewer','RISK_OPERATOR','ACCOUNT',?,'fixture',?,?)`).run(scope, issuedAt,
      options.expiredRole ? new Date(now - 1000).toISOString() : null)
  const session = { stepUpSessionId: 'completion-session', actorId: 'reviewer', assuranceLevel: 'AAL2' as const,
    audience: options.audience ?? 'operations', issuedAt, expiresAt, revokedAt: null }
  db.sql.prepare(`INSERT INTO live_step_up_sessions (step_up_session_id,actor_id,authentication_method,
    assurance_level,audience,issued_at,expires_at,session_hash) VALUES (?,?,'fixture',?,?,?,?,?)`)
    .run(session.stepUpSessionId,session.actorId,session.assuranceLevel,session.audience,issuedAt,expiresAt,'d'.repeat(64))
  const request = { actorId: 'reviewer', action: 'RUN_RECONCILIATION' as const,
    resourceType: options.type ?? 'ORDER_COMPLETION', resourceId: 'buy-order', exchangeName: 'BITGET',
    exchangeAccountId: ACCOUNT, resourceOwnerActorId: null, evaluatedAt,
    roles: [{ role: 'RISK_OPERATOR' as const, scopeType: 'ACCOUNT' as const, scopeKey: ACCOUNT, expiresAt: null, revokedAt: null }],
    stepUpSession: session }
  await recordAuthorizationDecision(db.env(), { authorizationEventId: 'completion-auth', request,
    decision: evaluateAuthorization(request), correlationId: 'completion-review', auditEventHash: 'c'.repeat(64) })
  db.sql.prepare(`UPDATE live_orders SET state='CANCELLED',filled_base_quantity='0',filled_quote_value='0',
    raw_response_hash=? WHERE internal_order_id='buy-order'`).run('b'.repeat(64))
  const audit = await appendAuditEvent(db.env(), { eventId: 'terminal-audit', exchangeAccountId: ACCOUNT,
    actorId: null, actorRole: 'system', action: 'TERMINAL_OBSERVED', resourceType: 'ORDER', resourceId: 'buy-order',
    correlationId: 'terminal-buy', idempotencyKey: null, configurationVersion: 'test', releaseId: null,
    outcome: 'OBSERVED', before: null, after: null, occurredAt: '2026-10-04T01:01:00.000Z' })
  db.sql.prepare(`INSERT INTO live_order_events (event_id,internal_order_id,previous_state,next_state,source,
    source_event_id,correlation_id,configuration_version,payload_hash,audit_event_hash,occurred_at)
    VALUES ('terminal-buy','buy-order','RECOVERY_REQUIRED','CANCELLED','exchange-rest','rest-buy',
    'terminal-buy','test',?,?,?)`).run('b'.repeat(64),audit.eventHash,issuedAt)
  db.sql.prepare(`INSERT INTO reservations (reservation_id,exchange_account_id,order_id,asset,amount)
    VALUES ('reservation-buy',?,'buy-order','USDT','550')`).run(ACCOUNT)
  const reserve = buildReservationJournal({ journalId:'reserve-buy',exchangeAccountId:ACCOUNT,orderId:'buy-order',
    correlationId:'risk-admission',idempotencyKey:'reserve-buy',asset:'USDT',amount:asDecimalString('550'),
    availableAccountId:'quote-available',reservedAccountId:'quote-reserved' })
  db.sql.prepare(`INSERT INTO ledger_journals (journal_id,exchange_account_id,event_type,reference_type,
    reference_id,correlation_id,idempotency_key) VALUES (?,?,?,?,?,?,?)`)
    .run(reserve.journalId,reserve.exchangeAccountId,reserve.eventType,reserve.referenceType,
      reserve.referenceId,reserve.correlationId,reserve.idempotencyKey)
  for (const e of reserve.entries) db.sql.prepare(`INSERT INTO ledger_entries
    (entry_id,journal_id,ledger_account_id,asset,direction,amount) VALUES (?,?,?,?,?,?)`)
    .run(e.entryId,reserve.journalId,e.ledgerAccountId,e.asset,e.direction,e.amount)
  const coordinator = Object.assign(Object.create(ExchangeAccountCoordinator.prototype), {
    state: { id: { name: ACCOUNT } }, env: db.env(), accountingQueue: new FillAccountingSerialQueue(),
  }) as ExchangeAccountCoordinator
  return { db, coordinator }
}
function request(overrides: object = {}, token = TOKEN) {
  return new Request('https://coordinator/candidate/orders/complete', { method: 'POST',
    headers: { 'X-Candidate-Accounting-Token': token },
    body: JSON.stringify({ orderId:'buy-order',authorizationEventId:'completion-auth',...overrides }) })
}

test('reviewed zero-fill cancellation releases the actual reserve, completes once and safely replays', async () => {
  const { db, coordinator } = await prepared()
  try {
    const first = await coordinator.fetch(request())
    assert.equal(first.status, 201, JSON.stringify(await first.json()))
    assert.equal((await coordinator.fetch(request())).status, 200)
    db.sql.exec(fs.readFileSync(new URL('../migrations/033_live_zero_fill_reservation_release.sql',import.meta.url),'utf8'))
    assert.equal(db.count('ledger_journals'), 2)
    assert.equal(db.count('live_zero_fill_reservation_releases'), 1)
    assert.equal(db.count('live_fills'), 0)
    assert.equal(db.count('live_order_events'), 2)
    const r = db.sql.prepare(`SELECT status,consumed_amount,version FROM reservations`).get()!
    assert.equal(r.status,'RELEASED'); assert.equal(r.consumed_amount,'0'); assert.equal(r.version,1)
    assert.equal(db.sql.prepare(`SELECT state FROM live_orders WHERE internal_order_id='buy-order'`).get()!.state,'SETTLED')
    assert.throws(() => db.sql.exec(`DELETE FROM live_zero_fill_reservation_releases`))
    assert.throws(() => db.sql.exec(`UPDATE live_zero_fill_reservation_releases SET released_amount='999'`))
  } finally { db.sql.close() }
})

test('accounting approval, expired or future review, wrong audience, revoked session and current role denial cannot release', async () => {
  for (const options of [{ type:'RECOVERY_ACCOUNTING_PLAN' }, { age:301_000 }, { age:-10_000 },
    { audience:'trading' }, { scope:'other-account' }, { expiredRole:true }]) {
    const { db, coordinator } = await prepared(options)
    try {
      assert.equal((await coordinator.fetch(request())).status,403)
      assert.equal(db.count('ledger_journals'),1)
      assert.equal(db.count('live_zero_fill_reservation_releases'),0)
    } finally { db.sql.close() }
  }
  for (const change of [
    `UPDATE live_step_up_sessions SET revoked_at='2026-10-04T01:00:00.000Z'`,
    `UPDATE live_actor_roles SET revoked_at='2026-10-04T01:00:00.000Z'`,
    `UPDATE live_actor_roles SET expires_at='not-a-time'`,
  ]) {
    const { db, coordinator } = await prepared()
    try { db.sql.exec(change); assert.equal((await coordinator.fetch(request())).status,403) }
    finally { db.sql.close() }
  }
})

test('authentication, named coordinator scope and identifier-only payloads fail closed', async () => {
  const { db, coordinator } = await prepared()
  try {
    assert.equal((await coordinator.fetch(request({},'wrong'))).status,401)
    for (const body of [{ accountId:ACCOUNT },{ terminalFill:true },{ evaluatedAt:new Date().toISOString() },{ amount:'550' }]) {
      assert.equal((await coordinator.fetch(request(body))).status,400)
    }
    Object.assign(coordinator,{ state:{ id:{ name:'other-account' } } })
    assert.equal((await coordinator.fetch(request())).status,403)
    Object.assign(coordinator,{ state:{ id:{} } })
    assert.equal((await coordinator.fetch(request())).status,503)
    assert.equal(db.count('ledger_journals'),1)
  } finally { db.sql.close() }
})

test('concurrent completion commands share the account queue and post one release', async () => {
  const { db, coordinator } = await prepared()
  try {
    const results = await Promise.all([coordinator.fetch(request()),coordinator.fetch(request())])
    assert.deepEqual(results.map((r) => r.status).sort(),[200,201])
    assert.equal(db.count('live_zero_fill_reservation_releases'),1)
    assert.equal(db.count('ledger_journals'),2)
  } finally { db.sql.close() }
})

test('revocation while a command waits is rechecked before release', async () => {
  const { db, coordinator } = await prepared()
  try {
    let release!: () => void
    const block = new Promise<void>((resolve) => { release=resolve })
    const queue = (coordinator as any).accountingQueue as FillAccountingSerialQueue
    const held = queue.run(async () => block)
    let entered!: () => void
    const queued = new Promise<void>((resolve) => { entered=resolve })
    const run=queue.run.bind(queue)
    queue.run=(operation) => { const result=run(operation); entered(); return result }
    const pending = coordinator.fetch(request())
    await queued
    assert.equal(queue.pendingCount,2)
    db.sql.exec(`UPDATE live_actor_roles SET revoked_at='2026-10-04T01:00:00.000Z'`)
    release(); await held
    assert.equal((await pending).status,403)
    assert.equal(db.count('ledger_journals'),1)
  } finally { db.sql.close() }
})

test('receipt insertion failure rolls back reservation and release journal', async () => {
  const { db, coordinator } = await prepared()
  try {
    db.sql.exec(`CREATE TRIGGER fail_release BEFORE INSERT ON live_zero_fill_reservation_releases
      BEGIN SELECT RAISE(ABORT,'injected receipt outage'); END`)
    assert.equal((await coordinator.fetch(request())).status,500)
    assert.equal(db.count('ledger_journals'),1)
    assert.equal(db.sql.prepare(`SELECT status FROM reservations`).get()!.status,'ACTIVE')
    db.sql.exec('DROP TRIGGER fail_release')
    assert.equal((await coordinator.fetch(request())).status,201)
    assert.equal(db.count('ledger_journals'),2)
  } finally { db.sql.close() }
})

test('failure after release but before completion can resume without posting another release', async () => {
  const { db, coordinator } = await prepared()
  try {
    db.sql.exec(`CREATE TRIGGER fail_completion BEFORE INSERT ON live_order_events WHEN NEW.next_state='SETTLED'
      BEGIN SELECT RAISE(ABORT,'injected event outage'); END`)
    assert.equal((await coordinator.fetch(request())).status,500)
    assert.equal(db.count('ledger_journals'),2)
    assert.equal(db.sql.prepare(`SELECT state FROM live_orders WHERE internal_order_id='buy-order'`).get()!.state,'CANCELLED')
    db.sql.exec('DROP TRIGGER fail_completion')
    assert.equal((await coordinator.fetch(request())).status,201)
    assert.equal(db.count('ledger_journals'),2)
  } finally { db.sql.close() }
})

test('unbacked reservation, frozen ledger, partial consumption and nonterminal observation cannot release', async () => {
  for (const change of [
    `UPDATE ledger_journals SET status='REVERSED'`,
    `UPDATE ledger_accounts SET status='FROZEN' WHERE ledger_account_id='quote-available'`,
    `UPDATE reservations SET status='PARTIALLY_CONSUMED',consumed_amount='1'`,
    `UPDATE live_orders SET state='CANCEL_PENDING' WHERE internal_order_id='buy-order'`,
    `UPDATE live_orders SET pending_cancel=1 WHERE internal_order_id='buy-order'`,
    `UPDATE live_order_events SET source='operator'`,
  ]) {
    const { db, coordinator } = await prepared()
    try {
      db.sql.exec(change)
      assert.equal((await coordinator.fetch(request())).status,409)
      assert.equal(db.count('ledger_journals'),1)
    } finally { db.sql.close() }
  }
})

test('late provider quantity change aborts release at the database constraint', async () => {
  const { db, coordinator } = await prepared()
  try {
    const original=db.batch.bind(db)
    db.batch=async (statements) => {
      db.sql.exec(`UPDATE live_orders SET filled_base_quantity='0.01' WHERE internal_order_id='buy-order'`)
      return original(statements)
    }
    assert.equal((await coordinator.fetch(request())).status,500)
    assert.equal(db.count('ledger_journals'),1)
    assert.equal(db.count('live_zero_fill_reservation_releases'),0)
  } finally { db.sql.close() }
})

test('a reversed release journal cannot be replayed as successful completion', async () => {
  const { db, coordinator } = await prepared()
  try {
    assert.equal((await coordinator.fetch(request())).status,201)
    db.sql.exec(`UPDATE ledger_journals SET status='REVERSED' WHERE event_type='FUNDS_RESERVATION_RELEASED'`)
    assert.equal((await coordinator.fetch(request())).status,409)
  } finally { db.sql.close() }
})

test('the same command finalizes a filled order only after actual fill settlement', async () => {
  const { db, coordinator } = await prepared()
  try {
    const fill=command('BUY'); fill.accounts.feeSourceAccountId='quote-reserved'
    const accounted=await persistSpotFillAccountingVerified(db.env(),fill)
    db.sql.exec(`UPDATE live_orders SET state='FILLED',filled_base_quantity='0.01',filled_quote_value='500'
      WHERE internal_order_id='buy-order'; UPDATE live_order_events SET next_state='FILLED'`)
    assert.equal((await coordinator.fetch(request())).status,409)
    await persistReservationSettlement(db.env(), { reservationId:'reservation-buy',fillId:fill.fill.fillId,
      accountingHash:accounted.accountingHash,terminalFill:true,availableAccountId:'quote-available',
      reservedAccountId:'quote-reserved',releaseJournalId:'fill-release',correlationId:'fill-settle',
      idempotencyKey:'fill-settle',settledAt:'2026-10-04T01:02:00.000Z' })
    assert.equal((await coordinator.fetch(request())).status,201)
    assert.equal(db.count('live_zero_fill_reservation_releases'),0)
    assert.equal((await coordinator.fetch(request())).status,200)
    db.sql.exec(`UPDATE ledger_journals SET status='REVERSED' WHERE event_type='SPOT_FILL_POSTED'`)
    assert.equal((await coordinator.fetch(request())).status,409)
  } finally { db.sql.close() }
})

test('undeclared oversized JSON stream is cancelled before the full body is buffered', async () => {
  const { db, coordinator } = await prepared()
  try {
    let reads=0, cancelled=false
    const stream = new ReadableStream<Uint8Array>({ pull(controller) {
      reads++; controller.enqueue(new Uint8Array(128*1024).fill(32))
    }, cancel() { cancelled=true } })
    const req=new Request('https://coordinator/candidate/orders/complete', {
      method:'POST',headers:{ 'X-Candidate-Accounting-Token':TOKEN },body:stream,duplex:'half',
    } as RequestInit)
    assert.equal((await coordinator.fetch(req)).status,400)
    assert.equal(cancelled,true)
    assert.ok(reads <= 6)
    assert.equal(db.count('ledger_journals'),1)
  } finally { db.sql.close() }
})

test('a ledger frozen after preflight aborts release atomically', async () => {
  const { db, coordinator } = await prepared()
  try {
    const original=db.batch.bind(db)
    db.batch=async (statements) => {
      db.sql.exec(`UPDATE ledger_accounts SET status='FROZEN' WHERE ledger_account_id='quote-available'`)
      return original(statements)
    }
    assert.equal((await coordinator.fetch(request())).status,500)
    assert.equal(db.count('ledger_journals'),1)
    assert.equal(db.count('live_zero_fill_reservation_releases'),0)
  } finally { db.sql.close() }
})

async function partialPrepared() {
  const fixture=await prepared()
  const fill=command('BUY'); fill.accounts.feeSourceAccountId='quote-reserved'
  const accounted=await persistSpotFillAccountingVerified(fixture.db.env(),fill)
  fixture.db.sql.exec(`UPDATE live_orders SET filled_base_quantity='0.01',filled_quote_value='500'
    WHERE internal_order_id='buy-order'`)
  await persistReservationSettlement(fixture.db.env(), { reservationId:'reservation-buy',fillId:fill.fill.fillId,
    accountingHash:accounted.accountingHash,terminalFill:false,availableAccountId:'quote-available',
    reservedAccountId:'quote-reserved',releaseJournalId:'unused-fill-release',correlationId:'fill-settle',
    idempotencyKey:'fill-settle',settledAt:'2026-10-04T01:02:00.000Z' })
  return fixture
}

test('partial-fill cancellation releases only the exact remaining reserve without rewriting the prior settlement', async () => {
  const { db, coordinator }=await partialPrepared()
  try {
    const original=db.sql.prepare(`SELECT settlement_hash,request_hash,next_status FROM live_reservation_settlement_receipts`).get()!
    assert.equal(original.next_status,'PARTIALLY_CONSUMED')
    const first=await coordinator.fetch(request())
    assert.equal(first.status,201,JSON.stringify(await first.json()))
    assert.equal((await coordinator.fetch(request())).status,200)
    const r=db.sql.prepare(`SELECT status,consumed_amount,version FROM reservations`).get()!
    assert.equal(r.status,'RELEASED'); assert.equal(r.consumed_amount,'501'); assert.equal(r.version,2)
    const release=db.sql.prepare(`SELECT released_amount,consumed_amount,fill_count FROM live_partial_fill_reservation_releases`).get()!
    assert.equal(release.released_amount,'49'); assert.equal(release.consumed_amount,'501'); assert.equal(release.fill_count,1)
    assert.deepEqual(db.sql.prepare(`SELECT settlement_hash,request_hash,next_status FROM live_reservation_settlement_receipts`).get(),original)
    assert.equal(db.count('ledger_journals'),3)
    assert.equal(db.count('live_fills'),1)
    assert.equal(db.count('live_order_events'),2)
    assert.throws(()=>db.sql.exec('DELETE FROM live_partial_fill_reservation_releases'))
    db.sql.exec(fs.readFileSync(new URL('../migrations/034_live_partial_fill_reservation_release.sql',import.meta.url),'utf8'))
  } finally { db.sql.close() }
})

test('partial-fill release validates actual settlement consumption, provider totals and posted journal evidence', async () => {
  for (const change of [
    `UPDATE reservations SET consumed_amount='500'`,
    `UPDATE reservations SET status='RELEASED',version=version+1`,
    `UPDATE live_orders SET filled_base_quantity='0.02' WHERE internal_order_id='buy-order'`,
    `UPDATE live_orders SET filled_quote_value='501' WHERE internal_order_id='buy-order'`,
    `UPDATE ledger_journals SET status='REVERSED' WHERE event_type='SPOT_FILL_POSTED'`,
    `UPDATE ledger_journals SET status='REVERSED' WHERE event_type='FUNDS_RESERVED'`,
    `UPDATE ledger_accounts SET status='FROZEN' WHERE ledger_account_id='quote-available'`,
  ]) {
    const { db, coordinator }=await partialPrepared()
    try {
      db.sql.exec(change)
      assert.equal((await coordinator.fetch(request())).status,409)
      assert.equal(db.count('ledger_journals'),2)
      assert.equal(db.count('live_partial_fill_reservation_releases'),0)
    } finally { db.sql.close() }
  }
})

test('partial-fill release failure rolls back its journal and version while preserving prior accounting', async () => {
  const { db, coordinator }=await partialPrepared()
  try {
    db.sql.exec(`CREATE TRIGGER fail_partial BEFORE INSERT ON live_partial_fill_reservation_releases
      BEGIN SELECT RAISE(ABORT,'injected outage'); END`)
    assert.equal((await coordinator.fetch(request())).status,500)
    assert.equal(db.count('ledger_journals'),2)
    assert.equal(db.sql.prepare('SELECT version FROM reservations').get()!.version,1)
    db.sql.exec('DROP TRIGGER fail_partial')
    assert.equal((await coordinator.fetch(request())).status,201)
    assert.equal(db.count('ledger_journals'),3)
  } finally { db.sql.close() }
})

test('late quantity or reservation version drift aborts a partial release transaction', async () => {
  for (const change of [
    `UPDATE live_orders SET filled_quote_value='501' WHERE internal_order_id='buy-order'`,
    `UPDATE reservations SET version=version+1`,
  ]) {
    const { db, coordinator }=await partialPrepared()
    try {
      const original=db.batch.bind(db)
      db.batch=async (statements) => { db.sql.exec(change); return original(statements) }
      assert.equal((await coordinator.fetch(request())).status,500)
      assert.equal(db.count('ledger_journals'),2)
      assert.equal(db.count('live_partial_fill_reservation_releases'),0)
    } finally { db.sql.close() }
  }
})

test('interrupted partial-fill completion resumes without a second release or changed settlement', async () => {
  const { db, coordinator }=await partialPrepared()
  try {
    db.sql.exec(`CREATE TRIGGER fail_partial_completion BEFORE INSERT ON live_order_events
      WHEN NEW.next_state='SETTLED' BEGIN SELECT RAISE(ABORT,'injected completion outage'); END`)
    assert.equal((await coordinator.fetch(request())).status,500)
    assert.equal(db.count('ledger_journals'),3)
    db.sql.exec('DROP TRIGGER fail_partial_completion')
    assert.equal((await coordinator.fetch(request())).status,201)
    assert.equal(db.count('ledger_journals'),3)
    db.sql.exec(`UPDATE ledger_journals SET status='REVERSED' WHERE event_type='FUNDS_RESERVATION_RELEASED'`)
    assert.equal((await coordinator.fetch(request())).status,409)
  } finally { db.sql.close() }
})


test('private reviewed ingress routes the persisted account to the existing real coordinator', async () => {
  const { db, coordinator } = await partialPrepared()
  let routed = 0
  try {
    const namespace = {
      idFromName(name: string) { assert.equal(name, ACCOUNT); return { name } },
      get() { return { async fetch(request: Request) {
        routed++
        assert.equal(request.headers.get('X-Operator-Id'), null)
        assert.equal(request.headers.get('X-API-Key'), null)
        assert.equal(request.headers.get('X-Candidate-Accounting-Token'), TOKEN)
        assert.equal(new URL(request.url).pathname, '/candidate/orders/complete')
        return coordinator.fetch(request)
      } } },
    } as unknown as DurableObjectNamespace
    const env = { ...db.env(), EXCHANGE_ACCOUNT_COORDINATOR: namespace,
      OPERATOR_API_KEY_HASHES: JSON.stringify({ reviewer: await sha256Hex('operator-secret') }) }
    const call = () => new Request('https://private/reviewed/orders/complete', { method:'POST',
      headers: { 'X-Operator-Id':'reviewer', 'X-API-Key':'operator-secret',
        'X-Candidate-Accounting-Token':'caller-cannot-choose-this' },
      body:JSON.stringify({ orderId:'buy-order',authorizationEventId:'completion-auth' }) })
    assert.equal((await routeReviewedOperation(call(),env)).status,201)
    assert.equal((await routeReviewedOperation(call(),env)).status,200)
    assert.equal(routed,2)
    assert.equal(db.sql.prepare("SELECT state FROM live_orders WHERE internal_order_id='buy-order'").get()!.state,'SETTLED')
    db.sql.exec("UPDATE live_step_up_sessions SET revoked_at='2026-10-04T00:00:00.000Z'")
    assert.equal((await routeReviewedOperation(call(),env)).status,403)
    assert.equal(routed,3) // Revocation is checked again inside the authoritative queue.
  } finally { db.sql.close() }
})

test('private ingress blocks other actors, stale roles, client overrides and unauthenticated D1 access', async () => {
  for (const variant of ['wrong-key','other-actor','viewer','revoked','wrong-scope','override','missing-evidence','outage']) {
    const { db, coordinator } = await prepared()
    let routed=0
    try {
      const namespace = { idFromName() { routed++; return {} }, get() { return { fetch: (r:Request)=>coordinator.fetch(r) } } } as unknown as DurableObjectNamespace
      const env = { ...db.env(), EXCHANGE_ACCOUNT_COORDINATOR: namespace,
        OPERATOR_API_KEY_HASHES:JSON.stringify({ reviewer:await sha256Hex('operator-secret'), other:await sha256Hex('operator-secret') }) }
      if(variant==='viewer') db.sql.exec("UPDATE live_actor_roles SET role='VIEWER'")
      if(variant==='revoked') db.sql.exec("UPDATE live_actor_roles SET revoked_at='2026-10-04T00:00:00.000Z'")
      if(variant==='wrong-scope') db.sql.exec("UPDATE live_actor_roles SET scope_key='other-account'")
      if(variant==='wrong-key') env.DB={ prepare(){ throw new Error('unauthenticated D1 access') } } as unknown as D1Database
      if(variant==='outage') env.DB={ prepare(){ throw new Error('private database failure') } } as unknown as D1Database
      const body={ orderId:'buy-order', authorizationEventId:variant==='missing-evidence'?'unknown':'completion-auth',
        ...(variant==='override'?{ accountId:'other-account' }:{}) }
      const result=await routeReviewedOperation(new Request('https://private/reviewed/orders/complete',{ method:'POST',
        headers:{'X-Operator-Id':variant==='other-actor'?'other':'reviewer','X-API-Key':variant==='wrong-key'?'bad':'operator-secret'},
        body:JSON.stringify(body) }),env)
      assert.equal(result.status, variant==='wrong-key'?401:variant==='override'?400:variant==='outage'?503:403,variant)
      assert.equal(routed,0,variant)
      assert.equal(db.count('ledger_journals'),1)
      assert.equal(db.count('live_zero_fill_reservation_releases'),0)
    } finally { db.sql.close() }
  }
})


function settlementRequest(overrides:object={}) {
  return new Request('https://coordinator/candidate/reservations/settle',{method:'POST',
    headers:{'X-Candidate-Accounting-Token':TOKEN},
    body:JSON.stringify({fillId:'fill-buy-order',authorizationEventId:'completion-auth',...overrides})})
}
async function unsettledPrepared() {
  const fixture=await prepared({type:'ORDER_RESERVATION_SETTLEMENT'})
  const fill=command('BUY'); fill.accounts.feeSourceAccountId='quote-reserved'
  await persistSpotFillAccountingVerified(fixture.db.env(),fill)
  fixture.db.sql.exec("UPDATE live_orders SET filled_base_quantity='0.01',filled_quote_value='500' WHERE internal_order_id='buy-order'")
  return fixture
}

test('reviewed fill settlement uses actual accounting and reserve then separate completion releases the remainder',async()=>{
  const {db,coordinator}=await unsettledPrepared()
  try {
    assert.equal((await coordinator.fetch(settlementRequest())).status,201)
    assert.equal((await coordinator.fetch(settlementRequest())).status,200)
    const r=db.sql.prepare('SELECT status,consumed_amount,version FROM reservations').get()!
    assert.equal(r.status,'PARTIALLY_CONSUMED');assert.equal(r.consumed_amount,'501');assert.equal(r.version,1)
    assert.equal(db.count('ledger_journals'),2)
    // Settlement review cannot authorize completion.
    assert.equal((await coordinator.fetch(request())).status,403)
    const evaluatedAt=new Date().toISOString()
    const auth={actorId:'reviewer',action:'RUN_RECONCILIATION' as const,resourceType:'ORDER_COMPLETION',resourceId:'buy-order',
      exchangeName:'BITGET',exchangeAccountId:ACCOUNT,resourceOwnerActorId:null,evaluatedAt,
      roles:[{role:'RISK_OPERATOR' as const,scopeType:'ACCOUNT' as const,scopeKey:ACCOUNT,expiresAt:null,revokedAt:null}],
      stepUpSession:{stepUpSessionId:'completion-session',actorId:'reviewer',assuranceLevel:'AAL2' as const,audience:'operations',
        issuedAt:new Date(Date.now()-600000).toISOString(),expiresAt:new Date(Date.now()+300000).toISOString(),revokedAt:null}}
    await recordAuthorizationDecision(db.env(),{authorizationEventId:'after-settlement-review',request:auth,
      decision:evaluateAuthorization(auth),correlationId:'review',auditEventHash:'c'.repeat(64)})
    assert.equal((await coordinator.fetch(request({authorizationEventId:'after-settlement-review'}))).status,201)
    assert.equal(db.sql.prepare('SELECT released_amount FROM live_partial_fill_reservation_releases').get()!.released_amount,'49')
  } finally {db.sql.close()}
})

test('reviewed settlement rejects unbacked, reversed, scoped and input-override evidence before changing reserve',async()=>{
  for(const change of [
    "UPDATE ledger_journals SET status='REVERSED' WHERE event_type='FUNDS_RESERVED'",
    "UPDATE ledger_journals SET status='REVERSED' WHERE event_type='SPOT_FILL_POSTED'",
    "UPDATE live_orders SET product_id='ETH-USDT' WHERE internal_order_id='buy-order'",
    "UPDATE ledger_accounts SET status='FROZEN' WHERE ledger_account_id='quote-reserved'",
    "UPDATE live_step_up_sessions SET revoked_at='2026-10-04T00:00:00.000Z'",
  ]){
    const {db,coordinator}=await unsettledPrepared()
    try{db.sql.exec(change);const result=await coordinator.fetch(settlementRequest());assert.ok([403,409].includes(result.status),change)
      assert.equal(db.count('live_reservation_settlement_receipts'),0);assert.equal(db.sql.prepare('SELECT version FROM reservations').get()!.version,0)
    }finally{db.sql.close()}
  }
  const {db,coordinator}=await unsettledPrepared()
  try{
    assert.equal((await coordinator.fetch(settlementRequest({terminalFill:true}))).status,400)
    db.sql.exec("CREATE TRIGGER fail_reviewed_settlement BEFORE INSERT ON live_reservation_settlement_receipts BEGIN SELECT RAISE(ABORT,'injected'); END")
    assert.equal((await coordinator.fetch(settlementRequest())).status,503)
    assert.equal(db.sql.prepare('SELECT consumed_amount FROM reservations').get()!.consumed_amount,'0')
    db.sql.exec('DROP TRIGGER fail_reviewed_settlement')
    assert.equal((await coordinator.fetch(settlementRequest())).status,201)
  }finally{db.sql.close()}
})

test('private ingress bounds streams and the deployment imports one existing coordinator without public exposure',async()=>{
  const {db}=await prepared();let cancelled=false;let routed=0
  try{
    const env={...db.env(),OPERATOR_API_KEY_HASHES:JSON.stringify({reviewer:await sha256Hex('fixture-key')}),
      EXCHANGE_ACCOUNT_COORDINATOR:{idFromName(){routed++;return{}},get(){throw new Error('must not route')}} as unknown as DurableObjectNamespace}
    const request=new Request('https://private/reviewed/orders/complete',{method:'POST',
      headers:{'X-Operator-Id':'reviewer','X-API-Key':'fixture-key'},
      body:new ReadableStream({start(c){c.enqueue(new Uint8Array(8193))},cancel(){cancelled=true}}),duplex:'half'} as RequestInit)
    assert.equal((await routeReviewedOperation(request,env)).status,400)
    assert.equal(cancelled,true);assert.equal(routed,0)
    assert.equal((await routeReviewedOperation(new Request('https://private/reviewed/orders/complete'),env)).status,405)
    assert.equal((await routeReviewedOperation(new Request('https://private/submit',{method:'POST'}),env)).status,404)
    assert.equal((await routeReviewedOperation(new Request('https://private/reviewed/orders/complete',{method:'POST'}),
      {...env,CANDIDATE_ACCOUNTING_TOKEN:''})).status,503)
    const config=fs.readFileSync(new URL('../../wrangler.reviewed-operations.toml',import.meta.url),'utf8')
    assert.match(config,/workers_dev\s*=\s*false/);assert.match(config,/preview_urls\s*=\s*false/)
    assert.match(config,/script_name\s*=\s*"crypto-signal-bot-live-candidate"/)
    assert.doesNotMatch(config,/new_sqlite_classes|\[\[migrations\]\]|^routes\s*=|^crons\s*=/m)
  }finally{db.sql.close()}
})

test('interrupted zero and partial releases reject reversal of the original reserve on retry', async () => {
  for (const fixture of [prepared, partialPrepared]) {
    const { db, coordinator } = await fixture()
    try {
      db.sql.exec(`CREATE TRIGGER fail_completion BEFORE INSERT ON live_order_events WHEN NEW.next_state='SETTLED'
        BEGIN SELECT RAISE(ABORT,'injected event outage'); END`)
      assert.equal((await coordinator.fetch(request())).status, 500)
      const journals = db.count('ledger_journals')
      db.sql.exec("DROP TRIGGER fail_completion; UPDATE ledger_journals SET status='REVERSED' WHERE event_type='FUNDS_RESERVED'")
      assert.equal((await coordinator.fetch(request())).status, 409)
      assert.equal(db.count('ledger_journals'), journals)
      assert.equal(db.sql.prepare("SELECT settled FROM live_orders WHERE internal_order_id='buy-order'").get()!.settled, 0)
    } finally { db.sql.close() }
  }
})

test('an approved review cannot release after the current session audience changes', async () => {
  const { db, coordinator } = await prepared()
  try {
    assert.equal(db.sql.prepare(`SELECT decision FROM live_authorization_events WHERE authorization_event_id='completion-auth'`).get()!.decision, 'ALLOW')
    db.sql.exec(`UPDATE live_step_up_sessions SET audience='trading' WHERE step_up_session_id='completion-session'`)
    assert.equal((await coordinator.fetch(request())).status, 403)
    assert.equal(db.count('ledger_journals'), 1)
    assert.equal(db.count('live_zero_fill_reservation_releases'), 0)
  } finally { db.sql.close() }
})
