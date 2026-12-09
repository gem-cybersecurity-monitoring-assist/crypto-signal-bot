import { useCallback, useEffect, useState } from 'react';
import { fetchBackendJson } from '@/lib/backend';
import { GuardianStatus } from '@/components/dashboard/GuardianPanel';
import { normalizeGuardianStatus, type WorkerGuardianStatus } from '@/lib/guardianStatus';

export function useGuardianStatus(pollIntervalMs = 15000) {
  const [guardian, setGuardian] = useState<GuardianStatus | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  const fetch = useCallback(async () => {
    try {
      const data = await fetchBackendJson<WorkerGuardianStatus>('/guardian/status');
      setGuardian(normalizeGuardianStatus(data));
    } catch {
      setGuardian(null);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetch();
    const id = window.setInterval(fetch, pollIntervalMs);
    return () => window.clearInterval(id);
  }, [fetch, pollIntervalMs]);

  return { guardian, isLoading, refetch: fetch };
}
