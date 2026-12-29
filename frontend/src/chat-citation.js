import { requestJson } from './http.js';
import { authErrorReason, isTemporaryAccount, isTemporaryAuthError } from './temporary-access.js';

const CITATION_REF_PATTERN = /^([0-9a-f]{32}):([1-9]\d{0,8})$/;
const NON_NEGATIVE_INT_PATTERN = /^(?:0|[1-9]\d*)$/;
const SOURCE_NOTES = new Map([
  ['updated', '已更新'],
  ['restricted', '无权查看'],
  ['deleted', '已失效'],
  ['unavailable', '无法核实'],
]);

export const INITIAL_CITATION_STATE = {
  active: false,
  request: null,
  status: 'idle',
  fragment: null,
  error: '',
};

function parseOffset(value) {
  if (typeof value !== 'string' || !NON_NEGATIVE_INT_PATTERN.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function parseCitationLocation(search = '') {
  const params = new URLSearchParams(search || '');
  if (!params.has('citation')) return null;
  const raw = (params.get('citation') || '').trim();
  const match = CITATION_REF_PATTERN.exec(raw);
  if (!match) {
    return {
      valid: false,
      ref: raw,
      documentId: null,
      ordinal: null,
      rangeStatus: 'none',
      start: null,
      end: null,
    };
  }
  const hasStart = params.has('start');
  const hasEnd = params.has('end');
  let rangeStatus = 'missing';
  let start = null;
  let end = null;
  if (hasStart || hasEnd) {
    const parsedStart = hasStart ? parseOffset(params.get('start')) : null;
    const parsedEnd = hasEnd ? parseOffset(params.get('end')) : null;
    if (parsedStart !== null && parsedEnd !== null && parsedEnd > parsedStart) {
      rangeStatus = 'requested';
      start = parsedStart;
      end = parsedEnd;
    } else {
      rangeStatus = 'invalid';
    }
  }
  return {
    valid: true,
    ref: `${match[1]}:${match[2]}`,
    documentId: match[1],
    ordinal: Number(match[2]),
    rangeStatus,
    start,
    end,
  };
}

function sourceNote(states, number) {
  const state = Array.isArray(states) ? states[number - 1] : undefined;
  if (state === 'available') return null;
  const note = document.createElement('span');
  note.className = 'citation-note';
  note.textContent = `（${SOURCE_NOTES.get(state) ?? SOURCE_NOTES.get('unavailable')}）`;
  return note;
}

function isCitationLink(link) {
  return (link.pathname === '/' || link.pathname === '/api/chat') && parseCitationLocation(link.search)?.valid;
}

// Markdown line breaks delimit the source rows, including labels with inline formatting.
export function annotateCitations(content, states) {
  if (states === undefined) return;
  const footer = content.lastElementChild;
  const heading = footer?.firstChild;
  if (footer?.nodeName !== 'P' || heading?.nextSibling?.nodeName !== 'BR') return;
  if (heading.nodeName === 'CODE' || !/^资料来源[：:]?$/u.test(heading.textContent.trim())) return;
  for (const br of footer.querySelectorAll(':scope > br')) {
    const start = br.nextSibling;
    const marker = /^\s*\[([1-9]\d*)\]\s+/u.exec(start?.nodeValue);
    if (!marker) continue;
    const note = sourceNote(states, Number(marker[1]));
    if (!note) continue;
    const links = [];
    let end = start;
    while (end.nextSibling && end.nextSibling.nodeName !== 'BR') {
      end = end.nextSibling;
      if (end.nodeName === 'A') links.push(end);
      else if (end.querySelectorAll) links.push(...end.querySelectorAll('a'));
    }
    const citations = links.filter(isCitationLink);
    if (links.length && !citations.length) continue;
    end.after(note);
    for (const link of citations) link.replaceWith(...link.childNodes);
  }
}

function cleanStringList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim());
}

function normalizeCitationFragment(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || typeof data.text !== 'string' || typeof data.filename !== 'string') {
    throw Error('引用原文返回格式异常，请稍后重试。');
  }
  const positiveInt = value => (Number.isInteger(value) && value > 0 ? value : null);
  return {
    documentId: typeof data.document_id === 'string' ? data.document_id : '',
    filename: data.filename.trim() || '未命名资料',
    ordinal: positiveInt(data.ordinal),
    page: positiveInt(data.page),
    lineStart: positiveInt(data.line_start),
    lineEnd: positiveInt(data.line_end),
    folderPath: cleanStringList(data.folder_path),
    sectionPath: cleanStringList(data.section_path),
    text: data.text,
  };
}

export async function fetchCitationFragment(ref, signal) {
  const data = await requestJson(`/api/chat?citation=${encodeURIComponent(ref)}`, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
    signal,
  }, { acceptDetail: true });
  return normalizeCitationFragment(data);
}

export function formatCitationLocation(fragment) {
  if (!fragment) return '原文片段';
  if (fragment.page) return `第 ${fragment.page} 页`;
  if (fragment.lineStart) {
    if (fragment.lineEnd && fragment.lineEnd !== fragment.lineStart) {
      return `第 ${fragment.lineStart}–${fragment.lineEnd} 行`;
    }
    return `第 ${fragment.lineStart} 行`;
  }
  if (fragment.ordinal) return `第 ${fragment.ordinal} 段`;
  return '原文片段';
}

export function sliceCitationPassage(text, request) {
  if (typeof text !== 'string' || !text.trim()) {
    return { empty: true, highlighted: false, reason: 'empty', before: '', match: '', after: '' };
  }
  if (request?.rangeStatus === 'requested') {
    const { start, end } = request;
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start && end <= text.length) {
      const match = text.slice(start, end);
      if (match.trim()) {
        return {
          empty: false,
          highlighted: true,
          reason: 'matched',
          before: text.slice(0, start),
          match,
          after: text.slice(end),
        };
      }
    }
    return { empty: false, highlighted: false, reason: 'out_of_range', before: text, match: '', after: '' };
  }
  if (request?.rangeStatus === 'invalid') {
    return { empty: false, highlighted: false, reason: 'invalid_range', before: text, match: '', after: '' };
  }
  return { empty: false, highlighted: false, reason: 'missing_range', before: text, match: '', after: '' };
}

function createCitationErrorHandler({ getEpoch, getAccount, isCurrent, request, onPatch, onLeave, onRequirePasswordChange, fetchSession }) {
  const leaveOpts = err => ({
    mode: isTemporaryAccount(getAccount?.()) || isTemporaryAuthError(err) ? 'pass' : 'login',
    error: authErrorReason(err),
  });
  return async (failure, epoch) => {
    if (failure.status === 401) {
      onLeave(leaveOpts(failure));
      return;
    }
    if (failure.status === 403) {
      if (fetchSession) {
        try {
          const account = await fetchSession();
          if (epoch !== getEpoch() || !isCurrent()) return;
          if (account?.mustChangePassword) {
            onRequirePasswordChange(account);
            return;
          }
        } catch (meError) {
          if (epoch !== getEpoch() || !isCurrent()) return;
          if (meError.status === 401) {
            onLeave(leaveOpts(meError));
            return;
          }
        }
      }
      onPatch({
        citation: {
          active: true,
          request,
          status: 'forbidden',
          fragment: null,
          error: failure.message || '当前账号没有查看此引用原文的权限。',
        },
      });
      return;
    }
    if (failure.status === 404) {
      onPatch({
        citation: {
          active: true,
          request,
          status: 'not_found',
          fragment: null,
          error: '该资料片段不存在、已被删除，或当前访问权限已撤销。',
        },
      });
      return;
    }
    onPatch({
      citation: {
        active: true,
        request,
        status: 'error',
        fragment: null,
        error: failure.message || '暂时无法读取该引用原文，请稍后重试。',
      },
    });
  };
}

export function createCitationController({
  getEpoch, getAccount, onPatch, onLeave, onRequirePasswordChange, fetchSession,
}) {
  let reqId = 0;
  let controller = null;
  let activeRequest = null;

  function abort() {
    reqId += 1;
    controller?.abort();
    controller = null;
  }

  function reset() {
    abort();
    activeRequest = null;
    if (typeof document !== 'undefined') document.title = '和回声对话';
    onPatch({ citation: { ...INITIAL_CITATION_STATE } });
  }

  async function open(request, epoch = getEpoch()) {
    abort();
    activeRequest = request;
    if (!request) { reset(); return; }
    if (!request.valid) {
      if (typeof document !== 'undefined') document.title = '引用链接无效 · 回声';
      onPatch({ citation: { active: true, request, status: 'invalid', fragment: null, error: '' } });
      return;
    }
    const myReqId = ++reqId;
    const nextController = new AbortController();
    controller = nextController;
    if (typeof document !== 'undefined') document.title = '原文引用预览 · 回声';
    onPatch({ citation: { active: true, request, status: 'loading', fragment: null, error: '' } });
    try {
      const fragment = await fetchCitationFragment(request.ref, nextController.signal);
      if (epoch !== getEpoch() || myReqId !== reqId || !getAccount()) return;
      controller = null;
      const slice = sliceCitationPassage(fragment.text, request);
      if (typeof document !== 'undefined') document.title = `${fragment.filename} · 原文引用预览`;
      onPatch({
        citation: { active: true, request, status: slice.empty ? 'empty' : 'ready', fragment, error: '' },
      });
    } catch (failure) {
      if (nextController.signal.aborted || epoch !== getEpoch() || myReqId !== reqId) return;
      controller = null;
      const handleError = createCitationErrorHandler({
        getEpoch,
        getAccount,
        isCurrent: () => myReqId === reqId,
        request,
        onPatch,
        onLeave,
        onRequirePasswordChange,
        fetchSession,
      });
      await handleError(failure, epoch);
    }
  }

  function retry() {
    if (!activeRequest || !getAccount()) return;
    return open(activeRequest, getEpoch());
  }

  return { abort, reset, open, retry };
}
