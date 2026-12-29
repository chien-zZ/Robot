import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { digest, pilot, runtimePin } from './catalog.mjs';

export const ceiling = 800;
const pilotLimit = 50;

function requireValid(condition) {
  if (!condition) throw Error('账本、题目顺序或调用记录不一致');
}

export function validateLedger(log, order, pin) {
  requireValid(log.length && log[0].type === 'pin' && digest(log[0].pin) === digest(pin));
  const rows = [], reservations = [], interrupted = [], revisions = [];
  let active, numbers = [];
  for (const event of log.slice(1)) {
    const { type, id, number, row } = event;
    requireValid(rows.at(-1)?.failure !== 'integrity');
    requireValid(id && id === order[rows.length] && Number.isSafeInteger(event.time));
    if (type === 'start') {
      requireValid(reservations.length < ceiling);
      if (event.implementation) {
        const revision = { ...pin, implementation: event.implementation };
        requireValid(digest(runtimePin(revision)) === digest(runtimePin(pin)));
        revisions.push({ start: rows.length, time: event.time, implementation: event.implementation });
      }
      if (active) interrupted.push({ id, time: active.time, numbers });
      active = event;
      numbers = [];
      continue;
    }
    requireValid(active?.id === id);
    if (type === 'reserve') {
      const limit = pilot.includes(id) ? pilotLimit : ceiling;
      requireValid(number === reservations.length + 1 && number <= limit);
      numbers.push(number);
      reservations.push(event);
    } else {
      requireValid(type === 'finish' && row.id === id && row.start === active.time);
      const calls = row.calls.filter(call => call.number !== undefined);
      requireValid(digest(numbers) === digest(calls.map(call => call.number)));
      rows.push(row);
      active = undefined;
    }
  }
  return { rows, reservations, interrupted, revisions, pending: active && { id: active.id, numbers } };
}

export function ledger(directory, order, pin, replay = false) {
  const file = join(directory, 'campaign.sqlite');
  let fresh = false;
  if (!replay) {
    try {
      mkdirSync(directory, { mode: 0o700 });
      fresh = true;
    } catch (error) {
      if (error.code !== 'EEXIST' || !existsSync(file)) throw error;
    }
  }
  const db = new DatabaseSync(file, { readOnly: replay });
  let log = [], tail = '', disabled = replay;
  const close = () => {
    disabled = true;
    db.close();
  };
  function append(event) {
    if (disabled) throw Error('账本不可写');
    const entry = { ...event, time: Date.now() };
    const checksum = digest([tail, entry]);
    try {
      db.prepare('INSERT INTO journal VALUES(?,?,?)').run(log.length, JSON.stringify(entry), checksum);
    } catch (error) {
      disabled = true;
      throw error;
    }
    log.push(entry);
    tail = checksum;
    return entry;
  }
  try {
    if (!replay) {
      // Retain the OS file lock across commits. A killed process releases it automatically.
      db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE; COMMIT;');
    }
    if (fresh) {
      db.exec('CREATE TABLE journal(seq INTEGER PRIMARY KEY, data TEXT NOT NULL, checksum TEXT NOT NULL)');
      append({ type: 'pin', pin });
    } else {
      for (const { seq, data, checksum } of db.prepare('SELECT * FROM journal ORDER BY seq').all()) {
        const entry = JSON.parse(data);
        requireValid(seq === log.length && checksum === digest([tail, entry]));
        tail = checksum;
        log.push(entry);
      }
    }
    const original = log[0].pin;
    if (!replay) requireValid(digest(runtimePin(pin)) === digest(runtimePin(original)));
    const snapshot = () => validateLedger(log, order, original);
    const state = snapshot();
    let first = true, blocked = state.rows.at(-1)?.failure === 'integrity';
    let index = state.rows.length, used = state.reservations.length, current;
    function finish(row) {
      requireValid(current?.id === row.id && row.start === current.time);
      const numbers = log.slice(log.lastIndexOf(current) + 1).map(event => event.number);
      if (row.failure === 'integrity') row.calls = numbers.map(number => ({ number, visible: [] }));
      requireValid(digest(row.calls.filter(c => c.number !== undefined).map(c => c.number)) === digest(numbers));
      append({ type: 'finish', id: row.id, row: JSON.parse(JSON.stringify(row)) });
      blocked = row.failure === 'integrity';
      current = undefined;
      index++;
    }
    return {
      close, snapshot, finish, pin: original, remaining: () => ceiling - used,
      start(id) {
        requireValid(!blocked && !current && id === order[index] && used < (pilot.includes(id) ? pilotLimit : ceiling));
        current = append({ type: 'start', id, ...(first && pin?.implementation && { implementation: pin.implementation }) });
        first = false;
        return current.time;
      },
      reserve(id) {
        requireValid(current?.id === id && id && used < (pilot.includes(id) ? pilotLimit : ceiling));
        append({ type: 'reserve', id, number: used + 1 });
        return ++used;
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
