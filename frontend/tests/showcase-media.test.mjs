import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CASES, FEATURES } from '../src/showcase-data.js';

test('公开图片逐张匹配已审阅的内容，所有演示图都附有图注', () => {
  const assets = JSON.parse(readFileSync(new URL('../src/showcase-assets.json', import.meta.url), 'utf8'));
  const reviewed = {
    accounts: 'cee6e1d30c4d4cb1d8e8c99c6aa6cc5edeeeded57da687cd766930b8d5c416e8',
    reviewPool: '09362d42ea4e7e56e616d81aae0b82a57b17edbe789d6613683aa05d7741dc4b',
    reviewTrace: 'af22343ebb9e5817446f9528bd1713165753c72c9daa140e1ebb45fa40029226',
    action: '46fae9b6f11dfc98b31e956ddd08a1e25a8931b3d5d41776a532c9867c47c56d',
    authorization: '7549f3422a907c9ca5dc3d4bebfca0fe4a1ea9ba358aede2add68762d3a96b5a',
    citation: 'a60ef76d974f4eff4ac08ea378d66b6e08296b72e33a98b0d91142571479cbfe',

    c2WebLive: '1406c99c61fcc66cffd377217fcedef50691842eb92649658dd79d3c2f5c7ca6',
  };
  assert.deepEqual(Object.keys(assets).sort(), Object.keys(reviewed).sort());
  for (const [key, hash] of Object.entries(reviewed)) {
    assert.equal(createHash('sha256').update(Buffer.from(assets[key], 'base64')).digest('hex'), hash);
  }
  const figures = [...FEATURES.map(item => item.media), ...CASES.map(item => item.evidenceSheet?.media)].filter(Boolean);
  assert.equal(figures.length, 8);
  for (const figure of figures) {
    assert.ok(assets[figure.key]);
    assert.equal(figure.kind, '演示截图');
    assert.ok(figure.caption.length >= 16);
  }
});
