// 過去結果のID照合欄をブラウザーで検証する。本人の検索・既存IDの訂正・無名枠の登録を扱う。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const playwrightPath = process.env.KTTA_PLAYWRIGHT_MODULE;

test("照合済み枠と登録済み試合のIDを氏名検索で訂正し、確認前は保存しない", {
  skip: !playwrightPath && "KTTA_PLAYWRIGHT_MODULE を指定すると実行します", timeout:30000,
},async t=>{
  const {chromium}=require(playwrightPath);
  const browser=await chromium.launch({executablePath:process.env.KTTA_TEST_CHROME});
  t.after(()=>browser.close());
  for(const width of [375,1440]) {
    const page=await browser.newPage({viewport:{width,height:900}});page.setDefaultTimeout(4500);
    const event="男子シングルス",tournament={id:"correction-cup",name:"合成ID訂正大会"};
    const wrong={number:"111111",name:"合成 誤照合",team:"合成北"};
    const right={number:"222222",name:"合成 本人",team:"合成南",team_label:"十：合成南"};
    const other={number:"333333",name:"合成 相手",team:"合成東"};
    const slots=[{slot:1,name:right.name,team:right.team,player_id:"wrong",number:wrong.number,identity_pending:false},
      {slot:2,name:other.name,team:other.team,player_id:"other",number:other.number,identity_pending:false}];
    const match={id:"match-correction",round:"決勝",winner_name:right.name,loser_name:other.name,winner_slot:1,loser_slot:2,
      winner_sets:3,loser_sets:1,identity_editable:true,identity_pending:false};
    const roster={tournament,event,has_roster:true,slots,matches:[match],candidates:[],pending:[],issues:[],
      summary:{entrants:2,matches:1,pending:0,absent:0,identity_slots:0}};
    const info={id:match.id,round:"決勝",rounds:["決勝"],games:[3,1],current_slots:{winner:1,loser:2},slots:[],
      sides:{winner:[{...wrong,candidates:[],can_create:false}],loser:[{...other,candidates:[],can_create:false}]}};
    const origin="http://correction-test.local",base="/api/admin/historical-ledgers/"+tournament.id;
    const saves=[],lookups=[],errors=[];page.on("pageerror",e=>errors.push(e.message));
    await page.route(origin+"/**",async route=>{
      const req=route.request(),url=new URL(req.url()),send=json=>route.fulfill({json});
      if(url.pathname===base)return send(url.searchParams.has("event")?roster:{tournament,events:[event]});
      if(url.pathname===base+"/identity-candidates") {
        if(req.method()==="GET")return send({first:[],partner:[],first_number:wrong.number,partner_number:"",registration:{first:{allowed:false},partner:{allowed:false}}});
        lookups.push(req.postDataJSON());return send({items:[right]});
      }
      if(url.pathname===base+"/identity") {
        const data=req.postDataJSON();saves.push(data);
        return send(data.preview?{first:right,partner:null,replacing:true,before:{first:{...wrong,player_no:wrong.number}},matches:1,identity_token:"slot-token"}:roster);
      }
      if(url.pathname===base+"/matches/"+match.id+"/review") {
        if(req.method()==="GET")return send(info);
        const data=req.postDataJSON();saves.push(data);
        const record=p=>({slot:null,players:[p]});
        return send(data.preview?{before:{round:"決勝",games:[3,1],winner:record(wrong),loser:record(other)},
          after:{round:"決勝",games:[3,1],winner:record(right),loser:record(other)},holds:[],token:"match-token"}:{ledger:roster,linked_players:2});
      }
      const file=path.join(__dirname,"../public",url.pathname);
      if(fs.existsSync(file)&&fs.statSync(file).isFile())return route.fulfill({path:file});
      return route.fulfill({status:404,body:""});
    });
    await page.goto(origin+"/admin/historical-results.html?"+new URLSearchParams({tournament:tournament.id,event}));
    await page.locator("#batchIndividual").click();await page.locator("#identitySlot").selectOption("1");
    const number=page.locator("#firstNumber");
    await page.waitForFunction(()=>document.querySelector("#firstNumber").value==="111111");
    assert.equal(await number.getAttribute("readonly"),"");
    await page.getByLabel("照合済みのIDを訂正",{exact:true}).check();
    await page.locator("#firstSearch").fill("合");await page.locator("#firstResults").selectOption(right.number);
    assert.match(await page.locator("#firstResults option:checked").innerText(), /十：合成南/);
    assert.equal(await number.inputValue(),right.number);
    page.once("dialog",d=>{assert.match(d.message(),/訂正前.*合成 誤照合/s);return d.dismiss();});
    await page.getByRole("button",{name:"訂正内容を確認",exact:true}).click();
    await page.waitForFunction(()=>!document.querySelector("#identitySubmit").disabled);
    assert.equal(saves.length,1);assert.equal(saves[0].preview,true);
    await page.locator("#replaceIdentity").uncheck();assert.equal(await number.inputValue(),wrong.number);
    await page.locator("#historyBody").getByRole("button",{name:"選手IDだけを訂正",exact:true}).click();
    const dialog=page.locator("#savedReview");
    await dialog.getByLabel("照合済みのIDを訂正する",{exact:true}).first().check();
    await dialog.getByRole("searchbox",{name:"選手を氏名・ふりがなで検索"}).first().fill("合");
    await dialog.getByLabel("選手IDの候補",{exact:true}).first().selectOption(right.number);
    assert.equal(await dialog.getByLabel("選手ID（6桁）",{exact:true}).first().inputValue(),right.number);
    assert.equal(await page.locator("#savedReviewGames").isVisible(),false);
    await page.locator("#savedReviewPreview").click();await page.locator("#savedReviewPlan").waitFor();
    assert.equal(saves.length,2);assert.equal(saves[1].replace_identity,true);
    assert.deepEqual(saves[1].match_identity,{winner:[right.number],loser:[other.number]});
    assert.equal(await page.locator("#savedReviewCommit").isEnabled(),false);
    assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
    if(process.env.KTTA_SCREENSHOT_DIR)await page.screenshot({path:path.join(process.env.KTTA_SCREENSHOT_DIR,`20261213_ID訂正_${width}.png`)});
    await page.locator("#savedReviewAttest").check();await page.locator("#savedReviewCommit").click();
    await page.waitForFunction(()=>!document.querySelector("#savedReview").open);
    assert.equal(saves.length,3);assert.equal(saves[2].token,"match-token");
    assert.equal(saves[2].attested,true);assert.equal(saves[2].games,undefined);
    assert.equal(lookups.length,2);assert.deepEqual(errors,[]);
    await page.close();
  }
});

test("原本の氏名が不明な枠も検索でき、原本の誤字を直して新規登録を確認できる", {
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
    {slot:2,name:"氏名不明",team:"架空北",partner_name:"相方要確認",identity_pending:true},
    {slot:3,name:"合成 甲介",team:"架空南",partner_name:"例示 乙樹",partner_team:"架空西",identity_pending:true}];
  const match={id:"saved-source",round:"決勝",winner_name:slots[2].name,loser_name:"例示 対戦",
    winner_sets:3,loser_sets:1,identity_editable:true,identity_pending:true};
  const roster={tournament,event,has_roster:true,slots,candidates:[],pending:slots,matches:[match],issues:[],
    summary:{entrants:3,matches:1,pending:3,absent:0,identity_slots:3}};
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
      const data=req.postDataJSON();saves.push(data);
      if(data.first_profile?.name===first.name)return route.fulfill({status:400,json:{
        error:"既存の選手候補が見つかりました",code:"historical_identity_candidate",role:"first",
      }});
      return send(data.slot===3?{first:{name:data.first_profile.name,team:"架空南"},partner:{name:data.partner_profile.name,team:"架空西"},matches:0}
        :{first,partner,matches:0});
    }
    if(url.pathname===base+"/matches/"+match.id+"/review") {
      const side={name:slots[2].name,team:slots[2].team,number:"",candidates:[],can_create:true};
      const opponent={...second,candidates:[],can_create:false};
      if(req.method()==="GET")return send({id:match.id,round:"決勝",rounds:["決勝"],games:[3,1],slots:[],
        current_slots:{winner:null,loser:null},sides:{winner:[side],loser:[opponent]}});
      const data=req.postDataJSON();saves.push(data);
      if(data.sides.winner[0].new_name && !data.sides.winner[0].candidate_review)return route.fulfill({status:400,json:{
        error:"登録する氏名の候補を確認してください",code:"historical_identity_candidate",side:"winner",index:0,
        candidate_check:{name:data.sides.winner[0].new_name,candidates:[first],review:"合成の候補確認"},
      }});
      const record=(winner,games=[3,1])=>({round:"決勝",games,winner:{slot:null,players:[winner]},loser:{slot:null,players:[opponent]}});
      return send({before:record(side),after:record({...side,new_profile:{name:data.sides.winner[0].new_name,team:side.team}},data.games),
        holds:[],token:"new-player-preview"});
    }
    if(url.pathname===base+"/identity-candidates") {
      if(req.method()==="GET")return send({first:url.searchParams.get("slot")==="1"?[{...first,preferred:true}]:[],partner:[],first_number:"",partner_number:"",
        registration:{first:{allowed:true,manual_name:url.searchParams.get("slot")!=="3"},partner:{allowed:true,manual_name:url.searchParams.get("slot")!=="3"}}});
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
  await page.locator("#identityMessage").getByText(/自動選択/).waitFor();
  assert.equal(await number.inputValue(),first.number);
  assert.equal(saves.length,0);
  await search.fill("遅");
  assert.equal(await number.inputValue(),"");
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
  await page.setViewportSize({width:375,height:812});
  await page.getByLabel("選手の氏名を入力して新規登録する",{exact:true}).check();
  const manualName=page.getByLabel("原本で確認した氏名",{exact:true});
  await manualName.fill("例示 試験子");
  assert.equal(await page.getByLabel("当時の所属（分かる場合）",{exact:true}).inputValue(),"架空北");
  assert.equal(await number.isDisabled(),true);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),375);
  page.once("dialog",dialog=>dialog.dismiss());
  await page.getByRole("button",{name:"新規登録して紐づける"}).click();
  await page.waitForFunction(()=>!document.querySelector("#identitySubmit").disabled);
  assert.equal(saves.length,2);
  assert.deepEqual(saves[1].first_profile,{name:"例示 試験子",team:"架空北"});
  assert.equal(saves[1].create_first,true);
  assert.equal(saves[1].partner_number,partner.number);
  assert.equal(saves[1].preview,true);
  await slot.selectOption("1");
  assert.equal(await manualName.isVisible(),false);
  assert.equal(await manualName.inputValue(),"");

  await page.selectOption("#batchFilter","slots");
  await page.locator('#batchRows [data-slot="3"] button').click();
  await page.getByLabel("選手を新規登録する",{exact:true}).check();
  await page.getByLabel("相方を新規登録する",{exact:true}).check();
  const mateName=page.getByLabel("原本で確認した相方の氏名",{exact:true});
  assert.equal(await manualName.inputValue(),slots[2].name);
  assert.equal(await mateName.inputValue(),slots[2].partner_name);
  assert.equal(await page.locator("#firstNewTeam").isVisible(),false);
  await manualName.fill("合成 甲助");
  await mateName.fill("例示 乙紀");
  const confirmation=page.waitForEvent("dialog").then(async d=>{const detail=d.message();await d.dismiss();return detail;});
  await page.locator("#identitySubmit").click();
  assert.match(await confirmation,/合成 甲介.*合成 甲助.*例示 乙紀/s);
  assert.deepEqual([saves[2].first_profile,saves[2].partner_profile],[{name:"合成 甲助"},{name:"例示 乙紀"}]);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),375);
  await manualName.fill(first.name);
  await page.locator("#identitySubmit").click();
  await page.locator("#identityMessage").getByText("既存の選手候補が見つかりました").waitFor();
  assert.equal(await search.inputValue(),first.name);
  await results.selectOption(first.number);
  assert.equal(await number.inputValue(),first.number);
  assert.equal(await mateName.inputValue(),"例示 乙紀");

  await page.locator("#batchRoundMode").click();
  await page.selectOption("#batchFilter","linkedSaved");
  await page.locator('[data-saved="saved-source"]').getByRole("button",{name:"選手IDを照合",exact:true}).click();
  const dialog=page.locator("#savedReview");
  await dialog.getByRole("checkbox",{name:"選手を新規登録（非公開）",exact:true}).check();
  const savedName=dialog.getByRole("textbox",{name:"新規登録する選手の氏名",exact:true});
  assert.equal(await savedName.inputValue(),slots[2].name);
  await savedName.fill("合成 甲助");
  await page.locator("#savedReviewPreview").click();
  await dialog.getByText("「合成 甲助」で新規登録する場合の候補",{exact:true}).waitFor();
  assert.ok((await dialog.getByRole("combobox",{name:"選手IDの候補",exact:true}).locator("option").allTextContents())
    .some(label=>label.includes(first.number)));
  await dialog.getByRole("checkbox",{name:"候補を確認し、別人として新規登録（非公開）",exact:true}).check();
  assert.equal(await savedName.inputValue(),"合成 甲助");
  await page.locator("#savedReviewPreview").click();
  await page.locator("#savedReviewPlan").getByText(/合成 甲助.*非公開で新規登録/).waitFor();
  assert.equal(saves.at(-1).sides.winner[0].new_name,"合成 甲助");
  assert.equal(saves.at(-1).sides.winner[0].candidate_review,"合成の候補確認");
  const editGames=dialog.getByRole("button",{name:"ゲーム数を訂正する",exact:true});
  await editGames.click();
  assert.equal(await editGames.count(),0);
  const winnerGames=dialog.getByRole("group",{name:"勝者のゲーム数",exact:true});
  const loserGames=dialog.getByRole("group",{name:"敗者のゲーム数",exact:true});
  assert.equal(await winnerGames.getByRole("button",{name:"3",exact:true}).getAttribute("aria-pressed"),"true");
  assert.equal(await loserGames.getByRole("button",{name:"1",exact:true}).getAttribute("aria-pressed"),"true");
  await loserGames.getByRole("button",{name:"2",exact:true}).click();
  await page.locator("#savedReviewPreview").click();
  await page.locator("#savedReviewPlan").getByText(/ゲーム数 3－2/).waitFor();
  assert.deepEqual(saves.at(-1).games,[3,2]);
  await dialog.getByRole("button",{name:"ゲーム数の訂正をやめる",exact:true}).click();
  await page.locator("#savedReviewPreview").click();
  await page.locator("#savedReviewPlan").getByText(/合成 甲助.*非公開で新規登録/).waitFor();
  assert.equal(saves.at(-1).games,undefined);
  assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  await page.setViewportSize({width:1440,height:900});
  assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  assert.deepEqual(errors,[]);
});
