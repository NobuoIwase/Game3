// アプリの版と Service Worker のキャッシュ名が揃っているか（§57）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const app = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');

test('§57 APP_VERSION と sw.js の CACHE が一致する', () => {
  const v = app.match(/const APP_VERSION = '([^']+)'/)?.[1];
  const c = sw.match(/const CACHE = 'dbl-frag-opt-([^']+)'/)?.[1];
  assert.ok(v && c);
  assert.equal(v, c);
});

test('§57 Service Worker は HTTP キャッシュを通さずに取り直す', () => {
  assert.match(sw, /cache: 'reload'/, 'インストール時の事前キャッシュ');
  assert.match(sw, /cache: 'no-cache'/, '裏での更新');
});

test('§57 アプリが読み込む js はすべて事前キャッシュに入っている', () => {
  const seen = new Set(), todo = ['app.js'];
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const src = readFileSync(new URL(`../js/${f}`, import.meta.url), 'utf8');
    for (const m of src.matchAll(/from '\.\/([\w.]+\.js)'/g)) todo.push(m[1]);
  }
  for (const f of seen) assert.ok(sw.includes(`'./js/${f}'`), `${f} が PRECACHE にない`);
  assert.ok(seen.has('frag_effects.js'));
});
