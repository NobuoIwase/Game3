// フラグメントの「効果」による絞り込み（DESIGN.md §55）。純粋関数のみ（DOM なし）。
//
// フラグの各行（固定の text+value 行と、条件つき効果の原文 raw 行）を効果キーに分類する。
// 基礎あり／基礎なしは文言が「基礎」で始まるか（§2-1 と同じ判別）で分ける。
// 条件つき効果（raw）も同じキーに入れる（例: 「自身の基礎打撃防御力を…ずつアップ」は基礎あり打撃防御）。

/** 絞り込みの効果キー。group は画面での見出し */
export const EFFECT_GROUPS = [
  {
    label: '基礎あり（❷に加算・育つほど目減り）',
    keys: [
      ['b_hp', '体力'], ['b_strike_atk', '打撃攻撃'], ['b_blast_atk', '射撃攻撃'],
      ['b_strike_def', '打撃防御'], ['b_blast_def', '射撃防御'],
      ['b_critical', 'クリティカル'], ['b_ki', '気力回復速度'],
    ],
  },
  {
    label: '基礎なし（最後に全体へ掛かる）',
    keys: [
      ['n_hp', '体力'], ['n_strike_atk', '打撃攻撃'], ['n_blast_atk', '射撃攻撃'],
      ['n_strike_def', '打撃防御'], ['n_blast_def', '射撃防御'],
    ],
  },
  {
    label: '火力',
    keys: [
      ['dmg', '与ダメージ'], ['dmg_strike', '打撃の与ダメ'], ['dmg_blast', '射撃の与ダメ'],
      ['special', '必殺技ダメージ'], ['ultimate', '究極技ダメージ'],
      ['crit_fx', 'クリティカル発生率・ダメージ'], ['toku', '特攻'],
    ],
  },
  {
    label: '守り・回復',
    keys: [
      ['guard', 'ダメージガード'], ['cut', '被ダメージカット'], ['tokubou', '特防'],
      ['heal_recv', '体力被回復量'], ['heal', '体力回復'], ['ki_fx', '気力回復'],
      ['element', '属性相性不利の無効'],
    ],
  },
  {
    label: 'その他',
    keys: [
      ['draw', 'ドロー'], ['vanish', 'バニシング'], ['unique', 'ユニークゲージ'],
      ['rising', 'ライジング'], ['seal', '封印・禁止'], ['discard', '手札破棄'],
      ['cond', '条件つき効果あり'],
    ],
  },
];
export const EFFECT_LABELS = Object.fromEntries(EFFECT_GROUPS.flatMap((g) => g.keys.map(([k, l]) => [k, l])));
const GROUP_OF = Object.fromEntries(EFFECT_GROUPS.flatMap((g) => g.keys.map(([k]) => [k, g.label])));
/** 基礎あり/基礎なしの見出し付きラベル（選択中の表示用） */
export function effectLabel(key) {
  const g = GROUP_OF[key] || '';
  if (key.startsWith('b_')) return `基礎あり${EFFECT_LABELS[key]}`;
  if (key.startsWith('n_')) return `基礎なし${EFFECT_LABELS[key]}`;
  return EFFECT_LABELS[key] || (g ? key : key);
}

const SIDE = { 打撃: 'strike', 射撃: 'blast' };
const KIND = { 攻撃: 'atk', 防御: 'def' };

/**
 * 文言からステータス効果を取り出す。「打撃・射撃攻撃力」「打撃攻撃・防御力」「打撃攻撃力・射撃防御力」に対応。
 * 「基礎」は直前の「・」でつながった並びにも引き継ぐ（例: 基礎打撃攻撃力・射撃防御力 → 両方基礎あり）。
 * @returns {Array<{stat:string, base:boolean}>}
 */
export function statsInText(text) {
  const t = String(text || '');
  const out = [];
  const re = /(基礎)?(打撃|射撃)(?:・(打撃|射撃))?(攻撃|防御)(?:力)?(?:・(攻撃|防御))?力/g;
  let m, prevEnd = -1, prevBase = false;
  while ((m = re.exec(t))) {
    const base = !!m[1] || (prevBase && m.index === prevEnd + 1 && t[prevEnd] === '・');
    for (const s of [m[2], m[3]].filter(Boolean)) {
      for (const k of [m[4], m[5]].filter(Boolean)) out.push({ stat: `${SIDE[s]}_${KIND[k]}`, base });
    }
    prevEnd = m.index + m[0].length; prevBase = base;
  }
  // 体力（ステータスとしての体力。「体力を〜回復」「体力被回復量」「残り体力」は除く）
  if (/基礎体力(?!被)/.test(t)) out.push({ stat: 'hp', base: true });
  else if (/^体力(最大値)?$|体力最大値|^体力アップ$/.test(t)) out.push({ stat: 'hp', base: false });
  if (/基礎クリティカル/.test(t)) out.push({ stat: 'critical', base: true });
  if (/基礎気力回復/.test(t)) out.push({ stat: 'ki', base: true });
  return out;
}

/** 1行（text または raw）を効果キーの集合にする */
export function lineEffectKeys(line) {
  const isRaw = !line?.text && !!line?.raw;
  const t = String(line?.text || line?.raw || '');
  const keys = new Set();
  if (!t) return keys;
  for (const { stat, base } of statsInText(t)) keys.add(`${base ? 'b' : 'n'}_${stat}`);
  // 火力
  if (/必殺(技)?(与)?ダメージ/.test(t)) keys.add('special');
  if (/究極(技|・覚醒)?(与)?ダメージ/.test(t)) keys.add('ultimate');
  if (/打撃(アーツ)?与ダメージ/.test(t)) keys.add('dmg_strike');
  if (/射撃(アーツ)?与ダメージ/.test(t)) keys.add('dmg_blast');
  if (/(^|[^必殺究極覚醒撃ツ技])与ダメージ/.test(t)) keys.add('dmg');
  if (/クリティカル(発生率|ダメージ)/.test(t)) keys.add('crit_fx');
  if (/特攻[:：]|に対する.*与ダメージ/.test(t)) keys.add('toku');
  // 守り・回復
  if (/ダメージガード/.test(t)) keys.add('guard');
  if (/被ダメージ(を)?(?:[\d.]+[%％])?カット|被ダメージカット/.test(t)) keys.add('cut');
  if (/特防[:：]/.test(t)) keys.add('tokubou');
  if (/(体力)?被回復量/.test(t)) keys.add('heal_recv');
  if (/体力を[^。、]*回復|体力[\d.]+[%％][^。]*回復|体力回復(?!速度)/.test(t)) keys.add('heal');
  if (/気力を[\d.~〜\s]+回復|気力[\d.]+回復|気力回復(?!速度)/.test(t)) keys.add('ki_fx');
  if (/属性相性/.test(t)) keys.add('element');
  // その他
  if (/ドロー/.test(t)) keys.add('draw');
  if (/バニシング/.test(t)) keys.add('vanish');
  if (/ユニーク(ゲージ)?/.test(t)) keys.add('unique');
  if (/ライジング/.test(t)) keys.add('rising');
  if (/封印|禁止/.test(t)) keys.add('seal');
  if (/破棄/.test(t)) keys.add('discard');
  if (isRaw) keys.add('cond');
  return keys;
}

/** 行の効果量（固定行は value、原文は「〜%」の最大値。読めなければ 0） */
export function lineValue(line) {
  if (line?.text) return Number(line.value) || 0;
  const nums = [...String(line?.raw || '').matchAll(/([\d.]+)\s*[%％]/g)].map((m) => Number(m[1])).filter(Number.isFinite);
  return nums.length ? Math.max(...nums) : 0;
}

/**
 * フラグ1枚の効果キー → 最大効果量。
 * 選択式スロットの選択肢もすべて含める（どれかを狙えば付く効果）。
 * @returns {Map<string, number>}
 */
export function fragmentEffects(frag) {
  const out = new Map();
  for (const s of frag?.slots || []) {
    for (const l of s.lines || []) {
      const v = lineValue(l);
      for (const k of lineEffectKeys(l)) out.set(k, Math.max(out.get(k) ?? 0, v));
    }
  }
  return out;
}

/** 選んだ効果をすべて持つか（AND） */
export function matchesEffects(effects, selected) {
  return (selected || []).every((k) => effects.has(k));
}

/** 並べ替え用: 選んだ効果の効果量の合計（大きい順に並べる） */
export function effectsScore(effects, selected) {
  return (selected || []).reduce((s, k) => s + (effects.get(k) || 0), 0);
}
