"""Verify portfolio restart recovery against the durable paper ledger."""
import time
from decimal import Decimal
from types import SimpleNamespace

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from backend.db import session as db_session
from backend.db.models import Base, EquitySnapshotRecord, PaperOrderRecord, PositionRecord2, TradeRecord
from backend.services.portfolio import service as portfolio


@pytest.fixture
async def durable_portfolio(tmp_path, monkeypatch):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'portfolio.db'}")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    monkeypatch.setattr(db_session, "_engine", engine)
    monkeypatch.setattr(db_session, "_session_factory", async_sessionmaker(engine, expire_on_commit=False))

    async def fresh_price(symbol):
        return SimpleNamespace(
            price="70000", stale=False, market_data_mode="live",
            symbol=symbol, source="test-provider", fetched_at=int(time.time()),
        )

    async def approve(**_):
        return SimpleNamespace(approved=True, kill_switch=False, size_multiplier=1)

    monkeypatch.setattr(portfolio, "get_price", fresh_price)
    monkeypatch.setattr(portfolio, "_evaluate_order", approve)
    portfolio.reset_portfolio()
    yield
    portfolio.reset_portfolio()
    await engine.dispose()


@pytest.mark.asyncio
async def test_restore_fresh_cash_from_empty_ledger(durable_portfolio):
    await portfolio.restore_portfolio_state()

    assert portfolio._cash == portfolio.STARTING_CASH
    assert portfolio._trade_counter == 0


@pytest.mark.asyncio
async def test_restore_blocks_changed_snapshot_cash_without_fill_evidence(durable_portfolio):
    async with db_session.get_session() as session:
        session.add(EquitySnapshotRecord(
            account_id="paper-default", equity=9500.0, cash=9500.0, max_equity=10200.0,
        ))
        await session.commit()

    with pytest.raises(portfolio.PortfolioRecoveryError, match="snapshot cash without fill evidence"):
        await portfolio.restore_portfolio_state()
    assert portfolio._cash == portfolio.STARTING_CASH


@pytest.mark.asyncio
async def test_buy_persists_order_fill_and_position_before_returning(durable_portfolio):
    order = await portfolio.submit_order(
        symbol="BTCUSDT", side="BUY", order_type="MARKET", qty=Decimal("0.001"),
    )
    assert order.status == "FILLED"
    cash_after_fill = portfolio._cash

    async with db_session.get_session() as session:
        persisted_order = await session.get(PaperOrderRecord, order.id)
        fill = (await session.execute(select(TradeRecord))).scalar_one()
        position = (await session.execute(select(PositionRecord2))).scalar_one()
        assert persisted_order.status == "FILLED"
        assert fill.order_id == order.id
        assert position.symbol == "BTCUSDT"
        assert position.qty == pytest.approx(0.001)

    portfolio.reset_portfolio()
    await portfolio.restore_portfolio_state()
    assert portfolio._cash == cash_after_fill
    assert portfolio._lots["BTCUSDT"][0].qty == Decimal("0.001")
