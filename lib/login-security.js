// 運営アカウントの2段階認証(メールの認証コード・予備コード・コードを聞かない端末)とパスキー。
// 保存先は運営アカウントDB(大会DBの復元で戻らない)。秘密の値は平文で持たず、ハッシュだけを保存する。
const crypto = require("node:crypto");

// 部品は使うときに読む。追加前の node_modules のまま置かれたオフライン版でも、サーバーは起動できるようにする。
const webauthn = () => require("@simplewebauthn/server");

const hash = value => crypto.createHash("sha256").update(String(value)).digest("hex");
const secret = () => crypto.randomBytes(32).toString("base64url");
const validToken = token => typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token);
// 全角数字・空白・ハイフンが混ざっても通す
const digitsOf = value => typeof value === "string" && value.length <= 32 ? value.normalize("NFKC").replace(/[\s\-‐−ー―]/g, "") : "";

const CHALLENGE_MS = 30 * 60_000;        // パスワードを通ってから、コードを入れ終えるまで
const CODE_MS = 10 * 60_000;
const RESEND_MS = 60_000;
const CODE_TRIES = 5;
// 1アカウントあたりの送信回数の上限。送信枠(1日200通)を申込メールと共用しているため。
const SEND_LIMITS = [[15 * 60_000, 5], [24 * 60 * 60_000, 20]];
const FAIL_WINDOW_MS = 15 * 60_000;
const FAIL_MAX = 10;
const TRUST_MS = 30 * 24 * 60 * 60_000;
const BACKUP_COUNT = 10;
const FLOW_MS = 5 * 60_000;
const FLOW_MAX = 500;
const PASSKEY_MAX = 10;
// 署名の方式は、いまの端末が使い、本番の Node 22 で確かめられる2つ(ES256・RS256)に限る
const ALGORITHMS = [-7, -257];

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS operator_login_challenges (
    id_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, password_hash TEXT NOT NULL,
    code_hash TEXT, code_expires INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0,
    sent_at INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS operator_login_events (account_id TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_operator_login_events ON operator_login_events(account_id, kind, at);
  CREATE TABLE IF NOT EXISTS operator_trusted_devices (token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS operator_backup_codes (
    account_id TEXT NOT NULL, code_hash TEXT NOT NULL, used_at INTEGER, PRIMARY KEY (account_id, code_hash)
  );
  CREATE TABLE IF NOT EXISTS operator_passkeys (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, credential_id TEXT NOT NULL UNIQUE, public_key BLOB NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0, transports TEXT NOT NULL DEFAULT '[]', name TEXT NOT NULL DEFAULT '',
    created INTEGER NOT NULL, last_used INTEGER
  );
  CREATE TABLE IF NOT EXISTS operator_webauthn_flows (
    id_hash TEXT PRIMARY KEY, purpose TEXT NOT NULL, account_id TEXT, challenge TEXT NOT NULL, expires INTEGER NOT NULL
  );
`;

const ACTIVE = "disabled=0 AND approved=1 AND password_hash IS NOT NULL";

function createLoginSecurity(sql) {
  // パスワードの再設定・停止・却下のときに、そのアカウントの別の入り方をすべて消す。
  // 送信・失敗の回数も消す(盗まれたパスワードで上限まで送られた後、再設定した本人が締め出されないように)。
  function forget(accountId, { keepAuthenticators = false } = {}) {
    const db = sql();
    for (const table of ["operator_login_events", "operator_login_challenges", "operator_trusted_devices", "operator_backup_codes", "operator_passkeys", "operator_webauthn_flows"]) {
      if (keepAuthenticators && ["operator_backup_codes", "operator_passkeys"].includes(table)) continue;
      db.prepare(`DELETE FROM ${table} WHERE account_id=?`).run(accountId);
    }
  }

  const eventCount = (accountId, kind, windowMs) => sql()
    .prepare("SELECT COUNT(*) AS n FROM operator_login_events WHERE account_id=? AND kind=? AND at>?")
    .get(accountId, kind, Date.now() - windowMs).n;
  function addEvent(accountId, kind) {
    const db = sql();
    db.prepare("DELETE FROM operator_login_events WHERE at<?").run(Date.now() - 24 * 60 * 60_000);
    db.prepare("INSERT INTO operator_login_events (account_id, kind, at) VALUES (?, ?, ?)").run(accountId, kind, Date.now());
  }
  const sendLimited = accountId => SEND_LIMITS.some(([windowMs, max]) => eventCount(accountId, "send", windowMs) >= max);

  function newCode(challengeHash, accountId) {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    sql().prepare("UPDATE operator_login_challenges SET code_hash=?, code_expires=?, sent_at=? WHERE id_hash=?")
      .run(hash(challengeHash + ":" + code), Date.now() + CODE_MS, Date.now(), challengeHash);
    addEvent(accountId, "send");
    return code;
  }
  // パスワードを通った本人にだけ作る。送信の上限を超えていてもチャレンジは作る(予備コードは使えるように)。
  function begin(accountId, passwordHash, { requireBackupForPasskey = false } = {}) {
    const db = sql();
    const token = secret();
    const id = hash(token);
    db.prepare("DELETE FROM operator_login_challenges WHERE expires<=?").run(Date.now());
    db.prepare("INSERT INTO operator_login_challenges (id_hash, account_id, password_hash, expires) VALUES (?, ?, ?, ?)")
      .run(id, accountId, passwordHash, Date.now() + CHALLENGE_MS);
    if (requireBackupForPasskey && hasPasskey(accountId)) return { challenge: token, backupOnly: true };
    if (sendLimited(accountId)) return { challenge: token, limited: true };
    return { challenge: token, code: newCode(id, accountId) };
  }
  const challengeRow = token => validToken(token) ? sql().prepare(`SELECT c.*, a.email FROM operator_login_challenges c
    JOIN operator_accounts a ON a.id=c.account_id
    WHERE c.id_hash=? AND c.expires>? AND a.disabled=0 AND a.approved=1 AND a.password_hash=c.password_hash`)
    .get(hash(token), Date.now()) : null;
  function resend(token, { requireBackupForPasskey = false } = {}) {
    const row = challengeRow(token);
    if (!row) return { error: "expired" };
    if (requireBackupForPasskey && hasPasskey(row.account_id)) return { error: "backup_required" };
    const wait = Math.ceil((row.sent_at + RESEND_MS - Date.now()) / 1000);
    if (wait > 0) return { error: "wait", wait };
    if (sendLimited(row.account_id)) return { error: "limited" };
    return { code: newCode(row.id_hash, row.account_id), email: row.email };
  }
  // 送れなかったときは、待たずに送り直せるようにする。届いていないので回数にも数えない
  // (メールの障害中に「送り直す」を押して、復旧後に上限で入れなくなるのを防ぐ)
  function sendFailed(token) {
    if (!validToken(token)) return;
    const db = sql();
    const id = hash(token);
    const row = db.prepare("SELECT account_id FROM operator_login_challenges WHERE id_hash=?").get(id);
    if (!row) return;
    db.prepare("UPDATE operator_login_challenges SET sent_at=0 WHERE id_hash=?").run(id);
    db.prepare(`DELETE FROM operator_login_events WHERE rowid=(SELECT rowid FROM operator_login_events
      WHERE account_id=? AND kind='send' ORDER BY at DESC, rowid DESC LIMIT 1)`).run(row.account_id);
  }
  // backup=true は予備コード。どちらもメールの確認の代わりで、パスワードの代わりにはならない。
  function verify(token, input, { backup = false, requireBackupForPasskey = false } = {}) {
    const db = sql();
    return db.transaction(() => {
      const row = challengeRow(token);
      if (!row) return { error: "expired" };
      if (!backup && requireBackupForPasskey && hasPasskey(row.account_id)) return { error: "backup_required" };
      if (eventCount(row.account_id, "fail", FAIL_WINDOW_MS) >= FAIL_MAX) return { error: "locked" };
      const digits = digitsOf(input);
      if (!(backup ? /^\d{8}$/ : /^\d{6}$/).test(digits)) return { error: "format" };
      let ok;
      if (backup) {
        ok = db.prepare("UPDATE operator_backup_codes SET used_at=? WHERE account_id=? AND code_hash=? AND used_at IS NULL")
          .run(Date.now(), row.account_id, hash(row.account_id + ":" + digits)).changes > 0;
      } else {
        if (!row.code_hash || row.code_expires <= Date.now()) return { error: "code_expired" };
        ok = hash(row.id_hash + ":" + digits) === row.code_hash;
      }
      if (!ok) {
        addEvent(row.account_id, "fail");
        if (row.tries + 1 >= CODE_TRIES) {
          db.prepare("DELETE FROM operator_login_challenges WHERE id_hash=?").run(row.id_hash);
          return { error: "locked" };
        }
        db.prepare("UPDATE operator_login_challenges SET tries=tries+1 WHERE id_hash=?").run(row.id_hash);
        return { error: "invalid", left: CODE_TRIES - row.tries - 1 };
      }
      db.prepare("DELETE FROM operator_login_challenges WHERE id_hash=?").run(row.id_hash);
      return { accountId: row.account_id, passwordHash: row.password_hash };
    })();
  }

  function trust(accountId) {
    const db = sql();
    const token = secret();
    const expires = Date.now() + TRUST_MS;
    db.prepare("DELETE FROM operator_trusted_devices WHERE expires<=?").run(Date.now());
    db.prepare("INSERT INTO operator_trusted_devices (token_hash, account_id, expires) VALUES (?, ?, ?)").run(hash(token), accountId, expires);
    return { token, expires };
  }
  const isTrusted = (accountId, token) => validToken(token) && !!sql()
    .prepare("SELECT 1 FROM operator_trusted_devices WHERE token_hash=? AND account_id=? AND expires>?").get(hash(token), accountId, Date.now());
  const forgetTrusted = accountId => sql().prepare("DELETE FROM operator_trusted_devices WHERE account_id=?").run(accountId).changes;

  function regenerateBackupCodes(accountId) {
    const db = sql();
    const codes = new Set();
    while (codes.size < BACKUP_COUNT) codes.add(String(crypto.randomInt(0, 100_000_000)).padStart(8, "0"));
    db.transaction(() => {
      db.prepare("DELETE FROM operator_backup_codes WHERE account_id=?").run(accountId);
      const insert = db.prepare("INSERT INTO operator_backup_codes (account_id, code_hash) VALUES (?, ?)");
      for (const code of codes) insert.run(accountId, hash(accountId + ":" + code));
    })();
    return [...codes].map(code => code.slice(0, 4) + "-" + code.slice(4));
  }

  function status(accountId) {
    const db = sql();
    return {
      passkeys: db.prepare("SELECT id, name, created, last_used FROM operator_passkeys WHERE account_id=? ORDER BY created").all(accountId),
      backup_codes_left: db.prepare("SELECT COUNT(*) AS n FROM operator_backup_codes WHERE account_id=? AND used_at IS NULL").get(accountId).n,
      backup_codes_total: db.prepare("SELECT COUNT(*) AS n FROM operator_backup_codes WHERE account_id=?").get(accountId).n,
      trusted_devices: db.prepare("SELECT COUNT(*) AS n FROM operator_trusted_devices WHERE account_id=? AND expires>?").get(accountId, Date.now()).n,
    };
  }
  const removePasskey = (accountId, id) => sql().prepare("DELETE FROM operator_passkeys WHERE account_id=? AND id=?").run(accountId, String(id || "")).changes > 0;
  const hasPasskey = accountId => !!sql().prepare("SELECT 1 FROM operator_passkeys WHERE account_id=?").get(accountId);

  function saveFlow(purpose, accountId, challenge) {
    const db = sql();
    const flow = secret();
    db.prepare("DELETE FROM operator_webauthn_flows WHERE expires<=?").run(Date.now());
    // ログイン前の人も作れるので、溜まり続けないように古いものから捨てる
    db.prepare(`DELETE FROM operator_webauthn_flows WHERE id_hash IN
      (SELECT id_hash FROM operator_webauthn_flows ORDER BY expires DESC LIMIT -1 OFFSET ?)`).run(FLOW_MAX - 1);
    db.prepare("INSERT INTO operator_webauthn_flows (id_hash, purpose, account_id, challenge, expires) VALUES (?, ?, ?, ?, ?)")
      .run(hash(flow), purpose, accountId, challenge, Date.now() + FLOW_MS);
    return flow;
  }
  // 1回使ったら消す
  function takeFlow(flow, purpose) {
    if (!validToken(flow)) return null;
    return sql().prepare("DELETE FROM operator_webauthn_flows WHERE id_hash=? AND purpose=? AND expires>? RETURNING account_id, challenge")
      .get(hash(flow), purpose, Date.now()) || null;
  }

  async function registrationOptions(account, site) {
    const existing = sql().prepare("SELECT credential_id, transports FROM operator_passkeys WHERE account_id=?").all(account.id);
    if (existing.length >= PASSKEY_MAX) return { error: "limit" };
    const options = await webauthn().generateRegistrationOptions({
      rpName: "KTTA Platform", rpID: site.rpID,
      userID: new Uint8Array(Buffer.from(account.id)), userName: account.email, userDisplayName: account.name || account.email,
      attestationType: "none", supportedAlgorithmIDs: ALGORITHMS,
      excludeCredentials: existing.map(p => ({ id: p.credential_id, transports: JSON.parse(p.transports) })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    return { flow: saveFlow("register", account.id, options.challenge), options };
  }
  async function register(accountId, flow, response, site, name, stillAuthorized = () => true) {
    const saved = takeFlow(flow, "register");
    if (!saved || saved.account_id !== accountId) return { error: "expired" };
    let result;
    try {
      result = await webauthn().verifyRegistrationResponse({
        response, expectedChallenge: saved.challenge, expectedOrigin: site.origin, expectedRPID: site.rpID, requireUserVerification: true,
        supportedAlgorithmIDs: ALGORITHMS,
      });
    } catch { return { error: "invalid" }; }
    if (!result.verified || !stillAuthorized()) return { error: "invalid" };
    const { credential } = result.registrationInfo;
    const transports = Array.isArray(response?.response?.transports)
      ? response.response.transports.filter(t => typeof t === "string" && t.length <= 20).slice(0, 8) : [];
    const inserted = sql().prepare(`INSERT INTO operator_passkeys (id, account_id, credential_id, public_key, counter, transports, name, created)
      SELECT ?, id, ?, ?, ?, ?, ?, ? FROM operator_accounts WHERE id=? AND ${ACTIVE}
      ON CONFLICT(credential_id) DO NOTHING`)
      .run(crypto.randomUUID(), credential.id, Buffer.from(credential.publicKey), credential.counter,
        JSON.stringify(transports), name, Date.now(), accountId).changes;
    return inserted ? { ok: true } : { error: "duplicate" };
  }
  async function authenticationOptions(site, accountId = null) {
    // 端末に保存されたパスキーから選んでもらう(アドレスの入力も、登録の有無の応答も要らない)
    const credentials = accountId === null ? undefined
      : sql().prepare("SELECT credential_id FROM operator_passkeys WHERE account_id=?").all(accountId).map(p => ({ id: p.credential_id }));
    const options = await webauthn().generateAuthenticationOptions({ rpID: site.rpID, userVerification: "required", allowCredentials: credentials });
    return { flow: saveFlow(accountId === null ? "login" : "reauth", accountId, options.challenge), options };
  }
  async function authenticate(flow, response, site, accountId = null) {
    const saved = takeFlow(flow, accountId === null ? "login" : "reauth");
    if (!saved || saved.account_id !== accountId) return { error: "expired" };
    const row = typeof response?.id === "string" && sql().prepare(`SELECT p.id, p.account_id, p.credential_id, p.public_key, p.counter, p.transports
      FROM operator_passkeys p JOIN operator_accounts a ON a.id=p.account_id
      WHERE p.credential_id=? AND a.disabled=0 AND a.approved=1 AND a.password_hash IS NOT NULL`).get(response.id);
    if (!row || (accountId !== null && row.account_id !== accountId)) return { error: "unknown" };
    const handle = response.response?.userHandle;
    if (handle && Buffer.from(String(handle), "base64url").toString() !== row.account_id) return { error: "invalid" };
    let result;
    try {
      result = await webauthn().verifyAuthenticationResponse({
        response, expectedChallenge: saved.challenge, expectedOrigin: site.origin, expectedRPID: site.rpID, requireUserVerification: true,
        credential: { id: row.credential_id, publicKey: new Uint8Array(row.public_key), counter: row.counter, transports: JSON.parse(row.transports) },
      });
    } catch { return { error: "invalid" }; }
    if (!result.verified) return { error: "invalid" };
    // 確認中に削除・再設定された場合は通さない
    const used = sql().prepare("UPDATE operator_passkeys SET counter=?, last_used=? WHERE id=?")
      .run(result.authenticationInfo.newCounter, Date.now(), row.id).changes;
    return used ? { accountId: row.account_id } : { error: "unknown" };
  }

  return {
    forget, begin, resend, sendFailed, verify, trust, isTrusted, forgetTrusted, regenerateBackupCodes, status,
    removePasskey, hasPasskey, registrationOptions, register, authenticationOptions, authenticate,
  };
}

module.exports = { SCHEMA, createLoginSecurity, RESEND_MS, TRUST_MS };
