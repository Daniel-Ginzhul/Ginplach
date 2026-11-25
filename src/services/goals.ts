import { PoolClient } from 'pg';
import { audit } from './audit';
import { emit } from './webhooks';

/** Marks goals as reached once the wallet holds the target, and tells the partner bank. */
export async function checkGoals(userId: string, tenantId: string, c: PoolClient) {
  const { rows } = await c.query(
    `SELECT g.id, g.name, g.asset, g.target_units,
            COALESCE((SELECT SUM(units) FROM ledger_entries l WHERE l.user_id = g.user_id AND l.asset = g.asset),0) AS held
       FROM goals g WHERE g.user_id = $1 AND g.reached_at IS NULL`,
    [userId],
  );
  for (const g of rows) {
    if (Number(g.held) + 1e-9 >= Number(g.target_units)) {
      await c.query('UPDATE goals SET reached_at = now() WHERE id = $1', [g.id]);
      await audit(tenantId, userId, 'system', 'goal.reached', { goal: g.name }, c);
      await emit(tenantId, 'goal.reached', { customer: userId, goal_id: g.id, name: g.name, asset: g.asset, target: String(g.target_units) }, c);
    }
  }
}
