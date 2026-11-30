import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ProductionStatus from '../ProductionStatus';

const generated_at = '2026-11-30T22:30:00Z';
const manifest = { canonical_frontend_url: 'https://app.example' };
const attestation = {
  generated_at,
  ok: true,
  invariants: [{ id: 'paper-mode', passed: true, detail: 'paper only' }],
};
const management = {
  generated_at,
  ok: true,
  management: { status: 401, authentication_enforced: true, code: 'UNAUTHENTICATED' },
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows a structured 503 alongside successful attestation evidence', async () => {
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/release.json') return Response.json(manifest);
    if (path === '/api/release-attestation') return Response.json(attestation);
    return Response.json({
      ...management,
      ok: false,
      management: {
        status: 503,
        code: 'DATABASE_SCHEMA_INITIALIZATION_FAILED',
        preflight_status: 204,
      },
    }, { status: 503 });
  });

  render(<ProductionStatus />);

  expect(await screen.findByText('paper-mode')).toBeInTheDocument();
  expect(screen.getByText(/anonymous probe HTTP 503 DATABASE_SCHEMA_INITIALIZATION_FAILED/)).toBeInTheDocument();
  expect(screen.getByText('preflight HTTP 204')).toBeInTheDocument();
  expect(screen.getByText('attention required')).toBeInTheDocument();
});

it('clears previously verified management after an unrelated gateway error', async () => {
  let managementAvailable = true;
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/release.json') return Response.json(manifest);
    if (path === '/api/release-attestation') return Response.json(attestation);
    if (managementAvailable) return Response.json(management);
    return Response.json({ error: 'Gateway unavailable' }, { status: 503 });
  });

  render(<ProductionStatus />);
  await screen.findByText('release attested');

  managementAvailable = false;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

  await waitFor(() => expect(screen.getByText('attention required')).toBeInTheDocument());
  expect(screen.queryByText('Bearer enforced')).not.toBeInTheDocument();
  expect(screen.getByText('paper-mode')).toBeInTheDocument();
});
