import { request } from 'node:https';

const upstream = 'https://crypto-signal-bot-api.analyzer-d94.workers.dev/v2/infrastructure/status';
const limit = 32 * 1024;
const modes = new Set(['paper', 'live', 'mainnet', 'testnet', 'sandbox', 'disabled', 'simulated']);

export function projectStatus(value, now = Date.now()) {
  const r = value?.runtime;
  const time = typeof value?.generated_at === 'string' ? Date.parse(value.generated_at) : NaN;
  if (value?.version !== '2.0' || !Number.isFinite(time) || time > now + 30_000 || time < now - 120_000 ||
      !r || ![r.trading_mode, r.exchange_mode, r.network].every(field => modes.has(field)) ||
      ![r.allow_mainnet, r.live_trading_enabled, r.withdrawals_enabled].every(field => typeof field === 'boolean')) {
    throw new Error('Status missing or out of date');
  }
  return { version: '2.0', generated_at: new Date(time).toISOString(),
    runtime: { trading_mode: r.trading_mode, exchange_mode: r.exchange_mode, network: r.network,
      allow_mainnet: r.allow_mainnet, live_trading_enabled: r.live_trading_enabled, withdrawals_enabled: r.withdrawals_enabled } };
}

function readWorker() {
  return new Promise((resolve, reject) => {
    const req = request(upstream, {
      method: 'GET', signal: AbortSignal.timeout(4000), headers: { accept: 'application/json' },
    }, (response) => {
      if (response.statusCode !== 200 || !/^application\/json(?:;|$)/i.test(response.headers['content-type'] || '')) {
        response.resume();
        reject(new Error('Status unavailable'));
        return;
      }
      let bytes = 0;
      const chunks = [];
      response.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > limit) response.destroy(new Error('Status too large'));
        else chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        try { resolve(projectStatus(JSON.parse(Buffer.concat(chunks).toString('utf8')))); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex');
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method_not_allowed' });
  }
  try { return res.status(200).json(await readWorker()); }
  catch { return res.status(503).json({ error: 'strategy_runtime_unverified' }); }
}
