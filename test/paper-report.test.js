"use strict";
const { test }=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
Object.assign(process.env,{DB_PATH:":memory:",KTTA_APP_MODE:"spectator",ADMIN_KEY:crypto.randomUUID()});
const db=require("../db");
const {app}=require("../server");
const tid=db.seedOperationDemo();
const mp=db.matchPapers;
const live=()=>db.getOperationState(tid,true).on_table;
const ok=r=>{assert.ok(r && !r.error,r?.error);return r;};
const issue=m=>ok(mp.issue(m.id,{tid,token:m.op_token}));
const send=(code,version)=>({code,version,op_id:crypto.randomUUID(),required:3,left:1,right:3});
function enable() {
  const rev=db.getTournament(tid).paper_report_revision;
  if (rev%2===0) ok(mp.setReporting(tid,rev,true));
}

test("選手報告は大会別に初期オフ。再開前・再発行前の画面では送信できない",()=>{
  const m=live()[0], first=issue(m);
  const body={code:first.ticket};
  assert.ok(mp.openReport(body).error);
  const last=db.getOpsFingerprint(tid).v;
  ok(mp.setReporting(tid,0,true));
  assert.notEqual(db.getOpsFingerprint(tid).v,last);
  assert.equal(db.getOperationState(tid,true).tournament.paper_report_revision,1);
  assert.ok(!("paper_report_revision" in db.getOperationState(tid).tournament));
  const other=db.createTournament({name:"別の架空大会"}).id;
  assert.equal(db.getTournament(other).paper_report_revision,0);
  assert.ok(mp.setReporting(tid,0,true).error);
  const r=ok(mp.openReport(body));
  assert.deepEqual(Object.keys(r).sort(),["numbers","table","version"]);
  const a=send(first.ticket,r.version);
  for (const change of [{left:3},{right:1},{required:4},{left:-1},{left:0.1},{left:"2"},{version:""}]) {
    assert.ok(mp.submitReport({...a,...change}).error);
  }
  ok(mp.setReporting(tid,1,false));
  assert.ok(mp.submitReport(a).error);
  ok(mp.setReporting(tid,2,true));
  assert.ok(mp.submitReport(a).error);
  const newPaper=ok(mp.issue(m.id,{tid,token:m.op_token,replace:first.serial}));
  assert.ok(mp.openReport(body).error);
  assert.ok(mp.submitReport(a).error);
  assert.ok(mp.openReport({code:newPaper.ticket}).numbers);
  assert.equal(db.getPendingResult(m.id),null);
});

test("却下前の再送、別の審判の上書き、古い承認、承認前の台戻しを防ぐ",()=>{
  enable();
  const m=live()[1], {ticket:code}=issue(m);
  const a=send(code,ok(mp.openReport({code})).version);
  ok(mp.submitReport(a));
  const token=()=>live().find(x=>x.id===m.id).op_token;
  const old=token();
  assert.ok(db.uncallMatch(m.id).error);
  assert.ok(db.finishMatchOp(m.id,{winner_slot:1,winner_sets:3,loser_sets:1}).error);
  assert.ok(db.setPendingResult(m.id,{winner_slot:1}).error);
  assert.ok(mp.submitReport({...a,right:0,left:3}).error);
  assert.deepEqual(mp.openReport({code}),{pending:true});
  ok(db.resolvePendingResult(m.id,old,false));
  assert.ok(mp.submitReport(a).error);
  const b={...send(code,ok(mp.openReport({code})).version),left:2,right:0,required:2};
  ok(mp.submitReport(b));
  assert.ok(db.resolvePendingResult(m.id,old,true).error);
  assert.ok(db.resolvePendingResult(m.id,old,false).error);
  assert.equal(db.getPendingResult(m.id).winner_slot,1);
  ok(db.resolvePendingResult(m.id,token(),true));
  assert.equal(db.getMatch(m.id).winner_sets,2);
  assert.equal(db.getMatch(m.id).result_source,"paper");
  assert.ok(mp.openReport({code}).error);
});

test("別端末の同時報告・承認は各1件。確認前の内容を観戦画面に返さない",async t=>{
  enable();
  const server=await new Promise(resolve=>{const s=app.listen(0,"127.0.0.1",()=>resolve(s));});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const origin="http://127.0.0.1:"+server.address().port;
  const session=db.createAuthSession({principal_type:"admin",principal_id:"trial-test-ops",scope:{},ttl_seconds:300});
  const post=(path,data,auth=false,from=origin)=>fetch(origin+"/api/"+path,{method:"POST",
    headers:{Origin:from,"Content-Type":"application/json",...(auth?{Cookie:"ktta_session="+session.token}:{})},body:JSON.stringify(data)});
  const m=live().find(x=>x.player1_partner_id && !mp.list(tid).some(e=>e.rows.some(y=>y.id===x.id && y.serial)));
  const {ticket:code}=issue(m);
  const open="public/match-paper/open",report="public/match-paper/report",base="matches/"+m.id;
  assert.equal((await post(open,{code},false,"https://example.invalid")).status,403);
  assert.equal((await post("match-paper/scan",{code})).status,401);
  assert.equal((await post("tournaments/"+tid+"/papers/reporting",{enabled:false,revision:3})).status,401);
  const body=send(code,(await (await post(open,{code})).json()).version);
  const batch=Array.from({length:12},(_,i)=>({...body,op_id:crypto.randomUUID(),left:i%2?3:1,right:i%2?0:3}));
  const replies=await Promise.all(batch.map(data=>post(report,data)));
  assert.equal(replies.filter(r=>r.ok).length,1);
  assert.equal(replies.filter(r=>r.status===409).length,11);
  const accepted=batch[replies.findIndex(r=>r.ok)];
  assert.deepEqual(await (await post(report,accepted)).json(),{ok:true,pending:true});
  const current=live().find(x=>x.id===m.id);
  assert.equal(current.pending.by,"paper");
  assert.equal(current.pending.winner_slot,accepted.left===3?1:2);
  const before=await fetch(origin+"/api/public/tournaments/"+tid+"/live");
  assert.equal(before.status,200);
  const view=await before.json();
  assert.ok(view.on_table.some(x=>x.id===m.id));
  // 種目の未開始数 event_stats.pending は公開してよい。試合ごとの報告は非公開。
  for (const row of [...view.on_table,...view.tables.map(t=>t.match).filter(Boolean)])
    assert.ok(!("pending" in row) && !("pending_result" in row));
  assert.ok(!JSON.stringify(view).match(/"(receipt|paper_report_revision)":/));
  const review=await (await post("match-paper/scan",{code},true)).json();
  assert.equal(review.id,m.id);
  assert.equal(review.op_token,current.op_token);
  assert.equal(review.pending.winner_slot,current.pending.winner_slot);
  assert.equal(review.pending.receipt,undefined);
  assert.deepEqual([review.player1_bracket_number,review.player2_bracket_number],
    [current.player1_bracket_number,current.player2_bracket_number]);
  const payload={if_match:current.op_token,op_id:crypto.randomUUID()};
  const approve=base+"/approve-result";
  assert.equal((await post(approve,payload)).status,401);
  assert.equal((await post(approve,{...payload,if_match:m.op_token},true)).status,409);
  const results=await Promise.all(Array.from({length:8},()=>post(approve,payload,true)));
  assert.ok(results.every(x=>x.ok));
  assert.equal(results.filter(x=>!x.headers.has("X-Idempotent-Replay")).length,1);
  assert.equal((await post(approve,{...payload,if_match:m.op_token},true)).status,409);
  assert.equal((await post(base+"/reject-result",{if_match:current.op_token},true)).status,409);
  assert.equal(db.getMatch(m.id).status,"completed");
  assert.equal(db.getPendingResult(m.id),null);
  assert.equal((await post(report,accepted)).status,409);
  const test="public/match-paper/test";
  const rev=db.getOpsFingerprint(tid).v;
  assert.match((await (await post(test,{})).json()).qr,/^data:image\/png/);
  assert.deepEqual(await (await post(test,{...body,submit:true})).json(),{ok:true,test:true});
  assert.equal(db.getOpsFingerprint(tid).v,rev);
});

test("選手報告を止めても本部は受付済みの分を確認でき、同じ台の次の報告は新しい状態でだけ受け付ける",()=>{
  enable();
  const m=live().at(-1);
  const {ticket:code}=issue(m);
  const a=send(code,ok(mp.openReport({code})).version);
  ok(mp.submitReport(a));
  const rev=db.getTournament(tid).paper_report_revision;
  ok(mp.setReporting(tid,rev,false));
  assert.ok(mp.openReport({code}).error);
  const match=()=>db.getRefereeView(tid,m.table_no).on_table.find(x=>x.id===m.id);
  const pending=match();
  assert.ok(pending.fixed && pending.awaiting_approval);
  assert.ok(!("pending_result" in pending));
  ok(db.resolvePendingResult(m.id,pending.op_token,false));
  assert.notEqual(match().op_token,m.op_token);
  assert.ok(db.setPendingResult(m.id,{winner_slot:1,winner_sets:1,loser_sets:3}).error);
  ok(db.setPendingResult(m.id,{winner_slot:1,winner_sets:3,loser_sets:1,by:"paper"}));
  assert.equal(db.getPendingResult(m.id).by,"referee");
  ok(db.resolvePendingResult(m.id,match().op_token,true));
  assert.equal(db.getMatch(m.id).result_source,"referee");
});
