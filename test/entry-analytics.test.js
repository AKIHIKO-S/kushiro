const { test } = require("node:test");
const assert = require("node:assert/strict");
const { runInNewContext } = require("node:vm");
const { once } = require("node:events");
const { ENTRY_ANALYTICS_RELAY, connectEntryAnalytics } = require("../lib/entry-analytics");

for (const protocol of ["ktta_entry_ready", "ktta_entry_ready_v2"]) test(`申込フォームの計測は ${protocol} に対応し入力値を渡さない`, () => {
  const sent = [], handlers = new Map(), inputs = new Map();
  const target = "https://www.kushirotta.jp";
  const frame = { setAttribute:(key,value) => { frame[key]=value; }, contentWindow:{ postMessage:(...args) => sent.push(args) } };
  const window = { addEventListener:(k,f) => handlers.set(k,f), removeEventListener:k => handlers.delete(k) };
  const form = { addEventListener:(k,f) => inputs.set(k,f) };
  const context = { URL, window, form, navigator:{}, relay:ENTRY_ANALYTICS_RELAY, tournamentId:"test-tournament-42",
    document:{ createElement:() => frame, body:{ append() {} } } };
  const init = `(${connectEntryAnalytics.toString()})(relay,form,tournamentId)`;
  const metrics = runInNewContext(init, context);
  assert.equal(frame.sandbox, "allow-scripts allow-same-origin");
  assert.equal(frame.referrerPolicy, "no-referrer");
  inputs.get("input")({ isTrusted:false, target:{ matches:() => true } });
  inputs.get("input")({ isTrusted:true, target:{ matches:() => true, value:"synthetic@example.invalid" } });
  metrics.start();
  const ready = handlers.get("message");
  ready({ origin:target, source:{}, data:protocol });
  assert.deepEqual(sent,[]);
  ready({ origin:target, source:frame.contentWindow, data:protocol });
  if (protocol.endsWith("_v2")) assert.equal(handlers.has("message"), false);
  metrics.complete(); metrics.complete(); metrics.reset(); metrics.start(); metrics.complete();
  const events = ["view","start","complete","start","complete"].map(k => "ktta_entry_" + k);
  const expected = events.map(event => [protocol.endsWith("_v2") ? { event, tournament_id:context.tournamentId } : event,target]);
  assert.deepEqual(JSON.parse(JSON.stringify(sent)),expected);
  context.navigator.globalPrivacyControl = true;
  assert.equal(runInNewContext(init, context), null);
});

test("本番の公開申込のみ計測用フレームを許可し、管理・受付停止には出さない", async t => {
  Object.assign(process.env, { NODE_ENV:"production", DB_PATH:":memory:", KTTA_APP_MODE:"entry",
    PUBLIC_BASE_URL:"https://ktta.kushirotta.jp", ADMIN_KEY:"entry-analytics-test" });
  const db = require("../db");
  const { app } = require("../server");
  const tid = db.createTournament({ name:"合成大会", date:"2099-04-23" }).id;
  db.updateEntrySettings(tid,{ entries_open:1 });
  const server = app.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  // Node の HTTP クライアントで本番 Host を再現し、本番環境には送らない。
  const get = (path, headers={}) => new Promise((resolve,reject) => {
    require("node:http").get(base + path,{ headers:{ Host:"ktta.kushirotta.jp", ...headers } },res => {
      let body = "";
      res.setEncoding("utf8").on("data", chunk => body += chunk).on("end", () => resolve({ body, headers:res.headers }));
    }).on("error",reject);
  });
  const open = await get("/entry/" + tid);
  assert.ok(open.body.includes(ENTRY_ANALYTICS_RELAY));
  assert.match(open.body,/connectEntryAnalytics\([^\n]+TOURNAMENT_ID\)/);
  assert.match(open.headers["content-security-policy"], /frame-src .*https:\/\/www\.kushirotta\.jp/);
  assert.doesNotMatch(open.headers["content-security-policy"], /google/);
  const invite = db.operatorAccounts.issue("fixture-analytics@example.invalid");
  const owner = await db.operatorAccounts.accept(invite.token, "Fixture-pass1", "計測テスト");
  const session = db.operatorAccounts.createSession(owner.id, null, "passkey");
  for (const other of [await get("/entry/status"), await get("/admin/"),
    await get("/entry/" + tid,{Cookie:"ktta_session=" + session.token}), await get("/entry/" + tid,{ Host:"trial.kushirotta.jp" })]) {
    assert.ok(!other.body.includes(ENTRY_ANALYTICS_RELAY));
  }
  db.updateEntrySettings(tid,{ entries_open:0 });
  assert.ok(!(await get("/entry/" + tid)).body.includes(ENTRY_ANALYTICS_RELAY));
});
