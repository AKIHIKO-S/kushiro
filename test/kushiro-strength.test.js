// くしろリーグ戦力案を検証する。部の移動、対象期間、名簿のID、各部の定員が対象。
"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {formation}=require("../lib/kushiro-strength");
const {randomBytes}=require("node:crypto");
const key=randomBytes(32).toString("hex");
Object.assign(process.env,{DB_PATH:":memory:",ADMIN_KEY:key,KTTA_APP_MODE:"entry"});
const db=require("../db");
const {app}=require("../server");

function sample(){
  const teams=Array.from({length:12},(_,i)=>({id:"s"+i,name:"合成団体"+i,
    members:Array.from({length:4},(_,k)=>({id:i+"_"+k,name:"合成選手"+i+"-"+k}))}));
  const previous=teams.map((t,i)=>({...t,division:1+Math.floor(i/4),rank:3}));
  const rows=previous.map(t=>({id:t.id,at:t.division,reason:"保持"}));
  return {teams,previous,plans:{B:{last:3,rows}},date:"2025-10-01",matches:[],revision:"検証用"};
}
const game=(a,b,opts={})=>({kind:"singles",date:"2025-04-01",w:{ids:[a]},l:{ids:[b]},...opts});
const index=matches=>({matches,day:"2025-10-02",resolve:id=>id||""});
test("2部移動・試合数・期間・定員を照合し、チーム順を変えても同じ結果",()=>{
  const data=sample();
  const matches=Array.from({length:24},(_,i)=>game("8_"+i%4,"0_"+i%4));
  for(const opt of [{date:data.date},{date:"2024-09-30"},{kind:"doubles"},{walk:true}]){
    matches.push(game("0_1","8_1",opt));
  }
  matches.push(game("0_1","0_2"));
  const make=()=>formation(index(matches),data);
  const first=make();
  assert.equal(first.rows[0].current.losses,24);
  assert.equal(first.rows[0].current.wins,0);
  assert.equal(first.rows[0].at,3);
  assert.equal(first.rows[8].at,1);
  assert.equal(first.rows[8].kept,4);
  assert.equal(first.rows[8].change,null);
  assert.equal(first.rows[2].eligible,false);
  assert.ok(first.rows.every(r=>r.reason.length>0&&r.reason.length<=160));
  data.teams.reverse();
  assert.deepEqual(make().rows.reverse(),first.rows);
  data.locked="C";assert.ok(make().error);
});
test("戦力変化は前回構成と同一期間で算出。ID未照合は入替・敗戦と断定しない",()=>{
  const data=sample();
  const first=data.teams[0];
  first.members=first.members.map((p,i)=>i<2?{...p,id:"new"+i}:p);
  const matches=Array.from({length:14},(_,i)=>game("new"+i%2,"0_"+i%2));
  const make=()=>formation(index(matches),data).rows[0];
  const r=make();
  assert.equal(r.added,2);
  assert.equal(r.absent,2);
  assert.equal(r.kept,2);
  assert.ok(r.change>0);
  first.members[0].id=null;
  data.previous[0].members[0].id=null;
  assert.equal(make().added,0);
  assert.equal(make().absent,0);
  assert.equal(make().adjust,0);
  assert.equal(make().change,null);
  first.members[0].id="new1";
  assert.ok(make().duplicate);
  data.teams=data.teams.slice(0,3);
  assert.ok(formation(index(matches),data).error);
});
test("D案は管理者限定で試算。保存前後でA〜Cと対戦を維持し、仮名簿の確定を拒否",async t=>{
  const data=sample();
  const {id}=db.createTournament({name:"第57回くしろリーグ",date:data.date});
  const plans={A:data.plans.B,B:data.plans.B,C:data.plans.B};
  const state=db.kushiro.initialize(id,{preview:data.teams,previous:data.previous,previewPlans:plans});
  const server=app.listen(0,"127.0.0.1");
  await require("node:events").once(server,"listening");
  t.after(()=>{server.closeAllConnections();server.close();});
  const base="http://127.0.0.1:"+server.address().port;
  const url=base+"/api/admin/team-ledger?view=formation&tid="+id;
  assert.ok([401,403].includes((await fetch(url)).status));
  const login=await fetch(base+"/api/auth/admin/session",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({key,operator:"合成運営"})});
  assert.equal(login.status,200);
  const response=await fetch(url,{headers:{Cookie:login.headers.get("set-cookie").split(";")[0]}});
  assert.equal(response.status,200);
  const d=await response.json();
  assert.equal(state.revision,d.revision);
  assert.equal(db.kushiro.read(id).revision,state.revision);
  const draft={...d,slot:"D",action:"draft"};
  const saved=db.kushiro.save(id,draft);
  assert.throws(()=>db.kushiro.save(id,draft),/更新/);
  for(const k of ["A","B","C"])assert.deepEqual(saved.plans[k],plans[k]);
  assert.equal(saved.plans.D.rows.length,12);
  assert.throws(()=>db.kushiro.save(id,{...draft,revision:saved.revision,action:"final"}),/出場確定/);
  assert.equal(db.kushiro.read(id).matches.length,0);
  if(!process.env.KTTA_PLAYWRIGHT_MODULE)return;
  const pw=require(process.env.KTTA_PLAYWRIGHT_MODULE);
  for(const width of [375,1360]){
    const browser=await (width===375?pw.webkit:pw.chromium).launch(width===375?{executablePath:process.env.KTTA_TEST_WEBKIT}:{channel:"chrome"});
    try{
      const ctx=await browser.newContext({viewport:{width,height:812},isMobile:width===375,serviceWorkers:"block"});
      await ctx.request.post(base+"/api/auth/admin/session",{data:{key,operator:"合成運営"}});
      const page=await ctx.newPage(),errors=[];
      page.on("pageerror",e=>errors.push(e.message));
      page.on("dialog",d=>d.accept());
      page.setDefaultTimeout(6000);
      await page.goto(base+"/admin/kushiro.html?tournament="+id+"&strength=1");
      await page.getByText("戦力案を再計算",{exact:true}).waitFor();
      assert.equal(await page.locator(".cells button").count(),12);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
      if(process.env.KTTA_KL_SHOTS)await page.screenshot({path:process.env.KTTA_KL_SHOTS+"/20261221_全体"+width+".png"});
      // 再描画・戦力再取得のどちらでも選択とキー操作を引き継ぐ。
      for(const key of ["plan-A","plan-B","plan-C","plan-D","view-1","view-2","view-0"]){
        const choice=page.locator('[data-switch="'+key+'"]');
        await choice.press("Enter");
        await page.locator('[data-switch="'+key+'"][aria-pressed=true]:focus').waitFor();
        assert.ok(await choice.evaluate(el=>el.offsetHeight>=44));
      }
      if(width===375){
        const filter=page.getByLabel("チームの絞り込み");
        assert.ok(await filter.evaluate(el=>el.offsetHeight>=44));
        await filter.selectOption("2");
        await filter.selectOption("0");
      }
      await page.locator(".cells button").first().click();
      assert.doesNotMatch(await page.locator("aside").innerText(),/false|null|undefined/);
      await page.locator("aside").getByText("選手別の集計内訳").click();
      if(process.env.KTTA_KL_SHOTS)await page.screenshot({path:process.env.KTTA_KL_SHOTS+"/20261221_理由"+width+".png"});
      await page.locator("aside label select").first().selectOption("2");
      await page.locator("aside label select").nth(1).selectOption({index:1});
      await page.getByText("移動・入替を適用").click();
      assert.equal(await page.locator("article").first().locator(".cells button").count(),4);
      await page.locator("aside").getByText("一手戻す").click();
      if(width===375)await page.getByText("一覧へ戻る").click();
      await page.getByText("比較台帳").click();
      assert.equal(await page.locator("button.ledger").count(),12);
      await page.getByText("要検討リスト").click();
      assert.ok(await page.locator(".case").count());
      await page.getByText("戦力案を再計算").click();
      await page.getByText("案を保存",{exact:true}).click();
      await page.getByText("保存しました",{exact:true}).waitFor();
      for(const k of ["A","B","C"])assert.deepEqual(db.kushiro.read(id).plans[k],plans[k]);
      assert.deepEqual(errors,[]);
    } finally {await browser.close();}
  }
});
