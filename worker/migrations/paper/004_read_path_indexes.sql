-- Support the most expensive paper dashboard reads and retention jobs.
CREATE INDEX IF NOT EXISTS idx_audit_trail_timestamp
  ON audit_trail (timestamp);
CREATE INDEX IF NOT EXISTS idx_market_snapshots_symbol_created_at
  ON market_snapshots (symbol, created_at);
CREATE INDEX IF NOT EXISTS idx_market_snapshots_created_at
  ON market_snapshots (created_at);
CREATE INDEX IF NOT EXISTS idx_portfolio_open_non_cash_created_at
  ON portfolio (created_at) WHERE status = 'open' AND symbol != 'USDT';
