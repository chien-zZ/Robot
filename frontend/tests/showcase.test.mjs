import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';
import {
  FIT_TRANSFORM,
  MAX_ZOOM,
  MIN_ZOOM,
  clampTransform,
  createZoomGestureSession,
  pinchTransform,
  wheelZoomFactor,
  zoomAtPoint,
} from '../src/showcase-zoom.js';
import { CASES, FEATURES, HISTORY_MILESTONES } from '../src/showcase-data.js';

const { outputFiles: [bundle] } = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/chat.js', import.meta.url))],
  bundle: true,
  format: 'esm',
  write: false,
});

const tick = () => new Promise(resolve => setTimeout(resolve, 20));

function createShowcaseDom() {
  const dom = new JSDOM(readFileSync(new URL('../chat.html', import.meta.url), 'utf8'), { runScripts: 'outside-only' });
  const { window } = dom;
  window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  window.setInterval = () => 0;
  let seq = 0;
  const blobs = [];
  window.URL.createObjectURL = blob => {
    const url = `blob:http://localhost/showcase-${++seq}`;
    blobs.push({ url, type: blob.type, size: blob.size });
    return url;
  };
  window.URL.revokeObjectURL = () => {};
  return { dom, blobs };
}

function findButton(document, text) {
  const buttons = [...document.querySelectorAll('button')];
  return buttons.find(btn => btn.textContent.trim() === text)
    ?? buttons.find(btn => btn.querySelector('.case-rail-code')?.textContent.trim() === text);
}

async function openShowcase(t, label) {
  const { dom, blobs } = createShowcaseDom();
  const { window } = dom;
  t.after(() => window.close());
  window.eval('"use strict";\n' + bundle.text);
  findButton(window.document, label).click();
  await tick();
  return { document: window.document, blobs };
}

function featureCard(document, title) {
  const card = [...document.querySelectorAll('.feature-card')].find(item => item.querySelector('h3').textContent === title);
  assert.ok(card, 'Missing feature ' + title);
  return card;
}

async function openFeatureCase(document, title, id) {
  const link = findButton(featureCard(document, title), '查看案例 ' + id);
  assert.ok(link, title + ' should link to ' + id);
  link.click();
  await tick();
  assert.equal(document.querySelector('.case-code').textContent, id);
  return document.querySelector('.case-stage');
}

function assertNoPrivateKeys(data) {
  const bannedPublic = [
    '30/33', '冻结题', '附引完整支持', 'SUPPORTED', 'CONTRADICTED', 'MISSING_ANSWER', 'INSUFFICIENT_EVIDENCE',
    'backend/', 'frontend/', 'travel-80', 'holiday-spring', 'hours-rest',
    'ride-retain', 'travel-90', 'mof_travel_201401', 'holidays:1', 'tmp/unified-live',
  ];
  for (const token of bannedPublic) {
    assert.equal(data.includes(token), false, 'Public showcase must not expose ' + token);
  }
}

test('公开数据含图注、隐藏字段和图片只保留已审核的内容', () => {
  const data = JSON.stringify([FEATURES, CASES, HISTORY_MILESTONES]);
  assert.doesNotMatch(data, /(?:\.txt|\.pdf|\.env)\b|[a-f0-9]{32}|\b(?:00[ABCDEF]|G\d\d)\b/i);
  assert.doesNotMatch(data, /backend\/|frontend\/|tmp\/|_bmad|handoff|[a-z]:\\|https?:|\.m?jsx?\b|\.py\b|\.md\b|\.png\b/i);
  assert.doesNotMatch(data, /[a-z]+_[a-z]+|00[DEF]-|TR[VD]-|[0-9a-f]{8}-[0-9a-f]{4}-|[a-z\d.-]+@|\bsk-|bearer |c1Pair|c3Eval/i);
  assertNoPrivateKeys(data);
  const assets = JSON.parse(readFileSync(new URL('../src/showcase-assets.json', import.meta.url), 'utf8'));
  const reviewed = {
    c2: '7df8687331fc36ca882f7b76646d3e08e7caceb1ea8920a8b46e9d34343aa53d',
    c2WebLive: '1406c99c61fcc66cffd377217fcedef50691842eb92649658dd79d3c2f5c7ca6',
  };
  assert.deepEqual(Object.keys(assets).sort(), Object.keys(reviewed));
  for (const [key, hash] of Object.entries(reviewed)) {
    assert.equal(createHash('sha256').update(Buffer.from(assets[key], 'base64')).digest('hex'), hash);
  }
});

test('新案例从对应功能卡直达，区分失败、实际效果和未验证范围', async t => {
  const { document } = await openShowcase(t, '功能介绍');
  for (const [title, id, patterns] of [
    ['逐项确认与拒绝', 'C12', [/0\/6.*0\/6/, /2\/2/, /零派发、零写入/, /未验证真实批准/]],
    ['从手册查用量，再算总数', 'C13', [/11 × 32 = 352/, /240/, /368/, /本地核对仍拦截/]],
    ['只看方案或按步骤执行', 'C14', [/只要方案都未达标/, /4311/, /62\/62.*48\/62/, /无法单独归因/]],
    ['任务中断后继续办理', 'C15', [/4\/4/, /0\/2/, /重新读取 1\/2/, /生产工具尚无/]],
    ['一次性提醒与重试去重', 'C16', [/1 条提醒.*2 条/, /故障时 0 条.*重试后 1 条/, /重放后仍为 1 条/, /未实际投递/]],
    ['只读 MCP 工具与连接复用', 'C17', [/9\.049.*3\.216/, /12\.866.*6\.974/, /不能全部归因/]],
    ['模型主备切换与等待时限', 'C18', [
      /13 次超时/, /修复前另做真实接口诊断.*58\.642 秒/, /15 次请求均返回 HTTP 200/, /审核拦截/, /复审.*888.*1161/,
      /修复后 5 题实测.*15 秒内/, /仅用受控时钟模拟了 58\.642 秒/, /仅对受影响.*流式请求.*15 秒调至 60 秒/, /非流式审核/,
    ]],
  ]) {
    const stage = await openFeatureCase(document, title, id);
    assertNoPrivateKeys(stage.textContent);
    for (const pattern of patterns) assert.match(stage.textContent, pattern);
    assert.ok(stage.querySelector('.case-limitation'));
    assert.equal(stage.querySelector('img'), null);
    document.querySelector('#tab-features').click();
    await tick();
  }
});

test('两个主入口与修复历史使用相同样式，功能卡展示证据范围', async t => {
  const { document } = await openShowcase(t, '功能介绍');
  for (const label of ['功能介绍', '对话测试案例', '修复历史']) {
    const btn = findButton(document, label);
    assert.ok(btn.classList.contains('showcase-trigger'));
    assert.equal(btn.classList.contains('is-subtle'), false);
  }
  const cards = document.querySelectorAll('.feature-card');
  assert.equal(cards.length, 20);
  assert.equal(document.querySelector('#tab-features .showcase-tab-count')?.textContent.trim(), '20');
  assert.equal(document.querySelector('#tab-cases .showcase-tab-count')?.textContent.trim(), '18');
  assert.equal(document.querySelector('#tab-history .showcase-tab-count')?.textContent.trim(), '30');
  assert.equal(document.querySelector('.showcase-tab.is-secondary'), null, 'all showcase tabs share unified style without special divider');
  assert.equal(document.querySelector('.showcase-intro'), null, 'bulky intro boilerplate should be removed');
  assert.equal(document.querySelector('.showcase-close')?.classList.contains('secondary'), false, 'close button should avoid .secondary cascade');
  const bodyText = document.querySelector('.showcase-body').textContent;
  assertNoPrivateKeys(bodyText);
  assert.match(document.querySelector('#showcase-features-heading')?.textContent || '', /功能介绍（20 项）/);
  assert.deepEqual([...cards].map(card => card.querySelector('h3').textContent), FEATURES.map(item => item.title));
  assert.match(cards[0].textContent, /逐项确认与拒绝/);
  assert.match(bodyText, /沙盒演示 · 默认关闭/);
  const travel = featureCard(document, '差旅票据遗失补办工作流');
  assert.match(travel.textContent, /隔离实测.*启动服务.*登录网页对话.*后台进程上传.*实际记录了 543 条数据库语句.*0 条涉及差旅/);
  assert.match(bodyText, /首个启用项自动作为主用/);
  assert.match(bodyText, /未通过草稿绝不展示或落库/);
  assert.match(bodyText, /单工具独立上限 10 次/);
  assert.match(bodyText, /78414 ms/);
  assert.equal(findButton(document, '查看案例 C6'), undefined, 'no stale C6 jump button should exist');
  assert.match(bodyText, /知识库带出处回答与原文核对/);
  assert.match(bodyText, /仅在同一权限范围内按需改写一次检索词补充查找/);
  assert.match(bodyText, /发送前再次确认资料仍有效可读/);
  assert.match(bodyText, /33 次真实模型重放（其中 5 次因服务故障未完成）/);
  assert.match(bodyText, /联网搜索结果核对/);
  assert.match(bodyText, /中文长对话记忆/);
  assert.match(bodyText, /网页多会话持久化与切页续答/);
  assert.match(bodyText, /账号权限管控与登录变更审计/);
  assert.match(bodyText, /知识库目录整理、批量导入与高亮原文预览/);
  assert.match(bodyText, /跨目录单次剪切粘贴/);
  assert.match(bodyText, /一次性提醒与重试去重/);
  assert.match(bodyText, /只读 MCP 工具与连接复用/);
  assert.match(bodyText, /208\.5 → 64–65 ms/);
});

test('知识库案例区分重放、离线检索和负例，未编造截图', async t => {
  const { document } = await openShowcase(t, '功能介绍');
  const knowledgeCases = {
    C4: [
      /查差旅交通补贴时有原文却拒答/, /中央单位出差期间的市内交通每个人一天按多少包干/, /每人每天80元包干使用/,
      /另建空白库，导入相同 8 份公开资料/, /当轮拒答的具体原因未单独定位/, /字面命中结果参与候选排序/, /不代表同类问题全部解决/,
    ],
    C5: [
      /查春节放假天数时有条款却拒答/, /春节对所有公民放几天，除夕算不算/, /春节放假 4 天/, /除夕算在内/,
      /全国年节及纪念日放假办法 · 第 1 页/, /当轮拒答的具体原因未单独定位/, /字面命中参与候选排序/,
    ],
    C6: [/口语问电子发票原件去留/, /电脑里的电子原件能清理掉了吗/, /必须同时保存打印该纸质件的电子会计凭证/, /对比口径与局限/],
    C7: [/累计工作满10年不满20年，年休假几天？/, /【结果摘要，无原始截图】/, /已满 10 年不满 20 年的，年休假 10 天/, /验收范围说明/],
    C8: [/刚入职也能预借十天带薪年休假/, /【状态摘要，无回复原文】/, /职工需连续工作 1 年以上才享受带薪年休假/, /负例边界说明/],
  };
  await openFeatureCase(document, '知识库带出处回答与原文核对', 'C4');
  for (const [id, patterns] of Object.entries(knowledgeCases)) {
    if (id !== 'C4') {
      findButton(document, id).click();
      await tick();
    }
    const stage = document.querySelector('.case-stage');
    assert.equal(stage.querySelector('.case-code').textContent, id);
    assertNoPrivateKeys(stage.textContent);
    for (const pattern of patterns) assert.match(stage.textContent, pattern);
    assert.doesNotMatch(stage.textContent, /同一隔离库|改由模型结合|进度提示|原位重试|统一知识库候选送审/);
    assert.equal(stage.querySelector('.compare-shot'), null);
  }
});

test('用户偏好、资料重算与联合审核分别注明测试方法和局限', async t => {
  const { document } = await openShowcase(t, '功能介绍');
  const c9 = await openFeatureCase(document, '用户偏好', 'C9');
  const c9Text = c9.textContent;
  assert.match(c9Text, /长期偏好、一次性例外与遗忘隔离/);
  assert.match(c9Text, /优先坐高铁/);
  assert.match(c9Text, /已忘记你在这个窗口的城际交通工具偏好/);
  assert.match(c9Text, /评测范围与局限/);

  document.querySelector('#tab-features').click();
  await tick();
  await openFeatureCase(document, '跨资料检索、只读计算与联合复核', 'C10');
  const c10Rail = [...document.querySelectorAll('.case-rail-item')]
    .find(el => el.querySelector('.case-rail-code')?.textContent.trim() === 'C10');
  assert.equal(c10Rail?.querySelector('.case-rail-flag')?.textContent.trim(), '合成测试');
  const c10Text = document.querySelector('.case-stage').textContent;
  assert.match(c10Text, /育苗播种量更新后，拦截旧结果并按新数字重算/);
  assert.match(c10Text, /每张育苗床播种多少粒翠星草种子？12 张育苗床一共要多少粒/);
  assert.match(c10Text, /12\*1234 = 14808/);
  assert.match(c10Text, /12\*1056 = 12672/);
  assert.match(c10Text, /【来源摘要】/);
  assert.match(c10Text, /自动化测试/);
  assert.match(c10Text, /测试证据边界说明/);
  assert.match(c10Text, /非真实对话截图或真实大模型评测/);
  assert.doesNotMatch(c10Text, /夹具|零正文交付/);
  assert.equal(document.querySelector('.case-stage .compare-shot'), null, 'C10 must not invent screenshots');

  // Switch to C11 (synthetic joint review with negative percentage & grouped digits)
  findButton(document, 'C11').click();
  await tick();
  assert.equal(document.querySelector('.case-code')?.textContent.trim(), 'C11');
  const c11Rail = [...document.querySelectorAll('.case-rail-item')]
    .find(el => el.querySelector('.case-rail-code')?.textContent.trim() === 'C11');
  assert.equal(c11Rail?.querySelector('.case-rail-flag')?.textContent.trim(), '合成测试');
  const c11Text = document.querySelector('.case-stage').textContent;
  assert.match(c11Text, /按资料核算滤芯增减量，拦截错档位与不符算式/);
  assert.match(c11Text, /查霁湾净化器低温档滤芯规则和停机收纳流程/);
  assert.match(c11Text, /3\*1234\*-12\.5% = -462\.750/);
  assert.match(c11Text, /19\*1234 = 23446/);
  assert.match(c11Text, /【来源摘要】/);
  assert.match(c11Text, /测试证据边界说明/);
  assert.match(c11Text, /若审核环节误放行了错引档位或算错意图的草稿，仍可能发出错误答案/);
  assert.doesNotMatch(c11Text, /夹具|零正文交付/);
  assert.equal(document.querySelector('.case-stage .compare-shot'), null, 'C11 must not invent screenshots');
});

test('同题对照保留历史原文、实测截图和未解决的追问问题，关闭后返回登录', async t => {
  const { document, blobs } = await openShowcase(t, '功能介绍');
  const c3 = await openFeatureCase(document, '中文长对话记忆', 'C3');
  const c3Text = c3.textContent;
  assert.match(c3Text, /合成题 · 真实模型/);
  assert.match(c3Text, /合成提问（同题）/);
  assert.match(c3Text, /预期表现/);
  assert.match(c3Text, /实际表现/);
  assert.match(c3Text, /读书会预算最初是多少元？/);
  assert.match(c3Text, /没有记录/);
  assert.match(c3Text, /3100元/);
  assert.match(c3Text, /评测范围与局限/);

  document.querySelector('#tab-features').click();
  await tick();
  await openFeatureCase(document, '联网搜索结果核对', 'C1');
  const railCodes = [...document.querySelectorAll('.case-rail-code')].map(el => el.textContent.trim());
  assert.deepEqual(
    railCodes,
    Array.from({ length: 18 }, (_, index) => 'C' + (index + 1)),
    'audited cases C1-C18 should appear',
  );
  assert.equal(document.querySelector('.case-code')?.textContent.trim(), 'C1');
  const c1Text = document.querySelector('.case-stage').textContent;
  assert.match(c1Text, /今年英雄联盟全球总决赛的冠军是谁/);
  assert.match(c1Text, /今年（2024年）英雄联盟全球总决赛（S14）冠军是 \*\*T1\*\*/);
  assert.match(c1Text, /2026年英雄联盟全球总决赛（S16）的冠军是 \*\*BLG/);
  assert.match(c1Text, /预期表现/);
  assert.match(c1Text, /实际表现/);
  assert.doesNotMatch(c1Text, /c1-search-review-wechat\.png|s赛的冠军是哪只队伍/, 'C1 must not conflate unrelated WeChat screenshot');
  assert.equal(document.querySelector('.compare-shot img'), null);
  assert.equal(blobs.length, 2);

  // Switch to C2 and verify before/after + documented unstable follow-up
  findButton(document, 'C2').click();
  await tick();
  const c2Text = document.querySelector('.case-stage').textContent;
  assert.match(c2Text, /\*\*2025年\*\*/);
  assert.match(c2Text, /部分修复/);
  assert.match(c2Text, /已知局限（第 2 轮追问不稳定，尚未彻底修复）/);
  assert.match(c2Text, /本轮无法确认实时时间/);
  assert.match(c2Text, /预期表现/);
  assert.match(c2Text, /实际表现/);
  assert.ok(document.querySelector('.compare-shot img'));

  // Close overlay via 返回登录 (logged-out)
  findButton(document, '返回登录').click();
  await tick();
  assert.equal(document.querySelector('.showcase-surface'), null);
  assert.ok(document.querySelector('#question'), 'chat composer stays intact');
});

test('修复历史按日期整理，并区分修复前实测与修复后模拟', async t => {
  const { document } = await openShowcase(t, '修复历史');
  assert.equal(document.querySelector('dialog.showcase-dialog')?.getAttribute('aria-label'), '修复历史');
  assert.equal(document.querySelector('#tab-history')?.getAttribute('aria-selected'), 'true');
  const items = [...document.querySelectorAll('.history-item')];
  assert.equal(items.length, HISTORY_MILESTONES.length);
  assert.equal(items.length, 30);

  const dates = items.map(item => item.querySelector('.history-date')?.textContent.trim());
  assert.equal(dates[0], '2026-12-24');
  assert.ok(['2026-12-23', '2026-12-22', '2026-12-21'].every(day => dates.includes(day)));
  for (const d of [
    '2026-12-20', '2026-12-19', '2026-12-18', '2026-12-17', '2026-12-16', '2026-12-15',
    '2026-12-14', '2026-12-13', '2026-12-12', '2026-12-11', '2026-12-10', '2026-12-09', '2026-12-08', '2026-11-28',
  ]) {
    assert.ok(dates.includes(d), `must include ${d} milestone`);
  }
  assert.deepEqual(dates, [...dates].sort().reverse(), 'timeline dates must stay reverse-chronological');

  const historyText = document.querySelector('.showcase-section.is-history').textContent;
  assertNoPrivateKeys(historyText);
  assert.match(historyText, /先看提案再拒绝/);
  assert.match(historyText, /补齐引文和算式核对/);
  const timeout = items.find(item => item.querySelector('.history-title').textContent.includes('首次输出'));
  assert.match(timeout.textContent, /修复前.*实测.*58\.642 秒.*仅对受影响.*分段返回.*60 秒/);
  assert.match(timeout.textContent, /修复后实测.*15 秒内.*超过 15 秒.*模拟时钟/);
  assert.match(historyText, /1990 个字符.*仍未发出/);
  assert.match(historyText, /重试，只留一条/);
  assert.match(historyText, /查资料后可联动计算并联合核验，原文复核提速/);
  assert.match(historyText, /正文先审核再展示，漏查资料可自动补证/);
  assert.match(historyText, /可展开查看执行步骤，重复查询会复用已有结果/);
  assert.doesNotMatch(historyText, /上线/);
  assert.match(historyText, /接入只读外部工具，差旅演示默认隔离，普通对话按需选工具/);
  assert.match(historyText, /知识库支持混选批量整理、剪切粘贴与拖拽移动/);
  assert.match(historyText, /模型主备可按顺位调换，知识库浏览预览提速/);
  assert.match(historyText, /核实进度可见，拒答可直接重试/);
  assert.match(historyText, /正在核实并更正回答/);
  assert.match(historyText, /点击「资料来源」中的出处链接可查看高亮原文/);
  assert.match(historyText, /重新生成/);
  assert.match(historyText, /口语问制度更好查，点出处可直接看高亮原文/);
  assert.match(historyText, /差旅伙食与年休假条款不再误拒，附可点出处/);
  assert.match(historyText, /管理台补齐账号管控，长列表可独立滚动/);
  assert.match(historyText, /发出首问即入历史，切页刷新可继续生成/);
  assert.match(historyText, /案例图片支持原地放大拖动，新增修复历史视图/);
  assert.match(historyText, /不同话题可以分开聊/);
  assert.match(historyText, /新建对话/);
  assert.match(historyText, /左侧列表/);
  assert.match(historyText, /等不到回答时，可以少重发一次/);
  assert.match(historyText, /回答看到一半也能停下来/);
  assert.match(historyText, /提醒可以直接改时间/);
  assert.match(historyText, /改到12:10/);
  assert.match(historyText, /看比赛结果时可以核对出处/);
  assert.match(historyText, /QQ 和微信都支持，各自窗口分开记/);
  assert.equal(document.querySelector('.history-try'), null, 'history cards should stay concise without repetitive try-it panels');
  assert.doesNotMatch(
    historyText,
    /首字超时|渠道|流式|过滤思考段|候选模型|QQ 与微信共用|不再漏出|不会直接断掉|到时间会自动弹出/,
    'visible history copy must use plain user language without engineering jargon or misleading cross-platform claims',
  );
  for (const item of items) {
    assert.ok(item.querySelector('.history-title')?.textContent.trim().length >= 5);
    const detail = item.querySelector('.history-detail');
    const points = item.querySelectorAll('.history-points li');
    assert.ok(detail || (points.length >= 1 && points.length <= 2), 'each milestone should have 1 short sentence or up to 2 short bullets');
  }

  assert.doesNotMatch(historyText, /SQLite|PostgreSQL|NDJSON|createThinkFilter|conversation_turns|get_current_time|ALTCHA|TRD-|TRV-/);
});

test('修复历史可用键盘切换三个展示标签', async t => {
  const { document } = await openShowcase(t, '修复历史');
  const tablist = document.querySelector('.showcase-switcher');
  for (const [key, target] of [
    ['ArrowRight', 'features'],
    ['ArrowRight', 'cases'],
    ['End', 'history'],
    ['Home', 'features'],
  ]) {
    tablist.dispatchEvent(new document.defaultView.KeyboardEvent('keydown', { key, bubbles: true }));
    await tick();
    assert.equal(document.querySelector('#tab-' + target).getAttribute('aria-selected'), 'true');
  }
});

test('仅年份案例两张截图使用声明式原生 HTML auto popover 就地预览并保留图注', async () => {
  const { dom, blobs } = createShowcaseDom();
  const { window } = dom;
  const { document } = window;
  const expected = [
    { id: 'C1', shots: 0, kinds: [], mustMatch: [/T1/, /证据边界说明/] },
    { id: 'C2', shots: 2, kinds: ['原始对话截图', '新录网页截图'], mustMatch: [/头像已脱敏/, /网页实测/, /本轮无法确认实时时间/] },
    { id: 'C3', shots: 0, kinds: [], mustMatch: [/读书会预算最初是多少元？/, /没有记录/, /3100元/, /评测范围与局限/] },
  ];
  try {
    window.eval('"use strict";\n' + bundle.text);
    findButton(document, '对话测试案例').click();
    await tick();
    assert.equal(document.querySelectorAll('.case-rail-item').length, 18);
    assert.equal(document.querySelector('.showcase-intro'), null, 'cases intro boilerplate should be removed');
    assert.match(document.querySelector('#showcase-cases-heading')?.textContent || '', /对话测试案例（18 组）/);
    assert.equal(blobs.length, 2, 'only the audited pair of images should be loaded');
    assert.ok(blobs.every(b => b.type === 'image/png' && b.size > 5000));

    let triggerCount = 0;
    for (const spec of expected) {
      const railBtn = [...document.querySelectorAll('.case-rail-item')]
        .find(btn => btn.querySelector('.case-rail-code')?.textContent.trim() === spec.id);
      assert.ok(railBtn, `rail item ${spec.id} should exist`);
      railBtn.click();
      await tick();

      const stage = document.querySelector('.case-stage');
      const stageText = stage.textContent;
      for (const pattern of spec.mustMatch) assert.match(stageText, pattern, `${spec.id} should match ${pattern}`);
      assert.doesNotMatch(stageText, /60e6a0cf-0331-44c2-a9b3-fadb3f964b41|731648f8-b6d7-48e5-ae50-d86ab14fda4c/);
      assert.doesNotMatch(stageText, /\["qq","robot"/);

      const triggers = [...stage.querySelectorAll('button.showcase-shot-trigger')];
      assert.equal(triggers.length, spec.shots, `${spec.id} should render ${spec.shots} popover trigger(s)`);
      assert.equal(stage.querySelector('a.showcase-shot-link'), null, `${spec.id} should not render image-document navigation links`);
      assert.equal(stage.querySelector('.showcase-shot-hint'), null, `${spec.id} should not render CTA/hint text below images`);
      assert.equal(document.querySelector('.showcase-lightbox'), null, 'custom lightbox should stay removed');
      const renderedKinds = [...stage.querySelectorAll('.compare-shot .media-kind-badge')].map(el => el.textContent.trim());
      assert.deepEqual(renderedKinds, spec.kinds, `${spec.id} provenance kinds should be distinct`);

      for (const trigger of triggers) {
        const thumb = trigger.querySelector('img');
        const popoverId = trigger.getAttribute('popovertarget');
        assert.ok(popoverId, `${spec.id} trigger should declare popovertarget`);
        assert.equal(trigger.querySelector('svg'), null, `${spec.id} trigger should not include an icon`);
        assert.equal(trigger.textContent.trim(), '', `${spec.id} trigger should contain no visible CTA text`);
        assert.match(trigger.getAttribute('aria-label') || '', /^放大预览图片/);
        assert.ok((thumb?.getAttribute('alt') || '').length >= 12, `${spec.id} img alt should describe evidence`);

        const popover = document.getElementById(popoverId);
        assert.ok(popover, `${spec.id} popover target #${popoverId} should exist inside showcase dialog`);
        assert.equal(popover.getAttribute('popover'), 'auto', `${spec.id} preview should use native auto popover`);
        assert.ok(popover.closest('dialog.showcase-dialog'), `${spec.id} popover should live inside the open showcase dialog`);
        assert.equal(popover.querySelector('header, nav, .showcase-lightbox-bar'), null, 'popover should have no header bar');

        const fullImg = popover.querySelector('.showcase-zoom-stage img.showcase-zoom-img');
        assert.equal(fullImg?.getAttribute('src'), thumb?.getAttribute('src'), `${spec.id} preview image src should match`);
        assert.equal(fullImg?.getAttribute('alt'), thumb?.getAttribute('alt'), `${spec.id} preview image alt should match`);
        assert.equal(fullImg?.getAttribute('data-zoom-scale'), '1', `${spec.id} preview should open at 1x fit`);

        const zoomIn = popover.querySelector('button[aria-label="放大"]');
        const zoomOut = popover.querySelector('button[aria-label="缩小"]');
        const resetBtn = popover.querySelector('button[aria-label="重置为适应屏幕"]');
        const closeBtn = popover.querySelector('button.showcase-zoom-btn.is-close');
        assert.ok(zoomIn && zoomOut && resetBtn && closeBtn, `${spec.id} popover should expose accessible zoom/reset/close controls`);
        assert.equal(closeBtn.getAttribute('popovertarget'), popoverId);
        assert.equal(closeBtn.getAttribute('popovertargetaction'), 'hide');
        assert.equal(zoomOut.disabled, true, 'zoom out should be disabled at 1x fit');
        assert.equal(resetBtn.disabled, true, 'reset-to-fit should be disabled at 1x fit');
        triggerCount += 1;
      }
    }
    assert.equal(triggerCount, 2, 'both evidence images should bind declarative auto popovers');
    assert.equal(window.history.state?.__echoShowcaseReturn, undefined, 'no navigation history snapshot plumbing should remain');
  } finally {
    window.close();
  }
});

test('图片缩放与手势辅助支持滚轮、双指捏合、放大平移夹紧、复位并抑制手势结束误关', () => {
  const baseSize = { width: 800, height: 600 };
  const viewSize = { width: 1000, height: 700 };
  const center = { x: 500, y: 350 };

  assert.ok(wheelZoomFactor(-120) > 1.2, 'wheel up should zoom in');
  assert.ok(wheelZoomFactor(120) < 0.85, 'wheel down should zoom out');
  assert.ok(wheelZoomFactor(-20, 0, true) > 1.1, 'trackpad ctrl+wheel pinch should zoom in');

  const zoomed = zoomAtPoint(FIT_TRANSFORM, 2.2, { x: 100, y: -50 }, baseSize, viewSize);
  assert.equal(zoomed.scale, 2.2);
  assert.ok(zoomed.x < 0 && zoomed.y > 0, 'focal zoom shifts image opposite focal offset');
  const clampedMax = clampTransform({ scale: 9, x: 5000, y: -5000 }, baseSize, viewSize);
  assert.equal(clampedMax.scale, MAX_ZOOM);
  assert.equal(clampedMax.x, (baseSize.width * MAX_ZOOM - viewSize.width) / 2);
  assert.equal(clampedMax.y, -(baseSize.height * MAX_ZOOM - viewSize.height) / 2);
  assert.deepEqual(zoomAtPoint(zoomed, 0.7, { x: 0, y: 0 }, baseSize, viewSize), FIT_TRANSFORM);

  // Two-finger pinch out zooms in; pinch back in returns cleanly to 1x fit
  const pinchedIn = pinchTransform(FIT_TRANSFORM, { x: 450, y: 350 }, { x: 550, y: 350 }, { x: 400, y: 350 }, { x: 600, y: 350 }, center, baseSize, viewSize);
  assert.equal(pinchedIn.scale, 2);
  const shrunk = pinchTransform(pinchedIn, { x: 400, y: 350 }, { x: 600, y: 350 }, { x: 460, y: 350 }, { x: 540, y: 350 }, center, baseSize, viewSize);
  assert.equal(shrunk.scale, MIN_ZOOM);
  assert.deepEqual(shrunk, FIT_TRANSFORM);

  // Gesture session: pinch & drag pan suppress accidental backdrop click; touch double-tap toggles zoom
  let state = FIT_TRANSFORM;
  let doubleTapCount = 0;
  const session = createZoomGestureSession(
    () => ({ baseSize, viewSize, center }),
    () => state,
    next => { state = next; },
    () => { doubleTapCount += 1; },
  );
  session.onPointerDown({ pointerId: 1, pointerType: 'touch', clientX: 460, clientY: 350 });
  session.onPointerDown({ pointerId: 2, pointerType: 'touch', clientX: 540, clientY: 350 });
  session.onPointerMove({ pointerId: 1, pointerType: 'touch', clientX: 420, clientY: 350 });
  session.onPointerMove({ pointerId: 2, pointerType: 'touch', clientX: 580, clientY: 350 });
  assert.ok(state.scale > 1.8, 'multi-touch spread should magnify image');
  session.onPointerEnd({ pointerId: 2, pointerType: 'touch', clientX: 580, clientY: 350 }, false);
  session.onPointerEnd({ pointerId: 1, pointerType: 'touch', clientX: 420, clientY: 350 }, false);
  assert.equal(session.isClickSuppressed(), true, 'ending pinch must suppress accidental dismiss click');

  // Single-pointer drag pan while zoomed shifts image and suppresses dismiss click
  session.reset();
  state = { scale: 2, x: 0, y: 0 };
  session.onPointerDown({ pointerId: 3, pointerType: 'mouse', button: 0, clientX: 500, clientY: 350 });
  session.onPointerMove({ pointerId: 3, pointerType: 'mouse', button: 0, clientX: 580, clientY: 410 });
  assert.equal(state.x, 80);
  assert.equal(state.y, 60);
  session.onPointerEnd({ pointerId: 3, pointerType: 'mouse', button: 0, clientX: 580, clientY: 410 }, true);
  assert.equal(session.isClickSuppressed(), true, 'ending drag pan must suppress accidental dismiss click');

  // Touch double-tap invokes toggle callback
  session.reset();
  session.onPointerDown({ pointerId: 4, pointerType: 'touch', clientX: 500, clientY: 350 });
  session.onPointerEnd({ pointerId: 4, pointerType: 'touch', clientX: 500, clientY: 350 }, true);
  session.onPointerDown({ pointerId: 5, pointerType: 'touch', clientX: 505, clientY: 354 });
  session.onPointerEnd({ pointerId: 5, pointerType: 'touch', clientX: 505, clientY: 354 }, true);
  assert.equal(doubleTapCount, 1);
});

test('展示弹窗保持顶栏独立固定、标签与返回按钮等高、桌面案例左右双区独立滚动并使用原生 popover 缩放样式', () => {
  const shellCss = readFileSync(new URL('../src/showcase.css', import.meta.url), 'utf8');
  const zoomCss = readFileSync(new URL('../src/showcase-zoom.css', import.meta.url), 'utf8');
  const casesCss = readFileSync(new URL('../src/showcase-cases.css', import.meta.url), 'utf8');
  const headerSrc = readFileSync(new URL('../src/site-header.jsx', import.meta.url), 'utf8');
  const uiSrc = readFileSync(new URL('../src/showcase-ui.jsx', import.meta.url), 'utf8');
  assert.match(shellCss, /@import\s+['"]\.\/showcase-zoom\.css['"]/);
  assert.match(shellCss, /@import\s+['"]\.\/showcase-history\.css['"]/);
  assert.match(shellCss, /\.showcase-surface\s*\{[^}]*overflow:\s*hidden/, 'surface should lock chrome above scroll panes');
  assert.match(shellCss, /\.showcase-topbar\s*\{[^}]*flex:\s*none/, 'topbar stays fixed outside scrolling content');
  assert.match(shellCss, /\.showcase-switcher\s*\{[^}]*height:\s*var\(--showcase-topbar-ctrl-h\)/);
  assert.match(shellCss, /\.showcase-switcher\s*\{[^}]*padding:\s*0/);
  assert.match(shellCss, /\.showcase-tab\s*\{[^}]*height:\s*var\(--showcase-topbar-ctrl-h\)/);
  assert.match(shellCss, /\.showcase-close\s*\{[^}]*height:\s*var\(--showcase-topbar-ctrl-h\)/);
  assert.doesNotMatch(shellCss, /\.showcase-lightbox/, 'unused lightbox styles should be removed');
  assert.doesNotMatch(casesCss, /\.showcase-shot-hint/, 'unused view-original hint row styles should be removed');
  assert.match(zoomCss, /\.showcase-shot-popover:popover-open\s*\{/, 'display should be scoped to :popover-open');
  assert.match(zoomCss, /touch-action:\s*none/, 'zoom stage should prevent browser gesture hijack');
  assert.match(zoomCss, /overscroll-behavior:\s*contain/, 'zoom popover should isolate scrolling');
  assert.match(casesCss, /\.case-rail\s*\{[^}]*overflow-y:\s*auto/);
  assert.match(casesCss, /\.case-detail-pane\s*\{[^}]*overflow-y:\s*auto/);
  assert.doesNotMatch(headerSrc, /peekShowcaseReturnView|__echoShowcaseReturn/, 'site-header restoration plumbing should be removed');
  assert.doesNotMatch(uiSrc, /__echoShowcaseReturn|saveShowcaseReturn|useCaseScrollRestore/, 'history snapshot plumbing should be removed');
});

test('窄屏跳转到 C4 或 C5 时仅横向滚动案例索引栏，保持当前案例可见且正文不偏移', async () => {
  const { dom } = createShowcaseDom();
  const { window } = dom;
  const { document } = window;
  let resizeCb = null;
  window.ResizeObserver = class {
    constructor(cb) { resizeCb = cb; }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  try {
    window.eval('"use strict";\n' + bundle.text);
    findButton(document, '对话测试案例').click();
    await tick();
    const rail = document.querySelector('.case-rail');
    const body = document.querySelector('.showcase-body');
    const items = [...document.querySelectorAll('.case-rail-item')];
    Object.defineProperty(rail, 'clientWidth', { value: 360, configurable: true });
    Object.defineProperty(rail, 'scrollWidth', { value: 1200, configurable: true });
    rail.getBoundingClientRect = () => ({ left: 15, right: 375, top: 60, bottom: 140, width: 360, height: 80 });
    items.forEach((el, idx) => {
      el.getBoundingClientRect = () => {
        const left = 15 + idx * 230 - rail.scrollLeft;
        return { left, right: left + 220, top: 60, bottom: 140, width: 220, height: 80 };
      };
    });
    body.scrollTop = 180;
    items[3].click();
    await tick();
    assert.equal(document.querySelector('.case-code')?.textContent.trim(), 'C4');
    assert.ok(rail.scrollLeft > 500, `C4 should scroll narrow rail horizontally (got ${rail.scrollLeft})`);
    assert.equal(body.scrollTop, 0, 'body scrollTop resets to case top');
    items[4].click();
    await tick();
    assert.equal(document.querySelector('.case-code')?.textContent.trim(), 'C5');
    assert.equal(rail.scrollLeft, 840, 'C5 clamps rail scrollLeft to end');
    assert.equal(body.scrollTop, 0, 'body scrollTop stays at top on C5');
    rail.scrollLeft = 0;
    resizeCb?.();
    assert.equal(rail.scrollLeft, 840, 'ResizeObserver re-centers active C5 after viewport shrink');
  } finally {
    window.close();
  }
});
