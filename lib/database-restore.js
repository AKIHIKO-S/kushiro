const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const Database = require("better-sqlite3");
const entryMailRecovery = require("./entry-mail-recovery");

function regularFile(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1) throw new Error("通常の単独DBファイルを指定してください");
  return st;
}

function validateDatabase(file) {
  regularFile(file);
  // スナップショットは単体で完結していること。付属WALの見落としを許さない。
  for (const ext of ["-wal", "-journal"]) {
    if (fs.existsSync(file + ext) && fs.statSync(file + ext).size > 0)
      throw new Error("復元元に未統合のWALまたはjournalがあります。単体バックアップを作成してください");
  }
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    db.pragma("trusted_schema = OFF");
    const rows = db.pragma("integrity_check");
    if (rows.length !== 1 || rows[0].integrity_check !== "ok") throw new Error("DBの整合性検査に失敗しました");
    const required = { tournaments: ["id", "name"], players: ["id", "name"],
      matches: ["id", "tournament_id", "event", "winner_name", "loser_name", "sets_json"] };
    for (const [table, columns] of Object.entries(required)) {
      const found = db.prepare("SELECT type FROM sqlite_master WHERE name=?").get(table);
      const available = found?.type === "table" ? db.pragma(`table_info(${table})`).map(c => c.name) : [];
      if (!columns.every(column => available.includes(column)))
        throw new Error("KTTAのDBではありません。大会・選手・試合の表と基本列が必要です");
    }
  } finally { db.close(); }
}

function syncFile(file) {
  const fd = fs.openSync(file, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function syncDirectory(dir) {
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function filesEqual(first, second) {
  if (fs.statSync(first).size !== fs.statSync(second).size) return false;
  const a = fs.openSync(first, "r"), b = fs.openSync(second, "r");
  try {
    const left = Buffer.allocUnsafe(256 * 1024), right = Buffer.allocUnsafe(left.length);
    let n;
    while ((n = fs.readSync(a, left, 0, left.length, null)) > 0) {
      if (fs.readSync(b, right, 0, n, null) !== n || !left.subarray(0, n).equals(right.subarray(0, n))) return false;
    }
    return true;
  } finally { fs.closeSync(a); fs.closeSync(b); }
}

function prepareRestore(source, destination) {
  validateDatabase(source);
  const input = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const output = fs.openSync(destination, "wx", 0o600);
    try {
      const block = Buffer.allocUnsafe(256 * 1024);
      let length;
      while ((length = fs.readSync(input, block, 0, block.length, null)) > 0)
        fs.writeFileSync(output, block.subarray(0, length));
    } finally { fs.closeSync(output); }
  } finally { fs.closeSync(input); }
  const db = new Database(destination, { fileMustExist: true });
  try {
    db.pragma("trusted_schema = OFF");
    db.pragma("foreign_keys = OFF");
    db.pragma("journal_mode = DELETE");
    // 端末セッションだけでなく、取消済みの古いコードによる再ログインも防ぐ。
    // 失効トリガーが購読・セッション表を参照するため、表を除くより先に実行する。
    for (const table of ["coach_accounts", "coach_members"]) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
      const update = db.prepare(`UPDATE ${table} SET login_code=? WHERE id=?`);
      for (const row of db.prepare(`SELECT id FROM ${table}`).all()) update.run("locked:" + crypto.randomUUID(), row.id);
    }
    // 取り消した端末ログインや通知購読を、過去のバックアップから復活させない。
    db.exec("DROP TABLE IF EXISTS main.auth_sessions; DROP TABLE IF EXISTS main.coach_subscriptions; DROP TABLE IF EXISTS main.push_subscriptions;");
    db.exec("DROP TABLE IF EXISTS main.player_access_codes;");
    entryMailRecovery.quarantine(db);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_kv'").get()) {
      // 送信枠を巻き戻さないための猶予。復元されたメールの照合保留とは独立している。
      db.prepare("INSERT INTO app_kv(k,v) VALUES ('mail_bulk_restore_hold_until',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
        .run(String(Date.now()+24*60*60_000));
    }
  } finally { db.close(); }
  validateDatabase(destination);
  syncFile(destination);
}

function checkpointForReplace(db) {
  const rows = db.pragma("wal_checkpoint(TRUNCATE)");
  if (rows.some(r => r.busy)) throw new Error("DBが使用中です。復元を中止しました");
  // 他の読み書き接続が残る場合はここで失敗する。WALを削除して押し通さない。
  if (db.pragma("journal_mode = DELETE", { simple: true }) !== "delete")
    throw new Error("DBを停止状態にできません。復元を中止しました");
  try {
    db.pragma("locking_mode = EXCLUSIVE");
    db.exec("BEGIN EXCLUSIVE; COMMIT;");
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    db.pragma("locking_mode = NORMAL");
    throw error;
  }
}

function acquireRestoreLock(destination) {
  const lock = path.resolve(destination) + ".restore-lock";
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code === "EEXIST") throw new Error("別の復元処理、または未完了の復元記録があります。状態を確認してから実行してください");
    throw error;
  }
  const identity = fs.lstatSync(lock);
  return () => {
    const current = fs.lstatSync(lock);
    if (current.dev !== identity.dev || current.ino !== identity.ino) throw new Error("復元の排他状態が変わりました");
    fs.rmdirSync(lock);
  };
}

function installPrepared(source, destination, { quarantineDirectory, handle } = {}) {
  validateDatabase(source);
  if (fs.existsSync(destination)) regularFile(destination);
  const detached = [];
  if (quarantineDirectory) {
    const archive = fs.lstatSync(quarantineDirectory);
    if (!archive.isDirectory() || (archive.mode & 0o777) !== 0o700)
      throw new Error("破損DBの退避先が安全ではありません");
    // 置換前の本体・sidecarが実際に保存されている場合だけ切り離す。
    for (const ext of ["", "-wal", "-shm", "-journal"]) {
      if (!fs.existsSync(destination + ext)) continue;
      regularFile(destination + ext);
      const saved = path.join(quarantineDirectory, path.basename(destination) + ext);
      regularFile(saved);
      if (!filesEqual(saved, destination + ext))
        throw new Error("退避後にDBが変更されました。復元を中止します");
    }
  } else {
    for (const ext of ["-wal", "-journal"]) {
      if (fs.existsSync(destination + ext) && fs.statSync(destination + ext).size > 0)
        throw new Error("復元先に未統合のWALまたはjournalが残っています。DBは変更していません");
    }
    if (fs.existsSync(destination) && (!handle?.open || path.resolve(handle.name) !== path.resolve(destination) ||
        handle.pragma("locking_mode", { simple: true }) !== "exclusive" ||
        handle.pragma("journal_mode", { simple: true }) !== "delete"))
      throw new Error("現在のDBを排他保持してから置き換えてください");
    if (handle?.open) {
      // 差し替え前にしか読めない最新の送信済み記録は、復元元より優先する。
      entryMailRecovery.reconcileBeforeReplace(source, handle);
      validateDatabase(source);
      syncFile(source);
    }
  }
  try {
    if (quarantineDirectory) {
      for (const ext of ["-wal", "-shm", "-journal"]) {
        if (!fs.existsSync(destination + ext)) continue;
        const saved = path.join(quarantineDirectory, "detached" + ext);
        if (fs.existsSync(saved)) throw new Error("切離し先が既に存在します");
        fs.renameSync(destination + ext, saved);
        detached.push({ original: destination + ext, saved });
      }
    } else {
      // 排他保持中の旧DBの空sidecarだけを除く。rename後の新DBには一切触れない。
      for (const ext of ["-wal", "-shm", "-journal"]) fs.rmSync(destination + ext, { force: true });
    }
    fs.renameSync(source, destination);
  } catch (error) {
    for (const item of detached.reverse()) fs.renameSync(item.saved, item.original);
    throw error;
  }
  try {
    syncDirectory(path.dirname(destination));
  } catch (error) {
    error.installed = true;
    throw error;
  }
}

module.exports = { validateDatabase, prepareRestore, checkpointForReplace, installPrepared, acquireRestoreLock, syncFile, syncDirectory };
