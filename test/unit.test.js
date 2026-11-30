// Unit checks on the money math and parsers. Runs against the compiled code in dist/.
// Needs no server, but dist/config.js reads DATABASE_URL, so the runner sets a dummy one.
process.env.DATABASE_URL ||= 'postgres://unused:unused@127.0.0.1:1/unused';
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { roundUp, nextRun } = require('../dist/services/savings');
const { parseStatement, statementToTxns } = require('../dist/services/transactions');
const { parseAmount } = require('../dist/lib/format');
const { quote, priceState, liraPriceState, isBookStale, priceTag, tradeBlock } = require('../dist/services/prices');
const { signature } = require('../dist/services/webhooks');
const { contrast } = require('../dist/services/tenants');
const { hmac } = require('../dist/lib/security');

const book = (over = {}) => ({
  USD: { usd: 1 }, TRY: { usd: 1 / 42.37 }, XAU: { usd: 117.35 }, USDC: { usd: 0.9998 }, BENJI: { usd: 1 }, stale: false, ...over,
});

test('round-ups: next ₺1/₺5/₺10/₺50, multiplier, refunds and exact amounts', () => {
  assert.equal(roundUp(4730, 500), 270);          // ₺47,30 -> ₺50
  assert.equal(roundUp(4730, 100), 70);           // -> ₺48
  assert.equal(roundUp(4730, 500, 3), 810);
  assert.equal(roundUp(5000, 500), 0);            // exact
  assert.equal(roundUp(-1250, 500), 0);           // refund
  assert.equal(roundUp(1, 5000), 4999);
});

test('recurring: next run is 09:00 Istanbul (06:00 UTC), strictly in the future', () => {
  // Friday 2026-11-27 10:00 UTC, weekly on Monday -> Monday 2026-11-30 06:00 UTC
  assert.equal(nextRun('weekly', 1, null, new Date('2026-11-27T10:00:00Z')).toISOString(), '2026-11-30T06:00:00.000Z');
  // Exactly at a run time moves to the next week
  assert.equal(nextRun('weekly', 1, null, new Date('2026-11-30T06:00:00Z')).toISOString(), '2026-12-07T06:00:00.000Z');
  // Monthly on the 15th
  assert.equal(nextRun('monthly', null, 15, new Date('2026-11-20T00:00:00Z')).toISOString(), '2026-12-15T06:00:00.000Z');
  // Monthly on the 28th from December rolls into the next year
  assert.equal(nextRun('monthly', null, 28, new Date('2026-12-29T00:00:00Z')).toISOString(), '2027-01-28T06:00:00.000Z');
});

test('amounts: Turkish and English number formats', () => {
  assert.equal(parseAmount('1.234,56'), 1234.56);
  assert.equal(parseAmount('1,234.56'), 1234.56);
  assert.equal(parseAmount('-187,45 TL'), -187.45);
  assert.equal(parseAmount('₺ 47,30'), 47.3);
  assert.equal(parseAmount('abc'), null);
  assert.equal(parseAmount(''), null);
});

test('amounts: Turkish thousands with no decimals ("5.000" is five thousand)', () => {
  // The deposit form's own placeholder is "5.000".
  assert.equal(parseAmount('5.000'), 5000);
  assert.equal(parseAmount('1.250.000'), 1250000);
});

test('CSV statements: Turkish headers, semicolons, sign detection, stable ids', () => {
  const csv = '﻿Tarih;Açıklama;Tutar\n24.11.2026;MIGROS KADIKOY;-187,45\n25.11.2026 14:05;"STARBUCKS; MODA";-47,30\n26.11.2026;IADE;12,00\n';
  const st = parseStatement(csv);
  assert.equal(st.spendSign, 'negative');
  assert.equal(st.rows.length, 3);
  assert.deepEqual(st.rows.map((r) => r.amountKurus), [18745, 4730, -1200]);
  assert.equal(st.rows[1].merchant, 'STARBUCKS; MODA');
  assert.equal(st.rows[1].date.toISOString(), '2026-11-25T11:05:00.000Z'); // 14:05 Istanbul
  const a = statementToTxns('u1', st).map((t) => t.id);
  const b = statementToTxns('u1', parseStatement(csv)).map((t) => t.id);
  assert.deepEqual(a, b, 'same file twice gives the same ids');
  assert.equal(new Set(a).size, 3);
});

test('CSV statements: English headers with commas', () => {
  const st = parseStatement('Date,Description,Amount\n2026-11-24,Coffee,"4.50"\n2026-11-25,Books,"1,234.00"\n');
  assert.equal(st.spendSign, 'positive');
  assert.deepEqual(st.rows.map((r) => r.amountKurus), [450, 123400]);
});

test('quotes: fee plus amount received equals the amount debited, in value', () => {
  for (const [from, to, units] of [['TRY', 'XAU', 1000], ['XAU', 'TRY', 0.0123], ['TRY', 'USD', 333.33], ['USD', 'BENJI', 10]]) {
    const b = book();
    const q = quote(b, from, to, units, 50);
    assert.ok(q.feeUnits > 0, 'spread is charged');
    const debitedUsd = q.fromUnits * b[from].usd;
    const parts = q.feeUnits * b[from].usd + q.toUnits * b[to].usd;
    // The amount received is rounded down to the smallest unit the wallet holds (kuruş, cents,
    // 0.00000001 g), so the customer never gets more than was debited, and loses less than one
    // of those units to rounding.
    const oneUnitUsd = 10 ** -(to === 'TRY' || to === 'USD' ? 2 : 8) * b[to].usd;
    assert.ok(parts <= debitedUsd + 1e-9, `${from}->${to}: paid out ${parts} for ${debitedUsd}`);
    assert.ok(debitedUsd - parts < oneUnitUsd + 1e-9, `${from}->${to}: ${debitedUsd} vs ${parts}`);
  }
});

test('quotes: the fee rounds up and the amount received rounds down, to whole smallest units', () => {
  const q = quote(book(), 'TRY', 'XAU', 333.33, 50); // fee 1.66665 lira
  assert.equal(q.feeUnits, 1.67);
  const g = quote(book(), 'XAU', 'TRY', 0.0123, 50); // fee 0.0000615 g
  assert.equal(g.feeUnits, 0.0000615);
  assert.ok(g.toUnits * 100 === Math.round(g.toUnits * 100));
  assert.ok(g.toUnits <= (g.fromUnits - g.feeUnits) * g.rate, 'rounded up the amount received');
});

test('quotes: lira results come out in whole kuruş', () => {
  // Wallet balances in lira should never hold fractions of a kuruş.
  const q = quote(book(), 'XAU', 'TRY', 0.0123, 50);
  const kurus = q.toUnits * 100;
  assert.ok(Math.abs(kurus - Math.round(kurus)) < 1e-9, `got ₺${q.toUnits}`);
});

test('webhook signature: t=<ts>,v1=HMAC-SHA256(secret, "t.body")', () => {
  const sig = signature('whsec_x', '{"a":1}', 1700000000);
  assert.equal(sig, `t=1700000000,v1=${hmac('whsec_x', '1700000000.{"a":1}')}`);
});

test('brand contrast check', () => {
  assert.ok(contrast('#000000', '#FFFFFF') > 20);
  assert.ok(contrast('#777777', '#888888') < 1.5);
});

// Fix 6: a price is only "live" when it came from a feed recently.
const HOUR = 3600 * 1000;
const timedBook = (ages = {}, refs = []) => {
  const now = Date.now();
  const p = (asset, usd) => ({ asset, usd, source: 'feed', isReference: refs.includes(asset), fetchedAt: new Date(now - (ages[asset] || 0)) });
  return { USD: p('USD', 1), TRY: p('TRY', 1 / 42.37), XAU: p('XAU', 117.35), USDC: p('USDC', 0.9998), BENJI: p('BENJI', 1), stale: false };
};

test('prices: a fresh feed price is live; one older than three refresh cycles is out of date', () => {
  assert.equal(priceState(timedBook(), 'XAU'), 'live');
  assert.equal(priceState(timedBook({ XAU: 2 * HOUR }), 'XAU'), 'stale');
});

test('prices: a built-in fallback price is never live, however new', () => {
  assert.equal(priceState(timedBook({}, ['XAU']), 'XAU'), 'reference');
  assert.equal(priceState(timedBook({}, ['TRY']), 'USD'), 'live', 'the dollar is the peg');
});

test('prices: a lira price is only as live as the dollar-lira rate under it', () => {
  assert.equal(liraPriceState(timedBook({ TRY: 2 * HOUR }), 'XAU'), 'stale');
  assert.equal(liraPriceState(timedBook({ XAU: 2 * HOUR }, ['TRY']), 'XAU'), 'reference');
  assert.equal(liraPriceState(timedBook(), 'XAU'), 'live');
});

test('prices: an out-of-date USDC price marks the price book stale', () => {
  assert.equal(isBookStale(timedBook()), false);
  assert.equal(isBookStale(timedBook({ USDC: 2 * HOUR })), true);
  assert.equal(isBookStale(timedBook({}, ['TRY'])), true);
});

test('prices: labels say "out of date" or "reference price, not live", and nothing for live', () => {
  assert.equal(priceTag('live'), '');
  assert.match(priceTag('stale'), /out of date/);
  assert.match(priceTag('reference'), /reference price, not live/);
});

// Fix 6b: a trade is refused when a price it uses is out of date, and when it uses the built-in
// fallback price unless the server was started in reference mode on purpose (PRICE_MODE=reference).
test('prices: trades are refused on an out-of-date price', () => {
  assert.equal(tradeBlock(timedBook(), 'TRY', 'XAU', 'live'), null, 'live prices trade');
  assert.match(tradeBlock(timedBook({ XAU: 2 * HOUR }), 'TRY', 'XAU', 'live') || '', /out of date/);
  assert.match(tradeBlock(timedBook({ TRY: 2 * HOUR }), 'XAU', 'TRY', 'live') || '', /out of date/, 'selling gold for lira uses the lira rate');
  assert.equal(tradeBlock(timedBook({ TRY: 2 * HOUR }), 'USD', 'XAU', 'live'), null, 'dollars to gold does not use the lira rate');
  assert.match(tradeBlock(timedBook({ XAU: 2 * HOUR }), 'TRY', 'XAU', 'reference') || '', /out of date/, 'reference mode does not excuse an old feed price');
  assert.match(tradeBlock(timedBook({ XAU: 2 * HOUR }, ['TRY']), 'TRY', 'XAU', 'reference') || '', /out of date/, 'a fallback lira price does not hide an old gold price');
});

test('prices: trades on the fallback price are refused unless reference mode is on', () => {
  assert.match(tradeBlock(timedBook({}, ['XAU']), 'TRY', 'XAU', 'live') || '', /not live/);
  assert.equal(tradeBlock(timedBook({}, ['TRY', 'XAU']), 'TRY', 'XAU', 'reference'), null);
});
