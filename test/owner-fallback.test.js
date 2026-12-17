// 実DB・既存スナップ・環境ファイルを使わず、重要ファイルのHTTP境界を検証する。
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = fs.mkdtempSync(path.join(__dirname, ".private-files-"));
Object.assign(process.env, {
  DB_PATH: path.join(root, "fixture.db"), SNAPSHOT_DIR: path.join(root, "snapshots"),
  SEAL_DIR: path.join(root, "images"), TMPDIR: root, KTTA_APP_MODE: "full",
  ADMIN_KEY: "synthetic-admin", OWNER_KEY: "", ALLOW_LEGACY_KEY_HEADERS: "0",
});
const db = require("../db");
after(() => fs.rmSync(root, { recursive: true, force: true }));

const tid = db.createTournament({ name: "合成大会", date: "2099-01-01" }).id;
const entry = "/api/tournaments/" + tid;
const routes = [
  ["GET", "/api/admin/snapshots"], ["POST", "/api/admin/snapshots"],
  ["POST", "/api/admin/snapshots/download"], ["POST", "/api/admin/snapshots/restore"],
  ["GET", "/api/owner/db-download"], ["HEAD", "/api/owner/db-download"], ["POST", "/api/owner/restore-upload"],
  ["GET", "/api/owner/audit"], ["GET", "/api/owner/access-audit"], ["GET", "/api/export/all"],
  ["GET", "/api/diagnostics"], ["POST", "/api/diagnostics/clear"],
  ["GET", "/api/export/all?report=not_a_report"],
  ["GET", entry + "/entry-backup.json"], ["GET", entry + "/entry-backup.xlsx"],
  ["POST", entry + "/entry-restore/preview"], ["POST", entry + "/entry-restore"],
];
async function serve(t, env, key, standalone = false) {
  process.env.NODE_ENV = env;
  process.env.OWNER_KEY = key;
  if (standalone) process.env.KTTA_ADMIN_PROFILE = "standalone";
  else delete process.env.KTTA_ADMIN_PROFILE;
  delete require.cache[require.resolve("../server")];
  const { app } = require("../server");
  const s = await new Promise(resolve => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
  t.after(() => new Promise(resolve => s.close(resolve)));
  const origin = "http://127.0.0.1:" + s.address().port;
  return (method, url, headers = {}, body) => fetch(origin + url, { method, headers: { Origin: origin, ...headers }, body });
}
function session(type) {
  const s = db.createAuthSession({ principal_type: type, principal_id: "synthetic-" + type, scope: {}, ttl_seconds: 300 });
  return { Cookie: "ktta_session=" + s.token };
}

for (const [label, env, key, standalone] of [["開発・鍵なし", "test", ""], ["会場版の本番設定・鍵なし", "production", "", true],
  ["管理鍵と同じ", "test", process.env.ADMIN_KEY]]) {
  test(label + ": 重要ファイルは既存セッションでも停止する", async t => {
    const call = await serve(t, env, key, standalone);
    const admin = session("admin"), owner = session("owner");
    assert.equal((await (await call("GET", "/api/owner/configured")).json()).configured, false);
    for (const [method, url] of routes) {
      for (const auth of [{}, admin, owner, { "X-Admin-Key": process.env.ADMIN_KEY }]) {
        assert.equal((await call(method, url, auth)).status, 503, method + " " + url);
      }
    }
    assert.equal(db.listSnapshots().length, 0);
  });
}
test("本番では個人認証だけで監査できるが、重要ファイルの取得・復元には専用キーも必要", async t => {
  const withoutKey = await serve(t, "production", "");
  const named = async role => {
    const invited = db.operatorAccounts.issue(role + "@example.invalid");
    const { id } = await db.operatorAccounts.accept(invited.token, "Fixture-pass1", "合成 担当");
    if (role === "owner") db.operatorAccounts.setOwner(id, true);
    return { Cookie: "ktta_session=" + db.operatorAccounts.createSession(id, null, "passkey").token };
  };
  const personal = await named("owner"), admin = await named("admin");
  assert.equal((await withoutKey("GET", "/api/owner/audit", personal)).status, 200);
  for (const [method, url] of [
    ["GET", "/api/export/all"], ["GET", entry + "/entry-backup.json"], ["HEAD", "/api/owner/db-download"],
    ["POST", "/api/admin/snapshots/download"], ["POST", "/api/admin/snapshots/restore"], ["POST", "/api/owner/restore-upload"],
  ]) {
    assert.equal((await withoutKey(method, url, personal)).status, 503, url);
  }
  const call = await serve(t, "production", "fixture-owner");
  assert.equal((await call("GET", "/api/export/all", personal)).status, 403);
  const owner = { ...personal, "X-KTTA-Owner-Confirm": "fixture-owner" };
  assert.equal((await call("POST", "/api/auth/owner/session")).status, 403);
  for (const [method, url] of routes) {
    for (const auth of [{}, admin]) {
      const r = await call(method, url, auth);
      assert.ok([401, 403].includes(r.status), method + " " + url + ": " + r.status);
      assert.match(r.headers.get("Cache-Control"), /no-store/);
    }
  }
  assert.equal(db.listSnapshots().length, 0);
  assert.equal((await call("GET", entry + "/desk/manual-template.xlsx", admin)).status, 200);
  for (const url of ["/api/owner/verify", "/api/owner/audit", "/api/owner/access-audit", "/api/export/all",
    "/api/admin/snapshots", entry + "/entry-backup.json"]) {
    assert.equal((await call("GET", url, owner)).status, 200, url);
  }
  for (const report of ["players_csv", "matches_csv"]) {
    const url = "/api/export/all?report=" + report;
    assert.equal((await call("GET", url)).status, 401);
    for (const operator of [owner, admin]) {
      const r = await call("GET", url, operator);
      assert.equal(r.status, 200);
      assert.ok(Array.isArray((await r.json()).rows));
    }
  }
  const save = await call("POST", "/api/admin/snapshots", owner);
  assert.equal(save.status, 200);
  const { name } = await save.json();
  const headers = { ...owner, "Content-Type": "application/json" };
  const download = await call("POST", "/api/admin/snapshots/download", headers, JSON.stringify({ name }));
  assert.equal(download.status, 200);
  assert.match(download.headers.get("Cache-Control"), /no-store/);
  await download.body.cancel();
  assert.equal((await call("HEAD", "/api/owner/db-download", owner)).status, 200);
  // 復元ハンドラへの到達だけを検証し、DBの差し替え・再起動はしない。
  const restore = t.mock.method(db, "restoreSnapshot", () => ({ ok: true }));
  assert.equal((await call("POST", "/api/admin/snapshots/restore", headers, JSON.stringify({ name }))).status, 200);
  assert.equal(restore.mock.callCount(), 1);
  let uploadDir;
  const upload = t.mock.method(db, "restoreFromUpload", file => {
    uploadDir = path.dirname(file);
    assert.equal(fs.statSync(uploadDir).mode & 0o777, 0o700);
    return { ok: true };
  });
  const form = new FormData();
  form.append("file", new Blob(["fixture"]), "fixture.db");
  assert.equal((await call("POST", "/api/owner/restore-upload", owner, form)).status, 200);
  assert.equal(upload.mock.callCount(), 1);
  assert.equal(fs.existsSync(uploadDir), false);
  fs.mkdirSync(process.env.SEAL_DIR);
  fs.writeFileSync(path.join(process.env.SEAL_DIR, "logo.png"), "fixture");
  fs.writeFileSync(path.join(process.env.SEAL_DIR, "old.db.gz"), "fixture");
  assert.equal((await call("HEAD", "/uploads/logo.png")).status, 200);
  assert.equal((await call("HEAD", "/shared/common.css")).status, 200);
  for (const url of ["/uploads/old.db.gz", "/shared/fixture.db", "/admin/fixture.env", "/backups/fixture.db.gz",
    "/snapshots/fixture.db", "/data/fixture.db", "/etc/fixture.env", "/.env"]) {
    assert.equal((await call("HEAD", url)).status, 404, url);
  }
});
