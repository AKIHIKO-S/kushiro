// 運営アカウントへの一斉メール。文面と受信対象を事前に確認し、宛先ごとの送信を予約する。
const { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } = require("node:crypto");

const SUBJECT_MAX = 120;
const BODY_MAX = 6000;
const PREVIEW_MS = 15 * 60_000;
const INTERRUPTED_MS = 2 * 60_000;
const STALE = { status: 409, error: "宛先や文面が変わったか、確認画面の有効期限が過ぎました。送信前の確認を開き直してください。" };
const ACTIVE = "disabled=0 AND approved=1 AND password_hash IS NOT NULL";
const digest = value => createHash("sha256").update(value).digest("hex");
const tokenPattern = /^([a-f0-9-]{36})\.(\d{13})\.([a-f0-9]{64})$/u;

function readMessage(input) {
  if (typeof input.subject !== "string" || typeof input.text !== "string") return null;
  const subject = input.subject.trim();
  const text = input.text.replace(/\r\n?/g, "\n").trim();
  if (!subject || subject.length > SUBJECT_MAX || /[\u0000-\u001f\u007f]/u.test(subject) ||
      !text || text.length > BODY_MAX || /[\u0000-\u0008\u000b-\u001f\u007f]/u.test(text)) return null;
  return { subject, text };
}

function createOperatorBroadcasts(open, validEmail) {
  const key = randomBytes(32);
  let db;
  function sql() {
    if (db) return db;
    const connection = open();
    // 運営DBに保存し、大会DBの復元による送信済みメールの再送を防ぐ。
    connection.exec(`
      CREATE TABLE IF NOT EXISTS operator_broadcasts (
        id TEXT PRIMARY KEY, actor TEXT NOT NULL, token_hash TEXT NOT NULL, subject TEXT NOT NULL,
        body TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS operator_broadcast_deliveries (
        broadcast_id TEXT NOT NULL REFERENCES operator_broadcasts(id), account_id TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', due_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (broadcast_id, account_id)
      );
      CREATE INDEX IF NOT EXISTS idx_operator_broadcast_due
        ON operator_broadcast_deliveries(state, due_at);
    `);
    db = connection;
    return db;
  }

  function recipients() {
    const used = new Set();
    return sql().prepare(`SELECT id, email FROM operator_accounts WHERE ${ACTIVE} ORDER BY id`).all()
      .filter(({ email }) => {
        if (!validEmail(email) || used.has(email)) return false;
        used.add(email);
        return true;
      });
  }

  function sign(actor, id, expires, message, targets) {
    return createHmac("sha256", key).update(JSON.stringify([actor, id, expires, message, targets])).digest();
  }

  function preview(input, actor) {
    const message = readMessage(input);
    if (!message) return { status: 400, error: "件名は120文字以内、本文は6000文字以内で入力してください。" };
    const targets = recipients();
    if (!targets.length) return { status: 409, error: "送信対象の運営アカウントがありません。" };
    const id = randomUUID();
    const expires = Date.now() + PREVIEW_MS;
    return { ...message, count: targets.length, token: `${id}.${expires}.${sign(actor, id, expires, message, targets).toString("hex")}` };
  }

  function enqueue(input, actor) {
    const parts = typeof input.token === "string" && input.token.match(tokenPattern);
    const message = readMessage(input);
    if (!parts || !message || input.confirmed !== true) return STALE;
    const [, id, expireText, signature] = parts;
    const expires = Number(expireText);
    return sql().transaction(() => {
      const tokenHash = digest(input.token);
      const existing = db.prepare("SELECT actor, token_hash, subject, body FROM operator_broadcasts WHERE id=?").get(id);
      if (existing) {
        if (existing.actor !== actor || existing.token_hash !== tokenHash || existing.subject !== message.subject || existing.body !== message.text) return STALE;
        return { id, count: db.prepare("SELECT COUNT(*) n FROM operator_broadcast_deliveries WHERE broadcast_id=?").get(id).n, repeated: true };
      }
      if (Date.now() > expires) return STALE;
      const targets = recipients();
      if (!targets.length || !timingSafeEqual(Buffer.from(signature, "hex"), sign(actor, id, expires, message, targets))) return STALE;
      db.prepare("INSERT INTO operator_broadcasts(id,actor,token_hash,subject,body,created_at) VALUES (?,?,?,?,?,?)")
        .run(id, actor, tokenHash, message.subject, message.text, Date.now());
      const insert = db.prepare("INSERT INTO operator_broadcast_deliveries(broadcast_id,account_id) VALUES (?,?)");
      for (const target of targets) insert.run(id, target.id);
      return { id, count: targets.length, repeated: false };
    }).immediate();
  }

  function overview() {
    const recent = sql().prepare("SELECT id, subject, created_at FROM operator_broadcasts ORDER BY created_at DESC, rowid DESC LIMIT 15").all();
    const counts = db.prepare("SELECT state, COUNT(*) n FROM operator_broadcast_deliveries WHERE broadcast_id=? GROUP BY state");
    return { count: recipients().length, recent: recent.map(row => ({
      ...row, counts: Object.fromEntries(counts.all(row.id).map(({ state, n }) => [state, n])),
    })) };
  }

  function claim(now) {
    const eligible = sql().prepare("SELECT 1 FROM operator_broadcast_deliveries WHERE state IN ('pending','sending') AND due_at<=? LIMIT 1");
    if (!eligible.get(now)) return null;
    return sql().transaction(() => {
      // SMTPが受け付けた直後にプロセスが落ちた可能性がある場合は、自動で再送しない。
      const expired = db.prepare("UPDATE operator_broadcast_deliveries SET state='uncertain' WHERE state='sending' AND due_at<=?");
      expired.run(now);
      if (db.prepare("SELECT 1 FROM operator_broadcast_deliveries WHERE state='sending' LIMIT 1").get()) return null;
      const job = db.prepare(`SELECT d.broadcast_id, d.account_id, b.subject, b.body AS text
        FROM operator_broadcast_deliveries d JOIN operator_broadcasts b ON b.id=d.broadcast_id
        WHERE d.state='pending' AND d.due_at<=? ORDER BY b.created_at, b.rowid, d.account_id LIMIT 1`).get(now);
      if (!job) return null;
      db.prepare("UPDATE operator_broadcast_deliveries SET state='sending',due_at=? WHERE broadcast_id=? AND account_id=?")
        .run(now + INTERRUPTED_MS, job.broadcast_id, job.account_id);
      return job;
    }).immediate();
  }

  async function deliverNext(send, now = Date.now()) {
    const job = claim(now);
    if (!job) return;
    const recipient = db.prepare(`SELECT email FROM operator_accounts WHERE id=? AND ${ACTIVE}`).get(job.account_id);
    let state = "skipped", dueAt = 0;
    if (recipient && validEmail(recipient.email)) {
      state = "uncertain";
      try {
        const result = await send({ to: recipient.email, subject: job.subject, text: job.text,
          deliveryId: `operator:${job.broadcast_id}:${job.account_id}` });
        if (result.ok === true) state = "accepted";
        else if (result.deferred === true) {
          state = "pending";
          dueAt = Math.max(now + 5000, Number(result.retry_at) || 0);
        } else if (result.rejected === true) state = "failed";
      } catch (_) { /* SMTPの例外には宛先やメッセージ本文が含まれ得る。 */ }
    }
    db.prepare(`UPDATE operator_broadcast_deliveries SET state=?,due_at=?
      WHERE broadcast_id=? AND account_id=? AND state='sending'`).run(state, dueAt, job.broadcast_id, job.account_id);
  }

  return { preview, enqueue, overview, deliverNext };
}

module.exports = { createOperatorBroadcasts };
