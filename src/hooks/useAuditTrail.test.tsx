import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { fetchBackendJson } from '@/lib/backend';
import { useAuditTrail } from './useAuditTrail';

vi.mock('@/lib/backend', () => ({ fetchBackendJson: vi.fn() }));
const request = vi.mocked(fetchBackendJson);

afterEach(() => vi.resetAllMocks());

it('loads Worker events when the audit panel becomes active and preserves them with an error on refresh failure', async () => {
  request.mockResolvedValueOnce({
    audit: [{ id: 1, event: 'paper_order', timestamp: '2026-11-30 22:00:00', detail: 'private diagnostic' }],
  });
  request.mockRejectedValueOnce(new Error('Audit history unavailable'));
  const { result, rerender } = renderHook(({ enabled }) => useAuditTrail(30_000, enabled), {
    initialProps: { enabled: false },
  });
  expect(request).not.toHaveBeenCalled();

  rerender({ enabled: true });
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  const event = { id: '1', event: 'paper_order', timestamp: Date.parse('2026-11-30T22:00:00Z') / 1000 };
  expect(result.current.audit?.workerEvents).toEqual([event]);

  await act(() => result.current.refetch());
  expect(result.current.error).toBe(true);
  expect(result.current.audit?.workerEvents).toEqual([event]);
});

it('keeps an unavailable audit result distinct from a successful empty history', async () => {
  request.mockRejectedValueOnce(new Error('Audit history unavailable'));
  const { result } = renderHook(() => useAuditTrail());
  await waitFor(() => expect(result.current.error).toBe(true));
  expect(result.current.audit).toBeNull();

  request.mockResolvedValueOnce({ audit: [] });
  await act(() => result.current.refetch());
  expect(result.current.error).toBe(false);
  expect(result.current.audit?.workerEvents).toEqual([]);
});
