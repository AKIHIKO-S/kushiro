// 実ブラウザーで 960px の切替とキーボードを検証する。
// KTTA_PLAYWRIGHT_MODULE=/path/to/playwright KTTA_TEST_CHROME=/path/to/chrome node --test test/entry-desk-browser.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const playwrightPath = process.env.KTTA_PLAYWRIGHT_MODULE;
const publicDir = path.join(__dirname, "../public");
const singles = "男子シングルス";
const doubles = "混合ダブルス";

function submission(sid, team, name, kana, event, status, issues = [], mail = []) {
  const confirmed = status === "confirmed";
  return {
    submission_id: sid, team_name: team, contact_name: "架空 担当", route: "web",
    received_at: "2026-12-13 10:00:00", entries: Number(confirmed), by_event: confirmed ? { [event]: 1 } : {},
    issues, mail,
    players: [{ entrant_id: sid + "-entry", event, label: name, kana, status,
      people: [{ name, team: "架空の所属", kana, player_id: sid === "sample-a" ? "123456" : null,
        jtta_verified: sid === "sample-a" }] }],
  };
}

test("受付台帳は表示幅の一覧だけを生成し、幅切替でも操作を引き継ぐ", {
  skip: !playwrightPath && "KTTA_PLAYWRIGHT_MODULE に Playwright のパスを指定すると実行します",
  timeout: 45000,
}, async (t) => {
  const { chromium } = require(playwrightPath);
  const browser = await chromium.launch({ executablePath: process.env.KTTA_TEST_CHROME });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 375, height: 812 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setContent('<html lang="ja"><meta name="viewport" content="width=device-width, initial-scale=1"><body></body></html>');
  for (const css of ["shared/site-tokens.css", "admin/entry-desk.css", "shared/platform.css"]) {
    await page.addStyleTag({ path: path.join(publicDir, css) });
  }
  await page.addScriptTag({ path: path.join(publicDir, "shared/common.js") });
  const data = {
    tournament: { id: "synthetic-desk", name: "架空大会", date: "2099-12-13", state: "open" },
    events: [{ name: singles, count: 1 }, { name: doubles, count: 0 }],
    totals: { teams: 1, entries: 1 },
    rows: [
      submission("sample-a", "架空第一クラブ", "仮名 太郎", "かな たろう", singles, "confirmed"),
      submission("sample-b", "架空第二クラブ", "見本 花子", "みほん はなこ", doubles, "pending",
        [{ type: "other", title: "承認待ち", detail: "出場枠を確認" }], [{ recipient: "admin", state: "failed" }]),
      submission("sample-c", "架空第三クラブ", "例示 次郎", "れいじ じろう", singles, "cancelled"),
    ],
  };
  await page.evaluate(data => {
    window.A = { entryOnly: true };
    window.deskData = data;
    window.deskRequests = [];
    window.deferredDetails = new Set();
    window.pendingDetails = new Map();
    window.TT = { ...window.TT, api: { get: async url => {
      window.deskRequests.push(url);
      const query = new URL(url, "http://localhost").searchParams;
      if (query.get("view") === "summary") {
        return {
          ...data,
          rows: data.rows.map(row => ({
            ...row,
            players: row.players.map(({ entrant_id, event, label, kana, status }) => ({ entrant_id, event, label, kana, status })),
            issues: row.issues.map(({ key, type, title }) => ({ key, type, title })),
            mail: row.mail.map(({ state }) => ({ state })),
          })),
        };
      }
      const sid = query.get("submission_id");
      const row = data.rows.find(row => row.submission_id === sid);
      if (window.deferredDetails.delete(sid)) {
        return new Promise(resolve => window.pendingDetails.set(sid, error => {
          window.pendingDetails.delete(sid);
          resolve(error ? { error } : { row });
        }));
      }
      return row ? { row } : { error: "申込が見つかりません" };
    } } };
  }, data);
  await page.addScriptTag({ path: path.join(publicDir, "admin/entry-desk.js") });
  await page.evaluate(() => window.EntryDesk.route("#desk/synthetic-desk"));
  const search = page.getByRole("searchbox", { name: "申込を探す" });
  const sheet = page.getByRole("dialog", { name: "申込の中身" });
  const mobile = page.locator(".ed-ledger");
  const desktop = page.locator(".ed-table");
  await mobile.waitFor();
  assert.equal(await desktop.count(), 0);
  assert.equal(await mobile.locator(".ed-row").count(), 3);
  assert.match(await page.locator(".ed-totals").innerText(), /出場確定 計/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);

  // DOMに追加されなくても反対側を生成したら失敗させる。
  const builtDuringSearch = value => search.evaluate((input, value) => {
    const created = [];
    const createElement = document.createElement;
    document.createElement = function (...args) {
      const element = createElement.apply(this, args);
      created.push(element);
      return element;
    };
    try {
      input.focus();
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return {
        mobile: created.some(el => el.classList.contains("ed-ledger")),
        desktop: created.some(el => el.classList.contains("ed-table")),
        keptFocus: document.activeElement === input,
      };
    } finally {
      document.createElement = createElement;
    }
  }, value);
  assert.deepEqual(await builtDuringSearch("たろう"), { mobile: true, desktop: false, keptFocus: true });
  assert.equal(await mobile.locator(".ed-row").count(), 1);
  const check = page.getByRole("checkbox", { name: "架空第一クラブ を選ぶ" });
  await check.press("Space");
  assert.equal(await check.isChecked(), true);
  assert.equal(await check.evaluate(el => el === document.activeElement), true);
  assert.equal(await sheet.count(), 0);

  await page.setViewportSize({ width: 959, height: 900 });
  assert.equal(await desktop.count(), 0);
  await page.setViewportSize({ width: 960, height: 900 });
  await desktop.waitFor();
  assert.equal(await mobile.count(), 0);
  assert.equal(await page.locator(".ed-totals").count(), 0);
  assert.equal(await search.inputValue(), "たろう");
  assert.equal(await check.isChecked(), true);
  assert.equal(await check.evaluate(el => el === document.activeElement), true);
  assert.equal(await desktop.locator("tbody tr").count(), 1);
  assert.match(await desktop.locator("tfoot").innerText(), /申込 1団体/);
  assert.deepEqual(await builtDuringSearch(""), { mobile: false, desktop: true, keptFocus: true });
  assert.equal(await desktop.locator("tbody tr").count(), 3);

  const sort = desktop.getByRole("button", { name: "受付日" });
  await sort.press("Enter");
  assert.equal(await sort.evaluate(el => el === document.activeElement), true);
  assert.equal(await sort.locator("..").getAttribute("aria-sort"), "descending");
  const base = "/api/tournaments/synthetic-desk/desk";
  const summaryRequest = base + "?view=summary";
  const detailRequest = sid => base + "?submission_id=" + sid;
  assert.deepEqual(await page.evaluate(() => window.deskRequests), [summaryRequest]);

  const row = desktop.locator('[data-sid="sample-a"]');
  await row.press("Enter");
  await sheet.getByText("仮名 太郎", { exact: true }).waitFor();
  assert.match(await sheet.innerText(), /仮名 太郎/);
  assert.match(await sheet.innerText(), /所属 架空の所属/);
  assert.equal(await sheet.getByRole("link", { name: /仮名 太郎の選手DB/ }).count(), 1);
  assert.equal(await sheet.locator(".ed-jtta-verified").textContent(), "✓JTTA確認済");
  assert.equal(await row.getAttribute("aria-selected"), "true");
  assert.equal(await sheet.getAttribute("aria-modal"), null);

  await page.setViewportSize({ width: 375, height: 812 });
  await mobile.waitFor();
  assert.equal(await sheet.locator(".ed-jtta-verified").isVisible(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 375);
  assert.equal(await sheet.getAttribute("aria-modal"), "true");
  const close = sheet.getByRole("button", { name: "閉じる" });
  assert.equal(await close.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press("Shift+Tab");
  assert.equal(await sheet.getByRole("button", { name: "この団体の領収書を印刷" }).evaluate(el => el === document.activeElement), true);
  await page.keyboard.press("Tab");
  assert.equal(await close.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached" });
  const mobileRow = mobile.locator('[data-sid="sample-a"] .ed-row');
  assert.equal(await mobileRow.evaluate(el => el === document.activeElement), true);
  await mobileRow.press("Enter");
  await page.setViewportSize({ width: 1280, height: 900 });
  await desktop.waitFor();
  assert.equal(await row.getAttribute("aria-selected"), "true");
  assert.equal(await sheet.getAttribute("aria-modal"), null);
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached" });
  assert.equal(await row.evaluate(el => el === document.activeElement), true);
  assert.equal(await row.getAttribute("aria-selected"), "false");

  const filter = page.getByRole("button", { name: "要確認1", exact: true });
  const selectedColor = await page.locator(".ed-options [aria-pressed=true]").evaluate(el => getComputedStyle(el).backgroundColor);
  await filter.press("Enter");
  assert.equal(await filter.getAttribute("aria-pressed"), "true");
  assert.equal(await filter.evaluate(el => el === document.activeElement), true);
  assert.equal(await filter.evaluate(el => getComputedStyle(el).backgroundColor), selectedColor);
  assert.ok(await filter.evaluate(el => el.offsetHeight >= 44));
  assert.equal(await desktop.locator("tbody tr").count(), 1);
  assert.match(await desktop.locator("tbody").innerText(), /架空第二クラブ.*承認待ち/s);
  assert.equal(await desktop.locator(".is-cancelled-row").count(), 0, "承認待ちでも取消済みではない");
  await builtDuringSearch("見つからない名前");
  assert.equal(await page.getByText("条件に合う申込は見つかりません。", { exact: true }).count(), 1);
  assert.match(await page.locator(".ed-bulk").innerText(), /1件を選択中/);
  await page.getByRole("button", { name: "条件を消す" }).click();
  assert.equal(await desktop.locator(".is-cancelled-row").count(), 1);
  await page.getByRole("button", { name: "メール送信失敗 1件" }).click();
  const issue = sheet.locator(".ed-issue");
  await issue.waitFor().catch(async error => {
    throw new Error(JSON.stringify({
      requests: await page.evaluate(() => window.deskRequests),
      drawer: await sheet.allTextContents(),
      errors,
    }), { cause: error });
  });
  assert.match(await sheet.innerText(), /架空第二クラブ.*運営通知：送信失敗.*出場枠を確認/s);
  await page.evaluate(() => window.EntryDesk.refresh());
  assert.match(await issue.innerText(), /出場枠を確認/);
  assert.deepEqual(await page.evaluate(() => window.deskRequests), [
    summaryRequest, detailRequest("sample-a"), detailRequest("sample-a"), detailRequest("sample-b"),
    summaryRequest, detailRequest("sample-b"),
  ]);
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached" });
  const warningRow = desktop.locator('[data-sid="sample-b"]');
  assert.equal(await warningRow.evaluate(el => el === document.activeElement), true);

  await page.evaluate(() => window.deferredDetails.add("sample-a").add("sample-b"));
  await row.press("Enter");
  await sheet.getByRole("status").waitFor();
  await warningRow.press("Enter");
  await page.evaluate(() => window.pendingDetails.get("sample-b")("申込を読み込めませんでした。"));
  await sheet.getByRole("alert").waitFor();
  await sheet.getByRole("button", { name: "もう一度読み込む" }).click();
  assert.match(await issue.innerText(), /出場枠を確認/);
  await page.evaluate(() => window.pendingDetails.get("sample-a")());
  assert.equal(await sheet.getByText("仮名 太郎", { exact: true }).count(), 0);
  assert.match(await sheet.innerText(), /架空第二クラブ/);
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached" });
  await page.evaluate(() => window.EntryDesk.refresh());
  assert.equal((await page.evaluate(() => window.deskRequests)).at(-1), summaryRequest);

  await page.evaluate(() => {
    const first = window.deskData.rows[0];
    first.name_difference_count = 1;
    const longTeam = "架空の長い所属名".repeat(15);
    first.name_differences = [{ entrant_id: "sample-a-entry", slot: "p1", event: first.players[0].event,
      name: "仮名 太郎", team: longTeam, candidates: [{ name: "仮名 大郎", team: longTeam, branch: "釧路", player_id: "sample-one", player_no: "000123" }] }];
    window.TT.api.post = async (url, body) => {
      window.nameDecision = { url, body };
      first.name_difference_count = 0;
      first.name_differences = [];
      return { ok: true };
    };
  });
  await page.evaluate(() => window.EntryDesk.refresh());
  await page.getByRole("button", { name: "氏名の相違 1件" }).click();
  assert.equal(await desktop.locator("tbody tr").count(), 1);
  await row.press("Enter");
  await sheet.getByText("選手DBとの氏名の相違", { exact: true }).waitFor();
  assert.match(await sheet.getByRole("option", { name: /仮名 大郎/ }).textContent(), /釧：架空の長い所属名/);
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: 812 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.equal(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  }
  const saveName = sheet.getByRole("button", { name: "氏名を確定する" });
  assert.equal(await saveName.isDisabled(), true);
  await sheet.getByRole("combobox", { name: "正しい氏名" }).selectOption("database");
  await saveName.click();
  await page.getByRole("button", { name: "氏名の相違 0件" }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.nameDecision), { url: base + "/name-review",
    body: { submission_id: "sample-a", entrant_id: "sample-a-entry", slot: "p1", choice: "database",
      player_id: "sample-one", entry_name: "仮名 太郎", database_name: "仮名 大郎" } });
  assert.deepEqual(errors, []);
});
