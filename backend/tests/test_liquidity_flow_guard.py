"""Liquidity Flow Guard port + Signal Bot market-state integration tests.

Thresholds must match liquidity-flow-guard.mjs scoreLiquidityFlow exactly.
Paper/testnet only; no live/mainnet behaviour.
"""

from backend.logic.liquidity_flow_guard import score_liquidity_flow
from backend.logic.market_state import build_market_state_result

# 31 Dec 2026 record used by the JS guard test: score 68, verdict trade.
TODAY = {
    "priceChangePct": 1.1,
    "openInterestChangePct": 0.7,
    "fundingRate8hPct": 0.0038,
    "liquidationLongUsd": 49_690_000,
    "liquidationShortUsd": 130_230_000,
    "stablecoinSupplyChangePct": -0.05,
    "etfFlowUsd": 147_800_000,
}

HOSTILE = {
    "priceChangePct": -4.0,
    "openInterestChangePct": 6.0,      # -8 crowded shorts/cascade
    "fundingRate8hPct": 0.09,          # -10 longs overcrowded
    "liquidationLongUsd": 200_000_000,  # -10 longs liquidated
    "liquidationShortUsd": 10_000_000,
    "stablecoinSupplyChangePct": -0.5,  # -5
    "etfFlowUsd": -200_000_000,         # -5  => 50-38 = 12
}


def _market(**kwargs):
    return build_market_state_result(
        symbol="BTC", price=50_447.90, change24h=6.0,
        volume24h=30_000_000_000, market_cap=1_000_000_000_000,
        **kwargs,
    )


class TestScoreLiquidityFlow:
    def test_today_record_matches_js(self):
        result = score_liquidity_flow(TODAY)
        assert result["verdict"] == "trade"
        assert result["score"] == 68

    def test_crowded_matches_js(self):
        result = score_liquidity_flow({
            "priceChangePct": 5, "openInterestChangePct": 8,
            "fundingRate8hPct": 0.09,
            "liquidationLongUsd": 10, "liquidationShortUsd": 90,
        })
        assert result["score"] == 42
        assert result["verdict"] == "watch"

    def test_hostile_is_no_trade(self):
        result = score_liquidity_flow(HOSTILE)
        assert result["score"] == 12
        assert result["verdict"] == "no-trade"

    def test_unknown_is_watch_never_guess(self):
        for flow in (None, {}, {"priceChangePct": 1.0}):
            result = score_liquidity_flow(flow)
            assert result["verdict"] == "watch"
            assert result["score"] is None

    def test_snake_case_keys_accepted(self):
        result = score_liquidity_flow({
            "price_change_pct": 1.1, "open_interest_change_pct": 0.7,
            "funding_rate_8h_pct": 0.0038,
        })
        assert result["score"] == 53  # 50 + 3 mild funding


class TestMarketStateIntegration:
    def test_favourable_flow_confirms(self):
        result = _market(liquidity_flow=TODAY)
        assert result["liquidityFlow"]["verdict"] == "trade"
        assert result["liquidityFlow"]["enforced"] is True
        assert "Liquidity Flow Guard confirms" in result["risk"]["reasoning"]

    def test_hostile_flow_blocks_signal(self):
        result = _market(liquidity_flow=HOSTILE)
        assert result["liquidityFlow"]["verdict"] == "no-trade"
        assert result["risk"]["decision"] == "HOLD"
        assert result["risk"]["approved"] is False
        assert result["risk"]["positionSize"] == 0.0

    def test_supplied_unknown_flow_downgrades_to_watch_hold(self):
        result = _market(liquidity_flow={})
        assert result["liquidityFlow"]["verdict"] == "watch"
        assert result["risk"]["decision"] == "HOLD"
        assert result["risk"]["approved"] is False
        assert result["risk"]["positionSize"] == 0.0

    def test_no_flow_data_reports_watch_and_preserves_decision(self):
        with_flow = _market(liquidity_flow=TODAY)
        without = _market()
        assert without["liquidityFlow"]["verdict"] == "watch"
        assert without["liquidityFlow"]["dataSupplied"] is False
        assert without["liquidityFlow"]["enforced"] is False
        # Backward compatible: decision/approval unchanged vs confirmed flow
        assert without["risk"]["decision"] == with_flow["risk"]["decision"]
        assert without["risk"]["approved"] == with_flow["risk"]["approved"]
