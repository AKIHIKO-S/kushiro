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
