const { test, before, beforeEach, after, mock } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-entry-delivery-"));
process.env.DB_PATH = path.join(tempDir, "isolated.sqlite");
process.env.KTTA_APP_MODE = "entry";
process.env.NODE_ENV = "test";
process.env.ADMIN_KEY = "synthetic-delivery-integration";
process.env.OWNER_KEY = "";
process.env.TRUST_PROXY = "false";
process.env.TURNSTILE_SECRET = "synthetic-only";
process.env.SMTP_USER = "";
process.env.SMTP_PASS = "";
process.env.PUBLIC_BASE_URL = "";
const origin = "https://synthetic-forms.example.invalid";
process.env.CORS_ALLOW_ORIGINS = origin;

// 既存の受付復旧テストと同じ、プロセス内DBの観測方法を使う。
const Database = require("better-sqlite3");
const prepare = Database.prototype.prepare;
let raw, db;
Database.prototype.prepare = function(...args) { raw ||= this; return prepare.apply(this, args); };
try { db = require("../db"); } finally { Database.prototype.prepare = prepare; }

let clock = Date.now();
mock.method(Date, "now", () => clock);
const nativeFetch = global.fetch;
let externalCalls = 0, smtpCalls = 0, verifications = 0;
mock.method(global, "fetch", (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.href === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
    verifications++;
    return Response.json({ success: init.body.get("response") === "synthetic-valid" });
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1") {
    externalCalls++;
    throw new Error("合成テストで外部通信は禁止");
  }
  return nativeFetch(input, init);
});
const mailer = require("../mailer");
mock.method(mailer, "isEnabled", () => false);
for (const name of ["sendConfirmationEmail", "sendAdminNotification", "sendEntryChangeNotification"]) {
  mock.method(mailer, name, async () => { smtpCalls++; throw new Error("合成テストでメール送信は禁止"); });
}
const sheetCalls = [];
let appendBehavior = async rows => ({ ok: true, count: rows.length });
// serverのcreate()で実サービスや認証情報を読ませず、配送処理だけを本物のDBで動かす。
mock.method(require("../lib/sheets-backup"), "create", () => ({
  enabled: true, tab: "合成控え",
  async append(rows, options) {
    sheetCalls.push({ rows: structuredClone(rows), deliveryId: options.deliveryId });
    return appendBehavior(rows, options);
  },
}));
const { app, __test__ } = require("../server");
let server, base, sequence = 0;
const event = "男子シングルス";
const doublesEvent = "男子ダブルス";

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = "http://127.0.0.1:" + server.address().port;
});
beforeEach(() => {
  clock += 60_001;
  appendBehavior = async rows => ({ ok: true, count: rows.length });
});
after(async () => {
  if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  assert.equal(externalCalls, 0, "外部HTTP通信は0件");
  assert.equal(smtpCalls, 0, "メール送信は0件");
  mock.restoreAll();
  raw.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function fixture() {
  const t = db.createTournament({ name: "合成HTTP配送" + ++sequence, date: "2099-05-04" });
  db.updateEntrySettings(t.id, { entries_open: 1, entry_deadline: "",
    event_config: [{ name: event, type: "singles", fee: 700 }] });
  return t;
}
function application(n) {
  return { opId: crypto.randomUUID(), body: {
    team_name: "合成クラブ" + n, contact_name: "合成 担当" + n,
    contact_email: "synthetic-" + n + "@example.invalid", contact_tel: "000-0000-0000",
    receipt_key: crypto.randomBytes(32).toString("hex"), cf_turnstile_token: "synthetic-valid",
    entries: [{ event, name: "合成 選手" + n, team: "合成クラブ" + n, fee: 1 }],
  } };
}
async function request(path, { method = "GET", body, headers = {} } = {}) {
  const response = await fetch(base + path, {
    method, headers: { Origin: origin, ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
    body, signal: AbortSignal.timeout(10_000),
  });
  const data = (response.headers.get("Content-Type") || "").includes("application/json")
    ? await response.json() : Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, data };
}
const entryPath = tid => `/api/public/tournaments/${tid}/submit-team-entry`;
function entryPathVariants(tid) {
  const paths = [entryPath(tid), `/API/public/tournaments/${tid}/submit-team-entry`,
    `/API/PUBLIC/TOURNAMENTS/${tid}/SUBMIT-TEAM-ENTRY`];
  return paths.flatMap(path => [path, path + "/"]);
}
function post(tid, application, review, headers = {}) {
  return request(entryPath(tid) + (review ? "?review=" + review : ""), {
    method: "POST", body: JSON.stringify(application.body), headers: { "X-Op-Id": application.opId, ...headers },
  });
}
function counts(tid, connection = raw) {
  const count = table => connection.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE tournament_id=?`).get(tid).n;
  return { submissions: count("entry_submissions"), entries: count("entrants"), receipts: count("entry_receipts"),
    sheets: count("sheet_backup_log"),
    mail: connection.prepare(`SELECT COUNT(*) AS n FROM entry_mail_jobs m JOIN entry_submissions s
      ON s.id=m.submission_id WHERE s.tournament_id=?`).get(tid).n };
}
const backups = tid => raw.prepare("SELECT * FROM sheet_backup_log WHERE tournament_id=? ORDER BY id").all(tid);
const immediate = () => new Promise(resolve => setImmediate(resolve));
async function until(check) {
  for (let n = 0; n < 200; n++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(check(), "模擬配送が期限内に完了する");
}
async function deliver(tid) {
  for (let n = 0; n < 200; n++) {
    const result = await __test__.deliverSheetBackups(tid, 4);
    if (!result.busy) return result;
    await immediate();
  }
  assert.fail("配送ロックが解放される");
}
function assertCors(result) {
  assert.equal(result.headers.get("Access-Control-Allow-Origin"), origin);
  assert.match(result.headers.get("Access-Control-Expose-Headers") || "", /Retry-After/i);
  assert.match(result.headers.get("Vary") || "", /Origin/i);
  assert.equal(result.headers.get("Cache-Control"), "no-store");
}
function assertLimited(result, seconds) {
  assert.equal(result.status, 429);
  assert.equal(result.data.code, "entry_rate_limited");
  assert.equal(result.data.retry_after_seconds, seconds);
  assert.equal(result.headers.get("Retry-After"), String(seconds));
  assert.match(result.data.error, /待/);
  assertCors(result);
}

// フォームを先に開き、OSの新規接続待ち行列とは切り分けて全件同時に送信する。
async function openForms(tid, size) {
  for (let i = 0; i < size; i += 75) {
    const forms = await Promise.all(Array.from({ length: Math.min(75, size - i) }, () => request("/entry/" + tid)));
    assert.ok(forms.every(r => r.status === 200));
    await immediate();
  }
}

async function checkParallelEntries(size, deadline = "") {
  if (deadline) clock = Date.parse(deadline + "T23:59:30+09:00");
  const t = fixture(), applications = Array.from({ length: size }, (_, n) => application(n));
  db.updateEntrySettings(t.id, { entries_open: 1, entry_deadline: deadline, event_config: [
    { name: event, type: "singles", fee: 700 }, { name: doublesEvent, type: "doubles", fee: 1000 },
  ] });
  for (const item of applications) {
    const first = item.body.entries[0];
    item.body.entries = [
      ...Array.from({ length: 8 }, (_, i) => ({ ...first, name: first.name + "単" + i })),
      ...Array.from({ length: 4 }, (_, i) => ({ event: doublesEvent, type: "doubles",
        name1: first.name + "複甲" + i, name2: first.name + "複乙" + i, team1: first.team, team2: first.team })),
    ];
  }
  await openForms(t.id, size);
  const beforeVerification = verifications;
  for (let n = 0; n < 2; n++) {
    await Promise.all(applications.map(async item => {
      const review = await post(t.id, item, "duplicates");
      assert.equal(review.status, 200, JSON.stringify(review.data));
      assert.equal(review.data.review_ok, true);
    }));
    await immediate();
  }
  const results = await Promise.all(applications.map(async item => {
    const result = await post(t.id, item);
    assert.equal(result.status, 201, JSON.stringify(result.data));
    assertCors(result);
    assert.equal(result.data.entry_count, 12);
    assert.equal(result.data.total_amount, 9600);
    assert.equal(result.data.mail.queued, true);
    assert.ok(result.data.applicant_token);
    return result.data;
  }));
  for (let n = 0; n < 2; n++) {
    await immediate();
    await Promise.all(applications.map(async (item, index) => {
      const receipt = await post(t.id, item, "receipt");
      assert.equal(receipt.status, 200);
      assert.equal(receipt.data.receipt_state, "accepted");
      assert.equal(receipt.data.submission_id, results[index].submission_id);
      assert.equal(receipt.data.applicant_token, results[index].applicant_token);
      assert.equal(receipt.data.created_entries.length, 12);
    }));
  }
  assert.equal(verifications - beforeVerification, size);
  assert.equal(new Set(results.map(r => r.submission_id)).size, size);
  assert.equal(new Set(results.map(r => r.applicant_token)).size, size);
  const reader = new Database(process.env.DB_PATH, { readonly: true });
  try {
    assert.deepEqual(counts(t.id, reader), { submissions: size, entries: size * 12, receipts: size, sheets: size, mail: size * 2 });
    const ids = reader.prepare("SELECT id FROM entry_submissions WHERE tournament_id=?").pluck().all(t.id);
    assert.deepEqual(ids.sort(), results.map(r => r.submission_id).sort());
  } finally {
    reader.close();
  }
  assert.equal(raw.prepare("SELECT COUNT(*) n FROM entrants WHERE tournament_id=? AND event=? AND partner_name<>''").get(t.id, doublesEvent).n, size * 4);
  for (const row of raw.prepare(`SELECT s.id,COUNT(m.recipient) AS n,MIN(m.state) AS state,MAX(m.attempts) AS attempts
    FROM entry_submissions s JOIN entry_mail_jobs m ON m.submission_id=s.id WHERE s.tournament_id=? GROUP BY s.id`).all(t.id)) {
    assert.equal(row.n, 2); assert.equal(row.state, "pending"); assert.equal(row.attempts, 0);
  }
  assert.equal(db.getEntryDesk(t.id).totals.entries, size * 12);
  for (let n = 0; n < size && db.getBackupState(t.id).ok < size; n++) await deliver(t.id);
  assert.equal(db.getBackupState(t.id).ok, size);
  const calls = sheetCalls.filter(c => c.rows[0][3] === t.name);
  assert.equal(calls.length, size);
  assert.equal(new Set(calls.map(c => c.deliveryId)).size, size);
  assert.deepEqual(calls.map(c => c.rows[0][2]).sort(), results.map(r => r.submission_id).sort());
  for (const job of backups(t.id)) {
    assert.equal(job.status, "ok"); assert.equal(job.attempts, 1);
    assert.deepEqual(calls.find(c => c.deliveryId === job.delivery_id).rows, JSON.parse(job.rows_json));
  }
}

test("通常時の同一回線100申込・1200出場枠で確認2回、送信、照会2回と両配送予約を照合",
  { timeout: 45_000 }, () => checkParallelEntries(100));
test("締切30秒前の同一回線150申込・1800出場枠で確認2回、送信、照会2回と両配送予約を照合",
  { timeout: 45_000 }, () => checkParallelEntries(150, "2099-04-29"));

test("テンプレート60回・受付照合30回・事前確認30回の各上限は互いと送信を妨げない", { timeout: 15_000 }, async () => {
  const t = fixture(), item = application("separation");
  const path = `/api/public/tournaments/${t.id}/entry-template.xlsx`;
  const templates = await Promise.all(Array.from({ length: 60 }, () => request(path)));
  for (const result of templates) {
    assert.equal(result.status, 200); assert.equal(result.data.subarray(0, 2).toString(), "PK");
  }
  const deniedTemplate = await request(path);
  assert.equal(deniedTemplate.status, 429);
  assert.equal(deniedTemplate.data.code, "entry_rate_limited");
  assert.equal(deniedTemplate.headers.get("Retry-After"), "60");
  assert.equal(deniedTemplate.headers.get("Cache-Control"), "no-store");
  for (let n = 0; n < 30; n++) {
    const receipt = await post(t.id, item, "receipt");
    assert.equal(receipt.status, 200); assert.equal(receipt.data.receipt_state, "not_found");
  }
  assertLimited(await post(t.id, item, "receipt"), 60);
  for (let n = 0; n < 30; n++) {
    const review = await post(t.id, item, "duplicates");
    assert.equal(review.status, 200); assert.equal(review.data.review_ok, true);
  }
  assertLimited(await post(t.id, item, "duplicates"), 60);
  assert.deepEqual(counts(t.id), { submissions: 0, entries: 0, receipts: 0, sheets: 0, mail: 0 });
  assert.equal((await post(t.id, item)).status, 201);
  assert.deepEqual(counts(t.id), { submissions: 1, entries: 1, receipts: 1, sheets: 1, mail: 2 });
});

test("実HTTPの同一操作429は正確な残り秒・CORS・no-storeを返し、期限後は同じ受付を復旧する", async () => {
  const t = fixture(), item = application("retry"), started = clock;
  let accepted;
  for (let n = 0; n < 10; n++) {
    const result = await post(t.id, item);
    assert.equal(result.status, 201, JSON.stringify(result.data));
    accepted ||= result.data;
    assert.equal(result.data.submission_id, accepted.submission_id);
  }
  clock = started + 12_345;
  assertLimited(await post(t.id, item), 48);
  clock = started + 59_999;
  assertLimited(await post(t.id, item), 1);
  clock = started + 60_000;
  const recovered = await post(t.id, item);
  assert.equal(recovered.status, 201);
  assert.equal(recovered.data.applicant_token, accepted.applicant_token);
  assert.deepEqual(counts(t.id), { submissions: 1, entries: 1, receipts: 1, sheets: 1, mail: 2 });
});

test("大文字・末尾スラッシュの経路もIP枠超過後は1MB超の不正JSONを解析せず429にする", async () => {
  const t = fixture();
  for (let n = 0; n < 120; n++) {
    const item = application("invalid-" + n); item.body.receipt_key = "invalid-" + n;
    assert.equal((await post(t.id, item)).status, 400);
  }
  // 旧global parserを先に通すと不正JSONの400になるため、429で順序も検証できる。
  const invalidJson = "x".repeat(1024 * 1024 + 1);
  for (const path of entryPathVariants(t.id)) {
    for (const contentType of ["application/json", "text/plain;charset=utf-8"]) {
      const result = await request(path, { method: "POST", body: invalidJson,
        headers: { "Content-Type": contentType } });
      assert.equal(result.status, 429, path + " " + contentType);
      assertLimited(result, 60);
    }
  }
  assert.deepEqual(counts(t.id), { submissions: 0, entries: 0, receipts: 0, sheets: 0, mail: 0 });
});

test("大文字・末尾スラッシュの経路も1MB超のJSONとtext/plainを413にして保存しない", async () => {
  const t = fixture(), item = application("oversize");
  item.body.extra = "x".repeat(1024 * 1024);
  const body = JSON.stringify(item.body), before = counts(t.id);
  assert.ok(Buffer.byteLength(body) > 1024 * 1024);
  for (const path of entryPathVariants(t.id)) {
    for (const contentType of ["application/json", "text/plain;charset=utf-8"]) {
      const result = await request(path, { method: "POST", body,
        headers: { "Content-Type": contentType, "X-Op-Id": item.opId } });
      assert.equal(result.status, 413, path + " " + contentType + " " + JSON.stringify(result.data));
      assert.match(result.data.error, /入力は残って/);
      assertCors(result);
      assert.deepEqual(counts(t.id), before);
    }
  }
  assert.equal((await post(t.id, application("after-413"))).status, 201);
});

test("控え失敗でも受付を保存し、未認証再送は拒否、認証済み再送は配送待ち中にも202を返す", async t => {
  const tournament = fixture(), item = application("manual");
  appendBehavior = async rows => rows[0][3] === tournament.name
    ? { ok: false, code: "permission", status: 403, retryable: false, error: "合成権限エラー" }
    : { ok: true, count: rows.length };
  const accepted = await post(tournament.id, item);
  assert.equal(accepted.status, 201);
  await deliver(tournament.id);
  await until(() => db.getBackupState(tournament.id).failed === 1);
  const failed = backups(tournament.id)[0];
  assert.equal(failed.retryable, 0);
  assert.equal(failed.attempts, 1);
  assert.equal(db.getEntryDesk(tournament.id).totals.entries, 1);
  const path = `/api/tournaments/${tournament.id}/sheet-backup/resend`;
  assert.equal((await request(path, { method: "POST", body: "{}", headers: { Origin: base } })).status, 401);
  assert.deepEqual(backups(tournament.id)[0], failed);

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(release);
  appendBehavior = async rows => {
    if (rows[0][3] === tournament.name) await gate;
    return { ok: true, count: rows.length };
  };
  const queued = await request(path, { method: "POST", body: "{}",
    headers: { Origin: base, "X-Admin-Key": process.env.ADMIN_KEY } });
  assert.equal(queued.status, 202);
  assert.equal(queued.data.queued, true);
  assert.equal(queued.data.queued_count, 1);
  assert.equal(backups(tournament.id)[0].delivery_id, failed.delivery_id);
  const delivery = __test__.deliverSheetBackups(tournament.id);
  await until(() => backups(tournament.id)[0].status === "sending");
  assert.equal((await __test__.deliverSheetBackups(tournament.id)).busy, true);
  release();
  await delivery;
  await until(() => db.getBackupState(tournament.id).ok === 1);
  const done = backups(tournament.id)[0];
  assert.equal(done.delivery_id, failed.delivery_id);
  assert.equal(done.rows_json, failed.rows_json);
  assert.equal(done.attempts, 2);
  assert.deepEqual(counts(tournament.id), { submissions: 1, entries: 1, receipts: 1, sheets: 1, mail: 2 });
});

test("シート429はretry_atまで再配送せず、期限後に同じdeliveryIdと固定行で回復する", async () => {
  const t = fixture(), retryAt = clock + 90_000;
  let attempted = 0;
  appendBehavior = async rows => {
    if (rows[0][3] === t.name && ++attempted === 1) {
      return { ok: false, code: "rate_limit", status: 429, retryable: true,
        retry_at: new Date(retryAt).toISOString(), error: "合成API制限" };
    }
    return { ok: true, count: rows.length };
  };
  assert.equal((await post(t.id, application("sheet-retry"))).status, 201);
  await deliver(t.id);
  await until(() => db.getBackupState(t.id).failed === 1);
  const failed = backups(t.id)[0];
  assert.equal(failed.due_at, retryAt);
  assert.equal(failed.retryable, 1);
  assert.equal((await deliver(t.id)).sent, 0);
  clock = retryAt - 1;
  assert.equal((await deliver(t.id)).sent, 0);
  clock = retryAt;
  assert.deepEqual(await deliver(t.id), { sent: 1, succeeded: 1, failed: 0 });
  const done = backups(t.id)[0];
  assert.equal(done.status, "ok"); assert.equal(done.attempts, 2);
  assert.equal(done.delivery_id, failed.delivery_id); assert.equal(done.rows_json, failed.rows_json);
  const calls = sheetCalls.filter(c => c.deliveryId === done.delivery_id);
  assert.equal(calls.length, 2); assert.deepEqual(calls[0], calls[1]);
});

test("締切前の追加枠でも認証失敗は拒否し、保存・配送しない", async () => {
  clock = Date.parse("2099-04-30T23:56:00+09:00");
  const t = fixture();
  db.updateEntrySettings(t.id, { entries_open: 1, entry_deadline: "2099-04-30" });
  for (let n = 0; n < 121; n++) {
    const item = application("unverified-" + n);
    item.body.cf_turnstile_token = "synthetic-invalid";
    const reply = await post(t.id, item);
    assert.equal(reply.status, 403);
    assert.equal(reply.data.captcha, true);
  }
  assert.deepEqual(counts(t.id), { submissions: 0, entries: 0, receipts: 0, sheets: 0, mail: 0 });
});

test("同一回線150件を締切30秒前に全件受理し、151件目は制限、締切後は既存の受付だけ照会できる", { timeout: 20_000 }, async () => {
  clock = Date.parse("2099-04-30T23:59:30+09:00");
  const t = fixture();
  db.updateEntrySettings(t.id, { entries_open: 1, entry_deadline: "2099-04-30" });
  const attempts = Array.from({ length: 150 }, (_, i) => application("cutoff-" + i));
  await openForms(t.id, attempts.length);
  const result = await Promise.all(attempts.map(async item => ({ item, reply: await post(t.id, item) })));
  assert.equal(result.filter(({ reply }) => reply.status === 201).length, 150);
  assert.equal(new Set(result.map(({ reply }) => reply.data.applicant_token)).size, 150);
  const extra = application("cutoff-extra");
  const limited = await post(t.id, extra);
  assertLimited(limited, 60);
  assert.equal(limited.data.retry_past_deadline, true);
  clock += 60_000;
  const found = await Promise.all(result.map(({ item }) => post(t.id, item, "receipt")));
  assert.equal(found.filter(r => r.data.receipt_state === "accepted" && r.data.applicant_token).length, 150);
  assert.equal((await post(t.id, extra, "receipt")).data.receipt_state, "not_found");
  for (let i = 0; i < result.length; i++) {
    assert.equal(found[i].data.applicant_token, result[i].reply.data.applicant_token);
  }
  const late = await post(t.id, extra);
  assert.equal(late.status, 400);
  assert.match(late.data.error, /申込締切/);
  assert.deepEqual(counts(t.id), { submissions: 150, entries: 150, receipts: 150, sheets: 150, mail: 300 });
});
