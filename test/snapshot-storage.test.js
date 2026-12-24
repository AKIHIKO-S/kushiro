// 大会DBのバックアップを保護する処理の検証。指定したファイルと、書き出しが終わってから公開する条件を確認する。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { snapshotStorage } = require("../lib/snapshot-storage");
const mode = p => fs.lstatSync(p).mode & 0o7777;
const legacy = "manual_2026-01-02_03-04-05.db";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(__dirname, ".snapshot-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = path.join(root, "fixture.db"), dir = path.join(root, "snapshots");
  function boot(script, extra = {}) {
    const r = spawnSync(process.execPath, ["-e", script], {
      cwd: path.join(__dirname, ".."), stdio: "ignore", timeout: 20000,
      env: { PATH: process.env.PATH, DB_PATH: db, NODE_ENV: "test", ...extra },
    });
    assert.ifError(r.error);
    assert.equal(r.status, 0, "合成子プロセスの終了コード");
  }
  return { root, db, dir, boot };
}

test("起動時に既存の3種類とSQLite付随ファイルだけを保護し、新しい控えは完成してから公開する", async t => {
  const { dir, db } = fixture(t);
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o755);
  for (const kind of ["manual", "auto", "prerestore"]) {
    const file = path.join(dir, legacy.replace("manual", kind));
    fs.writeFileSync(file, "fixture");
    fs.chmodSync(file, 0o644);
  }
  fs.writeFileSync(path.join(dir, legacy + "-wal"), "fixture", { mode: 0o644 });
  const store = snapshotStorage(db);
  assert.equal(mode(dir), 0o700);
  assert.equal(store.inspect().length, 3);
  for (const f of fs.readdirSync(dir)) assert.equal(mode(path.join(dir, f)), 0o600);
  const a = store.reserve("manual"), b = store.reserve("manual");
  assert.notEqual(a.name, b.name);
  assert.equal(mode(a.pending), 0o600);
  assert.equal(store.inspect().length, 3);
  a.publish();
  assert.equal(mode(path.join(dir, a.name)), 0o600);
  assert.equal(snapshotStorage(db).inspect().length, 4);
});

test("未知の旧名・リンク・共有先は変更せず、警告を出してファイル機能だけ停止する", async t => {
  for (const kind of ["旧名", "ファイルリンク", "ハードリンク", "ディレクトリリンク", "親リンク", "共有先"]) {
    await t.test(kind, t => {
      const { dir, db, root, boot } = fixture(t);
      const other = path.join(root, "other"), file = path.join(other, "fixture");
      fs.mkdirSync(other);
      fs.chmodSync(other, 0o755);
      fs.writeFileSync(file, "fixture"); fs.chmodSync(file, 0o644);
      let target = dir;
      if (kind === "ディレクトリリンク" || kind === "親リンク") {
        fs.symlinkSync(other, dir);
        if (kind === "親リンク") target = path.join(dir, "child");
      } else if (kind === "共有先") target = other;
      else {
        fs.mkdirSync(dir); fs.chmodSync(dir, 0o755);
        if (kind === "旧名") fs.writeFileSync(path.join(dir, "old-format.db"), "fixture");
        if (kind === "ファイルリンク") fs.symlinkSync(file, path.join(dir, legacy));
        if (kind === "ハードリンク") fs.linkSync(file, path.join(dir, legacy));
      }
      const warn = t.mock.method(console, "warn", () => {});
      const store = snapshotStorage(db, target);
      assert.throws(() => store.inspect(), { code: "SNAPSHOT_STORAGE_DISABLED" });
      assert.throws(() => store.reserve("manual"), { code: "SNAPSHOT_STORAGE_DISABLED" });
      assert.equal(warn.mock.callCount(), 1);
      const normal = 'const d=require("./db"); d.kvSet("test", "ok"); require("node:assert/strict").equal(d.kvGet("test"), "ok");';
      boot(normal, { SNAPSHOT_DIR: target });
      boot(normal + 'require("node:assert/strict").throws(()=>d.listSnapshots(), {code:"SNAPSHOT_STORAGE_DISABLED"});', { SNAPSHOT_DIR: target });
      assert.equal(mode(other), 0o755);
      assert.equal(mode(file), 0o644);
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() && fs.existsSync(dir)) assert.equal(mode(dir), 0o755);
    });
  }
});

test("一時置場直下のDBは別々の専用先を使い、共用snapshotsには触れない", t => {
  const { root, db, dir, boot } = fixture(t);
  fs.mkdirSync(dir); fs.chmodSync(dir, 0o755);
  fs.writeFileSync(path.join(dir, legacy), "fixture");
  const first = 'const d=require("./db"); d.createSnapshot("manual").catch(()=>process.exitCode=1);';
  boot(first, { TMPDIR: root });
  boot(first, { TMPDIR: root, DB_PATH: db + "-other" });
  const stores = fs.readdirSync(root).filter(f => f.startsWith("ktta-snapshots-"));
  assert.equal(stores.length, 2);
  for (const name of stores) assert.equal(mode(path.join(root, name)), 0o700);
  assert.deepEqual(fs.readdirSync(dir), [legacy]);
  assert.equal(mode(dir), 0o755);
});

test("権限APIのないOSでも正常DBは使え、ファイル機能は停止する", t => {
  const { boot, dir } = fixture(t);
  boot('process.geteuid=undefined; const d=require("./db"), a=require("node:assert/strict"); d.kvSet("test","ok"); a.equal(d.kvGet("test"),"ok"); a.throws(()=>d.checkSnapshotStorage(),{code:"SNAPSHOT_STORAGE_DISABLED"});');
  assert.equal(fs.existsSync(dir), false);
});

test("DB所有者が明示した任意名の空の0700は使え、別DBは同じ保存先を引き取れない", t => {
  const { root, db } = fixture(t);
  const dir = fs.mkdtempSync(path.join(root, "chosen-"));
  const store = snapshotStorage(db, dir), a = store.reserve("manual");
  a.publish();
  assert.equal(snapshotStorage(db, dir).inspect().length, 1);
  t.mock.method(console, "warn", () => {});
  assert.throws(() => snapshotStorage(db + ".other", dir).reserve("auto"), { code: "SNAPSHOT_STORAGE_DISABLED" });
  assert.equal(store.inspect()[0].name, a.name);
});

test("テスト用自動保存先は子・孫で個別に作り、明示指定なら同じ設定を使う", t => {
  const { root, boot } = fixture(t), chosen = path.join(root, "explicit");
  const probe = 'const a=require("node:assert/strict"), p=require("node:child_process"); require("./test/_setup"); const dir=process.env.SNAPSHOT_DIR; a.notEqual(dir,process.env.PARENT_DIR); const c=p.spawnSync(process.execPath,["-r","./test/_setup","-e","require(\\"node:assert/strict\\").notEqual(process.env.SNAPSHOT_DIR,process.env.PARENT_DIR)"],{env:{...process.env,PARENT_DIR:dir},stdio:"ignore"}); a.equal(c.status,0);';
  boot(probe, { TMPDIR: root, PARENT_DIR: chosen, SNAPSHOT_DIR: chosen, KTTA_TEST_AUTO_SNAPSHOT_DIR: chosen });
  boot('require("./test/_setup"); require("node:assert/strict").equal(process.env.SNAPSHOT_DIR,process.env.EXPLICIT);',
    { TMPDIR: root, EXPLICIT: chosen, SNAPSHOT_DIR: chosen, KTTA_TEST_AUTO_SNAPSHOT_DIR: "old-auto" });
});

test("合成DBの起動復旧・安全網・置換は保護済みのファイルを使用する", t => {
  const { root, db, dir, boot } = fixture(t);
  boot('const d=require("./db"); d.kvSet("test","ok"); d.createSnapshot("auto").catch(()=>process.exitCode=1);');
  const recoverySnapshot = fs.readdirSync(dir).find(name => name.startsWith("auto_") && name.endsWith(".db"));
  fs.writeFileSync(db, "synthetic offline damage");
  boot('const d=require("./db"), a=require("node:assert/strict"); a.equal(d.kvGet("test"),"ok"); a.equal(d.restoreSnapshot(d.listSnapshots()[0].name).ok,true);',
    { KTTA_RECOVERY_SNAPSHOT: recoverySnapshot });
  assert.ok(fs.readdirSync(dir).some(f => f.startsWith("prerestore_")));
  for (const f of fs.readdirSync(dir)) assert.equal(mode(path.join(dir, f)), 0o600);
  assert.equal(mode(db), 0o600);
  const aside = fs.readdirSync(root).filter(f => f.includes(".corrupt-"));
  assert.equal(aside.length, 1);
  const archive = path.join(root, aside[0]);
  assert.equal(mode(archive), 0o700);
  for (const file of fs.readdirSync(archive)) assert.equal(mode(path.join(archive, file)), 0o600);
});
