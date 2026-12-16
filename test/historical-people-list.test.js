const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const XLSX = require("xlsx");

const { readPeopleList, teamsByDay } = require("../lib/historical-people-list");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-people-list-"));
process.env.DB_PATH = path.join(dir, "test.db");
const db = require("../db");
const Database = require("better-sqlite3");
const sql = new Database(process.env.DB_PATH);
const store = db.historicalReviewStore();
after(() => { sql.close(); fs.rmSync(dir, { recursive:true, force:true }); });

const ENTRY = ["候補番号","開催日","大会","種目","出場枠","出場位置","氏名","当時の所属","大会ID"];
// people: [登録, 候補番号, 氏名, 性別, 選手ID]。entries: [候補番号, 大会ID, 種目, 出場枠, 出場位置, 氏名, 当時の所属]
function book(people,entries,head=["登録","候補番号","氏名","性別","選手ID","判定"]) {
  const wb=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([["架空の一覧"],[],head,...people]),"選手");
  XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([ENTRY,
    ...entries.map(([key,tid,event,slot,role,name,team])=>[key,"","",event,slot,role,name,team,tid])]),"出場枠");
  return XLSX.write(wb,{type:"buffer",bookType:"xlsx"});
}

test("一覧のExcelは、○の人だけを出場枠付きで読み、書き間違いは読み込む前に知らせる",()=>{
  const entry=["A1","cup","男子ダブルス",3,"相方","架空 太郎","架空クラブ"];
  assert.deepEqual(readPeopleList(book([["○","A1","架空 太郎","男子",1234],["","A2","別名 次郎","",""],["〇","A3","別名 三郎","","新規"]],
    [entry,["A2","cup","男子シングルス",1,"本人","別名 次郎",""]])),[
    {key:"A1",name:"架空 太郎",gender:"male",number:"001234",namesake:false,entries:[{tid:"cup",event:"男子ダブルス",slot:3,index:1,name:"架空 太郎",team:"架空クラブ"}]},
    {key:"A3",name:"別名 三郎",gender:"",number:"",namesake:true,entries:[]},
  ]);
  // 原本の書き間違いで分かれた行は、同じ人として1つにまとめる。
  const merged=readPeopleList(book([["○","A1","架空 太郎","",""],["○","A2","架空 大郎","","候補A1"]],[entry,["A2","cup2","男子シングルス",7,"本人","架空 大郎","架空クラブ"]]));
  assert.deepEqual(merged.map(p=>[p.key,p.name,p.entries.map(e=>[e.tid,e.name])]),[["A1","架空 太郎",[["cup","架空 太郎"],["cup2","架空 大郎"]]]]);
  assert.throws(()=>readPeopleList(book([["○","A1","架空 太郎","",""],["○","A2","架空 大郎","","候補番号A9"]],[entry])),/候補A9の行/);
  const one=(...cells)=>()=>readPeopleList(book([cells],[entry]));
  assert.throws(one("","A1","架空 太郎","",""),/○が付いた人がいません/);
  assert.throws(one("はい","A1","架空 太郎","",""),/○か空欄/);
  assert.throws(one("○","A1","架空 太郎","男",""),/性別/);
  assert.throws(one("○","A1","架空 太郎","","12345678"),/選手ID/);
  assert.throws(()=>readPeopleList(book([["○","A1","架空 太郎","",""],["○","A1","架空 太郎","",""]],[entry])),/2行/);
  assert.throws(()=>readPeopleList(book([["○","A1","架空 太郎","",""]],[["A1","cup","男子ダブルス",3,"2人目","架空 太郎",""]])),/出場位置/);
  assert.throws(()=>readPeopleList(book([["○","A1","架空 太郎"]],[entry],["登録","候補番号","氏名"])),/列が必要/);
  assert.throws(()=>readPeopleList(Buffer.from("氏名,所属\n架空 太郎,架空クラブ")),/シートがありません/);
  assert.throws(()=>readPeopleList(undefined),/読み取れません/);
});

test("同じ日の所属は、書き方の違いをまとめて1件にする",()=>{
  const at=(day,team)=>({day,team,title:"架空杯"});
  assert.deepEqual(teamsByDay([at("2020-05-01","景雲中"),at("2020-05-01","景雲中学校"),at("2020-05-01","架空クラブ"),at("2021-05-01","景雲中"),at("2021-05-01",""),at("","景雲中")]),
    [{day:"2020-05-01",team:"景雲中学校"},{day:"2020-05-01",team:"架空クラブ"},{day:"2021-05-01",team:"景雲中"}]);
});

const single="男子シングルス", pairs="男子ダブルス";
function cups(name) {
  const [t,later]=["2020-05-01","2021-05-01"].map((date,i)=>db.createTournament({name:name+(i?" 翌年":""),date}));
  const known=db.createPlayer({name:name+" 既存",team:"今の所属"}), fresh=name+" 新人";
  const ok=out=>assert.ok(!out.error,out.error);
  ok(store.seedRoster(t.id,single,[{slot:1,name:fresh,team:"架空中"},{slot:2,name:known.name,team:"昔の所属"}],[{round:"決勝",slot_a:1,slot_b:2,source:"勝者枠1"}]));
  ok(store.seedRoster(t.id,pairs,[{slot:1,name:fresh,team:"架空中学校",partner_name:known.name,partner_team:"昔の所属"},{slot:2,name:name+" 相手",team:"別団体",partner_name:name+" 相棒",partner_team:"別団体"}],[]));
  ok(store.seedRoster(later.id,single,[{slot:1,name:fresh,team:"架空中学校"},{slot:2,name:name+" 相手",team:"別団体"}],[]));
  const people=(extra={})=>[
    {key:"N",name:fresh,gender:"male",number:"",namesake:false,...extra,entries:[
      {tid:t.id,event:single,slot:1,index:0,name:fresh,team:"架空中"},{tid:t.id,event:pairs,slot:1,index:0,name:fresh,team:"架空中学校"},
      {tid:later.id,event:single,slot:1,index:0,name:fresh,team:"架空中学校"}]},
    {key:"K",name:known.name,gender:"",number:known.player_no,namesake:false,entries:[
      {tid:t.id,event:single,slot:2,index:0,name:known.name,team:"昔の所属"},{tid:t.id,event:pairs,slot:1,index:1,name:known.name,team:"昔の所属"}]},
  ];
  const ids=(tid,event)=>sql.prepare("SELECT player_id,partner_player_id FROM historical_review_slots WHERE tournament_id=? AND event=? ORDER BY slot").all(tid,event).map(Object.values);
  return {t,later,known,fresh,people,ids};
}
const total=()=>sql.prepare("SELECT COUNT(*) FROM players").pluck().get();

test("新しい人には非公開の選手IDを発行し、既存の人と一緒に照合して、勝敗の登録まで進められる",()=>{
  const {t,later,known,fresh,people,ids}=cups("通し");
  const plan=db.listedHistoricalPeople(people());
  assert.deepEqual(plan.held,[]);
  assert.deepEqual(plan.people.map(p=>[p.key,p.id,p.name,p.current,p.links.length]),[["N",null,fresh,"",3],["K",known.id,known.name,"今の所属",2]]);
  const saved=db.registerListedPeople(people(),{token:plan.token,except:[]},"owner");
  assert.deepEqual(saved,{people:2,slots:5,tournaments:2,created:1});

  const made=sql.prepare("SELECT * FROM players WHERE name=?").get(fresh);
  assert.deepEqual([made.historical_roster_private,made.gender,made.team],[1,"male",""],"現在の所属は推定しない");
  assert.deepEqual(db.listAffiliations(made.id).map(a=>[a.start_date,a.end_date,a.team]).sort(),[["2020-05-01","2020-05-02","架空中学校"],["2021-05-01","2021-05-02","架空中学校"]]);
  assert.deepEqual(ids(t.id,single),[[made.id,null],[known.id,null]]);
  assert.deepEqual(ids(t.id,pairs),[[made.id,known.id],[null,null]]);
  assert.deepEqual(ids(later.id,single),[[made.id,null],[null,null]]);
  assert.equal(db.getPlayer(known.id).team,"今の所属");

  // 同じ一覧を読み直しても、二重に登録しない。登録済みの人は理由の一覧に混ぜず、人数だけを返す。
  for(const extra of [{},{number:made.player_no}]) {
    const {people:rest,held,done}=db.listedHistoricalPeople(people(extra));
    assert.deepEqual([rest,held,done],[[],[],2]);
  }
  // 「新規」の人は、同じ氏名の別人と照合済みのこともあるので、どの選手と照合済みかを見せる。
  const other=db.listedHistoricalPeople(people({namesake:true}));
  assert.deepEqual([other.people,other.held.map(h=>[h.key,h.entries,h.reason]),other.done],[[],[["N",3,"ID "+made.player_no+" の選手と照合済みです"]],1]);
  // 済んでいない枠が残る人には、選手IDの書き方を案内する。
  const more=people();
  more[0].entries.push({tid:t.id,event:single,slot:9,index:0,name:fresh,team:""});
  assert.match(db.listedHistoricalPeople(more).held[0].reason,new RegExp("同じ氏名.*"+made.player_no));

  const preview=db.registerHistoricalDecided(t.id,{preview:true},"owner");
  assert.equal(db.registerHistoricalDecided(t.id,{attested:true,results_token:preview.results_token},"owner").results.length,1);
  db.undoLastOp(t.id);
  assert.equal(db.undoLastOp(t.id).action,"historical_identity_bulk");
  assert.deepEqual(ids(t.id,single),[[null,null],[null,null]]);
});

test("確認のあとに台帳や選手DBが変わったら、選手IDも発行しない",()=>{
  const {t,people,ids}=cups("行き違い");
  const plan=db.listedHistoricalPeople(people()), before=total();
  assert.match(db.registerListedPeople(people(),{token:"別の内容",except:[]},"owner").error,/読み込み直して/);
  assert.match(db.registerListedPeople(people(),{token:plan.token,except:["N","K"]},"owner").error,/読み込み直して/);
  sql.prepare("UPDATE historical_review_slots SET team='訂正後の所属' WHERE tournament_id=? AND event=? AND slot=1").run(t.id,single);
  assert.match(db.registerListedPeople(people(),{token:plan.token,except:[]},"owner").error,/読み込み直して/);
  assert.equal(total(),before);
  assert.deepEqual(ids(t.id,single),[[null,null],[null,null]]);
  const next=db.listedHistoricalPeople(people());
  assert.deepEqual(next.held.map(h=>[h.key,h.entries,h.reason]),[["N",1,"原本の枠が一覧と違います"]]);
  assert.deepEqual(db.registerListedPeople(people(),{token:next.token,except:["K"]},"owner"),{people:1,slots:2,tournaments:2,created:1});
  assert.deepEqual(ids(t.id,single),[[null,null],[null,null]]);
});

test("決められない人と枠は、理由を付けて登録から外す",()=>{
  const {t,later,known,fresh,people}=cups("保留");
  const reasons=list=>db.listedHistoricalPeople(list).held.map(h=>h.reason);
  const [n,k]=people();
  assert.match(reasons([{...n,name:"架空クラブ"}])[0],/正式な氏名/);
  const twin={...n,key:"N2",entries:[n.entries[2]]}, first={...n,entries:n.entries.slice(0,2)};
  assert.deepEqual(reasons([first,twin]).map(r=>/同じ氏名の人が2人以上/.test(r)),[true,true]);
  assert.equal(db.listedHistoricalPeople([first,twin].map(p=>({...p,namesake:true}))).people.length,2);
  assert.match(reasons([{...k,number:"000000"}])[0],/見つかりません/);
  assert.match(reasons([{...n,gender:"female"}])[0],/性別/);
  assert.match(reasons([{...n,entries:[]}])[0],/出場枠が一覧にありません/);
  assert.match(reasons([n,{...k,entries:[n.entries[0]]}]).join(),/一覧のほかの人と同じ枠/);
  assert.match(reasons([{...k,entries:[...k.entries,{...k.entries[0],slot:1,name:fresh,team:"架空中"}]}])[0],/同じ種目の別の枠/);
  // 同姓同名の別人は、「新規」と書いたときだけ登録できる。
  db.createPlayer({name:fresh,team:"同姓同名の人"});
  assert.match(reasons([n])[0],/「新規」/);
  assert.equal(db.listedHistoricalPeople([{...n,namesake:true}]).people.length,1);
  // 統合した選手の古いIDを書いても、統合先の選手と照合する。
  const old=db.createPlayer({name:"旧 登録",team:"別の所属"});
  assert.ok(db.mergePlayers(known.id,old.id).ok);
  assert.deepEqual(db.listedHistoricalPeople([{...k,number:old.player_no}]).people.map(p=>[p.id,p.number,p.name]),[[known.id,known.player_no,known.name]]);
  // 欠場・公開中・登録済みの試合がある枠は、この方法では照合しない。
  sql.prepare("UPDATE historical_review_slots SET disposition='absent' WHERE tournament_id=?").run(later.id);
  sql.prepare("UPDATE tournaments SET public_view_enabled=1 WHERE id=?").run(t.id);
  assert.deepEqual(reasons([k]),["公開中の大会です"]);
  assert.deepEqual(reasons([{...n,namesake:true}]).sort(),["公開中の大会です","原本の枠が一覧と違います"].sort());
  sql.prepare("UPDATE tournaments SET public_view_enabled=0 WHERE id=?").run(t.id);
  sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,status,result_source,winner_name,winner_team,loser_name,loser_team)
    VALUES('saved-1',?,?,'決勝','completed','historical_pdf',?,'架空中',?,'昔の所属')`).run(t.id,single,fresh,known.name);
  assert.deepEqual(reasons([k]),["登録済みの試合と一緒に確認が必要です"]);
});
