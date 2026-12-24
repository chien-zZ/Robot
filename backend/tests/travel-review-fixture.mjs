import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function travelRowVersions(pool) {
  const { rows: [versions] } = await pool.query(`
    SELECT ARRAY(SELECT xmin::text FROM web_requests ORDER BY account_id,id) AS requests,
           ARRAY(SELECT xmin::text FROM travel_tasks ORDER BY id) AS tasks,
           ARRAY(SELECT xmin::text FROM travel_task_steps ORDER BY task_id,step_id) AS steps,
           ARRAY(SELECT xmin::text FROM travel_task_attempts ORDER BY task_id,attempt_id) AS attempts,
           ARRAY(SELECT xmin::text FROM travel_task_drafts ORDER BY task_id) AS draft_refs,
           ARRAY(SELECT xmin::text FROM travel_drafts ORDER BY number) AS drafts,
           ARRAY(SELECT xmin::text FROM travel_review_events ORDER BY task_id,event_id) AS review_events,
           ARRAY(SELECT xmin::text FROM travel_sandbox_tickets ORDER BY number) AS tickets,
           ARRAY(SELECT xmin::text FROM travel_audit ORDER BY id) AS audit
  `);
  return versions;
}

export async function verifyEmployeeReview(http, pool, requestUrl, saved) {
  const endpoint = requestUrl + '/travel/draft';
  const before = await travelRowVersions(pool);
  const response = await http(endpoint);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const preview = await response.json();
  assert.deepEqual(await (await http(endpoint)).json(), preview);
  assert.deepEqual([preview.draft_number, preview.draft_version, preview.checkpoint_version],
    [saved.draft_number, saved.draft_version, saved.checkpoint_version]);
  const { rows: [draft] } = await pool.query('SELECT digest FROM travel_drafts WHERE number=$1', [saved.draft_number]);
  assert.deepEqual([preview.status, preview.digest, preview.receipt_type, preview.read_only, preview.ticket_number],
    ['draft', draft.digest, 'hotel_invoice', false, null]);
  assert.match(preview.checklist.join(' '), /书面情况说明/u);
  assert.deepEqual(preview.citations.map(citation => citation.filename), ['合成住宿制度.md']);
  assert.equal((await http(endpoint, { cookie: '' })).status, 401);
  assert.equal((await http(endpoint, { foreign: true })).status, 404);
  assert.equal((await http('/api/chat/requests/not-a-uuid/travel/draft')).status, 422);
  assert.deepEqual(await travelRowVersions(pool), before);
  return preview;
}

export async function verifyEmployeeActions(http, pool, requestUrl, preview) {
  const endpoint = requestUrl + '/travel/draft';
  const confirm = (body, options) => http(endpoint + '/confirm', { body, ...options });
  const withdraw = body => http(endpoint + '/withdraw', { body });
  const event = {
    eventId: randomUUID(), expectedCheckpointVersion: preview.checkpoint_version,
    draftVersion: preview.draft_version, digest: preview.digest,
  };
  const before = await travelRowVersions(pool);
  assert.equal((await confirm(event, { cookie: '' })).status, 401);
  assert.equal((await confirm(event, { crossOrigin: 'https://foreign.invalid' })).status, 403);
  assert.equal((await confirm(event, { foreign: true })).status, 404);
  assert.equal((await confirm({ ...event, credentialVersion: 0 })).status, 422);
  for (const change of [{ digest: '0'.repeat(64) }, { draftVersion: event.draftVersion + 1 }]) {
    const stale = await confirm({ ...event, ...change });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).code, 'TRAVEL_REVIEW_STALE');
  }
  assert.deepEqual(await travelRowVersions(pool), before);

  const confirmed = await confirm(event);
  assert.equal(confirmed.status, 200);
  const checkpoint = preview.checkpoint_version + 1;
  assert.deepEqual(await confirmed.json(), { ...preview, status: 'confirmed', checkpoint_version: checkpoint });
  assert.equal((await (await http(requestUrl + '/travel')).json()).waiting_reason, 'approval');
  const withdrawal = { ...event, eventId: randomUUID(), expectedCheckpointVersion: checkpoint };
  const withdrawn = await withdraw(withdrawal);
  assert.equal(withdrawn.status, 200);
  const editable = { ...preview, checkpoint_version: checkpoint + 1 };
  assert.deepEqual(await withdrawn.json(), editable);
  assert.deepEqual(await (await confirm(event)).json(), editable);
  assert.deepEqual(await (await withdraw(withdrawal)).json(), editable);
  assert.equal((await confirm({ ...event, eventId: randomUUID() })).status, 409);
  assert.equal((await (await http(requestUrl + '/travel')).json()).waiting_reason, 'confirmation');

  const reconfirmation = { ...event, eventId: randomUUID(), expectedCheckpointVersion: checkpoint + 1 };
  assert.deepEqual(await (await confirm(reconfirmation)).json(), { ...editable, status: 'confirmed', checkpoint_version: checkpoint + 2 });
  assert.equal((await withdraw({ ...withdrawal, eventId: randomUUID() })).status, 409);
  const finalWithdrawal = { ...withdrawal, eventId: randomUUID(), expectedCheckpointVersion: checkpoint + 2 };
  assert.deepEqual(await (await withdraw(finalWithdrawal)).json(), { ...editable, checkpoint_version: checkpoint + 3 });
  const after = await travelRowVersions(pool);
  assert.deepEqual(after.attempts, before.attempts);
  assert.deepEqual(after.tickets, []);
  assert.equal(after.review_events.length, before.review_events.length + 4);
  await verifyReceiptRevision(http, pool, endpoint, editable, checkpoint + 3);
}

async function verifyReceiptRevision(http, pool, endpoint, draft, checkpoint) {
  await pool.query(`
    WITH policy AS (
      INSERT INTO documents(id,workspace,owner,visibility,acl_scope,filename,digest,original)
      VALUES ($1,'travel-web','policy-editor','workspace','','合成登机制度.md',$1,'synthetic') RETURNING id
    ) INSERT INTO chunks(document_id,ordinal,text,terms)
    SELECT id,1,'登机牌遗失的，须提供航空公司出具的乘机证明。',ARRAY['遗失'] FROM policy
  `, [randomUUID().replaceAll('-', '')]);
  const revise = body => http(endpoint + '/revise', { body });
  const body = {
    eventId: randomUUID(), expectedCheckpointVersion: checkpoint, draftVersion: draft.draft_version,
    digest: draft.digest, receiptType: 'boarding_pass',
  };
  assert.equal((await revise({ ...body, receiptType: 'unknown' })).status, 422);
  const response = await revise(body);
  assert.equal(response.status, 200);
  const corrected = await response.json();
  assert.deepEqual([corrected.receipt_type, corrected.draft_version, corrected.checkpoint_version, corrected.status],
    ['boarding_pass', draft.draft_version + 1, checkpoint + 1, 'draft']);
  assert.notEqual(corrected.digest, draft.digest);
  assert.deepEqual(await (await revise(body)).json(), corrected);
}
