// End-to-end checks against a running server.
//   npm run build && npm start   (in one terminal, with a throwaway database)
//   BASE_URL=http://localhost:3000 OPERATOR_EMAIL=<ADMIN_EMAIL> npm test
// Creates its own accounts with random emails; it never touches existing customers.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const OPERATOR = process.env.OPERATOR_EMAIL;
const formBody = (fields) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) for (const x of [].concat(v)) p.append(k, x);
  return p.toString();
};
const rnd = () => crypto.randomBytes(4).toString('hex');

class Browser {
  constructor() { this.jar = new Map(); }
  cookie() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '); }
  store(res) {
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      const k = kv.slice(0, i), v = kv.slice(i + 1);
      if (/Max-Age=0/.test(c)) this.jar.delete(k); else this.jar.set(k, v);
    }
  }
  async get(path) {
    if (process.env.TRACE) console.error('GET', path);
    const res = await fetch(BASE + path, { headers: { cookie: this.cookie() }, redirect: 'manual' });
    this.store(res);
    return { res, text: await res.text() };
  }
  async csrf(path) {
    const { text } = await this.get(path);
    const m = text.match(/name="_csrf" value="([^"]+)"/);
    assert.ok(m, `no csrf token on ${path}`);
    return m[1];
  }
  async post(path, fields, from) {
    if (process.env.TRACE) console.error('POST', path);
    const _csrf = await this.csrf(from || path);
    const res = await fetch(BASE + path, {
      method: 'POST',
      headers: { cookie: this.cookie(), 'content-type': 'application/x-www-form-urlencoded' },
      body: formBody({ _csrf, ...fields }),
      redirect: 'manual',
    });
    this.store(res);
    return { res, location: res.headers.get('location'), text: await res.text() };
  }
  async follow(r) {
    return this.get(r.location);
  }
}

async function signup(email, name = 'Test Person') {
  const b = new Browser();
  const r = await b.post('/signup', { full_name: name, email, password: 'correct horse battery' });
  assert.equal(r.res.status, 303, r.text.slice(0, 300));
  assert.equal(r.location, '/app/welcome');
  return b;
}

const flashOf = (html) => (html.match(/<div class="flash (ok|error)"[^>]*><p>([^<]*)/) || [])[0] || '';

test('public pages, PWA files and docs load', async () => {
  for (const p of ['/', '/signup', '/login', '/docs', '/api/openapi.json', '/manifest.webmanifest', '/sw.js', '/icons/ginplach-192.png', '/brand/ginplach.css', '/static/css/app.css', '/healthz', '/offline']) {
    const r = await fetch(BASE + p);
    assert.equal(r.status, 200, p);
  }
  const png = Buffer.from(await (await fetch(BASE + '/icons/ginplach-512.png')).arrayBuffer());
  assert.equal(png.slice(1, 4).toString(), 'PNG');
});

test('customer: sign up, onboard, deposit, convert, rules, import, goals, export', async () => {
  const b = await signup(`cust-${rnd()}@example.com`);
  // Unfinished onboarding redirects home to welcome.
  assert.equal((await b.get('/app')).res.headers.get('location'), '/app/welcome');
  let r = await b.post('/app/welcome/asset', { asset: 'XAU' }, '/app/welcome');
  assert.equal(r.location, '/app/welcome?step=2&asset=XAU');
  r = await b.post('/app/welcome/rule', { asset: 'XAU', round_to: '500', multiplier: '2', weekly: '100', include_last_30_days: 'on' }, r.location);
  assert.equal(r.location, '/app/welcome?step=3');
  r = await b.post('/app/welcome/fund', { amount: '5000' }, '/app/welcome?step=3');
  assert.equal(r.location, '/app');
  let home = (await b.get('/app')).text;
  assert.match(home, /₺5\.000,00/);
  assert.match(flashOf(home), /test money/);

  // Convert lira to every destination.
  for (const to of ['XAU', 'USD', 'USDC', 'BENJI']) {
    r = await b.post('/app/move', { from: 'TRY', to, amount: '500' }, '/app/move');
    const page = (await b.follow(r)).text;
    assert.match(flashOf(page), /Moved/, `convert to ${to}: ${flashOf(page)}`);
  }
  // Review step renders a receipt.
  const review = await b.post('/app/move/review', { from: 'TRY', to: 'XAU', amount: '100' }, '/app/move');
  assert.match(review.text, /You get/);
  // Too much is refused with a message.
  r = await b.post('/app/move', { from: 'TRY', to: 'XAU', amount: '999999' }, '/app/move');
  assert.match(flashOf((await b.follow(r)).text), /Not enough/);
  // Live quote endpoint.
  const quote = JSON.parse((await b.get('/app/move/quote?from=TRY&to=XAU&amount=1000')).text);
  assert.equal(quote.ok, true);

  // Sell gold back.
  r = await b.post('/app/move', { from: 'XAU', to: 'TRY', amount: '0.01' }, '/app/move');
  assert.match(flashOf((await b.follow(r)).text), /Moved/);

  // Rules page lists both onboarding rules; pause, resume, skip, edit, delete.
  let save = (await b.get('/app/save')).text;
  const ids = [...save.matchAll(/href="\/app\/save\/([0-9a-f-]{36})"/g)].map((m) => m[1]);
  assert.equal(ids.length, 2);
  for (const id of ids) {
    assert.equal((await b.post(`/app/save/${id}/pause`, {}, '/app/save')).res.status, 303);
    assert.equal((await b.post(`/app/save/${id}/resume`, {}, '/app/save')).res.status, 303);
  }
  const weekly = save.indexOf('Weekly save');
  assert.ok(weekly > 0);
  r = await b.post('/app/save', { kind: 'recurring', asset: 'USDC', amount: '250', frequency: 'monthly', day_of_month: '15' }, '/app/save');
  assert.match(flashOf((await b.follow(r)).text), /Scheduled/);
  save = (await b.get('/app/save')).text;
  const newest = [...save.matchAll(/href="\/app\/save\/([0-9a-f-]{36})"/g)].map((m) => m[1]).find((id) => !ids.includes(id));
  r = await b.post(`/app/save/${newest}/skip`, {}, '/app/save');
  assert.match(flashOf((await b.follow(r)).text), /Skipped/);
  r = await b.post(`/app/save/${newest}`, { kind: 'recurring', asset: 'BENJI', amount: '300', frequency: 'weekly', day_of_week: '5' }, `/app/save/${newest}`);
  assert.match(flashOf((await b.follow(r)).text), /updated/);
  r = await b.post(`/app/save/${newest}/delete`, {}, `/app/save/${newest}`);
  assert.match(flashOf((await b.follow(r)).text), /deleted/);

  // Statement import: preview then import; round-ups (₺5, 2x) are created and bought.
  const today = new Date();
  const d = `${String(today.getDate()).padStart(2, '0')}.${String(today.getMonth() + 1).padStart(2, '0')}.${today.getFullYear()}`;
  const csv = `Tarih;Açıklama;Tutar\n${d} 10:15;STARBUCKS KADIKOY;-47,30\n${d} 12:40;MIGROS ATASEHIR;-187,45\n${d} 13:00;IADE TRENDYOL;25,00\n${d} 18:00;SHELL;-1.200,00`;
  const prev = await b.post('/app/purchases/preview', { csv }, '/app/purchases');
  assert.match(prev.text, /4 transactions found, 3 of them purchases/);
  r = await b.post('/app/purchases/import', { csv }, '/app/purchases');
  const imported = flashOf((await b.follow(r)).text);
  assert.match(imported, /Imported 4 purchases/);
  // 47,30 -> 2,70 x2 = 5,40 ; 187,45 -> 2,55 x2 = 5,10 ; 1200 -> 0 ; total 10,50
  assert.match(imported, /2 round-ups worth ₺10,50/);
  // Same file again: nothing doubles.
  r = await b.post('/app/purchases/import', { csv }, '/app/purchases');
  assert.match(flashOf((await b.follow(r)).text), /Imported 0 purchases \(4 were already here\)/);
  // ₺10,50 is under the ₺25 batch minimum, so it waits; Save now buys it.
  home = (await b.get('/app')).text;
  assert.match(home, /₺10,50<\/strong> waiting/);
  r = await b.post('/app/save/now', {}, '/app');
  assert.match(flashOf((await b.follow(r)).text), /₺10,50 saved/);

  // Activity filters render.
  for (const t of ['', '?type=auto_save', '?type=conversion', '?type=deposit']) assert.equal((await b.get('/app/activity' + t)).res.status, 200);
  assert.match((await b.get('/app/activity?type=auto_save')).text, /2 round-ups → Gold/);

  // Goals.
  r = await b.post('/app/goals', { name: 'Wedding gold', asset: 'XAU', target: '0.0001' }, '/app/goals');
  assert.match(flashOf((await b.follow(r)).text), /Goal added/);
  // Reached on the next gold purchase.
  await b.post('/app/move', { from: 'TRY', to: 'XAU', amount: '50' }, '/app/move');
  assert.match((await b.get('/app/goals')).text, /Reached/);

  // Wallet pages, withdraw, export.
  for (const a of ['TRY', 'USD', 'XAU', 'USDC', 'BENJI']) assert.equal((await b.get('/app/wallet/' + a)).res.status, 200, a);
  r = await b.post('/app/withdraw', { asset: 'TRY', amount: '100' }, '/app/withdraw');
  assert.match(flashOf((await b.follow(r)).text), /withdrawn/);
  const exp = await b.get('/app/profile/export');
  const data = JSON.parse(exp.text);
  assert.ok(data.operations.length >= 8);
  assert.equal(data.purchases.length, 4);

  // Delete is refused while money is held.
  r = await b.post('/app/profile/delete', {}, '/app/profile');
  assert.match(flashOf((await b.follow(r)).text), /withdraw first/);
});

test('customer can confirm a 5000-row statement and retry it without duplicates', async () => {
  const b = await signup(`csv-${rnd()}@example.com`);
  await b.post('/app/welcome/fund', { amount: '0' }, '/app/welcome?step=3');
  const rows = Array.from({ length: 5000 }, (_, i) => `2025-04-01,Merchant ${i},10.00`);
  const csv = ['Date,Description,Amount', ...rows].join('\n');
  const preview = await b.post('/app/purchases/preview', { csv }, '/app/purchases');
  assert.match(preview.text, /5000 transactions found/);
  const imported = await b.post('/app/purchases/import', { csv }, '/app/purchases');
  assert.match(flashOf((await b.follow(imported)).text), /Imported 5000 purchases/);
  const retry = await b.post('/app/purchases/import', { csv }, '/app/purchases');
  assert.match(flashOf((await b.follow(retry)).text), /Imported 0 purchases \(5000 were already here\)/);
});

test('monthly caps reset at Istanbul midnight and include previous imports', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const email = `cap-${rnd()}@example.com`;
  const b = await signup(email);
  await b.post('/app/welcome/fund', { amount: '0' }, '/app/welcome?step=3');
  const rule = await b.post('/app/save', { kind: 'roundup', asset: 'XAU', round_to: '500', monthly_cap: '1' }, '/app/save');
  assert.equal(rule.res.status, 303);
  // Backdate this fixture so it exercises a fixed month boundary on every run.
  const db = new (require('pg').Client)({ connectionString: process.env.TEST_DATABASE_URL });
  await db.connect();
  try {
    const updated = await db.query(`UPDATE savings_rules SET starts_at='2025-04-01T00:00:00Z'
      WHERE user_id=(SELECT id FROM users WHERE email=$1)`, [email]);
    assert.equal(updated.rowCount, 1);
  } finally {
    await db.end();
  }
  const report = async (rows) => {
    const csv = ['Date,Description,Amount', ...rows].join('\n');
    const r = await b.post('/app/purchases/import', { csv }, '/app/purchases');
    return flashOf((await b.follow(r)).text);
  };
  assert.match(await report(['2025-04-30 23:59,First,4.00', '2025-05-01 00:01,Second,4.50']), /2 round-ups worth ₺1,50/);
  assert.match(await report(['2025-05-01 04:00,Third,4.00']), /1 round-ups worth ₺0,50/);
});

test('a scheduled save can retry after funding while a smaller round-up waits', { skip: !process.env.TEST_DATABASE_URL }, async () => {
  const email = `schedule-${rnd()}@example.com`;
  const b = await signup(email);
  await b.post('/app/welcome/rule', {
    asset: 'XAU', round_to: '500', weekly: '10', include_last_30_days: 'on',
  }, '/app/welcome?step=2');
  await b.post('/app/welcome/fund', { amount: '0' }, '/app/welcome?step=3');
  const today = new Date().toISOString().slice(0, 10);
  const csv = `Date,Description,Amount\n${today},Coffee,4.00`;
  await b.post('/app/purchases/import', { csv }, '/app/purchases');

  // Put this rule just ahead of the real worker, then advance the test worker's clock.
  const due = new Date(Date.now() + 120_000);
  const { pool } = require('../dist/db/pool');
  const { runDueRecurring } = require('../dist/services/savings');
  const client = await pool.connect();
  try {
    const { rows: [rule] } = await client.query(`UPDATE savings_rules SET next_run_at=$1
      WHERE kind='recurring' AND user_id=(SELECT id FROM users WHERE email=$2) RETURNING id, user_id`, [due, email]);
    await client.query('BEGIN');
    await client.query('SELECT id FROM savings_rules WHERE id=$1 FOR UPDATE', [rule.id]);
    await runDueRecurring(due);
    const skipped = await client.query("SELECT id FROM contributions WHERE rule_id=$1", [rule.id]);
    assert.equal(skipped.rowCount, 0);
    await client.query('COMMIT');
    await runDueRecurring(due);
    await runDueRecurring(due);
    const deposit = await b.post('/app/add', { asset: 'TRY', amount: '15' }, '/app/add');
    assert.equal(deposit.res.status, 303);
    const { rows } = await client.query('SELECT kind, status FROM contributions WHERE user_id=$1 ORDER BY kind', [rule.user_id]);
    assert.deepEqual(rows, [{ kind: 'recurring', status: 'invested' }, { kind: 'roundup', status: 'pending' }]);
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});

test('auth: wrong password, duplicate email, CSRF, logout', async () => {
  const email = `auth-${rnd()}@example.com`;
  const b = await signup(email);
  const dup = new Browser();
  const r = await dup.post('/signup', { full_name: 'X Y', email, password: 'another long password' });
  assert.match(flashOf((await dup.follow(r)).text), /already exists/);
  const bad = new Browser();
  const r2 = await bad.post('/login', { email, password: 'nope nope nope' });
  assert.match(flashOf((await bad.follow(r2)).text), /don’t match/);
  const good = new Browser();
  const r3 = await good.post('/login', { email, password: 'correct horse battery' });
  assert.equal(r3.location, '/app');
  const forged = await fetch(BASE + '/app/add', { method: 'POST', headers: { cookie: b.cookie(), 'content-type': 'application/x-www-form-urlencoded' }, body: 'asset=TRY&amount=100', redirect: 'manual' });
  assert.equal(forged.status, 403);
  await b.post('/logout', {}, '/app/profile');
  assert.equal((await b.get('/app')).res.headers.get('location'), '/login?next=%2Fapp');
});

test('partner: console, API key, API flows, signed webhooks', { skip: !OPERATOR && 'set OPERATOR_EMAIL to the ADMIN_EMAIL of the server' }, async () => {
  // Operator account is set up through the one-time link the server prints at startup.
  const op = await require('./helpers').operator();
  let r;
  assert.equal((await op.get('/console')).res.status, 200);
  const slug = `bank-${rnd()}`;
  r = await op.post('/console/banks', { name: 'Kuzey Test Bank', slug, admin_email: `admin-${rnd()}@example.com` }, '/console/banks');
  const setup = (await op.follow(r)).text.match(/<code id="secret">([^<]+)<\/code>/)[1];
  const path = new URL(setup).pathname;

  // Bank admin sets a password through the one-time link.
  const admin = new Browser();
  r = await admin.post(path, { full_name: 'Bank Admin', password: 'bank admin password' }, path);
  assert.equal(r.location, '/console');
  // The link only works once.
  assert.equal((await new Browser().get(path)).res.status, 410);

  // Brand and settings.
  r = await admin.post('/console/brand', { name: 'Kuzey', tagline: 'Altın biriktir', logo_url: '', color_primary: '#1F4D3A', color_ink: '#111111', color_paper: '#FAFAF5', support_email: 'help@example.com' }, '/console/brand');
  assert.match(flashOf((await admin.follow(r)).text), /Brand saved/);
  r = await admin.post('/console/brand', { name: 'Kuzey', color_primary: '#1F4D3A', color_ink: '#EEEEEE', color_paper: '#FAFAF5' }, '/console/brand');
  assert.match(flashOf((await admin.follow(r)).text), /contrast/);
  r = await admin.post('/console/settings', { min_batch: '10', spread_bps: '75', default_round_to: '1000', assets: ['XAU', 'USDC'], custom_domain: '', data_region: 'Istanbul (test)' }, '/console/settings');
  assert.match(flashOf((await admin.follow(r)).text), /Settings saved/);
  assert.match((await fetch(`${BASE}/brand/${slug}.css`).then((x) => x.text())), /#1F4D3A/);

  // Webhook receiver that checks signatures.
  const received = [];
  let secret = '';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { t, v1 } = Object.fromEntries(String(req.headers['ginplach-signature']).split(',').map((p) => p.split('=')));
      const ok = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex') === v1;
      received.push({ ok, event: JSON.parse(body) });
      res.writeHead(200).end('ok');
    });
  });
  await new Promise((res) => server.listen(0, res));
  server.unref();
  const hookUrl = `http://127.0.0.1:${server.address().port}/hook`;
  r = await admin.post('/console/developers/endpoints', { url: hookUrl, events: '*' }, '/console/developers');
  secret = (await admin.follow(r)).text.match(/<code id="secret">([^<]+)<\/code>/)[1];
  const dev = (await admin.get('/console/developers')).text;
  const epId = dev.match(/\/console\/developers\/endpoints\/([0-9a-f-]{36})\/test/)[1];
  r = await admin.post(`/console/developers/endpoints/${epId}/test`, {}, '/console/developers');
  assert.match(flashOf((await admin.follow(r)).text), /Test delivered/);

  // API key.
  r = await admin.post('/console/developers/keys', { name: 'Tests' }, '/console/developers');
  const key = (await admin.follow(r)).text.match(/<code id="secret">(gp_sk_[^<]+)<\/code>/)[1];
  const api = async (method, p, body) => {
    if (process.env.TRACE) console.error('API', method, p);
    const res = await fetch(`${BASE}/api/v1${p}`, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
  assert.equal((await fetch(`${BASE}/api/v1/prices`)).status, 401);
  const prices = await api('GET', '/prices');
  assert.equal(prices.status, 200);
  assert.ok(Number(prices.body.assets.XAU.try_per_unit) > 0);
  assert.equal((await api('GET', '/partner')).body.settings.spread_bps, 75);

  // Customer provisioned by the bank, then the person activates it with a one-time link from the bank.
  const email = `api-${rnd()}@example.com`;
  let c = await api('POST', '/customers', { external_id: 'cust_1', email, full_name: 'Ayşe Yılmaz' });
  assert.equal(c.status, 201);
  assert.equal(c.body.has_app_login, false);
  assert.equal((await api('POST', '/customers', { external_id: 'cust_1', email })).status, 200);
  // Public sign-up with that email is refused: only the bank's link can attach a login.
  const grabber = new Browser();
  await grabber.get(`/b/${slug}`);
  r = await grabber.post('/signup', { full_name: 'Someone Else', email, password: 'someone else password' });
  assert.notEqual(r.location, '/app/welcome');
  assert.equal((await api('GET', '/customers/cust_1')).body.has_app_login, false);
  const act = await api('POST', '/customers/cust_1/activation-link');
  assert.equal(act.status, 201);
  const actPath = new URL(act.body.url).pathname;
  const person = new Browser();
  r = await person.post(actPath, { full_name: 'Ayşe Yılmaz', password: 'ayse long password' }, actPath);
  assert.equal(r.location, '/app');
  assert.equal((await api('POST', '/customers/cust_1/activation-link')).status, 409);
  assert.equal((await api('GET', '/customers/cust_1')).body.has_app_login, true);
  // App shows the bank's brand.
  assert.match((await person.get('/app/welcome')).text, /Kuzey/);

  // Money over the API.
  assert.equal((await api('POST', '/customers/cust_1/deposits', { asset: 'TRY', amount: '2000.00' })).status, 201);
  const conv = await api('POST', '/customers/cust_1/conversions', { from: 'TRY', to: 'XAU', amount: '1000' });
  assert.equal(conv.status, 201);
  assert.equal(conv.body.fee, '7.50000000'); // 75 bps of 1000
  assert.equal((await api('POST', '/customers/cust_1/conversions', { from: 'TRY', to: 'USD', amount: '10' })).body.error.code, 'asset_disabled');
  assert.equal((await api('POST', '/customers/cust_1/conversions', { from: 'TRY', to: 'XAU', amount: '99999' })).body.error.code, 'insufficient_funds');

  // Rules + transactions: round to ₺10 (bank default), cap ₺20 a month.
  const rule = await api('POST', '/customers/cust_1/rules', { kind: 'roundup', asset: 'XAU', round_to: '10.00', multiplier: 1, monthly_cap: '20.00' });
  assert.equal(rule.status, 201);
  const disabled = await api('PATCH', `/customers/cust_1/rules/${rule.body.id}`, { asset: 'USD' });
  assert.equal(disabled.status, 400);
  assert.equal(disabled.body.error.code, 'asset_disabled');
  const invalidDay = await api('POST', '/customers/cust_1/rules', {
    kind: 'recurring', asset: 'XAU', amount: '20.00', frequency: 'weekly', day_of_week: 1.5,
  });
  assert.equal(invalidDay.status, 400);
  assert.equal(invalidDay.body.error.code, 'invalid_day');
  const now = new Date().toISOString();
  const imp = await api('POST', '/customers/cust_1/transactions', {
    transactions: [
      { id: 't1', amount: '47.30', merchant: 'Starbucks', occurred_at: now },
      { id: 't2', amount: '91.00', merchant: 'Migros', occurred_at: now },
      { id: 't3', amount: '33.50', merchant: 'Getir', occurred_at: now },
      { id: 't4', amount: '-20.00', merchant: 'Refund', occurred_at: now },
    ],
  });
  assert.equal(imp.status, 201);
  // 2.70 + 9.00 + 6.50 = 18.20 -> capped at 20.00, so all three fit.
  assert.equal(imp.body.roundups_created, 3);
  assert.equal(imp.body.roundups_total, '18.20');
  const imp2 = await api('POST', '/customers/cust_1/transactions', { transactions: [{ id: 't1', amount: '47.30', merchant: 'Starbucks', occurred_at: now }, { id: 't5', amount: '75.00', merchant: 'Shell', occurred_at: now }] });
  assert.equal(imp2.body.duplicates, 1);
  assert.equal(imp2.body.roundups_total, '1.80'); // 5.00 round-up, capped at the 1.80 left this month
  const cust = await api('GET', '/customers/cust_1');
  // The first 18.20 passed the ₺10 batch minimum and was bought; the later 1.80 waits for the next batch.
  assert.deepEqual(cust.body.pending_saves, [{ asset: 'XAU', amount_try: '1.80', count: 1 }]);
  const ops = await api('GET', '/customers/cust_1/operations');
  assert.ok(ops.body.data.some((o) => o.type === 'auto_save'));
  const patched = await api('PATCH', `/customers/cust_1/rules/${rule.body.id}`, { status: 'paused' });
  assert.equal(patched.body.status, 'paused');
  assert.equal((await api('DELETE', `/customers/cust_1/rules/${rule.body.id}`)).status, 204);
  assert.equal((await api('GET', '/customers/cust_1/transactions')).body.data.length, 5);
  assert.equal((await api('GET', '/customers/nope')).status, 404);
  assert.equal((await api('GET', '/quote?from=TRY&to=XAU&amount=100')).status, 200);
  assert.equal((await api('POST', '/webhooks/test')).status, 202);

  // Background worker delivers queued events within ~15s.
  for (let i = 0; i < 40 && !received.some((x) => x.event.type === 'auto_save.completed'); i++) await new Promise((s) => setTimeout(s, 1000));
  server.close();
  const types = new Set(received.map((x) => x.event.type));
  for (const t of ['test.ping', 'customer.created', 'deposit.completed', 'conversion.completed', 'rule.created', 'transactions.imported', 'auto_save.completed']) assert.ok(types.has(t), `missing webhook ${t}`);
  assert.ok(received.every((x) => x.ok), 'bad signature');

  // Console pages render with data.
  for (const p of ['/console', '/console/customers', '/console/developers', '/console/log', '/console/settings', '/console/brand']) assert.equal((await admin.get(p)).res.status, 200, p);
  const list = (await admin.get('/console/customers?q=cust_1')).text;
  const cid = list.match(/\/console\/customers\/([0-9a-f-]{36})/)[1];
  r = await admin.post(`/console/customers/${cid}/reset-link`, {}, `/console/customers/${cid}`);
  assert.match((await admin.follow(r)).text, /\/reset\//);
  // Revoke the key; it stops working.
  const keyId = (await admin.get('/console/developers')).text.match(/\/console\/developers\/keys\/([0-9a-f-]{36})\/revoke/)[1];
  await admin.post(`/console/developers/keys/${keyId}/revoke`, {}, '/console/developers');
  assert.equal((await api('GET', '/prices')).status, 401);
  // A bank admin can't reach the operator page.
  assert.equal((await admin.get('/console/banks')).res.status, 403);
});
