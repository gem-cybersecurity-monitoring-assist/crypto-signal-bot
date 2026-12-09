import { expect, it, vi } from 'vitest'
import worker, { type Env } from '../../src/index'

function environment(failure = false, empty = false) {
  const total = empty ? { total: null, trades: 0 } : { total: -12, trades: 2 }
  const bind = vi.fn(() => ({
    first: async () => {
      if (failure) throw new Error('private database diagnostic')
      return { today_pnl: empty ? null : -4, total_pnl: total.total }
    },
  }))
  const prepare = vi.fn((sql: string) => sql.startsWith('SELECT') ? { bind } : {
    bind: () => ({ first: async () => ({ count: 1 }) }),
  })
  const batch = vi.fn(async () => {
    if (failure) throw new Error('private database diagnostic')
    return [{ results: empty ? [] : [{ date: '2026-12-01', pnl: -4 }] }, { results: [total] }]
  })
  return { prepare, bind, batch, env: { DB: { prepare, batch } } as unknown as Env }
}

it('uses one batch for daily and aggregate earnings reads', async () => {
  const { env, batch } = environment()
  const response = await worker.fetch(new Request('https://worker.example/earnings'), env)
  expect(response.status).toBe(200)
  expect(batch).toHaveBeenCalledOnce()
  expect(await response.json()).toMatchObject({
    daily: [{ date: '2026-12-01', pnl: -4 }], total_pnl: -12, total_trades: 2,
  })
})

it('distinguishes empty earnings from unverified earnings', async () => {
  const { env } = environment(false, true)
  const response = await worker.fetch(new Request('https://worker.example/earnings'), env)
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ daily: [], total_pnl: 0, total_trades: 0 })
})

it('keeps the summary payload and queries both totals together', async () => {
  const { env, bind } = environment()
  const response = await worker.fetch(new Request('https://worker.example/earnings/summary'), env)
  expect(response.status).toBe(200)
  expect(bind).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/))
  expect(await response.json()).toMatchObject({ today_pnl: -4, total_pnl: -12 })
})

it.each(['/earnings', '/earnings/summary'])('reports unavailable earnings storage at %s', async (path) => {
  const { env } = environment(true)
  const response = await worker.fetch(new Request(`https://worker.example${path}`), env)
  expect(response.status).toBe(503)
  expect(await response.json()).toEqual({
    error: 'Earnings storage is unavailable.', code: 'EARNINGS_STORAGE_UNAVAILABLE',
  })
})
