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
    expect(reviewStatus(null)).toBe('Backend not verified');
    expect(reviewStatus(make({sourceContract: 'legacy'}))).toContain('not reported');
    expect(reviewStatus(make({paperSafetyOk:false}))).toContain('not verified');
  });
  it('shows the guarded backend status without asserting results', () => {
    expect(reviewStatus(make())).toBe('Certification mode verified');
    const current = make();
    current.runtime.allowMainnet = true;
    expect(reviewStatus(current)).toBe('Runtime safety needs review');
  });
});
