"use strict";
// 本番の結果を触らず、運営デモと同じ取込・呼出・進出処理で原本番号を独立に突合する。
process.env.DB_PATH=":memory:";
process.env.KTTA_APP_MODE="spectator";
const { test }=require("node:test");
const assert=require("node:assert/strict");
const db=require("../db");
const mp=db.matchPapers;
const ev="男子シングルス";
const ok=r=>{assert.ok(r && !r.error,r?.error);return r;};
const score=slot=>({winner_slot:slot,winner_sets:3,loser_sets:1});
function fix(tid) {
  for (const x of mp.list(tid)) {
    assert.equal(x.errors,0,x.rows.find(r=>r.issues.length)?.issues.join());
    ok(mp.approve(tid,x));
  }
  ok(db.updateTournament(tid,{status:"ongoing"}));
}
function call(m) {return ok(db.callMatch(m.id,1));}
function issue(m,replace) {
  return ok(mp.issue(m.id,{tid:m.tournament_id,token:db.operationToken(db.getMatch(m.id)),replace}));
}
function finish(p,slot,loser=1) {
  const ticket=ok(mp.scan(p.ticket));
  const r=ok(db.finishMatchOp(p.id,{paper:p.ticket,if_match:ticket.token,required:3,...score(slot),loser_sets:loser}));
  assert.equal(r.winner_entrant_id,r["player"+slot+"_entrant_id"]);
  assert.equal(r.winner_sets,3);
  assert.equal(r.loser_sets,loser);
  assert.ok(mp.scan(p.ticket).error);
  return r;
}
function create(count=8,overrides=()=>{},verify_draw=false) {
  const tid=db.createTournament({name:"検証用",court_count:4}).id;
  const matches=[];
  for (let r=1,n=count/2;n>=1;n/=2,r++) {
    for (let pos=0;pos<n;pos++) {
      const m={bracket_round:r,bracket_pos:pos,round:n===1?"決勝":n===2?"準決勝":n===4?"準々決勝":r+"回戦"};
      if (r===1) for (const slot of [1,2]) {
        const no=pos*2+slot;
        const a=db.createPlayer({name:"架空"+tid.slice(0,8)+" 選手"+no,team:"試験"+no});
        m["player"+slot+"_name"]=a.name;
        m["player"+slot+"_team"]=a.team;
        m["player"+slot+"_bracket_number"]=no;
      }
      matches.push(m);
    }
  }
  overrides(matches);
  const data={format:"tabletennis-bracket-v1",event:ev,matches,bracket_size:count,auto_create_players:false,verify_draw};
  if (verify_draw || !matches.some(m=>m.bracket_round>1 && m.player1_name)) {
    data.verify_draw=true;
    data.paper_draw=require("./_paper-fixture")(ev,matches);
    const plan=db.planBracketImport(tid,data);
    if(verify_draw)assert.deepEqual(plan.events[0].draw,{entries:121,later:1,matches:120});
    data.import_revision=plan.import_revision;
  }
  ok(db.importBracket(tid,data));
  assert.ok(db.updateTournament(tid,{status:"ongoing"}).error);
  const games=()=>db.getMatchesByTournament(tid).sort((a,b)=>a.bracket_round-b.bracket_round || a.bracket_pos-b.bracket_pos);
  return {tid,games};
}
test("実運営デモの5種目107試合を初戦から全決勝まで進め、原本番号と進出者を毎回確認",()=>{
  const tid=require("../tools/seed-operation-demo")(db);
  const c=mp.list(tid);
  assert.ok(c.every(x=>x.ready && x.revision===1));
  assert.equal(c.length,5);
  assert.ok(db.updateTournament(tid,{status:"completed"}).error);
  const expected=new Map();
  for (const event of c) {
    for (const r of event.rows) if (r.players.every(p=>!p.from))
      expected.set(r.id,[2*r.position-1,2*r.position]);
  }
  // 24台に並行配置する。試合時間と勝敗は再現可能な順に変え、担当者が全台を解除する抜け道は使わない。
  const codes=new Set(), live=new Map();
  let clock=0, seed=1, peak=0, pairs=0;
  const random=()=>((seed=(Math.imul(1664525,seed)+1013904223)>>>0)/4294967296);
  function schedule(m,p) {
    assert.ok(!live.has(m.table_no));
    live.set(m.table_no,{m,p,end:clock+7+Math.floor(17*random())});
    peak=Math.max(peak,live.size);
  }
  for (const m of db.getOperationState(tid,true).on_table) schedule(m,issue(m));
  while (codes.size<107) {
    const state=db.getOperationState(tid,true);
    const ids=new Set();
    const check=id=>{assert.ok(id && !ids.has(id),"選手と審判の重複"); ids.add(id);};
    for (const m of state.on_table) {
      assert.equal(live.get(m.table_no).m.id,m.id);
      check(m.player1_id);
      check(m.player2_id);
      if (/ダブルス/.test(m.event)) {
        check(m.player1_partner_id);
        check(m.player2_partner_id);
      }
      if (m.referee_id) check(m.referee_id);
      if (m.referee_partner_id) check(m.referee_partner_id);
    }
    for (const d of state.referee_standby) d.candidates.forEach(x=>check(x.id));
    const plan=state.call_plan;
    if (plan?.table) {
      const duty=state.referee_standby.find(d=>d.table===plan.table);
      const m=ok(db.callMatch(plan.match,plan.table,null,{expected_duty:duty?.key||"",print_paper:true}));
      if (duty) {
        assert.deepEqual([m.referee_id,m.referee_partner_id].filter(Boolean),duty.candidates.map(x=>x.id));
        if (m.referee_partner_id) pairs++;
      }
      schedule(m,ok(mp.scan(m.paper_ticket)));
      continue;
    }
    assert.ok(live.size,"全台が停止しました");
    const {m,p,end}=[...live.values()].sort((a,b)=>a.end-b.end)[0];
    clock=end;
    live.delete(m.table_no);
    assert.equal(p.court,m.table_no);
    assert.ok(!codes.has(p.ticket));
    codes.add(p.ticket);
    const pair=expected.get(m.id);
    assert.deepEqual(p.players.map(x=>x.no),pair);
    assert.equal(p.players[0].people.length,/ダブルス/.test(p.event)?2:1);
    const slot=random()<0.5?1:2;
    const result=finish(p,slot,Math.floor(random()*3));
    if (p.nextId) {
      const next=expected.get(p.nextId)||[null,null];
      next[p.slot-1]=pair[slot-1];
      expected.set(p.nextId,next);
      const row=ok(mp.nextRow(tid,p.nextId));
      assert.equal(row.players[p.slot-1].no,pair[slot-1]);
      assert.ok(mp.nextRow("別大会",p.nextId).error);
      assert.equal(db.getMatch(p.nextId)["player"+p.slot+"_entrant_id"],result.winner_entrant_id);
    }
  }
  assert.equal(codes.size,107);
  assert.equal(peak,24);
  assert.ok(pairs>0);
  const last=db.getOperationState(tid,true);
  assert.equal(last.referee_standby.length+last.on_table.length+last.waiting+last.callable.length,0);
  assert.ok(mp.list(tid).every(x=>x.ready && x.rows.length===x.finished));
  assert.equal(db.updateTournament(tid,{status:"completed"}).status,"completed");
});
test("3回戦後のスーパーシード戦を独立させ、4回戦・4ブロック・準決勝・決勝を通す",()=>{
  // 1番は3回戦まで出ない。左半分の空き区画を省いた原本の番号を使う。
  const {tid,games}=create(128,rows=>{
    const seed=rows[0];
    for (const m of rows) {
      if (m.bracket_round===4) {
        m.round="スーパーシード戦";
        if (m.bracket_pos===0) {
          for (const k of ["name","team","bracket_number"]) m["player1_"+k]=seed["player1_"+k];
        }
      }
      if (m.bracket_round===5) m.round="4回戦";
    }
    for(let i=rows.length-1;i>=0;i--) if(rows[i].bracket_round<=3 && rows[i].bracket_pos<8/(2**rows[i].bracket_round)) rows.splice(i,1);
  },true);
  fix(tid);
  const ss=games().find(m=>m.bracket_round===4 && m.bracket_pos===0);
  assert.ok(db.callMatch(ss.id,1,null,{force:true}).error);
  const winners=new Map();
  for(const m of games()) {
    const p=issue(call(m));
    if (m.id===ss.id) {
      assert.deepEqual(p.players.map(x=>x.no),[1,9]);
      assert.ok(p.players[0].seed);
      assert.equal(p.round,"スーパーシード戦");
      assert.equal(db.getMatch(p.nextId).round,"4回戦");
    }
    const win=m.id===ss.id ? 2:1;
    winners.set(m.bracket_round+"-"+m.bracket_pos,finish(p,win).winner_entrant_id);
    if(m.bracket_round===6 || m.bracket_round===7) {
      for (const s of [1,2]) assert.equal(db.getMatch(m.id)["player"+s+"_entrant_id"],winners.get((m.bracket_round-1)+"-"+(m.bracket_pos*2+s-1)));
    }
  }
  const c=mp.list(tid)[0];
  assert.ok(c.ready);
  assert.equal(c.entries,121);
  assert.equal(c.finished,120);
  assert.deepEqual(c.rows.filter(x=>x.round==="準決勝").map(x=>x.block),["A対B","C対D"]);
  assert.equal(c.rows.at(-1).win,9);
});
test("訂正で古い次戦票を無効にし、元の勝者に戻しても復活させない。下流進行中は変更不可",()=>{
  const {tid,games}=create(4);
  fix(tid);
  const [a,b,f]=games();
  const device="device0000000001";
  ok(mp.claim(tid,{device,action:"start"}));
  assert.ok(mp.claim(tid,{device:"device0000000002",action:"start"}).error);
  call(a);
  const get=()=>ok(mp.claim(tid,{device,mode:"advance",action:"next"}));
  const first=get();
  assert.equal(first.id,a.id);
  const newPaper=issue(a,1);
  assert.ok(mp.scan(first.ticket).error);
  assert.ok(db.finishMatchOp(b.id,{paper:newPaper.ticket,...score(1)}).error);
  finish(newPaper,2);
  assert.ok(!get().ticket);
  call(b);finish(get(),1);
  const final=get();
  assert.equal(final.id,f.id);
  assert.ok(!get().ticket);
  assert.ok(db.finishMatchOp(f.id,{paper:final.ticket,if_match:final.token,required:3,...score(2)}).error);
  ok(db.correctResult(a.id,score(1)));
  assert.ok(mp.scan(final.ticket).error);
  const changed=get();
  assert.equal(changed.players[0].no,1);
  ok(db.correctResult(a.id,score(2)));
  assert.ok(mp.scan(final.ticket).error);
  assert.ok(mp.scan(changed.ticket).error);
  const latest=get();
  assert.equal(latest.players[0].no,2);
  call(f);
  assert.ok(!get().ticket);
  assert.ok(db.correctResult(a.id,score(1)).error);
  finish(latest,2);
  assert.ok(db.correctResult(a.id,score(1)).error);
  assert.ok(mp.list(tid)[0].ready);
});
test("両者棄権と不戦勝は別の扱い。次戦は対戦なしで進出し紙を出さない",()=>{
  const {tid,games}=create(4);
  fix(tid);
  const [a,b,f]=games();
  ok(db.finishMatchOp(a.id,{both_absent:true}));
  ok(db.finishMatchOp(b.id,{winner_slot:2,walkover:true}));
  const c=mp.list(tid)[0];
  assert.ok(c.ready);
  assert.deepEqual(c.rows.map(r=>r.score),["両者棄権","不戦勝","対戦なし"]);
  assert.equal(db.getMatch(f.id).winner_entrant_id,b.player2_entrant_id);
  assert.equal(mp.closeError(tid),"");
});
test("不正な進出先、未確定の事前転記、古い確認画面では固定・呼出を認めない",()=>{
  const {tid,games}=create();
  const [a,,c]=games();
  const prior=mp.list(tid)[0];
  ok(db.relinkBracketMatch(tid,ev,a.id,c.next_match_id,c.next_slot,{force:true}));
  assert.ok(mp.approve(tid,prior).error);
  assert.ok(db.callMatch(a.id,1,null,{force:true}).error);
  const other=create(4,rows=>{
    for (const k of ["name","team","bracket_number"]) {
      rows[2]["player1_"+k]=rows[0]["player1_"+k];
      rows[2]["player2_"+k]=rows[1]["player1_"+k];
    }
  });
  const f=other.games()[2];
  assert.equal(f.status,"pending");
  assert.ok(db.callMatch(f.id,1,null,{force:true}).error);
  assert.ok(db.finishMatchOp(f.id,score(1)).error);
  assert.ok(mp.list(other.tid)[0].errors);
});

test("左右の山で番号が重なる場合は左右を残し、呼出取消・再呼出で失効、印刷機の二重起動を拒否",()=>{
  const {tid,games}=create(4,rows=>{
    for (const m of rows.slice(0,2)) for(const s of [1,2]) {
      m["player"+s+"_bracket_number"]=s;
      m["player"+s+"_bracket_side"]=m.bracket_pos?"R":"L";
    }
  });
  fix(tid);
  const [a,b,f]=games();
  const device="desk000000000009";
  const get=()=>ok(mp.claim(tid,{device,action:"next",mode:"call"}));
  ok(mp.claim(tid,{device,action:"start"}));
  call(a);
  const p=get();
  assert.deepEqual(p.players.map(x=>x.no),["左1","左2"]);
  assert.ok(mp.issue(a.id,{tid,token:p.token}).error);
  db.uncallMatch(a.id);
  assert.ok(mp.scan(p.ticket).error);
  call(a);
  const p2=get();
  assert.ok(mp.scan(p.ticket).error);
  assert.equal(p2.serial,2);
  assert.equal(db.getMatch(a.id).court_revision,2);
  assert.notEqual(p2.token,p.token);
  assert.ok(db.finishMatchOp(a.id,{...score(1),paper:p2.ticket,if_match:p.token,required:3}).error);
  assert.ok(db.finishMatchOp(a.id,{...score(1),sets:[[0,11],[5,11],[9,11]]}).error);
  finish(p2,1);
  call(b);finish(get(),1);
  assert.ok(!get().ticket);
  call(f);
  const pf=get();
  assert.deepEqual(pf.players.map(x=>x.no),["左1","右1"]);
  assert.ok(!get().ticket);
  finish(pf,1);
  ok(mp.claim(tid,{device,action:"stop"}));
  assert.ok(mp.claim(tid,{device,action:"next"}).error);
});
test("相方のIDのないペア、確定後に進出先を入れ替えた種目は発行しない",()=>{
  const tid=db.createTournament({name:"相方未照合"}).id;
  ok(db.importBracket(tid,{event:"女子ダブルス",matches:[{bracket_round:1,bracket_pos:0,
    player1_name:"仮甲 / 仮乙",player1_team:"試験",player2_name:"仮丙 / 仮丁",player2_team:"検証"}],auto_create_players:false}));
  const c=mp.list(tid)[0];
  assert.ok(c.rows[0].issues.some(x=>x.includes("選手ID")));
  assert.ok(mp.approve(tid,c).error);
  const other=create();
  fix(other.tid);
  const [a,,b]=other.games();
  const old=issue(a);
  assert.match(db.relinkBracketMatch(other.tid,ev,a.id,b.next_match_id,b.next_slot,{force:true}).error,/ロック/);
  ok(db.setBracketLock(other.tid,ev,false));
  assert.ok(mp.scan(old.ticket).error);
  ok(db.relinkBracketMatch(other.tid,ev,a.id,b.next_match_id,b.next_slot,{force:true}));
  assert.ok(mp.scan(old.ticket).error);
  assert.ok(db.callMatch(a.id,1,null,{force:true}).error);
  assert.ok(mp.closeError(other.tid));
});

test("結果付きの逆順取込でも両者棄権の次は対戦なしで進出し、勝者とゲーム数を捏造しない",()=>{
  const tid=db.createTournament({name:"一括棄権の検査"}).id;
  const a={bracket_round:1,bracket_pos:0,round:"準決勝",player1_name:"架空の甲",player2_name:"架空の乙",
    result:{winner_name:"架空の乙",winner_sets:3,loser_sets:2}};
  const b={bracket_round:1,bracket_pos:1,round:"準決勝",player1_name:"架空の丙",player2_name:"架空の丁",
    result:{both_absent:true}};
  const f={bracket_round:2,bracket_pos:0,round:"決勝"};
  const save=matches=>db.importBracket(tid,{event:ev,matches,bracket_size:4});
  assert.match(save([a,{...b,result:{...b.result,winner_name:b.player1_name}},f]).error,/両者棄権/);
  assert.match(save([a,b,{...f,player2_name:b.player2_name}]).error,/進出先/);
  assert.match(save([a,b,{...f,player1_name:a.player1_name}]).error,/もう一方/);
  assert.equal(db.getMatchesByTournament(tid).length,0);
  ok(save([f,b,a]));
  const matches=db.getMatchesByTournament(tid);
  const blank=matches.find(m=>m.bracket_pos===1), final=matches.find(m=>m.round==="決勝");
  assert.ok(blank.status==="completed" && blank.is_walkover && !blank.winner_name && !blank.winner_id);
  assert.ok(final.status==="completed" && final.is_walkover);
  assert.equal(final.winner_name,a.player2_name);
  assert.equal(final.player2_name,"BYE");
  assert.equal(final.winner_sets+final.loser_sets,0);
  assert.match(db.updateTournament(tid,{status:"ongoing"}).error,/開始できません/);
});
