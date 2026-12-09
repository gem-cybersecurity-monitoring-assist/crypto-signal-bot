import { expect, it, vi } from 'vitest'
import worker from '../../src/index_rate_limited'
import type { AgentContextEnv } from '../../src/agent-context'

const managementUrl = 'https://worker.example/v1/management/me'
const frontendOrigin = 'https://frontend.example'
const ctx = {} as ExecutionContext

it('serves the configured management preflight without touching D1', async () => {
  const prepare = vi.fn(() => { throw new Error('D1 read allowance exhausted') })
  const env = { DB: { prepare }, CORS_ALLOWED_ORIGINS: frontendOrigin } as unknown as AgentContextEnv
  const response = await worker.fetch(new Request(managementUrl, {
    method: 'OPTIONS',
    headers: {
      Origin: frontendOrigin,
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'authorization,x-request-id',
    },
  }), env, ctx)

  expect(response.status).toBe(204)
  expect(response.headers.get('Access-Control-Allow-Origin')).toBe(frontendOrigin)
  expect(response.headers.get('Access-Control-Allow-Headers')?.toLowerCase()).toContain('x-request-id')
  expect(prepare).not.toHaveBeenCalled()
})

it('keeps management data and mutations behind admission when D1 is unavailable', async () => {
  const prepare = vi.fn(() => { throw new Error('private database details') })
  const env = { DB: { prepare }, CORS_ALLOWED_ORIGINS: frontendOrigin } as unknown as AgentContextEnv
  for (const method of ['GET', 'POST']) {
    const response = await worker.fetch(new Request(managementUrl, {
      method,
      headers: { Origin: frontendOrigin },
    }), env, ctx)

    expect(response.status).toBe(503)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe(frontendOrigin)
    expect(await response.text()).not.toContain('private database details')
  }
  expect(prepare).toHaveBeenCalledTimes(2)
})

it('uses the management schema after admission without initializing paper tables', async () => {
  const prepare = vi.fn((sql: string) => {
    if (sql.includes('INSERT INTO request_admission')) {
      return { bind: () => ({ first: async () => ({ count: 1 }) }) }
    }
    return { run: async () => { throw new Error('Management schema unavailable') } }
  })
  const batch = vi.fn(() => { throw new Error('Paper schema unavailable') })
  const env = { DB: { prepare, batch } } as unknown as AgentContextEnv
  const response = await worker.fetch(new Request(managementUrl), env, ctx)

  expect(response.status).toBe(503)
  expect(await response.json()).toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' })
  expect(prepare).toHaveBeenCalledTimes(2)
  expect(batch).not.toHaveBeenCalled()
})
