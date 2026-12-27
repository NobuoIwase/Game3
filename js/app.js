// UI 層（DESIGN.md §7, §8）。ゲームの編成画面に似せた構成。
// 計算は js/calc.js、最適化は js/optimizer.js、永続化は js/store.js に分離してある。
// エラーメッセージはすべて日本語で、原因と対処が分かる文言にする（§6）。

import { STATS, STAT_LABELS, computeStat, marginalValues } from './calc.js';
import { sumFragmentEffects, fragmentStatEffects, lookupEffectName, conditionMatches } from './effects.js';
import {
  optimizeParty, partyAbilityCorrections, partyAbilityCorrectionsByTeam, canEquip, characterDetail,
  statBase, autoAbilityLevel, memberAbilityGroups, isTournamentOnly, zRelationCounts,
  pickZenkaiMembers, scoreZenkaiCandidates, bestForCharacter, fragsConflict,
  zenkaiAbilityLevel, ZENKAI_MIN_STARS, ZENKAI_DEFAULT_LEVEL,
  zenkaiProvidersFor, sumGroupsFor, theoreticalMax, resonanceOf, resonanceEffect,
} from './optimizer.js';
import * as store from './store.js';
import { placeChar, stillInParty, proudLeadersOf, sanitizeThird, PROUD_PER_TEAM_MAX } from './party_rules.js';
import * as FR from './frag_rank.js';
import * as FE from './frag_effects.js';
import { RELEASE_MODES, exclusiveFragIndex, releaseValue, formatFragDate } from './release_order.js';

// アプリの版。sw.js の CACHE（dbl-frag-opt-<版>）と同じにする（テストで照合 — §57）
const APP_VERSION = 'v58';
import { isKnownRarity } from './rarity.js';
import { parseCharacterListHTML, parseTagSelectHTML } from './parser.js';

// ---------------------------------------------------------------- 状態

const state = { game: null, my: null, overrides: null };

const ui = {
  tab: 'party',
  // mode: 'standard'（バトル3体＋ゼンカイ枠3体） | 'proud'（プラウドバトル: 1戦目・2戦目・3戦目 各3体 — §47）
  // memberIds は常に9枠。スタンダードは先頭6枠だけを使い、7〜9枠目（3戦目）は保持したまま無視する
  party: { mode: 'standard', memberIds: ['', '', '', '', '', '', '', '', ''], equips: {} }, // equips: cid → [fragId|null,...]
  presetSel: '', // 編成プリセットの選択中ID（§41）
  displayStat: 'strike_atk',
  opt: {
    targets: 'battle', mode: 'single', stat: 'strike_atk',
    preset: 'strike_total', weights: Object.fromEntries(STATS.map((s) => [s, 0])),
    optimizeLeader: true,
    autoZenkai: true, // 最適化時にゼンカイ枠（下段3枠）を所持キャラから自動選出する
    zenkaiBalance: false, // 旧形式（§36）。zenkaiObjective へ移行済みだが保存データ互換のため残す
    zenkaiObjective: 'total', // 'total' | 'balance' | 'ace'（§36 / §46）
    aceId: '',        // エース（重点的に強化するキャラ）のID（§46）
    aceKeep: 0.6,     // 他メンバーに残す下限の割合（1=均等寄り / 0=完全にエース専用）
    zenkaiOnlyAwakened: true, // ゼンカイ枠はZENKAI覚醒キャラだけから選ぶ（§45。既定ON）
    styleSplit: true, // 打撃/射撃タイプのキャラは自分のタイプに合わせた重みで組む
    // 条件未達の効果を持つフラグを丸ごと除外するか。既定OFF: 除外すると強フラグまで
    // 候補から消えて弱い装備になりがち（未達の効果はもともと0価値で公平に評価される）
    excludeUnmetCond: false,
    // 条件未達の効果行を持つフラグを未達1行につき5%減点して選出するか。既定ON:
    // 僅差なら全発動フラグが勝ち、未達持ちは明確に強いときだけ選ばれる（実ステには影響しない）
    penalizeUnmetCond: true,
  },
  charFilter: null, // defaultCharFilter() で初期化（boot 時）
  fragFilter: { q: '', rarity: '', ownedOnly: false, owned: '', view: 'list', effects: [], effOpen: false }, // owned: '' | 'owned' | 'unowned'（§41）/ view: 'list' | 'rec'（§49）
  // オススメフラグメント（§49）: 評価軸・実戦の想定・並び・絞り込み
  rec: { axis: 'total', assume: 'full', sort: 'build', exclusive: false, owned: '', q: '', limit: 60, noCond: false },
  calc: {
    stat: 'strike_atk', total: 273617, boost: 42080,
    z: 149, zenkai: 0, ll: 30,
    mode: 'direct', fragBase: 0, fragNonBase: 0, charId: '', selected: {},
  },
};

const ELEMENTS = ['RED', 'YEL', 'PUR', 'GRN', 'BLU', 'LGT', 'DRK'];

// ---------------------------------------------------------------- キャラのソート/フィルタ（ゲームのソート・フィルタ画面準拠）

const CHAR_SORTS = [
  ['release', '実装順'], ['id', '入手順'], ['card_no', 'カード番号'], ['rarity', 'レアリティ'], ['element', '属性'],
  ['stars', '限界突破'], ['hp', '体力'], ['strike_atk', '打撃攻撃'], ['blast_atk', '射撃攻撃'],
  ['strike_def', '打撃防御'], ['blast_def', '射撃防御'], ['critical', 'クリティカル'], ['ki_recovery', '気力回復'],
  ['ab_z', 'Zアビの数値'], ['ab_zenkai', 'ZENKAIアビの数値'], ['ab_all', 'アビリティ合計'],
];

/**
 * キャラ一覧に出すアビリティ数値の要約（§40）。
 * 707体ぶん毎回解決すると重いので、キャラID＋星＋ZENKAIレベルをキーにキャッシュする。
 */
const _abSummaryCache = new Map();
function abilitySummary(def) {
  const my = charMy(def.id) || defaultCharMy(def);
  const key = `${def.id}:${my.stars}:${my.zenkai_lv ?? ''}:${my.z_level ?? ''}:${my.zenkai_level ?? ''}`;
  const hit = _abSummaryCache.get(key);
  if (hit) return hit;
  const ab = memberAbilityGroups({ character: def, my, effectMap: state.game.effectMap });
  // 条件を無視した「素の数値」。誰に乗るかは編成次第なので、一覧では最大値として出す
  const z = sumGroupsFor(ab.z, null, true);
  const zenkai = sumGroupsFor(ab.zenkai, null, true);
  const deploy = sumGroupsFor(ab.deploy, null, true);
  const out = { z, zenkai, deploy, total: z.total + zenkai.total + deploy.total };
  _abSummaryCache.set(key, out);
  return out;
}
const RARITY_ORDER = { ULTRA: 6, LEGEND: 5, SPARKING: 4, EXTREME: 3, HERO: 2 };
const CHAR_RARITIES = ['HERO', 'EXTREME', 'SPARKING', 'LEGEND', 'ULTRA'];
const STYLE_TAGS = [13000, 13001, 13002, 13003]; // 援護/防御/打撃/射撃タイプ
/**
 * キャラのタグを種類ごとに分ける（§52）。タグIDの番台で種類が決まっている:
 *   0〜8999 タグ（陣営・種族など）/ 9000番台 イベント・期間 / 10000番台 性別 / 12000番台 レアリティ /
 *   13000番台 タイプ / 15000番台 属性（色）/ 20000〜49999 エピソード / 50000番台・70000番台 キャラクター /
 *   60000番台 カード番号（名前・カード番号の検索で足りるので絞り込みには出さない）
 * 以前は全種類を1つの入力欄に混ぜていて、能力名やカード番号と並んで探しにくかった
 */
const TAG_GROUPS = [
  { key: 'tag', label: 'タグ', test: (id) => id < 9000 },
  { key: 'episode', label: 'エピソード', test: (id) => id >= 20000 && id < 50000 },
  { key: 'chara', label: 'キャラクター', test: (id) => (id >= 50000 && id < 60000) || (id >= 70000 && id < 80000) },
  { key: 'event', label: 'イベント・期間', test: (id) => id >= 9000 && id < 10000 },
];
const GENDER_TAGS = [10000, 10001, 10002, 10003]; // 男/女/不明/その他

function defaultCharFilter() {
  return {
    q: '', sort: 'id', desc: true, relMode: 'char', // relMode: 実装順の基準（§60）
    els: [], rarities: [], ll: false, styles: [],
    owned: '', zenkai: false, tagName: '', zStat: '',
    tagSel: { tag: '', episode: '', chara: '', event: '' }, // 種類ごとの指定（§52）。どれもAND
    genders: [],
    siteTags: [], // サイト内タグ（§33）。複数選んだらAND
    showAbility: false, // タイルにZ/ZENKAIアビの数値を出す（§40）
  };
}

/** キャラのZ/ZENKAIアビリティ（最大レベル）が指定ステータスを盛るか */
function charBoostsStat(def, stat) {
  for (const list of [def.z_ability, def.zenkai_ability]) {
    const top = list?.[list.length - 1];
    for (const g of top?.groups || []) {
      for (const e of g.effects || []) {
        const hit = lookupEffectName(e.text, state.game.effectMap);
        if (hit && hit.stats && hit.stats.includes(stat)) return true;
      }
    }
  }
  return false;
}

function applyCharSortFilter(defs, f) {
  const q = f.q.trim();
  // 旧形式（名前1つ）の保存データも読めるようにしておく
  const tagId = f.tagName
    ? Number(Object.entries(state.game.tags).find(([, n]) => n === f.tagName)?.[0])
    : null;
  const sel = Object.values(f.tagSel || {}).filter((v) => v !== '' && v != null).map(Number);
  const genders = f.genders || [];
  let list = defs.filter((d) =>
    (!q || (d.name || '').includes(q) || (d.card_no || '').includes(q)) &&
    (f.els.length === 0 || f.els.some((e2) => (d.elements || [d.element]).includes(e2))) &&
    (f.rarities.length === 0 || f.rarities.includes(d.rarity)) &&
    (!f.ll || d.lf) &&
    (f.styles.length === 0 || f.styles.some((t) => (d.tags || []).includes(t))) &&
    (f.owned === '' || (f.owned === 'owned') === isOwned(d.id)) &&
    (!f.zenkai || d.zenkai) &&
    (tagId == null || Number.isNaN(tagId) || (d.tags || []).includes(tagId)) &&
    sel.every((t) => (d.tags || []).includes(t)) &&
    (genders.length === 0 || genders.some((t) => (d.tags || []).includes(t))) &&
    (!f.zStat || charBoostsStat(d, f.zStat)) &&
    (f.siteTags.length === 0 || f.siteTags.every((t) => (d.site_tags || []).includes(t))));

  const relIdx = f.sort === 'release' && f.relMode === 'frag' ? exclusiveIndex() : null;
  const val = (d) => {
    switch (f.sort) {
      case 'id': return d.id;
      case 'release': return releaseValue(d, f.relMode || 'char', relIdx);
      case 'rarity': return RARITY_ORDER[d.rarity] || 0;
      case 'element': return ELEMENTS.indexOf(d.element);
      case 'stars': return charMy(d.id) ? (Number(charMy(d.id).stars) || 0) : (isOwned(d.id) ? 7 : -1);
      case 'ab_z': return abilitySummary(d).z.total;
      case 'ab_zenkai': return abilitySummary(d).zenkai.total;
      case 'ab_all': return abilitySummary(d).total;
      case 'critical': return Number(d.soul_max?.critical) || 0;
      default: return Number(d.stats?.[f.sort]) || 0;
    }
  };
  const dir = f.desc ? -1 : 1;
  list.sort((a, b) => {
    let c;
    if (f.sort === 'card_no') c = String(a.card_no || '').localeCompare(String(b.card_no || ''));
    else c = val(a) - val(b);
    if (c === 0 && f.sort === 'release') c = (Number(a.rel ?? a.id) || 0) - (Number(b.rel ?? b.id) || 0); // 同じ日はキャラの実装順
    return c !== 0 ? dir * c : b.id - a.id; // 同値は入手順（新しい順）
  });
  return list;
}

/**
 * アビリティ効果1件の表示名。与ダメージ（§37）は最終火力への乗算であって
 * ステータス補正ではないので、「打撃攻撃力」ではなく「打撃与ダメージ」と出す。
 * ここを間違えると、ステータス画面に出ない値をステータス補正と誤解させてしまう。
 */
function effectLabel(e) {
  if (e.damage) {
    if (e.stat === 'strike_atk') return '打撃与ダメージ';
    if (e.stat === 'blast_atk') return '射撃与ダメージ';
    return '与ダメージ';
  }
  return `${e.base === false ? '' : '基礎'}${STAT_LABELS[e.stat] || e.stat}`;
}

/**
 * アビリティ条件のトークン1つを日本語にする。
 * 条件には「タグID指定」と「属性指定（{element:'RED'}）」の2形式があり、
 * 属性形式を取りこぼすと「不明」と表示されてしまう（実際にそうなっていた）。
 */
function condTokenLabel(tk, tags) {
  if (tk.element) return String(tk.element);
  if (tk.name) return tk.name;
  if (tk.tag != null) return tags?.[String(tk.tag)] || `タグ${tk.tag}`;
  return '不明';
}

/** ソート/フィルタ操作UI（キャラタブと編成のキャラ選択で共用） */
/**
 * サイト内タグ（§33）の絞り込みUI。系統ごとにたたんで並べる。
 * 実際に1体以上に付いているタグだけを出す（空振りする選択肢を並べない）。
 */
function siteTagFilterUI(f, onChange, chip, refreshers = []) {
  const defs = state.game.siteTags;
  if (!defs || !(defs.tags || []).length) return null;
  const count = new Map();
  for (const d of Object.values(state.game.characters)) {
    for (const t of d.site_tags || []) count.set(t, (count.get(t) || 0) + 1);
  }
  const byCat = new Map();
  for (const t of defs.tags) {
    if (!count.get(t.id)) continue;
    if (!byCat.has(t.category)) byCat.set(t.category, []);
    byCat.get(t.category).push(t);
  }
  if (byCat.size === 0) return null;
  // 該当数の少ない順に並べる。ほぼ全キャラが持つタグ（体力回復など）は絞り込みに効かないので後ろへ
  for (const arr of byCat.values()) arr.sort((a, b) => count.get(a.id) - count.get(b.id));
  const rows = (defs.categories || []).filter((c) => byCat.has(c.id)).map((c) =>
    el('div', {},
      el('div', { class: 'item-title', style: 'margin-top:6px' }, c.label),
      el('div', { class: 'chip-row' },
        byCat.get(c.id).map((t) => chip(
          `${t.label}(${count.get(t.id)})`,
          () => f.siteTags.includes(t.id),
          () => {
            const i = f.siteTags.indexOf(t.id);
            if (i >= 0) f.siteTags.splice(i, 1); else f.siteTags.push(t.id);
          })))));
  const sum = el('summary', {});
  const label = () => {
    sum.textContent = `能力で絞り込む（サイト内タグ）${f.siteTags.length ? ` — ${f.siteTags.length}件選択中` : ''}`;
  };
  label();
  refreshers.push(label);
  return el('details', { open: f.siteTags.length > 0 }, sum,
    el('p', { class: 'small-note' }, 'アビリティ本文から「いつ・何をするか」で自動分類したタグです。複数選ぶと全て満たすキャラだけが残ります。'),
    rows);
}

/** 保存データの互換を吸収して目的関数を返す（§46） */
function zenkaiObjectiveOf(m) {
  if (m.zenkaiObjective) return m.zenkaiObjective;
  return m.zenkaiBalance === true ? 'balance' : 'total';
}

/** エース指定のUI（§46）。バトル3体から選び、控えに残す量を決める */
function aceControls(m) {
  const battle = battleIds().map(String).map((id) => charDef(id)).filter(Boolean);
  if (battle.length === 0) {
    return el('p', { class: 'small-note' }, 'バトル出撃キャラを選ぶと、エースを指定できます。');
  }
  if (!battle.some((d) => String(d.id) === String(m.aceId))) m.aceId = String(battle[0].id);
  return el('div', { style: 'margin:4px 0 6px 22px' },
    el('label', {}, 'エース（重点的に強化するキャラ）',
      el('select', { onchange: (e) => { m.aceId = e.target.value; } },
        battle.map((d) => el('option', { value: String(d.id), selected: String(m.aceId) === String(d.id) }, d.name)))),
    el('label', {}, `他のメンバーに残す量: ${Math.round((m.aceKeep ?? 0.6) * 100)}%`,
      el('input', {
        type: 'range', min: '0', max: '100', step: '10',
        value: String(Math.round((m.aceKeep ?? 0.6) * 100)),
        oninput: (e) => {
          m.aceKeep = Number(e.target.value) / 100;
          e.target.parentElement.firstChild.textContent = `他のメンバーに残す量: ${e.target.value}%`;
        },
      })),
    el('p', { class: 'small-note' },
      '「行き渡らせる」で他メンバーが取れる伸び率の、この割合を最低ラインとして確保したうえで、'
      + 'エースの伸び率を最大化します。0%にすると完全にエース専用、100%にすると「行き渡らせる」に近づきます。'
      + '装備の取り合いでもエースを優先します。'));
}

// ---------------------------------------------------------------- 実装順（§60）
let _exclIdx = { game: null, idx: null };
/** キャラID → 専用のユニーク・プラチナフラグ（新しい順）。ゲームデータごとにキャッシュ */
function exclusiveIndex() {
  if (_exclIdx.game !== state.game) _exclIdx = { game: state.game, idx: exclusiveFragIndex(state.game.characters, state.game.fragments) };
  return _exclIdx.idx;
}
/** 専用フラグ実装順のとき、タイルの下に出す「何がいつ来たか」 */
function releaseNoteLine(def, f) {
  if (f.sort !== 'release' || f.relMode !== 'frag') return null;
  const top = exclusiveIndex().get(String(def.id))?.[0];
  return el('div', { class: 'ab-line' }, top ? `${RARITY_LABELS[top.rarity] || top.rarity} ${formatFragDate(top.date)}` : '専用フラグなし');
}

function charFilterControls(f, onChange) {
  // チップは押しても作り直されない（一覧だけ再描画する）ため、選択状態を自前で塗り直す。
  // 「獲得済み/未獲得」のような排他チップもあるので、1つ押したら全チップを塗り直す。
  const refreshers = [];
  const refreshChips = () => { for (const r of refreshers) r(); };
  const chip = (label, isOn, toggle) => {
    const b = el('button', {
      class: `chip${isOn() ? ' on' : ''}`,
      onclick: () => { toggle(); refreshChips(); onChange(); },
    }, label);
    refreshers.push(() => { b.className = `chip${isOn() ? ' on' : ''}`; });
    return b;
  };
  const toggleIn = (arr, v) => {
    const i = arr.indexOf(v);
    if (i >= 0) arr.splice(i, 1); else arr.push(v);
  };
  // 旧形式の保存データを補う（§52）
  if (!f.tagSel) f.tagSel = { tag: '', episode: '', chara: '', event: '' };
  if (!f.genders) f.genders = [];
  // 1体以上に付いているタグだけを、種類ごとに該当数つきで出す
  const tagCount = new Map();
  for (const d of Object.values(state.game.characters)) {
    for (const t of new Set(d.tags || [])) tagCount.set(t, (tagCount.get(t) || 0) + 1);
  }
  const section = (label, ...chips) => el('div', { class: 'filter-section' },
    el('div', { class: 'filter-label' }, label), el('div', { class: 'chip-row' }, ...chips));
  const tagSelect = (g) => {
    const ids = [...tagCount.keys()].filter((id) => g.test(id) && state.game.tags[String(id)]);
    // エピソードは時系列（ID順）、それ以外は名前順
    ids.sort(g.key === 'episode' ? (a, b) => a - b : (a, b) => tagName(a).localeCompare(tagName(b), 'ja'));
    return el('label', {}, g.label,
      el('select', { onchange: (e) => { f.tagSel[g.key] = e.target.value; onChange(); } },
        el('option', { value: '', selected: !f.tagSel[g.key] }, '指定なし'),
        ids.map((id) => el('option', { value: String(id), selected: String(f.tagSel[g.key]) === String(id) },
          `${tagName(id)}（${tagCount.get(id)}）`))));
  };
  // 実装順の基準（§60）。実装順を選んでいるときだけ出す
  const relRow = el('div', { class: 'chip-row' },
    el('span', { class: 'small-note', style: 'align-self:center' }, '新しさの基準:'),
    RELEASE_MODES.map(([k, label]) => chip(label, () => (f.relMode || 'char') === k, () => { f.relMode = k; })));
  relRow.hidden = f.sort !== 'release';
  return el('div', {},
    el('div', { class: 'filter-row sticky-bar' },
      el('input', {
        type: 'search', value: f.q, placeholder: '名前・カード番号で検索',
        oninput: (e) => { f.q = e.target.value; onChange(); },
      }),
      el('select', {
        style: 'flex:none;width:110px',
        onchange: (e) => { f.sort = e.target.value; relRow.hidden = f.sort !== 'release'; onChange(); },
      }, CHAR_SORTS.map(([k, label]) => el('option', { value: k, selected: f.sort === k }, label))),
      el('button', {
        class: 'chip on', style: 'flex:none',
        onclick: (e) => { f.desc = !f.desc; e.target.textContent = f.desc ? '降順▼' : '昇順▲'; onChange(); },
      }, f.desc ? '降順▼' : '昇順▲')),
    relRow,
    el('details', {},
      el('summary', {}, 'フィルタ'),
      section('レアリティ',
        CHAR_RARITIES.map((r) => chip(r, () => f.rarities.includes(r), () => toggleIn(f.rarities, r))),
        chip('LL', () => f.ll, () => { f.ll = !f.ll; }),
        chip('ZENKAI', () => f.zenkai, () => { f.zenkai = !f.zenkai; })),
      section('色（属性）',
        ELEMENTS.map((e2) => chip(e2, () => f.els.includes(e2), () => toggleIn(f.els, e2)))),
      section('タイプ',
        STYLE_TAGS.map((t) => chip(tagName(t), () => f.styles.includes(t), () => toggleIn(f.styles, t)))),
      section('性別',
        GENDER_TAGS.filter((t) => tagCount.get(t)).map((t) => chip(tagName(t), () => f.genders.includes(t), () => toggleIn(f.genders, t)))),
      section('獲得',
        chip('獲得済み', () => f.owned === 'owned', () => { f.owned = f.owned === 'owned' ? '' : 'owned'; }),
        chip('未獲得', () => f.owned === 'unowned', () => { f.owned = f.owned === 'unowned' ? '' : 'unowned'; })),
      el('div', { class: 'tag-group-grid' }, TAG_GROUPS.map((g) => tagSelect(g))),
      f.tagName
        ? el('p', { class: 'small-note' }, `以前の指定「${f.tagName}」も有効です（リセットで解除）。`)
        : null,
      el('div', { class: 'row' },
        el('label', {}, 'Z/ZENKAIアビ効果',
          el('select', { onchange: (e) => { f.zStat = e.target.value; onChange(); } },
            el('option', { value: '', selected: f.zStat === '' }, '指定なし'),
            STATS.map((s) => el('option', { value: s, selected: f.zStat === s }, STAT_LABELS[s]))))),
      siteTagFilterUI(f, onChange, chip, refreshers),
      el('div', { class: 'chip-row' },
        chip('アビリティ数値を表示', () => f.showAbility, () => { f.showAbility = !f.showAbility; })),
      el('button', {
        class: 'btn secondary small',
        onclick: () => { Object.assign(f, defaultCharFilter()); onChange(true); },
      }, 'リセット')),
  );
}
// 重みは「Σ 重み × ❸（絶対値）」の空間の値（§17）。ステータスごとに ❶ の桁が大きく違う
// （体力 ≈160万 / 攻撃 ≈22万 / 防御 ≈15万）ため、「特化（総合重視）」系は桁を補正した重みにしている
// （例: 体力0.07 ≒ 相対値時代の0.5に相当）。クリティカル・気力回復は❸換算の絶対値が微小なため
// 多ステータス目標からは除外（単一ステータス指定や総合ステ最大では従来どおり扱える）。
const PRESETS = {
  strike_pure: { label: '完全打撃特化', weights: { strike_atk: 1 } },
  // §43/§44: 「打撃特化（総合重視）」は “打撃を伸ばしつつ、防御と体力も上げる” という意味。
  // 反対側の攻撃（射撃）は 0 にして計上しない（以前は 0.15 入っていたため、
  // 射撃しか上げないフラグが僅差で勝つことがあった）。
  // 防御は 0.5→0.6 に留める。実データ50体で測ると 0.9 では主軸の打撃が -11% も落ちて
  // 「主軸を伸ばしつつ」に反した。0.6 なら主軸 -3% で防御 +7%（§44）
  strike_total: { label: '打撃特化（総合重視）', weights: { strike_atk: 1, blast_atk: 0, hp: 0.08, strike_def: 0.6, blast_def: 0.6 } },
  balance: { label: '総合バランス', weights: { hp: 0.08, strike_atk: 0.8, blast_atk: 0.8, strike_def: 0.75, blast_def: 0.75 } },
  // 「付いている補正%の合計」を最大化する（+1%はどのステータスでも等価）。
  // percent: true のプリセットは、キャラごとに ❶ で正規化した重み（w×100000/❶）を実行時に生成する。
  // クリティカル・気力回復は%が安く稼げて評価が荒れるため対象外（主要5ステのみ）
  total: {
    label: '総合強化重視（補正%の合計を最大化）', percent: true,
    weights: { hp: 1, strike_atk: 1, blast_atk: 1, strike_def: 1, blast_def: 1 },
  },
  // §59: 「打撃特化（クリティカル重視）」は削除。基礎クリティカル（クリティカル値）は発生率に関係しない
  // （素の発生率は3〜5%で固定）との情報のため。保存済みの選択は balance に戻る（m.preset の検査）
  blast_total: { label: '射撃特化（総合重視）', weights: { blast_atk: 1, strike_atk: 0, hp: 0.08, strike_def: 0.6, blast_def: 0.6 } },
  blast_pure: { label: '完全射撃特化', weights: { blast_atk: 1 } },
  // 体力被回復量（heal_received）は擬似ステータス（§25: +1% = 重み×1,000点。
  // 重み1で防御+0.6〜0.8%相当）。回復役がいるパーティでは耐久に直結する
  defense: { label: '耐久特化', weights: { hp: 0.14, strike_def: 1, blast_def: 1, heal_received: 0.3 } },
  // 耐久を主軸にしつつ攻撃も捨てない（§32）。純耐久だとZENKAIアビ持ちより
  // 防御値だけ大きいキャラが勝ってしまい、編成として弱くなるとの指摘への対応
  defense_total: {
    label: '耐久特化（総合重視）',
    weights: { hp: 0.1, strike_def: 1, blast_def: 1, strike_atk: 0.35, blast_atk: 0.35, heal_received: 0.3 },
  },
  defense_heal: {
    label: '耐久特化（被回復量重視）',
    weights: { hp: 0.14, strike_def: 1, blast_def: 1, heal_received: 1 },
  },
  // ゲーム内メタの参考評価: 体力は高いほど良い / 打撃は射撃よりダメージが出るため
  // 打撃攻撃と打撃防御をやや重視。補正%等価（percent）をベースに重みだけ傾ける。
  meta: {
    label: '実戦バランス（ゲームメタ重視）', percent: true,
    weights: { hp: 1.15, strike_atk: 1.1, blast_atk: 0.95, strike_def: 1.15, blast_def: 0.85 },
  },
};

// バトルスタイル → 長所を伸ばす最適化目標（提案機能）。
// タイプに合ったステータスほど基礎値が高く、%補正の効果も大きい。
const STYLE_OBJECTIVES = [
  { tag: 13002, opt: { mode: 'single', stat: 'strike_atk' }, objLabel: '打撃攻撃力の単一最大化', metric: 'strike_atk' },
  { tag: 13003, opt: { mode: 'single', stat: 'blast_atk' }, objLabel: '射撃攻撃力の単一最大化', metric: 'blast_atk' },
  { tag: 13001, opt: { mode: 'preset', preset: 'defense' }, objLabel: '耐久特化プリセット', metric: 'hp' },
  { tag: 13000, opt: { mode: 'preset', preset: 'defense' }, objLabel: '耐久特化プリセット', metric: 'hp' },
];

// ---------------------------------------------------------------- DOM ヘルパ

const $ = (sel) => document.querySelector(sel);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === 'class') node.className = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'selected' || k === 'readOnly' || k === 'open') node[k] = v;
    else if (k === 'value') node.value = v;
    else node.setAttribute(k, v);
  }
  for (const c of children.flat(3)) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

/** replaceChildren / append に null・false を渡すと "null" 文字列になるのを防ぐ */
function nodes(...children) {
  return children.flat(3).filter((c) => c != null && c !== false);
}

function fmt(n, digits = 2) {
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('ja-JP', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
const fmt0 = (n) => fmt(n, 0);

function showMsg(type, text) {
  const box = el('div', { class: `msg msg-${type}` }, text);
  box.append(el('button', { class: 'close', onclick: () => box.remove() }, '×'));
  $('#banner').append(box);
  return box;
}
function clearMsgs() { $('#banner').replaceChildren(); }

function tagName(id) { return state.game.tags[String(id)] || `タグ${id}`; }
function tagChips(ids) { return (ids || []).map((t) => el('span', { class: 'tagchip' }, tagName(t))); }

function assetURL(path) {
  if (!path) return '';
  const base = state.game.config.asset_base || '';
  return path.startsWith('http') ? path : base + (path.startsWith('/') ? path : '/' + path);
}
function lazyImg(path, alt = '') {
  if (!path) return el('div', { class: 'noimg' });
  return el('img', {
    src: assetURL(path), alt, loading: 'lazy',
    onerror: (e) => { e.target.style.display = 'none'; },
  });
}

function labeledNum(labelText, model, key, opts = {}) {
  return el('label', {}, labelText,
    el('input', {
      type: 'number', inputmode: 'decimal', step: 'any', value: model[key],
      oninput: (e) => { model[key] = e.target.value === '' ? 0 : Number(e.target.value); opts.oninput?.(); },
    }));
}

// ---------------------------------------------------------------- 共通データアクセス

async function persistMy() {
  syncPartyToMyData();
  try { await store.saveMyData(state.my); }
  catch (e) { showMsg('error', `■ 保存に失敗しました\n${e.message}`); }
}
async function persistOverridesAndReload() {
  try {
    await store.saveOverrides(state.overrides);
    state.game = await store.loadGameData();
  } catch (e) { showMsg('error', `■ 保存に失敗しました\n${e.message}`); }
}

function charDef(id) { return state.game.characters[String(id)]; }
function fragDef(id) { return state.game.fragments[String(id)]; }
/** 覚醒フラグメント判定（rarity コードが awakened〜。ゲーム内では豪華枠で区別される） */
function isAwakenedFrag(f) { return String(f?.rarity || '').startsWith('awakened'); }
function charMy(id) { return state.my.characters[String(id)]; }
/**
 * 所持判定。既定は「全キャラ所持」（own_all !== false）。
 * 星やブーストの個別カスタマイズは charMy への登録（ensureCharMy）で行い、
 * 未登録キャラは defaultCharMy（★7・ソウルブースト最大）として扱う。
 */
function isOwned(id) {
  const m = charMy(id);
  // 「未所持にする」で明示的に外したキャラは、全キャラ所持が標準でも所持扱いにしない（§32）
  if (m && m.owned === false) return false;
  return state.my.own_all !== false || !!m;
}
/**
 * カスタマイズ保存用に my 登録を保証する（未登録なら既定値で作る）。
 * 既存エントリも既定値で埋め直す: インポートしたファイルや古い版のデータには
 * boost などのキーが欠けていることがあり、欠けたまま使うと詳細画面が落ちる（§34）
 */
function ensureCharMy(id) {
  const cid = String(id);
  const def = defaultCharMy(charDef(id));
  const cur = state.my.characters[cid];
  if (!cur) { state.my.characters[cid] = def; return def; }
  for (const [k, v] of Object.entries(def)) if (cur[k] === undefined || cur[k] === null) cur[k] = v;
  return cur;
}
const zeroStats = () => Object.fromEntries(STATS.map((s) => [s, 0]));

/** フラグメント所持数。初期値は6枚（未設定時）。タップで自由に増減できる */
const DEFAULT_FRAG_COUNT = 6;
function fragCount(id) {
  const v = state.my.fragments[String(id)];
  return v == null ? DEFAULT_FRAG_COUNT : Math.max(0, Number(v) || 0);
}
async function setFragCount(id, n) {
  state.my.fragments[String(id)] = Math.max(0, Math.floor(n));
  await persistMy();
}

function defaultCharMy(def) {
  return {
    stars: 7, equip_slots: 3,
    boost: { ...zeroStats(), ...(def?.soul_max || {}) },
    arts_lv: { s: 99, b: 99, p: 99 }, // アーツブーストLv（打撃/射撃/特殊 — §53）
    total_override: {},
    z_level: 'auto', deploy_z_level: 'auto', zenkai_level: 'auto',
    zenkai_lv: ZENKAI_DEFAULT_LEVEL, // ZENKAIレベル（ZENKAIソウル依存。星とは別 — §38）
    z_ability: [], ll_ability: [], zenkai_ability: [],
  };
}

/**
 * プラウドのチーム数（§47: 3戦目を追加）。
 * 3戦目は「1戦目と2戦目のキャラ（パーティの6体）から、各戦2体まで編成できる3体での戦い」（§48）
 */
const PROUD_TEAMS = 3;
/** 今のモードで使う枠のID（スタンダード=6枠 / プラウド=9枠）。空き枠は '' のまま */
function activeSlotIds() {
  return ui.party.memberIds.slice(0, ui.party.mode === 'proud' ? PROUD_TEAMS * 3 : 6);
}
/** 重複を除いた並び（3戦目はパーティの6体から選ぶので、同じキャラが2枠に入る） */
function uniqIds(ids) {
  const seen = new Set();
  const out = [];
  for (const id of ids) {
    if (!id || !charDef(id) || seen.has(String(id))) continue;
    seen.add(String(id));
    out.push(id);
  }
  return out;
}
function partyMembers() {
  return uniqIds(activeSlotIds())
    .map((id) => ({ character: charDef(id), my: charMy(id) || defaultCharMy(charDef(id)) }));
}
/** バトルメンバー: スタンダード=上段3体 / プラウド=全チームの出撃キャラ（重複なし） */
function battleIds() {
  return uniqIds(ui.party.mode === 'proud' ? activeSlotIds() : ui.party.memberIds.slice(0, 3));
}
/** 枠番号 → チーム番号（プラウドのみ。0=1戦目 / 1=2戦目 / 2=3戦目） */
function teamOfSlot(i) { return Math.floor(i / 3); }
/**
 * プラウドのチーム別リーダー（teams と同じ並び — §48 ユーザー確認済み）。
 * リーダーは常に1体・左上（枠0）のみ。**2戦目はリーダー無し**。
 * 3戦目は左上のキャラを選んだときだけ、そのキャラがリーダー
 */
function proudLeaders(l1) {
  return proudLeadersOf(ui.party.memberIds, ...(l1 === undefined ? [] : [l1]));
}
/**
 * プラウド時のチーム分け（1戦目=枠1-3 / 2戦目=枠4-6 / 3戦目=枠7-9）。
 * 空チームも位置を保持して返す（leaders 配列との添字対応を崩さないため。
 * optimizer 側が空チームを安全にスキップする）
 */
function proudTeams() {
  if (ui.party.mode !== 'proud') return null;
  return Array.from({ length: PROUD_TEAMS }, (_, t) =>
    ui.party.memberIds.slice(t * 3, t * 3 + 3).filter((id) => id && charDef(id)));
}
/** このキャラが出るチーム番号の一覧（プラウド。3戦目にも出るなら2件） */
function teamsOfChar(cid) {
  const out = [];
  ui.party.memberIds.slice(0, PROUD_TEAMS * 3).forEach((x, i) => {
    if (x && String(x) === String(cid) && !out.includes(teamOfSlot(i))) out.push(teamOfSlot(i));
  });
  return out;
}
const TEAM_LABELS = ['1戦目', '2戦目', '3戦目'];

/** 編成＋最適化目標の署名（提案カードの陳腐化検出に使う。重み変更でも失効させる） */
function partySig() {
  return JSON.stringify([ui.party.mode, ...activeSlotIds(), currentWeights()]);
}
/**
 * 効果条件（「バトルメンバーに〜がいると」）の判定文脈をキャラごとに作る。
 * スタンダード: 全員の文脈 = バトル3体 / プラウド: 自分のチーム3体
 */
function battleContexts(members) {
  const info = (m) => ({
    id: m.character.id, tags: m.character.tags,
    element: m.character.element, elements: m.character.elements,
  });
  const ctxs = {};
  if (ui.party.mode === 'proud') {
    // 再選出キャラは最初に出るチームの文脈を代表にする（チーム別は battleContextsByTeam）
    const byTeam = battleContextsByTeam(members);
    for (let t = byTeam.length - 1; t >= 0; t--) Object.assign(ctxs, byTeam[t]);
  } else {
    const bs = battleIds().map(String);
    const bm = members.filter((m) => bs.includes(String(m.character.id)));
    for (const m of members) {
      ctxs[String(m.character.id)] = { selfId: m.character.id, self: info(m), members: bm.map(info) };
    }
  }
  return ctxs;
}
/**
 * プラウドのチーム別の効果条件文脈（§47）。teams と同じ並びで `{cid: ctx}` の配列。
 * 3戦目の再選出キャラは1戦目と3戦目で一緒に戦う顔ぶれが違うので、条件の達成もチームごとに違う
 */
function battleContextsByTeam(members) {
  const info = (m) => ({
    id: m.character.id, tags: m.character.tags,
    element: m.character.element, elements: m.character.elements,
  });
  return Array.from({ length: PROUD_TEAMS }, (_, t) => {
    const teamIds = ui.party.memberIds.slice(t * 3, t * 3 + 3).filter(Boolean).map(String);
    const teamMembers = members.filter((m) => teamIds.includes(String(m.character.id)));
    const ctxs = {};
    for (const m of teamMembers) {
      ctxs[String(m.character.id)] = { selfId: m.character.id, self: info(m), members: teamMembers.map(info) };
    }
    return ctxs;
  });
}
function memberEquips(cid) {
  const slots = Number(charMy(cid)?.equip_slots) || 3;
  const arr = (ui.party.equips[String(cid)] || []).slice(0, slots);
  while (arr.length < slots) arr.push(null);
  return arr;
}
/** パーティ全体でのフラグメント使用数（excludeSlot: {cid, idx} を除外） */
function assignedCount(fid, exclude = null) {
  let n = 0;
  // 再選出キャラは2枠にいても装備は1組（§47）なので、キャラ単位で数える
  for (const cid of uniqIds(activeSlotIds())) {
    memberEquips(cid).forEach((f, idx) => {
      if (f === String(fid) || f === Number(fid)) {
        if (exclude && String(exclude.cid) === String(cid) && exclude.idx === idx) return;
        n++;
      }
    });
  }
  return n;
}

/** 今の編成を my_data の形にする（自動保存とプリセット保存で共用 — §41） */
function currentPartySnapshot(name) {
  return {
    name: name || '編成1',
    mode: ui.party.mode,
    // 空きスロットは null で位置を保持（キャラID 0 = 孫悟空 と衝突させない）
    member_ids: ui.party.memberIds.map((x) => (x === '' || x == null ? null : Number(x))),
    battle_ids: battleIds().map(Number),
    equips: JSON.parse(JSON.stringify(ui.party.equips || {})),
    display_stat: ui.displayStat,
    opt: JSON.parse(JSON.stringify(ui.opt)),
  };
}
function syncPartyToMyData() {
  state.my.parties = [currentPartySnapshot('編成1')];
}
/** スナップショットを今の編成に読み込む（自動復元とプリセット読込で共用） */
function applyPartySnapshot(p) {
  if (!p) return;
  const ids = (p.member_ids || []).map((x) => (x == null || x === '' ? '' : String(x)));
  // 旧データ（6枠）も読めるよう、足りない枠は空で埋める（§47 で9枠に拡張）。
  // v2.35 の誤ったルール（6体の外から3戦目を選べた）で保存された3戦目はここで正す（§48）
  ui.party.memberIds = sanitizeThird(Array.from({ length: PROUD_TEAMS * 3 }, (_, i) => ids[i] || '')).ids;
  ui.party.equips = JSON.parse(JSON.stringify(p.equips || {}));
  ui.party.mode = p.mode === 'proud' ? 'proud' : 'standard';
  if (p.display_stat) ui.displayStat = p.display_stat;
  if (p.opt) Object.assign(ui.opt, p.opt);
}
function restorePartyFromMyData() {
  applyPartySnapshot(state.my.parties?.[0]);
}

/** 未対応効果の一覧を §6 の文言で表示する */
function reportUnknown(unknownList) {
  if (!unknownList.length) return;
  const uniq = new Map();
  for (const u of unknownList) uniq.set(`${u.fragmentId}:${u.reason}`, u);
  const lines = [...uniq.values()]
    .map((u) => `・${u.reason}${u.fragmentName && u.fragmentName !== 'アビリティ' ? `（${u.fragmentName}）` : ''}`)
    .join('\n');
  showMsg('warn',
    `■ 未対応の効果が ${uniq.size} 件ありました\n${lines}\n` +
    'これらは計算に含まれていません。実際の数値とズレる可能性があります。\n' +
    'game_data/effect_map.json への追加が必要です。');
}

function checkRarities(fragIds) {
  const known = state.game.config.known_rarities || [];
  if (known.length === 0) return true;
  for (const id of fragIds) {
    const f = fragDef(id);
    if (f && f.rarity && !isKnownRarity(f.rarity, known)) {
      showMsg('error',
        `■ 未知のレアリティ「${f.rarity}」を検出しました（フラグメント: ${f.name}）\n` +
        '計算を中止しました。game_data/config.json の known_rarities への追加が必要です。');
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------- シート（オーバーレイ）

function openSheet(title, bodyNode) {
  $('#sheet-title').textContent = title;
  $('#sheet-body').replaceChildren(bodyNode);
  $('#sheet').classList.add('open');
  $('#sheet-backdrop').classList.add('open');
}
function closeSheet() {
  $('#sheet').classList.remove('open');
  $('#sheet-backdrop').classList.remove('open');
  $('#sheet-body').replaceChildren();
}

// ---------------------------------------------------------------- タブ

function switchTab(name) {
  ui.tab = name;
  document.querySelectorAll('.tab').forEach((s) => { s.hidden = s.id !== `tab-${name}`; });
  document.querySelectorAll('#tabbar button').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === name);
  });
  window.scrollTo(0, 0);
}

// ---------------------------------------------------------------- 部品: キャラタイル / フラグタイル

function charTile(def, opts = {}) {
  const owned = isOwned(def.id);
  return el('div', {
    class: `char-tile el-${def.element}${opts.showAbility || opts.note ? ' has-ab' : ''}`,
    onclick: opts.onclick,
  },
    lazyImg(def.image, def.name),
    el('div', { class: `rarity-tag r-${def.rarity}` }, def.rarity ? def.rarity.slice(0, 2) : '?'),
    def.lf ? el('div', { class: 'll-tag' }, 'LL') : null,
    def.zenkai ? el('div', { class: 'll-tag', style: 'top:12px;background:linear-gradient(180deg,#9be08a,#3fa04f);color:#0c2a10' }, 'ZK') : null,
    owned && opts.showOwned !== false ? el('div', { class: 'owned-mark' }, '✓') : null,
    el('div', { class: 'cname' }, def.name),
    opts.showAbility ? abilityTagLine(def) : null,
    opts.note || null);
}

/** タイル下に出すアビリティ数値の1行（§40）。素の数値＝条件を無視した最大値 */
function abilityTagLine(def) {
  const a = abilitySummary(def);
  const parts = [];
  if (a.z.total > 0) parts.push(`Z+${Math.round(a.z.total)}`);
  if (a.zenkai.total > 0) parts.push(`ZK+${Math.round(a.zenkai.total)}`);
  if (a.deploy.total > 0) parts.push(`出撃+${Math.round(a.deploy.total)}`);
  if (parts.length === 0) return null;
  return el('div', { class: 'ab-line', title: abilityTagTitle(a) }, parts.join(' / '));
}

function abilityTagTitle(a) {
  const fmtSums = (s) => Object.entries({ ...s.base, ...s.nonBase, ...s.damage })
    .map(([k, v]) => `${STAT_LABELS[k] || k}+${v}%`).join(' / ') || 'なし';
  return `Zアビ: ${fmtSums(a.z)}\nZENKAIアビ: ${fmtSums(a.zenkai)}\n出撃Zアビ: ${fmtSums(a.deploy)}`;
}

function fragTile(f, opts = {}) {
  const count = fragCount(f.id);
  const used = assignedCount(f.id, opts.exclude);
  return el('div', {
    class: `frag-tile fr-${f.rarity || 'default'}${isAwakenedFrag(f) ? ' frag-awakened' : ''}${count > 0 ? '' : ' not-owned'}${opts.disabled ? ' disabled' : ''}`,
    onclick: opts.onclick,
    title: f.name,
  },
    lazyImg(f.icon, f.name),
    used > 0 ? el('div', { class: 'equipped-badge' }, '装備中') : null,
    isTournamentOnly(f) ? el('div', { class: 'top-badge' }, '力の大会') : null,
    el('div', { class: 'count-badge' }, opts.showRemaining ? `残${Math.max(0, count - used)}` : `×${count}`));
}

// ---------------------------------------------------------------- 編成タブ

/**
 * ZENKAIアビリティの行き渡り（§45）。
 * ZENKAIアビは属性条件つきが多く、属性によっては**誰からも乗らない**ことがある。
 * 「打撃特化にしたキャラより耐久特化のキャラの方が打撃が高い」といった違和感の正体が
 * これなので、バトル3体それぞれが何件受け取っているかを常に見せる。
 */
function zenkaiCoverageView(members) {
  if (ui.party.mode !== 'standard' || members.length === 0) return null;
  const bSet = new Set(battleIds().map(String));
  const battle = members.filter((m) => bSet.has(String(m.character.id)));
  if (battle.length === 0) return null;
  const rows = battle.map((t) => {
    let hits = 0;
    const sum = {};
    for (const src of members) {
      const ab = memberAbilityGroups({ character: src.character, my: src.my, effectMap: state.game.effectMap });
      const got = sumGroupsFor(ab.zenkai, t.character, false);
      if (got.total > 0) {
        hits++;
        for (const [k, v] of Object.entries({ ...got.base, ...got.nonBase })) sum[k] = (sum[k] || 0) + v;
      }
    }
    return { name: t.character.name, hits, sum };
  });
  if (rows.every((r) => r.hits === 0) && !members.some((m) => m.character.zenkai)) return null;
  const zero = rows.filter((r) => r.hits === 0);
  return el('div', { class: 'card sub-card', style: 'margin-bottom:8px' },
    el('h3', {}, 'ZENKAIアビリティの行き渡り'),
    rows.map((r) => el('div', { class: 'effline' },
      el('span', { class: r.hits > 0 ? 'ultra-cond-ok' : 'ultra-cond-ng' },
        `${r.name}: ${r.hits > 0 ? `${r.hits}件` : '0件（誰からも乗っていません）'}`),
      r.hits > 0 ? el('span', { class: 'small-note' },
        ' ' + Object.entries(r.sum).map(([k, v]) => `${STAT_LABELS[k] || k}+${v}%`).join(' / ')) : null)),
    zero.length
      ? el('p', { class: 'small-note' },
          `${zero.map((r) => r.name).join('・')} には ZENKAIアビが1件も乗っていません。`
          + 'ZENKAIアビは「属性＋タグ」条件が多く、属性によっては該当キャラがほとんど存在しません。'
          + 'キャラ詳細の「ゼンカイ枠に置けるZENKAI覚醒キャラ」で候補数を確認できます。')
      : null);
}

/**
 * パーティ全体の「力の共鳴」サマリ（§43）。
 * ULTRAキャラが何人いて、それぞれ何%受け取れているかを編成画面に出す。
 * タグを揃えるほど伸びるので、編成を組み替える判断材料になる。
 */
function resonanceSummary(members) {
  if (ui.party.mode !== 'standard' || members.length === 0) return null;
  const leaderId = ui.party.memberIds[0] || null;
  const rows = [];
  for (const m of members) {
    const e = resonanceEffect(m.character, members, leaderId, state.game.effectMap);
    if (!e) continue;
    rows.push({ m, e });
  }
  if (rows.length === 0) return null;
  const total = rows.reduce((t, r) => t + r.e.pct, 0);
  return el('div', { class: 'card sub-card', style: 'margin-bottom:8px' },
    el('h3', {}, '力の共鳴（ULTRAアビリティ）'),
    rows.map(({ m, e }) => el('div', { class: 'effline' },
      el('span', { class: e.pct > 0 ? 'ultra-cond-ok' : 'ultra-cond-ng' },
        `${m.character.name}: +${e.pct}%`),
      el('span', { class: 'small-note' },
        e.isLeader ? '（リーダーのため固定値）' : `（タグ「${e.tagName}」${e.count}人）`))),
    el('p', { class: 'small-note' },
      `合計 +${total}%（与ダメージ・気力回復速度）。`
      + 'メンバーの場合は指定タグの人数で増えるので、タグを揃えるほど伸びます。'
      + 'これらはステータスとは別枠の戦闘補正で、ステータス計算・最適化には含めていません（§44）。'));
}

/**
 * 編成プリセット（§41）。名前を付けて保存・呼び出し・上書き・削除する。
 * 自動保存の parties[0]（今いじっている編成）とは別物で、party_presets に持つ。
 */
function partyPresets() {
  if (!Array.isArray(state.my.party_presets)) state.my.party_presets = [];
  return state.my.party_presets;
}

function partyPresetBar() {
  const list = partyPresets();
  const sel = el('select', {
    id: 'party-preset-sel',
    style: 'flex:1;min-width:0',
    onchange: (e) => { ui.presetSel = e.target.value; },
  },
    el('option', { value: '' }, list.length ? '— プリセットを選ぶ —' : '— 保存されたプリセットなし —'),
    list.map((p) => el('option', { value: p.id, selected: ui.presetSel === p.id },
      `${p.name}（${new Set((p.member_ids || []).slice(0, p.mode === 'proud' ? 9 : 6).filter((x) => x != null).map(String)).size}体${p.mode === 'proud' ? '・プラウド' : ''}）`)));
  const current = () => list.find((p) => p.id === ui.presetSel);

  const load = () => {
    const p = current();
    if (!p) { showMsg('warn', '■ 読み込むプリセットを選んでください。'); return; }
    if (!confirm(`「${p.name}」を読み込みます。今の編成は上書きされます。よろしいですか？`)) return;
    applyPartySnapshot(p);
    persistMy();
    renderParty();
    showMsg('ok', `「${p.name}」を読み込みました。`);
  };
  const saveNew = async () => {
    const name = prompt('プリセット名を入力してください', `編成${list.length + 1}`);
    if (name == null) return;
    const trimmed = name.trim();
    if (!trimmed) { showMsg('warn', '■ 名前を入力してください。'); return; }
    const p = { ...currentPartySnapshot(trimmed), id: `p${Date.now()}`, saved_at: new Date().toISOString() };
    list.push(p);
    ui.presetSel = p.id;
    await persistMy();
    renderParty();
    showMsg('ok', `「${trimmed}」として保存しました。`);
  };
  const overwrite = async () => {
    const p = current();
    if (!p) { showMsg('warn', '■ 上書きするプリセットを選んでください。'); return; }
    if (!confirm(`「${p.name}」を今の編成で上書きします。よろしいですか？`)) return;
    Object.assign(p, currentPartySnapshot(p.name), { id: p.id, saved_at: new Date().toISOString() });
    await persistMy();
    renderParty();
    showMsg('ok', `「${p.name}」を上書きしました。`);
  };
  const rename = async () => {
    const p = current();
    if (!p) { showMsg('warn', '■ 名前を変えるプリセットを選んでください。'); return; }
    const name = prompt('新しい名前', p.name);
    if (name == null) return;
    const trimmed = name.trim();
    if (!trimmed) return;
    p.name = trimmed;
    await persistMy();
    renderParty();
  };
  const remove = async () => {
    const p = current();
    if (!p) { showMsg('warn', '■ 削除するプリセットを選んでください。'); return; }
    if (!confirm(`「${p.name}」を削除します。元に戻せません。よろしいですか？`)) return;
    state.my.party_presets = list.filter((x) => x.id !== p.id);
    ui.presetSel = '';
    await persistMy();
    renderParty();
    showMsg('ok', `「${p.name}」を削除しました。`);
  };
  const btn = (label, fn, cls = 'btn secondary small') =>
    el('button', { class: cls, style: 'flex:none', onclick: fn }, label);
  return el('div', { class: 'card', style: 'padding:8px;margin-bottom:8px' },
    el('div', { class: 'row', style: 'gap:6px;align-items:center' }, sel, btn('読込', load, 'btn small')),
    el('div', { class: 'chip-row', style: 'margin-top:6px' },
      btn('新規保存', saveNew), btn('上書き', overwrite), btn('名前変更', rename), btn('削除', remove)),
    el('p', { class: 'small-note' },
      '編成のキャラ（プラウドは3戦目まで）・装備・最適化の設定をまとめて保存します。'
      + 'データタブのエクスポートにも含まれるので、機種変更や共有でも引き継げます。'));
}

/** 現在の編成でのアビリティ補正（編成画面・フラグ詳細で共通に使う） */
function currentPartyExt(members) {
  const proud = ui.party.mode === 'proud';
  return members.length
    ? partyAbilityCorrections({
        members, battleIds: battleIds(), teams: proudTeams(), effectMap: state.game.effectMap,
        leaderId: ui.party.memberIds[0] || null,
        leaders: proud ? proudLeaders() : undefined,
      })
    : {};
}
/** プラウドのチーム別アビリティ補正（§47。再選出キャラはチームごとに値が違う） */
function currentPartyExtByTeam(members) {
  if (ui.party.mode !== 'proud' || members.length === 0) return null;
  return partyAbilityCorrectionsByTeam({
    members, teams: proudTeams(), effectMap: state.game.effectMap, leaders: proudLeaders(),
  });
}

/**
 * このキャラの評価に実際に使われる重みと、その由来の表示名。
 * runOptimize と同じ優先順位: 個別指定 > パーティ目標固定 > タイプ自動入替 > パーティ目標
 */
function effectiveWeightsFor(cid) {
  const base = currentWeights();
  const member = { character: charDef(cid), my: charMy(cid) || defaultCharMy(charDef(cid)) };
  const pctPreset = currentPercentPreset();
  const obj = charMy(cid)?.objective;
  if (obj && obj !== 'auto') {
    if (obj !== 'party' && PRESETS[obj]) {
      return { weights: materializeWeights(PRESETS[obj], member), label: `個別指定: ${PRESETS[obj].label}` };
    }
    if (pctPreset) return { weights: materializeWeights(pctPreset, member), label: `パーティ目標（${pctPreset.label}）` };
    return { weights: base, label: 'パーティ目標（個別指定で固定）' };
  }
  if (pctPreset) return { weights: materializeWeights(pctPreset, member), label: `パーティ目標（${pctPreset.label}）` };
  if (ui.opt.styleSplit !== false) {
    const focus = (base.strike_atk || 0) > (base.blast_atk || 0) ? 'strike'
      : (base.blast_atk || 0) > (base.strike_atk || 0) ? 'blast' : null;
    const tags = charDef(cid)?.tags || [];
    if ((focus === 'blast' && tags.includes(13002)) || (focus === 'strike' && tags.includes(13003))) {
      return {
        weights: { ...base, strike_atk: base.blast_atk || 0, blast_atk: base.strike_atk || 0 },
        label: 'タイプ自動（打撃/射撃の重みを入替）',
      };
    }
  }
  return { weights: base, label: 'パーティ目標' };
}

function renderParty() {
  const root = $('#party-view');
  const proud = ui.party.mode === 'proud';
  const members = partyMembers();
  const bIds = battleIds();
  const teams = proudTeams();
  const ext = currentPartyExt(members);
  const contexts = battleContexts(members);
  // プラウドはチーム別（3戦目の再選出キャラはチームごとに補正・条件が違う — §47）
  const extByTeam = currentPartyExtByTeam(members);
  const ctxByTeam = proud ? battleContextsByTeam(members) : null;

  // Z/ZENKAIアビリティの関係数（◎×N。スタンダード=パーティ6体 / プラウド=チーム内）
  // リーダーのタグ無視は選出時のみで編成画面の◎×Nには影響しない（実機確認 — §23）
  // 枠番号をキーにする（再選出キャラは1戦目と3戦目で関係数が違う）
  const relations = {};
  if (proud) {
    for (let t = 0; t < PROUD_TEAMS; t++) {
      const teamIds = ui.party.memberIds.slice(t * 3, t * 3 + 3).map((x) => (x ? String(x) : ''));
      const tm = members.filter((m) => teamIds.includes(String(m.character.id)));
      if (!tm.length) continue;
      const rc = zRelationCounts(tm, state.game.effectMap);
      teamIds.forEach((cid, k) => { if (cid) relations[t * 3 + k] = rc[cid] || 0; });
    }
  } else if (members.length) {
    const rc = zRelationCounts(members, state.game.effectMap);
    ui.party.memberIds.slice(0, 6).forEach((cid, i) => { if (cid) relations[i] = rc[String(cid)] || 0; });
  }
  if (!ui._prevRel) ui._prevRel = {};

  // 表示ステータスの合計（スタンダード=バトル3体 / プラウド=チーム別）
  const totals = [0, 0, 0];
  const details = new Map();
  // プラウドの出撃ごとの詳細（キー `${team}:${cid}`）。再選出キャラは2件になる
  const teamDetails = new Map();
  const fragListOf = (cid) => memberEquips(cid).filter(Boolean).map(fragDef).filter(Boolean);
  for (const m of members) {
    const cid = String(m.character.id);
    const d = characterDetail({
      member: m, ext: ext[cid], fragmentList: fragListOf(cid),
      effectMap: state.game.effectMap, context: contexts[cid],
    });
    details.set(cid, d);
    const st = d.stats[ui.displayStat];
    if (!st) continue;
    if (!proud && bIds.map(String).includes(cid)) totals[0] += st.final;
  }
  if (proud) {
    for (let t = 0; t < PROUD_TEAMS; t++) {
      for (const cid of ui.party.memberIds.slice(t * 3, t * 3 + 3).filter(Boolean).map(String)) {
        const m = members.find((x) => String(x.character.id) === cid);
        if (!m) continue;
        const d = characterDetail({
          member: m, ext: extByTeam?.[t]?.[cid], fragmentList: fragListOf(cid),
          effectMap: state.game.effectMap, context: ctxByTeam?.[t]?.[cid],
        });
        teamDetails.set(`${t}:${cid}`, d);
        const st = d.stats[ui.displayStat];
        if (st) totals[t] += st.final;
      }
    }
  }
  const teamsUsed = proud ? Math.max(2, ...[0, 1, 2].filter((t) => teams?.[t]?.length).map((t) => t + 1)) : 1;

  const slotLabel = (i) => proud
    ? `${TEAM_LABELS[teamOfSlot(i)]} ${(i % 3) + 1}`
    : (i < 3 ? `バトル ${i + 1}` : `ゼンカイ枠 ${i - 2}`);

  const slot = (i) => {
    const id = ui.party.memberIds[i];
    const def = id ? charDef(id) : null;
    // リーダーは左上の1体だけ。2戦目の先頭はリーダーではない。
    // 3戦目は左上のキャラを選んだ枠だけがリーダー（§48）
    const isLeader = def && (proud
      ? (i === 0 || (i >= 6 && String(id) === String(ui.party.memberIds[0] || '')))
      : i === 0);
    const rel = def ? (relations[i] || 0) : 0;
    const powered = def && rel > (ui._prevRel[i] || 0);
    // 3戦目のキャラが1戦目・2戦目のどちらから来たかを枠の上に出す（各戦2体まで — §48）
    const fromIdx = proud && def && teamOfSlot(i) === 2
      ? ui.party.memberIds.slice(0, 6).findIndex((x) => x && String(x) === String(id))
      : -1;
    const tile = def ? charTile(def, { onclick: () => openCharPicker(i), showOwned: false }) : null;
    if (tile && rel > 0) {
      tile.append(el('div', { class: 'rel-badge' }, `◎×${rel}`));
      if (powered) tile.classList.add('powerup');
    }
    if (tile && fromIdx >= 0) tile.append(el('div', { class: 'reuse-badge' }, TEAM_LABELS[teamOfSlot(fromIdx)]));
    return el('div', { class: 'party-slot' },
      isLeader ? el('div', { class: 'leader-badge' }, 'LEADER') : null,
      tile || el('div', { class: 'slot-empty', onclick: () => openCharPicker(i) }, '＋'),
      el('div', { class: 'party-label' }, slotLabel(i)));
  };

  const memberBadge = (cid) => {
    if (proud) {
      const ts = teamsOfChar(cid);
      return el('span', { class: 'badge ok' }, ts.map((t) => TEAM_LABELS[t]).join('・'));
    }
    const idx = ui.party.memberIds.findIndex((x) => String(x) === cid);
    return idx < 3 ? el('span', { class: 'badge ok' }, '出撃') : el('span', { class: 'badge ng' }, 'ゼンカイ枠');
  };

  const memberCard = (m) => {
    const cid = String(m.character.id);
    const d = details.get(cid);
    const st = d?.stats[ui.displayStat];
    const equips = memberEquips(cid);
    return el('div', { class: `member-card el-${m.character.element}${ui._flashCards ? ' flash' : ''}` },
      el('div', { class: 'portrait', onclick: () => openCharSheet(cid) }, lazyImg(m.character.image, m.character.name)),
      el('div', { class: 'm-body' },
        el('div', { class: 'm-name' }, m.character.name,
          m.character.rarity === 'ULTRA' ? el('span', { class: 'ultra-badge', style: 'margin-left:4px' }, 'ULTRA') : null,
          memberBadge(cid)),
        el('div', { class: 'm-sub', style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap' },
          m.character.card_no,
          el('span', {}, starsSelectCompact(cid, m.my)),
          `Zアビ${['I', 'II', 'III', 'IV'][((m.my.z_level && m.my.z_level !== 'auto') ? m.my.z_level : autoAbilityLevel(m.my.stars)) - 1] || '—'}`,
          // キャラ個別の特化指定（自動=タイプ/パーティ目標に従う）
          el('select', {
            style: 'width:auto;display:inline-block;padding:1px 4px;margin:0;font-size:11px',
            onchange: async (e) => {
              ensureCharMy(cid).objective = e.target.value;
              await persistMy();
              renderParty();
            },
          },
            [['auto', '特化:自動'], ['party', '特化:パーティ目標'],
              ...Object.entries(PRESETS).map(([k, p]) => [k, `特化:${p.label}`])]
              .map(([v, label]) => el('option', {
                value: v, selected: (charMy(cid)?.objective || 'auto') === v,
              }, label)))),
        el('div', { class: 'frag-slots' },
          equips.map((fid, idx) => {
            const f = fid ? fragDef(fid) : null;
            return el('div', {
              class: `frag-slot${f ? ` fr-${f.rarity || 'default'}` : ''}${isAwakenedFrag(f) ? ' frag-awakened' : ''}`,
              // 装備済みはタップで詳細（条件達成状況つき）、空きスロットはピッカーを開く
              onclick: () => (f ? openFragSheet(String(fid), { cid, slotIdx: idx }) : openFragPicker(cid, idx)),
            }, f ? lazyImg(f.icon, f.name) : '＋');
          })),
        // 3戦目の再選出キャラ（§47）: フラグは共通でも、チームメイトとリーダーが違うので
        // 受ける補正と効果条件の達成がチームごとに違う。出撃ごとに並べて見せる
        proud && teamsOfChar(cid).length > 1
          ? teamsOfChar(cid).map((t) => {
              const tst = teamDetails.get(`${t}:${cid}`)?.stats[ui.displayStat];
              return tst
                ? el('div', { class: 'm-stats' },
                    el('span', { class: 'badge ok' }, TEAM_LABELS[t]), ` ${STAT_LABELS[ui.displayStat]} `,
                    el('span', { class: 'v' }, fmt0(tst.final)),
                    ' ',
                    el('span', { class: 'up' }, `フラグ換算 +${fmt(Math.abs(tst.fragTotal) < 0.05 ? 0 : tst.fragTotal, 1)}% / 補正 +${fmt(tst.corr5, 0)}%`))
                : null;
            })
          : st
          ? el('div', { class: 'm-stats' },
              `${STAT_LABELS[ui.displayStat]} `,
              el('span', { class: 'v' }, fmt0(st.final)),
              ' ',
              el('span', { class: 'up' }, `フラグ換算 +${fmt(Math.abs(st.fragTotal) < 0.05 ? 0 : st.fragTotal, 1)}% / 補正 +${fmt(st.corr5, 0)}%`))
          : el('div', { class: 'm-stats' }, el('span', { class: 'small-note' }, 'ステータス未取得')),
        // 与ダメージ（§44）。ステータスとは別枠で全ソース加算される戦闘補正なので、
        // ❸ にも採点にも入れず、情報として%だけ出す
        st && st.damagePct > 0
          ? el('div', { class: 'effline' },
              el('span', { class: 'up' }, `与ダメージ +${fmt(st.damagePct, 0)}%`),
              el('span', { class: 'small-note' }, ' ※ステータスとは別枠（加算で積み上がる戦闘補正）。計算には含めていません'))
          : null,
        d?.conditionalOff?.length
          ? el('div', { class: 'effline' },
              el('span', { class: 'unknown', title: d.conditionalOff.map((c) => `${c.fragmentName}: ${c.cond_raw}${c.text}+${c.value}%`).join('\n') },
                `⚠ 条件未達で未発動の効果 ${d.conditionalOff.length} 件（${d.conditionalOff.map((c) => `${c.text}+${c.value}%`).join(' / ')}）`))
          : null));
  };

  const statSelect = el('select', {
    style: 'width:auto;display:inline-block;padding:2px 6px;margin:0;font-size:12px',
    onchange: (e) => { ui.displayStat = e.target.value; persistMy(); renderParty(); },
  }, STATS.map((s) => el('option', { value: s, selected: ui.displayStat === s }, STAT_LABELS[s])));

  root.replaceChildren(...nodes(
    el('div', { class: 'chip-row', style: 'margin-top:6px' },
      el('button', {
        class: `chip${!proud ? ' on' : ''}`,
        onclick: async () => { ui.party.mode = 'standard'; await persistMy(); renderParty(); },
      }, 'スタンダード'),
      el('button', {
        class: `chip${proud ? ' on' : ''}`,
        onclick: async () => { ui.party.mode = 'proud'; await persistMy(); renderParty(); },
      }, 'プラウドバトル')),
    proud
      ? el('div', { class: 'party-summary' },
          el('div', {}, statSelect, ' チーム別合計'),
          el('div', {},
            ...totals.slice(0, teamsUsed).flatMap((v, t) => [
              t > 0 ? el('span', { class: 'small-note' }, ' / ') : null,
              el('span', { class: 'val' }, fmt0(v)),
            ])))
      : el('div', { class: 'party-summary' },
          el('div', {}, 'バトル3体 ', statSelect, ' 合計'),
          el('div', { class: 'val' }, fmt0(totals[0]))),
    partyPresetBar(),
    zenkaiCoverageView(members),
    resonanceSummary(members),
    el('div', { class: 'party-grid' }, [0, 1, 2].map(slot)),
    el('div', { class: 'party-grid' }, [3, 4, 5].map(slot)),
    proud ? el('div', { class: 'party-grid' }, [6, 7, 8].map(slot)) : null,
    proud
      ? el('p', { class: 'hint' },
          'プラウドバトル: 1戦目と2戦目は同一キャラを選べません。' +
          `3戦目はパーティの6体から、1戦目・2戦目それぞれ${PROUD_PER_TEAM_MAX}体まで選ぶ3体での戦いです。` +
          'リーダーは左上の1体だけで、2戦目にはリーダーがいません（3戦目は左上のキャラを選んだときだけリーダー付き）。' +
          'アビリティ補正と効果条件はチーム内の3体だけで判定されます。' +
          'フラグメントは戦ごとに付け替えられないので、3戦目のキャラは同じ装備のまま2戦を戦います' +
          '（最適化は全出撃の合計で選びます）。3戦目を空けておけば2戦分だけで最適化します。')
      : el('p', { class: 'hint' },
          '上段がバトル出撃3体、下段はゼンカイ枠（Zアビ・ZENKAIアビがパーティ全体に乗ります。ZENKAI覚醒キャラ推奨）。'),
    members.length === 0
      ? el('p', { class: 'hint' }, '「＋」からキャラを選んでパーティを組んでください。')
      : null,
    members.map(memberCard),
    renderOptimizerPanel(),
    renderSuggestionCard(),
    renderStarPotentialCard(),
    renderZenkaiSuggestCard()));
  ui._prevRel = { ...relations };
  ui._flashCards = false;
}

function renderOptimizerPanel() {
  const m = ui.opt;
  // 旧バージョンで保存されたプリセット名（attack等）は balance に正規化して
  // UI表示と実際の重み（currentWeights のフォールバック）を一致させる
  if (!PRESETS[m.preset]) m.preset = 'balance';
  return el('div', { class: 'card' },
    el('h3', {}, '自動最適化'),
    el('div', { class: 'check' },
      ...[['single', '単一ステータス'], ['preset', 'プリセット'], ['custom', 'カスタム']].map(([v, label]) =>
        el('label', { class: 'check', style: 'margin-top:0' },
          el('input', {
            type: 'radio', name: 'opt-mode', checked: m.mode === v,
            onchange: () => { m.mode = v; renderParty(); },
          }), label))),
    m.mode === 'single'
      ? el('label', {}, '最大化するステータス',
          el('select', { onchange: (e) => { m.stat = e.target.value; } },
            STATS.map((s) => el('option', { value: s, selected: m.stat === s }, STAT_LABELS[s]))))
      : null,
    m.mode === 'preset'
      ? el('label', {}, 'プリセット',
          el('select', { onchange: (e) => { m.preset = e.target.value; } },
            Object.entries(PRESETS).map(([k, p]) => el('option', { value: k, selected: m.preset === k }, p.label))))
      : null,
    m.mode === 'custom'
      ? el('div', { class: 'grid2' }, STATS.map((s) => labeledNum(`${STAT_LABELS[s]} の重み`, m.weights, s)))
      : null,
    ui.party.mode === 'proud'
      ? el('p', { class: 'small-note' }, 'プラウドバトルでは6体全員に配分します。')
      : el('div', {},
          el('label', { class: 'check' },
            el('input', {
              type: 'radio', name: 'opt-targets', checked: m.targets === 'battle',
              onchange: () => { m.targets = 'battle'; },
            }), 'バトル出撃3体に配分'),
          el('label', { class: 'check' },
            el('input', {
              type: 'radio', name: 'opt-targets', checked: m.targets === 'all',
              onchange: () => { m.targets = 'all'; },
            }), 'ゼンカイ枠も含む6体全員に配分')),
    el('label', { class: 'check' },
      el('input', {
        type: 'checkbox', checked: m.optimizeLeader !== false,
        onchange: (e) => { m.optimizeLeader = e.target.checked; },
      }), 'リーダー枠も最適化する（Zアビ特殊ルールを考慮して入替え）'),
    ui.party.mode !== 'proud'
      ? el('div', {},
          el('label', { class: 'check' },
            el('input', {
              type: 'checkbox', checked: m.autoZenkai !== false,
              onchange: (e) => { m.autoZenkai = e.target.checked; renderParty(); },
            }), 'ゼンカイ枠も自動選出する（手動で選びたい場合はオフ）'),
          m.autoZenkai !== false
            ? el('div', { style: 'margin:2px 0 6px 22px' },
                ...[
                  ['total', 'バトル3体の合計が最大になる3体'],
                  ['balance', '3体に行き渡る3体（一番伸びない1体を底上げする）'],
                  ['ace', 'エースを重点的に強化する（他もそこそこ伸ばす）'],
                ].map(([v, label]) => el('label', { class: 'check' },
                  el('input', {
                    type: 'radio', name: 'zenkai-obj', checked: zenkaiObjectiveOf(m) === v,
                    onchange: () => { m.zenkaiObjective = v; m.zenkaiBalance = (v === 'balance'); renderParty(); },
                  }), label)),
                zenkaiObjectiveOf(m) === 'ace' ? aceControls(m) : null,
                el('label', { class: 'check' },
                  el('input', {
                    type: 'checkbox', checked: m.zenkaiOnlyAwakened !== false,
                    onchange: (e) => { m.zenkaiOnlyAwakened = e.target.checked; },
                  }), 'ZENKAI覚醒キャラだけから選ぶ'),
                el('p', { class: 'small-note' },
                  'ZENKAIアビは属性条件つきが多く、狙える候補の数が属性によって大きく違います'
                  + '（1枠あたりの価値はほぼ互角なので、候補が多い属性のキャラに偏りがちです）。'
                  + '「行き渡る」は合計を少し犠牲にして、一番伸びないキャラの伸び率を上げます。'
                  + 'また、ZENKAIアビは1体にしか乗らないことが多いのに対しZアビは全員に乗るため、'
                  + '合計だけで選ぶとZアビの大きい非ZENKAIキャラが枠を占めることがあります。'
                  + 'さらに ZENKAIアビは 177体中169体（95.5%）が打撃と射撃の両方をほぼ同量上げる構造なので、'
                  + '片側特化のプリセットでは攻撃分の約半分が評価されません。'
                  + 'そのぶんZENKAI覚醒キャラが不利になるため、既定で「ZENKAI覚醒キャラだけから選ぶ」を入れています（§45）。'))
            : null)
      : null,
    el('label', { class: 'check' },
      el('input', {
        type: 'checkbox', checked: m.styleSplit !== false,
        onchange: (e) => { m.styleSplit = e.target.checked; },
      }), 'キャラのタイプに合わせて特化（射撃特化パでも打撃タイプは打撃で組む。逆転時は通知）'),
    el('label', { class: 'check' },
      el('input', {
        type: 'checkbox', checked: m.penalizeUnmetCond !== false,
        onchange: (e) => { m.penalizeUnmetCond = e.target.checked; },
      }), '条件未達の効果を持つフラグを控えめに減点する（未達1行につき−5%評価。僅差なら全発動フラグを優先。実ステには影響しません）'),
    el('label', { class: 'check' },
      el('input', {
        type: 'checkbox', checked: m.excludeUnmetCond === true,
        onchange: (e) => { m.excludeUnmetCond = e.target.checked; },
      }), '条件未達の効果を持つフラグを完全に除外する（⚠を無くしたい場合のみ。強フラグまで候補から消えて結果が弱くなることがあります）'),
    el('button', { class: 'btn', onclick: runOptimize }, '最適化を実行'),
    el('p', { class: 'small-note' },
      '同一フラグメントは同じキャラに重複装備できません（別キャラは所持数の範囲で同時装備可）。' +
      '所持数は「フラグ」タブで調整できます（初期値6枚）。結果は上の装備枠に反映されます。'));
}

function currentWeights() {
  const m = ui.opt;
  if (m.mode === 'single') return { [m.stat]: 1 };
  // 保存データに旧プリセット名（attack 等）が残っていても落ちないようフォールバック
  // percent プリセットの場合、ここで返すのは名目値（実際の重みはキャラごとに materializeWeights で生成）
  if (m.mode === 'preset') return { ...(PRESETS[m.preset] || PRESETS.balance).weights };
  return { ...m.weights };
}

/** パーティ目標が percent プリセット（補正%合計の最大化）ならそれを返す */
function currentPercentPreset() {
  const m = ui.opt;
  if (m.mode === 'preset' && PRESETS[m.preset]?.percent) return PRESETS[m.preset];
  return null;
}

/**
 * プリセットをキャラの実重みへ変換する。
 * percent プリセットは「+1% = どのステータスでも等価」になるよう ❶ で正規化する
 * （w[s] = 名目重み × 100000 ÷ ❶[s]。❶未入力のステータスは除外）。
 */
function materializeWeights(preset, member) {
  if (!preset.percent) return { ...preset.weights };
  const out = {};
  for (const [s, w] of Object.entries(preset.weights)) {
    const sb = statBase(member.character, member.my, s);
    if (sb && sb.base > 0) out[s] = (w * 100000) / sb.base;
  }
  return out;
}

/**
 * 提案機能: バトルメンバーのタイプ構成（打撃/射撃/援護/防御タイプ）から
 * 「より長所を伸ばせる最適化」を計算する。ユーザー指定の目標と同じなら null。
 */
function computeStyleSuggestion(members, baseParams, best, mainResult) {
  const targetIds = new Set(Object.keys(mainResult.assignments));
  const targetMembers = members.filter((m) => targetIds.has(String(m.character.id)));
  if (targetMembers.length === 0) return null;

  // タイプ集計 → 最多タイプの目標
  const styleCount = new Map();
  for (const so of STYLE_OBJECTIVES) {
    const n = targetMembers.filter((m) => (m.character.tags || []).includes(so.tag)).length;
    if (n > 0) styleCount.set(so, n);
  }
  const ranked = [...styleCount.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0) return null;
  const [dominant, count] = ranked[0];

  // すでに同じ目標なら提案不要
  const same = dominant.opt.mode === 'single'
    ? (ui.opt.mode === 'single' && ui.opt.stat === dominant.opt.stat)
    : (ui.opt.mode === 'preset' && ui.opt.preset === dominant.opt.preset);
  if (same) return null;

  const sugWeights = dominant.opt.mode === 'single'
    ? { [dominant.opt.stat]: 1 }
    : { ...PRESETS[dominant.opt.preset].weights };
  const sugResult = optimizeParty({
    ...baseParams,
    weights: sugWeights,
    weightsById: undefined, // 提案はパーティ全体を提案目標で組む（タイプ別の上書きはしない）
    leaderId: ui.party.mode === 'proud' ? undefined : best.leaders[0],
    leaders: ui.party.mode === 'proud' ? best.leaders : undefined,
  });

  // 比較指標: 提案目標の主ステータスの合計 ❸（同じリーダー・同じ対象で比較）。
  // プラウドは出撃単位（再選出キャラは2戦ぶん・チームごとの補正で — §47）
  const metricOf = (m, ids, ext, context) => characterDetail({
    member: m, ext, fragmentList: ids.map(fragDef).filter(Boolean),
    effectMap: state.game.effectMap, context,
  }).stats[dominant.metric]?.final || 0;
  const totalOf = (r) => {
    if (r.extByTeam && baseParams.teams && baseParams.contextsByTeam) {
      let acc = 0;
      baseParams.teams.forEach((teamIds, t) => {
        for (const cid of (teamIds || []).map(String)) {
          const m = targetMembers.find((x) => String(x.character.id) === cid);
          if (m) acc += metricOf(m, r.assignments[cid]?.ids || [], r.extByTeam[t]?.[cid], baseParams.contextsByTeam[t]?.[cid]);
        }
      });
      return acc;
    }
    return targetMembers.reduce((acc, m) => {
      const cid = String(m.character.id);
      return acc + metricOf(m, r.assignments[cid]?.ids || [], r.ext[cid], baseParams.contexts[cid]);
    }, 0);
  };
  const sugTotal = totalOf(sugResult);
  const curTotal = totalOf(mainResult);
  if (!(sugTotal > curTotal * 1.001)) return null; // ほぼ差が無いなら提案しない

  const styleTag = tagName(dominant.tag);
  return {
    sig: partySig(), // 編成が変わったら提案は無効
    text: `このパーティは「${styleTag}」が ${count}/${targetMembers.length} 体です。` +
      `${dominant.objLabel}に切り替えると ${STAT_LABELS[dominant.metric]} 合計が ` +
      `${fmt0(curTotal)} → ${fmt0(sugTotal)}（+${fmt(((sugTotal / curTotal) - 1) * 100, 1)}%）になります。`,
    optPatch: dominant.opt,
    assignments: sugResult.assignments,
    exact: sugResult.exact,
  };
}

async function applySuggestion() {
  const s = ui.suggestion;
  if (!s) return;
  if (s.sig !== partySig()) {
    ui.suggestion = null;
    renderParty();
    showMsg('warn', '■ 編成が変わったため、この提案は無効になりました。もう一度最適化を実行してください。');
    return;
  }
  Object.assign(ui.opt, s.optPatch);
  const current = new Set(activeSlotIds().filter(Boolean).map(String));
  for (const [cid, asg] of Object.entries(s.assignments)) {
    if (!current.has(String(cid))) continue; // 現編成にいないキャラには書き込まない
    const slots = Number(charMy(cid)?.equip_slots) || 3;
    const arr = asg.ids.slice(0, slots);
    while (arr.length < slots) arr.push(null);
    ui.party.equips[cid] = arr;
  }
  ui.suggestion = null;
  await persistMy();
  ui._flashCards = true;
  renderParty();
  showMsg('ok', '提案の最適化を適用しました。');
}

const POT_STARS = 14;
/**
 * ★未編集のゼンカイ枠候補を★14にしたら、ゼンカイ枠がどう変わってどれだけ強くなるか（§54）。
 * - 1体ずつ: その候補だけを★14にして選び直し、選ばれたらフラグも組み直して伸び率を出す
 * - まとめて: ★未編集の候補を全部★14にした場合
 * リーダーは最適化で決まったものに固定する（比較を揃えるため）
 */
async function computeStarPotential(c) {
  const leaderId = c.best.leaders[0];
  const baseAbs = c.best.abs;
  if (!(baseAbs > 0)) return null;
  const curIds = (c.best.zenkai || []).map((z) => String(z.id));
  const boosted = (m) => ({ character: m.character, my: { ...m.my, stars: POT_STARS } });
  const evalWith = (cands) => {
    const zPick = pickZenkaiMembers({
      battleMembers: c.battleMembersOnly, candidates: cands,
      weights: c.weights, weightsById: c.battleStyle.wById, effectMap: state.game.effectMap, leaderId,
      objective: c.zObjective, aceId: c.aceMode ? String(ui.opt.aceId) : undefined, aceWeight: ui.opt.aceKeep,
    });
    const byId = new Map(cands.map((m) => [String(m.character.id), m]));
    const mem = [...c.battleMembersOnly, ...zPick.map((z) => byId.get(String(z.id))).filter(Boolean)];
    const ctx = battleContexts(mem);
    const so = c.styleOverridesFor(mem);
    const r = optimizeParty({
      ...c.baseParams, members: mem, contexts: ctx,
      weightsById: Object.keys(so.wById).length ? so.wById : undefined,
      itemsCache: c.itemsCache, leaderId,
    });
    return { ids: zPick.map((z) => String(z.id)), abs: c.absScoreOf(r, mem, ctx, so.wById) };
  };
  const unedited = c.zenkaiCandidates.filter((m) => !starsEdited(m.character.id));
  if (unedited.length === 0) return { rows: [], all: null, unedited: 0 };
  // 1体ずつ試す候補: ★14にしたときの採点の上位（今の枠も含めて最大10体）
  const boostedAll = c.zenkaiCandidates.map((m) => (starsEdited(m.character.id) ? m : boosted(m)));
  const ranked = scoreZenkaiCandidates({
    battleMembers: c.battleMembersOnly, candidates: unedited.map(boosted),
    weights: c.weights, weightsById: c.battleStyle.wById, effectMap: state.game.effectMap, leaderId,
  }).slice(0, 10).map((x) => String(x.id));
  const rows = [];
  for (const id of ranked) {
    const cands = c.zenkaiCandidates.map((m) => (String(m.character.id) === id ? boosted(m) : m));
    const r = evalWith(cands);
    const gain = r.abs / baseAbs - 1;
    if (!r.ids.includes(id) || gain <= 0.0005) continue;
    const out = curIds.filter((x) => !r.ids.includes(x));
    rows.push({ id, gain, inNow: curIds.includes(id), replaces: out });
    await new Promise((res) => setTimeout(res, 0));
  }
  rows.sort((a, b) => b.gain - a.gain);
  const all = evalWith(boostedAll);
  return {
    sig: partySig(), rows, unedited: unedited.length,
    all: { gain: all.abs / baseAbs - 1, ids: all.ids },
  };
}

/** ★を上げたら強くなる候補のカード（§54） */
function renderStarPotentialCard() {
  const p = ui.starPotential;
  if (!p) return null;
  if (p.sig !== partySig()) { ui.starPotential = null; return null; }
  const pct = (g) => `+${fmt(g * 100, 1)}%`;
  const nm = (id) => charDef(id)?.name || id;
  const open = (id) => el('button', { class: 'btn secondary small', style: 'flex:none', onclick: () => openCharSheet(String(id)) }, '★を入力');
  return el('div', { class: 'card sub-card' },
    el('h3', {}, '★を上げたら強くなるゼンカイ枠候補'),
    el('p', { class: 'small-note' },
      `★を編集していないキャラ（${p.unedited}体）は ★7 として計算しています。`
      + `それぞれを ★${POT_STARS} にした場合に、ゼンカイ枠がどう変わってバトル3体がどれだけ伸びるかです`
      + '（リーダーは今の最適化結果に固定、フラグも組み直した値）。実際の★を入力すると、この一覧から外れて計算に反映されます。'),
    p.rows.length
      ? p.rows.map((r) => el('div', { class: 'effline', style: 'display:flex;gap:6px;align-items:center;justify-content:space-between' },
          el('span', {},
            el('b', {}, nm(r.id)), ` ${charDef(r.id)?.card_no || ''} `,
            el('span', { class: 'ultra-cond-ok', style: 'font-weight:900' }, pct(r.gain)),
            el('span', { class: 'small-note' }, r.inNow
              ? '（今も枠にいる。★を上げるとさらに伸びる）'
              : `（${r.replaces.map(nm).join('・') || '—'} と入れ替え）`)),
          open(r.id)))
      : el('p', { class: 'small-note' }, '★を上げても、今のゼンカイ枠より強くなる候補はありませんでした。'),
    p.all && p.all.gain > 0.0005
      ? el('p', { class: 'small-note', style: 'margin-top:4px' },
          `★未編集のキャラを全員 ★${POT_STARS} にした場合: ${pct(p.all.gain)}（ゼンカイ枠: ${p.all.ids.map(nm).join('・')}）`)
      : null);
}

function renderSuggestionCard() {
  const s = ui.suggestion;
  if (!s) return null;
  if (s.sig !== partySig()) { ui.suggestion = null; return null; } // 編成変更で自動失効
  return el('div', { class: 'card sub-card' },
    el('h3', {}, '💡 提案: 長所を伸ばす最適化'),
    el('p', { class: 'hint' }, s.text),
    el('button', { class: 'btn secondary', onclick: applySuggestion }, 'この提案を適用'));
}

// ---------------------------------------------------------------- ゼンカイ枠の提案（アビリティ恩恵×所持アーツ）

const RARE_ARTS = new Set(['必殺', '特殊', '究極', '覚醒']);

/**
 * ゼンカイ枠（スタンダードの下段3枠）の候補を採点する。
 * デッキは非出撃メンバーの所持アーツも含めて構成されるため、
 * アビリティ恩恵だけでなくアーツ構成（必殺・特殊などのレアアーツ／特化ステに合うアーツ）も並べる。
 */
function computeZenkaiSuggestions() {
  const battleSet = new Set(battleIds().map(String));
  const battleMembers = partyMembers().filter((m) => battleSet.has(String(m.character.id)));
  if (battleMembers.length === 0) return null;
  const weights = currentWeights();
  const partyIds = new Set(activeSlotIds().filter(Boolean).map(String));
  const atkFocus = (weights.strike_atk || 0) >= (weights.blast_atk || 0)
    ? ((weights.strike_atk || 0) > 0 ? '打撃' : null)
    : '射撃';

  // 候補は最適化の自動選出と同じ範囲（全キャラ所持が標準／オフなら登録済みのみ）
  const cands = [];
  const inPool = (d) => (state.my.own_all !== false
    ? true
    : !!charMy(String(d.id))) && isOwned(String(d.id));
  const pool = Object.values(state.game.characters).filter(inPool);
  for (const def of pool) {
    const cid = String(def.id);
    if (partyIds.has(cid)) continue;
    cands.push({ def, my: charMy(cid) || defaultCharMy(def) });
  }

  // 恩恵は自動選出と同一のエンジンで採点する（§29）。
  // 以前はここだけ「重み×%」の独自合算で、❶の桁差もリーダー特例も無視していたため、
  // 実際にはステータスが1も増えないキャラが上位に並んでいた
  const wById = {};
  for (const m of battleMembers) {
    const cid = String(m.character.id);
    wById[cid] = effectiveWeightsFor(cid).weights;
  }
  const scored = scoreZenkaiCandidates({
    battleMembers,
    candidates: cands.map((c) => ({ character: c.def, my: c.my })),
    weights, weightsById: wById,
    effectMap: state.game.effectMap,
    leaderId: ui.party.memberIds[0] || null,
  });
  const benefitOf = new Map(scored.map((x) => [String(x.id), x.delta]));

  // 「候補に入っていないが、入れれば上位に来る」キャラ（§42）。
  // 所持登録していないと自動選出の候補にならないため、強いZENKAI覚醒キャラを
  // 持っていても黙って無視される。それを見えるようにする
  const bestIn = scored.length ? scored[0].delta : 0;
  const outside = Object.values(state.game.characters)
    .filter((d) => d && d.id != null && !inPool(d) && !partyIds.has(String(d.id)));
  const outsideScored = outside.length
    ? scoreZenkaiCandidates({
        battleMembers,
        candidates: outside.map((d) => ({ character: d, my: charMy(d.id) || defaultCharMy(d) })),
        weights, weightsById: wById,
        effectMap: state.game.effectMap,
        leaderId: ui.party.memberIds[0] || null,
      }).filter((x) => x.delta > (scored[2]?.delta ?? 0)).slice(0, 5)
    : [];

  // 体力恩恵（④の並び替え用）: バトル3体に実際に乗る基礎体力%の合計
  const hpPctOf = (def, my) => {
    const ab = memberAbilityGroups({ character: def, my, effectMap: state.game.effectMap });
    let hp = 0;
    for (const groups of [ab.z, ab.zenkai]) {
      for (const g of groups) {
        for (const m of battleMembers) {
          if (!conditionMatches(g.cond, m.character)) continue;
          for (const e of g.effects) if (e.base !== false && e.stat === 'hp') hp += e.value;
        }
      }
    }
    return hp;
  };

  const rows = [];
  for (const c of cands) {
    const cid = String(c.def.id);
    const arts = c.def.arts || [];
    const rare = arts.filter((a) => RARE_ARTS.has(a.type)).length;
    const focus = atkFocus ? arts.filter((a) => a.type === atkFocus).length : 0;
    const benefit = benefitOf.get(cid) || 0;
    if (benefit <= 0 && rare === 0 && focus === 0) continue;
    rows.push({ def: c.def, benefit, rare, focus, hpBenefit: 0, my: c.my });
  }
  const hasArts = Object.values(state.game.characters).some((d) => (d.arts || []).length > 0);
  const top3 = (arr) => arr.slice(0, 3);
  // ④は体力恩恵の計算が重いため、恩恵上位のみを対象に絞ってから並べる
  const hpPool = [...rows].sort((a, b) => b.benefit - a.benefit).slice(0, 60);
  for (const r of hpPool) r.hpBenefit = hpPctOf(r.def, r.my);
  const abilityTop = top3([...rows].sort((a, b) => b.benefit - a.benefit || b.rare - a.rare));
  const bestTotal = abilityTop.reduce((t, c) => t + c.benefit, 0);
  return {
    outside: outsideScored,
    hasArts, atkFocus, bestTotal,
    ability: abilityTop,
    rare: top3(rows.filter((c) => c.rare > 0).sort((a, b) => b.rare - a.rare || b.benefit - a.benefit)),
    focus: atkFocus ? top3(rows.filter((c) => c.focus > 0).sort((a, b) => b.focus - a.focus || b.benefit - a.benefit)) : [],
    hp: top3(hpPool.filter((c) => c.hpBenefit > 0).sort((a, b) => b.hpBenefit - a.hpBenefit || b.benefit - a.benefit)),
  };
}

function renderZenkaiSuggestCard() {
  if (ui.party.mode !== 'standard' || battleIds().length === 0) return null;
  const box = el('div', {});
  let computed = false;
  const details = el('details', {
    ontoggle: (e) => {
      if (!e.target.open || computed) return;
      computed = true;
      const s = computeZenkaiSuggestions();
      if (!s) { box.replaceChildren(el('p', { class: 'hint' }, 'バトルメンバーを選ぶと提案できます。')); return; }
      // 各行の「この3体で実際にどれだけステが増えるか」を必ず併記する（§29）。
      // アーツ枚数だけで並んだ行はステ恩恵が0のこともあるため、セット時に確認する
      const row = (label, list, metric) => {
        if (list.length === 0) return null;
        const total = list.reduce((t, c) => t + (c.benefit || 0), 0);
        const weaker = s.bestTotal > 0 && total < s.bestTotal * 0.999;
        return el('div', {},
          el('div', { class: 'item-title', style: 'margin-top:8px' }, label),
          el('div', { style: 'display:flex;gap:6px;align-items:flex-start' },
            el('div', { class: 'char-grid', style: 'flex:1;grid-template-columns:repeat(3, 1fr)' },
              list.map((c) => {
                const tile = charTile(c.def, { onclick: () => openCharSheet(String(c.def.id)) });
                tile.append(el('div', { class: 'rel-badge' }, metric(c)));
                return tile;
              })),
            el('button', {
              class: 'btn secondary small', style: 'flex:none;align-self:center',
              onclick: async () => {
                if (weaker && !confirm(
                  `この3体のステータス恩恵は +${fmt(total, 0)} で、最良の組み合わせ（+${fmt(s.bestTotal, 0)}）より低くなります。\n`
                  + 'デッキのアーツ構成を優先してセットしますか？')) return;
                const ids = list.map((c) => String(c.def.id));
                ids.forEach((cid, i) => {
                  ensureCharMy(cid);
                  ui.party.memberIds[3 + i] = cid;
                });
                await persistMy();
                ui._flashCards = true;
                renderParty();
                showMsg('ok', 'ゼンカイ枠に提案メンバーをセットしました。');
              },
            }, 'セット')),
          el('p', { class: 'small-note' },
            `この3体のステ恩恵: +${fmt(total, 0)}` + (weaker ? `（最良は +${fmt(s.bestTotal, 0)}）` : '（最良）')));
      };
      box.replaceChildren(...nodes(
        el('p', { class: 'hint' },
          'バトル3体への Z・ZENKAIアビリティ恩恵（最適化と同じ採点）と、デッキに入る所持アーツの構成から候補を挙げます。' +
          'アーツ重視の行はステータスが増えないことがあるので、併記した「ステ恩恵」を見て選んでください。' +
          (s.hasArts ? '' : '（アーツデータは未取得のためアビリティ恩恵のみで並べています）')),
        row('① アビリティ恩恵 重視（最適化の自動選出と同じ）', s.ability, (c) => `+${fmt(c.benefit, 0)}`),
        row('② 必殺・特殊アーツ持ち', s.rare, (c) => `レア${c.rare}枚`),
        s.atkFocus ? row(`③ ${s.atkFocus}アーツで特化を伸ばす`, s.focus, (c) => `${s.atkFocus}${c.focus}枚`) : null,
        row('④ 体力アップの貴重な恩恵', s.hp, (c) => `HP+${fmt(c.hpBenefit, 0)}%`),
        // 候補に入っていないが入れれば上位に来るキャラ（§42）
        s.outside?.length ? el('div', {},
          el('div', { class: 'item-title', style: 'margin-top:10px' }, '⚠ 候補外だが、入れれば上位に来るキャラ'),
          el('p', { class: 'small-note' },
            '所持登録していないため自動選出の候補に入っていません。'
            + '実際に持っているなら下のボタンで登録すると、次の最適化から選ばれるようになります'
            + '（データタブの「全キャラ所持」をONにしても候補に入ります）。'),
          s.outside.map((x) => {
            const d = charDef(x.id);
            return el('div', { class: 'effline' },
              el('span', { class: 'unknown' }, `+${fmt(x.delta, 0)}`),
              el('span', {}, ` ${d?.name || x.id}（${d?.card_no || ''}${d?.element ? ',' + d.element : ''}）`),
              el('button', {
                class: 'btn secondary small', style: 'margin-left:6px',
                onclick: async () => {
                  ensureCharMy(String(x.id));
                  await persistMy();
                  renderParty(); renderChars();
                  showMsg('ok', `${d?.name || x.id} を所持登録しました。次の最適化から候補に入ります。`);
                },
              }, '所持登録する'));
          })) : null));
    },
  },
    el('summary', {}, 'ゼンカイ枠の提案を表示（アビリティ恩恵×アーツ構成）'),
    box);
  return el('div', { class: 'card sub-card' },
    el('h3', {}, '💡 提案: ゼンカイ枠'),
    details);
}

async function runOptimize() {
  clearMsgs();
  const proud = ui.party.mode === 'proud';
  const members = partyMembers();
  if (members.length === 0) {
    showMsg('error', '■ パーティが空です\nキャラを1体以上入れてください。');
    return;
  }
  const bIds = battleIds();
  if (!proud && ui.opt.targets === 'battle' && bIds.length === 0) {
    showMsg('error', '■ バトル出撃メンバーがいません\n上段の枠に1体以上入れてください。');
    return;
  }
  // 所持数（初期値6枚・ユーザー調整分を上書き）
  const counts = {};
  for (const id of Object.keys(state.game.fragments)) counts[id] = fragCount(id);
  if (!checkRarities(Object.keys(counts).filter((id) => counts[id] > 0))) return;
  const weights = currentWeights();
  if (!Object.values(weights).some((w) => w > 0)) {
    showMsg('error', '■ 重みがすべて 0 です');
    return;
  }
  // リーダー最適化: リーダー枠のZアビ特殊ルールで総合スコアが最も高くなるリーダーを探索する
  const teams = proudTeams();
  const contexts = battleContexts(members);
  // プラウドのチーム別文脈（3戦目の再選出キャラは1戦目と3戦目で条件の達成が違う — §47）
  const contextsByTeam = proud ? battleContextsByTeam(members) : undefined;

  // タイプ別特化（styleSplit）: 攻撃の主軸がある目標のとき、主軸と逆のタイプのキャラは
  // 打撃/射撃の重みを入れ替えて組む（例: 射撃特化パの打撃タイプは打撃で組む）。
  // ゼンカイ枠の自動選出でメンバー集合がリーダー候補ごとに変わるため、集合ごとに導出する
  const swapAtkWeights = (w) => ({ ...w, strike_atk: w.blast_atk || 0, blast_atk: w.strike_atk || 0 });
  const focusOf = (w) => ((w.strike_atk || 0) > (w.blast_atk || 0) ? 'strike'
    : (w.blast_atk || 0) > (w.strike_atk || 0) ? 'blast' : null);
  const baseFocus = focusOf(weights);
  const pctPreset = currentPercentPreset();
  const styleOverridesFor = (memList) => {
    const wById = {};
    const swapped = []; // {cid, ownStat, partyStat}
    for (const m of memList) {
      const cid = String(m.character.id);
      // キャラ個別の特化指定（メンバーカードのセレクタ）が最優先。
      // 'party' はパーティ目標のまま（タイプ自動入替もしない）、プリセット名なら固定の重みで組む
      const obj = charMy(cid)?.objective;
      if (obj && obj !== 'auto') {
        if (obj !== 'party' && PRESETS[obj]) {
          wById[cid] = materializeWeights(PRESETS[obj], m);
          continue;
        }
        // 'party': パーティ目標に固定（percent プリセットならキャラ別重みを生成）
        if (pctPreset) wById[cid] = materializeWeights(pctPreset, m);
        continue;
      }
      // パーティ目標が percent プリセットなら全員キャラ別重み（タイプ入替は対称なので不要）
      if (pctPreset) {
        wById[cid] = materializeWeights(pctPreset, m);
        continue;
      }
      if (ui.opt.styleSplit === false || !baseFocus) continue;
      const tags = m.character.tags || [];
      const swap = (baseFocus === 'blast' && tags.includes(13002)) // 打撃タイプ
        || (baseFocus === 'strike' && tags.includes(13003));       // 射撃タイプ
      if (swap) {
        wById[cid] = swapAtkWeights(weights);
        swapped.push({
          cid,
          ownStat: baseFocus === 'blast' ? 'strike_atk' : 'blast_atk',
          partyStat: baseFocus === 'blast' ? 'blast_atk' : 'strike_atk',
        });
      }
    }
    return { wById, swapped };
  };

  // §46 エース指定モード。バトル枠に実在するIDのときだけ有効
  const zObjective = zenkaiObjectiveOf(ui.opt);
  const aceMode = zObjective === 'ace' && ui.opt.aceId != null && ui.opt.aceId !== ''
    && bIds.some((id) => String(id) === String(ui.opt.aceId));

  const baseParams = {
    members, battleIds: bIds, teams, contexts, contextsByTeam,
    fragmentsById: state.game.fragments, counts,
    weights, effectMap: state.game.effectMap,
    targets: proud ? 'all' : ui.opt.targets,
    avoidUnmetCond: ui.opt.excludeUnmetCond === true,
    unmetPenalty: ui.opt.penalizeUnmetCond !== false ? 0.95 : undefined,
    // エース指定（§46）: フラグメントの奪い合いが起きたときエースを優先する
    aceId: aceMode ? String(ui.opt.aceId) : undefined,
    aceBoost: aceMode ? 1 + 3 * (1 - Math.min(1, Math.max(0, ui.opt.aceKeep ?? 0.6))) : undefined,
  };
  const currentLeaders = proud
    ? proudLeaders()
    : [ui.party.memberIds[0] || null];
  let leaderCombos;
  if (ui.opt.optimizeLeader !== false) {
    if (proud) {
      // リーダーは左上の1体だけ（§48）。探索するのは「1戦目の誰を左上に置くか」だけで、
      // 2戦目はリーダー無し、3戦目は左上のキャラを選んでいればそのキャラがリーダー
      const t1 = ui.party.memberIds.slice(0, 3).filter(Boolean);
      leaderCombos = (t1.length ? t1 : [null]).map((a) => proudLeaders(a));
    } else {
      leaderCombos = bIds.map((id) => [id]);
    }
    if (leaderCombos.length === 0) leaderCombos = [currentLeaders];
  } else {
    leaderCombos = [currentLeaders];
  }

  // リーダー候補の比較は「重み付きの最終ステ絶対値の合計」で行う。
  // optimizeParty の totalScore は全最適化対象（ゼンカイ枠含む）の合算なので使わず、
  // スタンダードではバトル3体だけを absScoreOf で別途合算して比較する。
  const battleSet = new Set(bIds.map(String));
  const battleMembersOnly = members.filter((m) => battleSet.has(String(m.character.id)));

  // リーダー候補の比較値。スタンダードではバトル3体だけを合算する
  // （ゼンカイ枠はリーダー候補ごとに顔ぶれが変わるため、ベンチ自身のステを混ぜると比較が汚染される）
  const absScoreOf = (r, mem, ctx, wById) => {
    let total = 0;
    // プラウドは出撃単位で合算する（再選出キャラは2戦ぶん、チームごとの補正・条件で — §47）
    if (proud && r.extByTeam && contextsByTeam) {
      (teams || []).forEach((teamIds, t) => {
        for (const cid of (teamIds || []).map(String)) {
          const asg = r.assignments[cid];
          const m = mem.find((x) => String(x.character.id) === cid);
          if (!asg || !m) continue;
          const d = characterDetail({
            member: m, ext: r.extByTeam[t]?.[cid],
            fragmentList: asg.ids.map(fragDef).filter(Boolean),
            effectMap: state.game.effectMap, context: contextsByTeam[t]?.[cid],
          });
          const wm = (wById && wById[cid]) || weights;
          for (const [s, w] of Object.entries(wm)) {
            if (w > 0 && d.stats[s]) total += w * d.stats[s].final;
          }
        }
      });
      return total;
    }
    for (const [cid, asg] of Object.entries(r.assignments)) {
      if (!proud && !battleSet.has(String(cid))) continue;
      const m = mem.find((x) => String(x.character.id) === cid);
      if (!m) continue;
      const d = characterDetail({
        member: m, ext: r.ext[cid],
        fragmentList: asg.ids.map(fragDef).filter(Boolean),
        effectMap: state.game.effectMap, context: ctx[cid],
      });
      const wm = (wById && wById[cid]) || weights;
      for (const [s, w] of Object.entries(wm)) {
        if (w > 0 && d.stats[s]) total += w * d.stats[s].final;
      }
    }
    return total;
  };

  // ゼンカイ枠の自動選出（スタンダードのみ）: 所持キャラからバトル3体への恩恵最大の3体。
  // リーダーの「Zアビをタグ無視で受ける」特殊ルールが採点に効くため、リーダー候補ごとに選び直す
  const autoZenkai = !proud && ui.opt.autoZenkai !== false && battleMembersOnly.length > 0;
  const battleStyle = styleOverridesFor(battleMembersOnly);
  const toMember = (cid) => {
    const def = charDef(cid);
    return def ? { character: def, my: charMy(cid) || defaultCharMy(def) } : null;
  };
  // 全キャラ所持が標準（own_all）なら全キャラが候補。オフなら登録済みキャラのみ
  const zenkaiPoolAll = autoZenkai
    ? (state.my.own_all !== false
        ? Object.values(state.game.characters)
            .filter((d) => !battleSet.has(String(d.id)) && isOwned(String(d.id)))
            .map((d) => ({ character: d, my: charMy(d.id) || defaultCharMy(d) }))
        : Object.keys(state.my.characters || {})
            .filter((cid) => !battleSet.has(String(cid)) && isOwned(cid)).map(toMember).filter(Boolean))
    : [];
  // ゼンカイ枠はZENKAI覚醒キャラだけから選ぶ（§45）。
  // ZENKAIアビは属性条件で1体にしか乗らないことが多く、Zアビは全員に乗るため、
  // 合計だけで採点すると「Zアビが大きい非ZENKAIキャラ」が枠を占めてしまう。
  // 枠の名前と期待に合わせて既定ONにし、外した場合の差は最適化後に知らせる
  const onlyAwakened = ui.opt.zenkaiOnlyAwakened !== false;
  const zenkaiAwakenedOnly = zenkaiPoolAll.filter((m) => m.character.zenkai);
  const zenkaiCandidates = onlyAwakened && zenkaiAwakenedOnly.length >= 3
    ? zenkaiAwakenedOnly
    : zenkaiPoolAll;

  const computingMsg = showMsg('info', '最適化を計算中…');
  const itemsCache = {}; // フラグメント寄与はリーダー非依存なので候補間で再利用する
  const leaderResults = [];
  try {
    for (const combo of leaderCombos) {
      let mem = members;
      let ctx = contexts;
      let zPick = null;
      if (autoZenkai) {
        zPick = pickZenkaiMembers({
          battleMembers: battleMembersOnly, candidates: zenkaiCandidates,
          weights, weightsById: battleStyle.wById, effectMap: state.game.effectMap, leaderId: combo[0],
          objective: zObjective,
          aceId: aceMode ? String(ui.opt.aceId) : undefined,
          aceWeight: ui.opt.aceKeep,
        });
        mem = [...battleMembersOnly, ...zPick.map((z) => toMember(String(z.id))).filter(Boolean)];
        ctx = battleContexts(mem);
      }
      // タイプ別特化の上書きは、確定したメンバー集合（自動選出したゼンカイ枠込み）から導出する
      const so = styleOverridesFor(mem);
      const r = optimizeParty({
        ...baseParams,
        members: mem, contexts: ctx,
        weightsById: Object.keys(so.wById).length ? so.wById : undefined,
        itemsCache,
        leaderId: proud ? undefined : combo[0],
        leaders: proud ? combo : undefined,
      });
      const abs = absScoreOf(r, mem, ctx, so.wById);
      leaderResults.push({ result: r, leaders: combo, abs, zenkai: zPick, mem, ctx, so });
      if (r.contended && leaderCombos.length > 1) {
        // 所持数を絞って奪い合いがある場合は探索が重いため、現在の配置のみで実行する
        showMsg('info', '所持数を絞っているため、リーダー探索は現在のリーダー配置のみで実行しました。');
        break;
      }
      await new Promise((res) => setTimeout(res, 0)); // UIへ描画の機会を譲る
    }
  } finally {
    computingMsg.remove();
  }
  let best = leaderResults.reduce((a, b) => (b.abs > a.abs ? b : a));
  // ULTRA優先タイブレーク（スタンダードのみ）: ❸合計が最良の 0.5% 以内なら、
  // ULTRAアビリティ（与ダメ等・❸に乗らない）が発動するULTRAキャラのリーダーを優先する
  let ultraLeaderNote = '';
  if (!proud && charDef(best.leaders[0])?.rarity !== 'ULTRA') {
    const ultraCand = leaderResults
      .filter((x) => charDef(x.leaders[0])?.rarity === 'ULTRA' && x.abs >= best.abs * 0.995)
      .sort((a, b) => b.abs - a.abs)[0];
    if (ultraCand) {
      const loss = best.abs > 0 ? ((1 - ultraCand.abs / best.abs) * 100) : 0;
      ultraLeaderNote = `\nリーダーはULTRAの ${charDef(ultraCand.leaders[0])?.name} を優先しました` +
        `（重み付き合計 -${fmt(loss, 2)}% 以内。ULTRAアビリティはリーダー時に発動し❸には現れないため優先）。`;
      best = ultraCand;
    }
  }
  const result = best.result;

  // ゼンカイ枠の反映（最適化のたびに選び直す）
  let zenkaiMsg = '';
  if (autoZenkai && best.zenkai) {
    const zIds = best.zenkai.map((z) => String(z.id));
    for (let i = 0; i < 3; i++) {
      ui.party.memberIds[3 + i] = zIds[i] || '';
      if (zIds[i]) ensureCharMy(zIds[i]); // 星などを編集できるよう登録しておく
    }
    // 「なぜこのキャラが選ばれたのか」より先に「そもそも何体から選んだのか」が要る（§42）。
    // 所持登録していないキャラは候補に入らないため、強い候補が黙って除外されうる
    const poolN = zenkaiCandidates.length;
    const allN = Object.keys(state.game.characters).length;
    const poolNote = state.my.own_all === false
      ? `（所持登録済みの ${poolN} 体から選出。未登録のキャラは候補に入りません）`
      : `（所持 ${poolN} 体から選出）`;
    if (zIds.length) {
      const awakenedNote = onlyAwakened && zenkaiAwakenedOnly.length >= 3
        ? `（ZENKAI覚醒キャラ ${zenkaiAwakenedOnly.length} 体に絞って選出）`
        : (onlyAwakened ? '（ZENKAI覚醒キャラが3体未満のため、絞り込みは適用していません）' : '');
      zenkaiMsg = `\nゼンカイ枠を自動選出しました${poolNote}${awakenedNote}: ${zIds.map((id) => charDef(id)?.name || id).join(' / ')}` +
        (zIds.length < 3 ? `（バトル3体に恩恵のある候補が ${zIds.length} 体でした）` : '');
      // 候補が全体の2割未満なら、取りこぼしの可能性が高いので明示的に知らせる
      if (state.my.own_all === false && poolN < allN * 0.2) {
        zenkaiMsg += `\n※候補が ${poolN}/${allN} 体しかありません。強いZENKAI覚醒キャラを持っていても、`
          + '所持登録していないと選ばれません。データタブで「全キャラ所持」をONにするか、'
          + 'キャラタブでそのキャラを開いて登録してください。';
      }
    } else {
      zenkaiMsg = `\nゼンカイ枠: バトル3体にアビリティ恩恵のある候補が見つかりませんでした${poolNote}。`;
    }
  }

  // 選ばれたリーダーをリーダー枠（スタンダード=枠1 / プラウド=各チーム先頭）へ移動する
  const leaderChanged = [];
  const moveToFront = (leaderId, base) => {
    if (!leaderId) return;
    const idx = ui.party.memberIds.findIndex((x) => String(x) === String(leaderId));
    if (idx > base && idx < base + 3) {
      [ui.party.memberIds[base], ui.party.memberIds[idx]] = [ui.party.memberIds[idx], ui.party.memberIds[base]];
      leaderChanged.push(charDef(leaderId)?.name || leaderId);
    }
  };
  moveToFront(best.leaders[0], 0); // リーダーは左上の1体だけ（プラウドも同じ — §48）

  // 提案: パーティのタイプ構成に合わせて、より長所を伸ばせる最適化があれば計算しておく
  ui.suggestion = null;
  try {
    ui.suggestion = computeStyleSuggestion(best.mem || members,
      { ...baseParams, members: best.mem || members, contexts: best.ctx || contexts }, best, result);
  } catch (e) {
    console.warn('提案の計算に失敗:', e);
  }

  // ★を上げたら入れ替えで強くなる候補（§54）。★を編集していないゼンカイ枠候補を★14にして選び直し、
  // バトル3体の重み付き最終値（リーダー比較と同じ absScoreOf）がどれだけ伸びるかを測る
  ui.starPotential = null;
  if (autoZenkai && best.zenkai) {
    const potMsg = showMsg('info', '★を上げた場合の入れ替え候補を計算中…');
    try {
      ui.starPotential = await computeStarPotential({
        best, battleMembersOnly, zenkaiCandidates, weights, battleStyle, zObjective, aceMode,
        baseParams, itemsCache, absScoreOf, styleOverridesFor,
      });
    } catch (e) {
      console.warn('★の伸びしろの計算に失敗:', e);
    } finally {
      potMsg.remove();
    }
  }

  // タイプ別特化の逆転チェック: タイプに合わせて組んだ結果が、パーティ目標のまま組んだ場合より
  // 弱いキャラがいれば通知する（§12: 打撃で組んだ打撃キャラが射撃で組むより弱いケース）
  const styleNotes = [];
  for (const sw of (best.so?.swapped || [])) {
    try {
      const asg = result.assignments[sw.cid];
      const m = (best.mem || members).find((x) => String(x.character.id) === sw.cid);
      if (!asg || !m) continue;
      const ctxOf = (best.ctx || contexts)[sw.cid];
      const detail = (ids) => characterDetail({
        member: m, ext: result.ext[sw.cid],
        fragmentList: ids.map(fragDef).filter(Boolean),
        effectMap: state.game.effectMap, context: ctxOf,
      });
      const own = detail(asg.ids).stats[sw.ownStat]?.final || 0;
      const alt = bestForCharacter({
        member: m, ext: result.ext[sw.cid], weights,
        fragmentsById: state.game.fragments, counts,
        effectMap: state.game.effectMap, context: ctxOf,
        avoidUnmetCond: ui.opt.excludeUnmetCond === true,
        unmetPenalty: ui.opt.penalizeUnmetCond !== false ? 0.95 : undefined,
      });
      const altV = detail(alt.ids || []).stats[sw.partyStat]?.final || 0;
      if (altV > own * 1.001) {
        styleNotes.push(
          `${m.character.name} はタイプに合わせて${STAT_LABELS[sw.ownStat]}で組みましたが、` +
          `${STAT_LABELS[sw.partyStat]}で組んだ方が高くなります（${fmt0(own)} → ${fmt0(altV)}、` +
          `他キャラとのフラグ奪い合いを考慮しない概算）。` +
          `「キャラのタイプに合わせて特化」をオフにするとパーティ目標のまま組めます。`);
      }
    } catch (e) {
      console.warn('タイプ別特化の比較に失敗:', e);
    }
  }
  for (const [cid, asg] of Object.entries(result.assignments)) {
    const slots = Number(charMy(cid)?.equip_slots) || 3;
    const arr = asg.ids.slice(0, slots);
    while (arr.length < slots) arr.push(null);
    ui.party.equips[cid] = arr;
  }
  await persistMy();
  ui._flashCards = true; // 反映演出
  renderParty();
  reportUnknown(result.unknown);
  for (const w of [...new Set(result.warnings)]) showMsg('warn', `■ ${w}`);
  for (const note of styleNotes) showMsg('warn', `■ ${note}`);
  // ULTRAアビリティ持ちがリーダー枠以外にいる場合の案内（発動条件がリーダー/タグ編成のため）
  if (!proud) {
    for (const bid of bIds) {
      const d = charDef(bid);
      if (d?.rarity !== 'ULTRA') continue;
      if (String(ui.party.memberIds[0]) === String(bid)) continue;
      showMsg('info', `■ ${d.name} はULTRAアビリティ持ちです。リーダー枠に置くか参照タグのキャラを編成すると発動・強化されます（キャラ詳細で内容を確認できます。与ダメージ等のため❸の比較には含まれません）。`);
    }
  }
  // §46 エース指定の結果を明示する（何を優先したかが分からないと結果を読めない）
  const aceMsg = aceMode
    ? `\nエースは ${charDef(ui.opt.aceId)?.name || ui.opt.aceId} を優先しました` +
      `（他メンバーに残す量 ${Math.round((ui.opt.aceKeep ?? 0.6) * 100)}%。`
      + 'ゼンカイ枠の選出とフラグメントの奪い合いの両方でエースを優先します）。'
    : '';
  showMsg(result.exact ? 'ok' : 'warn',
    (result.exact ? '最適化が完了しました（厳密解）。装備枠に反映しました。'
      : '最適化を打ち切りで終えました（暫定解）。装備枠に反映しました。') +
    (leaderChanged.length ? `\nリーダー枠を ${leaderChanged.join(' / ')} に変更しました（Zアビ特殊ルールで最も高くなる配置）。` : '') +
    ultraLeaderNote +
    aceMsg +
    zenkaiMsg);
}

// ---------------------------------------------------------------- キャラ選択シート

/**
 * プラウド3戦目のキャラ選択（§48）。候補はパーティの6体だけ。
 * 選べないキャラ（同じ戦から3体目になる）は暗くして理由を出す
 */
function openThirdPicker(slotIndex) {
  const body = el('div', {});
  const leaderId = String(ui.party.memberIds[0] || '');
  const tiles = ui.party.memberIds.slice(0, 6).map((cid, i) => {
    if (!cid || !charDef(cid)) return null;
    const d = charDef(cid);
    const sid = String(cid);
    const r = placeChar(ui.party.memberIds, slotIndex, sid, 'proud');
    const here = String(ui.party.memberIds[slotIndex] || '') === sid;
    const tile = charTile(d, {
      onclick: async () => {
        if (r.error) { showMsg('warn', r.error); return; }
        const prev = ui.party.memberIds[slotIndex];
        ui.party.memberIds = r.ids;
        if (prev && String(prev) !== sid && !stillInParty(r.ids, prev, 'proud')) delete ui.party.equips[String(prev)];
        await persistMy();
        closeSheet(); renderParty();
      },
    });
    const badge = (text, bg) => el('div', { class: 'equipped-badge', style: `position:absolute;top:0;left:0;right:0;font-size:8px;font-weight:900;text-align:center;background:${bg};color:#fff` }, text);
    tile.append(badge(TEAM_LABELS[teamOfSlot(i)] + (sid === leaderId ? '・LEADER' : ''),
      i < 3 ? 'linear-gradient(180deg,#ffa640,#e0641e)' : 'linear-gradient(180deg,#5b8bff,#2a56c8)'));
    if (here) tile.classList.add('selected');
    if (r.error && !here) {
      tile.style.opacity = '0.4';
      tile.title = r.error;
    }
    return tile;
  }).filter(Boolean);
  const per = [0, 1].map((t) => ui.party.memberIds.slice(6, 9)
    .filter((x, k) => x && 6 + k !== slotIndex && ui.party.memberIds.slice(t * 3, t * 3 + 3).includes(x)).length);
  body.append(...nodes(
    el('p', { class: 'small-note' },
      `3戦目はパーティの6体から、1戦目・2戦目それぞれ${PROUD_PER_TEAM_MAX}体まで選ぶ3体での戦いです`
      + `（この枠以外に 1戦目から${per[0]}体・2戦目から${per[1]}体）。`
      + '左上のリーダーを選ぶと3戦目でもリーダーになり、選ばなければ3戦目はリーダー無しです。'
      + 'フラグメントは1・2戦目と共通です（戦ごとに付け替えられません）。'),
    tiles.length
      ? el('div', { class: 'char-grid' }, tiles)
      : el('p', { class: 'hint' }, '先に1戦目・2戦目のキャラを選んでください。'),
    ui.party.memberIds[slotIndex]
      ? el('button', {
          class: 'btn danger small', style: 'margin-top:8px',
          onclick: async () => {
            ui.party.memberIds[slotIndex] = ''; // 6体の中にいるので装備は残す
            await persistMy(); closeSheet(); renderParty();
          },
        }, 'この枠を空にする')
      : null));
  openSheet(`3戦目 ${(slotIndex % 3) + 1} のキャラを選択`, body);
}

function openCharPicker(slotIndex) {
  // 3戦目はパーティの6体からだけ選ぶ（§48）
  if (ui.party.mode === 'proud' && slotIndex >= 6) { openThirdPicker(slotIndex); return; }
  const filter = defaultCharFilter(); // 既定は全キャラ表示（ソートは入手順・降順）
  const body = el('div', {});
  const grid = el('div', { class: 'char-grid' });
  const controlsBox = el('div', {});

  const proud = ui.party.mode === 'proud';
  const rerenderGrid = () => {
    const inParty = new Set(activeSlotIds().filter(Boolean).map(String));
    const defs = applyCharSortFilter(Object.values(state.game.characters), filter);
    grid.replaceChildren(...defs.map((d) => {
      const tile = charTile(d, {
        note: releaseNoteLine(d, filter),
        onclick: async () => {
          const sid = String(d.id);
          const prev = ui.party.memberIds[slotIndex];
          // 入れ替えと、それに伴う3戦目の整合は party_rules.js（純粋関数・テスト済み）で判定する
          const r = placeChar(ui.party.memberIds, slotIndex, sid, ui.party.mode);
          if (r.error) { showMsg('warn', r.error); return; }
          ui.party.memberIds = r.ids;
          // 押し出されたキャラがどこにも残っていなければ装備を外す
          if (prev && String(prev) !== sid && !stillInParty(r.ids, prev, ui.party.mode)) delete ui.party.equips[String(prev)];
          ensureCharMy(sid);
          await persistMy();
          closeSheet(); renderParty();
          // 1・2戦目の変更で3戦目がルール外になった枠は空けたので知らせる（§48）
          if (r.cleared?.length) {
            showMsg('info', `3戦目から ${r.cleared.map((c) => charDef(c)?.name || c).join('・')} を外しました`
              + `（3戦目はパーティの6体から、各戦${PROUD_PER_TEAM_MAX}体までのため）。`);
          }
        },
      });
      const sid = String(d.id);
      if (inParty.has(sid)) tile.append(el('div', { class: 'equipped-badge', style: 'position:absolute;top:0;left:0;right:0;font-size:8px;font-weight:900;text-align:center;background:linear-gradient(180deg,#ffa640,#e0641e);color:#fff' }, 'パーティ'));
      return tile;
    }));
    if (defs.length === 0) grid.append(el('p', { class: 'hint' }, '該当なし。フィルタをリセットしてください。'));
  };
  const renderControls = () => {
    controlsBox.replaceChildren(charFilterControls(filter, (reset) => { if (reset) renderControls(); rerenderGrid(); }));
  };

  body.append(...nodes(
    controlsBox,
    el('p', { class: 'small-note' }, '未所持キャラを選ぶと自動で所持登録されます（ブースト値はソウルブースト最大で初期化）。'),
    ui.party.memberIds[slotIndex]
      ? el('button', {
          class: 'btn danger small',
          onclick: async () => {
            const prev = ui.party.memberIds[slotIndex];
            ui.party.memberIds[slotIndex] = '';
            // パーティから外れたキャラは3戦目からも外す（§48）
            let cleared = [];
            if (proud) ({ ids: ui.party.memberIds, cleared } = sanitizeThird(ui.party.memberIds));
            if (!stillInParty(ui.party.memberIds, prev, ui.party.mode)) delete ui.party.equips[String(prev)];
            await persistMy(); closeSheet(); renderParty();
            if (cleared.length) showMsg('info', `3戦目から ${cleared.map((c) => charDef(c)?.name || c).join('・')} を外しました（パーティの6体にいないため）。`);
          },
        }, 'この枠を空にする')
      : null,
    grid));
  renderControls();
  rerenderGrid();
  const label = proud
    ? `${TEAM_LABELS[teamOfSlot(slotIndex)]} ${(slotIndex % 3) + 1}`
    : (slotIndex < 3 ? `バトル ${slotIndex + 1}` : `ゼンカイ枠 ${slotIndex - 2}`);
  openSheet(`${label} のキャラを選択`, body);
}

// ---------------------------------------------------------------- フラグメント選択シート

function fragSlotEffectsView(f, stars) {
  return (f.slots || []).map((slot) =>
    el('div', { class: 'slot-eff' },
      el('div', { class: 'sl' }, slot.label, slot.star7 ? `（★7で解放${stars < 7 ? '・現在の星では無効' : ''}）` : ''),
      (slot.lines || []).map((line) => {
        // 選択式スロット: どれか1つが付く。条件を満たす選択肢のうち最良の1つが計算に入る
        const optPrefix = line.option != null
          ? el('span', { style: 'color:var(--warn);font-weight:700' }, `【選択${line.option}】`)
          : null;
        if (line.raw != null) return el('div', { class: 'line raw' }, ...nodes(optPrefix, line.raw));
        const valueText = `${line.text} +${line.value}%${line.value_min != null ? `（最大値。${line.value_min}〜${line.value}%）` : ''}`;
        if (line.cond) {
          return el('div', { class: 'line' }, ...nodes(
            optPrefix,
            el('span', { style: 'color:var(--accent2)' }, `【条件】${line.cond_raw || ''} `), valueText,
            el('span', { class: 'raw' }, line.option != null
              ? '（選択式: 条件を満たす選択肢のうち最良の1つを適用）'
              : '（編成が条件を満たすときだけ計算に含まれます）')));
        }
        return el('div', { class: 'line' }, ...nodes(optPrefix, valueText));
      })));
}

// 編成のフラグ選択の「効果で絞り込み」（§56）。フラグタブとは別に持ち、3スロット続けて選ぶ間は残す
const pickerEff = { effects: [], effOpen: false };

function openFragPicker(cid, slotIdx) {
  const def = charDef(cid);
  const filter = { q: '', showTop: false };
  const body = el('div', {});
  const grid = el('div', { class: 'frag-grid' });
  const current = memberEquips(cid);

  const slotRow = el('div', { class: 'frag-slots', style: 'justify-content:center;margin:4px 0 2px' },
    current.map((fid, i) => {
      const f = fid ? fragDef(fid) : null;
      return el('div', {
        class: `frag-slot${f ? ` fr-${f.rarity || 'default'}` : ''}${isAwakenedFrag(f) ? ' frag-awakened' : ''}`,
        style: i === slotIdx ? 'outline:2px solid var(--accent);outline-offset:2px' : '',
      }, f ? lazyImg(f.icon, f.name) : '＋');
    }));

  const assign = async (fid) => {
    const arr = memberEquips(cid);
    arr[slotIdx] = fid;
    ui.party.equips[String(cid)] = arr;
    await persistMy();
    closeSheet(); renderParty();
  };

  const rerenderGrid = () => {
    const q = filter.q.trim();
    const list = Object.values(state.game.fragments)
      .filter((f) => canEquip(def, f))
      .filter((f) => filter.showTop || !isTournamentOnly(f))
      .filter((f) => !q || (f.name || '').includes(q))
      .filter((f) => !pickerEff.effects.length || FE.matchesEffects(fragEffectsOf(f), pickerEff.effects))
      .sort((a, b) => (pickerEff.effects.length
        ? FE.effectsScore(fragEffectsOf(b), pickerEff.effects) - FE.effectsScore(fragEffectsOf(a), pickerEff.effects)
        : 0) || fragCount(b.id) - fragCount(a.id) || b.id - a.id);
    countLine.textContent = pickerEff.effects.length
      ? `${list.length} 件（効果: ${pickerEff.effects.map(FE.effectLabel).join(' ＋ ')}。効果量の大きい順）`
      : `${list.length} 件`;
    grid.replaceChildren(...list.map((f) => {
      const sid = String(f.id);
      const count = fragCount(sid);
      const usedElsewhere = assignedCount(f.id, { cid, idx: slotIdx });
      const isCurrent = String(current[slotIdx] || '') === sid;
      // 同一フラグメントは同じキャラに重複装備できない（実機仕様）
      const dupInChar = memberEquips(cid).some((x, i) => i !== slotIdx && String(x || '') === sid);
      // 覚醒前と覚醒後の同一種も同じキャラに同時装備できない（実機仕様）
      const conflictInChar = memberEquips(cid).some((x, i) => {
        if (i === slotIdx || !x) return false;
        const other = fragDef(x);
        return other && fragsConflict(other, f);
      });
      const noneLeft = usedElsewhere >= count;
      return fragTile(f, {
        exclude: { cid, idx: slotIdx },
        showRemaining: true,
        disabled: dupInChar || conflictInChar || (noneLeft && !isCurrent),
        onclick: async () => {
          if (isCurrent) { await assign(null); return; } // タップで外す
          await assign(sid);
        },
      });
    }));
    if (list.length === 0) {
      grid.append(el('p', { class: 'hint' }, pickerEff.effects.length
        ? '選んだ効果を全部持つフラグメントはありません。'
        : 'このキャラが装備できるフラグメントがありません。'));
    }
  };
  const countLine = el('p', { class: 'hint', style: 'margin:2px 0' });
  const effHolder = el('div', {});
  const renderEff = () => effHolder.replaceChildren(effectFilterPanel(() => { renderEff(); rerenderGrid(); }, pickerEff));
  renderEff();

  body.append(
    slotRow,
    el('p', { class: 'hint', style: 'text-align:center' }, `${def.name} — スロット${slotIdx + 1}${current[slotIdx] ? '（装備中のものをタップすると外せます）' : ''}`),
    el('div', { class: 'filter-row sticky-bar' },
      el('input', { type: 'search', placeholder: 'フラグメント名で検索', oninput: (e) => { filter.q = e.target.value; rerenderGrid(); } }),
      el('label', { class: 'check', style: 'margin:0;flex:none' },
        el('input', { type: 'checkbox', checked: filter.showTop, onchange: (e) => { filter.showTop = e.target.checked; rerenderGrid(); } }), '力の大会も表示')),
    effHolder,
    countLine,
    grid);
  rerenderGrid();
  openSheet('フラグメントを選択', body);
}

// ---------------------------------------------------------------- キャラタブ / キャラ詳細シート

/**
 * ULTRAアビリティ「力の共鳴」が今の編成で何%になるか（§43）。
 * リーダーなら固定値、そうでなければ「指定タグの人数 × N%」。
 * 誰が数えられているかまで出さないと、編成を変える判断ができない。
 */
function resonanceView(def) {
  const r = resonanceOf(def, state.game.effectMap);
  if (!r) return null;
  const members = partyMembers();
  const leaderId = ui.party.memberIds[0] || null;
  const inParty = members.some((m) => String(m.character.id) === String(def.id));
  const e = resonanceEffect(def, members, leaderId, state.game.effectMap);
  const rows = [];
  if (!inParty) {
    rows.push(el('p', { class: 'small-note' }, '※このキャラは今の編成に入っていないため、下は「入れた場合」の参考値です。'));
  }
  // リーダーに置いた場合との比較を常に出す（どちらが得かがこの機能の要点）
  const asLeader = r.leaderPct;
  const asMember = e && !e.isLeader ? e.pct : (r.perPct * members.filter((m) => (m.character.tags || []).includes(r.tag)).length);
  return el('div', { style: 'margin:4px 0 10px' },
    el('div', { class: 'item-title' }, `力の共鳴（タグ: ${r.tagName || '不明'}）`),
    rows,
    e ? el('div', { class: 'effline' },
      el('span', { class: 'up' },
        e.isLeader
          ? `現在: リーダーのため 与ダメージ・気力回復速度 +${e.pct}%`
          : `現在: 「${e.tagName}」が ${e.count} 人 → 与ダメージ・気力回復速度 +${e.pct}%`)) : null,
    e && !e.isLeader && e.matched.length
      ? el('div', { class: 'small-note', style: 'margin-left:8px' },
          `該当: ${e.matched.map((m) => m.character.name).join(' / ')}`)
      : null,
    asLeader > 0
      ? el('p', { class: 'small-note' },
          `リーダー枠に置くと無条件で +${asLeader}%。`
          + `メンバーとして置く場合は「${r.tagName}」1人につき +${r.perPct}%（今の編成なら +${asMember}%）。`
          + (asLeader > asMember ? ' → 今の編成ならリーダーの方が得です。' : ' → 今の編成ならメンバーのままで十分です。'))
      : el('p', { class: 'small-note' },
          `「${r.tagName}」1人につき +${r.perPct}%${r.capPct ? `（上限 ${r.capPct}%）` : ''}。`),
    el('p', { class: 'small-note' },
      '与ダメージ・気力回復速度はステータスとは別枠の戦闘補正です。'
      + '与ダメージは全ソースで加算されるプールに積み上がるため、ステータス計算・最適化には含めていません（§44）。'));
}

/**
 * 「このキャラに ZENKAIアビリティが乗る ZENKAI覚醒キャラ」の逆引き表（§40）。
 * ゼンカイ枠に誰を置けるかが一目で分かる。候補が極端に少ないキャラ
 * （属性条件で狙われにくい色）は、そもそも伸ばしにくいことも見える。
 */
function zenkaiProvidersView(def, cid) {
  const all = Object.values(state.game.characters);
  const list = zenkaiProvidersFor(def, all, state.game.effectMap, {
    myOf: (id) => charMy(id) || defaultCharMy(charDef(id)),
    leaderId: ui.party.memberIds[0] || null,
  });
  const fmtSums = (sums) => Object.entries({ ...sums.base, ...sums.nonBase, ...sums.damage })
    .map(([k, v]) => `${STAT_LABELS[k] || k}+${v}%`).join(' / ');
  const owned = list.filter((x) => isOwned(x.id));
  const row = (x) => el('div', { class: 'effline' },
    el('span', { class: isOwned(x.id) ? 'ultra-cond-ok' : 'small-note' },
      `${isOwned(x.id) ? '' : '【未所持】'}${x.character.name}`),
    el('span', { class: 'small-note' }, ` ${x.character.card_no}`),
    el('div', { class: 'small-note', style: 'margin-left:8px' },
      `ZENKAI: ${fmtSums(x.zenkai)}`),
    x.zTotal > 0 ? el('div', { class: 'small-note', style: 'margin-left:8px' },
      `Zアビ: ${fmtSums(x.z)}`) : null);
  return el('div', {},
    el('h3', {}, 'ゼンカイ枠に置ける ZENKAI覚醒キャラ'),
    list.length === 0
      ? el('p', { class: 'small-note' },
          'このキャラに ZENKAIアビリティが乗る ZENKAI覚醒キャラは、全キャラ中1体もいません。'
          + 'ZENKAIアビは属性＋タグ条件が多いため、色とタグの組み合わせによっては候補が存在しません。')
      : el('div', {},
          el('p', { class: 'small-note' },
            `${list.length} 体が該当（所持 ${owned.length} 体）。`
            + 'ゼンカイ枠に置くと ZENKAIアビが乗ります。Zアビは枠に関係なくパーティ全員に乗るので、'
            + '実際の優劣はZアビの数値で決まることが多いです（§36-7）。'),
          el('details', {},
            el('summary', {}, `候補を表示（${list.length} 体）`),
            list.map(row))));
}

/** キャラ詳細に出すサイト内タグ（§33）。系統ごとにまとめて表示する */
function siteTagsView(def) {
  const defs = state.game.siteTags;
  const ids = def.site_tags || [];
  if (!defs || ids.length === 0) return null;
  const byId = new Map((defs.tags || []).map((t) => [t.id, t]));
  const byCat = new Map();
  for (const id of ids) {
    const t = byId.get(id);
    if (!t) continue;
    if (!byCat.has(t.category)) byCat.set(t.category, []);
    byCat.get(t.category).push(t);
  }
  if (byCat.size === 0) return null;
  return el('div', {},
    el('h3', {}, '能力タグ（サイト内分類）'),
    (defs.categories || []).filter((c) => byCat.has(c.id)).map((c) =>
      el('div', { class: 'effline' },
        el('span', { class: 'small-note' }, `${c.label}: `),
        el('span', {}, byCat.get(c.id).map((t) => t.label).join(' / ')))),
    el('p', { class: 'small-note' }, 'アビリティ・アーツ・専用ユニークフラグメントの本文から自動分類したタグです（キャラタブで絞り込めます）。'));
}

function renderChars() {
  const root = $('#chars-view');
  const f = ui.charFilter;
  const grid = el('div', { class: 'char-grid' });
  const total = Object.keys(state.game.characters).length;
  const countLine = el('p', { class: 'hint' });
  const rerenderGrid = () => {
    const defs = applyCharSortFilter(Object.values(state.game.characters), f);
    countLine.textContent = defs.length === total
      ? `全 ${total} 体 / 所持登録 ${Object.keys(state.my.characters).length} 体。タップで詳細・所持登録。`
      : `表示中 ${defs.length} 体（全 ${total} 体中）/ 所持登録 ${Object.keys(state.my.characters).length} 体。`;
    grid.replaceChildren(...defs.map((d) =>
      charTile(d, { onclick: () => openCharSheet(String(d.id)), showAbility: f.showAbility, note: releaseNoteLine(d, f) })));
    if (defs.length === 0) grid.append(el('p', { class: 'hint' }, '該当するキャラがいません。フィルタをリセットしてください。'));
  };
  root.replaceChildren(
    countLine,
    charFilterControls(f, (reset) => { if (reset) renderChars(); else rerenderGrid(); }),
    grid);
  rerenderGrid();
}

/** 限界突破（星）の選択（★0〜★14。★7以上でSLOT4解放・ZアビIV等に影響） */
/**
 * そのキャラの★を利用者が編集したか（§54）。編集していないキャラは ★7 の仮置きなので、
 * 「★を上げたら入れ替えで強くなる」候補として見せる。§54 より前の保存データは
 * 編集の記録が無いので、★7 以外なら編集済みとみなす
 */
function starsEdited(cid) {
  const my = charMy(cid);
  return !!my && (my.stars_set === true || Number(my.stars ?? 7) !== 7);
}

function starsSelect(my, onchange) {
  return el('select', {
    onchange: (e) => { my.stars = Number(e.target.value); my.stars_set = true; onchange?.(); },
  }, Array.from({ length: 15 }, (_, i) =>
    el('option', { value: i, selected: Number(my.stars) === i }, `★${i}${i >= 7 ? '（SLOT4有効）' : ''}`)));
}

/** メンバーカード用のコンパクトな星セレクタ（変更すると即保存・再計算） */
function starsSelectCompact(cid, my) {
  return el('select', {
    style: 'width:auto;display:inline-block;padding:1px 4px;margin:0;font-size:11px',
    onchange: async (e) => {
      my.stars = Number(e.target.value);
      my.stars_set = true;
      if (!charMy(cid)) state.my.characters[String(cid)] = my;
      await persistMy();
      renderParty();
    },
  }, Array.from({ length: 15 }, (_, i) =>
    el('option', { value: i, selected: Number(my.stars) === i }, `★${i}`)));
}

const LEVEL_LABELS = ['I', 'II', 'III', 'IV'];

function abilityLevelSelect(labelText, my, key, listLength, stars, autoLabel) {
  if (!listLength) return null;
  const cur = my[key] ?? 'auto';
  return el('label', {}, labelText,
    el('select', { onchange: (e) => { my[key] = e.target.value === 'auto' ? 'auto' : Number(e.target.value); } },
      el('option', { value: 'auto', selected: cur === 'auto' },
        autoLabel || `自動（★${stars} → ${LEVEL_LABELS[autoAbilityLevel(stars) - 1]}）`),
      LEVEL_LABELS.slice(0, listLength).map((lab, i) =>
        el('option', { value: i + 1, selected: cur === i + 1 }, lab))));
}

/**
 * ZENKAIアビリティの設定（§38）。星ではなく ZENKAIレベル（ZENKAIソウルで上がる）で決まる。
 * 本体★7以上がZENKAI覚醒の前提なので、★6以下では効かない旨を出す。
 */
function zenkaiLevelRow(def, m2, cid) {
  if (!def.zenkai_ability?.length) return null;
  if ((Number(m2.stars) || 0) < ZENKAI_MIN_STARS) {
    return el('p', { class: 'small-note' },
      `ZENKAIアビリティ: 限界突破が★${ZENKAI_MIN_STARS}未満のため無効です（ZENKAI覚醒は★${ZENKAI_MIN_STARS}以上が前提）。`);
  }
  const lv = Number(m2.zenkai_lv) > 0 ? Number(m2.zenkai_lv) : ZENKAI_DEFAULT_LEVEL;
  return el('div', {},
    el('div', { class: 'row' },
      el('label', {}, 'ZENKAIレベル',
        el('select', {
          onchange: (e) => { m2.zenkai_lv = Number(e.target.value); openCharSheet(cid); },
        }, Array.from({ length: 7 }, (_, i) => el('option',
          { value: i + 1, selected: lv === i + 1 }, `Lv${i + 1}`)))),
      abilityLevelSelect('ZENKAIアビリティ', m2, 'zenkai_level', def.zenkai_ability.length, m2.stars,
        `自動（Lv${lv} → ${LEVEL_LABELS[zenkaiAbilityLevel(lv) - 1]}）`)),
    el('p', { class: 'small-note' },
      'ZENKAIアビリティは限界突破（星）ではなく、ZENKAIソウルで上がる ZENKAIレベルで決まります。'
      + `★${ZENKAI_MIN_STARS}のままでも Lv7＝IV になります。未設定は Lv${ZENKAI_DEFAULT_LEVEL}（最大）として計算します。`));
}

function openCharSheet(cid) {
  const def = charDef(cid);
  if (!def) return;
  const body = el('div', {});
  const owned = isOwned(cid);
  const my = charMy(cid) || defaultCharMy(def);

  const statTable = el('table', {},
    el('tr', {}, el('th', {}, 'ステータス'), el('th', {}, '❶ Lv5000'), el('th', {}, 'ブースト'), el('th', {}, '合計')),
    STATS.map((s) => {
      const sb = statBase(def, my, s);
      return el('tr', {},
        el('td', {}, STAT_LABELS[s]),
        el('td', { class: 'num' }, fmt0(def.stats?.[s] || 0)),
        el('td', { class: 'num' }, fmt0(my.boost?.[s] || 0)),
        el('td', { class: 'num big' }, sb ? fmt0(sb.total) : '—'));
    }));

  // §30: 条件の中身・手入力の別・出撃Zの有効/無効まで出す。
  // 取り込みデータと手入力が見分けられず、消し方も分からない状態だと
  // 「身に覚えのない補正」が計算に残り続けるため
  const abilityPreview = () => {
    const { z, zenkai, deploy } = memberAbilityGroups({ character: def, my, effectMap: state.game.effectMap });
    const tagLabel = (tk) => condTokenLabel(tk, state.game.tags);
    const condText = (cond) => (!cond || cond.length === 0) ? ''
      : `（条件: ${cond.map((orSet) => orSet.map(tagLabel).join('かつ')).join(' または ')}）`;
    const inBattle = battleIds().map(String).includes(cid);
    const hasManual = [z, zenkai, deploy].some((gs) => gs.some((g) => g.raw === '(手入力)'));
    const lines = [];
    for (const [label, groups, note] of [
      ['Zアビ（パーティ全員に）', z, ''],
      ['ZENKAIアビ（パーティ全員に）', zenkai, ''],
      ['出撃Zアビ（バトル3体に）', deploy, inBattle ? '' : ' ※バトル出撃時のみ有効（現在は未出撃）'],
    ]) {
      for (const g of groups) {
        const manual = g.raw === '(手入力)';
        for (const e of g.effects) {
          lines.push({
            manual,
            text: `${label}${manual ? '【手入力】' : ''}: ${effectLabel(e)} +${e.value}%${condText(g.cond)}${note}`,
          });
        }
      }
    }
    if (lines.length === 0) return el('p', { class: 'small-note' }, '補正アビリティなし');
    return el('div', {},
      lines.map((l) => el('div', { class: 'effline', style: l.manual ? 'color:var(--accent)' : '' }, l.text)),
      hasManual ? el('div', {},
        el('p', { class: 'small-note' },
          '【手入力】は取り込みデータではなく、このアプリに手で登録された補正です。'
          + '身に覚えがなければ削除してください（計算にも使われています）。'),
        el('button', {
          class: 'btn secondary small',
          onclick: async () => {
            if (!confirm('このキャラの手入力アビリティ補正をすべて削除します。よろしいですか？')) return;
            const m2 = ensureCharMy(cid);
            m2.z_ability = []; m2.ll_ability = []; m2.zenkai_ability = [];
            await persistMy();
            renderParty(); renderChars();
            openCharSheet(cid);
            showMsg('ok', '手入力のアビリティ補正を削除しました。');
          },
        }, '手入力の補正を削除')) : null);
  };

  // §31「なぜこのキャラがゼンカイ枠に選ばれたのか」をその場で確認できるようにする。
  // バトル3体それぞれに何が乗るのか（リーダー特例による分も明示）を出す
  const partyBenefitPreview = () => {
    const bIds = battleIds().map(String);
    if (bIds.length === 0 || bIds.includes(cid)) return null;
    const leaderId = String(ui.party.memberIds[0] || '');
    const ab = memberAbilityGroups({ character: def, my, effectMap: state.game.effectMap });
    if (ab.z.length === 0 && ab.zenkai.length === 0) return null;
    const battleMembers = bIds.map((bid) => {
      const bdef = charDef(bid);
      return bdef ? { character: bdef, my: charMy(bid) || defaultCharMy(bdef) } : null;
    }).filter(Boolean);
    const wById = {};
    for (const m of battleMembers) wById[String(m.character.id)] = effectiveWeightsFor(String(m.character.id)).weights;
    const sc = scoreZenkaiCandidates({
      battleMembers, candidates: [{ character: def, my }],
      weights: currentWeights(), weightsById: wById,
      effectMap: state.game.effectMap, leaderId: leaderId || null,
    });
    const total = sc.length ? sc[0].delta : 0;
    const rows = [];
    for (const m of battleMembers) {
      const bid = String(m.character.id);
      const eff = new Map();
      let leaderOnly = false;
      for (const [kind, groups] of [['z', ab.z], ['zenkai', ab.zenkai]]) {
        for (const g of groups) {
          const matched = conditionMatches(g.cond, m.character);
          const viaLeader = kind === 'z' && leaderId === bid && !matched;
          if (!matched && !viaLeader) continue;
          if (viaLeader) leaderOnly = true;
          for (const e of g.effects) {
            const key = effectLabel(e);
            eff.set(key, (eff.get(key) || 0) + e.value);
          }
        }
      }
      rows.push({ name: m.character.name, eff, leaderOnly });
    }
    // 合計は「今の最適化目標の重み」で換算した値。%の合計とは一致しないので、
    // どの重みで換算したのかを必ず併記する（%が大きい方が必ず高得点、ではない）
    const objLabel = battleMembers.length
      ? effectiveWeightsFor(String(battleMembers[0].character.id)).label
      : 'パーティ目標';
    return el('div', {},
      el('h3', {}, 'このパーティへの恩恵（ゼンカイ枠に置いた場合）'),
      el('div', { class: 'effline', style: 'font-weight:900' },
        `重み換算の合計: +${fmt(total, 0)}`),
      el('p', { class: 'small-note' },
        `換算に使った重み: ${objLabel}。`
        + '下の%は素の数値で、合計はこの重みを掛けた後の値です。'
        + '重みの小さいステータスに偏った補正は、%が大きくても合計は伸びません。'),
      rows.map((r) => el('div', { class: 'effline' },
        r.eff.size === 0
          ? el('span', { class: 'ultra-cond-ng' }, `${r.name}: 乗らない（条件を満たさない）`)
          : el('span', { class: 'ultra-cond-ok' },
              `${r.name}: ${[...r.eff].map(([k, v]) => `${k}+${v}%`).join(' / ')}`
              + (r.leaderOnly ? '　※リーダー特例（タグ無視）で乗る分を含む' : '')))),
      el('p', { class: 'small-note' },
        '条件に一致したバトルメンバーにだけ乗ります。リーダーは他キャラのZアビをタグ無視で受けます（§12-3）。'));
  };

  const ownedArea = el('div', {});
  const renderOwnedArea = () => {
    if (!isOwned(cid)) {
      ownedArea.replaceChildren(...nodes(
        el('button', {
          class: 'btn',
          onclick: async () => {
            state.my.characters[cid] = defaultCharMy(def);
            await persistMy(); renderChars(); openCharSheet(cid);
          },
        }, '所持キャラとして登録'),
        el('p', { class: 'small-note' }, '登録するとブースト値はソウルブースト最大で初期化されます（下で調整可）。')));
      return;
    }
    // 全キャラ所持が標準のため、未登録キャラは編集開始時に既定値（★7・ソウルブースト最大）で登録する
    const m2 = ensureCharMy(cid);
    ownedArea.replaceChildren(...nodes(
      el('div', { class: 'row' },
        el('label', {}, '限界突破（星）',
          starsSelect(m2, () => openCharSheet(cid))),
        labeledNum('装備枠', m2, 'equip_slots')),
      abilityLevelSelect('Zアビリティ', m2, 'z_level', def.z_ability?.length, m2.stars),
      abilityLevelSelect('出撃Zアビリティ', m2, 'deploy_z_level', def.deploy_z_ability?.length, m2.stars),
      zenkaiLevelRow(def, m2, cid),
      el('h3', {}, 'ソウルブースト値（実機に合わせて調整）'),
      el('div', { class: 'grid2' }, STATS.map((s) => labeledNum(STAT_LABELS[s], m2.boost, s))),
      el('div', { class: 'row' },
        el('button', {
          class: 'btn secondary small',
          onclick: () => { m2.boost = { ...zeroStats(), ...(def.soul_max || {}) }; openCharSheet(cid); },
        }, '最大値をセット'),
        el('button', {
          class: 'btn secondary small',
          onclick: () => { m2.boost = zeroStats(); openCharSheet(cid); },
        }, '0にする')),
      el('h3', {}, 'アーツブーストLv（1〜99）'),
      (() => {
        if (!m2.arts_lv) m2.arts_lv = { s: 99, b: 99, p: 99 };
        return el('div', {},
          el('div', { class: 'grid2' },
            labeledNum('打撃アーツ（打撃攻撃力）', m2.arts_lv, 's'),
            labeledNum('射撃アーツ（射撃攻撃力）', m2.arts_lv, 'b'),
            labeledNum('特殊アーツ（打撃・射撃防御力）', m2.arts_lv, 'p')),
          el('p', { class: 'small-note' },
            'Lv99で各ステに +13,000。実機のステータス画面の「ブースト値」は ソウルブースト＋アーツブースト です。'));
      })(),
      el('details', { open: Object.values(m2.total_override || {}).some((v) => v > 0) },
        el('summary', {}, '合計ステの実測値を入力（任意）'),
        el('p', { class: 'small-note' },
          'ステータスは ★・ZENKAIレベル・ソウルブースト・アーツブーストから計算しています（友情ランクの小さな加算は未対応）。実機と数値がズレる場合は、実機のステータス画面の「合計ステ」をここに入力すると、それに合わせて計算します（0 = 計算値を使用）。'),
        el('div', { class: 'grid2' }, STATS.map((s) => {
          if (!m2.total_override) m2.total_override = {};
          if (m2.total_override[s] == null) m2.total_override[s] = 0;
          return labeledNum(STAT_LABELS[s], m2.total_override, s);
        }))),
      el('div', { class: 'row' },
        el('button', { class: 'btn', onclick: async () => { await persistMy(); closeSheet(); renderChars(); renderParty(); showMsg('ok', '保存しました'); } }, '保存'),
        el('button', {
          class: 'btn danger',
          onclick: async () => {
            if (!confirm(`${def.name} を未所持にしますか？（星・ブースト入力は失われ、最適化やゼンカイ枠の候補からも外れます）`)) return;
            // 「全キャラ所持が標準」でも確実に外れるよう、削除ではなく未所持フラグを立てる（§32）
            state.my.characters[cid] = { ...defaultCharMy(def), owned: false };
            ui.party.memberIds = ui.party.memberIds.map((x) => String(x) === cid ? '' : x);
            delete ui.party.equips[cid];
            await persistMy(); closeSheet(); renderChars(); renderParty();
            showMsg('ok', `${def.name} を未所持にしました。`);
          },
        }, '未所持にする'))));
  };
  renderOwnedArea();

  // ユニーク系アビリティ（データ上のフィールド名は ultra_ability だが、
  // 中身はスターターアビリティ・ユニークアビリティ・特殊カバーチェンジ・ユニークゲージ等で
  // 全キャラが持つ。ULTRA固有ではないので、見出しはレアリティで切り替える — §34）。
  // 与ダメージ等の戦闘効果で ❸ には乗らないため、原文＋参照タグの編成充足状況を表示する
  const ultraView = () => {
    const list = def.ultra_ability || [];
    if (!list.length) return null;
    const isUltra = def.rarity === 'ULTRA';
    const bSet = new Set(battleIds().map(String));
    const battleMembers = partyMembers().filter((m) => bSet.has(String(m.character.id)));
    return el('div', {},
      isUltra
        ? el('h3', {}, el('span', { class: 'ultra-badge' }, 'ULTRA'), ' ウルトラアビリティ')
        : el('h3', {}, 'ユニークアビリティ'),
      resonanceView(def),
      el('p', { class: 'small-note' },
        'ステータス計算(❸)には含まれない戦闘効果です。'
        + 'リーダー枠に置く、または参照タグのキャラを編成すると強化されます。'),
      ...list.filter((u) => (u.text || '').trim() || (u.name || '').trim()).map((u) => el('div', { style: 'margin-bottom:8px' },
        el('div', { class: 'item-title' }, u.name),
        el('div', { class: 'item-desc', style: 'white-space:pre-wrap' },
          String(u.text || '')
            .replace(/\{\{ICN:ChaTag\}\}/g, 'タグ:')
            .replace(/\{\{ICN:Epi\}\}/g, 'エピソード:')
            .replace(/\{\{ICN:UpBlue\}\}/g, 'アップ')
            .replace(/\{\{ICN:[^}]+\}\}/g, '')),
        (u.ref_tags || []).length && battleMembers.length
          ? el('div', {}, (u.ref_tags || []).map((r) => {
              if (r.enemy) {
                // 「〜に対する」= 敵対象タグ。編成条件ではないので人数は数えない
                return el('span', { class: 'ultra-cond-ng', style: 'margin-right:10px;font-size:12px' },
                  `「${r.name}」（敵対象）`);
              }
              const n = r.tag != null
                ? battleMembers.filter((m) => (m.character.tags || []).includes(r.tag)).length
                : 0;
              return el('span', { class: n > 0 ? 'ultra-cond-ok' : 'ultra-cond-ng', style: 'margin-right:10px;font-size:12px' },
                `「${r.name}」出撃メンバー中 ${n} 体`);
            }))
          : null)));
  };

  body.append(...nodes(
    el('div', { style: 'display:flex;gap:10px' },
      el('div', { style: 'width:84px;flex:none' }, charTile(def, { showOwned: false })),
      el('div', {},
        el('div', { class: 'item-title' }, def.name),
        el('div', { class: 'item-desc' },
          `${def.card_no} / ${def.rarity}${def.lf ? ' / LEGENDS LIMITED' : ''}${def.zenkai ? ' / ZENKAI' : ''} / 属性 ${def.element}`),
        el('div', {}, tagChips(def.tags)))),
    ownedArea,
    el('h3', {}, 'ステータス'),
    statTable,
    ultraView(),
    siteTagsView(def),
    zenkaiProvidersView(def, cid),
    el('h3', {}, 'アビリティ補正（現在の設定で有効な値）'),
    abilityPreview(),
    partyBenefitPreview(),
    el('details', {},
      el('summary', {}, 'アビリティ原文を表示'),
      [...(def.z_ability || []), ...(def.deploy_z_ability || []), ...(def.zenkai_ability || [])].map((a) =>
        el('div', { class: 'slot-eff' },
          el('div', { class: 'sl' }, a.name),
          el('div', { class: 'line raw', style: 'white-space:pre-wrap' }, (a.groups || []).map((g) => g.raw).join('\n\n').replace(/\{\{ICN:[^}]+\}\}/g, '')))))));
  openSheet(def.name, body);
}

// ---------------------------------------------------------------- フラグタブ / フラグ詳細シート

const RARITY_LABELS = {
  iron: 'アイアン', bronze: 'ブロンズ', silver: 'シルバー', gold: 'ゴールド',
  platinum: 'プラチナ', unique: 'ユニーク', event: 'イベント',
  awakenedbronze: '覚醒ブロンズ', awakenedsilver: '覚醒シルバー',
  awakenedgold: '覚醒ゴールド', awakenedplatinum: '覚醒プラチナ', awakenedunique: '覚醒ユニーク', rainbow: 'レインボー',
};

/** フラグタブ上部の「一覧／オススメ」切替（§49） */
function fragViewSwitch() {
  const f = ui.fragFilter;
  return el('div', { class: 'chip-row', style: 'margin-top:6px' },
    el('button', { class: `chip${f.view !== 'rec' ? ' on' : ''}`, onclick: () => { f.view = 'list'; renderFrags(); } }, '一覧'),
    el('button', { class: `chip${f.view === 'rec' ? ' on' : ''}`, onclick: () => { f.view = 'rec'; renderFrags(); } }, 'オススメ（強さランキング）'));
}

// ---------------------------------------------------------------- 効果で絞り込み（§55）
const fragEffCache = new WeakMap();
/** フラグ1枚の効果キー → 最大効果量（ゲームデータのオブジェクトごとにキャッシュ） */
function fragEffectsOf(frag) {
  let e = fragEffCache.get(frag);
  if (!e) { e = FE.fragmentEffects(frag); fragEffCache.set(frag, e); }
  return e;
}
/** 一覧・オススメ共通の「効果で絞り込み」パネル。選択は AND（全部持つものだけ） */
function effectFilterPanel(onChange, f = ui.fragFilter) {
  const sel = new Set(f.effects);
  const toggle = (k) => () => {
    f.effects = sel.has(k) ? f.effects.filter((x) => x !== k) : [...f.effects, k];
    onChange();
  };
  const det = el('details', { class: 'card sub-card eff-filter', ontoggle: (e) => { f.effOpen = e.target.open; } },
    el('summary', {}, f.effects.length ? `効果で絞り込み（${f.effects.length}件選択中）` : '効果で絞り込み'),
    el('p', { class: 'small-note' },
      '選んだ効果を全部持つフラグだけを出します（条件つきの効果・選択式スロットの選択肢も含む）。'
      + '一覧と編成のフラグ選択では、選んだ効果の効果量（最大値）が大きい順に並びます。'),
    FE.EFFECT_GROUPS.map((g) => el('div', { class: 'filter-section' },
      el('div', { class: 'filter-label' }, g.label),
      el('div', { class: 'chip-row' }, g.keys.map(([k, label]) =>
        el('button', { class: `chip${sel.has(k) ? ' on' : ''}`, onclick: toggle(k) }, label))))),
    f.effects.length
      ? el('button', { class: 'btn secondary', style: 'margin-top:6px', onclick: () => { f.effects = []; onChange(); } }, '効果の選択をクリア')
      : null);
  det.open = !!f.effOpen;
  return det;
}
/** 選択中の効果（オススメ用の短い表示） */
function selectedEffectsLine() {
  const f = ui.fragFilter;
  if (!f.effects.length) return null;
  return el('p', { class: 'small-note', style: 'margin:2px 0' }, `効果: ${f.effects.map(FE.effectLabel).join(' ＋ ')}`);
}

function renderFrags() {
  const root = $('#frags-view');
  const f = ui.fragFilter;
  if (f.view === 'rec') { renderRecommend(root); return; }
  const rarities = [...new Set(Object.values(state.game.fragments).map((x) => x.rarity).filter(Boolean))];
  const grid = el('div', { class: 'frag-grid' });
  const rerenderGrid = () => {
    const q = f.q.trim();
    const list = Object.values(state.game.fragments)
      .filter((x) => f.showTop || !isTournamentOnly(x))
      .filter((x) => !f.rarity || x.rarity === f.rarity)
      .filter((x) => !q || (x.name || '').includes(q))
      // 所持0にしたフラグメントを一覧で見られるように（§41: これから作る物の確認用）
      .filter((x) => f.owned === '' || (f.owned === 'owned') === (fragCount(x.id) > 0))
      .filter((x) => !f.effects.length || FE.matchesEffects(fragEffectsOf(x), f.effects))
      .sort((a, b) => (f.effects.length
        ? FE.effectsScore(fragEffectsOf(b), f.effects) - FE.effectsScore(fragEffectsOf(a), f.effects)
        : 0) || b.id - a.id);
    grid.replaceChildren(...list.map((x) =>
      fragTile(x, { onclick: () => openFragSheet(String(x.id)) })));
    if (list.length === 0) grid.append(el('p', { class: 'hint' }, '該当なし'));
    countLine.textContent = list.length === total
      ? `全 ${total} 件。タップで詳細・所持数の調整（初期値6枚）。`
      : `表示中 ${list.length} 件（全 ${total} 件中）／ 所持0にしたもの ${zeroCount()} 件。`;
  };
  const total = Object.keys(state.game.fragments).length;
  const zeroCount = () => Object.values(state.game.fragments).filter((x) => fragCount(x.id) === 0).length;
  const countLine = el('p', { class: 'hint' });
  root.replaceChildren(
    fragViewSwitch(),
    countLine,
    el('div', { class: 'filter-row sticky-bar' },
      el('input', { type: 'search', value: f.q, placeholder: 'フラグメント名で検索', oninput: (e) => { f.q = e.target.value; rerenderGrid(); } }),
      el('label', { class: 'check', style: 'margin:0;flex:none' },
        el('input', { type: 'checkbox', checked: !!f.showTop, onchange: (e) => { f.showTop = e.target.checked; rerenderGrid(); } }), '力の大会も表示')),
    el('div', { class: 'chip-row' },
      rarities.map((r) => el('button', {
        class: `chip${f.rarity === r ? ' on' : ''}`,
        onclick: () => { f.rarity = f.rarity === r ? '' : r; renderFrags(); },
      }, RARITY_LABELS[r] || r))),
    el('div', { class: 'chip-row' },
      el('button', {
        class: `chip${f.owned === 'owned' ? ' on' : ''}`,
        onclick: () => { f.owned = f.owned === 'owned' ? '' : 'owned'; renderFrags(); },
      }, '所持しているもの'),
      el('button', {
        class: `chip${f.owned === 'unowned' ? ' on' : ''}`,
        onclick: () => { f.owned = f.owned === 'unowned' ? '' : 'unowned'; renderFrags(); },
      }, `所持0のもの（${zeroCount()}）`)),
    effectFilterPanel(renderFrags),
    grid);
  rerenderGrid();
}

// ---------------------------------------------------------------- オススメフラグメント（§49）
//
// キャラに依存しない「フラグそのものの強さ」。評価は js/frag_rank.js（純粋関数・テスト済み）。
// 重い前計算（実戦の想定・プロファイル・ランキング）はゲームデータごとにキャッシュする。
const recCache = { game: null, all: null, actx: null, rank: new Map() };
function recBase() {
  if (recCache.game !== state.game) {
    recCache.game = state.game;
    recCache.all = null; recCache.actx = null; recCache.rank = new Map();
  }
  if (!recCache.all) {
    recCache.all = Object.values(state.game.fragments)
      .map((f) => ({ frag: f, profile: FR.fragmentProfile(f, state.game.effectMap) }))
      .filter((e) => FR.isStatFragment(e.frag, e.profile));
  }
  if (!recCache.actx) recCache.actx = FR.abilityContextFromData(state.game.characters, state.game.effectMap);
  return recCache;
}
const REC_ASSUME = {
  battle: { label: 'バトル3体だけ', note: 'ゼンカイ枠なし（自身＋他2体のZ・ZENKAIアビ）' },
  full: { label: '育成済み（標準）', note: 'ゼンカイ枠まで（自身＋他5体のZ・ZENKAIアビ）' },
  high: { label: '上位', note: 'ゼンカイ枠までで補正が大きい側（上位25%）' },
};
function recAbilityPct(assume) {
  const a = recBase().actx;
  return { battle: a.battle, full: a.full, high: a.high }[assume] ?? a.full;
}
function recRanking(axis = ui.rec.axis, assume = ui.rec.assume, exclusive = ui.rec.exclusive, noCond = ui.rec.noCond) {
  const { all, actx } = recBase();
  const key = JSON.stringify([axis, assume, exclusive, noCond]);
  if (!recCache.rank.has(key)) {
    const general = all.filter((e) => !FR.isExclusive(e.frag));
    recCache.rank.set(key, FR.rankFragments(exclusive ? all : general, {
      axis, abilityPct: recAbilityPct(assume), boostRatio: actx.boostRatio, partnerEntries: general, noCond,
    }));
  }
  return recCache.rank.get(key);
}
const SHORT_STAT = { hp: '体力', strike_atk: '打撃攻', blast_atk: '射撃攻', strike_def: '打撃防', blast_def: '射撃防' };
/** 基礎あり・基礎なしの内訳（評価に使った最大値・選択肢） */
function recBreakdown(v) {
  const part = (o) => FR.MAIN_STATS.filter((st) => o[st] > 0).map((st) => `${SHORT_STAT[st]}+${fmt(o[st], 1)}`).join(' ');
  const b = part(v.base || {}), n = part(v.nonBase || {});
  return [b ? `基礎あり ${b}` : '', n ? `基礎なし ${n}` : ''].filter(Boolean).join(' ｜ ') || '（この軸に効く効果なし）';
}
/** 選択式スロットの「狙う選択肢」 */
function recChoiceText(profile, choice) {
  return profile.slots.map((s, i) => {
    if (s.options.length < 2) return null;
    const o = s.options[choice?.[i] ?? 0];
    return `${s.label}: ${o.lines.slice(s.fixedCount || 0).map((l) => l.text).join('・')}`;
  }).filter(Boolean).join(' ／ ');
}
function recTag(text, kind = '') {
  return el('span', { class: `rec-tag${kind ? ` ${kind}` : ''}` }, text);
}
/** 1件ぶんのタグ（向き・目減り・化ける・条件・専用・装備数・未所持） */
function recTags(row) {
  const f = row.frag, p = row.profile;
  const totalChars = Object.keys(state.game.characters).length;
  const loss = Math.round((1 - row.retain) * 100);
  return [
    row.build.side ? recTag(row.build.side === 'strike' ? '打撃向け' : '射撃向け') : null,
    recTag(`実戦で目減り −${loss}%`, loss <= 20 ? 'good' : loss >= 50 ? 'dim' : ''),
    row.jump >= 50 && row.buildRank <= 200 ? recTag(`化ける ↑${row.jump}位`, 'hot') : null,
    p.conditional ? recTag(ui.rec.noCond ? '条件つき効果は除外' : '条件達成時', 'warn') : null,
    p.star7 ? recTag('★7で全解放', 'warn') : null,
    FR.isExclusive(f) ? recTag('専用') : recTag(`装備${FR.equipCount(f, totalChars) >= totalChars ? '全キャラ' : `${FR.equipCount(f, totalChars)}体`}`),
    fragCount(f.id) === 0 ? recTag('未所持', 'dim') : null,
  ];
}

function renderRecommend(root) {
  const r = ui.rec;
  const t0 = performance.now();
  const { actx } = recBase();
  const res = recRanking();
  const q = r.q.trim();
  let rows = res.rows
    .filter((x) => !q || (x.frag.name || '').includes(q))
    .filter((x) => r.owned === '' || (r.owned === 'owned') === (fragCount(x.frag.id) > 0))
    .filter((x) => !ui.fragFilter.effects.length || FE.matchesEffects(fragEffectsOf(x.frag), ui.fragFilter.effects));
  if (r.sort === 'solo') rows = [...rows].sort((a, b) => a.soloRank - b.soloRank);
  else if (r.sort === 'jump') rows = rows.filter((x) => x.buildRank <= 200).sort((a, b) => b.jump - a.jump || a.buildRank - b.buildRank);
  else if (r.sort === 'new') {
    const gen = (x) => Number(fragSpeciesOf(x.frag)) || 0;
    rows = [...rows].sort((a, b) => gen(b) - gen(a) || a.buildRank - b.buildRank);
  }
  const shown = rows.slice(0, r.limit);
  const chip = (on, label, onclick) => el('button', { class: `chip${on ? ' on' : ''}`, onclick }, label);
  const set = (k, v) => () => { r[k] = v; r.limit = 60; renderFrags(); };
  const partnerLine = Object.entries(res.partners).map(([a, pp]) =>
    `${FR.AXES[a].label}: ${recBreakdown(pp)}`).join(' ／ ');

  const rowEl = (x) => el('div', { class: 'rec-row', onclick: () => openFragSheet(String(x.frag.id), { fromRec: true }) },
    el('div', { class: 'rec-icon' }, fragTile(x.frag, {})),
    el('div', { class: 'rec-body' },
      el('div', { class: 'rec-name' }, x.frag.name,
        el('span', { class: 'small-note' }, ` ${RARITY_LABELS[x.frag.rarity] || x.frag.rarity} / No.${x.frag.id}`)),
      el('div', { class: 'rec-scores' },
        el('span', { class: 'rec-rank' }, `${x.buildRank}位`),
        el('span', { class: 'rec-build' }, `実戦 +${fmt(x.build.score, 1)}%`),
        el('span', { class: 'rec-solo' }, `単体 +${fmt(x.solo.score, 1)}%（${x.soloRank}位）`)),
      el('div', { class: 'rec-tags' }, recTags(x)),
      el('div', { class: 'small-note' }, recBreakdown(x.build)),
      recChoiceText(x.profile, x.build.choice)
        ? el('div', { class: 'small-note', style: 'color:var(--accent);font-weight:700' }, `狙う選択肢 ${recChoiceText(x.profile, x.build.choice)}`)
        : null));

  root.replaceChildren(...nodes(
    fragViewSwitch(),
    el('div', { class: 'card sub-card' },
      el('h3', {}, 'オススメフラグメント'),
      el('p', { class: 'small-note' },
        'キャラに関係なく「フラグそのものの強さ」を比べます。数値は最終ステ（❸）の伸び率で、値は最大・その軸で最良の選択肢（厳選の目標）です。'
        + 'タップすると厳選チェッカー（実際の個体の評価）と、相性の良いフラグが見られます。'),
      el('details', {},
        el('summary', {}, '「実戦」と「単体」、「化ける」の意味'),
        el('p', { class: 'small-note' },
          `単体 … 素の状態のキャラにこのフラグ1枚だけを付けたときの伸び。`),
        el('p', { class: 'small-note' },
          `実戦 … 育成済みのキャラ（Z・ZENKAIアビの基礎あり補正 +${recAbilityPct(r.assume)}%。最新${actx.sample}体の実データから）に、`
          + '同じ軸の上位フラグ2枚と一緒に付けたときの伸び。'),
        el('p', { class: 'small-note' },
          '基礎ありは ❷（アビリティ・ZENKAI・他のフラグの基礎あり）に足されるだけなので、育つほど目減りします。'
          + '基礎なしは最後に全体へ掛かるので目減りしません。単体では下位でも、実戦で大きく順位を上げるものに「化ける」を付けています。'),
        el('p', { class: 'small-note' }, `実戦の想定（他のフラグ2枚）… ${partnerLine}`),
        el('p', { class: 'small-note' },
          '条件つきの効果は条件達成時（「1人につき」はバトル3体ぶん）で計算します。入手先（超次元共闘など）は参照サイトにデータが無いため絞り込めません。'))),
    el('div', { class: 'chip-row' }, Object.entries(FR.AXES).map(([k, a]) => chip(r.axis === k, a.label, set('axis', k)))),
    el('p', { class: 'small-note', style: 'margin:2px 0 4px' }, FR.AXES[r.axis].note),
    el('div', { class: 'chip-row' },
      el('span', { class: 'small-note', style: 'align-self:center' }, '実戦の想定:'),
      Object.entries(REC_ASSUME).map(([k, a]) => chip(r.assume === k, `${a.label} +${recAbilityPct(k)}%`, set('assume', k)))),
    el('div', { class: 'chip-row' },
      el('span', { class: 'small-note', style: 'align-self:center' }, '並び:'),
      chip(r.sort === 'build', '実戦の強さ', set('sort', 'build')),
      chip(r.sort === 'solo', '単体の強さ', set('sort', 'solo')),
      chip(r.sort === 'jump', '化ける順', set('sort', 'jump')),
      chip(r.sort === 'new', '新しい順', set('sort', 'new'))),
    el('div', { class: 'filter-row sticky-bar' },
      el('input', { type: 'search', value: r.q, placeholder: 'フラグメント名で検索', oninput: (e) => { r.q = e.target.value; r.limit = 60; renderFrags(); } })),
    el('div', { class: 'chip-row' },
      chip(r.owned === 'owned', '所持しているもの', set('owned', r.owned === 'owned' ? '' : 'owned')),
      chip(r.owned === 'unowned', '未所持のもの', set('owned', r.owned === 'unowned' ? '' : 'unowned')),
      chip(r.exclusive, '専用フラグも含める', set('exclusive', !r.exclusive)),
      chip(r.noCond, '条件つきの効果を数えない', set('noCond', !r.noCond))),
    effectFilterPanel(() => { r.limit = 60; renderFrags(); }),
    selectedEffectsLine(),
    el('p', { class: 'hint' }, `${rows.length} 件（${fmt(performance.now() - t0, 0)}ms）`
      + (r.sort === 'jump' ? '。化ける順は実戦200位以内から' : '')),
    el('div', { class: 'rec-list' }, shown.map(rowEl)),
    rows.length > shown.length
      ? el('button', { class: 'btn secondary', onclick: () => { r.limit += 60; renderFrags(); } }, `もっと見る（残り ${rows.length - shown.length} 件）`)
      : null));
}
/** フラグの「種」（覚醒版はベース版と同じ。新しい順の世代として使う） */
function fragSpeciesOf(f) {
  const m = String(f?.icon || '').match(/EqIco_(\d+)\./);
  return m ? m[1] : String(f?.id ?? '');
}

/**
 * フラグ詳細シートの「オススメ評価・厳選チェッカー・相性」（§49）。
 * 厳選チェッカー: 実際の個体（選択肢と値）を入れると、参照サイトと同じ装備ランクと、
 * 実戦での評価（最大個体比・相当順位）を出す。どのスロットで粘るべきかも出す。
 */
function recommendSection(f, open) {
  const { all, actx } = recBase();
  const ent = all.find((e) => String(e.frag.id) === String(f.id));
  if (!ent) return null;
  const axis = ui.rec.axis;
  const res = recRanking(axis, ui.rec.assume, ui.rec.exclusive || FR.isExclusive(f), ui.rec.noCond);
  const row = res.rows.find((x) => String(x.frag.id) === String(f.id));
  if (!row) return null;
  const side = row.build.axis || axis;
  const ctx = res.buildCtxs[side];
  const best = FR.evaluateSet([ent.profile], ctx, side);
  const rolls = FR.maxRoll(ent.profile, best.choice);
  const out = el('div', {});
  const rankOf = (score) => res.rows.filter((x) => x.build.score > score + 1e-9).length + 1;

  // 軸ごとの評価（スコアのみ。順位は選択中の軸）
  const axisTable = el('div', { class: 'rec-axis-table' }, Object.entries(FR.AXES).map(([k, a]) => {
    const sides = k === 'total' ? ['strike_total', 'blast_total'] : [k];
    let v = 0;
    for (const sd of sides) {
      const rr = recRanking(sd, ui.rec.assume, ui.rec.exclusive || FR.isExclusive(f), ui.rec.noCond);
      const xr = rr.rows.find((x) => String(x.frag.id) === String(f.id));
      if (xr && xr.build.score > v) v = xr.build.score;
    }
    return el('div', { class: `rec-axis${k === axis ? ' on' : ''}` },
      el('div', { class: 'small-note' }, a.label), el('b', {}, `+${fmt(v, 1)}%`));
  }));

  const result = el('div', { class: 'rec-check-result' });
  const recompute = () => {
    const rk = FR.equipRank(ent.profile, rolls);
    const v = FR.evaluateSet([ent.profile], ctx, side, [rolls]).score;
    const pct = best.score > 0 ? v / best.score * 100 : 0;
    result.replaceChildren(
      el('div', { class: 'rec-rankbadge' }, el('span', { class: `eqrank r-${rk.rank.replace('+', 'p')}` }, rk.rank), ` スコア ${fmt(rk.score, 1)}`),
      el('div', {}, `実戦（${FR.AXES[side].label}）: +${fmt(v, 1)}%（最大個体の ${fmt(pct, 0)}%）`),
      el('div', {}, `この個体は実戦ランキングで ${rankOf(v)}位相当`,
        el('span', { class: 'small-note' }, `（最大値なら ${row.buildRank}位）`)),
      el('p', { class: 'small-note' }, '装備ランクは全スロットを同じ重みで見ますが、実戦の強さはスロットごとに効き方が違います。'
        + 'ランクが低くても、効くスロットが高ければ実戦では十分なことがあります。'));
  };
  const slotDraws = [];
  const slotBoxes = ent.profile.slots.map((s, si) => {
    const box = el('div', { class: 'rec-slot' });
    const draw = () => {
      const r0 = rolls[si];
      const opt = s.options[r0.opt] || s.options[0];
      box.replaceChildren(
        el('div', { class: 'rec-slot-head' }, el('b', {}, s.label), s.star7 ? el('span', { class: 'small-note' }, '（★7で解放）') : null,
          s.options.length > 1
            ? el('select', {
                style: 'width:auto;display:inline-block;margin:0 0 0 6px;padding:1px 4px;font-size:12px',
                onchange: (e) => {
                  const oi = Number(e.target.value);
                  rolls[si] = { opt: oi, vals: s.options[oi].lines.map((l) => l.max) };
                  draw(); recompute();
                },
              }, s.options.map((o, oi) => el('option', { value: String(oi), selected: oi === r0.opt },
                `選択${oi + 1}: ${o.lines.slice(s.fixedCount || 0).map((l) => l.text).join('・') || '（説明文）'}`)))
            : null),
        ...opt.lines.map((ln, li) => {
          const fixed = ln.min === ln.max;
          const label = el('span', { class: 'small-note' }, `${ln.text} ${fmt(ln.min, 2)}〜${fmt(ln.max, 2)}%${ln.cond ? '（条件）' : ''}`);
          if (fixed) return el('div', { class: 'rec-line' }, label, el('span', {}, ` 固定 ${fmt(ln.max, 2)}%`));
          const num = el('input', {
            type: 'number', min: String(ln.min), max: String(ln.max), step: '0.01', value: String(r0.vals[li]),
            style: 'width:80px;display:inline-block;margin:0 0 0 6px;padding:2px 4px',
            oninput: (e) => {
              const val = Math.min(ln.max, Math.max(ln.min, Number(e.target.value)));
              if (Number.isFinite(val)) { rolls[si].vals[li] = val; range.value = String(val); recompute(); }
            },
          });
          const range = el('input', {
            type: 'range', min: String(ln.min), max: String(ln.max), step: '0.05', value: String(r0.vals[li]),
            style: 'width:100%;margin:2px 0',
            oninput: (e) => { const val = Number(e.target.value); rolls[si].vals[li] = val; num.value = String(val); recompute(); },
          });
          return el('div', { class: 'rec-line' }, label, num, range);
        }));
    };
    slotDraws.push(draw);
    draw();
    return box;
  });
  // 全スロットの値をまとめて最大・中間・最小に（選択肢はそのまま）
  const setAll = (kind) => {
    ent.profile.slots.forEach((s, si) => {
      const o = s.options[rolls[si].opt] || s.options[0];
      rolls[si].vals = o.lines.map((l) => (kind === 'max' ? l.max : kind === 'min' ? l.min : (l.min + l.max) / 2));
    });
    slotDraws.forEach((d) => d());
    recompute();
  };
  const slotsWrap = el('div', {}, slotBoxes);

  const imp = FR.slotImportance(ent.profile, ctx, side);
  const impList = imp.filter((x) => x.minLoss > 0.05 || x.worstOptLoss > 0.05);
  const keySlot = [...imp].sort((a, b) => Math.max(b.minLoss, b.worstOptLoss) - Math.max(a.minLoss, a.worstOptLoss))[0];

  const partners = FR.bestPartners(ent, res.rows.map((x) => ({ frag: x.frag, profile: x.profile })), {
    axis: side, abilityPct: recAbilityPct(ui.rec.assume), boostRatio: actx.boostRatio, partner: res.partners[side], top: 5,
    noCond: ui.rec.noCond,
  });

  out.append(...nodes(
    el('div', { class: 'rec-scores', style: 'margin:4px 0' },
      el('span', { class: 'rec-rank' }, `${row.buildRank}位`),
      el('span', { class: 'rec-build' }, `実戦 +${fmt(row.build.score, 1)}%`),
      el('span', { class: 'rec-solo' }, `単体 +${fmt(row.solo.score, 1)}%（${row.soloRank}位）`)),
    el('div', { class: 'rec-tags' }, recTags(row)),
    el('div', { class: 'small-note' }, `評価軸: ${FR.AXES[axis].label}（オススメ画面で切替）／ ${recBreakdown(row.build)}`),
    axisTable,
    el('h3', {}, '厳選チェッカー'),
    el('p', { class: 'small-note' }, '手に入れた個体の選択肢と値を入れてください（初期値は最大値・最良の選択肢）。'),
    el('div', { class: 'row', style: 'gap:6px;margin-bottom:6px' },
      el('button', { class: 'btn secondary small', onclick: () => setAll('max') }, '全部最大'),
      el('button', { class: 'btn secondary small', onclick: () => setAll('mid') }, '全部中間'),
      el('button', { class: 'btn secondary small', onclick: () => setAll('min') }, '全部最小')),
    slotsWrap,
    result,
    impList.length
      ? el('div', { class: 'card sub-card', style: 'margin-top:6px' },
          el('h3', {}, '粘るべきスロット'),
          impList.map((x) => el('div', { class: 'effline' },
            el('b', {}, x.label), ' ',
            `値が最小だと −${fmt(x.minLoss, 1)}%`,
            x.bestOpt != null ? `、外れの選択肢だと −${fmt(x.worstOptLoss, 1)}%（狙い: 選択${x.bestOpt + 1}）` : '')),
          keySlot && Math.max(keySlot.minLoss, keySlot.worstOptLoss) > 0
            ? el('p', { class: 'small-note' }, `${keySlot.label} の出来が実戦の強さを一番左右します。ほかのスロットは妥協しても影響が小さめです。`)
            : null)
      : el('p', { class: 'small-note' }, 'このフラグは値が固定のため、厳選の必要はありません。'),
    partners.length
      ? el('div', { class: 'card sub-card', style: 'margin-top:6px' },
          el('h3', {}, '相性の良いフラグ（一緒に付ける相手）'),
          el('p', { class: 'small-note' }, '同じキャラに付けられる組み合わせのうち、2枚一緒に付けたときの伸びが大きい順（実戦の想定の上）。'),
          partners.map((pp) => el('div', { class: 'effline', style: 'cursor:pointer', onclick: () => openFragSheet(String(pp.frag.id), { fromRec: true }) },
            el('b', {}, `+${fmt(pp.pair, 1)}%`), ` ${pp.frag.name}`,
            el('span', { class: 'small-note' }, `（このフラグ +${fmt(pp.alone, 1)} ＋ 相手 +${fmt(pp.other, 1)}${pp.synergy > 0.05 ? ` ＋ 掛け算ぶん +${fmt(pp.synergy, 1)}` : ''}）`))))
      : null));
  recompute();
  return el('details', open ? { open: true } : {},
    el('summary', {}, 'オススメ評価・厳選チェッカー'),
    out);
}

/**
 * フラグメント詳細シート。
 * opts.cid / opts.slotIdx 付き（編成の装備スロットから開いた場合）は、
 * 現在のパーティに対する効果条件の達成状況と、変更/外すボタンを表示する。
 */
function openFragSheet(fid, opts = {}) {
  const f = fragDef(fid);
  if (!f) return;
  const body = el('div', {});
  const equippedBy = opts.cid != null ? charDef(opts.cid) : null;

  // 装備者視点の効果（条件達成状況・★によるSLOT解放を反映）
  let equippedView = null;
  if (equippedBy) {
    const my = charMy(opts.cid) || defaultCharMy(equippedBy);
    const members = partyMembers();
    const ctx = battleContexts(members)[String(opts.cid)];
    const r = fragmentStatEffects(f, state.game.effectMap, { stars: my.stars ?? 7, context: ctx });

    // 「なぜこのフラグ？」— 実際に使われる重み・補正での寄与と候補比較
    const ew = effectiveWeightsFor(opts.cid);
    const extAll = currentPartyExt(members);
    const extM = extAll[String(opts.cid)];
    const memberObj = members.find((x) => String(x.character.id) === String(opts.cid)) || { character: equippedBy, my };
    const corrOf = (s) => (extM ? ((extM.z[s] || 0) + (extM.zenkai[s] || 0) + (extM.ll[s] || 0)) : 0);
    const others = memberEquips(opts.cid)
      .filter((x, i) => i !== opts.slotIdx && x).map(fragDef).filter(Boolean);
    const weightedOf = (list) => {
      const d = characterDetail({ member: memberObj, ext: extM, fragmentList: list, effectMap: state.game.effectMap, context: ctx });
      let t = 0;
      for (const [s, w] of Object.entries(ew.weights)) {
        if (w > 0 && d.stats[s]) t += w * d.stats[s].final;
      }
      return t;
    };
    const baseScore = weightedOf(others);
    const ownDelta = weightedOf([...others, f]) - baseScore;

    // 候補トップ10比較（開いたときだけ計算）
    const compareBox = el('div', {});
    let compared = false;
    const compareDetails = el('details', {
      ontoggle: (e) => {
        if (!e.target.open || compared) return;
        compared = true;
        const cands = Object.values(state.game.fragments)
          .filter((x) => canEquip(equippedBy, x))
          .filter((x) => !isTournamentOnly(x))
          .filter((x) => !others.some((o) => String(o.id) === String(x.id) || fragsConflict(o, x)));
        const scored = cands.map((x) => ({ x, d: weightedOf([...others, x]) - baseScore }))
          .sort((a, b) => b.d - a.d);
        const rank = scored.findIndex((s) => String(s.x.id) === String(f.id)) + 1;
        compareBox.replaceChildren(...nodes(
          el('p', { class: 'small-note' },
            `この装備は候補 ${scored.length} 件中 第${rank || '?'}位 の寄与です（他スロットの装備は固定して比較）。`),
          ...scored.slice(0, 10).map((s, i) => el('div', {
            class: 'effline',
            style: String(s.x.id) === String(f.id) ? 'font-weight:900;color:var(--accent)' : '',
          }, `${i + 1}. ${s.x.name.slice(0, 22)} +${fmt0(s.d)}`))));
      },
    }, el('summary', {}, 'このスロットの候補トップ10と比較'), compareBox);

    equippedView = el('div', {},
      el('h3', {}, `${equippedBy.name} に装備中の効果`),
      r.effects.length
        ? el('div', {}, r.effects.map((e2) => {
            // 基礎なし補正は最後に乗算されるため、❷が高いほど額面より価値が大きい（§2-5）。
            // 誤解を防ぐため「基礎あり換算」の目安を添える
            const note = e2.base
              ? '（基礎）'
              : `（基礎なし ≒ 基礎+${fmt(e2.value * (1 + corrOf(e2.stat) / 100), 0)}%相当）`;
            return el('div', { class: 'effline' },
              el('span', { class: 'ultra-cond-ok' }, `✓ ${STAT_LABELS[e2.stat] || e2.text || ''} +${fmt(e2.value, 2)}%`),
              el('span', { class: 'small-note', style: 'margin-left:4px' }, note));
          }))
        : el('p', { class: 'small-note' }, '現在発動中の計算対象効果はありません。'),
      el('div', { class: 'effline' },
        el('span', {}, `評価重み: ${ew.label} ／ この装備の寄与: `),
        el('span', { class: 'ultra-cond-ok', style: 'font-weight:900' }, `+${fmt0(ownDelta)}`),
        el('span', { class: 'small-note' }, '（重み付き最終ステ❸換算）')),
      compareDetails,
      r.conditionalOff.length
        ? el('div', {}, r.conditionalOff.map((c) => el('div', { class: 'effline' },
            el('span', { class: 'ultra-cond-ng' }, `⚠ 条件未達: ${c.cond_raw || ''}${c.text}+${c.value}%`))))
        : null,
      // 3戦目の再選出キャラ（§47）: 上は最初に出る戦の判定。同じフラグのまま別の顔ぶれで戦うので、
      // 戦ごとの条件達成を並べる（フラグは戦ごとに付け替えられない）
      (() => {
        if (ui.party.mode !== 'proud') return null;
        const ts = teamsOfChar(opts.cid);
        if (ts.length < 2) return null;
        const byTeam = battleContextsByTeam(members);
        return el('div', { class: 'card sub-card', style: 'margin-top:6px' },
          el('h3', {}, '戦ごとの条件達成（同じフラグで戦います）'),
          ts.map((t) => {
            const rt = fragmentStatEffects(f, state.game.effectMap, { stars: my.stars ?? 7, context: byTeam[t]?.[String(opts.cid)] });
            return el('div', { class: 'effline' },
              el('span', { class: 'badge ok' }, TEAM_LABELS[t]), ' ',
              rt.conditionalOff.length
                ? el('span', { class: 'ultra-cond-ng' }, `⚠ 未達 ${rt.conditionalOff.length}件（${rt.conditionalOff.map((c) => `${c.text}+${c.value}%`).join(' / ')}）`)
                : el('span', { class: 'ultra-cond-ok' }, '✓ 全条件達成'));
          }));
      })(),
      (r.others || []).length
        ? el('p', { class: 'small-note' }, `計算対象外の効果: ${r.others.join(' / ')}`)
        : null,
      el('div', { class: 'row', style: 'margin-top:8px' },
        el('button', {
          class: 'btn secondary',
          onclick: () => { closeSheet(); openFragPicker(opts.cid, opts.slotIdx); },
        }, '別のフラグに変更'),
        el('button', {
          class: 'btn danger',
          onclick: async () => {
            const arr = memberEquips(opts.cid);
            arr[opts.slotIdx] = null;
            ui.party.equips[String(opts.cid)] = arr;
            await persistMy();
            closeSheet(); renderParty();
          },
        }, '外す')));
  }

  const countRow = el('div', { class: 'row', style: 'align-items:center' });
  const renderCountRow = () => {
    countRow.replaceChildren(
      el('button', {
        class: 'btn secondary', style: 'flex:none;width:52px',
        onclick: async () => { await setFragCount(fid, fragCount(fid) - 1); renderCountRow(); renderFrags(); },
      }, '−'),
      el('div', { style: 'text-align:center;font-size:20px;font-weight:800;color:var(--accent)' }, `所持 ${fragCount(fid)}`),
      el('button', {
        class: 'btn secondary', style: 'flex:none;width:52px',
        onclick: async () => { await setFragCount(fid, fragCount(fid) + 1); renderCountRow(); renderFrags(); },
      }, '＋'));
  };
  renderCountRow();

  const equippableNames = (f.equip_char_ids || []).map((id) => charDef(id)?.name).filter(Boolean);

  body.append(...nodes(
    el('div', { style: 'display:flex;gap:10px;align-items:flex-start' },
      el('div', { style: 'width:74px;flex:none' }, fragTile(f, {})),
      el('div', {},
        el('div', { class: 'item-title' }, f.name),
        el('div', { class: 'item-desc' }, f.rarity_label || RARITY_LABELS[f.rarity] || f.rarity || ''),
        isAwakenedFrag(f) ? el('div', { class: 'item-desc', style: 'color:var(--fr-awakenedgold);font-weight:700' }, '覚醒フラグメント') : null,
        isTournamentOnly(f) ? el('div', { class: 'item-desc', style: 'color:var(--warn)' }, '力の大会専用（通常バトルの最適化からは除外されます）') : null,
        f.condition_text ? el('div', { class: 'item-desc' }, `装備条件: ${f.condition_text}`) : null)),
    equippedView,
    countRow,
    el('h3', {}, '効果（数値は最大値）'),
    Array.isArray(f.slots) && f.slots.length
      ? el('div', {}, fragSlotEffectsView(f, 7))
      : el('div', {}, (f.effects || []).map((e2) => el('div', { class: 'effline' },
          e2.text ? `${e2.text} +${e2.value}%` : `${e2.base ? '基礎' : ''}${STAT_LABELS[e2.stat] || e2.stat} +${e2.value}%`))),
    // オススメ評価・厳選チェッカー・相性（§49）。オススメ画面から開いたときは最初から開く
    (() => {
      try { return recommendSection(f, opts.fromRec === true); }
      catch (e) { console.warn('オススメ評価の計算に失敗:', e); return null; }
    })(),
    (f.equip_char_ids || []).length
      ? el('details', {},
          el('summary', {}, `装備可能キャラ ${f.equip_char_ids.length} 体`),
          el('p', { class: 'small-note' }, equippableNames.slice(0, 40).join(' / ') + (equippableNames.length > 40 ? ' …' : '')))
      : el('p', { class: 'small-note' }, '装備条件なし（全キャラ装備可）')));
  openSheet(f.name, body);
}

// ---------------------------------------------------------------- 計算タブ（v0 検証用）

const VERIFY_CASES = [
  { label: '検算(1)', fragBase: 110, fragNonBase: 0 },
  { label: '検算(2)', fragBase: 60, fragNonBase: 30 },
  { label: '検算(3)', fragBase: 15, fragNonBase: 40 },
];

/**
 * お遊びモード（§40）: 「ゲーム内で最も○○の数値が高くなる組み合わせ」。
 * 全キャラ所持・★14・ZENKAIレベル7・フラグメント無制限という理論値の前提で、
 * キャラ／パーティ5体／フラグメントの組み合わせを概算する。
 * 厳密解は組合せ爆発で不可能なので2段階の近似（theoreticalMax 参照）。
 */
function theoreticalCard() {
  const box = el('div', {});
  const stat = ui.theo?.stat || 'strike_atk';
  if (!ui.theo) ui.theo = { stat };
  const render = () => {
    const r = ui.theo.result;
    box.replaceChildren(...nodes(
      r ? el('div', {},
        el('p', { class: 'small-note' }, r.method),
        r.ranking.slice(0, 10).map((x, i) => el('div', { class: 'item', style: 'margin-bottom:6px' },
          el('div', { class: 'item-title' },
            `${i + 1}位  ${STAT_LABELS[ui.theo.stat]} ${fmt0(x.final)}`),
          el('div', { class: 'item-desc' },
            `${x.character.name}（${x.character.card_no}）／ ❶${fmt0(x.base)} ＋ アビリティ補正 +${Math.round(x.corr)}%`),
          el('div', { class: 'small-note' },
            `パーティ: ${x.party.map((id) => charDef(id)?.name || id).join(' / ')}`),
          el('div', { class: 'small-note' },
            `フラグ: ${x.fragIds.map((id) => fragDef(id)?.name || id).join(' / ')}`)))) : null));
  };
  const run = () => {
    const btn = box.parentElement?.querySelector('#theo-run');
    if (btn) { btn.disabled = true; btn.textContent = '計算中…'; }
    setTimeout(() => {
      try {
        ui.theo.result = theoreticalMax({
          stat: ui.theo.stat,
          characters: Object.values(state.game.characters),
          fragmentsById: state.game.fragments,
          effectMap: state.game.effectMap,
          // 理論値なので全キャラ★14・ZENKAIレベル7・SLOT4解放として扱う
          myOf: () => ({ stars: 14, equip_slots: 4, zenkai_lv: 7 }),
          topN: 12,
        });
        render();
      } catch (e) {
        showMsg('warn', `■ 理論値の計算に失敗しました: ${e.message}`);
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '理論値を計算'; }
      }
    }, 0);
  };
  render();
  return el('div', { class: 'card' },
    el('h3', {}, '🎲 理論値モード（お遊び）'),
    el('p', { class: 'small-note' },
      '「ゲーム内で最も○○の数値が高くなる組み合わせ」を探します。'
      + '全キャラ所持・★14・ZENKAIレベル7・フラグメント所持数無制限という前提の理論値で、'
      + '実際の所持状況は見ていません。'),
    el('div', { class: 'row' },
      el('label', {}, '最大化するステータス',
        el('select', {
          onchange: (e) => { ui.theo.stat = e.target.value; ui.theo.result = null; render(); },
        }, STATS.map((st) => el('option', { value: st, selected: ui.theo.stat === st }, STAT_LABELS[st])))),
      el('button', { id: 'theo-run', class: 'btn', onclick: run }, '理論値を計算')),
    box);
}

function renderCalc() {
  const m = ui.calc;
  const root = $('#calc-form');

  const fillFromChar = () => {
    if (!m.charId) return;
    const def = charDef(m.charId);
    const sb = def ? statBase(def, charMy(m.charId), m.stat) : null;
    if (sb) { m.total = sb.total; m.boost = sb.boost; }
  };

  const charSelect = el('label', {}, 'キャラから合計ステ/ブースト値を読み込む（任意）',
    el('select', {
      onchange: (e) => { m.charId = e.target.value; fillFromChar(); renderCalc(); },
    },
      el('option', { value: '' }, '（手入力）'),
      Object.keys(state.my.characters).filter((id) => charDef(id)).map((id) =>
        el('option', { value: id, selected: m.charId === id }, charDef(id).name))));

  const statSelect = el('label', {}, '対象ステータス',
    el('select', {
      onchange: (e) => { m.stat = e.target.value; fillFromChar(); renderCalc(); },
    }, STATS.map((s) => el('option', { value: s, selected: m.stat === s }, STAT_LABELS[s]))));

  const modeRadio = el('div', { class: 'check' },
    ...['direct', 'frags'].map((mode) => el('label', { class: 'check', style: 'margin-top:0' },
      el('input', {
        type: 'radio', name: 'calc-mode', checked: m.mode === mode,
        onchange: () => { m.mode = mode; renderCalc(); },
      }),
      mode === 'direct' ? '補正値を直接入力' : '所持フラグメントから選択')));

  let fragArea = null;
  if (m.mode === 'direct') {
    fragArea = el('div', { class: 'grid2' },
      labeledNum('フラグメント基礎あり合計 (%)', m, 'fragBase'),
      labeledNum('フラグメント基礎なし合計 (%)', m, 'fragNonBase'));
  } else {
    const def = m.charId ? charDef(m.charId) : null;
    const list = def
      ? Object.values(state.game.fragments).filter((f) => fragCount(f.id) > 0 && canEquip(def, f) && !isTournamentOnly(f))
      : [];
    fragArea = el('div', { class: 'item-list' },
      !def
        ? el('p', { class: 'hint' }, '先に上でキャラを選ぶと、そのキャラが装備できるフラグメントから選択できます。')
        : list.map((f) => el('div', { class: 'item' },
            el('input', {
              type: 'checkbox', checked: !!m.selected[f.id],
              onchange: (e) => { m.selected[f.id] = e.target.checked; },
            }),
            el('div', { class: 'grow' },
              el('div', { class: 'item-title' }, f.name)))),
      def ? el('p', { class: 'small-note' }, '※効果条件付きの効果は、この画面ではパーティ文脈が無いため適用されません（編成タブでは考慮されます）。') : null);
  }

  root.replaceChildren(theoreticalCard(), el('div', { class: 'card' },
    charSelect, statSelect,
    el('div', { class: 'grid2' },
      labeledNum('合計ステ（画面左の数値）', m, 'total'),
      labeledNum('ブースト値（括弧内の数値）', m, 'boost'),
      labeledNum('Zアビ合計 (%)（パーティ6体）', m, 'z'),
      labeledNum('ZENKAIアビ合計 (%)（6体）', m, 'zenkai'),
      labeledNum('LL/出撃Zアビ合計 (%)（バトル3体）', m, 'll')),
    el('h3', {}, 'フラグメント補正'),
    modeRadio, fragArea,
    el('div', { class: 'row' },
      el('button', { class: 'btn', onclick: runCalc }, '計算する'),
      ...VERIFY_CASES.map((c) => el('button', {
        class: 'btn secondary',
        onclick: () => {
          Object.assign(m, {
            total: 273617, boost: 42080, z: 149, zenkai: 0, ll: 30,
            stat: 'strike_atk', mode: 'direct', fragBase: c.fragBase, fragNonBase: c.fragNonBase, charId: '',
          });
          renderCalc(); runCalc();
        },
      }, c.label)))));
}

function runCalc() {
  clearMsgs();
  const m = ui.calc;
  let fragBase = m.fragBase;
  let fragNonBase = m.fragNonBase;
  if (m.mode === 'frags') {
    const selected = Object.keys(m.selected).filter((id) => m.selected[id] && fragDef(id));
    if (!checkRarities(selected)) return;
    const stars = m.charId ? (charMy(m.charId)?.stars ?? 7) : 7;
    const sums = sumFragmentEffects(selected.map(fragDef), state.game.effectMap, { stars });
    fragBase = sums.basePct[m.stat];
    fragNonBase = sums.nonBasePct[m.stat];
    reportUnknown(sums.unknown);
  }
  const r = computeStat({
    total: m.total, boost: m.boost, z: m.z, zenkai: m.zenkai, ll: m.ll,
    fragBase, fragNonBase,
  });
  const mv = marginalValues({ base: r.base, boost: m.boost, corr: r.corr, nonBase: r.nonBase });
  const rows = [
    ['❶ 基本ステータス', fmt0(r.base)],
    ['❷ 基礎ステータス補正', `+${fmt(r.corr)}%`],
    ['❸ 最終ステータス ★', fmt(r.final)],
    ['❹ ブースト倍率', fmt(r.ratio, 5)],
    ['❺ 最終ステータス補正', `+${fmt(r.corr5)}%`],
    ['❻ 合計フラグメント補正', `+${fmt(r.fragTotal)}%`],
  ];
  $('#calc-result').replaceChildren(el('div', { class: 'card' },
    el('h3', {}, `${STAT_LABELS[m.stat]} の計算結果`),
    el('table', {},
      rows.map(([k, v], i) => el('tr', {},
        el('td', {}, k),
        el('td', { class: `num${i === 2 ? ' big' : ''}` }, v)))),
    el('p', { class: 'small-note' },
      `参考: いまの状態での限界価値 … 基礎あり+1% → +${fmt(mv.basePlus1)} / 基礎なし+1% → +${fmt(mv.nonBasePlus1)}`)));
}

// ---------------------------------------------------------------- データタブ

function renderData() {
  const root = $('#data-view');
  let fileInput = null;
  let htmlArea = null;
  const meta = state.game.meta;

  root.replaceChildren(
    el('div', { class: 'card' },
      el('h3', {}, 'ゲームデータ'),
      meta
        ? el('p', { class: 'hint' },
            `キャラ ${meta.characters} 体（詳細 ${meta.characters_detailed}）/ フラグメント ${meta.fragments} 件 / タグ ${meta.tags} 件\n` +
            `最終更新: ${new Date(meta.generated_at).toLocaleString('ja-JP')}`
            + (meta.checked_at ? `　/　最終確認: ${new Date(meta.checked_at).toLocaleString('ja-JP')}` : '')
            + `\n取得元: ${meta.source}`)
        : el('p', { class: 'hint' }, '取り込みメタ情報がありません。'),
      el('p', { class: 'small-note' },
        '新キャラ・新フラグメントは毎日 14:30・15:10・18:00（日本時間）に自動で取り込まれます' +
        '（サーバーの混雑で多少前後することがあります）。' +
        '反映されていないときはアプリを開き直すか、下の「キャッシュを更新」を押してください。')),
    el('div', { class: 'card' },
      el('h3', {}, '所持設定'),
      el('label', { class: 'check' },
        el('input', {
          type: 'checkbox', checked: state.my.own_all !== false,
          onchange: async (e) => {
            state.my.own_all = e.target.checked;
            await persistMy(); renderChars(); renderParty();
          },
        }), '全キャラを所持として扱う（標準）'),
      el('p', { class: 'small-note' },
        'オンのとき全キャラが所持扱いになり、ゼンカイ枠の自動選出も全キャラから選びます。' +
        '未登録キャラは ★7・ソウルブースト最大として計算します（キャラ詳細で個別に調整すると保存されます）。' +
        'オフにすると従来どおり登録したキャラだけが所持になります。')),
    el('div', { class: 'card' },
      el('h3', {}, 'バックアップ（重要）'),
      el('p', { class: 'hint' }, '所持キャラ・所持フラグメント・編成（my_data）はこの端末のブラウザにのみ保存されます。消すと復旧できないため、定期的にエクスポートしてください。'),
      el('div', { class: 'row' },
        el('button', {
          class: 'btn', onclick: async () => {
            const data = await store.exportAll();
            const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
            const a = el('a', {
              href: URL.createObjectURL(blob),
              download: `dbl-fragments-${new Date().toISOString().slice(0, 10)}.json`,
            });
            a.click(); URL.revokeObjectURL(a.href);
          },
        }, 'エクスポート'),
        el('button', { class: 'btn secondary', onclick: () => fileInput.click() }, 'インポート')),
      fileInput = el('input', {
        type: 'file', accept: 'application/json', hidden: true,
        onchange: async (e) => {
          const file = e.target.files[0];
          if (!file) return;
          try {
            const obj = JSON.parse(await file.text());
            await store.importAll(obj);
            await reloadAll();
            showMsg('ok', 'インポートしました');
          } catch (err) {
            showMsg('error', `■ インポートに失敗しました\n${err.message}`);
          }
          e.target.value = '';
        },
      })),
    el('div', { class: 'card' },
      el('h3', {}, 'HTML貼り付け取り込み（予備手段）'),
      el('p', { class: 'hint' }, '参照サイトのキャラ一覧ページのHTMLを貼り付けると、キャラの基本情報とタグ名対応表だけを端末単独で取り込めます（ステータス・アビリティはPCのクローラが必要）。'),
      htmlArea = el('textarea', { placeholder: '<a href="character/738" data-charaname=... のHTMLを貼り付け' }),
      el('button', {
        class: 'btn secondary',
        onclick: async () => {
          const html = htmlArea.value;
          if (!html.trim()) return;
          const { characters, skipped } = parseCharacterListHTML(html);
          const tags = parseTagSelectHTML(html);
          if (characters.length === 0 && Object.keys(tags).length === 0) {
            showMsg('error',
              '■ 取り込みに失敗しました\n貼り付けた内容からキャラ・タグを見つけられませんでした。\n参照先のページ構造が変わった可能性があります。アプリの更新が必要です。\n（前回取り込んだデータで引き続き利用できます）');
            return;
          }
          for (const c of characters) {
            const existing = charDef(c.id) || {};
            state.overrides.characters[String(c.id)] = {
              ...existing,
              id: c.id, card_no: c.card_no || existing.card_no || '',
              name: c.name, element: c.element, rarity: c.rarity,
              zenkai: c.zenkai, lf: c.lf, tags: c.tags,
              stats: existing.stats || zeroStats(),
              soul_max: existing.soul_max || zeroStats(),
            };
          }
          for (const [id, name] of Object.entries(tags)) state.overrides.tags[id] = name;
          await persistOverridesAndReload();
          renderAll();
          showMsg('ok', `取り込みました: キャラ ${characters.length} 体 / タグ名 ${Object.keys(tags).length} 件` +
            (skipped ? `\n⚠ IDを特定できず読み飛ばした行が ${skipped} 件あります` : ''));
          htmlArea.value = '';
        },
      }, '取り込む')),
    el('div', { class: 'card' },
      el('h3', {}, '効果変換表（effect_map）'),
      el('details', {},
        el('summary', {}, `登録済み ${Object.keys(state.game.effectMap.entries || {}).length} 件を表示`),
        el('table', {},
          Object.entries(state.game.effectMap.entries || {}).map(([text, v]) =>
            el('tr', {},
              el('td', {}, text),
              el('td', {}, v.other ? '計算対象外' : (v.stats || [v.stat]).map((s) => STAT_LABELS[s] || s).join('・')),
              el('td', {}, v.other ? '' : (v.base ? '❷に加算' : '乗算'))))))),
    el('div', { class: 'card' },
      el('h3', {}, 'アプリ'),
      el('p', { class: 'small-note' }, `アプリの版: ${APP_VERSION}`),
      el('div', { class: 'row' },
        el('button', {
          class: 'btn secondary',
          onclick: async () => {
            if ('serviceWorker' in navigator) {
              const regs = await navigator.serviceWorker.getRegistrations();
              await Promise.all(regs.map((r) => r.unregister()));
            }
            if (window.caches) {
              const keys = await caches.keys();
              await Promise.all(keys.map((k) => caches.delete(k)));
            }
            location.reload();
          },
        }, 'キャッシュを更新'),
        el('button', {
          class: 'btn danger',
          onclick: async () => {
            if (!confirm('所持キャラ・所持フラグメント・編成をすべて削除します。エクスポートしていない場合は復旧できません。本当に削除しますか？')) return;
            await store.clearAll();
            ui.party = { memberIds: ['', '', '', '', '', ''], equips: {} };
            await reloadAll();
            showMsg('ok', 'すべてのローカルデータを削除しました');
          },
        }, '全データ削除')),
      el('p', { class: 'small-note' },
        'このアプリは仲間内での利用を前提にしています。入力データ（所持・編成）はすべて各自の端末に保存され、外部には送信されません（利用者同士でも共有されません）。画像はデータ取得元サイトから表示時に読み込まれます。')));
}

// ---------------------------------------------------------------- 起動

function renderAll() {
  renderParty();
  renderChars();
  renderFrags();
  renderCalc();
  renderData();
}

async function reloadAll() {
  state.game = await store.loadGameData();
  state.my = await store.loadMyData();
  state.overrides = await store.loadOverrides();
  if (!ui.charFilter) ui.charFilter = defaultCharFilter();
  restorePartyFromMyData();
  renderAll();
}

async function boot() {
  try {
    await reloadAll();
  } catch (e) {
    showMsg('error', `■ 起動に失敗しました\n${e.message}`);
    return;
  }
  for (const err of state.game.errors) {
    showMsg('warn', `■ ゲームデータの一部を読み込めませんでした\n${err}\n（読み込めた範囲で動作します）`);
  }
  document.querySelectorAll('#tabbar button').forEach((b) => {
    b.addEventListener('click', () => switchTab(b.dataset.tab));
  });
  $('#sheet-close').addEventListener('click', closeSheet);
  $('#sheet-backdrop').addEventListener('click', closeSheet);
  switchTab('party');
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    // §57: 新しい版の Service Worker が有効になったら1回だけ読み直す（古い画面のまま残らないように）。
    // 初回インストール（それまで制御されていない）では読み直さない
    const hadController = !!navigator.serviceWorker.controller;
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloading) return;
      reloading = true;
      location.reload();
    });
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => reg.update().catch(() => {}))
      .catch(() => {});
  }
}

boot();
