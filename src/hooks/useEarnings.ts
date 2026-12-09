import { useCallback, useEffect, useState } from 'react';
import { fetchBackendJson, FrontendBackendError } from '@/lib/backend';

export interface EarningsSummary {
  total_realized_pnl: number;
  trade_count: number;
  win_count: number;
  loss_count: number;
  win_rate_pct: number;
  avg_pnl_per_trade: number;
  best_trade_pnl: number;
  worst_trade_pnl: number;
  open_lots: number;
}

export interface TradeRecord {
  symbol: string;
  side: string;
  quantity: number;
  entry_price: number | null;
  exit_price: number;
  realized_pnl: number;
  pnl_pct: number;
  intent_id: string;
  opened_at?: number;
  closed_at: number;
  note?: string;
}

export interface WorkerEarnings {
  total_pnl: number;
  total_trades: number;
  daily: { date: string; pnl: number }[];
}

interface EarningsState {
  worker: WorkerEarnings | null;
  summary: EarningsSummary | null;
  trades: TradeRecord[];
  isLoading: boolean;
  unavailable: boolean;
}

function isWorkerEarnings(value: WorkerEarnings | null): value is WorkerEarnings {
  return value !== null && typeof value === 'object'
    && Number.isFinite(value.total_pnl)
    && Number.isSafeInteger(value.total_trades) && value.total_trades >= 0
    && Array.isArray(value.daily)
    && value.daily.every((row) => row && typeof row.date === 'string' && Number.isFinite(row.pnl));
}

export function useEarnings(pollIntervalMs = 30000) {
  const [state, setState] = useState<EarningsState>({
    worker: null,
    summary: null,
    trades: [],
    isLoading: true,
    unavailable: false,
  });

  const fetchEarnings = useCallback(async () => {
    try {
      const worker = await fetchBackendJson<WorkerEarnings>('/earnings').catch((error: unknown) => {
        if (error instanceof FrontendBackendError && error.status === 404) return undefined;
        throw error;
      });
      if (worker !== undefined) {
        if (!isWorkerEarnings(worker)) throw new Error('Earnings response is unavailable.');
        setState({ worker, summary: null, trades: [], isLoading: false, unavailable: false });
        return;
      }

      const [summary, history] = await Promise.all([
        fetchBackendJson<EarningsSummary>('/earnings/summary'),
        fetchBackendJson<{ trades: TradeRecord[] }>('/earnings/history?limit=20'),
      ]);
      if (!summary || ![summary.total_realized_pnl, summary.trade_count, summary.open_lots,
        summary.win_rate_pct, summary.avg_pnl_per_trade, summary.best_trade_pnl,
        summary.worst_trade_pnl].every(Number.isFinite) || !Array.isArray(history?.trades)) {
        throw new Error('Earnings response is unavailable.');
      }
      setState({ worker: null, summary, trades: history.trades, isLoading: false, unavailable: false });
    } catch {
      setState({ worker: null, summary: null, trades: [], isLoading: false, unavailable: true });
    }
  }, []);

  useEffect(() => {
    void fetchEarnings();
    const id = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void fetchEarnings();
    }, pollIntervalMs);
    return () => window.clearInterval(id);
  }, [fetchEarnings, pollIntervalMs]);

  return { ...state, refetch: fetchEarnings };
}
