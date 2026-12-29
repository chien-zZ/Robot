import { isDeepStrictEqual } from 'node:util';

export const measured = status => status === 'pass' || status === 'fail';

export function compareRows(before, after, source, status = row => row?.status) {
  const added = [];
  const removed = [];
  const changedSources = [];
  const comparableIds = [];
  const regressions = [];
  const coverageChanges = [];
  const removedFailures = [];
  const lostCoverage = [];
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(id);
    const now = after.get(id);
    const change = { id, from: status(old) ?? null, to: status(now) ?? null };
    if (!old) added.push(id);
    if (!now) removed.push(id);
    const changed = old && now && !isDeepStrictEqual(source(old), source(now));
    if (changed) changedSources.push({ id, before: source(old), after: source(now) });
    if (change.from === 'fail' && (!now || changed)) removedFailures.push(id);
    if (measured(change.from) && (changed || !measured(change.to))) lostCoverage.push(id);
    if (changed) {
      coverageChanges.push({ ...change, to: null }, { ...change, from: null });
    } else if (!old || !now || measured(change.from) !== measured(change.to)) {
      coverageChanges.push(change);
    }
    if (changed || !measured(change.from) || !measured(change.to)) continue;
    comparableIds.push(id);
    if (change.from === 'pass' && change.to === 'fail') regressions.push(change);
  }
  return { scenarioSetChanged: added.length + removed.length > 0, added, removed, changedSources,
    comparableIds, regressions, coverageChanges, removedFailures, lostCoverage };
}
