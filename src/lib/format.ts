import { Asset, ASSETS } from './assets';

const TZ = 'Europe/Istanbul';
const nf = (d: number) => new Intl.NumberFormat('tr-TR', { minimumFractionDigits: d, maximumFractionDigits: d });

export function num(v: number | string, decimals = 2): string {
  return nf(decimals).format(Number(v));
}

export function lira(kurus: number): string {
  return '₺' + nf(2).format(kurus / 100);
}

export function units(asset: Asset, v: number | string): string {
  const m = ASSETS[asset];
  const n = Number(v);
  if (asset === 'TRY') return (n < 0 ? '−' : '') + '₺' + nf(2).format(Math.abs(n));
  if (asset === 'USD') return (n < 0 ? '−' : '') + '$' + nf(2).format(Math.abs(n));
  return `${nf(m.decimals).format(n)} ${m.unit}`;
}

export function tryValue(v: number): string {
  return '₺' + nf(2).format(v);
}

export function date(d: Date | string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short' }).format(new Date(d));
}

export function dateTime(d: Date | string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(d));
}

export function fullDate(d: Date | string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(d));
}

export function ago(d: Date | string): string {
  const s = Math.round((Date.now() - new Date(d).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** Parses "1.234,56", "1234.56", "47,3" into kuruş. Returns null if not a positive amount. */
export function parseLiraToKurus(input: unknown): number | null {
  const n = parseAmount(input);
  if (n === null) return null;
  return Math.round(n * 100);
}

/**
 * Reads an amount typed by a person, in Turkish or English style: "1.234,56", "1,234.56", "47,30".
 * A dot followed by groups of exactly three digits and no comma ("5.000", "1.250.000") is the Turkish
 * thousands separator, so "5.000" is five thousand. For machine input use parseApiAmount.
 */
export function parseAmount(input: unknown): number | null {
  if (typeof input === 'number') return Number.isFinite(input) ? input : null;
  if (typeof input !== 'string') return null;
  let s = input.trim().replace(/[₺$\s]|TL|TRY/gi, '');
  if (!s) return null;
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma > lastDot) s = s.replace(/\./g, '').replace(',', '.');
  else if (lastComma < 0 && /^-?[1-9]\d{0,2}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  else s = s.replace(/,/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Amounts in the partner API: a JSON number or a plain decimal string with a dot, like "1234.56". */
export function parseApiAmount(input: unknown): number | null {
  if (typeof input === 'number') return Number.isFinite(input) ? input : null;
  if (typeof input !== 'string' || !/^-?\d{1,15}(\.\d{1,8})?$/.test(input.trim())) return null;
  return Number(input.trim());
}
