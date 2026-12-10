// 最適化ロジック（DESIGN.md §4）のテスト。
// 特に §2-5「固定の基礎あり/なし優先ルールを実装しない（必ず ❸ を評価する）」と、
// フラグメントの奪い合い（§4-3）で貪欲法が誤る局面の厳密解を検証する。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  canEquip, statBase, autoAbilityLevel, memberAbilityGroups, abilityCorrections,
  partyAbilityCorrections, zRelationCounts, isTournamentOnly,
  bestForCharacter, optimizeParty, characterDetail, curveStat,
} from '../js/optimizer.js';

const effectMap = JSON.parse(
  readFileSync(new URL('../game_data/effect_map.json', import.meta.url), 'utf8')
);

// v1形式（合計ステ = base_stats）のキャラ
const charaV1 = (id, tags, statOverrides = {}) => ({
  id, name: `キャラ${id}`, tags,
  base_stats: {
    hp: 0, strike_atk: 100_000, blast_atk: 0,
    strike_def: 0, blast_def: 0, critical: 0, ki_recovery: 0,
    ...statOverrides,
  },
});
// v2形式（❶ = stats、取り込みデータ相当）のキャラ
const charaV2 = (id, tags, statOverrides = {}, extra = {}) => ({
  id, name: `キャラ${id}`, tags, element: 'PUR',
  stats: {
    hp: 0, strike_atk: 100_000, blast_atk: 0,
    strike_def: 0, blast_def: 0, critical: 0, ki_recovery: 0,
    ...statOverrides,
  },
  z_ability: [], deploy_z_ability: [], zenkai_ability: [],
  ...extra,
});
const myOf = (slots = 3, extra = {}) => ({
  stars: 7, equip_slots: slots,
  boost: { hp: 0, strike_atk: 0, blast_atk: 0, strike_def: 0, blast_def: 0, critical: 0, ki_recovery: 0 },
  z_ability: [], ll_ability: [], zenkai_ability: [],
  ...extra,
});
const frag = (id, effects, cond = {}) => ({
  id, name: `フラグ${id}`, rarity: '',
  equip_conditions: { require_tags_any: [], require_tags_all: [], ...cond },
  effects,
});

test('canEquip: v2 は equip_char_ids、v1 はタグ条件で判定', () => {
  const c = charaV1(1, [7, 40]);
  assert.equal(canEquip(c, { equip_char_ids: [1, 5] }), true);
  assert.equal(canEquip(c, { equip_char_ids: [5] }), false);
  assert.equal(canEquip(c, frag(1, [], { require_tags_any: [7, 99] })), true);
  assert.equal(canEquip(c, frag(2, [], { require_tags_any: [99] })), false);
  assert.equal(canEquip(c, frag(3, [], { require_tags_all: [7, 99] })), false);
  assert.equal(canEquip(c, frag(4, [])), true, '条件なしは誰でも装備可');
});

test('statBase: v2 は stats を ❶ として、v1 は 合計ステ−ブースト', () => {
  const my = { boost: { strike_atk: 42_080 } };
  const v2 = statBase(charaV2(1, [], { strike_atk: 231_537 }), my, 'strike_atk');
  assert.deepEqual(v2, { base: 231_537, boost: 42_080, total: 273_617 });
  const v1 = statBase(charaV1(1, [], { strike_atk: 273_617 }), my, 'strike_atk');
  assert.deepEqual(v1, { base: 231_537, boost: 42_080, total: 273_617 });
  assert.equal(statBase(charaV2(1, [], { strike_atk: 0 }), my, 'strike_atk'), null, '未入力はnull');
});

test('statBase: 合計ステの実測オーバーライドが理論値より優先される（§1-1）', () => {
  // 取り込み理論値 268,841 でも、実測の合計ステ 273,617 を入れると ❶ = 231,537 になる
  const my = { boost: { strike_atk: 42_080 }, total_override: { strike_atk: 273_617 } };
  const r = statBase(charaV2(1, [], { strike_atk: 268_841 }), my, 'strike_atk');
  assert.deepEqual(r, { base: 231_537, boost: 42_080, total: 273_617 });
});

test('§32 autoAbilityLevel: 実機の星→アビリティレベル対応（0-2:I / 3-5:II / 6-13:III / 14:IV）', () => {
  assert.equal(autoAbilityLevel(0), 1);
  assert.equal(autoAbilityLevel(2), 1);
  assert.equal(autoAbilityLevel(3), 2);
  assert.equal(autoAbilityLevel(5), 2);
  assert.equal(autoAbilityLevel(6), 3);
  assert.equal(autoAbilityLevel(7), 3, '★7 は III（以前は誤って IV を使っていた）');
  assert.equal(autoAbilityLevel(13), 3);
  assert.equal(autoAbilityLevel(14), 4);
});

// クローラ出力相当のZアビリティ定義
const zAbility = (values) => values.map((v, i) => ({
  id: i, name: `Zアビリティ${'IIIIIV'.slice(0, i + 1)}`,
  groups: [{ cond: [[{ tag: 7 }]], effects: [{ text: '基礎打撃攻撃力', value: v }], unresolved: [], raw: '' }],
}));

test('memberAbilityGroups: 星でZアビレベルを自動選択し、my.z_level で上書きできる', () => {
  const character = charaV2(1, [7], {}, { z_ability: zAbility([22, 26, 30, 38]) });
  const auto14 = memberAbilityGroups({ character, my: myOf(3, { stars: 14 }), effectMap });
  assert.equal(auto14.z[0].effects[0].value, 38, '★14 → IV');
  const auto7 = memberAbilityGroups({ character, my: myOf(3, { stars: 7 }), effectMap });
  assert.equal(auto7.z[0].effects[0].value, 30, '★7 → III');
  const auto3 = memberAbilityGroups({ character, my: myOf(3, { stars: 3 }), effectMap });
  assert.equal(auto3.z[0].effects[0].value, 26, '★3 → II');
  const forced = memberAbilityGroups({ character, my: myOf(3, { stars: 7, z_level: 1 }), effectMap });
  assert.equal(forced.z[0].effects[0].value, 22, 'z_level=1 で上書き');
});

test('abilityCorrections v2: Zアビは6体全員、出撃Zアビは発生源も対象もバトル3体のみ', () => {
  const deployAbility = [{
    id: 0, name: '出撃ZアビリティI',
    groups: [{ cond: [], effects: [{ text: '基礎打撃攻撃力', value: 10 }], unresolved: [], raw: '' }],
  }];
  const A = { character: charaV2(1, [7], {}, { z_ability: zAbility([20, 20, 20, 20]), deploy_z_ability: deployAbility }), my: myOf() };
  const B = { character: charaV2(2, [7], {}, { deploy_z_ability: deployAbility }), my: myOf() };
  const C = { character: charaV2(3, [8]), my: myOf() }; // タグ7なし
  // バトル = A, C。B はベンチ
  const ext = abilityCorrections([A, B, C], [1, 3], effectMap);
  assert.equal(ext['1'].z.strike_atk, 20, 'AのZアビ(タグ7)はAに乗る');
  assert.equal(ext['2'].z.strike_atk, 20, 'ベンチのBにもZアビは乗る');
  assert.equal(ext['3'].z.strike_atk, 0, 'タグ不一致のCには乗らない');
  assert.equal(ext['1'].ll.strike_atk, 10, 'Aの出撃Zアビ(バトル)はバトルのAに乗る');
  assert.equal(ext['3'].ll.strike_atk, 10, 'バトルのCにも乗る（条件なし）');
  assert.equal(ext['2'].ll.strike_atk, 0, 'ベンチのBには乗らない');
  // B はベンチなので B の出撃Zアビは発生しない → A の ll は自分の分の10のみ
  assert.equal(ext['1'].ll.strike_atk, 10, 'ベンチBの出撃Zアビは発生源にならない');
});

test('abilityCorrections: 手入力アビリティ（旧形式）も合算される（§1-1）', () => {
  const A = { character: charaV2(1, [7]), my: myOf(3, {
    z_ability: [{ stat: 'strike_atk', base: true, value: 30, condition_tags: [7] }],
  }) };
  const B = { character: charaV2(2, [8]), my: myOf() };
  const ext = abilityCorrections([A, B], [1], effectMap);
  assert.equal(ext['1'].z.strike_atk, 30);
  assert.equal(ext['2'].z.strike_atk, 0, 'タグ7を持たないBには乗らない');
});

test('§30 手入力アビリティは raw=(手入力) で識別できる（UIが取り込みデータと区別するため）', () => {
  const character = charaV2(1, [7], {}, { z_ability: zAbility([22, 26, 30, 38]) });
  const my = myOf(3, { stars: 14, z_ability: [{ stat: 'strike_atk', base: true, value: 30, condition_tags: [7] }] });
  const { z } = memberAbilityGroups({ character, my, effectMap });
  const manual = z.filter((g) => g.raw === '(手入力)');
  const crawled = z.filter((g) => g.raw !== '(手入力)');
  assert.equal(manual.length, 1, '手入力分は1グループ');
  assert.equal(manual[0].effects[0].value, 30);
  assert.equal(crawled.length, 1, '取り込み分と混ざらない');
  assert.equal(crawled[0].effects[0].value, 38, '★14なので取り込み分はIV');
});

test('§2-5: ❷が高いとき、数値の小さい基礎なしが数値の大きい基礎ありに勝つ', () => {
  const member = { character: charaV1(1, []), my: myOf(1) };
  const ext = { z: { strike_atk: 200 }, zenkai: {}, ll: {}, extNonBase: {}, warnings: [] };
  const fragments = {
    10: frag(10, [{ stat: 'strike_atk', base: true, value: 20 }]),
    11: frag(11, [{ stat: 'strike_atk', base: false, value: 10 }]),
  };
  const r = bestForCharacter({
    member, ext, fragmentsById: fragments,
    counts: { 10: 1, 11: 1 }, weights: { strike_atk: 1 }, effectMap,
  });
  assert.deepEqual(r.ids, ['11'], '基礎なし+10%を選ぶべき');
});

test('§2-5 対照: ❷が低ければ同じ2択で基礎ありが勝つ（固定ルールでないことの証明）', () => {
  const member = { character: charaV1(1, []), my: myOf(1) };
  const fragments = {
    10: frag(10, [{ stat: 'strike_atk', base: true, value: 20 }]),
    11: frag(11, [{ stat: 'strike_atk', base: false, value: 10 }]),
  };
  const r = bestForCharacter({
    member, fragmentsById: fragments,
    counts: { 10: 1, 11: 1 }, weights: { strike_atk: 1 }, effectMap,
  });
  assert.deepEqual(r.ids, ['10'], '❷=0 なら基礎あり+20%を選ぶべき');
});

test('bestForCharacter: SLOT4(★7解放)は星が足りないと評価に入らない', () => {
  const slotFrag = (id, s4value) => ({
    id, name: `装備${id}`,
    equip_char_ids: [1],
    slots: [
      { label: 'SLOT 1', star7: false, lines: [{ text: '基礎打撃攻撃力', value: 10 }] },
      { label: 'SLOT 4', star7: true, lines: [{ text: '基礎打撃攻撃力', value: s4value }] },
    ],
  });
  const fragments = { 10: slotFrag(10, 0), 11: slotFrag(11, 50) };
  const pick = (stars) => bestForCharacter({
    member: { character: charaV2(1, []), my: myOf(1, { stars }) },
    fragmentsById: fragments, counts: { 10: 1, 11: 1 },
    weights: { strike_atk: 1 }, effectMap,
  }).ids;
  assert.deepEqual(pick(7), ['11'], '★7ならSLOT4の+50が効く方を選ぶ');
  // ★3では両者同値(+10)になる → どちらを選んでもスコアは同じ。スコアで検証する
  const r3a = bestForCharacter({
    member: { character: charaV2(1, []), my: myOf(1, { stars: 3 }) },
    fragmentsById: { 11: fragments[11] }, counts: { 11: 1 },
    weights: { strike_atk: 1 }, effectMap,
  });
  const r3b = bestForCharacter({
    member: { character: charaV2(1, []), my: myOf(1, { stars: 3 }) },
    fragmentsById: { 10: fragments[10] }, counts: { 10: 1 },
    weights: { strike_atk: 1 }, effectMap,
  });
  assert.ok(Math.abs(r3a.score - r3b.score) < 1e-12, '★3ではSLOT4が無効なので同スコア');
});

test('同一フラグメントは同じキャラに重複装備できない（実機仕様）', () => {
  const member = { character: charaV1(1, []), my: myOf(2) };
  const fragments = { 10: frag(10, [{ stat: 'strike_atk', base: true, value: 10 }]) };
  const r1 = bestForCharacter({
    member, fragmentsById: fragments, counts: { 10: 2 },
    weights: { strike_atk: 1 }, effectMap,
  });
  assert.deepEqual(r1.ids, ['10'], '所持2枚でも同キャラには1枚だけ');
});

test('別のキャラ同士なら同じフラグメントを同時装備できる（所持数の範囲で）', () => {
  const A = { character: charaV1(1, []), my: myOf(1) };
  const B = { character: charaV1(2, []), my: myOf(1) };
  const fragments = { 10: frag(10, [{ stat: 'strike_atk', base: true, value: 50 }]) };
  // 所持2枚 → 両方に装備できる
  const r2 = optimizeParty({
    members: [A, B], battleIds: [1, 2],
    fragmentsById: fragments, counts: { 10: 2 },
    weights: { strike_atk: 1 }, effectMap,
  });
  assert.deepEqual(r2.assignments['1'].ids, ['10']);
  assert.deepEqual(r2.assignments['2'].ids, ['10']);
  // 所持1枚 → どちらか片方だけ（奪い合い）
  const r1 = optimizeParty({
    members: [A, B], battleIds: [1, 2],
    fragmentsById: fragments, counts: { 10: 1 },
    weights: { strike_atk: 1 }, effectMap,
  });
  const equipped = [r1.assignments['1'].ids.length, r1.assignments['2'].ids.length];
  assert.deepEqual(equipped.sort(), [0, 1], '1枚なら1体だけが装備');
});

test('力の大会専用フラグメントは通常の最適化候補から除外される', () => {
  const member = { character: charaV1(1, []), my: myOf(1) };
  const fragments = {
    10: { ...frag(10, [{ stat: 'strike_atk', base: true, value: 100 }]), top: true, name: '【力の大会】強いやつ' },
    11: frag(11, [{ stat: 'strike_atk', base: true, value: 10 }]),
  };
  assert.equal(isTournamentOnly(fragments[10]), true);
  const r = bestForCharacter({
    member, fragmentsById: fragments, counts: { 10: 1, 11: 1 },
    weights: { strike_atk: 1 }, effectMap,
  });
  assert.deepEqual(r.ids, ['11'], '数値が高くても力の大会フラグは選ばれない');
  const r2 = bestForCharacter({
    member, fragmentsById: fragments, counts: { 10: 1, 11: 1 },
    weights: { strike_atk: 1 }, effectMap, includeTournament: true,
  });
  assert.deepEqual(r2.ids, ['10'], 'includeTournament なら候補に入る');
});

test('効果条件付き効果: パーティ編成が条件を満たすときだけ計算に入る', () => {
  const condFrag = {
    id: 20, name: '条件付き', equip_char_ids: [1],
    slots: [{ label: 'SLOT 1', star7: false, lines: [
      { text: '基礎打撃攻撃力', value: 30 },
      { text: '打撃攻撃力', value: 20, cond: [[{ tag: 26 }]], cond_count: 2, cond_exclude_self: false, cond_scope: 'battle', cond_raw: '「タグ：未来」が2人いると、' },
    ] }],
  };
  const member = { character: charaV2(1, [26]), my: myOf(1) };
  const fragments = { 20: condFrag };
  const base = { member, fragmentsById: fragments, counts: { 20: 1 }, weights: { strike_atk: 1 }, effectMap };
  // 文脈なし → 条件効果は入らない（基礎30のみ）
  const rNo = bestForCharacter(base);
  assert.deepEqual(rNo.ids, ['20']);
  // 未来2体の文脈 → 条件効果込みでスコアが上がる
  const ctx2 = { selfId: 1, members: [{ id: 1, tags: [26], element: 'PUR' }, { id: 2, tags: [26], element: 'RED' }] };
  const rYes = bestForCharacter({ ...base, context: ctx2 });
  assert.ok(rYes.score > rNo.score, `条件成立でスコア増: ${rYes.score} > ${rNo.score}`);
  // characterDetail でも同様（conditionalOff に記録される）
  const dNo = characterDetail({ member, fragmentList: [condFrag], effectMap });
  assert.equal(dNo.conditionalOff.length, 1);
  assert.ok(Math.abs(dNo.stats.strike_atk.fragTotal - 30) < 1e-9, '未成立: 基礎30のみ');
  const dYes = characterDetail({ member, fragmentList: [condFrag], effectMap, context: ctx2 });
  assert.equal(dYes.conditionalOff.length, 0);
  assert.ok(dYes.stats.strike_atk.final > dNo.stats.strike_atk.final);
});

test('効果条件: 自身以外の（cond_exclude_self）は自分を数えない', () => {
  const line = { text: '打撃攻撃力', value: 10, cond: [[{ tag: 25 }]], cond_count: 1, cond_exclude_self: true };
  const fragX = { id: 21, name: 'X', equip_char_ids: [1], slots: [{ label: 'SLOT 1', star7: false, lines: [line] }] };
  const member = { character: charaV2(1, [25]), my: myOf(1) };
  const selfOnly = { selfId: 1, members: [{ id: 1, tags: [25], element: 'PUR' }] };
  const withOther = { selfId: 1, members: [{ id: 1, tags: [25], element: 'PUR' }, { id: 2, tags: [25], element: 'RED' }] };
  const d1 = characterDetail({ member, fragmentList: [fragX], effectMap, context: selfOnly });
  assert.equal(d1.conditionalOff.length, 1, '自分しかいない → 未成立');
  const d2 = characterDetail({ member, fragmentList: [fragX], effectMap, context: withOther });
  assert.equal(d2.conditionalOff.length, 0, '他に人造人間がいる → 成立');
});

test('リーダー特殊ルール: リーダーはタグ無視でZアビを送受する（Zのみ・選出時のみ）', () => {
  // A(リーダー, タグ7): Zアビ「タグ7の基礎打撃+30」/ B(タグ8): Zアビ「タグ8の基礎打撃+20」
  const A = { character: charaV2(1, [7], {}, { z_ability: [{ id: 0, name: 'ZアビリティI', groups: [{ cond: [[{ tag: 7 }]], effects: [{ text: '基礎打撃攻撃力', value: 30 }], unresolved: [], raw: '' }] }] }), my: myOf() };
  const B = { character: charaV2(2, [8], {}, { z_ability: [{ id: 0, name: 'ZアビリティI', groups: [{ cond: [[{ tag: 8 }]], effects: [{ text: '基礎打撃攻撃力', value: 20 }], unresolved: [], raw: '' }] }] }), my: myOf() };
  // リーダーなし: タグ不一致なので相互に乗らない
  const plain = abilityCorrections([A, B], [1, 2], effectMap);
  assert.equal(plain['1'].z.strike_atk, 30, 'A自身の30のみ');
  assert.equal(plain['2'].z.strike_atk, 20, 'B自身の20のみ');
  // Aをリーダーに: Aは Bの20 をタグ無視で受け、Aの30 はBにタグ無視で乗る
  const led = abilityCorrections([A, B], [1, 2], effectMap, { leaderId: 1 });
  assert.equal(led['1'].z.strike_atk, 50, 'リーダーは他キャラのZアビを全て受ける');
  assert.equal(led['2'].z.strike_atk, 50, 'リーダーのZアビは選出キャラ全員に乗る');
  // リーダーが選出（バトルメンバー）でなければ発動しない
  const bench = abilityCorrections([A, B], [2], effectMap, { leaderId: 1 });
  assert.equal(bench['2'].z.strike_atk, 20, '非選出リーダーは特殊ルールなし');
});

test('リーダー特殊ルール: ZENKAIアビリティは対象外', () => {
  const A = { character: charaV2(1, [7], {}, { zenkai_ability: [{ id: 0, name: 'ZENKAIアビリティI', groups: [{ cond: [[{ tag: 7 }]], effects: [{ text: '基礎打撃攻撃力', value: 25 }], unresolved: [], raw: '' }] }] }), my: myOf() };
  const B = { character: charaV2(2, [8]), my: myOf() };
  const led = abilityCorrections([A, B], [1, 2], effectMap, { leaderId: 1 });
  assert.equal(led['2'].zenkai.strike_atk, 0, 'ZENKAIアビはタグ無視で配られない');
  assert.equal(led['1'].zenkai.strike_atk, 25, '自身には通常条件で乗る');
});

test('partyAbilityCorrections: プラウドはチーム内で完結する（チーム跨ぎの補正なし）', () => {
  const mk = (id, tags, z) => ({
    character: charaV2(id, tags, {}, { z_ability: [{ id: 0, name: 'ZアビリティI', groups: [{ cond: [], effects: [{ text: '基礎打撃攻撃力', value: z }], unresolved: [], raw: '' }] }] }),
    my: myOf(),
  });
  const members = [mk(1, [7], 10), mk(2, [7], 10), mk(3, [7], 10), mk(4, [7], 40), mk(5, [7], 40), mk(6, [7], 40)];
  const ext = partyAbilityCorrections({
    members, battleIds: [1, 2, 3, 4, 5, 6],
    teams: [[1, 2, 3], [4, 5, 6]], effectMap,
  });
  assert.equal(ext['1'].z.strike_atk, 30, 'チーム1: 10×3体のみ');
  assert.equal(ext['4'].z.strike_atk, 120, 'チーム2: 40×3体のみ');
});

test('zRelationCounts: 条件に一致する(発生源×種別)を数える。出撃Zは数えない', () => {
  const A = { character: charaV2(1, [7], {}, {
    z_ability: [{ id: 0, name: 'ZアビリティI', groups: [{ cond: [[{ tag: 7 }]], effects: [{ text: '基礎打撃攻撃力', value: 30 }], unresolved: [], raw: '' }] }],
    zenkai_ability: [{ id: 0, name: 'ZENKAIアビリティI', groups: [{ cond: [[{ tag: 7 }]], effects: [{ text: '基礎打撃攻撃力', value: 20 }], unresolved: [], raw: '' }] }],
    deploy_z_ability: [{ id: 0, name: '出撃ZアビリティI', groups: [{ cond: [], effects: [{ text: '基礎打撃攻撃力', value: 3 }], unresolved: [], raw: '' }] }],
  }), my: myOf() };
  const B = { character: charaV2(2, [7], {}, { z_ability: [{ id: 0, name: 'ZアビリティI', groups: [{ cond: [[{ tag: 8 }]], effects: [{ text: '基礎打撃攻撃力', value: 20 }], unresolved: [], raw: '' }] }] }), my: myOf() };
  const rel = zRelationCounts([A, B], effectMap);
  // A(タグ7): AのZ(タグ7)◯ + AのZENKAI(タグ7)◯ + BのZ(タグ8)× = 2（出撃Zは数えない）
  assert.equal(rel['1'], 2);
  // B(タグ7): AのZ◯ + AのZENKAI◯ = 2
  assert.equal(rel['2'], 2);
});

test('zRelationCounts §23: ◎×Nはリーダーでも属性一致だけでも増えない（条件の完全一致のみ）', () => {
  // 実機確認: リーダーのタグ無視は選出時のみで編成画面の◎×Nには影響しない。
  // ZENKAI「属性∧タグ」条件は属性だけ合っても◎は付かない（同名別バリアント取り違えに注意 — §23）
  const zOf = (tag, value) => [{ id: 0, name: 'ZアビリティI', groups: [{ cond: [[{ tag }]], effects: [{ text: '基礎打撃攻撃力', value }], unresolved: [], raw: '' }] }];
  const zkYelAnd42 = [{ id: 0, name: 'ZENKAIアビリティI', groups: [{ cond: [[{ tag: 15001, name: 'YEL' }, { tag: 42 }]], effects: [{ text: '基礎打撃攻撃力', value: 35 }], unresolved: [], raw: '' }] }];
  const L = { character: { ...charaV2(1, [8], {}, { z_ability: zOf(8, 30) }), element: 'GRN' }, my: myOf() }; // 1枠目(リーダー相当)
  const S = { character: { ...charaV2(2, [42, 15001], {}, { zenkai_ability: zkYelAnd42 }), element: 'YEL' }, my: myOf() };
  const T = { character: { ...charaV2(3, [7, 15001], {}), element: 'YEL' }, my: myOf() }; // YELだがタグ42なし
  const rel = zRelationCounts([L, S, T], effectMap);
  assert.equal(rel['2'], 1, 'S: 自分のZENKAI(YEL∧42完全一致)のみ。LのZ(タグ8)はタグ不一致で付かない');
  assert.equal(rel['3'], 0, 'T: 属性YELだけではZENKAIの◎は付かない。リーダーLのZも付かない');
});

test('parseEquipConditionText: 装備条件テキストをDNFのタグ条件に解析する', async () => {
  const { parseEquipConditionText } = await import('../tools/crawl_dblegends.mjs');
  const map = { '神の気': 40, '射撃タイプ': 13003, '防御タイプ': 13001, 'Z 魔人ブウ編': 20010 };
  assert.deepEqual(parseEquipConditionText('神の気', map), [[{ tag: 40, name: '神の気' }]]);
  assert.deepEqual(
    parseEquipConditionText('神の気 AND 射撃タイプ OR 神の気 AND 防御タイプ', map),
    [[{ tag: 40, name: '神の気' }, { tag: 13003, name: '射撃タイプ' }],
     [{ tag: 40, name: '神の気' }, { tag: 13001, name: '防御タイプ' }]]);
  // 全角表記はNFKCで解決（Ｚ→Z、全角スペース→半角）
  assert.deepEqual(parseEquipConditionText('Ｚ 魔人ブウ編', map), [[{ tag: 20010, name: 'Ｚ 魔人ブウ編' }]]);
  assert.equal(parseEquipConditionText('未知のタグ名 AND 神の気', map), null, '1つでも未解決なら null');
  assert.equal(parseEquipConditionText('', map), null);
});

test('§25 擬似ステータス: 体力被回復量を評価に組み込む（+1% = 重み×1,000点）', () => {
  const member = { character: charaV1(1, [], { strike_def: 150_000 }), my: myOf(1) };
  const healFrag = {
    id: 800, name: '回復フラグ', rarity: '', equip_conditions: {},
    slots: [{ label: 'SLOT 1', star7: false, lines: [{ text: '体力被回復量', value: 20 }] }],
  };
  const defFrag = frag(801, [{ stat: 'strike_def', base: true, value: 10 }]); // Δ = 0.01×150000×10 = 15,000点
  const pick = (healW) => bestForCharacter({
    member, fragmentsById: { 800: healFrag, 801: defFrag }, counts: { 800: 1, 801: 1 },
    weights: { strike_def: 1, heal_received: healW }, effectMap,
  }).ids;
  assert.deepEqual(pick(1), ['800'], '重み1: 被回復20% = 20,000点 > 防御+10%の15,000点');
  assert.deepEqual(pick(0.3), ['801'], '重み0.3: 被回復20% = 6,000点 < 15,000点 → 防御優先');
  // characterDetail にも擬似ステとして載る（仮想❶=100000 × (1+20/100)）
  const d = characterDetail({ member, fragmentList: [healFrag], effectMap: effectMap });
  assert.equal(d.stats.heal_received.final, 120000);
});

test('§25: アビリティの体力被回復量は警告なしで extNonBase に流れる', () => {
  const A = { character: charaV2(1, [7], {}, { z_ability: [{ id: 0, name: 'ZアビリティI',
    groups: [{ cond: [], effects: [{ text: '体力被回復量', value: 17 }], unresolved: [], raw: '' }] }] }), my: myOf() };
  const corr = abilityCorrections([A], [1], effectMap);
  assert.equal(corr['1'].extNonBase.heal_received, 17);
  assert.equal(corr['1'].warnings.length, 0, '擬似ステは未検証形式の警告を出さない');
});

test('canEquip §24: 変身後タグ持ちキャラは装備条件を変身前タグで再判定する', () => {
  // GB相当: サイトの equip_char_ids には載っている(区別なし)が、神の気(40)は変身後タグ
  const gbLike = { id: 648, tags: [7, 26, 52], transform_tags: [40] };
  const normal40 = { id: 900, tags: [40] }; // 変身なしで神の気を持つキャラ
  const fragKamiEquip = { id: 10, equip_char_ids: [648, 900], equip_cond: [[{ tag: 40, name: '神の気' }]] };
  const fragKamiOrMirai = { id: 11, equip_char_ids: [648, 900], equip_cond: [[{ tag: 40 }], [{ tag: 26 }]] }; // 神の気 OR 未来
  const fragNoCond = { id: 12, equip_char_ids: [648, 900] }; // 条件未解析 → 従来どおりリスト通り
  assert.equal(canEquip(gbLike, fragKamiEquip), false, '神の気は変身後のみ → 装備不可');
  assert.equal(canEquip(normal40, fragKamiEquip), true, '通常キャラはリスト通り装備可');
  assert.equal(canEquip(gbLike, fragKamiOrMirai), true, '未来(26)側のOR条件で装備可');
  assert.equal(canEquip(gbLike, fragNoCond), true, '条件未解析のフラグは従来どおり');
});

test('未知の効果を持つフラグメントは計算から除外しつつ unknown で報告する', () => {
  const member = { character: charaV1(1, []), my: myOf(1) };
  const fragments = {
    10: frag(10, [{ text: '会心威力', value: 50 }]),
    11: frag(11, [{ stat: 'strike_atk', base: true, value: 10 }]),
  };
  const r = bestForCharacter({
    member, fragmentsById: fragments, counts: { 10: 1, 11: 1 },
    weights: { strike_atk: 1 }, effectMap,
  });
  assert.deepEqual(r.ids, ['11']);
  assert.equal(r.unknown.length, 1);
});

test('optimizeParty: 奪い合いで貪欲法が誤る局面の厳密解（§4-3）', () => {
  const A = { character: charaV1(1, [7]), my: myOf(1) };
  const B = { character: charaV1(2, []), my: myOf(1) };
  const fragments = {
    100: frag(100, [{ stat: 'strike_atk', base: true, value: 50 }]),
    101: frag(101, [{ stat: 'strike_atk', base: true, value: 45 }], { require_tags_any: [7] }),
  };
  const r = optimizeParty({
    members: [A, B], battleIds: [1, 2],
    fragmentsById: fragments, counts: { 100: 1, 101: 1 },
    weights: { strike_atk: 1 }, effectMap,
  });
  assert.equal(r.exact, true);
  assert.deepEqual(r.assignments['1'].ids, ['101'], 'A は代替の101を装備');
  assert.deepEqual(r.assignments['2'].ids, ['100'], 'B が100を装備');
  // スコアは重み付き❸の絶対値: A=100000×1.45 + B=100000×1.50 = 295,000
  assert.ok(Math.abs(r.totalScore - 295_000) < 1e-6, `total=${r.totalScore}`);
});

test('characterDetail: §2-4 ケース(2) を v2 データ形式のフルパイプラインで再現', () => {
  const member = {
    character: charaV2(1, [], { strike_atk: 231_537 }),
    my: { ...myOf(3), boost: { ...myOf().boost, strike_atk: 42_080 } },
  };
  const ext = { z: { strike_atk: 149 }, zenkai: {}, ll: { strike_atk: 30 }, extNonBase: {} };
  const fragList = [{
    id: 1, name: 'テスト装備',
    slots: [
      { label: 'SLOT 1', star7: false, lines: [{ text: '基礎打撃攻撃力', value: 60, value_min: 30 }] },
      { label: 'SLOT 2', star7: false, lines: [{ text: '打撃攻撃力', value: 30 }] },
    ],
  }];
  const { stats, unknown } = characterDetail({ member, ext, fragmentList: fragList, effectMap });
  assert.equal(unknown.length, 0);
  const s = stats.strike_atk;
  assert.equal(s.corr, 239);
  assert.ok(Math.abs(s.final - 1_075_087.56) < 0.005, `❸=${s.final}`);
  assert.equal(Math.round(s.corr5), 364);
  assert.equal(Math.round(s.fragTotal), 167);
});

test('partyAbilityCorrections: 空チームがあっても leaders の添字対応が保たれる', () => {
  const mk = (id, tags, cond) => ({
    character: charaV2(id, tags, {}, { z_ability: [{ id: 0, name: 'ZアビリティI', groups: [{ cond, effects: [{ text: '基礎打撃攻撃力', value: 50 }], unresolved: [], raw: '' }] }] }),
    my: myOf(),
  });
  // チーム1は空。チーム2の5番（タグ9のZアビ＝誰にも一致しない）をリーダー指定
  const members = [mk(4, [7], [[{ tag: 7 }]]), mk(5, [8], [[{ tag: 9 }]]), mk(6, [7], [[{ tag: 7 }]])];
  const ext = partyAbilityCorrections({
    members, battleIds: [4, 5, 6],
    teams: [[], [4, 5, 6]],
    leaders: [null, 5],
    effectMap,
  });
  // リーダー5の特殊ルール: 5のZアビ(タグ9条件・本来誰にも乗らない)がタグ無視で4/6に乗る
  assert.equal(ext['4'].z.strike_atk, 150, '4: 自分の50 + 6の50(タグ7一致) + リーダー5の50(タグ無視)');
  assert.equal(ext['6'].z.strike_atk, 150, '6: 自分の50 + 4の50(タグ7一致) + リーダー5の50(タグ無視)');
  // リーダー5自身は他キャラのZアビをタグ無視で受ける（4と6の50×2。自身のタグ9条件は自分に不一致のまま）
  assert.equal(ext['5'].z.strike_atk, 100, '5: 4と6のZアビをタグ無視で受ける');
});

test('partyAbilityCorrections: leaders 指定で null はリーダー無し（先頭フォールバックしない）', () => {
  const mk = (id, tags, cond) => ({
    character: charaV2(id, tags, {}, { z_ability: [{ id: 0, name: 'ZアビリティI', groups: [{ cond, effects: [{ text: '基礎打撃攻撃力', value: 50 }], unresolved: [], raw: '' }] }] }),
    my: myOf(),
  });
  const members = [mk(1, [7], [[{ tag: 9 }]]), mk(2, [8], [[{ tag: 8 }]])];
  const ext = partyAbilityCorrections({
    members, battleIds: [1, 2], teams: [[1, 2]], leaders: [null], effectMap,
  });
  assert.equal(ext['2'].z.strike_atk, 50, 'リーダー無し: 1のZアビ(タグ9)は2に乗らない');
  assert.equal(ext['1'].z.strike_atk, 0, 'リーダー無し: タグ無視の受け取りも発生しない');
});

test('§29 scoreZenkaiCandidates: 全候補を恩恵降順で返し、pickZenkaiMembers はその上位3体', async () => {
  const { scoreZenkaiCandidates, pickZenkaiMembers } = await import('../js/optimizer.js');
  const zAb = (tag, value) => [{ id: 0, name: 'ZアビリティI', groups: [{ cond: [[{ tag }]], effects: [{ text: '基礎打撃攻撃力', value }], unresolved: [], raw: '' }] }];
  const battleMembers = [
    { character: charaV2(1, [7]), my: myOf() },
    { character: charaV2(2, [7]), my: myOf() },
    { character: charaV2(3, [7]), my: myOf() },
  ];
  const candidates = [10, 11, 12, 13].map((id, i) => ({
    character: charaV2(id, [99], {}, { z_ability: zAb(7, (i + 1) * 10) }), my: myOf(),
  }));
  // タグが誰にも一致せず、リーダー指定も無いので恩恵ゼロ → 一覧に出ない
  candidates.push({ character: charaV2(14, [99], {}, { z_ability: zAb(777, 99) }), my: myOf() });
  const p = { battleMembers, candidates, weights: { strike_atk: 1 }, weightsById: {}, effectMap, leaderId: null };
  const all = scoreZenkaiCandidates(p);
  assert.equal(all.length, 4, '恩恵ゼロの候補は含まない');
  assert.deepEqual(all.map((x) => String(x.id)), ['13', '12', '11', '10'], '恩恵降順');
  for (let i = 1; i < all.length; i++) assert.ok(all[i - 1].delta >= all[i].delta);
  assert.deepEqual(pickZenkaiMembers(p), all.slice(0, 3), 'pick は score の上位3体そのもの');
});

test('pickZenkaiMembers: 条件一致するアビ持ちだけが選ばれ、恩恵順に並ぶ', async () => {
  const { pickZenkaiMembers } = await import('../js/optimizer.js');
  const zAb = (tag, value) => [{ id: 0, name: 'ZアビリティI', groups: [{ cond: [[{ tag }]], effects: [{ text: '基礎打撃攻撃力', value }], unresolved: [], raw: '' }] }];
  const battleMembers = [
    { character: charaV2(1, [7]), my: myOf() },
    { character: charaV2(2, [7]), my: myOf() },
    { character: charaV2(3, [8]), my: myOf() },
  ];
  const candidates = [
    // タグ7に+30 → バトル2体に乗る（恩恵大）
    { character: charaV2(10, [99], {}, { z_ability: zAb(7, 30) }), my: myOf() },
    // タグ8に+50 → バトル1体に乗る
    { character: charaV2(11, [99], {}, { z_ability: zAb(8, 50) }), my: myOf() },
    // タグ777（誰にも一致しない）→ 恩恵ゼロで選ばれない
    { character: charaV2(12, [99], {}, { z_ability: zAb(777, 99) }), my: myOf() },
    // アビ無し → 選ばれない
    { character: charaV2(13, [99]), my: myOf() },
  ];
  const picks = pickZenkaiMembers({
    battleMembers, candidates, weights: { strike_atk: 1 }, effectMap,
  });
  assert.deepEqual(picks.map((p) => p.id), [10, 11], '恩恵のある2体だけが恩恵順で選ばれる');
  // 10 の恩恵: 30% × 2体 × 100000 × 0.01 = 60000 / 11: 50% × 1体 × 0.01×100000 = 50000
  assert.ok(picks[0].delta > picks[1].delta);
});

test('pickZenkaiMembers: リーダーはタグ無視でZアビを受けるため無関係タグでも恩恵になる', async () => {
  const { pickZenkaiMembers } = await import('../js/optimizer.js');
  const zAb = (tag, value) => [{ id: 0, name: 'ZアビリティI', groups: [{ cond: [[{ tag }]], effects: [{ text: '基礎打撃攻撃力', value }], unresolved: [], raw: '' }] }];
  const battleMembers = [{ character: charaV2(1, [7]), my: myOf() }];
  const candidates = [{ character: charaV2(10, [99], {}, { z_ability: zAb(777, 40) }), my: myOf() }];
  const none = pickZenkaiMembers({ battleMembers, candidates, weights: { strike_atk: 1 }, effectMap });
  assert.equal(none.length, 0, 'リーダー無しでは恩恵ゼロ');
  const withLeader = pickZenkaiMembers({ battleMembers, candidates, weights: { strike_atk: 1 }, effectMap, leaderId: 1 });
  assert.equal(withLeader.length, 1, 'リーダー指定でタグ無視の受け取りが恩恵になる');
});

test('optimizeParty: weightsById でキャラごとに別の重みで組める（タイプ別特化）', () => {
  // フラグA=打撃+20% / フラグB=射撃+20%。どちらも両キャラ装備可・所持十分
  const frags = {
    900: { id: 900, name: '打撃フラグ', rarity: '', equip_conditions: {}, effects: [{ stat: 'strike_atk', base: true, value: 20 }] },
    901: { id: 901, name: '射撃フラグ', rarity: '', equip_conditions: {}, effects: [{ stat: 'blast_atk', base: true, value: 20 }] },
  };
  const members = [
    { character: charaV2(1, [7], { blast_atk: 100_000 }), my: myOf(1) }, // 射撃で組むキャラ
    { character: charaV2(2, [7], { blast_atk: 100_000 }), my: myOf(1) }, // 打撃で組むキャラ(上書き)
  ];
  const r = optimizeParty({
    members, battleIds: [1, 2],
    fragmentsById: frags, counts: { 900: 6, 901: 6 },
    weights: { blast_atk: 1 },
    weightsById: { 2: { strike_atk: 1 } },
    effectMap, targets: 'battle',
  });
  assert.deepEqual(r.assignments['1'].ids, ['901'], 'キャラ1はパーティ目標(射撃)で組む');
  assert.deepEqual(r.assignments['2'].ids, ['900'], 'キャラ2は上書き重み(打撃)で組む');
});

test('覚醒前後の同一種フラグは同じキャラに同時装備できない', async () => {
  const { fragSpecies, fragsConflict } = await import('../js/optimizer.js');
  const base = { ...frag(100, [{ stat: 'strike_atk', base: true, value: 20 }]), icon: '/assets/equips/EqIco_100.webp', rarity: 'gold' };
  const awak = { ...frag(50100, [{ stat: 'strike_atk', base: true, value: 25 }]), icon: '/assets/equips/EqIco_100.webp', rarity: 'awakenedgold' };
  const other = { ...frag(200, [{ stat: 'strike_atk', base: true, value: 5 }]), icon: '/assets/equips/EqIco_200.webp', rarity: 'gold' };
  assert.equal(fragSpecies(base), '100');
  assert.equal(fragSpecies(awak), '100');
  assert.equal(fragsConflict(base, awak), true);
  assert.equal(fragsConflict(base, other), false);
  const member = { character: charaV1(1, []), my: myOf(2) }; // 2枠
  const r = bestForCharacter({
    member, fragmentsById: { 100: base, 50100: awak, 200: other },
    counts: { 100: 6, 50100: 6, 200: 6 },
    weights: { strike_atk: 1 }, effectMap,
  });
  // ベース+覚醒(20+25)は選べない → 覚醒25 + 別種5 が最適
  assert.deepEqual([...r.ids].sort(), ['200', '50100']);
});

test('力の大会版と通常版（どちらも非覚醒・同一種）は排他にならない', async () => {
  const { fragsConflict } = await import('../js/optimizer.js');
  const base = { id: 100, icon: '/assets/equips/EqIco_100.webp', rarity: 'gold' };
  const top = { id: 70100, icon: '/assets/equips/EqIco_100.webp', rarity: 'gold', top: true };
  assert.equal(fragsConflict(base, top), false, '覚醒/非覚醒の違いが無ければ共存できる');
});

test('avoidUnmetCond: 条件未達の効果を持つフラグは候補から除外できる', () => {
  const condFrag = {
    id: 300, name: '条件付き', rarity: 'gold', equip_conditions: {},
    slots: [
      { label: 'SLOT 1', star7: false, lines: [{ text: '基礎打撃攻撃力', value: 30 }] },
      { label: 'SLOT 2', star7: false, lines: [{ text: '打撃攻撃力', value: 10, cond: [[{ tag: 777 }]], cond_count: 1, cond_exclude_self: false, cond_scope: 'battle', cond_raw: '' }] },
    ],
  };
  const plain = frag(301, [{ stat: 'strike_atk', base: true, value: 8 }]);
  const member = { character: charaV2(1, [7]), my: myOf(1) };
  const context = { selfId: 1, self: { id: 1, tags: [7] }, members: [{ id: 1, tags: [7] }] }; // タグ777は誰も持たない
  const pick = (avoid) => bestForCharacter({
    member, fragmentsById: { 300: condFrag, 301: plain },
    counts: { 300: 6, 301: 6 }, weights: { strike_atk: 1 },
    effectMap, context, avoidUnmetCond: avoid,
  }).ids;
  assert.deepEqual(pick(true), ['301'], '未達条件持ちの300を避けて301を選ぶ');
  assert.deepEqual(pick(false), ['300'], '許可すれば無条件分(+30)の高い300を選ぶ');
});

test('unmetPenalty: 未達条件行1つにつき減点し、僅差なら全発動フラグが勝つ', () => {
  // A: 無条件+20% + 未達の条件行1つ / B: 無条件+19.5%（全発動）
  // 減点なし → A(20 > 19.5)。0.95減点 → A=20×0.95=19 < 19.5 で B が勝つ
  const condFrag = {
    id: 310, name: '未達持ち', rarity: 'gold', equip_conditions: {},
    slots: [
      { label: 'SLOT 1', star7: false, lines: [{ text: '基礎打撃攻撃力', value: 20 }] },
      { label: 'SLOT 2', star7: false, lines: [{ text: '打撃攻撃力', value: 10, cond: [[{ tag: 777 }]], cond_count: 1, cond_exclude_self: false, cond_scope: 'battle', cond_raw: '' }] },
    ],
  };
  const clean = frag(311, [{ stat: 'strike_atk', base: true, value: 19.5 }]);
  const member = { character: charaV2(1, [7]), my: myOf(1) };
  const context = { selfId: 1, self: { id: 1, tags: [7] }, members: [{ id: 1, tags: [7] }] }; // タグ777は誰も持たない
  const pick = (unmetPenalty) => bestForCharacter({
    member, fragmentsById: { 310: condFrag, 311: clean },
    counts: { 310: 6, 311: 6 }, weights: { strike_atk: 1 },
    effectMap, context, unmetPenalty,
  }).ids;
  assert.deepEqual(pick(undefined), ['310'], '減点なしでは素点の高い未達持ちAを選ぶ');
  assert.deepEqual(pick(0.95), ['311'], '5%減点で僅差が逆転し全発動のBを選ぶ');
  // 明確に強いフラグは減点しても残る（+20% は +15% 相当の全発動より減点後も上）
  const strong = frag(312, [{ stat: 'strike_atk', base: true, value: 15 }]);
  const r2 = bestForCharacter({
    member, fragmentsById: { 310: condFrag, 312: strong },
    counts: { 310: 6, 312: 6 }, weights: { strike_atk: 1 },
    effectMap, context, unmetPenalty: 0.95,
  });
  assert.deepEqual(r2.ids, ['310'], '明確に強い未達持ちは減点後も選ばれる');
});

test('スコアは絶対値: 多ステ重みで比率の安いステ（クリティカル等）を過大評価しない', () => {
  // 打撃25万・クリ2千のキャラ。相対スコアなら クリ+30% (0.30) > 打撃+10% (0.10) で
  // クリ側を選んでしまうが、絶対値では 打撃+25,000 >> クリ+600 で打撃側を選ぶべき
  const member = { character: charaV1(1, [], { strike_atk: 250_000, critical: 2_000 }), my: myOf(1) };
  const fragments = {
    10: frag(10, [{ stat: 'strike_atk', base: true, value: 10 }]),
    11: frag(11, [{ stat: 'critical', base: true, value: 30 }]),
  };
  const r = bestForCharacter({
    member, fragmentsById: fragments, counts: { 10: 1, 11: 1 },
    weights: { strike_atk: 1, critical: 1 }, effectMap,
  });
  assert.deepEqual(r.ids, ['10'], '絶対値で大きい打撃+10%を選ぶ');
});

test('絶対値スコア: 桁補正済みの特化重みでは体力フラグが攻撃フラグを乗っ取らない', () => {
  // 打撃特化(総合重視)相当の桁補正済み重み（strike 1 / hp 0.07）。
  // 補正前の重み(hp 0.5)では 0.5×1.6M×7% > 1×215K×18% で体力側が選ばれてしまう
  const member = { character: charaV1(1, [], { strike_atk: 215_217, hp: 1_626_929 }), my: myOf(1) };
  const fragments = {
    10: frag(10, [{ stat: 'strike_atk', base: true, value: 18 }]),
    11: frag(11, [{ stat: 'hp', base: true, value: 7 }]),
  };
  const r = bestForCharacter({
    member, fragmentsById: fragments, counts: { 10: 1, 11: 1 },
    weights: { strike_atk: 1, hp: 0.07 }, effectMap,
  });
  assert.deepEqual(r.ids, ['10'], '打撃+18%を選ぶ（体力+7%に乗っ取られない）');
});

test('奪い合い×weightsById: ❸₀正規化でHP特化キャラが複合フラグを一方的に奪わない', () => {
  const A = { character: charaV1(1, [], { strike_atk: 215_217, hp: 1_626_929 }), my: myOf(1) };
  const B = { character: charaV1(2, [], { strike_atk: 215_217, hp: 1_626_929 }), my: myOf(1) };
  const fragments = {
    100: frag(100, [{ stat: 'strike_atk', base: true, value: 38 }, { stat: 'hp', base: true, value: 8 }]),
    101: frag(101, [{ stat: 'strike_atk', base: true, value: 18 }]),
  };
  const r = optimizeParty({
    members: [A, B], battleIds: [1, 2],
    fragmentsById: fragments, counts: { 100: 1, 101: 6 },
    weights: { strike_atk: 1 },
    weightsById: { 2: { hp: 1 } }, // Bは体力特化指定
    effectMap, targets: 'battle',
  });
  assert.equal(r.contended, true);
  // 複合フラグの主効果は打撃+38% → 相対改善の大きい打撃特化のAが取るべき
  assert.deepEqual(r.assignments['1'].ids, ['100'], '打撃特化のAが複合フラグを取る');
});

test('補正%重視: ❶で正規化した重みなら+1%はどのステでも等価になる', () => {
  // 総合強化重視プリセットの実装パターン: w[s] = 100000/❶[s]
  const member = { character: charaV1(1, [], { strike_atk: 215_217, hp: 1_626_929 }), my: myOf(1) };
  const weights = { strike_atk: 100000 / 215_217, hp: 100000 / 1_626_929 };
  const fragments = {
    10: frag(10, [{ stat: 'strike_atk', base: true, value: 18 }]),
    11: frag(11, [{ stat: 'hp', base: true, value: 7 }]),
  };
  const r = bestForCharacter({
    member, fragmentsById: fragments, counts: { 10: 1, 11: 1 }, weights, effectMap,
  });
  assert.deepEqual(r.ids, ['10'], '%が大きい打撃+18%を選ぶ（絶対値の大きい体力+7%に負けない）');
});

// §36: ゼンカイ枠の「行き渡らせる」選び方。
// 合計最大化は誰が受け取るかを問わないので、条件がよく噛み合う1体に集中しうる。
test('§36 balance: 合計を少し落としても一番伸びないキャラを底上げする', async () => {
  const { pickZenkaiMembers } = await import('../js/optimizer.js');
  const zAb = (tag, value) => [{ id: 0, name: 'ZアビリティI', groups: [{ cond: [[{ tag }]], effects: [{ text: '基礎打撃攻撃力', value }], unresolved: [], raw: '' }] }];
  // バトル3体: 1と2はタグ7、3はタグ8（=3を伸ばせる候補は限られる）
  const battleMembers = [
    { character: charaV2(1, [7]), my: myOf() },
    { character: charaV2(2, [7]), my: myOf() },
    { character: charaV2(3, [8]), my: myOf() },
  ];
  // タグ7を大きく伸ばす候補が多数、タグ8を伸ばす候補は控えめに1体だけ
  const candidates = [
    ...[10, 11, 12, 13].map((id) => ({ character: charaV2(id, [99], {}, { z_ability: zAb(7, 40) }), my: myOf() })),
    { character: charaV2(20, [99], {}, { z_ability: zAb(8, 25) }), my: myOf() },
  ];
  const p = { battleMembers, candidates, weights: { strike_atk: 1 }, weightsById: {}, effectMap, leaderId: null };

  const total = pickZenkaiMembers(p).map((x) => String(x.id));
  assert.ok(!total.includes('20'), '合計最大化はタグ8の候補を選ばない（1・2に集中）');

  const bal = pickZenkaiMembers({ ...p, balance: true }).map((x) => String(x.id));
  assert.ok(bal.includes('20'), 'バランスは「3」を伸ばせる唯一の候補を必ず拾う');
  assert.equal(bal.length, 3);
  assert.equal(new Set(bal).size, 3, '同じキャラを重複して選ばない');
});

// §36: 誰も伸ばせない（恩恵ゼロ）の場合でも落ちないこと
test('§36 balance: 候補が少ない・恩恵ゼロでも安全に返す', async () => {
  const { pickZenkaiMembers } = await import('../js/optimizer.js');
  const battleMembers = [{ character: charaV2(1, [7]), my: myOf() }];
  const p = { battleMembers, candidates: [], weights: { strike_atk: 1 }, effectMap, leaderId: null };
  assert.deepEqual(pickZenkaiMembers({ ...p, balance: true }), []);
  const few = [{ character: charaV2(10, [99]), my: myOf() }];
  const r = pickZenkaiMembers({ ...p, candidates: few, balance: true });
  assert.ok(Array.isArray(r) && r.length <= 3);
});

// §36-6: 偏りの原因は「1枠あたりの取り分」ではなく「狙える候補の数」。
// 1枠あたりが互角でも、狙える候補が多い側に合計最大化が寄ることを固定する。
test('§36-6 1枠あたり互角でも、候補数が多いメンバーに合計最大化は寄る', async () => {
  const { pickZenkaiMembers } = await import('../js/optimizer.js');
  const zen = (tag, value) => [{ id: 0, name: 'ZENKAIアビリティI', groups: [{ cond: [[{ tag }]], effects: [{ text: '基礎打撃攻撃力', value }], unresolved: [], raw: '' }] }];
  const battleMembers = [
    { character: charaV2(1, [7]), my: myOf() },   // タグ7 = 狙える候補が多い側
    { character: charaV2(2, [8]), my: myOf() },   // タグ8 = 候補が少ない側
    { character: charaV2(3, [9]), my: myOf() },
  ];
  // タグ7を狙う候補5体 / タグ8を狙う候補1体。1枠あたりの価値はほぼ互角（40 vs 39）
  const candidates = [
    ...[10, 11, 12, 13, 14].map((id) => ({ character: charaV2(id, [99], {}, { zenkai_ability: zen(7, 40) }), my: myOf() })),
    { character: charaV2(20, [99], {}, { zenkai_ability: zen(8, 39) }), my: myOf() },
    { character: charaV2(21, [99], {}, { zenkai_ability: zen(9, 39) }), my: myOf() },
  ];
  const p = { battleMembers, candidates, weights: { strike_atk: 1 }, weightsById: {}, effectMap, leaderId: null };

  const total = pickZenkaiMembers(p).map((x) => String(x.id));
  assert.deepEqual(total.filter((id) => ['20', '21'].includes(id)), [],
    '合計最大化は、1枠あたりわずかに劣るだけの「他メンバー向け」候補を採らない');

  const bal = pickZenkaiMembers({ ...p, balance: true }).map((x) => String(x.id));
  assert.ok(bal.includes('20') && bal.includes('21'),
    'バランスは候補が少ないメンバー向けの候補を拾う');
});

// §37: 与ダメージは「最終火力への乗算」。スコアでは基礎なしと同じ乗算項として効かせるが、
// ゲームのステータス画面には出ない値なので、表示用の ❸ には含めない。
test('§37 与ダメージは ❸ に混ざらず、実効火力として別に出る', async () => {
  const { characterDetail, abilityCorrections } = await import('../js/optimizer.js');
  const member = { character: charaV2(1, [7], { blast_atk: 80_000 }), my: myOf() };
  const base = characterDetail({ member, ext: null, fragmentList: [], effectMap, context: null });
  const frag = {
    id: 900, name: '与ダメテスト', slots: [{ label: 'SLOT 1', star7: false, lines: [
      { text: '打撃アーツ与ダメージ', value: 50 },
    ] }],
  };
  const withDmg = characterDetail({ member, ext: null, fragmentList: [frag], effectMap, context: null });
  assert.equal(withDmg.stats.strike_atk.final, base.stats.strike_atk.final,
    '与ダメージは表示❸を変えない（実機のステータス画面と一致させる）');
  assert.equal(withDmg.stats.strike_atk.damagePct, 50);
  assert.equal(withDmg.stats.strike_atk.effective, undefined,
    '❸に掛けた“火力”は実機の式が別なので出さない（§44）');
  assert.equal(withDmg.stats.blast_atk.damagePct, 0, '打撃指定の与ダメージは射撃に乗らない');
});

test('§37 アビリティ由来の与ダメージは damage バケツに入り extNonBase を汚さない', async () => {
  const { abilityCorrections } = await import('../js/optimizer.js');
  const zAb = (tag, text, value) => [{ id: 0, name: 'ZアビリティI', groups: [{ cond: [[{ tag }]], effects: [{ text, value }], unresolved: [], raw: '' }] }];
  const members = [
    { character: charaV2(1, [7], {}, { z_ability: zAb(7, '打撃アーツ与ダメージ', 3) }), my: myOf() },
    { character: charaV2(2, [8]), my: myOf() },
  ];
  const ext = abilityCorrections(members, [1, 2], effectMap, { leaderId: null });
  assert.equal(ext['1'].damage.strike_atk, 3, '条件一致するキャラには乗る');
  assert.equal(ext['1'].extNonBase.strike_atk, 0, '表示用の基礎なしバケツは汚さない');
  assert.equal(ext['2'].damage.strike_atk, 0, '条件が合わないキャラには乗らない');
  assert.equal(ext['1'].warnings.length, 0, '与ダメージは「未検証の基礎なし」警告を出さない');
});

// §44: 与ダメージは「ステータスとは別枠で加算される戦闘補正」なので採点に入れない。
// （§37では乗算項として採点に入れていたが、実機は与ダメージ／ダメージガードが
//  全ソース加算の1プールで、ステータスと等価に比べられないためユーザー指摘で撤回）
test('§44 与ダメージは最適化スコアに入れない（表示用に%だけ残す）', async () => {
  const { bestForCharacter, characterDetail } = await import('../js/optimizer.js');
  const member = { character: charaV2(1, [7]), my: myOf() };
  const mkFrag = (id, name, lines) => ({ id, name, slots: [{ label: 'SLOT 1', star7: false, lines }] });
  const fragmentsById = {
    901: mkFrag(901, '与ダメ特大', [{ text: '打撃アーツ与ダメージ', value: 300 }]),
    902: mkFrag(902, '基礎小', [{ text: '基礎打撃攻撃力', value: 5 }]),
  };
  const counts = { 901: 6, 902: 6 };
  const r = bestForCharacter({
    member, ext: null, fragmentsById, counts,
    weights: { strike_atk: 1 }, effectMap, context: null,
  });
  assert.ok(!r.ids.map(String).includes('901'), '与ダメージ+300%でもステータス採点では選ばれない');
  assert.ok(r.ids.map(String).includes('902'), '基礎ありの方が選ばれる');
  // 表示用には残っている
  const d = characterDetail({ member, ext: null, fragmentList: [fragmentsById[901]], effectMap, context: null });
  assert.equal(d.stats.strike_atk.damagePct, 300, '与ダメージ%は情報として保持する');
});

// §38: ZENKAIアビリティは星（限界突破）ではなく ZENKAIレベルで決まる。
// ZENKAI覚醒は本体★7以上が前提で、そこから先は ZENKAIソウルで ZENKAIレベルが上がる。
test('§38 ZENKAIアビリティは星と連動しない（★13でもLv7ならIV）', async () => {
  const { memberAbilityGroups, zenkaiAbilityLevel } = await import('../js/optimizer.js');
  const zk = [1, 2, 3, 4].map((n) => ({
    id: n, name: `ZENKAIアビリティ${n}`,
    groups: [{ cond: [], effects: [{ text: '基礎打撃攻撃力', value: n * 10 }], unresolved: [], raw: '' }],
  }));
  const character = charaV2(1, [7], {}, { zenkai_ability: zk });
  const val = (my) => {
    const r = memberAbilityGroups({ character, my, effectMap });
    return r.zenkai[0]?.effects[0]?.value ?? 0;
  };
  // 報告された症状: ★13 で ZENKAIアビが III になっていた（星の表 ★6-13→III を使っていたため）
  assert.equal(val({ ...myOf(), stars: 13, zenkai_lv: 7 }), 40, '★13 + Lv7 → IV');
  assert.equal(val({ ...myOf(), stars: 7, zenkai_lv: 7 }), 40, '★7 のままでも Lv7 なら IV');
  assert.equal(val({ ...myOf(), stars: 14, zenkai_lv: 1 }), 10, '★14 でも Lv1 なら I');
  // 未入力は最大（Lv7 = IV）扱い
  assert.equal(val({ ...myOf(), stars: 7 }), 40, 'ZENKAIレベル未入力は Lv7（最大）');
  // ★7未満は ZENKAI覚醒の前提を満たさないので発動しない
  assert.equal(val({ ...myOf(), stars: 6, zenkai_lv: 7 }), 0, '★6 では ZENKAIアビリティ無効');
  // 手入力の上書きは引き続き効く
  assert.equal(val({ ...myOf(), stars: 7, zenkai_lv: 7, zenkai_level: 2 }), 20, '手入力の上書きが優先');
  assert.equal(val({ ...myOf(), stars: 7, zenkai_lv: 7, zenkai_level: 0 }), 0, 'zenkai_level=0 は無効化');
});

test('§38 ZENKAIレベル → ZENKAIアビリティレベルの対応表', async () => {
  const { zenkaiAbilityLevel, ZENKAI_ABILITY_BY_LEVEL } = await import('../js/optimizer.js');
  assert.deepEqual(ZENKAI_ABILITY_BY_LEVEL, [1, 1, 2, 2, 3, 3, 4], 'Lv1-2→I / 3-4→II / 5-6→III / 7→IV');
  assert.equal(zenkaiAbilityLevel(1), 1);
  assert.equal(zenkaiAbilityLevel(4), 2);
  assert.equal(zenkaiAbilityLevel(6), 3);
  assert.equal(zenkaiAbilityLevel(7), 4);
  assert.equal(zenkaiAbilityLevel(undefined), 4, '未入力は最大');
  assert.equal(zenkaiAbilityLevel(99), 4, '範囲外は丸める');
  // Zアビ（星依存）とは別物であることを固定する
  const { autoAbilityLevel } = await import('../js/optimizer.js');
  assert.equal(autoAbilityLevel(13), 3, 'Zアビは★13→III のまま');
  assert.notEqual(zenkaiAbilityLevel(7), autoAbilityLevel(7), 'ZENKAIは星の表を使わない');
});

// §40: 逆引き（このキャラに乗るZENKAI覚醒キャラ）と理論値モード
test('§40 sumGroupsFor: 条件に合う分だけ合算する（リーダーはタグ無視）', async () => {
  const { sumGroupsFor } = await import('../js/optimizer.js');
  const groups = [
    { cond: [[{ tag: 7 }]], effects: [{ stat: 'strike_atk', base: true, value: 30 }] },
    { cond: [[{ tag: 99 }]], effects: [{ stat: 'blast_atk', base: true, value: 20 }] },
    { cond: [], effects: [{ stat: 'strike_atk', base: false, value: 5, damage: true }] },
  ];
  const target = charaV2(1, [7]);
  const hit = sumGroupsFor(groups, target, false);
  assert.equal(hit.base.strike_atk, 30, 'タグ7は一致');
  assert.equal(hit.base.blast_atk, undefined, 'タグ99は不一致');
  assert.equal(hit.damage.strike_atk, 5, '与ダメージは damage バケツへ');
  assert.equal(hit.total, 35, 'total は素の%の単純合計');
  const all = sumGroupsFor(groups, target, true);
  assert.equal(all.base.blast_atk, 20, 'ignoreCond なら条件を無視して全部乗る');
  assert.equal(all.total, 55);
});

test('§40 zenkaiProvidersFor: ZENKAI覚醒キャラのうち条件が合うものだけ返す', async () => {
  const { zenkaiProvidersFor } = await import('../js/optimizer.js');
  const zen = (tag, value) => [1, 2, 3, 4].map((n) => ({
    id: n, name: `ZENKAIアビリティ${n}`,
    groups: [{ cond: [[{ tag }]], effects: [{ text: '基礎打撃攻撃力', value }], unresolved: [], raw: '' }],
  }));
  const target = charaV2(1, [7]);
  const characters = [
    target,
    charaV2(10, [99], {}, { zenkai_ability: zen(7, 40) }),   // 条件一致
    charaV2(11, [99], {}, { zenkai_ability: zen(8, 40) }),   // 条件不一致
    charaV2(12, [99]),                                        // ZENKAI覚醒なし
    charaV2(13, [99], {}, { zenkai_ability: zen(7, 10) }),   // 一致だが小さい
  ];
  const r = zenkaiProvidersFor(target, characters, effectMap, { myOf: () => myOf() });
  assert.deepEqual(r.map((x) => String(x.id)), ['10', '13'], '一致するZENKAI覚醒キャラだけ・降順');
  assert.equal(r[0].zenkai.base.strike_atk, 40);
  assert.ok(!r.some((x) => String(x.id) === String(target.id)), '自分自身は含めない');
});

test('§40 theoreticalMax: 与ダメージを除外してステータス値を最大化する', async () => {
  const { theoreticalMax } = await import('../js/optimizer.js');
  const characters = [
    charaV2(1, [7], { strike_atk: 100_000 }),
    charaV2(2, [7], { strike_atk: 90_000 }),
    charaV2(3, [7], { strike_atk: 80_000 }),
  ];
  const fragmentsById = {
    // 与ダメージだけの巨大フラグ vs 基礎ありの小さいフラグ
    900: { id: 900, name: '与ダメ特大', slots: [{ label: 'SLOT 1', star7: false, lines: [{ text: '打撃アーツ与ダメージ', value: 300 }] }] },
    901: { id: 901, name: '基礎小', slots: [{ label: 'SLOT 1', star7: false, lines: [{ text: '基礎打撃攻撃力', value: 10 }] }] },
  };
  const r = theoreticalMax({
    stat: 'strike_atk', characters, fragmentsById, effectMap,
    myOf: () => myOf(3), topN: 3,
  });
  assert.ok(r.ranking.length > 0);
  assert.ok(/与ダメージ/.test(r.method), '除外したことを method に明記する');
  const top = r.ranking[0];
  assert.ok(!top.fragIds.map(String).includes('900'),
    '与ダメージはステータス画面に出ないので、ステータス最大化では選ばれない');
  assert.ok(top.fragIds.map(String).includes('901'));
});

// §42: 自動選出は「候補プール」の中でしか最適化できない。
// 強い候補がプール外にあると、黙って劣る3体が選ばれる（実際に起きた）。
test('§42 候補プールから外れた強いキャラは選ばれない（採点自体は正しい）', async () => {
  const { pickZenkaiMembers, scoreZenkaiCandidates } = await import('../js/optimizer.js');
  const zAb = (tag, value) => [{ id: 0, name: 'ZアビリティI', groups: [{ cond: [[{ tag }]], effects: [{ text: '基礎打撃攻撃力', value }], unresolved: [], raw: '' }] }];
  const battleMembers = [
    { character: charaV2(1, [7]), my: myOf() },
    { character: charaV2(2, [7]), my: myOf() },
  ];
  const strong = { character: charaV2(99, [88], {}, { z_ability: zAb(7, 90) }), my: myOf() };
  const weak = [10, 11, 12].map((id) => ({ character: charaV2(id, [88], {}, { z_ability: zAb(7, 20) }), my: myOf() }));
  const p = { battleMembers, weights: { strike_atk: 1 }, weightsById: {}, effectMap, leaderId: null };

  // プールに入っていれば当然1位
  const withStrong = scoreZenkaiCandidates({ ...p, candidates: [...weak, strong] });
  assert.equal(String(withStrong[0].id), '99', 'プール内なら最強が1位');

  // プールから外すと、劣る3体がそのまま選ばれる（バグではなく入力の問題）
  const picked = pickZenkaiMembers({ ...p, candidates: weak }).map((x) => String(x.id));
  assert.deepEqual(picked.sort(), ['10', '11', '12'], 'プール外の強候補は選びようがない');
  // 「プール外に強い候補がいる」ことは、外側を採点し直せば検出できる
  const outside = scoreZenkaiCandidates({ ...p, candidates: [strong] });
  const worstPicked = Math.min(...pickZenkaiMembers({ ...p, candidates: weak }).map((x) => x.delta));
  assert.ok(outside[0].delta > worstPicked, 'プール外の方が強いことを検出できる');
});

// §43: ULTRAアビリティ「力の共鳴」
test('§43 力の共鳴: リーダーなら固定値、そうでなければタグ人数×N%', async () => {
  const { resonanceOf, resonanceEffect } = await import('../js/optimizer.js');
  const ultra = (text, tag, name) => [{ id: 1, name: `力の共鳴(${name})`, text, ref_tags: [{ name, tag, enemy: false }] }];
  const TXT = '▼リーダーの場合\r\n○与ダメージ30%(消去不可)\r\n○気力回復速度30%(消去不可)\r\n\r\n'
    + '▼リーダーではない場合、バトル／サポートメンバーの合体戦士 1人につき\r\n'
    + '○与ダメージ5%ずつ(消去不可)\r\n○気力回復速度5%ずつ(消去不可)';
  const hero = charaV2(1, [39], {}, { ultra_ability: ultra(TXT, 39, '合体戦士') });
  const r = resonanceOf(hero, effectMap);
  assert.equal(r.tag, 39);
  assert.equal(r.leaderPct, 30, 'リーダー節の30%を拾う');
  assert.equal(r.perPct, 5, '非リーダー節の5%ずつを拾う（30と取り違えない）');

  const members = [
    { character: hero, my: myOf() },
    { character: charaV2(2, [39]), my: myOf() },   // 合体戦士
    { character: charaV2(3, [39]), my: myOf() },   // 合体戦士
    { character: charaV2(4, [99]), my: myOf() },   // 対象外
  ];
  const asLeader = resonanceEffect(hero, members, '1', effectMap);
  assert.equal(asLeader.isLeader, true);
  assert.equal(asLeader.pct, 30, 'リーダーなら人数に関係なく固定');
  const asMember = resonanceEffect(hero, members, '2', effectMap);
  assert.equal(asMember.isLeader, false);
  assert.equal(asMember.count, 3, '自身を含む合体戦士3人');
  assert.equal(asMember.pct, 15, '3人 × 5%');
});

test('§43 力の共鳴の与ダメージはスコアに乗り、❸は汚さない', async () => {
  const { partyAbilityCorrections, characterDetail } = await import('../js/optimizer.js');
  const TXT = '▼リーダーの場合\r\n○与ダメージ30%\r\n\r\n▼リーダーではない場合、バトル／サポートメンバーの合体戦士 1人につき\r\n○与ダメージ5%ずつ';
  const ua = [{ id: 1, name: '力の共鳴(合体戦士)', text: TXT, ref_tags: [{ name: '合体戦士', tag: 39, enemy: false }] }];
  const hero = charaV2(1, [39], {}, { ultra_ability: ua });
  const members = [
    { character: hero, my: myOf() },
    { character: charaV2(2, [39]), my: myOf() },
  ];
  const ext = partyAbilityCorrections({ members, battleIds: [1, 2], effectMap, leaderId: '2' });
  assert.equal(ext['1'].damage.strike_atk, 10, '合体戦士2人 × 5% が damage へ');
  assert.equal(ext['1'].damage.blast_atk, 10, '「与ダメージ」は打撃・射撃の両方に乗る');
  assert.equal(ext['1'].extNonBase.strike_atk, 0, '表示用の基礎なしバケツは汚さない');
  const d = characterDetail({ member: members[0], ext: ext['1'], fragmentList: [], effectMap, context: null });
  const plain = characterDetail({ member: members[0], ext: null, fragmentList: [], effectMap, context: null });
  assert.equal(d.stats.strike_atk.final, plain.stats.strike_atk.final, '❸（ステータス表示）は変わらない');
  assert.equal(d.stats.strike_atk.damagePct, 10, '与ダメージとして別枠で出る');
});

// §43: プリセットの意味変更（反対側の攻撃は計上しない）
test('§43 打撃/射撃の「総合重視」は反対側の攻撃を計上しない', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  const strike = src.match(/strike_total: \{ label: '打撃特化（総合重視）', weights: \{([^}]+)\}/)[1];
  const blast = src.match(/blast_total: \{ label: '射撃特化（総合重視）', weights: \{([^}]+)\}/)[1];
  assert.match(strike, /blast_atk:\s*0\b/, '打撃特化では射撃攻撃を0にする');
  assert.match(blast, /strike_atk:\s*0\b/, '射撃特化では打撃攻撃を0にする');
  for (const w of [strike, blast]) {
    // 防御は引き上げるが、主軸を潰さない範囲に留める（§44: 0.9 では主軸が -11% 落ちた）
    assert.match(w, /strike_def:\s*0\.6/, '防御は 0.5→0.6 に引き上げる');
    assert.match(w, /blast_def:\s*0\.6/);
    assert.match(w, /hp:\s*0\.08/, '体力も少し引き上げる');
  }
});

// §45: ZENKAIアビは1体にしか乗らないことが多いのに対し、Zアビは全員に乗る。
// そのため「合計」だけで採点すると、Zアビの大きい非ZENKAIキャラがゼンカイ枠を占める。
test('§45 Zアビの大きい非ZENKAIキャラは合計採点でZENKAI覚醒キャラに勝ちうる', async () => {
  const { scoreZenkaiCandidates } = await import('../js/optimizer.js');
  const zAb = (tag, value) => [{ id: 0, name: 'ZアビリティI', groups: [{ cond: [[{ tag }]], effects: [{ text: '基礎打撃攻撃力', value }], unresolved: [], raw: '' }] }];
  const zen = (el, value) => [1, 2, 3, 4].map((n) => ({
    id: n, name: `ZENKAIアビリティ${n}`,
    groups: [{ cond: [[{ element: el }]], effects: [{ text: '基礎打撃攻撃力', value }], unresolved: [], raw: '' }],
  }));
  // バトル3体は全員タグ7。属性は1体だけ RED
  const battleMembers = [
    { character: { ...charaV2(1, [7]), element: 'RED' }, my: myOf() },
    { character: { ...charaV2(2, [7]), element: 'PUR' }, my: myOf() },
    { character: { ...charaV2(3, [7]), element: 'PUR' }, my: myOf() },
  ];
  // 非ZENKAI: Zアビ+30 が3体全員に乗る = 90 相当
  const plain = { character: charaV2(10, [99], {}, { z_ability: zAb(7, 30) }), my: myOf() };
  // ZENKAI覚醒: Zアビ+10（全員） + ZENKAIアビ+40（REDの1体だけ）= 70 相当
  const awakened = { character: charaV2(11, [99], {}, { z_ability: zAb(7, 10), zenkai_ability: zen('RED', 40) }), my: myOf(3, { zenkai_lv: 7 }) };
  const p = { battleMembers, weights: { strike_atk: 1 }, weightsById: {}, effectMap, leaderId: null };
  const sc = scoreZenkaiCandidates({ ...p, candidates: [plain, awakened] });
  assert.equal(String(sc[0].id), '10', '合計では非ZENKAIキャラが勝つ（これが違和感の正体）');
  // ZENKAI覚醒だけに絞れば当然そちらが選ばれる
  const only = scoreZenkaiCandidates({ ...p, candidates: [awakened] });
  assert.equal(String(only[0].id), '11');
});

test('§45 ゼンカイ枠の「ZENKAI覚醒キャラだけから選ぶ」は既定ON', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(src, /zenkaiOnlyAwakened:\s*true/, '既定値はON');
  // 覚醒キャラが3体未満のときは絞り込まない（枠が埋まらなくなるのを避ける）
  assert.match(src, /zenkaiAwakenedOnly\.length >= 3/, '3体未満なら絞り込みを適用しない');
});

// §46: エース指定モード。「特定の1体を特に強く、でも他もそこそこ」を数値で担保する。
// 合計最大化でも均等でもない第3の目的関数で、
// 「均等に組んだ場合に他メンバーが得られる最小伸び率」の aceWeight 倍を下限に課し、
// その制約の中でエースの伸び率を最大化する。
test('§46 ace: エースを最大化しつつ、他メンバーの下限を守る', async () => {
  const { pickZenkaiMembers } = await import('../js/optimizer.js');
  const zen = (tag, value) => [{ id: 0, name: 'ZENKAIアビリティI', groups: [{ cond: [[{ tag }]], effects: [{ text: '基礎打撃攻撃力', value }], unresolved: [], raw: '' }] }];
  const battleMembers = [
    { character: charaV2(1, [7]), my: myOf() },   // エース
    { character: charaV2(2, [8]), my: myOf() },
    { character: charaV2(3, [9]), my: myOf() },
  ];
  // エース向けの候補は潤沢、他の2体向けは1体ずつ
  const candidates = [
    ...[10, 11, 12, 13, 14].map((id) => ({ character: charaV2(id, [99], {}, { zenkai_ability: zen(7, 40) }), my: myOf() })),
    { character: charaV2(20, [99], {}, { zenkai_ability: zen(8, 38) }), my: myOf() },
    { character: charaV2(21, [99], {}, { zenkai_ability: zen(9, 38) }), my: myOf() },
  ];
  const p = { battleMembers, candidates, weights: { strike_atk: 1 }, weightsById: {}, effectMap, leaderId: null };

  const bal = pickZenkaiMembers({ ...p, objective: 'balance' }).map((x) => String(x.id));
  assert.ok(bal.includes('20') && bal.includes('21'), '均等は他2体向けを両方拾う');

  // aceWeight=0（他に残さない）なら、エース専用の3体になる
  const solo = pickZenkaiMembers({ ...p, objective: 'ace', aceId: '1', aceWeight: 0 }).map((x) => String(x.id));
  assert.deepEqual(solo.filter((id) => ['20', '21'].includes(id)), [],
    '下限0ならエース向けだけを集める');
  assert.equal(solo.length, 3);

  // aceWeight=1（均等と同じ下限）なら、他メンバーを切り捨てられない
  const keep = pickZenkaiMembers({ ...p, objective: 'ace', aceId: '1', aceWeight: 1 }).map((x) => String(x.id));
  assert.ok(keep.includes('20') && keep.includes('21'), '下限1なら他2体の枠は守られる');
});

test('§46 ace: 下限を緩めるほどエースの伸びが単調に増え、他メンバーは減る', async () => {
  const { pickZenkaiMembers, scoreZenkaiCandidates } = await import('../js/optimizer.js');
  const zen = (tag, value) => [{ id: 0, name: 'ZENKAIアビリティI', groups: [{ cond: [[{ tag }]], effects: [{ text: '基礎打撃攻撃力', value }], unresolved: [], raw: '' }] }];
  const battleMembers = [
    { character: charaV2(1, [7]), my: myOf() },
    { character: charaV2(2, [8]), my: myOf() },
    { character: charaV2(3, [9]), my: myOf() },
  ];
  const candidates = [
    ...[10, 11, 12].map((id) => ({ character: charaV2(id, [99], {}, { zenkai_ability: zen(7, 30) }), my: myOf() })),
    { character: charaV2(20, [99], {}, { zenkai_ability: zen(8, 30) }), my: myOf() },
    { character: charaV2(21, [99], {}, { zenkai_ability: zen(9, 30) }), my: myOf() },
  ];
  const p = {
    battleMembers, candidates, weights: { strike_atk: 1 }, weightsById: {},
    effectMap, leaderId: null, objective: 'ace', aceId: '1',
  };
  // 選ばれた3体がエース単体に与える恩恵の合計（伸び率の代理指標）。
  // エース1体だけをバトルメンバーに置いて採点し直せば、候補ごとの取り分が分かる
  const soloScore = new Map(scoreZenkaiCandidates({
    battleMembers: [battleMembers[0]], candidates, weights: { strike_atk: 1 }, effectMap, leaderId: null,
  }).map((x) => [String(x.id), x.delta]));
  const aceGain = (picks) => picks.reduce((a, x) => a + (soloScore.get(String(x.id)) || 0), 0);
  const g0 = aceGain(pickZenkaiMembers({ ...p, aceWeight: 0 }));
  const g1 = aceGain(pickZenkaiMembers({ ...p, aceWeight: 1 }));
  assert.ok(g0 > g1, `下限を外した方がエースは伸びる（${g0} > ${g1}）`);

  // 下限は「他メンバーが取り得る最大値」ではなく「均等解での他メンバーの最小伸び率」を基準にする。
  // 前者だと keep=1 がエースを均等解より弱くしてしまう（実データで 62.3% → 41.6%）
  const gBal = aceGain(pickZenkaiMembers({ ...p, objective: 'balance' }));
  assert.ok(g1 >= gBal - 1e-6,
    `keep=1 はエースにとって均等解と同じかそれ以上（${g1} >= ${gBal}）`);
  // 下限を下げるほどエースの取り分は単調に増える（減ってはいけない）
  let prev = -Infinity;
  for (const w of [1, 0.8, 0.6, 0.4, 0.2, 0]) {
    const g = aceGain(pickZenkaiMembers({ ...p, aceWeight: w }));
    assert.ok(g >= prev - 1e-6, `keep=${w} でエースの取り分が減った（${g} < ${prev}）`);
    prev = g;
  }
});

test('§46 ace: aceId 未指定なら合計最大化のまま（誤って挙動が変わらない）', async () => {
  const { pickZenkaiMembers } = await import('../js/optimizer.js');
  const zen = (tag, value) => [{ id: 0, name: 'ZENKAIアビリティI', groups: [{ cond: [[{ tag }]], effects: [{ text: '基礎打撃攻撃力', value }], unresolved: [], raw: '' }] }];
  const battleMembers = [
    { character: charaV2(1, [7]), my: myOf() },
    { character: charaV2(2, [8]), my: myOf() },
  ];
  const candidates = [
    ...[10, 11, 12].map((id) => ({ character: charaV2(id, [99], {}, { zenkai_ability: zen(7, 40) }), my: myOf() })),
    { character: charaV2(20, [99], {}, { zenkai_ability: zen(8, 39) }), my: myOf() },
  ];
  const p = { battleMembers, candidates, weights: { strike_atk: 1 }, weightsById: {}, effectMap, leaderId: null };
  const total = pickZenkaiMembers(p).map((x) => String(x.id)).sort();
  const noAce = pickZenkaiMembers({ ...p, objective: 'ace' }).map((x) => String(x.id)).sort();
  assert.deepEqual(noAce, total, 'エース未指定の ace は total と同じ');
  // 実在しないIDを指定しても落ちない
  const bogus = pickZenkaiMembers({ ...p, objective: 'ace', aceId: '999' });
  assert.ok(Array.isArray(bogus) && bogus.length <= 3);
});

// §46: フラグメントの奪い合いでもエースを優先する（ゼンカイ枠だけでは足りない）
test('§46 ace: 同じフラグを奪い合ったらエースが取る', async () => {
  const { optimizeParty } = await import('../js/optimizer.js');
  // A(id=1) と B(id=2) は同じステ。打撃+38% のフラグが1枚しかない
  const members = [
    { character: charaV1(1, [], { strike_atk: 200_000 }), my: myOf(1) },
    { character: charaV1(2, [], { strike_atk: 200_000 }), my: myOf(1) },
  ];
  const fragmentsById = {
    100: frag(100, [{ stat: 'strike_atk', base: true, value: 38 }]),
    101: frag(101, [{ stat: 'strike_atk', base: true, value: 10 }]),
    102: frag(102, [{ stat: 'strike_atk', base: true, value: 9 }]),
  };
  const counts = { 100: 1, 101: 1, 102: 1 };
  const base = {
    members, battleIds: ['1', '2'], teams: [['1', '2']],
    contexts: { 1: null, 2: null },
    fragmentsById, counts, weights: { strike_atk: 1 }, effectMap,
  };
  const toB = optimizeParty({ ...base, aceId: '2', aceBoost: 3 });
  assert.ok(toB.assignments['2'].ids.includes('100'), 'エースBが最良フラグを取る');
  const toA = optimizeParty({ ...base, aceId: '1', aceBoost: 3 });
  assert.ok(toA.assignments['1'].ids.includes('100'), 'エースAが最良フラグを取る');
});

test('§46 UI: エース指定の既定値と、下限の既定 60%', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(src, /zenkaiObjective:\s*'total'/, '既定は合計最大化');
  assert.match(src, /aceKeep:\s*0\.6/, '他メンバーに残す量の既定は60%');
  // 目的関数・エースIDが最適化に渡っていること（UIだけ作って繋ぎ忘れないように）
  assert.match(src, /objective:\s*zObjective/, 'pickZenkaiMembers に目的関数を渡す');
  assert.match(src, /aceId:\s*aceMode \? String\(ui\.opt\.aceId\) : undefined/, 'optimizeParty にもエースを渡す');
});

// §47: プラウド3戦目。1・2戦目のキャラを2体まで再選出できるので、
// 同じキャラが2チームに出る。フラグは戦ごとに付け替えられないので1組で全戦を戦う。
test('§47 チーム別補正: 再選出キャラはチームごとに違う補正を受ける', async () => {
  const { partyAbilityCorrectionsByTeam } = await import('../js/optimizer.js');
  const zAb = (tag, value) => [{ id: 0, name: 'ZアビリティI', groups: [{ cond: [[{ tag }]], effects: [{ text: '基礎打撃攻撃力', value }], unresolved: [], raw: '' }] }];
  const A = { character: charaV2(1, [7]), my: myOf() };                                   // 1戦目と3戦目に出る
  const B = { character: charaV2(2, [99], {}, { z_ability: zAb(7, 30) }), my: myOf() };   // 1戦目: Aに+30
  const C = { character: charaV2(3, [99], {}, { z_ability: zAb(7, 10) }), my: myOf() };   // 3戦目: Aに+10
  const members = [A, B, C];
  const teams = [['1', '2'], [], ['1', '3']];
  const byTeam = partyAbilityCorrectionsByTeam({ members, teams, effectMap, leaders: [null, null, null] });
  assert.equal(byTeam.length, 3, 'teams と同じ並び（空チームも位置を保つ）');
  assert.deepEqual(byTeam[1], {}, '空チームは空');
  assert.equal(byTeam[0]['1'].z.strike_atk, 30, '1戦目ではBから+30');
  assert.equal(byTeam[2]['1'].z.strike_atk, 10, '3戦目ではCから+10（後のチームで上書きされない）');
  // 代表値（cid キー）は最初に出るチームの値
  const merged = partyAbilityCorrections({ members, teams, effectMap, leaders: [null, null, null] });
  assert.equal(merged['1'].z.strike_atk, 30, '代表値は1戦目');
});

test('§47 再選出キャラのフラグは全出撃の合計で選ぶ（1戦目だけで発動する条件付きに偏らない）', () => {
  // 条件付き: 「タグ26が2人いると打撃+60」/ 無条件: 打撃+40
  const condFrag = {
    id: 20, name: '条件付き', equip_char_ids: [1],
    slots: [{ label: 'SLOT 1', star7: false, lines: [
      { text: '基礎打撃攻撃力', value: 60, cond: [[{ tag: 26 }]], cond_count: 2, cond_exclude_self: false, cond_scope: 'battle', cond_raw: '「タグ：未来」が2人いると、' },
    ] }],
  };
  const plainFrag = {
    id: 21, name: '無条件', equip_char_ids: [1],
    slots: [{ label: 'SLOT 1', star7: false, lines: [{ text: '基礎打撃攻撃力', value: 40 }] }],
  };
  const A = { character: charaV2(1, [26]), my: myOf(1) };
  const B = { character: charaV2(2, [26]), my: myOf(1) };    // 1戦目の相棒（タグ26）
  const C = { character: charaV2(3, [99]), my: myOf(1) };    // 3戦目の相棒（タグ無関係）
  const info = (m) => ({ id: m.character.id, tags: m.character.tags, element: m.character.element });
  const ctxTeam1 = { selfId: 1, members: [info(A), info(B)] };   // 条件成立
  const ctxTeam3 = { selfId: 1, members: [info(A), info(C)] };   // 条件不成立
  const base = {
    fragmentsById: { 20: condFrag, 21: plainFrag }, counts: { 20: 6, 21: 6 },
    weights: { strike_atk: 1 }, effectMap, targets: 'all', unmetPenalty: undefined,
  };
  // 1戦目だけに出るなら条件付き(+60)が勝つ
  const only1 = optimizeParty({
    ...base, members: [A, B], battleIds: ['1', '2'], teams: [['1', '2']], leaders: [null],
    contexts: { 1: ctxTeam1 }, contextsByTeam: [{ 1: ctxTeam1 }],
  });
  assert.deepEqual(only1.assignments['1'].ids, ['20'], '1戦だけなら条件付き');
  // 1戦目と3戦目に出るなら 60+0 < 40+40 で無条件が勝つ
  const both = optimizeParty({
    ...base, members: [A, B, C], battleIds: ['1', '2', '3'],
    teams: [['1', '2'], [], ['1', '3']], leaders: [null, null, null],
    contexts: { 1: ctxTeam1 }, contextsByTeam: [{ 1: ctxTeam1 }, {}, { 1: ctxTeam3 }],
  });
  assert.deepEqual(both.assignments['1'].ids, ['21'], '2戦に出るなら両方で効く無条件');
  assert.equal(Object.keys(both.assignments).filter((k) => k === '1').length, 1, 'フラグの割当は1キャラ1組');
  assert.ok(Array.isArray(both.extByTeam) && both.extByTeam.length === 3, 'チーム別補正を返す');
});

test('§47 所持数: 再選出キャラは1組しか装備しないので1枚しか消費しない', () => {
  const f = frag(100, [{ stat: 'strike_atk', base: true, value: 38 }]);
  const filler = frag(101, [{ stat: 'strike_atk', base: true, value: 1 }]);
  const mk = (id) => ({ character: charaV1(id, [], { strike_atk: 200_000 }), my: myOf(1) });
  const members = [mk(1), mk(2), mk(3)];
  // 1戦目 [1,2] / 3戦目 [1,3]。強フラグ2枚 → 3キャラ（出撃4回）でも2枚で足りる
  const r = optimizeParty({
    members, battleIds: ['1', '2', '3'], teams: [['1', '2'], [], ['1', '3']], leaders: [null, null, null],
    contexts: {}, fragmentsById: { 100: f, 101: filler }, counts: { 100: 2, 101: 6 },
    weights: { strike_atk: 1 }, effectMap, targets: 'all',
  });
  const holders = Object.entries(r.assignments).filter(([, a]) => a.ids.includes('100')).map(([k]) => k).sort();
  assert.equal(holders.length, 2, '2枚を2キャラで使う');
  assert.ok(holders.includes('1'), '2戦に出るキャラ1が優先して取る（伸びが2戦ぶん効く）');
});

test('§47 奪い合い + タイプ別重み（正規化あり）でも、2戦に出るキャラの伸びは2倍で効く', () => {
  const f = frag(100, [{ stat: 'strike_atk', base: true, value: 38 }]);
  const mk = (id) => ({ character: charaV1(id, [], { strike_atk: 200_000 }), my: myOf(1) });
  const members = [mk(1), mk(2)];
  // 1枚しかない。キャラ1は1戦目のみ、キャラ2は1戦目と3戦目
  const p = {
    members, battleIds: ['1', '2'], teams: [['1', '2'], [], ['2']], leaders: [null, null, null],
    contexts: {}, fragmentsById: { 100: f }, counts: { 100: 1 },
    weights: { strike_atk: 1 }, effectMap, targets: 'all',
    weightsById: { 1: { strike_atk: 1 }, 2: { strike_atk: 1 } },   // 正規化経路を通す
  };
  const r = optimizeParty(p);
  assert.ok(r.assignments['2'].ids.includes('100'), '2戦に出るキャラ2が取る');
});

test('§47 チーム無しの従来呼び出し（スタンダード）は挙動が変わらない', () => {
  const f = frag(100, [{ stat: 'strike_atk', base: true, value: 38 }]);
  const mk = (id) => ({ character: charaV1(id, [], { strike_atk: 200_000 }), my: myOf(1) });
  const r = optimizeParty({
    members: [mk(1), mk(2)], battleIds: ['1', '2'], contexts: {},
    fragmentsById: { 100: f }, counts: { 100: 6 }, weights: { strike_atk: 1 }, effectMap,
  });
  assert.deepEqual(r.assignments['1'].ids, ['100']);
  assert.deepEqual(r.assignments['2'].ids, ['100']);
  assert.equal(r.extByTeam, null, 'スタンダードはチーム別補正なし');
});

// §47: 「奪い合いが起こりうる（装備できるキャラ数 > 所持数）」だけでは重い分枝限定に入らない。
// 独立に選んだ最良が所持数に収まっていれば、それが制約付きでも最良（厳密解）。
test('§47 奪い合いが起こりうるだけなら、独立解が所持数に収まれば厳密解として返す', () => {
  const strong = frag(100, [{ stat: 'strike_atk', base: true, value: 38 }]);
  const weakForAll = frag(101, [{ stat: 'strike_atk', base: true, value: 2 }]);
  const onlyHp = frag(102, [{ stat: 'hp', base: true, value: 40 }]);
  const mk = (id, st) => ({ character: charaV1(id, [], st), my: myOf(1) });
  // キャラ1・2は打撃、キャラ3は体力しか評価しない → 3体とも 101 を装備「できる」が欲しいのは2体まで
  const members = [mk(1, { strike_atk: 200_000 }), mk(2, { strike_atk: 200_000 }), mk(3, { strike_atk: 0, hp: 1_000_000 })];
  const r = optimizeParty({
    members, battleIds: ['1', '2', '3'], contexts: {},
    fragmentsById: { 100: strong, 101: weakForAll, 102: onlyHp }, counts: { 100: 2, 101: 2, 102: 6 },
    weights: { strike_atk: 1, hp: 1 }, effectMap, targets: 'all',
    weightsById: { 3: { hp: 1 } },
  });
  assert.equal(r.contended, false, '実際には奪い合っていない');
  assert.equal(r.exact, true);
  assert.deepEqual(r.assignments['1'].ids, ['100']);
  assert.deepEqual(r.assignments['2'].ids, ['100']);
  assert.deepEqual(r.assignments['3'].ids, ['102']);
});

test('§47 実際に所持数を超えて欲しがるときは従来どおり奪い合いを解く', () => {
  const strong = frag(100, [{ stat: 'strike_atk', base: true, value: 38 }]);
  const mk = (id) => ({ character: charaV1(id, [], { strike_atk: 200_000 }), my: myOf(1) });
  const r = optimizeParty({
    members: [mk(1), mk(2), mk(3)], battleIds: ['1', '2', '3'], contexts: {},
    fragmentsById: { 100: strong }, counts: { 100: 2 }, weights: { strike_atk: 1 }, effectMap, targets: 'all',
  });
  assert.equal(r.contended, true);
  const used = Object.values(r.assignments).filter((a) => a.ids.includes('100')).length;
  assert.equal(used, 2, '所持2枚を超えて配らない');
});

// §51: ★（限界突破）・ZENKAIレベルでステータスが変わる。参照サイトの計算式を移植したもの。
// 期待値は DBL34-01S（超サイヤ人4 孫悟空）の実データで、参照サイトと同じ式・同じ丸めで出した値
test('§51 ★とZENKAIレベルで合計ステが変わる（参照サイトの式）', async () => {
  const { curveStat, statBase, STAR_RATE } = await import('../js/optimizer.js');
  const ch = {
    id: 388, zenkai: true, soul_max: { strike_atk: 27939 },
    stat_curve: {
      min: { strike_atk: 2590 }, max: { strike_atk: 261569 },
      ex: [{ strike_atk: 2588 }, { strike_atk: 5627 }, { strike_atk: 8768 }, { strike_atk: 12290 }, { strike_atk: 15918 }, { strike_atk: 19794 }, { strike_atk: 24222 }],
      pl: { strike_atk: 10004 },
    },
  };
  // アーツブースト（§53）を Lv1（0）にして、曲線の式だけを見る
  const at = (stars, zl, extra = {}) => curveStat(ch, { stars, zenkai_lv: zl, boost: { strike_atk: 27939 }, arts_lv: { s: 1 }, ...extra }, 'strike_atk');
  assert.equal(STAR_RATE[14], 0.36);
  assert.equal(at(0, 0).total, 186175);
  assert.equal(at(14, 0, { zenkai_level: 0 }).total, 253198, '★14 は ★0 の約1.36倍');
  assert.equal(at(14, 7).total, 277521, 'ZENKAIレベル7で追加ステと倍率が乗る');
  assert.equal(at(6, 7).total, at(6, 0).total, 'ZENKAIは★7未満では乗らない（§38）');
  let prev = 0;
  for (let s = 0; s <= 14; s++) { const v = at(s, 0, { zenkai_level: 0 }).total; assert.ok(v >= prev, `★${s} で下がらない`); prev = v; }
  // ブースト（ソウル＋ZENKAI追加ステ）は ❶ から分ける
  const z = at(14, 7);
  assert.equal(z.base + z.boost, z.total);
  // 実測の合計ステ入力（total_override）が最優先、曲線が無いキャラは従来どおり
  assert.equal(statBase(ch, { stars: 14, boost: { strike_atk: 1000 }, total_override: { strike_atk: 300000 } }, 'strike_atk').total, 300000);
  assert.equal(statBase({ stats: { strike_atk: 100000 } }, { stars: 14 }, 'strike_atk').total, 100000);
});

// §53: 実機の実測（DESIGN §2-4: 超サイヤ人4 孫悟空 DBL81-04S の打撃攻撃力）と照合する。
// 実機: 合計ステ 273,617 / ブースト 42,080 → ❶ 231,537。
// ブースト = ソウル 28,760 + アーツブースト Lv99 13,000 + 友情ランク 320（友情ランクは未対応）
test('§53 実機の実測と ❶ が一致する（★14・アーツブーストLv99）', async () => {
  const { statBase, artsBoostOf } = await import('../js/optimizer.js');
  const chars = JSON.parse(readFileSync(new URL('../game_data/characters.json', import.meta.url), 'utf8'));
  const d = Object.values(chars).find((x) => x.card_no === 'DBL81-04S');
  const r = statBase(d, { stars: 14, boost: { strike_atk: 28760 } }, 'strike_atk');
  assert.equal(r.base, 231537, '❶ は実機と完全一致');
  assert.equal(r.total, 273617 - 320, '合計は友情ランクの 320 だけ低い');
  // アーツブーストは攻撃・防御にだけ乗り、体力には乗らない
  assert.equal(artsBoostOf({}, 'strike_atk'), 13000);
  assert.equal(artsBoostOf({ arts_lv: { p: 40 } }, 'blast_def'), 7000);
  assert.equal(artsBoostOf({}, 'hp'), 0);
  // 実測の合計ステを入れた場合も、ブーストにアーツ分を含めて ❶ を出す
  const o = statBase(d, { stars: 14, boost: { strike_atk: 28760 }, total_override: { strike_atk: 273617 } }, 'strike_atk');
  assert.equal(o.base, 273617 - 28760 - 13000);
});

// §58: クリティカル・気力回復速度の本体値（参照サイトの lk / ki）。実機のステータス画面5体と照合
test('§58 クリティカル＝★補正(本体値＋ソウル)、気力回復速度＝本体値（★の影響なし）、ZENKAIは倍率を掛ける', () => {
  const pl1 = (lk, ki) => ({ hp: 1, strike_atk: 1, blast_atk: 1, strike_def: 1, blast_def: 1, critical: lk, ki_recovery: ki });
  const ch = (lk, ki, cri, extra = {}) => ({
    zenkai: !!extra.pl,
    soul_max: { critical: cri, ki_recovery: 0 },
    stat_curve: { lk, ki, min: { hp: 1 }, max: { hp: 2 }, ex: extra.pl ? Array(7).fill({ critical: 0, ki_recovery: 0 }) : [], pl: extra.pl || null },
  });
  const cases = [
    // [名前, キャラ, ★, 実機クリティカル, 実機気力回復速度]
    ['超サイヤ人2 孫悟空 DBL102-01L', ch(1395, 2227, 2258), 8, 4493, 2227],
    ['超サイヤ人4 孫悟空＆ベジータ DBL101-01L', ch(1338, 2338, 2254), 5, 4202, 2338],
    ['超サイヤ人2 孫悟飯：少年期 DBL68-03U', ch(1546, 2588, 2250), 9, 4858, 2588],
    ['孫悟飯：幼年期（アシスト：ピッコロ）DBL39-03S', ch(1403, 2390, 2240, { pl: pl1(10010, 10010) }), 14, 4958, 2392],
    ['超サイヤ人3 孫悟空 DBL17-05S', ch(1433, 2375, 1590, { pl: pl1(11000, 11000) }), 10, 4321, 2612],
  ];
  for (const [name, c, stars, crit, ki] of cases) {
    const my = { stars, zenkai_lv: 7 };
    assert.equal(curveStat(c, my, 'critical').total, crit, `${name} クリティカル`);
    assert.equal(curveStat(c, my, 'ki_recovery').total, ki, `${name} 気力回復速度`);
  }
  // ブースト（ソウル）は能力補正%の掛からない側。基礎クリティカルは本体側（合計−ソウル）に掛かる
  const g = curveStat(cases[0][1], { stars: 8 }, 'critical');
  assert.equal(g.boost, 2258);
  assert.equal(g.base, 4493 - 2258);
});
