const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");

process.env.NODE_ENV = "production";
process.env.DB_PATH = ":memory:";
process.env.KTTA_APP_MODE = "entry";
process.env.ADMIN_KEY = "synthetic-proxy-rate-limit";
process.env.TURNSTILE_SECRET = "";
process.env.SMTP_USER = "";
process.env.SMTP_PASS = "";
process.env.PUBLIC_BASE_URL = "";
process.env.GEO_ALLOW_COUNTRIES = "";
process.env.GEO_REQUIRE_COUNTRY_HEADER = "";
delete process.env.TRUST_PROXY;

// requireで本番サーバーを自動起動せず、外部配送の入口も閉じる。
mock.method(require("../mailer"), "isEnabled", () => false);
mock.method(require("../lib/sheets-backup"), "create", () => ({ enabled: false, append() { assert.fail("外部配送は禁止"); } }));
const nativeFetch = global.fetch;
let externalCalls = 0;
mock.method(global, "fetch", (input, init) => {
  const url = new URL(String(input));
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
    externalCalls++;
    throw new Error("外部HTTP通信は禁止");
  }
  return nativeFetch(input, init);
});
const db = require("../db");
const { app } = require("../server");

test("本番の未指定proxyはloopbackで、偽XFFを回しても同じ実IPの120回上限と照合別枠を維持する", async t => {
  t.after(() => mock.restoreAll());
  assert.equal(app.get("trust proxy"), "loopback");
  const actualClient = "203.0.113.44", observed = [];
  const ip = Object.getOwnPropertyDescriptor(require("express").request, "ip").get;
  Object.defineProperty(app.request, "ip", { configurable: true, get() {
    const actual = ip.call(this);
    observed.push({ actual, forwarded: this.get("X-Forwarded-For"), remote: this.socket.remoteAddress });
    return actual;
  } });
  t.after(() => { delete app.request.ip; });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const base = "http://127.0.0.1:" + server.address().port;
  const tournament = db.createTournament({ name: "合成proxy検証", date: "2099-05-04" });
  db.updateEntrySettings(tournament.id, { entries_open: 1,
    event_config: [{ name: "男子シングルス", type: "singles", fee: 0 }] });
  const path = `/api/public/tournaments/${tournament.id}/submit-team-entry`;
  async function post(n, review, body = { receipt_key: "invalid-" + n }) {
    // nginxのproxy_add_x_forwarded_forは、自己申告値の右にreal_ip後の接続元を追加する。
    const fakeClient = "198.51.100." + n;
    const response = await fetch(base + path + (review ? "?review=" + review : ""), {
      method: "POST", headers: { "Content-Type": "application/json", Origin: base,
        "X-Op-Id": "synthetic-proxy-" + n, "X-Forwarded-For": fakeClient + ", " + actualClient },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }
  for (let n = 1; n <= 120; n++) {
    const result = await post(n);
    assert.equal(result.status, 400, JSON.stringify(result.body));
  }
  for (let n = 121; n <= 130; n++) {
    const result = await post(n);
    assert.equal(result.status, 429, "左側XFFの変更で枠を増やせない");
    assert.equal(result.body.code, "entry_rate_limited");
    assert.equal(result.headers.get("Cache-Control"), "no-store");
    assert.equal(Number(result.headers.get("Retry-After")), result.body.retry_after_seconds);
    assert.ok(result.body.retry_after_seconds >= 1 && result.body.retry_after_seconds <= 60);
  }
  const receipt = await post(131, "receipt", { receipt_key: "a".repeat(64) });
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
  assert.deepEqual(receipt.body, { receipt_state: "not_found" });
  assert.equal((await post(132)).status, 429, "照合後も受付の同一IP枠は回復しない");
  assert.ok(observed.length >= 132);
  assert.ok(observed.every(row => row.actual === actualClient));
  assert.ok(observed.every(row => row.remote === "127.0.0.1" && row.forwarded.endsWith(", " + actualClient)));
  assert.ok(new Set(observed.map(row => row.forwarded)).size >= 132);
  assert.equal(db.getEntryDesk(tournament.id).totals.entries, 0);

  // 負の対照。旧既定のtrueでは左側を信用してしまい、同じ実IPでも新しい枠になる。
  // 明示的な広いtrust設定をアプリが強制変更する仕様にはしない。
  app.set("trust proxy", true);
  try {
    assert.equal((await post(133)).status, 400);
    assert.equal(observed.at(-1).actual, "198.51.100.133");
  } finally { app.set("trust proxy", "loopback"); }
  assert.equal(externalCalls, 0);
});
