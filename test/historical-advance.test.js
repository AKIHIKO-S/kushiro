const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { advancementOf, decideAdvance } = require("../lib/historical-advance");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-advance-"));
process.env.DB_PATH = path.join(dir, "test.db");
const db = require("../db");
const Database = require("better-sqlite3");
const sql = new Database(process.env.DB_PATH);
const { createHistoricalReviewStore } = require("../historical-review");
const store = createHistoricalReviewStore(process.env.DB_PATH);
after(() => { store.close(); sql.close(); fs.rmSync(dir, { recursive:true, force:true }); });

const decide = (source,{pair=[3,8],later=[],absent=[]}={}) => decideAdvance({source,pair,later,absent});

test("原本メモの書き方が違っても、対戦する2枠のどちらが勝ったかを読む",()=>{
  for(const source of [
    "合成資料 1ページ。勝者枠8",
    "勝者は原本枠8。通常試合か不戦かは要確認",
    "枠3対枠8。枠8が勝ち上がり",
    "勝ち上がり線は枠8側から次の枝へ",
    "赤線は枠8側。ゲーム数は要確認",
    "原本の枠A1対B2。赤線はB2",
    "E組1位対I組1位。勝者I組1位",
  ]) assert.deepEqual(decide(source),{slot:8,kind:"played",basis:"原本メモ",hold:""},source);
  // 台帳と原本で枠番号が違うメモは、対戦の並び順で読む。
  assert.equal(decide("原本 12対15。勝者15").slot,8);
  assert.equal(decide("原本 12対15。勝者枠12").slot,3);
});

test("メモに勝者がなければ後の回戦から決め、食い違いや判読の保留は確定しない",()=>{
  assert.deepEqual(decide("合成資料",{later:[3]}),{slot:3,kind:"played",basis:"後の回戦",hold:""});
  assert.equal(decide("勝者枠3",{later:[3]}).basis,"原本メモと後の回戦");
  for(const [source,options] of [
    ["合成資料",{}],
    ["合成資料",{later:[3,8]}],
    ["勝者枠8",{later:[3]}],
    ["勝者枠3。勝者枠8",{}],
    ["勝者枠8。勝者は要確認",{later:[8]}],
    ["枠8の判読が必要",{later:[8]}],
    ["勝者枠8。対戦票と矛盾",{later:[8]}],
    ["勝者枠8",{absent:[8]}],
    ["勝者枠8。枠8に棄権の記載",{}],
  ]) {
    const result=decide(source,options);
    assert.equal(result.slot,null,source);
    assert.ok(result.hold,source);
  }
});

test("棄権の記載は不戦勝とし、記載がないという説明や別の枠の取消は通常の試合にする",()=>{
  assert.equal(decide("勝者枠8。枠3に棄権の記載").kind,"walkover");
  assert.equal(decide("勝者枠8。枠3に「キ」").kind,"walkover");
  assert.equal(decide("合成資料",{later:[8],absent:[3]}).kind,"walkover");
  assert.equal(decide("勝者枠8。取消・キ・欠場表示は見当たらない").kind,"played");
  assert.equal(decide("(原本取消枠 5・11)。勝者枠8").kind,"played");
  assert.equal(decide("勝者枠8。カットマンの記載").kind,"played");
});

test("同じ回戦に同じ枠が並ぶ対戦と、取り消した対戦は確定しない",()=>{
  const rank=round=>["1回戦","2回戦","決勝"].indexOf(round);
  const rows=[
    {round:"1回戦",slot_a:1,slot_b:2,source:"勝者枠1"},
    {round:"1回戦",slot_a:3,slot_b:4,source:"勝者枠4"},
    {round:"1回戦",slot_a:4,slot_b:5,source:"勝者枠5"},
    {round:"2回戦",slot_a:1,slot_b:6,source:"合成資料"},
  ];
  const decided=advancementOf(rows,{rank});
  assert.equal(decided(rows[0]).basis,"原本メモと後の回戦");
  assert.match(decided(rows[1]).hold,/同じ枠/);
  assert.match(decided(rows[2]).hold,/同じ枠/);
  // 登録済みの決勝に出ている枠も、後の回戦に進んだ根拠になる。
  assert.equal(advancementOf(rows,{rank,reached:new Map([[6,2]])})(rows[3]).slot,6);
  assert.match(advancementOf(rows,{rank,voided:c=>c===rows[0]})(rows[0]).hold,/取り消した/);
});

// 1対2（1の勝ち）、3対4（4の勝ち）、1対4（1の勝ち・3－1）。枠3だけIDが未照合。
function bracket(name,{notes=["勝者枠1","勝者枠4","勝者枠1。原本のゲーム数は 3-1"],linked=[1,2,4],event="男子シングルス"}={}) {
  const t=db.createTournament({name,date:"2020-05-01"});
  const players=[1,2,3,4].map(n=>db.createPlayer({name:`${name} 選手${n}`,team:"合成クラブ"}));
  const seeded=store.seedRoster(t.id,event,players.map((p,i)=>({slot:i+1,name:p.name,team:p.team,
    ...(linked.includes(i+1)?{player_id:p.id}:{})})),[
    {round:"準決勝",slot_a:1,slot_b:2,source:notes[0]},
    {round:"準決勝",slot_a:3,slot_b:4,source:notes[1]},
    {round:"決勝",slot_a:1,slot_b:4,source:notes[2]},
  ]);
  assert.ok(!seeded.error,seeded.error);
  const matches=()=>sql.prepare("SELECT * FROM matches WHERE tournament_id=? ORDER BY round_order,match_no").all(t.id);
  const slot=n=>sql.prepare("SELECT player_id FROM historical_review_slots WHERE tournament_id=? AND event=? AND slot=?").get(t.id,event,n).player_id;
  const save=(data,options={results:true})=>db.saveHistoricalSlotIdentity(t.id,event,data,"owner",options);
  return {t,event,players,matches,slot,save};
}

test("IDがそろった対戦は、確認した勝敗をID照合と同時に登録する",()=>{
  const {t,event,players,matches,slot,save}=bracket("同時登録");
  const ledger=store.getLedger(t.id,event);
  assert.deepEqual(ledger.candidates.map(c=>[c.slot_a,c.slot_b,c.decided_winner_slot,c.decided_kind]).sort(),
    [[1,2,1,"played"],[1,4,1,"played"],[3,4,4,"played"]]);
  const data={slot:3,number:players[2].player_no};
  const preview=save({...data,preview:true});
  assert.ok(!preview.error,preview.error);
  assert.deepEqual(preview.results.map(r=>[r.round,r.winner,r.loser,r.sets]),[["準決勝",players[3].name,players[2].name,null]]);
  // 確認だけでは、IDも勝敗も残さない。
  assert.equal(slot(3),null);
  assert.equal(matches().length,0);

  const saved=save({...data,attested:true,identity_token:preview.identity_token,results_token:preview.results_token});
  assert.ok(!saved.error,saved.error);
  assert.equal(slot(3),players[2].id);
  assert.equal(saved.results.length,1);
  assert.equal(saved.candidates.length,2);
  const [match]=matches();
  assert.equal(matches().length,1);
  assert.deepEqual([match.winner_id,match.loser_id,match.status,match.review_state,match.is_walkover,match.public_player_history,match.result_source],
    [players[3].id,players[2].id,"completed","confirmed",0,0,"historical_manual"]);
  assert.match(match.review_note,/原本の勝ち上がりから勝敗を登録/);
  assert.equal(db.getPlayer(players[3].id).rating,players[3].rating);

  // 取り消すと勝敗だけが戻り、IDは残る。取り消した対戦は、次の照合で自動では戻さない。
  const undone=db.undoLastOp(t.id);
  assert.equal(undone.action,"historical_match_advance");
  assert.equal(matches()[0].status,"void");
  assert.equal(slot(3),players[2].id);
  const again=store.getLedger(t.id,event).candidates.find(c=>c.slot_a===3);
  assert.equal(again.decided_winner_slot,null);
  assert.match(again.decided_hold,/取り消した/);
});

test("確認後に対戦が変わったらIDも勝敗も保存せず、古い画面からの保存はIDだけを付ける",()=>{
  const {t,event,players,matches,slot,save}=bracket("再確認");
  const data={slot:3,number:players[2].player_no};
  const preview=save({...data,preview:true});
  sql.prepare("UPDATE historical_review_candidates SET source='勝者枠3' WHERE tournament_id=? AND slot_a=3").run(t.id);
  const stale=save({...data,attested:true,identity_token:preview.identity_token,results_token:preview.results_token});
  assert.match(stale.error,/もう一度確認/);
  assert.equal(slot(3),null);
  assert.equal(matches().length,0);
  const old=save({...data,attested:true,identity_token:preview.identity_token});
  assert.ok(!old.error,old.error);
  assert.equal(old.results,undefined);
  assert.equal(slot(3),players[2].id);
  assert.equal(matches().length,0);
  assert.equal(store.getLedger(t.id,event).candidates.length,3);
});

test("公開中の大会と、勝者に確認が残る対戦ではIDだけを保存する",()=>{
  const open=bracket("公開中");
  const shown=open.save({slot:3,number:open.players[2].player_no,preview:true},{results:false});
  assert.equal(shown.results,undefined);
  const held=bracket("保留",{notes:["勝者枠1","勝者枠3","勝者枠1"]});
  const preview=held.save({slot:3,number:held.players[2].player_no,preview:true});
  assert.deepEqual(preview.results,[]);
  const saved=held.save({slot:3,number:held.players[2].player_no,attested:true,
    identity_token:preview.identity_token,results_token:preview.results_token});
  assert.ok(!saved.error,saved.error);
  assert.equal(held.matches().length,0);
  assert.match(store.getLedger(held.t.id,held.event).candidates.find(c=>c.slot_a===3).decided_hold,/後の回戦/);
});

test("原本に棄権がある対戦は不戦勝で、ゲーム数の記載がある対戦はその数で登録する",()=>{
  const {players,matches,save}=bracket("種別",{notes:["勝者枠1","勝者枠4。枠3に棄権の記載","勝者枠1。原本のゲーム数は 3-1"],linked:[1,2]});
  for(const [number,count] of [[4,1],[3,1]]) {
    const data={slot:number,number:players[number-1].player_no}, preview=save({...data,preview:true});
    assert.equal(preview.results.length,count);
    const saved=save({...data,attested:true,identity_token:preview.identity_token,results_token:preview.results_token});
    assert.ok(!saved.error,saved.error);
  }
  assert.deepEqual(matches().map(m=>[m.round,m.is_walkover,m.winner_sets,m.loser_sets]),[["準決勝",1,0,0],["決勝",0,3,1]]);
});

test("新しく発番した選手でも、確認では登録せず、保存で勝敗まで登録する",()=>{
  const t=db.createTournament({name:"発番と同時登録",date:"2020-05-01"}), event="女子シングルス";
  const rival=db.createPlayer({name:"合成 既存選手",team:"合成クラブ"});
  store.seedRoster(t.id,event,[{slot:1,name:"架空 初登場",team:"架空中"},{slot:2,name:rival.name,team:rival.team,player_id:rival.id}],
    [{round:"決勝",slot_a:1,slot_b:2,source:"勝者枠1"}]);
  const count=()=>sql.prepare("SELECT COUNT(*) n FROM players").get().n, before=count();
  const save=data=>db.saveHistoricalSlotIdentity(t.id,event,{slot:1,create_first:true,...data},"owner",{results:true});
  const preview=save({preview:true});
  assert.ok(!preview.error,preview.error);
  assert.equal(preview.results.length,1);
  assert.equal(count(),before);
  const saved=save({attested:true,identity_token:preview.identity_token,results_token:preview.results_token});
  assert.ok(!saved.error,saved.error);
  assert.equal(saved.created_players.length,1);
  assert.equal(count(),before+1);
  assert.equal(saved.matches[0].winner_slot,1);
});

test("同じ選手へのまとめた照合は、IDを付けた枠の対戦だけを全種目で登録する",()=>{
  const t=db.createTournament({name:"まとめ登録",date:"2020-05-01"});
  const me=db.createPlayer({name:"合成 本人",team:"合成クラブ"});
  const rivals=[1,2,3].map(n=>db.createPlayer({name:`合成 相手${n}`,team:"合成クラブ"}));
  const row=(slot,p,linked=true)=>({slot,name:p.name,team:p.team,...(linked?{player_id:p.id}:{})});
  store.seedRoster(t.id,"一般男子シングルス",[row(1,me,false),row(2,rivals[0])],[{round:"決勝",slot_a:1,slot_b:2,source:"勝者枠2"}]);
  store.seedRoster(t.id,"男子シングルスA",[row(1,me,false),row(2,rivals[1])],[{round:"決勝",slot_a:1,slot_b:2,source:"勝者枠1"}]);
  // 以前から両選手のIDがある対戦は、今回の照合では登録しない。
  store.seedRoster(t.id,"男子シングルスB",[row(1,me),row(2,rivals[2])],[{round:"決勝",slot_a:1,slot_b:2,source:"勝者枠1"}]);
  const run=data=>db.saveHistoricalBulkIdentity(t.id,"男子シングルスA",null,{slot:1,bulk_identity:{index:0,number:me.player_no},...data},"owner");
  const preview=run({preview:true});
  assert.ok(!preview.error,preview.error);
  assert.deepEqual(preview.results.map(r=>[r.event,r.winner]).sort(),[["一般男子シングルス",rivals[0].name],["男子シングルスA",me.name]].sort());
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM matches WHERE tournament_id=?").get(t.id).n,0);
  const saved=run({token:preview.token,results_token:preview.results_token,attested:true});
  assert.ok(!saved.error,saved.error);
  assert.equal(saved.results.length,2);
  assert.equal(saved.ledger.matches.length,1);
  assert.equal(store.getLedger(t.id,"男子シングルスB").matches.length,0);
  // 1回目の取り消しで勝敗、2回目でIDが戻る。
  assert.equal(db.undoLastOp(t.id).match_ids.length,2);
  assert.equal(sql.prepare("SELECT COUNT(*) n FROM matches WHERE tournament_id=? AND status='completed'").get(t.id).n,0);
  assert.equal(db.undoLastOp(t.id).action,"historical_identity_bulk");
  assert.equal(sql.prepare("SELECT COUNT(player_id) n FROM historical_review_slots WHERE tournament_id=? AND slot=1").get(t.id).n,1);
});

test("種別の確認待ちと書かれた対戦も、勝ち上がりが決まっていれば確認メモなしでまとめて登録できる",()=>{
  const {t,event,matches}=bracket("まとめ入力",{notes:["勝者枠1。通常試合か不戦かは要確認","勝者枠4","勝者枠1"],linked:[1,2,3,4]});
  const ledger=store.getLedger(t.id,event);
  const batch=ledger.candidates.map(c=>({candidate_no:c.candidate_no,winner_slot:c.decided_winner_slot,kind:c.decided_kind}));
  const preview=store.addMatchBatch(t.id,event,{batch,preview:true},"owner");
  assert.equal(preview.add.length,3);
  assert.deepEqual(preview.hold,[]);
  const saved=store.addMatchBatch(t.id,event,{batch,batch_token:preview.batch_token,source_confirmed:true},"owner");
  assert.equal(saved.added,3);
  assert.equal(matches().length,3);
  // 勝者ではない側は、これまでどおり根拠がなければ登録しない。
  const other=bracket("反対側",{linked:[1,2,3,4]}), c=store.getLedger(other.t.id,other.event).candidates.find(x=>x.slot_a===3);
  const wrong=store.addMatchBatch(other.t.id,other.event,{batch:[{candidate_no:c.candidate_no,winner_slot:3,kind:"played"}],preview:true},"owner");
  assert.equal(wrong.add.length,0);
  assert.match(wrong.hold[0].reason,/一致しません/);
});

test("大会の一覧でも、IDを待っている勝者確定の試合数を台帳と同じ基準で数える",()=>{
  const {t,event}=bracket("一覧の件数",{linked:[1,2]});
  const row=store.identityOverview().items.find(x=>x.id===t.id).events.find(x=>x.event===event);
  const waiting=store.getLedger(t.id,event);
  const pending=new Set(waiting.slots.filter(s=>s.identity_pending).map(s=>s.slot));
  const expected=waiting.candidates.filter(c=>c.decided_winner_slot && [c.slot_a,c.slot_b].some(n=>pending.has(n))).length;
  assert.deepEqual([row.blocked,row.decided,expected],[2,2,2]);
});

test("IDがそろっている対戦を大会単位で確かめてから登録し、決められない対戦は理由を付けて残す",()=>{
  const {t,players,matches,save}=bracket("大会ごと",{linked:[1,2,3,4]});
  const other="女子シングルス", rivals=[1,2,3,4].map(n=>db.createPlayer({name:`大会ごと 別種目${n}`,team:"合成クラブ"}));
  store.seedRoster(t.id,other,rivals.map((p,i)=>({slot:i+1,name:p.name,team:p.team,player_id:p.id})),[
    {round:"準決勝",slot_a:1,slot_b:2,source:"勝者枠1。対戦票と矛盾"},
    {round:"準決勝",slot_a:3,slot_b:4,source:"勝者枠4"},
  ]);
  const count=()=>store.identityOverview().items.find(x=>x.id===t.id).events.reduce((n,e)=>n+e.registrable,0);
  assert.equal(count(),4);
  const preview=db.registerHistoricalDecided(t.id,{preview:true},"owner");
  assert.deepEqual(preview.results.map(r=>[r.event,r.round]).sort(),
    [[other,"準決勝"],["男子シングルス","決勝"],["男子シングルス","準決勝"],["男子シングルス","準決勝"]].sort());
  assert.deepEqual(preview.held.map(h=>[h.event,h.people]),[[other,[rivals[0].name,rivals[1].name]]]);
  assert.ok(preview.held[0].reason);
  assert.equal(matches().length,0);

  assert.match(db.registerHistoricalDecided(t.id,{results_token:preview.results_token},"owner").error,/もう一度確認/);
  assert.match(db.registerHistoricalDecided(t.id,{attested:true,results_token:"古い確認"},"owner").error,/もう一度確認/);
  assert.equal(matches().length,0);
  const saved=db.registerHistoricalDecided(t.id,{attested:true,results_token:preview.results_token},"owner");
  assert.ok(!saved.error,saved.error);
  assert.equal(saved.results.length,4);
  assert.equal(matches().length,4);
  assert.ok(matches().every(m=>m.review_by==="owner" && m.public_player_history===0));
  assert.equal(count(),0);
  // 同じ確認からの二重送信では増えない。
  assert.match(db.registerHistoricalDecided(t.id,{attested:true,results_token:preview.results_token},"owner").error,/もう一度確認/);
  assert.equal(matches().length,4);
  assert.equal(db.undoLastOp(t.id).match_ids.length,4);
  assert.equal(matches().filter(m=>m.status==="completed").length,0);
  assert.equal(save({slot:3,number:players[2].player_no,preview:true}).results.length,0);
});

test("選手IDが足りない対戦は、まとめて登録の対象にも確認待ちにも数えない",()=>{
  const {t,matches}=bracket("ID待ち",{linked:[1,2]});
  const preview=db.registerHistoricalDecided(t.id,{preview:true},"owner");
  assert.deepEqual([preview.results.length,preview.held.length],[1,0]);
  const saved=db.registerHistoricalDecided(t.id,{attested:true,results_token:preview.results_token},"owner");
  assert.equal(saved.results.length,1);
  assert.equal(matches().length,1);
});

test("相手を訂正して登録したあとに残った古い対戦は、件数に数えず理由を付けて残す",()=>{
  const {t,event,players}=bracket("相手の訂正",{linked:[1,2,3,4],notes:["勝者枠1","勝者枠4","勝者枠1"]});
  const run=()=>db.registerHistoricalDecided(t.id,{preview:true},"owner");
  const count=()=>store.identityOverview().items.find(x=>x.id===t.id).events[0].registrable;
  // 原本の読み直しで、準決勝は枠1対枠3、枠2対枠4だったと分かった場合。
  for(const [winner,loser] of [[1,3],[4,2]]) {
    const saved=store.addMatch(t.id,event,{winner_slot:winner,loser_slot:loser,round:"準決勝",kind:"played",evidence:"原本を再確認"},"owner");
    assert.ok(!saved.error,saved.error);
  }
  const {results,held}=run();
  assert.deepEqual(results.map(r=>[r.round,r.winner]),[["決勝",players[0].name]]);
  assert.deepEqual(held.map(h=>h.reason),Array(2).fill("この回戦は、別の相手との試合で登録済みです"));
  assert.equal(count(),1);
  assert.ok(store.getLedger(t.id,event).candidates.filter(c=>c.round==="準決勝").every(c=>c.decided_winner_slot===null));
});
