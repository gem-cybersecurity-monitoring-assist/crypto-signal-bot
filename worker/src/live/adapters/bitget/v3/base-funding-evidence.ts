import { ExchangeContractError } from '../../../exchange-contracts.ts'
import {
  freshSuccessfulResponse,
  requireRecord,
  validateBitgetBaseFundingNetwork,
  type BitgetBaseFundingNetwork,
} from '../../../../public-bitget-base-funding.ts'

const EVM_ADDRESS = /^0x[0-9a-f]{40}$/i
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000'

export interface BitgetBaseFundingEvidence extends BitgetBaseFundingNetwork {
  readonly depositAddress: string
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
    typeof destination.coin !== 'string' || destination.coin.toUpperCase() !== network.asset ||
    typeof destination.chain !== 'string' || destination.chain.toUpperCase() !== network.chain ||
    (destination.tag !== null && destination.tag !== undefined && destination.tag !== '') ||
    typeof address !== 'string' || !EVM_ADDRESS.test(address) ||
    [ZERO_ADDRESS, network.tokenContract].includes(address.toLowerCase())
  ) {
    throw new ExchangeContractError('depositAddress', 'invalid Base USDC destination')
  }

  return Object.freeze({
    ...network,
    depositAddress: address,
    observedAtMs: Math.min(network.observedAtMs, addressResult.observedAtMs),
  })
}
