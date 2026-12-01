import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { EarningsPanel } from '@/components/dashboard/EarningsPanel';
import { fetchBackendJson, FrontendBackendError } from '@/lib/backend';
import { useEarnings } from './useEarnings';

vi.mock('@/lib/backend', () => ({
  fetchBackendJson: vi.fn(),
  FrontendBackendError: class extends Error {
    constructor(message: string, readonly status?: number) { super(message); }
  },
}));

const request = vi.mocked(fetchBackendJson);
const evidence = { total_pnl: -8.5, total_trades: 2, daily: [{ date: '2026-12-01', pnl: -4.5 }] };

afterEach(() => vi.resetAllMocks());

it('renders the Worker’s recorded losses and closes from one request', async () => {
  request.mockResolvedValueOnce(evidence);

  function DashboardEarnings() {
    const state = useEarnings(60_000);
    return <EarningsPanel {...state} />;
  }

  render(<DashboardEarnings />);
  expect(await screen.findByText('−$8.50')).toBeInTheDocument();
  expect(screen.getByText('Recorded paper closes: 2')).toBeInTheDocument();
  expect(screen.getByRole('list', { name: 'Daily realized P&L' })).toHaveTextContent('−$4.50');
  expect(screen.queryByText('Win rate')).not.toBeInTheDocument();
  expect(request).toHaveBeenCalledExactlyOnceWith('/earnings');
});

it('clears stale totals and avoids fallback when Worker storage is unavailable', async () => {
  request.mockResolvedValueOnce(evidence).mockRejectedValueOnce(new FrontendBackendError('Storage unavailable', 503));
  const { result } = renderHook(() => useEarnings(60_000));
  await waitFor(() => expect(result.current.worker).toEqual(evidence));
  await act(() => result.current.refetch());

  expect(result.current.unavailable).toBe(true);
  expect(result.current.worker).toBeNull();
  expect(request.mock.calls.map(([path]) => path)).toEqual(['/earnings', '/earnings']);
  render(<EarningsPanel {...result.current} />);
  expect(screen.getByRole('status')).toHaveTextContent('Earnings data is unavailable.');
  expect(screen.queryByText('+$0.00')).not.toBeInTheDocument();
});

it('preserves legacy earnings reads when the backend has no Worker earnings route', async () => {
  request.mockRejectedValueOnce(new FrontendBackendError('Not found', 404))
    .mockResolvedValueOnce({
      total_realized_pnl: 3, trade_count: 1, open_lots: 0, win_rate_pct: 100,
      avg_pnl_per_trade: 3, best_trade_pnl: 3, worst_trade_pnl: 3,
    }).mockResolvedValueOnce({ trades: [] });

  const { result } = renderHook(() => useEarnings(60_000));
  await waitFor(() => expect(result.current.summary?.total_realized_pnl).toBe(3));
  expect(request.mock.calls.map(([path]) => path)).toEqual(['/earnings', '/earnings/summary', '/earnings/history?limit=20']);
});
