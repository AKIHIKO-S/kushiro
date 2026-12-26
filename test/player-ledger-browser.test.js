"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { randomBytes } = require("node:crypto");

// 既定の申込集計モード・本物の画面・メモリー上の合成データで試す。
test("管理台帳をスマホで検索し、戦績・年度・印刷・編集から一覧へ戻れる", {
  skip: !process.env.KTTA_PLAYWRIGHT_MODULE, timeout: 45000,
}, async t => {
  const key = randomBytes(32).toString("hex");
  Object.assign(process.env, { DB_PATH: ":memory:", ADMIN_KEY: key, KTTA_APP_MODE: "entry" });
  const { chromium, webkit } = require(process.env.KTTA_PLAYWRIGHT_MODULE);
  const { app } = require("../server");
  const db = require("../db");
  const player = db.createPlayer({ name: "合成 見本", team: "検証東部", branch: "釧路", gender: "female" });
  const other = db.createPlayer({ name: "合成 見本", team: "検証西部", branch: "根室", gender: "male" });
  db.addAffiliation(player.id, { team: "兼籍先" });
  const events = ["混合ダブルス", "女子ダブルス", "女子シングルス"];
  const longTournament = "合成大会 第19回くしろオープン／PMシニアオープン（ラージボール）";
  const finalEvent = { "女子ダブルス": "女子ダブルス（一般）", "女子シングルス": "女子1位2位トーナメント" };
  for (const date of ["2026-05-01", "2026-03-01", "2024-05-01", "2022-05-01"]) {
    const cup = db.createTournament({ name: "合成大会" + date, date, public_view_enabled: false });
    if (date === "2026-05-01") {
      const archival = db.createTournament({ name: longTournament, date, public_view_enabled: false });
      assert.ok(!db.historicalReviewStore().seedRoster(archival.id, "女子シングルス", [
        { slot: 1, name: player.name, player_id: player.id, team: "最新大会クラブ" },
        { slot: 2, name: other.name, player_id: other.id, team: other.team },
      ]).error);
    }
    if (date === "2024-05-01") {
      assert.ok(!db.historicalReviewStore().seedRoster(cup.id, "女子シングルス", [
        { slot: 1, name: player.name, player_id: player.id, team: "以前の大会クラブ" },
        { slot: 2, name: other.name, player_id: other.id, team: other.team },
      ]).error);
    }
    for (const event of events.slice().reverse()) {
      for (const [i, round] of ["準決勝", "決勝"].entries()) {
        db.createMatch({ tournament_id: cup.id, event: i && finalEvent[event] || event, round, round_order: i + 1,
          winner_id: player.id, winner_name: player.name, loser_id: other.id, loser_name: other.name,
          winner_sets: 3, loser_sets: 1, status: "completed" });
      }
    }
  }
  const rival = db.createPlayer({ name: "対戦 合成子", team: "検証別部" });
  const old = db.createPlayer({ name: "旧姓 合成子", team: "検証別部" });
  const renamed = db.createPlayer({ name: "新姓 合成子", team: "検証別部" });
  for (const date of ["2025-06-01", "2026-06-01"]) {
    const t = db.createTournament({ name: "改姓検証大会", date });
    db.createMatch({ tournament_id: t.id, event: "女子シングルス", round: "決勝",
      winner_id: renamed.id, winner_name: renamed.name, loser_id: rival.id, loser_name: rival.name,
      winner_sets: 3, loser_sets: 1 });
  }
  const identity_change = { kind: "surname_change", name_source_id: renamed.id, changed_on: "2026-04-01" };
  const preview = db.mergePlayers(old.id, renamed.id, { identity_change, dry_run: true });
  assert.ok(db.mergePlayers(old.id, renamed.id, { identity_change, preview_signature: preview.preview_signature,
    same_person_confirmed: true }).ok);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const base = "http://127.0.0.1:" + server.address().port;
  const useWebKit = process.env.KTTA_TEST_ENGINE === "webkit";
  const browser = await (useWebKit ? webkit : chromium).launch({
    executablePath: useWebKit ? process.env.KTTA_TEST_WEBKIT : process.env.KTTA_TEST_CHROME,
  });
  t.after(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
  const session = await ctx.request.post(base + "/api/auth/admin/session", { data: { key, operator: "合成運営" } });
  assert.equal(session.status(), 200);
  const page = await ctx.newPage(), errors = [];
  page.setDefaultTimeout(7000);
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await page.goto(base + "/admin/#players");
  const box = page.locator("#playerLedger"), dlg = box.locator("dialog[open]");
  const roster = box.locator(".pl-list input[type=search]");
  const sort = box.getByRole("combobox", { name: "選手の並べ方" });
  await roster.waitFor();
  assert.deepEqual(await sort.locator("option").allTextContents(), await page.locator("#pView option").allTextContents());
  await sort.selectOption("team");
  await box.locator(".pl-group summary").filter({ hasText: "検証西部" }).waitFor();
  await sort.selectOption("branch");
  const filterBtn = box.locator(".pl-sort button");
  await filterBtn.click();
  const fields = box.locator("#plFilters select");
  assert.ok((await fields.nth(0).locator("option").allTextContents()).includes("釧路支部"));
  await fields.nth(0).selectOption("釧路支部");
  await fields.nth(1).selectOption("女子");
  await fields.nth(2).selectOption("none");
  assert.equal(await box.locator(".pl-hits").innerText(), "1 名");
  assert.match(await box.locator(".person").innerText(), /最新大会クラブ/);
  await fields.nth(1).selectOption("男子");
  assert.equal(await box.locator(".pl-hits").innerText(), "0 名");
  await box.getByRole("button", { name: "絞り込み解除" }).click();
  assert.equal(await box.locator(".pl-hits").innerText(), "4 名");
  await filterBtn.click();
  await sort.selectOption("accordion");
  await box.locator(".pl-mobile-tools summary").click();
  await box.locator(".pl-mobile-tools [data-act=add]").waitFor();
  await box.locator(".pl-mobile-tools summary").click();
  await roster.fill("合成　見本");
  const east = box.locator(".person").filter({ hasText: "最新大会クラブ" });
  assert.match(await east.innerText(), /同姓同名/);
  assert.ok((await east.boundingBox()).y < 330);
  const west = box.locator(".person").filter({ hasText: "検証西部" });
  const nameColor = row => row.locator(".person-name").evaluate(el => getComputedStyle(el).color);
  assert.notEqual(await nameColor(east), await nameColor(west));
  assert.equal(await east.locator(".person-branch").innerText(), "釧路支部");
  await east.click();
  const row = box.locator("details[open] .match").first();
  await row.waitFor();
  const headerColor = () => box.locator(".identity").evaluate(el => getComputedStyle(el).backgroundColor);
  const eastColor = await headerColor();
  assert.equal(await box.locator(".identity .person-branch").innerText(), "釧路支部");
  assert.ok((await box.locator(".pl-golist").boundingBox()).y >= 22);
  assert.ok((await row.boundingBox()).y < 470);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.doesNotMatch(await box.innerText(), /[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}/i);
  assert.deepEqual(await box.locator("details[open] h3").allTextContents(),
    ["混合ダブルス", "女子ダブルス", finalEvent["女子ダブルス"], "女子シングルス", finalEvent["女子シングルス"]]);
  assert.deepEqual((await box.locator("details[open] .ledger-round").allTextContents()).slice(0, 2), ["準決勝", "決勝"]);
  assert.match(await box.locator(".identity .team").innerText(), /1大会出場/);
  assert.match(await box.locator(".identity .team").innerText(), /最新大会クラブ.*2026\/05\/01/s);
  await row.press("Enter");
  assert.equal(await dlg.locator("h2").textContent(), "試合詳細");
  await page.goBack();
  await dlg.waitFor({ state: "hidden" });
  await row.waitFor();
  await box.locator('.actions [data-tab="overview"]').click();
  assert.match(await box.locator(".stats-teams").innerText(), /最新大会\s*最新大会クラブ/u);
  // 戦績とスタッツは一続き、編集・印刷は独立した操作として狭い端末でも押せること。
  for (const width of [320, 375, 791, 834, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const buttons = await box.locator(".actions button").evaluateAll(nodes => nodes.map(el => {
      const { left, right, width, height } = el.getBoundingClientRect();
      return { left, right, width, height, fits: el.scrollWidth <= el.clientWidth,
        selected: el.hasAttribute("aria-current"), bg: getComputedStyle(el).backgroundColor };
    }));
    const [matches, stats, edit, print] = buttons;
    assert.deepEqual(buttons.map(b => b.selected), [false, true, false, false]);
    assert.notEqual(matches.bg, stats.bg);
    assert.equal(matches.right, stats.left);
    assert.ok(stats.right < edit.left && edit.right < print.left, JSON.stringify(buttons));
    assert.ok(buttons.every(b => b.left >= 0 && b.right <= width && b.width >= 44 && b.height >= 44 && b.fits),
      width + "px " + JSON.stringify(buttons));
  }
  await page.setViewportSize({ width: 375, height: 812 });
  const history = box.locator(".stats-teams details");
  await history.locator("summary").click();
  assert.match(await history.innerText(), /2026\/05\/01.*最新大会クラブ/s);
  assert.match(await history.innerText(), /2024\/05\/01.*以前の大会クラブ/s);
  const historyRow = history.getByRole("listitem").first();
  assert.equal(await historyRow.locator(".stats-team-event").textContent(), longTournament);
  for (const width of [375, 1024, 1366, 1600]) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await historyRow.evaluate(el => {
      const row = el.getBoundingClientRect();
      const fields = [...el.children].map(n => {
        const layout = document.createRange();
        layout.selectNodeContents(n);
        return [...layout.getClientRects()].filter(r => r.width > 0);
      });
      const overlaps = (a,b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      return {
        dateLines: fields[0].length, titleLines: fields[1].length,
        contained: fields.flat().every(r => r.left >= row.left - 1 && r.right <= row.right + 1),
        overlap: fields.some((a,i) => fields.slice(i+1).some(b => a.some(r => b.some(t => overlaps(r,t))))),
      };
    });
    assert.equal(layout.dateLines, 1, `${width}px`);
    assert.ok(layout.titleLines <= 4 && layout.contained && !layout.overlap, `${width}px: ${JSON.stringify(layout)}`);
  }
  await page.setViewportSize({ width: 375, height: 812 });
  const categories = box.locator(".stats-categories tbody tr");
  assert.deepEqual(await categories.locator("th").allTextContents(), events);
  assert.deepEqual(await categories.locator("td:nth-child(2)").allTextContents(), ["1大会", "1大会", "1大会"]);
  assert.deepEqual(await categories.locator(".stats-win").allTextContents(), ["2勝", "2勝", "2勝"]);
  const top = box.locator(".stats-opponents");
  assert.equal(await top.locator("tbody tr").count(), 1);
  assert.match(await top.locator("button").innerText(), /検証西部/);
  assert.match(await top.locator(".stats-count").innerText(), /6回/);
  assert.match(await top.locator(".stats-rate").innerText(), /100\.0%/);
  await top.locator("button").click();
  assert.equal(await dlg.locator("h2").innerText(), "対戦履歴");
  assert.equal(await dlg.locator(".stats-meetings dd").count(), 6);
  assert.match(await dlg.locator("dd").first().innerText(), /3–1/);
  await page.goBack();
  await dlg.waitFor({ state: "hidden" });
  await top.waitFor();
  await box.locator('.years [data-year=""]').click();
  assert.deepEqual(await categories.locator("td:nth-child(2)").allTextContents(), ["4大会", "4大会", "4大会"]);
  assert.match(await top.locator(".stats-count").innerText(), /24回/);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await box.locator('.years [data-year="2026"]').click();
  await page.goBack();
  await row.waitFor();
  await page.goBack();
  await roster.waitFor();
  assert.equal(await roster.inputValue(), "合成　見本");
  assert.equal(new URL(page.url()).hash, "#players");
  await page.goForward();
  await row.waitFor();
  const swipe = (dx, dy) => box.locator(".identity").evaluate((el, delta) => {
    function fire(type, x, y) {
      const event = new Event(type, { bubbles: true });
      const contacts = [{ clientX: x, clientY: y }];
      Object.defineProperties(event, {
        touches: { value: type === "touchstart" ? contacts : [] },
        changedTouches: { value: contacts },
      });
      el.dispatchEvent(event);
    }
    fire("touchstart", 60, 105);
    fire("touchend", 60 + delta.dx, 105 + delta.dy);
  }, { dx, dy });
  await box.locator('.actions [data-tab="overview"]').click();
  await swipe(35, 120);
  assert.ok(await box.locator(".stats-pane").isVisible());
  await swipe(160, 6);
  await row.waitFor();
  await swipe(160, 6);
  await roster.waitFor();
  assert.equal(await roster.inputValue(), "合成　見本");
  await east.click();
  await row.waitFor();
  await row.click();
  await page.keyboard.press("Escape");
  await box.locator(".pl-older").selectOption("2022");
  assert.equal(await box.locator(".match").count(), 6);
  await box.locator('.years [data-year=""]').click();
  assert.match(await box.locator(".identity .team").innerText(), /4大会出場/);
  assert.equal(await box.locator(".match").count(), 24);
  await page.evaluate(() => window.scrollTo(0, 360));
  await box.locator(".pl-pinned").waitFor();
  assert.equal(await box.locator(".pl-pinned").evaluate(el => getComputedStyle(el).backgroundColor), eastColor);
  await page.evaluate(() => window.scrollTo(0, 0));
  await box.locator(".pl-mfilter").click();
  await box.locator(".pl-ftext").fill("対象のない検索語");
  await box.locator(".pl-records [data-reset]").click();
  await row.waitFor();
  await box.locator(".pl-toprint").click();
  const jtta = dlg.locator('[data-report="jtta"]');
  assert.equal(await jtta.isChecked(), false);
  await jtta.check();
  assert.match(await dlg.locator(".paper").textContent(), /JTTA会員ID/);
  await jtta.uncheck();
  assert.doesNotMatch(await dlg.locator(".paper").textContent(), /JTTA会員ID/);
  assert.equal(await dlg.locator(".paper").textContent(), await page.locator("body > .pl-paperonly .paper").textContent());
  const oldTitle = await page.title();
  await page.evaluate(() => { window.print = () => {
    window.testPrintTitle = document.title;
    window.dispatchEvent(new Event("afterprint"));
  }; });
  await dlg.getByRole("button", { name: "印刷・PDF保存" }).click();
  assert.equal(await page.evaluate(() => window.testPrintTitle), player.name + " 個人明細");
  assert.equal(await page.title(), oldTitle);
  const identity = dlg.locator('[data-report="identity"]');
  await identity.uncheck();
  await dlg.getByRole("button", { name: "印刷・PDF保存" }).click();
  assert.equal(await page.evaluate(() => window.testPrintTitle), "個人明細");
  assert.equal(await page.title(), oldTitle);
  await identity.check();
  const downloadPromise = page.waitForEvent("download");
  await page.evaluate(id => {
    const a = document.createElement("a");
    a.href = "/api/players/" + encodeURIComponent(id) + "/match-report?output=pdf&fields=matches";
    document.body.append(a); a.click(); a.remove();
  }, player.id);
  const download = await downloadPromise;
  assert.equal(download.suggestedFilename(), player.name + " 個人明細.pdf");
  await dlg.locator("[data-close]").click();
  await box.locator('.actions [data-tab="overview"]').click();
  const changed=db.createTournament({name:"合成の追加大会",date:"2026-06-20",public_view_enabled:false});
  assert.ok(!db.historicalReviewStore().seedRoster(changed.id,"女子シングルス",[
    {slot:1,name:player.name,player_id:player.id,team:"反映後の大会クラブ"},
    {slot:2,name:other.name,player_id:other.id,team:other.team},
  ]).error);
  await page.evaluate(() => {
    const channel = new BroadcastChannel("ktta-player-history");
    channel.postMessage("changed"); channel.close();
  });
  await box.locator(".identity .team").getByText("反映後の大会クラブ",{exact:true}).waitFor();
  assert.match(await box.locator(".stats-team-history").textContent(), /以前の大会クラブ/u);
  await box.locator(".stats-tournament").first().click();
  await row.waitFor();
  await box.locator('.actions [data-tab="edit"]').click();
  const form = box.locator(".pl-editform");
  await form.locator("[name=team]").fill("改訂後所属");
  await page.goBack();
  await dlg.getByRole("button", { name: "編集に戻る" }).click();
  assert.equal(await form.locator("[name=team]").inputValue(), "改訂後所属");
  assert.equal(await form.locator("[name=effective]").evaluate(el => el.required), true);
  await form.locator("[name=effective]").fill("2026-06-01");
  await form.locator(".pl-jedit").click();
  await form.locator("[name=jtta]").fill("０００００００２１");
  await form.locator("[name=verified]").check();
  await form.locator("[type=submit]").click();
  assert.match(await dlg.locator(".diff").innerText(), /検証東部/);
  assert.equal(db.getPlayerRecord(player.id).team, "検証東部");
  await dlg.getByRole("button", { name: "保存する" }).click();
  await box.locator(".stats-pane").waitFor();
  assert.equal(db.getPlayerRecord(player.id).team, "改訂後所属");
  assert.deepEqual(db.currentAffiliations(player.id).map(a => a.team), ["兼籍先", "改訂後所属"]);
  assert.equal(db.playerJtta.get(player.id).jtta_id, "000000021");
  assert.equal(db.playerJtta.get(player.id).verified, true);
  await box.locator(".pl-golist").click();
  await roster.waitFor();
  assert.equal(await roster.inputValue(), "合成　見本");
  await box.locator(".pl-mobile-tools summary").click();
  await box.getByRole("button", { name: /従来の一覧/ }).click();
  await page.locator("#playerLegacy").waitFor();
  await page.locator("#plModeLedger").click();
  await roster.waitFor();
  await west.click();
  await box.locator(".identity").getByText("根室支部").waitFor();
  assert.notEqual(await headerColor(), eastColor);
  await box.locator(".pl-golist").click();
  await roster.fill(renamed.name);
  await box.locator(".person").filter({ hasText: renamed.name }).click();
  await box.locator('.years [data-year="2025"]').click();
  assert.equal(await box.locator(".identity").evaluate(el => el.style.getPropertyValue("--player-branch")), "");
  assert.notEqual(await headerColor(), eastColor);
  assert.equal(await box.locator(".identity h1").innerText(), old.name);
  assert.equal(await box.locator(".ledger-home").innerText(), old.name);
  await box.locator('.actions [data-tab="overview"]').click();
  assert.equal(await box.locator(".identity h1").innerText(), old.name);
  await box.locator('.years [data-year=""]').click();
  assert.equal(await box.locator(".identity h1").innerText(), old.name + "／" + renamed.name);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await box.locator('.actions [data-tab="edit"]').click();
  assert.equal(await form.locator("[name=name]").inputValue(), renamed.name);
  assert.deepEqual(errors, []);
});
