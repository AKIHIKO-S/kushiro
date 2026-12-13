const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const playwrightPath = process.env.KTTA_PLAYWRIGHT_MODULE;

test("原本の氏名が不明な場合も、各選手の検索結果からIDを選べる", {
  skip: !playwrightPath && "KTTA_PLAYWRIGHT_MODULE に Playwright のパスを指定すると実行します",
  timeout: 30000,
}, async t=>{
  const {chromium}=require(playwrightPath);
  const browser=await chromium.launch({executablePath:process.env.KTTA_TEST_CHROME});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:375,height:812}});
  page.setDefaultTimeout(4500);
  const event="男子ダブルス", tournament={id:"test-cup",name:"合成大会"};
  const slots=[{slot:1,name:"氏名要確認",partner_name:"相方要確認",identity_pending:true},
    {slot:2,name:"別の確認枠",partner_name:"相方要確認",identity_pending:true}];
  const roster={tournament,event,has_roster:true,slots,candidates:[],pending:slots,matches:[],issues:[],
    summary:{entrants:2,matches:0,pending:2,absent:0,identity_slots:2}};
  const first={number:"012345",name:"森 架空",furigana:"もり かくう",team:"架空北"};
  const second={number:"987654",name:"森 架空",furigana:"もり かくう",team:"架空南"};
  const partner={number:"666666",name:"泉 例示",furigana:"いずみ れいじ",team:"架空東"};
  const lookupCalls=[], saves=[], errors=[];
  const origin="http://ktta-test.local";
  const base="/api/admin/historical-ledgers/test-cup";
  let releaseSlow;
  const slow=new Promise(resolve=>{releaseSlow=resolve;});
  t.after(releaseSlow);
  page.on("pageerror",error=>errors.push(error.message));
  await page.route(origin+"/**",async route=>{
    const req=route.request(), url=new URL(req.url());
    const send=json=>route.fulfill({json});
    if(url.pathname===base) return send(url.searchParams.has("event")?roster:{tournament,events:[event]});
    if(url.pathname===base+"/identity") {
      saves.push(req.postDataJSON());
      return send({first,partner,matches:0});
    }
    if(url.pathname===base+"/identity-candidates") {
      if(req.method()==="GET")return send({first:[],partner:[],first_number:"",partner_number:"",
        registration:{first:{allowed:false},partner:{allowed:false}}});
      const data=req.postDataJSON();
      lookupCalls.push(data);
      if(data.query==="遅")await slow;
      return send({items:data.query==="遅"?[second]:data.role==="partner"?[partner]:[first,second]});
    }
    const file=path.join(__dirname,"../public",url.pathname);
    if(fs.existsSync(file) && fs.statSync(file).isFile())return route.fulfill({path:file});
    return route.fulfill({status:404,body:""});
  });
  await page.goto(origin+"/admin/historical-results.html?"+new URLSearchParams({tournament:tournament.id,event}));
  await page.locator("#batchIndividual").click();
  const slot=page.locator("#identitySlot"), search=page.getByRole("searchbox",{name:"選手を氏名・ふりがなで検索"});
  const results=page.getByLabel("選手の検索結果"), number=page.getByLabel("選手ID（6桁）",{exact:true});
  await slot.selectOption("1");
  await search.fill("遅");
  await page.waitForRequest(req=>req.method()==="POST" && req.postDataJSON()?.query==="遅");
  await slot.selectOption("2");
  assert.equal(await search.inputValue(),"");
  releaseSlow();
  await page.waitForLoadState("networkidle");
  assert.equal(await results.isVisible(),false);
  await search.dispatchEvent("compositionstart");
  await search.fill("も");
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal(lookupCalls.length,1);
  await search.dispatchEvent("compositionend");
  await results.waitFor();
  assert.equal(await number.inputValue(),"");
  assert.match(await results.textContent(),/架空北.*012345.*架空南.*987654/);
  await search.press("Tab");
  assert.equal(await results.evaluate(el=>el===document.activeElement),true);
  await results.selectOption(second.number);
  assert.equal(await number.inputValue(),second.number);
  await page.getByRole("searchbox",{name:"相方を氏名・ふりがなで検索"}).fill("泉");
  await page.getByLabel("相方の検索結果").selectOption(partner.number);
  assert.equal(await page.getByLabel("相方の選手ID（6桁）").inputValue(),partner.number);
  assert.equal(await number.inputValue(),second.number);
  assert.equal(await page.locator("#identitySection").evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),375);
  await page.setViewportSize({width:1440,height:900});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),1440);
  assert.equal(saves.length,0);
  page.once("dialog",dialog=>dialog.dismiss());
  await page.getByRole("button",{name:"選手を確認して紐づける"}).click();
  await page.waitForFunction(()=>!document.querySelector("#identitySubmit").disabled);
  assert.equal(saves.length,1);
  assert.deepEqual([saves[0].slot,saves[0].number,saves[0].partner_number,saves[0].preview],[2,second.number,partner.number,true]);
  assert.deepEqual(errors,[]);
});
