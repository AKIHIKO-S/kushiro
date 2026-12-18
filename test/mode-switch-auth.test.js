// モードの切替は運営担当者の通常業務。未ログインや観戦専用の端末には開放しない。
process.env.DB_PATH = ":memory:";
delete process.env.KTTA_APP_MODE;
process.env.ADMIN_KEY = "fixture-admin-key";
process.env.OWNER_KEY = "fixture-owner-key";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("fs");
const path = require("path");

const vm = require("node:vm");

test("運営担当者とオーナーに切替ボタンを表示し、観戦専用・未ログインでは隠す", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "public", "admin", "admin-core.js"), "utf8");
  const method = source.slice(source.indexOf(" buildModeSwitch() {"), source.indexOf(" renderModeSwitch() {"));
  const A = { entryOnly: true };
  const h = (tag, attrs, ...children) => ({ tag, attrs, children, append(...nodes) { this.children.push(...nodes); } });
  const build = vm.runInNewContext("({" + method + "}).buildModeSwitch", { A, h });
  assert.equal(build().hidden, true);
  for (const owner of [false, true]) {
    A.session = { kind: "account", owner };
    assert.deepEqual(build().children.map(b => b.children[0]), ["申込集計", "大会運営"]);
  }
  A.appModeLocked = true;
  assert.equal(build().children[1].attrs.disabled, "");
  A.spectatorOnly = true;
  assert.equal(build().hidden, true);
});

test("運営とオーナーどちらでも切替でき、未ログインや無効なキーでは拒否する", async t => {
  const { app } = require("../server");
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(r => server.close(r)));
  const base = "http://127.0.0.1:" + server.address().port;
  const put = (headers) => fetch(base + "/api/app-mode", { method: "PUT", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ mode: "full" }), signal: AbortSignal.timeout(5000) });
  const asAdmin = await put({ "X-Admin-Key": process.env.ADMIN_KEY });
  assert.equal(asAdmin.status, 200);
  assert.equal(asAdmin.headers.get("x-ktta-confirm"), null);
  assert.equal((await put({ "X-Admin-Key": "invalid" })).status, 401);
  const none = await put({});
  assert.ok([401, 403].includes(none.status), "未ログインも不可: " + none.status);
  const asOwner = await put({ "X-Owner-Key": process.env.OWNER_KEY });
  assert.equal(asOwner.status, 200);
  assert.deepEqual(await asOwner.json(), { mode: "full" });
});
