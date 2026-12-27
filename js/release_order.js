// 実装順の並べ替え（DESIGN.md §60）。純粋関数のみ（DOM なし）。
//
// 新しく実装された（ZENKAI覚醒した・専用フラグが付いた）キャラほど、与ダメ・ダメガが
// 最新の環境基準になっていて強い。キャラの実装順の中で「何を新しさとみなすか」を選べるようにする。
//   char   … キャラ自体の実装順（参照サイトの rel）
//   zenkai … ZENKAI覚醒したキャラを覚醒した時点に置いた実装順（参照サイトの relzk）
//   frag   … 専用のユニーク・プラチナ（覚醒版を含む）フラグが実装された日の新しい順

export const RELEASE_MODES = [
  ['char', 'キャラ実装'],
  ['zenkai', 'ZENKAI覚醒込み'],
  ['frag', '専用フラグ実装'],
];

/** 専用フラグとして数えるレアリティ（ユニーク・プラチナ と その覚醒版） */
export const EXCLUSIVE_RARITIES = ['unique', 'platinum', 'awakenedunique', 'awakenedplatinum'];

/**
 * キャラID → そのキャラ専用のユニーク・プラチナフラグ（新しい順）。
 * 専用 = 装備条件にカード番号タグ（60000番台）がある、または装備できるキャラが1体だけ。
 * カード番号タグからキャラへは、キャラ側のタグで引く（ID＋60000 と一致しないキャラがいる）
 * @returns {Map<string, Array<{id:number, name:string, rarity:string, date:number}>>}
 */
export function exclusiveFragIndex(characters, fragments) {
  const byCard = new Map();
  for (const c of Object.values(characters || {})) {
    for (const t of c.tags || []) if (t >= 60000 && t < 70000) {
      if (!byCard.has(t)) byCard.set(t, []);
      byCard.get(t).push(String(c.id));
    }
  }
  const out = new Map();
  const add = (cid, f) => {
    if (!out.has(cid)) out.set(cid, []);
    const list = out.get(cid);
    if (!list.some((x) => x.id === f.id)) list.push({ id: f.id, name: f.name, rarity: f.rarity, date: Number(f.date) || 0 });
  };
  for (const f of Object.values(fragments || {})) {
    if (!EXCLUSIVE_RARITIES.includes(f.rarity)) continue;
    const targets = new Set();
    for (const alt of f.equip_cond || []) for (const tk of alt || []) {
      const t = Number(tk?.tag);
      if (t >= 60000 && t < 70000) for (const cid of byCard.get(t) || []) targets.add(cid);
    }
    if (targets.size === 0 && Array.isArray(f.equip_char_ids) && f.equip_char_ids.length === 1) {
      targets.add(String(f.equip_char_ids[0]));
    }
    for (const cid of targets) add(cid, f);
  }
  for (const list of out.values()) list.sort((a, b) => b.date - a.date || b.id - a.id);
  return out;
}

/** 実装日（YYYYMMDD）を表示用に。記録開始前の日付は「以前」を付ける */
export function formatFragDate(date) {
  const d = Number(date) || 0;
  if (!d) return '日付不明';
  const s = `${Math.floor(d / 10000)}/${String(Math.floor(d / 100) % 100).padStart(2, '0')}/${String(d % 100).padStart(2, '0')}`;
  // 2018-07（サービス開始時）と 2020-11-18（記録開始前のまとめ）は「その日以前」
  return d < 20180800 || d === 20201118 ? `${s}以前` : s;
}

/**
 * 並べ替えの値（大きいほど新しい）。
 * frag モードで専用フラグの無いキャラは -1（降順で最後）。同じ日は呼び出し側でキャラの実装順に並べる
 */
export function releaseValue(def, mode, index) {
  if (mode === 'zenkai') return Number(def.rel_zk ?? def.rel ?? def.id) || 0;
  if (mode === 'frag') {
    const top = index?.get(String(def.id))?.[0];
    return top ? top.date : -1;
  }
  return Number(def.rel ?? def.id) || 0;
}
