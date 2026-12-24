// ブロック代表戦とスーパーシードの表示・登録回戦を検証する。原本の種目・回戦名も保持する。
const {test,after}=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs"),os=require("node:os"),path=require("node:path");
const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ktta-block-rounds-"));
process.env.DB_PATH=path.join(dir,"test.db");
const db=require("../db"),Database=require("better-sqlite3");
const {historicalRoundView}=require("../lib/historical-rounds");
const sql=new Database(process.env.DB_PATH),store=db.historicalReviewStore();
const {create}=require("../lib/public-players"),publicPlayers=create(db);
after(()=>{sql.close();fs.rmSync(dir,{recursive:true,force:true});});

let sequence=0;
function fixture(blocks,event="男子シングルス") {
  const t=db.createTournament({name:"架空ブロック大会",date:"2025-09-10",public_view_enabled:true});
  for (const block of blocks) store.seedRoster(t.id,`${event} ${block}ブロック`,[
    {slot:1,name:"検証 甲",team:"架空西"},{slot:2,name:"検証 乙",team:"架空東"},
  ],[{round:"決勝",slot_a:1,slot_b:2,source:"原本の勝敗確認待ち"}]);
  return t;
}
function insert(t,event,round,order,person,source="historical_pdf") {
  const id="block-result-"+(++sequence);
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,status,result_source,winner_id,
    winner_name,loser_name,winner_sets,loser_sets,sets_json,public_player_history)
    VALUES(?,?,?,?,?,'completed',?,?,'検証 甲','検証 乙',3,1,'[[11,8],[11,7],[9,11],[11,6]]',1)`)
    .run(id,t.id,event,round,order,source,person?.id || null);
  return sql.prepare("SELECT * FROM matches WHERE id=?").get(id);
}

test("ABブロック: 原本を残して各ブロック決勝を準決勝、A対Bを同じ種目の決勝として表示する",()=>{
  const t=fixture("AB","男子ダブルス"),view=historicalRoundView(sql,t.id);
  const a={event:"男子ダブルス Aブロック",round:"Aブロック決勝",round_order:6,result_source:"historical_pdf"};
  const b={...a,event:"男子ダブルス Bブロック",round:"決勝"};
  assert.equal(view.match(a).round,"準決勝");
  assert.equal(view.match(b).round,"準決勝");
  assert.equal(view.match(a).event,"男子ダブルス");
  assert.equal(view.roundLabel(a.event,"準決勝"),"準々決勝");
  assert.equal(view.roundLabel(a.event,"準々決勝"),"ベスト16");
  assert.equal(view.roundLabel("男子ダブルス 総合決勝","総合決勝"),"決勝");
  assert.equal(view.eventInfo("男子ダブルス 総合決勝").label,"男子ダブルス");
  assert.deepEqual(view.match(view.match(a)),view.match(a),"二度表示しても回戦をずらさない");
  assert.equal(a.round,"Aブロック決勝");
});

test("ABCDブロック: 未確定のD台帳も含めて判定し、AB・CDの準決勝と最終決勝を区別する",()=>{
  const t=fixture("ABCD"),view=historicalRoundView(sql,t.id);
  for (const block of "ABCD") {
    const event=`男子シングルス ${block}ブロック`;
    assert.equal(view.roundLabel(event,"決勝"),"準々決勝");
    assert.equal(view.roundLabel(event,"準決勝"),"ベスト16");
    assert.equal(view.roundLabel(event,"準々決勝"),"ベスト32");
    assert.equal(view.roundLabel(event,"1回戦"),"1回戦");
    assert.equal(store.getLedger(t.id,event).round_labels.決勝,"準々決勝");
  }
  assert.equal(view.roundLabel("男子シングルス 総合戦","準決勝"),"準決勝");
  assert.equal(view.roundLabel("男子シングルス 総合戦","決勝"),"決勝");
  assert.equal(store.overview(t.id).event_labels["男子シングルス Aブロック"],"男子シングルス（Aブロック）");
});

test("選手戦績を1種目に集約し、公開条件を保って準々決勝から決勝まで順に出す",()=>{
  const t=fixture("ABCD"),person=db.createPlayer({name:"検証 甲",team:"架空西"});
  const first=insert(t,"男子シングルス Aブロック","決勝",7,person);
  const semi=insert(t,"男子シングルス 総合戦","準決勝",6,person,"historical_manual");
  const final=insert(t,"男子シングルス 総合戦","決勝",7,person,"historical_manual");
  const before=sql.prepare("SELECT * FROM matches WHERE tournament_id=? ORDER BY id").all(t.id);
  const profile=db.getPlayer(person.id);
  assert.deepEqual(profile.matches.map(m=>m.round).sort(),["決勝","準々決勝","準決勝"].sort());
  assert.ok(profile.matches.every(m=>m.event==="男子シングルス"));
  assert.equal(profile.matches.find(m=>m.id===first.id).source_round,"決勝");
  const row=publicPlayers.listPlayers({q:person.name}).items[0];
  const page=publicPlayers.playerPage(row.pid);
  assert.equal(page.tournaments.length,1);
  assert.equal(page.tournaments[0].event,"男子シングルス");
  assert.deepEqual(page.tournaments[0].rows.map(m=>m.round),["準々決勝"],"手入力の公開制限は変更しない");
  assert.equal(page.wins,1);
  assert.equal(page.appearances,1);
  assert.deepEqual(sql.prepare("SELECT * FROM matches WHERE tournament_id=? ORDER BY id").all(t.id),before,
    "勝敗・ID・セット・公開設定・原本キーを書き換えない");
  assert.ok(profile.matches.find(m=>m.id===semi.id).round_order < profile.matches.find(m=>m.id===final.id).round_order);
  sql.prepare("UPDATE matches SET result_source='historical_pdf' WHERE id IN (?,?)").run(semi.id,final.id);
  const published=publicPlayers.playerPage(row.pid);
  assert.deepEqual(published.tournaments[0].rows.map(m=>m.round),["準々決勝","準決勝","決勝"]);
  assert.equal(published.wins,3);
});

test("別種目・別大会・進行中の通常ブラケットにはブロック数を持ち込まない",()=>{
  const four=fixture("ABCD"),two=fixture("AB"),view=historicalRoundView(sql,two.id);
  assert.equal(view.roundLabel("男子シングルス Aブロック","決勝"),"準決勝");
  assert.equal(view.roundLabel("女子シングルス","決勝"),"決勝");
  const regular={event:"男子シングルス Aブロック",round:"決勝",result_source:"manual"};
  assert.deepEqual(view.match(regular),regular);
  const incomplete=fixture("ABC");
  assert.equal(historicalRoundView(sql,incomplete.id).roundLabel("男子シングルス Aブロック","決勝"),"Aブロック決勝",
    "不完全な資料から大会全体の決勝と推測しない");
  assert.equal(historicalRoundView(sql,four.id).roundLabel("男子シングルス Ａブロック","決勝"),"準々決勝");
});

test("旧予備戦が確認待ちにある種目だけ1回戦から振り直し、選手戦績と訂正画面に反映する",()=>{
  const t=db.createTournament({name:"架空回戦大会",date:"2025-11-11",public_view_enabled:true});
  const event="少年男子";
  const roster=["検証 一","検証 二","検証 三"].map((name,i)=>({slot:i+1,name,team:"架空所属"}));
  const old=store.seedRoster(t.id,event,roster,[
    {round:"予備戦",slot_a:1,slot_b:2,source:"原本の対戦枠を確認"},
    {round:"1回戦",slot_a:1,slot_b:3,source:"原本の対戦枠を確認"}
  ]);
  assert.deepEqual(old.candidates.map(c=>old.round_labels[c.round]),["1回戦","2回戦"]);
  assert.equal(old.round_labels["4回戦"],"5回戦");
  assert.equal(old.round_labels["準々決勝"],"準々決勝");
  assert.equal(old.round_labels["決勝"],"決勝");
  const person=db.createPlayer({name:"検証 回戦表示",team:"架空倶楽部"});
  const result=insert(t,event,"1回戦",1,person);
  const other=insert(t,"少年女子","1回戦",1,person);
  sql.prepare("UPDATE matches SET historical_event=event,historical_round=round WHERE id=?").run(result.id);
  const history=db.getPlayer(person.id).matches;
  assert.equal(history.find(r=>r.id===result.id).round,"2回戦");
  assert.equal(history.find(r=>r.id===other.id).round,"1回戦");
  assert.equal(history.find(r=>r.id===result.id).source_round,"1回戦");
  const publicView=create(db);
  const pid=publicView.listPlayers({q:person.name}).items[0].pid;
  assert.equal(publicView.playerPage(pid).tournaments.find(x=>x.event===event).rows[0].round,"2回戦");
  assert.ok(store.getMatchReview(t.id,event,result.id).rounds.includes("予備戦"),"旧原本の選択値は維持する");
  assert.ok(!store.getLedger(t.id,"少年女子").round_options.includes("予備戦"));
  assert.equal(sql.prepare("SELECT round FROM matches WHERE id=?").get(result.id).round,"1回戦");
  assert.equal(sql.prepare("SELECT historical_round FROM historical_review_candidates WHERE tournament_id=? AND candidate_no=1").get(t.id).historical_round,"1回戦");
});

test("候補台帳にない保存済み旧予備戦も改称し、隣のブロックは繰り上げない",()=>{
  const t=fixture("AB"),a="男子シングルス Aブロック",b="男子シングルス Bブロック";
  const opening=insert(t,a,"予備戦",0,null);
  const view=historicalRoundView(sql,t.id);
  assert.equal(view.match(opening).round,"1回戦");
  assert.deepEqual(view.match(view.match(opening)),view.match(opening));
  assert.equal(view.roundLabel(a,"2回戦"),"3回戦");
  assert.equal(view.roundLabel(b,"2回戦"),"2回戦");
  assert.equal(view.roundLabel(a,"決勝"),"準決勝");
});

test("原本の取込・単件登録・一括登録で大会全体の種目と回戦をDBに保存する",()=>{
  const t=db.createTournament({name:"架空PDF",date:"2025-09-10"});
  const people=["検証 甲","検証 乙","検証 丙","検証 丁","検証 戊","検証 己","検証 庚","検証 辛"]
    .map(name=>db.createPlayer({name,team:"架空所属"}));
  const event="男子シングルス";
  const roster=people.map((p,i)=>({slot:i+1,name:p.name,team:p.team,player_id:p.id}));
  const candidate=(round,a,b)=>({round,slot_a:a,slot_b:b,source:"原本の対戦枠を確認"});
  const a=event+" Aブロック", later=event+" 総合戦";
  const prepareBlock=letter=>{
    const i="ABCD".indexOf(letter);
    return store.seedRoster(t.id,event+" "+letter+"ブロック",[roster[i],roster[i+4]],[candidate("決勝",i+1,i+5)]);
  };
  assert.equal(prepareBlock("A").error,undefined);
  const saved=store.addMatch(t.id,a,{round:"決勝",winner_slot:1,loser_slot:5,kind:"played",evidence:"原本を確認"},"owner");
  assert.ok(saved.id,saved.error);
  const stored=()=>sql.prepare("SELECT event,round,historical_event,historical_round FROM matches WHERE id=?").get(saved.id);
  assert.equal(stored().historical_round,"Aブロック決勝");
  assert.equal(prepareBlock("B").error,undefined);
  assert.equal(stored().historical_round,"準決勝");
  assert.equal(prepareBlock("C").error,undefined);
  assert.equal(prepareBlock("D").error,undefined);
  assert.deepEqual(stored(),{event:a,round:"決勝",historical_event:event,historical_round:"準々決勝"});
  assert.match(store.seedRoster(t.id,later,roster.slice(0,4),[candidate("準決勝",1,3)]).error,/組み合わせと回戦/);
  const imported=store.seedRoster(t.id,later,roster.slice(0,4),[
    candidate("準決勝",1,2),candidate("準決勝",3,4),candidate("総合決勝",1,3)
  ]);
  assert.equal(imported.error,undefined);
  assert.deepEqual(sql.prepare(`SELECT DISTINCT historical_event,historical_round FROM historical_review_candidates
    WHERE tournament_id=? AND event=? ORDER BY historical_round`).all(t.id,later),[
    {historical_event:event,historical_round:"決勝"},{historical_event:event,historical_round:"準決勝"}
  ]);
  const input={batch:[{candidate_no:1,winner_slot:1,kind:"played"},{candidate_no:2,winner_slot:3,kind:"played"}]};
  const draft=store.addMatchBatch(t.id,later,{...input,preview:true},"owner");
  assert.ok(draft.batch_token,draft.error);
  assert.equal(store.addMatchBatch(t.id,later,{...input,batch_token:draft.batch_token,source_confirmed:true},"owner").added,2);
  const final=store.addMatch(t.id,later,{round:"決勝",winner_slot:1,loser_slot:3,kind:"played",evidence:"原本を確認"},"owner");
  assert.ok(final.id,final.error);
  const rounds=sql.prepare(`SELECT historical_event,historical_round FROM matches WHERE tournament_id=?
    ORDER BY historical_round_order,match_no`).all(t.id);
  assert.deepEqual(rounds.map(row=>row.historical_round),["準々決勝","準決勝","準決勝","決勝"]);
  assert.ok(rounds.every(row=>row.historical_event===event));
});
