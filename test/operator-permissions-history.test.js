// 管理者・オーナーの操作範囲と記録履歴を検証し、記録者が認証済みの本人に対応するかを確かめる。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");

Object.assign(process.env, {
  NODE_ENV: "production", DB_PATH: ":memory:", KTTA_APP_MODE: "full",
  ADMIN_KEY: "fixture-admin", OWNER_KEY: "fixture-owner", ALLOW_LEGACY_KEY_HEADERS: "0",
});
const db = require("../db");
const { app } = require("../server");

async function ownerSession() {
  const invite = db.operatorAccounts.issue("owner-permissions@example.invalid");
  const account = await db.operatorAccounts.accept(invite.token, "Fixture-pass-31", "合成 オーナー");
  db.operatorAccounts.setOwner(account.id, true);
  return db.operatorAccounts.createSession(account.id, null, "passkey");
}
test("一般は個人編集と帳票出力のみ、削除と台帳整備はオーナー。記録者は認証済みアカウントで記録する", async t => {
  const invite = db.operatorAccounts.issue("fixture@example.invalid");
  const account = await db.operatorAccounts.accept(invite.token, "Fixture-pass-29", "合成 一般");
  const admin = db.operatorAccounts.createSession(account.id, null, "passkey");
  const owner = await ownerSession();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const call = (method, path, who, body, proof) => fetch(base + path, {
    method, headers: { Origin: base, "Content-Type": "application/json",
      ...(proof ? { "X-KTTA-Owner-Confirm": proof } : {}),
      ...(who ? { Cookie: "ktta_session=" + who.token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const create = await call("POST", "/api/players", admin, { name: "合成 選手", team: "合成所属", operator: "任意入力" });
  assert.equal(create.status, 201);
  const player = await create.json();
  const playerPath = "/api/players/" + player.id;
  const tournament = db.createTournament({ name: "合成大会", date: "2099-01-01" });
  assert.equal((await call("PUT", playerPath, admin, { furigana: "ごうせい せんしゅ" })).status, 200);
  const historyPath = "/api/admin/record-history/player/" + player.id;
  assert.equal((await call("GET", historyPath)).status, 401);
  const historyResponse = await call("GET", historyPath, admin);
  assert.match(historyResponse.headers.get("Cache-Control"), /no-store/);
  const history = await historyResponse.json();
  assert.equal(history.recorded.actor, "合成 一般");
  assert.equal(history.edited.role, "一般");
  assert.deepEqual(history.rows.map(x => x.action), ["edit", "record"]);
  assert.equal(JSON.stringify(history).includes("fixture@example.invalid"), false);
  assert.equal(JSON.stringify(history).includes("任意入力"), false);
  for (const [method,path,body] of [
    ["DELETE", playerPath],
    ["DELETE", "/api/tournaments/" + tournament.id],
    ["POST", playerPath + "/merge", { duplicate_id: "not-used" }],
    ["POST", "/api/import/players", { players: [] }],
    ["POST", "/api/players/normalize-branches", {}],
    ["POST", "/api/admin/entry-statistics/" + tournament.id + "/corrections", { changes: [{}, {}] }],
    ["POST", "/api/submissions/fixture/delete", {}],
  ]) {
    const res = await call(method, path, admin, body);
    assert.ok([401, 403].includes(res.status), method + " " + path + " status=" + res.status);
  }
  const csv = await call("GET", "/api/export/all?report=players_csv", admin);
  assert.equal(csv.status, 200);
  assert.ok((await csv.json()).rows.some(row => row[0] === "合成 選手"));
  assert.ok([401, 403].includes((await call("GET", "/api/export/all", admin)).status));
  assert.equal((await call("GET", "/api/tournaments/" + tournament.id + "/desk/manual-template.xlsx", admin)).status, 200);
  const event = "男子シングルス";
  db.updateEntrySettings(tournament.id, { event_config: [{ name:event, type:"singles", fee:500 }] });
  const application = await call("POST", "/api/tournaments/" + tournament.id + "/desk/manual", admin, {
    contact: { team_name: "合成受付" }, request_id: "synthetic-roster-001",
    add: [{ name: "合成 受付選手", team: "合成受付", type: "singles", event }],
  });
  assert.equal(application.status, 201, await application.clone().text());
  const sub = await application.json();
  const subHistory = await (await call("GET", "/api/admin/record-history/submission/" + sub.submission_id, owner)).json();
  assert.deepEqual(subHistory.rows.map(x => x.action), ["record"]);
  assert.equal(subHistory.recorded.actor, "合成 一般");
  assert.equal(subHistory.edited, null);
  assert.equal((await call("GET", "/api/tournaments/" + tournament.id + "/reception.html", admin)).status, 200);
  for (const [method, path] of [
    ["DELETE", playerPath], ["DELETE", "/api/tournaments/" + tournament.id],
    ["DELETE", "/api/tournaments/" + tournament.id + "/brackets"],
    ["DELETE", "/api/tournaments/" + tournament.id + "/entrants"],
    ["POST", "/api/owner/players/delete-all"], ["POST", "/api/admin/purge-submission-pii"],
    ["POST", "/api/players/cleanup-invalid"], ["POST", "/api/participation/remove"],
    ["POST", "/api/submissions/" + sub.submission_id + "/delete"],
    ["POST", "/api/tournaments/" + tournament.id + "/roster/commit"],
    ["POST", "/api/admin/snapshots/restore"], ["POST", "/api/owner/restore-upload"],
    ["POST", "/api/tournaments/" + tournament.id + "/entry-restore"],
    ["GET", "/api/owner/db-download"], ["GET", "/api/export/all"],
  ]) {
    const denied = await call(method, path, owner);
    assert.equal(denied.status, 403, path);
    assert.equal(denied.headers.get("x-ktta-confirm"), "owner", path);
    assert.equal((await call(method, path, admin, undefined, "fixture-owner")).status, 403, path);
  }
  assert.equal((await call("DELETE", "/api/players", owner, undefined, "fixture-owner")).status, 404);
  const before = db.getPlayers().length;
  const snapshot = t.mock.method(db, "createSnapshot", async () => {
    db.operatorAccounts.setOwner(owner.id, false);
    return { name: "synthetic.db" };
  });
  const deleteAll = "/api/owner/players/delete-all";
  assert.equal((await call("POST", deleteAll, owner, { confirm: before + 1 }, "fixture-owner")).status, 400);
  assert.equal(snapshot.mock.callCount(), 0);
  assert.equal((await call("POST", deleteAll, owner, { confirm: before }, "fixture-owner")).status, 403);
  assert.equal(snapshot.mock.callCount(), 1);
  assert.equal(db.getPlayers().length, before, "事前バックアップ中の権限剥奪でも削除しない");
  snapshot.mock.restore();
  assert.equal(db.operatorAccounts.setOwner(owner.id, true).ok, true);
  assert.equal((await call("DELETE", playerPath, owner, undefined, "fixture-owner")).status, 200);
  const deleted = await (await call("GET", historyPath, owner)).json();
  assert.equal(deleted.edited.action, "delete");
  assert.equal(deleted.edited.role, "オーナー");
  const cleanup = "/api/players/cleanup-invalid";
  assert.equal((await call("POST", cleanup, owner, { dry_run: true })).status, 200);
  for (let i = 0; i < 8; i++) {
    assert.equal((await call("POST", cleanup, owner, {}, "wrong-fixture")).status, 403);
  }
  assert.equal((await call("POST", cleanup, owner, {}, "fixture-owner")).status, 429);
  const audit = await (await call("GET", "/api/owner/audit", owner)).json();
  assert.ok(audit.security.alerts.some(a => a.kind === "proof"));
  assert.ok(audit.security.events.some(e => e.kind === "critical" && e.method === "DELETE" && e.route === "/api/players/:id"));
  assert.doesNotMatch(JSON.stringify(audit.security), /fixture-owner|wrong-fixture|合成 選手/);
});

test("台帳の整備はパスキーだけ。所属名の一括更新は事前バックアップと権限の再確認を維持する", async t => {
  const owner = await ownerSession();
  const invite = db.operatorAccounts.issue("ledger-staff@example.invalid");
  const account = await db.operatorAccounts.accept(invite.token, "Fixture-pass-32", "合成 一般");
  const staff = db.operatorAccounts.createSession(account.id, null, "passkey");
  const player = db.createPlayer({ name: "整備 検証", team: "架空中学" });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = "http://127.0.0.1:" + server.address().port;
  const post = (path, body, who = owner) => fetch(origin + path, { method: "POST", body: JSON.stringify(body),
    headers: { Origin: origin, "Content-Type": "application/json", Cookie: "ktta_session=" + who.token } });
  let snapshotState = "ok";
  const snapshot = t.mock.method(db, "createSnapshot", async () => {
    if (snapshotState === "failed") throw new Error("合成：バックアップ不可");
    if (snapshotState === "revoked") db.operatorAccounts.setOwner(owner.id, false);
    return { name: "synthetic.db" };
  });
  const bulk = "/api/players/rename-teams";
  const pairs = [{ from: "架空中学", to: "架空中学校" }];
  assert.equal((await post(bulk, { pairs }, staff)).status, 403);
  const pre = await post(bulk, { pairs, dry_run: true });
  assert.equal(pre.status, 200);
  assert.equal((await pre.json()).dry_run, true);
  assert.equal(snapshot.mock.callCount(), 0);
  assert.equal(db.getPlayerRecord(player.id).team, pairs[0].from);
  snapshotState = "failed";
  assert.equal((await post(bulk, { pairs })).status, 500);
  assert.equal(db.getPlayerRecord(player.id).team, pairs[0].from);
  snapshotState = "revoked";
  assert.equal((await post(bulk, { pairs })).status, 403);
  assert.equal(db.getPlayerRecord(player.id).team, pairs[0].from);
  assert.equal(db.operatorAccounts.setOwner(owner.id, true).ok, true);
  snapshotState = "ok";
  const saved = await post(bulk, { pairs });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).backup, "synthetic.db");
  assert.equal(db.getPlayerRecord(player.id).team, pairs[0].to);
  assert.equal(db.listAffiliations(player.id)[0].team, pairs[0].to);
  assert.equal(snapshot.mock.callCount(), 3);
  for (const path of ["normalize-categories", "normalize-branches", "infer-branches", "infer-furigana",
    "branches-by-team", "apply-fill", "entry-furigana/apply"].map(name => "/api/players/" + name).concat("/api/participation/apply")) {
    const denied = await post(path, {}, staff);
    assert.equal(denied.status, 403, path);
    const allowed = await post(path, {});
    assert.ok([200,400].includes(allowed.status), path);
    assert.equal(allowed.headers.get("x-ktta-confirm"), null, path);
  }
});

test("375pxとPC幅で、権限付与設定を開けて一般アカウントでは台帳の整備が表示されない", {
  skip: !process.env.KTTA_PLAYWRIGHT_MODULE && "Playwright の指定時に実行",
  timeout: 25000,
}, async t => {
  const { chromium } = require(process.env.KTTA_PLAYWRIGHT_MODULE);
  const invite = db.operatorAccounts.issue("browser@example.invalid");
  const account = await db.operatorAccounts.accept(invite.token, "Fixture-pass-30", "合成 担当者");
  const admin = db.operatorAccounts.createSession(account.id, null, "passkey");
  const owner = await ownerSession();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  let browser;
  t.after(async () => {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
  });
  browser = await chromium.launch({ executablePath: process.env.KTTA_TEST_CHROME });
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  const setSession = async (session, role) => {
    await page.context().clearCookies();
    await page.context().addCookies([{ name:"ktta_session", value:session.token, url:base }]);
    await page.goto(base + "/admin/?fixture=" + role + "#players");
    await page.waitForFunction(role => document.documentElement.dataset.operatorRole === role && typeof A.openOwnerPanel === "function", role);
  };
  await setSession(owner, "owner");
  await page.evaluate(() => { A.openOwnerPanel(); });
  await page.getByRole("button", { name: "権限付与設定を開く" }).click();
  await page.getByRole("button", { name: "browser@example.invalid にオーナー権限を付ける" }).waitFor();
  assert.equal(await page.getByRole("button", { name:"オーナーキーで権限変更を解除" }).count(), 0);
  for (const width of [375, 1440]) {
    await page.setViewportSize({ width, height:812 });
    const sizes = await page.getByRole("dialog", { name:"権限付与設定" }).evaluate(el => ({ client:el.clientWidth, scroll:el.scrollWidth }));
    assert.ok(sizes.scroll <= sizes.client + 1, JSON.stringify(sizes));
    if (process.env.KTTA_PERMISSIONS_SCREENSHOTS) {
      await page.screenshot({ animations: "disabled", path: process.env.KTTA_PERMISSIONS_SCREENSHOTS + "/20261213_権限付与_" + width + ".png" });
    }
  }
  await setSession(admin, "general");
  assert.equal(await page.locator("html").getAttribute("data-operator-role"), "general");
  assert.equal(await page.locator(".player-tools[data-owner-only]").isVisible(), false);
  assert.equal(await page.getByRole("button", { name:"オーナーキーで権限変更を解除" }).count(), 0);
  assert.deepEqual(errors, []);
});
