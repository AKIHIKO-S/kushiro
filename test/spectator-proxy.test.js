// 観戦試演への転送を検証する。対象のホストと接続条件がそろう場合だけ専用環境に送る。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const load = () => import("../deploy/spectator-trial/proxy.mjs");
const host = "ktta-platform-trial.sakusaku-pate.workers.dev";
const env = { TRIAL_HOST: host, TRIAL_GATEWAY_KEY: "synthetic-gateway" };
function request(path, country = "JP", opts) {
  const r = new Request("https://" + host + path, opts);
  Object.defineProperty(r, "cf", { value: { country } });
  return r;
}
test("専用ホスト・国内・転送鍵が揃わない場合は転送しない", async t => {
  const { default: proxy } = await load();
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("転送されてはいけない"); });
  for (const country of ["US", "", null]) assert.equal((await proxy.fetch(request("/", country), env)).status, 403);
  assert.equal((await proxy.fetch(new Request("https://" + host + "/"), env)).status, 403);
  assert.equal((await proxy.fetch(request("/"), { ...env, TRIAL_HOST: "other.invalid" })).status, 403);
  assert.equal((await proxy.fetch(request("/"), { TRIAL_HOST: host })).status, 503);
  assert.equal(fetch.mock.callCount(), 0);
});
test("APIとSSEを専用経路に転送し、転送先へ鍵を付けるが応答や外部リダイレクトへ漏らさない", async t => {
  const { default: proxy } = await load();
  const send = t.mock.method(globalThis, "fetch", async (r, opts) => {
    assert.equal(r.url, "https://ktta.kushirotta.jp/__ktta_spectator_trial/api/auth/admin/session");
    assert.equal(r.headers.get("X-KTTA-Trial-Gateway"), env.TRIAL_GATEWAY_KEY);
    assert.equal(opts.redirect, "manual");
    assert.equal(await r.text(), "synthetic-body");
    return new Response("ok", { headers: { "Set-Cookie": "ktta_session=synthetic; Path=/; HttpOnly; Secure; SameSite=Strict" } });
  });
  const r = await proxy.fetch(request("/api/auth/admin/session", "JP", { method: "POST", body: "synthetic-body" }), env);
  assert.equal(r.headers.get("X-KTTA-Trial-Gateway"), null);
  assert.match(r.headers.get("Set-Cookie"), /synthetic/);
  assert.equal(r.headers.get("Cache-Control"), "no-store");
  assert.match(r.headers.get("X-Robots-Tag"), /noindex/);
  assert.equal(await r.text(), "ok");
  send.mock.restore();
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 302, headers: { Location: "https://outside.example.invalid" } }));
  assert.equal((await proxy.fetch(request("/"), env)).status, 502);
});
test("符号化したスラッシュや二重符号化で本番APIへ抜けるアドレスを拒否する", async t => {
  const { default: proxy } = await load();
  const send = t.mock.method(globalThis, "fetch", () => { throw new Error("転送されてはいけない"); });
  for (const path of ["/%2f..%2fapi/players", "/%252e%252e/api/players", "/a%5cb"]) {
    assert.equal((await proxy.fetch(request(path), env)).status, 400);
  }
  assert.equal(send.mock.callCount(), 0);
});

test("観戦の更新通知を完了待ちせずストリームのまま渡す", async t => {
  const { default: proxy } = await load();
  let controller;
  const body = new ReadableStream({ start(c) { controller = c; } });
  t.mock.method(globalThis, "fetch", async () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
  const response = await proxy.fetch(request("/api/public/tournaments/t1/ops-stream"), env);
  const reader = response.body.getReader();
  controller.enqueue(new TextEncoder().encode('data: {"type":"ops"}\n\n'));
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'data: {"type":"ops"}\n\n');
  assert.match(response.headers.get("Content-Type"), /text\/event-stream/);
  controller.close();
  assert.equal((await reader.read()).done, true);
});
