// チームDBの集計を検証する。合同ペア、同じチーム同士の試合、不戦、所属表記が対象。
"use strict";
const { test }=require("node:test");
const assert=require("node:assert/strict");
const { once }=require("node:events");
const { randomBytes }=require("node:crypto");
const { selectGames,summary }=require("../lib/team-ledger");
const key=randomBytes(32).toString("hex");
Object.assign(process.env,{DB_PATH:":memory:",ADMIN_KEY:key,KTTA_APP_MODE:"entry"});
const db=require("../db");
const { app }=require("../server");
const first=db.createPlayer({name:"合成 一郎",team:"合成Ａ"});
const other=db.createPlayer({name:"合成 次郎",team:"合成Ｂ"});
const event="男子シングルス";
for(const [date,team] of [["2026-04-05","合成 A"],["2026-03-05","以前の所属"]]) {
  const t=db.createTournament({name:"検査大会"+date,date});
  db.createMatch({tournament_id:t.id,event,round:"決勝",winner_id:first.id,loser_id:other.id,winner_team:team,
    loser_team:other.team,winner_name:first.name,loser_name:other.name,winner_sets:3,loser_sets:1,status:"completed"});
}
const cup=db.createTournament({name:"抽選用",date:"2027-01-05"});
for(const p of [first,other]) db.createEntrant({tournament_id:cup.id,event,team:p.team,name:p.name,player_id:p.id,status:"confirmed"});

test("合同ペア・内部戦・不戦は別集計。ダブルスはペア単位",()=>{
  const side=(ids,teams)=>({ids,teams,pair:true,name:ids.join("・")});
  const w=side(["a","b"],["A"]),l=side(["c","d"],["B"]);
  const matches=[{w,l},{w,l,walk:true},{w,l:side(["e","f"],["A"])},{w:side(["a","g"],["A","C"]),l}];
  const rows=selectGames(matches,"A");
  assert.deepEqual(rows.map(g=>g.excluded),["","不戦","内部対戦","合同ペア"]);
  assert.equal(summary(rows).wins,1);
  assert.equal(summary(selectGames(matches,null,new Set(["a","b"]))).wins,3);
  assert.equal(summary([]).rate,null);
});
test("運営限定・当時と現在・4月区切り・抽選と帳票",async t=>{
  const server=app.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>{server.closeAllConnections(); server.close();});
  const base="http://127.0.0.1:"+server.address().port;
  const url=base+"/api/admin/team-ledger";
  assert.ok([401,403].includes((await fetch(url)).status));
  const login=await fetch(base+"/api/auth/admin/session",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({key,operator:"合成運営"})});
  assert.equal(login.status,200);
  const get=q=>fetch(url+"?"+new URLSearchParams(q),{headers:{Cookie:login.headers.get("set-cookie").split(";")[0]}});
  const {teams}=await (await get({})).json();
  assert.equal(teams.find(t=>t.name==="以前の所属").size,1);
  assert.equal(teams.find(t=>t.name==="合成Ａ").size,1);
  const team=teams.find(t=>t.name==="合成Ａ").id;
  assert.equal(teams.filter(t=>t.name==="合成 A").length,0);
  const past=await (await get({team})).json();
  assert.equal(past.summary.wins,1);
  const current=await (await get({team,mode:"current"})).json();
  assert.equal(current.summary.wins,2);
  assert.deepEqual(current.annual.map(r=>r.label),[2026,2025]);
  assert.equal((await get({team,mode:"current",roster:"invalid"})).status,400);
  const picked=await (await get({team,mode:"current",year:2025,roster:current.roster[0].token})).json();
  assert.equal(picked.summary.wins,1);
  assert.equal(picked.roster.filter(p=>p.selected).length,1);
  assert.equal((await get({team,view:"league"})).status,200);
  const draft=await (await get({view:"draw",tid:cup.id,event})).json();
  assert.equal(draft.pairs[0].meetings,2);
  assert.equal(db.getMatchesByTournament(cup.id).length,0);
  const excel=await get({team,format:"xlsx"});
  const xlsx=require("xlsx");
  const book=xlsx.read(Buffer.from(await excel.arrayBuffer()));
  assert.equal(xlsx.utils.sheet_to_json(book.Sheets["試合明細"]).length,1);
  const pdf=Buffer.from(await (await get({team,format:"pdf"})).arrayBuffer());
  assert.equal(pdf.toString("ascii",0,4),"%PDF");
  if (process.env.KTTA_TEAM_PRINT) require("node:fs").writeFileSync(process.env.KTTA_TEAM_PRINT,pdf);
  if (!process.env.KTTA_PLAYWRIGHT_MODULE) return;
  const pw=require(process.env.KTTA_PLAYWRIGHT_MODULE);
  for (const width of [375,1360]) {
    const browser=await (width===375?pw.webkit:pw.chromium).launch(width===375?{executablePath:process.env.KTTA_TEST_WEBKIT}:{channel:"chrome"});
    try {
      const ctx=await browser.newContext({viewport:{width,height:812},isMobile:width===375,serviceWorkers:"block"});
      await ctx.request.post(base+"/api/auth/admin/session",{data:{key,operator:"合成運営"}});
      const page=await ctx.newPage();
      const errors=[];
      page.on("pageerror",e=>errors.push(e.message));
      page.setDefaultTimeout(6000);
      await page.goto(base+"/admin/#players");
      await page.locator("#playerLedger .pl-list input").first().waitFor();
      await page.locator(width===375?".pl-team-mobile":"#plModeTeams").click();
      const host=page.locator("#teamLedger");
      await host.locator("input").fill("合成A");
      await host.locator(".tl-list button").first().click();
      const mode=host.getByRole("group",{name:"集計の切り替え"});
      const currentMode=mode.getByRole("button",{name:"現メンバーの戦力"});
      await currentMode.press("Enter");
      await host.locator(".tl-summary strong").filter({hasText:"2勝"}).waitFor();
      // 選手DBと同じ選択色、押せる面積、キーボードの操作位置を再描画後も保つ。
      await mode.locator("button[aria-pressed=true]:focus").waitFor();
      const selectedColor=await page.locator("#plModeTeams").evaluate(el=>getComputedStyle(el).backgroundColor);
      const colors=await mode.locator("button").evaluateAll(nodes=>nodes.map(el=>getComputedStyle(el).backgroundColor));
      assert.equal(colors[1],selectedColor);
      assert.notEqual(colors[0],colors[1]);
      assert.equal(await host.locator("nav button").count(),10);
      assert.ok(await host.locator(".tl-mode button,nav button").evaluateAll(nodes=>nodes.every(el=>{
        const rect=el.getBoundingClientRect();
        return rect.width>=44 && rect.height>=44 && el.clientWidth>=el.scrollWidth;
      })));
      assert.match(await host.getByRole("link",{name:"印刷・PDF"}).getAttribute("href"),/format=pdf/);
      if(process.env.KTTA_TEAM_SHOTS) await page.screenshot({path:process.env.KTTA_TEAM_SHOTS+"/"+width+".png"});
      for (const item of ["選手","大会・種目","ペア","対戦相性","試合明細","編成比較","所属歴","申込・参加費","抽選参考"]) {
        await host.locator("nav").getByText(item,{exact:true}).click();
        await host.locator("nav button[aria-pressed=true]").filter({hasText:item}).waitFor();
        assert.equal(await host.locator("nav button[aria-pressed=true]").evaluate(el=>getComputedStyle(el).backgroundColor),selectedColor);
        assert.ok(await host.evaluate(el=>el.scrollWidth<=el.clientWidth+1),item);
      }
      await host.locator("nav").getByText("編成比較").click();
      await host.getByRole("button",{name:first.name,exact:true}).click();
      await host.getByText("1人を選択").waitFor();
      await currentMode.click();
      await host.getByText("1人を選択").waitFor();
      await host.getByRole("button",{name:"全員に戻す"}).click();
      await host.getByText("全員で集計").waitFor();
      await host.locator("nav").getByText("対戦相性").click();
      await host.getByRole("combobox",{name:"比較チーム"}).selectOption({label:other.team});
      await host.getByText("直接対戦 2件").click();
      assert.equal(await host.locator(".tl-match").count(),2);
      assert.deepEqual(errors,[]);
    } finally {await browser.close();}
  }
});
