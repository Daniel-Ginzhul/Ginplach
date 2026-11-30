import { PoolClient } from 'pg';
import { Db, pool, q, tx } from '../db/pool';
import { isSaveAsset, SaveAsset } from '../lib/assets';
import { badRequest, notFound } from '../lib/errors';
import { uuid } from '../lib/security';
import { audit, Actor } from './audit';
import { balances, convert } from './wallet';
import { priceBook, tradeBlock } from './prices';
import { emit } from './webhooks';

export interface Rule {
  id: string;
  user_id: string;
  kind: 'roundup' | 'recurring';
  asset: SaveAsset;
  round_to_kurus: number | null;
  multiplier: number;
  monthly_cap_kurus: number | null;
  amount_kurus: number | null;
  frequency: 'weekly' | 'monthly' | null;
  day_of_week: number | null;
  day_of_month: number | null;
  next_run_at: Date | null;
  starts_at: Date;
  status: 'active' | 'paused';
  created_at: Date;
}

export const ROUND_TO_OPTIONS = [100, 500, 1000, 5000]; // ₺1, ₺5, ₺10, ₺50
export const MULTIPLIERS = [1, 2, 3, 5, 10];
export const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Spare change to the next multiple of roundTo, times the multiplier. Refunds and exact amounts give 0. */
export function roundUp(amountKurus: number, roundToKurus: number, multiplier = 1): number {
  if (amountKurus <= 0) return 0;
  const rem = amountKurus % roundToKurus;
  return rem === 0 ? 0 : (roundToKurus - rem) * multiplier;
}

/** Next run at 09:00 Istanbul time (06:00 UTC) on the rule's day, strictly after `after`. */
export function nextRun(freq: 'weekly' | 'monthly', dow: number | null, dom: number | null, after: Date): Date {
  const d = new Date(Date.UTC(after.getUTCFullYear(), after.getUTCMonth(), after.getUTCDate(), 6, 0, 0));
  if (freq === 'weekly') {
    const target = dow ?? 1;
    while (d.getUTCDay() !== target || d <= after) d.setUTCDate(d.getUTCDate() + 1);
    return d;
  }
  const day = dom ?? 1;
  d.setUTCDate(day);
  while (d <= after) d.setUTCMonth(d.getUTCMonth() + 1, day);
  return d;
}

export interface RuleInput {
  kind?: unknown;
  asset?: unknown;
  round_to_kurus?: unknown;
  multiplier?: unknown;
  monthly_cap_kurus?: unknown;
  amount_kurus?: unknown;
  frequency?: unknown;
  day_of_week?: unknown;
  day_of_month?: unknown;
  include_last_30_days?: unknown;
}

function cleanRule(input: RuleInput, existing?: Rule) {
  const kind = (input.kind ?? existing?.kind) as Rule['kind'];
  if (kind !== 'roundup' && kind !== 'recurring') throw badRequest('Choose round-ups or a scheduled amount', 'invalid_kind');
  const asset = input.asset ?? existing?.asset;
  if (!isSaveAsset(asset)) throw badRequest('Choose where the money goes', 'invalid_asset');
  const int = (v: unknown) => {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v === 'string' && v.trim()) return Number(v);
    return typeof v === 'number' ? v : NaN;
  };
  if (kind === 'roundup') {
    const roundTo = int(input.round_to_kurus) ?? existing?.round_to_kurus ?? 500;
    if (!ROUND_TO_OPTIONS.includes(roundTo)) throw badRequest('Round to ₺1, ₺5, ₺10 or ₺50', 'invalid_round_to');
    const mult = int(input.multiplier) ?? existing?.multiplier ?? 1;
    if (!MULTIPLIERS.includes(mult)) throw badRequest('Multiplier must be 1x, 2x, 3x, 5x or 10x', 'invalid_multiplier');
    const cap = input.monthly_cap_kurus === undefined ? existing?.monthly_cap_kurus ?? null : int(input.monthly_cap_kurus);
    if (cap !== null && (!Number.isSafeInteger(cap) || cap < 100 || cap > 10_000_000)) throw badRequest('Monthly limit must be between ₺1 and ₺100.000', 'invalid_cap');
    return { kind, asset, round_to_kurus: roundTo, multiplier: mult, monthly_cap_kurus: cap, amount_kurus: null, frequency: null, day_of_week: null, day_of_month: null };
  }
  const amount = int(input.amount_kurus) ?? existing?.amount_kurus ?? null;
  if (amount === null || !Number.isSafeInteger(amount) || amount < 1000 || amount > 10_000_000) throw badRequest('Scheduled amount must be between ₺10 and ₺100.000', 'invalid_amount');
  const freq = (input.frequency ?? existing?.frequency) as 'weekly' | 'monthly';
  if (freq !== 'weekly' && freq !== 'monthly') throw badRequest('Choose weekly or monthly', 'invalid_frequency');
  let dow: number | null = null;
  let dom: number | null = null;
  if (freq === 'weekly') {
    dow = int(input.day_of_week) ?? existing?.day_of_week ?? 1;
    if (!Number.isSafeInteger(dow) || dow < 0 || dow > 6) throw badRequest('Pick a day of the week', 'invalid_day');
  } else {
    dom = int(input.day_of_month) ?? existing?.day_of_month ?? 1;
    if (!Number.isSafeInteger(dom) || dom < 1 || dom > 28) throw badRequest('Pick a day between 1 and 28', 'invalid_day');
  }
  return { kind, asset, round_to_kurus: null, multiplier: 1, monthly_cap_kurus: null, amount_kurus: amount, frequency: freq, day_of_week: dow, day_of_month: dom };
}

export async function listRules(userId: string, db: Db = pool): Promise<Rule[]> {
  return q<Rule>(`SELECT * FROM savings_rules WHERE user_id=$1 ORDER BY status, created_at`, [userId], db);
}

export async function getRule(userId: string, id: string, db: Db = pool, forUpdate = false): Promise<Rule> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Rule not found');
  const r = await q<Rule>(`SELECT * FROM savings_rules WHERE id=$1 AND user_id=$2${forUpdate ? ' FOR UPDATE' : ''}`, [id, userId], db);
  if (!r[0]) throw notFound('Rule not found');
  return r[0];
}

async function tenantOf(userId: string, db: Db) {
  const r = await q<{ tenant_id: string; external_ref: string | null; assets_enabled: string[] }>(
    'SELECT u.tenant_id, u.external_ref, t.assets_enabled FROM users u JOIN tenants t ON t.id=u.tenant_id WHERE u.id=$1',
    [userId],
    db,
  );
  return r[0];
}

export function publicRule(r: Rule) {
  return {
    id: r.id,
    kind: r.kind,
    asset: r.asset,
    status: r.status,
    round_to: r.round_to_kurus !== null ? (r.round_to_kurus / 100).toFixed(2) : null,
    multiplier: r.kind === 'roundup' ? r.multiplier : null,
    monthly_cap: r.monthly_cap_kurus !== null ? (r.monthly_cap_kurus / 100).toFixed(2) : null,
    amount: r.amount_kurus !== null ? (r.amount_kurus / 100).toFixed(2) : null,
    frequency: r.frequency,
    day_of_week: r.day_of_week,
    day_of_month: r.day_of_month,
    next_run_at: r.next_run_at,
    starts_at: r.starts_at,
    created_at: r.created_at,
  };
}

export async function createRule(userId: string, input: RuleInput, actor: Actor): Promise<Rule> {
  const rule = await tx(async (c) => {
    const t = await tenantOf(userId, c);
    const v = cleanRule(input);
    if (!t.assets_enabled.includes(v.asset)) throw badRequest('That destination is not offered', 'asset_disabled');
    const backfill = input.include_last_30_days === true || input.include_last_30_days === 'on' || input.include_last_30_days === 'true';
    const startsAt = backfill && v.kind === 'roundup' ? new Date(Date.now() - 30 * 86400_000) : new Date();
    const next = v.kind === 'recurring' ? nextRun(v.frequency!, v.day_of_week, v.day_of_month, new Date()) : null;
    const id = uuid();
    const rows = await q<Rule>(
      `INSERT INTO savings_rules (id, user_id, kind, asset, round_to_kurus, multiplier, monthly_cap_kurus, amount_kurus, frequency, day_of_week, day_of_month, next_run_at, starts_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [id, userId, v.kind, v.asset, v.round_to_kurus, v.multiplier, v.monthly_cap_kurus, v.amount_kurus, v.frequency, v.day_of_week, v.day_of_month, next, startsAt],
      c,
    );
    await audit(t.tenant_id, userId, actor, 'rule.created', { kind: v.kind, asset: v.asset }, c);
    await emit(t.tenant_id, 'rule.created', { customer: t.external_ref ?? userId, rule: publicRule(rows[0]) }, c);
    return rows[0];
  });
  if (rule.kind === 'roundup') await applyRoundUps(userId);
  return rule;
}

export async function updateRule(userId: string, id: string, input: RuleInput & { status?: unknown }, actor: Actor): Promise<Rule> {
  const rule = await tx(async (c) => {
    const existing = await getRule(userId, id, c, true);
    const t = await tenantOf(userId, c);
    const v = cleanRule({ ...input, kind: existing.kind }, existing);
    if (v.asset !== existing.asset && !t.assets_enabled.includes(v.asset)) throw badRequest('That destination is not offered', 'asset_disabled');
    if (v.asset !== existing.asset && !t.assets_enabled.includes(v.asset)) throw badRequest('That destination is not offered', 'asset_disabled');
    const status = input.status === undefined ? existing.status : input.status;
    if (status !== 'active' && status !== 'paused') throw badRequest('Status must be active or paused', 'invalid_status');
    let next = existing.next_run_at;
    if (v.kind === 'recurring' && (status === 'active' || !next)) {
      const scheduleChanged = v.frequency !== existing.frequency || v.day_of_week !== existing.day_of_week || v.day_of_month !== existing.day_of_month;
      if (scheduleChanged || existing.status === 'paused' || !next) next = nextRun(v.frequency!, v.day_of_week, v.day_of_month, new Date());
    }
    const rows = await q<Rule>(
      `UPDATE savings_rules SET asset=$3, round_to_kurus=$4, multiplier=$5, monthly_cap_kurus=$6, amount_kurus=$7, frequency=$8,
         day_of_week=$9, day_of_month=$10, next_run_at=$11, status=$12, updated_at=now()
       WHERE id=$1 AND user_id=$2 RETURNING *`,
      [id, userId, v.asset, v.round_to_kurus, v.multiplier, v.monthly_cap_kurus, v.amount_kurus, v.frequency, v.day_of_week, v.day_of_month, next, status],
      c,
    );
    // Pending money follows the rule to its new destination.
    if (v.asset !== existing.asset) await c.query(`UPDATE contributions SET asset=$2 WHERE rule_id=$1 AND status='pending'`, [id, v.asset]);
    await audit(t.tenant_id, userId, actor, 'rule.updated', { rule: id, status }, c);
    await emit(t.tenant_id, 'rule.updated', { customer: t.external_ref ?? userId, rule: publicRule(rows[0]) }, c);
    return rows[0];
  });
  return rule;
}

/** Skips the next scheduled run of a recurring rule. */
export async function skipNext(userId: string, id: string, actor: Actor): Promise<Rule> {
  return tx(async (c) => {
    const r = await getRule(userId, id, c, true);
    if (r.kind !== 'recurring' || !r.next_run_at) throw badRequest('Only scheduled saves can be skipped');
    const next = nextRun(r.frequency!, r.day_of_week, r.day_of_month, new Date(r.next_run_at));
    const rows = await q<Rule>(`UPDATE savings_rules SET next_run_at=$3, updated_at=now() WHERE id=$1 AND user_id=$2 RETURNING *`, [id, userId, next], c);
    const t = await tenantOf(userId, c);
    await audit(t.tenant_id, userId, actor, 'rule.skipped', { rule: id, next_run_at: next }, c);
    return rows[0];
  });
}

export async function deleteRule(userId: string, id: string, actor: Actor): Promise<void> {
  await tx(async (c) => {
    const r = await getRule(userId, id, c, true);
    const t = await tenantOf(userId, c);
    await c.query(`UPDATE contributions SET status='cancelled' WHERE rule_id=$1 AND status='pending'`, [id]);
    await c.query(`DELETE FROM savings_rules WHERE id=$1`, [id]);
    await audit(t.tenant_id, userId, actor, 'rule.deleted', { rule: id, kind: r.kind }, c);
    await emit(t.tenant_id, 'rule.deleted', { customer: t.external_ref ?? userId, rule_id: id }, c);
  });
}

/** Creates pending round-ups for every eligible purchase not yet rounded up, honouring monthly limits. */
export async function applyRoundUps(userId: string): Promise<{ created: number; totalKurus: number }> {
  const result = await tx(async (c) => {
    const rules = await q<Rule>(`SELECT * FROM savings_rules WHERE user_id=$1 AND kind='roundup' AND status='active' ORDER BY created_at, id FOR UPDATE`, [userId], c);
    let created = 0;
    let totalKurus = 0;
    for (const rule of rules) {
      const txns = await q<{ id: string; amount_kurus: number; month: string }>(
        `SELECT t.id, t.amount_kurus, to_char(t.occurred_at AT TIME ZONE 'Europe/Istanbul','YYYY-MM') AS month
           FROM transactions t
          WHERE t.user_id=$1 AND t.amount_kurus > 0 AND t.occurred_at >= $2
            AND NOT EXISTS (SELECT 1 FROM contributions c WHERE c.rule_id=$3 AND c.transaction_id=t.id)
          ORDER BY t.occurred_at, t.id`,
        [userId, rule.starts_at, rule.id],
        c,
      );
      const monthTotals = new Map<string, number>();
      for (const t of txns) {
        let amt = roundUp(t.amount_kurus, rule.round_to_kurus!, rule.multiplier);
        if (amt <= 0) continue;
        if (rule.monthly_cap_kurus) {
          const month = t.month;
          if (!monthTotals.has(month)) {
            const r = await q<{ s: number }>(
              `SELECT COALESCE(SUM(c.amount_kurus),0)::bigint AS s FROM contributions c JOIN transactions t ON t.id=c.transaction_id
                WHERE c.rule_id=$1 AND c.status<>'cancelled' AND to_char(t.occurred_at AT TIME ZONE 'Europe/Istanbul','YYYY-MM')=$2`,
              [rule.id, month],
              c,
            );
            monthTotals.set(month, Number(r[0].s));
          }
          const left = rule.monthly_cap_kurus - monthTotals.get(month)!;
          if (left <= 0) continue;
          amt = Math.min(amt, left);
          monthTotals.set(month, monthTotals.get(month)! + amt);
        }
        await c.query(
          `INSERT INTO contributions (id, user_id, rule_id, transaction_id, kind, asset, amount_kurus) VALUES ($1,$2,$3,$4,'roundup',$5,$6)
           ON CONFLICT DO NOTHING`,
          [uuid(), userId, rule.id, t.id, rule.asset, amt],
        );
        created++;
        totalKurus += amt;
      }
    }
    return { created, totalKurus };
  });
  await sweepQuietly(userId);
  return result;
}

/**
 * Runs a sweep after money or rules have already been committed. A failure here must not turn a
 * finished deposit, import or rule change into an error for the caller, or a retry would repeat it.
 * Pending saves simply wait for the next sweep.
 */
export async function sweepQuietly(userId: string, force = false): Promise<void> {
  try {
    await sweepUser(userId, force);
  } catch (e: any) {
    console.error(`sweep for user ${userId} failed:`, e?.code || e?.message || e);
  }
}

/**
 * Turns pending saves into real conversions. Saves are batched per destination and bought once the
 * batch reaches the bank's minimum, or immediately when forced (the customer pressed "Save now").
 * If the lira wallet can't cover a batch, it waits until it can.
 */
export async function sweepUser(userId: string, force = false): Promise<{ converted: number; waiting: number; waitingForPrices: number }> {
  return tx(async (c) => {
    const u = (await c.query(`SELECT u.id, t.min_purchase_kurus, t.assets_enabled FROM users u JOIN tenants t ON t.id=u.tenant_id WHERE u.id=$1 FOR UPDATE OF u`, [userId])).rows[0];
    if (!u) return { converted: 0, waiting: 0, waitingForPrices: 0 };
    const groups = (
      await c.query(`SELECT asset, SUM(amount_kurus)::bigint AS total, array_agg(id) AS ids FROM contributions WHERE user_id=$1 AND status='pending' GROUP BY asset ORDER BY asset`, [userId])
    ).rows as { asset: SaveAsset; total: number; ids: string[] }[];
    let converted = 0;
    let waiting = 0;
    let waitingForPrices = 0;
    const book = groups.length ? await priceBook(c) : null;
    for (const g of groups) {
      const total = Number(g.total);
      // The bank stopped offering this destination: keep the saves pending rather than fail.
      if (!(u.assets_enabled as string[]).includes(g.asset)) {
        waiting += total;
        continue;
      }
      if (!force && total < Number(u.min_purchase_kurus)) {
        waiting += total;
        continue;
      }
      // No buying on an out-of-date price: the saves wait for the next sweep with a live one.
      if (tradeBlock(book!, 'TRY', g.asset)) {
        waiting += total;
        waitingForPrices += total;
        continue;
      }
      const b = await balances(userId, c);
      if (b.TRY * 100 + 1e-6 < total) {
        waiting += total;
        continue;
      }
      const { id } = await convert(userId, 'TRY', g.asset, total / 100, 'system', 'auto_save', c);
      await c.query(`UPDATE contributions SET status='invested', operation_id=$2 WHERE id = ANY($1::uuid[])`, [g.ids, id]);
      converted += total;
    }
    return { converted, waiting, waitingForPrices };
  });
}

/** Job: queue every scheduled save that is due, then convert. */
export async function runDueRecurring(now = new Date()): Promise<number> {
  const due = await q<{ id: string }>(`SELECT id FROM savings_rules WHERE kind='recurring' AND status='active' AND next_run_at <= $1 ORDER BY next_run_at LIMIT 500`, [now]);
  const users = new Set<string>();
  let queued = 0;
  for (const { id } of due) {
    const userId = await tx(async (c: PoolClient) => {
      const [r] = await q<Rule>(
        `SELECT * FROM savings_rules WHERE id=$1 AND kind='recurring' AND status='active' AND next_run_at <= $2 FOR UPDATE SKIP LOCKED`,
        [id, now], c,
      );
      if (!r) return;
      await c.query(`INSERT INTO contributions (id, user_id, rule_id, kind, asset, amount_kurus) VALUES ($1,$2,$3,'recurring',$4,$5)`, [uuid(), r.user_id, r.id, r.asset, r.amount_kurus]);
      const next = nextRun(r.frequency!, r.day_of_week, r.day_of_month, now);
      await c.query(`UPDATE savings_rules SET next_run_at=$2 WHERE id=$1`, [r.id, next]);
      return r.user_id;
    });
    if (userId) {
      users.add(userId);
      queued++;
    }
  }
  // Scheduled saves don't wait for the minimum: the customer chose that amount.
  for (const u of users) await sweepQuietly(u, true);
  return queued;
}

export async function pendingSummary(userId: string) {
  const rows = await q<{ asset: SaveAsset; total: number; n: number }>(
    `SELECT asset, SUM(amount_kurus)::bigint AS total, COUNT(*)::int AS n FROM contributions WHERE user_id=$1 AND status='pending' GROUP BY asset`,
    [userId],
  );
  return rows.map((r) => ({ asset: r.asset, totalKurus: Number(r.total), count: r.n }));
}
