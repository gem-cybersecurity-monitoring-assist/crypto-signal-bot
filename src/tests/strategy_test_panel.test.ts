import { describe, expect, it } from 'vitest';
import { reviewStatus } from '../components/dashboard/StrategyTestPanel';
import type { InfrastructureSnapshot } from '../lib/infrastructureApi';

const make = (overrides: Partial<InfrastructureSnapshot> = {}) => ({
  backendReachable: true, sourceContract: 'v2', paperSafetyOk: true,
  runtime: { allowMainnet: false, withdrawalsEnabled: false, liveTradingEnabled: false },
  ...overrides,
}) as InfrastructureSnapshot;

describe('dashboard strategy test safety labels', () => {
  it('never treats missing or legacy data as verified', () => {
    expect(reviewStatus(null)).toBe('Could not confirm the connection');
    expect(reviewStatus(make({sourceContract: 'legacy'}))).toContain('not reported');
    expect(reviewStatus(make({paperSafetyOk:false}))).toContain('Could not confirm test mode');
  });
  it('shows the guarded backend status without asserting results', () => {
    expect(reviewStatus(make())).toBe('Test mode confirmed');
    const current = make();
    for (const key of ['allowMainnet', 'liveTradingEnabled', 'withdrawalsEnabled'] as const) {
      const candidate = { ...current, runtime: { ...current.runtime, [key]: true } };
      expect(reviewStatus(candidate)).toContain('Needs review');
    }
  });
});
