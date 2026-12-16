"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { createRequire } = require("node:module");

assert.match(path.basename(__dirname), /^ktta-r2-mail-proof-\d{6,20}-\d{1,3}\.[A-Za-z0-9]+$/);
process.umask(0o077);
const appDir = path.join(__dirname, "app");
const app = createRequire(path.join(appDir, "package.json"));
const { decode } = app("./deploy/entry-mail-r2");
const { deliveryKey, deliveryFingerprint, journalPath, createJournal } = app("./lib/entry-mail-recovery");
const data = path.join(__dirname, "data");
const source = path.join(data, "source.db");
const snapshot = path.join(data, "before-mail.db");
const restored = path.join(data, "isolated-restored.db");
const fixture = path.join(data, "fixture.json");
const wrapper = path.join(__dirname, "r2-mail-proof-rclone.cjs");
const logical = "r2:ktta-mail-proof/";
const object = "ktta-entry-mail-accepted-v1.json.gz";
const readFixture = () => JSON.parse(fs.readFileSync(fixture, "utf8"));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const proof = event => console.log("MAIL_TIMER_PROOF " + JSON.stringify(event));
const cfg = {
  NODE_ENV: "test", KTTA_APP_MODE: "entry", DB_PATH: source, SNAPSHOT_DIR: path.join(data, "private-snapshots"),
  ADMIN_KEY: "test-only-admin", OWNER_KEY: "test-only-owner", SMTP_HOST: "smtp.example.invalid",
  SMTP_USER: "sender@example.invalid", SMTP_PASS: "test-only", ADMIN_EMAIL: "office@example.invalid",
};
Object.assign(process.env, cfg);

const syntheticDelivery = (journal, key, outcome) => {
  const reservation = journal.begin(key, false);
  assert.ok(reservation.attempt);
  journal.finish(key, reservation, outcome);
};

function seed() {
  assert.equal(fs.existsSync(source), false);
  const db = app("./db");
  const Database = app("better-sqlite3");
  const event = "合成シングルス";
  const t = db.createTournament({ name: "合成R2検証大会", date: "2099-05-01" });
  db.updateEntrySettings(t.id, { entries_open: 1, event_config: [{ name: event, type: "singles", fee: 700 }] });
  const submission = db.createTeamEntry(t.id, {
    team_name: "合成団体", contact_tel: "000-0000-0000", contact_email: "applicant@example.invalid",
    contact_name: "合成 担当", entries: [{ event, name: "合成 選手", furigana: "ごうせい せんしゅ", team: "合成団体" }],
  }, "", { queue_mail: true });
  assert.ok(submission.ok);
  const sid = submission.submission_id;
  const edit = db.editSubmission(sid, { contact: { contact_name: "合成 修正後" } }, { actor: "applicant", notifyOffice: "enabled" });
  assert.ok(edit.ok);
  const mails = {
    first: deliveryKey("entry", sid, "applicant"),
    second: deliveryKey("change", edit.group, "admin"),
    late: deliveryKey("entry", sid, "admin"),
    unknown: deliveryKey("change", edit.group, "applicant"),
  };
  const keys = Object.fromEntries(Object.entries(mails).map(([slot, key]) => [slot, deliveryFingerprint(key)]));

  // メール送信が始まる前の申込DBバックアップを作る。
  const raw = new Database(source, { fileMustExist: true });
  try { raw.prepare("VACUUM INTO ?").run(snapshot); }
  finally { raw.close(); }
  fs.writeFileSync(fixture, JSON.stringify({ tid: t.id, sid, notice: edit.group, token: submission.applicant_token, mails, keys }), { flag: "wx" });
  syntheticDelivery(db.entryMailJournal, mails.first, "sent");
  syntheticDelivery(db.entryMailJournal, mails.unknown, "unknown");
  db.entryMailJournal.close();
  proof({ stage: "seed", initialSyntheticAcceptance: 1, unknown: 1, externalMailSent: 0 });
}

function accept(slot) {
  const f = readFixture();
  const journal = createJournal(journalPath(source));
  try { syntheticDelivery(journal, f.mails[slot], "sent"); }
  finally { journal.close(); }
  proof({ stage: slot === "second" ? "accept_between_runs" : "accept_after_archive", syntheticAcceptance: 1, externalMailSent: 0 });
}

function checkR2(count) {
  const { keys } = readFixture();
  const bytes = execFileSync(wrapper, ["cat", logical + object, "--count", "8388609"], { timeout: 30000 });
  const archive = decode(bytes);
  assert.deepEqual([...archive.accepted.keys()].sort(), (count === 1 ? [keys.first] : [keys.first, keys.second]).sort());
  proof({ stage: "r2_readback", count, bytes: bytes.length, sha256: digest(bytes), capturedAt: new Date(archive.captured_at).toISOString() });
  return archive;
}

function empty() {
  const list = execFileSync(wrapper, ["lsf", logical, "--files-only", "--include", "/" + object], { timeout: 30000 });
  assert.equal(list.length, 0, "この試験専用のR2オブジェクトは既に存在します");
  proof({ stage: "before_timer", testObjectExists: false });
}

function recover() {
  checkR2(2);
  assert.equal(fs.existsSync(restored), false);
  assert.equal(fs.existsSync(journalPath(restored)), false);
  app("./lib/database-restore").prepareRestore(snapshot, restored);
  const before = digest(fs.readFileSync(restored));
  const output = execFileSync("/usr/bin/node", [path.join(appDir, "deploy", "entry-mail-r2.js"), "recover"], {
    timeout: 60000, env: { PATH: process.env.PATH, HOME: process.env.HOME, DB_PATH: restored, OFFSITE_R2_REMOTE: logical + "db/", RCLONE_CMD: wrapper },
  }).toString().trim();
  const result = JSON.parse(output.slice(output.indexOf("{")));
  assert.equal(result.activity, "acceptance_imported");
  assert.equal(result.count, 2);
  assert.equal(digest(fs.readFileSync(restored)), before);
  proof({ stage: "recover", imported: 2, isolatedSubmissionDbUnchanged: true });
}

async function inspect() {
  const f = readFixture();
  process.env.DB_PATH = restored;
  process.env.SNAPSHOT_DIR = path.join(data, "restored-private-snapshots");
  const clock = Date.now;
  let offset = 0, attempts = 0;
  Date.now = () => clock() + offset;
  app("nodemailer").createTransport = () => ({ sendMail: async () => { attempts++; throw new Error("試験に外部送信は不要です"); } });
  const db = app("./db");
  const { __test__ } = app("./server");
  assert.equal(app("./mailer").isEnabled(), true, "配送が無効だったために検査が通る状態を除く");
  const held = [
    ["change", "applicant", "held", "unknown"],
    ["entry", "admin", "held", "unknown"],
  ];
  const checkDesk = () => {
    const row = db.getEntryDesk(f.tid, { submissionId: f.sid }).row;
    assert.equal(row.mail.find(x => x.recipient === "applicant").state, "sent");
    assert.equal(db.entryChangeMailStatus(f.sid, f.notice).office_state, "sent");
    assert.deepEqual(row.mail_recovery.map(x => [x.kind, x.recipient, x.status, x.evidence_state]).sort(), held);
  };
  assert.equal(db.getSubmissionByToken(f.token).entries.length, 1);
  checkDesk();
  await __test__.deliverEntryMail();
  await __test__.deliverEntryChangeMail();
  assert.equal(attempts, 0);
  offset = 25 * 3600000;
  assert.equal(db.retryEntryMail(f.sid, "admin"), false);
  assert.equal(db.retryEntryChangeMail(f.sid, f.notice), false);
  const review = db.reviewRestoredEntryMail(f.sid, {
    kind: "entry", job_id: f.sid, recipient: "admin", decision: "resend", source: "record", confirmed: true,
  }, "r2-proof");
  assert.equal(review.status, 409);
  await __test__.deliverEntryMail();
  await __test__.deliverEntryChangeMail();
  checkDesk();
  assert.equal(attempts, 0);
  proof({ stage: "inspect", archiveKnownSent: 2, permanentlyHeldUntilConfirmed: 2, simulatedHours: 25,
    duplicateSendAttempts: attempts, realEmailSent: 0 });
}

const phases = { seed, second: () => accept("second"), late: () => accept("late"), empty,
  read1: () => checkR2(1), recover, inspect,
  cleanup: () => process.stdout.write(execFileSync(wrapper, ["fixture-cleanup"], { timeout: 85000 })),
};
(async () => {
  assert.ok(Object.hasOwn(phases, process.argv[2]));
  await phases[process.argv[2]]();
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
