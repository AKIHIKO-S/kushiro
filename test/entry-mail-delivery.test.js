// 申込の保存とメールの配送を個別に確認する。失敗した宛先への再送と配送状況の反映も対象。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");

process.env.DB_PATH = ":memory:";
process.env.KTTA_APP_MODE = "entry";
process.env.ADMIN_KEY = "fixture-entry-mail";
process.env.SMTP_USER = "sender@example.invalid";
process.env.SMTP_PASS = "fixture-only";
process.env.ADMIN_EMAIL = "office@example.invalid";
process.env.PUBLIC_BASE_URL = "https://platform.example.invalid";

const nodemailer = require("nodemailer");
const mailer = require("../mailer");
const db = require("../db");
const { app, __test__ } = require("../server");
async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(check(), "メール処理の完了待ちが期限を超えました");
}

test("申込保存・集計とメールを分離し、失敗した運営通知だけを再送する", async t => {
  const mail = [];
  let failAdmin = true;
  let releaseApplicant;
  const gate = new Promise(resolve => { releaseApplicant = resolve; });
  t.after(releaseApplicant);
  t.mock.method(nodemailer, "createTransport", options => {
    assert.equal(options.host, "smtp.gmail.com");
    return { sendMail: async message => {
      mail.push(message);
      if (message.to.address === "club@example.invalid") await gate;
      if (message.to === "office@example.invalid" && failAdmin) throw Object.assign(new Error("fixture unavailable"), {responseCode:451, command:"DATA"});
      return { messageId: "<fixture>", accepted: [message.to.address || message.to] };
    } };
  });

  const tournament = db.createTournament({ name: "架空大会", date: "2099-05-01" });
  const event = "中学男子シングルス";
  db.updateEntrySettings(tournament.id, { entries_open: 1, event_config: [{ name: event, type: "singles", fee: 500 }],
    field_config: { fields: { grade: "required" }, custom: [{ key: "school", label: "学校名", scope: "player" }] } });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const request = (path, body, headers = {}) => fetch(base + path, {
    method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  const url = `/api/public/tournaments/${tournament.id}/submit-team-entry`;
  const form = { team_name: "架空クラブ", contact_name: "検証担当", contact_tel: "000-0000-0000", contact_email: "club@example.invalid",
    entries: [{ event, name: "検証 選手", team: "架空クラブ", extra_json: { grade: "中2", birth_date: "2085-04-10", answers: { school: "架空中学" } } }] };
  assert.equal((await request(url, { ...form, contact_email: "club@example.invalid,other@example.invalid" })).status, 400);
  const res = await request(url, form, { "X-Op-Id": "fixture-1" });
  assert.equal(res.status, 201);
  const receipt = await res.json();
  assert.ok(receipt.applicant_token);
  assert.equal(receipt.mail.queued, true);
  assert.equal(db.getEntryDesk(tournament.id).totals.entries, 1);
  assert.equal(db.getEntryDesk(tournament.id).events[0].count, 1);
  assert.equal((await request(url, form, { "X-Op-Id": "fixture-1" })).status, 201);
  await until(() => mail.length === 2);
  assert.equal(mail.length, 2);
  for (const message of mail) {
    assert.equal(message.attachments.length, 2);
    assert.ok(message.attachments.every(a => Buffer.isBuffer(a.content) && a.content.subarray(0, 5).toString() === "%PDF-"));
    assert.doesNotMatch(message.text, /2085-04-10/);
    assert.match(message.text, /https:\/\/forms\.gle\/CSP5RwciRL7GFALM6/);
  }
  const admin = mail.find(m => typeof m.to === "string");
  assert.match(admin.text, /中学男子シングルス.*検証 選手/);
  assert.match(admin.text, /学年: 中2.*学校名: 架空中学/);
  const applicant = mail.find(m => m.to.address);
  assert.match(applicant.text, /個人別参加費（参考）[\s\S]*検証 選手（架空クラブ）　500円/);
  assert.match(applicant.html, /個人別参加費（参考）[\s\S]*検証 選手[\s\S]*架空クラブ[\s\S]*500円/);
  assert.doesNotMatch(applicant.html, /mailto:|協会へのお問い合わせ/);
  assert.doesNotMatch(applicant.text, /協会へのお問い合わせ/);
  assert.match(applicant.html, /href="https:\/\/forms\.gle\/CSP5RwciRL7GFALM6"/);
  const mailCode = applicant.text.match(/申込番号　([A-Z0-9-]+)/)[1];
  assert.equal(db.resolveSubmissionToken(mailCode).id, receipt.submission_id);
  assert.match(applicant.text, /platform\.example\.invalid\/entry\/status\?tournament=/);
  assert.doesNotMatch(mail.find(m => typeof m.to === "string").text, /申込番号:/);
  releaseApplicant();
  await new Promise(resolve => setImmediate(resolve));
  let row = db.getEntryDesk(tournament.id).rows[0];
  assert.equal(row.mail.find(m => m.recipient === "applicant").state, "sent");
  assert.equal(row.issues.find(i => i.type === "mail").recipient, "admin");

  const retry = `/api/submissions/${receipt.submission_id}/mail-resend`;
  assert.equal((await request(retry, { recipient: "admin" })).status, 401);
  failAdmin = false;
  assert.equal((await request(retry, { recipient: "admin" }, { "X-Admin-Key": process.env.ADMIN_KEY })).status, 202);
  await __test__.deliverEntryMail();
  await until(() => db.getEntryDesk(tournament.id).rows[0].mail.find(m => m.recipient === "admin").state === "sent");
  row = db.getEntryDesk(tournament.id).rows[0];
  assert.equal(row.mail.find(m => m.recipient === "admin").state, "sent");
  assert.equal(mail.length, 3);
  assert.equal(db.getEntryDesk(tournament.id).totals.entries, 1);
});

test("処理途中に止まったメールだけリース期限後に取り直せる", () => {
  const tournament = db.createTournament({ name: "送信保留の検証", date: "2099-06-01" });
  const event = "男子シングルス";
  db.updateEntrySettings(tournament.id, { entries_open: 1, event_config: [{ name: event, type: "singles" }] });
  const r = db.createTeamEntry(tournament.id, { team_name: "架空クラブ", contact_email: "club@example.invalid",
    entries: [{ event, name: "検証 保留", team: "架空クラブ" }] }, "lease-fixture", { queue_mail: true });
  assert.ok(r.submission_id);
  const jobs = db.claimEntryMail(r.submission_id, 10);
  assert.equal(jobs.length, 2);
  db.finishEntryMail(jobs.find(j => j.recipient === "applicant"), true, 11);
  assert.equal(db.claimEntryMail(r.submission_id, 12).length, 0);
  const recovered = db.claimEntryMail(r.submission_id, 300011);
  assert.deepEqual(recovered.map(j => [j.recipient, j.attempts]), [["admin", 2]]);
});

test("申込修正は保存済みの詳細を返し、事務局への未送信と再送の結果を分ける",async t=>{
  let enabled=false, accepted=false;
  t.mock.method(mailer,"isEnabled",()=>enabled);
  const send=t.mock.method(mailer,"sendEntryChangeNotification",async()=>({ok:accepted,accepted:accepted?["office@example.invalid"]:[]}));
  const tournament=db.createTournament({name:"検証修正通知",date:"2099-05-02"});
  const event="男子シングルス";
  db.updateEntrySettings(tournament.id,{entries_open:1,event_config:[{name:event,type:"singles"}]});
  const receipt=db.createTeamEntry(tournament.id,{team_name:"架空クラブ",contact_name:"架空担当",
    contact_email:"club@example.invalid",entries:[{event,name:"架空 選手",team:"架空クラブ"}]},"notice-fixture");
  const server=app.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const base="http://127.0.0.1:"+server.address().port;
  function post(url,body,headers={}) {
    return fetch(base+url,{method:"POST",headers:{"Content-Type":"application/json",Origin:process.env.PUBLIC_BASE_URL,...headers},body:JSON.stringify(body)});
  }
  const login=await post("/api/auth/applicant/session",{token:receipt.applicant_token,tournament_id:tournament.id});
  assert.equal(login.status,200);
  const cookie=login.headers.getSetCookie()[0].split(";")[0];
  const change=await post("/api/applicant/submission",{contact:{contact_name:"架空変更"}},{Cookie:cookie});
  assert.equal(change.status,200);
  const saved=await change.json();
  assert.equal(saved.submission.contact_name,"架空変更");
  assert.equal(saved.notification.state,"failed");
  assert.equal(send.mock.callCount(),0);
  const same=await post("/api/applicant/submission",{contact:{contact_name:"架空変更"}},{Cookie:cookie});
  assert.equal((await same.json()).notification,null);
  const notice="/api/applicant/submission/notification/"+saved.notification.id;
  assert.equal((await fetch(base+notice)).status,401);
  assert.equal((await (await fetch(base+notice,{headers:{Cookie:cookie}})).json()).state,"failed");
  assert.ok(db.getEntryDesk(tournament.id).rows[0].issues.some(x=>x.notice_id===saved.notification.id));
  const retry=`/api/submissions/${receipt.submission_id}/mail-resend`;
  const admin={"X-Admin-Key":process.env.ADMIN_KEY};
  assert.equal((await post(retry,{recipient:"change",notice_id:saved.notification.id},admin)).status,503);
  enabled=true;
  assert.equal((await post(retry,{recipient:"change",notice_id:saved.notification.id},admin)).status,202);
  assert.equal((await (await fetch(base+notice,{headers:{Cookie:cookie}})).json()).state,"pending");
  accepted=true;
  assert.equal((await post(retry,{recipient:"change",notice_id:saved.notification.id},admin)).status,202);
  await until(() => db.entryChangeMailStatus(receipt.submission_id, saved.notification.id).state === "sent");
  assert.equal((await (await fetch(base+notice,{headers:{Cookie:cookie}})).json()).state,"sent");
  assert.equal((await post(retry,{recipient:"change",notice_id:saved.notification.id},admin)).status,409);
  assert.equal(send.mock.callCount(),4);
  assert.equal(send.mock.calls[1].arguments[0].adminUrl,process.env.PUBLIC_BASE_URL+"/admin#desk/"+tournament.id);
  assert.equal(send.mock.calls[0].arguments[0].recipient, "applicant");
});

test("修正通知は成功した宛先を再送せず、最新の保存データからPDFを作り直す", async t => {
  const pdf = require("../lib/entry-mail-pdf");
  const attachments = [];
  let failOffice = true;
  t.mock.method(pdf, "buildEntryMailAttachments", async data => {
    attachments.push(data);
    return ["申込控え", "参考徴収額"].map(filename => ({filename: filename+".pdf", content:Buffer.from("%PDF-fixture"), contentType:"application/pdf"}));
  });
  const sent = [];
  t.mock.method(mailer, "sendEntryChangeNotification", async data => {
    const files = await pdf.buildEntryMailAttachments(data);
    sent.push({data, files});
    if (data.recipient === "admin" && failOffice) throw new Error("fixture SMTP failure");
    return {ok:true,accepted:["fixture@example.invalid"]};
  });
  const tournament = db.createTournament({name:"修正PDF検証", date:"2099-05-02"});
  const event = "男子シングルス";
  db.updateEntrySettings(tournament.id, {entries_open:1,event_config:[{name:event,type:"singles",fee:700}]});
  const r = db.createTeamEntry(tournament.id,{team_name:"架空クラブ",contact_name:"架空担当",contact_email:"club@example.invalid",
    entries:[{event,name:"架空 甲",team:"架空クラブ"}]});
  const edit = db.editSubmission(r.submission_id,{contact:{contact_name:"変更 担当"}},{actor:"applicant",notifyOffice:"enabled"});
  await __test__.deliverEntryChangeMail();
  const pending=db.entryChangeMailStatus(r.submission_id,edit.group);
  assert.deepEqual(pending,{id:edit.group,state:"pending",office_state:"pending",applicant_state:"sent",due_at:pending.due_at,wait_reason:""});
  assert.ok(pending.due_at>Date.now());
  assert.equal(sent.length,2);
  assert.equal(sent[0].data.formData.contact_name,"変更 担当");
  assert.equal(sent[0].data.result.total_amount,700);
  db.editSubmission(r.submission_id,{contact:{contact_name:"最新 担当"}},{actor:"admin"});
  failOffice=false;
  assert.equal(db.retryEntryChangeMail(r.submission_id,edit.group),true);
  await __test__.deliverEntryChangeMail();
  assert.equal(sent.length,3);
  assert.equal(sent[2].data.recipient,"admin");
  assert.equal(sent[2].data.formData.contact_name,"最新 担当");
  assert.equal(db.entryChangeMailStatus(r.submission_id,edit.group).state,"sent");
  assert.equal(attachments.length,3);
  assert.equal(db.getSubmissionById(r.submission_id).total_amount,700);
});

test("PDF生成失敗でも修正と受付集計を保持し、再送で回復できる", async t => {
  t.mock.method(mailer,"sendEntryChangeNotification",async()=>{throw new Error("PDF fixture failure");});
  const tournament=db.createTournament({name:"PDF失敗検証",date:"2099-05-03"});
  const event="男子シングルス";
  db.updateEntrySettings(tournament.id,{entries_open:1,event_config:[{name:event,type:"singles",fee:500}]});
  const r=db.createTeamEntry(tournament.id,{team_name:"架空クラブ",contact_name:"架空担当",contact_email:"club@example.invalid",contact_tel:"000-0000-0000",entries:[{event,name:"架空 乙",team:"架空クラブ"}]});
  const change=db.editSubmission(r.submission_id,{contact:{contact_name:"保存 担当"}},{actor:"applicant",notifyOffice:"enabled"});
  assert.ok(change.ok,change.error);
  await __test__.deliverEntryChangeMail();
  assert.equal(db.getSubmissionById(r.submission_id).contact_name,"保存 担当");
  assert.equal(db.getEntryDesk(tournament.id).totals.entries,1);
  assert.equal(db.entryChangeMailStatus(r.submission_id,change.group).state,"pending");
  assert.ok(db.getEntryDesk(tournament.id).rows[0].issues.some(i=>i.notice_id===change.group));
  assert.equal(db.retryEntryChangeMail(r.submission_id,change.group),true);
  t.mock.method(mailer,"sendEntryChangeNotification",async()=>({ok:true,accepted:["fixture@example.invalid"]}));
  await __test__.deliverEntryChangeMail();
  assert.equal(db.entryChangeMailStatus(r.submission_id,change.group).state,"sent");
});

test("全取消でも取消の原本をメール生成用に残し、参考額は0円にする", () => {
  const tournament=db.createTournament({name:"取消PDF検証",date:"2099-05-04"});
  const event="男子シングルス";
  db.updateEntrySettings(tournament.id,{entries_open:1,event_config:[{name:event,type:"singles",fee:500}]});
  const r=db.createTeamEntry(tournament.id,{contact_email:"club@example.invalid",entries:[{event,name:"架空 丙",team:"架空クラブ"}]});
  const cancelled=db.applicantCancelEntrantBySubmission(r.submission_id,r.entrant_ids[0],"確認",{notifyOffice:"disabled"});
  assert.ok(cancelled.group);
  const content=db.getEntryMailContent(r.submission_id,"admin");
  assert.equal(content.result.created_entries.length,0);
  assert.equal(content.result.total_amount,0);
  assert.equal(content.result.document_entries[0].status,"cancelled");
  assert.equal(db.entryChangeMailStatus(r.submission_id,cancelled.group).state,"failed");
});
