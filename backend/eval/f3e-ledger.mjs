import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { campaign } from './f3e-preflight.mjs';

// These capabilities and the reserved .invalid route model offline evidence only.
export const syntheticTarget = Object.freeze({ route: 'https://f3e.invalid/v1/responses', model: 'f3e-synthetic' });
export const syntheticPricing = Symbol('synthetic pricing authority');
export const syntheticCredential = Symbol('synthetic dedicated credential evidence');

const schema = [
  `CREATE TABLE attempts (
    sequence INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    phase TEXT NOT NULL,
    usd_micros INTEGER NOT NULL,
    outcome TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE checkpoint (
    campaign TEXT PRIMARY KEY,
    posts INTEGER NOT NULL,
    usd_micros INTEGER NOT NULL,
    digest TEXT NOT NULL
  ) STRICT`,
];
const settled = ['success', 'failure', 'redirect', 'ambiguous', 'pilot-verified'];
const charges = ['input', 'output', 'reasoning', 'overhead', 'tools', 'surcharges'];
const validId = id => typeof id === 'string' && id.length >= 1 && id.length <= 80 && !/[^\w-]/u.test(id);
const validCost = cost => Number.isSafeInteger(cost) && cost > 0 && cost <= campaign.maxUsdMicros;
const ledgerPath = directory => join(directory, `${campaign.id}.synthetic.sqlite`);
const digest = attempts => createHash('sha256').update(JSON.stringify(attempts)).digest('hex');
const readAttempts = db => db.prepare('SELECT * FROM attempts ORDER BY sequence LIMIT ?').all(campaign.maxPosts + 1);

function transaction(file, operation) {
  if (!lstatSync(file).isFile()) throw Error('F3E ledger is unavailable');
  const db = new DatabaseSync(file, { timeout: 0 });
  try {
    db.exec('PRAGMA synchronous = EXTRA; BEGIN IMMEDIATE');
    if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') throw Error('F3E ledger journal mode invalid');
    const result = operation(db);
    db.exec('COMMIT');
    return result;
  } finally {
    // Closing rolls back an open transaction, including any partial reservation.
    db.close();
  }
}

export function createSyntheticLedger(directory) {
  const file = ledgerPath(directory);
  closeSync(openSync(file, 'wx', 0o600));
  transaction(file, db => {
    for (const table of schema) db.exec(table);
    db.prepare('INSERT INTO checkpoint VALUES (?, 0, 0, ?)').run(campaign.id, digest([]));
  });
}

function corrupt() {
  throw Error('F3E ledger invalid');
}

function readLedger(db) {
  const integrity = db.prepare('PRAGMA integrity_check').all();
  const tables = db.prepare("SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY name").all();
  if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok' ||
      tables.length !== schema.length || tables.some(({ sql }, index) => sql !== schema[index])) corrupt();

  const checkpoints = db.prepare('SELECT * FROM checkpoint LIMIT 2').all();
  const attempts = readAttempts(db);
  const state = { posts: 0, usdMicros: 0, pilotPosts: 0, pilotVerified: false, expanded: false, unresolved: false };
  for (const { sequence, id, phase, usd_micros: cost, outcome } of attempts) {
    if (state.unresolved || sequence !== state.posts + 1 || !validId(id) || !validCost(cost) ||
        !['reserved', ...settled].includes(outcome)) corrupt();
    if (phase === 'pilot') {
      if (state.expanded || ++state.pilotPosts > campaign.maxPilotPosts) corrupt();
      state.pilotVerified ||= outcome === 'pilot-verified';
    } else {
      if (phase !== 'expanded' || !state.pilotVerified || outcome === 'pilot-verified') corrupt();
      state.expanded = true;
    }
    state.posts++;
    state.usdMicros += cost;
    state.unresolved = outcome === 'reserved' || outcome === 'ambiguous';
  }
  const [checkpoint] = checkpoints;
  if (checkpoints.length !== 1 || checkpoint.campaign !== campaign.id ||
      checkpoint.posts !== state.posts || checkpoint.usd_micros !== state.usdMicros || checkpoint.digest !== digest(attempts) ||
      state.posts > campaign.maxPosts || state.usdMicros > campaign.maxUsdMicros) corrupt();
  return { state, attempts };
}

export function inspectSyntheticLedger(directory) {
  return transaction(ledgerPath(directory), db => readLedger(db).state);
}

function validateRequest(request, proof) {
  if (request?.route !== syntheticTarget.route || request.model !== syntheticTarget.model ||
      request.method !== 'POST' || request.redirect !== 'error' ||
      !validId(request.id) || !['pilot', 'expanded'].includes(request.phase)) throw Error('F3E request blocked');
  if (proof?.credential !== syntheticCredential) throw Error('F3E dedicated credential evidence missing');
  const pricing = proof.pricing;
  if (pricing?.authority !== syntheticPricing || pricing.route !== request.route || pricing.model !== request.model) {
    throw Error('F3E authoritative pricing missing');
  }
  const bounds = charges.map(charge => Object.hasOwn(pricing, charge) ? pricing[charge] : undefined);
  if (bounds.some(cost => !Number.isSafeInteger(cost) || cost < 0)) throw Error('F3E pricing bounds incomplete');
  const worstCase = bounds.reduce((sum, cost) => sum + cost, 0);
  if (!validCost(request.maxUsdMicros) || !validCost(worstCase) || worstCase > request.maxUsdMicros) {
    throw Error('F3E invalid USD cap');
  }
}

// The committed row is the sole outstanding owner. Only its caller receives a settlement closure.
export function reserveSyntheticPost(directory, request, proof) {
  validateRequest(request, proof);
  const { id, phase, maxUsdMicros } = request;
  const file = ledgerPath(directory);
  const number = transaction(file, db => {
    const { state, attempts } = readLedger(db);
    if (state.unresolved) throw Error('F3E unresolved reservation');
    if (attempts.some(attempt => attempt.id === id)) throw Error('F3E duplicate attempt');
    if (phase === 'expanded' && !state.pilotVerified) throw Error('F3E pilot verification required');
    if (phase === 'pilot' && (state.expanded || state.pilotPosts >= campaign.maxPilotPosts)) throw Error('F3E pilot cap reached');
    if (state.posts >= campaign.maxPosts || maxUsdMicros > campaign.maxUsdMicros - state.usdMicros) {
      throw Error('F3E campaign budget unavailable');
    }
    db.prepare("INSERT INTO attempts VALUES (?, ?, ?, ?, 'reserved')").run(state.posts + 1, id, phase, maxUsdMicros);
    db.prepare('UPDATE checkpoint SET posts = posts + 1, usd_micros = usd_micros + ?, digest = ?')
      .run(maxUsdMicros, digest(readAttempts(db)));
    return state.posts + 1;
  });
  return { number, settle(outcome) {
    if (!settled.includes(outcome) || (outcome === 'pilot-verified' && phase !== 'pilot')) {
      throw Error('F3E invalid synthetic outcome');
    }
    transaction(file, db => {
      readLedger(db);
      const result = db.prepare("UPDATE attempts SET outcome = ? WHERE sequence = ? AND id = ? AND outcome = 'reserved'")
        .run(outcome, number, id);
      if (result.changes !== 1) throw Error('F3E reservation is no longer outstanding');
      db.prepare('UPDATE checkpoint SET digest = ?').run(digest(readAttempts(db)));
    });
  } };
}
