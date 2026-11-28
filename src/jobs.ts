import { config } from './config';
import { withLock } from './db/pool';
import { refreshPrices } from './services/prices';
import { runDueRecurring, sweepQuietly } from './services/savings';
import { deliverDue } from './services/webhooks';
import { q } from './db/pool';

// Background work. Advisory locks keep a job from running twice if more than one instance is up.
const LOCK = { prices: 7310101, recurring: 7310102, webhooks: 7310103, sweep: 7310104, cleanup: 7310105 };

function every(ms: number, name: string, fn: () => Promise<unknown>) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await fn();
    } catch (e) {
      console.error(`job ${name} failed:`, e);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 2_000);
  return setInterval(tick, ms);
}

export function startJobs() {
  if (!config.runJobs) return;
  every(config.priceRefreshSeconds * 1000, 'prices', () => withLock(LOCK.prices, async () => void (await refreshPrices())));
  every(60_000, 'recurring', () => withLock(LOCK.recurring, async () => void (await runDueRecurring())));
  every(15_000, 'webhooks', () => withLock(LOCK.webhooks, async () => void (await deliverDue())));
  // Retries batches that were waiting for lira, and buys batches that reached the minimum.
  every(10 * 60_000, 'sweep', () =>
    withLock(LOCK.sweep, async () => {
      const users = await q<{ user_id: string }>(`SELECT DISTINCT user_id FROM contributions WHERE status='pending' LIMIT 1000`);
      // One customer's failure must not stop the others.
      for (const u of users) await sweepQuietly(u.user_id);
    }),
  );
  every(6 * 3600_000, 'cleanup', () =>
    withLock(LOCK.cleanup, async () => {
      await q(`DELETE FROM sessions WHERE expires_at < now()`);
      await q(`DELETE FROM idempotency_keys WHERE created_at < now() - interval '7 days'`);
      await q(`DELETE FROM password_resets WHERE expires_at < now() - interval '7 days'`);
      // Keep one price per asset per hour after a week, so the table stays small.
      await q(`DELETE FROM prices p USING prices k WHERE p.asset=k.asset AND p.fetched_at < now() - interval '7 days'
                 AND date_trunc('hour', p.fetched_at)=date_trunc('hour', k.fetched_at) AND p.id < k.id
`);
    }),
  );
}
