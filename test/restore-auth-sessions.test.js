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
  assert.ok(db.saveCoachSubscription(coach.id, null, { endpoint: "https://example.invalid/fixture" }).ok);
  const snapshot = await db.createSnapshot("manual");
  const source = db.snapshotPath(snapshot.name);
  for (const s of saved) db.destroyAuthSession(s.token);
  const boot = (env, script) => execFileSync(process.execPath, ["-e", script], {
    cwd: path.join(__dirname, ".."), env: { PATH: process.env.PATH, NODE_ENV: "test", ...env }, stdio: "ignore",
  });

  for (const [mode, label] of [["snapshot", "手動復元"], ["upload", "アップロード復元"], ["recovery", "空DBからの起動時復旧"]]) {
    await t.test(label, () => {
      const dir = path.join(root, mode), snapshots = path.join(dir, "snapshots");
      fs.mkdirSync(snapshots, { recursive: true });
      const env = { DB_PATH: path.join(dir, "fixture.db"), SNAPSHOT_DIR: snapshots, FIXTURE_SNAPSHOT: snapshot.name };
      fs.copyFileSync(source, path.join(snapshots, snapshot.name));
      // 正規の空の運営DBだけ用意する。スタッフの鍵・パスワード・メールは作らない。
      boot(env, 'require("./lib/operator-accounts").createOperatorAccounts(process.env.DB_PATH).list()');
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
        assert.equal(check.prepare("SELECT count(*) AS n FROM coach_accounts").get().n, 1);
        check.close();
      `);
      // 復元元を変更せず、差し替える側だけを処理したことも確認する。
      const original = new Database(path.join(snapshots, snapshot.name), { readonly: true });
      try {
        assert.equal(original.prepare("SELECT count(*) AS n FROM auth_sessions").get().n, saved.length);
        assert.equal(original.prepare("SELECT count(*) AS n FROM coach_subscriptions").get().n, 1);
      }
      finally { original.close(); }
      assert.ok(fs.readFileSync(staffPath).equals(staffBefore), "別管理の運営DBは書き換えない");
    });
  }
});
