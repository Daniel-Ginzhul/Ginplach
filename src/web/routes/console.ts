import { Router, Request, Response } from 'express';
import { config } from '../../config';
import { q, tx } from '../../db/pool';
import { ALL_ASSETS, Asset, ASSETS, SAVE_ASSETS } from '../../lib/assets';
import { AppError, badRequest, notFound } from '../../lib/errors';
import { ago, dateTime, fullDate, lira, num, parseLiraToKurus, tryValue, units } from '../../lib/format';
import { html, raw, SafeHtml } from '../../lib/html';
import { sha256, token, uuid } from '../../lib/security';
import { audit } from '../../services/audit';
import { priceBook, tryPer } from '../../services/prices';
import { listRules } from '../../services/savings';
import { clearTenantCache, contrast, createTenant, getTenant, updateBrand, updateSettings } from '../../services/tenants';
import { cleanEmail, createResetLink } from '../../services/users';
import { balances } from '../../services/wallet';
import { emit, EVENT_TYPES, newWebhookSecret, retryNow, validateWebhookUrl } from '../../services/webhooks';
import { flashRedirect, requireOperator, requirePartner } from '../session';
import { csrf, empty, field, lineChart, pager, postButton } from '../views/components';
import { layout } from '../views/layout';

export const consoleRouter = Router();
consoleRouter.use(requirePartner);

const page = (req: Request, title: string, body: SafeHtml, active: string) => layout(req, { title, body, nav: 'console', active, wide: true });

async function act(req: Request, res: Response, back: string, fn: () => Promise<string | { text: string; secret?: string }>) {
  try {
    const r = await fn();
    const m = typeof r === 'string' ? { text: r } : r;
    await flashRedirect(req, res, back, 'ok', m.text, m.secret);
  } catch (e) {
    if (e instanceof AppError && e.status < 500) return flashRedirect(req, res, back, 'error', e.message);
    throw e;
  }
}

const tid = (req: Request) => req.user!.tenant_id;

// ---------------- Overview ----------------

consoleRouter.get('/', async (req, res) => {
  const t = tid(req);
  const [counts, held, volume, daily, fees, log, book] = await Promise.all([
    q(`SELECT COUNT(*)::int AS customers, COUNT(*) FILTER (WHERE password_hash IS NOT NULL)::int AS with_login,
              COUNT(*) FILTER (WHERE created_at > now() - interval '30 days')::int AS new30
         FROM users WHERE tenant_id=$1 AND role='customer'`, [t]),
    q(`SELECT l.asset, SUM(l.units) AS units FROM ledger_entries l JOIN users u ON u.id=l.user_id WHERE u.tenant_id=$1 GROUP BY l.asset`, [t]),
    q(`SELECT o.type, COUNT(*)::int AS n, SUM(CASE WHEN o.from_asset='TRY' THEN o.from_units ELSE 0 END) AS lira
         FROM operations o JOIN users u ON u.id=o.user_id WHERE u.tenant_id=$1 AND o.created_at > now() - interval '30 days' GROUP BY o.type`, [t]),
    q(`SELECT to_char(date_trunc('day', o.created_at AT TIME ZONE 'Europe/Istanbul'),'YYYY-MM-DD') AS day, COUNT(*)::int AS n
         FROM operations o JOIN users u ON u.id=o.user_id WHERE u.tenant_id=$1 AND o.type IN ('auto_save','conversion') AND o.created_at > now() - interval '30 days'
        GROUP BY 1 ORDER BY 1`, [t]),
    q(`SELECT o.from_asset, SUM(o.fee_units) AS fee FROM operations o JOIN users u ON u.id=o.user_id WHERE u.tenant_id=$1 AND o.from_asset IS NOT NULL AND o.created_at > now() - interval '30 days' GROUP BY 1`, [t]),
    q(`SELECT * FROM audit_log WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 8`, [t]),
    priceBook(),
  ]);
  const c = counts[0];
  const heldOf = (a: Asset) => Number(held.find((h: any) => h.asset === a)?.units || 0);
  const aum = ALL_ASSETS.reduce((s, a) => s + heldOf(a) * tryPer(book, a), 0);
  const vol = (type: string) => volume.find((v: any) => v.type === type) || { n: 0, lira: 0 };
  const feeTry = fees.reduce((s: number, f: any) => s + Number(f.fee) * tryPer(book, f.from_asset), 0);
  const days: number[] = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10);
    days.push(Number(daily.find((x: any) => x.day === d)?.n || 0));
  }
  const body = html`
  <h1>${req.tenant.name}</h1>
  <p class="lede">Last 30 days. Values at the latest prices.</p>
  <section class="kpis">
    <div><span class="label">Customers</span><span class="kpi">${num(c.customers, 0)}</span><span class="hint">${c.new30} new · ${c.with_login} use the app</span></div>
    <div><span class="label">Held for customers</span><span class="kpi">${tryValue(aum)}</span><span class="hint">${units('XAU', heldOf('XAU'))} gold</span></div>
    <div><span class="label">Automatic saves</span><span class="kpi">${num(vol('auto_save').n, 0)}</span><span class="hint">${tryValue(Number(vol('auto_save').lira || 0))} saved</span></div>
    <div><span class="label">Spread earned</span><span class="kpi">${tryValue(feeTry)}</span><span class="hint">at ${num(req.tenant.spread_bps / 100, 2)}% per conversion</span></div>
  </section>
  <div class="split">
    <section class="panel">
      <h2 class="section-title">Saves and conversions per day</h2>
      ${days.some((d) => d) ? lineChart(days, { label: 'Daily saves and conversions', h: 90 }) : html`<p class="hint">Activity will chart here once customers start saving.</p>`}
    </section>
    <section class="panel">
      <h2 class="section-title">Holdings</h2>
      <dl class="holdings">${ALL_ASSETS.map((a) => html`<div><dt>${ASSETS[a].name}</dt><dd class="fig">${units(a, heldOf(a))}</dd></div>`)}</dl>
    </section>
  </div>
  <section class="ledger">
    <div class="section-head"><h2 class="section-title">Latest activity</h2><a class="link" href="/console/log">Audit log</a></div>
    ${log.length ? log.map(logRow) : html`<p class="hint">Nothing yet.</p>`}
  </section>
  ${c.customers === 0
    ? html`<section class="panel callout"><h2>Getting started</h2><ol class="checklist">
        <li><a href="/console/brand">Put your name, colours and logo on the app</a></li>
        <li><a href="/console/developers">Create an API key and add a webhook endpoint</a></li>
        <li>Send customers and card transactions to the API (<a href="/docs">reference</a>)</li>
        <li>Share your app link: <code>${config.appUrl}/b/${req.tenant.slug}</code></li>
      </ol></section>`
    : ''}`;
  res.send(page(req, 'Overview', body, '/console'));
});

function logRow(l: any): SafeHtml {
  return html`<div class="row"><span class="row-main"><span class="row-title">${l.action.replace(/[._]/g, ' ')}</span><span class="row-sub">${l.actor} · ${dateTime(l.created_at)}</span></span><span class="row-sub mono">${Object.entries(l.detail || {}).slice(0, 3).map(([k, v]) => `${k}: ${v}`).join(' · ')}</span></div>`;
}

// ---------------- Customers ----------------

consoleRouter.get('/customers', async (req, res) => {
  const term = String(req.query.q || '').trim().slice(0, 80);
  const pageNo = Math.max(1, Number(req.query.page) || 1);
  const rows = await q(
    `SELECT u.id, u.email, u.full_name, u.external_ref, u.created_at, u.password_hash IS NOT NULL AS has_login, u.last_login_at,
            (SELECT COUNT(*) FROM savings_rules r WHERE r.user_id=u.id AND r.status='active')::int AS rules
       FROM users u WHERE u.tenant_id=$1 AND u.role='customer'
        AND ($2 = '' OR u.email ILIKE '%'||$2||'%' OR u.full_name ILIKE '%'||$2||'%' OR u.external_ref ILIKE '%'||$2||'%')
      ORDER BY u.created_at DESC LIMIT 51 OFFSET $3`,
    [tid(req), term, (pageNo - 1) * 50],
  );
  const body = html`
  <h1>Customers</h1>
  <form class="search" method="get"><input name="q" value="${term}" placeholder="Search by name, email or your customer id" aria-label="Search"><button class="btn small">Search</button></form>
  <section class="ledger">
    ${rows.length
      ? html`<table class="table"><thead><tr><th>Name</th><th>Email</th><th>Your id</th><th>Rules</th><th>App</th><th>Joined</th></tr></thead><tbody>
          ${rows.slice(0, 50).map((r: any) => html`<tr><td><a href="/console/customers/${r.id}">${r.full_name || '—'}</a></td><td>${r.email}</td><td class="mono">${r.external_ref || '—'}</td><td>${r.rules}</td><td>${r.has_login ? (r.last_login_at ? ago(r.last_login_at) : 'yes') : 'not yet'}</td><td>${fullDate(r.created_at)}</td></tr>`)}
        </tbody></table>`
      : empty(term ? 'No matches' : 'No customers yet', term ? 'Try another search.' : 'Customers appear when they sign up in your app or you add them with POST /customers.')}
    ${pager('/console/customers', pageNo, rows.length > 50, term ? `&q=${encodeURIComponent(term)}` : '')}
  </section>`;
  res.send(page(req, 'Customers', body, '/console/customers'));
});

async function tenantCustomer(req: Request) {
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Customer not found');
  const u = (await q(`SELECT * FROM users WHERE id=$1 AND tenant_id=$2 AND role='customer'`, [id, tid(req)]))[0];
  if (!u) throw notFound('Customer not found');
  return u;
}

consoleRouter.get('/customers/:id', async (req, res) => {
  const u = await tenantCustomer(req);
  const [b, book, rules, ops] = await Promise.all([balances(u.id), priceBook(), listRules(u.id), q(`SELECT * FROM operations WHERE user_id=$1 ORDER BY created_at DESC LIMIT 15`, [u.id])]);
  const body = html`
  <a class="back" href="/console/customers">← Customers</a>
  <h1>${u.full_name || u.email}</h1>
  <p class="lede">${u.email}${u.external_ref ? html` · your id <code>${u.external_ref}</code>` : ''} · joined ${fullDate(u.created_at)}</p>
  <section class="kpis">${ALL_ASSETS.filter((a) => b[a] || a === 'TRY').map((a) => html`<div><span class="label">${ASSETS[a].name}</span><span class="kpi">${units(a, b[a])}</span><span class="hint">${a === 'TRY' ? '' : tryValue(b[a] * tryPer(book, a))}</span></div>`)}</section>
  <div class="split">
    <section class="panel">
      <h2 class="section-title">Rules</h2>
      ${rules.length ? rules.map((r) => html`<p>${r.kind === 'roundup' ? `Round-ups to ${lira(r.round_to_kurus!)} ×${r.multiplier}` : `${lira(r.amount_kurus!)} ${r.frequency}`} → ${ASSETS[r.asset].short} <span class="tag">${r.status}</span></p>`) : html`<p class="hint">No rules.</p>`}
    </section>
    <section class="panel">
      <h2 class="section-title">Account access</h2>
      <p class="hint">${u.password_hash ? 'Has an app login.' : 'Has not set a password yet.'} A one-time link lets the customer set a new password. Send it through your own secure channel; it works for 48 hours.</p>
      ${postButton(req, `/console/customers/${u.id}/reset-link`, 'Create password link', { cls: 'btn ghost' })}
    </section>
  </div>
  <section class="ledger">
    <h2 class="section-title">Recent operations</h2>
    ${ops.length ? html`<table class="table"><thead><tr><th>When</th><th>Type</th><th>From</th><th>To</th><th>Source</th></tr></thead><tbody>${ops.map((o: any) => html`<tr><td>${dateTime(o.created_at)}</td><td>${o.type.replace('_', ' ')}</td><td>${o.from_asset ? units(o.from_asset, o.from_units) : '—'}</td><td>${o.to_asset ? units(o.to_asset, o.to_units) : '—'}</td><td>${o.source}</td></tr>`)}</tbody></table>` : html`<p class="hint">None yet.</p>`}
  </section>`;
  res.send(page(req, 'Customer', body, '/console/customers'));
});

consoleRouter.post('/customers/:id/reset-link', (req, res) =>
  act(req, res, `/console/customers/${req.params.id}`, async () => {
    const u = await tenantCustomer(req);
    const link = await createResetLink(u.id, req.user!.id, 2);
    await audit(tid(req), u.id, 'partner', 'password.link_created', { by: req.user!.email });
    return { text: `Password link for ${u.email}:`, secret: link };
  }),
);

// ---------------- Brand ----------------

consoleRouter.get('/brand', async (req, res) => {
  const t = req.tenant;
  const body = html`
  <h1>Brand</h1>
  <p class="lede">Customers see your name, colours and logo everywhere, including the installed phone app and its icon.</p>
  <div class="split brand-split">
    <form method="post" action="/console/brand" class="form" id="brand-form">
      ${csrf(req)}
      ${field('App name', html`<input name="name" value="${t.name}" required maxlength="40">`)}
      ${field('Tagline', html`<input name="tagline" value="${t.tagline}" maxlength="80">`)}
      ${field('Logo URL (optional)', html`<input name="logo_url" value="${t.logo_url || ''}" placeholder="https://yourbank.com/logo.svg">`, 'A wide logo on a transparent background works best. Leave empty to use the name.')}
      <div class="three-col">
        ${field('Accent', html`<input type="color" name="color_primary" value="${t.color_primary}" data-var="--brand">`)}
        ${field('Text', html`<input type="color" name="color_ink" value="${t.color_ink}" data-var="--ink">`)}
        ${field('Background', html`<input type="color" name="color_paper" value="${t.color_paper}" data-var="--paper">`)}
      </div>
      <p class="hint" id="contrast">Text contrast ${num(contrast(t.color_ink, t.color_paper), 1)}:1</p>
      ${field('Support email', html`<input type="email" name="support_email" value="${t.support_email || ''}">`, 'Shown on the login help page.')}
      <button class="btn">Save brand</button>
    </form>
    <div class="phone-preview" id="preview" aria-label="Preview">
      <div class="pp-top"><span class="pp-name" data-bind="name">${t.name}</span></div>
      <p class="pp-eyebrow">Everything you hold</p>
      <p class="pp-big">₺12.430,55</p>
      <span class="pp-btn">Move money</span>
      <div class="pp-row"><span>Gold</span><span>4,2183 g</span></div>
      <div class="pp-row"><span>US dollar</span><span>$120,00</span></div>
      <p class="pp-tag" data-bind="tagline">${t.tagline}</p>
    </div>
  </div>
  <section class="panel">
    <h2>Your app link</h2>
    <p>Customers open <a href="/b/${t.slug}"><code>${config.appUrl}/b/${t.slug}</code></a>${t.custom_domain ? html` or <code>https://${t.custom_domain}</code>` : ''}, then install it from the browser. Point a custom domain at this service under Settings.</p>
  </section>`;
  res.send(page(req, 'Brand', body, '/console/brand'));
});

consoleRouter.post('/brand', (req, res) =>
  act(req, res, '/console/brand', async () => {
    await updateBrand(tid(req), req.body);
    await audit(tid(req), req.user!.id, 'partner', 'brand.updated', { name: req.body.name });
    return 'Brand saved. Installed apps pick it up next time they open.';
  }),
);

// ---------------- Developers ----------------

consoleRouter.get('/developers', async (req, res) => {
  const t = tid(req);
  const [keys, endpoints, deliveries] = await Promise.all([
    q(`SELECT * FROM api_keys WHERE tenant_id=$1 ORDER BY revoked_at NULLS FIRST, created_at DESC`, [t]),
    q(`SELECT * FROM webhook_endpoints WHERE tenant_id=$1 ORDER BY created_at`, [t]),
    q(`SELECT d.*, e.url FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id=d.endpoint_id WHERE d.tenant_id=$1 ORDER BY d.created_at DESC LIMIT 25`, [t]),
  ]);
  const body = html`
  <h1>Developers</h1>
  <p class="lede">Connect ${req.tenant.name}'s systems. Full reference in the <a href="/docs">API docs</a>, or import <a href="/api/openapi.json">the OpenAPI file</a> into Postman.</p>

  <section class="panel">
    <div class="section-head"><h2>API keys</h2></div>
    ${keys.length
      ? html`<table class="table"><thead><tr><th>Name</th><th>Key</th><th>Created</th><th>Last used</th><th></th></tr></thead><tbody>
        ${keys.map((k: any) => html`<tr class="${k.revoked_at ? 'muted' : ''}"><td>${k.name}</td><td class="mono">${k.prefix}…</td><td>${fullDate(k.created_at)}</td><td>${k.revoked_at ? 'revoked' : k.last_used_at ? ago(k.last_used_at) : 'never'}</td>
          <td>${k.revoked_at ? '' : postButton(req, `/console/developers/keys/${k.id}/revoke`, 'Revoke', { confirm: 'Revoke this key? Anything using it stops working immediately.' })}</td></tr>`)}
      </tbody></table>`
      : html`<p class="hint">No keys yet.</p>`}
    <form method="post" action="/console/developers/keys" class="form inline-form">${csrf(req)}
      <input name="name" placeholder="Key name, e.g. Core banking production" required maxlength="60" aria-label="Key name">
      <button class="btn small">Create key</button>
    </form>
  </section>

  <section class="panel">
    <h2>Webhook endpoints</h2>
    ${endpoints.length
      ? endpoints.map((e: any) => html`<div class="endpoint-row">
          <div><code>${e.url}</code> <span class="tag ${e.status === 'active' ? 'ok' : ''}">${e.status}</span><p class="hint">${e.events.includes('*') ? 'All events' : e.events.join(', ')}</p></div>
          <div class="row-actions">
            ${postButton(req, `/console/developers/endpoints/${e.id}/test`, 'Send test')}
            ${postButton(req, `/console/developers/endpoints/${e.id}/rotate`, 'Rotate secret', { confirm: 'Rotate the signing secret? Update your receiver with the new one.' })}
            ${postButton(req, `/console/developers/endpoints/${e.id}/toggle`, e.status === 'active' ? 'Disable' : 'Enable')}
            ${postButton(req, `/console/developers/endpoints/${e.id}/delete`, 'Delete', { confirm: 'Delete this endpoint and its delivery history?' })}
          </div>
        </div>`)
      : html`<p class="hint">Add a URL and we'll POST signed events to it.</p>`}
    <form method="post" action="/console/developers/endpoints" class="form">${csrf(req)}
      ${field('Endpoint URL', html`<input name="url" required placeholder="https://api.yourbank.com/ginplach/events" inputmode="url">`)}
      <fieldset class="events-pick"><legend class="label">Events</legend>
        <label class="check"><input type="checkbox" name="events" value="*" checked> All events</label>
        ${EVENT_TYPES.map((e) => html`<label class="check"><input type="checkbox" name="events" value="${e}"> <code>${e}</code></label>`)}
      </fieldset>
      <button class="btn small">Add endpoint</button>
    </form>
  </section>

  <section class="ledger">
    <h2 class="section-title">Recent deliveries</h2>
    ${deliveries.length
      ? html`<table class="table"><thead><tr><th>Event</th><th>Endpoint</th><th>Status</th><th>Tries</th><th>When</th><th></th></tr></thead><tbody>
        ${deliveries.map((d: any) => html`<tr><td class="mono">${d.event_type}</td><td class="mono truncate">${d.url}</td>
          <td><span class="tag ${d.status === 'delivered' ? 'ok' : d.status === 'failed' ? 'bad' : ''}">${d.status}</span>${d.last_error ? html` <span class="hint">${d.last_error}</span>` : ''}</td>
          <td>${d.attempts}</td><td>${ago(d.created_at)}</td><td>${d.status !== 'delivered' ? postButton(req, `/console/developers/deliveries/${d.id}/retry`, 'Retry now') : ''}</td></tr>`)}
      </tbody></table>`
      : html`<p class="hint">Deliveries show here as events happen.</p>`}
  </section>`;
  res.send(page(req, 'Developers', body, '/console/developers'));
});

consoleRouter.post('/developers/keys', (req, res) =>
  act(req, res, '/console/developers', async () => {
    const name = String(req.body.name || '').trim().slice(0, 60);
    if (!name) throw badRequest('Name the key so you know where it is used');
    const key = 'gp_sk_' + token(32);
    await q(`INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash) VALUES ($1,$2,$3,$4,$5)`, [uuid(), tid(req), name, key.slice(0, 12), sha256(key)]);
    await audit(tid(req), req.user!.id, 'partner', 'api_key.created', { name });
    return { text: `Key "${name}" created.`, secret: key };
  }),
);

const idParam = (req: Request) => {
  const id = String(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound();
  return id;
};

consoleRouter.post('/developers/keys/:id/revoke', (req, res) =>
  act(req, res, '/console/developers', async () => {
    const r = await q(`UPDATE api_keys SET revoked_at=now() WHERE id=$1 AND tenant_id=$2 AND revoked_at IS NULL RETURNING name`, [idParam(req), tid(req)]);
    if (!r[0]) throw notFound('Key not found');
    await audit(tid(req), req.user!.id, 'partner', 'api_key.revoked', { name: r[0].name });
    return 'Key revoked.';
  }),
);

consoleRouter.post('/developers/endpoints', (req, res) =>
  act(req, res, '/console/developers', async () => {
    let url: string;
    try {
      url = validateWebhookUrl(String(req.body.url || ''));
    } catch (e: any) {
      throw badRequest(e.message);
    }
    const picked = ([] as string[]).concat(req.body.events || []);
    const events = picked.includes('*') || !picked.length ? ['*'] : picked.filter((e) => (EVENT_TYPES as readonly string[]).includes(e));
    const count = await q(`SELECT COUNT(*)::int AS n FROM webhook_endpoints WHERE tenant_id=$1`, [tid(req)]);
    if (count[0].n >= 10) throw badRequest('You can have up to 10 endpoints');
    const secret = newWebhookSecret();
    await q(`INSERT INTO webhook_endpoints (id, tenant_id, url, secret, events) VALUES ($1,$2,$3,$4,$5)`, [uuid(), tid(req), url, secret, events]);
    await audit(tid(req), req.user!.id, 'partner', 'webhook.created', { url });
    return { text: 'Endpoint added. Use this secret to verify the Ginplach-Signature header:', secret };
  }),
);

async function endpointOf(req: Request) {
  const e = (await q(`SELECT * FROM webhook_endpoints WHERE id=$1 AND tenant_id=$2`, [idParam(req), tid(req)]))[0];
  if (!e) throw notFound('Endpoint not found');
  return e;
}

consoleRouter.post('/developers/endpoints/:id/test', (req, res) =>
  act(req, res, '/console/developers', async () => {
    const e = await endpointOf(req);
    if (e.status !== 'active') throw badRequest('Enable the endpoint first');
    const eventId = uuid();
    const payload = { id: eventId, type: 'test.ping', created: new Date().toISOString(), data: { message: 'Hello from Ginplach' } };
    const d = uuid();
    await q(`INSERT INTO webhook_deliveries (id, tenant_id, endpoint_id, event_id, event_type, payload) VALUES ($1,$2,$3,$4,'test.ping',$5)`, [d, tid(req), e.id, eventId, JSON.stringify(payload)]);
    const ok = await retryNow(tid(req), d);
    if (!ok) {
      const r = (await q(`SELECT last_error FROM webhook_deliveries WHERE id=$1`, [d]))[0];
      throw badRequest(`Test failed: ${r?.last_error || 'no answer'}. We'll keep retrying it.`);
    }
    return 'Test delivered.';
  }),
);

consoleRouter.post('/developers/endpoints/:id/rotate', (req, res) =>
  act(req, res, '/console/developers', async () => {
    const e = await endpointOf(req);
    const secret = newWebhookSecret();
    await q(`UPDATE webhook_endpoints SET secret=$2 WHERE id=$1`, [e.id, secret]);
    await audit(tid(req), req.user!.id, 'partner', 'webhook.secret_rotated', { url: e.url });
    return { text: 'New signing secret:', secret };
  }),
);

consoleRouter.post('/developers/endpoints/:id/toggle', (req, res) =>
  act(req, res, '/console/developers', async () => {
    const e = await endpointOf(req);
    const status = e.status === 'active' ? 'disabled' : 'active';
    await q(`UPDATE webhook_endpoints SET status=$2 WHERE id=$1`, [e.id, status]);
    return status === 'active' ? 'Endpoint enabled.' : 'Endpoint disabled. Events are not queued for it until you enable it again.';
  }),
);

consoleRouter.post('/developers/endpoints/:id/delete', (req, res) =>
  act(req, res, '/console/developers', async () => {
    const e = await endpointOf(req);
    await q(`DELETE FROM webhook_endpoints WHERE id=$1`, [e.id]);
    await audit(tid(req), req.user!.id, 'partner', 'webhook.deleted', { url: e.url });
    return 'Endpoint deleted.';
  }),
);

consoleRouter.post('/developers/deliveries/:id/retry', (req, res) =>
  act(req, res, '/console/developers', async () => {
    const ok = await retryNow(tid(req), idParam(req));
    if (!ok) throw badRequest('Still failing. See the error next to the delivery.');
    return 'Delivered.';
  }),
);

// ---------------- Settings ----------------

consoleRouter.get('/settings', async (req, res) => {
  const t = req.tenant;
  const body = html`
  <h1>Settings</h1>
  <form method="post" action="/console/settings" class="form">
    ${csrf(req)}
    <section class="panel">
      <h2>Savings</h2>
      <fieldset class="events-pick"><legend class="label">Destinations offered to customers</legend>
        ${SAVE_ASSETS.map((a) => html`<label class="check"><input type="checkbox" name="assets" value="${a}" ${t.assets_enabled.includes(a) ? raw('checked') : ''}> ${ASSETS[a].name}</label>`)}
      </fieldset>
      <div class="two">
        ${field('Minimum batch', html`<input name="min_batch" inputmode="decimal" value="${String(t.min_purchase_kurus / 100)}">`, 'Round-ups are gathered until they reach this amount, then bought in one go.')}
        ${field('Default round-up', html`<select name="default_round_to">${[100, 500, 1000, 5000].map((v) => html`<option value="${v}" ${t.default_round_to === v ? raw('selected') : ''}>${lira(v)}</option>`)}</select>`)}
      </div>
      ${field('Spread per conversion (basis points)', html`<input name="spread_bps" inputmode="numeric" value="${String(t.spread_bps)}">`, '50 = 0,50%. This is your revenue on every conversion.')}
    </section>
    <section class="panel">
      <h2>Hosting</h2>
      ${field('Custom domain', html`<input name="custom_domain" value="${t.custom_domain || ''}" placeholder="save.yourbank.com.tr">`, 'Point a CNAME at this service and add the domain in Render. Visitors on that domain see your brand automatically.')}
      ${field('Data region', html`<input name="data_region" value="${t.data_region}">`, 'Where this deployment stores customer data. Under Turkish rules (BDDK, KVKK) customer banking data must be kept in Turkey; run Ginplach on a Turkish host before going live.')}
    </section>
    <button class="btn">Save settings</button>
  </form>`;
  res.send(page(req, 'Settings', body, '/console/settings'));
});

consoleRouter.post('/settings', (req, res) =>
  act(req, res, '/console/settings', async () => {
    await updateSettings(tid(req), {
      min_purchase_kurus: parseLiraToKurus(req.body.min_batch) ?? 0,
      spread_bps: Number(req.body.spread_bps),
      default_round_to: Number(req.body.default_round_to),
      assets_enabled: ([] as string[]).concat(req.body.assets || []),
      custom_domain: req.body.custom_domain,
      data_region: req.body.data_region,
    });
    await audit(tid(req), req.user!.id, 'partner', 'settings.updated', { spread_bps: Number(req.body.spread_bps) });
    return 'Settings saved.';
  }),
);

// ---------------- Audit log ----------------

consoleRouter.get('/log', async (req, res) => {
  const pageNo = Math.max(1, Number(req.query.page) || 1);
  const rows = await q(`SELECT * FROM audit_log WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 51 OFFSET $2`, [tid(req), (pageNo - 1) * 50]);
  const body = html`<h1>Audit log</h1><p class="lede">Every change made by customers, your staff, the API and the system.</p>
  <section class="ledger">${rows.length ? rows.slice(0, 50).map(logRow) : html`<p class="hint">Empty.</p>`}${pager('/console/log', pageNo, rows.length > 50)}</section>`;
  res.send(page(req, 'Audit log', body, '/console/log'));
});

// ---------------- Banks (operator only) ----------------

consoleRouter.get('/banks', requireOperator, async (req, res) => {
  const rows = await q(
    `SELECT t.*, (SELECT COUNT(*) FROM users u WHERE u.tenant_id=t.id AND u.role='customer')::int AS customers,
            (SELECT string_agg(email, ', ') FROM users u WHERE u.tenant_id=t.id AND u.role='partner_admin') AS admins
       FROM tenants t ORDER BY t.is_platform DESC, t.created_at`,
  );
  const body = html`
  <h1>Partner banks</h1>
  <p class="lede">Each bank gets its own brand, customers, API keys and console.</p>
  <section class="ledger">
    <table class="table"><thead><tr><th>Bank</th><th>App link</th><th>Customers</th><th>Admins</th><th>Status</th><th></th></tr></thead><tbody>
    ${rows.map((t: any) => html`<tr><td>${t.name}${t.is_platform ? html` <span class="tag">house brand</span>` : ''}</td><td class="mono"><a href="/b/${t.slug}">/b/${t.slug}</a></td><td>${t.customers}</td><td class="truncate">${t.admins || '—'}</td>
      <td><span class="tag ${t.status === 'active' ? 'ok' : 'bad'}">${t.status}</span></td>
      <td>${t.is_platform ? '' : postButton(req, `/console/banks/${t.id}/toggle`, t.status === 'active' ? 'Suspend' : 'Reactivate', { confirm: t.status === 'active' ? 'Suspend this bank? Its API keys stop working and sign-ups close.' : undefined })}</td></tr>`)}
    </tbody></table>
  </section>
  <section class="panel">
    <h2>Add a bank</h2>
    <form method="post" action="/console/banks" class="form">${csrf(req)}
      <div class="two">
        ${field('Bank or fintech name', html`<input name="name" required maxlength="40">`)}
        ${field('Short name for links', html`<input name="slug" required pattern="[a-z0-9-]{3,40}" placeholder="kuzeybank">`, 'Lowercase letters, numbers and dashes.')}
      </div>
      ${field('First admin email', html`<input type="email" name="admin_email" required>`, 'They get a one-time link to set a password and open the console.')}
      <button class="btn">Create bank</button>
    </form>
  </section>`;
  res.send(page(req, 'Banks', body, '/console/banks'));
});

consoleRouter.post('/banks', requireOperator, (req, res) =>
  act(req, res, '/console/banks', async () => {
    const email = cleanEmail(req.body.admin_email);
    const t = await createTenant(String(req.body.slug || ''), String(req.body.name || ''));
    const adminId = uuid();
    await tx(async (c) => {
      await c.query(`INSERT INTO users (id, tenant_id, email, role) VALUES ($1,$2,$3,'partner_admin')`, [adminId, t.id, email]);
      await audit(t.id, adminId, 'operator', 'tenant.created', { by: req.user!.email }, c);
    });
    const link = await createResetLink(adminId, req.user!.id, 7);
    return { text: `${t.name} created. Send this setup link to ${email} (valid 7 days):`, secret: link };
  }),
);

consoleRouter.post('/banks/:id/toggle', requireOperator, (req, res) =>
  act(req, res, '/console/banks', async () => {
    const t = await getTenant(idParam(req));
    if (!t || t.is_platform) throw notFound();
    const status = t.status === 'active' ? 'suspended' : 'active';
    await q(`UPDATE tenants SET status=$2, updated_at=now() WHERE id=$1`, [t.id, status]);
    clearTenantCache();
    // Suspending ends every session of the bank's staff and customers.
    if (status === 'suspended') await q(`DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE tenant_id=$1 AND NOT is_operator)`, [t.id]);
    await audit(t.id, req.user!.id, 'operator', `tenant.${status}`);
    return `${t.name} is now ${status}.`;
  }),
);

export { emit };
