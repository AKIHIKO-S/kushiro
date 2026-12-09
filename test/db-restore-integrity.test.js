// 実データには触れず、専用の合成DBだけで起動復旧と管理者復元を検証する。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const repo = path.join(__dirname, "..");

function workspace(t) {
  const root = fs.mkdtempSync(path.join(process.env.TEST_TMP || os.tmpdir(), "ktta-restore-integrity-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const live = path.join(root, "live");
  fs.mkdirSync(live, { mode: 0o700 });
  return { root, live, db: path.join(live, "fixture.db"), snapshots: path.join(live, "snapshots") };
}
function run(file, script, extra = {}) {
  return spawnSync(process.execPath, ["-e", script], { cwd: repo, encoding: "utf8", timeout: 20000,
    env: { PATH: process.env.PATH, NODE_ENV: "test", KTTA_APP_MODE: "full", DB_PATH: file,
      SNAPSHOT_DIR: path.join(path.dirname(file), "snapshots"), ...extra } });
}
function success(result) {
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return JSON.parse(result.stdout.trim().split("\n").at(-1));
}
function source(w, marker) {
  const dir = fs.mkdtempSync(path.join(w.root, "source-")), file = path.join(dir, "source.db");
  success(run(file, `const db=require('./db');db.kvSet('restore_marker',${JSON.stringify(marker)});console.log(JSON.stringify({ok:true}));`));
  return file;
}
function candidate(w, name, src) {
  fs.mkdirSync(w.snapshots, { recursive: true, mode: 0o700 });
  const file = path.join(w.snapshots, name);
  fs.copyFileSync(src, file);
  fs.chmodSync(file, 0o600);
  return file;
}
const readMarker = "const db=require('./db');console.log(JSON.stringify({marker:db.kvGet('restore_marker')}));";
function corrupt(w, sidecars = false) {
  fs.writeFileSync(w.db, Buffer.alloc(4096, 0x53), { mode: 0o600 });
  if (sidecars) for (const [suffix, byte] of [["-wal", 0x57], ["-shm", 0x48], ["-journal", 0x4a]]) {
    fs.writeFileSync(w.db + suffix, Buffer.alloc(4096, byte), { mode: 0o600 });
  }
}

test("健全なWALにある最新の書込は承認なしの通常起動で保持する", t => {
  const w = workspace(t);
  success(run(w.db, `const db=require('./db');db.kvSet('restore_marker','保存時点');
    db.createSnapshot('manual').then(()=>{db.kvSet('restore_marker','WALの最新書込');console.log(JSON.stringify({ok:true}));process.exit(0);});`));
  assert.ok(fs.statSync(w.db + "-wal").size > 0);
  assert.equal(success(run(w.db, readMarker)).marker, "WALの最新書込");
  assert.equal(fs.readdirSync(w.live).some(name => name.includes(".corrupt-")), false);
});

test("本体のtorn pageを有効なWALが補うDBは、承認なしで最新状態を開く", t => {
  const w = workspace(t);
  const info = success(run(w.db, `const db=require('./db'),Raw=require('better-sqlite3'),raw=new Raw(process.env.DB_PATH);
    raw.exec("CREATE TABLE proof(id INTEGER PRIMARY KEY,value TEXT);INSERT INTO proof VALUES(1,'本体の旧値')");
    raw.pragma('wal_checkpoint(TRUNCATE)');raw.prepare('UPDATE proof SET value=? WHERE id=1').run('WALの確定値');
    console.log(JSON.stringify({page:raw.prepare("SELECT rootpage FROM sqlite_master WHERE name='proof'").get().rootpage,
      size:raw.pragma('page_size',{simple:true})}));process.exit(0);`));
  const fd = fs.openSync(w.db, "r+");
  try { fs.writeSync(fd, Buffer.from([255]), 0, 1, (info.page - 1) * info.size); }
  finally { fs.closeSync(fd); }
  const result = success(run(w.db, `require('./db');const Raw=require('better-sqlite3'),raw=new Raw(process.env.DB_PATH,{readonly:true});
    console.log(JSON.stringify({value:raw.prepare('SELECT value FROM proof').get().value,integrity:raw.pragma('integrity_check',{simple:true})}));raw.close();`));
  assert.equal(result.value, "WALの確定値");
  assert.equal(result.integrity, "ok");
  assert.equal(fs.readdirSync(w.live).some(name => name.includes(".boot-check-") || name.includes(".corrupt-")), false);
});

test("hot rollback journalがある通常起動は未確定変更を戻し、保存済みの値を保持する", t => {
  const w = workspace(t), src = source(w, "journal前の確定値");
  fs.copyFileSync(src, w.db);
  success(run(w.db, `const Raw=require('better-sqlite3'),raw=new Raw(process.env.DB_PATH);
    raw.pragma('journal_mode=DELETE');raw.pragma('cache_size=5');raw.exec('CREATE TABLE spill(payload BLOB)');
    raw.exec('BEGIN IMMEDIATE');raw.prepare("UPDATE app_kv SET v=? WHERE k='restore_marker'").run('未確定の値');
    raw.prepare('INSERT INTO spill VALUES(?)').run(Buffer.alloc(2*1024*1024,1));console.log('{}');process.exit(0);`));
  assert.equal(fs.readFileSync(w.db + "-journal").subarray(0, 8).toString("hex"), "d9d505f920a163d7");
  assert.equal(success(run(w.db, readMarker)).marker, "journal前の確定値");
  assert.equal(fs.readdirSync(w.live).some(name => name.includes(".corrupt-") || name.includes(".boot-check-")), false);
});

test("復元用の未完了ロックがあれば通常起動を拒否し、自動解除しない", t => {
  const w = workspace(t);
  success(run(w.db, "const db=require('./db');db.kvSet('restore_marker','保持');console.log('{}');"));
  const before = fs.readFileSync(w.db), lock = w.db + ".restore-lock";
  fs.mkdirSync(lock, { mode: 0o700 });
  const result = run(w.db, readMarker);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /復元|restore-lock/);
  assert.ok(fs.existsSync(lock));
  assert.ok(fs.readFileSync(w.db).equals(before));
});

test("別の復元ロックをアプリの復元操作が取得・解除しない", t => {
  const w = workspace(t), src = source(w, "候補");
  const result = success(run(w.db, `const fs=require('node:fs'),assert=require('node:assert/strict'),db=require('./db');
    db.kvSet('restore_marker','保持');fs.mkdirSync(process.env.DB_PATH+'.restore-lock',{mode:0o700});
    const result=db.restoreFromUpload(${JSON.stringify(src)},'candidate.db');assert.match(result.error,/排他ロック/);
    console.log(JSON.stringify({locked:fs.existsSync(process.env.DB_PATH+'.restore-lock'),marker:db.kvGet('restore_marker')}));`));
  assert.equal(result.locked, true);
  assert.equal(result.marker, "保持");
});

test("安全網作成後とrename直前にも別接続の書込みを拒否する", t => {
  const w = workspace(t), src = source(w, "復元候補");
  const result = success(run(w.db, `const fs=require('node:fs'),assert=require('node:assert/strict'),Raw=require('better-sqlite3'),db=require('./db');
    db.kvSet('restore_marker','復元前');let backupBlocked=false,renameBlocked=false;
    function blocked(){let other;try{other=new Raw(process.env.DB_PATH,{timeout:0});
      assert.throws(()=>other.prepare("INSERT INTO app_kv(k,v) VALUES('racing-write','消えてはいけない書込')").run(),{code:'SQLITE_BUSY'});
    }finally{if(other)other.close();}}
    const prepare=Raw.prototype.prepare;Raw.prototype.prepare=function(sql){const stmt=prepare.call(this,sql);
      if(/VACUUM INTO/.test(sql)){const run=stmt.run.bind(stmt);stmt.run=(...args)=>{const value=run(...args);blocked();backupBlocked=true;return value;};}return stmt;};
    const rename=fs.renameSync;fs.renameSync=function(from,to){if(to===process.env.DB_PATH){
      assert.equal(db.kvGet('restore_marker'),'復元前');assert.ok(fs.existsSync(to+'.restore-lock'));blocked();renameBlocked=true;}return rename.call(this,from,to);};
    const result=db.restoreFromUpload(${JSON.stringify(src)},'candidate.db');assert.equal(result.ok,true,result.error);
    assert.throws(()=>db.kvGet('restore_marker'));console.log(JSON.stringify({backupBlocked,renameBlocked,restart:result.restart_required,
      locked:fs.existsSync(process.env.DB_PATH+'.restore-lock')}));`));
  assert.equal(result.backupBlocked, true);
  assert.equal(result.renameBlocked, true);
  assert.equal(result.restart, true);
  assert.equal(result.locked, false);
});

for (const stage of ["reserve", "vacuum", "publish", "install"]) test(`アプリ復元の${stage}失敗後は排他を解放し、別接続も利用できる`, t => {
  const w = workspace(t), src = source(w, "候補");
  const result = success(run(w.db, `const fs=require('node:fs'),assert=require('node:assert/strict'),Raw=require('better-sqlite3'),db=require('./db');
    db.kvSet('restore_marker','保持');const stage=${JSON.stringify(stage)},open=fs.openSync,prepare=Raw.prototype.prepare,rename=fs.renameSync;
    let reached=false;function fail(){reached=true;throw new Error('synthetic-'+stage);}
    fs.openSync=function(file,...args){if(stage==='reserve'&&String(file).includes('.pending-prerestore_'))fail();return open.call(this,file,...args);};
    Raw.prototype.prepare=function(sql){if(stage==='vacuum'&&/VACUUM INTO/.test(sql))fail();return prepare.call(this,sql);};
    fs.renameSync=function(from,to){if((stage==='publish'&&String(from).includes('.pending-prerestore_'))||
      (stage==='install'&&to===process.env.DB_PATH))fail();return rename.call(this,from,to);};
    const result=db.restoreFromUpload(${JSON.stringify(src)},'candidate.db');assert.ok(reached,JSON.stringify(result));
    assert.match(result.error,stage==='reserve'?/安全網/:new RegExp('synthetic-'+stage));
    db.kvSet('restore_marker','復元中止後も保存可能');const other=new Raw(process.env.DB_PATH,{timeout:0});
    assert.equal(other.pragma('journal_mode',{simple:true}),'wal');
    assert.equal(other.prepare("SELECT v FROM app_kv WHERE k='restore_marker'").get().v,'復元中止後も保存可能');
    other.prepare("INSERT INTO app_kv(k,v) VALUES('after-abort','別接続の保存')").run();other.close();
    assert.equal(db.kvGet('after-abort'),'別接続の保存');assert.equal(result.restart_required,false);
    console.log(JSON.stringify({result,marker:db.kvGet('restore_marker'),
      locked:fs.existsSync(process.env.DB_PATH+'.restore-lock')}));`));
  assert.equal(result.marker, "復元中止後も保存可能");
  assert.equal(result.locked, false);
});

test("復元中止後の排他解除に失敗したら接続を閉じ、再起動を要求する", t => {
  const w = workspace(t), src = source(w, "候補");
  const result = success(run(w.db, `const fs=require('node:fs'),assert=require('node:assert/strict'),Raw=require('better-sqlite3'),db=require('./db');
    db.kvSet('restore_marker','保持');const rename=fs.renameSync,pragma=Raw.prototype.pragma;
    let failed=false;fs.renameSync=function(from,to){if(to===process.env.DB_PATH){failed=true;throw new Error('synthetic-install');}return rename.call(this,from,to);};
    Raw.prototype.pragma=function(sql,...args){if(failed&&/locking_mode\\s*=\\s*NORMAL/i.test(sql))throw new Error('synthetic-unlock');return pragma.call(this,sql,...args);};
    const result=db.restoreFromUpload(${JSON.stringify(src)},'candidate.db');assert.match(result.error,/synthetic-unlock/);
    assert.equal(result.restart_required,true);assert.throws(()=>db.kvGet('restore_marker'));
    const other=new Raw(process.env.DB_PATH,{timeout:0});assert.equal(other.prepare("SELECT v FROM app_kv WHERE k='restore_marker'").get().v,'保持');other.close();
    console.log(JSON.stringify({result,locked:fs.existsSync(process.env.DB_PATH+'.restore-lock')}));`));
  assert.equal(result.locked, false);
});

test("rename後の同期エラーでも旧接続を閉じ、再起動が必要と返す", t => {
  const w = workspace(t), src = source(w, "差替後の候補");
  const result = success(run(w.db, `const fs=require('node:fs'),assert=require('node:assert/strict'),db=require('./db');
    db.kvSet('restore_marker','差替前');const rename=fs.renameSync,sync=fs.fsyncSync;let installed=false;
    fs.renameSync=function(from,to){const result=rename.call(this,from,to);if(to===process.env.DB_PATH)installed=true;return result;};
    fs.fsyncSync=function(fd){if(installed)throw new Error('synthetic-after-rename');return sync.call(this,fd);};
    const result=db.restoreFromUpload(${JSON.stringify(src)},'candidate.db');assert.ok(result.error);assert.equal(result.installed,true);
    assert.equal(result.restart_required,true);assert.throws(()=>db.kvGet('restore_marker'));console.log(JSON.stringify({result,
      locked:fs.existsSync(process.env.DB_PATH+'.restore-lock')}));`));
  assert.equal(result.locked, false);
  assert.equal(success(run(w.db, readMarker)).marker, "差替後の候補");
});

test("復旧元はprerestore優先でなく、撮影日時が最新の世代を選ぶ", t => {
  const w = workspace(t);
  const old = candidate(w, "prerestore_2026-12-01_12-00-00.db", source(w, "古い復元前"));
  const recent = candidate(w, "auto_2026-12-09_12-00-00.db", source(w, "新しい自動保存"));
  fs.utimesSync(old, new Date("2030-01-01"), new Date("2030-01-01"));
  fs.utimesSync(recent, new Date("2026-01-01"), new Date("2026-01-01"));
  corrupt(w);
  assert.equal(success(run(w.db, readMarker, { KTTA_RECOVERY_SNAPSHOT: path.basename(recent) })).marker, "新しい自動保存");
});

test("同じ撮影日時の候補だけはmtimeを補助にして選ぶ", t => {
  const w = workspace(t);
  const a = candidate(w, "auto_2026-12-09_12-00-00.db", source(w, "同時刻の先"));
  const b = candidate(w, "manual_2026-12-09_12-00-00.db", source(w, "同時刻の後"));
  fs.utimesSync(a, new Date("2026-12-09T12:00:01Z"), new Date("2026-12-09T12:00:01Z"));
  fs.utimesSync(b, new Date("2026-12-09T12:00:02Z"), new Date("2026-12-09T12:00:02Z"));
  corrupt(w);
  assert.equal(success(run(w.db, readMarker, { KTTA_RECOVERY_SNAPSHOT: path.basename(b) })).marker, "同時刻の後");
});

for (const kind of ["破損", "別スキーマ"]) {
  test(`最新候補が${kind}なら古い候補へ黙って戻らず起動を止める`, t => {
    const w = workspace(t);
    candidate(w, "manual_2026-12-01_12-00-00.db", source(w, "古い世代"));
    const latest = path.join(w.snapshots, "auto_2026-12-09_12-00-00.db");
    if (kind === "破損") fs.writeFileSync(latest, Buffer.alloc(4096, 0x58), { mode: 0o600 });
    else { const d = new Database(latest); d.exec("CREATE TABLE unrelated(id)"); d.close(); fs.chmodSync(latest, 0o600); }
    corrupt(w);
    const before = fs.readFileSync(w.db);
    const result = run(w.db, readMarker, { KTTA_RECOVERY_SNAPSHOT: path.basename(latest) });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /最新|手動/);
    assert.ok(fs.readFileSync(w.db).equals(before), "現DBは変更しない");
    assert.equal(fs.readdirSync(w.live).some(name => name.includes(".corrupt-")), false, "復元元の検証失敗では退避を作らない");
  });
}

test("空の現DBでも最新候補が壊れていれば初期化せず起動を止める", t => {
  const w = workspace(t);
  fs.mkdirSync(w.snapshots, { mode: 0o700 });
  fs.writeFileSync(path.join(w.snapshots, "auto_2026-12-09_12-00-00.db"), Buffer.alloc(4096, 0x58), { mode: 0o600 });
  fs.writeFileSync(w.db, Buffer.alloc(0), { mode: 0o600 });
  const result = run(w.db, readMarker, { KTTA_RECOVERY_SNAPSHOT: "auto_2026-12-09_12-00-00.db" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /最新|手動/);
});

for (const approval of ["", "manual_2026-12-01_12-00-00.db"]) {
  test(`${approval ? "古い候補だけ承認" : "未承認"}の起動は元の本体・WAL・SHMを変えず、退避を増やさない`, t => {
    const w = workspace(t);
    candidate(w, "manual_2026-12-01_12-00-00.db", source(w, "古い保存"));
    candidate(w, "auto_2026-12-09_12-00-00.db", source(w, "最新の保存"));
    corrupt(w, true);
    const originals = ["", "-wal", "-shm", "-journal"].map(suffix => fs.readFileSync(w.db + suffix));
    for (let retry = 0; retry < 2; retry++) {
      const result = run(w.db, readMarker, { KTTA_RECOVERY_SNAPSHOT: approval });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /KTTA_RECOVERY_SNAPSHOT/);
      assert.match(result.stderr, /auto_2026-12-09_12-00-00.db/);
      assert.match(result.stderr, /2026-12-09T12:00:00Z/);
      ["", "-wal", "-shm", "-journal"].forEach((suffix, i) => assert.ok(fs.readFileSync(w.db + suffix).equals(originals[i]), suffix + "は未変更"));
      assert.equal(fs.readdirSync(w.live).some(name => name.includes(".corrupt-")), false);
      assert.equal(fs.readdirSync(w.live).some(name => name.includes(".boot-check-")), false);
    }
  });
}

test("破損時は本体とWAL・SHMをprivateに退避してから復旧する", t => {
  const w = workspace(t);
  candidate(w, "auto_2026-12-09_12-00-00.db", source(w, "復旧候補"));
  corrupt(w, true);
  const originals = ["", "-wal", "-shm", "-journal"].map(suffix => fs.readFileSync(w.db + suffix));
  assert.equal(success(run(w.db, readMarker, { KTTA_RECOVERY_SNAPSHOT: "auto_2026-12-09_12-00-00.db" })).marker, "復旧候補");
  const archives = fs.readdirSync(w.live).filter(name => name.includes(".corrupt-"));
  const dir = archives.map(name => path.join(w.live, name)).find(file => fs.statSync(file).isDirectory());
  assert.ok(dir, "本体とsidecarをまとめた退避ディレクトリがある");
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  ["", "-wal", "-shm", "-journal"].forEach((suffix, i) => {
    const file = path.join(dir, path.basename(w.db) + suffix);
    assert.ok(fs.readFileSync(file).equals(originals[i]), "rawの" + suffix + "を保持する");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });
});

test("破損DBのWAL退避に失敗したら元DBを置換しない", t => {
  const w = workspace(t);
  candidate(w, "auto_2026-12-09_12-00-00.db", source(w, "置換してはいけない候補"));
  corrupt(w, true);
  const before = ["", "-wal", "-shm", "-journal"].map(suffix => fs.readFileSync(w.db + suffix));
  const result = run(w.db, `const fs=require('node:fs'),open=fs.openSync;fs.openSync=function(file,...args){
    if(String(file).includes('.corrupt-')&&String(file).endsWith('-wal'))throw new Error('synthetic-archive-failure');
    return open.call(this,file,...args);};${readMarker}`, { KTTA_RECOVERY_SNAPSHOT: "auto_2026-12-09_12-00-00.db" });
  assert.notEqual(result.status, 0);
  ["", "-wal", "-shm", "-journal"].forEach((suffix, i) => assert.ok(fs.readFileSync(w.db + suffix).equals(before[i]), suffix + "は未変更"));
});

test("起動復旧のrename失敗では切り離したWAL・SHMを元へ戻す", t => {
  const w = workspace(t);
  candidate(w, "auto_2026-12-09_12-00-00.db", source(w, "候補"));
  corrupt(w, true);
  const before = ["", "-wal", "-shm", "-journal"].map(suffix => fs.readFileSync(w.db + suffix));
  const result = run(w.db, `const fs=require('node:fs'),rename=fs.renameSync;fs.renameSync=function(from,to){
    if(to===process.env.DB_PATH)throw new Error('synthetic-install-failure');return rename.call(this,from,to);};${readMarker}`,
  { KTTA_RECOVERY_SNAPSHOT: "auto_2026-12-09_12-00-00.db" });
  assert.notEqual(result.status, 0);
  ["", "-wal", "-shm", "-journal"].forEach((suffix, i) => assert.ok(fs.readFileSync(w.db + suffix).equals(before[i]), suffix + "は元に戻る"));
});

test("管理者復元はcheckpointがbusyなら現DBを閉じず書込みを継続できる", t => {
  const w = workspace(t), src = source(w, "古い保存");
  const result = success(run(w.db, `const assert=require('node:assert/strict'),Raw=require('better-sqlite3'),db=require('./db');
    db.kvSet('restore_marker','読取開始');const reader=new Raw(process.env.DB_PATH);reader.exec('BEGIN');
    reader.prepare("SELECT * FROM app_kv").all();db.kvSet('restore_marker','直近の書込');
    const pragma=Raw.prototype.pragma;Raw.prototype.pragma=function(sql,...args){
      if(/wal_checkpoint/i.test(sql))pragma.call(this,'busy_timeout=0');return pragma.call(this,sql,...args);};
    const result=db.restoreFromUpload(${JSON.stringify(src)},'old.db');assert.ok(result.error,JSON.stringify(result));
    assert.ok(!result.restart_required,JSON.stringify(result));assert.equal(db.kvGet('restore_marker'),'直近の書込');
    reader.exec('ROLLBACK');reader.close();db.kvSet('restore_marker','中止後も保存可能');
    console.log(JSON.stringify({result,marker:db.kvGet('restore_marker')}));`));
  assert.equal(result.marker, "中止後も保存可能");
});

test("管理者が明示した古い世代は日時警告付きで復元できる", t => {
  const w = workspace(t);
  const name = "manual_2000-01-01_00-00-00.db";
  candidate(w, name, source(w, "明示選択した古い保存"));
  const result = success(run(w.db, `const db=require('./db');db.kvSet('restore_marker','復元前');
    const result=db.restoreSnapshot(${JSON.stringify(name)});console.log(JSON.stringify(result));`));
  assert.equal(result.ok, true, result.error);
  assert.equal(result.restart_required, true);
  assert.match(result.warning || "", /2000-01-01/);
  assert.equal(success(run(w.db, readMarker)).marker, "明示選択した古い保存");
});

test("管理者復元の準備検査に失敗したら安全網作成も置換も行わない", t => {
  const w = workspace(t), invalid = path.join(w.root, "unrelated.db");
  const d = new Database(invalid); d.exec("CREATE TABLE unrelated(id)"); d.close();
  const result = success(run(w.db, `const db=require('./db');db.kvSet('restore_marker','保持');
    const before=db.listSnapshots().length,result=db.restoreFromUpload(${JSON.stringify(invalid)},'unrelated.db');
    console.log(JSON.stringify({result,before,after:db.listSnapshots().length,marker:db.kvGet('restore_marker')}));`));
  assert.ok(result.result.error);
  assert.equal(result.marker, "保持");
  assert.equal(result.after, result.before);
});
