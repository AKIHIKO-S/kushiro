// 管理画面のログイン切れ(401)の扱い。ブラウザは使わず、fetch と localStorage を差し替えて確かめる。
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const read = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
const guardSrc = read("public/admin/session-guard.js");

function setup({ session = { authenticated: false }, status = 401, loggedIn = true } = {}) {
  const calls = { session: 0, expired: [] };
  const reply = (code, body) => new Response(JSON.stringify(body), { status: code });
  const win = {
    location: { href: "https://example.test/admin/#desk/t1", origin: "https://example.test" },
    Response,
    fetch: async (url) => {
      if (String(url) === "/api/auth/session") { calls.session++; return reply(200, session); }
      return reply(status, { error: "管理キーが必要です" });
    },
  };
  const ctx = { URL };
  vm.createContext(ctx);
  vm.runInContext(guardSrc, ctx);
  const api = { adminKey: loggedIn ? "session" : "" };
  const guard = ctx.AdminSessionGuard.create({ win, api, onExpired: (m, again) => calls.expired.push({ m, again: !!again }) }).install();
  return { win, api, guard, calls };
}

test("セッション切れの 401 はログイン画面を1回だけ出し、内部向けの文言を出さない", async () => {
  const { win, api, calls } = setup();
  const rs = await Promise.all([win.fetch("/api/tournaments"), win.fetch("/api/players"), win.fetch("/api/entries")]);
  assert.strictEqual(calls.expired.length, 1);
  assert.strictEqual(calls.session, 1, "確認の問い合わせは1回(繰り返さない)");
  assert.strictEqual(api.adminKey, "");
  for (const r of rs) {
    assert.strictEqual(r.status, 401, "応答コードは変えない");
    assert.match((await r.json()).error, /ログインの有効期限が切れました/);
  }
  await win.fetch("/api/players");
  assert.strictEqual(calls.expired.length, 2);
  assert.strictEqual(calls.expired[1].again, true, "2回目以降は「出し直し」の扱い");
  assert.strictEqual(calls.session, 1);
});

test("ログインが続いているのに返る 401(オーナーの鍵が要る等)では出さない", async () => {
  const { win, calls } = setup({ session: { authenticated: true, principal_type: "admin" } });
  const r = await win.fetch("/api/owner/verify");
  assert.strictEqual(calls.expired.length, 0);
  assert.strictEqual(r.status, 401);
});

test("公開・申込者・監督・審判・鍵の入力の API と、403 では出さない", async () => {
  const a = setup();
  for (const u of ["/api/auth/owner/session", "/api/auth/admin/password", "/api/public/x", "/api/applicant/edit-view", "/api/coach/me", "/api/referee/x", "https://other.test/api/players"]) {
    await a.win.fetch(u);
  }
  assert.strictEqual(a.calls.expired.length, 0);
  assert.strictEqual(a.calls.session, 0);
  const b = setup({ status: 403 });
  await b.win.fetch("/api/players");
  assert.strictEqual(b.calls.session, 0);
});

test("もともと未ログインなら画面は変えず、文言だけ差し替える", async () => {
  const { win, calls } = setup({ loggedIn: false });
  const r = await win.fetch("/api/players");
  assert.strictEqual(calls.expired.length, 0);
  assert.match((await r.json()).error, /ログインし直してください/);
});

test("監督・審判・公開の画面は、この仕組みを読み込まない", () => {
  for (const p of ["public/viewer/index.html", "public/viewer/live/index.html", "entry_form.js"]) assert.doesNotMatch(read(p), /session-guard/);
  assert.match(read("public/admin/index.html"), /\/admin\/session-guard\.js\?v=/);
});

// ── 送信待ち(opSend) ──
function loadCommon(statusOf, bodyOf=()=> '{"ok":true}') {
  const store = {};
  const ctx = {
    console: { warn() {}, log() {}, error() {} }, URL,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
    fetch: async () => new Response(bodyOf(), { status: statusOf() }),
    crypto: { randomUUID: () => "op-" + Math.random() },
  };
  ctx.globalThis = ctx;
  // 画面の部品は動かさず、api の定義(送信待ちを含む)だけを取り出して読み込む
  const src = read("public/shared/common.js");
  const from = src.indexOf("// ── APIクライアント ──"), to = src.indexOf("// ── アプリ本体のオフラインキャッシュ");
  assert.ok(from > 0 && to > from);
  vm.createContext(ctx);
  vm.runInContext(src.slice(from, to) + "\nglobalThis.api = api;", ctx);
  return { api: ctx.api, queue: () => JSON.parse(store.tt_op_queue_v1 || "[]") };
}

test("管理画面の操作は、401 でも送信待ちから消えず、ログイン後に送れる", async () => {
  let status = 401;
  const { api, queue } = loadCommon(() => status);
  api.keepOn401 = true;
  const r = await api.opSend("POST", "/api/matches/m1/finish", { a: 1 });
  assert.strictEqual(r.queued, true);
  await api.flushQueue();
  assert.strictEqual(queue().length, 1, "401 のままでも残る");
  api.keepOn401 = false;   // 別の画面(閲覧画面など)が同じ待ち行列を送っても消さない
  await api.flushQueue();
  assert.strictEqual(queue().length, 1);
  status = 200;
  await api.flushQueue();
  assert.strictEqual(queue().length, 0);
});

test("管理画面以外の 401 は、これまでどおり再送しない", async () => {
  const { api, queue } = loadCommon(() => 401);
  const r = await api.opSend("POST", "/api/matches/m1/finish", {});
  assert.ok(!r.queued);
  assert.strictEqual(queue().length, 0);
});

test("会場の混雑・一時障害・途中切断では操作番号を変えずに送信待ちを維持する",async()=>{
  let status=408;
  const {api,queue}=loadCommon(()=>status);
  const r=await api.opSend("POST","/api/matches/m1/call",{table_no:2});
  assert.ok(r.queued);
  for (status of [408,425,429,502,503,504]) {
    await api.flushQueue();
    assert.deepEqual(queue().map(x=>x.op_id),[r.op_id]);
  }
  status=200;
  await api.flushQueue();
  assert.equal(queue().length,0);
});

test("会場Wi-Fiの接続画面や欠けた応答を成功扱いせず、再送後だけ保留を解除する",async()=>{
  let body="<html>会場のWi-Fiに接続してください</html>";
  const {api,queue}=loadCommon(()=>200,()=>body);
  const r=await api.opSend("POST","/api/matches/m1/finish",{winner_slot:1});
  assert.ok(r.queued);
  for (body of ["","{","{}","null","[]"]) {
    await api.flushQueue();
    assert.deepEqual(queue().map(x=>x.op_id),[r.op_id]);
  }
  body='{"id":"m1"}';
  await api.flushQueue();
  assert.equal(queue().length,0);
});
