// オフラインに残せる画面と部品を検証する。静的な配布ファイルと取得した申込・管理データを区別する。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

test("オフラインには指定した静的画面・部品だけを保存する", async () => {
  const listeners = {}, saved = [], origin = "https://fixture.invalid";
  let headers = {}, pending = [];
  const ctx = { URL, Response, self: { location: { origin }, addEventListener(k,f){ listeners[k]=f; } },
    fetch: async () => new Response("fixture", { headers }),
    caches: { open: async () => ({ put: async req => saved.push(req.url) }) } };
  vm.runInNewContext(fs.readFileSync(require.resolve("../public/shared/sw-cache.js"), "utf8"), ctx);
  const load = async path => {
    pending = [];
    listeners.fetch({ request: new Request(origin + path), respondWith(p){pending.push(p);}, waitUntil(p){pending.push(p);} });
    for (const p of pending) await p;
  };
  await load("/admin/");
  await load("/shared/common.js?v=approved");
  await load("/entry/status");
  await load("/ref/?court=1");
  await load("/api/applicant/me");
  headers = { "Cache-Control":"private, no-store" };
  await load("/viewer/");
  assert.deepEqual(saved, [origin + "/admin/", origin + "/shared/common.js?v=approved"]);
});
