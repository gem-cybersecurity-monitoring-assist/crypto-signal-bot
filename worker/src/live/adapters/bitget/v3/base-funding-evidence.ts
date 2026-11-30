import { asDecimalString, type DecimalString } from '../../../decimal.ts'
import { ExchangeContractError } from '../../../exchange-contracts.ts'
import { BITGET_V3_API_ORIGIN } from './endpoints-v3.ts'

const COIN = 'USDC'
const CHAIN = 'BASE'
const CHAIN_ID = 8453
// Circle's native Base mainnet USDC. This is the token contract, never a destination.
const NATIVE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const MAX_AGE_MS = 60_000
const MAX_CLOCK_SKEW_MS = 5_000
const EVM_ADDRESS = /^0x[0-9a-f]{40}$/i
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

export interface BitgetBaseFundingNetwork {
  readonly asset: typeof COIN
  readonly chain: typeof CHAIN
  readonly chainId: typeof CHAIN_ID
  readonly tokenContract: string
  readonly minimumDeposit: DecimalString
  readonly requiredConfirmations: number
  readonly observedAtMs: number
}

export interface BitgetBaseFundingEvidence extends BitgetBaseFundingNetwork {
  readonly depositAddress: string
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ExchangeContractError(field, 'invalid response object')
  }
  return value as Record<string, unknown>
}

function freshSuccessfulResponse(value: unknown, nowMs: number, field: string) {
  const response = requireRecord(value, field)
  const observedAtMs = response.requestTime
  if (
    response.code !== '00000' || typeof observedAtMs !== 'number' ||
    !Number.isSafeInteger(observedAtMs) || observedAtMs <= 0 ||
    observedAtMs < nowMs - MAX_AGE_MS || observedAtMs > nowMs + MAX_CLOCK_SKEW_MS
  ) {
    throw new ExchangeContractError(field, 'successful fresh provider response required')
  }
  return { data: response.data, observedAtMs }
}

function requireUnique(
  rows: unknown,
  key: string,
  expected: string,
  field: string,
): Record<string, unknown> {
  if (!Array.isArray(rows)) throw new ExchangeContractError(field, 'expected a provider list')
  const matches = rows.map((row) => requireRecord(row, field))
    .filter((row) => typeof row[key] === 'string' && row[key].toUpperCase() === expected)
  if (matches.length !== 1) {
    throw new ExchangeContractError(field, 'exactly one matching provider entry required')
  }
  return matches[0]
}

export function validateBitgetBaseFundingNetwork(
  coinResponse: unknown,
  nowMs: number,
): BitgetBaseFundingNetwork {
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) {
    throw new ExchangeContractError('clock', 'valid time required')
  }

  const coins = freshSuccessfulResponse(coinResponse, nowMs, 'coins')
  const coin = requireUnique(coins.data, 'coin', COIN, 'coins')
  const chain = requireUnique(coin.chains, 'chain', CHAIN, 'chains')
  if (
    chain.rechargeable !== 'true' || chain.needTag !== 'false' ||
    typeof chain.contractAddress !== 'string' ||
    chain.contractAddress.toLowerCase() !== NATIVE_USDC
  ) {
    throw new ExchangeContractError('chain', 'enabled native Base USDC deposits required')
  }

  if (typeof chain.minDepositAmount !== 'string' || !/^\d{1,20}(?:\.\d{1,18})?$/.test(chain.minDepositAmount)) {
    throw new ExchangeContractError('minimumDeposit', 'invalid provider minimum')
  }
  const minimumDeposit = asDecimalString(chain.minDepositAmount, 'minimumDeposit')
  if ((minimumDeposit.split('.')[1]?.length ?? 0) > 6) {
    throw new ExchangeContractError('minimumDeposit', 'minimum exceeds USDC decimal precision')
  }

  const confirmations = chain.depositConfirm
  if (typeof confirmations !== 'string' || !/^\d{1,9}$/.test(confirmations)) {
    throw new ExchangeContractError('requiredConfirmations', 'invalid provider confirmation count')
  }

  return Object.freeze({
    asset: COIN,
    chain: CHAIN,
    chainId: CHAIN_ID,
    tokenContract: NATIVE_USDC,
    minimumDeposit,
    requiredConfirmations: Number(confirmations),
    observedAtMs: coins.observedAtMs,
  })
}

export async function readBitgetBaseFundingNetwork(
  fetcher: typeof fetch = fetch,
): Promise<BitgetBaseFundingNetwork> {
  const url = new URL('/api/v3/market/coins', BITGET_V3_API_ORIGIN)
  url.searchParams.set('coin', COIN)
  const response = await fetcher(url, {
    method: 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(4_000),
  })
  if (!response.ok) throw new ExchangeContractError('coins', 'public provider read failed')
  return validateBitgetBaseFundingNetwork(await response.json(), Date.now())
}

/**
 * Validate the two provider responses before presenting Base funding evidence.
 * The caller must obtain the address for the certified account using an explicit
 * coin=USDC and chain=BASE request. This function does not authorize that read,
 * prove account ownership, sign a transfer, or credit a balance.
 */
export function validateBitgetBaseFundingEvidence(
  coinResponse: unknown,
  addressResponse: unknown,
  nowMs: number,
): BitgetBaseFundingEvidence {
  const network = validateBitgetBaseFundingNetwork(coinResponse, nowMs)
  const addressResult = freshSuccessfulResponse(addressResponse, nowMs, 'depositAddress')
  const destination = requireRecord(addressResult.data, 'depositAddress')
  const address = destination.address
  if (
    typeof destination.coin !== 'string' || destination.coin.toUpperCase() !== COIN ||
    typeof destination.chain !== 'string' || destination.chain.toUpperCase() !== CHAIN ||
    (destination.tag !== null && destination.tag !== undefined && destination.tag !== '') ||
    typeof address !== 'string' || !EVM_ADDRESS.test(address) ||
    [ZERO_ADDRESS, NATIVE_USDC].includes(address.toLowerCase())
  ) {
    throw new ExchangeContractError('depositAddress', 'invalid Base USDC destination')
  }

  return Object.freeze({
    ...network,
    depositAddress: address,
    observedAtMs: Math.min(network.observedAtMs, addressResult.observedAtMs),
  })
}
