"use strict";
process.env.DB_PATH = ":memory:";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const rules = require("../public/shared/kushiro");
function setup(date) {
  const { id } = db.createTournament({name:"くしろリーグ",date});
  for (let i=0;i<6;i++) db.createEntrant({tournament_id:id,event:i%2?"一般団体":"学生団体",
    team:"合成"+i,name:"合成"+i,status:"confirmed",team_members:["甲","乙","丙","丁"]});
  return id;
}
test("部をまたぐ移動、合同編成と順位の引き継ぎ", () => {
  const id = setup("2026-01-01");
  let state = db.kushiro.read(id);
  const rows = state.teams.map((t,i)=>({id:t.id,at:i<3?1:2,reason:"初回"}));
  const plan = {action:"draft",slot:"A",last:2,revision:state.revision,rows};
  state = db.kushiro.save(id,plan);
  assert.throws(()=>db.kushiro.save(id,plan),/更新/);
  state = db.kushiro.save(id,{...plan,action:"final",revision:state.revision});
  assert.equal(state.matches.length,6);
  for (const m of state.matches) {
    const home = m.p1_name < m.p2_name ? 4 : 1;
    state = db.kushiro.save(id,{action:"score",match:m.id,home,revision:state.revision});
  }
  assert.equal(state.standings["1部"][0].wins,2);
  const next = db.kushiro.read(setup("2026-07-01"));
  assert.equal(next.previous.length,6);
  assert.equal(rules.suggest(next.teams,next.previous,2).filter(t=>t.proposal===1).length,5);
  assert.equal(rules.promote(5,1,7),4);
  assert.equal(rules.promote(5,4,7),6);
});
test("申込時に団体別の希望・継続チームを保存し、7人目を拒否する",()=>{
  const cfg={name:"一般団体",type:"team",per_team:6,per_team_min:4,kushiro:true};
  // UTCの日付が日本時間の前日になる時間帯も、人数上限の検証まで進める。
  const date=new Date(Date.now()+7*86400000).toISOString().slice(0,10);
  const t=db.createTournament({name:"くしろリーグ",date,entries_open:true,event_config:[cfg]});
  const entry={type:"team",event:"一般団体",team_name:"合成甲",members:["甲","乙","丙","丁","戊","己"],
    extra_json:{league:{previous:"合成Z",wish:"4",note:"交代"}}};
  const submit=()=>db.createTeamEntry(t.id,{team_name:"合成組",contact_name:"合成",contact_tel:"00000000000",
    contact_email:"test@example.invalid",entries:[entry]},"",{enforce:true});
  entry.members.push("庚");
  assert.match(submit().error,/6人/);
  entry.members.pop();
  const result=submit();
  assert.ok(result.ok,result.error);
  const team=db.kushiro.read(t.id).teams[0];
  assert.equal(team.wish,4);
  assert.equal(team.previous,"合成Z");
  assert.equal(team.members.length,6);
});
test("複数部の裁量移動は理由を保存し、未完了の順位は引き継がない",()=>{
  const id=setup("2025-01-12");
  const first=db.kushiro.read(id);
  const seed=first.teams.map((t,i)=>[i+1,3,t.name]);
  const draft=db.kushiro.save(id,{action:"seed",rows:seed,revision:first.revision});
  const rows=draft.teams.map((t,i)=>({id:t.id,at:2-i%2,reason:"再編"}));
  const plan={revision:draft.revision,slot:"B",last:2,action:"final",rows};
  rows[5].reason="";
  assert.throws(()=>db.kushiro.save(id,plan),/理由/);
  rows[5].reason="卒業に伴う再編";
  const final=db.kushiro.save(id,plan);
  assert.equal(final.plans.B.rows[5].reason,rows[5].reason);
  const next=db.kushiro.read(setup("2025-07-01"));
  assert.ok(next.previous.every(t=>!t.rank));
  const m=final.matches[0];
  const score={action:"score",match:m.id,home:0,revision:final.revision};
  const played=db.kushiro.save(id,score);
  assert.equal(played.matches[0].p2_wins,5);
  const corrected=db.kushiro.save(id,{...score,home:3,revision:played.revision});
  assert.equal(corrected.matches[0].p1_wins,3);
  assert.equal(corrected.matches[0].p2_wins,2);
});

test("順位表を引き継ぎ、前回名簿での試算を出場者に混ぜない",()=>{
  const make=date=>db.createTournament({name:"くしろリーグ",date}).id;
  const before=make("2090-01-01"), next=make("2090-07-01");
  const insert=db.kushiro.initialize;
  const team={id:"test",name:"仮団体",members:[],division:2,rank:1};
  insert(before,{archive:true,final:"A",roster:[team],previous:[]});
  insert(next,{preview:[team],previousId:before});
  assert.throws(()=>insert(next,{preview:[team]}),/既存/);
  const data=db.kushiro.read(next);
  assert.equal(data.previous[0].rank,1);
  const body={revision:data.revision,action:"final",slot:"A",last:2,rows:[{id:"test",at:1}]};
  assert.throws(()=>db.kushiro.save(next,body),/出場確定/);
  assert.ok(db.kushiro.save(next,{...body,action:"draft"}).plans.A);
  assert.equal(db.kushiro.read(next).matches.length,0);
  db.createEntrant({tournament_id:next,event:"団体戦",team:"合成",name:"合成",status:"confirmed",team_members:["甲","乙","丙","丁"]});
  const actual=db.kushiro.read(next);
  assert.equal(actual.preview,false);
  assert.equal(actual.teams[0].name,"合成");
  assert.deepEqual(actual.plans,{});
});

test("受付途中でも前回順位を維持して自動配置し、申告内容で警告する",()=>{
  const members=["甲","乙","丙","丁"].map((name,i)=>({name,id:String(i+1)}));
  const old=[{name:"元",division:8,rank:1,members}];
  const team={name:"改称",previous:"元",wish:3,id:"t1",members};
  const plan=rules.automatic([team],old);
  assert.equal(plan.rows[0].at,7);
  assert.ok(plan.alerts[0].warnings.includes("希望3部と相違"));
  const added={name:"新規",members:members.slice(0,3),id:"t2"};
  const next=rules.automatic([team,added],old);
  assert.equal(next.rows[1].at,0);
  assert.ok(next.alerts.every(a=>a.errors.includes("選手ID重複")));
  assert.ok(next.alerts[1].errors.includes("登録は4〜6名"));
  assert.equal(rules.automatic([team,{...team,id:"t3"}],old).rows[0].at,0);
});

test("大会の読込時に出場確定分だけを再計算し手動案を上書きしない",()=>{
  const t=db.createTournament({name:"くしろリーグ",date:"2016-01-01"});
  const add=(name,status)=>db.createEntrant({tournament_id:t.id,event:"団体戦",name,team:name,status,team_members:["甲","乙","丙","丁"].map(v=>name+v)});
  add("合成一","confirmed");
  const initial=db.kushiro.read(t.id);
  const first=db.kushiro.save(t.id,{action:"seed",revision:initial.revision,rows:[[1,1,"合成一"],[2,3,"合成二"]]});
  const manual={id:first.teams[0].id,at:2,reason:"入替"};
  db.kushiro.save(t.id,{action:"draft",revision:first.revision,slot:"A",last:2,rows:[manual]});
  add("合成二","confirmed");
  add("合成三","pending");
  const next=db.kushiro.read(t.id);
  assert.equal(next.pending,1);
  assert.deepEqual(next.auto.rows.map(r=>r.at).sort(),[1,2]);
  assert.equal(next.plans.A.rows[0].at,2);
  assert.equal(next.plans.A.rows[0].reason,"入替");
});

test("団体内の順序逆転と同じ部への移動を警告する",()=>{
  const list=["合成Ａ","合成 B","別団体C"].map((name,i)=>({name,id:i,members:[],at:i===0?2:1}));
  assert.ok(rules.inspect(list,2)[0].warnings.includes("団体内の順序を確認"));
  list[0].at=1;
  const report=rules.inspect(list,2);
  assert.ok(report[1].warnings.includes("同団体が同じ部"));
  assert.ok(!report[2].warnings.includes("同団体が同じ部"));
});
