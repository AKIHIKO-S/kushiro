const test = require("node:test");
const assert = require("node:assert/strict");
const {once} = require("node:events");
const {randomUUID} = require("node:crypto");

test("375pxの受付一覧から未照合64枠を検索し、原本の略称とIDを確認して対戦へ戻る", {
  skip: !process.env.KTTA_PLAYWRIGHT_MODULE, timeout: 60000,
},async t=>{
  Object.assign(process.env,{NODE_ENV:"test",DB_PATH:":memory:",KTTA_APP_MODE:"entry",ADMIN_KEY:randomUUID(),OWNER_KEY:""});
  const {app}=require("../server"),db=require("../db");
  const {chromium}=require(process.env.KTTA_PLAYWRIGHT_MODULE);
  const server=app.listen(0,"127.0.0.1");
  await once(server,"listening");
  // 画面の更新配信が残っていても、テスト用サーバーの終了を待ち続けない。
  t.after(()=>new Promise(resolve=>{ server.close(resolve); server.closeAllConnections(); }));
  const base="http://127.0.0.1:"+server.address().port;
  const browser=await chromium.launch({executablePath:process.env.KTTA_TEST_CHROME});
  t.after(()=>browser.close());
  const ctx=await browser.newContext({viewport:{width:375,height:812},isMobile:true,hasTouch:true,serviceWorkers:"block"});
  const session=await ctx.request.post(base+"/api/auth/admin/session",{data:{key:process.env.ADMIN_KEY,operator:"架空運営"}});
  assert.equal(session.status(),200);
  const cup=db.createTournament({name:"架空の照合大会",date:"2026-02-15",public_view_enabled:false});
  const event="中学男子シングルス";
  const people=["架空 甲太","架空 乙太"].map(name=>db.createPlayer({name,team:"共栄中学校",gender:"male"}));
  const slots=Array.from({length:64},(_,i)=>({slot:i+1,name:people[i]?.name||"合成検証者"+(i+1),team:i<2?"共栄":"検証クラブ"}));
  const matches=Array.from({length:32},(_,i)=>({slot_a:2*i+1,slot_b:2*i+2,round:"1回戦",source:"合成検証"}));
  const store=db.historicalReviewStore();
  assert.equal(store.seedRoster(cup.id,event,slots,matches).error,undefined);
  const page=await ctx.newPage(),errors=[];
  page.setDefaultTimeout(6000);
  page.on("pageerror",e=>errors.push(e.message));
  page.on("dialog",d=>d.accept());
  const fits=async name=>{
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,name);
    if(process.env.KTTA_SCREENSHOT_DIR)await page.screenshot({path:process.env.KTTA_SCREENSHOT_DIR+"/20261215_"+name+"_375.png"});
  };
  await page.goto(base+"/admin/#list");
  const waitList=()=>page.locator(".ed-tl__row").first().waitFor();
  await waitList();
  await fits("受付一覧");
  assert.equal(await page.locator("script[src*='admin-app'],link[href*='player-ledger'],link[href*='entry-statistics'],script[src*='player-ledger'],script[src*='entry-statistics'],script[src*='kushiro'],script[src*='bracket-layout']").count(),0);
  await page.route("**/admin/player-ledger.js*",route=>route.abort(),{times:1});
  // スマホの下部ナビでは選手と統計は「その他」から開く。
  const more = () => page.locator('.ed-top a[href="#more"]').click();
  await more();
  await page.locator('main a[href="#players"]').click();
  await page.click("#pageLoadRetry");
  await page.locator("#plRosterText").waitFor();
  await page.goBack();
  await page.locator('main a[href="#players"]').waitFor();
  await page.goBack();
  await waitList();
  await page.goForward();
  await page.locator('main a[href="#players"]').waitFor();
  await page.goForward();
  await page.locator("#plRosterText").waitFor();
  // 統計が受付への遷移中に返った場合も、開こうとした大会を維持する。
  await page.evaluate(()=>{
    const get=TT.api.get.bind(TT.api);
    const load=A.loadPage;
    const desk=Promise.withResolvers(),stats=Promise.withResolvers();
    TT.api.get=async url=>{
      const result=await get(url);
      if(url.startsWith("/api/admin/entry-statistics?")){
        TT.api.get=get;
        window.statsReady=true;
        await desk.promise;
        requestAnimationFrame(()=>stats.resolve());
      }
      return result;
    };
    A.loadPage=async hash=>{
      if(hash.startsWith("#desk/")){
        A.loadPage=load;
        desk.resolve();
        await stats.promise;
      }
      return load(hash);
    };
    location.hash="#statistics";
  });
  await page.waitForFunction(()=>window.statsReady);
  await page.evaluate(id=>{location.hash="#desk/"+id;},cup.id);
  await page.waitForFunction(()=>window.KTTASubEditor && window.openKushiro && document.querySelector('.ed-top a[href^="#desk"][aria-current="page"]'));
  assert.equal(new URL(page.url()).hash,"#desk/"+cup.id);
  await more();
  await page.locator('main a[href="#statistics"]').click();
  await page.locator(".es-refresh").first().waitFor();
  await page.evaluate(()=>{location.hash="#list";});
  await waitList();
  await page.getByRole("link",{name:"未照合の選手"}).click();
  const go=page.locator('#hqList a[href*="view=slots"]');
  await go.waitFor();
  await page.selectOption("#hqYear","2025");
  // 画面全体が収まっていても選択中の文字だけが切れることがある。
  for(const width of [320,375,441,601]){
    await page.setViewportSize({width,height:812});
    const clipped=await page.locator(".hq-tools select").evaluateAll(fields=>fields.filter(field=>{
      const style=getComputedStyle(field),ctx=document.createElement("canvas").getContext("2d");
      ctx.font=style.font;
      const available=field.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight)-20;
      return Array.from(field.options).some(option=>ctx.measureText(option.text).width>available);
    }).map(field=>field.id));
    assert.deepEqual(clipped,[],width+"pxで年度と表示の選択肢が収まる");
  }
  await page.setViewportSize({width:375,height:812});
  await page.fill("#hqSearch","照合大会");
  assert.match(await page.innerText("#hqSummary"),/64人.*32試合.*0試合/s);
  await go.waitFor();
  await fits("未照合の選手");
  await go.click();
  await page.locator("#batchRows [data-slot]").first().waitFor();
  assert.equal(await page.locator("#batchRows [data-slot]").count(),64);
  await page.locator("#batchRoundMode").click();
  await page.selectOption("#batchFilter","unlinked");
  assert.equal(await page.locator("#batchRows [data-candidate]").count(),32);
  await page.selectOption("#batchFilter","slots");
  await page.fill("#slotSearch","架空");
  assert.equal(await page.locator("#batchRows [data-slot]").count(),2);
  await fits("出場枠");
  await page.fill("#slotSearch","");
  const button=slot=>page.locator('#batchRows [data-slot="'+slot+'"] button');
  await button(3).click();
  await page.waitForFunction(()=>document.getElementById("firstGuide").textContent.includes("要確認"));
  await page.click("#backToBatch");
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.hbFocus),"slot-3");
  for(let i=0;i<2;i++){
    await button(i+1).click();
    await page.waitForFunction(no=>document.getElementById("firstNumber").value===no,people[i].player_no);
    assert.match(await page.innerText("#firstGuide"),/共栄中学校/);
    assert.match(await page.innerText("#firstGuide"),/根拠/);
    if(!i) {
      await fits("原本と所属照合");
      assert.ok((await page.locator("#firstGuide").boundingBox()).width>290);
    }
    assert.equal(store.getIdentitySlot(cup.id,event,i+1).player_id,null);
    await page.click("#identitySubmit");
    await button(i+1).waitFor({state:"detached"});
    assert.equal(store.getIdentitySlot(cup.id,event,i+1).player_id,people[i].id);
    assert.equal(await page.evaluate(()=>document.activeElement.dataset.hbFocus),"slot-"+(i+2));
  }
  await page.selectOption("#batchFilter","ready");
  assert.equal(await page.locator("#batchRows [data-candidate]").count(),1);
  await page.click("#queueBack");
  await go.waitFor();
  assert.equal(await page.inputValue("#hqYear"),"2025");
  assert.match(await page.innerText("#hqSummary"),/62人.*31試合/s);
  assert.equal(store.getLedger(cup.id,event).matches.length,0);
  assert.deepEqual(errors,[]);
});
