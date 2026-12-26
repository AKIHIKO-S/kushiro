// Oracle が使えなくなったときの備え(deploy/ の追加スクリプト)のテスト。実際の Ubuntu・R2・Cloudflare には触れない。
// 偽の rclone(フォルダ間コピー)と一時フォルダだけで、次を確かめる:
//  ① 追加の退避(offsite-extra-r2.sh): 運営アカウントDB・印鑑ロゴ・鍵ファイルを暗号化して送る。平文は遠隔に置かない。合言葉が無い・緩いときは何も送らない。復号して元に戻る
//  ② 待機の取り込み(standby-sync.sh): 最新の世代を取り込む。動いている ktta・壊れたgz・整合性NGのときは今の DB を変えない
//  ③ 新サーバー構築(new-server.sh): DRY_RUN で手順が出て、何も変えない。構文が通る
//  ④ nginx 設定: 必須の指示が入り、秘密を含まない。⑤ Cloudflare IP 設定の生成(偽の curl)
// 実行: node --test test/deploy-dr-scripts.test.js
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const D = path.join(__dirname, "..", "deploy");
const has = (c) => spawnSync("bash", ["-c", `command -v ${c}`]).status === 0;
const need = ["sqlite3", "openssl", "gzip", "tar"].filter((c) => !has(c));
const skip = need.length ? "必要なコマンドが無い: " + need.join(",") : false;
const tmp = () => fs.mkdtempSync(path.join(process.env.TEST_TMP || os.tmpdir(), "ktta-dr-"));
const sh = (cmd, env, opts) => spawnSync("bash", ["-c", cmd], { env: { ...process.env, ...env }, encoding: "utf8", ...(opts || {}) });

// 偽の rclone: "r2:バケット/パス/" を $FAKE_REMOTE/バケット/パス/ のフォルダに見立てる
function fakeRclone(dir, remoteRoot) {
  const f = path.join(dir, "rclone");
  fs.writeFileSync(f, `#!/usr/bin/env bash
R="${remoteRoot}"
map() { echo "$R/\${1#r2:}"; }
cmd="$1"; shift
case "$cmd" in
  copy) args=(); for a in "$@"; do case "$a" in --*) ;; [0-9]) ;; *) args+=("$a");; esac; done
        src="\${args[0]}"; dst="\${args[1]}"
        case "$src" in r2:*) src="$(map "$src")";; esac
        case "$dst" in r2:*) dst="$(map "$dst")";; esac
        mkdir -p "$dst"; cp "$src" "$dst/" ;;
  lsf)  fmt=0; target=""; for a in "$@"; do case "$a" in --format) ;; s) fmt=1;; --files-only) ;; *) target="$a";; esac; done
        p="$(map "$target")"
        if [ "$fmt" = 1 ]; then [ -f "$p" ] && wc -c < "$p" | tr -d ' ' || true
        else [ -d "$p" ] && ls -1 "$p" || true; fi ;;
  *) echo "fake rclone: 未対応 $cmd" >&2; exit 2 ;;
esac
`, { mode: 0o755 });
  return f;
}

test("構文: 追加したスクリプトはすべて bash -n を通る", () => {
  for (const f of ["offsite-extra-r2.sh", "standby-sync.sh", "new-server.sh", "nginx-cloudflare-realip.sh"]) {
    const r = spawnSync("bash", ["-n", path.join(D, f)], { encoding: "utf8" });
    assert.strictEqual(r.status, 0, f + ": " + r.stderr);
  }
});

test("① 追加の退避: 暗号化して送り、平文を置かない。復号して元に戻る。既存の遠隔ファイルは触らない", { skip }, () => {
  const t = tmp(), remote = path.join(t, "remote"), bin = path.join(t, "bin");
  fs.mkdirSync(bin); fs.mkdirSync(path.join(remote, "ktta-backups-secure/extra"), { recursive: true });
  fakeRclone(bin, remote);
  const pre = path.join(remote, "ktta-backups-secure/extra/old-keep.txt"); fs.writeFileSync(pre, "既存");
  const dbf = path.join(t, "tournament.db");
  assert.strictEqual(sh(`sqlite3 '${dbf}.operators.db' "CREATE TABLE a(email TEXT); INSERT INTO a VALUES('架空@example.invalid');"`).status, 0);
  const seal = path.join(t, "seal"); fs.mkdirSync(seal); fs.writeFileSync(path.join(seal, "seal.png"), "PNGDATA"); fs.writeFileSync(path.join(seal, "logo.png"), "LOGO"); fs.writeFileSync(path.join(seal, "other.txt"), "対象外");
  const sa = path.join(t, "sa.json"); fs.writeFileSync(sa, '{"private_key":"架空の鍵"}');
  const pass = path.join(t, "pass"); fs.writeFileSync(pass, "架空の合言葉\n", { mode: 0o600 });
  const env = { PATH: bin + ":" + process.env.PATH, KTTA_ENV_FILE: path.join(t, "none.env"), DB_PATH: dbf, SEAL_DIR: seal, GOOGLE_SA_KEY_FILE: sa, BACKUP_PASS_FILE: pass, TMPDIR: t };
  const r = sh(`bash '${D}/offsite-extra-r2.sh'`, env);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const dir = path.join(remote, "ktta-backups-secure/extra");
  const files = fs.readdirSync(dir).filter((f) => f !== "old-keep.txt");
  assert.strictEqual(files.length, 3, files.join(","));
  assert.strictEqual(fs.readFileSync(pre, "utf8"), "既存", "既存は変わらない");
  // 平文が無い: SQLiteの先頭・印鑑の中身・鍵の文字列が遠隔のどのファイルにも無い
  for (const f of files) {
    const b = fs.readFileSync(path.join(dir, f));
    assert.ok(!b.includes("SQLite format 3") && !b.includes("PNGDATA") && !b.includes("架空の鍵"), f + " が平文を含む");
  }
  // 復号して元に戻る
  const opsEnc = files.find((f) => f.startsWith("operators-"));
  const dec = sh(`openssl enc -d -aes-256-cbc -pbkdf2 -in '${path.join(dir, opsEnc)}' -pass 'file:${pass}' | gunzip > '${t}/ops.db' && sqlite3 '${t}/ops.db' "SELECT email FROM a"`);
  assert.strictEqual(dec.stdout.trim(), "架空@example.invalid");
  const sealEnc = files.find((f) => f.startsWith("seal-"));
  const tarList = sh(`openssl enc -d -aes-256-cbc -pbkdf2 -in '${path.join(dir, sealEnc)}' -pass 'file:${pass}' | tar -tzf -`);
  assert.deepStrictEqual(tarList.stdout.trim().split("\n").sort(), ["logo.png", "seal.png"], "印鑑とロゴだけ(他のファイルは入れない)");
});

test("① 合言葉が無い・権限が緩いときは、何も送らず失敗する", { skip }, () => {
  const t = tmp(), remote = path.join(t, "remote"), bin = path.join(t, "bin");
  fs.mkdirSync(bin); fs.mkdirSync(remote);
  fakeRclone(bin, remote);
  const dbf = path.join(t, "tournament.db"); sh(`sqlite3 '${dbf}.operators.db' "CREATE TABLE a(x)"`);
  const base = { PATH: bin + ":" + process.env.PATH, KTTA_ENV_FILE: path.join(t, "none.env"), DB_PATH: dbf, TMPDIR: t };
  let r = sh(`bash '${D}/offsite-extra-r2.sh'`, { ...base, BACKUP_PASS_FILE: path.join(t, "nopass") });
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout, /合言葉のファイルがありません/);
  const loose = path.join(t, "loose"); fs.writeFileSync(loose, "x\n", { mode: 0o644 });
  r = sh(`bash '${D}/offsite-extra-r2.sh'`, { ...base, BACKUP_PASS_FILE: loose });
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout, /権限/);
  assert.deepStrictEqual(fs.readdirSync(remote), [], "何も送っていない");
});

const StandbyDatabase = require("better-sqlite3");
const STANDBY_LATEST = "ktta-20261202-030001.db.gz";
function standbyDatabase(file, marker) {
  const db = new StandbyDatabase(file);
  db.exec(`CREATE TABLE tournaments(id TEXT, name TEXT); CREATE TABLE players(id TEXT, name TEXT);
    CREATE TABLE matches(id TEXT, tournament_id TEXT, event TEXT, winner_name TEXT, loser_name TEXT, sets_json TEXT);
    CREATE TABLE auth_sessions(id TEXT); CREATE TABLE coach_subscriptions(id TEXT);`);
  db.prepare("INSERT INTO tournaments(id) VALUES(?)").run(marker);
  db.exec("INSERT INTO auth_sessions VALUES('revoked-session'); INSERT INTO coach_subscriptions VALUES('revoked-push')");
  db.close();
}
function standbySetup(t) {
  const remote = path.join(t, "remote"), bin = path.join(t, "bin");
  fs.mkdirSync(bin); fs.mkdirSync(path.join(remote, "ktta-backups/db"), { recursive: true });
  fakeRclone(bin, remote);
  const mk = (name, rows) => {
    const p = path.join(t, name.replace(".gz", ""));
    standbyDatabase(p, rows[0]);
    sh(`gzip -c '${p}' > '${path.join(remote, "ktta-backups/db", name)}'`);
  };
  mk("ktta-20261130-030001.db.gz", ["old"]);
  mk("ktta-20261201-030001.db.gz", ["mid"]);
  mk("ktta-20261202-030001.db.gz", ["newest"]);
  const dbf = path.join(t, "standby", "tournament.db");
  const env = { PATH: process.env.PATH, RCLONE_CMD: path.join(bin, "rclone"), NODE_BIN: process.execPath, KTTA_ENV_FILE: path.join(t, "none.env"), STANDBY_DB_PATH: dbf, SERVICE_ACTIVE_CMD: "false", TMPDIR: t, OFFSITE_R2_REMOTE: "r2:ktta-backups/db/", APP_USER: os.userInfo().username };
  return { remote, dbf, env };
}

test("② 待機の取り込み: 最新の世代を取り込み、WALを含む直前DBを固有の安全網に残す。ログインは復活しない", { skip }, () => {
  const t = tmp(), { dbf, env } = standbySetup(t);
  fs.mkdirSync(path.dirname(dbf), { recursive: true }); standbyDatabase(dbf, "before");
  // 別プロセスの強制終了で、確定行をWALにだけ残す(架空DBのみ)。
  const crash = spawnSync(process.execPath, ["-e", `const D=require('better-sqlite3'),d=new D(process.argv[1]); d.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; INSERT INTO tournaments(id) VALUES('wal-only')"); process.kill(process.pid,'SIGKILL')`, dbf], { cwd: path.join(D, "..") });
  assert.strictEqual(crash.signal, "SIGKILL"); assert.ok(fs.statSync(dbf + "-wal").size > 0);
  const r = sh(`bash '${D}/standby-sync.sh'`, { ...env, STANDBY_INITIAL_GENERATION: STANDBY_LATEST });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual(sh(`sqlite3 '${dbf}' "SELECT id FROM tournaments"`).stdout.trim(), "newest");
  const state = dbf + ".standby";
  const watermark = JSON.parse(fs.readFileSync(path.join(state, "watermark.json"), "utf8"));
  assert.strictEqual(watermark.generation, STANDBY_LATEST);
  const safety = new StandbyDatabase(watermark.safety_backup, { readonly: true });
  assert.deepStrictEqual(safety.prepare("SELECT id FROM tournaments ORDER BY id").pluck().all(), ["before", "wal-only"]); safety.close();
  const installed = new StandbyDatabase(dbf, { readonly: true });
  assert.strictEqual(installed.pragma("integrity_check", { simple: true }), "ok");
  assert.strictEqual(installed.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name IN ('auth_sessions','coach_subscriptions')").get().n, 0); installed.close();
  for (const file of [dbf, path.join(state, "watermark.json"), watermark.safety_backup]) assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(state).mode & 0o777, 0o700);
  assert.ok(!fs.existsSync(dbf + "-wal"), "取り込み前のWALを残さない");
});

test("② 安全装置: ktta が動いている・壊れたgz・整合性NG・空のR2 では、いまのDBを変えない", { skip }, () => {
  const t = tmp(), { remote, dbf, env } = standbySetup(t);
  fs.mkdirSync(path.dirname(dbf), { recursive: true }); standbyDatabase(dbf, "keep");
  env.STANDBY_INITIAL_GENERATION = STANDBY_LATEST;
  const keep = () => sh(`sqlite3 '${dbf}' "SELECT id FROM tournaments"`).stdout.trim();
  // 動いている
  let r = sh(`bash '${D}/standby-sync.sh'`, { ...env, SERVICE_ACTIVE_CMD: "true" });
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout, /動いています/); assert.strictEqual(keep(), "keep");
  // 壊れた gz(最新を壊す)
  const latest = path.join(remote, "ktta-backups/db/ktta-20261202-030001.db.gz");
  fs.writeFileSync(latest, "これはgzipではない");
  r = sh(`bash '${D}/standby-sync.sh'`, env);
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout + r.stderr, /壊れています/); assert.strictEqual(keep(), "keep");
  // 整合性NG(SQLiteでない中身をgzip)
  sh(`printf 'not a database at all' | gzip -c > '${latest}'`);
  r = sh(`bash '${D}/standby-sync.sh'`, env);
  assert.notStrictEqual(r.status, 0); assert.strictEqual(keep(), "keep");
  // 大会の表が無い別物のDB
  sh(`rm -f '${t}/other.db' && sqlite3 '${t}/other.db' "CREATE TABLE x(a)" && gzip -c '${t}/other.db' > '${latest}'`);
  r = sh(`bash '${D}/standby-sync.sh'`, env);
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout + r.stderr, /KTTA|大会.*選手.*試合/); assert.strictEqual(keep(), "keep");
  // R2 が空
  fs.rmSync(path.join(remote, "ktta-backups/db"), { recursive: true }); fs.mkdirSync(path.join(remote, "ktta-backups/db"));
  r = sh(`bash '${D}/standby-sync.sh'`, env);
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout, /ありません/); assert.strictEqual(keep(), "keep");
  // DRY_RUN は何も取り込まない
  const s2 = standbySetup(tmp());
  r = sh(`bash '${D}/standby-sync.sh'`, { ...s2.env, DRY_RUN: "1" });
  assert.strictEqual(r.status, 0); assert.ok(!fs.existsSync(s2.dbf), "DRY_RUNでは作らない");
});

test("② 待機の安全装置: FORCEでも稼働中は拒否し、履歴のない既存DBには世代の明示確認を求める", { skip }, () => {
  const t = tmp(), { dbf, env } = standbySetup(t);
  fs.mkdirSync(path.dirname(dbf), { recursive: true }); standbyDatabase(dbf, "keep");
  const before = fs.readFileSync(dbf);
  for (const extra of [{ SERVICE_ACTIVE_CMD: "true", FORCE: "1" }, {}, { STANDBY_INITIAL_GENERATION: "wrong" }, { SERVICE_ACTIVE_CMD: "exit 2" }]) {
    const r = sh(`bash '${D}/standby-sync.sh'`, { ...env, ...extra });
    assert.notStrictEqual(r.status, 0, r.stdout + r.stderr);
    assert.ok(fs.readFileSync(dbf).equals(before));
  }
});

test("② 待機の世代名: 実在する日時だけを許可する", () => {
  const { validGeneration } = require("../deploy/standby-install");
  for (const name of ["ktta-20261202-030001.db.gz", "ktta-20240229-235959.db.gz"]) assert.ok(validGeneration(name), name);
  for (const name of ["ktta-20260229-030001.db.gz", "ktta-20260431-030001.db.gz", "ktta-20261202-240000.db.gz", "ktta-20261202-030060.db.gz", "../ktta-20261202-030001.db.gz"])
    assert.strictEqual(validGeneration(name), false, name);
});

test("② 待機の世代管理: 同じ世代・古い世代を拒否し、より新しい世代だけを固有の安全網付きで取り込む", { skip }, () => {
  const t = tmp(), { remote, dbf, env } = standbySetup(t);
  const run = () => sh(`bash '${D}/standby-sync.sh'`, env);
  assert.strictEqual(run().status, 0);
  const before = fs.readFileSync(dbf);
  assert.notStrictEqual(run().status, 0, "同じ世代は再取り込みしない");
  fs.rmSync(path.join(remote, "ktta-backups/db", STANDBY_LATEST));
  assert.notStrictEqual(run().status, 0, "古い世代も取り込みしない");
  assert.ok(fs.readFileSync(dbf).equals(before));
  const next = "ktta-20261203-030001.db.gz", source = path.join(t, "next.db"); standbyDatabase(source, "next");
  fs.writeFileSync(path.join(remote, "ktta-backups/db", next), require("node:zlib").gzipSync(fs.readFileSync(source)));
  assert.strictEqual(run().status, 0);
  const mark = JSON.parse(fs.readFileSync(path.join(dbf + ".standby", "watermark.json"), "utf8"));
  assert.strictEqual(mark.generation, next); assert.ok(fs.existsSync(mark.safety_backup));
  const safetyBefore = fs.readFileSync(mark.safety_backup);
  fs.writeFileSync(path.join(remote, "ktta-backups/db/ktta-20261204-030001.db.gz"), require("node:zlib").gzipSync(fs.readFileSync(source)));
  assert.strictEqual(run().status, 0);
  const later = JSON.parse(fs.readFileSync(path.join(dbf + ".standby", "watermark.json"), "utf8"));
  assert.notStrictEqual(mark.safety_backup, later.safety_backup);
  assert.ok(fs.readFileSync(mark.safety_backup).equals(safetyBefore), "前回の安全網は上書きしない");
  assert.ok(!fs.existsSync(dbf + ".prev"), "固定名の退避は作らない");
});

test("② 待機の稼働後保護: 新受付・非空WAL・ハッシュなし旧台帳・取込後の空DBは新世代でも上書きしない", { skip }, () => {
  for (const scenario of ["new-entry", "wal", "legacy-watermark", "empty-after-install"]) {
    const t = tmp(), { remote, dbf, env } = standbySetup(t);
    const run = () => sh(`bash '${D}/standby-sync.sh'`, env);
    let r = run(); assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    const watermark = path.join(dbf + ".standby", "watermark.json");
    const mark = JSON.parse(fs.readFileSync(watermark, "utf8"));
    assert.match(mark.installed_sha256, /^[a-f0-9]{64}$/);
    assert.strictEqual(mark.installed_sha256, require("node:crypto").createHash("sha256").update(fs.readFileSync(dbf)).digest("hex"));
    let writer;
    if (scenario === "new-entry" || scenario === "wal") {
      writer = new StandbyDatabase(dbf);
      if (scenario === "wal") writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
      writer.exec("CREATE TABLE entry_submissions(id TEXT); INSERT INTO entry_submissions(id) VALUES('new-local-reception');");
      if (scenario === "new-entry") { writer.close(); writer = null; }
    } else if (scenario === "legacy-watermark") {
      delete mark.installed_sha256; fs.writeFileSync(watermark, JSON.stringify(mark));
    } else fs.truncateSync(dbf, 0);
    const before = fs.readFileSync(dbf), markBefore = fs.readFileSync(watermark);
    fs.copyFileSync(path.join(remote, "ktta-backups/db", STANDBY_LATEST), path.join(remote, "ktta-backups/db/ktta-20261203-030001.db.gz"));
    try {
      r = run(); assert.notStrictEqual(r.status, 0, scenario);
      assert.match(r.stdout + r.stderr, scenario === "wal" ? /WAL/ : /ハッシュ|手動確認/);
      assert.ok(fs.readFileSync(dbf).equals(before), scenario + ": 現DBを変更しない");
      assert.ok(fs.readFileSync(watermark).equals(markBefore), scenario + ": 台帳を前進しない");
      if (writer) assert.strictEqual(writer.prepare("SELECT id FROM entry_submissions").pluck().get(), "new-local-reception");
      if (scenario === "new-entry") {
        const db = new StandbyDatabase(dbf, { readonly: true });
        assert.strictEqual(db.prepare("SELECT id FROM entry_submissions").pluck().get(), "new-local-reception"); db.close();
      }
    } finally { if (writer) writer.close(); }
  }
});

test("② 待機の入力検証: 遠隔のパス・不正ファイル名とKTTAの欠損表・IDなしを拒否する", { skip }, () => {
  const t = tmp(), { remote, dbf, env } = standbySetup(t);
  const malicious = path.join(t, "malicious-rclone");
  fs.writeFileSync(malicious, '#!/bin/sh\nprintf "%s\\n" "$BAD_NAME"\n', { mode: 0o700 });
  for (const bad of ["ktta-../../outside.db.gz", "../ktta-20261202-030001.db.gz", "ktta-20261202-030001.db.gz/other", "ktta-20261399-996199.db.gz"]) {
    const r = sh(`bash '${D}/standby-sync.sh'`, { ...env, RCLONE_CMD: malicious, BAD_NAME: bad });
    assert.notStrictEqual(r.status, 0, bad); assert.ok(!fs.existsSync(dbf));
  }
  const latest = path.join(remote, "ktta-backups/db", STANDBY_LATEST);
  for (const ddl of ["CREATE TABLE tournaments(id);", "CREATE TABLE tournaments(id); CREATE TABLE players(id); CREATE TABLE matches(other);",
    "CREATE TABLE tournaments(id,name); CREATE TABLE players(id,name); CREATE TABLE matches(id,tournament_id,event,winner_name,loser_name);"]) {
    const broken = path.join(t, "incomplete-" + require("node:crypto").randomUUID() + ".db");
    const d = new StandbyDatabase(broken); d.exec(ddl); d.close();
    fs.writeFileSync(latest, require("node:zlib").gzipSync(fs.readFileSync(broken)));
    const r = sh(`bash '${D}/standby-sync.sh'`, env);
    assert.notStrictEqual(r.status, 0); assert.ok(!fs.existsSync(dbf));
  }
});

test("② 待機の停止確認: 他接続のWAL読取中はcheckpointを押し通さずDBを保持する", { skip }, () => {
  const t = tmp(), { dbf, env } = standbySetup(t);
  fs.mkdirSync(path.dirname(dbf), { recursive: true }); standbyDatabase(dbf, "keep");
  const writer = new StandbyDatabase(dbf); writer.pragma("journal_mode=WAL"); writer.pragma("wal_autocheckpoint=0");
  writer.exec("INSERT INTO tournaments(id) VALUES('wal-before-reader')");
  const reader = new StandbyDatabase(dbf, { readonly: true }); reader.exec("BEGIN"); reader.prepare("SELECT * FROM tournaments").all();
  writer.exec("INSERT INTO tournaments(id) VALUES('wal-after-reader')");
  try {
    const r = sh(`bash '${D}/standby-sync.sh'`, { ...env, STANDBY_INITIAL_GENERATION: STANDBY_LATEST });
    assert.notStrictEqual(r.status, 0); assert.match(r.stdout + r.stderr, /使用中|locked|busy|停止状態/);
    assert.strictEqual(writer.prepare("SELECT COUNT(*) n FROM tournaments").get().n, 3);
    assert.ok(!fs.existsSync(path.join(dbf + ".standby", "watermark.json")));
  } finally { reader.exec("ROLLBACK"); reader.close(); writer.close(); }
});

test("② 待機の台帳: 非公開権限でないwatermark・未完了記録があれば再取り込みを止める", { skip }, () => {
  const t = tmp(), { dbf, env } = standbySetup(t);
  let r = sh(`bash '${D}/standby-sync.sh'`, env); assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const dir = dbf + ".standby", mark = path.join(dir, "watermark.json"), before = fs.readFileSync(dbf);
  fs.chmodSync(mark, 0o644);
  r = sh(`bash '${D}/standby-sync.sh'`, env); assert.notStrictEqual(r.status, 0); assert.match(r.stdout + r.stderr, /権限|専用/);
  fs.chmodSync(mark, 0o600);
  fs.writeFileSync(path.join(dir, "intent.json"), "{}", { mode: 0o600 });
  r = sh(`bash '${D}/standby-sync.sh'`, env); assert.notStrictEqual(r.status, 0); assert.match(r.stdout + r.stderr, /未完了/);
  assert.ok(fs.readFileSync(dbf).equals(before));
});

test("② 待機の再確認: 取得中にkttaが起動したら差替前に止める", { skip }, () => {
  const t = tmp(), { dbf, env } = standbySetup(t), flag = path.join(t, "running");
  fs.mkdirSync(path.dirname(dbf), { recursive: true }); standbyDatabase(dbf, "keep");
  const before = fs.readFileSync(dbf), wrapper = path.join(t, "rclone-wrapper");
  fs.writeFileSync(wrapper, '#!/usr/bin/env bash\nif [ "$1" = copy ]; then touch "$RUN_FLAG"; fi\nexec "$REAL_RCLONE" "$@"\n', { mode: 0o700 });
  const r = sh(`bash '${D}/standby-sync.sh'`, { ...env, RCLONE_CMD: wrapper, REAL_RCLONE: env.RCLONE_CMD,
    RUN_FLAG: flag, SERVICE_ACTIVE_CMD: `test -f '${flag}'`, STANDBY_INITIAL_GENERATION: STANDBY_LATEST });
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout + r.stderr, /動いています/);
  assert.ok(fs.readFileSync(dbf).equals(before));
});

test("② 待機の差替失敗: rename前は元DBを保持し、差替後の台帳失敗は未完了記録で再取込みを拒否する", { skip }, () => {
  for (const installed of [false, true]) {
    const t = tmp(), { dbf, env } = standbySetup(t);
    fs.mkdirSync(path.dirname(dbf), { recursive: true }); standbyDatabase(dbf, "keep");
    const source = path.join(t, "incoming.db"); standbyDatabase(source, "replacement");
    const r = spawnSync(process.execPath, ["-e", `
      const helper=require('./lib/database-restore'), original=helper.installPrepared;
      helper.installPrepared=(src,dest,options)=>{ ${installed ? "original(src,dest,options);" : ""} throw Object.assign(new Error('synthetic-install-failure'),{installed:${installed}}); };
      try {require('./deploy/standby-install').installStandby(process.argv[1],process.argv[2],process.argv[3]);}
      catch(e){console.error(e.message);process.exitCode=1;}
    `, source, dbf, STANDBY_LATEST], { cwd: path.join(D, ".."), env: { ...process.env, ...env, STANDBY_INITIAL_GENERATION: STANDBY_LATEST }, encoding: "utf8" });
    assert.strictEqual(r.status, 1); assert.match(r.stderr, /synthetic-install-failure/);
    const current = new StandbyDatabase(dbf, { readonly: true });
    assert.strictEqual(current.prepare("SELECT id FROM tournaments").pluck().get(), installed ? "replacement" : "keep"); current.close();
    assert.strictEqual(fs.existsSync(path.join(dbf + ".standby", "intent.json")), installed);
    assert.ok(!fs.existsSync(path.join(dbf + ".standby", "watermark.json")));
    if (installed) {
      const retry = sh(`bash '${D}/standby-sync.sh'`, { ...env, STANDBY_INITIAL_GENERATION: STANDBY_LATEST });
      assert.notStrictEqual(retry.status, 0); assert.match(retry.stdout + retry.stderr, /未完了/);
    }
  }
});

test("② 待機の共通排他: CLI/app用restore-lockと旧standby/lockがあれば上書きしない", { skip }, () => {
  for (const legacy of [false, true]) {
    const t = tmp(), { dbf, env } = standbySetup(t);
    fs.mkdirSync(path.dirname(dbf), { recursive: true }); standbyDatabase(dbf, "keep");
    const before = fs.readFileSync(dbf);
    const lock = legacy ? path.join(dbf + ".standby", "lock") : dbf + ".restore-lock";
    if (legacy) { fs.mkdirSync(dbf + ".standby", { mode: 0o700 }); fs.writeFileSync(lock, "", { mode: 0o600 }); }
    else fs.mkdirSync(lock, { mode: 0o700 });
    const r = sh(`bash '${D}/standby-sync.sh'`, { ...env, STANDBY_INITIAL_GENERATION: STANDBY_LATEST });
    assert.notStrictEqual(r.status, 0); assert.match(r.stdout + r.stderr, /restore-lock|旧.*排他|未完了/);
    assert.ok(fs.readFileSync(dbf).equals(before)); assert.ok(fs.existsSync(lock), "他の経路のロックは消さない");
    if (!legacy) assert.ok(!fs.existsSync(path.join(dbf + ".standby", "lock")), "独自の置換ロックを重ねない");
  }
});

test("② 待機の排他順序: 安全網前に取得し、rename時も接続を保持して他接続の確定を拒否する", { skip }, () => {
  const t = tmp(), { dbf, env } = standbySetup(t), source = path.join(t, "incoming.db");
  fs.mkdirSync(path.dirname(dbf), { recursive: true }); standbyDatabase(dbf, "keep"); standbyDatabase(source, "replacement");
  const r = spawnSync(process.execPath, ["-e", `
    const assert=require('node:assert/strict'), fs=require('node:fs'), {spawnSync}=require('node:child_process');
    const helper=require('./lib/database-restore'), checkpoint=helper.checkpointForReplace, install=helper.installPrepared;
    let held;
    helper.checkpointForReplace=h=>{checkpoint(h); held=h;};
    const open=fs.openSync;
    fs.openSync=function(file,...args){if(String(file).endsWith('.prev.db')) assert.ok(held?.open,'安全網より先に排他取得'); return open.call(fs,file,...args);};
    helper.installPrepared=(src,dest,options)=>{
      assert.equal(options.handle,held);assert.ok(held.open);
      assert.ok(fs.existsSync(dest+'.restore-lock'));assert.ok(!fs.existsSync(dest+'.standby/lock'));
      const writer=spawnSync(process.execPath,['-e',"const D=require('better-sqlite3');let d;try{d=new D(process.argv[1],{timeout:0});d.exec(\\\"INSERT INTO tournaments(id) VALUES('must-not-commit')\\\");process.exitCode=2;}catch(e){process.exitCode=e.code==='SQLITE_BUSY'?0:3;}finally{d?.close();}",dest],{cwd:process.cwd()});
      assert.equal(writer.status,0); install(src,dest,options); assert.ok(held.open,'rename後まで保持');
    };
    require('./deploy/standby-install').installStandby(process.argv[1],process.argv[2],process.argv[3]);
    assert.equal(held.open,false);assert.ok(!fs.existsSync(process.argv[2]+'.restore-lock'));
  `, source, dbf, STANDBY_LATEST], { cwd: path.join(D, ".."), env: { ...process.env, ...env, STANDBY_INITIAL_GENERATION: STANDBY_LATEST }, encoding: "utf8" });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
});

test("② 待機の親所有者: root新規作成分だけを設定し、既存親不変更・設定失敗を拒否する", () => {
  const { ensureDestinationParent } = require("../deploy/standby-install");
  const t = tmp(), existing = path.join(t, "existing"); fs.mkdirSync(existing, { mode: 0o750 });
  const modeBefore = fs.statSync(existing).mode, uid = process.geteuid(), gid = process.getegid();
  const getuid = process.geteuid, chown = fs.chownSync, calls = [];
  try {
    process.geteuid = () => 0;
    fs.chownSync = (file, owner, group) => { calls.push([file, owner, group]); };
    const nested = path.join(existing, "one", "two"); ensureDestinationParent(nested, { uid, gid });
    assert.deepStrictEqual(calls, [[path.join(existing, "one"), uid, gid], [nested, uid, gid]]);
    assert.strictEqual(fs.statSync(existing).mode, modeBefore);
    fs.chownSync = () => { throw Object.assign(new Error("synthetic chown denied"), { code: "EPERM" }); };
    assert.throws(() => ensureDestinationParent(path.join(existing, "denied"), { uid, gid }), /synthetic chown denied/);
  } finally { process.geteuid = getuid; fs.chownSync = chown; }
});

test("② 待機の展開上限: 513MBに展開されるgzipを拒否し原本・台帳を変更しない", { skip }, () => {
  const t = tmp(), { remote, dbf, env } = standbySetup(t);
  fs.mkdirSync(path.dirname(dbf), { recursive: true }); standbyDatabase(dbf, "keep");
  const before = fs.readFileSync(dbf), member = require("node:zlib").gzipSync(Buffer.alloc(1024 * 1024));
  const latest = path.join(remote, "ktta-backups/db", STANDBY_LATEST);
  fs.writeFileSync(latest, Buffer.concat(Array(513).fill(member)));
  const r = sh(`bash '${D}/standby-sync.sh'`, { ...env, STANDBY_INITIAL_GENERATION: STANDBY_LATEST });
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout + r.stderr, /512/);
  assert.ok(fs.readFileSync(dbf).equals(before));
  assert.ok(!fs.existsSync(path.join(dbf + ".standby", "watermark.json")));
  assert.ok(!fs.readdirSync(t).some(n => n.startsWith("ktta-standby.")), "超過した一時展開ファイルは残さない");
  assert.ok(!r.stdout.includes("[OK]"));
});

test("② 待機の圧縮元上限: 512MBを超える入力は読込み前に拒否する", async () => {
  const t = tmp(), source = path.join(t, "oversized.gz"), output = path.join(t, "out.db");
  fs.closeSync(fs.openSync(source, "wx", 0o600)); fs.truncateSync(source, 512 * 1024 * 1024 + 1);
  const { expandBackup } = require("../deploy/standby-install");
  await assert.rejects(() => expandBackup(source, output), /512/);
  assert.ok(!fs.existsSync(output));
});

test("② 待機の空DB: 0バイトの既存DBへ正規バックアップを取り込める", { skip }, () => {
  const t = tmp(), { dbf, env } = standbySetup(t);
  fs.mkdirSync(path.dirname(dbf), { recursive: true }); fs.writeFileSync(dbf, "", { mode: 0o600 });
  const r = sh(`bash '${D}/standby-sync.sh'`, { ...env, STANDBY_INITIAL_GENERATION: STANDBY_LATEST });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const db = new StandbyDatabase(dbf, { readonly: true });
  assert.strictEqual(db.prepare("SELECT id FROM tournaments").pluck().get(), "newest"); db.close();
});

test("② 待機の所有者変更: chown失敗を完了扱いにしない", { skip }, () => {
  const t = tmp(), { dbf, env } = standbySetup(t), hooks = path.join(t, "shell-hooks");
  fs.writeFileSync(hooks, "chown() { return 1; }\n", { mode: 0o600 });
  const r = sh(`bash '${D}/standby-sync.sh'`, { ...env, BASH_ENV: hooks });
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout + r.stderr, /取込.*済|取り込.*済/);
  assert.match(r.stdout + r.stderr, /所有者|権限/); assert.ok(!r.stdout.includes("[OK]"));
  assert.ok(fs.existsSync(dbf), "差替済みと未差替を区別する");
});

test("③ 新サーバー構築: DRY_RUN で10手順が出て、何も作らない。引数が無ければ使い方を出す", () => {
  const t = tmp();
  const r = sh(`DRY_RUN=1 bash '${D}/new-server.sh' ktta.example.test`, { KTTA_ENV_FILE: path.join(t, "ktta.env"), APP_DIR: path.join(t, "app"), DATA_DIR: path.join(t, "data") });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  for (let i = 1; i <= 10; i++) assert.match(r.stdout, new RegExp("== " + i + "/10"), i + "番目の手順");
  assert.match(r.stdout, /setup_22\.x/); assert.match(r.stdout, /standby-sync\.sh/); assert.match(r.stdout, /ktta-managed/);
  assert.ok(!fs.existsSync(path.join(t, "ktta.env")) && !fs.existsSync(path.join(t, "data")), "DRY_RUNは何も作らない");
  const usage = sh(`bash '${D}/new-server.sh'`);
  assert.notStrictEqual(usage.status, 0); assert.match(usage.stdout, /使い方/);
  const bad = sh(`DRY_RUN=1 CERT_MODE=x bash '${D}/new-server.sh' a.test`);
  assert.notStrictEqual(bad.status, 0);
});

test("③ アーキテクチャの自動判定: arm64・amd64 は通り、Node の配布名が変わる。armhf などは止まる。22.04 と 24.04 で通る書き方", () => {
  const t = tmp(), bin = path.join(t, "bin"); fs.mkdirSync(bin);
  const dpkg = (arch) => { fs.writeFileSync(path.join(bin, "dpkg"), `#!/usr/bin/env bash\necho ${arch}\n`, { mode: 0o755 }); };
  const run = () => sh(`DRY_RUN=1 bash '${D}/new-server.sh' ktta.example.test`, { PATH: bin + ":" + process.env.PATH, KTTA_ENV_FILE: path.join(t, "e"), APP_DIR: path.join(t, "a"), DATA_DIR: path.join(t, "d") });
  dpkg("arm64"); let r = run();
  assert.strictEqual(r.status, 0, r.stdout + r.stderr); assert.match(r.stdout, /アーキテクチャ: arm64 → linux-arm64/); assert.match(r.stdout, /linux-arm64 の tar\.xz/);
  dpkg("amd64"); r = run();
  assert.strictEqual(r.status, 0); assert.match(r.stdout, /アーキテクチャ: amd64 → linux-x64/);
  dpkg("armhf"); r = run();
  assert.notStrictEqual(r.status, 0); assert.match(r.stdout, /未対応のアーキテクチャ/);
  // 手順に: git init 方式(置き場が空でなくても失敗しない)・better-sqlite3 の確認・ファイアウォール
  dpkg("arm64"); r = run();
  assert.match(r.stdout, /git init/); assert.match(r.stdout, /better-sqlite3 が読めるか確認/); assert.match(r.stdout, /iptables があれば、80\/443/);
  const src = fs.readFileSync(path.join(D, "new-server.sh"), "utf8");
  assert.match(src, /xz-utils/); assert.match(src, /python3/); assert.match(src, /SHASUMS256/, "Node の配布物はハッシュ検査");
  assert.ok(!src.includes('git clone "$REPO_URL" "$APP_DIR"'), "clone は使わない(空でない置き場で失敗するため)");
  // nginx: 22.04(1.18)・24.04(1.24)は "http2 on;" を知らない。listen に http2 を書く
  const ng = fs.readFileSync(path.join(D, "nginx-ktta-jp.conf"), "utf8");
  assert.match(ng, /listen 443 ssl http2;/); assert.ok(!/^\s*http2 on;/m.test(ng), "http2 on; は新しい nginx(1.25.1以降)専用");
});

test("④ nginx 設定: 必須の指示が入り、秘密を含まない。置換の目印が残っている", () => {
  const c = fs.readFileSync(path.join(D, "nginx-ktta-jp.conf"), "utf8");
  for (const must of ["client_max_body_size 50M", "proxy_buffering off", "proxy_read_timeout 3600s", "proxy_pass http://127.0.0.1:3000", "proxy_cache ktta_cache", "return 301 https://", "ssl_certificate_key /etc/ssl/private/ktta-jp.key"]) {
    assert.ok(c.includes(must), "必須: " + must);
  }
  assert.strictEqual((c.match(/__SERVER_NAME__/g) || []).length >= 2, true, "置換の目印");
  const originGuard = "include /etc/nginx/snippets/nginx-ktta-cloudflare-only.conf;";
  assert.ok(!c.slice(0, c.indexOf("listen 443")).includes(originGuard), "HTTP の証明書更新は遮断しない");
  assert.ok(c.slice(c.indexOf("listen 443")).includes(originGuard));
  assert.match(fs.readFileSync(path.join(D, "nginx-ktta-cloudflare-only.conf"), "utf8"), /if \(\$ktta_cloudflare_peer = 0\) \{\s+return 403;/);
  assert.match(fs.readFileSync(path.join(D, "ktta.service"), "utf8"), /^Environment=BIND_HOST=127\.0\.0\.1$/m);
  assert.ok(!/BEGIN (RSA |EC )?PRIVATE KEY|BEGIN CERTIFICATE/.test(c), "鍵・証明書の中身は入れない");
  for (const config of [c, fs.readFileSync(path.join(D, "nginx.conf"), "utf8")]) {
    assert.doesNotMatch(config, /add_header\s+(?:Access-Control-Allow-Origin\s+"\*"|X-Frame-Options\s+"ALLOWALL"|Cache-Control\s+"public)/i,
      "配備用設定はアプリの閲覧制限や保存禁止を緩和しない");
  }
  assert.match(fs.readFileSync(path.join(D, "nginx-ktta-cache.conf"), "utf8"), /keys_zone=ktta_cache/);
  const env = fs.readFileSync(path.join(D, "ktta.env.example"), "utf8");
  for (const name of ["ADMIN_KEY", "OWNER_KEY", "PUBLIC_BASE_URL", "SMTP_HOST", "GOOGLE_SA_KEY_FILE", "OFFSITE_R2_REMOTE"]) assert.match(env, new RegExp("^" + name + "=$", "m"), name + " は項目名だけ(値なし)");
  assert.ok(!/^(?![A-Z_]*(PATH|DIR)=)[A-Z_]+=.{20,}$/m.test(env), "長い値(鍵らしいもの)が入っていない。置き場所の既定値(*_PATH・*_DIR)だけは入る");
});

test("⑤ Cloudflare の IP 設定: 公式の一覧から作る。壊れた応答では何も作らない", () => {
  const t = tmp(), out = path.join(t, "cf.conf");
  const fake = path.join(t, "curl"); fs.writeFileSync(fake, `#!/usr/bin/env bash
case "$*" in *ips-v4*) printf '173.245.48.0/20\\n103.21.244.0/22\\n';; *ips-v6*) printf '2400:cb00::/32\\n2606:4700::/32\\n';; esac
`, { mode: 0o755 });
  let r = sh(`bash '${D}/nginx-cloudflare-realip.sh'`, { OUT: out, CURL_CMD: fake });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  const c = fs.readFileSync(out, "utf8");
  assert.match(c, /set_real_ip_from 173\.245\.48\.0\/20;/); assert.match(c, /set_real_ip_from 2606:4700::\/32;/); assert.match(c, /real_ip_header CF-Connecting-IP;/);
  const geo = /geo \$realip_remote_addr \$ktta_cloudflare_peer \{\s+default 0;([\s\S]+)\}/.exec(c);
  assert.ok(geo, "IP書き換え前の接続元で判定し、既定で拒否する");
  assert.deepEqual(Array.from(geo[1].matchAll(/\s+(\S+) 1;/g), m => m[1]), Array.from(c.matchAll(/^set_real_ip_from (\S+);$/gm), m => m[1]));
  const bad = path.join(t, "badcurl"); fs.writeFileSync(bad, "#!/usr/bin/env bash\necho '<html>error; rm -rf</html>'\n", { mode: 0o755 });
  const out2 = path.join(t, "cf2.conf");
  r = sh(`bash '${D}/nginx-cloudflare-realip.sh'`, { OUT: out2, CURL_CMD: bad });
  assert.notStrictEqual(r.status, 0); assert.ok(!fs.existsSync(out2), "壊れた応答は設定にしない");
  fs.writeFileSync(bad, "#!/usr/bin/env bash\necho '0.0.0.0/0'\n", { mode: 0o755 });
  r = sh(`bash '${D}/nginx-cloudflare-realip.sh'`, { OUT: out, CURL_CMD: bad });
  assert.notStrictEqual(r.status, 0);
  assert.strictEqual(fs.readFileSync(out, "utf8"), c, "破損時も既存の許可リストを保持する");
});

test("実行時には本体への書き込みを許可せず、配信ログにはURLやIPを記録しない", () => {
  for (const name of ["ktta.service", "spectator-trial/ktta-spectator-trial.service"]) {
    const unit = fs.readFileSync(path.join(D, name), "utf8");
    for (const rule of ["ProtectSystem=strict", "NoNewPrivileges=true", "UMask=0077", "CapabilityBoundingSet=", "PrivateDevices=true"]) {
      assert.ok(unit.split("\n").includes(rule), name + " " + rule);
    }
    assert.doesNotMatch(unit, /^ReadWritePaths=.*\/opt\/ktta/m);
  }
  for (const name of ["nginx-ktta-jp.conf", "nginx.conf"]) {
    const config = fs.readFileSync(path.join(D, name), "utf8");
    assert.match(config, /^log_format ktta_privacy '\$time_iso8601 \$request_method \$status \$body_bytes_sent \$request_time';$/m);
    assert.equal((config.match(/^\s*access_log .* ktta_privacy;/gm) || []).length, (config.match(/^server \{/gm) || []).length);
  }
});
