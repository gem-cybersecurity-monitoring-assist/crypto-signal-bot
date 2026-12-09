import { describe, expect, it } from 'vitest'
import candidate from '../../src/index_live_candidate'

type Env = Parameters<typeof candidate.fetch>[1]
type Context = Parameters<typeof candidate.fetch>[2]

function environment(exchangeName: string): Env {
  const gitSha = 'a'.repeat(40)
  const row = {
    release_id: 'release-test', git_sha: gitSha, worker_deployment_id: 'worker-test',
    frontend_deployment_id: 'frontend-test', schema_version: '1', exchange_name: exchangeName,
    account_ref_hash: 'b'.repeat(64), allowed_products_json: '["BTC-USDT"]',
    max_order_notional: '20', max_daily_notional: '40',
    starts_at: '2020-01-01T00:00:00.000Z', expires_at: '2099-01-01T00:00:00.000Z',
    status: 'ACTIVE', security_review_ref: 'test-security', compliance_review_ref: 'test-compliance',
  }
  return {
    TRADING_MODE: 'live-candidate', EXCHANGE_MODE: 'live-candidate', NETWORK: 'mainnet',
    ALLOW_MAINNET: 'true', LIVE_EXECUTION_ENABLED: 'true', WITHDRAWALS_ENABLED: 'false',
    CANDIDATE_RESOURCES_CONFIGURED: 'true', BUILD_GIT_SHA: gitSha, LIVE_RELEASE_ID: 'release-test',
    DB: { prepare: () => ({ bind: () => ({ first: async () => row }) }) },
  } as unknown as Env
}

const context = {} as Context
const read = (path: string, exchange: string) =>
  candidate.fetch(new Request('https://candidate.example.test' + path), environment(exchange), context)

describe('first mainnet pilot exchange scope', () => {
  it('retains the candidate lock even with Bitget release evidence', async () => {
    const response = await read('/v1/live/readiness', 'BITGET')
    const report = await response.json() as {
      liveReady: boolean; withdrawalsReady: boolean; authorizationEvidenceSatisfied: boolean;
      checks: Record<string, boolean>;
    }

    expect(response.status).toBe(503)
    expect(report.checks.pilot_exchange_allowed).toBe(true)
    expect(report.authorizationEvidenceSatisfied).toBe(true)
    expect(report.liveReady).toBe(false)
    expect(report.withdrawalsReady).toBe(false)
  })

  it('rejects BTCC release evidence and advertises Bitget as the sole pilot exchange', async () => {
    const readiness = await read('/v1/live/readiness', 'BTCC')
    const report = await readiness.json() as {
      authorizationEvidenceSatisfied: boolean; reasons: string[];
    }
    expect(readiness.status).toBe(503)
    expect(report.authorizationEvidenceSatisfied).toBe(false)
    expect(report.reasons).toContain('pilot_exchange_allowed')

    const capabilities = await read('/v1/live/capabilities', 'BTCC')
    expect(await capabilities.json()).toMatchObject({
      first_mainnet_pilot_exchange: 'BITGET',
      order_submission: false,
      order_cancellation: false,
      withdrawals: false,
      deposits: false,
    })
  })
})
