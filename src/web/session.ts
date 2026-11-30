import type { NextFunction, Request, Response } from 'express';
import { config } from '../config';
import { q } from '../db/pool';
import { token, tokenHash, safeEqual } from '../lib/security';
import { forbidden } from '../lib/errors';
import { getTenant, platformTenant, Tenant, tenantByDomain, tenantBySlug } from '../services/tenants';
import { getUser, User } from '../services/users';

export interface Flash {
  kind: 'ok' | 'error';
  text: string;
  secret?: string; // shown once (API keys, setup links)
}

declare global {
  namespace Express {
    interface Request {
      tenant: Tenant;
      user?: User;
      sid?: string;
      csrf: string;
      flash?: Flash;
      cookies: Record<string, string>;
    }
  }
}

const SID = 'gp_sid';
const TENANT = 'gp_bank';
const ANON_CSRF = 'gp_csrf';

function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function setCookie(res: Response, name: string, value: string, maxAgeSec: number) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (config.isProd) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

/** Resolves bank (by custom domain, chosen bank, or the user's own), loads the session, and sets the CSRF token. */
export async function loadContext(req: Request, res: Response, next: NextFunction) {
  try {
    req.cookies = parseCookies(req.headers.cookie);
    const raw = req.cookies[SID];
    if (raw) {
      const s = (
        await q<{ id: string; user_id: string; csrf_token: string; flash: Flash | null }>(
          `SELECT id, user_id, csrf_token, flash FROM sessions WHERE id=$1 AND expires_at > now()`,
          [tokenHash(raw)],
        )
      )[0];
      const user = s ? await getUser(s.user_id) : undefined;
      const bank = user ? await getTenant(user.tenant_id) : undefined;
      if (s && user && !user.is_operator && bank?.status !== 'active') {
        // The bank was suspended: its staff and customers are signed out on their next request.
        await q('DELETE FROM sessions WHERE id=$1', [s.id]);
        res.append('Set-Cookie', `${SID}=; Path=/; Max-Age=0`);
      } else if (s) {
        req.sid = s.id;
        req.csrf = s.csrf_token;
        req.user = user;
        if (s.flash) {
          req.flash = s.flash;
          await q('UPDATE sessions SET flash=NULL WHERE id=$1', [s.id]);
        }
      }
    }
    if (req.user) {
      // Signed-in pages hold balances and personal details: never keep them in a browser or proxy cache.
      res.set('cache-control', 'no-store');
      req.tenant = (await getTenant(req.user.tenant_id))!;
    } else {
      const host = (req.headers.host || '').split(':')[0];
      req.tenant = (await tenantByDomain(host)) || (req.cookies[TENANT] ? await tenantBySlug(req.cookies[TENANT]) : undefined) || (await platformTenant());
      let c = req.cookies[ANON_CSRF];
      if (!c) {
        c = token(18);
        setCookie(res, ANON_CSRF, c, 60 * 60 * 24);
      }
      req.csrf = c;
      if (req.cookies.gp_flash) {
        try {
          req.flash = JSON.parse(req.cookies.gp_flash);
        } catch {}
        res.append('Set-Cookie', 'gp_flash=; Path=/; Max-Age=0');
      }
    }
    next();
  } catch (e) {
    next(e);
  }
}

export function chooseBank(res: Response, slug: string) {
  setCookie(res, TENANT, slug, 60 * 60 * 24 * 365);
}

export async function startSession(req: Request, res: Response, userId: string) {
  if (req.sid) await q('DELETE FROM sessions WHERE id=$1', [req.sid]);
  const t = token(32);
  await q(
    `INSERT INTO sessions (id, user_id, csrf_token, ip, user_agent, expires_at) VALUES ($1,$2,$3,$4,$5, now() + ($6 || ' days')::interval)`,
    [tokenHash(t), userId, token(18), req.ip, String(req.headers['user-agent'] || '').slice(0, 200), String(config.sessionDays)],
  );
  setCookie(res, SID, t, config.sessionDays * 86400);
}

export async function endSession(req: Request, res: Response) {
  if (req.sid) await q('DELETE FROM sessions WHERE id=$1', [req.sid]);
  res.append('Set-Cookie', `${SID}=; Path=/; Max-Age=0`);
}

export async function setFlash(req: Request, res: Response, flash: Flash) {
  if (req.sid) await q('UPDATE sessions SET flash=$2 WHERE id=$1', [req.sid, JSON.stringify(flash)]);
  else res.append('Set-Cookie', `gp_flash=${encodeURIComponent(JSON.stringify({ kind: flash.kind, text: flash.text }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=60`);
}

/** Every state-changing form posts the session's CSRF token. */
export function csrfCheck(req: Request, _res: Response, next: NextFunction) {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  const sent = String((req.body && req.body._csrf) || req.headers['x-csrf-token'] || '');
  if (!sent || !req.csrf || !safeEqual(sent, req.csrf)) return next(forbidden('Your session expired. Reload the page and try again.'));
  next();
}

export function requireUser(req: Request, res: Response, next: NextFunction) {
  if (!req.user) return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
  next();
}

export function requirePartner(req: Request, res: Response, next: NextFunction) {
  if (!req.user) return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
  if (req.user.role !== 'partner_admin') return next(forbidden('The console is for bank staff.'));
  next();
}

export function requireOperator(req: Request, _res: Response, next: NextFunction) {
  if (!req.user?.is_operator) return next(forbidden('Only the Ginplach operator can manage banks.'));
  next();
}

export async function flashRedirect(req: Request, res: Response, to: string, kind: Flash['kind'], text: string, secret?: string) {
  await setFlash(req, res, { kind, text, secret });
  res.redirect(303, to);
}
