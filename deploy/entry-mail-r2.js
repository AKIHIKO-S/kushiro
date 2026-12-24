// メール受理済みの記録を大会DBとは別に遠隔へ退避し、復元後に二重送信を避けるため読み戻せるようにする。
"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { gzipSync, gunzipSync } = require("node:zlib");
const Database = require("better-sqlite3");
const { createJournal, journalPath, privateJournalExists, deliveryKey, deliveryFingerprint } = require("../lib/entry-mail-recovery");
const { recordSuccess } = require("../lib/entry-mail-r2-health");

const archiveName = "ktta-entry-mail-accepted-v1.json.gz";
const maxCompressed = 8 * 1024 * 1024;
const maxExpanded = 32 * 1024 * 1024;
const fingerprintPattern = /^[0-9a-f]{64}$/;
const validTime = n => Number.isSafeInteger(n) && n >= 0 && n <= 253402300799999;

function record(records, fingerprint, at) {
  if (typeof fingerprint !== "string" || !fingerprintPattern.test(fingerprint) || !validTime(at))
    throw new Error("送信記録の形式が不正です");
  records.set(fingerprint, Math.max(records.get(fingerprint) ?? 0, at));
}

function decode(bytes) {
  let archive;
  try {
    if (bytes.length > maxCompressed) throw new Error("size");
    archive = JSON.parse(gunzipSync(bytes, { maxOutputLength: maxExpanded }));
  } catch (_) { throw new Error("R2の送信記録が破損しているか、上限を超えています"); }
  if (archive?.version !== 1 || !validTime(archive.captured_at) || !archive.captured_at ||
      !Array.isArray(archive.accepted) || Object.keys(archive).length !== 3)
    throw new Error("R2の送信記録が対応形式ではありません");
  const accepted = new Map();
  for (const row of archive.accepted) {
    if (!Array.isArray(row) || row.length !== 2 || accepted.has(row[0]))
      throw new Error("R2の送信記録の行形式が不正です");
    record(accepted, row[0], row[1]);
  }
  return { captured_at: archive.captured_at, accepted };
}

function encode(accepted, capturedAt) {
  const json = JSON.stringify({ version: 1, captured_at: capturedAt, accepted: [...accepted].sort(([a], [b]) => a.localeCompare(b)) });
  if (Buffer.byteLength(json) > maxExpanded) throw new Error("送信記録の保存上限を超えています");
  const gzip = gzipSync(json);
  if (gzip.length > maxCompressed) throw new Error("送信記録の圧縮保存上限を超えています");
  return gzip;
}

function readDb(file, read) {
  const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 2500 });
  try {
    db.pragma("trusted_schema=OFF");
    return db.transaction(() => read(db))();
  } finally { db.close(); }
}

function collectAccepted(dbPath) {
  const accepted = new Map();
  const fromKey = (key, at) => record(accepted, deliveryFingerprint(key), at);
  if (!fs.lstatSync(dbPath, { throwIfNoEntry: false })?.isFile())
    throw new Error("申込DBを読み取り専用で確認できません");

  // 別台帳の導入前に受理された分と、受理応答を申込側にだけ保存できた分も拾う。
  readDb(dbPath, db => {
    for (const row of db.prepare("SELECT submission_id,recipient,sent_at FROM entry_mail_jobs WHERE state='sent'").iterate()) {
      fromKey(deliveryKey("entry", row.submission_id, row.recipient), row.sent_at || 0);
    }
    const changes = db.prepare(`SELECT id, state, applicant_sent, admin_sent, applicant_sent_at, admin_sent_at
      FROM entry_change_mail_jobs WHERE applicant_sent=1 OR admin_sent=1 OR state='sent'`);
    for (const row of changes.iterate()) {
      if (row.applicant_sent) fromKey(deliveryKey("change", row.id, "applicant"), row.applicant_sent_at || 0);
      if (row.admin_sent || (row.state === "sent" && !row.applicant_sent && !row.admin_sent))
        fromKey(deliveryKey("change", row.id, "admin"), row.admin_sent_at || 0);
    }
  });

  const journal = journalPath(dbPath);
  if (privateJournalExists(journal)) readDb(journal, db => {
    const has = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
    if (has.get("delivery")) {
      for (const row of db.prepare("SELECT key,updated_at FROM delivery WHERE state='sent'").iterate())
        fromKey(row.key, row.updated_at);
    }
    if (has.get("archived_acceptance")) {
      for (const row of db.prepare("SELECT fingerprint,accepted_at FROM archived_acceptance").iterate())
        record(accepted, row.fingerprint, row.accepted_at);
    }
  });
  return accepted;
}

function r2Storage(remote, command) {
  // 既存の非公開バケットを使い、申込DBを並べるディレクトリには送信記録を置かない。
  const bucket = /^(r2:[a-z0-9][a-z0-9-]{1,61}[a-z0-9])(?:\/[^\r\n]*)?$/.exec(remote)?.[1];
  if (!bucket) throw new Error("既存のR2バックアップ先を確認してください");
  const object = bucket + "/" + archiveName;
  const cat = () => command(["cat", object, "--count", String(maxCompressed + 1)]);
  return {
    read() {
      const list = command(["lsf", bucket + "/", "--files-only", "--include", "/" + archiveName]);
      return list.toString().split(/\r?\n/).includes(archiveName) ? cat() : null;
    },
    writeAndVerify(bytes) {
      // 本番のDB退避と同じ、ファイルを指定する転送を使う。
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-entry-mail-r2-"));
      try {
        const file = path.join(dir, archiveName);
        fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
        command(["copy", file, bucket + "/", "--no-traverse", "--ignore-times"]);
        if (!cat().equals(bytes)) throw new Error("R2への書き込み後に内容の一致を確認できません");
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    },
  };
}

function backup(dbPath, storage, now = Date.now()) {
  const previousBytes = storage.read();
  const previous = previousBytes ? decode(previousBytes) : { captured_at: 0, accepted: new Map() };
  const accepted = collectAccepted(dbPath);
  let changed = false;
  // 新サーバーからの更新でも、既にR2にある受付済みの記録を減らさない。
  for (const [key, at] of accepted) {
    if (!previous.accepted.has(key) || at > previous.accepted.get(key)) changed = true;
    record(previous.accepted, key, at);
  }
  const upload = !previousBytes || changed;
  if (upload) storage.writeAndVerify(encode(previous.accepted, Math.max(now, previous.captured_at)));
  return { activity: upload ? "uploaded_and_verified" : "existing_verified",
    count: previous.accepted.size, captured_at: upload ? Math.max(now, previous.captured_at) : previous.captured_at };
}

function recover(dbPath, storage) {
  const bytes = storage.read();
  if (!bytes) throw new Error("R2に送信記録がありません。未確認分は保留します");
  const archive = decode(bytes);
  // 申込DBや送信待ちには触らない。受理済みと確認できる記録だけを別台帳へ足す。
  const journal = createJournal(journalPath(dbPath));
  try { journal.mergeArchivedAcceptance(archive.accepted); }
  finally { journal.close(); }
  return { activity: "acceptance_imported", count: archive.accepted.size, captured_at: archive.captured_at };
}

if (require.main === module) {
  try {
    const action = process.argv[2];
    if (process.argv.length !== 3 || !["backup", "recover"].includes(action))
      throw new Error("backup または recover を指定してください");
    process.umask(0o077);
    const command = args => {
      try {
        return execFileSync(process.env.RCLONE_CMD || "rclone",
          ["--contimeout", "8s", "--timeout", "20s", "--retries", "1", "--low-level-retries", "2", ...args], {
            env: { PATH: process.env.PATH, HOME: os.homedir(), ...(process.env.RCLONE_CONFIG ? { RCLONE_CONFIG: process.env.RCLONE_CONFIG } : {}) },
            stdio: ["ignore", "pipe", "pipe"], timeout: 30000, maxBuffer: maxCompressed + 2048,
          });
      } catch (error) {
        const stderr = String(error.stderr || "");
        // バケット情報や認証情報を含み得るため、既知の応答コードだけを記録する。
        const category = stderr.match(/\b(?:AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch|MissingContentLength|NotImplemented|InvalidArgument|InvalidRequest|NoSuchBucket|NoSuchKey|ServiceUnavailable|InternalError|SlowDown)\b/)?.[0];
        const http = stderr.match(/status\s*code\s*[:=]?\s*([45]\d\d)\b/i)?.[1];
        throw new Error("R2処理に失敗しました (" + [args[0], error.code || error.status || "timeout", category, http].filter(Boolean).join(" ") + ")");
      }
    };
    const dbPath = process.env.DB_PATH || "/var/data/tournament.db";
    const storage = r2Storage(process.env.OFFSITE_R2_REMOTE || "r2:ktta-backups/db/", command);
    const result = (action === "backup" ? backup : recover)(dbPath, storage);
    // R2上の世代が変わらなくても、この回の正常終了を別に記録する。
    if (action === "backup") recordSuccess(dbPath, result.count);
    console.log("[entry-mail-r2] " + JSON.stringify({ ...result, captured_at: new Date(result.captured_at).toISOString() }));
  } catch (error) {
    console.error("[entry-mail-r2] " + error.message);
    process.exitCode = 1;
  }
}

module.exports = { r2Storage, backup, recover, decode };
