import assert from 'node:assert/strict';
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
import { HISTORY_MILESTONES } from '../src/showcase-data.js';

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
  return [...document.querySelectorAll('button')].find(btn => btn.textContent.trim().includes(text));
}

test('对话页顶部保留功能介绍与对话测试案例为主入口，并提供独立修复历史与同题实测案例', async () => {
  const { dom, blobs } = createShowcaseDom();
  const { window } = dom;
  const { document } = window;
  try {
    window.eval('"use strict";\n' + bundle.text);
    const featBtn = findButton(document, '功能介绍');
    const caseBtn = findButton(document, '对话测试案例');
    const histBtn = findButton(document, '修复历史');
    for (const [label, btn] of [['功能介绍', featBtn], ['对话测试案例', caseBtn], ['修复历史', histBtn]]) {
      assert.ok(btn && btn.classList.contains('showcase-trigger'), `${label} uses shared .showcase-trigger`);
      assert.equal(btn.classList.contains('is-subtle'), false, `${label} must not use a separate subtle variant`);
    }

    // Open 功能介绍
    featBtn.click();
    await tick();
    const cards = document.querySelectorAll('.feature-card');
    assert.equal(cards.length, 10);
    assert.equal(document.querySelector('#tab-features .showcase-tab-count')?.textContent.trim(), '10');
    assert.equal(document.querySelector('#tab-cases .showcase-tab-count')?.textContent.trim(), '3');
    assert.equal(document.querySelector('#tab-history .showcase-tab-count')?.textContent.trim(), '9');
    assert.equal(document.querySelector('.showcase-tab.is-secondary'), null, 'all showcase tabs share unified style without special divider');
    assert.equal(document.querySelector('.showcase-intro'), null, 'bulky intro boilerplate should be removed');
    assert.equal(document.querySelector('.showcase-close')?.classList.contains('secondary'), false, 'close button should avoid .secondary cascade');
    const bodyText = document.querySelector('.showcase-body').textContent;
    assert.match(document.querySelector('#showcase-features-heading')?.textContent || '', /功能介绍（10 项）/);
    const firstCardText = cards[0].textContent;
    assert.match(firstCardText, /^01/);
    assert.match(firstCardText, /差旅票据遗失补办工作流/);
    assert.match(firstCardText, /合成 API 沙盒/);
    assert.match(firstCardText, /非线上已部署工作流/);
    assert.match(firstCardText, /TRV-/);
    const lastCardText = cards[9].textContent;
    assert.match(lastCardText, /^10/);
    assert.match(lastCardText, /请求追踪/);
    assert.match(lastCardText, /78414 ms/);
    assert.doesNotMatch(lastCardText, /案例 C6/, 'stale C6 cross-link must be removed');
    assert.equal(findButton(document, '查看案例 C6'), undefined, 'no stale C6 jump button should exist');
    assert.match(bodyText, /模型池故障切换/);
    assert.match(bodyText, /知识库引用校验与拒答/);
    assert.match(bodyText, /中文长对话记忆/);

    // Jump from Feature #04 to C3 (synthetic questions run with real model)
    findButton(document, '查看案例 C3').click();
    await tick();
    assert.equal(document.querySelectorAll('.case-rail-item').length, 3);
    assert.equal(document.querySelector('.case-code')?.textContent.trim(), 'C3');
    const c3Text = document.querySelector('.case-stage').textContent;
    assert.match(c3Text, /合成题 · 真实模型/);
    assert.match(c3Text, /合成提问（同题）/);
    assert.match(c3Text, /预期表现/);
    assert.match(c3Text, /实际表现/);
    assert.match(c3Text, /读书会预算最初是多少元？/);
    assert.match(c3Text, /没有记录/);
    assert.match(c3Text, /3100元/);
    assert.match(c3Text, /评测范围与局限/);

    // Jump from Feature #06 to C1 (genuine same-wording pair, no conflated WeChat screenshot)
    document.querySelector('#tab-features').click();
    await tick();
    findButton(document, '查看案例 C1').click();
    await tick();
    const railCodes = [...document.querySelectorAll('.case-rail-code')].map(el => el.textContent.trim());
    assert.deepEqual(railCodes, ['C1', 'C2', 'C3'], 'only audited same-question cases C1-C3 should appear');
    assert.equal(document.querySelector('.case-code')?.textContent.trim(), 'C1');
    const c1Text = document.querySelector('.case-stage').textContent;
    assert.match(c1Text, /今年英雄联盟全球总决赛的冠军是谁/);
    assert.match(c1Text, /今年（2024年）英雄联盟全球总决赛（S14）冠军是 \*\*T1\*\*/);
    assert.match(c1Text, /2026年英雄联盟全球总决赛（S16）的冠军是 \*\*BLG/);
    assert.match(c1Text, /预期表现/);
    assert.match(c1Text, /实际表现/);
    assert.doesNotMatch(c1Text, /c1-search-review-wechat\.png|s赛的冠军是哪只队伍/, 'C1 must not conflate unrelated WeChat screenshot');
    const img = document.querySelector('.compare-shot img');
    assert.ok(img, 'C1 should render same-wording excerpt');
    assert.match(img.getAttribute('src'), /^blob:/);
    assert.ok(blobs.length === 4 && blobs.every(b => b.type === 'image/png' && b.size > 5000));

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
  } finally {
    window.close();
  }
});

test('修复历史展示按日期整理的对话能力时间线、支持三标签键盘切换且不泄露内部文件与代码标识', async () => {
  const { dom } = createShowcaseDom();
  const { window } = dom;
  const { document } = window;
  try {
    window.eval('"use strict";\n' + bundle.text);
    findButton(document, '修复历史').click();
    await tick();

    assert.equal(document.querySelector('dialog.showcase-dialog')?.getAttribute('aria-label'), '修复历史');
    assert.equal(document.querySelector('#tab-history')?.getAttribute('aria-selected'), 'true');
    const items = [...document.querySelectorAll('.history-item')];
    assert.equal(items.length, HISTORY_MILESTONES.length);
    assert.equal(items.length, 9);

    const dates = items.map(item => item.querySelector('.history-date')?.textContent.trim());
    assert.ok(dates.includes('2026-12-08'), 'must include 2026-12-08 threads milestone');
    assert.ok(dates.includes('2026-11-28'), 'must include 2026-11-28 reminder rescheduling milestone');
    assert.deepEqual(dates, [...dates].sort().reverse(), 'timeline dates must stay reverse-chronological');

    const historyText = document.querySelector('.showcase-section.is-history').textContent;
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

    // Ensure no file paths, code identifiers, engineering logs, or handoff internals leak into UI
    assert.doesNotMatch(
      historyText,
      /handoff\.md|backend\/|frontend\/|\.mjs\b|\.jsx?\b|\.py\b|tmp\/|SQLite|PostgreSQL|NDJSON|createThinkFilter|conversation_turns|get_current_time|ALTCHA|TRD-|TRV-/,
      '修复历史 UI copy must stay plain Chinese without paths or code identifiers',
    );
    // Internal provenance remains traceable in data module
    assert.ok(HISTORY_MILESTONES.every(m => Array.isArray(m.provenance) && m.provenance.length > 0 && m.provenance.every(p => p.includes('handoff.md'))));

    // Keyboard tab navigation across all 3 views
    const tablist = document.querySelector('.showcase-switcher');
    tablist.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await tick();
    assert.equal(document.querySelector('#tab-features')?.getAttribute('aria-selected'), 'true');
    tablist.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await tick();
    assert.equal(document.querySelector('#tab-cases')?.getAttribute('aria-selected'), 'true');
    tablist.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    await tick();
    assert.equal(document.querySelector('#tab-history')?.getAttribute('aria-selected'), 'true');
    tablist.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    await tick();
    assert.equal(document.querySelector('#tab-features')?.getAttribute('aria-selected'), 'true');
  } finally {
    window.close();
  }
});

test('保留的 3 组实测案例图片均使用声明式原生 HTML auto popover 就地预览并保留图注', async () => {
  const { dom, blobs } = createShowcaseDom();
  const { window } = dom;
  const { document } = window;
  const expected = [
    { id: 'C1', shots: 1, kinds: ['原文排版摘录'], mustMatch: [/conversation_turns #18/, /T1/, /results\.md \(C3\)/, /证据边界说明/] },
    { id: 'C2', shots: 2, kinds: ['原始对话截图', '新录网页截图'], mustMatch: [/c2-year-wechat-20261120\.png/, /ego-live-year-20261206\.png/, /本轮无法确认实时时间/] },
    { id: 'C3', shots: 1, kinds: ['评测原文排版摘录'], mustMatch: [/读书会预算最初是多少元？/, /没有记录/, /3100元/, /合成题 · 真实模型/, /评测范围与局限/] },
  ];
  try {
    window.eval('"use strict";\n' + bundle.text);
    findButton(document, '对话测试案例').click();
    await tick();
    assert.equal(document.querySelectorAll('.case-rail-item').length, 3);
    assert.equal(document.querySelector('.showcase-intro'), null, 'cases intro boilerplate should be removed');
    assert.match(document.querySelector('#showcase-cases-heading')?.textContent || '', /对话测试案例（3 组）/);
    assert.equal(blobs.length, 4, 'should create 4 PNG blob URLs across audited C1-C3');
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
    assert.equal(triggerCount, 4, 'all 4 evidence images should bind declarative auto popovers');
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
