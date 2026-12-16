const { test } = require("node:test");
const assert = require("node:assert/strict");
process.env.DB_PATH = ":memory:";
process.env.KTTA_APP_MODE = "entry";
process.env.ADMIN_KEY = "synthetic-pdf-admin";
process.env.SMTP_USER = "sender@example.invalid";
process.env.SMTP_PASS = "fixture-only";
process.env.ADMIN_EMAIL = "office@example.invalid";
const nodemailer = require("nodemailer");
const messages = [];
let officeFails = false;
let applicantUnknown = false;
nodemailer.createTransport = () => ({sendMail: async message => {
  messages.push(message);
  if (officeFails && message.to === process.env.ADMIN_EMAIL) throw Object.assign(new Error("fixture office unavailable"), {responseCode:451,command:"DATA"});
  if (applicantUnknown && message.to.address) throw Object.assign(new Error("送信後に応答が途絶"), {code:"ESOCKET"});
  return {accepted:[typeof message.to === "string" ? message.to : message.to.address]};
}});
const db = require("../db");
const mailer = require("../mailer");
const pdf = require("../lib/entry-mail-pdf");
const { app, __test__ } = require("../server");
function receipt(queue = false) {
  const t = db.createTournament({name:"架空PDF添付大会",date:"2099-05-01"});
  const event = "男子シングルス";
  db.updateEntrySettings(t.id,{entries_open:1,event_config:[{name:event,type:"singles",fee:700}]});
  const r = db.createTeamEntry(t.id,{team_name:"架空クラブ",contact_name:"検証 担当",contact_email:"club@example.invalid",
    entries:[{event,name:"架空 甲",team:"架空クラブ"}]},"",{queue_mail:queue});
  assert.ok(r.ok,r.error);
  return {t,r};
}
function attached(message) {
  assert.equal(message.attachments.length,2);
  for (const a of message.attachments) {
    assert.ok(Buffer.isBuffer(a.content));
    assert.equal(a.content.subarray(0,5).toString(),"%PDF-");
    assert.equal(a.contentType,"application/pdf");
    assert.equal(a.path,undefined);
    assert.equal(a.href,undefined);
  }
}

test("配送中断から翌日になっても自動で未送信扱いにせず、未送信確認後だけ再開する", ctx => {
  const journal = require("../lib/entry-mail-recovery").createJournal(":memory:");
  const key = "entry:fixture:applicant";
  const now = Date.now();
  assert.ok(journal.begin(key,false).attempt);
  ctx.mock.method(Date,"now",() => now+86400000);
  assert.equal(journal.begin(key,false).stopped,true);
  assert.equal(journal.verify(key,"unsent"),true);
  const retry = journal.begin(key,true);
  assert.ok(retry.attempt);
  journal.finish(key,retry,"sent");
  assert.equal(journal.begin(key,false).state,"sent");
});

test("通常時も応答不明の控えだけを保留し、事務局への配送と申込の保存は継続する", async ctx => {
  const {r,t} = receipt(true);
  const id = r.submission_id;
  applicantUnknown = true;
  ctx.after(() => { applicantUnknown = false; });
  await __test__.deliverEntryMail(id);
  const change = db.editSubmission(id,{contact:{contact_name:"更新 担当"}},{actor:"applicant",notifyOffice:"enabled"});
  await __test__.deliverEntryChangeMail();
  const row = db.getEntryDesk(t.id,{submissionId:id}).row;
  assert.equal(row.mail_recovery.length,2);
  assert.ok(row.mail_recovery.every(m => m.recipient === "applicant" && m.status === "held" && m.evidence_state === "unknown"));
  assert.equal(row.mail.find(m => m.recipient === "admin").state,"sent");
  assert.equal(db.entryChangeMailStatus(id,change.group).office_state,"sent");
  assert.equal(db.entryChangeMailStatus(id,change.group).applicant_state,"restore_hold");
  assert.deepEqual(db.getSubmissionById(id).receipt_mail,{kind:"change",state:"restore_hold"});
  assert.equal(db.retryEntryMail(id,"applicant"),false);
  assert.equal(db.retryEntryChangeMail(id,change.group),false);
  assert.equal(db.claimEntryMail(id,Date.now()+86400000).length,0);
  assert.equal(db.claimEntryChangeMail(Date.now()+86400000).length,0);
  assert.equal(db.getSubmissionById(id).total_amount,700);
});

test("新規のPDF生成失敗は受付を保持し、再送時に最新データから2PDFを添付する", async t => {
  const {r} = receipt(true);
  const failing=t.mock.method(pdf,"buildEntryMailAttachments",async()=>{throw new Error("fixture PDF generation failure");});
  assert.equal(db.getEntryMailContent(r.submission_id,"admin").result.edition,1);
  const start=messages.length;
  await __test__.deliverEntryMail(r.submission_id);
  assert.equal(messages.length,start);
  assert.equal(db.getSubmissionById(r.submission_id).total_amount,700);
  const row=db.getEntryDesk(db.getEntryMailContent(r.submission_id,"admin").tournament.id).rows[0];
  assert.ok(row.mail.every(m=>m.state==="pending"));
  failing.mock.restore();
  db.editSubmission(r.submission_id,{contact:{contact_name:"最新 担当"}},{actor:"admin"});
  assert.equal(db.getEntryMailContent(r.submission_id,"admin").result.edition,2);
  for (const target of ["applicant","admin"]) assert.ok(db.retryEntryMail(r.submission_id,target));
  await __test__.deliverEntryMail(r.submission_id);
  const sent=messages.slice(start);
  assert.equal(sent.length,2);
  sent.forEach(attached);
  assert.equal(sent[0].to.address,"club@example.invalid");
  assert.equal(sent[1].to,"office@example.invalid");
  sent.forEach(m=>assert.match(m.text,/最新 担当/));
  assert.doesNotMatch(sent[1].text,/申込番号:/);
});

test("修正PDFは本人と事務局へ送り、事務局だけ失敗した場合は事務局だけ再送する", async () => {
  const {r,t}=receipt();
  const change=db.editSubmission(r.submission_id,{contact:{contact_name:"修正 担当"}},{actor:"applicant",notifyOffice:"enabled"});
  const start=messages.length;
  officeFails=true;
  await __test__.deliverEntryChangeMail();
  assert.equal(messages.length-start,2);
  const first=messages.slice(start);
  first.forEach(attached);
  assert.equal(first[0].to.address,"club@example.invalid");
  assert.equal(first[1].to,"office@example.invalid");
  assert.doesNotMatch(first[0].text+first[0].html,/admin#|管理画面/);
  assert.match(first[0].text,/変更後の申込合計[\s\S]*個人別参加費明細/);
  let state=db.entryChangeMailStatus(r.submission_id,change.group);
  assert.equal(state.office_state,"pending");
  assert.equal(state.applicant_state,"sent");
  const deskMail=db.getEntryDesk(t.id).rows[0].mail.find(m=>m.recipient==="change");
  assert.equal(deskMail.applicant_sent,1);
  assert.equal(deskMail.admin_sent,0);
  officeFails=false;
  assert.ok(db.retryEntryChangeMail(r.submission_id,change.group));
  await __test__.deliverEntryChangeMail();
  assert.equal(messages.length-start,3);
  assert.equal(messages.at(-1).to,"office@example.invalid");
  attached(messages.at(-1));
  state=db.entryChangeMailStatus(r.submission_id,change.group);
  assert.equal(state.state,"sent");
  assert.equal(db.getEntryDesk(t.id).totals.entries,1);
});

test("修正リースの期限切れでは成功済み宛先を引き継ぎ、古い送信処理から更新しない", () => {
  const {r}=receipt();
  const change=db.editSubmission(r.submission_id,{contact:{contact_name:"リース 担当"}},{actor:"applicant",notifyOffice:"enabled"});
  const job=db.claimEntryChangeMail(10).find(j=>j.id===change.group);
  assert.ok(db.finishEntryChangeRecipient(job,"applicant",11));
  assert.equal(db.claimEntryChangeMail(12).length,0);
  const next=db.claimEntryChangeMail(300011).find(j=>j.id===job.id);
  assert.equal(next.applicant_sent,1);
  assert.equal(next.admin_sent,0);
  assert.equal(db.finishEntryChangeRecipient(job,"admin",300012),false);
  assert.equal(db.finishEntryChangeMail(job,true,300012),0);
  assert.equal(db.finishEntryChangeRecipient(next,"admin",300012),true);
  assert.equal(db.finishEntryChangeMail(next,true,300012),1);
});

test("個別の選手交代・取消と本部の修正も再送可能な通知台帳へ保存する", () => {
  const {r}=receipt();
  const replace=db.applicantReplaceEntrantBySubmission(r.submission_id,r.entrant_ids[0],{
    name:"架空 乙",team:"架空クラブ",notifyOffice:"disabled"});
  assert.ok(replace.ok,replace.error);
  assert.equal(db.entryChangeMailStatus(r.submission_id,replace.group).state,"failed");
  const cancel=db.applicantCancelEntrantBySubmission(r.submission_id,r.entrant_ids[0],"取消確認",{notifyOffice:"disabled"});
  assert.ok(cancel.ok,cancel.error);
  assert.equal(db.getEntryChangeMailContent({id:cancel.group,submission_id:r.submission_id}).result.total_amount,0);
  const edit=db.editSubmission(r.submission_id,{contact:{contact_name:"本部 修正"}},{actor:"admin",notifyOffice:"disabled"});
  assert.equal(db.entryChangeMailStatus(r.submission_id,edit.group).state,"failed");
  assert.equal(db.getEntryChangeMailContent({id:edit.group,submission_id:r.submission_id}).actor,"admin");
});

test("本人メール空欄でも事務局にはPDFを送信し、本人宛てだけ未送信に残す", async () => {
  const {r}=receipt();
  const change=db.editSubmission(r.submission_id,{contact:{contact_email:""}},{actor:"admin",notifyOffice:"enabled"});
  assert.ok(change.ok,change.error);
  const start=messages.length;
  await __test__.deliverEntryChangeMail();
  assert.equal(messages.length-start,1);
  assert.equal(messages.at(-1).to,"office@example.invalid");
  attached(messages.at(-1));
  const state=db.entryChangeMailStatus(r.submission_id,change.group);
  assert.equal(state.office_state,"sent");
  assert.equal(state.applicant_state,"pending");
});

test("旧形式の送信済み事務局通知は本人へのPDF送信済みと表示しない", () => {
  const {r}=receipt();
  const edit=db.editSubmission(r.submission_id,{contact:{contact_name:"旧通知 担当"}},{actor:"admin",notifyOffice:"enabled"});
  const job=db.claimEntryChangeMail().find(j=>j.id===edit.group);
  // 移行前は事務局のみの成功をsentと記録し、宛先別フラグは存在しなかった。
  db.finishEntryChangeMail(job,true);
  assert.equal(db.entryChangeMailStatus(r.submission_id,edit.group).office_state,"sent");
  assert.equal(db.entryChangeMailStatus(r.submission_id,edit.group).applicant_state,"not_requested");
  assert.equal(db.retryEntryChangeMail(r.submission_id,edit.group),false);
});

test("出場者の旧管理APIの修正も通知台帳へ登録する", async t => {
  const {r}=receipt();
  const server=app.listen(0,"127.0.0.1");
  if(!server.listening) await new Promise(resolve=>server.once("listening",resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const response=await fetch("http://127.0.0.1:"+server.address().port+"/api/entrants/"+r.entrant_ids[0],{
    method:"PUT",headers:{"Content-Type":"application/json","X-Admin-Key":process.env.ADMIN_KEY},body:JSON.stringify({team:"架空新クラブ"})});
  assert.equal(response.status,200);
  assert.equal(db.getEntrant(r.entrant_ids[0]).team,"架空新クラブ");
  const rows=db.getEntryDesk(db.getEntryMailContent(r.submission_id,"admin").tournament.id).rows;
  assert.ok(rows[0].mail.some(m=>m.recipient==="change"));
  await __test__.deliverEntryChangeMail();
});
