import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import {
  formatCitationLocation,
  parseCitationLocation,
  sliceCitationPassage,
} from '../src/chat-citation.js';
import { renderMarkdown } from '../src/chat-transcript.js';

const { outputFiles: [bundle] } = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/chat.js', import.meta.url))],
  bundle: true,
  format: 'esm',
  write: false,
});

const tick = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8' },
});

function createDom(url) {
  const dom = new JSDOM(readFileSync(new URL('../chat.html', import.meta.url), 'utf8'), {
    url,
    runScripts: 'outside-only',
  });
  dom.window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  dom.window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  dom.window.setInterval = () => 0;
  return dom;
}

test('parseCitationLocation 和 sliceCitationPassage 精确处理 UTF-16 偏移、缺省和非法参数', () => {
  const id = 'a'.repeat(32);
  assert.equal(parseCitationLocation(''), null);

  const valid = parseCitationLocation(`?citation=${id}:3&start=6&end=15`);
  assert.deepEqual(valid, {
    valid: true,
    ref: `${id}:3`,
    documentId: id,
    ordinal: 3,
    rangeStatus: 'requested',
    start: 6,
    end: 15,
  });

  const legacy = parseCitationLocation(`?citation=${id}:1`);
  assert.equal(legacy.valid, true);
  assert.equal(legacy.rangeStatus, 'missing');

  for (const bad of ['?citation=BAD:1', `?citation=${id}:0`, `?citation=${id}:-2`, '?citation=']) {
    assert.equal(parseCitationLocation(bad).valid, false, bad);
  }
  for (const badRange of [
    `?citation=${id}:1&start=-1&end=5`,
    `?citation=${id}:1&start=5&end=5`,
    `?citation=${id}:1&start=8&end=3`,
    `?citation=${id}:1&start=1.5&end=4`,
    `?citation=${id}:1&start=2`,
  ]) {
    const parsed = parseCitationLocation(badRange);
    assert.equal(parsed.valid, true, badRange);
    assert.equal(parsed.rangeStatus, 'invalid', badRange);
  }

  // Surrogate pair emoji occupies 2 UTF-16 code units in JS strings
  const before = '🧾 页眉\n';
  const quote = '第十六条 伙食补助费按出差自然(日历)天数计算。';
  const after = '\n第十七条 其他规定。';
  const full = before + quote + after;
  const req = parseCitationLocation(`?citation=${id}:2&start=${before.length}&end=${before.length + quote.length}`);
  const sliced = sliceCitationPassage(full, req);
  assert.equal(sliced.highlighted, true);
  assert.equal(sliced.before, before);
  assert.equal(sliced.match, quote);
  assert.equal(sliced.after, after);

  const outOfRange = sliceCitationPassage('短文本', parseCitationLocation(`?citation=${id}:2&start=0&end=99`));
  assert.equal(outOfRange.highlighted, false);
  assert.equal(outOfRange.reason, 'out_of_range');
  assert.equal(outOfRange.before, '短文本');

  assert.equal(sliceCitationPassage('   \n ', req).empty, true);
  assert.equal(formatCitationLocation({ page: 2, ordinal: 5 }), '第 2 页');
  assert.equal(formatCitationLocation({ lineStart: 10, lineEnd: 18, ordinal: 2 }), '第 10–18 行');
  assert.equal(formatCitationLocation({ ordinal: 4 }), '第 4 段');
});

test('引用原文预览携带 Accept: application/json 与同源凭据，高亮精确条款并转义字面标记，支持返回对话', async () => {
  const id = 'b'.repeat(32);
  const before = '🧾 前言\n';
  const quote = '原文条款 <b>加粗</b> <script>alert(1)</script> & [外链](https://example.test)';
  const after = '\n后续说明。';
  const dom = createDom(`http://127.0.0.1:9090/?citation=${id}:2&start=${before.length}&end=${before.length + quote.length}`);
  const { window } = dom, { document } = window;
  const citationFetches = [];
  let threadsLoaded = 0;

  try {
    window.fetch = async (url, init = {}) => {
      if (url === '/api/me') return jsonRes({ id: 'u1', email: 'member@example.test', role: 'user' });
      if (url === '/api/me/profile') return jsonRes({ displayName: '验收员工', avatarUrl: null });
      if (url === '/api/auth/config') return jsonRes({}, 404);
      if (url === `/api/chat?citation=${encodeURIComponent(`${id}:2`)}`) {
        citationFetches.push({ url, init });
        return jsonRes({
          document_id: id,
          filename: '中央和国家机关差旅费管理办法.txt',
          ordinal: 2,
          page: null,
          line_start: 16,
          line_end: 24,
          folder_path: ['制度', '差旅'],
          section_path: ['第四章 伙食补助费'],
          text: before + quote + after,
        });
      }
      if (url.startsWith('/api/chat/threads')) {
        threadsLoaded += 1;
        return jsonRes({ threads: [] });
      }
      return jsonRes({}, 404);
    };

    window.eval('"use strict";\n' + bundle.text);
    await tick();

    assert.equal(citationFetches.length, 1);
    assert.equal(citationFetches[0].init.credentials, 'same-origin');
    assert.equal(citationFetches[0].init.headers.Accept, 'application/json');
    assert.equal(threadsLoaded, 0, 'citation mode should not fetch chat threads eagerly');

    const root = document.querySelector('#citation-root');
    assert.equal(root.hidden, false);
    assert.equal(document.querySelector('#chat-shell').hidden, true);
    assert.equal(document.querySelector('.citation-doc-title').textContent, '中央和国家机关差旅费管理办法.txt');
    assert.match(document.querySelector('.citation-meta').textContent, /第 16–24 行/);
    assert.match(document.querySelector('.citation-meta').textContent, /目录：制度 \/ 差旅/);
    assert.match(document.querySelector('.citation-meta').textContent, /章节：第四章 伙食补助费/);

    const mark = document.querySelector('mark.citation-highlight[data-citation-highlight="true"]');
    assert.ok(mark, 'highlighted clause mark must exist');
    assert.equal(mark.textContent, quote);
    assert.equal(document.querySelector('.citation-passage').textContent, before + quote + after);
    assert.equal(document.querySelector('.citation-passage b, .citation-passage script, .citation-passage a'), null);

    // Return to chat clears citation view and loads threads
    document.querySelector('.citation-back-btn').click();
    await tick();
    assert.equal(root.hidden, true);
    assert.equal(document.querySelector('#chat-shell').hidden, false);
    assert.equal(window.location.search, '');
    assert.equal(threadsLoaded, 1);
  } finally {
    window.close();
  }
});

test('旧版 /api/chat?citation=... 无偏移安全展示完整原文，且未登录保留链接、登录后加载、登出清空正文', async () => {
  const id = 'c'.repeat(32);
  const dom = createDom(`http://127.0.0.1:9090/api/chat?citation=${id}:1`);
  const { window } = dom, { document } = window;
  let signedIn = false;

  try {
    window.fetch = async (url, init = {}) => {
      if (url === '/api/auth/config') return jsonRes({ adminUrl: 'http://127.0.0.1:8080/admin', chatUrl: 'http://127.0.0.1:9090/' });
      if (url === '/api/me') {
        return signedIn
          ? jsonRes({ id: 'a1', email: 'admin@example.test', role: 'admin' })
          : jsonRes({ message: '请登录账号' }, 401);
      }
      if (url === '/api/login' && init.method === 'POST') {
        signedIn = true;
        return jsonRes({ id: 'a1', email: 'admin@example.test', role: 'admin' });
      }
      if (url === '/api/logout' && init.method === 'POST') {
        signedIn = false;
        return jsonRes({ ok: true });
      }
      if (url === '/api/me/profile') return jsonRes({ displayName: '管理员', avatarUrl: null });
      if (url === `/api/chat?citation=${encodeURIComponent(`${id}:1`)}`) {
        if (!signedIn) return jsonRes({ message: '请登录账号' }, 401);
        return jsonRes({
          document_id: id,
          filename: '职工带薪年休假条例.pdf',
          ordinal: 1,
          page: 1,
          text: '第三条 职工累计工作已满10年不满20年的，年休假10天。',
        });
      }
      return jsonRes({}, 404);
    };

    window.eval('"use strict";\n' + bundle.text);
    await tick();

    assert.equal(document.querySelector('#login').hidden, false);
    assert.equal(window.location.search, `?citation=${id}:1`);

    document.querySelector('#auth-email').value = 'admin@example.test';
    document.querySelector('#auth-password').value = 'Pass1!word';
    document.querySelector('#credentials').dispatchEvent(new window.Event('submit', { cancelable: true }));
    await tick(60);

    assert.equal(document.querySelector('#citation-root').hidden, false);
    assert.equal(document.querySelector('mark.citation-highlight'), null);
    assert.match(document.querySelector('.citation-context-note').textContent, /未指定条款范围/);
    assert.match(document.querySelector('.citation-passage').textContent, /年休假10天/);

    // Logout removes sensitive passage from DOM immediately
    document.querySelector('.chat-account-trigger').click();
    await tick();
    const logoutItem = [...document.querySelectorAll('.account-dropdown-item')].find(el => el.textContent.includes('退出登录'));
    logoutItem.click();
    await tick();
    assert.equal(document.querySelector('#login').hidden, false);
    assert.equal(document.querySelector('#citation-root').hidden, true);
    assert.equal(document.querySelector('.citation-passage'), null);
  } finally {
    window.close();
  }
});

test('引用预览完整覆盖撤销(404)、无权(403)、空正文、非法链接与失败重试', async () => {
  const id = 'd'.repeat(32);

  // 1. 503 error -> Retry -> 200 ready
  {
    const dom = createDom(`http://127.0.0.1:9090/?citation=${id}:1&start=0&end=4`);
    const { window } = dom, { document } = window;
    let attempt = 0;
    try {
      window.fetch = async url => {
        if (url === '/api/me') return jsonRes({ id: 'u1', email: 'u@example.test', role: 'user' });
        if (url === '/api/me/profile') return jsonRes({ displayName: null, avatarUrl: null });
        if (url === '/api/auth/config') return jsonRes({}, 404);
        if (url.startsWith('/api/chat?citation=')) {
          attempt += 1;
          if (attempt === 1) return jsonRes({ message: '知识库暂时不可用' }, 503);
          return jsonRes({ document_id: id, filename: '手册.md', ordinal: 1, text: '条款正文示例' });
        }
        return jsonRes({}, 404);
      };
      window.eval('"use strict";\n' + bundle.text);
      await tick();
      assert.match(document.querySelector('.citation-state[role="alert"]').textContent, /知识库暂时不可用/);
      document.querySelector('.citation-retry-btn').click();
      await tick();
      assert.equal(attempt, 2);
      assert.equal(document.querySelector('mark.citation-highlight').textContent, '条款正文');
    } finally {
      window.close();
    }
  }

  // 2. 404 revoked, 403 forbidden, empty text, invalid citation query
  for (const scenario of [
    { url: `http://127.0.0.1:9090/?citation=${id}:1`, status: 404, body: { message: '文档或片段不存在' }, expected: /不存在|已撤销/ },
    { url: `http://127.0.0.1:9090/?citation=${id}:1`, status: 403, body: { message: '无权访问' }, expected: /无权查看/ },
    { url: `http://127.0.0.1:9090/?citation=${id}:1`, status: 200, body: { filename: '空白.txt', ordinal: 1, text: '   ' }, expected: /暂无原文正文/ },
    { url: 'http://127.0.0.1:9090/?citation=invalid', status: 200, body: {}, expected: /引用链接无效/ },
  ]) {
    const dom = createDom(scenario.url);
    const { window } = dom, { document } = window;
    try {
      window.fetch = async url => {
        if (url === '/api/me') return jsonRes({ id: 'u1', email: 'u@example.test', role: 'user' });
        if (url === '/api/me/profile') return jsonRes({ displayName: null, avatarUrl: null });
        if (url === '/api/auth/config') return jsonRes({}, 404);
        if (url.startsWith('/api/chat?citation=')) return jsonRes(scenario.body, scenario.status);
        return jsonRes({}, 404);
      };
      window.eval('"use strict";\n' + bundle.text);
      await tick();
      assert.match(document.querySelector('.citation-state').textContent, scenario.expected);
    } finally {
      window.close();
    }
  }
});

test('知识库 Markdown 编号引用链接（含代理对表情偏移）可完整衔接到原文高亮预览', () => {
  const id = 'e'.repeat(32);
  const fullText = '🪪 第一条 访客进入办公区需登记并领取临时通行凭证。\n第二条 门禁工牌损坏后须交回前台办理换发。';
  const start = fullText.indexOf('第二条');
  const end = fullText.length;
  const url = `http://127.0.0.1:9090/?citation=${id}:1&start=${start}&end=${end}`;
  const markdownReply = `更正：损坏的门禁工牌须交回前台办理换发。[1]\n\n资料来源\n[1] [门禁工牌使用说明\\.md · 第 12–14 行](${url})`;
  const dom = new JSDOM('<div class="chat-answer"></div>');
  const prevDoc = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    const box = dom.window.document.querySelector('.chat-answer');
    renderMarkdown(box, markdownReply);
    const link = box.querySelector('a');
    assert.ok(link, 'numbered markdown citation link must render');
    assert.equal(link.href, url);
    assert.equal(link.target, '_blank');
    assert.ok(link.relList.contains('noopener'));
    const parsed = parseCitationLocation(new URL(link.href).search);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.ref, `${id}:1`);
    const sliced = sliceCitationPassage(fullText, parsed);
    assert.equal(sliced.highlighted, true);
    assert.equal(sliced.match, '第二条 门禁工牌损坏后须交回前台办理换发。');
  } finally {
    globalThis.document = prevDoc;
    dom.window.close();
  }
});
