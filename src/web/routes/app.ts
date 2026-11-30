import { Router, Request, Response } from 'express';
import { q } from '../../db/pool';
import { ALL_ASSETS, Asset, ASSETS, isAsset, isSaveAsset, SAVE_ASSETS, SaveAsset } from '../../lib/assets';
import { AppError, badRequest, notFound } from '../../lib/errors';
import { ago, date, dateTime, fullDate, lira, num, parseAmount, parseLiraToKurus, tryValue, units } from '../../lib/format';
import { html, raw, SafeHtml } from '../../lib/html';
import { uuid } from '../../lib/security';
import { audit } from '../../services/audit';
import { goldHistory, liraPriceState, pairPriceState, priceBook, PriceBook, priceTag, tradeBlock, tryPer } from '../../services/prices';
import {
  createRule, deleteRule, getRule, listRules, MULTIPLIERS, pendingSummary, Rule, ROUND_TO_OPTIONS, skipNext, sweepUser, updateRule, WEEKDAYS,
} from '../../services/savings';
import { importTransactions, parseStatement, recentTransactions, statementToTxns } from '../../services/transactions';
import { changePassword, deleteAccount } from '../../services/users';
import { balances, Balances, convert, deposit, previewConversion, SANDBOX_DEPOSIT_LIMIT, withdraw } from '../../services/wallet';
import { endSession, flashRedirect, requireUser } from '../session';
import { assetBadge, assetOptions, csrf, empty, field, lineChart, pager, postButton, progress } from '../views/components';
import { layout } from '../views/layout';

export const appRouter = Router();
appRouter.use(requireUser);

const page = (req: Request, title: string, body: SafeHtml, active: string) => layout(req, { title, body, nav: 'app', active });

/** Runs a form action; validation errors go back to the form as a message instead of an error page. */
async function act(req: Request, res: Response, back: string, fn: () => Promise<string | void>, okText?: string) {
  try {
    const msg = await fn();
    await flashRedirect(req, res, back, 'ok', msg || okText || 'Done.');
  } catch (e) {
    if (e instanceof AppError && e.status < 500) return flashRedirect(req, res, back, 'error', e.message);
    throw e;
  }
}

function enabled(req: Request): SaveAsset[] {
  return SAVE_ASSETS.filter((a) => req.tenant.assets_enabled.includes(a));
}

function wallets(req: Request): Asset[] {
  return ['TRY', ...enabled(req)].filter((a, i, arr) => arr.indexOf(a) === i) as Asset[];
}

function valueTry(book: PriceBook, a: Asset, u: number) {
  return u * tryPer(book, a);
}

function priceLine(book: PriceBook, a: Asset): string {
  if (a === 'TRY') return '';
  const tag = priceTag(liraPriceState(book, a));
  const per = a === 'XAU' ? 'gram' : a === 'USD' ? 'dollar' : 'token';
  return `${tryValue(tryPer(book, a))} per ${per}${tag ? ` (${tag})` : ''}`;
}

/** One sentence on where a price came from and whether it is live. */
function priceSource(book: PriceBook, a: Asset): string {
  const p = book[a];
  const state = liraPriceState(book, a);
  const fx = book.TRY;
  if (state === 'reference') return `Reference price, not live: the price feed has not answered yet.`;
  if (state === 'stale') {
    const old = new Date(p.fetchedAt) < new Date(fx.fetchedAt) || a === 'TRY' ? p : fx;
    return `Price out of date: last updated ${ago(old.fetchedAt)} from ${old.source}.`;
  }
  return `Live from ${p.source}, ${ago(p.fetchedAt)}.`;
}

// Onboarding: anyone who hasn't finished it lands there first.
appRouter.use((req, res, next) => {
  if (!req.user!.onboarded_at && !req.path.startsWith('/welcome') && req.method === 'GET' && req.path !== '/profile') return res.redirect('/app/welcome');
  next();
});

// ---------------- Home ----------------

appRouter.get('/', async (req, res) => {
  const u = req.user!;
  const [b, book, pending, ops, history, goals] = await Promise.all([
    balances(u.id),
    priceBook(),
    pendingSummary(u.id),
    recentOperations(u.id, 6, 0),
    goldHistory(30),
    q(`SELECT * FROM goals WHERE user_id=$1 ORDER BY reached_at NULLS FIRST, created_at LIMIT 2`, [u.id]),
  ]);
  const list = wallets(req);
  const total = list.reduce((s, a) => s + valueTry(book, a, b[a]), 0);
  const totalUsd = total * book.TRY.usd;
  const saved = list.filter((a) => a !== 'TRY').reduce((s, a) => s + valueTry(book, a, b[a]), 0);
  const pendingTotal = pending.reduce((s, p) => s + p.totalKurus, 0);
  const firstName = (u.full_name || '').split(' ')[0];
  const isEmpty = total === 0 && !ops.length;

  const body = html`
  <section class="hero">
    <p class="eyebrow">${firstName ? `${firstName}, everything you hold` : 'Everything you hold'}</p>
    <h1 class="big">${tryValue(total)}</h1>
    <p class="sub">${'$' + num(totalUsd, 2)} at today's rate · ${tryValue(saved)} of it saved outside lira</p>
    <div class="actions">
      <a class="btn" href="/app/move">Move money</a>
      <a class="btn ghost" href="/app/add">Add test money</a>
    </div>
  </section>

  ${isEmpty
    ? html`<section class="panel callout">
        <h2>Start with some test money</h2>
        <p>Add lira or dollars to your sandbox balance, then move it into gold, USDC or the Treasury fund at market prices. Nothing here touches real money.</p>
        <a class="btn" href="/app/add">Add test money</a>
      </section>`
    : ''}

  ${pendingTotal > 0
    ? html`<section class="pending">
        <div><strong>${lira(pendingTotal)}</strong> waiting to be saved
        <span class="hint">${pending.map((p) => `${lira(p.totalKurus)} into ${ASSETS[p.asset].short.toLowerCase()}`).join(', ')}. ${b.TRY * 100 < pendingTotal ? 'Add lira to your balance to cover it.' : `Batches of ${lira(req.tenant.min_purchase_kurus)} are bought automatically.`}</span></div>
        ${postButton(req, '/app/save/now', 'Save now', { cls: 'btn small' })}
      </section>`
    : ''}

  <section class="ledger">
    <h2 class="section-title">Wallets</h2>
    ${list.map((a) => html`<a class="row wallet" href="/app/wallet/${a}">
        ${assetBadge(a)}
        <span class="row-main"><span class="row-title">${ASSETS[a].name}</span><span class="row-sub">${a === 'TRY' ? 'Spending balance' : priceLine(book, a)}</span></span>
        <span class="row-figs"><span class="fig">${units(a, b[a])}</span>${a === 'TRY' ? '' : html`<span class="row-sub">${tryValue(valueTry(book, a, b[a]))}</span>`}</span>
      </a>`)}
  </section>

  <div class="split">
    <section class="panel">
      <h2 class="section-title">Gold, lira per gram</h2>
      <p class="fig-lg">${tryValue(tryPer(book, 'XAU'))}</p>
      ${lineChart(history.map((h) => h.tryPerGram), { label: 'Gold price over the last 30 days', h: 70 })}
      <p class="hint">${priceSource(book, 'XAU')} Dollar at ${tryValue(1 / book.TRY.usd)}${priceTag(liraPriceState(book, 'USD')) ? ` (${priceTag(liraPriceState(book, 'USD'))})` : ''}.</p>
    </section>
    <section class="panel">
      <h2 class="section-title">Goals</h2>
      ${goals.length
        ? goals.map((g: any) => {
            const pct = (b[g.asset as Asset] / Number(g.target_units)) * 100;
            return html`<div class="goal"><div class="goal-head"><span>${g.name}</span><span class="fig">${units(g.asset, b[g.asset as Asset])} / ${units(g.asset, g.target_units)}</span></div>${progress(pct)}</div>`;
          })
        : html`<p class="hint">Set a target, like 10 grams of gold by summer, and track it here.</p>`}
      <a class="link" href="/app/goals">${goals.length ? 'All goals' : 'Set a goal'}</a>
    </section>
  </div>

  <section class="ledger">
    <div class="section-head"><h2 class="section-title">Recent</h2><a class="link" href="/app/activity">All activity</a></div>
    ${ops.length ? ops.map(opRow) : html`<p class="hint">Your deposits, moves and automatic saves will show here.</p>`}
  </section>`;
  res.send(page(req, 'Home', body, 'home'));
});

// ---------------- Wallet detail ----------------

appRouter.get('/wallet/:asset', async (req, res) => {
  const a = String(req.params.asset).toUpperCase();
  if (!isAsset(a) || !wallets(req).includes(a)) throw notFound('Wallet not found');
  const u = req.user!;
  const [b, book, ops] = await Promise.all([balances(u.id), priceBook(), recentOperations(u.id, 30, 0, a)]);
  const m = ASSETS[a];
  const body = html`
  <a class="back" href="/app">← Home</a>
  <section class="hero">
    <p class="eyebrow">${assetBadge(a)} ${m.name}</p>
    <h1 class="big">${units(a, b[a])}</h1>
    ${a === 'TRY' ? '' : html`<p class="sub">Worth ${tryValue(valueTry(book, a, b[a]))} · ${priceLine(book, a)}</p>`}
    <div class="actions">
      ${a === 'TRY' || a === 'USD'
        ? html`<a class="btn" href="/app/add?asset=${a}">Add test money</a><a class="btn ghost" href="/app/withdraw?asset=${a}">Withdraw</a>`
        : html`<a class="btn" href="/app/move?to=${a}">Buy</a><a class="btn ghost" href="/app/move?from=${a}&to=TRY">Sell to lira</a>`}
    </div>
  </section>
  <section class="panel prose"><p>${m.blurb}</p>${a === 'BENJI' ? html`<p class="hint">In this sandbox BENJI is priced at the fund's $1.00 target and the daily dividend is not simulated. Holding the real fund requires Franklin Templeton's investor onboarding.</p>` : ''}${a === 'USDC' ? html`<p class="hint">Sandbox only: no tokens are minted or sent on the Stellar network.</p>` : ''}</section>
  <section class="ledger">
    <h2 class="section-title">History</h2>
    ${ops.length ? ops.map(opRow) : html`<p class="hint">Nothing yet.</p>`}
  </section>`;
  res.send(page(req, m.name, body, 'home'));
});

// ---------------- Add test money / withdraw ----------------

appRouter.get('/add', async (req, res) => {
  const asset = req.query.asset === 'USD' ? 'USD' : 'TRY';
  const body = html`
  <a class="back" href="/app">← Home</a>
  <h1>Add test money</h1>
  <p class="lede">This is a sandbox. The money is pretend, so you can try everything without a bank account. Prices come from market feeds, and the app tells you when one is out of date.</p>
  <form method="post" action="/app/add" class="form narrow">
    ${csrf(req)}
    <div class="seg" role="radiogroup" aria-label="Currency">
      <label><input type="radio" name="asset" value="TRY" ${asset === 'TRY' ? raw('checked') : ''}><span>Lira</span></label>
      <label><input type="radio" name="asset" value="USD" ${asset === 'USD' ? raw('checked') : ''}><span>Dollars</span></label>
    </div>
    ${field('Amount', html`<input name="amount" inputmode="decimal" autocomplete="off" required placeholder="5.000" class="amount">`, `Up to ₺${num(SANDBOX_DEPOSIT_LIMIT.TRY, 0)} or $${num(SANDBOX_DEPOSIT_LIMIT.USD, 0)} at a time.`)}
    <div class="chips" data-fill="amount">${['1000', '5000', '25000'].map((v) => html`<button type="button" class="chip" data-value="${v}">${num(Number(v), 0)}</button>`)}</div>
    <button class="btn wide">Add to balance</button>
  </form>`;
  res.send(page(req, 'Add test money', body, 'home'));
});

appRouter.post('/add', (req, res) =>
  act(req, res, '/app', async () => {
    const amount = parseAmount(req.body.amount);
    if (amount === null) throw badRequest('Enter an amount');
    await deposit(req.user!.id, req.body.asset, amount, 'customer');
    return `${units(req.body.asset as Asset, amount)} of test money added.`;
  }),
);

appRouter.get('/withdraw', async (req, res) => {
  const asset = req.query.asset === 'USD' ? 'USD' : 'TRY';
  const b = await balances(req.user!.id);
  const body = html`
  <a class="back" href="/app">← Home</a>
  <h1>Withdraw</h1>
  <p class="lede">Sends cash back to the bank account linked by ${req.tenant.name}. In the sandbox it simply leaves your balance.</p>
  <form method="post" action="/app/withdraw" class="form narrow">
    ${csrf(req)}
    ${field('From', html`<select name="asset">${assetOptions(['TRY', 'USD'], asset, b)}</select>`)}
    ${field('Amount', html`<input name="amount" inputmode="decimal" autocomplete="off" required class="amount">`)}
    <button class="btn wide">Withdraw</button>
  </form>`;
  res.send(page(req, 'Withdraw', body, 'home'));
});

appRouter.post('/withdraw', (req, res) =>
  act(req, res, '/app', async () => {
    const amount = parseAmount(req.body.amount);
    if (amount === null) throw badRequest('Enter an amount');
    await withdraw(req.user!.id, req.body.asset, amount, 'customer');
    return `${units(req.body.asset as Asset, amount)} withdrawn.`;
  }),
);

// ---------------- Move (convert) ----------------

appRouter.get('/move', async (req, res) => {
  const [b, book] = await Promise.all([balances(req.user!.id), priceBook()]);
  const list = wallets(req);
  const from = isAsset(req.query.from) && list.includes(req.query.from) ? req.query.from : 'TRY';
  const toDefault = isAsset(req.query.to) && list.includes(req.query.to) ? req.query.to : list.find((a) => a !== from) || 'XAU';
  const body = html`
  <h1>Move money</h1>
  <p class="lede">Convert between your wallets at the latest price. ${req.tenant.spread_bps ? `${req.tenant.name} charges ${num(req.tenant.spread_bps / 100, 2)}% per conversion.` : 'No conversion fee.'}</p>
  <form method="post" action="/app/move/review" class="form narrow" id="move-form">
    ${csrf(req)}
    ${field('From', html`<select name="from" id="from">${assetOptions(list, from, b)}</select>`)}
    <button type="button" class="swap" id="swap" aria-label="Swap from and to">⇅</button>
    ${field('To', html`<select name="to" id="to">${assetOptions(list, toDefault, b)}</select>`)}
    <label class="field"><span class="label">Amount <button type="button" class="link small" id="max" data-balances='${JSON.stringify(b)}'>Use all</button></span>
      <input name="amount" id="amount" inputmode="decimal" autocomplete="off" required class="amount"></label>
    <p class="quote" id="quote" aria-live="polite"></p>
    <button class="btn wide">Review</button>
  </form>
  <section class="panel prices">
    <h2 class="section-title">${book.stale ? 'Prices' : 'Live prices'}</h2>
    <dl>${(['XAU', 'USD', 'USDC', 'BENJI'] as Asset[]).filter((a) => list.includes(a)).map((a) => html`<div><dt>${ASSETS[a].name}</dt><dd class="fig">${priceLine(book, a)}</dd></div>`)}</dl>
    <p class="hint">${book.stale ? 'Some prices are not live right now, as marked above. Conversions use the last known price.' : `Updated ${ago(book.XAU.fetchedAt)}.`}</p>
  </section>`;
  res.send(page(req, 'Move money', body, 'move'));
});

function parseMove(req: Request, src: any = req.body) {
  const { from, to } = src;
  if (!isAsset(from) || !isAsset(to)) throw badRequest('Pick both wallets');
  const list = wallets(req);
  if (!list.includes(from) || !list.includes(to)) throw badRequest('That wallet is not offered');
  if (from === to) throw badRequest('Pick two different wallets');
  const amount = parseAmount(src.amount);
  if (amount === null || amount <= 0) throw badRequest('Enter an amount above zero');
  return { from, to, amount };
}

appRouter.get('/move/quote', async (req, res) => {
  try {
    const { from, to, amount } = parseMove(req, req.query);
    const qt = await previewConversion(req.user!.id, from, to, amount);
    const book = await priceBook();
    const blocked = tradeBlock(book, from, to);
    if (blocked) return res.json({ ok: false, text: blocked.replace(', so nothing was converted', ', so this move cannot go ahead') });
    const tag = priceTag(pairPriceState(book, from, to));
    res.json({ ok: true, text: `You get about ${units(to, qt.toUnits)}${qt.feeUnits ? `, after a ${units(from, qt.feeUnits)} fee` : ''}.${tag ? ` Priced with a ${tag === 'out of date' ? 'price that is out of date' : tag}.` : ''}` });
  } catch (e: any) {
    res.json({ ok: false, text: e instanceof AppError ? e.message : 'Could not price that right now.' });
  }
});

function reviewPriceNote(book: PriceBook, from: Asset, to: Asset): string {
  const state = pairPriceState(book, from, to);
  const a = to === 'TRY' || to === 'USD' ? from : to;
  if (state === 'reference') return 'Reference price, not live: the price feed has not answered yet.';
  // The rate is as old as the older of its two prices.
  const older = [from, to].filter((x) => x !== 'USD').map((x) => book[x]).sort((p, q) => +new Date(p.fetchedAt) - +new Date(q.fetchedAt))[0] ?? book[a];
  if (state === 'stale') return `Price out of date: last updated ${ago(older.fetchedAt)} from ${older.source}.`;
  return `Live price from ${book[a].source}, ${ago(older.fetchedAt)}.`;
}

appRouter.post('/move/review', async (req, res) => {
  let m;
  try {
    m = parseMove(req);
  } catch (e) {
    if (e instanceof AppError) return flashRedirect(req, res, '/app/move', 'error', e.message);
    throw e;
  }
  const [qt, b, book] = await Promise.all([previewConversion(req.user!.id, m.from, m.to, m.amount), balances(req.user!.id), priceBook()]);
  if (b[m.from] + 1e-9 < m.amount) return flashRedirect(req, res, `/app/move?from=${m.from}&to=${m.to}`, 'error', `You have ${units(m.from, b[m.from])}.`);
  const blocked = tradeBlock(book, m.from, m.to);
  if (blocked) return flashRedirect(req, res, `/app/move?from=${m.from}&to=${m.to}`, 'error', blocked.replace(', so nothing was converted', ', so this move cannot go ahead'));
  const body = html`
  <a class="back" href="/app/move?from=${m.from}&to=${m.to}">← Change</a>
  <h1>Check and confirm</h1>
  <section class="receipt">
    <div class="r-row"><span>You move</span><span class="fig">${units(m.from, qt.fromUnits)}</span></div>
    ${qt.feeUnits ? html`<div class="r-row"><span>Fee (${num(qt.spreadBps / 100, 2)}%)</span><span class="fig">${units(m.from, qt.feeUnits)}</span></div>` : ''}
    <div class="r-row"><span>Rate</span><span class="fig">1 ${ASSETS[m.from].unit} = ${num(qt.rate, m.to === 'XAU' ? 6 : 4)} ${ASSETS[m.to].unit}</span></div>
    <div class="r-row total"><span>You get</span><span class="fig">${units(m.to, qt.toUnits)}</span></div>
  </section>
  <p class="hint">${reviewPriceNote(book, m.from, m.to)} The final amount uses the price at the moment you confirm.</p>
  <form method="post" action="/app/move" class="form narrow">
    ${csrf(req)}
    <input type="hidden" name="from" value="${m.from}"><input type="hidden" name="to" value="${m.to}"><input type="hidden" name="amount" value="${String(m.amount)}">
    <button class="btn wide">Confirm</button>
  </form>`;
  res.send(page(req, 'Confirm', body, 'move'));
});

appRouter.post('/move', (req, res) =>
  act(req, res, '/app', async () => {
    const m = parseMove(req);
    const r = await convert(req.user!.id, m.from, m.to, m.amount, 'customer');
    return `Moved ${units(m.from, r.quote.fromUnits)} into ${units(m.to, r.quote.toUnits)}.`;
  }),
);

// ---------------- Auto-save rules ----------------

function ruleSummary(r: Rule): string {
  const dest = ASSETS[r.asset].short.toLowerCase();
  if (r.kind === 'roundup')
    return `Round up every purchase to the next ${lira(r.round_to_kurus!)}${r.multiplier > 1 ? `, times ${r.multiplier}` : ''}, into ${dest}${r.monthly_cap_kurus ? `. Up to ${lira(r.monthly_cap_kurus)} a month` : ''}.`;
  const when = r.frequency === 'weekly' ? `every ${WEEKDAYS[r.day_of_week ?? 1]}` : `on day ${r.day_of_month} of each month`;
  return `${lira(r.amount_kurus!)} into ${dest} ${when}.`;
}

appRouter.get('/save', async (req, res) => {
  const u = req.user!;
  const [rules, pending, stats] = await Promise.all([
    listRules(u.id),
    pendingSummary(u.id),
    q(`SELECT rule_id, SUM(amount_kurus)::bigint AS total, COUNT(*)::int AS n FROM contributions WHERE user_id=$1 AND status='invested' GROUP BY rule_id`, [u.id]),
  ]);
  const statFor = (id: string) => stats.find((s: any) => s.rule_id === id);
  const pendingTotal = pending.reduce((s, p) => s + p.totalKurus, 0);
  const body = html`
  <h1>Auto-save</h1>
  <p class="lede">Rules that move lira into savings for you. Round-ups come from the purchases ${req.tenant.name} sends us, or a statement you import.</p>
  ${pendingTotal
    ? html`<section class="pending"><div><strong>${lira(pendingTotal)}</strong> waiting <span class="hint">Bought automatically in batches of ${lira(req.tenant.min_purchase_kurus)}.</span></div>${postButton(req, '/app/save/now', 'Save now', { cls: 'btn small' })}</section>`
    : ''}
  <section class="ledger">
    ${rules.length
      ? rules.map((r) => {
          const s: any = statFor(r.id);
          return html`<div class="row rule ${r.status}">
            ${assetBadge(r.asset)}
            <span class="row-main"><span class="row-title">${r.kind === 'roundup' ? 'Round-ups' : r.frequency === 'weekly' ? 'Weekly save' : 'Monthly save'}${r.status === 'paused' ? html` <span class="tag">Paused</span>` : ''}</span>
              <span class="row-sub">${ruleSummary(r)}</span>
              <span class="row-sub">${s ? `${lira(Number(s.total))} saved so far` : 'Nothing saved by this rule yet'}${r.kind === 'recurring' && r.status === 'active' && r.next_run_at ? ` · next ${fullDate(r.next_run_at)}` : ''}</span></span>
            <span class="row-actions">
              <a class="link" href="/app/save/${r.id}">Edit</a>
              ${postButton(req, `/app/save/${r.id}/${r.status === 'active' ? 'pause' : 'resume'}`, r.status === 'active' ? 'Pause' : 'Resume')}
              ${r.kind === 'recurring' && r.status === 'active' ? postButton(req, `/app/save/${r.id}/skip`, 'Skip next') : ''}
            </span>
          </div>`;
        })
      : empty('No rules yet', 'Start with round-ups: every purchase rounds up to the next ₺5 and the change goes into gold.')}
  </section>
  <section class="panel">
    <h2>New rule</h2>
    ${ruleForm(req, undefined)}
  </section>
  <section class="ledger">
    <div class="section-head"><h2 class="section-title">Purchases</h2><a class="link" href="/app/purchases">Import a statement</a></div>
    <p class="hint">Round-ups need your card purchases. ${req.tenant.name} can send them automatically through the API, or you can import a CSV statement from your bank.</p>
  </section>`;
  res.send(page(req, 'Auto-save', body, 'save'));
});

function ruleForm(req: Request, r?: Rule): SafeHtml {
  const kind = r?.kind ?? 'roundup';
  const list = enabled(req);
  const action = r ? `/app/save/${r.id}` : '/app/save';
  return html`<form method="post" action="${action}" class="form rule-form" data-kind="${kind}" data-freq="${r?.frequency ?? 'weekly'}">
    ${csrf(req)}
    ${r
      ? html`<input type="hidden" name="kind" value="${kind}">`
      : html`<div class="seg" role="radiogroup" aria-label="Rule type">
        <label><input type="radio" name="kind" value="roundup" checked><span>Round-ups</span></label>
        <label><input type="radio" name="kind" value="recurring"><span>Fixed amount</span></label>
      </div>`}
    ${field('Save into', html`<select name="asset">${assetOptions(list, r?.asset ?? list[0])}</select>`)}
    <div class="only-roundup">
      ${field('Round each purchase up to the next', html`<select name="round_to">${ROUND_TO_OPTIONS.map((v) => html`<option value="${v}" ${(r?.round_to_kurus ?? req.tenant.default_round_to) === v ? raw('selected') : ''}>${lira(v)}</option>`)}</select>`, 'A ₺47,30 coffee with ₺5 rounding saves ₺2,70.')}
      ${field('Multiply the change', html`<select name="multiplier">${MULTIPLIERS.map((v) => html`<option value="${v}" ${(r?.multiplier ?? 1) === v ? raw('selected') : ''}>${v}x</option>`)}</select>`)}
      ${field('Monthly limit (optional)', html`<input name="monthly_cap" inputmode="decimal" autocomplete="off" placeholder="No limit" value="${r?.monthly_cap_kurus ? String(r.monthly_cap_kurus / 100) : ''}">`)}
      ${r ? '' : html`<label class="check"><input type="checkbox" name="include_last_30_days"> Also round up purchases from the last 30 days</label>`}
    </div>
    <div class="only-recurring">
      ${field('Amount', html`<input name="amount" inputmode="decimal" autocomplete="off" placeholder="500" value="${r?.amount_kurus ? String(r.amount_kurus / 100) : ''}">`)}
      ${field('How often', html`<select name="frequency"><option value="weekly" ${r?.frequency === 'weekly' ? raw('selected') : ''}>Weekly</option><option value="monthly" ${r?.frequency === 'monthly' ? raw('selected') : ''}>Monthly</option></select>`)}
      <div class="f-dow">${field('Day of the week', html`<select name="day_of_week">${WEEKDAYS.map((d, i) => html`<option value="${i}" ${(r?.day_of_week ?? 1) === i ? raw('selected') : ''}>${d}</option>`)}</select>`)}</div>
      <div class="f-dom">${field('Day of the month', html`<select name="day_of_month">${Array.from({ length: 28 }, (_, i) => i + 1).map((d) => html`<option value="${d}" ${(r?.day_of_month ?? 1) === d ? raw('selected') : ''}>${d}</option>`)}</select>`, 'Runs at 09:00 Istanbul time.')}</div>
    </div>
    <button class="btn">${r ? 'Save changes' : 'Create rule'}</button>
  </form>`;
}

function ruleInput(body: any) {
  const cap = String(body.monthly_cap || '').trim();
  return {
    kind: body.kind,
    asset: body.asset,
    round_to_kurus: body.round_to,
    multiplier: body.multiplier,
    monthly_cap_kurus: cap ? parseLiraToKurus(cap) ?? -1 : null,
    amount_kurus: body.kind === 'recurring' ? parseLiraToKurus(body.amount) ?? -1 : undefined,
    frequency: body.frequency,
    day_of_week: body.day_of_week,
    day_of_month: body.day_of_month,
    include_last_30_days: body.include_last_30_days,
  };
}

appRouter.post('/save', (req, res) =>
  act(req, res, '/app/save', async () => {
    const r = await createRule(req.user!.id, ruleInput(req.body), 'customer');
    return r.kind === 'roundup' ? 'Round-ups are on.' : `Scheduled. First save on ${fullDate(r.next_run_at!)}.`;
  }),
);

appRouter.post('/save/now', (req, res) =>
  act(req, res, req.get('referer')?.includes('/app/save') ? '/app/save' : '/app', async () => {
    const r = await sweepUser(req.user!.id, true);
    if (!r.converted && r.waitingForPrices) throw badRequest(`Prices are out of date right now. ${lira(r.waitingForPrices)} will be saved once they are live again.`);
    if (!r.converted && r.waiting) throw badRequest(`Add lira to your balance first. ${lira(r.waiting)} is waiting.`);
    return r.converted ? `${lira(r.converted)} saved.` : 'Nothing is waiting right now.';
  }),
);

appRouter.get('/save/:id', async (req, res) => {
  const r = await getRule(req.user!.id, String(req.params.id));
  const body = html`
  <a class="back" href="/app/save">← Auto-save</a>
  <h1>${r.kind === 'roundup' ? 'Round-ups' : 'Scheduled save'}</h1>
  <p class="lede">${ruleSummary(r)}</p>
  <section class="panel">${ruleForm(req, r)}</section>
  <section class="danger-zone">
    ${postButton(req, `/app/save/${r.id}/delete`, 'Delete this rule', { cls: 'btn danger', confirm: 'Delete this rule? Money already saved stays in your wallet; anything still waiting is cancelled.' })}
  </section>`;
  res.send(page(req, 'Edit rule', body, 'save'));
});

appRouter.post('/save/:id', (req, res) =>
  act(req, res, '/app/save', async () => {
    await updateRule(req.user!.id, String(req.params.id), ruleInput(req.body), 'customer');
    return 'Rule updated.';
  }),
);

for (const [path, status, msg] of [['pause', 'paused', 'Rule paused.'], ['resume', 'active', 'Rule resumed.']] as const) {
  appRouter.post(`/save/:id/${path}`, (req, res) =>
    act(req, res, '/app/save', async () => {
      await updateRule(req.user!.id, String(req.params.id), { status }, 'customer');
      return msg;
    }),
  );
}

appRouter.post('/save/:id/skip', (req, res) =>
  act(req, res, '/app/save', async () => {
    const r = await skipNext(req.user!.id, String(req.params.id), 'customer');
    return `Skipped. Next save on ${fullDate(r.next_run_at!)}.`;
  }),
);

appRouter.post('/save/:id/delete', (req, res) =>
  act(req, res, '/app/save', async () => {
    await deleteRule(req.user!.id, String(req.params.id), 'customer');
    return 'Rule deleted.';
  }),
);

// ---------------- Purchases & statement import ----------------

appRouter.get('/purchases', async (req, res) => {
  const pageNo = Math.max(1, Number(req.query.page) || 1);
  const rows = await recentTransactions(req.user!.id, 41, (pageNo - 1) * 40);
  const body = html`
  <a class="back" href="/app/save">← Auto-save</a>
  <h1>Purchases</h1>
  <p class="lede">Card purchases we round up. ${req.tenant.name} sends these automatically once connected; you can also import a statement from any bank.</p>
  <section class="panel">
    <h2>Import a statement</h2>
    <form method="post" action="/app/purchases/preview" class="form" id="csv-form">
      ${csrf(req)}
      <label class="drop"><input type="file" accept=".csv,text/csv" id="csv-file"><span>Choose a CSV export from your bank</span></label>
      <textarea name="csv" id="csv-text" rows="6" placeholder="Tarih;Açıklama;Tutar&#10;24.11.2026;MIGROS KADIKOY;-187,45" spellcheck="false"></textarea>
      <p class="hint">Works with Turkish and English headers (Tarih, Açıklama, Tutar or Date, Description, Amount). Importing the same file twice won't double count.</p>
      <button class="btn">Preview</button>
    </form>
  </section>
  <section class="ledger">
    <h2 class="section-title">Latest purchases</h2>
    ${rows.length
      ? rows.slice(0, 40).map((t: any) => html`<div class="row">
          <span class="row-main"><span class="row-title">${t.merchant}</span><span class="row-sub">${dateTime(t.occurred_at)} · ${t.category} · ${t.origin === 'api' ? 'from bank' : 'imported'}</span></span>
          <span class="row-figs"><span class="fig">${t.amount_kurus < 0 ? '+' : ''}${lira(Math.abs(t.amount_kurus))}</span>${Number(t.roundup_kurus) ? html`<span class="row-sub plus">+${lira(Number(t.roundup_kurus))} saved</span>` : ''}</span>
        </div>`)
      : empty('No purchases yet', 'Import a statement above, or connect through your bank.')}
    ${pager('/app/purchases', pageNo, rows.length > 40)}
  </section>`;
  res.send(page(req, 'Purchases', body, 'save'));
});

appRouter.post('/purchases/preview', async (req, res) => {
  let st;
  try {
    st = parseStatement(String(req.body.csv || ''));
  } catch (e) {
    if (e instanceof AppError) return flashRedirect(req, res, '/app/purchases', 'error', e.message);
    throw e;
  }
  const spends = st.rows.filter((r) => r.amountKurus > 0);
  const total = spends.reduce((s, r) => s + r.amountKurus, 0);
  const rules = (await listRules(req.user!.id)).filter((r) => r.kind === 'roundup' && r.status === 'active');
  const body = html`
  <a class="back" href="/app/purchases">← Purchases</a>
  <h1>Looks right?</h1>
  <p class="lede">${st.rows.length} transactions found, ${spends.length} of them purchases totalling ${lira(total)}.${st.skipped ? ` ${st.skipped} rows couldn't be read and will be skipped.` : ''}</p>
  <p class="hint">Columns used: ${st.columns.date}, ${st.columns.merchant}, ${st.columns.amount}. Purchases are the ${st.spendSign} amounts. ${rules.length ? 'Round-ups apply to purchases made after each rule started (or up to 30 days before, if you chose that).' : 'You have no round-up rule yet, so nothing will be saved until you add one.'}</p>
  <section class="ledger compact">
    ${st.rows.slice(0, 12).map((r) => html`<div class="row"><span class="row-main"><span class="row-title">${r.merchant}</span><span class="row-sub">${date(r.date)}</span></span><span class="fig">${r.amountKurus < 0 ? '+' : ''}${lira(Math.abs(r.amountKurus))}</span></div>`)}
    ${st.rows.length > 12 ? html`<p class="hint">and ${st.rows.length - 12} more</p>` : ''}
  </section>
  <form method="post" action="/app/purchases/import" class="form">
    ${csrf(req)}<textarea name="csv" hidden>${String(req.body.csv)}</textarea>
    <button class="btn">Import ${st.rows.length} transactions</button>
  </form>`;
  res.send(page(req, 'Preview import', body, 'save'));
});

appRouter.post('/purchases/import', (req, res) =>
  act(req, res, '/app/purchases', async () => {
    const st = parseStatement(String(req.body.csv || ''));
    const r = await importTransactions(req.user!.tenant_id, req.user!.id, statementToTxns(req.user!.id, st), 'csv', 'customer');
    return `Imported ${r.inserted} purchases${r.duplicates ? ` (${r.duplicates} were already here)` : ''}. ${r.roundups_created ? `${r.roundups_created} round-ups worth ₺${num(Number(r.roundups_total), 2)} queued.` : ''}`;
  }),
);

// ---------------- Activity ----------------

async function recentOperations(userId: string, limit: number, offset: number, asset?: Asset, type?: string) {
  return q(
    `SELECT o.*, (SELECT json_agg(json_build_object('kind', kind, 'n', n)) FROM
         (SELECT kind, COUNT(*) AS n FROM contributions c WHERE c.operation_id=o.id GROUP BY kind) k) AS parts
       FROM operations o
      WHERE o.user_id=$1 AND ($4::text IS NULL OR o.from_asset=$4 OR o.to_asset=$4) AND ($5::text IS NULL OR o.type=$5)
      ORDER BY o.created_at DESC LIMIT $2 OFFSET $3`,
    [userId, limit, offset, asset ?? null, type ?? null],
  );
}

function opTitle(o: any): string {
  const s = (a: string) => ASSETS[a as Asset]?.short ?? a;
  switch (o.type) {
    case 'deposit':
      return `Test money added`;
    case 'withdrawal':
      return `Withdrawn to bank`;
    case 'auto_save': {
      const parts: { kind: string; n: number }[] = o.parts || [];
      const label = parts
        .map((p) => (p.kind === 'roundup' ? `${p.n} round-up${p.n > 1 ? 's' : ''}` : p.kind === 'recurring' ? 'Scheduled save' : 'Save'))
        .join(' + ');
      return `${label || 'Auto-save'} → ${s(o.to_asset)}`;
    }
    default:
      return `${s(o.from_asset)} → ${s(o.to_asset)}`;
  }
}

function opRow(o: any): SafeHtml {
  const main = o.to_asset && o.type !== 'withdrawal' ? o.to_asset : o.from_asset;
  const sign = o.type === 'withdrawal' ? '−' : '+';
  const fig = o.type === 'withdrawal' ? units(o.from_asset, o.from_units) : units(o.to_asset, o.to_units);
  return html`<div class="row op">
    ${assetBadge(main)}
    <span class="row-main"><span class="row-title">${opTitle(o)}</span><span class="row-sub">${dateTime(o.created_at)}${o.from_asset && o.type !== 'withdrawal' ? ` · paid ${units(o.from_asset, o.from_units)}` : ''}${Number(o.fee_units) ? ` · fee ${units(o.from_asset, o.fee_units)}` : ''}${o.source === 'api' ? ' · via bank' : ''}</span></span>
    <span class="fig ${sign === '+' ? 'plus' : ''}">${sign}${fig.replace(/^−/, '')}</span>
  </div>`;
}

appRouter.get('/activity', async (req, res) => {
  const pageNo = Math.max(1, Number(req.query.page) || 1);
  const type = ['deposit', 'withdrawal', 'conversion', 'auto_save'].includes(String(req.query.type)) ? String(req.query.type) : undefined;
  const ops = await recentOperations(req.user!.id, 31, (pageNo - 1) * 30, undefined, type);
  const filters: [string | undefined, string][] = [[undefined, 'All'], ['auto_save', 'Auto-saves'], ['conversion', 'Moves'], ['deposit', 'Added'], ['withdrawal', 'Withdrawn']];
  const body = html`
  <h1>Activity</h1>
  <nav class="filters">${filters.map(([v, l]) => html`<a href="/app/activity${v ? `?type=${v}` : ''}" class="${type === v ? 'on' : ''}">${l}</a>`)}<a href="/app/purchases">Purchases</a></nav>
  <section class="ledger">
    ${ops.length ? ops.slice(0, 30).map(opRow) : empty('Nothing here yet', 'Add test money or set up auto-save to get started.')}
    ${pager('/app/activity', pageNo, ops.length > 30, type ? `&type=${type}` : '')}
  </section>`;
  res.send(page(req, 'Activity', body, 'activity'));
});

// ---------------- Goals ----------------

appRouter.get('/goals', async (req, res) => {
  const [goals, b] = await Promise.all([q(`SELECT * FROM goals WHERE user_id=$1 ORDER BY reached_at NULLS FIRST, created_at`, [req.user!.id]), balances(req.user!.id)]);
  const list = enabled(req);
  const body = html`
  <a class="back" href="/app">← Home</a>
  <h1>Goals</h1>
  <section class="ledger">
    ${goals.length
      ? goals.map((g: any) => {
          const have = b[g.asset as Asset];
          const pct = (have / Number(g.target_units)) * 100;
          return html`<div class="goal row-block">
            <div class="goal-head"><span class="row-title">${g.name}${g.reached_at ? html` <span class="tag ok">Reached</span>` : ''}</span><span class="fig">${units(g.asset, have)} / ${units(g.asset, g.target_units)}</span></div>
            ${progress(pct)}
            <div class="goal-foot"><span class="hint">${g.target_date ? `By ${fullDate(g.target_date)}` : 'No deadline'} · ${num(Math.min(100, pct), 0)}%</span>${postButton(req, `/app/goals/${g.id}/delete`, 'Remove', { confirm: 'Remove this goal?' })}</div>
          </div>`;
        })
      : empty('No goals yet', 'A target keeps the habit going. Try 10 grams of gold, or $500 in the Treasury fund.')}
  </section>
  <section class="panel">
    <h2>New goal</h2>
    <form method="post" action="/app/goals" class="form">
      ${csrf(req)}
      ${field('Name', html`<input name="name" required maxlength="60" placeholder="Wedding gold">`)}
      <div class="two">
        ${field('In', html`<select name="asset">${assetOptions(list, list[0])}</select>`)}
        ${field('Target', html`<input name="target" inputmode="decimal" required placeholder="10">`, 'Grams for gold, dollars or tokens otherwise.')}
      </div>
      ${field('By (optional)', html`<input type="date" name="target_date">`)}
      <button class="btn">Add goal</button>
    </form>
  </section>`;
  res.send(page(req, 'Goals', body, 'home'));
});

appRouter.post('/goals', (req, res) =>
  act(req, res, '/app/goals', async () => {
    const name = String(req.body.name || '').trim().slice(0, 60);
    if (name.length < 2) throw badRequest('Give the goal a name');
    if (!isSaveAsset(req.body.asset)) throw badRequest('Pick what to save');
    const target = parseAmount(req.body.target);
    if (!target || target <= 0 || target > 1e9) throw badRequest('Enter a target above zero');
    const d = String(req.body.target_date || '');
    if (d && (!/^\d{4}-\d{2}-\d{2}$/.test(d) || new Date(d) < new Date(new Date().toDateString()))) throw badRequest('Pick a date in the future');
    await q(`INSERT INTO goals (id, user_id, name, asset, target_units, target_date) VALUES ($1,$2,$3,$4,$5,$6)`, [uuid(), req.user!.id, name, req.body.asset, target, d || null]);
    await audit(req.user!.tenant_id, req.user!.id, 'customer', 'goal.created', { asset: req.body.asset });
    return 'Goal added.';
  }),
);

appRouter.post('/goals/:id/delete', (req, res) =>
  act(req, res, '/app/goals', async () => {
    if (!/^[0-9a-f-]{36}$/i.test(String(req.params.id))) throw notFound();
    await q(`DELETE FROM goals WHERE id=$1 AND user_id=$2`, [req.params.id, req.user!.id]);
    return 'Goal removed.';
  }),
);

// ---------------- Onboarding ----------------

appRouter.get('/welcome', async (req, res) => {
  const step = Math.min(3, Math.max(1, Number(req.query.step) || 1));
  const list = enabled(req);
  const rules = await listRules(req.user!.id);
  const steps = html`<ol class="steps">${['What to save in', 'How to save', 'Fund it'].map((s, i) => html`<li class="${i + 1 === step ? 'on' : i + 1 < step ? 'done' : ''}">${s}</li>`)}</ol>`;
  let inner: SafeHtml;
  if (step === 1) {
    inner = html`<h1>What should your spare change become?</h1>
    <form method="post" action="/app/welcome/asset" class="form">
      ${csrf(req)}
      <div class="choices">${list.map((a, i) => html`<label class="choice"><input type="radio" name="asset" value="${a}" ${i === 0 ? raw('checked') : ''}><span class="choice-body">${assetBadge(a)}<strong>${ASSETS[a].name}</strong><span class="hint">${ASSETS[a].blurb}</span></span></label>`)}</div>
      <button class="btn wide">Continue</button>
    </form>`;
  } else if (step === 2) {
    const asset = (req.query.asset && isSaveAsset(req.query.asset) ? req.query.asset : list[0]) as SaveAsset;
    inner = html`<h1>Round up every purchase</h1>
    <p class="lede">Each card purchase rounds up and the change goes into ${ASSETS[asset].short.toLowerCase()}. You can change this any time.</p>
    <form method="post" action="/app/welcome/rule" class="form narrow">
      ${csrf(req)}<input type="hidden" name="asset" value="${asset}">
      ${field('Round up to the next', html`<select name="round_to">${ROUND_TO_OPTIONS.map((v) => html`<option value="${v}" ${req.tenant.default_round_to === v ? raw('selected') : ''}>${lira(v)}</option>`)}</select>`)}
      ${field('Multiply the change', html`<select name="multiplier">${MULTIPLIERS.map((v) => html`<option value="${v}">${v}x</option>`)}</select>`)}
      ${field('Plus a weekly amount (optional)', html`<input name="weekly" inputmode="decimal" placeholder="0">`, 'Saved every Monday at 09:00.')}
      <label class="check"><input type="checkbox" name="include_last_30_days" checked> Also round up purchases from the last 30 days</label>
      <button class="btn wide">Continue</button>
      <a class="link center" href="/app/welcome?step=3">Skip for now</a>
    </form>`;
  } else {
    inner = html`<h1>Add some test money</h1>
    <p class="lede">This is a sandbox, so you fund it with pretend lira. Prices come from market feeds, and the app tells you when one is out of date.</p>
    <form method="post" action="/app/welcome/fund" class="form narrow">
      ${csrf(req)}
      ${field('Lira to add', html`<input name="amount" inputmode="decimal" value="5000" class="amount">`)}
      <button class="btn wide">Finish</button>
    </form>
    ${rules.length ? html`<p class="hint center">${rules.length} rule${rules.length > 1 ? 's' : ''} ready.</p>` : ''}`;
  }
  res.send(layout(req, { title: 'Welcome', body: html`<div class="onboard">${steps}${inner}</div>`, nav: 'bare' }));
});

appRouter.post('/welcome/asset', (req, res) => {
  const a = isSaveAsset(req.body.asset) ? req.body.asset : 'XAU';
  res.redirect(303, `/app/welcome?step=2&asset=${a}`);
});

appRouter.post('/welcome/rule', async (req, res) => {
  try {
    await createRule(req.user!.id, { kind: 'roundup', asset: req.body.asset, round_to_kurus: req.body.round_to, multiplier: req.body.multiplier, include_last_30_days: req.body.include_last_30_days }, 'customer');
    const weekly = parseLiraToKurus(req.body.weekly);
    if (weekly && weekly > 0) await createRule(req.user!.id, { kind: 'recurring', asset: req.body.asset, amount_kurus: weekly, frequency: 'weekly', day_of_week: 1 }, 'customer');
  } catch (e) {
    if (e instanceof AppError) return flashRedirect(req, res, `/app/welcome?step=2&asset=${req.body.asset}`, 'error', e.message);
    throw e;
  }
  res.redirect(303, '/app/welcome?step=3');
});

appRouter.post('/welcome/fund', async (req, res) => {
  const amount = parseAmount(req.body.amount);
  try {
    if (amount && amount > 0) await deposit(req.user!.id, 'TRY', amount, 'customer');
  } catch (e) {
    if (e instanceof AppError) return flashRedirect(req, res, '/app/welcome?step=3', 'error', e.message);
    throw e;
  }
  await q('UPDATE users SET onboarded_at=now() WHERE id=$1', [req.user!.id]);
  await flashRedirect(req, res, '/app', 'ok', amount ? `You're set. ${tryValue(amount)} of test money is in your balance.` : `You're set.`);
});

// ---------------- Profile ----------------

appRouter.get('/profile', async (req, res) => {
  const u = req.user!;
  const sessions = await q(`SELECT COUNT(*)::int AS n FROM sessions WHERE user_id=$1 AND expires_at > now()`, [u.id]);
  const body = html`
  <h1>${u.full_name || 'Your account'}</h1>
  <p class="lede">${u.email} · member since ${fullDate(u.created_at)}</p>
  <section class="ledger">
    <a class="row" href="/app/goals"><span class="row-main"><span class="row-title">Goals</span></span><span>→</span></a>
    <a class="row" href="/app/purchases"><span class="row-main"><span class="row-title">Purchases and statement import</span></span><span>→</span></a>
    <a class="row" href="/app/withdraw"><span class="row-main"><span class="row-title">Withdraw cash</span></span><span>→</span></a>
    ${u.role === 'partner_admin' ? html`<a class="row" href="/console"><span class="row-main"><span class="row-title">Partner console</span><span class="row-sub">Branding, API keys, customers</span></span><span>→</span></a>` : ''}
  </section>
  <section class="panel install" id="install">
    <h2>Put it on your phone</h2>
    <p class="hint" data-install-hint>On iPhone, open this site in Safari, tap Share, then Add to Home Screen. On Android, open it in Chrome and tap Install app.</p>
    <button class="btn ghost" id="install-btn" hidden>Install app</button>
  </section>
  <section class="panel">
    <h2>Your details</h2>
    <form method="post" action="/app/profile" class="form">${csrf(req)}
      ${field('Name', html`<input name="full_name" value="${u.full_name}" maxlength="80" required autocomplete="name">`)}
      ${field('Phone (optional)', html`<input name="phone" value="${u.phone || ''}" inputmode="tel" autocomplete="tel" maxlength="20">`)}
      <button class="btn">Save</button>
    </form>
  </section>
  <section class="panel">
    <h2>Password</h2>
    <form method="post" action="/app/profile/password" class="form">${csrf(req)}
      ${field('Current password', html`<input type="password" name="current" required autocomplete="current-password">`)}
      ${field('New password', html`<input type="password" name="password" required minlength="10" autocomplete="new-password">`, 'At least 10 characters. You will be signed out everywhere.')}
      <button class="btn">Change password</button>
    </form>
  </section>
  <section class="panel">
    <h2>Privacy</h2>
    <p class="hint">Download everything we store about you, as a JSON file. You are signed in on ${sessions[0].n} device${sessions[0].n === 1 ? '' : 's'}.</p>
    <div class="actions"><a class="btn ghost" href="/app/profile/export">Download my data</a>${postButton(req, '/app/profile/signout-all', 'Sign out everywhere', { cls: 'btn ghost' })}</div>
  </section>
  <section class="danger-zone">
    ${postButton(req, '/logout', 'Log out', { cls: 'btn ghost' })}
    ${postButton(req, '/app/profile/delete', 'Delete account', { cls: 'btn danger', confirm: 'Delete your account and all its data? Your balances must be empty first.' })}
  </section>`;
  res.send(page(req, 'You', body, 'you'));
});

appRouter.post('/profile', (req, res) =>
  act(req, res, '/app/profile', async () => {
    const name = String(req.body.full_name || '').trim().slice(0, 80);
    if (name.length < 2) throw badRequest('Enter your name');
    const phone = String(req.body.phone || '').trim();
    if (phone && !/^\+?[0-9 ()-]{7,20}$/.test(phone)) throw badRequest('That phone number looks wrong');
    await q(`UPDATE users SET full_name=$2, phone=$3, updated_at=now() WHERE id=$1`, [req.user!.id, name, phone || null]);
    return 'Saved.';
  }),
);

appRouter.post('/profile/password', async (req, res) => {
  try {
    await changePassword(req.user!, req.body.current, req.body.password);
  } catch (e) {
    if (e instanceof AppError) return flashRedirect(req, res, '/app/profile', 'error', e.message);
    throw e;
  }
  await endSession(req, res);
  res.redirect(303, '/login?changed=1');
});

appRouter.post('/profile/signout-all', async (req, res) => {
  await q('DELETE FROM sessions WHERE user_id=$1', [req.user!.id]);
  await endSession(req, res);
  res.redirect(303, '/login');
});

appRouter.get('/profile/export', async (req, res) => {
  const id = req.user!.id;
  const [user, rules, txns, ops, goals, b] = await Promise.all([
    q(`SELECT id, email, full_name, phone, role, created_at, last_login_at FROM users WHERE id=$1`, [id]),
    q(`SELECT * FROM savings_rules WHERE user_id=$1`, [id]),
    q(`SELECT external_id, amount_kurus, merchant, category, occurred_at, origin FROM transactions WHERE user_id=$1 ORDER BY occurred_at`, [id]),
    q(`SELECT * FROM operations WHERE user_id=$1 ORDER BY created_at`, [id]),
    q(`SELECT * FROM goals WHERE user_id=$1`, [id]),
    balances(id),
  ]);
  await audit(req.user!.tenant_id, id, 'customer', 'data.exported');
  res.setHeader('content-disposition', `attachment; filename="${req.tenant.slug}-my-data.json"`);
  res.json({ exported_at: new Date().toISOString(), provider: req.tenant.name, account: user[0], balances: b, rules, purchases: txns, operations: ops, goals });
});

appRouter.post('/profile/delete', async (req, res) => {
  const b = await balances(req.user!.id);
  const left = (Object.entries(b) as [Asset, number][]).filter(([, v]) => Math.abs(v) > 1e-6);
  if (left.length) return flashRedirect(req, res, '/app/profile', 'error', `Move these to lira and withdraw first: ${left.map(([a, v]) => units(a, v)).join(', ')}.`);
  await deleteAccount(req.user!, 'customer');
  await endSession(req, res);
  res.redirect(303, '/?deleted=1');
});
