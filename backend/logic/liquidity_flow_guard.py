"""Liquidity Flow Guard — Python port of the GEM Crypto Desk guard.

Identical thresholds to
``~/workspace/copy-trade-manager/liquidity-flow-guard/liquidity-flow-guard.mjs``
(``scoreLiquidityFlow``). Combines forced-flow strategies: liquidation
clusters, open-interest change, funding crowding, stablecoin + ETF real-cash
flow. Unknown/insufficient input = ``watch``, never guess.

Paper/testnet only. This module only scores; it never places orders.
"""

from typing import Any, Dict, Optional


def _num(value: Any) -> Optional[float]:
    # bool is a subclass of int; exclude it, mirroring JS typeof checks.
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    return None


def score_liquidity_flow(flow: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Score liquidity flow. Accepts camelCase (JS) or snake_case keys.

    Returns {"verdict": "trade"|"watch"|"no-trade", "score": int|None,
    "reasons": [str]}.
    """
    flow = flow or {}

    def get(camel: str, snake: str) -> Optional[float]:
        return _num(flow.get(camel, flow.get(snake)))

    price_change = get("priceChangePct", "price_change_pct")
    oi_change = get("openInterestChangePct", "open_interest_change_pct")
    funding = get("fundingRate8hPct", "funding_rate_8h_pct")
    liq_long = get("liquidationLongUsd", "liquidation_long_usd")
    liq_short = get("liquidationShortUsd", "liquidation_short_usd")
    stablecoin_change = get("stablecoinSupplyChangePct", "stablecoin_supply_change_pct")
    etf_flow = get("etfFlowUsd", "etf_flow_usd")

    reasons = []
    score = 50  # neutral; >=65 favourable, <=35 hostile
    known = sum(v is not None for v in (price_change, oi_change, funding))
    if known < 2:
        return {
            "verdict": "watch",
            "score": None,
            "reasons": ["insufficient data: unknown layer = watch, never guess"],
        }

    # Forced flow direction: side liquidated more is forced to trade opposite
    if liq_long is not None and liq_short is not None:
        total = liq_long + liq_short
        if total > 0:
            short_share = liq_short / total
            if short_share > 0.65:
                score += 10
                reasons.append(
                    "shorts being liquidated: forced buying supports upside; "
                    "do not predict Down into it"
                )
            elif short_share < 0.35:
                score -= 10
                reasons.append(
                    "longs being liquidated: forced selling; "
                    "do not predict Up into it"
                )
            else:
                reasons.append("liquidations balanced")

    # Open interest vs price: crowded vs covering
    if price_change is not None and oi_change is not None:
        if price_change > 0 and oi_change > 3:
            score -= 8
            reasons.append("price up + OI surging: crowded longs, reversal risk")
        elif price_change > 0 and oi_change < 0:
            score += 4
            reasons.append(
                "price up + OI falling: short covering, move may fade — smaller size"
            )
        elif price_change < 0 and oi_change > 3:
            score -= 8
            reasons.append(
                "price down + OI surging: crowded shorts building, "
                "squeeze or cascade risk"
            )
        elif price_change < 0 and oi_change < -3:
            score += 6
            reasons.append(
                "price down + OI flushing: forced sellers spent, safer entry zone"
            )

    # Funding crowding
    if funding is not None:
        if funding > 0.05:
            score -= 10
            reasons.append("funding hot positive: longs overcrowded")
        elif funding < -0.05:
            score += 8
            reasons.append("funding hot negative: shorts overcrowded, squeeze fuel")
        elif 0 <= funding <= 0.01:
            score += 3
            reasons.append("funding mild: not crowded")

    # Real cash flow confirmation
    if stablecoin_change is not None:
        if stablecoin_change > 0.1:
            score += 5
            reasons.append("stablecoin supply growing: real cash entering")
        elif stablecoin_change < -0.1:
            score -= 5
            reasons.append(
                "stablecoin supply shrinking: cash leaving, "
                "bounce is forced-flow only"
            )
    if etf_flow is not None:
        if etf_flow > 100_000_000:
            score += 5
            reasons.append("ETF inflows strong: institutional buying confirms")
        elif etf_flow < -100_000_000:
            score -= 5
            reasons.append("ETF outflows strong: institutional selling")

    score = max(0, min(100, score))
    verdict = "trade" if score >= 65 else "no-trade" if score <= 35 else "watch"
    return {"verdict": verdict, "score": score, "reasons": reasons}
