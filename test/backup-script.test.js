// 実DB・資格情報・転送先には接続せず、合成DBと引数を記録する転送コマンドだけを使う。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { gunzipSync } = require("node:zlib");
const Database = require("better-sqlite3");

const script = path.join(__dirname, "../deploy/backup.sh");
const hasSqlite = spawnSync("sqlite3", ["-version"]).status === 0;
const needsSqlite = { skip: hasSqlite ? false : "sqlite3 CLI が必要" };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(__dirname, ".backup-test-"));
  let db;
  t.after(() => {
    try { db?.close(); } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const dbFile = path.join(root, "fixture.db");
  db = new Database(dbFile);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE sample (n INTEGER); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO sample VALUES (37)");
  const backup = path.join(root, "backup's dir");
  const trace = path.join(root, "args");
  for (const name of ["oci", "aws", "rclone"]) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh
printf '%s\\n' "\${0##*/}" "$@" > "$TRACE"
echo synthetic-private-output
echo synthetic-private-error >&2
exit "\${TRANSFER_STATUS:-0}"
`, { mode: 0o700 });
  }
  function run(extra = {}) {
    return spawnSync("/bin/bash", ["-c", 'umask 000; exec /bin/bash "$1"', "test", script], {
      cwd: root, encoding: "utf8",
      env: { HOME: root, APP_DIR: root, DB_FILE: dbFile, BACKUP_DIR: backup, TRACE: trace,
        PATH: "bin" + path.delimiter + process.env.PATH, ...extra },
    });
  }
  const archives = () => fs.readdirSync(backup).filter(n => /^ktta-.*\.db\.gz$/.test(n));
  return { root, bin, backup, dbFile, trace, archives, run };
}

test("稼働中のWALを含む復元可能なバックアップを、所有者専用で作る", needsSqlite, t => {
  const f = fixture(t);
  assert.ok(fs.statSync(f.dbFile + "-wal").size > 0);
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.archives().length, 1);
  const archive = path.join(f.backup, f.archives()[0]);
  for (const [file, mode] of [[f.backup, 0o700], [archive, 0o600], [path.join(f.backup, "backup.log"), 0o600]]) {
    assert.equal(fs.statSync(file).mode & 0o777, mode);
  }
  const restored = new Database(gunzipSync(fs.readFileSync(archive)), { readonly: true });
  try {
    assert.equal(restored.pragma("integrity_check", { simple: true }), "ok");
    assert.equal(restored.prepare("SELECT n FROM sample").pluck().get(), 37);
  } finally { restored.close(); }
});

test("既定の専用ディレクトリは既存世代を開かず0700に直す", needsSqlite, t => {
  const f = fixture(t), dir = path.join(f.root, "backups");
  fs.mkdirSync(dir);
  const old = path.join(dir, "ktta-20000101-000000.db.gz");
  fs.writeFileSync(old, "fixture");
  for (const name of ["offsite.log", "offsite-r2.log", "offsite-extra.log"]) fs.writeFileSync(path.join(dir, name), "");
  fs.chmodSync(old, 0o644);
  fs.chmodSync(dir, 0o755);
  const r = f.run({ BACKUP_DIR: "" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(old).mode & 0o777, 0o644);
});

test("世代整理は直下の自動バックアップだけを扱い、別作業の退避フォルダを探索しない", needsSqlite, t => {
  const f = fixture(t);
  const nested = path.join(f.backup,"manual-snapshot");
  fs.mkdirSync(f.backup, { mode: 0o700 });
  fs.mkdirSync(nested);
  const name = "ktta-20000101-000000.db.gz";
  const old = path.join(f.backup,name);
  const protectedFile = path.join(nested,name);
  for (const file of [old,protectedFile]) {
    fs.writeFileSync(file,"fixture");
    fs.utimesSync(file,new Date("2000-01-01"),new Date("2000-01-01"));
  }
  fs.chmodSync(nested,0);
  let r;
  try { r=f.run(); } finally { fs.chmodSync(nested,0o700); }
  assert.equal(r.status,0,r.stderr);
  assert.equal(fs.existsSync(old),false);
  assert.equal(fs.readFileSync(protectedFile,"utf8"),"fixture");
  assert.match(r.stdout,/古い|ファイル削除 \(1 件\)/);
  assert.match(r.stdout,/保持数: 1 件/);
});

test("任意の共有保存先やリンク先は権限を変更せず、ログ・転送の前に停止", t => {
  const f = fixture(t);
  fs.mkdirSync(f.backup);
  fs.chmodSync(f.backup, 0o750);
  const link = path.join(f.root, "backups");
  fs.symlinkSync(f.backup, link, "dir");
  for (const dest of [f.backup, link + "/"]) {
    const r = f.run({ BACKUP_DIR: dest, OFFSITE_CMD: "aws s3 cp" });
    assert.notEqual(r.status, 0);
    assert.equal(fs.statSync(f.backup).mode & 0o777, 0o750);
    assert.deepEqual(fs.readdirSync(f.backup), []);
    assert.equal(fs.existsSync(f.trace), false);
  }
});

test("既定の名前でも共有物が混在する既存ディレクトリは変更しない", t => {
  const f = fixture(t), dir = path.join(f.root, "backups");
  fs.mkdirSync(dir);
  fs.chmodSync(dir, 0o755);
  fs.writeFileSync(path.join(dir, "other-service.txt"), "fixture");
  assert.equal(f.run({ BACKUP_DIR: "" }).status, 1);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(dir), ["other-service.txt"]);
});

test("sqlite3 がない場合は圧縮・転送・世代削除の前に異常終了する", t => {
  const f = fixture(t);
  for (const name of ["dirname", "mkdir", "date", "tee"]) {
    const source = ["/bin", "/usr/bin"].map(dir => path.join(dir, name)).find(p => fs.existsSync(p));
    fs.symlinkSync(source, path.join(f.bin, name));
  }
  const r = f.run({ PATH: "bin", OFFSITE_CMD: "aws s3 cp", OFFSITE_DEST: "s3://synthetic-dest/" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /sqlite3 がない/);
  assert.doesNotMatch(r.stdout, /ローテーション/);
  assert.deepEqual(fs.readdirSync(f.backup), ["backup.log"]);
  assert.equal(fs.existsSync(f.trace), false);
});

for (const [title, cmd, dest, args, status] of [
  ["OCI", "oci os object put -bn synthetic-dest --force --file", "", ["oci", "os", "object", "put", "-bn", "synthetic-dest", "--force", "--file", null], 0],
  ["AWS", "aws s3 cp", "s3://synthetic-dest/with space/", ["aws", "s3", "cp", null, "s3://synthetic-dest/with space/"], 0],
  ["rclone", "rclone copy", "synthetic-dest:with space", ["rclone", "copy", null, "synthetic-dest:with space"], 0],
  ["転送失敗", "aws s3 cp", "s3://synthetic-dest/", ["aws", "s3", "cp", null, "s3://synthetic-dest/"], 1],
  ["未対応のコマンド形式", "aws s3 cp --synthetic-private-option", "s3://synthetic-dest/", null, 0],
]) {
  test(title + ": 転送の引数と非表示、ローカル世代の保持", needsSqlite, t => {
    const f = fixture(t);
    const r = f.run({ OFFSITE_CMD: cmd, OFFSITE_DEST: dest, TRANSFER_STATUS: String(status) });
    assert.equal(r.status, 0);
    assert.equal(f.archives().length, 1);
    if (args) {
      const archive = path.join(f.backup, f.archives()[0]);
      assert.deepEqual(fs.readFileSync(f.trace, "utf8").trimEnd().split("\n"), args.map(a => a ?? archive));
    } else assert.equal(fs.existsSync(f.trace), false);
    const log = fs.readFileSync(path.join(f.backup, "backup.log"), "utf8");
    assert.match(log, args && !status ? /\[OK\] オフサイト退避完了/ : /\[WARN\] オフサイト退避に失敗/);
    assert.doesNotMatch(r.stdout + r.stderr + log, /synthetic-(dest|private)|aws s3 cp|rclone copy|oci os object put/);
  });
}
