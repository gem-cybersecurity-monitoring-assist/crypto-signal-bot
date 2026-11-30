import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { GuardianPanel } from '@/components/dashboard/GuardianPanel';
import { fetchBackendJson } from '@/lib/backend';
import { normalizeGuardianStatus } from '@/lib/guardianStatus';

vi.mock('@/lib/backend', () => ({ fetchBackendJson: vi.fn() }));

describe('Guardian panel availability', () => {
  it('only renders an unavailable state when no status is verified', () => {
    render(<GuardianPanel guardian={null} authEnabled />);
    expect(screen.getByRole('heading', { name: 'Guardian status unavailable' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'HALT' })).toBeNull();
  });

  it('reports the halt without offering unconfigured controls', () => {
    const guardian = normalizeGuardianStatus({ triggered: true, reason: 'halt', error_count: 0 });
    render(<GuardianPanel guardian={guardian} authEnabled={false} />);
    expect(screen.getByRole('heading', { name: 'TRADING HALTED' })).toBeTruthy();
    const resume = screen.getByRole('button', { name: 'RESUME' });
    expect(resume).toBeDisabled();
    fireEvent.click(resume);
    expect(screen.getAllByRole('button', { name: /Kill/ }).every((control) => control.hasAttribute('disabled'))).toBe(true);
    expect(fetchBackendJson).not.toHaveBeenCalled();
  });
});
