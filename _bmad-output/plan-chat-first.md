---
title: Chat after every sign-in
type: refactor
ticket: ''
created: '2026-12-31'
status: built
baseline_revision: '5a1b8369cd7d2d2db4c7501e8eef85772436cc5a'
route: oneshot
route_source: auto
risk: medium
review: quick
review_source: auto
lenses_ran: [quick]
review_loop_iteration: 0
context: [AGENTS.md]
---
<frozen-after-approval reason="human-owned intent">

## Intent

Both login surfaces redirect admins to the console. Remove landing decisions based on role.
Every completed login opens chat. Keep password change, citations and session checks.
Given an existing admin session, opening or refreshing /admin keeps the console.
Given a regular admin in chat, the account menu opens the console. Preserve restricted demo access.
Given a user without permission, the item is absent and direct console and API access remain denied.
</frozen-after-approval>

## Implementation Notes

Small frontend change using existing session callbacks, account predicates, configured URLs and menu. Server dispatch stays authoritative.

- Split fresh authentication from explicit /admin session entry. Reused isRegularAdmin, isDemoAdmin and crossEntry. Missing chat configuration shows a signed-in notice.
- Updated login copy, tests and operator instructions. No server changes.

## Plan Change Log

## Review Triage Log

- Medium, fixed: two oversized callbacks now use short tests and shared fixtures.
- Medium, fixed: regression suite reduced from 330 to 119 lines.
- Medium, fixed: README and local console guide now document both entry modes.
- Low, fixed: handoff appended after verification.

## Verification

- cd frontend && npm run build && npm test
- Check desktop and narrow screenshots and existing backend HTTP permission tests.


### HTTP smoke check (in-memory account store, real session and server)

```powershell
Set-Location backend
@'
import {consoleServer} from './console-api.mjs';
import {accountAuth} from './console-auth.mjs';
import {hashPassword} from './account-password.mjs';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
const email='local@example.test', password=randomUUID().slice(0,12)+'A1!';
const row={id:randomUUID(),email,role:'user',status:'active',credential_version:1,password_hash:await hashPassword(password)};
let reads=0;
const accounts={credentials:async()=>row,recordLogin:async(i,v,ok)=>ok&&row,account:async()=>row,list:async()=>{reads++;return [{id:row.id}]}};
const server=consoleServer({accounts,auth:accountAuth(accounts,()=>assert.fail())});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin='http://127.0.0.1:'+server.address().port;
let cookie='';
async function check(status){
 const r=await fetch(origin+'/api/admin/users',{headers:{cookie}});
 console.log('GET /api/admin/users',cookie?row.role:'anonymous',r.status);
 assert.equal(r.status,status);
 if(status===200)assert.equal((await r.json()).users[0].id,row.id);
 console.log('Authorized list reads',reads);
}
try {
 await check(401);
 const r=await fetch(origin+'/api/login',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({email,password})});
 console.log('POST /api/login',r.status);
 assert.equal(r.status,200);
 cookie=r.headers.get('set-cookie').split(';')[0];
 await check(403); assert.equal(reads,0);
 row.role='admin'; await check(200);
 row.role='user'; await check(403);
 row.role='future'; await check(403);
 assert.equal(reads,1);
 console.log('PASS');
} finally {server.close()}
'@ | node --input-type=module
```

```text
GET /api/admin/users anonymous 401
Authorized list reads 0
POST /api/login 200
GET /api/admin/users user 403
Authorized list reads 0
GET /api/admin/users admin 200
Authorized list reads 1
GET /api/admin/users user 403
Authorized list reads 1
GET /api/admin/users future 403
Authorized list reads 1
PASS
exit 0
```

### Final host run

PowerShell 7, cd frontend && npm run build && npm test

✔ 审核汇总依据服务端判定计数，时间线分别展示首次审核、复审、未执行及操作结果 (220.8433ms)
✔ 旧审核保留已知判定，缺项不推断派发、修正次数或操作结果 (24.444ms)
✔ 仅显示已知审核元数据，未知键值、正文入口、引用、候选编号及密钥不进入 DOM (37.4484ms)
ℹ tests 261
ℹ suites 0
ℹ pass 261
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 87540.6964

[exit code 0]
