const crypto = require("node:crypto");
const fs = require("node:fs");
const { promisify } = require("node:util");
const Database = require("better-sqlite3");
const { SCHEMA, createLoginSecurity } = require("./login-security");
const { createOperatorBroadcasts } = require("./operator-broadcasts");

const scrypt = promisify(crypto.scrypt);
const hashToken = token => crypto.createHash("sha256").update(token).digest("hex");
const secret = () => crypto.randomBytes(32).toString("base64url");
const validToken = token => typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token);
const normalizeEmail = email => typeof email === "string" ? email.trim().toLowerCase() : "";
const validEmail = email => email.length <= 254 && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email);
const boundedPassword = value => typeof value === "string" && value.length <= 256 && [...value].length <= 128;
// オーナー方針(2026-11-19): 6文字以上で、英字・数字・記号をそれぞれ1つ以上含む。
// 短さは回数制限(ログイン1分8回/IP・同じメール宛て5分15回)と scrypt で補う。
const PASSWORD_MIN = 6;
// 氏名: 前後と連続の空白を整え、1〜40文字。制御文字と山括弧は入れさせない。
const normalizeName = value => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
const validName = name => [...name].length >= 1 && [...name].length <= 40 && !/[\u0000-\u001f\u007f<>]/.test(name);
const validPassword = value => boundedPassword(value) && [...value].length >= PASSWORD_MIN
  && /[A-Za-z]/.test(value) && /[0-9]/.test(value) && /[!-\/:-@\[-`{-~]/.test(value);
const SESSION_MS = 8 * 60 * 60 * 1000;
const INVITE_MS = 24 * 60 * 60 * 1000;
const RESET_MS = 60 * 60 * 1000;   // 本人が申し込むパスワード再設定のリンクは1時間だけ有効
// オーナー権限を持てる運営アカウントの上限。「全員オーナー」にならないよう、少数に固定する。
const MAX_OWNER_ACCOUNTS = 2;
const ENROLL_SESSION_MS = 15 * 60_000;

function createOperatorAccounts(tournamentDbPath) {
  let db;
  let hashing = 0;
  function sql() {
    if (db) return db;
    // 大会の復元によって、停止済みアカウントやログアウト済みセッションを復活させない。
    const filename = tournamentDbPath === ":memory:" ? ":memory:" : tournamentDbPath + ".operators.db";
    if (filename !== ":memory:") {
      fs.closeSync(fs.openSync(filename, "a", 0o600));
      fs.chmodSync(filename, 0o600);
    }
    db = new Database(filename);
    db.exec(`
      CREATE TABLE IF NOT EXISTS operator_accounts (
        id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT,
        disabled INTEGER NOT NULL DEFAULT 0, invite_hash TEXT UNIQUE, invite_expires INTEGER
      );
      CREATE TABLE IF NOT EXISTS operator_sessions (
        token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES operator_accounts(id),
        expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_operator_sessions_account ON operator_sessions(account_id);
      CREATE TABLE IF NOT EXISTS operator_login_audit (
        id INTEGER PRIMARY KEY, account_id TEXT NOT NULL,
        occurred_at INTEGER NOT NULL, method TEXT NOT NULL
      );
    `);
    // 既存の運営アカウントDBへ非破壊で列を足す(既定は権限なし)。
    const cols = db.prepare("PRAGMA table_info(operator_accounts)").all().map(c => c.name);
    if (!cols.includes("owner_granted")) db.exec("ALTER TABLE operator_accounts ADD COLUMN owner_granted INTEGER NOT NULL DEFAULT 0");
    // 誰のアドレスかを一覧で分かるようにする氏名。監査ログには複製しない。
    if (!cols.includes("display_name")) db.exec("ALTER TABLE operator_accounts ADD COLUMN display_name TEXT NOT NULL DEFAULT ''");
    // 役員の自己登録(オーナーが承認するまでログインできない)。既存のアカウントは承認済み(既定1)。
    if (!cols.includes("approved")) db.exec("ALTER TABLE operator_accounts ADD COLUMN approved INTEGER NOT NULL DEFAULT 1");
    if (!cols.includes("passkey_remind_after")) db.exec("ALTER TABLE operator_accounts ADD COLUMN passkey_remind_after INTEGER NOT NULL DEFAULT 0");
    // いつ本人確認をしたログインか。パスキーの登録などは、直近のログインでだけ受け付ける(既存の行は0=古い)。
    const sessionCols = db.prepare("PRAGMA table_info(operator_sessions)").all().map(c => c.name);
    if (!sessionCols.includes("created")) db.exec("ALTER TABLE operator_sessions ADD COLUMN created INTEGER NOT NULL DEFAULT 0");
    if (!sessionCols.includes("auth_method")) db.exec("ALTER TABLE operator_sessions ADD COLUMN auth_method TEXT NOT NULL DEFAULT ''");
    // 2段階認証とパスキーの表
    db.exec(SCHEMA);
    return db;
  }
  const security = createLoginSecurity(sql);
  async function derive(password, salt) {
    if (hashing >= 4) return null;
    hashing++;
    try {
      return await scrypt(password, salt, 64, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
    } finally { hashing--; }
  }
  function issue(email) {
    const db = sql();
    const token = secret();
    const account = db.prepare(`
      INSERT INTO operator_accounts (id, email, invite_hash, invite_expires)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(email) DO UPDATE SET invite_hash=excluded.invite_hash, invite_expires=excluded.invite_expires
      RETURNING id
    `).get(crypto.randomUUID(), email, hashToken(token), Date.now() + INVITE_MS);
    return { id: account.id, token };
  }
  // 本人によるパスワード再設定。利用中(設定済み・停止していない)のアカウントにだけ発行し、新規作成はしない。
  // 発行しても今のパスワードは、本人がリンクから設定し直すまで使える(第三者の申込で締め出されない)。
  function issueReset(email) {
    const db = sql();
    const token = secret();
    const row = db.prepare(`UPDATE operator_accounts SET invite_hash=?, invite_expires=?
      WHERE email=? AND disabled=0 AND approved=1 AND password_hash IS NOT NULL RETURNING id`)
      .get(hashToken(token), Date.now() + RESET_MS, email);
    return row ? { id: row.id, token } : null;
  }
  function cancelInvite(token) {
    sql().prepare("UPDATE operator_accounts SET invite_hash=NULL, invite_expires=NULL WHERE invite_hash=?").run(hashToken(token));
  }
  async function accept(token, password, name = "", { keepAuthenticators = false } = {}) {
    if (!validToken(token)) return {};
    const db = sql();
    const hash = hashToken(token);
    const row = db.prepare("SELECT id, password_hash FROM operator_accounts WHERE invite_hash=? AND invite_expires>?").get(hash, Date.now());
    if (!row) return {};
    // 初めて登録するときは氏名を必須にする(パスワード再設定のときは今の氏名を残す)
    if (!row.password_hash && !name) return { needName: true };
    const salt = crypto.randomBytes(16);
    const derived = await derive(password, salt);
    if (!derived) return { busy: true };
    return db.transaction(() => {
      const changed = db.prepare(`UPDATE operator_accounts SET password_hash=?, disabled=0, approved=1, invite_hash=NULL, invite_expires=NULL,
        display_name=CASE WHEN ?<>'' THEN ? ELSE display_name END
        WHERE id=? AND invite_hash=? AND invite_expires>?`)
        .run(`scrypt1:${salt.toString("hex")}:${derived.toString("hex")}`, name, name, row.id, hash, Date.now()).changes;
      if (!changed) return {};
      db.prepare("DELETE FROM operator_sessions WHERE account_id=?").run(row.id);
      security.forget(row.id, { keepAuthenticators });
      return { id: row.id };
    })();
  }
  // パスワードの確認だけをする。ログインはしない(このあとメールの確認が要る)。
  async function checkPassword(email, password) {
    const db = sql();
    const row = db.prepare("SELECT id, password_hash, approved FROM operator_accounts WHERE email=? AND disabled=0").get(email);
    const [, salt, digest] = (row?.password_hash || "").split(":");
    // 存在しないアドレスでも同じ計算量にし、応答時間からアカウントを推測させない。
    const derived = await derive(password, salt ? Buffer.from(salt, "hex") : Buffer.alloc(16));
    if (!derived) return { busy: true };
    if (!digest || !crypto.timingSafeEqual(derived, Buffer.from(digest, "hex"))) return {};
    // パスワードが合っていても、オーナーの承認前はログインさせない(合っている本人にだけ「承認待ち」と伝える)
    if (row.approved === 0) return { pending: true };
    return { id: row.id, passwordHash: row.password_hash };
  }
  // 本人確認(パスワード+メールの確認、またはパスキー)を終えた人にだけ呼ぶ。
  // passwordHash を渡したときは、確認中に停止・再設定されていないことも確かめる。
  function createSession(accountId, passwordHash = null, authMethod = "", loginMethod = "") {
    const db = sql();
    const token = secret();
    const now = Date.now();
    const expires = now + (authMethod === "enroll" ? ENROLL_SESSION_MS : SESSION_MS);
    return db.transaction(() => {
      db.prepare("DELETE FROM operator_sessions WHERE expires<=?").run(now);
      const saved = db.prepare(`INSERT INTO operator_sessions (token_hash, account_id, expires, created, auth_method)
        SELECT ?, id, ?, ?, ? FROM operator_accounts WHERE id=? AND disabled=0 AND approved=1
          AND password_hash IS NOT NULL AND (? IS NULL OR password_hash=?)
          AND (? <> 'email_otp' OR NOT EXISTS (SELECT 1 FROM operator_passkeys WHERE account_id=operator_accounts.id))`)
        .run(hashToken(token), expires, now, authMethod, accountId, passwordHash, passwordHash, authMethod);
      if (!saved.changes) return null;
      // 大会のDB復元で証跡が巻き戻らないよう、セッションと同じ運営アカウントDBに記録する。
      if (loginMethod) db.prepare("INSERT INTO operator_login_audit(account_id, occurred_at, method) VALUES (?,?,?)")
        .run(accountId, now, loginMethod);
      return { id: accountId, token, expires_at: new Date(expires).toISOString() };
    })();
  }
  function listLoginAudit() {
    return sql().prepare(`SELECT l.account_id, l.occurred_at, l.method, a.display_name AS name
      FROM operator_login_audit l LEFT JOIN operator_accounts a ON a.id=l.account_id
      ORDER BY l.id DESC LIMIT 200`).all();
  }
  function profile(id) {
    const row = sql().prepare("SELECT id, email, display_name FROM operator_accounts WHERE id=?").get(String(id || ""));
    return row ? { id: row.id, email: row.email, name: row.display_name || "" } : null;
  }
  function session(token) {
    if (!validToken(token) || !db && tournamentDbPath !== ":memory:" && !fs.existsSync(tournamentDbPath + ".operators.db")) return null;
    const row = sql().prepare(`SELECT account_id, expires, created, auth_method, email, owner_granted, display_name, passkey_remind_after FROM operator_sessions
      JOIN operator_accounts ON operator_accounts.id=operator_sessions.account_id
      WHERE token_hash=? AND expires>? AND disabled=0 AND approved=1`).get(hashToken(token), Date.now());
    // 最初のパスキー登録と同時に、他の端末を含めメール認証だけのセッションを無効にする。
    if (row?.auth_method === "email_otp") {
      if (security.hasPasskey(row.account_id)) return null;
      row.owner_granted = 0;
    }
    if (row?.auth_method === "email_operator") row.owner_granted = 0;
    // email は画面右上の「誰でログイン中か」の表示にだけ使う(本人のセッションにしか返さない)
    // owner_granted は毎回この行から読むため、剥奪・停止はログイン中の端末にも次の通信から効く。
    return row ? { principal_type: row.owner_granted ? "owner" : "admin", principal_id: row.account_id, scope: {}, expires_at: new Date(row.expires).toISOString(), kind: "account", email: row.email || "", name: row.display_name || "", signed_in_at: row.created, auth_method: row.auth_method,
      ...(row.auth_method === "email_otp" ? { passkey_prompt: row.created >= row.passkey_remind_after } : {}) } : null;
  }
  function deferPasskeyReminder(id) {
    sql().prepare("UPDATE operator_accounts SET passkey_remind_after=? WHERE id=?").run(Date.now() + 7 * 86_400_000, id);
  }
  function logout(token) {
    if (validToken(token) && (db || tournamentDbPath !== ":memory:" && fs.existsSync(tournamentDbPath + ".operators.db"))) {
      sql().prepare("DELETE FROM operator_sessions WHERE token_hash=?").run(hashToken(token));
    }
  }
  function disable(id) {
    const db = sql();
    return db.transaction(() => {
      // 停止したアカウントを後で再招待しても、オーナー権限は自動では戻さない。
      const result = db.prepare(`UPDATE operator_accounts SET disabled=1, owner_granted=0, invite_hash=NULL, invite_expires=NULL WHERE id=?`).run(id);
      db.prepare("DELETE FROM operator_sessions WHERE account_id=?").run(id);
      security.forget(id);
      return result.changes > 0;
    })();
  }
  function list({ withPasskeys = false } = {}) {
    return sql().prepare(`SELECT id, email, CASE WHEN disabled=1 THEN 'disabled'
      WHEN approved=0 AND password_hash IS NOT NULL THEN 'awaiting'
      WHEN password_hash IS NOT NULL THEN 'active' WHEN invite_expires>? THEN 'invited'
      ELSE 'pending' END AS status, owner_granted, display_name,
      EXISTS(SELECT 1 FROM operator_passkeys p WHERE p.account_id=operator_accounts.id) AS has_passkey
      FROM operator_accounts ORDER BY email`).all(Date.now())
      .map(({ owner_granted, display_name, has_passkey, ...row }) => ({ ...row, name: display_name || "", owner: owner_granted === 1,
        ...(withPasskeys ? { has_passkey: !!has_passkey } : {}) }));
  }
  // 氏名の登録・修正(オーナーが運営アカウントの表示名を直す)。空文字は「未登録」に戻す。
  function setName(id, name) {
    const v = String(name || "").trim();
    if (v && !validName(v)) return { error: "invalid" };
    const changes = sql().prepare("UPDATE operator_accounts SET display_name=? WHERE id=?").run(v, String(id || "")).changes;
    return changes ? { ok: true, name: v } : { error: "not_found" };
  }
  function isOwner(id) {
    return !!sql().prepare("SELECT 1 FROM operator_accounts WHERE id=? AND owner_granted=1").get(String(id || ""));
  }
  function isLastPasskeyOwner(id) {
    return isOwner(id) && security.hasPasskey(id) && !sql().prepare(`SELECT 1 FROM operator_accounts a
      WHERE a.id<>? AND a.disabled=0 AND a.approved=1 AND a.owner_granted=1 AND a.password_hash IS NOT NULL
      AND EXISTS(SELECT 1 FROM operator_passkeys p WHERE p.account_id=a.id)`).get(id);
  }
  function resetPasskeys(id) {
    const db = sql();
    return db.transaction(() => {
      const result = db.prepare(`UPDATE operator_accounts SET invite_hash=NULL, invite_expires=NULL
        WHERE id=? AND disabled=0 AND approved=1 AND password_hash IS NOT NULL`).run(id);
      if (!result.changes) return false;
      db.prepare("DELETE FROM operator_sessions WHERE account_id=?").run(id);
      security.forget(id);
      return true;
    })();
  }
  // オーナー権限の付与・剥奪。付与は「利用中(パスワード設定済み・停止していない)」のアカウントだけ、上限つき。
  function setOwner(id, granted) {
    const db = sql();
    return db.transaction(() => {
      const row = db.prepare("SELECT id, password_hash, disabled, owner_granted, approved FROM operator_accounts WHERE id=?").get(String(id || ""));
      if (!row) return { error: "not_found" };
      if (!granted) {
        db.prepare("UPDATE operator_accounts SET owner_granted=0 WHERE id=?").run(row.id);
        return { ok: true, changed: row.owner_granted === 1 };
      }
      if (row.disabled || !row.password_hash || row.approved === 0) return { error: "not_active" };
      if (row.owner_granted === 1) return { ok: true, changed: false };
      const count = db.prepare("SELECT COUNT(*) AS n FROM operator_accounts WHERE owner_granted=1 AND disabled=0").get().n;
      if (count >= MAX_OWNER_ACCOUNTS) return { error: "limit" };
      db.prepare("UPDATE operator_accounts SET owner_granted=1 WHERE id=?").run(row.id);
      return { ok: true, changed: true };
    })();
  }
  // 役員の自己登録。承認待ちで作り、ログインはオーナーの承認後。既に登録のあるアドレスは作らない(created:false)。
  // 承認待ちが溜まり続けないよう上限を設ける(迷惑登録でオーナーの画面を埋められないため)。
  const PENDING_MAX = 30;
  async function register(email, name, password) {
    const db = sql();
    if (db.prepare("SELECT COUNT(*) AS n FROM operator_accounts WHERE approved=0 AND disabled=0").get().n >= PENDING_MAX) return { full: true };
    const salt = crypto.randomBytes(16);
    const derived = await derive(password, salt);
    if (!derived) return { busy: true };
    const r = db.prepare(`INSERT INTO operator_accounts (id, email, password_hash, display_name, approved)
      VALUES (?, ?, ?, ?, 0) ON CONFLICT(email) DO NOTHING`)
      .run(crypto.randomUUID(), email, `scrypt1:${salt.toString("hex")}:${derived.toString("hex")}`, name);
    return { created: r.changes > 0 };
  }
  // オーナーの承認・却下。承認待ちの行にだけ効く(却下は行ごと消す=同じアドレスで申し込み直せる)。
  function approve(id) {
    return sql().prepare("UPDATE operator_accounts SET approved=1 WHERE id=? AND approved=0 AND disabled=0").run(String(id || "")).changes > 0;
  }
  function reject(id) {
    const db = sql();
    return db.transaction(() => {
      const target = db.prepare("SELECT id FROM operator_accounts WHERE id=? AND approved=0").get(String(id || ""));
      if (!target) return false;
      db.prepare("DELETE FROM operator_sessions WHERE account_id=?").run(target.id);
      security.forget(target.id);
      return db.prepare("DELETE FROM operator_accounts WHERE id=?").run(target.id).changes > 0;
    })();
  }
  return { issue, issueReset, cancelInvite, accept, checkPassword, createSession, profile, security, session, logout, disable, list, isOwner, isLastPasskeyOwner, resetPasskeys, setOwner, setName, register, approve, reject,
    deferPasskeyReminder, listLoginAudit, broadcasts: createOperatorBroadcasts(sql, validEmail) };
}

module.exports = { MAX_OWNER_ACCOUNTS, PASSWORD_MIN, normalizeName, validName, createOperatorAccounts, normalizeEmail, validEmail, validPassword, boundedPassword };
