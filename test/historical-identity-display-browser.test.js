// 照合後に表示済みの個人明細を再読込し、氏名と所属に加えて回戦や不戦勝の表示がそろうことを検証する。
const {test} = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const playwrightPath = process.env.KTTA_PLAYWRIGHT_MODULE;
const publicDir = path.join(__dirname,"../public");

test("開いた個人明細も照合後の氏名と所属を読み直し、種目や不戦勝の表示を維持する",{
  skip: !playwrightPath && "KTTA_PLAYWRIGHT_MODULE に Playwright のパスを指定すると実行します",
  timeout:30000,
},async t=>{
  const {chromium}=require(playwrightPath);
  const browser=await chromium.launch({executablePath:process.env.KTTA_TEST_CHROME});
  t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:850}});
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on("pageerror",err=>errors.push(err.message));
  await page.setContent('<html lang="ja"><meta name="viewport" content="width=device-width, initial-scale=1"><main id="playerLedger"></main></html>');
  await page.addStyleTag({path:path.join(publicDir,"admin/player-ledger.css")});
  for(const file of ["shared/common.js","shared/player-search.js","shared/player-match-records.js","admin/player-ledger.js"]){
    await page.addScriptTag({path:path.join(publicDir,file)});
  }
  await page.evaluate(async()=>{
    const player={id:"test-1",player_no:"100001",name:"検証 選手甲",team:"合成クラブ"};
    window.testRecords=[{
      id:"history-1",tournament_id:"t-test",tournament_label:"合成大会",tournament_date:"2025-11-12",
      round:"1回戦",event:"男子シングルス",winner_id:player.id,loser_name:"氏名要確認（枠94）",
      loser_team:"所属要確認",opp_team:"所属要確認",is_walkover:1,
    }];
    TT.api.get=async url=>url.endsWith("/match-records?view=ledger") ? {player, matches:window.testRecords, affiliations:[], tournament_affiliations:[]}
      : url.endsWith("/match-records") ? window.testRecords
      : url.endsWith("/jtta-summary") ? {verified:[],linked:[]}
      : url.endsWith("/jtta") ? {jtta:null} : url.endsWith("/affiliations") ? {affiliations:[]} : player;
    const ledger=KTTAPlayerLedger.mount(document.getElementById("playerLedger"),{state:{players:[player]}});
    await ledger.select(player.id);
  });
  const record=page.locator(".pl-records");
  await record.getByText("氏名要確認（枠94）",{exact:true}).waitFor();
  await page.evaluate(()=>{
    Object.assign(window.testRecords[0],{loser_id:"test-2",loser_display_name:"検証 選手乙",loser_display_team:"当時の卓球部"});
    document.getElementById("playerLedger").firstElementChild.dispatchEvent(new Event("ktta-history-changed"));
  });
  await record.getByText("検証 選手乙",{exact:true}).waitFor();
  assert.match(await record.innerText(),/当時の卓球部/);
  assert.match(await record.innerText(),/不戦勝/);
  assert.match(await record.innerText(),/男子シングルス/);
  assert.doesNotMatch(await record.innerText(),/氏名要確認|所属要確認/);
  await page.setViewportSize({width:375,height:812});
  await record.getByText("検証 選手乙",{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),375);
  assert.deepEqual(errors,[]);
});
