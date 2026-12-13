const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { once } = require("node:events");
const { createHash } = require("node:crypto");
const vm = require("node:vm");

const loginSource = readFileSync(require.resolve("../public/admin/admin-login"), "utf8");
const appAsset = "/admin/admin-app.js?v=fixture";

function makeLogin() {
  const requests = [];
  const scripts = [];
  let loginDialogs = 0;
  let started = 0;
  const mode = Promise.withResolvers(), session = Promise.withResolvers();
  const context = vm.createContext({
    TT: { api: { async refreshSession() {
      requests.push("session");
      const value = await session.promise;
      this.adminKey = value ? "session" : "";
      return value;
    } } },
    fetch: () => { requests.push("mode"); return mode.promise; },
    document: {
      documentElement: { dataset: {} },
      querySelector: () => null, getElementById: () => null,
      createElement: () => ({}),
      head: { appendChild(script) { scripts.push(script); } },
    },
    location: { hash: "#statistics" },
    window: { addEventListener() {} },
  });
  vm.runInContext(loginSource, context);
  const admin = vm.runInContext("A", context);
  admin.installSessionGuard = () => {};
  admin.showAuthGate = () => {};
  admin.openLogin = () => { loginDialogs++; };
  admin.startAuthenticated = () => { started++; };
  return { admin, mode, session, requests, scripts, loginDialogs: () => loginDialogs, started: () => started };
}

test("モードとセッションを同時に開始し、未認証では運営JSを読まない", async () => {
  const f = makeLogin();
  const boot = f.admin.init([appAsset]);
  assert.deepEqual(f.requests, ["mode", "session"]);
  f.session.resolve(null);
  f.mode.resolve({ json: async () => ({ mode: "entry" }) });
  await boot;
  assert.equal(f.admin.entryOnly, true);
  assert.equal(f.loginDialogs(), 1);
  assert.equal(f.scripts.length, 0);
});

test("認証済みは既存の順序で運営JSをロードし、完了してから画面を開く", async () => {
  const f = makeLogin();
  const assets = ["/shared/player-search.js?v=fixture", appAsset];
  const boot = f.admin.init(assets);
  f.session.resolve({ principal_type: "admin" });
  f.mode.resolve({ json: async () => ({ mode: "entry" }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.scripts.map(script => script.src), assets);
  assert.ok(f.scripts.every(script => script.async === false));
  assert.equal(f.started(), 0);
  f.scripts.forEach(script => script.onload());
  await boot;
  assert.equal(f.started(), 1);
});

test("運営の配布HTMLと版付きJSは、既存のCSPとキャッシュ設定で配信される", async t => {
  process.env.DB_PATH = ":memory:";
  const { app } = require("../server");
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const r = await fetch(base + "/admin");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cache-control"), "no-cache");
  const html = await r.text();
  const inline = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(inline && Buffer.byteLength(inline) < 4096);
  assert.ok(Buffer.byteLength(html) < 150_000);
  const elem = r.headers.get("content-security-policy").split("; ").find(text => text.startsWith("script-src-elem"));
  assert.match(elem, /'self'/);
  assert.ok(elem.includes("'sha256-" + createHash("sha256").update(inline).digest("base64") + "'"));
  for (const name of ["admin-login.js", "admin-app.js"]) {
    const versioned = html.match(/\/admin\/admin-(?:login|app)\.js\?v=[\w.-]+/g).find(src => src.includes(name));
    const asset = await fetch(base + versioned);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get("content-type"), /javascript/);
    assert.match(asset.headers.get("cache-control"), /immutable/);
    new vm.Script(await asset.text());
  }
});
