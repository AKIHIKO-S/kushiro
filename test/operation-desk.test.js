// 大会運営の台管理を検証する。呼出、掛け持ち、試合の進行、デモ大会の取込が対象。
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
process.env.DB_PATH = ":memory:";
process.env.KTTA_APP_MODE = "spectator";
const db = require("../db");
const seed = require("../tools/seed-operation-demo");
const conflicts = require("../lib/operation-conflicts");

test("独立したデモを一度だけ取り込み、3種目の掛け持ちと台の競合を防ぐ", () => {
  const id = db.seedOperationDemo();
  assert.equal(seed(db), id);
  assert.equal(db.getTournaments().length, 1);
  const st = db.getOperationState(id, true);
  assert.deepEqual([st.player_progress.length, st.total_matches, st.tables.length, st.on_table.length, st.waiting],
    [100,107,24,18,51]);
  // 大会ホームと実際の台配置が相違しないよう、会場の標準構成で照合する。
  assert.equal(db.getEntryDeskList().items[0].progress, undefined);
  for (const count of [40,44,24]) {
    db.setCourtLayout(id, {court_rows:4, court_cols:count/4});
    const {busy, free, reports} = db.getEntryDeskList(true).items[0].progress;
    assert.deepEqual([busy, free, reports], [st.on_table.length, count - st.on_table.length, 0]);
  }
  assert.equal(st.player_progress.filter(p => Object.keys(p.events).length === 3).length, 8);
  const pair = st.on_table.find(m => m.player1_partner_id);
  assert.ok(db.getPlayerSurvivalByEvent(pair.player1_partner_id, id)[pair.event].has_active_match);
  const blocked = st.callable.filter(m => m.is_blocked);
  assert.equal(blocked.length, 26);
  const choices=db.matchPapers.callOptions(id,st.callable.filter(m=>!m.is_blocked));
  assert.equal(choices.length,12);
  assert.ok(choices.every(m=>m.paper_state==="ready" && !m.blocks.length));
  const active = blocked.find(m => m.blocks.some(b => b.type === "playing"));
  assert.ok(db.callMatch(active.id, 3, null, { force: true }).error);
  const [a,b] = st.callable.filter(m => !m.is_blocked);
  assert.equal(a.op_token, db.operationToken(db.getMatch(a.id)));
  assert.ok(!db.callMatch(a.id, 3, null, { auto_assign_referee: false }).error);
  assert.notEqual(a.op_token, db.operationToken(db.getMatch(a.id)));
  assert.equal(b.op_token, db.operationToken(db.getMatch(b.id)));
  assert.ok(db.callMatch(b.id, 3, null, {auto_assign_referee:false}).error);
  const pub = db.getOperationState(id);
  assert.equal(pub.on_table.length, 19);
  assert.ok(!pub.player_progress && pub.on_table.every(m => !m.op_token));
});

test("呼出と発券を一緒に行い、印刷済み・二重呼出・別端末による台の使用では発券しない", () => {
  const id = db.seedOperationDemo();
  const state = db.getOperationState(id,true);
  const [a,b,c] = db.matchPapers.callOptions(id,state.callable.filter(m=>!m.is_blocked));
  const [x,y] = state.tables.filter(t=>!t.match).map(t=>t.table_no);
  const call=(m,no)=>db.callMatch(m.id,no,null,{print_paper:true,auto_assign_referee:false});
  const first=call(a,x);
  assert.match(first.paper_ticket,/^[\w-]{16}$/);
  const scanned=db.matchPapers.scan(first.paper_ticket);
  assert.deepEqual([scanned.id,scanned.court,scanned.status],[a.id,x,"on_table"]);
  assert.ok(call(a,y).error);
  assert.ok(call(b,x).error);
  assert.equal(db.getMatch(b.id).status,"pending");
  const prior=db.matchPapers.issue(b.id,{tid:id,token:b.op_token});
  assert.ok(prior.ticket);
  assert.match(call(b,y).error,/発行済み/);
  assert.equal(db.getMatch(b.id).status,"pending");
  assert.equal(db.matchPapers.scan(prior.ticket).id,b.id);
  const second=call(c,y);
  assert.ok(second.paper_ticket);
  assert.notEqual(first.paper_ticket,second.paper_ticket);
  assert.equal(db.matchPapers.scan(second.paper_ticket).id,c.id);
  assert.equal(db.seedOperationDemo(),id);
  assert.equal(db.getMatch(c.id).table_no,y);
  db.uncallMatch(c.id);
  assert.ok(db.matchPapers.scan(second.paper_ticket).error);
});

test("相方が別所属や同じ優先度の別種目でも重ねて呼べない。同姓の別IDは呼べる", () => {
  const entrants = new Map([["e",{name:"架空 甲",team:"北",player_id:"a",partner_name:"試験 乙",partner_team:"南",partner_player_id:"b"}]]);
  const first = {id:"first",player1_entrant_id:"e",status:"on_table",event:"男女複",table_no:8};
  const active = conflicts([first], entrants, () => 1, () => [], true);
  const second = {id:"second",event:"女子複",player1_name:"試験 乙",player1_team:"西",player1_id:"b"};
  assert.equal(active.blocks(second,false)[0].locked_by_table,8);
  assert.equal(active.blocks({...second,id:"other",player1_team:"南",player1_id:"c"}).length,0);
  const prior = conflicts([{...first, status:"pending"}], entrants, e=>e==="男女複"?1:2, () => [], true);
  assert.equal(prior.blocks(second)[0].type,"priority");
  assert.equal(prior.blocks(second,false).length,0);
});

test("途中登場を含む左右の枠番号を再取込しても変えない。重複位置は取込前に止まる", () => {
  const make = () => db.createTournament({name:"練習大会",date:"2099-01-01"});
  const event="男子シングルス", t=make();
  const data = {format:"tabletennis-bracket-v1",event,auto_create_players:false,matches:[
    {bracket_round:1,bracket_pos:1,player1_name:"試演 乙",player2_name:"試演 丙",player1_bracket_number:92,player2_bracket_number:93},
    {bracket_round:2,bracket_pos:0,player1_name:"試演 甲",player1_bracket_number:91,round:"スーパーシード戦"},
    {bracket_round:3,bracket_pos:0,player2_name:"試演 丁",player2_bracket_number:94,round:"決勝"},
  ]};
  assert.ok(db.importBracket(t.id,data).success);
  const exp = db.exportBracket(t.id,event);
  assert.equal(exp.bracket_size,8);
  const next=make();
  assert.ok(db.importBracket(next.id,{...exp,auto_create_players:false}).success);
  const numbers=id=>db.getEntrants(id,event).map(e=>[e.bracket_number,e.bracket_side]).sort();
  assert.deepEqual(numbers(next.id),[[91,"L"],[92,"L"],[93,"L"],[94,"R"]]);
  assert.match(db.importBracket(t.id,{...data,matches:[...data.matches,data.matches[0]]}).error,/重複/);
  assert.deepEqual(numbers(t.id),numbers(next.id));
});

test("台の見出しは同姓の名を残し、ダブルスの相方も1人ずつ区別する", () => {
  const TT={};
  vm.runInNewContext(fs.readFileSync(require.resolve("../public/shared/court-board.js"),"utf8"),{TT});
  const a={player1_name:"白波 甲 / 緑丘　乙",player2_main_name:"試演 丙",player2_partner_name:"青空丁"};
  const b={player1_name:"白波　戊",player2_name:"山川 己"};
  const active=TT.courtBoard.courtNames([{match:a},{match:b}]);
  assert.deepEqual([...active(a,1)],["白波甲","緑丘"]);
  assert.deepEqual([...active(a,2)],["試演","青空丁"]);
  assert.deepEqual([...active(b,1)],["白波戊"]);
  const other=TT.courtBoard.courtNames([{match:a},{match:a,is_extra:true}]);
  assert.deepEqual([...other(a,1)],["白波","緑丘"]);
  assert.equal(a.player1_name,"白波 甲 / 緑丘　乙");
});

test("呼出一覧と選択欄でペアの並びと原本番号を保ち、氏名の空白で分割しない", () => {
  const TT = { h: (tag, attrs, ...children) => ({ ...attrs, children: children.flat().filter(Boolean) }) };
  for (const script of ["../public/shared/court-board.js", "../public/admin/operation-desk.js"]) {
    vm.runInNewContext(fs.readFileSync(require.resolve(script), "utf8"), { TT });
  }
  const match = { player1_name: "試演 甲 / 試演　乙", player2_main_name: "白波 丙", player2_partner_name: "青空丁" };
  const sides = (m, slots) => TT.operationDesk.matchup(m, slots).children.map(part =>
    part.children.map(child => child.children?.[0] || child));
  assert.deepEqual(sides(match), [["試演 甲", "試演　乙"], ["対"], ["白波 丙", "青空丁"]]);
  assert.deepEqual(sides(match, [17, 3]), [["#17", "試演 甲", "試演　乙"], ["対"], ["#3", "白波 丙", "青空丁"]]);
  assert.deepEqual(sides({ player1_name: "白波 甲", player2_name: "試演　乙" }), [["白波 甲"], ["対"], ["試演　乙"]]);
});

test("観戦の4方向で全24台の座標が重複せず、回転しても台番号に対応する", () => {
  const TT = {};
  vm.runInNewContext(fs.readFileSync(require.resolve("../public/shared/court-board.js"),"utf8"),{TT});
  for (let r=0;r<4;r++) {
    const seen = new Set();
    for (let y=1;y<=4;y++) for (let x=1;x<=6;x++) {
      const [u,v]=TT.courtBoard.rotate(x,y,6,4,r);
      assert.ok(u>=1 && v>=1 && u<=(r%2?4:6) && v<=(r%2?6:4));
      seen.add(u+"-"+v);
    }
    assert.equal(seen.size,24);
  }
});

test("観戦と運営で種目の区分を合わせ、台の幅に応じて単複を読み分けられる", () => {
  const TT = {};
  const KTTAEventGender = require("../public/shared/event-gender");
  vm.runInNewContext(fs.readFileSync(require.resolve("../public/shared/court-board.js"), "utf8"), { TT, KTTAEventGender });
  for (const [name, tone, label, code] of [
    ["女子ダブルスAブロック", "cb-female cb-double", "女子複", "女複"],
    ["混合ダブルス", "cb-mixed cb-double", "混合複", "混複"],
    ["男女混合ダブルス", "cb-mixed cb-double", "混合複", "混複"],
    ["ミックスダブルス", "cb-mixed cb-double", "混合複", "混複"],
    ["一般男子シングルス", "cb-male", "男子単", "男単"],
    ["女子シングルス（1〜4回戦）", "cb-female", "女子単", "女単"],
    ["男子複", "cb-male cb-double", "男子複", "男複"],
    ["ＷＤ", "cb-female cb-double", "女子複", "女複"],
    ["Women's Doubles", "cb-female cb-double", "女子複", "女複"],
    ["女子団体", "cb-female", "女子団", "女団"],
    ["団体戦", "cb-neutral", "団体戦", "団体"],
  ]) {
    const e = TT.courtBoard.eventInfo(name);
    assert.deepEqual([e.tone, e.label, e.code], [tone, label, code], name);
  }
});

test("ダブルス相方の審判待機と担当中は強制呼出でも停止し、終了時に解除する",()=>{
  const entrants=new Map([["d",{name:"試演甲",player_id:"a",partner_name:"試演乙",partner_player_id:"b"}]]);
  const first={id:"a1",event:"混合複",status:"completed",table_no:2,referee_turn:1,next_referee:1,
    player1_entrant_id:"d",player1_id:"a",loser_id:"a",loser_name:"試演甲 / 試演乙"};
  const next={id:"a2",event:"女子単",status:"pending",player1_id:"b",player1_name:"試演乙"};
  const sameName={...next,id:"a3",player1_id:"z"};
  const pair={id:"a4",event:"女子複",status:"pending",player1_entrant_id:"d"};
  const referee={id:"a5",event:"男子単",status:"on_table",table_no:2,referee_id:"a",referee_name:"試演甲",referee_partner_id:"b",referee_partner_name:"試演乙"};
  const index=games=>conflicts([first,next,sameName,pair,...games],entrants,()=>1,()=>[],true,true);
  assert.equal(index([]).nextRefs.get(2).candidates[1].id,"b");
  for (const x of [index([]),index([referee])]) {
    assert.equal(x.blocks(next,false)[0].type,"referee");
    assert.deepEqual(x.blocks(pair,false).map(b=>b.slot),["player1","player1_partner"]);
    assert.equal(x.blocks(sameName,false).length,0);
    assert.ok(x.refereeError(pair,{id:"b",name:"試演乙"}));
  }
  const finished=index([{...referee,referee_turn:2,status:"completed"}]);
  assert.equal(finished.blocks(next,false).length,0);
});

test("空台は審判が待つ対戦数の多い順。同じペアの二重計上と指定審判の上書きを防ぐ", () => {
  const plan = require("../lib/operation-plan");
  const tables = [1,2,3].map(table_no => ({table_no}));
  const standby = [2,3].map(table => ({table,source:"終了"+table}));
  const ref = n => ({type:"referee",locked_by_table:n,locked_by_match:"終了"+n});
  const pending = {id:"次",blocks:[],is_blocked:false};
  const held = (id,...blocks) => ({id,blocks,is_blocked:true});
  const matches = [pending,held("単",ref(2),ref(2)),held("複",ref(3)),held("混合",ref(3))];
  assert.deepEqual(plan(tables,matches,standby),{table:3,match:"次",held:2,empty:1});
  assert.equal(plan(tables,[{...pending,referee_required:0}],standby).table,1);
  assert.equal(plan(tables,[{...pending,referee_name:"担当済み"}],standby).table,1);
  const blocked = [held("両方",ref(2),ref(3)),held("片方",ref(2),ref(2))];
  assert.deepEqual(plan(tables,blocked,standby),{match:"片方",release:[2]});
  assert.equal(plan(tables,[held("優先",ref(3),{type:"priority"})],standby),null);
  assert.equal(plan(tables,[held("別の試合",{...ref(3),locked_by_match:"別"})],standby),null);
  assert.equal(plan(tables,[{...pending,pending_result:"報告済み"}],standby),null);
  tables[0].match = {};
  assert.equal(plan(tables,blocked,standby),null);
});

test("2台で審判待機の選手同士が残った場合、最新の本部確認だけを一括適用する", () => {
  const tid = db.createTournament({name:"合成・待機試験",court_count:2,enforce_referee_rule:true}).id;
  db.updateTournament(tid,{status:"ongoing"});
  const players = Array.from({length:4},(_,i) => db.createPlayer({name:"試演 担当"+i,team:"架空"}));
  const game = (a,b) => {
    const event="男子シングルス", round="1回戦";
    const m=db.createMatch({tournament_id:tid,event,round});
    db.editMatch(m.id,{event,round,status:"pending",player1_id:a.id,player1_name:a.name,
      player2_id:b.id,player2_name:b.name});
    return m.id;
  };
  const desk = () => db.getOperationState(tid,true);
  const a=game(players[0],players[1]), b=game(players[2],players[3]), c=game(players[1],players[3]);
  const score={winner_slot:1,winner_sets:3,loser_sets:1};
  for (const no of [0,3,-1,1.5]) assert.ok(db.callMatch(a,no).error);
  for (const extras of [[3],[2,2],[1]]) assert.ok(db.callMatch(a,1,null,{extra_tables:extras}).error);
  assert.equal(db.getMatch(a).status,"pending");
  assert.equal(db.callMatch(a,1).id,a);
  assert.equal(db.callMatch(b,2).id,b);
  assert.equal(db.finishMatchOp(a,score).status,"completed");
  assert.ok(db.uncallMatch(a).error);
  assert.equal(db.getMatch(a).status,"completed");
  assert.equal(desk().call_plan,null);
  assert.equal(db.finishMatchOp(b,score).status,"completed");
  const plan=desk().call_plan;
  assert.deepEqual(plan.release,[1,2]);
  assert.equal(plan.match,c);
  assert.ok(db.callMatch(c,1,null,{force:true}).error);
  assert.ok(db.releaseForCall(c,"古い表示").error);
  assert.ok(db.releaseForCall(a,plan.key).error);
  assert.equal(desk().referee_standby.length,2);
  assert.equal(db.releaseForCall(c,plan.key).ok,true);
  assert.ok(db.releaseForCall(c,plan.key).error);
  assert.equal(desk().referee_standby.length,0);
  assert.equal(desk().on_table.length,0);
  assert.equal(db.callMatch(c,1).id,c);
  assert.equal(db.finishMatchOp(c,score).status,"completed");
  assert.equal(desk().call_plan,null);
  assert.equal(db.getOperationState(tid).call_plan,undefined);
});
