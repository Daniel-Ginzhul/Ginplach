import { Router } from 'express';
import { config } from '../../config';
import { AppError, notFound } from '../../lib/errors';
import { html } from '../../lib/html';
import { RateLimiter } from '../../lib/security';
import { getTenant, tenantBySlug } from '../../services/tenants';
import { resetLookup, signUp, useReset, verifyLogin } from '../../services/users';
import { chooseBank, endSession, flashRedirect, startSession } from '../session';
import { csrf, field } from '../views/components';
import { brandMark, layout } from '../views/layout';

export const publicRouter = Router();

const loginLimiter = new RateLimiter(10, 15 * 60_000);
// Also per account, whatever address the attempts come from, so changing IP doesn't buy more guesses.
const accountLoginLimiter = new RateLimiter(10, 15 * 60_000);
const signupLimiter = new RateLimiter(config.signupsPerHourPerIp, 60 * 60_000);

function safeNext(v: unknown): string {
  const s = String(v || '');
  return s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\') ? s : '/app';
}

publicRouter.get('/', (req, res) => {
  if (req.user) return res.redirect('/app');
  const t = req.tenant;
  const body = html`
  <section class="landing">
    <div class="landing-copy">
      <p class="eyebrow">${t.name}</p>
      <h1 class="display">Every purchase leaves a little gold behind.</h1>
      <p class="lede">Round up your card spending and put the change into gold, dollars, USDC or a US Treasury fund. It happens on its own, at market prices, so your savings stop melting with the lira.</p>
      <div class="actions"><a class="btn" href="/signup">Create account</a><a class="btn ghost" href="/login">Log in</a></div>
      ${req.query.deleted ? html`<p class="hint">Your account was deleted.</p>` : ''}
    </div>
    <figure class="receipt example" aria-label="How a round-up works">
      <figcaption>How it works</figcaption>
      <div class="r-row"><span>Coffee</span><span class="fig">₺47,30</span></div>
      <div class="r-row"><span>Rounded up to</span><span class="fig">₺50,00</span></div>
      <div class="r-row total"><span>Into gold</span><span class="fig">₺2,70</span></div>
      <p class="hint">Change from many purchases is gathered up and bought together.</p>
    </figure>
  </section>
  <section class="three">
    <div><h3>Round-ups</h3><p>Each purchase rounds up to the next ₺1, ₺5, ₺10 or ₺50. Multiply it if you want to save faster.</p></div>
    <div><h3>A fixed amount</h3><p>Put aside a set sum every week or month, on the day you choose.</p></div>
    <div><h3>Four places to keep it</h3><p>Gold by the gram, cash dollars, USDC on Stellar, or shares of a US Treasury money market fund.</p></div>
  </section>
  ${t.is_platform
    ? html`<section class="for-banks">
        <h2>For banks and fintechs</h2>
        <p>${t.name} is a savings feature you can put inside your own app, under your own name. Send us card transactions through the API; we work out round-ups, run schedules, price the conversions and tell your systems by webhook.</p>
        <div class="actions"><a class="btn ghost" href="/docs">API reference</a><a class="link" href="/console">Partner console</a></div>
      </section>`
    : ''}
  <footer class="foot"><span>${t.name}${t.is_platform ? '' : html` · powered by Ginplach`}</span><span>Sandbox: test money only.</span>${t.support_email ? html`<a href="mailto:${t.support_email}">${t.support_email}</a>` : ''}</footer>`;
  res.send(layout(req, { title: 'Save in gold', body, wide: true }));
});

function authPage(req: any, title: string, inner: any) {
  return layout(req, { title, nav: 'bare', body: html`<div class="auth"><a href="/" class="auth-brand">${brandMark(req)}</a>${inner}</div>` });
}

publicRouter.get('/signup', (req, res) => {
  if (req.user) return res.redirect('/app');
  res.send(
    authPage(
      req,
      'Create account',
      html`<h1>Create your account</h1>
      <p class="lede">It takes a minute. You start with an empty balance in sandbox mode.</p>
      <form method="post" action="/signup" class="form">
        ${csrf(req)}
        ${field('Full name', html`<input name="full_name" required autocomplete="name" maxlength="80">`)}
        ${field('Email', html`<input type="email" name="email" required autocomplete="email" inputmode="email">`)}
        ${field('Password', html`<input type="password" name="password" required minlength="10" autocomplete="new-password">`, 'At least 10 characters.')}
        <button class="btn wide">Create account</button>
      </form>
      <p class="center">Already have one? <a href="/login">Log in</a></p>`,
    ),
  );
});

publicRouter.post('/signup', async (req, res) => {
  if (!signupLimiter.take(req.ip || '')) return flashRedirect(req, res, '/signup', 'error', 'Too many sign-ups from this network. Try again later.');
  if (req.tenant.status !== 'active') return flashRedirect(req, res, '/signup', 'error', 'Sign-ups are closed for now.');
  try {
    const user = await signUp(req.tenant.id, req.body, req.tenant.is_platform);
    await startSession(req, res, user.id);
    res.redirect(303, '/app/welcome');
  } catch (e) {
    if (e instanceof AppError && e.status < 500) return flashRedirect(req, res, '/signup', 'error', e.message);
    throw e;
  }
});

publicRouter.get('/login', (req, res) => {
  if (req.user) return res.redirect('/app');
  res.send(
    authPage(
      req,
      'Log in',
      html`<h1>Welcome back</h1>
      ${req.query.changed ? html`<p class="flash ok">Password changed. Log in with the new one.</p>` : ''}
      <form method="post" action="/login" class="form">
        ${csrf(req)}
        <input type="hidden" name="next" value="${safeNext(req.query.next)}">
        ${field('Email', html`<input type="email" name="email" required autocomplete="email" inputmode="email">`)}
        ${field('Password', html`<input type="password" name="password" required autocomplete="current-password">`)}
        <button class="btn wide">Log in</button>
      </form>
      <p class="center"><a href="/forgot">Forgot your password?</a> · <a href="/signup">Create account</a></p>`,
    ),
  );
});

publicRouter.post('/login', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const byIp = loginLimiter.take(`${req.ip}|${email}`);
  const byAccount = accountLoginLimiter.take(`${req.tenant.id}|${email}`);
  if (!byIp || !byAccount) return flashRedirect(req, res, '/login', 'error', 'Too many attempts. Wait 15 minutes and try again.');
  const user = await verifyLogin(req.tenant.id, req.body.email, req.body.password);
  if (!user) return flashRedirect(req, res, '/login', 'error', 'That email and password don’t match.');
  await startSession(req, res, user.id);
  res.redirect(303, safeNext(req.body.next));
});

publicRouter.post('/logout', async (req, res) => {
  await endSession(req, res);
  res.redirect(303, '/');
});

publicRouter.get('/forgot', (req, res) => {
  const t = req.tenant;
  res.send(
    authPage(
      req,
      'Forgot password',
      html`<h1>Forgot your password?</h1>
      <p class="lede">${t.name} support can send you a one-time link to set a new one${t.support_email ? html`: write to <a href="mailto:${t.support_email}">${t.support_email}</a>` : ''}. For your safety we never reset passwords over chat or phone.</p>
      <p><a href="/login">Back to log in</a></p>`,
    ),
  );
});

publicRouter.get('/reset/:token', async (req, res) => {
  const r = await resetLookup(String(req.params.token));
  if (!r) return res.status(410).send(authPage(req, 'Link expired', html`<h1>This link has expired</h1><p class="lede">Links work once and for a limited time. Ask for a new one.</p>`));
  res.send(
    authPage(
      req,
      'Set password',
      html`<h1>Set your password</h1>
      <p class="lede">For ${r.email}</p>
      <form method="post" action="/reset/${String(req.params.token)}" class="form">
        ${csrf(req)}
        ${r.full_name ? '' : field('Full name', html`<input name="full_name" required autocomplete="name">`)}
        ${field('New password', html`<input type="password" name="password" required minlength="10" autocomplete="new-password">`, 'At least 10 characters.')}
        <button class="btn wide">Save and log in</button>
      </form>`,
    ),
  );
});

publicRouter.post('/reset/:token', async (req, res) => {
  try {
    const u = await useReset(String(req.params.token), req.body.password, req.body.full_name);
    await startSession(req, res, u.id);
    // Later visits and logins should open in this person's bank.
    const t = await getTenant(u.tenant_id);
    if (t) chooseBank(res, t.slug);
    res.redirect(303, u.role === 'partner_admin' ? '/console' : '/app');
  } catch (e) {
    if (e instanceof AppError && e.status < 500) return flashRedirect(req, res, `/reset/${String(req.params.token)}`, 'error', e.message);
    throw e;
  }
});

/** Opens the app in a partner bank's brand, e.g. /b/kuzey. Custom domains do this automatically. */
publicRouter.get('/b/:slug', async (req, res) => {
  const t = await tenantBySlug(String(req.params.slug));
  if (!t || t.status !== 'active') throw notFound('No bank with that name');
  chooseBank(res, t.slug);
  // A plain link must never sign anyone out (any page could embed it). Someone signed in with
  // another bank stays signed in and is told how to switch.
  if (req.user && req.user.tenant_id !== t.id) {
    return flashRedirect(req, res, req.user.role === 'partner_admin' ? '/console' : '/app', 'error', `You're signed in with ${req.tenant.name}. Sign out first to open ${t.name}.`);
  }
  res.redirect(303, '/');
});

publicRouter.get('/offline', (req, res) => {
  res.send(layout(req, { title: 'Offline', nav: 'bare', body: html`<div class="auth"><h1>You're offline</h1><p class="lede">Balances and prices need a connection. This page will work again once you're back online.</p><a class="btn" href="/app">Try again</a></div>` }));
});

publicRouter.get('/healthz', (_req, res) => res.json({ ok: true }));

