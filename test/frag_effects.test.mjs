// フラグメントの効果での絞り込み（§55）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  statsInText, lineEffectKeys, lineValue, fragmentEffects, matchesEffects, effectsScore, EFFECT_GROUPS,
} from '../js/frag_effects.js';

const frags = JSON.parse(readFileSync(new URL('../game_data/fragments.json', import.meta.url), 'utf8'));
const keys = (l) => [...lineEffectKeys(l)].sort();

test('§55 基礎あり／基礎なしは「基礎」で始まるかで分ける', () => {
  assert.deepEqual(keys({ text: '基礎打撃攻撃力', value: 20 }), ['b_strike_atk']);
  assert.deepEqual(keys({ text: '打撃攻撃力', value: 10 }), ['n_strike_atk']);
  assert.deepEqual(keys({ text: '基礎体力', value: 10 }), ['b_hp']);
  assert.deepEqual(keys({ text: '体力最大値', value: 5 }), ['n_hp']);
  assert.deepEqual(keys({ text: '基礎クリティカル', value: 5 }), ['b_critical']);
  assert.deepEqual(keys({ text: '基礎気力回復速度', value: 10 }), ['b_ki']);
});

test('§55 複合表記（打撃・射撃／攻撃・防御／攻撃力・防御力）を全部に分ける', () => {
  assert.deepEqual(keys({ text: '基礎打撃・射撃防御力' }), ['b_blast_def', 'b_strike_def']);
  assert.deepEqual(keys({ text: '打撃・射撃攻撃力' }), ['n_blast_atk', 'n_strike_atk']);
  assert.deepEqual(keys({ text: '打撃攻撃・防御力' }), ['n_strike_atk', 'n_strike_def']);
  assert.deepEqual(keys({ text: '打撃攻撃力・射撃防御力' }), ['n_blast_def', 'n_strike_atk']);
  assert.deepEqual(statsInText('基礎打撃攻撃力・射撃防御力').map((x) => x.base), [true, true], '基礎は・でつながった並びに引き継ぐ');
});

test('§55 体力の回復・被回復量は体力（ステータス）に数えない', () => {
  assert.deepEqual(keys({ text: '体力被回復量', value: 10 }), ['heal_recv']);
  assert.ok(lineEffectKeys({ raw: '自身の体力を20%回復(発動回数1回)' }).has('heal'));
  assert.ok(!lineEffectKeys({ raw: '自身の体力を20%回復(発動回数1回)' }).has('n_hp'));
  assert.ok(lineEffectKeys({ raw: '自身の体力を5%回復 & 気力を30回復' }).has('ki_fx'));
});

test('§55 与ダメージの種類（必殺・究極・打撃/射撃・全般）を分ける', () => {
  assert.deepEqual(keys({ text: '与ダメージ' }), ['dmg']);
  assert.deepEqual(keys({ text: '必殺与ダメージ' }), ['special']);
  assert.deepEqual(keys({ text: '必殺技ダメージ' }), ['special']);
  assert.deepEqual(keys({ text: '究極技ダメージ' }), ['ultimate']);
  assert.deepEqual(keys({ text: '射撃与ダメージ' }), ['dmg_blast']);
  assert.deepEqual(keys({ text: '打撃アーツ与ダメージ' }), ['dmg_strike']);
  assert.deepEqual(keys({ text: '特攻：サイヤ人' }), ['toku']);
  assert.deepEqual(keys({ text: '特防：孫一族' }), ['tokubou']);
  assert.deepEqual(keys({ text: 'ダメージガード' }), ['guard']);
  assert.deepEqual(keys({ text: '被ダメージカット' }), ['cut']);
});

test('§55 条件つき効果（原文）も分類し、「条件つき効果あり」を付ける', () => {
  const k = lineEffectKeys({ raw: '自身の基礎打撃・射撃防御力を3.00% ~ 7.00%ずつアップ' });
  assert.ok(k.has('b_strike_def') && k.has('b_blast_def') && k.has('cond'));
  assert.ok(lineEffectKeys({ raw: '・クリティカル発生率を15％アップ（発動回数2回）' }).has('crit_fx'));
  assert.equal(lineValue({ raw: '自身の基礎打撃・射撃防御力を3.00% ~ 7.00%ずつアップ' }), 7);
  assert.equal(lineValue({ text: '基礎打撃攻撃力', value: 32 }), 32);
});

test('§55 実データ: 固定行の文言はすべてどれかの効果に分類される（自爆ダメージを除く）', () => {
  const un = new Set();
  for (const f of Object.values(frags)) for (const s of f.slots || []) for (const l of s.lines || []) {
    if (l.text && lineEffectKeys(l).size === 0) un.add(l.text);
  }
  assert.deepEqual([...un].filter((t) => t !== '自爆ダメージ'), []);
});

test('§55 AND で絞り込み、効果量の合計で並べられる', () => {
  const goku = Object.values(frags).find((f) => f.name === 'アルティメット孫悟飯への覚醒');
  const e = fragmentEffects(goku);
  assert.equal(e.get('b_strike_atk'), 32);
  assert.ok(matchesEffects(e, ['b_strike_atk', 'b_blast_atk']));
  assert.ok(!matchesEffects(e, ['b_critical']));
  assert.ok(matchesEffects(e, []));
  assert.equal(effectsScore(e, ['b_strike_atk', 'b_blast_atk']), 64);
  const crit = Object.values(frags).filter((f) => fragmentEffects(f).has('b_critical'));
  assert.ok(crit.length > 10, '基礎クリティカルのフラグが見つかる');
});

test('§55 効果キーは重複しない', () => {
  const all = EFFECT_GROUPS.flatMap((g) => g.keys.map(([k]) => k));
  assert.equal(new Set(all).size, all.length);
});
