// 監督用コードの旧形式からの移行と、DB復元後の再発行条件を検証する。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { once } = require("node:events");
const Database = require("better-sqlite3");

test("通常の旧版移行は一意なコードを引き継ぎ、バックアップ復元では再発行を必須にする", t => {
  const dir = fs.mkdtempSync(path.join(__dirname, ".coach-code-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const legacy = path.join(dir, "legacy.db"), fresh = path.join(dir, "converted.db");
  function boot(file, checks = "", source = "") {
    const r = spawnSync(process.execPath, ["-e", 'const assert=require("node:assert/strict"), db=require("./db");' + checks], {
      cwd: path.join(__dirname, ".."), encoding: "utf8",
      env: { DB_PATH: file, SNAPSHOT_DIR: file + ".snapshots", SOURCE: source, NODE_ENV: "test" },
    });
    assert.equal(r.status, 0, r.stderr);
  }
  boot(legacy);
  const old = new Database(legacy);
  old.prepare("DELETE FROM app_kv WHERE k=?").run("coach_code_scrypt_salt_v1");
  const account = old.prepare("INSERT INTO coach_accounts(id, name, login_code) VALUES (?, '架空監督', ?)");
  const member = old.prepare("INSERT INTO coach_members(id, coach_id, login_code) VALUES (?, 'main', ?)");
  account.run("main", "Ab34");
  member.run("sub", "FiXtUre9");
  account.run("duplicate", "SAME1234");
  member.run("duplicate2", "same1234");
  member.run("invalid", "not a code");
  old.close();
  const original = path.join(dir, "legacy-original.db");
  fs.copyFileSync(legacy, original);
  const restartChecks = `
    assert.equal(db.coachByCode("ab34")?.id, "main");
    assert.equal(db.coachByCode(" FIXTURE9 ")?.member_id, "sub");
    assert.equal(db.coachByCode("same1234"), null);
    assert.equal(db.getCoachAccount("duplicate").code_needs_reissue, 1);
    for (const id of ["duplicate2","invalid"]) assert.equal(db.getCoachMember(id).code_needs_reissue, 1);
    for (const obj of [db.coachByCode("fixture9"), db.getCoachAccount("main"), db.getCoachMember("sub"),
      ...db.listCoachAccounts(), ...db.listCoachMembers("main")]) assert.ok(!("login_code" in obj));
  `;
  boot(legacy, restartChecks);
  const restoredChecks = `
    for (const code of ["ab34", "fixture9", "same1234"]) assert.equal(db.coachByCode(code), null);
    for (const obj of [...db.listCoachAccounts(), ...db.listCoachMembers("main")]) {
      assert.equal(obj.code_needs_reissue, 1);
      assert.ok(!("login_code" in obj));
    }
  `;
  function restore(file, source) {
    boot(file, 'assert.equal(db.restoreFromUpload(process.env.SOURCE, "synthetic.db").ok, true);', source);
    boot(file, restoredChecks);
  }
  restore(fresh, original);
  const inspect = file => {
    const raw = new Database(file, { readonly: true });
    try { return raw.prepare("SELECT login_code FROM coach_accounts UNION ALL SELECT login_code FROM coach_members ORDER BY 1").pluck().all(); }
    finally { raw.close(); }
  };
  const values = inspect(fresh);
  assert.equal(values.length, 5);
  assert.equal(values.filter(v => /^s1:[a-f0-9]{64}$/.test(v)).length, 0);
  assert.equal(values.filter(v => v.startsWith("locked:")).length, 5);
  const restored = path.join(dir, "restored.db");
  restore(restored, fresh);
  const restoredValues = inspect(restored);
  assert.equal(restoredValues.filter(v => v.startsWith("locked:")).length, 5);
  boot(restored, restoredChecks);
  assert.deepEqual(inspect(restored), restoredValues, "通常の再起動では再発行待ちの値を変えない");
  boot(restored, `
    assert.ok(db.setCoachCode("main", "maincode01").ok);
    assert.ok(db.setCoachMemberCode("sub", "fixture9").ok);
    assert.ok(db.setCoachCode("duplicate", "fixturefresh").ok);
    assert.equal(db.coachByCode("same1234"), null);
    assert.equal(db.coachByCode("fixturefresh")?.id, "duplicate");
    assert.ok(db.setCoachMemberCode("sub", "fixturefresh").error);
  `);
  const mixed = new Database(restored);
  mixed.prepare("INSERT INTO coach_members(id, coach_id, login_code) VALUES ('mixed','main','MAINcode01')").run();
  mixed.close();
  boot(restored, `
    assert.equal(db.coachByCode("ab34"), null);
    assert.equal(db.coachByCode("maincode01"), null);
    assert.equal(db.getCoachAccount("main").code_needs_reissue, 1);
    assert.equal(db.getCoachMember("mixed").code_needs_reissue, 1);
    assert.equal(db.coachByCode("FiXtUre9")?.member_id, "sub");
  `);
});

test("監督・顧問の6種の発行応答だけにコードを返し、一覧と通常更新には返さない", async t => {
  process.env.DB_PATH = ":memory:";
  process.env.NODE_ENV = "test";
  process.env.KTTA_APP_MODE = "full";
  const db = require("../db");
  const { app } = require("../server");
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const cookie = "ktta_session=" + db.createAuthSession({ principal_type: "admin", principal_id: "fixture" }).token;
  async function req(method, route, body, issuance = false) {
    const res = await fetch(base + "/api/admin/" + route, { method,
      headers: { cookie, origin: base, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.ok(res.ok, "HTTP " + res.status);
    const out = await res.json();
    if (issuance) {
      assert.match(res.headers.get("cache-control"), /no-store/);
      assert.match(out.login_code, /^[a-z0-9]{8,12}$/);
    } else assert.doesNotMatch(JSON.stringify(out), /login_code|s1:|locked:/);
    return out;
  }
  const a = await req("POST", "coaches", { name: "架空監督" }, true);
  const team = "coaches/" + a.id;
  const m = await req("POST", team + "/members", { name: "架空顧問" }, true);
  const sub = "coach-members/" + m.id;
  for (const [route, record] of [[team, a], [sub, m]]) {
    const renewed = await req("POST", route + "/regenerate", {}, true);
    assert.notEqual(renewed.login_code, record.login_code);
    assert.equal(db.coachByCode(record.login_code), null);
    const code = route === team ? "testmain01" : "testmember01";
    assert.equal((await req("POST", route + "/set-code", { code }, true)).login_code, code);
    assert.ok(db.coachByCode(code));
    await req("PUT", route, { name: "架空更新" });
  }
  await req("GET", "coaches");
  await req("GET", team + "/members");
});
