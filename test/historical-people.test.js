const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { planPeople, teamParts, sameTeam, reach } = require("../lib/historical-people");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-people-"));
process.env.DB_PATH = path.join(dir, "test.db");
const db = require("../db");
const Database = require("better-sqlite3");
const sql = new Database(process.env.DB_PATH);
const store = db.historicalReviewStore();
after(() => { sql.close(); fs.rmSync(dir, { recursive:true, force:true }); });

test("所属の書き方の違いはそろえ、別の学校・団体は分ける",()=>{
  const same=(a,b)=>sameTeam(teamParts(a),teamParts(b));
  for(const [a,b] of [
    ["景雲中","景雲中学校"],["釧路市立景雲中学校","景雲"],["釧路・標茶中学校","標茶中"],["北海道中標津高等学校","中標津高校"],
    ["十勝支部・帯広大谷高校","帯広大谷高"],["十・帯広南商業","帯広南商業高校"],["釧路高専","釧路工業高等専門学校"],["商業高校","釧路商業"],
    ["架空卓球少年団","架空少年団"],["架空町卓協","架空町卓球協会"],["ＴＥＡＭ架空","チーム架空"],["Ｋーウイング","Kウィング"],["架空クラブ（江別）","架空クラブ"],
  ])assert.ok(same(a,b),a+" と "+b);
  for(const [a,b] of [
    ["景雲中","春採中"],["標茶中","標茶高校"],["北見商業高校","釧路商業高校"],["名寄・北中","北中"],
    ["別海少年団","別海町卓球協会"],["標津少年団","中標津少年団"],["北海道教育大学札幌校","教育大釧路"],["釧路","釧路市役所"],["架空南クラブ","架空北クラブ"],
  ])assert.ok(!same(a,b),a+" と "+b);
  for(const raw of ["","不明","個人","所属判読保留","架空クラブ / 別クラブ"])assert.equal(teamParts(raw),null,raw);
  // 「標茶」だけでは中学か高校か分からないので、在籍が重なる近い大会だけを根拠にする。
  assert.equal(reach(teamParts("昆布森"),teamParts("昆布森中")),400);
  assert.equal(reach(teamParts("昆布森中学校"),teamParts("昆布森中")),1100);
  assert.equal(reach(teamParts("釧路"),teamParts("釧路北陽高校")),-1);
});

const cups=[["old","2018-05-01"],["mid","2019-05-01"],["new","2020-05-01"],["late","2024-05-01"]]
  .map(([id,date])=>({id,date,name:"架空杯 "+id,public_view_enabled:0}));
const person=(id,name,extra={})=>({id,player_no:String(100000+Number(id.slice(1))),name,team:"",gender:"",name_aliases:"[]",merged_into:null,...extra});
const entry=(tournament_id,slot,name,team,extra={})=>({tournament_id,event:"男子シングルス",slot,name,team,
  partner_name:"",partner_team:"",player_id:null,partner_player_id:null,verified_team:"",verified_partner_team:"",disposition:"",...extra});
const record=(player_id,tournament_id,team,event="男子シングルス")=>{
  const t=cups.find(c=>c.id===tournament_id);
  return {player_id,tournament_id,event,team,day:t.date,tournament_name:t.name,priority:0};
};
const plan=(slots,players,records,extra={})=>planPeople({slots,players,records,tournaments:cups,...extra});

test("同じ氏名が1人だけで、ほかの大会に同じ所属で出ている人を照合し、つながった大会も次の根拠にする",()=>{
  const players=[person("p1","架空 太郎",{team:"架空高校",name_aliases:'["架空 汰郎"]'}),person("p2","髙橋 架空")];
  const found=plan([
    entry("old",1,"架空太郎","架空クラブ"),
    entry("mid",2,"架空 太郎","架空卓球クラブ",{event:"男子ダブルス",partner_name:"高橋 架空",partner_team:"試験南中"}),
    entry("new",3,"架空 汰郎","試験西クラブ"),
  ],players,[record("p1","mid","架空クラブ"),record("p1","mid","試験西クラブ","混合ダブルス"),record("p2","new","試験南中学校")]);
  assert.deepEqual(found.held,[]);
  assert.deepEqual(found.links.map(l=>[l.tid,l.slot,l.index,l.id,l.number,l.evidence.team]).sort(),[
    ["mid",2,0,"p1","100001","架空クラブ"],["mid",2,1,"p2","100002","試験南中学校"],["new",3,0,"p1","100001","試験西クラブ"],["old",1,0,"p1","100001","架空クラブ"],
  ]);
  const school=plan([entry("late",1,"架空 太郎","標茶中"),entry("new",1,"架空 太郎","標茶")],[person("p1","架空 太郎")],[record("p1","mid","標茶中")]);
  assert.deepEqual(school.links.map(l=>l.tid),["new"],"学校は在籍できる期間だけを根拠にする");
});

test("進学で学校が変わったとみられる人は、学年が合うときだけ別の組として返す",()=>{
  const high=[record("p1","late","架空高校")], at=(tid,team,records=high,extra={})=>
    plan([entry(tid,1,"架空 太郎",team,extra)],[person("p1","架空 太郎",{gender:"male"})],records);
  // 2024年に高校生なら、2020年は中学生か小学生。2018年に中学生ではありえない。
  assert.deepEqual(at("new","架空中学校").links.map(l=>[l.step,l.evidence.team]),[[true,"架空高校"]]);
  assert.match(at("old","架空中学校").held[0].reason,/つながりません|学年/);
  assert.deepEqual(at("new","別の高校").links,[]);
  assert.deepEqual(at("new","架空クラブ").links,[]);
  assert.match(at("new","架空中学校",high,{event:"女子シングルス"}).held[0].reason,/性別/);
  // 進学とみてつないだ大会を根拠にした枠も、同じ組に入れる。
  const chain=plan([entry("new",1,"架空 太郎","架空中学校"),entry("mid",1,"架空 太郎","架空中")],[person("p1","架空 太郎")],[record("p1","late","架空高専")]);
  assert.deepEqual(chain.links.map(l=>[l.tid,l.step]).sort(),[["mid",true],["new",true]]);
});

test("一括照合では姓と名が各1文字でも空白で区切られていれば照合し、姓だけの可能性がある枠は保留する", () => {
  const players = [person("p1", "林 空")];
  const records = [record("p1", "mid", "架空クラブ")];
  const run = name => plan([entry("old", 1, name, "架空クラブ")], players, records);
  assert.equal(run("林　空").links[0].id, "p1");
  assert.equal(run("林 空").links[0].id, "p1");
  assert.match(run("林空").held[0].reason, /姓だけ/);
  assert.match(run("林").held[0].reason, /姓だけ/);
});

test("決め手が足りない枠は、理由を付けて照合しない",()=>{
  const taro=person("p1","架空 太郎",{gender:"male"}), seen=[record("p1","mid","架空クラブ")];
  const reason=(slot,players=[taro],records=seen,extra)=>{
    const {links,held}=plan([slot],players,records,extra);
    assert.deepEqual(links,[]);
    return held[0].reason;
  };
  assert.match(reason(entry("old",1,"架空","架空クラブ")),/姓だけ/);
  assert.match(reason(entry("old",1,"別名 太郎","架空クラブ")),/同じ氏名の選手がいません/);
  assert.match(reason(entry("old",1,"架空 太郎","架空クラブ"),[taro,person("p2","架空 太郎")]),/2人以上/);
  assert.match(reason(entry("old",1,"架空 太郎","不明")),/当時の所属/);
  assert.match(reason(entry("old",1,"架空 太郎","試験西クラブ")),/所属がつながりません/);
  assert.match(reason(entry("old",1,"架空 太郎","架空クラブ",{event:"女子シングルス"})),/性別/);
  assert.match(reason(entry("new",1,"架空 太郎","架空中学校"),[taro],[record("p1","old","架空高校"),record("p1","mid","架空中学校")]),/学年/);
  assert.match(reason(entry("new",1,"架空 太郎","架空クラブ"),[taro],[...seen,record("p1","new","試験西クラブ","混合ダブルス")]),/同じ大会の別の種目/);
  assert.match(reason(entry("old",1,"架空 太郎","架空クラブ"),[taro],seen,{savedIds:()=>["p9"]}),/登録済みの試合/);
  assert.match(reason(entry("old",1,"架空 太郎","架空クラブ"),[taro],seen,{tournaments:cups.map(c=>({...c,public_view_enabled:1}))}),/公開中/);
  const twice=plan([entry("old",1,"架空 太郎","架空クラブ"),entry("old",2,"架空 太郎","架空クラブ")],[taro],seen);
  assert.deepEqual([twice.links.length,twice.held.length],[0,2]);
  const taken=plan([entry("old",1,"架空 太郎","架空クラブ",{player_id:"p1"}),entry("old",2,"架空 太郎","架空クラブ")],[taro],seen);
  assert.match(taken.held[0].reason,/別の枠で照合済み/);
  // 欠場の枠と団体戦は、はじめから対象にしない。
  const outside=plan([entry("old",1,"架空 太郎","架空クラブ",{disposition:"absent"}),entry("old",2,"架空 太郎","架空クラブ",{event:"男子団体"})],[taro],seen);
  assert.deepEqual([outside.links,outside.held],[[],[]]);
});

// 1対2（1の勝ち）の台帳。枠2だけIDが未照合で、同じ人が別の大会に同じ所属で出ている。
function cup(name,{verified=""}={}) {
  const players=["甲","乙"].map(n=>db.createPlayer({name:`${name} 選手${n}`,team:"別の所属"}));
  const [t,other]=["2020-05-01","2021-05-01"].map((date,i)=>db.createTournament({name:name+(i?" 翌年":""),date}));
  const event="男子シングルス", roster=ids=>players.map((p,i)=>({slot:i+1,name:p.name,team:"架空"+name+"クラブ",...(ids[i]?{player_id:p.id}:{})}));
  for(const out of [store.seedRoster(t.id,event,roster([1,0]),[{round:"決勝",slot_a:1,slot_b:2,source:"勝者枠1"}]),store.seedRoster(other.id,event,roster([0,1]),[])])
    assert.ok(!out.error,out.error);
  if(verified)sql.prepare("UPDATE historical_review_slots SET verified_team=? WHERE tournament_id=? AND slot=2").run(verified,t.id);
  const slots=()=>sql.prepare("SELECT player_id FROM historical_review_slots WHERE tournament_id=? ORDER BY slot").pluck().all(t.id);
  const mine=found=>found.links.filter(l=>[t.id,other.id].includes(l.tid));
  return {t,other,event,players,slots,mine};
}

test("全大会の枠をまとめて照合すると、勝者が決まっている試合を続けて登録でき、大会ごとに取り消せる",async()=>{
  const {t,other,event,players,slots,mine}=cup("通し",{verified:"架空通しクラブ"});
  const found=store.peoplePlan();
  assert.deepEqual(mine(found).map(l=>[l.tid,l.slot,l.id,l.before,l.evidence.day,l.step]).sort(),
    [[t.id,2,players[1].id,null,"2021-05-01",false],[other.id,1,players[0].id,null,"2020-05-01",false]].sort());
  const aside=await store.readPeoplePlan();
  assert.equal(aside.token,found.token,"別スレッドで集計しても同じ内容になる");
  const team=db.getPlayer(players[1].id).team;
  const saved=db.linkHistoricalPeople(mine(found),"owner");
  assert.deepEqual(saved,{people:2,slots:2,tournaments:2});
  assert.deepEqual(slots(),players.map(p=>p.id));
  const row=sql.prepare("SELECT verified_team,review_by FROM historical_review_slots WHERE tournament_id=? AND slot=2").get(t.id);
  assert.deepEqual(row,{verified_team:"架空通しクラブ",review_by:"owner"});
  assert.equal(db.getPlayer(players[1].id).team,team,"現在の所属は変えない");
  assert.equal(store.getLedger(t.id,event).candidates[0].decided_winner_slot,1);

  const preview=db.registerHistoricalDecided(t.id,{preview:true},"owner");
  assert.equal(db.registerHistoricalDecided(t.id,{attested:true,results_token:preview.results_token},"owner").results.length,1);
  assert.equal(db.undoLastOp(t.id).action,"historical_match_advance");
  assert.equal(db.undoLastOp(t.id).action,"historical_identity_bulk");
  assert.deepEqual(slots(),[players[0].id,null]);
  assert.deepEqual(sql.prepare("SELECT player_id FROM historical_review_slots WHERE tournament_id=? ORDER BY slot").pluck().all(other.id),players.map(p=>p.id));
});

test("確認のあとに枠が変わっていたら、どの大会も照合しない",()=>{
  const {t,other,players,slots,mine}=cup("行き違い");
  const links=mine(store.peoplePlan());
  sql.prepare("UPDATE historical_review_slots SET name=? WHERE tournament_id=? AND slot=1").run("別名 甲",other.id);
  assert.match(db.linkHistoricalPeople(links,"owner").error,/もう一度/);
  assert.deepEqual(slots(),[players[0].id,null]);
  assert.equal(db.getOpLog(t.id).filter(o=>o.action==="historical_identity_bulk").length,0);
  // 同じ種目の別の枠に、確認のあとで同じ選手が入った場合も保存しない。
  sql.prepare("UPDATE historical_review_slots SET name=? WHERE tournament_id=? AND slot=1").run(players[0].name,other.id);
  sql.prepare("INSERT INTO historical_review_slots(tournament_id,event,slot,name,team,player_id) VALUES(?,'男子シングルス',9,'別名 乙','',?)").run(t.id,players[1].id);
  assert.match(db.linkHistoricalPeople(links,"owner").error,/もう一度/);
  assert.deepEqual(slots(),[players[0].id,null,players[1].id]);
});

test("選手を統合したあとに統合前のIDが残る枠は、統合先のIDへ付け替える",()=>{
  const {t,players,slots,mine}=cup("統合");
  const survivor=db.createPlayer({name:"統合 正選手",team:""});
  sql.prepare("UPDATE players SET merged_into=? WHERE id=?").run(survivor.id,players[0].id);
  const link=mine(store.peoplePlan()).find(l=>l.tid===t.id && l.slot===1);
  assert.deepEqual([link.id,link.before,link.evidence],[survivor.id,players[0].id,null]);
  assert.ok(!db.linkHistoricalPeople([link],"owner").error);
  assert.equal(slots()[0],survivor.id);
});
