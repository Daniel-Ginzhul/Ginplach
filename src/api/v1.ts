import express, { NextFunction, Request, Response, Router } from 'express';
import { q } from '../db/pool';
import { ALL_ASSETS, Asset, isAsset } from '../lib/assets';
import { AppError, badRequest, notFound } from '../lib/errors';
import { parseApiAmount } from '../lib/format';
import { RateLimiter, sha256, uuid } from '../lib/security';
import { audit } from '../services/audit';
import { liraPriceState, pairPriceState, priceBook, priceState, quote, snapshot, tryPer } from '../services/prices';
import { createRule, deleteRule, getRule, listRules, pendingSummary, publicRule, updateRule, RuleInput } from '../services/savings';
import { getTenant, Tenant } from '../services/tenants';
import { importTransactions, IncomingTxn } from '../services/transactions';
import { cleanEmail, createResetLink, User } from '../services/users';
import { balances, convert, deposit, withdraw } from '../services/wallet';
import { emit } from '../services/webhooks';

declare global {
  namespace Express {
    interface Request {
      apiTenant?: Tenant;
      apiKeyId?: string;
    }
  }
}

export const apiRouter = Router();
const limiter = new RateLimiter(600, 60_000);

apiRouter.use(express.json({ limit: '1mb' }));

// ---- auth: Authorization: Bearer gp_sk_... ----
apiRouter.use(async (req: Request, res: Response, next: NextFunction) => {
  res.set('cache-control', 'no-store');
  const m = String(req.headers.authorization || '').match(/^Bearer\s+(gp_sk_[A-Za-z0-9_-]{20,})$/);
  if (!m) return next(new AppError(401, 'unauthorized', 'Send your API key as: Authorization: Bearer gp_sk_...'));
  const key = (await q<{ id: string; tenant_id: string }>(`SELECT id, tenant_id FROM api_keys WHERE key_hash=$1 AND revoked_at IS NULL`, [sha256(m[1])]))[0];
  if (!key) return next(new AppError(401, 'unauthorized', 'That API key is not valid or was revoked'));
  if (!limiter.take(key.id)) return next(new AppError(429, 'rate_limited', 'Too many requests. The limit is 600 per minute per key.'));
  const t = await getTenant(key.tenant_id);
  if (!t || t.status !== 'active') return next(new AppError(403, 'tenant_suspended', 'This partner account is suspended'));
  req.apiTenant = t;
  req.apiKeyId = key.id;
  q(`UPDATE api_keys SET last_used_at=now() WHERE id=$1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`, [key.id]).catch(() => {});
  next();
});

// ---- Idempotency-Key: a retried POST, PATCH or DELETE replays the first answer instead of running twice ----
apiRouter.use(async (req: Request, res: Response, next: NextFunction) => {
  const header = req.headers['idempotency-key'];
  if (req.method === 'GET' || req.method === 'HEAD' || header === undefined) return next();
  const key = String(header).trim();
  if (!/^[A-Za-z0-9._:-]{1,255}$/.test(key)) return next(new AppError(400, 'invalid_idempotency_key', 'Idempotency-Key must be 1 to 255 letters, digits or ._:-'));
  const tenantId = req.apiTenant!.id;
  const hash = sha256(JSON.stringify([req.method, req.path, req.body ?? null]));
  const claimed = await q(`INSERT INTO idempotency_keys (tenant_id, key, request_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING key`, [tenantId, key, hash]);
  if (!claimed.length) {
    const prev = (await q<{ request_hash: string; status_code: number | null; response: unknown }>(
      `SELECT request_hash, status_code, response FROM idempotency_keys WHERE tenant_id=$1 AND key=$2`, [tenantId, key]))[0];
    if (!prev) return next(new AppError(409, 'idempotency_in_progress', 'A request with this Idempotency-Key is still being processed. Retry shortly.'));
    if (prev.request_hash !== hash) return next(new AppError(422, 'idempotency_mismatch', 'This Idempotency-Key was already used with a different request'));
    if (prev.status_code === null) return next(new AppError(409, 'idempotency_in_progress', 'A request with this Idempotency-Key is still being processed. Retry shortly.'));
    res.set('idempotent-replayed', 'true');
    if (prev.status_code === 204) return res.status(204).end();
    return res.status(prev.status_code).json(prev.response);
  }
  const save = (status: number, body: unknown) => {
    // Server errors free the key so the bank can retry; everything else is remembered.
    const p = status >= 500
      ? q(`DELETE FROM idempotency_keys WHERE tenant_id=$1 AND key=$2`, [tenantId, key])
      : q(`UPDATE idempotency_keys SET status_code=$3, response=$4 WHERE tenant_id=$1 AND key=$2`, [tenantId, key, status, body === undefined ? null : JSON.stringify(body)]);
    p.catch((e) => console.error('idempotency store failed:', e?.message || e));
  };
  let saved = false;
  const json = res.json.bind(res);
  res.json = (body: unknown) => {
    if (!saved) {
      saved = true;
      save(res.statusCode, body);
    }
    return json(body);
  };
  res.on('finish', () => {
    if (!saved) {
      saved = true;
      save(res.statusCode, undefined);
    }
  });
  next();
});

const money = (n: number, d = 2) => n.toFixed(d);
const unitsOut = (a: Asset, n: number) => money(n, a === 'XAU' || a === 'USDC' || a === 'BENJI' ? 8 : 2);

async function customer(req: Request): Promise<User> {
  const ext = String(req.params.externalId || '');
  const u = (await q<User>(`SELECT * FROM users WHERE tenant_id=$1 AND external_ref=$2 AND role='customer' AND NOT is_operator`, [req.apiTenant!.id, ext]))[0];
  if (!u) throw notFound(`No customer with external_id "${ext}"`);
  return u;
}

async function customerJson(u: User) {
  const [b, book, pending] = await Promise.all([balances(u.id), priceBook(), pendingSummary(u.id)]);
  const value = ALL_ASSETS.reduce((s, a) => s + b[a] * tryPer(book, a), 0);
  return {
    object: 'customer',
    id: u.id,
    external_id: u.external_ref,
    email: u.email,
    full_name: u.full_name,
    phone: u.phone,
    has_app_login: !!u.password_hash,
    created_at: u.created_at,
    balances: Object.fromEntries(ALL_ASSETS.map((a) => [a, unitsOut(a, b[a])])),
    total_value_try: money(value),
    pending_saves: pending.map((p) => ({ asset: p.asset, amount_try: money(p.totalKurus / 100), count: p.count })),
  };
}

function opJson(o: any) {
  return {
    object: 'operation',
    id: o.id,
    type: o.type,
    from_asset: o.from_asset,
    from_amount: o.from_units,
    to_asset: o.to_asset,
    to_amount: o.to_units,
    fee: o.fee_units,
    rate: o.rate,
    prices: o.prices,
    source: o.source,
    sandbox: o.type === 'deposit' || o.type === 'withdrawal' ? true : undefined,
    created_at: o.created_at,
  };
}

const kurus = (v: unknown, name: string): number => {
  const n = parseApiAmount(typeof v === 'number' ? v : String(v ?? ''));
  if (n === null) throw badRequest(`${name} must be a decimal amount in lira with a dot, like "47.30"`, 'invalid_amount');
  if (Math.abs(n) > 10_000_000) throw badRequest(`${name} is too large: at most 10000000.00 per item`, 'invalid_amount');
  return Math.round(n * 100);
};

function ruleBody(b: any): RuleInput & { status?: unknown } {
  return {
    kind: b.kind,
    asset: b.asset,
    round_to_kurus: b.round_to !== undefined ? kurus(b.round_to, 'round_to') : undefined,
    multiplier: b.multiplier,
    monthly_cap_kurus: b.monthly_cap === undefined ? undefined : b.monthly_cap === null ? null : kurus(b.monthly_cap, 'monthly_cap'),
    amount_kurus: b.amount !== undefined ? kurus(b.amount, 'amount') : undefined,
    frequency: b.frequency,
    day_of_week: b.day_of_week,
    day_of_month: b.day_of_month,
    include_last_30_days: b.include_last_30_days,
    status: b.status,
  };
}

// ---------------- Prices ----------------

apiRouter.get('/prices', async (_req, res) => {
  const book = await priceBook();
  res.json({
    object: 'prices',
    stale: book.stale,
    usd_try: money(1 / book.TRY.usd, 4),
    assets: Object.fromEntries(
      ALL_ASSETS.map((a) => [a, {
        try_per_unit: money(tryPer(book, a), 6),
        usd_per_unit: money(book[a].usd, 6),
        source: book[a].source,
        reference: book[a].isReference,
        as_of: book[a].fetchedAt,
        // status of usd_per_unit: live, stale (feed price older than 3 refresh cycles) or reference (built-in fallback)
        status: priceState(book, a),
        live: priceState(book, a) === 'live',
        // try_per_unit also depends on the dollar-lira rate
        try_price_status: liraPriceState(book, a),
      }]),
    ),
    snapshot: snapshot(book),
  });
});

apiRouter.get('/quote', async (req, res) => {
  const { from, to } = req.query;
  if (!isAsset(from) || !isAsset(to) || from === to) throw badRequest('from and to must be two different assets', 'invalid_asset');
  const amount = parseApiAmount(String(req.query.amount ?? ''));
  if (!amount || amount <= 0) throw badRequest('amount must be above zero', 'invalid_amount');
  const book = await priceBook();
  const qt = quote(book, from, to, amount, req.apiTenant!.spread_bps);
  const status = pairPriceState(book, from, to);
  res.json({ object: 'quote', from_asset: from, to_asset: to, from_amount: String(qt.fromUnits), fee: String(qt.feeUnits), to_amount: String(qt.toUnits), rate: String(qt.rate), spread_bps: qt.spreadBps, price_status: status, prices_live: status === 'live' });
});

// ---------------- Partner ----------------

apiRouter.get('/partner', (req, res) => {
  const t = req.apiTenant!;
  res.json({
    object: 'partner',
    id: t.id,
    slug: t.slug,
    name: t.name,
    branding: { tagline: t.tagline, logo_url: t.logo_url, color_primary: t.color_primary, color_ink: t.color_ink, color_paper: t.color_paper },
    settings: { min_batch_try: money(t.min_purchase_kurus / 100), spread_bps: t.spread_bps, assets_enabled: t.assets_enabled, data_region: t.data_region, custom_domain: t.custom_domain },
  });
});

// ---------------- Customers ----------------

apiRouter.post('/customers', async (req, res) => {
  const t = req.apiTenant!;
  const ext = String(req.body.external_id || '').trim();
  if (!/^[A-Za-z0-9._:-]{1,64}$/.test(ext)) throw badRequest('external_id is required: your own customer id, up to 64 letters, digits or ._:-', 'invalid_external_id');
  const email = cleanEmail(req.body.email);
  const name = String(req.body.full_name || '').trim().slice(0, 80);
  const phone = req.body.phone ? String(req.body.phone).trim().slice(0, 20) : null;
  const existing = (await q<User>(`SELECT * FROM users WHERE tenant_id=$1 AND (external_ref=$2 OR lower(email)=lower($3))`, [t.id, ext, email]));
  if (existing.length > 1) throw new AppError(409, 'conflict', 'external_id and email belong to two different customers');
  let u: User;
  let created = false;
  if (existing[0]) {
    // Bank staff and the operator are not customers: the API must never link or touch their accounts.
    if (existing[0].role !== 'customer' || existing[0].is_operator) throw new AppError(409, 'email_not_available', 'That email belongs to a staff account, not a customer');
    if (existing[0].external_ref && existing[0].external_ref !== ext) throw new AppError(409, 'conflict', 'That email is already linked to another external_id');
    u = (await q<User>(`UPDATE users SET external_ref=$2, full_name=CASE WHEN $3<>'' THEN $3 ELSE full_name END, phone=COALESCE($4, phone), updated_at=now() WHERE id=$1 RETURNING *`, [existing[0].id, ext, name, phone]))[0];
  } else {
    u = (await q<User>(`INSERT INTO users (id, tenant_id, email, full_name, phone, external_ref) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [uuid(), t.id, email, name, phone, ext]))[0];
    created = true;
    await emit(t.id, 'customer.created', { customer: ext, via: 'api' });
  }
  await audit(t.id, u.id, 'api', created ? 'customer.provisioned' : 'customer.linked', { external_id: ext });
  res.status(created ? 201 : 200).json(await customerJson(u));
});

apiRouter.get('/customers', async (req, res) => {
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const after = String(req.query.starting_after || '');
  const rows = await q<User>(
    `SELECT * FROM users WHERE tenant_id=$1 AND role='customer' AND ($2 = '' OR created_at < (SELECT created_at FROM users WHERE id::text=$2 AND tenant_id=$1))
      ORDER BY created_at DESC LIMIT $3`,
    [req.apiTenant!.id, after, limit + 1],
  );
  res.json({ object: 'list', has_more: rows.length > limit, data: await Promise.all(rows.slice(0, limit).map(customerJson)) });
});

apiRouter.get('/customers/:externalId', async (req, res) => {
  res.json(await customerJson(await customer(req)));
});

// A one-time link the bank sends to its customer (in its own app, SMS or email) to set a password.
// This is the only way a record created over the API gets an app login: sign-up never claims one.
apiRouter.post('/customers/:externalId/activation-link', async (req, res) => {
  const u = await customer(req);
  if (u.password_hash) throw new AppError(409, 'already_activated', 'This customer already has an app login');
  const days = 7;
  const url = await createResetLink(u.id, null, days);
  await audit(req.apiTenant!.id, u.id, 'api', 'customer.activation_link', {});
  res.status(201).json({ object: 'activation_link', url, expires_at: new Date(Date.now() + days * 86400_000).toISOString() });
});

// ---------------- Transactions ----------------

apiRouter.post('/customers/:externalId/transactions', async (req, res) => {
  const u = await customer(req);
  const list = Array.isArray(req.body.transactions) ? req.body.transactions : req.body.id ? [req.body] : null;
  if (!list) throw badRequest('Send {"transactions": [...]} or a single transaction object', 'invalid_body');
  const items: IncomingTxn[] = list.map((t: any, i: number) => {
    const id = String(t.id || '').trim();
    if (!/^[A-Za-z0-9._:-]{1,100}$/.test(id)) throw badRequest(`transactions[${i}].id is required and must be your unique transaction id`, 'invalid_transaction');
    if (t.currency && String(t.currency).toUpperCase() !== 'TRY') throw badRequest(`transactions[${i}].currency must be TRY`, 'unsupported_currency');
    const when = new Date(t.occurred_at || Date.now());
    if (isNaN(when.getTime()) || when.getTime() > Date.now() + 5 * 60_000) throw badRequest(`transactions[${i}].occurred_at must be an ISO 8601 time, not in the future`, 'invalid_transaction');
    const merchant = String(t.merchant || t.description || '').trim();
    if (!merchant) throw badRequest(`transactions[${i}].merchant is required`, 'invalid_transaction');
    return { id, amountKurus: kurus(t.amount, `transactions[${i}].amount`), merchant, category: t.category ? String(t.category).slice(0, 30) : undefined, occurredAt: when };
  });
  const r = await importTransactions(req.apiTenant!.id, u.id, items, 'api', 'api');
  res.status(201).json({ object: 'transaction_import', ...r });
});

apiRouter.get('/customers/:externalId/transactions', async (req, res) => {
  const u = await customer(req);
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const rows = await q(
    `SELECT t.external_id AS id, t.amount_kurus, t.merchant, t.category, t.occurred_at, t.origin,
            COALESCE((SELECT SUM(c.amount_kurus) FROM contributions c WHERE c.transaction_id=t.id AND c.status<>'cancelled'),0)::bigint AS roundup
       FROM transactions t WHERE t.user_id=$1 ORDER BY t.occurred_at DESC LIMIT $2`,
    [u.id, limit],
  );
  res.json({ object: 'list', data: rows.map((r: any) => ({ object: 'transaction', id: r.id, amount: money(r.amount_kurus / 100), merchant: r.merchant, category: r.category, occurred_at: r.occurred_at, origin: r.origin, roundup: money(Number(r.roundup) / 100) })) });
});

// ---------------- Money movement ----------------

apiRouter.post('/customers/:externalId/deposits', async (req, res) => {
  const u = await customer(req);
  const amount = parseApiAmount(req.body.amount ?? '');
  if (amount === null) throw badRequest('amount is required', 'invalid_amount');
  const r = await deposit(u.id, req.body.asset ?? 'TRY', amount, 'api');
  res.status(201).json(opJson((await q('SELECT * FROM operations WHERE id=$1', [r.id]))[0]));
});

apiRouter.post('/customers/:externalId/withdrawals', async (req, res) => {
  const u = await customer(req);
  const amount = parseApiAmount(req.body.amount ?? '');
  if (amount === null) throw badRequest('amount is required', 'invalid_amount');
  const r = await withdraw(u.id, req.body.asset ?? 'TRY', amount, 'api');
  res.status(201).json(opJson((await q('SELECT * FROM operations WHERE id=$1', [r.id]))[0]));
});

apiRouter.post('/customers/:externalId/conversions', async (req, res) => {
  const u = await customer(req);
  const { from, to } = req.body;
  if (!isAsset(from) || !isAsset(to)) throw badRequest('from and to must be one of TRY, USD, XAU, USDC, BENJI', 'invalid_asset');
  const amount = parseApiAmount(req.body.amount ?? '');
  if (amount === null) throw badRequest('amount is required, in units of the from asset', 'invalid_amount');
  const r = await convert(u.id, from, to, amount, 'api');
  res.status(201).json(opJson((await q('SELECT * FROM operations WHERE id=$1', [r.id]))[0]));
});

apiRouter.get('/customers/:externalId/operations', async (req, res) => {
  const u = await customer(req);
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const rows = await q(`SELECT * FROM operations WHERE user_id=$1 ORDER BY created_at DESC LIMIT $2`, [u.id, limit]);
  res.json({ object: 'list', data: rows.map(opJson) });
});

// ---------------- Rules ----------------

apiRouter.get('/customers/:externalId/rules', async (req, res) => {
  const u = await customer(req);
  res.json({ object: 'list', data: (await listRules(u.id)).map(publicRule) });
});

apiRouter.post('/customers/:externalId/rules', async (req, res) => {
  const u = await customer(req);
  res.status(201).json(publicRule(await createRule(u.id, ruleBody(req.body), 'api')));
});

apiRouter.get('/customers/:externalId/rules/:ruleId', async (req, res) => {
  const u = await customer(req);
  res.json(publicRule(await getRule(u.id, String(req.params.ruleId))));
});

apiRouter.patch('/customers/:externalId/rules/:ruleId', async (req, res) => {
  const u = await customer(req);
  res.json(publicRule(await updateRule(u.id, String(req.params.ruleId), ruleBody(req.body), 'api')));
});

apiRouter.delete('/customers/:externalId/rules/:ruleId', async (req, res) => {
  const u = await customer(req);
  await deleteRule(u.id, String(req.params.ruleId), 'api');
  res.status(204).end();
});

// ---------------- Webhooks ----------------

apiRouter.post('/webhooks/test', async (req, res) => {
  const eventId = await emit(req.apiTenant!.id, 'test.ping', { message: 'Hello from Ginplach', sent_by_key: req.apiKeyId });
  const n = await q(`SELECT COUNT(*)::int AS n FROM webhook_deliveries WHERE event_id=$1`, [eventId]);
  res.status(202).json({ object: 'event', id: eventId, type: 'test.ping', queued_deliveries: n[0].n });
});

// ---------------- Errors ----------------

apiRouter.use((req, _res, next) => next(new AppError(404, 'not_found', `No route ${req.method} ${req.baseUrl}${req.path}`)));

apiRouter.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof AppError) return res.status(err.status).json({ error: { code: err.code, message: err.message } });
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'invalid_json', message: 'Request body is not valid JSON' } });
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: { code: 'too_large', message: 'Request body is over 1 MB' } });
  console.error(err);
  res.status(500).json({ error: { code: 'server_error', message: 'Something went wrong on our side' } });
});
