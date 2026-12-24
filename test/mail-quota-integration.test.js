// 送信枠に達して待機したメールが、枠の回復後に未送信宛先へだけ配送されることを結合試験する。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");

process.env.DB_PATH = ":memory:";
process.env.KTTA_APP_MODE = "entry";
process.env.ADMIN_KEY = "synthetic-quota-admin";
process.env.SMTP_USER = "sender@example.invalid";
process.env.SMTP_PASS = "synthetic-only";
process.env.ADMIN_EMAIL = "office@example.invalid";
process.env.MAIL_BULK_DAILY_MAX = "150";
const messages = [];
let failure = null;
require("nodemailer").createTransport = () => ({ sendMail: async message => {
  messages.push(message);
  if (failure) throw Object.assign(new Error("公開してはいけない合成SMTP本文"), failure);
  return { accepted: [typeof message.to === "string" ? message.to : message.to.address], rejected: [], messageId: message.messageId };
} });
require("../lib/entry-mail-pdf").buildEntryMailAttachments = async () => [];
const db = require("../db");
const mailer = require("../mailer");
const { __test__ } = require("../server");
const DAY = 86_400_000;
const START = 1_800_000_000_000;

function receipt() {
  const tournament = db.createTournament({ name: "合成quota大会", date: "2099-05-01" });
  const event = "合成シングルス";
  db.updateEntrySettings(tournament.id, { entries_open: 1, event_config: [{ name: event, type: "singles", fee: 0 }] });
  const result = db.createTeamEntry(tournament.id, { team_name: "合成クラブ", contact_tel: "000-0000-0000", contact_email: "club@example.invalid", contact_name: "合成担当",
    entries: [{ event, name: "合成 選手", team: "合成クラブ" }] }, "", { queue_mail: true });
  assert.ok(result.ok, result.error);
  return { tournament, result };
}

function consume(count, now) {
  for (let i = 0; i < count; i++) {
    const reservation = db.reserveBulkMailQuota(150, now);
    assert.ok(reservation.ok);
    assert.equal(db.finishBulkMailQuota(reservation.id, true, now), true);
  }
}

const idFor = id => `<${createHash("sha256").update(id).digest("hex")}@kushirotta.jp>`;

test("実DBとserverの初回配送はquota待機でattemptを消費せず24時間後に未送信宛先だけ回復する", async t => {
  let now = START;
  t.mock.method(Date, "now", () => now);
  const before = messages.length;
  consume(149, now);
  const { tournament, result } = receipt();
  await __test__.deliverEntryMail(result.submission_id);
  const row = db.getEntryDesk(tournament.id).rows[0];
  const sent = row.mail.find(m => m.state === "sent");
  const waiting = row.mail.find(m => m.state === "pending");
  assert.ok(sent);
  assert.equal(waiting.due_at, START + DAY);
  assert.equal(waiting.wait_reason, "quota");
  assert.equal(messages.length - before, 1);
  assert.equal(messages[before].messageId, idFor("entry:" + result.submission_id + ":" + sent.recipient));
  await __test__.deliverEntryMail(result.submission_id);
  assert.equal(messages.length - before, 1);
  now += DAY;
  const jobs = db.claimEntryMail(result.submission_id);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].attempts, 1, "quota待機前のattemptは消費されていない");
  assert.equal(db.deferEntryMail(jobs[0], now + 1000), 1);
  now += 1000;
  await __test__.deliverEntryMail(result.submission_id);
  assert.equal(messages.length - before, 2);
  assert.ok(db.getEntryDesk(tournament.id).rows[0].mail.every(m => m.state === "sent"));
  assert.equal(messages.at(-1).messageId, idFor("entry:" + result.submission_id + ":" + waiting.recipient));
});

test("実DBとserverの修正通知もquota待機でattemptを消費せず保存済み申込を保持する", async t => {
  let now = START + 3 * DAY;
  t.mock.method(Date, "now", () => now);
  consume(150, now);
  const { result } = receipt();
  const edit = db.editSubmission(result.submission_id, { contact: { contact_name: "合成変更担当" } }, { actor: "applicant", notifyOffice: "enabled" });
  assert.ok(edit.ok, edit.error);
  const before = messages.length;
  await __test__.deliverEntryChangeMail();
  const status = db.entryChangeMailStatus(result.submission_id, edit.group);
  assert.equal(status.state, "pending");
  assert.equal(status.wait_reason, "quota");
  assert.equal(status.due_at, now + DAY);
  assert.equal(db.getSubmissionById(result.submission_id).contact_name, "合成変更担当");
  assert.equal(db.claimEntryChangeMail(now).length, 0);
  assert.equal(messages.length, before);
  now += DAY;
  const jobs = db.claimEntryChangeMail(now);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].attempts, 1, "修正通知もquota待機でattemptを消費しない");
  assert.equal(db.deferEntryChangeMail(jobs[0], now + 1000), 1);
  now += 1000;
  await __test__.deliverEntryChangeMail();
  assert.equal(db.entryChangeMailStatus(result.submission_id, edit.group).state, "sent");
  assert.equal(messages.length - before, 2);
  assert.equal(messages[before].messageId, idFor("change:" + edit.group + ":applicant"));
  assert.equal(messages[before + 1].messageId, idFor("change:" + edit.group + ":admin"));
});

test("実DB quotaでもDNS失敗の枠は返し、ESOCKETの送信不明予約は残す", async t => {
  const now = START + 6 * DAY;
  t.mock.method(Date, "now", () => now);
  t.after(() => { failure = null; });
  consume(149, now);
  failure = { code: "EDNS" };
  const failed = await mailer.sendOperatorRegistrationNotice({ name: "合成", email: "club@example.invalid" });
  assert.deepEqual(failed, { ok: false, code: "EDNS" });
  failure = { code: "ESOCKET" };
  assert.deepEqual(await mailer.sendOperatorRegistrationNotice({ name: "合成", email: "club@example.invalid" }), { ok: false, code: "ESOCKET" });
  assert.deepEqual(db.reserveBulkMailQuota(150, now), { ok: false, retry_at: now + DAY });
});
