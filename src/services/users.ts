import bcrypt from 'bcryptjs';
import { config } from '../config';
import { Db, pool, q, tx } from '../db/pool';
import { badRequest, conflict } from '../lib/errors';
import { sha256, token, tokenHash, uuid } from '../lib/security';
import { audit, Actor } from './audit';
import { emit } from './webhooks';

export interface User {
  id: string;
  tenant_id: string;
  email: string;
  full_name: string;
  phone: string | null;
  password_hash: string | null;
  role: 'customer' | 'partner_admin';
  is_operator: boolean;
  external_ref: string | null;
  onboarded_at: Date | null;
  last_login_at: Date | null;
  created_at: Date;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// A real bcrypt hash used to keep login timing the same whether or not the email exists.
// Same cost (12) as real password hashes, or a missing account would answer faster.
const DUMMY_HASH = bcrypt.hashSync('timing-equaliser', 12);

export function cleanEmail(v: unknown): string {
  const e = String(v || '').trim().toLowerCase();
  if (!EMAIL.test(e) || e.length > 200) throw badRequest('Enter a valid email address', 'invalid_email');
  return e;
}

export function checkPassword(p: unknown): string {
  const s = String(p || '');
  if (s.length < 10) throw badRequest('Use at least 10 characters for your password', 'weak_password');
  if (s.length > 200) throw badRequest('That password is too long', 'weak_password');
  if (/^(.)\1+$/.test(s) || /^(password|parola|1234567890|qwertyuiop)/i.test(s)) throw badRequest('Pick a password that is harder to guess', 'weak_password');
  return s;
}

export async function findUser(tenantId: string, email: string, db: Db = pool): Promise<User | undefined> {
  return (await q<User>('SELECT * FROM users WHERE tenant_id=$1 AND lower(email)=lower($2)', [tenantId, email], db))[0];
}

export async function getUser(id: string): Promise<User | undefined> {
  return (await q<User>('SELECT * FROM users WHERE id=$1', [id]))[0];
}

/**
 * Customer self sign-up. Sign-up never takes over an existing record: anyone can type any email, and
 * nobody has proved they own it. Records the bank created (customers over the API, staff from the
 * console) are activated only through a one-time link the bank or operator hands out.
 */
export async function signUp(tenantId: string, input: { email: unknown; password: unknown; full_name: unknown }, isPlatform: boolean): Promise<User> {
  const email = cleanEmail(input.email);
  const password = checkPassword(input.password);
  const name = String(input.full_name || '').trim().slice(0, 80);
  if (name.length < 2) throw badRequest('Enter your name', 'invalid_name');
  const hash = await bcrypt.hash(password, 12);
  void isPlatform;
  return tx(async (c) => {
    const existing = await findUser(tenantId, email, c);
    if (existing && existing.password_hash) throw conflict('An account with that email already exists. Log in instead.', 'email_taken');
    if (existing && (existing.role !== 'customer' || existing.is_operator))
      throw conflict('This email belongs to a staff account. Use the setup link you were sent.', 'activation_required');
    if (existing) throw conflict('Your bank has already set up an account for this email. Use the activation link your bank sent you, or ask them for a new one.', 'activation_required');
    const user = (
      await q<User>(
        `INSERT INTO users (id, tenant_id, email, full_name, password_hash, role, is_operator) VALUES ($1,$2,$3,$4,$5,'customer',FALSE) RETURNING *`,
        [uuid(), tenantId, email, name, hash],
        c,
      )
    )[0];
    await audit(tenantId, user.id, 'customer', 'account.created', {}, c);
    await emit(tenantId, 'customer.created', { customer: user.id, email_hash: sha256(email).slice(0, 16), via: 'app' }, c);
    return user;
  });
}

export async function verifyLogin(tenantId: string, emailIn: unknown, password: unknown): Promise<User | null> {
  let email: string;
  try {
    email = cleanEmail(emailIn);
  } catch {
    return null;
  }
  const user = await findUser(tenantId, email);
  const ok = await bcrypt.compare(String(password || ''), user?.password_hash || DUMMY_HASH);
  if (!user || !user.password_hash || !ok) return null;
  await q('UPDATE users SET last_login_at=now() WHERE id=$1', [user.id]);
  return user;
}

export async function changePassword(user: User, current: unknown, next: unknown): Promise<void> {
  if (!user.password_hash || !(await bcrypt.compare(String(current || ''), user.password_hash))) throw badRequest('Your current password is not right');
  const p = checkPassword(next);
  await q('UPDATE users SET password_hash=$2, updated_at=now() WHERE id=$1', [user.id, await bcrypt.hash(p, 12)]);
  await q('DELETE FROM sessions WHERE user_id=$1', [user.id]);
  await audit(user.tenant_id, user.id, 'customer', 'password.changed');
}

/** Creates a one-time link that lets someone set a password (new partner admins, or a customer locked out). */
export async function createResetLink(userId: string, createdBy: string | null, days = 2): Promise<string> {
  const t = token(32);
  await q(`INSERT INTO password_resets (id, user_id, created_by, expires_at) VALUES ($1,$2,$3, now() + ($4 || ' days')::interval)`, [tokenHash(t), userId, createdBy, String(days)]);
  return `${config.appUrl}/reset/${t}`;
}

export async function resetLookup(t: string) {
  return (
    await q<{ user_id: string; email: string; full_name: string; tenant_id: string }>(
      `SELECT r.user_id, u.email, u.full_name, u.tenant_id FROM password_resets r JOIN users u ON u.id=r.user_id
        WHERE r.id=$1 AND r.used_at IS NULL AND r.expires_at > now()`,
      [tokenHash(t)],
    )
  )[0];
}

export async function useReset(t: string, password: unknown, fullName?: unknown): Promise<User> {
  const p = checkPassword(password);
  const hash = await bcrypt.hash(p, 12);
  return tx(async (c) => {
    const r = (await c.query(`SELECT * FROM password_resets WHERE id=$1 AND used_at IS NULL AND expires_at > now() FOR UPDATE`, [tokenHash(t)])).rows[0];
    if (!r) throw badRequest('This link has expired or was already used. Ask for a new one.');
    await c.query('UPDATE password_resets SET used_at=now() WHERE id=$1', [r.id]);
    const name = String(fullName || '').trim().slice(0, 80);
    const u = (await c.query(`UPDATE users SET password_hash=$2, full_name=CASE WHEN $3 <> '' THEN $3 ELSE full_name END, updated_at=now() WHERE id=$1 RETURNING *`, [r.user_id, hash, name])).rows[0];
    await c.query('DELETE FROM sessions WHERE user_id=$1', [r.user_id]);
    await audit(u.tenant_id, u.id, 'customer', 'password.reset', {}, c);
    return u as User;
  });
}

export async function deleteAccount(user: User, actor: Actor): Promise<void> {
  await audit(user.tenant_id, null, actor, 'account.deleted', { email_hash: sha256(user.email).slice(0, 16) });
  await q('DELETE FROM users WHERE id=$1', [user.id]);
}

/**
 * The operator account (ADMIN_EMAIL) is created here, never through public sign-up. Until it has a
 * password, every start prints a one-time setup link to the server log, which only whoever runs the
 * server can read. Returns the link, or null when there is nothing to set up.
 */
export async function ensureOperator(platformTenantId: string, log = console.log): Promise<string | null> {
  const email = (config.adminEmail || '').trim().toLowerCase();
  if (!email) {
    log('ADMIN_EMAIL is not set, so there is no operator account. Set it and restart to get a setup link.');
    return null;
  }
  if (email === 'you@example.com') {
    log('ADMIN_EMAIL is still the example address. Set it to your own email and restart.');
    return null;
  }
  let u = await findUser(platformTenantId, email);
  if (u && !u.is_operator) {
    log(`An ordinary account already uses ADMIN_EMAIL (${email}). It was not made operator. Pick another ADMIN_EMAIL.`);
    return null;
  }
  if (!u) {
    u = (
      await q<User>(
        `INSERT INTO users (id, tenant_id, email, full_name, role, is_operator) VALUES ($1,$2,$3,'', 'partner_admin', TRUE) RETURNING *`,
        [uuid(), platformTenantId, email],
      )
    )[0];
    await audit(platformTenantId, u.id, 'system', 'operator.created', {});
  }
  if (u.password_hash) return null;
  const link = await createResetLink(u.id, null, 7);
  log(`Operator setup link for ${email} (works once, for 7 days): ${link}`);
  return link;
}
