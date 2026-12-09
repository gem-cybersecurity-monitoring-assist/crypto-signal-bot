import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchBackendJson } from '@/lib/backend';
import { useSurgeScanner } from '@/hooks/useSurgeScanner';
import { SurgePanel } from './SurgePanel';

vi.mock('@/lib/backend', () => ({ fetchBackendJson: vi.fn() }));

function ScannerDashboard() {
  const { status, isLoading, error, refetch } = useSurgeScanner(false);
  return <SurgePanel status={status} isLoading={isLoading} error={error} onRefetch={refetch} soundEnabled={false} />;
}

const workerStatus = {
  scanner_active: true,
  recent_surges: [{ symbol: 'BTCUSDT' }],
  tracked_symbols: ['BTCUSDT', 'ETHUSDT'],
  scan_interval_s: 300,
  ts: 123,
};

const pythonStatus = {
  running: true,
  run_count: 1,
  last_run_at: 123,
  alerts_fired: 0,
  stop_losses_triggered: 0,
  watched_symbols: ['BTCUSDT'],
  surge_status: { BTCUSDT: { type: 'WATCHING', pct_change: 0, at: 123 } },
  config: {
    scan_interval_seconds: 15,
    window_minutes: 20,
    stop_loss_pct: 0.05,
    surge_threshold_mid: 0.05,
    surge_threshold_high: 0.15,
    normal_position_pct: 0.05,
    strong_position_pct: 0.10,
  },
};

beforeEach(() => {
  vi.mocked(fetchBackendJson).mockReset();
});

describe('Surge Scanner dashboard responses', () => {
  it('shows the Worker summary without implying scanner activity', async () => {
    vi.mocked(fetchBackendJson).mockResolvedValueOnce(workerStatus);
    render(<ScannerDashboard />);

    expect(await screen.findByText('Recent event records returned: 1')).toBeTruthy();
    expect(screen.getByText('Tracked symbols: BTCUSDT, ETHUSDT')).toBeTruthy();
    expect(screen.queryByText('LIVE')).toBeNull();
    expect(fetchBackendJson).toHaveBeenCalledWith('/surge/status');
  });

  it('keeps Python scanner counters and symbol status', async () => {
    vi.mocked(fetchBackendJson).mockResolvedValueOnce(pythonStatus);
    render(<ScannerDashboard />);

    expect(await screen.findByText('LIVE')).toBeTruthy();
    expect(screen.getByText('Alerts Fired')).toBeTruthy();
    expect(screen.getByText('BTC')).toBeTruthy();
    expect(screen.queryByText(/Recent event records returned/)).toBeNull();
  });

  it('removes the previous summary when refresh returns malformed data', async () => {
    vi.mocked(fetchBackendJson).mockResolvedValueOnce(workerStatus)
      .mockResolvedValueOnce({ ...workerStatus, recent_surges: null });
    render(<ScannerDashboard />);
    await screen.findByText('Recent event records returned: 1');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh scanner summary' }));

    expect(await screen.findByText(/server returned an invalid status/)).toBeTruthy();
    expect(screen.queryByText('Recent event records returned: 1')).toBeNull();
  });
});
