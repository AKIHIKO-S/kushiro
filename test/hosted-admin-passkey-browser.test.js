// パスキーの登録から上級操作での本人確認までを、ブラウザーで検証する。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const path = require("node:path");
const { authenticator } = require("./_passkey-authenticator");

test("ブラウザ: パスキー登録、台帳の整備、オーナー権限付与をそれぞれの本人確認で操作できる", {
  skip: !process.env.KTTA_PLAYWRIGHT_MODULE && "Playwright の指定時に実行",
  timeout: 45000,
}, async t => {
  Object.assign(process.env, {
    NODE_ENV: "test", DB_PATH: ":memory:", KTTA_TEST_PASSKEY_REQUIRED: "1", KTTA_APP_MODE: "entry",
    ADMIN_KEY: "fixture-admin", OWNER_KEY: "fixture-owner",
  });
  const db = require("../db");
  const mailer = require("../mailer");
  const { app } = require("../server");
  const accounts = db.operatorAccounts;
  const password = "Fixture-pass1";
  const create = async email => {
    const invite = accounts.issue(email);
    return (await accounts.accept(invite.token, password, "合成 運営担当")).id;
  };
  const email = "browser-owner@example.invalid";
  const ownerId = await create(email);
  accounts.setOwner(ownerId, true);
  const staffEmail = "browser-staff@example.invalid";
  const staffId = await create(staffEmail);
  let emailCode;
  t.mock.method(mailer, "isEnabled", () => true);
  t.mock.method(mailer, "sendOperatorLoginCode", async (address, code) => { if (address === email) emailCode = code; });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://localhost:" + server.address().port;
  const site = { rpID: "localhost", origin };
  const staffOptions = await accounts.security.registrationOptions(accounts.profile(staffId), site);
  const staffPasskey = authenticator(origin).create(staffOptions.options);
  assert.equal((await accounts.security.register(staffId, staffOptions.flow, staffPasskey, site, "合成端末")).ok, true);
  const { chromium } = require(process.env.KTTA_PLAYWRIGHT_MODULE);
  let browser;
  t.after(async () => {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  });
  browser = await chromium.launch({ executablePath: process.env.KTTA_TEST_CHROME });
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  page.setDefaultTimeout(6500);
  await page.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  const exceptions = [];
  page.on("pageerror", error => exceptions.push(error.message));
  const devtools = await page.context().newCDPSession(page);
  await devtools.send("WebAuthn.enable");
  await devtools.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true,
  } });

  await page.goto(origin + "/admin/#kanri-key");
  await page.getByRole("button", { name: "パスキーでログイン" }).waitFor();
  assert.equal(await page.locator("#legacyLoginKey").count(), 0);
  const dialogSize = () => page.getByRole("dialog").last().evaluate(el => ({ width: el.clientWidth, scroll: el.scrollWidth }));
  for (const width of [375, 1440]) {
    await page.setViewportSize({ width, height: 812 });
    const size = await dialogSize();
    assert.ok(size.scroll <= size.width + 1, JSON.stringify(size));
    if (process.env.KTTA_AUTH_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.KTTA_AUTH_SCREENSHOTS, `20261216_運営ログイン_${width}.png`), animations: "disabled" });
  }
  const emailLogin = async (target = page) => {
    await target.getByLabel("メールアドレス", { exact: true }).fill(email);
    await target.getByLabel("パスワード", { exact: true }).fill(password);
    await target.getByRole("button", { name: "本人確認へ進む" }).click();
    await target.getByLabel("認証コード", { exact: true }).waitFor();
    assert.match(emailCode, /^\d{6}$/);
    assert.equal(await target.locator("#lsRemember").count(), 0);
    await target.getByLabel("認証コード", { exact: true }).fill(emailCode);
    await target.getByRole("button", { name: "確認してログイン" }).click();
    await target.waitForFunction(() => document.documentElement.dataset.operatorRole === "general");
  };
  await emailLogin();
  const skip = page.getByRole("button", { name: "今回は見送る" });
  await skip.waitFor();
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 812 });
    const size = await dialogSize();
    assert.ok(size.scroll <= size.width + 1, JSON.stringify(size));
    if (process.env.KTTA_AUTH_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.KTTA_AUTH_SCREENSHOTS, "20261217_任意登録_" + width + ".png"), animations: "disabled" });
  }
  await page.evaluate(() => {
    navigator.credentials.create = async () => { throw new DOMException("中止", "NotAllowedError"); };
  });
  await page.getByRole("button", { name: "パスキーを登録する" }).click();
  await page.getByText("登録を中止しました。今回は見送ることもできます。").waitFor();
  const deferred = page.waitForResponse(r => r.url().endsWith("/passkey-reminder/defer"));
  await skip.click();
  assert.equal((await deferred).status(), 200);
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal((await page.request.get(origin + "/api/tournaments")).status(), 200);
  await page.goto(origin + "/admin/#list");
  await page.getByRole("button", { name: "アカウント", exact: true }).click();
  const generalMenu = page.getByRole("dialog", { name: "アカウント", exact: true });
  await generalMenu.waitFor();
  assert.equal(await generalMenu.getByRole("button", { name: "ログイン履歴", exact: true }).count(), 0);
  assert.equal((await page.request.get(origin + "/api/owner/audit")).status(), 403);
  await generalMenu.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.context().clearCookies();
  now += 6 * 86_400_000;
  await page.goto(origin + "/admin/");
  await emailLogin();
  assert.equal(await page.evaluate(() => A.authPolicy.passkey_prompt), false);
  assert.equal(await skip.count(), 0);
  await page.context().clearCookies();
  now += 86_400_000;
  const unsupported = await browser.newPage({ viewport: { width: 375, height: 812 } });
  unsupported.setDefaultTimeout(6500);
  await unsupported.route("**/*", route => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  await unsupported.addInitScript(() => { Object.defineProperty(window, "PublicKeyCredential", { value: undefined }); });
  await unsupported.goto(origin + "/admin/");
  await emailLogin(unsupported);
  assert.equal(await unsupported.getByRole("dialog").count(), 0);
  await unsupported.close();
  await page.goto(origin + "/admin/");
  await emailLogin();
  await page.getByRole("button", { name: "パスキーを登録する" }).click();
  await page.getByText("登録しました。新しいパスキーでログインしてください。").waitFor();
  await page.getByRole("button", { name: "パスキーでログイン" }).click();
  await page.waitForFunction(() => document.documentElement.dataset.operatorRole === "owner");
  assert.equal(await skip.count(), 0);
  await page.goto(origin + "/admin/#list");
  const account = page.getByRole("button", { name: "アカウント", exact: true });
  const loginHistory = page.getByRole("dialog", { name: "ログイン履歴", exact: true });
  for (const width of [375, 1440]) {
    await page.setViewportSize({ width, height: 812 });
    await account.click();
    const menu = page.getByRole("dialog", { name: "アカウント", exact: true });
    await menu.getByRole("button", { name: "ログイン履歴", exact: true }).press("Enter");
    await loginHistory.locator("time").first().waitFor();
    assert.match(await loginHistory.innerText(), /合成 運営担当.*メール認証/);
    const size = await dialogSize();
    assert.ok(size.scroll <= size.width + 1, JSON.stringify(size));
    await page.keyboard.press("Escape");
    await loginHistory.waitFor({ state: "hidden" });
  }
  await page.setViewportSize({ width: 375, height: 812 });
  await page.evaluate(() => A.loadPage("#players"));

  const entryA = db.createPlayer({ name: "合成 結合選手", team: "架空所属甲" });
  const entryB = db.createPlayer({ name: "合成 結合選手", team: "架空所属乙" });
  now += 16 * 60_000;
  await page.evaluate(() => A.openMergeDialog());
  const group = page.getByRole("dialog", { name: "重複選手の結合" });
  const merge = group.getByRole("button", { name: "同一選手として承認・統合" });
  const confirmation = page.getByRole("dialog", { name: "選手を統合するための本人確認" });
  page.once("dialog", d => d.accept());
  await merge.click();
  await confirmation.getByRole("button", { name: "閉じる" }).click();
  assert.equal(db.getPlayer(entryA.id).id, entryA.id);
  assert.equal(db.getPlayer(entryB.id).id, entryB.id, "本人確認を閉じても統合されない");
  page.once("dialog", d => d.accept());
  await merge.click();
  await confirmation.getByRole("button", { name: "パスキーで本人確認" }).click();
  await page.getByText("1名を「合成 結合選手」に結合しました", { exact: true }).waitFor();
  assert.equal(db.getPlayer(entryA.id).id, db.getPlayer(entryB.id).id);
  assert.equal(await page.getByLabel("オーナーキー", { exact: true }).count(), 0);
  await group.getByRole("button", { name: "閉じる", exact: true }).last().click();

  now += 16 * 60_000;
  await page.evaluate(() => { A.ownerMergeHistory(); });
  const history = page.getByRole("dialog", { name: "選手マージ履歴" });
  page.once("dialog", d => d.accept());
  await history.getByRole("button", { name: "取り消す", exact: true }).click();
  await page.getByRole("dialog", { name: "オーナーの本人確認" }).getByRole("button", { name: "パスキーで本人確認" }).click();
  await history.getByText("取消済", { exact: true }).waitFor();
  assert.equal(db.getPlayer(entryA.id).id, entryA.id);
  assert.equal(db.getPlayer(entryB.id).id, entryB.id);
  assert.equal(await page.getByLabel("オーナーキー", { exact: true }).count(), 0);
  await history.getByRole("button", { name: "閉じる", exact: true }).click();

  const rename = db.createPlayer({ name: "合成 所属選手", team: "架空中学" });
  t.mock.method(db, "createSnapshot", async () => ({ name: "synthetic.db" }));
  now += 16 * 60_000;
  await page.evaluate(() => { A.openRenameTeamDialog(); });
  const teams = page.getByRole("dialog", { name: "所属名を統一", exact: true });
  await teams.getByLabel("変更前の所属名").fill("架空中学");
  await teams.getByLabel("統一先の所属名").fill("架空中学校");
  await teams.getByText("「架空中学」から「架空中学校」に統一").waitFor();
  assert.equal(db.getPlayerRecord(rename.id).team, "架空中学");
  await teams.getByRole("button", { name: "統一する", exact: true }).click();
  await page.getByRole("dialog", { name: "オーナーの本人確認" }).getByRole("button", { name: "パスキーで本人確認" }).click();
  const renamed = page.getByRole("dialog", { name: "所属名を統一しました" });
  await renamed.waitFor();
  assert.equal(db.getPlayerRecord(rename.id).team, "架空中学校");
  assert.equal(await page.getByLabel("オーナーキー", { exact: true }).count(), 0);
  await renamed.getByRole("button", { name: "閉じる", exact: true }).last().click();

  now += 16 * 60_000;
  await page.evaluate(() => { A.openOwnerPanel(); });
  await page.getByRole("button", { name: "ログイン履歴を見る", exact: true }).click();
  await loginHistory.locator("time").first().waitFor();
  await loginHistory.getByRole("button", { name: "閉じる", exact: true }).click();
  await page.getByRole("button", { name: "監査ログを見る" }).click();
  const audit = page.getByRole("dialog", { name: "オーナー監査ログ" });
  const logins = audit.locator("details").filter({ hasText: "ログイン履歴" });
  await logins.locator("time").first().waitFor();
  const auditText = await logins.innerText();
  assert.match(auditText, /合成 運営担当.*メール認証/);
  assert.match(auditText, /acct-[0-9a-f]{8}/);
  assert.match(auditText, /パスキー/);
  assert.doesNotMatch(auditText, /@example\.invalid/);
  for (const width of [1440, 375]) {
    await page.setViewportSize({ width, height: 812 });
    const size = await dialogSize();
    assert.ok(size.scroll <= size.width + 1, JSON.stringify(size));
  }
  await audit.getByRole("button", { name: "閉じる", exact: true }).last().click();
  await page.getByRole("button", { name: "権限付与設定を開く" }).click();
  page.once("dialog", d => d.accept());
  await page.getByRole("button", { name: staffEmail + " にオーナー権限を付ける" }).click();
  await page.getByRole("button", { name: "パスキーで本人確認" }).click();
  const proof = page.getByLabel("オーナーキー", { exact: true });
  await proof.waitFor();
  assert.equal(await proof.getAttribute("type"), "password");
  for (const width of [375, 1440]) {
    await page.setViewportSize({ width, height: 812 });
    const size = await dialogSize();
    assert.ok(size.scroll <= size.width + 1);
    if (process.env.KTTA_AUTH_SCREENSHOTS) await page.screenshot({ path: path.join(process.env.KTTA_AUTH_SCREENSHOTS, `20261217_重要操作_${width}.png`), animations: "disabled" });
  }
  await proof.fill("fixture-owner");
  await page.getByRole("button", { name: "確認して実行", exact: true }).click();
  await page.getByText("オーナー権限を付けました。", { exact: true }).waitFor();
  assert.equal(accounts.isOwner(staffId), true);
  assert.ok(await page.evaluate(() => !JSON.stringify([localStorage, sessionStorage]).includes("fixture-owner")));
  page.once("dialog", d => d.accept());
  await page.getByRole("button", { name: staffEmail + " のオーナー権限を外す" }).click();
  await proof.waitFor();
  await page.getByRole("button", { name: "中止する", exact: true }).click();
  await proof.waitFor({ state: "detached" });
  assert.equal(accounts.isOwner(staffId), true);

  delete process.env.KTTA_APP_MODE;
  try {
    await page.goto(origin + "/admin/?fixture=mode-switch#desk");
    await account.click();
    const modes = page.getByRole("dialog", {name:"アカウント", exact:true}).locator(".admin-mode");
    const full = modes.getByRole("button", { name: /大会運営/ });
    const entry = modes.getByRole("button", { name: /申込集計/ });
    await full.waitFor();
    now += 16 * 60_000;
    page.once("dialog", d => d.accept());
    const changes = [];
    page.on("response", res => {
      if (res.url() === origin + "/api/app-mode" && res.request().method() === "PUT") {
        changes.push([res.status(), res.headers()["x-ktta-confirm"]]);
      }
    });
    await full.click();
    await page.waitForFunction(() => document.documentElement.dataset.appMode === "full" && document.documentElement.dataset.operatorRole === "owner");
    await account.click();
    await modes.locator('button[aria-pressed="true"]').filter({ hasText: "大会運営" }).waitFor();
    await page.getByRole("dialog", { name: "アカウント", exact: true })
      .getByRole("button", { name: "ログイン履歴", exact: true }).click();
    await loginHistory.locator("time").first().waitFor();
    await loginHistory.getByRole("button", { name: "閉じる", exact: true }).click();
    page.once("dialog", d => d.accept());
    await account.click();
    await entry.click();
    await page.waitForFunction(() => document.documentElement.dataset.appMode === "entry" && document.documentElement.dataset.operatorRole === "owner");
    assert.equal(await page.getByLabel("オーナーキー", { exact: true }).count(), 0);
    assert.deepEqual(changes, [[200, undefined], [200, undefined]], "本人確認から15分以上経過後もモード切替は追加認証不要");
  } finally { process.env.KTTA_APP_MODE = "entry"; }
  assert.deepEqual(exceptions, []);
});
