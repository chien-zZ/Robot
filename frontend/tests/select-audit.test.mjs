import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

test('全前端源码不包含未经过 enhanceSelect 封装的可见原生 select 控件', () => {
  const srcDir = new URL('../src/', import.meta.url);
  const rootDir = new URL('../', import.meta.url);

  for (const name of readdirSync(rootDir).filter(f => f.endsWith('.html'))) {
    const html = readFileSync(new URL(name, rootDir), 'utf8');
    assert.doesNotMatch(html, /<select\b/i, `${name} contains raw <select>`);
  }

  for (const name of readdirSync(srcDir).filter(f => f.endsWith('.js') || f.endsWith('.jsx'))) {
    const code = readFileSync(join(srcDir.pathname.replace(/^\/([A-Za-z]:)/, '$1'), name), 'utf8');
    const creations = (code.match(/el\(\s*['"]select['"]\s*\)|createElement\(\s*['"]select['"]\s*\)|<select\b/gi) || []).length;
    if (creations > 0) {
      const enhanced = (code.match(/enhanceSelect\(/g) || []).length;
      assert.ok(enhanced >= creations, `${name} has ${creations} select(s) but only ${enhanced} enhanceSelect() call(s)`);
    }
  }
});
