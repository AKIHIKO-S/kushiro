// 大会開催日を基準に選手の所属を更新する処理を検証する。進学、後日登録の古い試合、再出場を比較する。
"use strict";
const {test,after}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"), path=require("node:path"), os=require("node:os");
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ktta-team-"));
process.env.DB_PATH=path.join(dir,"sample.db");
const api=require("../db"), db=new (require("better-sqlite3"))(process.env.DB_PATH);
const {install,sync,scan}=require("../lib/result-affiliation");
api.getTournamentAffiliations("none","");
install(db);
after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});
const player=team=>api.createPlayer({name:"合成 選手",team}).id;
const team=id=>db.prepare("SELECT team FROM players WHERE id=?").get(id).team;
let n=0;
function result(id,date,club,attrs={}){
  const tid="sample"+(++n);
  db.prepare("INSERT INTO tournaments(id,name,date) VALUES(?,?,?)").run(tid,attrs.name||"合成杯",date);
  db.prepare(`INSERT INTO matches(id,tournament_id,event,winner_name,loser_name,winner_id,winner_team,
    historical_winner_partner_id,status,review_state,is_walkover,result_source,winner_sets,loser_sets)
    VALUES(?,?,?,'甲','乙',?,?,?,'completed',?,?,'historical_manual',3,1)`)
    .run(tid,tid,attrs.event||"男子シングルス",id,club,attrs.partner||null,attrs.state||"confirmed",attrs.walk||0);
  return tid;
}
test("旧所属の記録と進学先の初戦、後日登録の古い試合、同じ所属の再出場",()=>{
  const id=player("共栄中学校");
  result(id,"2023-05-01","共栄");
  result(id,"2024-05-03","湖陵");
  const tid=result(id,"2024-09-05","釧路湖陵高校");
  assert.equal(scan(db).changes.length,1);
  assert.equal(sync(db).updated,1);
  assert.equal(team(id),"釧路湖陵高校");
  assert.equal(api.affiliationAt(id,"2024-05-02")[0].team,"共栄中学校");
  assert.equal(api.affiliationAt(id,"2024-05-03")[0].team,"釧路湖陵高校");
  result(id,"2024-07-01","古いクラブ");
  assert.equal(sync(db).updated,0);
  assert.equal(team(id),"釧路湖陵高校");
  assert.deepEqual(db.prepare("SELECT winner_sets,loser_sets,winner_id FROM matches WHERE id=?").get(tid),
    {winner_sets:3,loser_sets:1,winner_id:id});
});
test("同日相違、開始日不明、兼籍、手動更新、棄権、未確定、未来、デモの保護",()=>{
  const a=player(""),b=player("現所属"),c=player(""),d=player(""),e=player("");
  result(a,"2025-04-02","甲");result(a,"2025-04-02","乙");
  result(b,"2025-04-02","乙");
  api.addAffiliation(c,{team:"学校"});api.addAffiliation(c,{team:"クラブ"});
  result(c,"2025-04-02","乙");
  api.savePlayerLedger(d,{team:"新所属",effective:"2025-05-01"},"test");
  result(d,"2025-05-01","乙");
  result(e,"2025-04-02","乙",{walk:1}); result(e,"2025-04-03","乙",{state:"pending"});
  result(e,"2025-04-04","乙",{name:"大会運営デモ"});
  result(e,"2027-01-01","乙");
  assert.equal(sync(db,"2026-04-01").updated,0);
  assert.equal(team(d),"新所属");
  assert.equal(sync(db,"2027-01-01").updated,1);
  assert.equal(team(e),"乙");
});
test("ダブルスは左右の所属を分離、再実行で履歴が増えない",()=>{
  const a=player(""),b=player("");
  result(a,"2025-04-01","甲 / 乙",{partner:b,event:"男子ダブルス"});
  assert.equal(sync(db).updated,2);
  assert.equal(team(a),"甲");assert.equal(team(b),"乙");
  assert.equal(sync(db,undefined,true).updated,0);
  assert.equal(api.listAffiliations(b).length,1);
});
test("別処理での更新後、監督に自動で閲覧権限を与えない",async()=>{
  const p=player("");
  result(p,"2025-03-01","合成大学");
  const {Worker}=require("node:worker_threads");
  await new Promise((resolve,reject)=>{
    const w=new Worker(require.resolve("../lib/result-affiliation"),{workerData:process.env.DB_PATH});
    w.on("error",reject);
    w.on("exit",code=>code?reject(Error(String(code))):resolve());
  });
  assert.equal(team(p),"合成大学");
  const coach=api.createCoachAccount({name:"架空監督",team:"合成大学"});
  assert.ok(coach.id);
  assert.equal(api.searchCoachPlayers(coach.id,"合成").length,0);
});
test("過去の名簿だけでは更新せず、結果へのID追加を反映。手動変更以降は表示も保護",()=>{
  const p=player("");
  const tid=result(null,"2025-02-01","旧表記");
  db.prepare(`INSERT INTO historical_review_slots(tournament_id,event,slot,name,team,player_id,verified_team)
    VALUES(?,'男子シングルス',1,'合成 選手','旧表記',?,'合成高校')`).run(tid,p);
  sync(db);
  assert.equal(team(p),"");
  db.prepare("UPDATE matches SET winner_id=? WHERE id=?").run(p,tid);
  assert.equal(sync(db).updated,1);
  assert.equal(team(p),"合成高校");
  api.savePlayerLedger(p,{team:"合成大学",effective:"2026-04-01"},"test");
  assert.equal(api.getTournamentAffiliations(p,"合成大学").display_team,undefined);
  assert.equal(api.getPlayers({showTournamentTeam:true}).find(r=>r.id===p).display_team,undefined);
});
