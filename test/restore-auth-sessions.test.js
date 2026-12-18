const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const Database = require("better-sqlite3");

test("大会DBの復元ではログイン状態と端末の通知購読を戻さない", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-restore-sessions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  process.env.DB_PATH = ":memory:";
  process.env.SNAPSHOT_DIR = path.join(root, "source");
  const db = require("../db");
  db.kvSet("fixture_marker", "架空大会");
  const saved = ["admin", "applicant"].map(type =>
    db.createAuthSession({ principal_type: type, principal_id: "fixture-" + type }));
  const coach = db.createCoachAccount({ name: "合成監督", team: "合成団体" });
  const otherCoach = db.createCoachAccount({ name: "別の合成監督", team: "別の合成団体" });
  const members = [coach, otherCoach].map(c => db.addCoachMember(c.id, { name: "合成共同監督" }).member);
  const oldCodes = [coach, otherCoach, ...members].map(c => c.login_code);
  for (const code of oldCodes) assert.ok(db.coachByCode(code));
  const player = db.createPlayer({ name: "合成 選手", team: "合成団体" });
  assert.ok(db.issuePlayerAccessCode(player.id).code);
  assert.ok(db.savePushSubscription(player.id, { endpoint: "https://example.invalid/player-fixture" }).ok);
  assert.ok(db.saveCoachSubscription(coach.id, null, { endpoint: "https://example.invalid/fixture" }).ok);
  const snapshot = await db.createSnapshot("manual");
  const source = db.snapshotPath(snapshot.name);
  for (const s of saved) db.destroyAuthSession(s.token);
  for (const c of [coach, otherCoach]) db.updateCoachAccount(c.id, { active: false });
  for (const member of members) db.updateCoachMember(member.id, { active: false });
  for (const code of oldCodes) assert.equal(db.coachByCode(code), null);
  const boot = (env, script) => execFileSync(process.execPath, ["-e", script], {
    cwd: path.join(__dirname, ".."), env: { PATH: process.env.PATH, NODE_ENV: "test", ...env }, stdio: "ignore",
  });

  for (const [mode, label] of [["snapshot", "手動復元"], ["upload", "アップロード復元"], ["recovery", "空DBからの起動時復旧"]]) {
    await t.test(label, () => {
      const dir = path.join(root, mode), snapshots = path.join(dir, "snapshots");
      fs.mkdirSync(snapshots, { recursive: true });
      const env = { DB_PATH: path.join(dir, "fixture.db"), SNAPSHOT_DIR: snapshots, FIXTURE_SNAPSHOT: snapshot.name,
        KTTA_RECOVERY_SNAPSHOT: mode === "recovery" ? snapshot.name : "" };
      fs.copyFileSync(source, path.join(snapshots, snapshot.name));
      // 架空アカウントのログイン履歴が大会DBの復元で巻き戻らないことも確かめる。
      boot(env, `
        const assert = require("node:assert/strict");
        const a = require("./lib/operator-accounts").createOperatorAccounts(process.env.DB_PATH);
        (async () => {
          const invite = a.issue("restore-login@example.invalid");
          const { id } = await a.accept(invite.token, "Fixture-pass1", "合成 運営担当");
          assert.ok(a.createSession(id, null, "email_otp", "email_code"));
          const d = require("better-sqlite3")(process.env.DB_PATH + ".operators.db", { readonly: true });
          const [record] = d.prepare("SELECT * FROM operator_login_audit").all();
          assert.deepEqual(Object.keys(record).sort(), ["account_id", "id", "method", "occurred_at"]);
          assert.equal(record.account_id, id);
          d.close();
        })().catch(() => { process.exitCode = 1; });
      `);
      const staffPath = env.DB_PATH + ".operators.db", staffBefore = fs.readFileSync(staffPath);
      if (mode === "recovery") {
        new Database(env.DB_PATH).close();
      } else {
        boot(env, `
          const assert = require("node:assert/strict"), db = require("./db");
          db.kvSet("fixture_marker", "復元直前");
          const result = ${mode === "snapshot" ? 'db.restoreSnapshot(process.env.FIXTURE_SNAPSHOT)' : 'db.restoreFromUpload(db.snapshotPath(process.env.FIXTURE_SNAPSHOT), "fixture.db")'};
          assert.equal(result.ok, true, result.error);
        `);
      }
      boot(env, `
        const assert = require("node:assert/strict"), db = require("./db");
        assert.equal(db.kvGet("fixture_marker"), "架空大会");
        const check = require("better-sqlite3")(process.env.DB_PATH, { readonly: true });
        assert.equal(check.prepare("SELECT count(*) AS n FROM auth_sessions").get().n, 0);
        assert.equal(check.prepare("SELECT count(*) AS n FROM coach_subscriptions").get().n, 0);
        assert.equal(check.prepare("SELECT count(*) AS n FROM push_subscriptions").get().n, 0);
        assert.equal(check.prepare("SELECT count(*) AS n FROM coach_accounts").get().n, 2);
        assert.equal(check.prepare("SELECT count(*) AS n FROM coach_members").get().n, 2);
        assert.equal(check.prepare("SELECT count(*) AS n FROM player_access_codes").get().n, 0);
        assert.equal(check.prepare("SELECT count(*) AS n FROM coach_accounts WHERE login_code LIKE 'locked:%'").get().n, 2);
        assert.equal(check.prepare("SELECT count(*) AS n FROM coach_members WHERE login_code LIKE 'locked:%'").get().n, 2);
        for (const code of ${JSON.stringify(oldCodes)}) assert.equal(db.coachByCode(code), null);
        check.close();
      `);
      // 復元元を変更せず、差し替える側だけを処理したことも確認する。
      const original = new Database(path.join(snapshots, snapshot.name), { readonly: true });
      try {
        assert.equal(original.prepare("SELECT count(*) AS n FROM auth_sessions").get().n, saved.length);
        assert.equal(original.prepare("SELECT count(*) AS n FROM coach_subscriptions").get().n, 1);
        assert.equal(original.prepare("SELECT count(*) AS n FROM push_subscriptions").get().n, 1);
        assert.equal(original.prepare("SELECT count(*) AS n FROM player_access_codes").get().n, 1);
        assert.equal(original.prepare("SELECT count(*) AS n FROM coach_accounts WHERE login_code LIKE 'locked:%'").get().n, 0);
        assert.equal(original.prepare("SELECT count(*) AS n FROM coach_members WHERE login_code LIKE 'locked:%'").get().n, 0);
      }
      finally { original.close(); }
      assert.ok(fs.readFileSync(staffPath).equals(staffBefore), "別管理の運営DBとログイン履歴は書き換えない");
    });
  }
});
