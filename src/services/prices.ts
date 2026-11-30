import { config } from '../config';
import { Db, pool, q } from '../db/pool';
import { Asset, LEDGER_DECIMALS } from '../lib/assets';

export interface Price {
  asset: Asset;
  usd: number;          // dollars per unit
  source: string;
  isReference: boolean;
  fetchedAt: Date;
}
export type PriceBook = Record<Asset, Price> & { stale: boolean };

const TROY_OUNCE_GRAMS = 31.1034768;

// Used only when no live price has ever been fetched (first boot without internet, or PRICE_MODE=reference).
// Shown in the app as "reference price, not live" (see priceState and priceTag).
const REFERENCE: Record<Asset, number> = {
  USD: 1,
  TRY: 1 / 42.5,
  XAU: 4000 / TROY_OUNCE_GRAMS,
  USDC: 1,
  BENJI: 1,
};

async function getJson(url: string): Promise<any> {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { accept: 'application/json', 'user-agent': 'ginplach/0.1' } });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

async function fetchUsdTry(): Promise<{ rate: number; source: string }> {
  try {
    const j = await getJson('https://open.er-api.com/v6/latest/USD');
    const rate = Number(j?.rates?.TRY);
    if (rate > 1) return { rate, source: 'open.er-api.com' };
  } catch {}
  const j = await getJson('https://api.frankfurter.app/latest?from=USD&to=TRY');
  const rate = Number(j?.rates?.TRY);
  if (rate > 1) return { rate, source: 'frankfurter.app (ECB)' };
  throw new Error('no USD/TRY rate');
}

async function fetchGoldUsdPerGram(): Promise<{ usd: number; source: string }> {
  const j = await getJson('https://api.gold-api.com/price/XAU');
  const perOz = Number(j?.price);
  if (perOz > 100) return { usd: perOz / TROY_OUNCE_GRAMS, source: 'gold-api.com' };
  throw new Error('no gold price');
}

async function fetchUsdc(): Promise<{ usd: number; source: string }> {
  const j = await getJson('https://api.coingecko.com/api/v3/simple/price?ids=usd-coin&vs_currencies=usd');
  const usd = Number(j?.['usd-coin']?.usd);
  if (usd > 0.9 && usd < 1.1) return { usd, source: 'coingecko.com' };
  throw new Error('no USDC price');
}

/** Pulls live prices and stores each one that succeeded. Failures keep the previous price. */
export async function refreshPrices(log = console.log): Promise<string[]> {
  const stored: string[] = [];
  if (config.priceMode === 'reference') {
    await ensureReferencePrices();
    return stored;
  }
  const insert = (asset: Asset, usd: number, source: string) =>
    q('INSERT INTO prices (asset, usd_per_unit, source) VALUES ($1,$2,$3)', [asset, usd, source]).then(() => stored.push(asset));

  const [fx, gold, usdc] = await Promise.allSettled([fetchUsdTry(), fetchGoldUsdPerGram(), fetchUsdc()]);
  if (fx.status === 'fulfilled') await insert('TRY', 1 / fx.value.rate, fx.value.source);
  else log(`price refresh: USD/TRY failed (${fx.reason})`);
  if (gold.status === 'fulfilled') await insert('XAU', gold.value.usd, gold.value.source);
  else log(`price refresh: gold failed (${gold.reason})`);
  if (usdc.status === 'fulfilled') await insert('USDC', usdc.value.usd, usdc.value.source);
  // BENJI is a $1.00 stable-NAV money market fund; the fund publishes no free price API.
  await insert('BENJI', 1, 'Fund target NAV ($1.00)');
  cache = null;
  return stored;
}

async function ensureReferencePrices(): Promise<void> {
  for (const asset of ['TRY', 'XAU', 'USDC', 'BENJI'] as Asset[]) {
    const has = await q('SELECT 1 FROM prices WHERE asset = $1 LIMIT 1', [asset]);
    if (!has.length) await q('INSERT INTO prices (asset, usd_per_unit, source, is_reference) VALUES ($1,$2,$3,TRUE)', [asset, REFERENCE[asset], 'reference']);
  }
}

let cache: { at: number; book: PriceBook } | null = null;

export async function priceBook(db: Db = pool): Promise<PriceBook> {
  if (cache && Date.now() - cache.at < 15_000 && db === pool) return cache.book;
  const rows = await q<{ asset: Asset; usd_per_unit: string; source: string; is_reference: boolean; fetched_at: Date }>(
    `SELECT DISTINCT ON (asset) asset, usd_per_unit, source, is_reference, fetched_at
       FROM prices ORDER BY asset, fetched_at DESC`,
    [],
    db,
  );
  const now = new Date();
  const book = {
    USD: { asset: 'USD', usd: 1, source: 'peg', isReference: false, fetchedAt: now },
  } as unknown as PriceBook;
  for (const a of ['TRY', 'XAU', 'USDC', 'BENJI'] as Asset[]) {
    const r = rows.find((x) => x.asset === a);
    book[a] = r
      ? { asset: a, usd: Number(r.usd_per_unit), source: r.source, isReference: r.is_reference, fetchedAt: r.fetched_at }
      : { asset: a, usd: REFERENCE[a], source: 'reference', isReference: true, fetchedAt: now };
  }
  book.stale = isBookStale(book, now);
  if (db === pool) cache = { at: Date.now(), book };
  return book;
}

/** live: from a feed within the last three refresh cycles. stale: from a feed, but older. reference: the built-in fallback. */
export type PriceState = 'live' | 'stale' | 'reference';
const RANK: Record<PriceState, number> = { live: 0, stale: 1, reference: 2 };
const worst = (...s: PriceState[]): PriceState => s.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'live');

export function priceState(book: PriceBook, a: Asset, now: Date = new Date()): PriceState {
  if (a === 'USD') return 'live'; // the dollar is the unit everything is priced in
  const p = book[a];
  if (p.isReference) return 'reference';
  const maxAge = config.priceRefreshSeconds * 3 * 1000;
  return now.getTime() - new Date(p.fetchedAt).getTime() > maxAge ? 'stale' : 'live';
}

/** A lira price of an asset depends on that asset's dollar price and on the dollar-lira rate. */
export const liraPriceState = (book: PriceBook, a: Asset, now: Date = new Date()): PriceState =>
  worst(priceState(book, a, now), priceState(book, 'TRY', now));

/** The rate between two assets is only as live as the older of their two prices. */
export const pairPriceState = (book: PriceBook, from: Asset, to: Asset, now: Date = new Date()): PriceState =>
  worst(priceState(book, from, now), priceState(book, to, now));

/** True when any price that comes from a live feed (lira, gold, USDC) is out of date or a fallback. */
export const isBookStale = (book: PriceBook, now: Date = new Date()) =>
  (['TRY', 'XAU', 'USDC'] as Asset[]).some((a) => priceState(book, a, now) !== 'live');

/**
 * Why a trade between two assets must not run on these prices, or null when it may.
 * Refused: any price it uses is out of date, or is the built-in fallback while the server is meant
 * to run on live prices. In reference mode (PRICE_MODE=reference, a deliberate offline sandbox) the
 * fallback is the intended price, so it trades; an old feed price is still refused there.
 */
export function tradeBlock(book: PriceBook, from: Asset, to: Asset, mode: 'live' | 'reference' = config.priceMode, now: Date = new Date()): string | null {
  const states = [from, to].map((a) => priceState(book, a, now));
  if (states.includes('stale')) return 'Prices are out of date right now, so nothing was converted. Please try again in a few minutes.';
  if (states.includes('reference') && mode !== 'reference') return 'Prices are not live right now (only a reference price is available), so nothing was converted. Please try again in a few minutes.';
  return null;
}

/** The words shown next to a price that is not live. Empty for a live price. */
export function priceTag(state: PriceState): string {
  if (state === 'stale') return 'out of date';
  if (state === 'reference') return 'reference price, not live';
  return '';
}

/** Lira per one unit of the asset. */
export const tryPer = (book: PriceBook, a: Asset) => book[a].usd / book.TRY.usd;
/** Dollars per one unit of the asset. */
export const usdPer = (book: PriceBook, a: Asset) => book[a].usd;

export interface Quote {
  from: Asset;
  to: Asset;
  fromUnits: number;
  feeUnits: number;
  toUnits: number;
  rate: number; // to units per from unit, before fee
  spreadBps: number;
}

/**
 * Every amount comes out in whole smallest units of its wallet (kuruş, cents, 0.00000001 g).
 * The fee rounds up and the amount received rounds down, so rounding never pays out more than was
 * debited. (Where that remainder is booked is a separate open item: there is no fee account yet.)
 */
export function quote(book: PriceBook, from: Asset, to: Asset, fromUnitsIn: number, spreadBps: number): Quote {
  const rate = book[from].usd / book[to].usd;
  const fromUnits = roundTo(fromUnitsIn, LEDGER_DECIMALS[from]);
  const feeUnits = ceilTo((fromUnits * spreadBps) / 10_000, LEDGER_DECIMALS[from]);
  const toUnits = floorTo((fromUnits - feeUnits) * rate, LEDGER_DECIMALS[to]);
  return { from, to, fromUnits, feeUnits, toUnits, rate, spreadBps };
}

export const round8 = (n: number) => Math.round(n * 1e8) / 1e8;

// Scales to whole units, treating a value within floating-point error of a whole unit as exact,
// so that 1234.57 stored as 1234.5699999999 does not round down to 1234.56.
function scaled(n: number, dp: number): number {
  const s = n * 10 ** dp;
  const r = Math.round(s);
  return Math.abs(s - r) <= 1e-9 * Math.max(1, Math.abs(s)) ? r : s;
}
const roundTo = (n: number, dp: number) => Math.round(scaled(n, dp)) / 10 ** dp;
const ceilTo = (n: number, dp: number) => Math.ceil(scaled(n, dp)) / 10 ** dp;
const floorTo = (n: number, dp: number) => Math.floor(scaled(n, dp)) / 10 ** dp;

export function snapshot(book: PriceBook) {
  return {
    usd_try: round8(1 / book.TRY.usd),
    xau_usd_per_gram: round8(book.XAU.usd),
    usdc_usd: book.USDC.usd,
    benji_usd: book.BENJI.usd,
    as_of: book.XAU.fetchedAt,
    stale: isBookStale(book),
  };
}

/** Daily closing lira-per-gram for the gold chart. */
export async function goldHistory(days = 30): Promise<{ day: string; tryPerGram: number }[]> {
  const rows = await q<{ day: string; xau: string; try: string }>(
    `WITH d AS (
        SELECT date_trunc('day', fetched_at AT TIME ZONE 'Europe/Istanbul') AS day, asset,
               (array_agg(usd_per_unit ORDER BY fetched_at DESC))[1] AS px
          FROM prices WHERE fetched_at > now() - ($1 || ' days')::interval AND asset IN ('XAU','TRY')
         GROUP BY 1, 2)
     SELECT to_char(x.day, 'YYYY-MM-DD') AS day, x.px AS xau, t.px AS try
       FROM d x JOIN d t ON t.day = x.day AND t.asset = 'TRY'
      WHERE x.asset = 'XAU' ORDER BY x.day`,
    [String(days)],
  );
  return rows.map((r) => ({ day: r.day, tryPerGram: Number(r.xau) / Number(r.try) }));
}
