// 正規に発行した架空チームのセッションだけで状態を確認する。停止後に業務操作は試さない。
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
process.env.DB_PATH = ":memory:";
process.env.KTTA_APP_MODE = "full";
process.env.NODE_ENV = "test";
process.env.OWNER_KEY = "";
const db = require("../db");
const session = (type, id, scope) => db.createAuthSession({ principal_type: type, principal_id: id, scope }).token;
let server, base, oldOwner, admin;
before(async () => {
  oldOwner = session("owner", "fixture-owner");
  admin = session("admin", "fixture-admin");
  const { app } = require("../server");
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = "http://127.0.0.1:" + server.address().port;
});
after(() => server && new Promise(resolve => server.close(resolve)));

function team() {
  const coach = db.createCoachAccount({ name: "架空監督", team: "架空チーム" });
  const member = db.addCoachMember(coach.id, { name: "架空顧問" }).member;
  return { coach, member };
}
async function login(account, route = "/api/auth/coach/session") {
  const r = await fetch(base + route, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: account.login_code }) });
  assert.equal(r.status, 200);
  return r.headers.get("set-cookie").split(";")[0];
}
async function read(cookie, route = "/api/auth/session") {
  const r = await fetch(base + route, { headers: cookie ? { cookie } : {} });
  assert.equal(r.status, 200);
  return r.json();
}

test("鍵未設定で起動すると、未使用の旧オーナーセッションも消え、通常管理者は維持される", () => {
  assert.equal(db.getAuthSession(oldOwner), null);
  assert.equal(db.getAuthSession(admin)?.principal_type, "admin");
});

test("鍵の設定状態はスタッフのログインを維持し、オーナー権限だけを制限する", () => {
  const { effectiveBrowserSession } = require("../server").__test__;
  const staff = { kind: "account", principal_type: "admin", principal_id: "fixture-staff", scope: {} };
  const granted = { ...staff, principal_type: "owner" };
  const owner = { principal_type: "owner", principal_id: "fixture-owner" };
  assert.equal(effectiveBrowserSession(staff, false), staff);
  assert.deepEqual(effectiveBrowserSession(granted, false), staff);
  assert.equal(effectiveBrowserSession(granted, true), granted);
  assert.equal(effectiveBrowserSession(owner, false), null);
  assert.equal(effectiveBrowserSession(owner, true), owner);
});

test("両方のログイン入口で顧問を識別し、停止・再開で本人の全端末だけが失効する", async () => {
  const { coach, member } = team();
  const main = await login(coach);
  const other = await login(db.addCoachMember(coach.id, { name: "別の架空顧問" }).member);
  const devices = [await login(member), await login(member, "/api/coach/login")];
  db.updateCoachMember(member.id, { name: "架空副監督", role: "副監督" });
  for (const device of devices) {
    const me = await read(device, "/api/coach/me");
    assert.deepEqual([me.id, me.member_name, me.member_role], [coach.id, "架空副監督", "副監督"]);
  }
  db.updateCoachMember(member.id, { active: false });
  assert.equal((await read(devices[0])).authenticated, false);
  db.updateCoachMember(member.id, { active: true });
  assert.equal((await read(devices[1])).authenticated, false);
  for (const cookie of [main, other, await login(member)]) assert.equal((await read(cookie)).authenticated, true);
});

test("チームの停止・再開は主監督と顧問の両方を失効させ、他のチームには影響しない", async () => {
  const { coach, member } = team();
  const main = await login(coach, "/api/coach/login"), sub = await login(member), other = await login(team().coach);
  db.updateCoachAccount(coach.id, { active: false });
  db.updateCoachAccount(coach.id, { active: true });
  assert.equal((await read(main)).authenticated, false);
  assert.equal((await read(sub)).authenticated, false);
  assert.equal((await read(other)).authenticated, true);
});

test("コード再発行で本人の全端末だけが失効し、新しい正規ログインは使える", async () => {
  const { coach, member } = team();
  const main = await login(coach), main2 = await login(coach), sub = await login(member), sub2 = await login(member);
  const renewed = db.regenerateCoachCode(coach.id);
  assert.equal((await read(main)).authenticated, false);
  assert.equal((await read(main2)).authenticated, false);
  assert.equal((await read(sub)).authenticated, true);
  const newMain = await login(renewed);
  const newMember = db.regenerateCoachMemberCode(member.id).member;
  assert.equal((await read(sub)).authenticated, false);
  assert.equal((await read(sub2)).authenticated, false);
  assert.equal((await read(newMain)).authenticated, true);
  assert.equal((await read(await login(newMember))).authenticated, true);
});

test("発行者を区別できない旧形式と、顧問・チームの削除済みセッションは有効としない", async () => {
  const { coach, member } = team();
  assert.equal(db.getAuthSession(session("coach", coach.id, { team: coach.team })), null);
  const main = await login(coach), sub = await login(member);
  db.deleteCoachMember(member.id);
  assert.equal((await read(sub)).authenticated, false);
  assert.equal((await read(main)).authenticated, true);
  db.deleteCoachAccount(coach.id);
  assert.equal((await read(main)).authenticated, false);
});

test("同一コードの保存では失効せず、手動変更は対象者だけに再ログインを求める", async () => {
  const { coach, member } = team();
  const main = await login(coach), sub = await login(member);
  assert.equal(db.setCoachMemberCode(member.id, member.login_code).ok, true);
  assert.equal((await read(sub)).authenticated, true);
  assert.equal(db.setCoachMemberCode(member.id, "fixturem0001").ok, true);
  assert.equal((await read(sub)).authenticated, false);
  assert.equal((await read(main)).authenticated, true);
  assert.equal(db.setCoachCode(coach.id, "fixturec0001").ok, true);
  assert.equal((await read(main)).authenticated, false);
});
