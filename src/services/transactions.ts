import { tx, q } from '../db/pool';
import { badRequest } from '../lib/errors';
import { parseAmount } from '../lib/format';
import { sha256, uuid } from '../lib/security';
import { audit, Actor } from './audit';
import { applyRoundUps } from './savings';
import { emit } from './webhooks';

export interface IncomingTxn {
  id: string;
  amountKurus: number; // positive = spend
  merchant: string;
  category?: string;
  occurredAt: Date;
}

const MAX_STATEMENT_ROWS = 5000;

const CATEGORY_RULES: [RegExp, string][] = [
  [/migros|bim\b|bİm|a101|şok|sok market|carrefour|macrofresh|file market|happy center/i, 'groceries'],
  [/getir|yemeksepeti|trendyol yemek|burger|pizza|döner|doner|kebap|restaurant|restoran|lokanta|cafe|kafe/i, 'eating out'],
  [/starbucks|kahve|coffee|espresso|tchibo|simit/i, 'coffee'],
  [/shell|opet|bp\b|petrol|total|aytemiz|po\b/i, 'fuel'],
  [/istanbulkart|metro|marmaray|uber|bitaksi|taksi|thy|pegasus|ajet|otobüs|obilet/i, 'transport'],
  [/trendyol|hepsiburada|amazon|n11|zara|lc waikiki|koton|defacto|mediamarkt|teknosa/i, 'shopping'],
  [/turkcell|vodafone|türk telekom|turk telekom|enerjisa|igdaş|igdas|iski|aski|superonline/i, 'bills'],
  [/netflix|spotify|youtube|disney|exxen|blutv|apple\.com|google/i, 'subscriptions'],
  [/eczane|pharmacy|hastane|hospital/i, 'health'],
];

export function categorize(merchant: string): string {
  for (const [re, cat] of CATEGORY_RULES) if (re.test(merchant)) return cat;
  return 'other';
}

/** Stores purchases idempotently (same id twice is ignored), then applies round-ups. */
export async function importTransactions(tenantId: string, userId: string, items: IncomingTxn[], origin: 'api' | 'csv', actor: Actor) {
  if (!items.length) throw badRequest('No transactions to import', 'empty_batch');
  const limit = origin === 'csv' ? MAX_STATEMENT_ROWS : 1000;
  if (items.length > limit) throw badRequest(`Send at most ${limit} transactions per import`, 'batch_too_large');
  const result = await tx(async (c) => {
    let inserted = 0;
    for (const t of items) {
      const r = await c.query(
        `INSERT INTO transactions (id, tenant_id, user_id, external_id, amount_kurus, merchant, category, occurred_at, origin)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id, external_id) DO NOTHING RETURNING id`,
        [uuid(), tenantId, userId, t.id, t.amountKurus, t.merchant.slice(0, 120), t.category || categorize(t.merchant), t.occurredAt, origin],
      );
      if (r.rows[0]) inserted++;
    }
    await audit(tenantId, userId, actor, 'transactions.imported', { received: items.length, inserted, origin }, c);
    if (inserted) {
      const ext = (await c.query('SELECT external_ref FROM users WHERE id=$1', [userId])).rows[0]?.external_ref;
      await emit(tenantId, 'transactions.imported', { customer: ext ?? userId, received: items.length, inserted, origin }, c);
    }
    return { received: items.length, inserted, duplicates: items.length - inserted };
  });
  const ru = await applyRoundUps(userId);
  return { ...result, roundups_created: ru.created, roundups_total: (ru.totalKurus / 100).toFixed(2) };
}

// ---------- Bank statement CSV ----------

export interface ParsedStatement {
  rows: { date: Date; merchant: string; amountKurus: number }[];
  skipped: number;
  columns: { date: string; merchant: string; amount: string };
  spendSign: 'negative' | 'positive';
}

function splitCsvLine(line: string, delim: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') inQ = false;
      else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === delim) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function parseDate(s: string): Date | null {
  s = s.trim();
  let m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (m) {
    const [, d, mo, y, h, mi] = m;
    // Istanbul is UTC+3 all year.
    return new Date(Date.UTC(+y, +mo - 1, +d, (h ? +h : 12) - 3, mi ? +mi : 0));
  }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  if (m) {
    const [, y, mo, d, h, mi] = m;
    return new Date(Date.UTC(+y, +mo - 1, +d, (h ? +h : 12) - 3, mi ? +mi : 0));
  }
  return null;
}

const DATE_HEADERS = /^(tarih|işlem tarihi|islem tarihi|date|transaction date|posted date|valör)/i;
const DESC_HEADERS = /^(açıklama|aciklama|işlem|islem|description|merchant|details|payee|name|işyeri|isyeri)/i;
const AMOUNT_HEADERS = /^(tutar|işlem tutarı|islem tutari|amount|tutar \(tl\)|tl tutar|miktar)/i;

/** Reads a bank statement export (Turkish or English headers, comma or semicolon separated). */
export function parseStatement(text: string): ParsedStatement {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw badRequest('The file needs a header row and at least one transaction');
  const headerIdx = lines.findIndex((l) => DATE_HEADERS.test(l.replace(/^"/, '').trim()) || /tarih|date/i.test(l));
  const hi = headerIdx >= 0 ? headerIdx : 0;
  if (lines.length - hi - 1 > MAX_STATEMENT_ROWS) throw badRequest(`Statements are limited to ${MAX_STATEMENT_ROWS} rows per import`);
  const delim = (lines[hi].match(/;/g) || []).length >= (lines[hi].match(/,/g) || []).length ? ';' : ',';
  const header = splitCsvLine(lines[hi], delim);
  const find = (re: RegExp) => header.findIndex((h) => re.test(h.trim()));
  const di = find(DATE_HEADERS);
  const mi = find(DESC_HEADERS);
  const ai = find(AMOUNT_HEADERS);
  if (di < 0 || mi < 0 || ai < 0)
    throw badRequest('Could not find the date, description and amount columns. Headers like "Tarih;Açıklama;Tutar" or "Date,Description,Amount" work.');
  const parsed: { date: Date; merchant: string; amount: number }[] = [];
  let skipped = 0;
  for (const line of lines.slice(hi + 1)) {
    const cells = splitCsvLine(line, delim);
    const date = parseDate(cells[di] || '');
    const amount = parseAmount(cells[ai] || '');
    const merchant = (cells[mi] || '').replace(/\s+/g, ' ').trim();
    if (!date || amount === null || !merchant || amount === 0) {
      skipped++;
      continue;
    }
    parsed.push({ date, merchant, amount });
  }
  if (!parsed.length) throw badRequest('No readable transactions found in that file');
  const negatives = parsed.filter((p) => p.amount < 0).length;
  const spendSign = negatives >= parsed.length / 2 ? 'negative' : 'positive';
  return {
    rows: parsed.map((p) => ({ date: p.date, merchant: p.merchant, amountKurus: Math.round((spendSign === 'negative' ? -p.amount : p.amount) * 100) })),
    skipped,
    columns: { date: header[di], merchant: header[mi], amount: header[ai] },
    spendSign,
  };
}

/** Stable ids so the same statement can be uploaded twice without double counting. */
export function statementToTxns(userId: string, st: ParsedStatement): IncomingTxn[] {
  const seen = new Map<string, number>();
  return st.rows.map((r) => {
    const base = `${userId}|${r.date.toISOString()}|${r.merchant}|${r.amountKurus}`;
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    return { id: 'csv_' + sha256(`${base}|${n}`).slice(0, 32), amountKurus: r.amountKurus, merchant: r.merchant, occurredAt: r.date };
  });
}

export async function recentTransactions(userId: string, limit = 50, offset = 0) {
  return q(
    `SELECT t.*, COALESCE((SELECT SUM(c.amount_kurus) FROM contributions c WHERE c.transaction_id=t.id AND c.status<>'cancelled'),0)::bigint AS roundup_kurus
       FROM transactions t WHERE t.user_id=$1 ORDER BY t.occurred_at DESC LIMIT $2 OFFSET $3`,
    [userId, limit, offset],
  );
}
