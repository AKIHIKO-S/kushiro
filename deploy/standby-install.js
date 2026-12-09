// 待機用の取込み台帳を確定してから、共通の検証・原子的DB差替を使う。
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { validateDatabase, prepareRestore, checkpointForReplace, installPrepared, acquireRestoreLock, syncFile, syncDirectory } = require("../lib/database-restore");
const MAX_BACKUP_BYTES = 512 * 1024 * 1024;

async function expandBackup(source, destination) {
  process.umask(0o077);
  let input, output, created = false, complete = false;
  try {
    input = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(input);
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_BACKUP_BYTES) throw new Error("input_limit");
    output = fs.openSync(destination, "wx", 0o600);
    created = true;
    let size = 0;
    const bounded = new Transform({ transform(chunk, _encoding, callback) {
      size += chunk.length;
      callback(size > MAX_BACKUP_BYTES ? new Error("output_limit") : null, size > MAX_BACKUP_BYTES ? undefined : chunk);
    } });
    // pipelineが成功時も中断時も閉じる。作業用DBの永続化はprepareRestoreで行う。
    const reader = fs.createReadStream(source, { fd: input }); input = undefined;
    const writer = fs.createWriteStream(destination, { fd: output }); output = undefined;
    await pipeline(reader, zlib.createGunzip(), bounded, writer);
    complete = true;
  } catch (_) {
    // 外部ファイルの内容・gzipメタデータをエラー表示へ転載しない。
    throw new Error("gzipが壊れています、または圧縮元・展開後が512MBを超えています。取り込みません。");
  } finally {
    if (input !== undefined) fs.closeSync(input);
    if (output !== undefined) fs.closeSync(output);
    if (created && !complete) fs.rmSync(destination, { force: true });
  }
}

function validGeneration(name) {
  const m = /^ktta-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.db\.gz$/.exec(name || "");
  if (!m) return false;
  const parts = m.slice(1).map(Number);
  const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]));
  return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()]
    .every((n, i) => n === parts[i]);
}

function requireStopped() {
  if (process.env.FORCE === "1") throw new Error("FORCE=1は使用できません");
  const command = process.env.SERVICE_ACTIVE_CMD;
  const r = command ? spawnSync("bash", ["-c", command]) : spawnSync("systemctl", ["is-active", "--quiet", "ktta"]);
  if (r.status === 0) throw new Error("kttaが動いています。DBは上書きしません");
  if (r.error || ![1, 3].includes(r.status)) throw new Error("kttaの停止を確認できません");
}

function privateFile(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.nlink !== 1 || st.uid !== process.geteuid() || (st.mode & 0o777) !== 0o600)
    throw new Error("取込台帳は所有者専用の通常ファイル・権限0600である必要があります");
}

function writePrivate(file, value) {
  const fd = fs.openSync(file, "wx", 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value) + "\n"); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

function databaseHash(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new Error("DBハッシュの対象を確認できません。手動確認してください");
    const hash = crypto.createHash("sha256"), chunk = Buffer.allocUnsafe(256 * 1024);
    let length;
    while ((length = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, length));
    return hash.digest("hex");
  } finally { fs.closeSync(fd); }
}

function requireUnchangedDatabase(file, expected) {
  const checkWal = () => {
    const wal = fs.lstatSync(file + "-wal", { throwIfNoEntry: false });
    if (wal && (!wal.isFile() || wal.size > 0)) throw new Error("取込後のDBにWALがあります。稼働後の可能性があるため手動確認してください");
  };
  checkWal();
  if (!fs.existsSync(file) || databaseHash(file) !== expected)
    throw new Error("現在のDBハッシュが取込直後と一致しません。稼働後の新受付を保護するため手動確認してください");
  checkWal();
}

function destinationOwner() {
  const user = process.env.APP_USER || (process.geteuid() === 0 ? "ktta" : String(process.geteuid()));
  const values = ["-u", "-g"].map(flag => {
    const result = spawnSync("id", [flag, user], { encoding: "utf8", timeout: 5000 });
    const value = String(result.stdout || "").trim();
    if (result.status !== 0 || !/^\d+$/.test(value)) throw new Error("DBの実行ユーザーの所有権を確認できません");
    return Number(value);
  });
  return { uid: values[0], gid: values[1] };
}

function ensureDestinationParent(parent, owner) {
  const missing = [];
  for (let dir = parent; !fs.existsSync(dir); dir = path.dirname(dir)) missing.push(dir);
  for (const dir of missing.reverse()) {
    // 競合して他者が作成した場所は所有権も権限も変更せず中止する。
    fs.mkdirSync(dir, { mode: 0o700 });
    const created = fs.statSync(dir);
    if (process.geteuid() === 0 || created.uid !== owner.uid || created.gid !== owner.gid)
      fs.chownSync(dir, owner.uid, owner.gid);
    syncDirectory(dir);
    syncDirectory(path.dirname(dir));
  }
}

function installStandby(source, destination, generation) {
  process.umask(0o077);
  requireStopped();
  if (!validGeneration(generation)) throw new Error("正規のバックアップ世代名を指定してください");
  validateDatabase(source);
  destination = path.resolve(destination);
  const parent = path.dirname(destination);
  const owner = destinationOwner();
  ensureDestinationParent(parent, owner);
  const releaseLock = acquireRestoreLock(destination);
  const stateDir = destination + ".standby";
  const watermark = path.join(stateDir, "watermark.json"), intent = path.join(stateDir, "intent.json");
  let work, handle, expectedHash, installed = false, ownIntent = false;
  try {
    try { fs.mkdirSync(stateDir, { mode: 0o700 }); }
    catch (e) { if (e.code !== "EEXIST") throw e; }
    const st = fs.lstatSync(stateDir);
    if (!st.isDirectory() || st.uid !== process.geteuid() || (st.mode & 0o777) !== 0o700)
      throw new Error("取込台帳には所有者専用のディレクトリ・権限0700が必要です");
    if (fs.lstatSync(path.join(stateDir, "lock"), { throwIfNoEntry: false }))
      throw new Error("旧standbyの排他記録が残っています。未完了の処理を手動確認してください");
    if (fs.existsSync(intent)) throw new Error("未完了の取込記録があります。DBと取込世代を照合してから手動復旧してください");
    const markExists = fs.existsSync(watermark);
    if (markExists) {
      privateFile(watermark);
      const mark = JSON.parse(fs.readFileSync(watermark, "utf8"));
      if (mark.version !== 1 || !validGeneration(mark.generation)) throw new Error("取込台帳の世代を確認できません");
      if (!/^[a-f0-9]{64}$/.test(mark.installed_sha256 || ""))
        throw new Error("取込台帳にDBハッシュがありません。稼働履歴を手動確認してください");
      if (generation <= mark.generation) throw new Error("同じ世代または古い世代は再取り込みしません");
      expectedHash = mark.installed_sha256;
      requireUnchangedDatabase(destination, expectedHash);
    } else if (fs.existsSync(destination) && process.env.STANDBY_INITIAL_GENERATION !== generation) {
      throw new Error("既存DBに取込履歴がありません。初回だけSTANDBY_INITIAL_GENERATIONに対象世代を明示してください");
    }
    work = fs.mkdtempSync(path.join(stateDir, "work-"));
    const prepared = path.join(work, "prepared.db");
    prepareRestore(source, prepared);
    let safety = null;
    requireStopped();
    if (fs.existsSync(destination)) {
      const current = fs.lstatSync(destination);
      if (!current.isFile() || current.nlink !== 1) throw new Error("復元先は通常の単独DBファイルである必要があります");
      if (current.size === 0 && ["-wal", "-journal"].some(ext => fs.existsSync(destination + ext) && fs.statSync(destination + ext).size > 0))
        throw new Error("空DBに未統合のWALまたはjournalがあります。手動確認してください");
      handle = new Database(destination, { fileMustExist: true, timeout: 0 });
      handle.pragma("trusted_schema = OFF");
      // 初回の空DBは先に空スキーマを確定し、排他COMMITが空のjournalを残すのを避ける。
      if (current.size === 0) handle.exec("VACUUM");
      // 安全網より先に書込み排他を確保し、差替後まで接続を閉じない。
      checkpointForReplace(handle);
      if (current.size === 0 && handle.prepare("SELECT COUNT(*) n FROM sqlite_master").get().n !== 0)
        throw new Error("空DBの初期化中に内容が変更されました。新しいデータを保護するため中止します");
      safety = path.join(stateDir, "before-" + Date.now() + "-" + crypto.randomBytes(8).toString("hex") + ".prev.db");
      fs.closeSync(fs.openSync(safety, "wx", 0o600));
      if (current.size > 0) {
        handle.prepare("VACUUM INTO ?").run(safety);
        validateDatabase(safety);
      }
      syncFile(safety);
      syncDirectory(stateDir);
      fs.chownSync(prepared, current.uid, current.gid);
    } else fs.chownSync(prepared, owner.uid, owner.gid);
    syncFile(prepared);
    requireStopped();
    if (expectedHash) requireUnchangedDatabase(destination, expectedHash);
    // 認証状態を除いた取込内容のハッシュを保存し、差替後の新受付を正本として上書きしない。
    const installedHash = databaseHash(prepared);
    writePrivate(intent, { version: 1, generation, installed_sha256: installedHash, safety_backup: safety }); ownIntent = true;
    syncDirectory(stateDir);
    try { installPrepared(prepared, destination, { handle }); installed = true; }
    catch (e) { if (e.installed) installed = true; throw e; }
    const result = { version: 1, generation, installed_sha256: installedHash, installed_at: new Date().toISOString(), safety_backup: safety };
    const next = path.join(work, "watermark.json");
    writePrivate(next, result);
    fs.renameSync(next, watermark);
    syncDirectory(stateDir);
    fs.unlinkSync(intent); ownIntent = false;
    syncDirectory(stateDir);
    return result;
  } catch (error) {
    if (ownIntent && !installed) { fs.unlinkSync(intent); ownIntent = false; syncDirectory(stateDir); }
    if (installed) error.message = "DB差替後の台帳確定に失敗しました。再取り込みせず手動確認してください: " + error.message;
    throw error;
  } finally {
    try { if (handle) handle.close(); }
    finally {
      try { if (work) fs.rmSync(work, { recursive: true, force: true }); }
      finally { releaseLock(); }
    }
  }
}

if (require.main === module) {
  (async () => {
    const args = process.argv.slice(2);
    if (args[0] === "--expand" && args.length === 3) return expandBackup(args[1], args[2]);
    const [source, destination, generation] = args;
    if (args.length !== 3 || !source || !destination || !generation)
      throw new Error("使い方: node standby-install.js <単体DB> <復元先DB> <バックアップ世代名> または --expand <gzip> <出力DB>");
    installStandby(source, destination, generation);
  })().catch(e => { console.error("[standby] [ERROR] " + e.message); process.exitCode = 1; });
}

module.exports = { installStandby, validGeneration, expandBackup, ensureDestinationParent };
