const { test, after } = require("node:test");
const assert = require("node:assert/strict");

process.env.DB_PATH = ":memory:";
process.env.KTTA_APP_MODE = "entry";
process.env.ADMIN_KEY = "synthetic-capacity-admin";
process.env.SMTP_USER = "sender@example.invalid";
process.env.SMTP_PASS = "synthetic-only";
process.env.ADMIN_EMAIL = "office@example.invalid";
process.env.MAIL_BULK_DAILY_MAX = "300";
const messages = [];
require("nodemailer").createTransport = () => ({ sendMail: async message => {
  const to = typeof message.to === "string" ? message.to : message.to.address;
  messages.push({ ...message, to });
  return { accepted: [to], rejected: [], messageId: message.messageId };
} });
require("../lib/entry-mail-pdf").buildEntryMailAttachments = async () => [];
const Database = require("better-sqlite3");
const prepare = Database.prototype.prepare;
let raw, db;
Database.prototype.prepare = function(...args) { raw ||= this; return prepare.apply(this, args); };
try { db = require("../db"); } finally { Database.prototype.prepare = prepare; }
const { __test__ } = require("../server");
after(() => raw.close());

test("300宛先枠で100申込の両宛先200通と50修正100通を配送し、超過分も保存したまま回復する", async t => {
  const DAY = 86_400_000;
  let now = 1_800_000_000_000;
  t.mock.method(Date, "now", () => now);
  const tournament = db.createTournament({ name: "合成100申込検証", date: "2099-05-01" });
  const event = "合成シングルス";
  db.updateEntrySettings(tournament.id, { entries_open: 1, event_config: [{ name: event, type: "singles", fee: 700 }] });
  function save(i) {
    const result = db.createTeamEntry(tournament.id, {
      team_name: "合成クラブ" + i, contact_name: "合成 担当" + i,
      contact_email: "club" + i + "@example.invalid", contact_tel: "000-0000-0000",
      entries: [{ event, name: "合成 選手" + i, team: "合成クラブ" + i }],
    }, "synthetic-capacity-" + i, { queue_mail: true });
    assert.equal(result.ok, true, result.error);
    return result;
  }
  const submissions = Array.from({ length: 100 }, (_, i) => save(i));
  // 本番と同じ4件ずつの確保を使い、日付を進めずに全件を配送する。
  for (let i = 0; i < 50; i++) await __test__.deliverEntryMail();
  assert.equal(messages.length, 200);
  const desk = db.getEntryDesk(tournament.id);
  assert.equal(desk.rows.length, 100);
  assert.ok(desk.rows.every(row => row.mail.length === 2 && row.mail.every(mail => mail.state === "sent")));
  for (let i = 0; i < 100; i++) {
    const content = db.getSubmissionById(submissions[i].submission_id);
    assert.equal(content.total_amount, 700);
    assert.equal(messages.filter(message => message.to === "club" + i + "@example.invalid").length, 1);
  }
  assert.equal(messages.filter(message => message.to === "office@example.invalid").length, 100);

  const edits = submissions.slice(0, 50).map((submission, i) => {
    const result = db.editSubmission(submission.submission_id, { contact: { contact_name: "合成 変更" + i } },
      { actor: "applicant", notifyOffice: "enabled" });
    assert.equal(result.ok, true, result.error);
    return { submission, group: result.group };
  });
  for (let i = 0; i < 13; i++) await __test__.deliverEntryChangeMail();
  assert.equal(messages.length, 300);
  assert.ok(edits.every(({ submission, group }) => db.entryChangeMailStatus(submission.submission_id, group).state === "sent"));
  assert.equal(new Set(messages.map(message => message.messageId)).size, 300);

  const extra = save(100);
  await __test__.deliverEntryMail(extra.submission_id);
  assert.equal(messages.length, 300);
  const waiting = db.getEntryDesk(tournament.id).rows.find(row => row.submission_id === extra.submission_id);
  assert.ok(waiting);
  assert.equal(waiting.mail.length, 2);
  assert.ok(waiting.mail.every(mail => mail.state === "pending" && mail.wait_reason === "quota" && mail.due_at === now + DAY));
  assert.equal(db.getSubmissionById(extra.submission_id).total_amount, 700);
  now += DAY;
  await __test__.deliverEntryMail(extra.submission_id);
  assert.equal(messages.length, 302);
  assert.ok(db.getEntryDesk(tournament.id).rows.find(row => row.submission_id === extra.submission_id).mail.every(mail => mail.state === "sent"));
});
