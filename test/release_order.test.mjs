// 実装順の並べ替え（§60）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { exclusiveFragIndex, releaseValue, formatFragDate, EXCLUSIVE_RARITIES } from '../js/release_order.js';

const R = (p) => JSON.parse(readFileSync(new URL(`../game_data/${p}`, import.meta.url), 'utf8'));
const chars = R('characters.json'), frags = R('fragments.json');
const card = (k) => Object.values(chars).find((c) => c.card_no === k);

test('§60 実データ: 全キャラに実装順（rel / rel_zk）があり、フラグに実装日がある', () => {
  const v = Object.values(chars);
  assert.equal(v.filter((c) => Number.isFinite(c.rel)).length, v.length);
  assert.equal(v.filter((c) => Number.isFinite(c.rel_zk)).length, v.length);
  assert.ok(Object.values(frags).filter((f) => f.date > 20180000).length > 900);
});

test('§60 専用フラグ: カード番号指定のユニーク・プラチナをキャラに結びつけ、新しい順に並べる', () => {
  const idx = exclusiveFragIndex(chars, frags);
  const gohan = idx.get(String(card('DBL68-03U').id));
  assert.ok(gohan.some((x) => x.name === 'ULTRA!! - 超サイヤ人2 孫悟飯：少年期' && x.rarity === 'platinum'));
  const goku = idx.get(String(card('DBL67-01S').id));
  assert.ok(goku.some((x) => x.name === 'サンキュー　宇宙のみんな！'));
  for (const list of idx.values()) {
    for (const x of list) assert.ok(EXCLUSIVE_RARITIES.includes(x.rarity));
    for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].date >= list[i].date);
  }
  // カード番号タグが「ID＋60000」と一致しないキャラもタグで引ける
  const odd = Object.values(chars).find((c) => (c.tags || []).some((t) => t >= 60000 && t < 70000 && t - 60000 !== c.id));
  assert.ok(odd, '例外キャラが実データにいる前提');
});

test('§60 並べ替えの値: キャラ実装 / ZENKAI覚醒込み / 専用フラグ（無ければ最後）', () => {
  const idx = new Map([['1', [{ id: 9, date: 20261125 }]]]);
  const a = { id: 1, rel: 10, rel_zk: 50 }, b = { id: 2, rel: 20, rel_zk: 20 };
  assert.ok(releaseValue(a, 'char') < releaseValue(b, 'char'));
  assert.ok(releaseValue(a, 'zenkai') > releaseValue(b, 'zenkai'), 'ZENKAI覚醒した古いキャラが前に来る');
  assert.equal(releaseValue(a, 'frag', idx), 20261125);
  assert.equal(releaseValue(b, 'frag', idx), -1);
});

test('§60 日付の表示: 記録開始前のまとめ日付は「以前」', () => {
  assert.equal(formatFragDate(20261125), '2026/11/25');
  assert.equal(formatFragDate(20201118), '2020/11/18以前');
  assert.equal(formatFragDate(20180719), '2018/07/19以前');
  assert.equal(formatFragDate(0), '日付不明');
});
