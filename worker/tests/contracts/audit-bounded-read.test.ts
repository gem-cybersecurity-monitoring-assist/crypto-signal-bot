import { expect, it, vi } from 'vitest'
import worker, { type Env } from '../../src/index'

function environment(unavailable = false) {
  const statements: string[] = []
  const bind = vi.fn(() => ({
    async all() {
      if (unavailable) throw new Error('private D1 failure')
      return { results: [{ id: 1, event: 'paper_order', timestamp: '2026-11-30 22:00:00' }] }
    },
  }))
  const DB = {
    prepare(sql: string) {
      statements.push(sql)
      return sql.includes('FROM audit_trail')
        ? { bind }
        : { bind: () => ({ first: async () => ({ count: 1 }) }) }
    },
  }
  return { bind, statements, env: { DB, BACKEND_API_KEY: 'fixture-operator-key' } as unknown as Env }
}

it.each([['-1', 100], ['2.5', 100], ['NaN', 100], ['2000', 500], ['20', 20]])(
  'uses a bounded D1 limit for %s', async (input, expected) => {
    const { bind, env } = environment()
    const result = await worker.fetch(new Request(`https://worker.example/audit?limit=${input}`), env)
    expect(result.status).toBe(200)
    expect(bind).toHaveBeenCalledExactlyOnceWith(expected)
    expect(await result.json()).toMatchObject({ count: 1, audit: [{ event: 'paper_order' }] })
  },
)

it('reports unavailable storage rather than an empty audit history', async () => {
  const { env } = environment(true)
  const result = await worker.fetch(new Request('https://worker.example/audit'), env)
  expect(result.status).toBe(503)
  expect(await result.json()).toEqual({
    error: 'Audit history is unavailable.',
    code: 'AUDIT_STORAGE_UNAVAILABLE',
  })
})

it('selects audit details only with the configured operator key', async () => {
  const { env, statements } = environment()
  await worker.fetch(new Request('https://worker.example/audit'), env)
  await worker.fetch(new Request('https://worker.example/audit', {
    headers: { 'X-API-Key': 'fixture-operator-key' },
  }), env)
  expect(statements.filter((sql) => sql.includes('FROM audit_trail'))).toEqual([
    'SELECT id, event, timestamp FROM audit_trail ORDER BY timestamp DESC LIMIT ?',
    'SELECT id, event, timestamp, detail FROM audit_trail ORDER BY timestamp DESC LIMIT ?',
  ])
})
