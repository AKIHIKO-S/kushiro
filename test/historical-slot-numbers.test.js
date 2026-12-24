// 出場枠の番号訂正を検証する。選手IDと勝敗が枠移動で別人に移らないことを確かめる。
const {test}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const os=require("node:os");
const path=require("node:path");
const Database=require("better-sqlite3");
const {correctHistoricalSlotNumbers}=require("../lib/historical-slot-numbers");

test("原本の出場枠を入れ替えても、選手ID・試合と候補の対応を保ち、確認後の変更は再確認する",()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ktta-slot-number-"));
  process.env.DB_PATH=path.join(dir,"test.db");
  const db=require("../db");
  const sql=new Database(process.env.DB_PATH);
  try {
    const tid=db.createTournament({name:"検証大会",date:"2026-12-08"}).id;
    const people=["検証 甲","検証 乙"].map(name=>db.createPlayer({name,team:"合成所属"}));
    const [first,second]=people;
    const event="女子シングルス";
    const roster=people.map((p,i)=>({slot:i+1,name:p.name,team:p.team,player_id:p.id}));
    const store=require("../historical-review").createHistoricalReviewStore(null,sql);
    assert.ok(!store.seedRoster(tid,event,roster,[{round:"決勝",slot_a:1,slot_b:2,source:"原本の勝者枠1。"}]).error);
    assert.ok(!store.seedRoster(tid,"別種目",roster).error);
    const written=store.addMatch(tid,event,{round:"決勝",winner_slot:1,loser_slot:2,kind:"played",
      winner_sets:3,loser_sets:1,evidence:"テスト原本"},"owner");
    assert.ok(written.id,written.error);
    const apply=data=>correctHistoricalSlotNumbers(sql,store,tid,event,{from:1,to:2,...data});
    const preview=apply({preview:true});
    assert.equal(preview.changes.length,2);
    assert.equal(preview.matches,1);
    assert.equal(preview.candidates,1);
    assert.match(apply({token:preview.token}).error,/もう一度/);
    sql.prepare("UPDATE historical_review_candidates SET source=? WHERE tournament_id=?").run("枠1が進出。追記あり。",tid);
    assert.match(apply({token:preview.token,attested:true}).error,/もう一度/);
    const result=apply({token:apply({preview:true}).token,attested:true});
    assert.deepEqual(result.ledger.slots.map(s=>[s.slot,s.player_id]),[[1,second.id],[2,first.id]]);
    assert.deepEqual(result.ledger.matches.map(m=>[m.id,m.winner_slot,m.loser_slot,m.winner_sets,m.loser_sets]),[[written.id,2,1,3,1]]);
    assert.deepEqual(store.getLedger(tid,"別種目").slots.map(s=>s.player_id),[first.id,second.id]);
    const c=sql.prepare("SELECT slot_a,slot_b,source FROM historical_review_candidates WHERE tournament_id=?").get(tid);
    assert.deepEqual([c.slot_a,c.slot_b],[2,1]);
    assert.match(c.source,/枠1が進出。追記あり。/);
    assert.deepEqual(sql.pragma("foreign_key_check"),[]);
    const moveToFree=data=>correctHistoricalSlotNumbers(sql,store,tid,event,{from:1,to:10,...data});
    assert.equal(moveToFree({preview:true}).changes.length,1);
    assert.ok(!moveToFree({token:moveToFree({preview:true}).token,attested:true}).error);
    assert.deepEqual(store.getLedger(tid,event).slots.map(s=>[s.slot,s.player_id]),[[2,first.id],[10,second.id]]);
  } finally {sql.close();fs.rmSync(dir,{recursive:true,force:true});}
});
