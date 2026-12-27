// Service Worker（DESIGN.md §7: オフライン動作）
// 方針: stale-while-revalidate。キャッシュがあれば即返し、裏で更新する。
// game_data の更新を確実に反映したいときは「データ」タブの「キャッシュを更新」を使う。
// §57: 取り直しはブラウザの HTTP キャッシュ（GitHub Pages は max-age=600）を通さない。
// 通すと、新しい版の Service Worker が古いファイルをキャッシュに入れてしまい、何度読み直しても古い画面のままになる。

const CACHE = 'dbl-frag-opt-v58';

const PRECACHE = [
  './',
  './index.html',
  './manifest.json',
  './css/style.css',
  './js/app.js',
  './js/calc.js',
  './js/effects.js',
  './js/optimizer.js',
  './js/store.js',
  './js/parser.js',
  './js/party_rules.js',
  './js/frag_rank.js',
  './js/rarity.js',
  './js/frag_effects.js',
  './js/release_order.js',
  './game_data/characters.json',
  './game_data/fragments.json',
  './game_data/effect_map.json',
  './game_data/tags.json',
  './game_data/config.json',
  './game_data/meta.json',
  './game_data/transform_tags.json',
  './game_data/site_tags.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-180.png',
  './icons/icon-maskable-192.png',
  './icons/icon-maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => cache.addAll(PRECACHE.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  // 同じリポジトリで配信している別アプリ（mhn/ モンハンNow計算）はキャッシュしない
  if (new URL(req.url).pathname.includes('/mhn/')) return;
  event.respondWith(
    caches.open(CACHE).then(async (cache) => {
      const cached = await cache.match(req);
      // navigate のリクエストは init 付きで作り直せないので URL で取り直す（同一オリジンのみ）
      const network = fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' })
        .then((res) => {
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        })
        .catch(() => null);
      return cached || network.then((res) => res || new Response('オフラインのため読み込めません', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      }));
    })
  );
});
