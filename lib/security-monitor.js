// 不審な入力やログイン失敗の集中を監視する。通知と監査に必要な範囲で記録し、申込の本文は保存しない。
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const Database = require("better-sqlite3");

const minute = 60_000;
const securityAlertsPaused = () => fs.existsSync("/etc/ktta-security-notifications.paused");
const labels = {
  login: "ログイン失敗の集中",
  denied: "権限のない操作の集中",
  input: "不審な入力の検知",
  proof: "オーナーキーの照合失敗",
  approved: "重要操作の本人確認",
  emergency: "緊急ログインの使用",
  critical: "重要操作の実行",
  recovery: "管理端末からの権限復旧",
};

// 判定は監査専用。本文や該当文字列を保存せず、入力の拒否・本人確認の代用にしない。
const indicators = [
  ["SQL操作の疑い", /\bunion\s+(?:all\s+)?select\b|;\s*(?:drop|alter|truncate)\s+table\b|['"]\s*or\s+\d+\s*=\s*\d+/i],
  ["スクリプトの疑い", /<\s*script\b|\bon(?:error|load)\s*=/i],
  ["不正なパスの疑い", /(?:^|[\\/])\.\.[\\/]/],
];
function suspiciousInput(req) {
  let remaining = 16_384, fields = 192;
  function scan(value, depth) {
    if (remaining <= 0 || --fields < 0 || depth > 6) return false;
    if (typeof value === "string") {
      const part = value.slice(0, Math.min(4096, remaining));
      remaining -= part.length;
      return indicators.find(([, pattern]) => pattern.test(part))?.[0];
    }
    if (!value || typeof value !== "object" || Buffer.isBuffer(value)) return false;
    for (const key in value) {
      if (fields <= 0 || remaining <= 0) break;
      if (!Object.hasOwn(value, key)) continue;
      const name = scan(key, depth + 1);
      if (name) return name;
      if (/password|passcode|key|token|code|secret|response|challenge|base64|^file$/i.test(key)) continue;
      const found = scan(value[key], depth + 1);
      if (found) return found;
    }
    return false;
  }
  let path = req.path.slice(0, 4096);
  try { path = decodeURIComponent(path); } catch { /* 不正な符号化は元のまま判定 */ }
  return scan(path, 0) || scan(req.query, 0) || scan(req.body, 0);
}

// 復元対象の大会DBから分離。端末の識別用に接続元を別鍵で仮名化する。
function createSecurityMonitor(filename, notify, now = Date.now, paused = securityAlertsPaused) {
  let db, key, sending = false;
  function open() {
    if (db) return db;
    if (filename !== ":memory:") {
      const fd = fs.openSync(filename, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
      try { fs.fchmodSync(fd, 0o600); } finally { fs.closeSync(fd); }
    }
    const conn = new Database(filename, { timeout: 250 });
    try {
      conn.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS salt (id INTEGER PRIMARY KEY, value BLOB NOT NULL);
        INSERT OR IGNORE INTO salt VALUES(1, randomblob(32));
        CREATE TABLE IF NOT EXISTS events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL,
          source TEXT NOT NULL, subject TEXT NOT NULL, method TEXT NOT NULL, route TEXT NOT NULL,
          status INTEGER NOT NULL, signal TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS events_source ON events(kind, source, at);
        CREATE INDEX IF NOT EXISTS events_subject ON events(kind, subject, at);
        CREATE TABLE IF NOT EXISTS alerts (
          kind TEXT PRIMARY KEY, detected INTEGER NOT NULL, retry INTEGER NOT NULL, sent INTEGER
        );
      `);
      key = conn.prepare("SELECT value FROM salt WHERE id=1").get().value;
      db = conn;
      return db;
    } catch (error) { conn.close(); throw error; }
  }
  function hash(type, value) {
    return value ? crypto.createHmac("sha256", key).update(type + ":" + value).digest("hex").slice(0, 20) : "";
  }
  function record(kind, { ip = "", subject = "", method = "", route = "", status = 0, signal = "" } = {}) {
    if (!Object.hasOwn(labels, kind)) throw new Error("監査対象外の種別です");
    const sql = open(), at = now();
    const source = hash("ip", ip), actor = hash("subject", subject);
    sql.transaction(() => {
      const saved = sql.prepare("INSERT INTO events(at,kind,source,subject,method,route,status,signal) VALUES(?,?,?,?,?,?,?,?)")
        .run(at, kind, source, actor, method, route, status, signal);
      if (saved.lastInsertRowid % 100 === 0) {
        sql.prepare("DELETE FROM events WHERE id<=? OR at<?").run(saved.lastInsertRowid - 20000, at - 90 * 1440 * minute);
      }
      if (kind === "approved") return;
      if (kind === "login" || kind === "denied") {
        const since = at - 5 * minute;
        const repeated = sql.prepare("SELECT 1 FROM events WHERE kind=? AND source=? AND at>=? LIMIT 1 OFFSET 4")
          .get(kind, source, since) || (actor && sql.prepare("SELECT 1 FROM events WHERE kind=? AND subject=? AND at>=? LIMIT 1 OFFSET 4")
          .get(kind, actor, since));
        if (!repeated && status !== 429) return;
      }
      // 宛先ごとに再試行・まとめ送りを独立させる。既存のキーは事務局用。
      const queue = sql.prepare(`INSERT INTO alerts(kind, detected, retry) VALUES(?,?,?)
        ON CONFLICT(kind) DO UPDATE SET detected=excluded.detected, retry=MAX(excluded.retry, alerts.sent+?)
        WHERE alerts.detected<=alerts.sent`);
      queue.run(kind, at, at, 30 * minute);
      queue.run("owner:" + kind, at, at, 30 * minute);
    })();
  }
  function observe(req, status, ip) {
    const route = typeof req.route?.path === "string" ? req.route.path : "";
    const subject = req.auth?.principal_id || (route === "/api/auth/admin/password" && typeof req.body?.email === "string"
      ? req.body.email.trim().toLowerCase().slice(0, 254) : "");
    const info = { ip, subject, method: req.method, route, status };
    if (req.ownerProofFailed) record("proof", info);
    else if (req.criticalAction && status >= 200 && status < 300) record("critical", info);
    else if (req.emergencyGrant && status === 200) record("emergency", info);
    else if (!req.ownerChallenge && [400,401,403,429].includes(status) && req.method === "POST" &&
      /^\/api\/(?:auth\/(?:\w+\/session|admin\/(?:password|code|backup-code|code\/resend|passkey\/verify|activate))|coach\/login|ref\/(?:session|verify-passcode))$/.test(route)) record("login", info);
    else if (!req.ownerChallenge && [401,403].includes(status)) record("denied", info);
    const signal = suspiciousInput(req);
    if (signal) record("input", { ...info, signal });
  }
  function alertDetails(row) {
    const personal = row.kind.startsWith("owner:");
    const kind = personal ? row.kind.slice(6) : row.kind;
    return { ...row, kind, label: labels[kind], recipient: personal ? "owner" : "office" };
  }
  async function flush() {
    if (sending || !notify || paused()) return;
    sending = true;
    try {
      const sql = open();
      for (const row of sql.prepare("SELECT * FROM alerts WHERE retry<=? AND (sent IS NULL OR detected>sent)").all(now())) {
        // 発送の途中でも、停止が指示されたら残りは未送信のまま保持する。
        if (paused()) break;
        let sent = false;
        const { label, recipient } = alertDetails(row);
        try { sent = await notify({ reason: label, at: row.detected, recipient }); } catch { /* 次回再試行 */ }
        if (sent) sql.prepare("UPDATE alerts SET sent=? WHERE kind=?").run(now(), row.kind);
        else {
          sql.prepare("UPDATE alerts SET retry=? WHERE kind=?").run(now() + 5 * minute, row.kind);
          console.error("[security] 通知を再試行します:", row.kind);
        }
      }
    } finally { sending = false; }
  }
  function report() {
    const sql = open();
    return {
      events: sql.prepare("SELECT * FROM events ORDER BY id DESC LIMIT 100").all().map(row => ({
        ...row, label: row.signal || ({ login: "ログイン失敗", denied: "アクセス拒否" })[row.kind] || labels[row.kind],
      })),
      alerts: sql.prepare("SELECT * FROM alerts ORDER BY detected DESC, kind").all().map(alertDetails),
    };
  }
  return { record, observe, flush, report, close: () => db?.close() };
}
module.exports = { createSecurityMonitor, securityAlertsPaused };
