import { Db, pool, q } from '../db/pool';

export type Actor = 'customer' | 'partner' | 'api' | 'system' | 'operator';

export async function audit(
  tenantId: string | null,
  userId: string | null,
  actor: Actor,
  action: string,
  detail: Record<string, unknown> = {},
  db: Db = pool,
): Promise<void> {
  await q('INSERT INTO audit_log (tenant_id, user_id, actor, action, detail) VALUES ($1,$2,$3,$4,$5)', [tenantId, userId, actor, action, JSON.stringify(detail)], db);
}
