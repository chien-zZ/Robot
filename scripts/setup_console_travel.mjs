import { fileURLToPath } from 'node:url';
import { createConsolePool, loadConsoleSettings } from '../backend/console-settings.mjs';
import { provisionTravelBinding } from '../backend/travel-bindings.mjs';
import { travelDemoEnabled, travelDemoUnavailable } from '../backend/travel-demo.mjs';

const usage = '用法：node scripts/setup_console_travel.mjs grant 员工UUID 审批人UUID | revoke 员工UUID';
const messages = { granted: '已授予差旅草稿权限', existing: '差旅授权已存在', revoked: '已撤销差旅授权', absent: '该员工没有差旅授权' };

async function run([action, employee, approver, ...extra]) {
  if (action === '--help' && !employee) return console.log(usage);
  if (extra.length || !employee || (action === 'grant' ? !approver : action !== 'revoke' || approver !== undefined)) {
    console.error(usage);
    process.exitCode = 1;
    return;
  }
  if (!travelDemoEnabled()) throw travelDemoUnavailable();
  const file = fileURLToPath(new URL('../.qq-console/settings.json', import.meta.url));
  const { settings } = loadConsoleSettings(file, {});
  const pool = createConsolePool(settings);
  try {
    console.log(messages[await provisionTravelBinding(pool, action, employee, approver)]);
  } finally {
    await pool.end();
  }
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  console.error(error.status ? error.message : '无法更新差旅授权，请检查管理台配置、数据库连接和迁移状态。');
  process.exitCode = 1;
}
