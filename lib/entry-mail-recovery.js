// DB復元後の送信再開を管理する。復元前の送信記録と突き合わせ、配送済みの控えの二重送信を防ぐ。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const Database = require("better-sqlite3");

const marker = "entry_mail_recovery_version";
const recipients = ["applicant", "admin"];
const sendLeaseMs = 300000;

function ensureReview(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS entry_mail_recovery (
    kind TEXT NOT NULL CHECK(kind IN ('entry','change')),
    job_id TEXT NOT NULL,
    submission_id TEXT NOT NULL,
    recipient TEXT NOT NULL CHECK(recipient IN ('applicant','admin')),
    status TEXT NOT NULL CHECK(status IN ('held','queued','sent')),
    restored_at INTEGER NOT NULL,
    PRIMARY KEY(kind,job_id,recipient)
  );
  CREATE INDEX IF NOT EXISTS idx_entry_mail_recovery_submission ON entry_mail_recovery(submission_id,status);`);
}

function columns(db, table) {
  return new Set(db.pragma("table_info(" + table + ")").map(col => col.name));
}

// 復元で送ったか分からなくなったメールを保留する。未送信を確認するまで自動配送の対象に戻さない。
function quarantine(db, now = Date.now()) {
  db.transaction(() => {
    ensureReview(db);
    // 一度再送を許可した世代でも、復元し直したら現在の配送実績との照合が必要。
    db.exec("DELETE FROM entry_mail_recovery");
    if (columns(db, "entry_mail_jobs").has("state")) {
      db.prepare(`INSERT INTO entry_mail_recovery
        SELECT 'entry', submission_id, submission_id, recipient, 'held', ?
        FROM entry_mail_jobs WHERE state IN ('pending','sending','failed')`).run(now);
      db.exec("UPDATE entry_mail_jobs SET state='pending' WHERE state='sending'");
    }
    const changeCols = columns(db, "entry_change_mail_jobs");
    if (changeCols.has("state")) {
      for (const recipient of recipients) {
        const field = recipient + "_sent";
        if (!changeCols.has(field)) db.exec(`ALTER TABLE entry_change_mail_jobs ADD COLUMN ${field} INTEGER NOT NULL DEFAULT 0`);
        db.prepare(`INSERT INTO entry_mail_recovery
          SELECT 'change',id,submission_id,?,'held',? FROM entry_change_mail_jobs
          WHERE state IN ('pending','sending','failed') AND ${field}=0`).run(recipient, now);
      }
      db.exec("UPDATE entry_change_mail_jobs SET state='pending' WHERE state='sending'");
    }
    if (columns(db, "app_kv").has("k")) {
      db.prepare("INSERT OR REPLACE INTO app_kv(k,v) VALUES (?,?)").run(marker, "1");
    }
  })();
}

function migrateReview(db) {
  ensureReview(db);
  // 旧版が復元したDBも、24時間の経過の有無にかかわらず確認待ちにする。
  if (db.prepare("SELECT 1 FROM app_kv WHERE k='mail_bulk_restore_hold_until'").get() &&
      !db.prepare("SELECT 1 FROM app_kv WHERE k=?").get(marker)) quarantine(db);
}

function deliveryKey(kind, id, recipient) { return kind + ":" + id + ":" + recipient; }
function deliveryFingerprint(key) { return createHash("sha256").update(key).digest("hex"); }

function messageId(key) {
  return "<" + deliveryFingerprint(key) + "@kushirotta.jp>";
}

// claimの絞り込みにも実配送直前にも使う。引数は呼び出し側の固定SQL式だけ。
function eligible(kind, job, recipient) {
  return `NOT EXISTS (SELECT 1 FROM entry_mail_recovery r
    WHERE r.kind='${kind}' AND r.job_id=${job} AND r.recipient=${recipient} AND r.status<>'queued')`;
}

function setKnownSent(db, row, at) {
  const { kind, job_id: id, recipient } = row;
  if (!recipients.includes(recipient)) throw new Error("送信先が不正です");
  const fields = kind === "entry" ? columns(db, "entry_mail_jobs") : columns(db, "entry_change_mail_jobs");
  if (kind === "entry") {
    const date = fields.has("sent_at") ? ",sent_at=CASE WHEN sent_at>0 THEN sent_at ELSE @at END" : "";
    db.prepare(`UPDATE entry_mail_jobs SET state='sent',due_at=0${date} WHERE submission_id=@id AND recipient=@recipient`)
      .run({ id, recipient, at });
  } else if (fields.has(recipient + "_sent")) {
    const date = fields.has(recipient + "_sent_at")
      ? `,${recipient}_sent_at=CASE WHEN ${recipient}_sent_at>0 THEN ${recipient}_sent_at ELSE @at END` : "";
    db.prepare(`UPDATE entry_change_mail_jobs SET ${recipient}_sent=1${date} WHERE id=@id`).run({ id, at });
    if (recipients.every(side => fields.has(side + "_sent"))) {
      db.prepare(`UPDATE entry_change_mail_jobs SET state='sent',due_at=0
        WHERE id=? AND admin_sent=1 AND applicant_sent=1`).run(id);
    }
  }
  db.prepare("UPDATE entry_mail_recovery SET status='sent' WHERE kind=? AND job_id=? AND recipient=?")
    .run(kind, id, recipient);
}

// 復元先のDBへ切り替える前に、稼働中のDB側で確認できる送信結果を引き継ぐ。
function reconcileBeforeReplace(prepared, previous) {
  const db = new Database(prepared, { fileMustExist: true });
  try {
    if (!columns(db, "entry_mail_recovery").size) return;
    const entryCols = columns(previous, "entry_mail_jobs");
    const changeCols = columns(previous, "entry_change_mail_jobs");
    const entry = entryCols.has("state") ? previous.prepare("SELECT * FROM entry_mail_jobs WHERE submission_id=? AND recipient=?") : null;
    const change = changeCols.has("state") ? previous.prepare("SELECT * FROM entry_change_mail_jobs WHERE id=?") : null;
    db.transaction(() => {
      for (const row of db.prepare("SELECT * FROM entry_mail_recovery WHERE status='held'").all()) {
        const recipient = row.recipient;
        const old = row.kind === "entry" ? entry?.get(row.job_id, recipient) : change?.get(row.job_id);
        if (!old || old.submission_id !== row.submission_id) continue;
        if (row.kind === "entry" && old.state === "sent") setKnownSent(db, row, old.sent_at || 0);
        if (row.kind === "change" && (old[recipient + "_sent"] ||
            (recipient === "admin" && old.state === "sent" && !old.applicant_sent && !old.admin_sent))) {
          setKnownSent(db, row, old[recipient + "_sent_at"] || 0);
        }
      }
    })();
  } finally { db.close(); }
}

function journalPath(dbPath) { return dbPath === ":memory:" ? dbPath : path.resolve(dbPath) + ".entry-mail.db"; }

function privateJournalExists(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077))
    throw new Error("メールの送信記録を安全に開けません");
  return true;
}

function createJournal(dbFile) {
  let connection;
  function open() {
    if (connection) return connection;
    if (dbFile !== ":memory:") {
      if (!privateJournalExists(dbFile)) {
        try { fs.closeSync(fs.openSync(dbFile, "wx", 0o600)); }
        catch (error) { if (error.code !== "EEXIST") throw error; }
      }
      if (!privateJournalExists(dbFile))
        throw new Error("メールの送信記録を安全に開けません");
    }
    const db = new Database(dbFile, { timeout: 2500 });
    try {
      db.pragma("trusted_schema=OFF");
      db.pragma("journal_mode=WAL");
      db.pragma("synchronous=FULL");
      db.exec(`CREATE TABLE IF NOT EXISTS delivery (
        key TEXT PRIMARY KEY, state TEXT NOT NULL CHECK(state IN ('sent','unsent','unknown')),
        attempt TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS archived_acceptance (
        fingerprint TEXT PRIMARY KEY NOT NULL, accepted_at INTEGER NOT NULL
      );`);
    } catch (error) { db.close(); throw error; }
    connection = db;
    return db;
  }
  function get(key) {
    const db = open();
    const local = db.prepare("SELECT state,attempt,updated_at AS at FROM delivery WHERE key=?").get(key);
    if (local?.state === "sent") return local;
    const archived = db.prepare("SELECT accepted_at AS at FROM archived_acceptance WHERE fingerprint=?").get(deliveryFingerprint(key));
    return archived ? { state: "sent", attempt: "", at: archived.at } : local;
  }
  function mergeArchivedAcceptance(records) {
    const db = open();
    return db.transaction(() => {
      const save = db.prepare(`INSERT INTO archived_acceptance(fingerprint,accepted_at) VALUES (?,?)
        ON CONFLICT(fingerprint) DO UPDATE SET accepted_at=MAX(accepted_at,excluded.accepted_at)`);
      for (const [fingerprint, at] of records) save.run(fingerprint, at);
    }).immediate();
  }
  const active = row => row?.attempt && row.at > Date.now() - sendLeaseMs;
  function begin(key, verifiedOnly) {
    const db = open();
    return db.transaction(() => {
      const previous = get(key);
      // 再起動後も時間経過だけでは未送信と判断できない。
      if (previous?.state === "sent" || previous?.state === "unknown" || (verifiedOnly && previous?.state !== "unsent"))
        return { stopped: true, state: previous?.state || "unknown", at: previous?.at || 0 };
      const attempt = randomUUID();
      // SMTPへ渡す前に結果不明を確定する。プロセスが落ちた場合も未送信には戻さない。
      db.prepare("INSERT OR REPLACE INTO delivery(key,state,attempt,updated_at) VALUES (?,'unknown',?,?)")
        .run(key, attempt, Date.now());
      return { attempt };
    }).immediate();
  }
  function finish(key, reservation, state) {
    const db = open();
    if (state === "sent") {
      db.prepare("INSERT OR REPLACE INTO delivery(key,state,attempt,updated_at) VALUES (?,'sent','',?)")
        .run(key, Date.now());
    } else {
      db.prepare("UPDATE delivery SET state=?,attempt='',updated_at=? WHERE key=? AND state='unknown' AND attempt=?")
        .run(state === "unsent" ? "unsent" : "unknown", Date.now(), key, reservation.attempt);
    }
  }
  function verify(key, state) {
    const db = open();
    return db.transaction(() => {
      const previous = get(key);
      if (previous?.state === "sent") return state === "sent";
      if (state === "unsent" && active(previous)) return false;
      // 事務局が確認した日は送信日時ではない。手動の送信済み確認では時刻なしとする。
      db.prepare("INSERT OR REPLACE INTO delivery(key,state,attempt,updated_at) VALUES (?,?,'',?)")
        .run(key, state, state === "sent" ? 0 : Date.now());
      return true;
    }).immediate();
  }
  function close() {
    connection?.close();
    connection = undefined;
  }
  return { get, begin, finish, verify, mergeArchivedAcceptance, close };
}

module.exports = { quarantine, migrateReview, deliveryKey, deliveryFingerprint, messageId, eligible, setKnownSent,
  reconcileBeforeReplace, createJournal, journalPath, privateJournalExists };
