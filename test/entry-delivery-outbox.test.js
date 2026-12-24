// 受付を別の保管先にも控える処理の検証。控えの作成条件と未記録分を回収できる範囲を確かめる。
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");

process.env.DB_PATH = ":memory:";
process.env.KTTA_APP_MODE = "entry";
const Database = require("better-sqlite3");
const prepare = Database.prototype.prepare;
let raw, db;
Database.prototype.prepare = function(...args) { raw ||= this; return prepare.apply(this, args); };
try { db = require("../db"); } finally { Database.prototype.prepare = prepare; }
after(() => raw.close());

const event = "一般男子シングルス", extraEvent = "一般女子シングルス";
function fixture() {
  const t = db.createTournament({ name: "合成配送検証", date: "2099-05-01" });
  db.updateEntrySettings(t.id, { entries_open: 1,
    event_config: [event, extraEvent].map(name => ({ name, type: "singles", fee: 700 })) });
  return t;
}
function form() {
  return { team_name: "合成クラブ", contact_name: "合成 担当", contact_email: "fixture@example.invalid",
    entries: [{ event, name: "合成 選手", team: "合成クラブ" }] };
}
function save(t = fixture(), opts = {}) {
  const result = db.createTeamEntry(t.id, form(), crypto.randomUUID(), opts);
  assert.ok(result.ok, result.error);
  return { t, ...result };
}
function logs(id) { return raw.prepare("SELECT * FROM sheet_backup_log WHERE submission_id=? ORDER BY id").all(id); }
function count(table) { return raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n; }
function disk(t) {
  const os = require("node:os");
  const base = process.platform === "darwin"
    ? path.join(os.homedir(), "Desktop", "claude:codex", "tabletennis_作業") : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, "20261209_delivery-fixture-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, DB_PATH: path.join(dir, "fixture.db"), SNAPSHOT_DIR: path.join(dir, "snapshots") };
  const run = code => {
    const r = spawnSync(process.execPath, ["-e", code], { cwd: path.join(__dirname, ".."), env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return JSON.parse(r.stdout.trim().split("\n").at(-1));
  };
  run.concurrent = code => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", code], { cwd: path.join(__dirname, ".."), env });
    let out = "", err = "";
    child.stdout.on("data", data => { out += data; });
    child.stderr.on("data", data => { err += data; });
    child.on("error", reject);
    child.on("close", status => {
      try { assert.equal(status, 0, err || out); resolve(JSON.parse(out.trim().split("\n").at(-1))); }
      catch (error) { reject(error); }
    });
  });
  return run;
}

test("既定無効では控えを作らず、明示時だけ未記録原本を回収する", () => {
  const r = save();
  assert.equal(logs(r.submission_id).length, 0);
  assert.equal(db.queueSubmissionBackup(r.submission_id, "新規"), null);
  assert.equal(db.getBackupState(r.t.id).missing, 1);
  db.configureEntryDelivery({ sheet_enabled: true });
  assert.equal(db.claimSheetBackups(r.t.id).length, 0);
  assert.equal(db.queueMissingBackups(r.t.id), 1);
  assert.equal(db.queueMissingBackups(r.t.id), 0);
  assert.equal(db.getBackupState(r.t.id).missing, 0);
  assert.equal(logs(r.submission_id).length, 1);
});

test("受付と同時にスナップショットを固定し、replayも明示dedupeも重複を作らない", () => {
  const t = fixture(), body = form(), op = crypto.randomUUID();
  const opts = { queue_mail: true, receipt: { key: "a".repeat(64), digest: db.entryReceiptDigest(body) } };
  const r = db.createTeamEntry(t.id, body, op, opts);
  assert.ok(r.ok, r.error);
  const original = logs(r.submission_id)[0];
  assert.match(original.delivery_id, /^[0-9a-f-]{36}$/);
  assert.equal(original.kind, "新規");
  assert.equal(db.getPublicEntryReceipt(t.id, op, opts.receipt.key, opts.receipt.digest).submission_id, r.submission_id);
  db.createTeamEntry(t.id, form(), op, opts);
  db.queueSubmissionBackup(r.submission_id, "新規", { dedupe_key: "entry:"+op });
  assert.equal(logs(r.submission_id).length, 1);
  const edited = db.editSubmission(r.submission_id, { contact: { team_name: "合成変更クラブ" } }, { actor: "admin", notifyOffice: "enabled" });
  assert.ok(edited.ok, edited.error);
  const rows = logs(r.submission_id);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].rows_json, original.rows_json);
  assert.equal(JSON.parse(rows[1].rows_json)[0][4], "合成変更クラブ");
  assert.equal(db.entryChangeMailStatus(r.submission_id, edited.group).state, "pending");
});

test("併合・本部登録は対象とし、修正内の種目追加は最後に1件だけ固定する", () => {
  const r = save();
  const merged = db.createTeamEntry(r.t.id, { ...form(), entries: [...form().entries,
    { event: extraEvent, name: "合成 別選手", team: "合成クラブ" }] }, "merged-fixture");
  assert.equal(merged.merged, true);
  assert.equal(logs(r.submission_id).length, 2);
  assert.equal(logs(r.submission_id)[1].kind, "併合");
  assert.equal(JSON.parse(logs(r.submission_id)[1].rows_json).length, 2);
  const mt = fixture();
  const manual = db.createManualSubmission(mt.id, { contact: { team_name: "合成本部" },
    add: [{ event, name: "合成 本部選手", team: "合成本部" }] }, "manual-fixture");
  assert.ok(manual.ok, manual.error);
  assert.equal(manual.applicant_token, "");
  assert.equal(logs(manual.submission_id)[0].kind, "本部登録");
  const added = db.editSubmission(manual.submission_id, { add: [{ event: extraEvent, name: "合成 追加", team: "合成本部" }] },
    { actor: "admin", notifyOffice: "enabled" });
  assert.ok(added.ok, added.error);
  assert.equal(logs(manual.submission_id).length, 2);
  assert.equal(JSON.parse(logs(manual.submission_id)[1].rows_json).length, 2);
  db.editSubmission(manual.submission_id, {}, { actor: "admin" });
  assert.equal(logs(manual.submission_id).length, 2);
});

test("Sheets待ちINSERT失敗で申込・出場・番号・receipt・通知を全てロールバックする", () => {
  const t = fixture(), body = form();
  const tables = ["entrants", "entry_submissions", "submission_tokens", "entry_receipts", "entry_mail_jobs", "sheet_backup_log"];
  const before = tables.map(count);
  raw.exec("CREATE TRIGGER fail_outbox BEFORE INSERT ON sheet_backup_log BEGIN SELECT RAISE(ABORT,'synthetic-outbox-failure'); END");
  try {
    assert.throws(() => db.createTeamEntry(t.id, body, "rollback-fixture", { queue_mail: true,
      receipt: { key: "b".repeat(64), digest: db.entryReceiptDigest(body) } }), /synthetic-outbox-failure/);
    assert.deepEqual(tables.map(count), before);
  } finally { raw.exec("DROP TRIGGER fail_outbox"); }
});

test("例外なしに明細・配送予約・確認控えが欠けても新規受付を確定しない", () => {
  const t = fixture(), body = form();
  const tables = ["entrants", "entry_submissions", "submission_tokens", "entry_receipts", "entry_mail_jobs", "sheet_backup_log"];
  const before = tables.map(count);
  for (const sql of [
    "BEFORE INSERT ON entry_mail_jobs WHEN NEW.recipient='applicant' BEGIN SELECT RAISE(IGNORE); END",
    "BEFORE INSERT ON entry_receipts BEGIN SELECT RAISE(IGNORE); END",
    "AFTER INSERT ON entry_submissions BEGIN DELETE FROM entrants WHERE submission_id=NEW.id; END",
    "AFTER INSERT ON entry_submissions BEGIN UPDATE entrants SET fee=fee+10 WHERE submission_id=NEW.id; END",
  ]) {
    raw.exec("CREATE TRIGGER incomplete_entry " + sql);
    try {
      assert.throws(() => db.createTeamEntry(t.id, body, crypto.randomUUID(), { queue_mail: true,
        receipt: { key: "c".repeat(64), digest: db.entryReceiptDigest(body) } }), /保存内容を照合/);
      assert.deepEqual(tables.map(count), before);
    } finally { raw.exec("DROP TRIGGER incomplete_entry"); }
  }
});

test("修正の確認記録・変更履歴・メール予約が欠ければ元の申込を維持する", () => {
  const r = save(), sid = r.submission_id;
  const view = db.getSubmissionById(sid);
  const tables = ["entry_edit_receipts", "entry_changes", "entry_change_mail_jobs", "sheet_backup_log"];
  const before = tables.map(count);
  for (const operation of [...tables.slice(0,3).map(table => "INSERT ON " + table),
    "UPDATE OF contact_name ON entry_submissions", "UPDATE OF contact_name ON entrants", "UPDATE OF total_amount ON entry_submissions"]) {
    raw.exec("CREATE TRIGGER incomplete_edit BEFORE " + operation + " BEGIN SELECT RAISE(IGNORE); END");
    try {
      assert.throws(() => db.editSubmission(sid, { contact: { contact_name: "合成 変更後" } },
        { requestId: "e".repeat(32), revision: "", actor: "applicant", notifyOffice: "enabled" }), /保存内容を照合/);
      assert.deepEqual(tables.map(count), before);
      assert.deepEqual(db.getSubmissionById(sid), view);
    } finally { raw.exec("DROP TRIGGER incomplete_edit"); }
  }
});

test("Sheets待ちINSERT失敗で編集・追加・履歴・変更通知も全てロールバックする", () => {
  const r = save(), tables = ["entrants", "entry_changes", "entry_change_mail_jobs", "sheet_backup_log"];
  const before = tables.map(count), view = db.getSubmissionById(r.submission_id);
  raw.exec("CREATE TRIGGER fail_edit_outbox BEFORE INSERT ON sheet_backup_log BEGIN SELECT RAISE(ABORT,'synthetic-edit-outbox'); END");
  try {
    assert.throws(() => db.editSubmission(r.submission_id, { contact: { team_name: "戻す合成所属" },
      add: [{ event: extraEvent, name: "合成 取消追加", team: "合成クラブ" }] }, { actor: "admin", notifyOffice: "enabled" }), /synthetic-edit-outbox/);
    assert.deepEqual(tables.map(count), before);
    assert.deepEqual(db.getSubmissionById(r.submission_id), view);
  } finally { raw.exec("DROP TRIGGER fail_edit_outbox"); }
});

test("取消・差替・本部変更履歴も保存トランザクション内で控えを作る", () => {
  const r = save();
  const replace = db.applicantReplaceEntrantBySubmission(r.submission_id, r.entrant_ids[0],
    { name: "合成 差替", team: "合成クラブ", notifyOffice: "enabled" });
  assert.ok(replace.ok, replace.error);
  assert.equal(logs(r.submission_id).length, 2);
  const cancelled = db.applicantCancelEntrantBySubmission(r.submission_id, r.entrant_ids[0], "合成取消", { notifyOffice: "enabled" });
  assert.ok(cancelled.ok, cancelled.error);
  assert.equal(logs(r.submission_id).length, 3);
  assert.equal(JSON.parse(logs(r.submission_id)[2].rows_json)[0][10], "取消");
  assert.equal(db.getSubmissionById(r.submission_id).total_amount, 0);
  const before = db.getEntrant(r.entrant_ids[0]);
  const after = db.updateEntrant(before.id, { team: "合成 管理変更" });
  const changed = db.recordAdminEntrantChange(before, after, { notifyOffice: "enabled" });
  assert.ok(changed.group);
  assert.equal(logs(r.submission_id).length, 4);
  assert.equal(db.recordAdminEntrantChange(after, after), null);
  assert.equal(logs(r.submission_id).length, 4);
});

test("Sheets claim競合・期限切れ回収・旧lease更新拒否と再試行期限を守る", () => {
  const r = save(), now = 1000;
  const [job] = db.claimSheetBackups(r.t.id, now, 1);
  assert.equal(job.attempts, 1);
  assert.equal(job.rows.length, 1);
  assert.equal(db.claimSheetBackups(r.t.id, now+1).length, 0);
  assert.equal(db.finishSheetBackup(job, { ok: true }, job.leased_until), 0);
  const [next] = db.claimSheetBackups(r.t.id, job.leased_until);
  assert.equal(next.delivery_id, job.delivery_id);
  assert.notEqual(next.lease_token, job.lease_token);
  assert.equal(db.finishSheetBackup(job, { ok: true }, next.leased_until-1), 0);
  const retryAt = next.leased_until+1000000;
  assert.equal(db.finishSheetBackup(next, { ok: false, code: "rate_limit", retry_at: new Date(retryAt).toISOString() }, next.leased_until-1), 1);
  assert.equal(db.claimSheetBackups(r.t.id, retryAt-1).length, 0);
  const [retry] = db.claimSheetBackups(r.t.id, retryAt);
  assert.equal(retry.attempts, 3);
  assert.equal(db.finishSheetBackup(retry, { ok: false, code: "permission", status: 403 }, retryAt+1), 1);
  assert.equal(db.claimSheetBackups(r.t.id, retryAt+86400000).length, 0);
  assert.equal(db.retrySheetBackups(r.t.id), 1);
  const [manual] = db.claimSheetBackups(r.t.id, retryAt+86400000);
  assert.equal(manual.delivery_id, job.delivery_id);
  assert.equal(db.retrySheetBackups(r.t.id), 0);
  assert.equal(db.finishSheetBackup(manual, { ok: true }, retryAt+86400001), 1);
  assert.equal(db.finishSheetBackup(retry, { ok: false }, retryAt+86400002), 0);
  assert.equal(db.getBackupState(r.t.id).ok, 1);
});

test("最後の出場を物理削除しても出場なしの制御行を固定し、空の成功にしない", () => {
  const r = save(), before = db.getEntrant(r.entrant_ids[0]);
  db.deleteEntrant(before.id);
  const change = db.recordAdminEntrantChange(before, null, { notifyOffice: "enabled" });
  assert.ok(change.group);
  const latest = logs(r.submission_id).at(-1);
  assert.equal(latest.kind, "削除");
  const rows = JSON.parse(latest.rows_json);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].length, 12);
  assert.deepEqual(rows[0].slice(2), [r.submission_id,"合成配送検証","合成クラブ","","","","",0,"出場なし","あり"]);
  assert.equal(db.getSubmissionById(r.submission_id).total_amount, 0);
  assert.ok(db.createTeamEntry(r.t.id, { ...form(), entries: [] }, "empty-fixture").error);
});

test("legacy行は自動配送せず、旧API互換と明示再送だけを許す", () => {
  const r = save();
  raw.prepare("DELETE FROM sheet_backup_log WHERE submission_id=?").run(r.submission_id);
  const id = db.recordBackupAttempt(db.buildBackupRows(r.submission_id, "新規"));
  db.finishBackup(id, { ok: false, error: "合成旧送信" });
  assert.equal(db.claimSheetBackups(r.t.id, Date.now()+86400000).length, 0);
  assert.equal(db.getBackupState(r.t.id).legacy, 1);
  assert.deepEqual(db.listBackupToResend(r.t.id).map(r => r.id), [Number(id)]);
  assert.equal(db.retrySheetBackups(r.t.id), 1);
  const [job] = db.claimSheetBackups(r.t.id);
  assert.ok(job.delivery_id);
  db.finishBackup(id, { ok: true });
  assert.equal(logs(r.submission_id)[0].status, "sending");
  assert.equal(db.finishSheetBackup(job, { ok: true }), 1);
});

test("メール保留はattemptを戻してpending/due/quotaを返し、同時刻再claimの旧workerも拒否する", () => {
  const r = save(fixture(), { queue_mail: true });
  const [job] = db.claimEntryMail(r.submission_id, 1000);
  assert.equal(db.deferEntryMail(job, 50000, 1001), 1);
  const pending = raw.prepare("SELECT * FROM entry_mail_jobs WHERE submission_id=? AND recipient=?").get(r.submission_id,job.recipient);
  assert.equal(pending.attempts, 0);
  assert.equal(pending.due_at, 50000);
  assert.equal(pending.wait_reason, "quota");
  const [next] = db.claimEntryMail(r.submission_id, 50000);
  assert.equal(next.attempts, 1);
  assert.equal(db.finishEntryMail(job, false, 50001), 0);
  assert.equal(db.finishEntryMail(next, true, 50001), 1);
  assert.equal(db.finishEntryMail(job, false, 50002), 0);
  assert.equal(db.getEntryDesk(r.t.id).rows[0].mail.find(m => m.recipient===job.recipient).sent_at, 50001);
  const other = db.claimEntryMail(r.submission_id, 400000)[0];
  const newer = db.claimEntryMail(r.submission_id, other.due_at)[0];
  assert.equal(db.finishEntryMail(other, true, other.due_at+1), 0);
  assert.equal(db.finishEntryMail(newer, true, other.due_at+1), 1);
  const aba = save(fixture(), { queue_mail: true });
  const [old] = db.claimEntryMail(aba.submission_id, 1000);
  assert.equal(db.deferEntryMail(old, 9000, 1001), 1);
  assert.equal(db.retryEntryMail(aba.submission_id, old.recipient), true);
  const [sameTime] = db.claimEntryMail(aba.submission_id, 1000);
  assert.equal(sameTime.due_at, old.due_at);
  assert.equal(sameTime.attempts, old.attempts);
  assert.equal(db.finishEntryMail(old, true, 1002), 0);
  assert.equal(db.finishEntryMail(sameTime, true, 1002), 1);
});

test("変更通知の保留は成功recipientを保持し、attemptのABA競合も拒否する", () => {
  raw.exec("UPDATE entry_change_mail_jobs SET due_at=999999999 WHERE state='pending'");
  const r = save();
  const edit = db.editSubmission(r.submission_id, { contact: { contact_name: "合成 変更担当" } }, { actor: "admin", notifyOffice: "enabled" });
  const job = db.claimEntryChangeMail(1000).find(j => j.id===edit.group);
  assert.ok(job);
  assert.equal(db.finishEntryChangeRecipient(job, "applicant", 1001), true);
  assert.equal(db.deferEntryChangeMail(job, 1000, 1001), 1);
  const status = db.entryChangeMailStatus(r.submission_id, edit.group);
  assert.equal(status.state, "pending");
  assert.equal(status.wait_reason, "quota");
  assert.equal(status.due_at, 2001);
  assert.equal(status.applicant_state, "sent");
  const next = db.claimEntryChangeMail(2001).find(j => j.id===edit.group);
  assert.equal(next.attempts, 1);
  assert.equal(next.applicant_sent, 1);
  assert.equal(db.finishEntryChangeMail(job, true, 2002), 0);
  assert.equal(db.finishEntryChangeRecipient(job, "admin", 2002), false);
  assert.equal(db.finishEntryChangeRecipient(next, "admin", 2002), true);
  assert.equal(db.finishEntryChangeMail(next, true, 2002), 1);
});

test("複数プロセスの同時claimは各控え1回、同時quota予約は150宛先まで", async t => {
  const run = disk(t);
  const tid = run(`const db=require('./db');db.configureEntryDelivery({sheet_enabled:true});
    const t=db.createTournament({name:'合成並行',date:'2099-05-01'});
    for(let i=0;i<8;i++)db.createTeamEntry(t.id,{entries:[{event:'合成種目',name:'合成選手'+i,team:'合成所属'}]},'concurrent'+i,{allow_closed:true});
    console.log(JSON.stringify(t.id));`);
  const results = await Promise.all(Array.from({ length: 4 }, () => run.concurrent(`const db=require('./db');
    const jobs=db.claimSheetBackups(${JSON.stringify(tid)},1000,4);
    const quota=Array.from({length:40},()=>db.reserveBulkMailQuota(150,1000)).filter(r=>r.ok);
    console.log(JSON.stringify({jobs,quota}));`)));
  const jobs = results.flatMap(r => r.jobs), quota = results.flatMap(r => r.quota);
  assert.equal(jobs.length, 8);
  assert.equal(new Set(jobs.map(j => j.delivery_id)).size, 8);
  assert.ok(jobs.every(j => j.attempts===1));
  assert.equal(quota.length, 150);
  assert.equal(new Set(quota.map(r => r.id)).size, 150);
});

test("150宛先を同期予約し、未確定crashは24h消費、確実未送信だけ解放する", () => {
  raw.exec("DELETE FROM bulk_mail_quota");
  const now = 1000000;
  const reservations = Array.from({ length: 150 }, () => db.reserveBulkMailQuota(150, now));
  assert.ok(reservations.every(r => r.ok));
  assert.equal(new Set(reservations.map(r => r.id)).size, 150);
  assert.deepEqual(db.reserveBulkMailQuota(150, now+1), { ok: false, retry_at: now+86400000 });
  assert.equal(db.finishBulkMailQuota(reservations[0].id, undefined, now+1), false);
  assert.equal(db.reserveBulkMailQuota(150, now+1).ok, false);
  assert.equal(db.finishBulkMailQuota(reservations[0].id, false, now+1), true);
  const replaced = db.reserveBulkMailQuota(150, now+2);
  assert.ok(replaced.ok);
  assert.equal(db.finishBulkMailQuota(replaced.id, true, now+100), true);
  assert.equal(db.finishBulkMailQuota(replaced.id, false, now+101), false);
  assert.equal(db.reserveBulkMailQuota(150, now+86400000-1).ok, false);
  assert.equal(db.reserveBulkMailQuota(150, now+86400000).ok, true);
});

test("復元保留キーは新規受付を止めず、枠予約のみ24h保留して期限後自然回復する", () => {
  raw.exec("DELETE FROM bulk_mail_quota");
  const now = 2000000, holdUntil = now+86400000;
  db.kvSet("mail_bulk_restore_hold_until", String(holdUntil));
  const r = save();
  assert.ok(r.submission_id);
  assert.equal(logs(r.submission_id).length, 1);
  assert.deepEqual(db.reserveBulkMailQuota(150, now), { ok: false, retry_at: holdUntil });
  assert.equal(count("bulk_mail_quota"), 0);
  assert.equal(db.reserveBulkMailQuota(150, holdUntil).ok, true);
  db.kvSet("mail_bulk_restore_hold_until", "0");
});

test("保存直後終了しても受付・変更outboxを再起動回収し、quotaもリセットしない", t => {
  const run = disk(t);
  const created = run(`const db=require('./db');db.configureEntryDelivery({sheet_enabled:true});
    const t=db.createTournament({name:'合成再起動',date:'2099-05-01'});
    const r=db.createTeamEntry(t.id,${JSON.stringify(form())},'disk-fixture',{allow_closed:true});
    if(!r.ok)throw Error(r.error);
    for(let i=0;i<150;i++)db.reserveBulkMailQuota(150,Date.now());
    console.log(JSON.stringify({tid:t.id,sid:r.submission_id}));process.exit(0);`);
  const edit = run(`const db=require('./db');db.configureEntryDelivery({sheet_enabled:true});
    const r=db.editSubmission(${JSON.stringify(created.sid)},{contact:{team_name:'合成再起動変更'}},{actor:'admin',notifyOffice:'enabled'});
    const jobs=db.claimSheetBackups(${JSON.stringify(created.tid)},1000);if(!r.ok)throw Error(r.error);
    console.log(JSON.stringify({jobs,quota:db.reserveBulkMailQuota(150)}));process.exit(0);`);
  assert.equal(edit.jobs.length, 2);
  assert.equal(edit.jobs[0].rows[0][4], "合成クラブ");
  assert.equal(edit.jobs[1].rows[0][4], "合成再起動変更");
  assert.equal(edit.quota.ok, false);
  const recovered = run(`const db=require('./db');const jobs=db.claimSheetBackups(${JSON.stringify(created.tid)},301000);
    console.log(JSON.stringify({jobs,quota:db.reserveBulkMailQuota(150)}));`);
  assert.equal(recovered.jobs.length, 2);
  assert.ok(recovered.jobs.every(j => j.attempts===2));
  assert.equal(recovered.quota.ok, false);
});

test("既知24h送信をseedし、時刻不明も予約するが、再起動で重複・期限延長しない", t => {
  const run = disk(t), now = Date.now();
  run(`const db=require('./db');const Database=require('better-sqlite3'),raw=new Database(process.env.DB_PATH);
    const t=db.createTournament({name:'合成移行',date:'2099-05-01'});
    const r=db.createTeamEntry(t.id,${JSON.stringify(form())},'seed-fixture',{allow_closed:true,queue_mail:true});
    raw.prepare("UPDATE entry_mail_jobs SET state='sent',sent_at=? WHERE recipient='applicant'").run(${now-1000});
    raw.exec("UPDATE entry_mail_jobs SET state='sent',sent_at=0 WHERE recipient='admin'");
    raw.prepare("INSERT INTO entry_change_mail_jobs(id,submission_id,lines_json,state,applicant_sent,admin_sent,applicant_sent_at,admin_sent_at) VALUES ('seed-change',?,'[]','sent',1,1,?,?)").run(r.submission_id,${now-2000},${now-86400001});
    raw.prepare("INSERT INTO bulk_mail_quota(id,consumed_at,state) VALUES (?,?,'accepted')").run('entry:'+r.submission_id+':applicant',${now-1000});
    raw.prepare("INSERT INTO bulk_mail_quota(id,consumed_at,state) VALUES ('unrelated-same-time',?,'reserved')").run(${now-2000});
    raw.exec("DELETE FROM app_kv WHERE k='bulk_mail_quota_seed_v1'");console.log('{}');`);
  const inspect = `const db=require('./db'),raw=new(require('better-sqlite3'))(process.env.DB_PATH);
    console.log(JSON.stringify({n:raw.prepare("SELECT COUNT(*) AS n FROM bulk_mail_quota").get().n,
      marker:JSON.parse(db.kvGet('bulk_mail_quota_seed_v1')),
      unknown:JSON.parse(db.kvGet('bulk_mail_quota_unknown_reserve_v1')),
      reserved:raw.prepare("SELECT id,consumed_at,state FROM bulk_mail_quota WHERE id LIKE 'entry:%:admin'").all(),
      hold:db.kvGet('mail_bulk_restore_hold_until'),quota:db.reserveBulkMailQuota(3,${now})}));`;
  const seeded = run(inspect);
  assert.equal(seeded.n, 4);
  assert.equal(seeded.marker.seeded, 1);
  assert.equal(seeded.marker.already_counted, 1);
  assert.equal(seeded.marker.unknown, 1);
  assert.equal(seeded.unknown.reserved, 1);
  assert.equal(seeded.reserved[0].state, "reserved");
  assert.ok(seeded.reserved[0].consumed_at >= now);
  assert.equal(seeded.quota.ok, false);
  assert.equal(seeded.hold, null);
  const restarted = run(inspect);
  assert.equal(restarted.n, 4);
  assert.deepEqual(restarted.marker, seeded.marker);
  assert.deepEqual(restarted.unknown, seeded.unknown);
  assert.deepEqual(restarted.reserved, seeded.reserved);
  const expired = run(`const db=require('./db'),raw=new(require('better-sqlite3'))(process.env.DB_PATH);
    const last=raw.prepare('SELECT MAX(consumed_at) AS at FROM bulk_mail_quota').get().at;
    console.log(JSON.stringify(db.reserveBulkMailQuota(3,last+86400000)));`);
  assert.equal(expired.ok, true);
});

test("既に既知分を移行済みのDBでも、時刻不明分だけを追加予約して原履歴を変えない", t => {
  const run = disk(t);
  const original = run(`const db=require('./db'),raw=new(require('better-sqlite3'))(process.env.DB_PATH);
    const t=db.createTournament({name:'合成追加移行',date:'2099-05-01'});
    db.createTeamEntry(t.id,${JSON.stringify(form())},'unknown-existing',{allow_closed:true,queue_mail:true});
    raw.exec("UPDATE entry_mail_jobs SET state='sent',sent_at=0 WHERE recipient='admin'");
    raw.exec("DELETE FROM app_kv WHERE k='bulk_mail_quota_unknown_reserve_v1'");
    console.log(JSON.stringify({marker:db.kvGet('bulk_mail_quota_seed_v1')}));`);
  const inspect = `const db=require('./db'),raw=new(require('better-sqlite3'))(process.env.DB_PATH);
    console.log(JSON.stringify({marker:db.kvGet('bulk_mail_quota_seed_v1'),
      reserved:raw.prepare("SELECT * FROM bulk_mail_quota WHERE state='reserved'").all(),
      source:raw.prepare("SELECT sent_at FROM entry_mail_jobs WHERE recipient='admin'").get(),
      quota:db.reserveBulkMailQuota(1)}));`;
  const corrected = run(inspect);
  assert.equal(corrected.marker, original.marker);
  assert.equal(corrected.reserved.length, 1);
  assert.equal(corrected.source.sent_at, 0);
  assert.equal(corrected.quota.ok, false);
  assert.deepEqual(run(inspect).reserved, corrected.reserved);
});
