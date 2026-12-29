import { isDeepStrictEqual } from 'node:util';
import { calendarObservation } from './local-tool-registry.mjs';
import { webCalendar } from './web-calendar.mjs';
import { bindTaskArguments } from './task-bindings.mjs';
import { resultPathValue } from './task-result-schema.mjs';
import { toolScalars } from './tool-result.mjs';
import { contentKind } from './web-task-content.mjs';

export function observedDay(offer, result, goal) {
  if (offer.external || offer.effect !== 'read' || !result?.ok || result.tool !== offer.definition.name ||
      !offer.resultSchema || resultPathValue(result.data, [], offer.resultSchema) === undefined) return;
  const observed = calendarObservation(result);
  if (!observed || !Number.isFinite(observed.instant)) return;
  const calendar = webCalendar(goal, observed.instant);
  if (calendar && calendar.timeZone === observed.timeZone) {
    return { timeZone: calendar.timeZone, currentDate: calendar.currentDate };
  }
}

function usesClockValue(state, id, result, goal, steps) {
  const { instant, timeZone } = calendarObservation(result);
  const minute = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(instant);
  const clockValues = [minute, ...toolScalars(result.data)];
  for (const step of steps) {
    if (Object.values(step.arguments).some(binding => binding.source === 'result' && binding.ref === id)) return true;
    const args = bindTaskArguments(step.arguments, state.observed);
    if (!args || [...toolScalars(args)].some(value => clockValues.some(token => value.includes(token)))) return true;
    const otherSources = step.dependsOn.filter(ref => ref !== id);
    for (const [key, kind] of Object.entries(state.content?.[step.id] ?? {})) {
      if (contentKind(args[key], goal, otherSources, state.observed, state.calendar) !== kind) return true;
    }
  }
  return false;
}

// Only date-valued operations can ask the intent reviewer to certify date-only use.
// An opaque binding, including a timestamp, is always compared exactly.
export function calendarDependencies(state, plan, goal) {
  if (!state.observed || !state.calendar) return;
  const { timeZone, currentDate, relativeDates } = state.calendar;
  const dates = new Set(relativeDates.map(item => item.date));
  const days = {};
  for (const [id, { offer, result }] of state.observed) {
    const day = observedDay(offer, result, goal);
    if (!day || !isDeepStrictEqual(day, { timeZone, currentDate })) continue;
    const uses = plan.steps.filter(step => step.dependsOn.includes(id));
    const related = new Set(uses.flatMap(step => step.dependsOn).filter(ref => ref !== id));
    if (!uses.length || usesClockValue(state, id, result, goal, [...uses, ...plan.steps.filter(step => related.has(step.id))])) continue;
    const dated = args => Object.values(args).some(value => dates.has(value));
    if (!uses.every(step => dated(bindTaskArguments(step.arguments, state.observed)) ||
        step.dependsOn.some(ref => ref !== id && dated(state.observed.get(ref).args)))) continue;
    days[id] = day;
  }
  if (Object.keys(days).length) return days;
}

export function currentCalendarDay(day, goal) {
  const calendar = webCalendar(goal);
  return calendar?.timeZone === day.timeZone && calendar.currentDate === day.currentDate;
}

export function validProposalCalendar(options) {
  return !options.observed || isDeepStrictEqual(options.referenceCalendar, webCalendar(options.taskGoal));
}
