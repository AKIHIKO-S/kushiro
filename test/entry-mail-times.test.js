// 受付とメールの時刻が、通知では日本時間の年月日・時分秒で読めることを検証する。
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
process.env.DB_PATH=":memory:";
const db=require("../db");
const source=fs.readFileSync(require.resolve("../public/admin/entry-desk.js"),"utf8");
const helpers=["jpDateTime","mailDateText"].map(name=>source.match(new RegExp("  function "+name+"\\([\\s\\S]*?\\n  }"))[0]).join("\n");
const {jpDateTime,mailDateText}=new Function(helpers+";return{jpDateTime,mailDateText};")();
const now=Date.UTC(2026,11,9,0,52,25);
function apply(){
  const t=db.createTournament({name:"合成日時確認大会",date:"2099-05-04"});
  db.updateEntrySettings(t.id,{entries_open:1,event_config:[{name:"男子シングルス",type:"singles",fee:700}]});
  const r=db.createTeamEntry(t.id,{team_name:"合成クラブ",contact_name:"合成 担当",contact_email:"synthetic@example.invalid",
    entries:[{event:"男子シングルス",name:"合成 選手",team:"合成クラブ"}]},"",{queue_mail:true});
  assert.ok(r.ok,r.error);
  return {t,r};
}
test("受付とメール日時は日本時間で年・秒まで表示する",()=>{
  assert.equal(jpDateTime("2026-12-09 09:52:25"),"2026/12/09 09:52:25");
  assert.equal(jpDateTime("2026-12-09T00:52:25Z"),"2026/12/09 09:52:25");
  assert.equal(jpDateTime(now),"2026/12/09 09:52:25");
  assert.equal(jpDateTime("2026-12-08T15:00:00Z"),"2026/12/09 00:00:00");
  assert.match(source,/jpDateTime\(r.received_at\) \+ " 受付"/);
});
test("未記録の時刻を受付時刻などで補完しない",()=>{
  for(const value of [null,undefined,"",0,"invalid"])assert.equal(jpDateTime(value),"日時未記録");
  assert.equal(jpDateTime("2026-12-09"),"2026/12/09（時刻未記録）");
  assert.equal(mailDateText({recipient:"admin",state:"sent",sent_at:0}),"（日時未記録）");
  assert.equal(mailDateText({recipient:"applicant",state:"failed",sent_at:0}),"");
});
test("新規通知は宛先ごとにSMTP成功時刻を保存し、失敗と再送でも成功済みの時刻を保持する",()=>{
  const {t,r}=apply();
  const jobs=db.claimEntryMail(r.submission_id,now-1000);
  const applicant=jobs.find(j=>j.recipient==="applicant"),admin=jobs.find(j=>j.recipient==="admin");
  db.finishEntryMail(applicant,true,now);
  db.finishEntryMail(admin,false,now+1000);
  let mail=db.getEntryDesk(t.id).rows[0].mail;
  assert.equal(mail.find(m=>m.recipient==="applicant").sent_at,now);
  assert.equal(mail.find(m=>m.recipient==="admin").sent_at,0);
  assert.ok(db.retryEntryMail(r.submission_id,"admin"));
  const retry=db.claimEntryMail(r.submission_id,now+2000);
  assert.equal(retry.length,1);
  db.finishEntryMail(retry[0],true,now+3000);
  mail=db.getEntryDesk(t.id).rows[0].mail;
  assert.equal(mail.find(m=>m.recipient==="applicant").sent_at,now);
  assert.equal(mail.find(m=>m.recipient==="admin").sent_at,now+3000);
  assert.equal(mailDateText(mail.find(m=>m.recipient==="admin")),"（2026/12/09 09:52:28）");
});
test("修正通知も本人と事務局の成功日時を別々に持ち、古い送信処理から上書きしない",()=>{
  const {t,r}=apply();
  const edit=db.editSubmission(r.submission_id,{contact:{contact_name:"合成 修正担当"}},{actor:"admin",notifyOffice:"enabled"});
  assert.ok(edit.ok,edit.error);
  const job=db.claimEntryChangeMail(now).find(j=>j.id===edit.group);
  assert.ok(db.finishEntryChangeRecipient(job,"applicant",now+1000));
  db.finishEntryChangeMail(job,false,now+1001);
  assert.ok(db.retryEntryChangeMail(r.submission_id,edit.group));
  const retry=db.claimEntryChangeMail(now+2000).find(j=>j.id===edit.group);
  assert.equal(db.finishEntryChangeRecipient(job,"admin",now+2001),false);
  assert.ok(db.finishEntryChangeRecipient(retry,"admin",now+3000));
  db.finishEntryChangeMail(retry,true,now+3001);
  const mail=db.getEntryDesk(t.id).rows[0].mail.find(m=>m.recipient==="change");
  assert.equal(mail.applicant_sent_at,now+1000);
  assert.equal(mail.admin_sent_at,now+3000);
  assert.equal(mailDateText(mail),"（申込者：送信済み 2026/12/09 09:52:26／事務局：送信済み 2026/12/09 09:52:28）");
});
