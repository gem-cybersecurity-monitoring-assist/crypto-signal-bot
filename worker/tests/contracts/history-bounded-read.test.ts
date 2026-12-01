import { expect, it, vi } from 'vitest'
import worker, { type Env } from '../../src/index'

function environment(failure?: 'prepare' | 'read') {
  const read = vi.fn(async () => {
    if (failure === 'read') throw new Error('Private database diagnostic')
    return { success: true, results: [] }
  })
  const first = vi.fn(async () => {
    if (failure === 'read') throw new Error('Private database diagnostic')
    return null
  })
  const historyBind = vi.fn(() => ({ all: read, first }))
  const DB = {
    prepare(sql: string) {
      if (sql.startsWith('SELECT') && failure === 'prepare') throw new Error('Private database diagnostic')
      return sql.startsWith('SELECT')
        ? { bind: historyBind }
        : { bind: () => ({ first: async () => ({ count: 1 }) }) }
    },
  }
  return { historyBind, env: { DB } as unknown as Env }
}

it.each([
  ['/market/snapshots', 'snapshots', 200],
  ['/signal/history', 'signals', 500],
  ['/orders', 'orders', 500],
  ['/surge/history', 'surges', 200],
])('bounds %s reads while keeping its existing payload format', async (path, field, maximum) => {
  const { env, historyBind } = environment()
  for (const [query, expected] of [
    ['', 50], ['?limit=-1', 50], ['?limit=0', 50], ['?limit=2.5', 50],
    ['?limit=99garbage', 50], ['?limit=9999999', maximum], ['?limit=17', 17],
  ]) {
    const result = await worker.fetch(new Request(`https://worker.example${path}${query}`), env)
    expect(result.status).toBe(200)
    expect(historyBind).toHaveBeenLastCalledWith(expected)
    expect(await result.json()).toMatchObject({ [field]: [], count: 0 })
  }
})

it.each(['/market/snapshots', '/signal/history'])('keeps both symbol and limit bound on %s', async (path) => {
  const { env, historyBind } = environment()
  const result = await worker.fetch(new Request(`https://worker.example${path}?symbol=ethusdt&limit=-1`), env)
  expect(result.status).toBe(200)
  expect(historyBind).toHaveBeenCalledExactlyOnceWith('ETH', 50)
})

const historyUnavailable = { error: 'History storage is unavailable.', code: 'HISTORY_STORAGE_UNAVAILABLE' }

it.each([
  '/market/snapshots', '/signal/history', '/orders', '/surge/history',
])('distinguishes unavailable storage from an empty history on %s', async (path) => {
  for (const failure of ['prepare', 'read'] as const) {
    const { env } = environment(failure)
    const response = await worker.fetch(new Request(`https://worker.example${path}`), env)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual(historyUnavailable)
  }
})

it('distinguishes a missing order from unavailable order storage', async () => {
  const url = 'https://worker.example/orders/17'
  const missing = await worker.fetch(new Request(url), environment().env)
  expect(missing.status).toBe(404)

  for (const failure of ['prepare', 'read'] as const) {
    const response = await worker.fetch(new Request(url), environment(failure).env)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual(historyUnavailable)
  }
})
