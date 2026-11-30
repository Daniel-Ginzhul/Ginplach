import { PoolClient } from 'pg';
import { Db, pool, q, tx } from '../db/pool';
import { ALL_ASSETS, Asset, ASSETS } from '../lib/assets';
import { badRequest, conflict } from '../lib/errors';
import { uuid } from '../lib/security';
import { audit, Actor } from './audit';
import { priceBook, quote, Quote, snapshot, tradeBlock } from './prices';
import { emit } from './webhooks';
import { checkGoals } from './goals';
import { sweepQuietly } from './savings';

export type Balances = Record<Asset, number>;

/** Decimal places the ledger keeps for each asset. */
export const LEDGER_DECIMALS: Record<Asset, number> = { TRY: 2, USD: 2, XAU: 8, USDC: 8, BENJI: 8 };

export const SANDBOX_DEPOSIT_LIMIT: Record<'TRY' | 'USD', number> = { TRY: 250_000, USD: 10_000 };

export async function balances(userId: string, db: Db = pool): Promise<Balances> {
  const rows = await q<{ asset: Asset; units: string }>(`SELECT asset, COALESCE(SUM(units),0) AS units FROM ledger_entries WHERE user_id=$1 GROUP BY asset`, [userId], db);
  const b = Object.fromEntries(ALL_ASSETS.map((a) => [a, 0])) as Balances;
  for (const r of rows) b[r.asset] = Number(r.units);
  return b;
}

/** Serialises money movements per customer. */
async function lockUser(client: PoolClient, userId: string) {
  const r = await client.query('SELECT id, tenant_id, external_ref FROM users WHERE id=$1 FOR UPDATE', [userId]);
  if (!r.rows[0]) throw badRequest('Customer not found', 'customer_not_found');
  return r.rows[0] as { id: string; tenant_id: string; external_ref: string | null };
}

async function insertOperation(client: PoolClient, op: {
  userId: string; type: string; from?: Asset; fromUnits?: number; to?: Asset; toUnits?: number; feeUnits?: number; rate?: number; prices?: unknown; source: string; note?: string;
}) {
  const id = uuid();
  await client.query(
    `INSERT INTO operations (id, user_id, type, from_asset, from_units, to_asset, to_units, fee_units, rate, prices, source, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [id, op.userId, op.type, op.from ?? null, op.fromUnits ?? null, op.to ?? null, op.toUnits ?? null, op.feeUnits ?? 0, op.rate ?? null, op.prices ? JSON.stringify(op.prices) : null, op.source, op.note ?? null],
  );
  if (op.from && op.fromUnits) await client.query('INSERT INTO ledger_entries (user_id, operation_id, asset, units) VALUES ($1,$2,$3,$4)', [op.userId, id, op.from, -op.fromUnits]);
  if (op.to && op.toUnits) await client.query('INSERT INTO ledger_entries (user_id, operation_id, asset, units) VALUES ($1,$2,$3,$4)', [op.userId, id, op.to, op.toUnits]);
  return id;
}

function cashAsset(a: unknown): 'TRY' | 'USD' {
  if (a !== 'TRY' && a !== 'USD') throw badRequest('Test deposits and withdrawals are in lira or dollars', 'invalid_asset');
  return a;
}

function positive(units: number, decimals = 2): number {
  if (!Number.isFinite(units) || units <= 0) throw badRequest('Enter an amount above zero', 'invalid_amount');
  const r = Math.round(units * 10 ** decimals) / 10 ** decimals;
  if (r <= 0) throw badRequest('Amount is too small', 'invalid_amount');
  return r;
}

const source = (actor: Actor) => (actor === 'api' ? 'api' : actor === 'system' ? 'system' : 'app');

/** Sandbox deposit: adds test money. No real funds move. */
export async function deposit(userId: string, assetIn: unknown, unitsIn: number, actor: Actor) {
  const asset = cashAsset(assetIn);
  const units = positive(unitsIn);
  if (units > SANDBOX_DEPOSIT_LIMIT[asset]) throw badRequest(`Test deposits are limited to ${SANDBOX_DEPOSIT_LIMIT[asset].toLocaleString('en')} ${asset} at a time`, 'limit_exceeded');
  const res = await tx(async (c) => {
    const u = await lockUser(c, userId);
    const id = await insertOperation(c, { userId, type: 'deposit', to: asset, toUnits: units, source: source(actor), note: 'Test money (sandbox)' });
    await audit(u.tenant_id, userId, actor, 'deposit', { asset, units }, c);
    await emit(u.tenant_id, 'deposit.completed', { customer: u.external_ref ?? userId, operation_id: id, asset, amount: units.toFixed(2), sandbox: true }, c);
    return { id, tenantId: u.tenant_id };
  });
  await sweepAfterDeposit(userId);
  return res;
}

export async function withdraw(userId: string, assetIn: unknown, unitsIn: number, actor: Actor) {
  const asset = cashAsset(assetIn);
  const units = positive(unitsIn);
  return tx(async (c) => {
    const u = await lockUser(c, userId);
    const b = await balances(userId, c);
    if (b[asset] + 1e-9 < units) throw badRequest(`Not enough ${ASSETS[asset].short.toLowerCase()} for that`, 'insufficient_funds');
    const id = await insertOperation(c, { userId, type: 'withdrawal', from: asset, fromUnits: units, source: source(actor), note: 'Sent to linked bank account (sandbox)' });
    await audit(u.tenant_id, userId, actor, 'withdrawal', { asset, units }, c);
    await emit(u.tenant_id, 'withdrawal.completed', { customer: u.external_ref ?? userId, operation_id: id, asset, amount: units.toFixed(2), sandbox: true }, c);
    return { id };
  });
}

export async function previewConversion(userId: string, from: Asset, to: Asset, units: number): Promise<Quote> {
  const t = await q<{ spread_bps: number }>('SELECT t.spread_bps FROM users u JOIN tenants t ON t.id=u.tenant_id WHERE u.id=$1', [userId]);
  const book = await priceBook();
  return quote(book, from, to, units, t[0]?.spread_bps ?? 0);
}

export async function convert(userId: string, from: Asset, to: Asset, unitsIn: number, actor: Actor, opType: 'conversion' | 'auto_save' = 'conversion', client?: PoolClient) {
  if (from === to) throw badRequest('Pick two different wallets', 'invalid_asset');
  // Amounts are kept to the ledger's precision: whole kuruş and cents for cash, 8 decimals otherwise.
  // Rounding to the 4 decimals the app shows for gold used to leave dust behind on a full sell.
  let units = positive(unitsIn, LEDGER_DECIMALS[from]);
  const run = async (c: PoolClient) => {
    const u = await lockUser(c, userId);
    const t = (await c.query('SELECT spread_bps, assets_enabled FROM tenants WHERE id=$1', [u.tenant_id])).rows[0];
    if (from !== 'TRY' && !t.assets_enabled.includes(from)) throw badRequest(`${ASSETS[from].name} is not offered`, 'asset_disabled');
    if (to !== 'TRY' && !t.assets_enabled.includes(to)) throw badRequest(`${ASSETS[to].name} is not offered`, 'asset_disabled');
    const b = await balances(userId, c);
    // An amount within display rounding of the whole balance (0.0182 g typed for 0.01820468 g held)
    // means "all of it": sell the exact balance, so nothing too small to see or move is left behind.
    if (b[from] > 0 && Math.abs(b[from] - units) < 0.5 / 10 ** ASSETS[from].decimals) units = b[from];
    if (b[from] + 1e-9 < units) throw badRequest(`Not enough ${ASSETS[from].short.toLowerCase()} for that`, 'insufficient_funds');
    const book = await priceBook(c);
    const blocked = tradeBlock(book, from, to);
    if (blocked) throw conflict(blocked, 'prices_not_live');
    const qt = quote(book, from, to, units, t.spread_bps);
    if (qt.toUnits <= 0) throw badRequest('Amount is too small to convert', 'invalid_amount');
    const id = await insertOperation(c, {
      userId, type: opType, from, fromUnits: qt.fromUnits, to, toUnits: qt.toUnits, feeUnits: qt.feeUnits, rate: qt.rate, prices: snapshot(book), source: source(actor),
    });
    await audit(u.tenant_id, userId, actor, opType, { from, to, from_units: qt.fromUnits, to_units: qt.toUnits }, c);
    await emit(u.tenant_id, opType === 'auto_save' ? 'auto_save.completed' : 'conversion.completed', {
      customer: u.external_ref ?? userId, operation_id: id, from_asset: from, from_amount: String(qt.fromUnits), to_asset: to, to_amount: String(qt.toUnits), fee: String(qt.feeUnits), rate: String(qt.rate), prices: snapshot(book),
    }, c);
    await checkGoals(userId, u.tenant_id, c);
    return { id, quote: qt };
  };
  return client ? run(client) : tx(run);
}

// savings imports wallet too; the cycle is safe because both are only used inside functions.
async function sweepAfterDeposit(userId: string) {
  await sweepQuietly(userId);
}
