import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { fetchBackendJson } from '@/lib/backend';
import IntegrationsStatus from '@/pages/IntegrationsStatus';

vi.mock('@/lib/backend', () => ({ fetchBackendJson: vi.fn() }));

it('checks public Bitget network data even when the separate provider list is unavailable', async () => {
  vi.mocked(fetchBackendJson).mockRejectedValueOnce(new Error('Provider list unavailable'))
    .mockResolvedValueOnce({
      provider: 'BITGET', asset: 'USDC', chain: 'BASE', minimumDeposit: '0.01',
      requiredConfirmations: 10, accountAddressVerified: false,
    })
    .mockRejectedValueOnce(new Error('Upstream unavailable'));

  render(<IntegrationsStatus />);
  expect(await screen.findByText('Provider list unavailable')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Check USDC network' }));
  expect(await screen.findByText('Provider minimum: 0.01 USDC. Required confirmations: 10.')).toBeTruthy();
  expect(screen.getByText('Account deposit address verification is pending.')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Check USDC network' }));
  expect(await screen.findByText(/deposit settings on Base are unavailable/)).toBeTruthy();
  expect(screen.queryByText(/Provider minimum:/)).toBeNull();
});
