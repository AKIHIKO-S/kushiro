// 運営と観戦の共通スタイルが種目の違いを消さないことを配信順のまま確認する。
"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");

test("観戦の44台で種目色・略号・対戦者が検索、回転、速報後も一致する", {
  skip: !process.env.KTTA_PLAYWRIGHT_MODULE && "ブラウザー検証時にKTTA_PLAYWRIGHT_MODULEを指定",
  timeout: 60000,
}, async t => {
  Object.assign(process.env,{NODE_ENV:"test",DB_PATH:":memory:",ADMIN_KEY:randomUUID(),OWNER_KEY:randomUUID(),KTTA_APP_MODE:"spectator"});
  const db = require("../db");
  const tid = db.seedOperationDemo();
  db.setCourtLayout(tid,{court_rows:4,court_cols:11});
  process.env.KTTA_APP_MODE = "full";
  const server = require("../server").app.listen(0,"127.0.0.1");
  await require("node:events").once(server,"listening");
  t.after(()=>server.close());
  const browser = await require(process.env.KTTA_PLAYWRIGHT_MODULE).chromium.launch({executablePath:process.env.KTTA_TEST_CHROME});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:375,height:812},isMobile:true,hasTouch:true,serviceWorkers:"block"});
  page.setDefaultTimeout(8000);
  await page.goto("http://127.0.0.1:"+server.address().port+"/viewer/live/?t="+tid,{waitUntil:"domcontentloaded"});
  await page.waitForSelector(".cb-cell.is-live");
  const read = () => page.evaluate(()=>Array.from(document.querySelectorAll(".cb-key:not(.is-empty)"),key=>{
    const cell = document.querySelector('[data-court="'+key.dataset.key+'"]');
    return [key.dataset.key,key.querySelector(".cb-code").textContent,getComputedStyle(key).backgroundColor,
      getComputedStyle(cell).backgroundColor,cell.getAttribute("aria-label")];
  }));
  const initial = await read();
  assert.equal(initial.length,18);
  assert.equal(new Set(initial.map(row=>row[2])).size,5);
  for (const [no,code,mapColor,cellColor,label] of initial) {
    assert.equal(mapColor,cellColor);
    assert.ok(label.includes("コート"+no));
    assert.ok(label.includes(({男単:"男子シングルス",女単:"女子シングルス",男複:"男子ダブルス",
      女複:"女子ダブルス",混複:"混合ダブルス"})[code]));
  }
  assert.equal(await page.locator(".cb-cell.is-empty:visible").count(),0);
  assert.equal(await page.locator(".cb-key").count(),44);
  const input = page.locator(".cb-find input");
  await input.fill("女複");
  assert.equal(await page.locator(".cb-key.cb-found").count(),initial.filter(row=>row[1]==="女複").length);
  await input.fill("１２番台");
  await page.getByText("90° 回転",{exact:true}).click();
  await page.evaluate(()=>LV.render());
  assert.equal(await input.inputValue(),"１２番台");
  assert.deepEqual(await read(),initial);
  await page.locator('[data-key="12"]').click();
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.court),"12");
  await page.locator('[data-court="12"]').click();
  await page.waitForSelector("#lvOverlay dialog[open]");
  assert.ok((await page.locator("#lvOverlay dialog").innerText()).includes("12"));
});
