// KTTA アプリ本体のオフラインキャッシュ (network-first)。
// ・オンライン時は常にネットワークの最新を返す → 新コード即反映・古コード固着なし
//   (過去の「確定ボタン無反応」事故は cache-first/ヒューリスティックキャッシュ由来。network-first で回避)。
// ・オフライン/本部サーバ不達時のみキャッシュへフォールバックし、リロードでも画面が出る(会場WiFi断対策)。
// importScripts で /sw.js(scope "/") と /viewer/sw.js(scope "/viewer/", push 併用) から読み込む。
var KTTA_SHELL_CACHE = "ktta-shell-v2";

// ヒットの有無を調べる前に、データ・認証付きURLを対象から外す。
function isShellUrl(url) {
  if (!url.search && /^\/(?:admin|viewer(?:\/live)?|ref)(?:\/index\.html|\/)?$/.test(url.pathname)) return true;
  return /^(?:|\?v=[a-zA-Z0-9._-]+)$/.test(url.search) &&
    /^\/(?:shared|admin|viewer|ref)\/(?:[\w-]+\/)*[\w.-]+\.(?:css|js|woff2?|png|webp|svg|ico)$/.test(url.pathname);
}

self.addEventListener("install", function () { self.skipWaiting(); });

self.addEventListener("activate", function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) {
        return k.indexOf("ktta-shell-") === 0 && k !== KTTA_SHELL_CACHE;   // 旧世代キャッシュを掃除
      }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("fetch", function (e) {
  var req = e.request;
  if (req.method !== "GET") return;
  var url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (url.origin !== self.location.origin) return;       // 同一オリジンのみ
  if (!isShellUrl(url) || req.headers.has("Authorization") || req.cache === "no-store") return;
  e.respondWith(
    fetch(req).then(function (res) {
      if (res && res.status === 200 && !res.redirected &&
          !/\b(?:private|no-store)\b/i.test(res.headers.get("Cache-Control") || "")) {
        var copy = res.clone();
        e.waitUntil(caches.open(KTTA_SHELL_CACHE).then(function (c) { return c.put(req, copy); }).catch(function () {}));
      }
      return res;
    }).catch(function () {                                // ネット不達 → キャッシュへフォールバック
      return caches.open(KTTA_SHELL_CACHE).then(function (c) { return c.match(req); })
        .then(function (r) { return r || Response.error(); });
    })
  );
});
