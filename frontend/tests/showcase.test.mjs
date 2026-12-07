import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { JSDOM } from 'jsdom';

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

test('对话页顶部提供功能介绍与对话测试案例入口，可无损开关与切换', async () => {
  const { dom, blobs } = createShowcaseDom();
  const { window } = dom;
  const { document } = window;
  try {
    window.eval('"use strict";\n' + bundle.text);
    const featBtn = findButton(document, '功能介绍');
    const caseBtn = findButton(document, '对话测试案例');
    assert.ok(featBtn, 'header should include 功能介绍 button');
    assert.ok(caseBtn, 'header should include 对话测试案例 button');

    // Open 功能介绍
    featBtn.click();
    await tick();
    const cards = document.querySelectorAll('.feature-card');
    assert.equal(cards.length, 8);
    const bodyText = document.querySelector('.showcase-body').textContent;
    assert.match(bodyText, /模型池故障切换/);
    assert.match(bodyText, /知识库引用校验与拒答/);
    assert.match(bodyText, /中文长对话记忆/);
    assert.match(bodyText, /10\/35 → 新方法 35\/35/);
    assert.match(bodyText, /backend\/tests\/model-pool-acceptance\.test\.mjs/);
    assert.match(bodyText, /tmp\/profile-zh-final\.txt/);

    // Switch to 对话测试案例 via in-overlay link (C1)
    findButton(document, '查看案例 C1').click();
    await tick();
    assert.equal(document.querySelectorAll('.case-rail-item').length, 7);
    const c1Text = document.querySelector('.case-stage').textContent;
    assert.match(c1Text, /\*\*2026 年英雄联盟全球总决赛（S16）尚未举行，冠军尚未产生\*\*/);
    assert.match(c1Text, /真实对话截图/);
    assert.match(c1Text, /真实模型重放/);
    const img = document.querySelector('.compare-shot img');
    assert.ok(img, 'C1 should render masked real screenshot');
    assert.match(img.getAttribute('src'), /^blob:/);
    assert.ok(blobs.length >= 2 && blobs.every(b => b.type === 'image/png' && b.size > 5000));

    // Switch through C2, C5, C6 and verify verbatim copy + evidence labels
    findButton(document, 'C2').click();
    await tick();
    const c2Text = document.querySelector('.case-stage').textContent;
    assert.match(c2Text, /\*\*2025年\*\*/);
    assert.match(c2Text, /已知局限/);
    assert.ok(document.querySelector('.compare-shot img'));

    findButton(document, 'C5').click();
    await tick();
    assert.match(document.querySelector('.case-stage').textContent, /修复前未留存回答原文/);

    findButton(document, 'C6').click();
    await tick();
    const c6Text = document.querySelector('.case-stage').textContent;
    assert.match(c6Text, /线上追踪/);
    assert.match(c6Text, /78414 ms/);
    assert.match(c6Text, /自动化测试/);
    assert.match(c6Text, /部分修复/);

    // Close overlay via 返回对话
    findButton(document, '返回对话').click();
    await tick();
    assert.equal(document.querySelector('.showcase-surface'), null);
    assert.ok(document.querySelector('#question'), 'chat composer stays intact');
  } finally {
    window.close();
  }
});

test('全部 7 个案例均提供可缩放图示证据，来源标注区分清晰且无敏感标识泄露', async () => {
  const { dom, blobs } = createShowcaseDom();
  const { window } = dom;
  const { document } = window;
  const expected = [
    { id: 'C1', shots: 2, kinds: ['原始对话截图', '原文排版摘录'], mustMatch: [/conversation_turns #18/, /T1/, /results\.md \(C3\)/] },
    { id: 'C2', shots: 2, kinds: ['原始对话截图', '新录网页截图'], mustMatch: [/ego-live-year-20261206\.png/, /本轮无法确认实时时间/] },
    { id: 'C3', shots: 1, kinds: ['评测原文排版摘录'], mustMatch: [/读书会预算最初是多少元？/, /没有记录/, /3100元/, /合成题/] },
    { id: 'C4', shots: 1, kinds: ['代码差异摘录'], mustMatch: [/f361c62/, /backend\/reply\.mjs/, /knowledge-chat\.test\.mjs/] },
    { id: 'C5', shots: 1, kinds: ['历史网页截图'], mustMatch: [/修复前未留存回答原文/, /2026-11-28/, /web-reminder-delivered\.png/] },
    { id: 'C6', shots: 1, kinds: ['线上追踪摘录'], mustMatch: [/78414 ms/, /reply\.review blocked/, /原消息正文未留存/, /部分修复/] },
    { id: 'C7', shots: 1, kinds: ['测试日志摘录'], mustMatch: [/model-pool-acceptance-node-final\.log/, /keep-alive/] },
  ];
  try {
    window.eval('"use strict";\n' + bundle.text);
    findButton(document, '对话测试案例').click();
    await tick();
    assert.equal(document.querySelectorAll('.case-rail-item').length, 7);
    assert.equal(blobs.length, 9, 'should create 9 PNG blob URLs across C1-C7');
    assert.ok(blobs.every(b => b.type === 'image/png' && b.size > 5000));

    let openedCount = 0;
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

      const shotButtons = [...stage.querySelectorAll('.showcase-shot-btn')];
      assert.equal(shotButtons.length, spec.shots, `${spec.id} should render ${spec.shots} zoomable evidence image(s)`);
      const renderedKinds = [...stage.querySelectorAll('.compare-shot .media-kind-badge')].map(el => el.textContent.trim());
      assert.deepEqual(renderedKinds, spec.kinds, `${spec.id} provenance kinds should be distinct`);

      for (const btn of shotButtons) {
        const img = btn.querySelector('img');
        assert.match(img.getAttribute('src') || '', /^blob:/);
        assert.ok((img.getAttribute('alt') || '').length >= 12, `${spec.id} img alt should describe evidence`);
        btn.click();
        await tick();
        const lightbox = document.querySelector('.showcase-lightbox[role="dialog"][aria-modal="true"]');
        assert.ok(lightbox, `${spec.id} should open modal lightbox`);
        assert.equal(lightbox.querySelector('img')?.getAttribute('src'), img.getAttribute('src'));
        assert.ok(document.querySelector('.showcase-surface-content').inert, 'background should be inert while zoomed');
        findButton(document, '关闭大图').click();
        await tick();
        assert.equal(document.querySelector('.showcase-lightbox'), null, `${spec.id} should close lightbox`);
        assert.equal(document.querySelector('.showcase-surface-content').inert, false);
        openedCount += 1;
      }
    }
    assert.equal(openedCount, 9, 'all 9 evidence images should open and close cleanly');
  } finally {
    window.close();
  }
});
