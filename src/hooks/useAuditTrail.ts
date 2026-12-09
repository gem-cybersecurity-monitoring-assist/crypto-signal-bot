import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchBackendJson } from '@/lib/backend';

export interface AuditIntent {
  id: string;
  symbol: string;
  side: string;
  status: string;
  mode?: string;
  notes?: string | null;
  fill_price?: number | null;
  created_at?: number;
  updated_at?: number;
}

export interface AuditOrder {
  id: string;
  symbol: string;
  side: string;
  status: string;
  fill_price?: number | null;
  quantity?: number;
  updated_at?: number;
  created_at?: number;
}

export interface AuditWithdrawal {
  asset: string;
  amount: number;
  address?: string;
  timestamp: number;
}

export interface AuditRiskEvent {
  intent_id?: string;
  risk_score?: number;
  reason?: string;
  timestamp: number;
}

export interface WorkerAuditEvent {
  id: string;
  event: string;
  timestamp: number;
}

export interface AuditTrail {
  intents: AuditIntent[];
  orders: AuditOrder[];
  withdrawals: AuditWithdrawal[];
  risk_events: AuditRiskEvent[];
  workerEvents?: WorkerAuditEvent[];
}

type WorkerAuditRow = { id?: unknown; event?: unknown; timestamp?: unknown };
type AuditResponse = Partial<AuditTrail> & { audit?: WorkerAuditRow[] };

function workerAuditEvents(rows: WorkerAuditRow[]): WorkerAuditEvent[] {
  return rows.flatMap((row) => {
    if (!row || (typeof row.id !== 'number' && typeof row.id !== 'string')
      || typeof row.event !== 'string' || typeof row.timestamp !== 'string') return [];
    const timestamp = Date.parse(row.timestamp.replace(' ', 'T') + (row.timestamp.includes(' ') ? 'Z' : ''));
    return Number.isFinite(timestamp) ? [{ id: String(row.id), event: row.event, timestamp: timestamp / 1000 }] : [];
  });
}

export function useAuditTrail(pollIntervalMs = 30_000, enabled = true) {
  const [audit, setAudit] = useState<AuditTrail | null>(null);
  const [isLoading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const activeRequest = useRef<AbortController | null>(null);

  const fetchAudit = useCallback(async () => {
    if (!enabled || document.visibilityState === 'hidden' || activeRequest.current) return;
    const request = new AbortController();
    activeRequest.current = request;
    const timeout = window.setTimeout(() => request.abort(), 10_000);
    try {
      const result = await fetchBackendJson<AuditResponse>('/audit', { signal: request.signal });
      if (activeRequest.current !== request) return;
      const workerEvents = Array.isArray(result?.audit) ? workerAuditEvents(result.audit) : undefined;
      if (workerEvents === undefined && ![result?.intents, result?.orders, result?.risk_events, result?.withdrawals].some(Array.isArray)) {
        throw new Error('Unexpected audit response.');
      }
      setAudit({
        intents: result.intents ?? [],
        orders: result.orders ?? [],
        withdrawals: result.withdrawals ?? [],
        risk_events: result.risk_events ?? [],
        workerEvents,
      });
      setError(false);
    } catch {
      if (activeRequest.current === request) setError(true);
    } finally {
      window.clearTimeout(timeout);
      if (activeRequest.current === request) {
        activeRequest.current = null;
        setLoading(false);
      }
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    void fetchAudit();
    const id = window.setInterval(fetchAudit, pollIntervalMs);
    document.addEventListener('visibilitychange', fetchAudit);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', fetchAudit);
      const request = activeRequest.current;
      activeRequest.current = null;
      request?.abort();
    };
  }, [enabled, fetchAudit, pollIntervalMs]);

  return { audit, isLoading, error, refetch: fetchAudit };
}
