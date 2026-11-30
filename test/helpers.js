// Shared helpers for the end-to-end tests: a cookie-jar browser and a bank with an API key.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const OPERATOR = process.env.OPERATOR_EMAIL;
const rnd = () => crypto.randomBytes(4).toString('hex');
const formBody = (fields) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) for (const x of [].concat(v)) p.append(k, x);
  return p.toString();
};
const flashOf = (html) => (html.match(/<div class="flash (ok|error)"[^>]*><p>([^<]*)/) || [])[2] || '';

class Browser {
  constructor(headers = {}) { this.jar = new Map(); this.headers = headers; }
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
    const res = await fetch(BASE + path, { headers: { ...this.headers, cookie: this.cookie() }, redirect: 'manual' });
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
    const _csrf = await this.csrf(from || path);
    const res = await fetch(BASE + path, {
      method: 'POST',
      headers: { ...this.headers, cookie: this.cookie(), 'content-type': 'application/x-www-form-urlencoded' },
      body: formBody({ _csrf, ...fields }),
      redirect: 'manual',
    });
    this.store(res);
    return { res, location: res.headers.get('location'), text: await res.text() };
  }
  async follow(r) { return this.get(r.location); }
}

async function signup(email = `u-${rnd()}@example.com`, opts = {}) {
  const b = new Browser();
  if (opts.bankSlug) await b.get(`/b/${opts.bankSlug}`);
  const r = await b.post('/signup', { full_name: 'Test Person', email, password: 'correct horse battery' });
  assert.equal(r.res.status, 303, r.text.slice(0, 300));
  b.email = email;
  return b;
}

let opCache = null;
async function operator() {
  // One session for the whole run: the login limiter counts every attempt, successful or not.
  if (opCache) return opCache;
  const op = (opCache = new Browser());
  const password = process.env.OPERATOR_PASSWORD || 'operator password 123';
  const setup = process.env.OPERATOR_SETUP_URL;
  if (setup) {
    // First run against a fresh database: claim the operator account through the startup link.
    const path = new URL(setup).pathname;
    const page = await op.get(path);
    if (page.res.status === 200) await op.post(path, { full_name: 'Operator', password }, path);
  }
  if ((await op.get('/console')).res.status !== 200) await op.post('/login', { email: OPERATOR, password });
  assert.equal((await op.get('/console')).res.status, 200, 'operator could not reach the console');
  return op;
}

/** Creates a bank, its admin and an API key. */
async function bank(settings, { skipAdminSetup = false } = {}) {
  const op = await operator();
  const slug = `bank-${rnd()}`;
  const adminEmail = `admin-${rnd()}@example.com`;
  let r = await op.post('/console/banks', { name: `Bank ${slug}`, slug, admin_email: adminEmail }, '/console/banks');
  const setup = (await op.follow(r)).text.match(/<code id="secret">([^<]+)<\/code>/)[1];
  const path = new URL(setup).pathname;
  if (skipAdminSetup) return { slug, adminEmail, setupPath: path, op };
  const admin = new Browser();
  r = await admin.post(path, { full_name: 'Bank Admin', password: 'bank admin password' }, path);
  assert.equal(r.location, '/console');
  if (settings) {
    r = await admin.post('/console/settings', settings, '/console/settings');
    assert.match(flashOf((await admin.follow(r)).text), /Settings saved/);
  }
  r = await admin.post('/console/developers/keys', { name: 'Tests' }, '/console/developers');
  const key = (await admin.follow(r)).text.match(/<code id="secret">(gp_sk_[^<]+)<\/code>/)[1];
  const api = async (method, p, body, headers = {}) => {
    const res = await fetch(`${BASE}/api/v1${p}`, { method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, body: json, text };
  };
  return { slug, adminEmail, admin, key, api, op };
}

module.exports = { BASE, OPERATOR, rnd, Browser, signup, operator, bank, flashOf };
