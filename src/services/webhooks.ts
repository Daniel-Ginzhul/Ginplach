import { config } from '../config';
import { Db, pool, q } from '../db/pool';
import { hmac, token, uuid } from '../lib/security';

export const EVENT_TYPES = [
  'customer.created',
  'deposit.completed',
  'withdrawal.completed',
  'conversion.completed',
  'auto_save.completed',
  'transactions.imported',
  'rule.created',
  'rule.updated',
  'rule.deleted',
  'goal.reached',
  'test.ping',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

const BACKOFF_MINUTES = [1, 5, 30, 120, 360, 720, 1440];
const MAX_ATTEMPTS = BACKOFF_MINUTES.length + 1;

export const newWebhookSecret = () => 'whsec_' + token(24);

/** Queues an event for every active endpoint of the tenant that subscribes to it. */
export async function emit(tenantId: string, type: EventType, data: Record<string, unknown>, db: Db = pool): Promise<string> {
  const eventId = uuid();
  const endpoints = await q<{ id: string; events: string[] }>(
    `SELECT id, events FROM webhook_endpoints WHERE tenant_id = $1 AND status = 'active'`,
    [tenantId],
    db,
  );
  const payload = { id: eventId, type, created: new Date().toISOString(), data };
  for (const ep of endpoints) {
    if (!ep.events.includes('*') && !ep.events.includes(type)) continue;
    await q(
      `INSERT INTO webhook_deliveries (id, tenant_id, endpoint_id, event_id, event_type, payload) VALUES ($1,$2,$3,$4,$5,$6)`,
      [uuid(), tenantId, ep.id, eventId, type, JSON.stringify(payload)],
      db,
    );
  }
  return eventId;
}

/** Header value a receiver checks: t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">. */
export function signature(secret: string, body: string, ts = Math.floor(Date.now() / 1000)): string {
  return `t=${ts},v1=${hmac(secret, `${ts}.${body}`)}`;
}

export function validateWebhookUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error('Enter a full URL, starting with https://');
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && !config.isProd)) throw new Error('Webhook URLs must use https://');
  const h = u.hostname;
  if (config.isProd && (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h) || h.endsWith('.internal') || h === '[::1]'))
    throw new Error('Webhook URLs must point to a public address');
  return u.toString();
}

async function attempt(d: { id: string; payload: unknown; url: string; secret: string; attempts: number; event_type: string; event_id: string }) {
  const body = JSON.stringify(d.payload);
  let status: number | null = null;
  let error: string | null = null;
  try {
    const res = await fetch(d.url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Ginplach-Webhooks/1.0',
        'ginplach-event': d.event_type,
        'ginplach-event-id': d.event_id,
        'ginplach-delivery': d.id,
        'ginplach-signature': signature(d.secret, body),
      },
      body,
    });
    status = res.status;
    if (status < 200 || status >= 300) error = `HTTP ${status}`;
  } catch (e: any) {
    error = String(e?.cause?.code || e?.name || e?.message || e).slice(0, 200);
  }
  const attempts = d.attempts + 1;
  if (!error) {
    await q(`UPDATE webhook_deliveries SET status='delivered', attempts=$2, last_status_code=$3, last_error=NULL, delivered_at=now() WHERE id=$1`, [d.id, attempts, status]);
  } else if (attempts >= MAX_ATTEMPTS) {
    await q(`UPDATE webhook_deliveries SET status='failed', attempts=$2, last_status_code=$3, last_error=$4 WHERE id=$1`, [d.id, attempts, status, error]);
  } else {
    const wait = BACKOFF_MINUTES[attempts - 1];
    await q(
      `UPDATE webhook_deliveries SET attempts=$2, last_status_code=$3, last_error=$4, next_attempt_at = now() + ($5 || ' minutes')::interval WHERE id=$1`,
      [d.id, attempts, status, error, String(wait)],
    );
  }
  return !error;
}

const DUE_SQL = `SELECT d.id, d.payload, d.attempts, d.event_type, d.event_id, e.url, e.secret
  FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id`;

export async function deliverDue(limit = 25): Promise<number> {
  const due = await q(`${DUE_SQL} WHERE d.status = 'pending' AND d.next_attempt_at <= now() AND e.status = 'active' ORDER BY d.next_attempt_at LIMIT $1`, [limit]);
  for (const d of due) await attempt(d);
  return due.length;
}

/** Sends one delivery right away (console "Retry" button). */
export async function retryNow(tenantId: string, deliveryId: string): Promise<boolean> {
  const d = await q(`${DUE_SQL} WHERE d.id = $1 AND d.tenant_id = $2`, [deliveryId, tenantId]);
  if (!d[0]) return false;
  await q(`UPDATE webhook_deliveries SET status='pending' WHERE id=$1`, [deliveryId]);
  return attempt(d[0]);
}
