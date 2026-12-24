// 公開フォームと受付画面をブラウザーで検証する。候補選択、重複確認、通信断からの再試行を扱う。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const crypto = require("node:crypto");
const playwright = process.env.KTTA_PLAYWRIGHT_MODULE;

process.env.DB_PATH = ":memory:";
process.env.KTTA_APP_MODE = "entry";
process.env.ADMIN_KEY = "synthetic-web-test";
process.env.SMTP_USER = "";
process.env.SMTP_PASS = "";
delete process.env.SHEETS_BACKUP_URL;
delete process.env.TURNSTILE_SECRET;
delete process.env.TURNSTILE_SITEKEY;

async function launch(t) {
  const db = require("../db"), { app } = require("../server");
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const { chromium } = require(playwright);
  const browser = await chromium.launch({ executablePath: process.env.KTTA_TEST_CHROME });
  t.after(async () => {
    await browser.close();
    await new Promise(resolve => server.close(resolve));
  });
  return { browser, db, base: "http://127.0.0.1:" + server.address().port };
}
const event = "男子シングルス";
const entry = { type: "singles", event, name: "合成 最初", team: "合成卓球部", furigana: "ごうせい さいしょ" };
const form = {
  team_name: "合成卓球部", contact_name: "合成 担当", contact_tel: "000-0000-0000",
  contact_email: "fictional@example.invalid", entries: [entry],
};
const browserTest = { skip: !playwright && "Playwright の指定時に実行", timeout: 45000 };

test("候補に支部の頭文字を表示し、選択では所属名だけを入力する", browserTest, async t => {
  const { browser, db, base } = await launch(t);
  const player = db.createPlayer({ name: "合成 支部確認", furigana: "ごうせい しぶかくにん", team: "合成中学校", branch: "釧路" });
  const tour = db.createTournament({ name: "合成 候補表示", date: "2099-08-01" });
  db.updateEntrySettings(tour.id, { entries_open: true, entry_suggest_players: true,
    event_config: [{ name: event, fee: 700, type: "singles" }],
    field_config: { version: 1, fields: { name_split: "hidden", furigana: "optional", player_team: "required" } } });
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  await page.goto(base + "/entry/" + tour.id);
  const details = page.locator("#eventsContainer details").first();
  if (!await details.evaluate(el => el.open)) await details.locator("summary").click();
  const row = details.locator(".entry-row").first();
  await row.locator('input[name$="_name"]').fill(player.name);
  const candidate = page.getByRole("option", { name: /釧：合成中学校/ });
  await candidate.click();
  assert.equal(await row.locator('input[name$="_team"]').inputValue(), "合成中学校");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
});

test("大会一覧は375pxと1440pxで日、受付状態、締切を読み取れ、過去大会の検索と移動も維持する", browserTest, async t => {
  const { browser, db, base } = await launch(t);
  const name = "合成検証　卓球選手権兼ジュニア・年代別オープン大会（シングルス・ダブルス）";
  const jstDate = days => new Date(Date.now() + days * 86_400_000).toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
  const jp = iso => Number(iso.slice(5, 7)) + "月" + Number(iso.slice(8, 10)) + "日";
  const first = db.createTournament({ name, date: jstDate(14) });
  db.updateEntrySettings(first.id, { entries_open: true, entry_deadline: jstDate(7) });
  db.createTournament({ name: "合成 受付前の大会", date: "2099-05-06" });
  const old = db.createTournament({ name: "合成 過去大会", date: "2022-02-11", status: "completed" });
  const errors = [];
  for (const width of [375, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: width === 375 ? 812 : 900 }, reducedMotion: "reduce" });
    page.on("pageerror", e => errors.push(e.message));
    assert.ok((await page.request.post(base + "/api/auth/admin/session", { data: { key: process.env.ADMIN_KEY } })).ok());
    await page.goto(base + "/admin/#list");
    const row = page.locator(".ed-tl__row").filter({ hasText: name });
    await row.waitFor();
    assert.equal(await page.locator(".ed-tl__row").first().locator(".ed-tl__name").innerText(), name);
    assert.equal(await page.locator(".ed-top:visible").count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.match(await row.locator(".ed-tl__meta").innerText(),
      new RegExp(jp(first.date) + "[\\s\\S]*受付中[\\s\\S]*締切[\\s\\S]*" + jp(jstDate(7))));
    const [bounds, title, meta, count] = await Promise.all([row.boundingBox(),
      row.locator(".ed-tl__name").boundingBox(), row.locator(".ed-tl__meta").boundingBox(), row.locator(".ed-tl__count").boundingBox()]);
    assert.ok(title.y + title.height <= meta.y);
    assert.ok(count.x + count.width <= bounds.x + bounds.width);
    assert.ok(width === 375 ? meta.y + meta.height <= count.y : title.x + title.width < count.x);
    const countNumber = row.locator(".ed-tl__count > .ed-num");
    assert.equal(await countNumber.innerText(), "0");
    assert.equal(await countNumber.evaluate(el => getComputedStyle(el).fontSize), width === 375 ? "22px" : "24px");
    if (process.env.KTTA_UI_SCREENSHOTS) await page.screenshot({
      path: path.join(process.env.KTTA_UI_SCREENSHOTS, `20261216_大会一覧_${width}px.png`),
    });
    assert.equal(await page.locator(".ed-archive").evaluate(el => el.open), false);
    await page.getByRole("searchbox", { name: "大会を探す" }).fill("過去大会");
    assert.equal(await page.locator(".ed-archive").evaluate(el => el.open), true);
    assert.equal(await page.getByRole("link", { name: /合成 過去大会/ }).getAttribute("href"), "#desk/" + old.id);
    await page.close();
  }
  assert.deepEqual(errors, []);
});

test("受付の保存とメールの状態を分けて表示し、確認終了時に本人用の画面を閉じる", browserTest, async t => {
  const { browser, db, base } = await launch(t);
  const tour = db.createTournament({ name: "合成 受付確認大会", date: "2099-08-01" });
  db.updateEntrySettings(tour.id, {entries_open:true,event_config:[{name:event,fee:700,type:"singles"}]});
  const claim = db.createTeamEntry(tour.id,structuredClone(form),crypto.randomUUID(),{queue_mail:true});
  for (const job of db.claimEntryMail(claim.submission_id)) db.finishEntryMail(job,true);
  for (const width of [375,1440]) {
    const page = await browser.newPage({viewport:{width,height:width === 375 ? 812 : 900}});
    await page.goto(base + "/entry/status?tournament=" + tour.id);
    await page.locator("#tokenInput").fill(claim.applicant_token);
    const response = page.waitForResponse(base + "/api/auth/applicant/session");
    await page.locator("#lookupForm button").click();
    assert.equal((await response).headers()["cache-control"],"no-store");
    await page.locator("#endLookup").waitFor();
    assert.equal(await page.locator("#tokenInput").inputValue(),"");
    assert.equal(await page.locator("#rToken").innerText(),claim.applicant_token.slice(-4));
    assert.match(await page.locator("#rMail").innerText(),/保存済み.*\n申込時の控え：メールサーバー受付済み.*到着は未確認/);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),width);
    if (process.env.KTTA_RECEIPT_SCREENSHOTS) await page.screenshot({
      path:path.join(process.env.KTTA_RECEIPT_SCREENSHOTS,"20261217_受付確認_"+width+"px.png"),fullPage:true});
    await page.locator("#endLookup").click();
    await page.locator("#tokenInput").waitFor();
    assert.equal((await page.request.get(base+"/api/applicant/me")).status(),401);
    await page.close();
  }
});

test("通信断で申込の修正結果が不明でも入力を残し、保存済みなら再試行で二重に編集しない", browserTest, async t => {
  const { browser, db, base } = await launch(t);
  const tour = db.createTournament({ name: "合成 受付の修正", date: "2099-08-01" });
  db.updateEntrySettings(tour.id, { entries_open: true, event_config: [{ name: event, fee: 700, type: "singles" }] });
  const claim = db.createTeamEntry(tour.id, structuredClone(form), crypto.randomUUID());
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(base + "/entry/status?tournament=" + tour.id);
  await page.locator("#tokenInput").fill(claim.applicant_token);
  await page.locator('#lookupForm button[type="submit"]').click();
  await page.locator("#editOpen").click();
  const input = page.locator('[data-k="e0.name"]');
  await input.fill("合成 訂正");
  let first = true, writes = 0, submitted = 0, lookups = 0, operation;
  await page.route("**/api/applicant/submission", async route => {
    const body = route.request().postDataJSON();
    submitted++;
    if (first) {
      first = false;
      operation = body;
      await route.fulfill({ status: 502, contentType: "text/html", body: "<html>合成通信障害</html>" });
    } else {
      assert.deepEqual(body, operation);
      const persisted = await route.fetch();
      assert.equal(persisted.status(), 200);
      writes++;
      await route.abort("failed");
    }
  });
  await page.route("**/api/applicant/submission/receipt", async route => { lookups++; await route.continue(); });
  await page.locator("#editSave").click();
  await page.getByRole("button", { name: "保存を確認・再試行" }).waitFor();
  assert.match(await page.locator("#editErr").innerText(), /入力は残っています/);
  assert.equal(await input.inputValue(), "合成 訂正");
  assert.equal(writes, 0);
  assert.equal(db.getEntrants(tour.id)[0].name, entry.name);
  await page.getByRole("button", { name: "保存を確認・再試行" }).click();
  await page.getByText("修正を保存しました。").waitFor();
  assert.equal(await page.locator("#editPane").isVisible(), false);
  assert.equal(db.getEntrants(tour.id)[0].name, "合成 訂正");
  assert.equal(db.getSubmissionById(claim.submission_id).total_amount, 700);
  assert.equal(writes, 1);
  assert.equal(submitted, 2);
  assert.equal(lookups, 3);
  assert.deepEqual(errors, []);
});

test("新規申込で所属だけ書いた行を止め、全員を入力した後は応答が途切れても同じ受付番号を取得する", browserTest, async t => {
  const { browser, db, base } = await launch(t);
  const tour = db.createTournament({ name: "合成 新規の申込", date: "2099-08-01" });
  db.updateEntrySettings(tour.id, { entries_open: true, event_config: [{ name: event, fee: 700, type: "singles" }],
    field_config: { version: 1, fields: { name_split: "hidden", furigana: "optional", player_team: "required" } } });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(base + "/entry/" + tour.id);
  for (const key of ["team_name", "contact_name", "contact_tel", "contact_email"]) {
    await page.locator(`#entryForm [name="${key}"]`).fill(form[key]);
  }
  const details = page.locator("#eventsContainer details").first();
  if (!await details.evaluate(el => el.open)) await details.locator("summary").click();
  await details.getByRole("button", { name: /選手を1つ追加/ }).click();
  const rows = details.locator(".entry-row");
  await rows.nth(0).locator('input[name$="_name"]').fill(entry.name);
  await rows.nth(0).locator('input[name$="_team"]').fill(entry.team);
  await rows.nth(1).locator('input[name$="_team"]').fill("合成別卓球部");
  let writes = 0, receiptChecks = 0;
  const submitPath = "/api/public/tournaments/" + tour.id + "/submit-team-entry";
  await page.route("**" + submitPath + "*", async route => {
    const mode = new URL(route.request().url()).searchParams.get("review");
    if (mode === "receipt") receiptChecks++;
    if (mode) return route.continue();
    const persisted = await route.fetch();
    assert.equal(persisted.status(), 201);
    writes++;
    await route.abort("failed");
  });
  await page.locator("#submitBtn").click();
  await page.getByRole("alert").filter({ hasText: "氏名のない入力欄" }).waitFor();
  assert.equal(db.getEntrants(tour.id).length, 0);
  await rows.nth(1).locator('input[name$="_name"]').fill("合成 最後");
  await page.locator("#submitBtn").click();
  await page.getByRole("button", { name: "この内容で送信する", exact: true }).click();
  await page.getByRole("heading", { name: "申込を受け付けました" }).waitFor();
  const token = await page.locator(".ticket-code").innerText();
  const share = await page.locator("#ttSummaryText").innerText();
  assert.doesNotMatch(share,/担当:|電話:|メール:|@/);
  assert.ok(!share.includes(token));
  assert.equal(db.getSubmissionByToken(token).total_amount, 1400);
  assert.deepEqual(db.getEntrants(tour.id).map(e => e.name).sort(), ["合成 最初", "合成 最後"].sort());
  assert.equal(writes, 1);
  assert.equal(receiptChecks, 1);
  assert.deepEqual(errors, []);
});

test("ダブルスの重複理由を表示し、確認前の送信を止め、修正・別人としての送信を選べる", browserTest, async t => {
  const { browser, db, base } = await launch(t);
  const event = "男子ダブルス";
  const pair = { event, type: "doubles", name1: "合成 先行者", name2: "合成 同名", team1: "合成先行所属", team2: "合成先行所属" };
  for (const width of [375, 1440]) {
    const tour = db.createTournament({ name: "合成 重複警告の検証", date: "2099-08-01" });
    db.updateEntrySettings(tour.id, { entries_open: true, event_config: [{ name: event, fee: 1000, type: "doubles" }],
      field_config: { version: 1, fields: { name_split: "hidden", furigana: "optional", player_team: "required" } } });
    const first = db.createTeamEntry(tour.id, { ...form, team_name: "表示してはいけない合成団体", contact_name: "非表示の合成担当", entries: [pair] });
    assert.ok(first.ok, first.error);

    const page = await browser.newPage({ viewport: { width, height: 812 }, reducedMotion: "reduce" });
    const errors = [];
    let writes = 0;
    page.on("pageerror", e => errors.push(e.message));
    page.on("request", req => {
      const url = new URL(req.url());
      if (req.method() === "POST" && url.pathname.endsWith("/submit-team-entry") && !url.searchParams.has("review")) writes++;
    });
    const ticket = page.waitForResponse(response => response.url().endsWith("/suggest-ticket"));
    await page.goto(base + "/entry/" + tour.id);
    await ticket;
    for (const key of ["team_name", "contact_name", "contact_tel", "contact_email"]) {
      await page.locator('#entryForm [name="' + key + '"]').fill(form[key]);
    }
    const rows = page.locator("#eventsContainer .entry-row");
    const slot = (row, name) => rows.nth(row).locator('input[name$="_' + name + '"]');
    await slot(0, "n1").fill("合成 申込者甲");
    await slot(0, "t1").fill(form.team_name);
    await slot(0, "t2").fill(form.team_name);
    await slot(0, "n2").fill("合成 同名");
    const early = rows.nth(0).locator(".pair-side").nth(1).getByText("同じ種目に同名の申込があります", { exact: true });
    await early.waitFor();
    await page.getByRole("button", { name: /ペアを1つ追加/ }).click();
    await slot(1, "n1").fill("合成　同名");
    await slot(1, "t1").fill("合成別所属");
    await slot(1, "n2").fill("合成 申込者乙");
    await slot(1, "t2").fill("合成別所属");

    await page.locator("#submitBtn").click();
    const warning = rows.nth(0).locator("[data-duplicate-review]");
    await warning.waitFor();
    const text = await warning.innerText();
    assert.match(text, /未受付：重複の確認が必要です/);
    assert.match(text, /今回の入力内で/);
    assert.match(text, /受付済みの申込と、同じ大会・同じ種目で氏名が一致/);
    assert.equal(await slot(0, "n2").evaluate(el => document.activeElement === el), true);
    assert.match(await slot(0, "n2").getAttribute("aria-describedby"), /ttDuplicateWarning/);
    assert.equal(await warning.getByRole("link", { name: /申込番号で確認・修正/ }).getAttribute("target"), "_blank");
    assert.equal(writes, 0);
    assert.equal(db.getEntrants(tour.id).length, 1);

    const reviewButton = page.getByRole("button", { name: "重複を確認する" });
    await reviewButton.click();
    const summary = page.locator(".tt-dup-summary");
    await summary.waitFor();
    assert.match(await summary.innerText(), /男子ダブルス：合成 同名（明細1・選手2）/);
    assert.match(await summary.innerText(), /明細2・選手1/);
    assert.doesNotMatch(await summary.innerText(), /非表示|表示してはいけない|合成 先行者/);
    const confirm = page.getByRole("button", { name: "この内容で送信する", exact: true });
    const ack = page.getByRole("checkbox", { name: "同じ選手・同じ申込を重ねて送るものではありません" });
    assert.equal(await confirm.isEnabled(), false);
    assert.equal(await ack.isChecked(), false);
    assert.equal(await page.locator("#ttBar").isVisible(), false, "固定バーで警告の末尾を隠さない");
    assert.equal(writes, 0);
    const widthPair = await summary.evaluate(el => [el.scrollWidth, el.clientWidth]);
    assert.ok(widthPair[0] <= widthPair[1] + 1, JSON.stringify(widthPair));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    if (process.env.KTTA_DUPLICATE_SCREENSHOTS) await summary.screenshot({
      path: path.join(process.env.KTTA_DUPLICATE_SCREENSHOTS, "20261217_重複の理由_" + width + "px.png"),
    });

    await page.getByRole("button", { name: "該当欄へ戻る" }).click();
    assert.equal(await slot(0, "n2").evaluate(el => document.activeElement === el), true);
    assert.equal(await slot(0, "n2").inputValue(), "合成 同名");
    await rows.nth(1).getByRole("button", { name: "削除" }).click();
    assert.equal(await page.locator("[data-duplicate-review]").count(), 0);
    assert.doesNotMatch(await slot(0, "n2").getAttribute("aria-describedby") || "", /ttDuplicateWarning/);

    if (width === 375) {
      await slot(0, "n2").fill("合成 修正後");
      await page.locator("#submitBtn").click();
      await confirm.waitFor();
      assert.equal(await ack.count(), 0, "重複が解消したら通常の確認");
    } else {
      await page.locator("#submitBtn").click();
      await reviewButton.click();
      await summary.waitFor();
      assert.doesNotMatch(await summary.innerText(), /今回の入力内で/);
      await ack.check();
      assert.equal(await confirm.isEnabled(), true);
    }
    await confirm.click();
    await page.getByRole("heading", { name: "申込を受け付けました" }).waitFor();
    assert.equal(writes, 1);
    assert.equal(db.getEntrants(tour.id).length, 2);
    assert.deepEqual(errors, []);
    await page.close();
  }
});
