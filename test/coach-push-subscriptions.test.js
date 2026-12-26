// 監督用の通知は本人の端末から登録した購読だけに配信することを検証する。
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const Database = require("better-sqlite3");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-coach-push-"));
Object.assign(process.env, {
  DB_PATH: path.join(dir, "fixture.db"), SNAPSHOT_DIR: path.join(dir, "snapshots"),
  NODE_ENV: "test", KTTA_APP_MODE: "full", PUBLIC_BASE_URL: "",
  VAPID_PUBLIC_KEY: "", VAPID_PRIVATE_KEY: "", PUSH_CONTACT: "mailto:test@example.invalid",
});
const sub = label => ({ endpoint: "https://fcm.googleapis.com/fixture/" + label });
const legacySub = sub("legacy");
const legacy = new Database(process.env.DB_PATH);
legacy.exec(`
  CREATE TABLE coach_accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL, team TEXT DEFAULT '',
    login_code TEXT NOT NULL UNIQUE, player_cap INTEGER DEFAULT 50, active INTEGER DEFAULT 1,
    note TEXT DEFAULT '', created_at TEXT DEFAULT '');
  CREATE TABLE coach_subscriptions (endpoint TEXT PRIMARY KEY, coach_id TEXT NOT NULL,
    subscription_json TEXT NOT NULL, created_at TEXT DEFAULT '',
    FOREIGN KEY (coach_id) REFERENCES coach_accounts(id) ON DELETE CASCADE);
  INSERT INTO coach_accounts (id,name,team,login_code) VALUES ('fixture-old','架空監督','合成チーム','fixtureold');
`);
legacy.prepare("INSERT INTO coach_subscriptions (endpoint,coach_id,subscription_json) VALUES (?,'fixture-old',?)")
  .run(legacySub.endpoint, JSON.stringify(legacySub));
legacy.close();

const db = require("../db");
let server, base;
before(async () => {
  server = require("../server").app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

function team(t) {
  const coach = db.createCoachAccount({ name: "架空監督", team: "合成チーム" });
  const member = db.addCoachMember(coach.id, { name: "架空顧問" }).member;
  t.after(() => db.deleteCoachAccount(coach.id));
  return { coach, member };
}
function roster(coach) {
  const player = db.createPlayer({ name: "架空選手", team: coach.team });
  assert.equal(db.addCoachPlayer(coach.id, player.id).ok, true);
  return player.id;
}
function save(coach, member, label) {
  const subscription = sub(label);
  assert.equal(db.saveCoachSubscription(coach.id, member?.id ?? null, subscription).ok, true);
  return subscription;
}
function destinations(playerId, ...expected) {
  const endpoints = rows => rows.map(r => r.endpoint).sort();
  assert.deepEqual(endpoints(db.getAllCoachSubscriptions()), endpoints(expected));
  assert.deepEqual(endpoints(db.getCoachSubscriptionsForPlayer(playerId)), endpoints(expected));
}
async function post(route, data, cookie) {
  return fetch(base + route, { method: "POST", headers: {
    "Content-Type": "application/json", Origin: base, ...(cookie ? { Cookie: cookie } : {}),
  }, body: JSON.stringify(data) });
}
async function login(account) {
  const r = await post("/api/auth/coach/session", { code: account.login_code });
  assert.equal(r.status, 200);
  return r.headers.get("set-cookie").split(";")[0];
}

test("旧形式の購読は両配送から除外し、顧問本人の再登録後にだけ配送する", t => {
  const coach = db.getCoachAccount("fixture-old");
  t.after(() => db.deleteCoachAccount(coach.id));
  const member = db.addCoachMember(coach.id, { name: "架空顧問" }).member;
  const player = roster(coach);
  destinations(player);
  assert.equal(db.saveCoachSubscription(coach.id, member.id, legacySub).ok, true);
  destinations(player, legacySub);
  db.deleteCoachMember(member.id);
  destinations(player);
});

test("コード変更は本人の全端末だけを失効させ、同じコードの保存では失効しない", t => {
  const { coach, member } = team(t);
  const peer = db.addCoachMember(coach.id, { name: "架空の別顧問" }).member;
  const player = roster(coach), main = save(coach, null, "main"), keep = save(coach, peer, "peer");
  const a = save(coach, member, "member-a"), b = save(coach, member, "member-b");
  db.setCoachMemberCode(member.id, member.login_code);
  destinations(player, main, keep, a, b);
  db.regenerateCoachCode(coach.id);
  destinations(player, keep, a, b);
  save(coach, null, "main");
  db.regenerateCoachMemberCode(member.id);
  destinations(player, main, keep);
});

test("停止後に再開しても元の購読は戻らず、チーム削除はそのチームだけを対象にする", t => {
  const { coach, member } = team(t), other = team(t);
  const player = roster(coach), main = save(coach, null, "head");
  save(coach, member, "advisor");
  db.updateCoachMember(member.id, { active: false });
  db.updateCoachMember(member.id, { active: true });
  destinations(player, main);
  save(coach, member, "advisor");
  const independent = save(other.coach, other.member, "independent");
  db.updateCoachAccount(coach.id, { active: false });
  db.updateCoachAccount(coach.id, { active: true });
  assert.deepEqual(db.getCoachSubscriptionsForPlayer(player), []);
  assert.deepEqual(db.getAllCoachSubscriptions().map(r => r.endpoint), [independent.endpoint]);
  save(coach, null, "head");
  save(coach, member, "advisor");
  assert.equal(db.getCoachSubscriptionsForPlayer(player).length, 2);
  db.deleteCoachAccount(coach.id);
  assert.deepEqual(db.getAllCoachSubscriptions().map(r => r.endpoint), [independent.endpoint]);
});

test("名簿登録後に担当所属が変わると選手別通知だけが配送対象から外れる", t => {
  const { coach, member } = team(t), player = roster(coach);
  const device = save(coach, member, "transfer");
  destinations(player, device);
  db.updateCoachAccount(coach.id, { team: "別の合成チーム" });
  assert.deepEqual(db.getCoachRoster(coach.id), []);
  assert.deepEqual(db.getCoachSubscriptionsForPlayer(player), []);
  assert.deepEqual(db.getAllCoachSubscriptions().map(r => r.endpoint), [device.endpoint]);
});

test("正規ログインした監督と顧問の登録・解除を本人ごとに扱う", async t => {
  const { coach, member } = team(t), player = roster(coach);
  const mainCookie = await login(coach), memberCookie = await login(member);
  const main = sub("http-main"), advisor = sub("http-member");
  for (const [cookie, subscription] of [[mainCookie, main], [memberCookie, advisor]]) {
    assert.equal((await post("/api/coach/push/subscribe", { subscription }, cookie)).status, 200);
  }
  destinations(player, main, advisor);
  assert.ok(db.saveCoachSubscription(coach.id, member.id, main).error);
  db.deleteCoachSubscription(coach.id, null, advisor.endpoint);
  destinations(player, main, advisor);
  assert.equal((await post("/api/coach/push/unsubscribe", { endpoint: advisor.endpoint }, memberCookie)).status, 200);
  destinations(player, main);
  assert.equal((await post("/api/coach/push/unsubscribe", { endpoint: main.endpoint }, mainCookie)).status, 200);
  destinations(player);
});

test("配送中に再登録した端末を残し、失効応答に一致する購読だけを削除する", async t => {
  const { coach, member } = team(t), player = roster(coach);
  const renewed = save(coach, member, "renew"), gone = save(coach, member, "gone"), keep = save(coach, null, "keep");
  const attempts = [];
  t.mock.method(require("../lib/push-client"), "sendNotification", async subscription => {
    attempts.push(subscription.endpoint);
    if (subscription.endpoint === renewed.endpoint) {
      save(coach, member, "renew");
      throw Object.assign(new Error("合成の失効応答"), { statusCode: 410 });
    }
    if (subscription.endpoint === gone.endpoint) throw Object.assign(new Error("合成の失効応答"), { statusCode: 404 });
  });
  const admin = db.createAuthSession({ principal_type: "admin", principal_id: "fixture-admin" });
  const r = await post("/api/admin/coach-announcements", { body: "合成通知", push: true }, "ktta_session=" + admin.token);
  assert.equal(r.status, 201);
  assert.equal((await r.json()).pushed, 1);
  assert.deepEqual(attempts.sort(), [renewed.endpoint, gone.endpoint, keep.endpoint].sort());
  destinations(player, renewed, keep);
});
