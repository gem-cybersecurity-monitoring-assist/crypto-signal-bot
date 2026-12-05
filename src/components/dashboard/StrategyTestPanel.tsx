import { useCallback, useEffect, useRef, useState } from 'react';
import { readInfrastructureSnapshot, type InfrastructureSnapshot } from '../../lib/infrastructureApi';

const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', timeStyle: 'medium' });

export function reviewStatus(snapshot: InfrastructureSnapshot | null): string {
  if (!snapshot?.backendReachable) return 'Could not confirm the connection';
  if (snapshot.sourceContract !== 'v2') return 'Connected, but test settings are not reported';
  const runtime = snapshot.runtime;
  if (runtime.allowMainnet || runtime.liveTradingEnabled || runtime.withdrawalsEnabled) {
    return 'Needs review: the backend reports a live setting';
  }
  return snapshot.paperSafetyOk ? 'Test mode confirmed' : 'Could not confirm test mode';
}

export function StrategyTestPanel() {
  const [snapshot, setSnapshot] = useState<InfrastructureSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  const pending = useRef(false);
  const mounted = useRef(false);
  const refresh = useCallback(async () => {
    if (!mounted.current || pending.current) return;
    pending.current = true;
    setLoading(true);
    let result: InfrastructureSnapshot | null = null;
    try { result = await readInfrastructureSnapshot(); }
    catch { /* An unverified state is shown below. */ }
    finally {
      pending.current = false;
      if (mounted.current) {
        setSnapshot(result);
        setCheckedAt(new Date());
        setLoading(false);
      }
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    const refreshVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    const timer = window.setInterval(refreshVisible, 30_000);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [refresh]);
  const reportedFeeds = snapshot?.feeds.filter(feed => feed.integrity !== 'not_reported') ?? [];
  return (
    <section id="strategy-test" className="cyber-card space-y-4 p-4 sm:p-6" aria-labelledby="strategy-test-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="font-mono text-xs uppercase text-primary">Read-only · This panel cannot place orders</p>
          <h2 id="strategy-test-title" className="mt-1 font-display text-xl font-semibold">Strategy Test</h2>
          <p className="mt-2 text-sm text-muted-foreground">See what GEM is checking before it trades.</p>
        </div>
        <button className="min-h-11 rounded-md border border-border px-3 text-sm focus-visible:ring-2 focus-visible:ring-primary" type="button" disabled={loading} onClick={() => void refresh()}>
          {loading ? 'Checking…' : 'Check now'}
        </button>
      </div>
      <dl className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-md border border-border p-3">
          <dt className="text-xs text-muted-foreground">Right now</dt>
          <dd role="status" className="mt-1 text-sm font-medium">{checkedAt ? reviewStatus(snapshot) : 'Checking the connection…'}</dd>
          <dd className="mt-1 text-xs text-muted-foreground">
            {checkedAt ? <>Last checked <time dateTime={checkedAt.toISOString()}>{timeFormat.format(checkedAt)} WAT</time>.</> : 'Waiting for the first check.'}
            {' '}Checks every 30 seconds while this page is visible.
          </dd>
        </div>
        <div className="rounded-md border border-border p-3">
          <dt className="text-xs text-muted-foreground">Strategy test results</dt>
          <dd className="mt-1 text-sm font-medium">Not connected to this dashboard yet</dd>
          <dd className="mt-1 text-xs text-muted-foreground">A working market feed does not mean a trade ran or earned money.</dd>
        </div>
      </dl>
      <details className="rounded-md border border-border px-3 pb-2">
      <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">Market feed details</summary>
      {reportedFeeds.length > 0 ? (
        <ul className="grid gap-2 text-sm sm:grid-cols-2">
          {reportedFeeds.slice(0, 8).map((feed, index) => (
            <li key={`${feed.source}/${feed.channel}/${feed.symbol}/${index}`} className="rounded-md border border-border p-3">
              <strong>{feed.symbol}</strong> · {feed.source}<br />
              <span className="text-muted-foreground">{feed.integrity !== 'healthy' ? 'Feed needs checking' : feed.freshness === 'green' ? 'Up to date when checked' : feed.freshness === 'amber' ? 'Updates may be delayed' : feed.freshness === 'red' ? 'Data is out of date or unreliable' : 'Data freshness not reported'}</span>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-muted-foreground">Feed details not reported.</p>}
      </details>
      <details className="rounded-md border border-border px-3 pb-2">
      <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">What the strategy checks</summary>
      <ol className="list-inside list-decimal space-y-1 text-sm">
        <li>Check the market and the size GEM can actually buy or sell.</li>
        <li>Hold through ordinary moves. Prepare an exit when a defined rule triggers.</li>
        <li>Check the original exit before retrying. Count only confirmed fills.</li>
      </ol>
      </details>
    </section>
  );
}
