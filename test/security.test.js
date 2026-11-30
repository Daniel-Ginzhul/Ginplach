// Security and money-safety checks from the November 2026 review.
// Each test states the SAFE behaviour, so a failing test is an open finding.
// Finding ids (S = security, E = engineering) match the fix list.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { BASE, rnd, Browser, signup, operator, bank, flashOf } = require('./helpers');

const shortSettings = (assets) => ({ min_batch: '1', spread_bps: '50', default_round_to: '500', assets, custom_domain: '', data_region: 'Test' });

test('S-C1: a stranger cannot become a new bank\'s admin by signing up with the admin email', async () => {
  const b = await bank(null, { skipAdminSetup: true });
  const stranger = new Browser();
  await stranger.get(`/b/${b.slug}`);
  await stranger.post('/signup', { full_name: 'Stranger', email: b.adminEmail, password: 'stranger password 1' });
  const consolePage = await stranger.get('/console');
  assert.notEqual(consolePage.res.status, 200, 'stranger reached the bank console');
});

test('S-H1: signing up with the email of a bank-provisioned customer does not hand over their money', async () => {
  const b = await bank(shortSettings(['XAU']));
  const email = `victim-${rnd()}@example.com`;
  assert.equal((await b.api('POST', '/customers', { external_id: 'victim', email })).status, 201);
  assert.equal((await b.api('POST', '/customers/victim/deposits', { asset: 'TRY', amount: '1000.00' })).status, 201);
  const impostor = new Browser();
  await impostor.get(`/b/${b.slug}`);
  await impostor.post('/signup', { full_name: 'Impostor', email, password: 'impostor password 1' });
  const c = await b.api('GET', '/customers/victim');
  assert.equal(c.body.has_app_login, false, 'a stranger\'s sign-up was bound to the victim\'s record and balance');
});

test('S-M2: login limit cannot be bypassed by changing X-Forwarded-For', async () => {
  const email = `rl-${rnd()}@example.com`;
  await signup(email);
  let last = '';
  for (let i = 0; i < 14; i++) {
    const b = new Browser({ 'x-forwarded-for': `203.0.113.${i + 1}` });
    const r = await b.post('/login', { email, password: 'wrong password ' + i });
    last = flashOf((await b.follow(r)).text);
  }
  assert.match(last, /Too many attempts/, 'still allowed after 14 wrong passwords from "different" IPs');
});

test('S-M4: suspending a bank logs out its staff', async () => {
  const b = await bank(null);
  assert.equal((await b.admin.get('/console')).res.status, 200);
  const op = await operator();
  const page = (await op.get('/console/banks')).text;
  const row = page.split('<tr>').find((r) => r.includes(`/b/${b.slug}`));
  const id = row.match(/\/console\/banks\/([0-9a-f-]{36})\/toggle/)[1];
  await op.post(`/console/banks/${id}/toggle`, {}, '/console/banks');
  assert.notEqual((await b.admin.get('/console')).res.status, 200, 'suspended bank\'s admin still in the console');
});

test('S-L1: a plain link (GET) cannot log a customer out', async () => {
  const other = await bank(null);
  const u = await signup();
  assert.equal((await u.get('/app/profile')).res.status, 200);
  await u.get(`/b/${other.slug}`);
  assert.equal((await u.get('/app/profile')).res.status, 200, 'GET /b/<slug> ended the session');
});

test('S-L2: the partner API cannot attach a customer id to a bank staff account', async () => {
  const b = await bank(null);
  const r = await b.api('POST', '/customers', { external_id: 'staff-link', email: b.adminEmail });
  assert.ok(r.status >= 400, `staff account linked over the API (status ${r.status})`);
});

test('S-L4: signed-in pages are not cacheable', async () => {
  const u = await signup();
  const r = await u.get('/app/profile');
  assert.match(r.res.headers.get('cache-control') || '', /no-store/);
});

test('E-C2: a retried deposit with the same Idempotency-Key is applied once', async () => {
  const b = await bank(shortSettings(['XAU']));
  await b.api('POST', '/customers', { external_id: 'idem', email: `idem-${rnd()}@example.com` });
  const h = { 'idempotency-key': 'dep-' + rnd() };
  await b.api('POST', '/customers/idem/deposits', { asset: 'TRY', amount: '100.00' }, h);
  await b.api('POST', '/customers/idem/deposits', { asset: 'TRY', amount: '100.00' }, h);
  const c = await b.api('GET', '/customers/idem');
  assert.equal(Number(c.body.balances.TRY), 100, `balance is ${c.body.balances.TRY}`);
});

test('E-C1: a deposit that reports failure has not moved money', async () => {
  const b = await bank(shortSettings(['XAU', 'BENJI']));
  await b.api('POST', '/customers', { external_id: 'c1', email: `c1-${rnd()}@example.com` });
  const rule = await b.api('POST', '/customers/c1/rules', { kind: 'roundup', asset: 'BENJI', round_to: '5.00', multiplier: 1 });
  assert.equal(rule.status, 201, rule.text);
  // Bank stops offering BENJI while round-ups are waiting.
  const r = await b.admin.post('/console/settings', shortSettings(['XAU']), '/console/settings');
  assert.match(flashOf((await b.admin.follow(r)).text), /Settings saved/);
  const now = new Date().toISOString();
  await b.api('POST', '/customers/c1/transactions', { transactions: [{ id: 'a', amount: '47.30', merchant: 'Cafe', occurred_at: now }] });
  const dep = await b.api('POST', '/customers/c1/deposits', { asset: 'TRY', amount: '500.00' });
  const bal = Number((await b.api('GET', '/customers/c1')).body.balances.TRY);
  if (dep.status >= 400) assert.equal(bal, 0, `deposit answered ${dep.status} but the balance is ₺${bal}`);
  else assert.equal(dep.status, 201);
});

test('E-H3: a customer can sell their whole gold balance, leaving nothing stuck', async () => {
  const b = await bank(shortSettings(['XAU']));
  await b.api('POST', '/customers', { external_id: 'dust', email: `dust-${rnd()}@example.com` });
  await b.api('POST', '/customers/dust/deposits', { asset: 'TRY', amount: '1000.00' });
  await b.api('POST', '/customers/dust/conversions', { from: 'TRY', to: 'XAU', amount: '100' });
  const gold = (await b.api('GET', '/customers/dust')).body.balances.XAU;
  const sell = await b.api('POST', '/customers/dust/conversions', { from: 'XAU', to: 'TRY', amount: String(gold) });
  assert.equal(sell.status, 201, sell.text);
  const after = (await b.api('GET', '/customers/dust')).body.balances;
  assert.equal(Number(after.XAU), 0, `gold left over: ${after.XAU} g`);
  assert.ok(Math.abs(Number(after.TRY) * 100 - Math.round(Number(after.TRY) * 100)) < 1e-9, `lira balance has fractions of a kuruş: ${after.TRY}`);
});

test('E-M2: the API rejects absurd purchase amounts with a 400, not a crash', async () => {
  const b = await bank(shortSettings(['XAU']));
  await b.api('POST', '/customers', { external_id: 'big', email: `big-${rnd()}@example.com` });
  const r = await b.api('POST', '/customers/big/transactions', { transactions: [{ id: 'x', amount: '100000000000000000', merchant: 'X', occurred_at: new Date().toISOString() }] });
  assert.equal(r.status, 400, `status ${r.status}`);
});

test('baseline: one customer cannot read another customer\'s rule by id', async () => {
  const a = await signup();
  let r = await a.post('/app/welcome/asset', { asset: 'XAU' }, '/app/welcome');
  r = await a.post('/app/welcome/rule', { asset: 'XAU', round_to: '500', multiplier: '1', weekly: '' }, r.location);
  await a.post('/app/welcome/fund', { amount: '100' }, '/app/welcome?step=3');
  const save = (await a.get('/app/save')).text;
  const ruleId = save.match(/href="\/app\/save\/([0-9a-f-]{36})"/)[1];
  const bUser = await signup();
  const peek = await bUser.get(`/app/save/${ruleId}`);
  assert.notEqual(peek.res.status, 200, 'customer B opened customer A\'s rule');
});

test('baseline: an API key only sees its own bank\'s customers', async () => {
  const b1 = await bank(shortSettings(['XAU']));
  const b2 = await bank(shortSettings(['XAU']));
  await b1.api('POST', '/customers', { external_id: 'shared-id', email: `iso-${rnd()}@example.com` });
  assert.equal((await b2.api('GET', '/customers/shared-id')).status, 404);
  assert.equal((await b2.api('POST', '/customers/shared-id/deposits', { asset: 'TRY', amount: '10' })).status, 404);
});

test('S-H3: the operator is set up through a one-time link in the server log, not public sign-up', async () => {
  assert.ok(process.env.OPERATOR_SETUP_URL, 'no operator setup link was printed at startup');
  const s = new Browser();
  await s.post('/signup', { full_name: 'Grabber', email: process.env.OPERATOR_EMAIL, password: 'grabber password 1' });
  assert.notEqual((await s.get('/console')).res.status, 200, 'public sign-up with ADMIN_EMAIL reached the console');
});

test('S-H1b: a bank-provisioned customer activates through a one-time link from the bank', async () => {
  const b = await bank(shortSettings(['XAU']));
  const email = `act-${rnd()}@example.com`;
  await b.api('POST', '/customers', { external_id: 'act', email });
  await b.api('POST', '/customers/act/deposits', { asset: 'TRY', amount: '1000.00' });
  const link = await b.api('POST', '/customers/act/activation-link');
  assert.equal(link.status, 201, link.text);
  const path = new URL(link.body.url).pathname;
  const person = new Browser();
  const r = await person.post(path, { full_name: 'Real Person', password: 'real person password' }, path);
  assert.equal(r.location, '/app');
  assert.equal((await b.api('GET', '/customers/act')).body.has_app_login, true);
  assert.equal((await new Browser().get(path)).res.status, 410, 'link works only once');
});

test('E-H1b: the API only takes plain decimal amounts like "1234.56"', async () => {
  const b = await bank(shortSettings(['XAU']));
  await b.api('POST', '/customers', { external_id: 'fmt', email: `fmt-${rnd()}@example.com` });
  assert.equal((await b.api('POST', '/customers/fmt/deposits', { asset: 'TRY', amount: '1.234,56' })).status, 400);
  assert.equal((await b.api('POST', '/customers/fmt/deposits', { asset: 'TRY', amount: '1234.56' })).status, 201);
  assert.equal((await b.api('GET', '/customers/fmt')).body.balances.TRY, '1234.56');
});

test('E-H1c: typing "5.000" in the app deposits five thousand lira', async () => {
  const u = await signup();
  let r = await u.post('/app/welcome/asset', { asset: 'XAU' }, '/app/welcome');
  r = await u.post('/app/welcome/rule', { asset: 'XAU', round_to: '500', multiplier: '1', weekly: '' }, r.location);
  r = await u.post('/app/welcome/fund', { amount: '5.000' }, '/app/welcome?step=3');
  assert.match((await u.get('/app')).text, /₺5\.000,00/);
});

// Fix 6 (prices): the test server runs with PRICE_MODE=reference, so every lira, gold and USDC
// price it shows is the built-in fallback. No page or API answer may present those as live.
const LIVE_CLAIM = /prices are live|live prices?\b|Live from|real, live|Prices you buy at are real|today's prices/i;
const textOf = (h) => h.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

test('Fix 6: pages never call a fallback price live, and label it where it is shown', async () => {
  const u = await signup();
  let r = await u.post('/app/welcome/asset', { asset: 'XAU' }, '/app/welcome');
  r = await u.post('/app/welcome/rule', { asset: 'XAU', round_to: '500', multiplier: '1', weekly: '' }, r.location);
  r = await u.post('/app/welcome/fund', { amount: '1000' }, '/app/welcome?step=3');
  const pages = {
    home: (await u.get('/app')).text,
    move: (await u.get('/app/move')).text,
    gold: (await u.get('/app/wallet/XAU')).text,
    review: (await u.post('/app/move/review', { from: 'TRY', to: 'XAU', amount: '100' }, '/app/move')).text,
    landing: (await new Browser().get('/')).text,
    add: (await u.get('/app/add')).text,
  };
  for (const [name, h] of Object.entries(pages)) {
    const m = textOf(h).match(LIVE_CLAIM);
    assert.equal(m, null, `${name} page says "${m && m[0]}" while prices are fallback prices`);
  }
  for (const name of ['home', 'move', 'gold', 'review']) {
    assert.match(textOf(pages[name]), /reference price, not live/i, `${name} page shows a fallback price without saying so`);
  }
  const quote = JSON.parse((await u.get('/app/move/quote?from=TRY&to=XAU&amount=100')).text);
  assert.match(quote.text, /reference price, not live/i, `live quote text: ${quote.text}`);
});

test('Fix 6: the API marks each fallback price as not live, and quotes say so too', async () => {
  const b = await bank(shortSettings(['XAU', 'USDC']));
  const p = (await b.api('GET', '/prices')).body;
  assert.equal(p.stale, true);
  for (const a of ['TRY', 'XAU', 'USDC']) {
    assert.equal(p.assets[a].status, 'reference', `${a} status ${p.assets[a].status}`);
    assert.equal(p.assets[a].live, false, `${a} reported as live`);
  }
  assert.equal(p.assets.USD.live, true, 'the dollar is the peg and always live');
  assert.equal(p.snapshot.stale, true, 'price snapshot (stored on every operation) hides that prices were not live');
  const q = (await b.api('GET', '/quote?from=TRY&to=XAU&amount=100')).body;
  assert.equal(q.prices_live, false, `quote: ${JSON.stringify(q)}`);
  assert.equal(q.price_status, 'reference');
});

// Fix 7a: selling the whole gold balance leaves no gold behind, whether the bank sends the exact
// 8-decimal balance over the API or a customer types the 4-decimal balance the app shows.
test('E-H3b: selling the gold balance shown in the app (4 decimals) sells all of it', async () => {
  const { Client } = require('pg');
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const u = await signup();
    let w = await u.post('/app/welcome/asset', { asset: 'XAU' }, '/app/welcome');
    w = await u.post('/app/welcome/rule', { asset: 'XAU', round_to: '500', multiplier: '1', weekly: '' }, w.location);
    await u.post('/app/welcome/fund', { amount: '1000' }, '/app/welcome?step=3');
    await u.post('/app/move', { from: 'TRY', to: 'XAU', amount: '100' }, '/app/move');
    const uid = (await db.query('SELECT id FROM users WHERE email=$1', [u.email])).rows[0].id;
    const gold = async () => Number((await db.query(`SELECT COALESCE(SUM(units),0) AS g FROM ledger_entries WHERE user_id=$1 AND asset='XAU'`, [uid])).rows[0].g);
    const before = await gold();
    assert.ok(before > 0, 'the customer should hold some gold first');
    const shown = before.toFixed(4).replace('.', ','); // what the gold wallet shows, typed Turkish style
    const r = await u.post('/app/move', { from: 'XAU', to: 'TRY', amount: shown }, '/app/move');
    assert.match(flashOf((await u.follow(r)).text), /Moved/, `selling ${shown} g did not go through`);
    assert.equal(await gold(), 0, `gold left over after selling ${shown} g of ${before} g`);
  } finally {
    await db.end();
  }
});

// Fix 6b: no trade runs on an out-of-date price. Keep this test last in the file: it makes the gold
// price out of date in the database for a moment, then puts it back.
test('Fix 6b: conversions and automatic saves wait while the gold price is out of date', async () => {
  const { Client } = require('pg');
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const b = await bank(shortSettings(['XAU']));
  await b.api('POST', '/customers', { external_id: 'stale', email: `stale-${rnd()}@example.com` });
  await b.api('POST', '/customers/stale/deposits', { asset: 'TRY', amount: '1000.00' });
  const uid = (await db.query(`SELECT id FROM users WHERE external_ref='stale' AND email LIKE 'stale-%' ORDER BY created_at DESC LIMIT 1`)).rows[0].id;
  const app = await signup();
  let w = await app.post('/app/welcome/asset', { asset: 'XAU' }, '/app/welcome');
  w = await app.post('/app/welcome/rule', { asset: 'XAU', round_to: '500', multiplier: '1', weekly: '' }, w.location);
  await app.post('/app/welcome/fund', { amount: '1000' }, '/app/welcome?step=3');
  const latest = (await db.query(`SELECT id, is_reference, fetched_at FROM prices WHERE asset='XAU' ORDER BY fetched_at DESC LIMIT 1`)).rows[0];
  const ops = async (id) => Number((await db.query(`SELECT COUNT(*) FROM operations WHERE user_id=$1 AND type IN ('conversion','auto_save')`, [id])).rows[0].count);
  let moved;
  try {
    // A price from a feed, last fetched a day ago.
    await db.query(`UPDATE prices SET is_reference=FALSE, fetched_at=now() - interval '1 day' WHERE id=$1`, [latest.id]);

    const conv = await b.api('POST', '/customers/stale/conversions', { from: 'TRY', to: 'XAU', amount: '100' });
    assert.equal(conv.status, 409, conv.text);
    assert.equal(conv.body.error.code, 'prices_not_live');
    assert.equal(await ops(uid), 0, 'a conversion ran on an out-of-date price');

    await b.api('POST', '/customers/stale/rules', { kind: 'roundup', asset: 'XAU', round_to: '10.00', multiplier: 1 });
    const imp = await b.api('POST', '/customers/stale/transactions', { transactions: [{ id: 's1', amount: '47.30', merchant: 'Migros', occurred_at: new Date().toISOString() }] });
    assert.equal(imp.status, 201, 'the purchase import itself still succeeds');
    assert.equal(await ops(uid), 0, 'an automatic save ran on an out-of-date price');
    const pending = (await db.query(`SELECT COUNT(*) FROM contributions WHERE user_id=$1 AND status='pending'`, [uid])).rows[0].count;
    assert.equal(Number(pending), 1, 'the round-up should wait for a live price');

    moved = await app.post('/app/move', { from: 'TRY', to: 'XAU', amount: '100' }, '/app/move');
    const appUid = (await db.query(`SELECT id FROM users WHERE email=$1`, [app.email])).rows[0].id;
    assert.equal(await ops(appUid), 0, 'the app moved money on an out-of-date price');
  } finally {
    await db.query(`UPDATE prices SET is_reference=$2, fetched_at=$3 WHERE id=$1`, [latest.id, latest.is_reference, latest.fetched_at]);
    await db.end();
  }
  assert.match(flashOf((await app.follow(moved)).text), /out of date/i, 'the app should say why it did not move the money');
});
