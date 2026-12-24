// 担当者が申込修正とメール再送を扱う際、宛先の食い違いを保留して重複配送を防げるかを検証する。
const { test, before, after, mock } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");

Object.assign(process.env, {
  DB_PATH: ":memory:", NODE_ENV: "test", KTTA_APP_MODE: "full",
  ADMIN_KEY: "synthetic-admin-atomic", OWNER_KEY: "", PUBLIC_BASE_URL: "",
  SMTP_USER: "sender@example.invalid", SMTP_PASS: "synthetic-only", ADMIN_EMAIL: "office@example.invalid",
  MAIL_BULK_DAILY_MAX: "150", TURNSTILE_SECRET: "",
});
const Database = require("better-sqlite3"), prepare = Database.prototype.prepare;
let raw, db;
Database.prototype.prepare = function(...args) { raw ||= this; return prepare.apply(this, args); };
try { db = require("../db"); } finally { Database.prototype.prepare = prepare; }
let smtpMode = "valid", externalCalls = 0;
const smtp = [], sheets = [];
mock.method(require("nodemailer"), "createTransport", () => ({ sendMail: async message => {
  assert.equal(raw.inTransaction, false, "SMTPはコミット後だけに呼ぶ");
  smtp.push(message);
  const to = typeof message.to === "string" ? message.to : message.to.address;
  return { accepted: [smtpMode === "mismatch" ? "unrelated@example.invalid" : to], rejected: [], messageId: message.messageId };
} }));
mock.method(require("../lib/entry-mail-pdf"), "buildEntryMailAttachments", async () => {
  assert.equal(raw.inTransaction, false, "PDF生成も変更トランザクションの外で行う");
  return [];
});
mock.method(require("../lib/sheets-backup"), "create", () => ({ enabled: true, tab: "合成控え", async append(rows, options) {
  assert.equal(raw.inTransaction, false, "Sheets通信はコミット後だけに呼ぶ");
  sheets.push({ rows, options });
  return { ok: true, count: rows.length };
} }));
const nativeFetch = global.fetch;
mock.method(global, "fetch", (input, init) => {
  if (new URL(String(input)).hostname !== "127.0.0.1") { externalCalls++; throw new Error("外部通信は禁止"); }
  return nativeFetch(input, init);
});
const { app, __test__ } = require("../server");
let server, base, serial = 0;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  if (server) await new Promise((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
  assert.equal(externalCalls, 0);
  mock.restoreAll();
  raw.close();
});

function fixture() {
  const n = ++serial, event = "合成シングルス";
  const tournament = db.createTournament({ name: "合成本部変更" + n, date: "2099-05-04" });
  db.updateEntrySettings(tournament.id, { entries_open: 1, event_config: [{ name: event, type: "singles", fee: 700 }] });
  const player = db.createPlayer({ name: "合成 選手" + n, team: "合成所属" + n, furigana: "ごうせい せんしゅ", gender: "male", category: "general" });
  const result = db.createTeamEntry(tournament.id, { team_name: player.team, contact_name: "合成担当",
    contact_email: "applicant@example.invalid", contact_tel: "000-0000-0000",
    entries: [{ event, name: player.name, team: player.team, player_id: player.id, furigana: player.furigana }] },
  "synthetic-entry-" + n, { queue_mail: true });
  assert.ok(result.ok, result.error);
  return { tournament, player, result, event, id: result.entrant_ids[0] };
}
async function request(method, path, body) {
  const response = await fetch(base + path, { method,
    headers: { "Content-Type": "application/json", "X-Admin-Key": process.env.ADMIN_KEY, Origin: base },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  return { status: response.status, data: await response.json() };
}
function snapshot() {
  return Object.fromEntries(["players", "affiliations", "entrants", "entry_submissions", "tournament_players", "matches",
    "entry_changes", "entry_mail_jobs", "entry_change_mail_jobs", "sheet_backup_log", "submission_tokens", "bulk_mail_quota"]
    .map(table => [table, raw.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
}
function failOutbox() {
  raw.exec("CREATE TRIGGER fail_admin_outbox BEFORE INSERT ON sheet_backup_log BEGIN SELECT RAISE(ABORT,'synthetic-admin-outbox'); END");
}
const stopFailing = () => raw.exec("DROP TRIGGER fail_admin_outbox");
async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(check(), "模擬通知が完了する");
}

test("修正通知の宛先不一致を保留し、未送信と照合した後だけ同じ配送IDで再送できる", async () => {
  const f = fixture();
  smtpMode = "mismatch";
  try {
    const change = db.editSubmission(f.result.submission_id, { contact: { contact_name: "合成変更担当" } },
      { actor: "admin", notifyOffice: "enabled" });
    const first = smtp.length;
    await __test__.deliverEntryChangeMail();
    const failed = db.entryChangeMailStatus(f.result.submission_id, change.group);
    assert.equal(failed.state, "restore_hold");
    assert.equal(failed.applicant_state, "restore_hold");
    assert.equal(failed.office_state, "restore_hold");
    assert.deepEqual(raw.prepare("SELECT applicant_sent,admin_sent FROM entry_change_mail_jobs WHERE id=?").get(change.group),
      { applicant_sent: 0, admin_sent: 0 });
    assert.equal(smtp.length - first, 2);
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM bulk_mail_quota WHERE state='reserved'").get().n, 2,
      "送信不明の予約は実DBで保持する");
    assert.equal(db.getEntryDesk(f.tournament.id).totals.entries, 1);
    smtpMode = "valid";
    assert.equal(db.retryEntryChangeMail(f.result.submission_id, change.group), false);
    await __test__.deliverEntryChangeMail();
    assert.equal(smtp.length - first, 2);
    for (const recipient of ["applicant","admin"]) {
      const review = {kind:"change",job_id:change.group,recipient,decision:"resend",confirmed:true};
      assert.equal(db.reviewRestoredEntryMail(f.result.submission_id,{...review,source:"record"},"fixture").status,409);
      assert.equal(db.reviewRestoredEntryMail(f.result.submission_id,{...review,source:"provider",reference:"TEST-" + recipient},"fixture").queued,true);
    }
    await __test__.deliverEntryChangeMail();
    assert.equal(db.entryChangeMailStatus(f.result.submission_id, change.group).state, "sent");
    assert.equal(smtp.length - first, 4);
    assert.equal(smtp[first].messageId, smtp[first + 2].messageId);
    assert.equal(smtp[first + 1].messageId, smtp[first + 3].messageId);
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM bulk_mail_quota WHERE state='accepted'").get().n, 2);
  } finally { smtpMode = "valid"; }
});

const operations = [
  { name: "所属・参加費の直接編集", method: "PUT", path: f => `/api/entrants/${f.id}`, body: { team: "合成変更所属", fee: 1234 } },
  { name: "取消", method: "PUT", path: f => `/api/entrants/${f.id}`, body: { status: "cancelled" } },
  { name: "承認", initial: "pending", method: "PUT", path: f => `/api/tournaments/${f.tournament.id}/entries/${f.id}/status`, body: { status: "confirmed" } },
  { name: "承認待ちへ変更", method: "PUT", path: f => `/api/tournaments/${f.tournament.id}/entries/${f.id}/status`, body: { status: "pending" } },
  { name: "却下", method: "PUT", path: f => `/api/tournaments/${f.tournament.id}/entries/${f.id}/status`, body: { status: "rejected" } },
  { name: "個別修正", method: "POST", path: f => `/api/tournaments/${f.tournament.id}/entries/${f.id}/fix`, body: { team: "合成修正所属", furigana: "ごうせい しゅうせい" } },
  { name: "物理削除と試合枠", method: "DELETE", path: f => `/api/entrants/${f.id}`, setup(f) {
    db.createEntrant({ tournament_id: f.tournament.id, event: f.event, name: "合成対戦相手", team: "合成別所属", status: "confirmed" });
    db.generateBracket(f.tournament.id, f.event);
    assert.ok(raw.prepare("SELECT COUNT(*) AS n FROM matches WHERE player1_entrant_id=? OR player2_entrant_id=?").get(f.id, f.id).n);
  } },
];

test("本部HTTP変更は控えINSERT失敗時に出場・料金・履歴・両メール待ち・試合枠を全て戻す", async t => {
  for (const operation of operations) await t.test(operation.name, async () => {
    const f = fixture();
    if (operation.initial) db.setEntrantStatus(f.id, operation.initial);
    operation.setup?.(f);
    const before = snapshot(), sent = smtp.length, appended = sheets.length;
    failOutbox();
    try {
      const result = await request(operation.method, operation.path(f), operation.body);
      assert.equal(result.status, 500, JSON.stringify(result.data));
      assert.deepEqual(snapshot(), before);
      assert.equal(smtp.length, sent);
      assert.equal(sheets.length, appended);
    } finally { stopFailing(); }
  });
});

test("同期DB変更の共通transactionは既存選手の上書き・新規選手・申込作成も配送待ち失敗と一緒に戻す", () => {
  const f = fixture(), before = snapshot();
  failOutbox();
  try {
    assert.throws(() => db.withEntryChangeTransaction(() => {
      db.updatePlayer(f.player.id, { ...db.getPlayer(f.player.id), team: "合成上書き所属", furigana: "ごうせい うわがき" });
      const created = db.createEntry(f.tournament.id, { name: "合成 新規選手", team: "合成新規所属", events: [f.event], auto_confirm: true });
      assert.ok(created.ok, created.error);
      const old = db.getEntrant(f.id);
      const changed = db.updateEntrant(f.id, { team: "合成上書き所属", fee: 1234 });
      db.recordAdminEntrantChange(old, changed, { notifyOffice: "enabled" });
    }), /synthetic-admin-outbox/);
    assert.deepEqual(snapshot(), before);
  } finally { stopFailing(); }
});

test("存在しない出場・不正状態・競合の既存応答を変えず、履歴と配送待ちも増やさない", async () => {
  const f = fixture(), before = snapshot();
  assert.equal((await request("PUT", "/api/entrants/synthetic-missing", { team: "合成所属" })).status, 404);
  assert.equal((await request("DELETE", "/api/entrants/synthetic-missing")).status, 200);
  assert.equal((await request("PUT", `/api/tournaments/${f.tournament.id}/entries/synthetic-missing/status`, { status: "confirmed" })).status, 404);
  assert.equal((await request("POST", `/api/tournaments/${f.tournament.id}/entries/synthetic-missing/fix`, { team: "合成所属" })).status, 400);
  assert.equal((await request("PUT", `/api/tournaments/${f.tournament.id}/entries/${f.id}/status`, { status: "synthetic-invalid" })).status, 400);
  const conflict = await request("PUT", `/api/entrants/${f.id}`, { team: "合成変更所属", base_fields: { team: "合成旧値" } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.conflict, true);
  const staleDelete = await request("DELETE", `/api/entrants/${f.id}?base_rev=synthetic-stale`);
  assert.equal(staleDelete.status, 409);
  assert.equal(staleDelete.data.conflict, true);
  assert.equal(staleDelete.data.bracket_rev, db.bracketRev(f.tournament.id, f.event));
  const unauthorized = await fetch(base + `/api/entrants/${f.id}`, { method: "PUT",
    headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ fee: 1234 }), signal: AbortSignal.timeout(5000) });
  assert.equal(unauthorized.status, 401);
  await unauthorized.arrayBuffer();
  assert.deepEqual(snapshot(), before);
});

test("正常な本部変更は既存レスポンスと参加費を保ち、履歴と両配送待ちを確定してから通知する", async t => {
  for (const operation of operations) await t.test(operation.name, async () => {
    const f = fixture();
    if (operation.initial) db.setEntrantStatus(f.id, operation.initial);
    operation.setup?.(f);
    const result = await request(operation.method, operation.path(f), operation.body);
    assert.equal(result.status, 200, JSON.stringify(result.data));
    if (operation.method === "DELETE" || operation.body?.status && operation.path(f).endsWith("/status") || operation.path(f).endsWith("/fix")) {
      assert.equal(result.data.ok, true);
    } else assert.equal(result.data.id, f.id);
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM entry_changes WHERE submission_id=?").get(f.result.submission_id).n, 1);
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM sheet_backup_log WHERE submission_id=?").get(f.result.submission_id).n, 2);
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM entry_mail_jobs WHERE submission_id=?").get(f.result.submission_id).n, 2);
    const notice = raw.prepare("SELECT id FROM entry_change_mail_jobs WHERE submission_id=?").get(f.result.submission_id);
    assert.ok(notice);
    const active = db.getEntrants(f.tournament.id).filter(e => e.submission_id === f.result.submission_id && !["cancelled", "rejected"].includes(e.status));
    const total = raw.prepare("SELECT total_amount FROM entry_submissions WHERE id=?").get(f.result.submission_id).total_amount;
    assert.equal(total, active.reduce((sum, e) => sum + e.fee, 0));
    if (operation.body?.fee) assert.equal(total, 1234);
    await __test__.deliverEntryChangeMail();
    await until(() => db.entryChangeMailStatus(f.result.submission_id, notice.id).state === "sent");
  });
});
