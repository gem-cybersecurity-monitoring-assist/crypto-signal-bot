import { describe, expect, it } from 'vitest';
import handler, { projectStatus } from '../../api/strategy-runtime.js';

const now = Date.parse('2026-12-05T16:00:00Z');
const snapshot = {
  version: '2.0',
  generated_at: new Date(now).toISOString(),
  runtime: { trading_mode: 'paper', exchange_mode: 'paper', network: 'testnet',
    allow_mainnet: false, live_trading_enabled: false, withdrawals_enabled: false },
};

describe('same-origin strategy runtime contract', () => {
  it('retains only the public runtime flags, including a live flag when reported', () => {
    const runtime = { ...snapshot.runtime, allow_mainnet: true };
    expect(projectStatus({ ...snapshot, guardian: { drawdown_pct: 99 },
      runtime: { ...runtime, accountId: 'not public' } }, now)).toEqual({ ...snapshot, runtime });
  });

  it('rejects missing or ambiguous safety flags and stale responses', () => {
    expect(() => projectStatus({ ...snapshot, runtime: { ...snapshot.runtime, allow_mainnet: undefined } }, now)).toThrow();
    expect(() => projectStatus({ ...snapshot, runtime: { ...snapshot.runtime, allow_mainnet: 'false' } }, now)).toThrow();
    expect(() => projectStatus(snapshot, now + 120_001)).toThrow();
    expect(() => projectStatus(snapshot, now - 30_001)).toThrow();
  });

  it('does not accept methods that could mutate state', async () => {
    const headers: Record<string, string> = {};
    let statusCode = 0;
    const res = { setHeader(key: string, value: string) { headers[key] = value; },
      status(status: number) { statusCode = status; return this; }, json() {} };
    await handler({ method: 'POST' }, res);
    expect(statusCode).toBe(405);
    expect(headers.Allow).toBe('GET');
    expect(headers['Cache-Control']).toBe('no-store');
  });
});
