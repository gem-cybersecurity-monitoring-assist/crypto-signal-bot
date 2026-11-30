import { useEffect, useState } from "react";
import { fetchBackendJson } from "@/lib/backend";

type Provider = {
  name: string;
  category: string;
  markets: string[];
  status: string;
  last_update_ts?: number | null;
};

type FundingNetwork = {
  provider: 'BITGET';
  asset: 'USDC';
  chain: 'BASE';
  minimumDeposit: string;
  requiredConfirmations: number;
  accountAddressVerified: false;
};

export default function IntegrationsStatus() {
  const [providers, setProviders] = useState<Provider[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [funding, setFunding] = useState<FundingNetwork | null>(null);
  const [checkingFunding, setCheckingFunding] = useState(false);
  const [fundingError, setFundingError] = useState(false);


  useEffect(() => {
    fetchBackendJson<{ providers: Provider[] }>("/api/v1/integrations/status")
      .then((data) => setProviders(data.providers || []))
      .catch((err) => setError(err instanceof Error ? err.message : "Unable to load status"))
      .finally(() => setLoading(false));
  }, []);

  async function checkFundingNetwork() {
    setCheckingFunding(true);
    setFunding(null);
    setFundingError(false);
    try {
      const data = await fetchBackendJson<FundingNetwork>('/exchange/bitget/base-funding-network');
      if (!data || data.provider !== 'BITGET' || data.asset !== 'USDC' || data.chain !== 'BASE' ||
          data.accountAddressVerified !== false || typeof data.minimumDeposit !== 'string' ||
          !Number.isSafeInteger(data.requiredConfirmations) || data.requiredConfirmations < 0) {
        throw new Error('Unexpected funding network response');
      }
      setFunding(data);
    } catch {
      setFundingError(true);
    } finally {
      setCheckingFunding(false);
    }
  }

  return (
    <main className="mx-auto max-w-4xl px-4 py-8">
      <h1 className="mb-4 text-3xl font-bold">Integration Status</h1>
      <section className="mb-6 space-y-3 rounded-lg border border-border bg-card p-4" aria-labelledby="base-funding-heading">
        <h2 id="base-funding-heading" className="text-lg font-semibold">Bitget funding on Base</h2>
        <button
          type="button"
          className="rounded-md border border-border px-3 py-2 text-sm disabled:opacity-60"
          onClick={() => void checkFundingNetwork()}
          disabled={checkingFunding}
        >
          {checkingFunding ? 'Checking network…' : 'Check USDC network'}
        </button>
        <div aria-live="polite" className="text-sm text-muted-foreground">
          {funding && (
            <p>Provider minimum: {funding.minimumDeposit} USDC. Required confirmations: {funding.requiredConfirmations}.</p>
          )}
          {fundingError && <p>Bitget’s USDC deposit settings on Base are unavailable.</p>}
          <p>Account deposit address verification is pending.</p>
        </div>
      </section>

      {loading && <p>Loading provider status…</p>}
      {error && <p className="text-destructive">{error}</p>}
      {!loading && !error && (
        <table className="w-full table-auto border-collapse">
          <thead>
            <tr className="border-b">
              <th className="py-2 text-left">Name</th>
              <th className="py-2 text-left">Category</th>
              <th className="py-2 text-left">Markets</th>
              <th className="py-2 text-left">Status</th>
            </tr>
          </thead>
          <tbody>
            {providers.map((provider) => (
              <tr key={provider.name} className="border-b">
                <td className="py-2 font-medium">{provider.name}</td>
                <td className="py-2">{provider.category}</td>
                <td className="py-2">{provider.markets.join(", ")}</td>
                <td className="py-2">{provider.status || "unknown"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
