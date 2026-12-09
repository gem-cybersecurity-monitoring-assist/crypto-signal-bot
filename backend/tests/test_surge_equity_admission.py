from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.services.portfolio import service as portfolio
from backend.services.surge_scanner import service as surge


@pytest.mark.asyncio
@pytest.mark.parametrize("summary", [{}, {"equity": None}, {"equity": True}, {"equity": 0}, {"equity": -1}, {"equity": "nan"}, {"equity": "inf"}, {"equity": "invalid"}])
async def test_invalid_equity_never_submits(monkeypatch, summary):
    monkeypatch.setattr(portfolio, "get_portfolio_summary", AsyncMock(return_value=summary))
    submit = AsyncMock()
    monkeypatch.setattr(portfolio, "submit_order", submit)
    monkeypatch.setattr(surge, "_get_current_price", AsyncMock(return_value=100.0))
    await surge._open_surge_position("BTCUSDT", 0.05)
    submit.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("price,pct", [(float("nan"), 0.05), (float("inf"), 0.05), (0, 0.05), (100, float("nan")), (100, 0.11), (100, -0.05)])
async def test_invalid_price_or_fraction_never_submits(monkeypatch, price, pct):
    monkeypatch.setattr(portfolio, "get_portfolio_summary", AsyncMock(return_value={"equity": 2000}))
    submit = AsyncMock()
    monkeypatch.setattr(portfolio, "submit_order", submit)
    monkeypatch.setattr(surge, "_get_current_price", AsyncMock(return_value=price))
    await surge._open_surge_position("BTCUSDT", pct)
    submit.assert_not_awaited()


@pytest.mark.asyncio
async def test_valid_equity_sizes_existing_paper_submission(monkeypatch):
    monkeypatch.setattr(portfolio, "get_portfolio_summary", AsyncMock(return_value={"equity": 2000}))
    submit = AsyncMock(return_value=SimpleNamespace(id="paper-test", status="FILLED"))
    monkeypatch.setattr(portfolio, "submit_order", submit)
    monkeypatch.setattr(surge, "_get_current_price", AsyncMock(return_value=100.0))
    await surge._open_surge_position("BTCUSDT", 0.05)
    submit.assert_awaited_once_with(symbol="BTCUSDT", side="BUY", order_type="MARKET", qty=1.0)
