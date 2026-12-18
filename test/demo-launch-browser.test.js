const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const playwrightPath = process.env.KTTA_PLAYWRIGHT_MODULE;
test("管理画面のデモ起動ボタンから送信元を維持して別タブを開く", {
  skip: !playwrightPath && "Playwright の指定時に実行",
  timeout: 30000,
}, async t => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-demo-launch-"));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const keys = crypto.generateKeyPairSync("ed25519");
  fs.writeFileSync(path.join(work, "private.pem"), keys.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  fs.writeFileSync(path.join(work, "public.pem"), keys.publicKey.export({ type: "spki", format: "pem" }));
  Object.assign(process.env, { NODE_ENV: "test", DB_PATH: ":memory:", PUBLIC_BASE_URL: "",
    KTTA_TEST_PASSKEY_REQUIRED: "1", KTTA_TEST_DEMO_KEY_DIR: work });
  const { app } = require("../server");
  const accounts = require("../db").operatorAccounts;
  const { trial, verify } = require("../lib/demo-auth");
  const { token } = accounts.issue("demo-launch@example.invalid");
  const { id } = await accounts.accept(token, "Fixture-pass1", "合成 担当");
  accounts.deferPasskeyReminder(id);
  const session = accounts.createSession(id, null, "email_otp");
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = "http://127.0.0.1:" + server.address().port;
  const { chromium, webkit } = require(playwrightPath);
  const engines = [[chromium, process.env.KTTA_TEST_CHROME]];
  if (process.env.KTTA_TEST_WEBKIT) engines.push([webkit, process.env.KTTA_TEST_WEBKIT]);
  for (const [engine, executablePath] of engines) {
    const browser = await engine.launch({ executablePath });
    try {
      for (const [mode, view, label] of [["full", "operations", "運営デモ（100人）"],
        ["entry", "spectator-trial", /管理者画面を開く/]]) {
        process.env.KTTA_APP_MODE = mode;
        const context = await browser.newContext({ serviceWorkers: "block" });
        await context.addCookies([{ name: "ktta_session", value: session.token, url: origin, sameSite: "Strict" }]);
        // 外部のトライアルには送信せず、ブラウザが組み立てた引渡しを検査する。
        await context.route(trial + "/**", route => route.fulfill({ contentType: "text/html", body: "<p>demo fixture</p>" }));
        const page = await context.newPage();
        await page.goto(origin + "/admin/?fixture=" + mode + "#" + view);
        const button = page.getByRole("button", { name: label });
        await button.waitFor({ timeout: 5000 });
        const launch = context.waitForEvent("response", { predicate: r => r.url() === origin + "/api/auth/demo-launch", timeout: 6000 }).catch(() => null);
        const sent = context.waitForEvent("request", { predicate: r => r.url() === trial + "/api/auth/demo-session", timeout: 6000 }).catch(() => null);
        await button.click({ timeout: 5000 });
        const launched = await launch;
        assert.ok(launched, mode + ": デモ起動の応答がある");
        assert.equal(launched.status(), 200, launched.ok() ? undefined : await launched.text());
        const handoff = await sent;
        assert.ok(handoff, "トライアルへの引渡しが送信される");
        assert.equal((await handoff.allHeaders()).origin, origin);
        assert.ok(verify(new URLSearchParams(handoff.postData()).get("ticket")));
        await context.close();
      }
    } finally { await browser.close(); }
  }
});
