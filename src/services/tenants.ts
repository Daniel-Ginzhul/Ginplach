import { config } from '../config';
import { Db, pool, q } from '../db/pool';
import { SAVE_ASSETS } from '../lib/assets';
import { badRequest, conflict } from '../lib/errors';
import { uuid } from '../lib/security';

export interface Tenant {
  id: string;
  slug: string;
  name: string;
  tagline: string;
  logo_url: string | null;
  color_primary: string;
  color_ink: string;
  color_paper: string;
  custom_domain: string | null;
  support_email: string | null;
  min_purchase_kurus: number;
  spread_bps: number;
  default_round_to: number;
  assets_enabled: string[];
  data_region: string;
  is_platform: boolean;
  status: string;
  created_at: Date;
  updated_at: Date;
}

let byId = new Map<string, { at: number; t: Tenant }>();
export const clearTenantCache = () => (byId = new Map());

export async function getTenant(id: string, db: Db = pool): Promise<Tenant | undefined> {
  const hit = byId.get(id);
  if (hit && Date.now() - hit.at < 10_000 && db === pool) return hit.t;
  const rows = await q<Tenant>('SELECT * FROM tenants WHERE id=$1', [id], db);
  if (rows[0]) byId.set(id, { at: Date.now(), t: rows[0] });
  return rows[0];
}

export async function tenantBySlug(slug: string): Promise<Tenant | undefined> {
  return (await q<Tenant>('SELECT * FROM tenants WHERE slug=$1', [slug.toLowerCase()]))[0];
}

export async function tenantByDomain(host: string): Promise<Tenant | undefined> {
  return (await q<Tenant>('SELECT * FROM tenants WHERE custom_domain=$1', [host.toLowerCase()]))[0];
}

export async function platformTenant(): Promise<Tenant> {
  return (await q<Tenant>('SELECT * FROM tenants WHERE is_platform ORDER BY created_at LIMIT 1'))[0];
}

/** Creates the house brand on first boot. No users or customer data are seeded. */
export async function ensurePlatformTenant(): Promise<Tenant> {
  const existing = await platformTenant();
  if (existing) return existing;
  await q(
    `INSERT INTO tenants (id, slug, name, tagline, is_platform, data_region) VALUES ($1,'ginplach','Ginplach','Spare change, saved in gold.',TRUE,$2)
     ON CONFLICT (slug) DO NOTHING`,
    [uuid(), config.dataRegion],
  );
  return platformTenant();
}

const HEX = /^#[0-9a-fA-F]{6}$/;

export interface BrandInput {
  name?: string;
  tagline?: string;
  logo_url?: string;
  color_primary?: string;
  color_ink?: string;
  color_paper?: string;
  support_email?: string;
}

export function cleanBrand(input: BrandInput) {
  const name = (input.name || '').trim();
  if (name.length < 2 || name.length > 40) throw badRequest('Brand name must be 2 to 40 characters');
  const tagline = (input.tagline || '').trim().slice(0, 80);
  const logo = (input.logo_url || '').trim();
  if (logo && !/^https:\/\/[^\s"'<>]+$/.test(logo)) throw badRequest('Logo URL must start with https://');
  for (const k of ['color_primary', 'color_ink', 'color_paper'] as const) if (!HEX.test(input[k] || '')) throw badRequest('Colours must be hex values like #9A6B12');
  if (contrast(input.color_ink!, input.color_paper!) < 4.5) throw badRequest('Text colour and background need more contrast to stay readable (at least 4.5:1)');
  const support = (input.support_email || '').trim();
  if (support && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(support)) throw badRequest('Support email looks wrong');
  return { name, tagline: tagline || 'Spare change, saved in gold.', logo_url: logo || null, color_primary: input.color_primary!, color_ink: input.color_ink!, color_paper: input.color_paper!, support_email: support || null };
}

export async function updateBrand(tenantId: string, input: BrandInput): Promise<void> {
  const b = cleanBrand(input);
  await q(
    `UPDATE tenants SET name=$2, tagline=$3, logo_url=$4, color_primary=$5, color_ink=$6, color_paper=$7, support_email=$8, updated_at=now() WHERE id=$1`,
    [tenantId, b.name, b.tagline, b.logo_url, b.color_primary, b.color_ink, b.color_paper, b.support_email],
  );
  clearTenantCache();
}

export interface SettingsInput {
  min_purchase_kurus?: number;
  spread_bps?: number;
  default_round_to?: number;
  assets_enabled?: string[];
  custom_domain?: string;
  data_region?: string;
}

export async function updateSettings(tenantId: string, s: SettingsInput): Promise<void> {
  const min = Math.round(Number(s.min_purchase_kurus));
  if (!(min >= 100 && min <= 1_000_000)) throw badRequest('Minimum batch must be between ₺1 and ₺10.000');
  const spread = Math.round(Number(s.spread_bps));
  if (!(spread >= 0 && spread <= 500)) throw badRequest('Spread must be between 0 and 500 basis points');
  const rt = Number(s.default_round_to);
  if (![100, 500, 1000, 5000].includes(rt)) throw badRequest('Default round-up must be ₺1, ₺5, ₺10 or ₺50');
  const assets = (s.assets_enabled || []).filter((a) => (SAVE_ASSETS as string[]).includes(a));
  if (!assets.length) throw badRequest('Offer at least one savings destination');
  let domain = (s.custom_domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (domain && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) throw badRequest('Custom domain looks wrong, use something like save.yourbank.com.tr');
  const region = (s.data_region || '').trim().slice(0, 60) || config.dataRegion;
  try {
    await q(
      `UPDATE tenants SET min_purchase_kurus=$2, spread_bps=$3, default_round_to=$4, assets_enabled=$5, custom_domain=$6, data_region=$7, updated_at=now() WHERE id=$1`,
      [tenantId, min, spread, rt, assets, domain || null, region],
    );
  } catch (e: any) {
    if (e.code === '23505') throw conflict('That domain is already used by another bank');
    throw e;
  }
  clearTenantCache();
}

export async function createTenant(slug: string, name: string): Promise<Tenant> {
  slug = slug.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(slug)) throw badRequest('Short name must be 3 to 40 lowercase letters, numbers or dashes');
  if (name.trim().length < 2) throw badRequest('Enter the bank or fintech name');
  try {
    const rows = await q<Tenant>(`INSERT INTO tenants (id, slug, name, data_region) VALUES ($1,$2,$3,$4) RETURNING *`, [uuid(), slug, name.trim(), config.dataRegion]);
    return rows[0];
  } catch (e: any) {
    if (e.code === '23505') throw conflict('That short name is taken');
    throw e;
  }
}

/** WCAG contrast ratio between two hex colours. */
export function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

/** Readable text colour (ink or white) on top of the brand colour. */
export function onColor(hex: string): string {
  return contrast(hex, '#FFFFFF') >= 4.5 ? '#FFFFFF' : '#16150F';
}
