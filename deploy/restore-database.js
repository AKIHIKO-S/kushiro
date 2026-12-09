#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { validateDatabase, prepareRestore, checkpointForReplace, installPrepared, acquireRestoreLock, syncFile, syncDirectory } = require("../lib/database-restore");

process.umask(0o077);
const app = process.env.APP_DIR || path.join(__dirname, "..");
// 明示した未作成の復元先も尊重し、別の本番DBへ勝手にフォールバックしない。
const target = path.resolve(process.env.DB_FILE || process.env.DB_PATH ||
  (fs.existsSync("/var/data/tournament.db") ? "/var/data/tournament.db" : path.join(app, "data/tournament.db")));
const backups = path.resolve(process.env.BACKUP_DIR || path.join(path.dirname(target), "backups"));
const service = process.env.SERVICE_NAME || "ktta";
const args = process.argv.slice(2);
const offline = args.includes("--offline"), check = args.includes("--check"), damaged = args.includes("--damaged");
const stampPattern = /^ktta-\d{8}-\d{6}\.db\.gz$/;
function files() {
  if (!fs.existsSync(backups)) return [];
  return fs.readdirSync(backups).filter(n => stampPattern.test(n)).sort().reverse();
}
function privateDirectory(dir) {
  const existed = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const current = fs.existsSync(target) ? fs.lstatSync(target) : fs.statSync(path.dirname(target));
  if (fs.existsSync(target) && (!current.isFile() || current.nlink !== 1)) throw new Error("DBの所有者を確認できません");
  if (!existed && process.geteuid() === 0) {
    fs.chownSync(dir, current.uid, current.gid);
  }
  const st = fs.lstatSync(dir);
  const owner = current.uid;
  if (!st.isDirectory() || (st.mode & 0o777) !== 0o700 ||
      (st.uid !== process.geteuid() && !(process.geteuid() === 0 && st.uid === owner)))
    throw new Error("退避先は実行者またはDB所有者の0700の専用フォルダーにしてください: " + dir);
}
function ctl(action) {
  const command = process.geteuid() === 0 || action === "is-active" ? "systemctl" : "sudo";
  const params = command === "sudo" ? ["-n", "systemctl", action, service] : [action, service];
  return spawnSync(command, params, { encoding: "utf8", timeout: 30000 });
}
function stopped() {
  const r = ctl("is-active");
  if (r.status === 0) return false;
  if (r.status === 3) return true;
  if (offline) return true;
  throw new Error("サービスの停止状態を確認できません。手動で全接続を停止し、--offlineで再実行してください");
}
function copyRaw(source, destination) {
  const st = fs.lstatSync(source);
  if (!st.isFile() || st.nlink !== 1) throw new Error("リンクや特殊ファイルは退避・復元できません");
  const input = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const output = fs.openSync(destination, "wx", 0o600);
    try {
      const block = Buffer.allocUnsafe(256 * 1024);
      let n;
      while ((n = fs.readSync(input, block, 0, block.length, null)) > 0) fs.writeFileSync(output, block.subarray(0, n));
      fs.fsyncSync(output);
    } finally { fs.closeSync(output); }
  } finally { fs.closeSync(input); }
}

function readConfirmation() {
  const byte = Buffer.alloc(1), bytes = [];
  while (bytes.length < 4096) {
    if (!fs.readSync(0, byte, 0, 1, null)) throw new Error("入力がないため復元を中断しました");
    if (byte[0] === 10) return Buffer.from(bytes).toString("utf8").replace(/\r$/, "");
    bytes.push(byte[0]);
  }
  throw new Error("確認入力が長すぎるため復元を中断しました");
}

async function waitForHealth() {
  const port = String(process.env.PORT || "3000");
  if (!/^\d+$/.test(port)) throw new Error("起動確認用のPORTが不正です");
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch("http://127.0.0.1:" + port + "/api/health", { signal: AbortSignal.timeout(1000) });
      if (response.ok && (await response.json()).ok === true && !stopped()) return;
    } catch (_) { /* 起動待ちの接続拒否だけでは完了にしない。 */ }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error("DBは復元済みですが起動後の応答確認に失敗しました。旧DBには自動で戻していません");
}

async function main() {
  if (args.includes("--help") || args.includes("-h")) {
    console.log("KTTA DB復元: restore.sh [--check] [--offline] [--damaged] [日時または.db.gzパス]\n--check: ファイル検査のみ。DB・サービスを変更しません\n--offline: サービス管理外で全接続を停止済みの場合のみ\n--damaged: 壊れたDBを本体・WALごと退避して復元します。正常DBには使用不可\n--list: 世代一覧。省略時はファイル名の日時が最新の世代を選びます\n復元はバックアップ時点へ戻ります。現在のデータは必ず別途退避します。");
    return;
  }
  if (args.includes("--list") || args.includes("-l")) { console.log("保存済みバックアップ:\n" + files().join("\n")); return; }
  const positional = args.filter(a => !["--offline", "--check", "--damaged"].includes(a));
  if (positional.length > 1 || positional.some(a => a.startsWith("--"))) throw new Error("引数が正しくありません。--helpを確認してください");
  const selected = positional[0];
  const source = selected ? (fs.existsSync(selected) ? path.resolve(selected) : path.join(backups, "ktta-" + selected + ".db.gz")) : path.join(backups, files()[0] || "なし");
  const st = fs.lstatSync(source);
  if (!st.isFile() || st.nlink !== 1 || st.size > 512 * 1024 * 1024) throw new Error("復元元の種類・容量を確認してください");
  if (source === target) throw new Error("現在のDB自身は復元元に指定できません");
  // 検査だけなら復元先のディレクトリーも作成しない。
  const work = fs.mkdtempSync(path.join(check ? os.tmpdir() : path.dirname(target), ".ktta-restore-"));
  let releaseLock, handle, restart = false, installed = false, serviceStarted = false;
  try {
    const extracted = path.join(work, "source.db"), prepared = path.join(work, "prepared.db");
    if (/\.gz$/i.test(source)) {
      try { fs.writeFileSync(extracted, zlib.gunzipSync(fs.readFileSync(source), { maxOutputLength: 512 * 1024 * 1024 }), { flag: "wx", mode: 0o600 }); }
      catch (_) { throw new Error("gzipの解凍・検査に失敗しました。現在のDBは変更していません"); }
    } else { validateDatabase(source); copyRaw(source, extracted); }
    prepareRestore(extracted, prepared);
    console.log("復元元の検査に成功: " + path.basename(source));
    if (check) return;
    if (!fs.existsSync(target) && process.geteuid() === 0) {
      const parent = fs.statSync(path.dirname(target));
      fs.chownSync(prepared, parent.uid, parent.gid);
    }
    if (fs.existsSync(target)) {
      const current = fs.lstatSync(target);
      if (!current.isFile() || current.nlink !== 1) throw new Error("復元先が通常の単独DBファイルではありません");
      if (process.geteuid() !== 0 && current.uid !== process.geteuid()) throw new Error("復元先の所有者ではありません");
    }
    releaseLock = acquireRestoreLock(target);
    privateDirectory(backups);
    console.log("復元先: " + target + "\n注意: バックアップ作成後の受付・修正は、このDB全体の復元では失われます。最新受付がないか確認してください。");
    const phrase = "復元 " + path.basename(source);
    console.log("実行する場合は次の世代名を入力してください: " + phrase);
    const answer = readConfirmation();
    if (answer !== phrase) throw new Error("復元を中断しました。DBは変更していません");
    if (!stopped()) {
      if (offline) throw new Error("サービスが動いています。--offlineでは上書きしません");
      const stopResult = ctl("stop");
      // 停止は成功したが確認が失敗した場合も、旧DBの起動を試みる。
      restart = stopResult.status === 0;
      if (!restart || !stopped()) throw new Error("サービスを停止できません。DBは変更していません");
    }
    let quarantineDirectory;
    if (fs.existsSync(target)) {
      const current = fs.statSync(target);
      if (process.geteuid() === 0) fs.chownSync(prepared, current.uid, current.gid);
      const safe = path.join(backups, "before-restore-" + new Date().toISOString().replace(/\D/g, "").slice(0, 14) + "-" + crypto.randomBytes(8).toString("hex") + ".db");
      if (damaged) {
        quarantineDirectory = safe + ".raw";
        fs.mkdirSync(quarantineDirectory, { mode: 0o700 });
        const probeDir = path.join(work, "probe"); fs.mkdirSync(probeDir, { mode: 0o700 });
        for (const ext of ["", "-wal", "-shm", "-journal"]) {
          if (!fs.existsSync(target + ext)) continue;
          copyRaw(target + ext, path.join(quarantineDirectory, path.basename(target) + ext));
          copyRaw(target + ext, path.join(probeDir, path.basename(target) + ext));
        }
        syncDirectory(quarantineDirectory); syncDirectory(backups);
        let healthy = false, probe;
        try {
          probe = new Database(path.join(probeDir, path.basename(target)), { fileMustExist: true });
          healthy = probe.pragma("integrity_check", { simple: true }) === "ok" &&
            probe.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get().n > 0;
        } catch (_) { /* 開けないDBも生データを残して明示復元できる。 */ }
        finally { if (probe) probe.close(); }
        if (healthy) throw new Error("現在のDBは正常です。--damagedでは復元しません");
        console.log("破損DBと付属WALを退避しました: " + quarantineDirectory);
      } else {
        handle = new Database(target, { fileMustExist: true });
        handle.pragma("busy_timeout = 1000");
        checkpointForReplace(handle);
        handle.prepare("VACUUM INTO ?").run(safe);
        validateDatabase(safe);
        if (process.geteuid() === 0) fs.chownSync(safe, current.uid, current.gid);
        syncFile(safe); syncDirectory(backups);
        console.log("最新データを退避しました: " + safe);
      }
    }
    try { installPrepared(prepared, target, { quarantineDirectory, handle }); installed = true; }
    catch (error) { installed = !!error.installed; throw error; }
    if (handle) { handle.close(); handle = null; }
    validateDatabase(target);
    // 起動処理は復元の排他中に開始させない。
    releaseLock(); releaseLock = null;
    if (restart) {
      restart = false;
      if (ctl("start").status !== 0 || stopped())
        throw new Error("DBの復元は完了しましたが、サービスの起動確認に失敗しました。古いDBへ自動で戻していません");
      await waitForHealth();
      serviceStarted = true;
    }
    console.log("[完了] 検査済みDBへ復元しました。ログインは再度必要です。受付・戦績の内容を確認してください。");
    if (!serviceStarted) console.log("サービスは復元前の停止状態を維持しています。運用再開前に起動してください。");
  } finally {
    if (handle) { handle.close(); handle = null; }
    if (releaseLock) { releaseLock(); releaseLock = null; }
    // 差し替え前に失敗したときだけ、変更していない旧DBで通常運用に戻す。
    if (restart && !installed) {
      if (ctl("start").status !== 0) console.error("[ERROR] 旧DBでのサービス再起動に失敗しました。手動確認してください");
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
}
main().catch(error => { console.error("[ERROR] " + error.message); process.exitCode = 1; });
