import { expect, it, vi } from 'vitest'
import worker, { type Env } from '../../src/index'

const baseUrl = 'https://worker.example/system/config'
const operatorHeaders = { 'X-API-Key': 'fixture-config-operator' }

function environment({ key = operatorHeaders['X-API-Key'], unavailable = false } = {}) {
  const all = vi.fn(async () => {
    if (unavailable) throw new Error('private D1 diagnostic')
    return { results: [{ key: 'setting', value: 'fixture value' }] }
  })
  const bind = (sql: string) => (...args: unknown[]) => ({ sql, args, first: async () => ({ count: 1 }) })
  const prepare = vi.fn((sql: string) => ({ bind: bind(sql), all }))
  const batch = vi.fn(async () => {
    if (unavailable) throw new Error('private D1 diagnostic')
    return []
  })
  return { prepare, batch, env: { DB: { prepare, batch }, BACKEND_API_KEY: key } as unknown as Env }
}

it.each([
  [undefined, undefined],
  [undefined, 'wrong-key'],
  ['', operatorHeaders['X-API-Key']],
])('restricts config reads and writes before touching the config table', async (key, candidateKey) => {
  const { env, prepare, batch } = environment({ key })
  for (const method of ['GET', 'POST']) {
    const response = await worker.fetch(new Request(baseUrl, {
      method,
      headers: candidateKey ? { 'X-API-Key': candidateKey } : {},
    }), env)
    expect(response.status).toBe(401)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  }
  expect(prepare.mock.calls.flat().join(' ')).not.toContain('system_config')
  expect(batch).not.toHaveBeenCalled()
})

it('preserves authenticated configuration reads without permitting caches', async () => {
  const { env } = environment()
  const response = await worker.fetch(new Request(baseUrl, { headers: operatorHeaders }), env)
  expect(response.status).toBe(200)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(await response.json()).toMatchObject({ config: { setting: 'fixture value' }, allow_mainnet: false })
})

it('commits configuration and a value-free audit record using one D1 batch', async () => {
  const { env, batch } = environment()
  const response = await worker.fetch(new Request(baseUrl, {
    method: 'POST', headers: operatorHeaders, body: JSON.stringify({ setting: 'private fixture value', flag: true }),
  }), env)
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ updated: 2 })
  expect(batch).toHaveBeenCalledExactlyOnceWith([
    { sql: expect.stringContaining('INSERT INTO system_config'), args: ['setting', 'private fixture value', 'private fixture value'], first: expect.any(Function) },
    { sql: expect.stringContaining('INSERT INTO system_config'), args: ['flag', 'true', 'true'], first: expect.any(Function) },
    { sql: expect.stringContaining('INSERT INTO audit_trail'), args: ['system_config_update', '{"updated":2}'], first: expect.any(Function) },
  ])
})

it('rejects malformed payloads without a partial write', async () => {
  const { env, batch } = environment()
  const response = await worker.fetch(new Request(baseUrl, {
    method: 'POST', headers: operatorHeaders, body: JSON.stringify({ valid: 'example', invalid: {} }),
  }), env)
  expect(response.status).toBe(400)
  expect(batch).not.toHaveBeenCalled()
})

it('reports D1 failures without claiming success or returning private diagnostics', async () => {
  const { env } = environment({ unavailable: true })
  for (const method of ['GET', 'POST']) {
    const response = await worker.fetch(new Request(baseUrl, {
      method,
      headers: operatorHeaders,
      body: method === 'POST' ? JSON.stringify({ setting: 'updated' }) : undefined,
    }), env)
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: 'System configuration is unavailable.',
      code: 'SYSTEM_CONFIG_UNAVAILABLE',
    })
  }
})
