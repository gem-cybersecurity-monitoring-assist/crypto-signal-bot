import { expect, it, vi } from 'vitest'
import worker, { type Env } from '../../src/index'

function environment() {
  const read = vi.fn(async () => ({ results: [] }))
  const historyBind = vi.fn(() => ({ all: read }))
  const DB = {
    prepare(sql: string) {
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
