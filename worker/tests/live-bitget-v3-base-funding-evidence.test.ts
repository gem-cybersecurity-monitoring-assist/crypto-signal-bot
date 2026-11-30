import assert from 'node:assert/strict'
import test from 'node:test'
import worker, { type Env } from '../src/index.ts'
import { readBitgetBaseFundingNetwork } from '../src/public-bitget-base-funding.ts'
import { validateBitgetBaseFundingEvidence } from '../src/live/adapters/bitget/v3/base-funding-evidence.ts'

const NOW = 1796060000000
const CONTRACT = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const ADDRESS = '0x1234567890abcdef1234567890abcdef12345678'
const CHAIN = {
  chain: 'BASE', rechargeable: 'true', needTag: 'false',
  contractAddress: CONTRACT, minDepositAmount: '0.01000000', depositConfirm: '10',
}

function coins(chain = CHAIN) {
  return { code: '00000', requestTime: NOW - 1000, data: [{ coin: 'USDC', chains: [chain] }] }
}

function address(data: Record<string, unknown> = {}) {
  return {
    code: '00000', requestTime: NOW,
    data: { coin: 'USDC', chain: 'base', address: ADDRESS, tag: null, ...data },
  }
}

test('checks both responses for native Base USDC and preserves the provider minimum', () => {
  assert.deepEqual(validateBitgetBaseFundingEvidence(coins(), address(), NOW), {
    asset: 'USDC', chain: 'BASE', chainId: 8453, tokenContract: CONTRACT.toLowerCase(),
    depositAddress: ADDRESS, minimumDeposit: '0.01', requiredConfirmations: 10,
    observedAtMs: NOW - 1000,
  })
})

test('rejects an alternate chain, asset, token contract, and disabled or duplicate chain', () => {
  for (const changed of [
    coins({ ...CHAIN, chain: 'ETH' }),
    coins({ ...CHAIN, rechargeable: 'false' }),
    coins({ ...CHAIN, needTag: 'true' }),
    coins({ ...CHAIN, contractAddress: ADDRESS }),
    { ...coins(), data: [{ coin: 'USDC', chains: [CHAIN, CHAIN] }] },
    { ...coins(), data: [{ coin: 'USDT', chains: [CHAIN] }] },
  ]) {
    assert.throws(() => validateBitgetBaseFundingEvidence(changed, address(), NOW))
  }
})

test('rejects provider responses with malformed monetary or confirmation evidence', () => {
  for (const chain of [
    { ...CHAIN, minDepositAmount: '1e-8' },
    { ...CHAIN, minDepositAmount: '0.0000001' },
    { ...CHAIN, depositConfirm: '-1' },
  ]) {
    assert.throws(() => validateBitgetBaseFundingEvidence(coins(chain), address(), NOW))
  }
})

test('rejects expired, future, or unsuccessful provider responses', () => {
  assert.throws(() => validateBitgetBaseFundingEvidence({ ...coins(), requestTime: NOW - 60_001 }, address(), NOW))
  assert.throws(() => validateBitgetBaseFundingEvidence(coins(), { ...address(), requestTime: NOW + 5001 }, NOW))
  assert.throws(() => validateBitgetBaseFundingEvidence(coins(), { ...address(), code: '40001' }, NOW))
})

test('rejects a different destination chain or asset, tags, and unsafe address values', () => {
  for (const changed of [
    { coin: 'USDT' }, { chain: 'ETH' }, { tag: '42' }, { address: CONTRACT },
    { address: '0x0000000000000000000000000000000000000000' }, { address: 'abc' },
  ]) {
    assert.throws(() => validateBitgetBaseFundingEvidence(coins(), address(changed), NOW))
  }
})

test('fetches only public USDC metadata and never follows redirects or sends credentials', async () => {
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(String(input), 'https://api.bitget.com/api/v3/market/coins?coin=USDC')
    assert.equal(init?.method, 'GET')
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.headers, undefined)
    return Response.json({ ...coins(), requestTime: Date.now() })
  }

  const network = await readBitgetBaseFundingNetwork(fetcher)
  assert.equal(network.chainId, 8453)
  assert.equal('depositAddress' in network, false)
  await assert.rejects(() => readBitgetBaseFundingNetwork(async () => new Response(null, { status: 503 })))
})

test('the Worker route reports network metadata and keeps account and provider errors private', async (t) => {
  const env = {
    CORS_ALLOWED_ORIGINS: 'https://preview.example.test',
    RATE_LIMIT_RPM: '120',
    DB: { prepare: () => ({ bind: () => ({ first: async () => ({ count: 1 }) }) }) },
  } as unknown as Env
  const request = () => new Request('https://worker.example.test/exchange/bitget/base-funding-network')
  const provider = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ ...coins(), requestTime: Date.now() }))

  const response = await worker.fetch(request(), env)
  assert.equal(response.status, 200)
  const network = await response.json() as Record<string, unknown>
  assert.equal(network.accountAddressVerified, false)
  assert.equal(network.provider, 'BITGET')
  assert.equal(network.depositAddress, undefined)
  assert.equal(provider.mock.callCount(), 1)

  provider.mock.mockImplementation(async () => { throw new Error('private upstream diagnostic') })
  const unavailable = await worker.fetch(request(), env)
  assert.equal(unavailable.status, 502)
  assert.deepEqual(await unavailable.json(), { error: 'Bitget Base USDC network information is unavailable.' })
})
