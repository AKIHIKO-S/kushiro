// 申込集計と大会運営の両方で、ロゴを表示しても右側の通知・アカウントに届くかを検証する。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const path = require("node:path");

const playwrightPath = process.env.KTTA_PLAYWRIGHT_MODULE;
test("運営の両モードで協会名の右にロゴが並び、通知・アカウントを隠さない", {
  skip: !playwrightPath && "Playwright の指定時に実行",
  timeout: 30000,
}, async t => {
  Object.assign(process.env, { NODE_ENV:"test", DB_PATH:":memory:", ADMIN_KEY:"logo-fixture-admin", OWNER_KEY:"logo-fixture-owner" });
  const db = require("../db");
  const { app } = require("../server");
  const session = db.createAuthSession({ principal_type:"owner", principal_id:"fixture", scope:{} });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = "http://127.0.0.1:" + server.address().port;
  const { chromium, webkit } = require(playwrightPath);
  const browsers = [[chromium, { executablePath:process.env.KTTA_TEST_CHROME }, [320,375,560,680,681,768,900,901,1199,1200,1359,1360,1440]]];
  if (process.env.KTTA_TEST_WEBKIT) browsers.push([webkit, { executablePath:process.env.KTTA_TEST_WEBKIT }, [375,768,1440]]);
  for (const [engine, options, widths] of browsers) {
    const browser = await engine.launch(options);
    try {
      const page = await browser.newPage({ viewport:{width:1440,height:812}, reducedMotion:"reduce" });
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.context().addCookies([{ name:"ktta_session", value:session.token, url:origin }]);
      for (const mode of ["entry","full"]) {
        process.env.KTTA_APP_MODE = mode;
        await page.goto(origin + "/admin/?mode-fixture=" + mode + "#list");
        const header = page.locator(".ed-top");
        await header.waitFor();
        const site = header.getByRole("link", { name:/協会サイト/ });
        assert.equal(await site.getAttribute("href"), "https://www.kushirotta.jp/");
        assert.equal(await site.getAttribute("target"), "_blank");
        assert.match(await site.getAttribute("rel"), /noreferrer/);
        assert.equal(await page.locator("html").getAttribute("data-app-mode"),mode);
        for (const width of widths) {
          await page.setViewportSize({width,height:812});
          const logo = width <= 900 ? header.locator(".ed-top__platform-compact") : header.locator(".ed-top__platform-logo");
          await logo.waitFor();
          const visibleImage = width <= 900 ? logo.locator("img") : logo;
          await visibleImage.evaluate(img => img.decode());
          const geometry = await header.evaluate(el => {
            const rect = sel => el.querySelector(sel).getBoundingClientRect();
            const contains = r => r.left >= -1 && r.right <= el.clientWidth + 1;
            const brand = rect(".ed-top__brand"), logo = rect(".ed-top__platform"), name = rect(".ed-top__org");
            const bell = rect(".admin-bell"), account = rect(".ed-top__out");
            const jump = rect(".ed-association");
            const free = [...el.children].filter(item => !item.matches(".ed-association")).every(item => {
              const r = item.getBoundingClientRect();
              return r.width === 0 || r.right <= jump.left + 1 || r.left >= jump.right - 1 ||
                r.bottom <= jump.top + 1 || r.top >= jump.bottom - 1;
            });
            const operator = el.querySelector(".ed-top__name");
            return [
              logo.left >= name.right && logo.right <= brand.right + 1 && logo.top >= brand.top && logo.bottom <= brand.bottom,
              contains(bell) && contains(account) && bell.right <= account.left + 1,
              bell.top >= brand.bottom - 1 || logo.right <= bell.left + 1,
              el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth + 1,
              operator.scrollWidth <= operator.clientWidth + 1,
              contains(jump) && jump.height >= 44 && free,
            ];
          });
          assert.deepEqual(geometry,[true,true,true,true,true,true],mode + "/" + engine.name() + "/" + width);
          if (engine === chromium && [375,1440].includes(width) && process.env.KTTA_LOGO_SCREENSHOTS) {
            await header.screenshot({ path:path.join(process.env.KTTA_LOGO_SCREENSHOTS,
              "20261213_実装_" + mode + "_" + width + ".png"), animations:"disabled" });
          }
        }
        const brand = header.getByRole("link", { name:/釧路卓球協会.*KTTA\s*Platform/s });
        assert.equal(await brand.getAttribute("href"),"#list");
        await header.getByRole("button", { name:"アカウント" }).click();
        await page.getByRole("dialog", { name:"アカウント" }).waitFor();
      }
      assert.deepEqual(errors,[]);
    } finally { await browser.close(); }
  }
});
