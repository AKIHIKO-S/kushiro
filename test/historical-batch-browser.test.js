// 過去結果の回戦まとめ入力で、勝者・種別を選んで確認後に保存する操作を検証する。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const playwrightPath = process.env.KTTA_PLAYWRIGHT_MODULE;
test("種別の注意がある行も同じ画面で勝者と種別を選び、未登録一覧から一括保存する", {
  skip: !playwrightPath && "KTTA_PLAYWRIGHT_MODULE を指定すると実行します",
  timeout: 30000,
}, async t => {
  const { chromium } = require(playwrightPath);
  const browser = await chromium.launch({executablePath:process.env.KTTA_TEST_CHROME});
  t.after(()=>browser.close());
  const origin="http://historical-batch-test.local";
  const event="男子シングルス", tournament={id:"fixture",name:"合成大会"};
  const base="/api/admin/historical-ledgers/"+tournament.id;
  const slots=Array.from({length:4},(_,i)=>({slot:i+1,name:"選手"+(i+1),team:"架空チーム",identity_pending:false}));
  const candidates=[
    {candidate_no:1,round:"1回戦",slot_a:2,slot_b:1,source_winner_slot:1,advanced_slots:[],result_kind_pending:true},
    {candidate_no:2,round:"1回戦",slot_a:3,slot_b:4,walkover_winner_slot:3,advanced_slots:[]},
  ];
  const recheck=[{id:"old",round:"1回戦",review_state:"recheck",winner_name:"選手5",loser_name:"選手6",identity_editable:true}];
  const ledger={tournament,event,has_roster:true,slots,candidates,recheck,matches:[],pending:slots,issues:[],
    summary:{entrants:4,matches:0,pending:4,absent:0,identity_slots:0}};
  for(const width of [375,1440]) {
    const page=await browser.newPage({viewport:{width,height:850}});
    page.setDefaultTimeout(4500);
    const requests=[], errors=[];
    let current=ledger;
    page.on("pageerror",error=>errors.push(error.message));
    await page.route(origin+"/**",async route=>{
      const req=route.request(),url=new URL(req.url()),send=json=>route.fulfill({json});
      if(url.pathname===base)return send(url.searchParams.has("event")?current:{tournament,events:[event]});
      if(url.pathname===base+"/matches") {
        const data=req.postDataJSON();
        requests.push(data);
        const added=data.batch.filter(row=>row.evidence || row.candidate_no===1).map(row=>({...row,round:"1回戦",
          loser_slot:row.winner_slot===1?2:3}));
        const rejected=data.batch.filter(row=>!added.some(add=>add.candidate_no===row.candidate_no))
          .map(row=>({...row,round:"1回戦",reason:"棄権の記載を入力してください"}));
        if(data.preview)return send({add:added,existing:[],hold:rejected,batch_token:"fixture-token"});
        current={...current,candidates:current.candidates.filter(row=>!added.some(add=>add.candidate_no===row.candidate_no)),
          matches:[...current.matches,...added.map(row=>({id:"match-"+row.candidate_no,round:row.round,
            winner_name:slots[row.winner_slot-1].name,loser_name:slots[row.loser_slot-1].name}))]};
        return send({add:added,existing:[],hold:rejected,added:added.length,ledger:current});
      }
      const file=path.join(__dirname,"../public",url.pathname);
      if(fs.existsSync(file)&&fs.statSync(file).isFile())return route.fulfill({path:file});
      return route.fulfill({status:404,body:""});
    });
    await page.goto(origin+"/admin/historical-results.html?"+new URLSearchParams({tournament:tournament.id,event}));
    await page.locator("#batchRoundMode").click();
    await page.locator("#batchFilter").selectOption("todo");
    assert.equal(await page.locator("#batchRows [data-saved=old]").getByRole("button",{name:"結果を再入力"}).isVisible(),true);
    assert.equal(await page.getByText("確認待ちの枠",{exact:true}).count(),0);
    assert.equal(await page.locator("#batchFilter option[value=recheck]").count(),0);
    const first=page.locator("[data-candidate='1']"), second=page.locator("[data-candidate='2']");
    assert.match(await first.locator(".hb-choice").first().innerText(),/選手1/);
    assert.match(await second.locator(".hb-choice").first().innerText(),/選手3/);
    assert.equal(await first.locator('[aria-pressed="true"]').count(),0);
    await first.getByRole("button",{name:/選手1、枠1/}).click();
    await second.getByRole("button",{name:/選手4、枠4/}).click();
    assert.equal(await page.locator("#singleEntry").isVisible(),false);
    assert.equal(await first.getByLabel("試合の種別").inputValue(),"played");
    await first.getByRole("group",{name:"枠1（勝者）のゲーム数"}).getByRole("button",{name:"3",exact:true}).click();
    await first.getByRole("group",{name:"枠2（敗者）のゲーム数"}).getByRole("button",{name:"0",exact:true}).click();
    await second.getByLabel("試合の種別").selectOption("walkover");
    await page.locator("#batchPreview").click();
    await page.getByText(/入力を見直す 1試合/).waitFor();
    assert.equal(await page.locator("#batchCommit").isEnabled(),true);
    assert.equal(requests.length,1);
    await page.locator("#batchCommit").click();
    await first.waitFor({state:"detached"});
    assert.equal(await second.getByText("棄権の記載を入力してください",{exact:true}).isVisible(),true);
    assert.equal(await second.getByLabel("試合の種別").inputValue(),"walkover");
    await second.getByLabel("原本の確認メモ").fill("原本p.1、枠3に取り消し線あり");
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    if(process.env.KTTA_SCREENSHOT_DIR)await page.locator("#batch").screenshot({path:path.join(process.env.KTTA_SCREENSHOT_DIR,
      `20261214_回戦まとめ入力_${width}.png`)});
    await page.locator("#batchPreview").click();
    await page.getByText("新規 1試合",{exact:true}).waitFor();
    await page.locator("#batchCommit").click();
    await second.waitFor({state:"detached"});
    assert.deepEqual(requests[0].batch.map(row=>[row.winner_slot,row.kind,row.verified_kind]),[[1,"played",true],[4,"walkover",true]]);
    assert.deepEqual([requests[0].batch[0].winner_sets,requests[0].batch[0].loser_sets],[3,0]);
    assert.match(requests[3].batch[0].evidence,/取り消し線/);
    assert.deepEqual(errors,[]);
    await page.close();
  }
});

test("進行用の再入力を回戦まとめ入力から開き、両者棄権を確認する", {
  skip: !playwrightPath && "KTTA_PLAYWRIGHT_MODULE を指定すると実行します", timeout:30000,
}, async t=>{
  const {chromium}=require(playwrightPath);
  const browser=await chromium.launch({executablePath:process.env.KTTA_TEST_CHROME});
  t.after(()=>browser.close());
  const origin="http://linked-bracket-test.local";
  const base="/api/admin/historical-ledgers/linked";
  const tournament={id:"linked",name:"合成大会"},event="男子シングルス";
  const match={id:"linked-match",round:"1回戦",match_no:58,review_state:"recheck",bracket_reentry:true,
    player1_name:"見本甲",player2_name:"見本乙",review_note:"原本の棄権記号を確認"};
  const ledger={tournament,event,has_roster:false,slots:[],candidates:[],pending:[],issues:[],matches:[],recheck:[match],
    summary:{entrants:0,matches:0,absent:0,identity_slots:0}};
  for(const width of [375,1440]) {
    const page=await browser.newPage({viewport:{width,height:800}});
    page.setDefaultTimeout(4500);
    const saved=[],errors=[];
    page.on("pageerror",error=>errors.push(error.message));
    await page.route(origin+"/**",async route=>{
      const req=route.request(),url=new URL(req.url()),send=json=>route.fulfill({json});
      if(url.pathname===base)return send(url.searchParams.has("event")?ledger:{tournament,events:[event]});
      if(url.pathname===base+"/matches/linked-match/review") {
        const data=req.postDataJSON();saved.push(data);
        return send(data.preview ? {token:"confirmed-token",kind:"both_withdrew",advancing:""} :
          {ledger:{...ledger,recheck:[],bracket_records:[{...match,bracket_reentry:false,bracket_outcome:"both_withdrew"}]}});
      }
      const file=path.join(__dirname,"../public",url.pathname);
      return fs.existsSync(file)&&fs.statSync(file).isFile()?route.fulfill({path:file}):route.fulfill({status:404,body:""});
    });
    await page.goto(origin+"/admin/historical-results.html?"+new URLSearchParams({tournament:tournament.id,event}));
    await page.getByRole("button",{name:"結果を再入力"}).click();
    const dialog=page.locator("#bracketReview");
    assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
    await dialog.locator("#bracketOutcome").selectOption("both_withdrew");
    await dialog.getByLabel("原本の確認メモ").fill("合成原本 p.2");
    await dialog.getByRole("button",{name:"登録内容を確認"}).click();
    await dialog.getByText("両者棄権で記録").waitFor();
    if(process.env.KTTA_SCREENSHOT_DIR)await dialog.screenshot({path:path.join(process.env.KTTA_SCREENSHOT_DIR,
      `20261214_進行用対戦再入力_${width}.png`)});
    const submit=dialog.getByRole("button",{name:"この内容で保存"});
    assert.equal(await submit.isEnabled(),false);
    await dialog.getByLabel("原本の棄権・勝ち上がりを確認した").check();
    await submit.click();
    await page.locator("#batchRows").getByText("両者棄権",{exact:true}).waitFor();
    assert.equal(await page.locator("#singleEntry").isVisible(),false);
    assert.deepEqual(saved.map(row=>[row.bracket_outcome,row.preview,row.token]),[
      ["both_withdrew",true,undefined],["both_withdrew",undefined,"confirmed-token"],
    ]);
    assert.deepEqual(errors,[]);
    await page.close();
  }
});
