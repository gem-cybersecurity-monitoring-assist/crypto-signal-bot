import { useCallback, useEffect, useState } from 'react';
import { readInfrastructureSnapshot, type InfrastructureSnapshot } from '../../lib/infrastructureApi';

export function reviewStatus(snapshot: InfrastructureSnapshot | null): string {
  if (!snapshot?.backendReachable) return 'Backend not verified';
  if (snapshot.sourceContract !== 'v2') return 'Connected; full test status not reported';
  const runtime = snapshot.runtime;
  if (runtime.allowMainnet || runtime.liveTradingEnabled || runtime.withdrawalsEnabled) {
    return 'Runtime safety needs review';
  }
  return snapshot.paperSafetyOk ? 'Certification mode verified' : 'Certification safety not verified';
}

export function StrategyTestPanel() {
  const [snapshot, setSnapshot] = useState<InfrastructureSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const refresh = useCallback(async () => {
    setLoading(true);
    try { setSnapshot(await readInfrastructureSnapshot()); }
    catch { setSnapshot(null); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);
  const reportedFeeds = snapshot?.feeds.filter(feed => feed.integrity !== 'not_reported') ?? [];
  return (
    <section id="strategy-test" className="cyber-card space-y-4 p-4 sm:p-6" aria-labelledby="strategy-test-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="font-mono text-xs uppercase text-primary">Read-only · No orders</p>
          <h2 id="strategy-test-title" className="mt-1 font-display text-xl font-semibold">Strategy Test</h2>
          <p className="mt-2 text-sm text-muted-foreground">Review the buy, hold, and exit workflow from your existing Crypto Signal Bot dashboard.</p>
        </div>
        <button className="rounded-md border border-border px-3 py-2 text-sm" type="button" disabled={loading} onClick={() => void refresh()}>
          {loading ? 'Checking…' : 'Refresh'}
        </button>
      </div>
      <p role="status" className="text-sm font-medium">{loading ? 'Checking the existing backend…' : reviewStatus(snapshot)}</p>
      {reportedFeeds.length > 0 ? (
        <ul className="grid gap-2 text-sm sm:grid-cols-2">
          {reportedFeeds.slice(0, 8).map((feed, index) => (
            <li key={`${feed.source}/${feed.channel}/${feed.symbol}/${index}`} className="rounded-md border border-border p-3">
              <strong>{feed.symbol}</strong> · {feed.source}<br />
              <span className="text-muted-foreground">{feed.integrity} · {feed.freshness}</span>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-muted-foreground">Feed details not reported.</p>}
      <ol className="list-inside list-decimal space-y-1 text-sm">
        <li>Check the market and the size GEM can actually buy or sell.</li>
        <li>Hold through ordinary moves. Prepare an exit when a defined rule triggers.</li>
        <li>Check the original exit before retrying. Count only confirmed fills.</li>
      </ol>
      <p className="text-sm text-muted-foreground">Forward-test results are not yet connected here. The backend status above is not a trade or a return.</p>
    </section>
  );
}
