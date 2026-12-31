import { element as el } from './ui.js';
import {
  ATTEMPT_STATUS_LABELS,
  ATTEMPT_STATUS_TONES,
  AUDIT_VERDICT_LABELS,
  KNOWLEDGE_PHASE_LABELS,
  KNOWLEDGE_ROUTE_LABELS,
  KNOWLEDGE_SOURCE_LABELS,
  KNOWLEDGE_STATUS_LABELS,
  LOCAL_ADMISSION_LABELS,
  PURPOSE_LABELS,
  STAGE_LABELS,
  TOOL_STATUS_LABELS,
  accountingTone,
  isTokenCount,
  knownLabel,
  labelOf,
  partialSuffix,
} from './execution-format.js';

export function countBadges(counts, labels, toneFor, fallback = '未知') {
  const wrap = el('div', null, 'trace-acct-chips');
  for (const [key, count] of Object.entries(counts || {})) {
    if (!isTokenCount(count) || count <= 0) continue;
    const badge = el('span', `${knownLabel(labels, key, fallback)} ${count}`, 'exec-badge');
    badge.dataset.tone = toneFor(key);
    wrap.append(badge);
  }
  return wrap;
}

function addAcctRow(list, term, node) {
  const row = el('div', null, 'trace-acct-row');
  row.append(el('dt', term), el('dd'));
  row.lastChild.append(node);
  list.append(row);
}

function makeAcctCard(title, rows, attrName, attrVal, pillText = '') {
  const card = el('article', null, 'trace-stage-card trace-acct-card');
  card.dataset[attrName] = attrVal;
  const head = el('header', null, 'trace-stage-head');
  head.append(el('h4', title));
  if (pillText) head.append(el('span', pillText, 'exec-meta-pill'));
  card.append(head, rows);
  return card;
}

export function renderPurposes(purposesObj) {
  const entries = Object.entries(purposesObj || {}).filter(([, info]) => info && isTokenCount(info.attempts) && info.attempts > 0);
  if (!entries.length) return null;
  const section = el('section', null, 'trace-exec-block');
  section.append(el('h3', '按用途派发与回退', 'trace-exec-heading'));
  const grid = el('div', null, 'trace-stage-grid');
  for (const [purpose, info] of entries) {
    const dl = el('dl', null, 'trace-acct-rows');
    const chips = countBadges(info.statuses, ATTEMPT_STATUS_LABELS, key => ATTEMPT_STATUS_TONES[key] ?? 'neutral', '未知状态');
    if (chips.childElementCount) addAcctRow(dl, '派发结果', chips);
    const fb = info.protocolFallbacks;
    const fbNode = fb && fb.measured > 0 && isTokenCount(fb.total)
      ? el('span', `${fb.total} 次${partialSuffix(fb.measured, info.attempts)}`, fb.total > 0 ? 'exec-badge' : 'trace-cell-muted')
      : el('span', '未记录', 'trace-cell-muted');
    if (fb?.total > 0) fbNode.dataset.tone = 'warn';
    addAcctRow(dl, '协议回退', fbNode);
    const pill = `${knownLabel(STAGE_LABELS, info.stage)} · ${info.attempts} 次`;
    const key = Object.hasOwn(PURPOSE_LABELS, purpose) ? purpose : 'unknown';
    grid.append(makeAcctCard(PURPOSE_LABELS[key], dl, 'purpose', key, pill));
  }
  section.append(grid);
  return section;
}

function addKnowledgeRows(rows, tree, prefix, subLabels, subFallback) {
  for (const [route, subMap] of Object.entries(tree || {})) {
    for (const [sub, statuses] of Object.entries(subMap || {})) {
      const chips = countBadges(statuses, KNOWLEDGE_STATUS_LABELS, accountingTone, '未知状态');
      if (chips.childElementCount) {
        const label = `${prefix} · ${labelOf(KNOWLEDGE_ROUTE_LABELS, route, '未知来源')} · ${labelOf(subLabels, sub, subFallback)}`;
        addAcctRow(rows, label, chips);
      }
    }
  }
}

function reviewVerdictCounts(purpose, verdicts, events) {
  if (!verdicts || !Object.hasOwn(verdicts, 'skipped')) return verdicts;
  const matches = Array.isArray(events)
    ? events.filter(event => event?.stage === 'review.result'
      && event.status === 'skipped' && event.detail?.purpose === purpose)
    : [];
  const isOff = event => event.detail?.reason === 'off'
    || (event.detail?.reason == null && event.detail?.mode === 'off');
  const hasOff = matches.some(isOff);
  const hasOther = matches.some(event => !isOff(event));
  const deliveryPurpose = purpose === 'audit' || purpose === 'reaudit';
  if (!hasOff && (!deliveryPurpose || hasOther)) return verdicts;
  const normalized = {};
  for (const [key, count] of Object.entries(verdicts)) {
    normalized[key === 'skipped' ? 'skipped_off' : key] = count;
  }
  return normalized;
}

export function renderAccountingCards(execution, events = []) {
  const cards = [];
  const localRows = el('dl', null, 'trace-acct-rows');
  const localAdm = countBadges(execution?.local?.admissions, LOCAL_ADMISSION_LABELS, accountingTone, '未知准入');
  const localSt = countBadges(execution?.local?.statuses, TOOL_STATUS_LABELS, accountingTone, '未知状态');
  if (localAdm.childElementCount) addAcctRow(localRows, '准入方式', localAdm);
  if (localSt.childElementCount) addAcctRow(localRows, '执行结果', localSt);
  if (localRows.childElementCount) cards.push(makeAcctCard('本地工具准入与结果', localRows, 'accounting', 'local'));

  const kbRows = el('dl', null, 'trace-acct-rows');
  addKnowledgeRows(kbRows, execution?.knowledge?.retrieval, '检索', KNOWLEDGE_SOURCE_LABELS, '未知阶段');
  addKnowledgeRows(kbRows, execution?.knowledge?.validation, '复核', KNOWLEDGE_PHASE_LABELS, '未知时机');
  if (kbRows.childElementCount) cards.push(makeAcctCard('知识库检索与复核', kbRows, 'accounting', 'knowledge'));

  const revRows = el('dl', null, 'trace-acct-rows');
  for (const [purpose, verdicts] of Object.entries(execution?.review || {})) {
    const counts = reviewVerdictCounts(purpose, verdicts, events);
    const chips = countBadges(counts, AUDIT_VERDICT_LABELS, accountingTone, '未知判定');
    if (chips.childElementCount) addAcctRow(revRows, knownLabel(PURPOSE_LABELS, purpose, '未标注用途'), chips);
  }
  if (revRows.childElementCount) cards.push(makeAcctCard('审核判定', revRows, 'accounting', 'review'));

  if (!cards.length) return null;
  const section = el('section', null, 'trace-exec-block');
  section.append(el('h3', '工具、知识库与审核核算', 'trace-exec-heading'));
  const grid = el('div', null, 'trace-stage-grid');
  grid.append(...cards);
  section.append(grid);
  return section;
}
