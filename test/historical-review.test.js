const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-historical-"));
process.env.DB_PATH = path.join(dir, "test.db");
const db = require("../db");
const { summarizeEntries } = require("../lib/entry-summary");
const Database = require("better-sqlite3");
const sql = new Database(process.env.DB_PATH);
sql.prepare("INSERT INTO tournaments(id,name,date) VALUES('test-cup','テスト大会','2026-09-01')").run();
const { createHistoricalReviewStore } = require("../historical-review");
const store = createHistoricalReviewStore(process.env.DB_PATH);
after(() => { store.close(); sql.close(); fs.rmSync(dir, { recursive:true, force:true }); });

test("誤照合した出場枠を確認後に訂正し、同種目の全回戦だけへ反映する",()=>{
  const t=db.createTournament({name:"ID訂正の合成大会"}),event="男子ダブルスID訂正";
  const [wrong,right,partner,b,bp,c,cp]=Array.from({length:7},(_,i)=>db.createPlayer({name:`合成照合 ${i}`,team:"合成所属"}));
  store.seedRoster(t.id,event,[
    {slot:1,name:right.name,team:right.team,partner_name:partner.name,partner_team:partner.team,player_id:wrong.id,partner_player_id:partner.id},
    {slot:2,name:b.name,team:b.team,partner_name:bp.name,partner_team:bp.team,player_id:b.id,partner_player_id:bp.id},
    {slot:3,name:c.name,team:c.team,partner_name:cp.name,partner_team:cp.team,player_id:c.id,partner_player_id:cp.id},
  ]);
  for(const [round,loser_slot] of [["準決勝",2],["決勝",3]]) {
    const result=store.addMatch(t.id,event,{round,winner_slot:1,loser_slot,kind:"played",winner_sets:3,loser_sets:1,evidence:"合成原本確認"},"test");
    assert.ok(!result.error,result.error);
  }
  const rows=()=>sql.prepare("SELECT * FROM matches WHERE tournament_id=? ORDER BY id").all(t.id);
  const entries=()=>sql.prepare("SELECT * FROM entrants WHERE tournament_id=?").all(t.id);
  const before=rows(),beforeEntries=entries();
  const data={slot:1,number:right.player_no,partner_number:partner.player_no,replace_identity:true};
  assert.match(store.setIdentity(t.id,event,{...data,replace_identity:false},"owner").error,/別人/);
  assert.match(store.setIdentity(t.id,event,data,"owner").error,/もう一度/);
  assert.match(store.setIdentity(t.id,event,{...data,number:b.player_no,preview:true},"owner").error,/相手側/);
  const preview=store.setIdentity(t.id,event,{...data,preview:true},"owner");
  assert.equal(preview.matches,2);
  assert.equal(preview.before.first.player_no,wrong.player_no);
  assert.deepEqual(rows(),before);
  const stale={...data,attested:true,identity_token:preview.identity_token};
  sql.prepare("UPDATE matches SET review_note='別の確認' WHERE id=?").run(before[0].id);
  assert.match(store.setIdentity(t.id,event,stale,"owner").error,/もう一度/);
  sql.prepare("UPDATE matches SET review_note=? WHERE id=?").run(before[0].review_note,before[0].id);
  const saved=store.setIdentity(t.id,event,stale,"owner");
  assert.ok(!saved.error,saved.error);
  assert.equal(saved.slots[0].number,right.player_no);
  assert.deepEqual(rows(),before.map(m=>({...m,winner_id:right.id,player1_id:m.player1_id===wrong.id?right.id:m.player1_id,
    player2_id:m.player2_id===wrong.id?right.id:m.player2_id})));
  assert.deepEqual(entries(),beforeEntries);
  assert.ok(!db.getPlayer(wrong.id).matches.some(m=>m.tournament_id===t.id));
  assert.equal(db.getPlayer(right.id).matches.filter(m=>m.tournament_id===t.id).length,2);
});

test("登録済みシングルスのIDだけを訂正し、勝敗・得点・公開設定を保持して取り消せる",()=>{
  const t=db.createTournament({name:"1試合ID訂正の合成大会"}),event="女子シングルス";
  const [wrong,right,other]=["合成誤照合","合成本人","合成対戦者"].map(name=>db.createPlayer({name}));
  const id="identity-only-single";
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_id,loser_id,
    winner_name,loser_name,player1_id,player1_name,player2_id,player2_name,winner_sets,loser_sets,sets_json,public_player_history)
    VALUES(?,?,?,'決勝',7,'completed','historical_pdf',?,?,?,?,?,?,?,?,3,1,'[[11,8],[11,4],[8,11],[11,9]]',1)`)
    .run(id,t.id,event,wrong.id,other.id,right.name,other.name,wrong.id,right.name,other.id,other.name);
  const row=()=>sql.prepare("SELECT * FROM matches WHERE id=?").get(id),before=row();
  const data={match_identity:{winner:[right.player_no],loser:[other.player_no]},replace_identity:true};
  const save=options=>db.historicalReviewStore().saveMatchIdentity(t.id,event,id,{...data,...options},"owner",db.recordOp);
  assert.match(save({replace_identity:false,preview:true}).error,/訂正/);
  const preview=save({preview:true});assert.ok(!preview.error,preview.error);assert.deepEqual(row(),before);
  assert.match(save({attested:true,token:"stale"}).error,/確認/);
  const saved=save({attested:true,token:preview.token,winner_side:"loser",games:[5,0],public_player_history:0});
  assert.equal(saved.linked_players,2);
  const {review_by,review_at,...actual}=row();
  const {review_by:oldBy,review_at:oldAt,...original}=before;
  assert.deepEqual(actual,{...original,winner_id:right.id,player1_id:right.id,historical_identity_corrected:1});
  assert.equal(db.undoLastOp(t.id).action,"historical_match_link");
  assert.deepEqual(row(),before);
});

test("3回戦から勝ち上がった選手とスーパーシードの対戦を独立して登録する", () => {
  const tid = db.createTournament({name:"スーパーシード検証大会",date:"2026-09-01"}).id;
  const event = "女子シングルス";
  const players = ["架空 甲", "架空 乙", "架空 丙", "架空 丁"].map(name => db.createPlayer({name,team:"架空卓球部"}));
  const slots = players.map((p,i) => ({slot:i+1,name:p.name,team:p.team,player_id:p.id}));
  const seeded = store.seedRoster(tid,event,slots,[
    {round:"スーパーシード戦",slot_a:1,slot_b:2,source:"原本で確認した合流点"},
  ]);
  assert.equal(seeded.error, undefined);
  const add = (round,winner_slot,loser_slot) => store.addMatch(tid,event,{round,winner_slot,loser_slot,
    kind:"played",evidence:"原本確認"},"test");
  assert.equal(add("3回戦",2,3).error, undefined);
  assert.equal(add("スーパーシード戦",1,2).error, undefined);
  assert.match(add("4回戦",2,4).error,/前の回戦で敗退/);
  assert.equal(add("4回戦",1,4).error, undefined);
  const ledger = store.getLedger(tid,event);
  const start = ledger.round_options.indexOf("3回戦");
  assert.deepEqual(ledger.round_options.slice(start,start+3),["3回戦","スーパーシード戦","4回戦"]);
  assert.deepEqual(ledger.matches.map(m=>[m.round,m.round_order,m.winner_slot,m.loser_slot]),
    [["3回戦",3,2,3],["スーパーシード戦",3.5,1,2],["4回戦",4,1,4]]);
  assert.equal(ledger.candidates.length,0);
  assert.deepEqual(ledger.issues,[]);
});

test("5回戦を4回戦と準々決勝の間に保存し、5回戦で敗退した選手はその後の勝者にできない", () => {
  const tid = db.createTournament({name:"5回戦検証大会",date:"2026-09-02"}).id;
  const event = "男子シングルス";
  const slots = ["架空 一", "架空 二", "架空 三", "架空 四"]
    .map((name,i) => ({slot:i+1,name,team:"架空卓球部",player_id:db.createPlayer({name,team:"架空卓球部"}).id}));
  const cards = [["4回戦",1,2],["5回戦",1,3],["準々決勝",1,4]]
    .map(([round,slot_a,slot_b]) => ({round,slot_a,slot_b,source:"原本確認"}));
  assert.equal(store.seedRoster(tid,event,slots,cards).error,undefined);
  const add = (round,winner_slot,loser_slot) => store.addMatch(tid,event,
    {round,winner_slot,loser_slot,kind:"played",winner_sets:3,loser_sets:1,evidence:"原本確認"},"test");
  assert.equal(add("4回戦",1,2).error,undefined);
  assert.equal(add("5回戦",1,3).error,undefined);
  assert.match(add("準々決勝",3,4).error,/前の回戦で敗退/);
  assert.equal(add("準々決勝",1,4).error,undefined);
  const ledger=store.getLedger(tid,event);
  const start=ledger.round_options.indexOf("4回戦");
  assert.deepEqual(ledger.round_options.slice(start,start+3),["4回戦","5回戦","準々決勝"]);
  assert.deepEqual(ledger.matches.map(m=>[m.round,m.round_order]),[["4回戦",4],["5回戦",4.5],["準々決勝",5]]);
  assert.deepEqual(ledger.issues,[]);
});

const roster = [
  {slot:1,name:"選手甲",team:"団体甲"}, {slot:2,name:"選手乙",team:"団体乙"},
  {slot:3,name:"選手丙",team:"団体丙"}, {slot:4,name:"選手丁",team:"団体丁"},
];
const withIds = list => list.map(row=>({...row,player_id:db.createPlayer({name:row.name,team:row.team}).id}));

test("大会内の照合は1人ずつ、別種目・登録済み対戦・出場枠へ反映し、別所属と公開途中の試合を保留する",()=>{
  const tid=db.createTournament({name:"一括照合の検証",date:"2026-09-01"}).id;
  const other=db.createTournament({name:"別大会"}).id;
  const [p,mate,c,d]=["帯広 一郎","浦幌 次郎","広尾 三郎","様似 四郎"].map(name=>db.createPlayer({name,team:"架空クラブ"}));
  const entry=db.createPlayer({name:"帯広 一郎",team:"別の架空団体"});
  const singles="男子シングルス", doubles="混合ダブルス";
  assert.ok(!store.seedRoster(tid,singles,[{slot:1,name:p.name,team:p.team,player_id:p.id},{slot:2,name:c.name,team:c.team,player_id:c.id}]).error);
  assert.ok(!store.seedRoster(tid,doubles,[{slot:1,name:mate.name,team:"相方所属",partner_name:p.name,partner_team:p.team},
    {slot:2,name:c.name,team:c.team,partner_name:d.name,partner_team:d.team}]).error);
  const add=sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,
    winner_team,loser_team,winner_id,loser_id,historical_winner_partner_name,historical_loser_partner_name,
    historical_loser_partner_id,public_player_history,winner_sets,loser_sets,player1_name,player2_name)
    VALUES(?,?,?,'1回戦',1,'completed','historical_pdf',?,?,?,?,?,?,?,?,?,?,3,1,?,?)`);
  const single=(id,t,event,team,winnerId=null,pub=0,opponentId=c.id)=>add.run(id,t,event,p.name,c.name,team,c.team,winnerId,opponentId,"","",null,pub,p.name,c.name);
  single("bulk-single",tid,singles,p.team);
  single("bulk-next",tid,singles,p.team);
  sql.prepare("UPDATE matches SET round='2回戦' WHERE id='bulk-next'").run();
  add.run("bulk-double",tid,doubles,mate.name,c.name,"相方所属 / 架空クラブ",c.team,null,c.id,p.name,d.name,d.id,0,mate.name,c.name);
  single("bulk-public-incomplete",tid,"男子シングルスC",p.team,null,1,null);
  single("bulk-different-team",tid,"男子シングルスB",entry.team,entry.id);
  single("bulk-foreign-tournament",other,singles,p.team);
  single("bulk-live-league",tid,"個人リーグ",p.team);
  single("bulk-conflicting-id",tid,"年代別",p.team,entry.id);
  single("bulk-conflicting-id-sibling",tid,"年代別",p.team);
  const bulk={event:singles,slot:1,bulk_identity:{index:0,number:p.player_no}};
  const run=data=>db.historicalReviewStore().bulkIdentity(tid,singles,null,{...bulk,...data},"test-owner",db.recordOp);
  const initial=run({preview:true});
  assert.equal(initial.matches,3);
  assert.equal(initial.slots,1);
  assert.equal(initial.events.find(e=>e.event==="年代別").skipped,2);
  assert.equal(db.getPlayer(p.id).matches.length,0);
  assert.match(run({token:initial.token}).error,/もう一度/);
  sql.prepare("UPDATE matches SET winner_sets=4 WHERE id='bulk-next'").run();
  assert.match(run({token:initial.token,attested:true}).error,/もう一度/);
  const fresh=run({preview:true});
  const saved=run({token:fresh.token,attested:true});
  assert.equal(saved.matches,3);
  assert.equal(store.getLedger(tid,doubles).summary.identity_matches,1);
  assert.equal(store.getLedger(tid,doubles).slots[0].partner_player_id,p.id);
  const archive=sql.prepare("SELECT * FROM matches WHERE id=?");
  assert.equal(archive.get("bulk-single").player1_id,p.id);
  assert.equal(archive.get("bulk-next").winner_sets,4);
  assert.equal(archive.get("bulk-double").historical_winner_partner_id,p.id);
  assert.equal(archive.get("bulk-double").winner_id,null);
  assert.equal(archive.get("bulk-public-incomplete").winner_id,null);
  assert.equal(archive.get("bulk-foreign-tournament").winner_id,null);
  assert.equal(archive.get("bulk-live-league").winner_id,null);
  assert.equal(archive.get("bulk-different-team").winner_id,entry.id);
  assert.equal(archive.get("bulk-conflicting-id-sibling").winner_id,null);
  assert.deepEqual(new Set(db.getPlayer(p.id).matches.map(m=>m.id)),new Set(["bulk-single","bulk-next","bulk-double"]));
  assert.equal(run({preview:true}).matches,0);
  assert.equal(db.undoLastOp(tid).action,"historical_identity_bulk");
  assert.equal(archive.get("bulk-double").historical_winner_partner_id,null);
  assert.equal(store.getLedger(tid,doubles).slots[0].partner_player_id,null);
});

test("原本PDFでペアを連結した登録済み対戦も、出場者を書き換えずに相方のIDだけを付けられる",()=>{
  const tid=db.createTournament({name:"PDFペア照合",date:"2026-08-01"}).id;
  const event="男子ダブルス Aブロック";
  const [a,b,c,d]=["倉本 光","川中 誠","長岡 正","原田 実"].map((name,i)=>db.createPlayer({name,team:"架空クラブ"+i}));
  const ent=sql.prepare(`INSERT INTO entrants (id,tournament_id,event,name,team,partner_name,partner_team,is_doubles,player_id,partner_player_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`);
  ent.run("bulk-ent-a",tid,event,a.name,a.team,b.name,b.team,a.id,null);
  ent.run("bulk-ent-b",tid,event,c.name,c.team,d.name,d.team,c.id,d.id);
  const aLabel=a.name+"・"+b.name,bLabel=c.name+"・"+d.name;
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,status,result_source,winner_name,loser_name,winner_team,loser_team,
    winner_id,loser_id,historical_loser_partner_id,player1_name,player2_name,player1_entrant_id,player2_entrant_id,winner_entrant_id,
    winner_sets,loser_sets,player1_id,player2_id)
    VALUES ('bulk-pdf-pair',?,?,'completed','historical_pdf',?,?,?,?,?,?,?,?,?,?,?,?,3,1,?,?)`)
    .run(tid,event,aLabel,bLabel,a.team+" / "+b.team,c.team+" / "+d.team,a.id,c.id,d.id,bLabel,aLabel,"bulk-ent-b","bulk-ent-a","bulk-ent-a",c.id,a.id);
  assert.equal(store.getLedger(tid,event).matches[0].identity_bulk,true);
  const old=store.getMatchReview(tid,event,"bulk-pdf-pair");
  assert.equal(old.bulk_only,true);
  assert.equal(old.sides.winner[1].team,b.team);
  const payload={bulk_identity:{side:"winner",index:1,number:b.player_no}};
  const run=data=>store.bulkIdentity(tid,event,"bulk-pdf-pair",{...payload,...data},"test-owner");
  const preview=run({preview:true});
  assert.equal(preview.matches,1);
  assert.equal(run({token:preview.token,attested:true}).ledger.summary.identity_matches,0);
  const row=sql.prepare("SELECT * FROM matches WHERE id='bulk-pdf-pair'").get();
  assert.equal(row.historical_winner_partner_name,b.name);
  assert.equal(row.historical_winner_partner_id,b.id);
  assert.equal(row.winner_name,aLabel);
  assert.equal(row.winner_sets,3);
  assert.equal(row.player1_id,c.id);
  assert.equal(sql.prepare("SELECT partner_player_id FROM entrants WHERE id='bulk-ent-a'").get().partner_player_id,null);
});

test("出場枠台帳がなくても、登録済みダブルスの4人を元の勝敗と公開状態を変えずに照合できる",()=>{
  const event="検証ダブルス未照合";
  const people=["照合甲","照合乙","照合丙","照合丁"].map(name=>db.createPlayer({name,team:"架空クラブ"}));
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,
    winner_team,loser_team,historical_winner_partner_name,historical_loser_partner_name,public_player_history,winner_sets,loser_sets)
    VALUES('saved-no-roster','test-cup',?,'決勝',7,'completed','historical_pdf',?,?,'架空クラブ','架空クラブ',?,?,1,3,1)`)
    .run(event,people[0].name,people[2].name,people[1].name,people[3].name);
  assert.equal(store.getLedger("test-cup",event).has_roster,false);
  const role=number=>({number});
  const data={winner_side:"winner",sides:{winner:people.slice(0,2).map(p=>role(p.player_no)),loser:people.slice(2).map(p=>role(p.player_no))}};
  assert.ok(store.getMatchReview("test-cup",event,"saved-no-roster").sides.loser);
  assert.match(store.saveMatchReview("other",event,"saved-no-roster",data,"owner").error,/照合・訂正できる/);
  const preview=store.saveMatchReview("test-cup",event,"saved-no-roster",{...data,preview:true},"owner");
  assert.equal(preview.outcome,false);
  assert.equal(db.getPlayer(people[1].id).matches.length,0);
  const out=store.saveMatchReview("test-cup",event,"saved-no-roster",{...data,token:preview.token,attested:true},"owner");
  assert.equal(out.hold_count,0);
  for(const p of people)assert.equal(db.getPlayer(p.id).matches.find(m=>m.id==="saved-no-roster").public_player_history,1);
  assert.equal(out.ledger.matches[0].winner_sets,3);
  assert.equal(out.ledger.matches[0].winner_id,people[0].id);
  assert.match(store.saveMatchReview("test-cup",event,"saved-no-roster",{...data,preview:true},"owner").error,/変更する選手ID/);
});

test("原本出場枠のある登録済みダブルスを4人同時に照合し、一括照合の判定・勝敗・公開状態は変えない",()=>{
  const t=db.createTournament({name:"個別照合の検証大会",date:"2026-07-25"});
  const event="男子ダブルス";
  const people=["合成 実甲","合成 実乙","合成 実丙","合成 実丁"]
    .map((name,i)=>db.createPlayer({name,team:i===3?"現所属":"原本所属"}));
  const [w,wp,l,lp]=people;
  const insert=sql.prepare(`INSERT INTO entrants(id,tournament_id,event,bracket_number,name,team,partner_name,partner_team,
    player_id,partner_player_id,is_doubles) VALUES(?,?,?, ?,?,'原本所属',?,'原本所属',?,?,1)`);
  insert.run("identity-only-w",t.id,event,32,w.name,wp.name,w.id,null);
  insert.run("identity-only-l",t.id,event,44,l.name,lp.name,null,null);
  const win=w.name+"・"+wp.name,lose=l.name+"・"+lp.name;
  const id="identity-only-match";
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,
    winner_team,loser_team,player1_name,player2_name,player1_entrant_id,player2_entrant_id,winner_entrant_id,
    winner_sets,loser_sets,sets_json,public_player_history)
    VALUES(?,?,?,'1回戦',1,'completed','historical_pdf',?,?,'原本所属','原本所属',?,?,
      'identity-only-l','identity-only-w','identity-only-w',3,0,'[[7,11],[8,11],[9,11]]',1)`)
    .run(id,t.id,event,win,lose,lose,win);
  const row=()=>sql.prepare("SELECT * FROM matches WHERE id=?").get(id);
  const original=row();
  const entrants=()=>sql.prepare("SELECT * FROM entrants WHERE tournament_id=? ORDER BY id").all(t.id);
  const beforeEntrants=entrants();
  assert.equal(store.getMatchReview(t.id,event,id).match_identity,true);
  const bulk=(side,index,number)=>store.bulkIdentity(t.id,event,id,{bulk_identity:{side,index,number},preview:true},"owner");
  assert.equal(bulk("winner",1,wp.player_no).matches,0,"他にID未照合のある公開戦績は一括保存しない");
  assert.match(bulk("loser",1,lp.player_no).error,/所属が選手DBと一致しません/);
  const fields={winner:[w.player_no,wp.player_no],loser:[l.player_no,lp.player_no]};
  const run=(match_identity,options={})=>db.historicalReviewStore().saveMatchIdentity(t.id,event,id,
    {match_identity,...options},"owner",db.recordOp);
  assert.match(run({...fields,loser:[l.player_no]},{preview:true}).error,/4人/);
  assert.match(run({...fields,winner:[lp.player_no,wp.player_no]},{preview:true}).error,/照合済み/);
  assert.match(run({...fields,loser:[l.player_no,wp.player_no]},{preview:true}).error,/同じ選手ID/);
  const preview=run(fields,{preview:true});
  assert.equal(preview.after.loser.players[1].current_team,"現所属");
  assert.equal(preview.after.winner.slot,32);
  assert.deepEqual(row(),original);
  assert.match(run(fields,{token:preview.token,attested:false}).error,/確認/);
  assert.match(run(fields,{token:"stale",attested:true}).error,/確認/);
  const saved=run(fields,{token:preview.token,attested:true,winner_side:"loser",games:[5,4],public_player_history:0});
  assert.equal(saved.linked_players,4);
  const {review_at,review_by,...result}=row();
  const {review_at:oldAt,review_by:oldBy,...before}=original;
  assert.deepEqual(result,{...before,winner_id:w.id,loser_id:l.id,player1_id:l.id,player2_id:w.id,
    historical_winner_partner_id:wp.id,historical_loser_partner_id:lp.id});
  assert.deepEqual(entrants(),beforeEntrants);
  assert.ok(people.every(p=>db.getPlayer(p.id).matches.some(m=>m.id===id && m.public_player_history===1)));
  assert.match(run(fields,{token:preview.token,attested:true}).error,/照合済み/);
  const replacement=db.createPlayer({name:"合成再照合者",team:w.team});
  const correctedFields={...fields,winner:[replacement.player_no,wp.player_no]};
  const correction=run(correctedFields,{replace_identity:true,preview:true});
  assert.ok(!correction.error,correction.error);
  assert.equal(run(correctedFields,{replace_identity:true,attested:true,token:correction.token}).linked_players,4);
  assert.equal(store.getMatchReview(t.id,event,id).sides.winner[0].number,replacement.player_no,"訂正後も再び照合画面を開ける");
  assert.deepEqual(entrants(),beforeEntrants,"申込側のIDは変更しない");
  assert.equal(db.undoLastOp(t.id).action,"historical_match_link");
  assert.equal(db.undoLastOp(t.id).action,"historical_match_link");
  assert.deepEqual(row(),original);
});

test("勝者訂正は確認した関連回戦だけを保留し、再確認から戻せる",()=>{
  const event="検証シングルス勝ち上がり訂正";
  const [a,b,c,d,e]=["架空甲","架空乙","架空丙","架空丁","架空戊"].map(name=>db.createPlayer({name,team:"検証所属"}));
  const insert=sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,
    winner_id,loser_id,winner_team,loser_team,winner_sets,loser_sets,public_player_history)
    VALUES(?,'test-cup',?,?,?,'completed','historical_pdf',?,?,?,?,'検証所属','検証所属',3,0,1)`);
  insert.run("incorrect",event,"準決勝",6,a.name,b.name,a.id,b.id);
  insert.run("later",event,"決勝",7,a.name,c.name,a.id,c.id);
  insert.run("other-pair",event,"1回戦",1,d.name,e.name,d.id,e.id);
  const data={winner_side:"loser",sides:{}};
  const preview=store.saveMatchReview("test-cup",event,"incorrect",{...data,preview:true},"owner");
  assert.equal(preview.winner,b.name);
  assert.deepEqual(preview.holds.map(r=>r.round),["決勝"]);
  assert.equal(preview.games,null);
  assert.match(store.saveMatchReview("test-cup",event,"incorrect",{...data,token:preview.token,attested:true},"owner").error,/確認/);
  const saved=store.saveMatchReview("test-cup",event,"incorrect",{...data,token:preview.token,attested:true,accept_holds:true},"owner");
  assert.equal(saved.hold_count,1);
  assert.deepEqual(saved.ledger.recheck.map(x=>x.id),["later"]);
  const corrected=saved.ledger.matches.find(m=>m.id==="incorrect");
  assert.equal(corrected.winner_id,b.id);
  assert.equal(corrected.winner_sets,0);
  assert.equal(sql.prepare("SELECT public_player_history FROM matches WHERE id='incorrect'").get().public_player_history,0);
  assert.equal(sql.prepare("SELECT public_player_history FROM matches WHERE id='other-pair'").get().public_player_history,1);
  const data2={winner_side:"loser",kind:"played",sides:{winner:[{number:b.player_no,replace:true,team:"検証所属"}]},games:[3,1]};
  assert.match(store.saveMatchReview("test-cup",event,"later",{...data2,kind:undefined,preview:true},"owner").error,/種別/);
  const replay=store.saveMatchReview("test-cup",event,"later",{...data2,preview:true},"owner");
  assert.equal(replay.winner,c.name);
  assert.deepEqual(replay.holds,[]);
  assert.equal(store.saveMatchReview("test-cup",event,"later",{...data2,token:replay.token,attested:true},"owner").ledger.recheck.length,0);
  assert.equal(db.getPlayer(b.id).matches.filter(m=>m.event===event).length,2);
});

test("回戦だけの訂正は旧PDFの勝敗・得点・公開状態を保ち、種目全体の回戦も更新する",()=>{
  const t=db.createTournament({name:"回戦訂正の検証"});
  const event="検証シングルス Aブロック";
  const [a,b]=withIds(roster.slice(0,2));
  const run=data=>db.saveHistoricalMatchReview(t.id,event,"round-only",{winner_side:"winner",...data},"owner");
  const read=()=>sql.prepare("SELECT * FROM matches WHERE id='round-only'").get();
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,
    winner_team,loser_team,loser_id,player1_name,player2_name,winner_sets,loser_sets,sets_json,public_player_history)
    VALUES('round-only',?,?,'準決勝',2,'completed','historical_pdf',?,?,?,?,?,?,?,3,0,'[[4,11],[5,11],[6,11]]',1)`)
    .run(t.id,event,a.name,b.name,a.team,b.team,b.player_id,b.name,a.name);
  assert.ok(!store.seedRoster(t.id,event,[a,b]).error);
  assert.ok(!store.seedRoster(t.id,"検証シングルス Bブロック",withIds(roster.slice(2))).error);
  const before=read();
  assert.equal(before.historical_round,"準々決勝");
  assert.match(run({round:"未定義",preview:true}).error,/回戦/);
  const preview=run({round:"決勝",preview:true});
  assert.equal(preview.before.round_label,"準々決勝");
  assert.equal(preview.after.round_label,"準決勝");
  assert.deepEqual(preview.before.games,[3,0]);
  assert.deepEqual(preview.after.games,[3,0]);
  assert.equal(preview.before.winner.slot,1);
  assert.equal(preview.after.loser.slot,2);
  assert.equal(preview.clears_points,false);
  assert.deepEqual(read(),before);
  assert.match(run({round:"決勝",token:preview.token}).error,/確認/);
  assert.equal(run({round:"決勝",token:preview.token,attested:true}).hold_count,0);
  const corrected=read();
  assert.deepEqual([corrected.round,corrected.round_order,corrected.historical_event,corrected.historical_round,corrected.historical_round_order],
    ["決勝",7,"検証シングルス","準決勝",7]);
  for(const field of ["winner_id","loser_id","player1_name","player2_name","sets_json","winner_sets","loser_sets","public_player_history"]) {
    assert.equal(corrected[field],before[field],field);
  }
  assert.equal(db.undoLastOp(t.id).action,"historical_match_correct");
  assert.deepEqual(read(),before);
});

test("ゲーム数だけを訂正すると古い各ゲームの得点だけを取り消し、変更後の版を再確認する",()=>{
  const event="検証スコア訂正";
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,
    winner_sets,loser_sets,sets_json,review_state,public_player_history,historical_advancement_from)
    VALUES('games-only','test-cup',?,'4回戦',2,'completed','historical_pdf','選手甲','選手乙',
    3,0,'[[11,4],[11,5],[11,6]]','confirmed',1,'archived-source')`).run(event);
  const read=()=>sql.prepare("SELECT * FROM matches WHERE id='games-only'").get();
  const run=data=>store.saveMatchReview("test-cup",event,"games-only",{winner_side:"winner",...data},"owner");
  for(const games of [[2,2],[3],[3,1.5],[10,0],["3",1]]) assert.match(run({games,preview:true}).error,/ゲーム数/);
  const preview=run({games:[3,1],preview:true});
  assert.deepEqual(preview.before.games,[3,0]);
  assert.deepEqual(preview.after.games,[3,1]);
  assert.equal(preview.clears_points,true);
  assert.deepEqual(preview.holds,[]);
  assert.equal(read().loser_sets,0);
  sql.prepare("UPDATE matches SET review_note='原本再照合' WHERE id='games-only'").run();
  assert.match(run({games:[3,1],token:preview.token,attested:true}).error,/確認/);
  const fresh=run({games:[3,1],preview:true});
  assert.equal(run({games:[3,1],token:fresh.token,attested:true}).hold_count,0);
  const row=read();
  assert.deepEqual([row.winner_sets,row.loser_sets,row.sets_json],[3,1,"[]"]);
  assert.deepEqual([row.round,row.round_order,row.winner_name,row.loser_name,row.public_player_history,row.historical_advancement_from],
    ["4回戦",2,"選手甲","選手乙",1,"archived-source"]);
  sql.prepare("UPDATE matches SET is_walkover=1 WHERE id='games-only'").run();
  assert.match(run({games:[3,2],preview:true}).error,/ゲーム数/);
});

test("登録済み試合の訂正で不戦勝と不戦敗を保存し、同じ勝者の勝ち上がりを保つ",()=>{
  const tid=db.createTournament({name:"不戦訂正の検証大会",date:"2026-09-01"}).id;
  const event="女子シングルス";
  const players=["架空 甲","架空 乙","架空 丙"].map(name=>db.createPlayer({name,team:"架空クラブ"}));
  assert.equal(store.seedRoster(tid,event,players.map((p,i)=>({slot:i+1,name:p.name,team:p.team,player_id:p.id}))).error,undefined);
  const add=(round,winner_slot,loser_slot)=>store.addMatch(tid,event,
    {round,winner_slot,loser_slot,kind:"played",winner_sets:3,loser_sets:0,evidence:"原本確認"},"owner");
  const first=add("1回戦",1,2),next=add("2回戦",1,3);
  assert.ok(first.id && next.id);
  sql.prepare("UPDATE matches SET sets_json=?,live_sets_json=?,public_player_history=1 WHERE id=?")
    .run("[[11,4],[11,5],[11,6]]","[[11,4],[11,5],[11,6]]",first.id);
  const read=()=>sql.prepare("SELECT * FROM matches WHERE id=?").get(first.id);
  const run=(data)=>store.saveMatchReview(tid,event,first.id,{winner_side:"winner",...data},"owner",db.recordOp);
  assert.match(run({kind:"invalid",preview:true}).error,/種別/);
  assert.match(run({kind:"walkover",games:[3,0],preview:true}).error,/ゲーム数/);
  assert.match(run({kind:"walkover",preview:true}).error,/棄権・不戦勝の記載/);
  const evidence="原本p.1。枠2は棄権。";
  const preview=run({kind:"walkover",evidence,preview:true});
  assert.equal(preview.before.walkover,false);
  assert.equal(preview.after.walkover,true);
  assert.equal(preview.clears_games,true);
  assert.equal(preview.clears_points,true);
  assert.deepEqual(preview.holds,[]);
  assert.equal(read().is_walkover,0);
  assert.equal(run({kind:"walkover",evidence,token:preview.token,attested:true}).hold_count,0);
  const row=read();
  assert.deepEqual([row.is_walkover,row.winner_id,row.loser_id,row.winner_sets,row.loser_sets,row.sets_json,row.live_sets_json,row.public_player_history],
    [1,players[0].id,players[1].id,0,0,"[]","",0]);
  assert.equal(store.getLedger(tid,event).matches.find(m=>m.id===next.id).status,"completed");
  const played=run({kind:"played",games:[3,2],preview:true});
  assert.deepEqual([played.before.walkover,played.after.walkover,played.after.games],[true,false,[3,2]]);
  assert.equal(run({kind:"played",games:[3,2],token:played.token,attested:true}).hold_count,0);
  assert.deepEqual([read().is_walkover,read().winner_sets,read().loser_sets],[0,3,2]);
  const flipEvidence="原本p.1。枠1は棄権。";
  const flip=run({kind:"walkover",evidence:flipEvidence,winner_side:"loser",preview:true});
  assert.equal(flip.after.winner.slot,2);
  assert.equal(flip.after.loser.slot,1);
  assert.equal(flip.holds.length,1);
  assert.match(run({kind:"walkover",winner_side:"loser",token:flip.token,attested:true}).error,/確認/);
  const saved=run({kind:"walkover",evidence:flipEvidence,winner_side:"loser",token:flip.token,attested:true,accept_holds:true});
  assert.equal(saved.hold_count,1);
  assert.deepEqual([read().is_walkover,read().winner_id,read().loser_id],[1,players[1].id,players[0].id]);
});

test("両側の原本出場枠を明示してダブルスを訂正し、当時の氏名・所属と選手番号を確認できる",()=>{
  const event="検証ダブルス原本枠";
  const entries=roster.map((s,i)=>{
    const p=db.createPlayer({name:`登録選手 ${i+1}`,team:"現在の所属"});
    const mate=db.createPlayer({name:`登録相方 ${i+1}`,team:"現在の相方所属"});
    return {...s,player_id:p.id,partner_name:`原本相方 ${i+1}`,partner_team:"当時の相方所属",
      partner_player_id:mate.id,numbers:[p.player_no,mate.player_no]};
  });
  store.seedRoster("test-cup",event,[...entries,{slot:6,name:"未照合枠",team:"旧所属"}]);
  const added=store.addMatch("test-cup",event,{winner_slot:1,loser_slot:2,round:"準決勝",
    kind:"played",winner_sets:3,loser_sets:1,evidence:"合成原本"},"owner");
  assert.ok(added.id,added.error);
  const run=data=>store.saveMatchReview("test-cup",event,added.id,{winner_side:"winner",...data},"owner");
  const info=store.getMatchReview("test-cup",event,added.id);
  assert.deepEqual(info.current_slots,{winner:1,loser:2});
  assert.equal(info.slots.find(s=>s.slot===6).ready,false);
  for(const slot of [6,999]) assert.match(run({slots:{loser:slot},preview:true}).error,/出場枠/);
  assert.match(run({slots:{loser:1},preview:true}).error,/同じ選手ID/);
  assert.match(run({slots:{winner:3},sides:{winner:[{number:entries[0].numbers[0]}]},preview:true}).error,/同時指定/);
  const data={slots:{winner:3,loser:4}};
  const preview=run({...data,preview:true});
  assert.deepEqual([preview.before.winner.slot,preview.before.loser.slot,preview.after.winner.slot,preview.after.loser.slot],[1,2,3,4]);
  for(const [side,index] of [["winner",2],["loser",3]]) {
    assert.deepEqual(preview.after[side].players.map(p=>p.number),entries[index].numbers);
    assert.deepEqual(preview.after[side].players.map(p=>p.team),[entries[index].team,entries[index].partner_team]);
  }
  assert.match(run({slots:{winner:4,loser:3},token:preview.token,attested:true}).error,/確認/);
  const saved=run({...data,token:preview.token,attested:true});
  const [match]=saved.ledger.matches;
  assert.deepEqual([match.winner_slot,match.loser_slot,match.winner_name,match.loser_name,match.winner_sets,match.loser_sets],
    [3,4,entries[2].name,entries[3].name,3,1]);
  assert.equal(saved.ledger.slots[0].player_id,entries[0].player_id);
});

test("誤った選手番号を個別に訂正しても、左右の対戦位置と整合する各ゲームの得点を保つ",()=>{
  const event="検証選手番号の訂正";
  const [good,b,wrong]=["合成甲","合成乙","合成丙"].map(name=>db.createPlayer({name,team:"合成所属"}));
  const points="[[5,11],[11,8],[9,11],[7,11]]";
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,
    winner_team,loser_team,winner_id,loser_id,player1_id,player2_id,player1_name,player2_name,winner_sets,loser_sets,sets_json)
    VALUES('wrong-number','test-cup',?,'1回戦',1,'completed','historical_pdf',?,?,'合成所属','合成所属',?,?,?,?,?,?,3,0,?)`)
    .run(event,good.name,b.name,wrong.id,b.id,b.id,wrong.id,b.name,good.name,points);
  store.seedRoster("test-cup",event,[{slot:1,name:good.name,team:good.team,player_id:good.id},
    {slot:2,name:b.name,team:b.team,player_id:b.id}]);
  const run=data=>store.saveMatchReview("test-cup",event,"wrong-number",{winner_side:"winner",...data},"owner");
  const data={sides:{winner:[{number:good.player_no,replace:true,team:good.team}]},games:[3,1]};
  assert.match(run({...data,sides:{winner:[{number:good.player_no}]},preview:true}).error,/訂正を指定/);
  const preview=run({...data,preview:true});
  assert.deepEqual([preview.before.winner.players[0].number,preview.after.winner.players[0].number],[wrong.player_no,good.player_no]);
  assert.equal(preview.before.winner.slot,1);
  assert.equal(preview.after.winner.slot,1);
  assert.equal(preview.clears_points,false);
  assert.ok(!run({...data,token:preview.token,attested:true}).error);
  const row=sql.prepare("SELECT * FROM matches WHERE id='wrong-number'").get();
  assert.deepEqual([row.winner_id,row.player1_id,row.player2_id,row.sets_json,row.loser_sets],[good.id,b.id,good.id,points,1]);
});

test("訂正先の回戦と矛盾する試合は承認後に保留し、運営用の組合せは保護する",()=>{
  const event="検証回戦の保護";
  const [a,b,c,d]=withIds(roster);
  const insert=sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,
    winner_team,loser_team,winner_id,loser_id,next_match_id)
    VALUES(?,'test-cup',?,?,?,'completed','historical_pdf',?,?,?,?,?,?,?)`);
  const add=(id,round,order,w,l,next=null)=>insert.run(id,event,round,order,w.name,l.name,w.team,l.team,w.player_id,l.player_id,next);
  add("moved","準決勝",2,a,b);
  add("linked-fixture","準々決勝",1,c,a,"moved");
  add("actual-final","決勝",3,c,d);
  const run=(id,data)=>store.saveMatchReview("test-cup",event,id,{winner_side:"winner",...data},"owner");
  assert.match(run("linked-fixture",{games:[3,1],preview:true}).error,/照合・訂正できる/);
  assert.match(run("moved",{round:"準々決勝",preview:true}).error,/運営用/);
  assert.match(run("moved",{round:"決勝",preview:true}).error,/決勝が登録済み/);
  sql.prepare("UPDATE matches SET next_match_id=NULL WHERE id='linked-fixture'").run();
  const data={round:"準々決勝"};
  const preview=run("moved",{...data,preview:true});
  assert.deepEqual(preview.holds.map(m=>m.round),["準々決勝"]);
  assert.match(run("moved",{...data,token:preview.token,attested:true}).error,/確認/);
  const saved=run("moved",{...data,token:preview.token,attested:true,accept_holds:true});
  assert.equal(saved.hold_count,1);
  assert.deepEqual(saved.ledger.recheck.map(m=>m.id),["linked-fixture"]);
  assert.equal(saved.ledger.matches.find(m=>m.id==="moved").round_order,5);
});

test("旧PDFの番号が1・2・3でも回戦名を優先して勝ち上がりを示し、前の回戦をまとめて登録する",()=>{
  const event="検証旧PDF回戦順";
  const people=withIds([...roster,{slot:5,name:"選手戊",team:"団体戊"},{slot:6,name:"選手己",team:"団体己"}]);
  store.seedRoster("test-cup",event,people,[
    {round:"4回戦",slot_a:1,slot_b:5,source:"合成原本。試合実施を確認"},
    {round:"4回戦",slot_a:2,slot_b:6,source:"合成原本。試合実施を確認"},
  ]);
  const insert=sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,
    winner_team,loser_team,winner_id,loser_id) VALUES(?,'test-cup',?,?,?,'completed','historical_pdf',?,?,?,?,?,?)`);
  for(const [i,round,loser] of [[1,"準々決勝",people[3]],[2,"準決勝",people[2]],[3,"決勝",people[1]]]) {
    const [w]=people;
    insert.run("legacy-order-"+i,event,round,i,w.name,loser.name,w.team,loser.team,w.player_id,loser.player_id);
  }
  const ledger=store.getLedger("test-cup",event);
  assert.deepEqual(ledger.candidates.map(c=>c.advanced_slots),[[1],[2]]);
  const run=data=>store.addMatchBatch("test-cup",event,{batch:[
    {candidate_no:1,winner_slot:1,kind:"played"},{candidate_no:2,winner_slot:6,kind:"played"},
  ],...data},"owner");
  const preview=run({preview:true});
  assert.deepEqual(preview.add.map(r=>r.candidate_no),[1]);
  assert.match(preview.hold[0].reason,/後の回戦に進出済み/);
  const saved=run({batch_token:preview.batch_token,source_confirmed:true});
  assert.equal(saved.added,1);
  assert.equal(saved.ledger.matches.find(m=>m.id==="legacy-order-1").round_order,1);
});

test("登録済み試合の未照合選手を非公開で新規登録し、同じ試合へ照合する",()=>{
  const t=db.createTournament({name:"新規選手の照合検証"});
  const event="男子ダブルス";
  const names=["水原 健介","古沢 啓人","久保田 誠","沢口 理久"];
  const printedName="水原 健助";
  const [a,b]=names.slice(2).map(name=>db.createPlayer({name,team:"試験所属"}));
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,
    winner_team,loser_team,historical_winner_partner_name,historical_loser_partner_name,winner_sets,loser_sets)
    VALUES('new-pair',?,?,'決勝',7,'completed','historical_pdf',?,?,'架空西 / 架空東','試験所属',?,?,3,1)`)
    .run(t.id,event,printedName,names[2],names[1],names[3]);
  const save=data=>db.saveHistoricalMatchReview(t.id,event,"new-pair",data,"owner");
  const data={winner_side:"winner",sides:{winner:[{create:true,new_team:"架空西",new_name:names[0]},{create:true,new_team:"架空東"}],
    loser:[{number:a.player_no},{number:b.player_no}]}};
  assert.match(save({...data,sides:{...data.sides,winner:[{create:true}]},preview:true}).error,/当時の所属/);
  assert.match(save({...data,token:"stale",attested:true}).error,/確認/);
  const preview=save({...data,preview:true});
  assert.equal(preview.winner_players[0].new_profile.name,names[0]);
  assert.equal(preview.winner_players[0].new_profile.team,"架空西");
  assert.deepEqual(preview.games,[3,1]);
  assert.equal(db.getPlayers({search:names[0]}).length,0);
  const changeName=(name)=>({...data,sides:{...data.sides,winner:[{...data.sides.winner[0],new_name:name},data.sides.winner[1]]}});
  assert.match(save({...changeName("水原 健二"),token:preview.token,attested:true}).error,/確認をやり直/);
  const duplicate=save({...changeName(a.name),preview:true});
  assert.equal(duplicate.code,"historical_identity_candidate");
  assert.equal(duplicate.side,"winner");
  const saved=save({...data,token:preview.token,attested:true});
  assert.equal(saved.created_players.length,2);
  assert.equal(saved.ledger.matches.length,1);
  for(const [index,name] of names.entries()) {
    const p=db.getPlayers({search:name})[0];
    assert.ok(db.getPlayer(p.id).matches.some(m=>m.id==="new-pair"));
    if(index<2)assert.equal(p.historical_roster_private,1);
  }
  const match=saved.ledger.matches[0];
  assert.equal(match.winner_name,printedName);
  assert.equal(match.winner_team,"架空西 / 架空東");
  assert.equal(match.winner_sets,3);
  assert.equal(db.getEntrants(t.id).length,0);
  assert.ok(save({...data,token:preview.token,attested:true}).error);
});

test("決勝未登録の台帳でも1回戦から入力でき、完了扱いにはしない", () => {
  const event = "新規シングルス";
  assert.equal(store.seedRoster("test-cup", event, withIds(roster)).summary.complete, false);
  const added = store.addMatch("test-cup", event, {
    winner_slot: 1, loser_slot: 2, round: "1回戦", kind: "played", evidence: "原本p.1"
  }, "owner");
  assert.ok(added.id, added.error);
  assert.equal(added.ledger.summary.complete, false);
});

test("不戦勝の決勝も優勝者を確定し、照合完了を判定する", () => {
  const event = "不戦勝決勝";
  store.seedRoster("test-cup", event, withIds(roster.slice(0, 2)));
  const added = store.addMatch("test-cup", event, {
    winner_slot: 1, loser_slot: 2, round: "決勝", kind: "walkover", evidence: "原本p.1。枠2は棄権。"
  }, "owner");
  assert.ok(added.id, added.error);
  assert.equal(added.ledger.summary.champion, 1);
  assert.equal(added.ledger.summary.complete, true);
});

test("結果専用大会のシングルスにも、別々の照合済み選手IDが必要", () => {
  const t=db.createTournament({name:"確認専用",state:{historical_results_only:true}});
  const event="シングルス", people=["照合元一","照合元二"].map(name=>db.createPlayer({name}));
  store.seedRoster(t.id,event,roster.slice(0,2));
  const data={winner_slot:1,loser_slot:2,round:"決勝",kind:"played",evidence:"確認資料"};
  assert.match(store.addMatch(t.id,event,data,"owner").error,/両選手/);
  for(let i=0;i<2;i++)store.setIdentity(t.id,event,{slot:i+1,number:people[i].player_no,evidence:"本人確認"},"owner");
  assert.ok(store.addMatch(t.id,event,data,"owner").id);
});

test("ダブルスの種目名が付いた出場枠は、両方の枠に相方がなくても単の結果として登録しない", () => {
  const t=db.createTournament({name:"相方必須の試験"}), event="男子ダブルス";
  store.seedRoster(t.id,event,withIds(roster.slice(0,2)));
  const data={winner_slot:1,loser_slot:2,round:"決勝",kind:"played",evidence:"確認資料"};
  assert.match(store.addMatch(t.id,event,data,"owner").error,/4人/);
  assert.equal(store.getLedger(t.id,event).summary.identity_slots,2);
});

test("ダブルスを4人に反映し、申込枠を増やさず、取消後は戦績にも残さない", () => {
  const event = "男子ダブルス Aブロック";
  const people = ["甲組一","甲組二","乙組一","乙組二"].map(name => db.createPlayer({name}));
  db.createEntrant({tournament_id:"test-cup",event,name:"申込済みの架空選手",team:"申込クラブ"});
  const entrantsBefore = db.getEntrants("test-cup");
  const feesBefore = summarizeEntries(entrantsBefore);
  assert.equal(entrantsBefore.length,1);
  store.seedRoster("test-cup", event, [
    {slot:1,name:"甲組一",team:"甲",partner_name:"甲組二",partner_team:"甲別所属"},
    {slot:2,name:"乙組一",team:"乙",partner_name:"乙組二",partner_team:"乙"},
  ], [{round:"決勝",slot_a:2,slot_b:1,source:"原本p.2 勝者要確認"}]);
  assert.ok(store.overview("test-cup").events.includes(event));
  const result = {winner_slot:1, loser_slot:2, round:"決勝", kind:"played", evidence:"原本p.1"};
  assert.match(store.addMatch("test-cup",event,result,"owner").error,/4人/);
  for (const i of [0,2]) {
    const d = {slot:i/2+1, number:people[i].player_no, partner_number:people[i+1].player_no, evidence:"本人確認"};
    const preview = store.setIdentity("test-cup",event,{...d,preview:true},"owner");
    assert.equal(preview.partner.name,people[i+1].name);
    assert.equal(store.getLedger("test-cup",event).slots[i/2].identity_pending,true);
    assert.equal(store.setIdentity("test-cup",event,d,"owner").slots[i/2].identity_pending,false);
  }
  const match = store.addMatch("test-cup",event,result,"owner");
  assert.ok(match.id,match.error);
  assert.equal(match.ledger.summary.complete,true);
  assert.deepEqual(db.getEntrants("test-cup"),entrantsBefore);
  assert.deepEqual(summarizeEntries(db.getEntrants("test-cup")),feesBefore);
  assert.equal(match.ledger.candidates.length,0);
  for (let i=0;i<4;i++) {
    const person=db.getPlayer(people[i].id);
    assert.equal(person.matches[0].id,match.id);
    assert.equal(person.matches[0].winner_partner_id,people[1].id);
    assert.equal(person.matches[0].loser_partner_id,people[3].id);
    assert.equal(person.appearances,1);
    const stats=db.getPlayers({search:people[i].name})[0];
    assert.equal(stats.match_wins,i<2?1:0);
    assert.equal(stats.match_losses,i<2?0:1);
  }
  assert.ok(people.every(p=>!db.completedPlayerIdsForTournaments(["test-cup"]).has(p.id)));
  store.voidMatch("test-cup",event,match.id,"owner");
  assert.equal(store.getLedger("test-cup",event).candidates.length,1);
  for (const p of people) {
    assert.equal(db.getPlayer(p.id).matches.length,0);
    assert.equal(db.getPlayer(p.id).appearances,0);
  }
});

test("出場枠を一度だけ登録し、元の試合と未決枠を照合する", () => {
  const seeded = store.seedRoster("test-cup", "女子シングルス", withIds(roster));
  assert.equal(seeded.summary.entrants, 4);
  assert.equal(store.seedRoster("test-cup", "女子シングルス", roster).error, "出場枠台帳は登録済みです");
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,winner_name,loser_name,winner_team,loser_team,status)
    VALUES('final','test-cup','女子シングルス','決勝',7,'選手甲','選手乙','団体甲','団体乙','completed')`).run();
  const ledger = store.getLedger("test-cup", "女子シングルス");
  assert.equal(ledger.summary.matches, 1);
  assert.equal(ledger.summary.champion, 1);
  assert.deepEqual(ledger.pending.map(s=>s.slot), [3,4]);
});

test("手入力の試合は非公開で保存し、二重敗戦と片側だけのセット数を拒否する", () => {
  const base = {winner_slot:1, loser_slot:3, round:"準決勝", kind:"played", evidence:"原本p.1"};
  assert.match(store.addMatch("test-cup","女子シングルス",{...base,winner_sets:3,loser_sets:""},"owner").error,/セット数/);
  const added = store.addMatch("test-cup","女子シングルス",base,"owner");
  assert.ok(added.id);
  const row = sql.prepare("SELECT public_player_history,result_source,status,review_by FROM matches WHERE id=?").get(added.id);
  assert.deepEqual(row,{public_player_history:0,result_source:"historical_manual",status:"completed",review_by:"owner"});
  assert.match(store.addMatch("test-cup","女子シングルス",base,"owner").error,/敗者/);
  assert.equal(store.voidMatch("test-cup","女子シングルス",added.id,"owner").summary.pending,2);
  assert.equal(store.voidMatch("test-cup","女子シングルス",added.id,"owner").error,"この画面から取り消せる試合ではありません");
});

test("照合は新規結果に必須。登録済みPDFはゲーム数・勝敗を変えず、根拠を再入力せずに後から照合できる", () => {
  const event = "後から選手照合";
  const players = ["照合太郎","照合二郎","照合三郎"].map(name=>db.createPlayer({name}));
  store.seedRoster("test-cup",event,[
    {...roster[0],name:players[0].name},
    {...roster[1],name:players[1].name,player_id:players[1].id},
  ]);
  const spec = {round:"決勝",winner_slot:1,loser_slot:2,kind:"played",winner_sets:"",loser_sets:"",evidence:"原本"};
  assert.match(store.addMatch("test-cup",event,spec,"owner").error,/両選手/);
  const id="legacy-pdf-reverse";
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,winner_team,loser_team,
    loser_id,player1_id,player1_name,player2_name,public_player_history,winner_sets,loser_sets,sets_json)
    VALUES(?,'test-cup',?,'決勝',7,'completed','historical_pdf',?,?,?,?,?,?,?,?,1,3,0,'[[4,11],[5,11],[6,11]]')`)
    .run(id,event,players[0].name,players[1].name,roster[0].team,roster[1].team,players[1].id,players[1].id,players[1].name,players[0].name);
  const read = () => sql.prepare("SELECT winner_id,player1_id,player2_id,loser_id,winner_sets,loser_sets,sets_json,public_player_history FROM matches WHERE id=?").get(id);
  const before=read();
  assert.equal(store.getLedger("test-cup",event).summary.complete,false);
  assert.equal(store.getLedger("test-cup",event).summary.identity_matches,1);
  sql.prepare("UPDATE historical_review_slots SET evidence=? WHERE tournament_id=? AND event=? AND slot=1")
    .run("既存の確認メモ","test-cup",event);
  const link = {slot:1,number:players[0].player_no};
  assert.match(store.setIdentity("test-cup",event,{...link,number:players[1].player_no},"owner").error,/相手側/);
  assert.equal(store.setIdentity("test-cup",event,{...link,preview:true},"owner").matches,1);
  assert.equal(read().winner_id,null);
  const linked = store.setIdentity("test-cup",event,link,"owner");
  assert.ok(!linked.error,linked.error);
  assert.equal(linked.slots[0].identity_pending,false);
  assert.equal(linked.slots[0].evidence,"既存の確認メモ");
  assert.equal(linked.slots[0].review_by,"owner");
  assert.deepEqual(read(),{...before,winner_id:players[0].id,player2_id:players[0].id});
  assert.equal(linked.summary.complete,true);
  assert.match(store.setIdentity("test-cup",event,{...link,number:players[2].player_no},"owner").error,/別人/);
  assert.ok(db.getPlayer(players[0].id).matches.some(m=>m.id===id));
});

test("登録済みダブルスは4人が決まるまで確認を完了せず、勝敗の訂正と区別して登録する", () => {
  const t=db.createTournament({name:"照合必須の試験大会"}), event="女子ダブルス";
  const [a,b,c,d]=["合成 岬子","架空 薫子","検証 葉子","試験 玲子"].map(name=>db.createPlayer({name,team:"合成所属"}));
  const slots=[{slot:1,name:a.name,team:a.team,partner_name:b.name,partner_team:b.team},
    {slot:2,name:c.name,team:c.team,partner_name:d.name,partner_team:d.team,player_id:c.id}];
  store.seedRoster(t.id,event,slots);
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,
    winner_team,loser_team,historical_winner_partner_name,historical_loser_partner_name,loser_id,winner_sets,loser_sets)
    VALUES('partial-completed',?,?,'決勝',7,'completed','historical_pdf',?,?,?,?,?,?,?,3,2)`)
    .run(t.id,event,a.name,c.name,a.team,c.team,b.name,d.name,c.id);
  const link={winner_side:"winner",sides:{winner:[{number:a.player_no},{number:b.player_no}],loser:[{number:c.player_no}]}};
  const save=data=>db.saveHistoricalMatchReview(t.id,event,"partial-completed",data,"owner");
  assert.match(save({...link,preview:true}).error,/4人/);
  assert.equal(store.getLedger(t.id,event).summary.identity_slots,2);
  assert.equal(store.getLedger(t.id,event).summary.complete,false);
  const preview=save({...link,sides:{...link.sides,loser:[{number:c.player_no},{number:d.player_no}]},preview:true});
  const saved=save({...link,sides:{...link.sides,loser:[{number:c.player_no},{number:d.player_no}]},token:preview.token,attested:true});
  assert.equal(saved.ledger.summary.complete,true);
  assert.equal(saved.ledger.summary.identity_matches,0);
  assert.equal(saved.ledger.summary.identity_slots,0);
  assert.deepEqual(saved.ledger.slots.map(s=>[s.player_id,s.partner_player_id]),[[a.id,b.id],[c.id,d.id]]);
  const row=sql.prepare("SELECT player1_id,player2_id,winner_sets,loser_sets FROM matches WHERE id='partial-completed'").get();
  assert.deepEqual(row,{player1_id:null,player2_id:null,winner_sets:3,loser_sets:2});
});

test("新規登録時に候補が見つかったら、同じ出場枠の候補から選び直せる", () => {
  const t=db.createTournament({name:"候補保存検証"}), event="シングルス";
  const [a,b]=["架空 波奈","合成 琴絵"].map(name=>db.createPlayer({name,team:"架空クラブ"}));
  store.seedRoster(t.id,event,[{slot:1,name:a.name,team:a.team},{slot:2,name:b.name,team:b.team,player_id:b.id}]);
  const conflict=db.saveHistoricalIdentity(t.id,event,{slot:1,create_first:true,preview:true},"owner");
  assert.equal(conflict.code,"historical_identity_candidate");
  assert.equal(conflict.role,"first");
  const same=store.getIdentitySlot(t.id,event,1);
  const candidates=db.historicalIdentityCandidates(same);
  assert.equal(candidates.first[0].number,a.player_no);
  assert.equal(store.setIdentity(t.id,event,{slot:1,number:candidates.first[0].number},"owner").slots[0].player_id,a.id);
});

test("候補を確認して別人を発番し、候補の差し替えと再送では二重登録しない",()=>{
  const t=db.createTournament({name:"別人登録の検証"}), event="男子シングルス";
  const existing=db.createPlayer({name:"照合 同名人",team:"登録クラブ"});
  const opponent=db.createPlayer({name:"合成 相手人",team:"対戦クラブ"});
  store.seedRoster(t.id,event,[
    {slot:1,name:existing.name,team:"原本クラブ"},
    {slot:2,name:opponent.name,team:opponent.team,player_id:opponent.id},
  ]);
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,
    winner_name,winner_team,loser_name,loser_team,loser_id,winner_sets,loser_sets)
    VALUES('registration-fixture',?,?,'決勝',7,'completed','historical_pdf',?,?,?,?,?,3,1)`)
    .run(t.id,event,existing.name,"原本クラブ",opponent.name,opponent.team,opponent.id);
  const options=()=>db.historicalSlotRegistrationOptions(store.getIdentitySlot(t.id,event,1));
  const save=data=>db.saveHistoricalIdentity(t.id,event,{slot:1,create_first:true,...data},"owner");
  const start=options();
  assert.deepEqual(start.first.map(p=>p.number),[existing.player_no]);
  assert.equal(start.registration.first.allowed,true);
  assert.equal(start.registration.partner.allowed,false);
  assert.equal(save({preview:true}).code,"historical_identity_candidate");

  const stale={first_candidate_review:start.registration.first.review};
  const preview=save({...stale,preview:true});
  assert.equal(preview.first.team,"原本クラブ");
  assert.equal(preview.matches,1);
  assert.equal(preview.created_players,undefined);
  assert.equal(store.getIdentitySlot(t.id,event,1).player_id,null);
  db.createPlayer({name:existing.name,team:"別クラブ"});
  const before=db.getPlayers().length;
  assert.equal(save(stale).code,"historical_identity_candidate");
  assert.equal(db.getPlayers().length,before);

  const reviewed={first_candidate_review:options().registration.first.review};
  const linked=save(reviewed);
  assert.ok(!linked.error,linked.error);
  const person=db.getPlayer(linked.slots[0].player_id);
  assert.notEqual(person.id,existing.id);
  assert.match(person.player_no,/^\d{6}$/);
  assert.equal(person.team,"原本クラブ");
  assert.equal(person.historical_roster_private,1);
  assert.deepEqual(linked.created_players,[{name:existing.name,number:person.player_no}]);
  assert.deepEqual(sql.prepare("SELECT winner_id,winner_sets,loser_sets FROM matches WHERE id='registration-fixture'").get(),
    {winner_id:person.id,winner_sets:3,loser_sets:1});
  assert.match(save(reviewed).error,/既存の選手ID/);
  assert.equal(db.getPlayers().length,before+1);
});

test("新規登録の氏名を直しても候補の確認から先に進める",()=>{
  const t=db.createTournament({name:"候補再確認の合成大会"}), event="男子シングルス";
  const original="架空森海人", spaced="架空 森海人", edited="架空 春咲也";
  const similar=db.createPlayer({name:"架空 森海名",team:"合成候補クラブ"});
  const similarToEdit=db.createPlayer({name:"架空 春咲谷",team:"別の合成クラブ"});
  const seeded=store.seedRoster(t.id,event,[{slot:1,name:original,team:"合成原本クラブ"},{slot:2,name:"例示 梨原健",team:""}]);
  assert.ok(!seeded.error,seeded.error);
  const options=db.historicalSlotRegistrationOptions(store.getIdentitySlot(t.id,event,1));
  assert.deepEqual(options.first.map(c=>c.number),[similar.player_no]);
  const seen=options.registration.first.review;
  const save=(name,review,opts)=>db.saveHistoricalIdentity(t.id,event,{slot:1,create_first:true,
    first_profile:{name},first_candidate_review:review,...opts},"owner");
  const before=db.getPlayers().length;
  assert.equal(save(spaced,seen,{preview:true}).first?.name,spaced);
  const changed=save(edited,seen,{preview:true});
  assert.equal(changed.code,"historical_identity_candidate");
  assert.deepEqual(changed.candidate_check.candidates.map(c=>c.number),[similarToEdit.player_no]);
  assert.equal(changed.candidate_check.name,edited);
  const preview=save(edited,changed.candidate_check.review,{preview:true});
  assert.equal(preview.first?.name,edited);
  assert.equal(db.getPlayers().length,before);
  const saved=save(edited,changed.candidate_check.review,{attested:true,identity_token:preview.identity_token});
  assert.ok(!saved.error,saved.error);
  const person=db.getPlayer(saved.slots[0].player_id);
  assert.equal(saved.slots[0].name,original);
  assert.equal(person.name,edited);
  assert.notEqual(person.id,similarToEdit.id);
  assert.equal(person.historical_roster_private,1);
  assert.equal(db.getPlayers().length,before+1);
});

test("旧台帳で統合された氏名から、現行の選手IDを候補として選べる", () => {
  const old=db.createPlayer({name:"旧録 三津子",team:"合成所属"}), active=db.createPlayer({name:"架空 実澄",team:"合成所属"});
  sql.prepare("UPDATE players SET merged_into=? WHERE id=?").run(active.id,old.id);
  assert.deepEqual(db.historicalIdentityCandidates({name:old.name}).first[0],{
    number:active.player_no,name:active.name,team:active.team,reason:"旧台帳からの統合先"
  });
});

test("登録済みPDFと選手IDの対戦位置が矛盾する場合、先に見つかった別の試合も書き換えない", () => {
  const t=db.createTournament({name:"対戦位置の検証"}), event="シングルス";
  const [a,b,c]=["配置 一郎","配置 二郎","配置 三郎"].map(name=>db.createPlayer({name,team:"合成所属"}));
  store.seedRoster(t.id,event,[a,b,c].map((p,i)=>({slot:i+1,name:p.name,team:p.team,player_id:i?p.id:null})));
  const insert=sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,
    winner_team,loser_team,loser_id,player1_name,player2_name,player2_id)
    VALUES(?,?,?,?,?,'completed','historical_pdf',?,?,'合成所属','合成所属',?,?,?,?)`);
  insert.run("safe-fill",t.id,event,"1回戦",1,a.name,b.name,b.id,a.name,b.name,b.id);
  insert.run("conflicting-position",t.id,event,"決勝",7,a.name,c.name,c.id,a.name,c.name,b.id);
  assert.match(store.setIdentity(t.id,event,{slot:1,number:a.player_no},"owner").error,/対戦位置/);
  assert.equal(store.getIdentitySlot(t.id,event,1).player_id,null);
  assert.ok(store.getLedger(t.id,event).matches.every(m=>!m.winner_id));
});

test("照合候補は氏名一致と1字違いを分け、ダブルスの相方も別に出す", () => {
  const first = db.createPlayer({name:"合成 試合子",team:"合成クラブ"});
  const near = db.createPlayer({name:"合成 試合代",team:"別クラブ"});
  const partner = db.createPlayer({name:"対戦 資料丸",team:"合成クラブ"});
  const result = db.historicalIdentityCandidates({name:"合成試合子",partner_name:"対戦資料丸"});
  assert.deepEqual(result.first,[{number:first.player_no,name:first.name,team:first.team,reason:"氏名一致"},
    {number:near.player_no,name:near.name,team:near.team,reason:"氏名が1字違い"}]);
  assert.deepEqual(result.partner,[{number:partner.player_no,name:partner.name,team:partner.team,reason:"氏名一致"}]);
});

test("姓と名が各1文字の選手も、半角・全角空白で区切れば本人と相方を照合・登録できる", () => {
  const t = db.createTournament({ name: "短い氏名の検証", date: "2025-09-01" });
  const event = "男子ダブルス";
  const player = db.createPlayer({ name: "森 光", team: "合成東" });
  const other = db.createPlayer({ name: "合成 選手", team: "合成南" });
  store.seedRoster(t.id, event, [
    { slot: 1, name: "森　光", team: "合成東", partner_name: "林 空", partner_team: "合成西" },
    { slot: 2, name: other.name, team: other.team, player_id: other.id, partner_name: "西川", partner_team: "合成北" },
  ]);
  const options = db.historicalSlotRegistrationOptions(store.getIdentitySlot(t.id, event, 1));
  assert.equal(options.first[0].preferred, true);
  assert.equal(options.guidance.first.hold, "");
  assert.equal(options.registration.partner.allowed, true);
  const data = { slot: 1, number: player.player_no, create_partner: true };
  const preview = db.saveHistoricalIdentity(t.id, event, { ...data, preview: true }, "owner");
  assert.equal(preview.partner?.name, "林 空");
  const saved = db.saveHistoricalIdentity(t.id, event, { ...data, attested: true }, "owner");
  assert.ok(!saved.error, saved.error);
  assert.equal(saved.slots[0].player_id, player.id);
  assert.equal(db.getPlayer(saved.slots[0].partner_player_id).name, "林 空");
  const ambiguous = db.historicalSlotRegistrationOptions(store.getIdentitySlot(t.id, event, 2));
  assert.equal(ambiguous.registration.partner.allowed, true);
  assert.match(ambiguous.guidance.partner.hold, /姓と名/);
  const input = { slot: 2, number: other.player_no, create_partner: true, preview: true };
  assert.match(db.saveHistoricalIdentity(t.id, event, input, "owner").error, /姓と名/);
  const corrected = db.saveHistoricalIdentity(t.id, event, { ...input, partner_profile: { name: "西　川" } }, "owner");
  assert.ok(!corrected.error, corrected.error);
  assert.equal(corrected.partner?.name, "西 川");
});

test("候補無しの出場枠から選手を作成して紐付け、確認と失敗では選手を作成しない", () => {
  const event = "女子登録確認シングルス";
  const existing = db.createPlayer({name:"合成 登録紺"});
  store.seedRoster("test-cup",event,[
    {slot:1,name:"仮名 新規桜",team:"合成クラブ"},
    {slot:2,name:"合成 登録紫",team:"別クラブ"},
  ]);
  const before=db.getPlayers().length;
  const data={slot:1,create_first:true};
  const preview=db.saveHistoricalIdentity("test-cup",event,{...data,preview:true},"owner");
  assert.equal(preview.first.name,"仮名 新規桜");
  assert.equal(db.getPlayers().length,before);
  assert.equal(store.getLedger("test-cup",event).slots[0].identity_pending,true);
  const linked=db.saveHistoricalIdentity("test-cup",event,data,"owner");
  assert.ok(!linked.error,linked.error);
  const player=db.getPlayer(linked.slots[0].player_id);
  assert.match(player.player_no,/^\d{6}$/);
  assert.equal(player.gender,"female");
  assert.equal(player.affiliations[0].team,"合成クラブ");
  assert.equal(player.historical_roster_private,1);
  const pub=require("../lib/public-players").create(db);
  assert.equal(pub.listPlayers({q:player.name}).total,0);
  assert.equal(pub.playerPage(pub.pidOf(player.id)),null);
  assert.match(db.saveHistoricalIdentity("test-cup",event,data,"owner").error,/既存の選手ID/);
  assert.match(db.saveHistoricalIdentity("test-cup",event,{slot:2,create_first:true},"owner").error,/既存の選手候補/);
  assert.equal(store.setIdentity("test-cup",event,{slot:2,number:existing.player_no},"owner").slots[1].identity_pending,false);
  const match=store.addMatch("test-cup",event,{round:"1回戦",winner_slot:1,loser_slot:2,kind:"played",evidence:"テスト原本"},"owner");
  assert.ok(db.getPlayer(player.id).matches.some(m=>m.id===match.id));
  assert.equal(db.getPlayers().length,before+1);
});

test("ダブルスの一方だけ新規登録でき、相方のIDが無効なら新規選手を残さない",()=>{
  const event="新規確認のダブルス";
  const partner=db.createPlayer({name:"別名 海風"});
  const r=store.seedRoster("test-cup",event,[
    {slot:1,name:"資料 新規海",team:"甲クラブ",partner_name:"別名 海風",partner_team:"乙クラブ"},
    {slot:2,name:"不明（A1）",team:"丙クラブ"},
  ]);
  assert.ok(!r.error,r.error);
  const before=db.getPlayers().length;
  const spec={slot:1,create_first:true};
  assert.match(db.saveHistoricalIdentity("test-cup",event,spec,"owner").error,/選手番号/);
  assert.match(db.saveHistoricalIdentity("test-cup",event,{slot:2,create_first:true},"owner").error,/正式な氏名/);
  assert.equal(db.getPlayers().length,before);
  const linked=db.saveHistoricalIdentity("test-cup",event,{...spec,partner_number:partner.player_no},"owner");
  assert.ok(!linked.error,linked.error);
  assert.notEqual(linked.slots[0].player_id,partner.id);
  assert.equal(linked.slots[0].partner_player_id,partner.id);
  assert.equal(db.getPlayers().length,before+1);
});

test("氏名不明の出場枠に氏名を入力し、原本を変えずペア両選手を非公開で登録できる", () => {
  const t=db.createTournament({name:"手入力の合成大会",date:"2025-04-14"});
  const event="男子ダブルス";
  const original="氏名要確認（枠1）";
  const existing=db.createPlayer({name:"合成 候補桐"});
  const seeded=store.seedRoster(t.id,event,[
    {slot:1,name:original,team:"合成北卓球部",partner_name:"相方要確認"},
    {slot:2,name:"合成 原本記載",team:""},
  ]);
  assert.ok(!seeded.error,seeded.error);
  const slot=store.getIdentitySlot(t.id,event,1);
  const opts=db.historicalSlotRegistrationOptions(slot).registration;
  assert.equal(opts.first.manual_name,true);
  assert.equal(opts.partner.manual_name,true);
  const input={slot:1,create_first:true,create_partner:true,first_profile:{name:"合成 試験楓",team:"合成北卓球部"},
    partner_profile:{name:"例示 連携葵",team:"合成南卓球部"}};
  const save=(data)=>db.saveHistoricalIdentity(t.id,event,data,"owner");
  const before=db.getPlayers().length;
  assert.match(save({slot:1,create_first:true,preview:true}).error,/原本で確認した氏名/);
  assert.match(save({...input,first_profile:{name:"氏名要確認"},preview:true}).error,/正式な氏名/);
  assert.match(save({...input,slot:2,preview:true}).error,/当時の所属の入力/);
  assert.match(save(input).error,/新規登録する氏名を確認/);
  const duplicate=save({...input,first_profile:{name:existing.name},first_candidate_review:"無効",preview:true});
  assert.equal(duplicate.code,"historical_identity_candidate");
  assert.equal(duplicate.role,"first");
  assert.equal(save({...input,preview:true}).partner.name,input.partner_profile.name);
  assert.equal(db.getPlayers().length,before);
  const result=save({...input,attested:true});
  assert.ok(!result.error,result.error);
  assert.equal(db.getPlayers().length,before+2);
  const updated=result.slots[0];
  assert.equal(updated.name,original);
  assert.equal(updated.partner_name,"相方要確認");
  assert.equal(updated.identity_pending,false);
  assert.match(updated.display_name,/合成 試験楓.*例示 連携葵/);
  for (const [id, profile] of [[updated.player_id,input.first_profile],[updated.partner_player_id,input.partner_profile]]) {
    const player=db.getPlayer(id);
    assert.equal(player.name,profile.name);
    assert.equal(player.team,profile.team);
    assert.equal(player.historical_roster_private,1);
    assert.deepEqual(db.getTournamentAffiliations(id,player.team).tournament_affiliations.map(a=>[a.date,a.team]),
      [["2025-04-14",profile.team]]);
  }
});

test("氏名記載のあるダブルスの出場枠も各自の漢字を訂正して新規登録できる", () => {
  const t=db.createTournament({name:"漢字の訂正検証"}), event="男子ダブルス";
  const original={name:"例示 霧生",partner_name:"架空 柊紀",team:"試験北",partner_team:"試験南"};
  const seeded=store.seedRoster(t.id,event,[{slot:1,...original},{slot:2,name:"仮名 東海",team:"",partner_name:"検証 南町"}]);
  assert.ok(!seeded.error,seeded.error);
  const data={slot:1,create_first:true,create_partner:true,first_profile:{name:"例示 桐生"},partner_profile:{name:"架空 柊希"}};
  const save=options=>db.saveHistoricalIdentity(t.id,event,{...data,...options},"owner");
  const duplicate=db.createPlayer({name:"合成 既登録",team:"試験北"});
  const before=db.getPlayers().length;
  assert.equal(save({preview:true,first_profile:{name:duplicate.name},first_candidate_review:"古い候補"}).code,
    "historical_identity_candidate");
  assert.match(save({preview:true,first_profile:{name:""}}).error,/正式な氏名/);
  assert.match(save({}).error,/新規登録する氏名を確認/);
  const preview=save({preview:true});
  assert.deepEqual([preview.first,preview.partner],[
    {name:data.first_profile.name,team:original.team},{name:data.partner_profile.name,team:original.partner_team},
  ]);
  assert.equal(db.getPlayers().length,before);
  const result=save({attested:true});
  assert.ok(!result.error,result.error);
  const [slot]=result.slots;
  for (const field of Object.keys(original))assert.equal(slot[field],original[field]);
  assert.deepEqual([slot.player_id,slot.partner_player_id].map(id=>{
    const person=db.getPlayer(id);
    assert.equal(person.historical_roster_private,1);
    return person.name;
  }),[data.first_profile.name,data.partner_profile.name]);
  assert.match(slot.display_name,/例示 桐生.*架空 柊希/);
  assert.equal(db.getPlayers().length,before+2);
  assert.match(save({attested:true}).error,/既存の選手ID/);
});

test("欠場判断は根拠必須で試合数に含まれず、解除できる", () => {
  assert.match(store.setDisposition("test-cup","女子シングルス",4,{disposition:"absent",evidence:""},"owner").error,/根拠/);
  const absent=store.setDisposition("test-cup","女子シングルス",4,{disposition:"absent",evidence:"大会本部確認"},"owner");
  assert.equal(absent.summary.absent,1);
  assert.equal(absent.summary.matches,1);
  assert.equal(store.setDisposition("test-cup","女子シングルス",4,{disposition:"",evidence:""},"owner").summary.pending,2);
  const win=store.addMatch("test-cup","女子シングルス",{winner_slot:3,loser_slot:4,round:"1回戦",kind:"played",evidence:"原本p.1"},"owner");
  assert.ok(win.id);
  assert.match(store.setDisposition("test-cup","女子シングルス",3,{disposition:"absent",evidence:"誤操作"},"owner").error,/勝利記録/);
});

const candidate = (round,slot_a,slot_b,source="原本p.1。原本セット数 3-1。") => ({round,slot_a,slot_b,source});

test("出場枠の選手が変わったら古い画面の勝者や初回ID照合を保存しない",()=>{
  const event="入替の合成シングルス";
  const roster=linkedRoster(event,4);
  const unlinked=roster[2].player_id;
  roster[2].player_id=null;
  const view=store.seedRoster("test-cup",event,roster,[candidate("1回戦",1,2)]);
  const oldBatch=[{candidate_no:1,winner_slot:1,kind:"played",winner_sets:3,loser_sets:1,
    expected_match:["1回戦",view.slots[0].identity_revision,view.slots[1].identity_revision]}];
  const identity={slot:3,number:db.getPlayer(unlinked).player_no,expected_slot:view.slots[2].identity_revision};
  const preview=store.setIdentity("test-cup",event,{...identity,preview:true},"owner");
  assert.ok(preview.identity_token);
  const saveIdentity=opts=>store.setIdentity("test-cup",event,
    {...identity,attested:true,identity_token:preview.identity_token,...opts},"owner");
  const replace=sql.prepare("UPDATE historical_review_slots SET name=?,team=?,player_id=? WHERE tournament_id='test-cup' AND event=? AND slot=?");
  sql.transaction(()=>{
    for(const [index,slot] of [2,1,4,3].entries()) {
      const person=roster[index];
      replace.run(person.name,person.team,person.player_id,event,slot);
    }
  })();
  const batch=store.addMatchBatch("test-cup",event,{batch:oldBatch,preview:true},"owner");
  assert.deepEqual(batch.add,[]);
  assert.match(batch.hold[0].reason,/対戦者または回戦が変わりました/);
  assert.equal(store.getLedger("test-cup",event).matches.length,0);
  assert.match(saveIdentity({}).error,/出場枠の選手が変わりました/);
  // 旧画面も確認時に発行されたトークンと現在の枠を照合する。
  assert.match(saveIdentity({slot:4,expected_slot:undefined}).error,/もう一度/);
  assert.equal(store.getIdentitySlot("test-cup",event,4).player_id,null);
});
const matchData = (round,winner_slot,loser_slot,kind="played") => ({round,winner_slot,loser_slot,kind,evidence:"原本p.2を確認"});
function linkedRoster(event, size, pair=false) {
  return Array.from({length:size},(_,i)=>{
    const name=`${event}の選手${i+1}`, player_id=db.createPlayer({name}).id;
    const partner_name=pair?`${name}の相方`:"";
    return {slot:i+1,name,team:"検証団体",player_id,partner_name,
      partner_player_id:partner_name?db.createPlayer({name:partner_name}).id:null};
  });
}

test("出場枠台帳がない種目も登録済みの原本結果を表示する", () => {
  const event="PDFからの登録済み種目";
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,winner_name,loser_name,result_source,status)
    VALUES('old-pdf','test-cup',?,'決勝',7,'選手甲','選手乙','historical_pdf','completed')`).run(event);
  assert.ok(store.overview("test-cup").events.includes(event));
  const ledger=store.getLedger("test-cup",event);
  assert.equal(ledger.has_roster,false);
  assert.deepEqual(ledger.matches.map(m=>m.id),["old-pdf"]);
  assert.equal(store.addMatch("test-cup",event,matchData("決勝",1,2),"owner").error,"先にこの種目の出場枠を登録してください");
});

test("回戦まとめ入力はID照合直後の名簿氏名を表示でき、原本氏名と既存の結果を変えない", () => {
  const tid=db.createTournament({name:"回戦の氏名表示検証"}).id;
  const event="検証男子シングルス", team="検証団体";
  const first=db.createPlayer({name:"見本 正式名",team});
  const second=db.createPlayer({name:"見本 対戦相手",team});
  assert.ok(!store.seedRoster(tid,event,[
    {slot:1,name:"見本",team}, {slot:2,name:"相手 旧名",team,player_id:second.id}, {slot:3,name:"原本 選手",team},
  ],[candidate("準決勝",1,2),candidate("決勝",1,3)]).error);
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,
    winner_team,loser_team,loser_id,player1_name,player2_name,winner_sets,loser_sets,public_player_history)
    VALUES('display-names',?,?,'準決勝',6,'completed','historical_pdf','見本','相手 旧名',?, ?, ?,'見本','相手 旧名',3,1,1)`)
    .run(tid,event,team,team,second.id);
  const original = store.getLedger(tid,event);
  assert.equal(original.slots[0].display_name,"見本");
  assert.equal(original.matches[0].winner_display_name,"見本");
  const linked=store.setIdentity(tid,event,{slot:1,number:first.player_no},"owner");
  assert.equal(linked.error,undefined);
  assert.deepEqual(linked.slots.map(s=>[s.name,s.display_name,s.identity_pending]),[
    ["見本",first.name,false],["相手 旧名",second.name,false],["原本 選手","原本 選手",true],
  ]);
  const m=linked.matches[0];
  assert.deepEqual([m.winner_name,m.loser_name,m.winner_display_name,m.loser_display_name,m.winner_sets,m.loser_sets],
    ["見本","相手 旧名",first.name,second.name,3,1]);
  assert.equal(sql.prepare("SELECT public_player_history FROM matches WHERE id='display-names'").get().public_player_history,1);
  assert.deepEqual(linked.candidates,original.candidates);
  assert.deepEqual(linked.issues,[]);
  db.updatePlayer(first.id,{name:"見本 改姓後"});
  assert.equal(store.getLedger(tid,event).matches[0].winner_display_name,"見本 改姓後");
});

test("ダブルスは両選手の表示を独立して変え、相方未照合や旧取込の原本表記も保持する", () => {
  const tid=db.createTournament({name:"ダブルス氏名の表示検証"}).id;
  const event="混合ダブルス", team="検証団体";
  const [a,b,c]=["見本 甲","見本 乙","見本 丙"].map(name=>db.createPlayer({name,team}));
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,winner_id,loser_id,
    historical_winner_partner_name,historical_winner_partner_id,historical_loser_partner_name)
    VALUES('display-pair',?,?,'決勝',7,'completed','historical_pdf','甲・乙','丙・丁',?,?,'乙',?,'丁'),
    ('display-legacy',?,?,'準決勝',6,'completed','historical_pdf','甲・乙','丙・丁',?,?,'',NULL,'')`)
    .run(tid,event,a.id,c.id,b.id,tid,event,a.id,c.id);
  const { matches }=store.getLedger(tid,event);
  assert.deepEqual(matches.map(m=>[m.winner_name,m.loser_name,m.winner_display_name,m.loser_display_name,m.identity_pending]),[
    ["甲・乙","丙・丁","甲・乙","丙・丁",true],
    ["甲・乙","丙・丁",a.name+"・"+b.name,c.name+"・丁",true],
  ]);
});

test("氏名要確認の不戦勝を照合すると、個人明細・帳票検索・大会台帳が同じ氏名と当日の所属を表示する", () => {
  const event="男子シングルス";
  const tid=db.createTournament({name:"氏名照合の合成大会",date:"2025-11-12"}).id;
  const winner=db.createPlayer({name:"試験 選手甲",team:"原本クラブ"});
  const opponent=db.createPlayer({name:"試験 選手乙",team:""});
  assert.ok(db.addAffiliation(opponent.id,{team:"大会当時の卓球部",start_date:"2025-04-01",end_date:"2026-04-01"}).ok);
  assert.ok(db.addAffiliation(opponent.id,{team:"現在のクラブ",start_date:"2026-04-01"}).ok);
  const unknown="氏名要確認（枠94）", unknownTeam="所属要確認";
  assert.equal(store.seedRoster(tid,event,[
    {slot:93,name:winner.name,team:winner.team,player_id:winner.id},
    {slot:94,name:unknown,team:unknownTeam},
  ]).error,undefined);
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,
    winner_id,winner_name,loser_name,winner_team,loser_team,player1_name,player2_name,is_walkover)
    VALUES('linked-walkover',?,?,'1回戦',1,'completed','historical_pdf',?,?,?,?,?,?,?,1)`)
    .run(tid,event,winner.id,winner.name,unknown,winner.team,unknownTeam,winner.name,unknown);
  const getRecords=()=>db.getPlayerMatchesForEdit(winner.id);
  const {describePlayerMatch,filterPlayerMatchRecords}=require("../public/shared/player-match-records");
  assert.equal(describePlayerMatch(winner.id,getRecords()[0]).opponent,unknown);
  const input={slot:94,number:opponent.player_no};
  const preview=db.saveHistoricalIdentity(tid,event,{...input,preview:true},"owner");
  assert.equal(Object.hasOwn(preview,"affiliation_conflicts"),false);
  const linked=db.saveHistoricalIdentity(tid,event,input,"owner");
  assert.equal(linked.error,undefined);
  const [match]=getRecords();
  assert.deepEqual([match.loser_id,match.loser_name,match.loser_team,match.loser_display_team],
    [opponent.id,unknown,unknownTeam,"大会当時の卓球部"]);
  const described=describePlayerMatch(winner.id,match);
  assert.deepEqual([described.opponent,described.opponentTeam,described.result,described.score],
    [opponent.name,"大会当時の卓球部","不戦勝",null]);
  assert.equal(filterPlayerMatchRecords(getRecords(),opponent.name).length,1);
  assert.equal(filterPlayerMatchRecords(getRecords(),"氏名要確認").length,0);
  assert.equal(filterPlayerMatchRecords(getRecords(),"大会当時の卓球部").length,1);
  assert.deepEqual(linked.slots.map(s=>[s.display_name,s.display_team]),[[winner.name,winner.team],[opponent.name,"大会当時の卓球部"]]);
  assert.deepEqual(linked.matches.map(m=>[m.loser_display_name,m.loser_display_team]),[[opponent.name,"大会当時の卓球部"]]);
  assert.deepEqual(sql.prepare("SELECT loser_name,loser_team,is_walkover,public_player_history FROM matches WHERE id='linked-walkover'").get(),
    {loser_name:unknown,loser_team:unknownTeam,is_walkover:1,public_player_history:0});
  const pub=require("../lib/public-players").create(db);
  assert.doesNotMatch(JSON.stringify(pub.playerPage(pub.pidOf(winner.id))),/氏名照合の合成大会/);
  db.updatePlayer(opponent.id,{name:"試験 改姓乙"});
  assert.equal(describePlayerMatch(winner.id,getRecords()[0]).opponent,"試験 改姓乙");
});

test("過去ダブルスの選手・相方・両方の対戦相手を照合後の氏名で出し、記録済みの当時所属を残す",()=>{
  const tid=db.createTournament({name:"ダブルス戦績の合成大会",date:"2025-09-01"}).id;
  const people=["架空 主選手甲","架空 相方甲","架空 主選手乙","架空 相方乙"]
    .map(name=>db.createPlayer({name,team:"現在の卓球部"}));
  const [a,b,c,d]=people;
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_id,loser_id,
    winner_name,loser_name,winner_team,loser_team,historical_winner_partner_name,historical_loser_partner_name,
    historical_winner_partner_id,historical_loser_partner_id,winner_sets,loser_sets)
    VALUES('linked-doubles',?,'混合ダブルス','決勝',7,'completed','historical_pdf',?,?,?,?,?,?,?, ?,?,?,3,1)`)
    .run(tid,a.id,c.id,"原本甲・原本乙","原本丙・原本丁","大会の所属甲","大会の所属乙","原本乙","原本丁",b.id,d.id);
  const {describePlayerMatch}=require("../public/shared/player-match-records");
  const descriptions=people.map(p=>describePlayerMatch(p.id,db.getPlayerMatchesForEdit(p.id)[0]));
  assert.deepEqual(descriptions.map(x=>[x.partner,x.opponent,x.opponentTeam]),[
    [b.name,c.name+"・"+d.name,"大会の所属乙"],
    [a.name,c.name+"・"+d.name,"大会の所属乙"],
    [d.name,a.name+"・"+b.name,"大会の所属甲"],
    [c.name,a.name+"・"+b.name,"大会の所属甲"],
  ]);
});

test("回戦まとめ入力は矛盾と未照合を保留し、安全な4人の戦績だけをまとめて保存する", () => {
  const event="一括ダブルス", r=linkedRoster(event,8,true);
  r[5].partner_player_id=null;
  const clear="原本p.2。勝者枠1。原本セット数 3-1。";
  store.seedRoster("test-cup",event,r,[
    candidate("決勝",1,2,clear),candidate("準決勝",1,3,clear),
    candidate("準決勝",4,2,"原本p.2。勝ち上がり線は枠4。試合・不戦は要確認。"),
    candidate("1回戦",5,6),candidate("1回戦",7,8,"原本p.2。枠8に取り消し線あり。"),
  ]);
  const pick=(candidate_no,winner_slot,kind="played")=>({candidate_no,winner_slot,kind});
  const batch=[pick(1,1),pick(2,1),pick(3,4),pick(4,5),pick(5,7,"walkover")];
  assert.deepEqual(store.getLedger("test-cup",event).candidates.map(c=>c.confirmed_winner_slot),[1,1,null,null,null]);
  const preview=store.addMatchBatch("test-cup",event,{batch,preview:true},"owner");
  assert.deepEqual(preview.add.map(p=>p.candidate_no),[1,2,5]);
  assert.deepEqual(preview.hold.map(p=>p.candidate_no),[3,4]);
  assert.equal(store.getLedger("test-cup",event).summary.matches,0);
  const apply={batch,batch_token:preview.batch_token,source_confirmed:true};
  assert.match(store.addMatchBatch("test-cup",event,{...apply,source_confirmed:false},"owner").error,/原本/);
  assert.match(store.addMatchBatch("test-cup",event,{...apply,batch_token:"stale"},"owner").error,/変わりました/);
  const added=store.addMatchBatch("test-cup",event,apply,"owner");
  assert.equal(added.added,3);
  for(const m of added.ledger.matches) {
    assert.equal(new Set([m.winner_id,m.loser_id,m.historical_winner_partner_id,m.historical_loser_partner_id]).size,4);
    assert.ok([m.winner_id,m.loser_id,m.historical_winner_partner_id,m.historical_loser_partner_id].every(Boolean));
  }
  assert.deepEqual(added.ledger.matches.map(m=>m.is_walkover).sort(),[0,0,1]);
  assert.deepEqual(added.ledger.matches.filter(m=>m.round==="決勝").map(m=>[m.winner_sets,m.loser_sets]),[[3,1]]);
  const alternate=store.addMatchBatch("test-cup",event,{batch:[pick(1,2)],preview:true},"owner");
  assert.equal(alternate.add.length,0);
  assert.match(alternate.hold[0].reason,/登録済み/);
  const replay=store.addMatchBatch("test-cup",event,{...apply,batch:[batch[0],batch[1],batch[4]]},"owner");
  assert.equal(replay.added,0);
  assert.equal(replay.existing.length,3);
  assert.equal(store.getLedger("test-cup",event).summary.matches,3);
});

test("回戦まとめ入力で明示したゲーム数と記載なしを保存し、保存済みの値と照合する",()=>{
  const event="合成の回戦別ゲーム数";
  store.seedRoster("test-cup",event,linkedRoster(event,8),[1,3,5,7].map(slot=>
    candidate("1回戦",slot,slot+1,`合成原本。勝者枠は${slot}。原本ゲーム数 3-1。`)));
  const legacy={candidate_no:1,winner_slot:1,kind:"played"};
  const batch=[
    {...legacy,winner_sets:9,loser_sets:0,evidence:"原本の再確認で9対0"},
    {candidate_no:2,winner_slot:3,kind:"played",winner_sets:null,loser_sets:null,evidence:"原本の再確認でゲーム数の記載なし"},
    {candidate_no:3,winner_slot:5,kind:"played"},
  ];
  const run=(batch,opts)=>store.addMatchBatch("test-cup",event,{batch,...opts},"owner");
  const preview=batch=>run(batch,{preview:true});
  const save=(batch,batch_token)=>run(batch,{batch_token,source_confirmed:true});
  const scores=rows=>rows.map(m=>[m.winner_slot,m.winner_sets,m.loser_sets]);
  const unchecked=preview([{...batch[0],evidence:""}]);
  assert.match(unchecked.hold[0].reason,/原本メモのゲーム数/);
  const planned=preview(batch);
  assert.deepEqual(scores(planned.add),[[1,9,0],[3,null,null],[5,3,1]]);
  for (const altered of [[{...batch[0],winner_sets:8},batch[1],batch[2]],
    [batch[0],{candidate_no:2,winner_slot:3,kind:"played"},batch[2]]]) {
    assert.match(save(altered,planned.batch_token).error,/確認後/);
  }
  assert.equal(store.getLedger("test-cup",event).matches.length,0);
  const saved=save(batch,planned.batch_token);
  assert.equal(saved.added,3);
  assert.deepEqual(scores(saved.ledger.matches),[[1,9,0],[3,0,0],[5,3,1]]);
  const replay=save(batch,planned.batch_token);
  assert.equal(replay.added,0);
  assert.deepEqual(scores(replay.existing),scores(planned.add));

  const different=[{...batch[0],winner_sets:8},{...batch[1],winner_sets:3,loser_sets:1},
    {...batch[2],winner_sets:null,loser_sets:null}];
  const conflicts=preview(different);
  assert.deepEqual(conflicts.existing,[]);
  assert.equal(conflicts.hold.length,3);
  assert.ok(conflicts.hold.every(row=>/登録済みのゲーム数/.test(row.reason)));
  assert.match(save(different,planned.batch_token).error,/確認後/);

  const pending={candidate_no:4,winner_slot:7,kind:"played"};
  const withLegacy=[legacy,pending];
  const checked=preview(withLegacy);
  assert.deepEqual(scores(checked.existing),[[1,9,0]]);
  sql.prepare("UPDATE matches SET loser_sets=1 WHERE id=?").run(saved.ledger.matches[0].id);
  assert.match(save(withLegacy,checked.batch_token).error,/確認後/);
  const mixed=[batch[0],pending];
  const current=preview(mixed);
  assert.match(current.hold[0].reason,/登録済みのゲーム数/);
  const result=save(mixed,current.batch_token);
  assert.equal(result.added,1);
  assert.deepEqual(scores(result.ledger.matches),[[1,9,1],[3,0,0],[5,3,1],[7,3,1]]);
});

test("不正なゲーム数の行だけを保留し、通常試合と記載なしの不戦勝を保存する",()=>{
  const event="合成のゲーム数検証";
  const batch=[
    {winner_sets:3,loser_sets:0},
    {kind:"walkover",winner_sets:null,loser_sets:null},
    {winner_sets:3}, {loser_sets:null}, {winner_sets:3,loser_sets:null},
    {winner_sets:"3",loser_sets:0}, {winner_sets:3,loser_sets:1.5},
    {winner_sets:10,loser_sets:0}, {winner_sets:3,loser_sets:-1}, {winner_sets:2,loser_sets:2}, {winner_sets:2,loser_sets:3},
    {kind:"walkover",winner_sets:3,loser_sets:0},
  ].map((row,i)=>({candidate_no:i+1,winner_slot:i*2+1,kind:"played",...row}));
  store.seedRoster("test-cup",event,linkedRoster(event,batch.length*2),batch.map(({winner_slot:w,kind})=>
    candidate("1回戦",w,w+1,kind==="walkover" ? `合成原本。枠${w+1}に取り消し線あり。` : "合成原本。")));
  const run=options=>store.addMatchBatch("test-cup",event,{batch,...options},"owner");
  const preview=run({preview:true});
  assert.deepEqual(preview.add.map(m=>[m.candidate_no,m.winner_sets,m.loser_sets]),[[1,3,0],[2,null,null]]);
  assert.deepEqual(preview.hold.map(m=>m.candidate_no),batch.slice(2).map(m=>m.candidate_no));
  assert.match(preview.hold.at(-1).reason,/不戦勝/);
  const saved=run({source_confirmed:true,batch_token:preview.batch_token});
  assert.equal(saved.added,2);
  assert.deepEqual(saved.ledger.matches.map(m=>[m.is_walkover,m.winner_sets,m.loser_sets]),[[0,3,0],[1,0,0]]);
});

test("台帳の原本ゲーム数は勝者枠とゲーム数の両方が確かな候補だけに付ける",()=>{
  const event="合成の原本ゲーム数候補";
  const cases=[
    ["勝者枠は2。原本ゲーム数 3-0。",[3,0],2],
    ["原本セット数 3-1。",null,null],
    ["勝者枠は5。原本セット数 3-1。原本ゲーム数 2-0。",null,null],
    ["勝者枠は7。原本ゲーム数 3-0。読み違いの可能性あり。",null,null],
    ["枠10に取り消し線あり。原本ゲーム数 3-0。",null,null],
    ["勝者枠は11。原本ゲーム数 10-9。",null,null],
    ["勝者枠は13。ゲーム数の記載なし。",null,null],
    ["原本ゲーム数 3-2。",[3,2],16],
    ["勝者枠は18。勝ち上がり線は枠17。原本ゲーム数 3-1。",null,null],
  ];
  store.seedRoster("test-cup",event,linkedRoster(event,cases.length*2),cases.map(([source],i)=>
    candidate("1回戦",i*2+1,i*2+2,`合成原本。${source}`)));
  assert.ok(store.addMatch("test-cup",event,matchData("2回戦",16,18),"owner").id);
  const {candidates}=store.getLedger("test-cup",event);
  assert.deepEqual(candidates.map(c=>[c.source_games,c.source_games_winner_slot]),cases.map(([,games,slot])=>[games,slot]));
});

test("原本の棄権枠を不戦勝として登録し、欠場記録や通常試合と区別する",()=>{
  const event="取り消し線の不戦勝", r=linkedRoster(event,8);
  store.seedRoster("test-cup",event,r,[
    candidate("1回戦",1,2,"原本p.1。枠2に取り消し線あり。"),
    candidate("1回戦",3,4,"原本p.1。棄権の取消線あり。"),
    candidate("1回戦",5,6,"原本p.1。勝者枠は6。枠6は棄権。"),
    candidate("1回戦",7,8,"原本p.1。枠8の棄権は要確認。"),
  ]);
  store.setDisposition("test-cup",event,2,{disposition:"absent",evidence:"原本で棄権を確認"},"owner");
  const ledger=()=>store.getLedger("test-cup",event);
  assert.deepEqual(ledger().candidates.map(c=>[c.walkover_note,c.walkover_winner_slot,c.confirmed_winner_slot]),[
    [true,1,null],[true,null,null],[true,null,null],[false,null,null],
  ]);
  const pending={candidate_no:1,winner_slot:1,kind:"played"};
  const preview=batch=>store.addMatchBatch("test-cup",event,{batch:[batch],preview:true},"owner");
  assert.match(preview(pending).hold[0].reason,/種別を確認/);
  const walkover={...pending,kind:"walkover"};
  const before=preview(walkover);
  assert.equal(before.add[0].loser_slot,2);
  assert.equal(ledger().matches.length,0);
  const save={batch:[walkover],batch_token:before.batch_token,source_confirmed:true};
  const result=store.addMatchBatch("test-cup",event,save,"owner");
  assert.equal(result.added,1);
  const [match]=result.ledger.matches;
  assert.deepEqual([match.is_walkover,match.winner_sets,match.loser_sets,match.winner_slot,match.loser_slot],[1,0,0,1,2]);
  assert.equal(db.getPlayer(r[0].player_id).walkovers.some(m=>m.id===match.id),true);
  assert.equal(db.getPlayer(r[0].player_id).matches.some(m=>m.id===match.id),false);
  assert.equal(store.addMatchBatch("test-cup",event,save,"owner").added,0);
  assert.equal(store.voidMatch("test-cup",event,match.id,"owner").slots[1].result,"欠場・取消");
});

test("旧取込の種別確認案内は通常試合でまとめて登録し、棄権の疑義は保留する",()=>{
  const event="合成原本の種別確認案内";
  const pendingSource="原本p.1 / 赤線の勝者は枠1。通常勝か不戦勝かを確認";
  const roster=linkedRoster(event,16);
  roster[11].player_id=null;
  store.seedRoster("test-cup",event,roster,[
    candidate("1回戦",1,2,pendingSource),
    candidate("1回戦",3,4,"枠3が進出。枠4は棄権ではない。"),
    candidate("1回戦",5,6,"勝者は枠5。不戦勝の可能性。"),
    candidate("1回戦",7,8,"原本p.1。枠8に取り消し線あり。"),
    candidate("1回戦",9,10,"原本p.1 / 赤線の勝者は枠9。通常勝か不戦勝か、選手IDを要確認。"),
    candidate("1回戦",11,12,"原本p.1 / 赤線の勝者は枠11。通常勝か不戦勝か、選手IDを要確認。"),
    candidate("1回戦",13,14,"枠13側の縦線は赤、枠14側の縦線は黒。勝者枠13。通常勝か不戦勝かは要確認。"),
    candidate("1回戦",15,16,"原本p.1。双方が赤のため勝者を要確認。"),
  ]);
  const ledger=store.getLedger("test-cup",event);
  assert.deepEqual(ledger.candidates.map(c=>[c.result_kind_pending,c.walkover_winner_slot,c.confirmed_winner_slot]),
    [[false,null,1],[true,null,null],[true,null,null],[false,7,null],
     [false,null,9],[false,null,11],[false,null,13],[false,null,null]]);
  assert.equal(ledger.candidates[0].source_winner_slot,1);
  const row={candidate_no:1,winner_slot:1,kind:"played"};
  const refusedWalkover=store.addMatchBatch("test-cup",event,{batch:[{...row,kind:"walkover"}],preview:true},"owner");
  assert.match(refusedWalkover.hold[0].reason,/種別/);
  const conflict=store.addMatchBatch("test-cup",event,{batch:[{...row,winner_slot:2}],preview:true},"owner");
  assert.match(conflict.hold[0].reason,/勝者が原本/);
  const manual={...matchData("1回戦",1,2),candidate_no:1};
  assert.match(store.addMatch("test-cup",event,{...manual,kind:"walkover",evidence:pendingSource},"owner").error,/棄権・不戦勝の記載/);
  assert.ok(store.addMatch("test-cup",event,{...manual,evidence:"",bracket_line:true,preview:true},"owner").advancement_token);
  const batch=[row,...[[3,5],[5,9],[6,11],[7,13]].map(([candidate_no,winner_slot])=>({candidate_no,winner_slot,kind:"played"}))];
  const preview=store.addMatchBatch("test-cup",event,{batch,preview:true},"owner");
  assert.deepEqual(preview.add.map(m=>m.winner_slot),[1,9,13]);
  assert.match(preview.hold.find(m=>m.candidate_no===3).reason,/試合の種別/);
  assert.match(preview.hold.find(m=>m.candidate_no===6).reason,/選手ID/);
  const saved=store.addMatchBatch("test-cup",event,{batch,batch_token:preview.batch_token,source_confirmed:true},"owner");
  assert.equal(saved.added,3);
  assert.deepEqual(saved.ledger.matches.map(m=>[m.is_walkover,m.winner_sets,m.loser_sets]),[[0,0,0],[0,0,0],[0,0,0]]);
});

test("氏名の横線やキは棄権として扱い、勝ち上がり線だけの試合とは区別する",()=>{
  const event="合成原本の棄権記号";
  const result=store.seedRoster("test-cup",event,linkedRoster(event,10),[
    candidate("1回戦",1,2,"原本p.1。枠2の氏名に横の罫線あり。枠1が進出。"),
    candidate("1回戦",3,4,"原本p.1。枠4に「キ」。枠3が進出。"),
    candidate("1回戦",5,6,"原本p.1。枠5はキ。枠6は棄権。"),
    candidate("1回戦",7,8,"原本p.1。勝者枠は7。通常勝か不戦勝かを確認。枠8に「キ」の有無は要確認。"),
    candidate("1回戦",9,10,"原本p.1。勝者枠は9。ゲーム数の記載なし。"),
  ]);
  assert.deepEqual(result.candidates.map(c=>[c.result_kind_pending,c.walkover_winner_slot,c.confirmed_winner_slot]),
    [[false,1,null],[false,3,null],[true,null,null],[true,null,null],[false,null,9]]);
  const batch=[1,2].map((candidate_no,i)=>({candidate_no,winner_slot:1+i*2,kind:"walkover"}));
  assert.equal(store.addMatchBatch("test-cup",event,{batch,preview:true},"owner").add.length,2);
});

test("種別の確認と原本メモの訂正を回戦まとめ入力だけで登録できる",()=>{
  const event="合成の回戦まとめ入力";
  store.seedRoster("test-cup",event,linkedRoster(event,6),[
    candidate("1回戦",1,2,"原本p.1。勝者は枠1。不戦勝の可能性。"),
    candidate("1回戦",3,4,"原本p.1。棄権の取り消し線あり。"),
    candidate("1回戦",5,6,"原本p.1。勝者枠は5。"),
  ]);
  const batch=[
    {candidate_no:1,winner_slot:1,kind:"played",verified_kind:true},
    {candidate_no:2,winner_slot:3,kind:"walkover",verified_kind:true},
    {candidate_no:3,winner_slot:6,kind:"played",verified_kind:true},
  ];
  const preview=()=>store.addMatchBatch("test-cup",event,{batch,preview:true},"owner");
  const first=preview();
  assert.deepEqual(first.add.map(m=>m.winner_slot),[1]);
  assert.match(first.hold[0].reason,/棄権・不戦勝の記載/);
  assert.match(first.hold[1].reason,/勝者が原本/);
  batch[1].evidence="原本p.1。枠3に取り消し線あり。";
  assert.match(preview().hold[0].reason,/棄権・不戦勝の記載/);
  batch[1].evidence="原本p.1。枠4に取り消し線あり。";
  batch[2].evidence="原本p.1。勝者枠は6。";
  const checked=preview();
  assert.deepEqual(checked.add.map(m=>[m.winner_slot,m.kind]),[[1,"played"],[3,"walkover"],[6,"played"]]);
  assert.deepEqual(checked.hold,[]);
  assert.equal(store.getLedger("test-cup",event).matches.length,0);
  const saved=store.addMatchBatch("test-cup",event,{batch,batch_token:checked.batch_token,source_confirmed:true},"owner");
  assert.equal(saved.added,3);
  assert.deepEqual(saved.ledger.matches.map(m=>[m.winner_slot,m.is_walkover]).sort((a,b)=>a[0]-b[0]),[[1,0],[3,1],[6,0]]);
});

test("大会当日の対戦も種別を保留した場合は過去大会の確認待ちに表示する",()=>{
  const event="合成の大会当日記録";
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,review_state,review_note,winner_name,loser_name)
    VALUES('live-void-check','test-cup',?,'1回戦',1,'void','recheck','合成の両者棄権','見本甲','見本乙')`).run(event);
  assert.ok(store.overview("test-cup").events.includes(event));
  const ledger=store.getLedger("test-cup",event);
  assert.equal(ledger.matches.length,0);
  assert.deepEqual(ledger.recheck.map(m=>[m.id,m.review_note,m.identity_editable]),
    [["live-void-check","合成の両者棄権",false]]);
});

test("進行用の棄権と対戦なし進出を再入力しても確定済みの後続戦を変えない",()=>{
  const t=db.createTournament({name:"合成の進行用再入力大会"}),event="男子シングルス";
  const put=sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,match_no,status,review_state,
    player1_name,player2_name,player1_entrant_id,player2_entrant_id,next_match_id,next_slot,winner_name,loser_name,winner_sets,loser_sets)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  put.run("live-reentry-final",t.id,event,"決勝",1,1,"completed","","見本甲","見本丁","a","d",null,null,"見本丁","見本甲",3,1);
  put.run("live-reentry-semi",t.id,event,"準決勝",2,2,"void","recheck","見本甲","見本乙","a","b","live-reentry-final",1,"見本甲","見本乙",0,0);
  put.run("live-reentry-opening",t.id,event,"1回戦",3,3,"void","recheck","見本乙","見本丙","b","c","live-reentry-semi",2,"見本乙","見本丙",0,0);
  const later=()=>sql.prepare("SELECT * FROM matches WHERE id='live-reentry-final'").get();
  const before=later();
  const save=(id,data)=>store.saveBracketReentry(t.id,event,"live-reentry-"+id,data,"test");
  const advance={bracket_outcome:"unopposed",winner_lane:1,evidence:"合成原本で進出確認"};
  assert.match(save("semi",{...advance,preview:true}).error,/先に/);
  const absent={bracket_outcome:"both_withdrew",evidence:"合成原本で両者に棄権記号を確認"};
  const pending=store.getLedger(t.id,event);
  assert.deepEqual(pending.recheck.map(m=>m.bracket_reentry),[true,true]);
  const pre=save("opening",{...absent,preview:true});
  assert.ok(pre.token);
  assert.ok(save("opening",{...absent,token:"stale",attested:true}).error);
  assert.equal(save("opening",{...absent,token:pre.token,attested:true}).ledger.bracket_records.length,1);
  assert.match(save("semi",{...advance,winner_lane:2,preview:true}).error,/一致しません/);
  const next=save("semi",{...advance,preview:true});
  const done=save("semi",{...advance,token:next.token,attested:true});
  assert.deepEqual(done.ledger.recheck,[]);
  assert.deepEqual(done.ledger.bracket_records.map(m=>[m.bracket_outcome,m.advancing]),[["unopposed","見本甲"],["both_withdrew",""]]);
  assert.ok(store.overview(t.id).events.includes(event));
  assert.deepEqual(later(),before);
  for(const row of sql.prepare("SELECT * FROM matches WHERE tournament_id=? AND status='void'").all(t.id)) {
    assert.equal(row.winner_name,"");
    assert.equal(row.loser_name,"");
    assert.equal(row.winner_rating_delta,0);
  }
});

test("勝ち上がり線を原本で確認した試合は、ゲーム数・メモなしで手動登録できる", () => {
  const event="原本線の直接入力", r=linkedRoster(event,6);
  const result=store.seedRoster("test-cup",event,r,[
    candidate("決勝",1,2,"原本p.2。勝ち上がり線は枠1。"),
    candidate("準決勝",1,3,"原本p.2。勝ち上がり線は枠1。"),
    candidate("準決勝",2,4,"枠2が進出、枠4は取消線あり。"),
    candidate("準々決勝",2,5,"原本p.3。勝ち上がり線は枠2。勝者枠5。"),
  ]);
  assert.deepEqual(result.candidates.map(c=>c.source_winner_slot),[1,1,null,null]);
  const data={...matchData("決勝",1,2),candidate_no:1,evidence:"",bracket_line:true};
  assert.match(store.addMatch("test-cup",event,{...data,kind:"walkover"},"owner").error,/不戦/);
  assert.match(store.addMatch("test-cup",event,data,"owner").error,/確認してから/);
  const preview=store.addMatch("test-cup",event,{...data,preview:true},"owner");
  assert.deepEqual(preview.advancement,[]);
  const saved=store.addMatch("test-cup",event,{...data,advancement_token:preview.advancement_token},"owner");
  assert.ok(saved.id,saved.error);
  const row=sql.prepare("SELECT review_note,winner_sets,loser_sets,public_player_history FROM matches WHERE id=?").get(saved.id);
  assert.match(row.review_note,/原本の勝ち上がり線で通常試合の勝敗を確認。 原本p.2/);
  assert.deepEqual([row.winner_sets,row.loser_sets,row.public_player_history],[0,0,0]);
});

test("勝ち上がり線確認は管理者でも未照合の選手IDを通さない", () => {
  const event="勝ち上がり線 ID検証";
  store.seedRoster("test-cup",event,roster);
  const response=store.addMatch("test-cup",event,{...matchData("決勝",1,2),bracket_line:true,evidence:"",preview:true},"owner");
  assert.match(response.error,/両選手を別々の選手ID/);
});

test("先に上位回戦で敗退した選手を下位回戦の勝者として登録できる", () => {
  const event="上位から手入力", r=linkedRoster(event,4);
  store.seedRoster("test-cup",event,r,[candidate("1回戦",2,3)]);
  const final=store.addMatch("test-cup",event,matchData("決勝",1,2),"owner");
  assert.ok(final.id,final.error);
  assert.deepEqual(final.ledger.candidates[0].advanced_slots,[2]);
  const data={...matchData("1回戦",2,3),candidate_no:1};
  assert.match(store.addMatch("test-cup",event,{...data,winner_slot:3,loser_slot:2},"owner").error,/後の回戦に進出済み/);
  const preview=store.addMatch("test-cup",event,{...data,preview:true},"owner");
  const saved=store.addMatch("test-cup",event,{...data,advancement_token:preview.advancement_token},"owner");
  assert.ok(saved.id,saved.error);
  assert.equal(saved.ledger.candidates.length,0);
  const rows=db.getPlayer(r[1].player_id).matches;
  assert.equal(rows.find(m=>m.round==="決勝").loser_id,r[1].player_id);
  assert.equal(rows.find(m=>m.round==="1回戦").winner_id,r[1].player_id);
});

test("確認待ちの敗者を変更しても、元の敗者や下位候補を誤登録しない", () => {
  const event="敗者の変更", r=linkedRoster(event,6,true);
  store.seedRoster("test-cup",event,r,[candidate("準決勝",1,2),candidate("1回戦",1,4),candidate("準決勝",1,5)]);
  const data={...matchData("準決勝",1,3),candidate_no:1};
  assert.match(store.addMatch("test-cup",event,{...data,loser_slot:5,preview:true},"owner").error,/別の確認待ち行/);
  assert.match(store.addMatch("test-cup",event,{...data,candidate_no:9},"owner").error,/開き直して/);
  assert.match(store.addMatch("test-cup",event,data,"owner").error,/確認してから/);
  const preview=store.addMatch("test-cup",event,{...data,preview:true},"owner");
  assert.deepEqual(preview.advancement,[]);
  assert.equal(store.getLedger("test-cup",event).summary.matches,0);
  assert.match(store.addMatch("test-cup",event,{...data,loser_slot:6,advancement_token:preview.advancement_token},"owner").error,/変わりました/);
  const saved=store.addMatch("test-cup",event,{...data,advancement_token:preview.advancement_token},"owner");
  assert.ok(saved.id,saved.error);
  assert.deepEqual(saved.ledger.candidates.map(c=>c.candidate_no),[2,3]);
  assert.ok(saved.ledger.pending.some(s=>s.slot===2));
  assert.ok(!saved.ledger.pending.some(s=>s.slot===3));
  for (const slot of [r[0],r[2]]) for (const id of [slot.player_id,slot.partner_player_id]) {
    assert.equal(db.getPlayer(id).matches[0].id,saved.id);
  }
  for (const slot of [r[1],r[3]]) assert.equal(db.getPlayer(slot.player_id).matches.length,0);
  const reopened=store.voidMatch("test-cup",event,saved.id,"owner").candidates[0];
  assert.deepEqual([reopened.slot_a,reopened.slot_b],[1,3]);
  assert.match(reopened.source,/原本の確認が必要/);
});

test("決勝の両出場枠の前の勝利を、表示した分だけ確定して一緒に取り消す", () => {
  const event="自動反映の決勝", r=linkedRoster(event,8);
  store.seedRoster("test-cup",event,r,[
    candidate("決勝",1,2), candidate("準決勝",1,3),
    candidate("準決勝",4,2,"原本p.1。C勝者枠4対D勝者枠2。D勝者枠2が勝利、原本セット数は3-1。"),
    candidate("準々決勝",1,5), candidate("準々決勝",2,6),
    candidate("準々決勝",3,7), candidate("準々決勝",4,8)
  ]);
  const independent=store.addMatch("test-cup",event,matchData("準々決勝",4,8),"owner");
  assert.ok(independent.id,independent.error);
  const data=matchData("決勝",1,2);
  const p=store.addMatch("test-cup",event,{...data,preview:true},"owner");
  assert.deepEqual(p.advancement.map(s=>[s.round,s.winner_slot,s.loser_slot]),[
    ["準決勝",1,3],["準決勝",2,4],["準々決勝",1,5],["準々決勝",2,6]
  ]);
  assert.equal(store.getLedger("test-cup",event).matches.length,1);
  assert.match(store.addMatch("test-cup",event,{...data,advancement_token:"expired"},"owner").error,/変わりました/);
  const saved=store.addMatch("test-cup",event,{...data,advancement_token:p.advancement_token},"owner");
  assert.ok(saved.id,saved.error);
  assert.equal(saved.ledger.summary.champion,1);
  assert.deepEqual(saved.advancement,p.advancement);
  const auto=sql.prepare("SELECT winner_sets,loser_sets,public_player_history FROM matches WHERE historical_advancement_from=?").all(saved.id);
  assert.deepEqual(auto,Array.from({length:4},()=>({winner_sets:3,loser_sets:1,public_player_history:0})));
  const undone=store.voidMatch("test-cup",event,saved.id,"owner");
  assert.deepEqual(undone.matches.map(m=>m.id),[independent.id]);
  assert.equal(undone.candidates.length,6);
  assert.equal(undone.summary.champion,null);
});

test("別の候補、原本との矛盾、ID未照合、試合実施の疑義、欠場、不戦勝を通常勝利にしない", () => {
  const event="自動反映の除外", r=linkedRoster(event,10);
  r[5].player_id=null;
  store.seedRoster("test-cup",event,r,[
    candidate("準々決勝",1,3),
    candidate("準々決勝",1,4),
    candidate("3回戦",1,5,"原本p.1 赤線あり。試合実施区分を原本で要確認。"),
    candidate("2回戦",1,6),
    candidate("準々決勝",2,7,"原本p.1 棄権の取消線あり。"),
    candidate("3回戦",2,8,"原本p.1 原本セット数 3-1。相手は推定。"),
    candidate("2回戦",2,9),
    candidate("1回戦",1,10,"原本p.1。赤線の勝者枠は10。原本セット数 3-1。")
  ]);
  store.setDisposition("test-cup",event,9,{disposition:"absent",evidence:"棄権を確認"},"owner");
  const data=matchData("準決勝",1,2);
  const p=store.addMatch("test-cup",event,{...data,preview:true},"owner");
  assert.deepEqual(p.advancement,[]);
  const saved=store.addMatch("test-cup",event,{...data,advancement_token:p.advancement_token},"owner");
  assert.equal(saved.ledger.matches.length,1);
  assert.equal(saved.ledger.candidates.length,8);

  const walk="不戦勝からは自動反映なし";
  store.seedRoster("test-cup",walk,linkedRoster(walk,3),[candidate("準決勝",1,3)]);
  const walkover={...matchData("決勝",1,2,"walkover"),evidence:"原本に枠2は棄権と記載",preview:true};
  assert.deepEqual(store.addMatch("test-cup",walk,walkover,"owner").advancement,[]);
});

test("上位の対戦に出た両方の勝ち上がりを、ゲーム数の記録がなくても1回戦まで登録する", () => {
  const event="ゲーム数なしの勝ち上がり", r=linkedRoster(event,10);
  store.seedRoster("test-cup",event,r,[
    candidate("準決勝",1,3,"原本p.2。朱線で勝ち上がりを確認。ゲーム数の記載なし。"),
    candidate("準決勝",2,4),
    candidate("準々決勝",1,5,"原本p.2。勝者枠は1。"),
    candidate("1回戦",6,1,"原本p.2。通常試合。勝者枠1。得ゲーム数は記載なし。"),
    candidate("1回戦",2,7,"原本p.2。勝ち上がり線あり。"),
    candidate("準々決勝",2,8,"赤線あり。ただし対戦カードが見つからない。"),
    candidate("2回戦",1,9,"原本p.2。赤線は未確認。"),
    candidate("2回戦",2,10,"原本p.2。組み合わせ表のみ。"),
  ]);
  const data=matchData("決勝",1,2);
  const preview=store.addMatch("test-cup",event,{...data,preview:true},"owner");
  assert.deepEqual(preview.advancement.map(m=>[m.round,m.winner_slot,m.loser_slot,m.sets]),[
    ["準決勝",1,3,null],["準決勝",2,4,[3,1]],["準々決勝",1,5,null],["1回戦",1,6,null],["1回戦",2,7,null],
  ]);
  const saved=store.addMatch("test-cup",event,{...data,advancement_token:preview.advancement_token},"owner");
  assert.ok(saved.id,saved.error);
  assert.deepEqual(saved.ledger.candidates.map(c=>c.candidate_no),[6,7,8]);
  const rows=sql.prepare("SELECT winner_id,loser_id,winner_sets,loser_sets FROM matches WHERE historical_advancement_from=? ORDER BY rowid").all(saved.id);
  assert.deepEqual(rows.map(m=>[m.winner_id,m.loser_id,m.winner_sets,m.loser_sets]),[
    [r[0].player_id,r[2].player_id,0,0],[r[1].player_id,r[3].player_id,3,1],[r[0].player_id,r[4].player_id,0,0],
    [r[0].player_id,r[5].player_id,0,0],[r[1].player_id,r[6].player_id,0,0],
  ]);
  assert.equal(store.voidMatch("test-cup",event,saved.id,"owner").matches.length,0);
});

test("準決勝からのダブルスの自動反映も4選手にだけ記録し、申込を変更しない", () => {
  const event="自動反映のダブルス", r=linkedRoster(event,4,true);
  const source="原本p.1。赤線・セット数 2-0 を確認。";
  store.seedRoster("test-cup",event,r,[candidate("準々決勝",1,3,source),candidate("準々決勝",2,4,source)]);
  const before=db.getEntrants("test-cup");
  const data=matchData("準決勝",1,2);
  const p=store.addMatch("test-cup",event,{...data,preview:true},"owner");
  assert.equal(p.advancement.length,2);
  const saved=store.addMatch("test-cup",event,{...data,advancement_token:p.advancement_token},"owner");
  for(const [winner,loser] of [[r[0],r[2]],[r[1],r[3]]]){
    for(const player of [winner.player_id,winner.partner_player_id,loser.player_id,loser.partner_player_id]){
      const row=db.getPlayer(player).matches.find(m=>m.event===event&&m.round==="準々決勝");
      assert.deepEqual([row.winner_id,row.winner_partner_id,row.loser_id,row.loser_partner_id],
        [winner.player_id,winner.partner_player_id,loser.player_id,loser.partner_player_id]);
    }
  }
  assert.deepEqual(db.getEntrants("test-cup"),before);
  assert.deepEqual(summarizeEntries(db.getEntrants("test-cup")),summarizeEntries(before));
  db.deleteMatch(saved.id);
  assert.equal(store.getLedger("test-cup",event).matches.length,0);
  assert.equal(store.getLedger("test-cup",event).candidates.length,2);
});

test("過去のダブルスの個別照合では両選手の当時所属を記録し、登録所属と勝敗を残す", () => {
  const t=db.createTournament({name:"現在所属の選択の検証",date:"2025-07-01"});
  const event="女子ダブルス", matchId="affiliation-choice-doubles";
  const [a,b,c,d]=["架空 杏子","合成 空子","試験 波子","検証 風子"].map((name,i)=>
    db.createPlayer({name,team:["登録第一クラブ","登録第二クラブ","登録第三クラブ","登録第三クラブ"][i]}));
  db.addAffiliation(a.id,{team:"兼所属卓球部"});
  store.seedRoster(t.id,event,[
    {slot:1,name:a.name,team:"大会第一クラブ",partner_name:b.name,partner_team:"大会第二クラブ"},
    {slot:2,name:c.name,team:c.team,player_id:c.id,partner_name:d.name,partner_team:d.team,partner_player_id:d.id}
  ]);
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,
    winner_team,loser_team,historical_winner_partner_name,historical_loser_partner_name,loser_id,historical_loser_partner_id,winner_sets,loser_sets)
    VALUES(?,?,?,'決勝',7,'completed','historical_pdf',?,?,'大会第一クラブ / 大会第二クラブ',?,?,?,?,?,3,2)`)
    .run(matchId,t.id,event,a.name,c.name,c.team,b.name,d.name,c.id,d.id);
  const request={winner_side:"winner",sides:{winner:[{number:a.player_no},{number:b.player_no}]}};
  const save=data=>db.saveHistoricalMatchReview(t.id,event,matchId,{...request,...data},"owner");
  const first=save({preview:true});
  assert.equal(Object.hasOwn(first,"affiliation_conflicts"),false);
  assert.equal(db.getPlayer(a.id).team,"登録第一クラブ");
  assert.deepEqual(db.getTournamentAffiliations(a.id,a.team).tournament_affiliations,[]);
  assert.equal(save({token:first.token,attested:true,affiliation_choices:{[a.player_no]:"source"}}).error,undefined);
  assert.equal(db.getPlayer(a.id).team,"登録第一クラブ");
  assert.equal(db.getPlayer(b.id).team,"登録第二クラブ");
  assert.deepEqual(db.currentAffiliations(a.id).map(x=>x.team),["登録第一クラブ","兼所属卓球部"]);
  assert.equal(db.getTournamentAffiliations(a.id,a.team).display_team,"大会第一クラブ");
  assert.equal(db.getTournamentAffiliations(b.id,b.team).display_team,"大会第二クラブ");
  const match=sql.prepare("SELECT * FROM matches WHERE id=?").get(matchId);
  assert.deepEqual([match.winner_id,match.historical_winner_partner_id,match.winner_team,match.winner_sets,match.loser_sets],
    [a.id,b.id,"大会第一クラブ / 大会第二クラブ",3,2]);
  assert.deepEqual(store.getLedger(t.id,event).slots.slice(0,1).map(x=>[x.team,x.partner_team]),
    [["大会第一クラブ","大会第二クラブ"]]);
});

test("古い出場枠の照合では開始・終了日を推定せず、より新しい大会の所属を優先する", () => {
  const t=db.createTournament({name:"古い大会",date:"2024-07-01"}), event="男子シングルス";
  const newer=db.createTournament({name:"新しい大会",date:"2025-07-01"});
  const a=db.createPlayer({name:"架空 改一",team:"登録卓球部"});
  store.seedRoster(t.id,event,[{slot:1,name:a.name,team:"大会卓球部"},{slot:2,name:"架空 改二",team:"検証卓球部"}]);
  const save=data=>db.saveHistoricalIdentity(t.id,event,{slot:1,number:a.player_no,...data},"owner");
  store.seedRoster(newer.id,event,[{slot:1,name:a.name,team:"最新大会クラブ",player_id:a.id},
    {slot:2,name:"架空 改二",team:"検証卓球部"}]);
  const preview=save({preview:true});
  assert.deepEqual(preview.first,{name:a.name,team:"最新大会クラブ"});
  assert.equal(store.getIdentitySlot(t.id,event,1).player_id,null);
  const result=save({identity_token:preview.identity_token,attested:true,affiliation_choices:{[a.player_no]:"source"}});
  assert.equal(result.slots[0].player_id,a.id);
  assert.equal(result.slots[0].team,"大会卓球部");
  assert.equal(db.getPlayer(a.id).team,"登録卓球部");
  const timeline=db.getTournamentAffiliations(a.id,a.team);
  assert.equal(timeline.display_team,"最新大会クラブ");
  assert.deepEqual(timeline.tournament_affiliations.map(a=>[a.date,a.team]),
    [["2025-07-01","最新大会クラブ"],["2024-07-01","大会卓球部"]]);
  assert.equal(db.getPlayers({showTournamentTeam:true,search:"最新大会クラブ"})[0].id,a.id);
  assert.deepEqual(db.getPlayers({showTournamentTeam:true,team:"最新大会クラブ"}).map(p=>p.id),[a.id]);
  assert.deepEqual(db.getPlayers({team:"登録卓球部"}).map(p=>p.id),[a.id]);
  assert.equal(db.getPlayers({showTournamentTeam:true,team:"登録卓球部"}).some(p=>p.id===a.id),false);
  const candidate=db.historicalIdentityCandidates({tournament_id:t.id,event,name:a.name,team:"大会卓球部"}).first.find(p=>p.number===a.player_no);
  assert.equal(candidate.team,"最新大会クラブ");
  const suggestions=db.suggestPlayers(a.player_no,"大会卓球部",5,{requireNumber:true,historical:{tid:t.id,event}});
  assert.equal(suggestions[0].team,"最新大会クラブ");
  assert.equal(db.suggestPlayers(a.player_no,"登録卓球部",5,{requireNumber:true})[0].team,"登録卓球部");
  const fixed=db.createPlayer({name:"修正確認 耀",team:"別登録クラブ"});
  const replace=store.setIdentity(t.id,event,{slot:1,number:fixed.player_no,replace_identity:true,preview:true},"owner");
  const correction=store.setIdentity(t.id,event,{slot:1,number:fixed.player_no,replace_identity:true,attested:true,
    identity_token:replace.identity_token},"owner");
  assert.ok(!correction.error,correction.error);
  assert.deepEqual(db.getTournamentAffiliations(fixed.id,fixed.team).tournament_affiliations.map(a=>a.team),["大会卓球部"]);
  assert.deepEqual(db.getTournamentAffiliations(a.id,a.team).tournament_affiliations.map(a=>a.team),["最新大会クラブ"]);
});

test("大会履歴は予定日・欠場・所属不明を除き、同じ最新日に異所属なら自動採用しない", () => {
  const p=db.createPlayer({name:"仮名 複数所属",team:"登録クラブ"});
  const partner=db.createPlayer({name:"仮名 ペア選手",team:"ペア登録クラブ"});
  const event="男子シングルス";
  for (const [i,date,team,absent] of [
    [1,"2025-07-01","旧クラブ",false],[2,"2026-09-01","学校卓球部",false],
    [3,"2026-09-01","地域クラブ",false],[4,"2026-10-11","所属要確認",false],
    [5,"2026-10-12","欠場時のクラブ",true],[6,"2099-04-01","未来クラブ",false],
  ]) {
    const t=db.createTournament({name:"合成大会"+i,date});
    assert.ok(!store.seedRoster(t.id,event,[{slot:1,name:p.name,team,player_id:p.id},
      {slot:2,name:partner.name,team:partner.team,player_id:partner.id}]).error);
    if (absent) assert.equal(store.setDisposition(t.id,event,1,{disposition:"absent",evidence:"合成原本で欠場確認"},"owner").slots[0].disposition,"absent");
  }
  const t=db.createTournament({name:"合成ダブルス原本",date:"2025-08-03"});
  const doubles="男子ダブルス";
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,
    winner_id,historical_winner_partner_id,winner_name,historical_winner_partner_name,winner_team)
    VALUES('tournament-affiliation-fallback',?,?,'決勝',7,'completed','historical_pdf',?,?,?,?,'主のクラブ / 相方のクラブ')`)
    .run(t.id,doubles,p.id,partner.id,p.name,partner.name);
  const result=db.getTournamentAffiliations(p.id,p.team);
  assert.equal(result.latest_tournament_team_conflict,true);
  assert.equal(result.display_team,undefined);
  assert.deepEqual(new Set(result.tournament_affiliations.map(a=>a.team)),
    new Set(["学校卓球部","地域クラブ","主のクラブ","旧クラブ"]));
  assert.equal(db.getTournamentAffiliations(partner.id,partner.team).tournament_affiliations.find(a=>a.tournament_id===t.id).team,
    "相方のクラブ");
  assert.equal(db.getTournamentAffiliations(p.id,"学校卓球部").display_team,"学校卓球部");
});

test("中学生の過去大会は学校の略称を正式名で表示し、原本の表記を照合キーとして保持する", () => {
  const t = db.createTournament({name:"合成中学新人戦",date:"2025-11-24"});
  const general = db.createTournament({name:"合成一般大会",date:"2025-11-24"});
  const event="男子シングルス";
  const first=db.createPlayer({name:"架空 星一",team:"架空星見中学校"});
  const second=db.createPlayer({name:"架空 海一",team:"架空海見中学校"});
  const roster=[
    {slot:1,name:first.name,team:"架空星見",player_id:first.id},
    {slot:2,name:second.name,team:"架空海見中",player_id:second.id},
  ];
  for(const tournament of [t,general]){
    assert.ok(!store.seedRoster(tournament.id,event,roster).error);
    const scored=store.addMatch(tournament.id,event,{round:"1回戦",winner_slot:1,loser_slot:2,kind:"played",
      winner_sets:3,loser_sets:1,evidence:"合成原本照合"},"test");
    assert.ok(!scored.error,scored.error);
  }
  const ledger=store.getLedger(t.id,event);
  assert.deepEqual(ledger.slots.map(s=>s.team),["架空星見","架空海見中"]);
  assert.deepEqual(ledger.slots.map(s=>s.display_team),["架空星見中学校","架空海見中学校"]);
  assert.deepEqual([ledger.matches[0].winner_display_team,ledger.matches[0].loser_display_team],["架空星見中学校","架空海見中学校"]);
  assert.equal(ledger.matches[0].loser_team,"架空海見中");
  assert.equal(ledger.slots[1].result,"敗戦確認済");
  assert.deepEqual(store.getLedger(general.id,event).slots.map(s=>s.display_team),["架空星見","架空海見中"]);
});

test("指定校の略称は完全一致だけで展開し、別の学校種・部分一致・所属期間外を除く",()=>{
  const {schoolName,affiliationMatch}=require("../lib/historical-affiliation");
  for(const stem of ["共栄","北","幣舞","景雲","富原","鳥取","茶内","桜が丘"]) {
    for(const s of ["","中","中学","中学校"])assert.equal(schoolName(stem+s),stem+"中学校");
  }
  for(const [short,official] of Object.entries({江南:"江南高校",湖陵:"釧路湖陵高校",東:"釧路東高校",北陽:"北陽高校",明輝:"釧路明輝高校"})) {
    for(const s of ["","高","高校","高等学校"])assert.equal(schoolName(short+s),official);
    assert.equal(schoolName("釧路"+short+"高校"),official);
  }
  assert.equal(schoolName("北見"),"");
  assert.equal(schoolName("北クラブ"),"");
  assert.equal(schoolName("標茶"),"");
  assert.equal(schoolName("標茶","中学生"),"標茶中学校");
  const day="2025-04-01",person={team:"釧路東高校"};
  assert.equal(affiliationMatch(person,"東",day,[],"中学生"),null);
  assert.equal(affiliationMatch(person,"東",day,[{team:"釧路東高校",end_date:day}]),null);
  assert.equal(affiliationMatch(person,"東",day,[{team:"釧路東高校",start_date:"2025-04-02"}]),null);
  assert.equal(affiliationMatch(person,"東",day,[{team:"釧路東高校",start_date:day}]).rank,2);
  assert.equal(affiliationMatch({team:"北"},"北",day,[]).eligible,false);
  assert.equal(affiliationMatch({team:"北中学校",gender:"male"},"北",day,[],"女子単").eligible,false);
});

test("大会日の所属を同名候補の上位に出し、候補8件外・相方・同姓同名・現所属を保護する",()=>{
  const tid=db.createTournament({name:"照合合成大会",date:"2024-11-04"}).id;
  const event="女子ダブルス", name="照合例 甲";
  for(let i=0;i<9;i++)db.createPlayer({gender:"female",name,team:"合成団体"+i});
  const a=db.createPlayer({gender:"female",name,team:"現在クラブ"});
  db.addAffiliation(a.id,{team:"釧路江南高校",start_date:"2023-04-01",end_date:"2025-04-01"});
  const mate=db.createPlayer({gender:"female",name:"照合例 乙",team:"釧路明輝高校"});
  const roster=[{slot:1,name,team:"江南",partner_name:mate.name,partner_team:"明輝"},
    {slot:2,name:"相手選手甲",team:"合成団体",partner_name:"相手選手乙",partner_team:"合成団体"}];
  assert.ok(!store.seedRoster(tid,event,roster).error);
  const options=()=>db.historicalSlotRegistrationOptions(store.getIdentitySlot(tid,event,1));
  const initial=options();
  assert.equal(initial.first[0].number,a.player_no);
  assert.equal(initial.first[0].preferred,true);
  assert.equal(initial.first[0].evidence,"大会日の所属履歴");
  assert.equal(initial.partner[0].preferred,true);
  assert.equal(db.suggestPlayers(name,"江南",5,{requireNumber:true,historical:{tid,event}})[0].player_no,a.player_no);
  assert.equal(store.getIdentitySlot(tid,event,1).player_id,null);
  const duplicate=db.createPlayer({gender:"female",name,team:"江南高校"});
  assert.ok(!options().first.some(x=>x.preferred));
  assert.match(options().guidance.first.hold,/同名/);
  const saved=store.setIdentity(tid,event,{slot:1,number:a.player_no,partner_number:mate.player_no},"test");
  assert.equal(saved.slots[0].display_team,"江南高校 / 釧路明輝高校");
  assert.equal(saved.slots[0].team,"江南");
  assert.equal(db.getPlayer(a.id).team,"現在クラブ");
  assert.notEqual(duplicate.id,a.id);
});

test("同じ大会の別種目で照合した当時所属を参照し、略称でも一括照合する。相方の所属は借りない",()=>{
  const tid=db.createTournament({name:"架空の所属照合",date:"2023-04-10"}).id;
  const person=db.createPlayer({name:"照合 架空丙",team:"現在の所属"});
  const event="男子シングルス", doubles="男子ダブルス";
  assert.ok(!store.seedRoster(tid,event,[{slot:1,name:person.name,team:"湖陵"},{slot:2,name:"対戦者例",team:"別所属"}]).error);
  const options=()=>db.historicalSlotRegistrationOptions(store.getIdentitySlot(tid,event,1));
  assert.ok(!options().first.some(c=>c.preferred));
  assert.equal(options().guidance.first.source,"湖陵");
  assert.match(options().guidance.first.hold,/当時の所属/);
  assert.ok(!store.seedRoster(tid,doubles,[
    {slot:1,name:"別選手甲",team:"北陽",partner_name:person.name,partner_team:"釧路湖陵高校",partner_player_id:person.id},
    {slot:2,name:"別選手乙",team:"湖陵",partner_name:person.name,partner_team:""}
  ]).error);
  assert.equal(options().first[0].preferred,true);
  assert.match(options().first[0].reason,/別種目/);
  assert.equal(options().first[0].evidence,"同じ大会の別種目");
  assert.equal(options().first[0].event_team,"釧路湖陵高校");
  assert.equal(options().guidance.first.hold,"");
  const preview=(evt,slot,index)=>store.bulkIdentity(tid,evt,null,{slot,bulk_identity:{index,number:person.player_no},preview:true},"test");
  assert.equal(preview(event,1,0).slots,1);
  assert.match(preview(doubles,2,1).error,/所属/);
  assert.equal(db.getPlayer(person.id).team,"現在の所属");
  assert.equal(store.getIdentitySlot(tid,event,1).player_id,null);
});

test("大会横断の集計で出場枠を重複計上せず、登録済みとの重複対戦・欠場・相方を区別する",()=>{
  const t=db.createTournament({name:"集計用大会",date:"2026-02-10"});
  const one="男子シングルス",two="女子ダブルス";
  const p=db.createPlayer({name:"架空 選手甲",team:"架空所属"});
  const people=[p.name,"架空選手乙","架空選手丙","架空選手丁"].map((name,i)=>({slot:i+1,name,team:"架空所属"}));
  const trials=[[1,2],[1,3],[3,4]].map(([slot_a,slot_b],i)=>({round:i===1?"2回戦":"1回戦",slot_a,slot_b,source:"合成資料"}));
  const seeded=store.seedRoster(t.id,one,people,trials);
  assert.ok(!seeded.error,seeded.error);
  const summary=()=>store.identityOverview().items.find(i=>i.id===t.id).events;
  const row=event=>summary().find(i=>i.event===event);
  assert.deepEqual(row(one),{event:one,missing:4,people:4,blocked:3,decided:2,registrable:0,saved:0,ready:0,merged:0});
  const insert=sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_name,loser_name,
    winner_team,loser_team,winner_id,loser_id,public_player_history,winner_sets,loser_sets,player1_name,player2_name)
    VALUES(?,?,?,'1回戦',1,'completed','historical_pdf',?,?,?, ?,NULL,NULL,0,3,1,?,?)`);
  const save=(id,event)=>insert.run(id,t.id,event,people[1].name,p.name,p.team,p.team,p.name,people[1].name);
  save("id-overview",one);
  save("id-archived","別種目");
  save("id-team","団体戦");
  assert.equal(row("団体戦"),undefined);
  assert.equal(row("別種目").saved,1);
  assert.equal(row("別種目").people,0);
  assert.equal(row(one).blocked,2);
  assert.equal(row(one).saved,1);
  sql.prepare("UPDATE matches SET status='void', review_state='recheck' WHERE id='id-overview'").run();
  assert.equal(row(one).blocked,3);
  assert.equal(row(one).saved,0);
  const pairs=store.seedRoster(t.id,two,[{...people[0],player_id:p.id,partner_name:"架空相方甲",partner_team:"架空所属"},
    {...people[1],partner_name:"架空相方乙",partner_team:"架空所属"}]);
  assert.ok(!pairs.error,pairs.error);
  assert.equal(row(two).people,3);
  assert.equal(pairs.slots[0].identity_missing,1);
  sql.prepare("UPDATE historical_review_slots SET disposition='absent' WHERE tournament_id=? AND event=? AND slot=2").run(t.id,two);
  assert.deepEqual(row(two),{event:two,missing:1,people:1,blocked:0,decided:0,registrable:0,saved:0,ready:0,merged:0});
  const target=db.createPlayer({name:"架空 合併先",team:"合成所属"});
  sql.prepare("UPDATE players SET merged_into=? WHERE id=?").run(target.id,p.id);
  assert.equal(row(two).merged,1);
  assert.equal(row(two).people,2);
  assert.equal(store.getLedger(t.id,two).slots[0].identity_merged,true);
  const afterMerge=db.historicalSlotRegistrationOptions(store.getIdentitySlot(t.id,two,1));
  assert.match(afterMerge.guidance.first.hold,/統合先を確認/);
  assert.ok(!afterMerge.first.some(x=>x.preferred));
  assert.doesNotMatch(JSON.stringify(summary()),/架空選手|架空所属/);
});

test("同じ大会でも種目ごとにスーパーシード戦を挿入し、6回戦までを原本の回戦名で登録する",()=>{
  const t=db.createTournament({name:"架空回戦大会"});
  const roster=Array.from({length:7},(_,i)=>{
    const p=db.createPlayer({name:"架空回戦"+i,team:"回戦検証"});
    return {slot:i+1,name:p.name,team:p.team,player_id:p.id};
  });
  assert.match(store.seedRoster(t.id,"不正",roster,[],0).error,/直前/);
  for (const [event,after,seq] of [
    ["男子シングルス",4,["4回戦","スーパーシード戦","5回戦","6回戦","準々決勝"]],
    ["女子シングルス",3,["3回戦","スーパーシード戦","4回戦","5回戦","準々決勝"]]
  ]) {
    const view=store.seedRoster(t.id,event,roster,[],after);
    const start=view.round_options.indexOf(seq[0]);
    assert.deepEqual(view.round_options.slice(start,start+seq.length),seq);
    for(const [i,round] of seq.entries()) {
      const r=store.addMatch(t.id,event,{round,winner_slot:1,loser_slot:i+2,kind:"played",winner_sets:3,loser_sets:1,evidence:"架空原本の照合"},"test");
      assert.ifError(r.error);
    }
    const ledger=store.getLedger(t.id,event);
    assert.equal(ledger.super_seed_after,after);
    assert.deepEqual(ledger.matches.map(m=>m.round),seq);
  }
});
