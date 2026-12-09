-- Remove only the indexes created by paper migration 004.
DROP INDEX IF EXISTS idx_portfolio_open_non_cash_created_at;
DROP INDEX IF EXISTS idx_market_snapshots_created_at;
DROP INDEX IF EXISTS idx_market_snapshots_symbol_created_at;
DROP INDEX IF EXISTS idx_audit_trail_timestamp;
