const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { once } = require("node:events");
const { createHash } = require("node:crypto");
const vm = require("node:vm");

const loginSource = readFileSync(require.resolve("../public/admin/admin-login"), "utf8");
const appAsset = "/admin/admin-app.js?v=fixture";
const adminKey = "admin-boot-synthetic-key";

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
      createElement: () => ({ remove() { this.removed = true; } }),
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
  Object.assign(process.env, { DB_PATH: ":memory:", ADMIN_KEY: adminKey });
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
  for (const name of ["admin-login.js", "admin-core.js", "admin-app.js"]) {
    const versioned = html.match(/\/admin\/admin-(?:login|core|app)\.js\?v=[\w.-]+/g).find(src => src.includes(name));
    const asset = await fetch(base + versioned);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get("content-type"), /javascript/);
    assert.match(asset.headers.get("cache-control"), /immutable/);
    new vm.Script(await asset.text());
  }
});

test("選手編集と通知表示は全選手取得を待たず、直接リンクは通信エラーから詳細まで復帰する", {
  skip: !process.env.KTTA_PLAYWRIGHT_MODULE,
  timeout: 45000,
}, async t => {
  const { chromium } = require(process.env.KTTA_PLAYWRIGHT_MODULE);
  const { app } = require("../server");
  const db = require("../db");
  const player = db.createPlayer({ name: "架空 検証", team: "検証クラブ", furigana: "かくう けんしょう" });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch({ executablePath: process.env.KTTA_TEST_CHROME });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const loggedIn = await context.request.post(base + "/api/auth/admin/session", {
    data: { key: adminKey, operator: "合成運営" },
  });
  assert.equal(loggedIn.status(), 200);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const roster = Promise.withResolvers(), push = Promise.withResolvers();
  let failRoster = false;
  await page.route(/\/api\/players$/, async route => {
    if (failRoster) return route.fulfill({ status: 503, json: { error: "通信検証" } });
    await roster.promise;
    await route.continue();
  });
  await page.route(/\/api\/admin\/push\/players$/, async route => {
    await push.promise;
    await route.fulfill({ json: { players: [{ id: player.id, devices: 1 }] } });
  });
  await page.goto(base + "/admin/#operations");
  await page.waitForFunction(() => typeof A.editPlayer === "function");
  await page.evaluate(id => {
    const links = O._playerDbLinks({ player1_id: id, player1_name: "架空 検証" });
    links.id = "testPushLinks";
    document.body.append(links);
    void A.editPlayer({ id });
  }, player.id);
  const name = page.locator("#plName");
  await name.waitFor({ timeout: 6000 });
  assert.equal(await name.inputValue(), player.name);
  assert.equal(await page.locator("#plTeamList option").count(), 0);
  const badge = page.locator("#testPushLinks span").filter({ hasText: "通知ON" });
  assert.equal(await badge.isVisible(), false);
  push.resolve();
  await badge.waitFor({ timeout: 6000 });
  roster.resolve();
  await page.locator('#plTeamList option[value="検証クラブ"]').waitFor({ state: "attached", timeout: 6000 });

  failRoster = true;
  await page.goto(base + "/admin/?retry=1#players/" + player.id);
  const retry = page.getByRole("button", { name: "もう一度読み込む" });
  await retry.waitFor({ timeout: 6000 });
  failRoster = false;
  await retry.click();
  await name.waitFor({ timeout: 6000 });
  assert.equal(await name.inputValue(), player.name);
  assert.deepEqual(errors, []);
});

test("受付の画面別にスクリプトを取得し、二重読込を防ぎ、失敗したファイルだけ再試行する", async () => {
  const f=makeLogin();
  const assets=["/admin/entry-statistics.js?v=fixture","/admin/participation.js","/admin/player-ledger.js?v=fixture","/shared/bracket-layout.js",appAsset];
  const boot=f.admin.init(assets);
  f.session.resolve({principal_type:"admin"});
  f.mode.resolve({ json: async () => ({mode:"entry"}) });
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.scripts.map(s=>s.src),[assets[0],assets[1],appAsset]);
  for(const s of f.scripts)s.onload();
  await boot;
  const first=f.admin.loadPage("#players"),second=f.admin.loadPage("#players/example");
  assert.equal(f.scripts.length,4);
  f.scripts.at(-1).onerror();
  assert.ok(f.scripts.at(-1).removed);
  await Promise.all([assert.rejects(first),assert.rejects(second)]);
  const retry=f.admin.loadPage("#players");
  assert.equal(f.scripts.length,5);
  assert.equal(f.scripts.at(-1).src,assets[2]);
  f.scripts.at(-1).onload();
  await retry;
  await f.admin.loadPage("#list");
  assert.equal(f.scripts.length,5);
});

test("起動に必要な複数の通信が止まった時だけタブごとに一度復旧し、招待・入力開始後は再読込しない", () => {
  const html = readFileSync(require.resolve("../public/admin/index.html"), "utf8");
  assert.ok(html.indexOf("<script>") < html.indexOf('rel="stylesheet"'));
  const inline = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  function run({ hash = "#list", storage = new Map(), search = "", hidden = false, offline = false,
    ready = false, loadedStyles = 0, started = false } = {}) {
    let timer, loaded, reloads = 0;
    const note = { hidden: true, querySelector: () => ({}) };
    vm.runInNewContext(inline, {
      document: { hidden, getElementById: () => note,
        querySelectorAll: () => Array.from({ length: 4 }, (_, i) => ({ sheet: i < loadedStyles, addEventListener() {} })) },
      location: { hash, search, reload: () => reloads++ }, navigator: { onLine: !offline },
      sessionStorage: { getItem: key => storage.get(key) || null, setItem: (key, val) => storage.set(key, val) },
      window: { TT: started, addEventListener: (name, fn) => { if (name === "DOMContentLoaded") loaded = fn; } },
      A: { init() {} }, setTimeout: fn => { timer = fn; }, clearTimeout: () => { timer = null; },
    });
    if (ready) loaded();
    timer?.();
    return { reloads, notice: !note.hidden };
  }
  const storage = new Map();
  assert.deepEqual(run({ loadedStyles: 1 }), { reloads: 1, notice: false });
  assert.deepEqual(run({ storage }), { reloads: 1, notice: false });
  assert.deepEqual(run({ storage }), { reloads: 0, notice: true });
  for (const opts of [{ hash: "#operator-invite=test" }, { hash: "#operator-reset=test" }, { hash: "#players" },
    { search: "?from=test" }, { hidden: true }, { offline: true }, { started: true }, { loadedStyles: 3 }, { loadedStyles: 4 }]) {
    assert.deepEqual(run(opts), { reloads: 0, notice: true });
  }
  assert.deepEqual(run({ ready: true }), { reloads: 0, notice: false });
});

test("通信が復旧しない時は手動の再読み込みを表示し、復旧後は大会作成を開ける", {
  skip: !process.env.KTTA_PLAYWRIGHT_MODULE, timeout: 30000,
}, async t => {
  Object.assign(process.env, { DB_PATH: ":memory:", ADMIN_KEY: adminKey, KTTA_APP_MODE: "entry" });
  const { chromium } = require(process.env.KTTA_PLAYWRIGHT_MODULE);
  const { app } = require("../server");
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch({ executablePath: process.env.KTTA_TEST_CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 812 }, isMobile: true, serviceWorkers: "block" });
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  const session = await page.context().request.post(base + "/api/auth/admin/session", {
    data: { key: adminKey, operator: "合成運営" },
  });
  assert.equal(session.status(), 200);
  const gate = Promise.withResolvers();
  let navigations = 0;
  page.on("request", r => { if (r.isNavigationRequest()) navigations++; });
  // テストではタイマーの待ち時間だけを短縮する。
  await page.addInitScript(() => {
    const start = window.setTimeout;
    window.setTimeout = (fn, ms, ...args) => start(fn, ms === 8000 ? 500 : ms, ...args);
  });
  await page.route(/\.(css|js)\?v=/, async route => {
    if (navigations <= 2 && !route.request().url().includes("/shared/site-tokens.css")) {
      await gate.promise;
      return route.abort().catch(() => {});
    }
    return route.continue();
  });
  await page.goto(base + "/admin/#list", { waitUntil: "commit" });
  const retry = page.locator("#bootDelay button");
  await retry.waitFor();
  assert.equal(navigations, 2);
  await retry.click({ noWaitAfter: true });
  gate.resolve();
  const create = page.getByRole("button", { name: "大会をつくる" });
  await create.waitFor();
  assert.equal(navigations, 3);
  assert.equal(await page.locator("script[src*='admin-app']").count(), 0);
  await create.click();
  await page.locator("#tTpl").waitFor();
  assert.equal(await page.locator("script[src*='admin-app']").count(), 1);
  assert.ok(await page.locator("#tTpl option").count() > 1);
  assert.deepEqual(errors, []);
});
