import { withAccountWriteLock } from './account-management.mjs';
import { problem } from './http-errors.mjs';
import { first } from './storage-query.mjs';
import { isUuid } from './web-threads.mjs';

export async function canDraftTravel(pool, accountId) {
  return Boolean(await first(pool, 'SELECT 1 FROM active_console_travel_bindings WHERE employee_id = $1', [accountId]));
}

export async function provisionTravelBinding(pool, action, employee, approver) {
  if (!isUuid(employee) || (action === 'grant' ? !isUuid(approver) : action !== 'revoke' || approver !== undefined)) {
    throw problem(422, '请提供有效的账号 UUID。');
  }
  const employeeId = employee.toLowerCase();
  const approverId = approver?.toLowerCase();
  if (employeeId === approverId) throw problem(422, '员工和审批人须使用不同的账号。');
  return withAccountWriteLock(pool, async db => {
    if (action === 'revoke') {
      const { rowCount } = await db.query('DELETE FROM console_travel_bindings WHERE employee_id = $1', [employeeId]);
      return rowCount ? 'revoked' : 'absent';
    }
    const { rowCount } = await db.query(`
      SELECT id FROM console_accounts WHERE id IN ($1, $2) AND status = 'active' AND NOT must_change_password AND NOT is_temporary
    `, [employeeId, approverId]);
    if (rowCount !== 2) throw problem(422, '员工和审批人均须为已启用且无需修改密码的账号。');
    const binding = await first(db, 'SELECT approver_id FROM console_travel_bindings WHERE employee_id = $1', [employeeId]);
    if (binding?.approver_id === approverId) return 'existing';
    if (binding) throw problem(409, '请先撤销该员工的现有授权，再指定新的审批人。');
    await db.query('INSERT INTO console_travel_bindings (employee_id, approver_id) VALUES ($1, $2)', [employeeId, approverId]);
    return 'granted';
  });
}
