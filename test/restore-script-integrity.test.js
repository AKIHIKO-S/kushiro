// バックアップを復元しても原本を変更せず、メールの送信枠の扱いを安全に引き継ぐことを検証する。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const helper = require("../lib/database-restore");
const script = path.join(__dirname, "../deploy/restore.sh");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-cli-restore-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, "current.db"), source = path.join(dir, "ktta-20261208-030000.db.gz");
  const db = new Database(target);
  db.exec("CREATE TABLE tournaments(id TEXT,name TEXT); CREATE TABLE players(id TEXT,name TEXT); CREATE TABLE matches(id TEXT,tournament_id TEXT,event TEXT,winner_name TEXT,loser_name TEXT,sets_json TEXT); INSERT INTO tournaments(id) VALUES('保存前'); CREATE TABLE auth_sessions(token TEXT); INSERT INTO auth_sessions VALUES('失効済み'); CREATE TABLE coach_subscriptions(id TEXT);");
  db.close();
  fs.writeFileSync(source, zlib.gzipSync(fs.readFileSync(target)));
  const live = new Database(target);
  live.exec("UPDATE tournaments SET id='現在'; DELETE FROM auth_sessions;"); live.close();
  const run = (args = [], input = "", env = {}) => spawnSync("bash", [script, ...args], {
    env: { ...process.env, DB_FILE: target, BACKUP_DIR: path.join(dir, "backups"), ...env },
    input, encoding: "utf8", timeout: 15000,
  });
  return { dir, target, source, run };
}
const confirm = source => "復元 " + path.basename(source) + "\n";

test("共通処理: DB全体の復元後は通知枠の巻戻しを24時間保留し、原本は変更しない", t => {
  const f = fixture(t), prepared = path.join(f.dir, "prepared-quota.db");
  const source = path.join(f.dir, "source-quota.db");
  fs.writeFileSync(source, zlib.gunzipSync(fs.readFileSync(f.source)));
  const raw = new Database(source);
  raw.exec("CREATE TABLE app_kv(k TEXT PRIMARY KEY,v TEXT); INSERT INTO app_kv VALUES('mail_bulk_restore_hold_until','1')");
  raw.close();
  const before = fs.readFileSync(source), started = Date.now();
  helper.prepareRestore(source, prepared);
  const restored = new Database(prepared, { readonly: true });
  const hold = Number(restored.prepare("SELECT v FROM app_kv WHERE k='mail_bulk_restore_hold_until'").get().v);
  restored.close();
  assert.ok(hold >= started + 86400000 && hold <= Date.now() + 86400000);
  assert.deepEqual(fs.readFileSync(source), before);
});

test("CLI: 壊れたgzip・別のSQLiteを復元せず、元DBを1バイトも変えない", t => {
  const f = fixture(t), before = fs.readFileSync(f.target);
  fs.writeFileSync(f.source, "壊れたgzip");
  let r = f.run(["--offline", f.source], confirm(f.source));
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(fs.readFileSync(f.target), before);
  const other = path.join(f.dir, "other.db"), db = new Database(other);
  db.exec("CREATE TABLE unrelated(id TEXT)"); db.close();
  fs.writeFileSync(f.source, zlib.gzipSync(fs.readFileSync(other)));
  r = f.run(["--offline", f.source], confirm(f.source));
  assert.notEqual(r.status, 0);
  assert.deepEqual(fs.readFileSync(f.target), before);
});

test("CLI: --checkは検査のみで、入力やDBを変更しない", t => {
  const f = fixture(t), before = fs.readFileSync(f.target);
  const r = f.run(["--check", f.source]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /検査.*成功/);
  assert.deepEqual(fs.readFileSync(f.target), before);
  assert.ok(!fs.existsSync(f.target + ".restore-lock"));
});

test("CLI: 単なるyesでは古いDBへ戻さない。世代名を明示確認する", t => {
  const f = fixture(t), before = fs.readFileSync(f.target);
  const r = f.run(["--offline", f.source], "yes\n");
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /中断/);
  assert.deepEqual(fs.readFileSync(f.target), before);
});

test("CLI: WAL内の最新データも退避し、古いログインを戻さず復元する", t => {
  const f = fixture(t);
  const writer = spawnSync(process.execPath, ["-e", `const d=require('better-sqlite3')(process.argv[1]); d.pragma('journal_mode=WAL'); d.pragma('wal_autocheckpoint=0'); d.exec("INSERT INTO tournaments(id) VALUES('WAL最新')"); process.exit(0);`, f.target], { cwd: path.join(__dirname, "..") });
  assert.equal(writer.status, 0);
  assert.ok(fs.statSync(f.target + "-wal").size > 0);
  const r = f.run(["--offline", f.source], confirm(f.source));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const restored = new Database(f.target, { readonly: true });
  assert.deepEqual(restored.prepare("SELECT id FROM tournaments").all(), [{ id: "保存前" }]);
  assert.equal(restored.prepare("SELECT count(*) n FROM sqlite_master WHERE name='auth_sessions'").get().n, 0);
  restored.close();
  const safeties = fs.readdirSync(path.join(f.dir, "backups")).filter(n => /^before-restore-.*\.db$/.test(n));
  assert.equal(safeties.length, 1);
  const savedPath = path.join(f.dir, "backups", safeties[0]), saved = new Database(savedPath, { readonly: true });
  assert.deepEqual(saved.prepare("SELECT id FROM tournaments").all(), [{ id: "現在" }, { id: "WAL最新" }]);
  saved.close();
  assert.equal(fs.statSync(savedPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(f.target).mode & 0o777, 0o600);
});

test("CLI: 対象を明示しても他の復元処理・リンク先DBを上書きしない", t => {
  const f = fixture(t), before = fs.readFileSync(f.target);
  fs.mkdirSync(f.target + ".restore-lock");
  let r = f.run(["--offline", f.source], confirm(f.source));
  assert.notEqual(r.status, 0);
  assert.deepEqual(fs.readFileSync(f.target), before);
  fs.rmdirSync(f.target + ".restore-lock");
  const linked = path.join(f.dir, "linked.db"); fs.symlinkSync(f.target, linked);
  r = f.run(["--offline", f.source], confirm(f.source), { DB_FILE: linked });
  assert.notEqual(r.status, 0);
  assert.deepEqual(fs.readFileSync(f.target), before);
});

test("共通処理: 非空WALを先に消さず、置換を拒否する", t => {
  const f = fixture(t), prepared = path.join(f.dir, "prepared.db"), source = path.join(f.dir, "source.db");
  fs.writeFileSync(source, zlib.gunzipSync(fs.readFileSync(f.source)));
  helper.prepareRestore(source, prepared);
  const before = fs.readFileSync(f.target);
  fs.writeFileSync(f.target + "-wal", "未統合のデータ");
  assert.throws(() => helper.installPrepared(prepared, f.target), /WAL/);
  assert.deepEqual(fs.readFileSync(f.target), before);
  assert.equal(fs.readFileSync(f.target + "-wal", "utf8"), "未統合のデータ");
});

test("CLI: 確認入力なしでは成功扱いにせず、DBを保持する", t => {
  const f = fixture(t), before = fs.readFileSync(f.target);
  const r = f.run(["--offline", f.source]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /中断/);
  assert.deepEqual(fs.readFileSync(f.target), before);
});

test("CLI: コピー更新日時でなく世代名の最新を選び、破損した最新から古い世代へ進まない", t => {
  const f = fixture(t), backupDir = path.join(f.dir, "backups");
  fs.mkdirSync(backupDir, { mode: 0o700 });
  const old = path.join(backupDir, "ktta-20261207-030000.db.gz"), newest = path.join(backupDir, "ktta-20261209-030000.db.gz");
  fs.copyFileSync(f.source, old); fs.copyFileSync(f.source, newest);
  fs.utimesSync(newest, new Date("2026-01-01"), new Date("2026-01-01"));
  let r = f.run(["--check"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ktta-20261209-030000/);
  const before = fs.readFileSync(f.target);
  fs.writeFileSync(newest, "壊れた最新世代");
  r = f.run(["--offline"], confirm(newest));
  assert.notEqual(r.status, 0);
  assert.deepEqual(fs.readFileSync(f.target), before);
});

test("CLI: 破損DBは明示指定で本体・WALを残して復元し、正常DBへの指定は拒否する", t => {
  const f = fixture(t), before = fs.readFileSync(f.target);
  let r = f.run(["--offline", "--damaged", f.source], confirm(f.source));
  assert.notEqual(r.status, 0);
  assert.deepEqual(fs.readFileSync(f.target), before);
  fs.writeFileSync(f.target, "壊れた本体"); fs.writeFileSync(f.target + "-wal", "未判定のWAL");
  r = f.run(["--offline", "--damaged", f.source], confirm(f.source));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const archived = fs.readdirSync(path.join(f.dir, "backups")).filter(n => n.endsWith(".raw"));
  assert.ok(archived.some(name => fs.readFileSync(path.join(f.dir, "backups", name, "current.db"), "utf8") === "壊れた本体"));
  assert.ok(archived.some(name => fs.existsSync(path.join(f.dir, "backups", name, "current.db-wal"))));
  helper.validateDatabase(f.target);
});

test("CLI: 使用中の書込みを押し切らず、確定済みデータを失わない", t => {
  const f = fixture(t), live = new Database(f.target);
  live.pragma("journal_mode = WAL");
  live.exec("BEGIN IMMEDIATE; INSERT INTO tournaments(id) VALUES('書込み中')");
  const r = f.run(["--offline", f.source], confirm(f.source));
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  live.exec("COMMIT");
  assert.deepEqual(live.prepare("SELECT id FROM tournaments").all(), [{ id: "現在" }, { id: "書込み中" }]);
  live.close();
});

test("共通処理: 最終rename失敗では本体とWALを元に戻し、退避も残す", t => {
  const f = fixture(t), extracted = path.join(f.dir, "source.db"), prepared = path.join(f.dir, "prepared.db");
  fs.writeFileSync(extracted, zlib.gunzipSync(fs.readFileSync(f.source)));
  helper.prepareRestore(extracted, prepared);
  fs.writeFileSync(f.target, "破損本体"); fs.writeFileSync(f.target + "-wal", "退避必須WAL");
  const quarantineDirectory = path.join(f.dir, "quarantine"); fs.mkdirSync(quarantineDirectory, { mode: 0o700 });
  for (const ext of ["", "-wal"]) fs.copyFileSync(f.target + ext, path.join(quarantineDirectory, "current.db" + ext));
  const rename = fs.renameSync;
  fs.renameSync = (source, destination) => {
    if (source === prepared) throw new Error("合成の置換失敗");
    return rename(source, destination);
  };
  try { assert.throws(() => helper.installPrepared(prepared, f.target, { quarantineDirectory }), /合成の置換失敗/); }
  finally { fs.renameSync = rename; }
  assert.equal(fs.readFileSync(f.target, "utf8"), "破損本体");
  assert.equal(fs.readFileSync(f.target + "-wal", "utf8"), "退避必須WAL");
});

test("CLI: サービス停止失敗では置換せず、復元後の起動失敗でも古いDBへ戻さない", t => {
  const f = fixture(t), hook = path.join(f.dir, "service-hook.cjs"), log = path.join(f.dir, "service.log");
  fs.writeFileSync(hook, `const cp=require('node:child_process'),fs=require('node:fs');
    cp.spawnSync=(command,args)=>{
      const action=args.includes('is-active')?'is-active':args.includes('stop')?'stop':'start';
      fs.appendFileSync(process.env.FIXTURE_LOG,action+'\\n');
      const history=fs.readFileSync(process.env.FIXTURE_LOG,'utf8');
      if(action==='is-active')return {status:history.includes('start\\n')?0:history.includes('stop\\n')?3:0};
      return {status:process.env.FIXTURE_MODE==='stop-fail'||action==='start'?1:0};
    };`);
  const env = { NODE_OPTIONS: "--require " + JSON.stringify(hook), FIXTURE_LOG: log, FIXTURE_MODE: "stop-fail" };
  const before = fs.readFileSync(f.target);
  let r = f.run([f.source], confirm(f.source), env);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /停止できません/);
  assert.deepEqual(fs.readFileSync(f.target), before);
  fs.writeFileSync(log, "");
  r = f.run([f.source], confirm(f.source), { ...env, FIXTURE_MODE: "start-fail" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /起動確認.*失敗/);
  const db = new Database(f.target, { readonly: true });
  assert.equal(db.prepare("SELECT id FROM tournaments").get().id, "保存前"); db.close();
  assert.equal(fs.readFileSync(log, "utf8").split("\n").filter(x => x === "start").length, 1);
});

test("CLI: 起動命令の成功だけではなく、応答確認後に完了を表示する", t => {
  const f = fixture(t), hook = path.join(f.dir, "health-hook.cjs"), log = path.join(f.dir, "health.log");
  fs.writeFileSync(hook, `const cp=require('node:child_process'),fs=require('node:fs');
    cp.spawnSync=(_command,args)=>{
      const action=args.includes('is-active')?'is-active':args.includes('stop')?'stop':'start';
      fs.appendFileSync(process.env.FIXTURE_LOG,action+'\\n');
      const history=fs.readFileSync(process.env.FIXTURE_LOG,'utf8');
      return {status:action==='is-active'&&!history.includes('start\\n')&&history.includes('stop\\n')?3:0};
    };
    global.fetch=async()=>{fs.appendFileSync(process.env.FIXTURE_LOG,'health\\n');
      if(process.env.FIXTURE_UNHEALTHY==='1'){Date.now=()=>Infinity;return {ok:false};}
      return {ok:true,json:async()=>({ok:true})};};`);
  const env = { NODE_OPTIONS: "--require " + JSON.stringify(hook), FIXTURE_LOG: log };
  let r = f.run([f.source], confirm(f.source), env);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(fs.readFileSync(log, "utf8"), /health/);
  assert.match(r.stdout, /\[完了\]/);
  fs.writeFileSync(log, "");
  r = f.run([f.source], confirm(f.source), { ...env, FIXTURE_UNHEALTHY: "1" });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stdout, /\[完了\]/);
  assert.match(r.stderr, /応答確認に失敗/);
});

test("共通処理: 古いrollback journalを新DBへ持ち越さず、原本を保持して拒否する", t => {
  const f = fixture(t), source = path.join(f.dir, "source.db"), prepared = path.join(f.dir, "prepared.db");
  fs.writeFileSync(source, zlib.gunzipSync(fs.readFileSync(f.source)));
  helper.prepareRestore(source, prepared);
  const writer = spawnSync(process.execPath, ["-e", `
    const d=require('better-sqlite3')(process.argv[1]);d.pragma('journal_mode=DELETE');d.pragma('cache_size=5');
    d.exec("CREATE TABLE filler(data BLOB); BEGIN IMMEDIATE; UPDATE tournaments SET id='書込み途中'; INSERT INTO filler VALUES(zeroblob(2000000));");
    process.exit(0);`, f.target], { cwd: path.join(__dirname, "..") });
  assert.equal(writer.status, 0);
  const journal = fs.readFileSync(f.target + "-journal"), original = fs.readFileSync(f.target);
  assert.ok(journal.subarray(0, 8).some(byte => byte !== 0), "hot journalが残る");
  assert.throws(() => helper.installPrepared(prepared, f.target), /journal/);
  assert.deepEqual(fs.readFileSync(f.target), original);
  assert.deepEqual(fs.readFileSync(f.target + "-journal"), journal);
});

test("共通処理: 排他は退避後からrenameまで保持し、別接続の書込みを許可しない", t => {
  const f = fixture(t), source = path.join(f.dir, "source.db"), prepared = path.join(f.dir, "prepared.db");
  fs.writeFileSync(source, zlib.gunzipSync(fs.readFileSync(f.source))); helper.prepareRestore(source, prepared);
  const live = new Database(f.target), other = new Database(f.target, { timeout: 0 });
  helper.checkpointForReplace(live);
  live.prepare("VACUUM INTO ?").run(path.join(f.dir, "safety.db"));
  const rename = fs.renameSync;
  let checked = false;
  fs.renameSync = (from, to) => {
    if (from === prepared) {
      assert.throws(() => other.exec("INSERT INTO tournaments(id) VALUES('取りこぼしてはいけない')"), /locked|busy/);
      checked = true;
    }
    return rename(from, to);
  };
  try { helper.installPrepared(prepared, f.target, { handle: live }); }
  finally { fs.renameSync = rename; other.close(); live.close(); }
  assert.equal(checked, true);
  helper.validateDatabase(f.target);
});
