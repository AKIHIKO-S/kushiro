// 観戦画面と大会運営の表示切替を検証する。観戦の共有・詳細を閉じる操作も対象。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const mode = require("../app-mode");

test("観戦の共有・詳細ダイアログを非表示の終了ボタンの中へ入れない", () => {
  const html = require("node:fs").readFileSync(require("node:path").join(__dirname, "../public/viewer/live/index.html"), "utf8");
  const segment = html.slice(html.indexOf('<button class="lv-exit-big"'), html.indexOf('<div id="lvOverlay">'));
  assert.match(segment, /<\/button>/);
});

test("観戦トライアルの保存時刻を日本時間に固定する", () => {
  const installer = require("node:fs").readFileSync(require("node:path").join(__dirname, "../deploy/spectator-trial/install.cjs"), "utf8");
  assert.match(installer, /TZ: "Asia\/Tokyo"/);
});

test("観戦専用は環境設定でのみ有効。本番の既定と保存されたモードを変えない", () => {
  assert.equal(mode.resolveMode("spectator", "entry"), "spectator");
  assert.equal(mode.resolveMode(undefined, "spectator"), "entry");
  assert.equal(mode.resolveMode(undefined, "full"), "full");
  assert.equal(mode.MODES.includes("spectator"), false, "管理画面から通常本番を観戦専用へ切り替えない");
});

test("観戦専用APIは認証・進行と観戦に限定する", () => {
  const allowed = [
    ["GET", "/api/app-mode"], ["GET", "/api/health"], ["GET", "/api/auth/session"], ["DELETE", "/api/auth/session"],
    ["POST", "/api/auth/admin/session"], ["POST", "/api/auth/demo-session"],
    ["GET", "/api/tournaments"], ["GET", "/api/tournaments/t1/operations"],
    ["PUT", "/api/tournaments/t1/court-layout"], ["POST", "/api/matches/m1/call"], ["POST", "/api/matches/m1/finish"],
    ["GET", "/api/public/tournaments"], ["GET", "/api/public/tournaments/t1/live"], ["GET", "/api/public/tournaments/t1/ops-stream"],
  ];
  const denied = [
    ["POST", "/api/tournaments"], ["DELETE", "/api/tournaments/t1"], ["PUT", "/api/players/p1"], ["POST", "/api/players/p1/merge"],
    ["GET", "/api/admin/entry-statistics"], ["GET", "/api/pub/players"], ["POST", "/api/public/tournaments/t1/submit-team-entry"],
    ["POST", "/api/tournaments/t1/bracket/import"], ["GET", "/api/owner/db-download"], ["POST", "/api/admin/snapshots/restore"],
    ["POST", "/api/push/subscribe"], ["POST", "/api/auth/admin/register"], ["POST", "/api/auth/coach/session"],
    ["POST", "/api/not-yet-added"], ["DELETE", "/api/matches/m1"],
  ];
  allowed.forEach(([m, p]) => assert.equal(mode.isApiAllowedInSpectatorMode(m, p), true, m + " " + p));
  denied.forEach(([m, p]) => assert.equal(mode.isApiAllowedInSpectatorMode(m, p), false, m + " " + p));
  assert.equal(mode.isApiAllowedInSpectatorMode("POST", "/API/PLAYERS/P1/MERGE/"), false);
});

test("専用DBでのみ架空大会を作り、管理側の結果を観戦者側へ反映する", async t => {
  Object.assign(process.env, { DB_PATH: ":memory:", KTTA_APP_MODE: "spectator", ADMIN_KEY: "trial-test-admin", OWNER_KEY: "trial-test-owner" });
  const db = require("../db");
  const { seedSpectatorTrial } = require("../tools/seed-spectator-trial");
  const sample = seedSpectatorTrial(db);
  assert.equal(sample.matches, 17);
  assert.equal(seedSpectatorTrial(db).id, sample.id, "再起動で試演中の内容を上書きしない");
  const before = db.getOperationState(sample.id);
  assert.equal(before.on_table.length, 2);
  const { app } = require("../server");
  const server = await new Promise(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = "http://127.0.0.1:" + server.address().port;
  const session = db.createAuthSession({ principal_type: "admin", principal_id: "trial-test-ops", scope: {}, ttl_seconds: 300 });
  const request = (url, body, auth = false, method = body ? "POST" : "GET") => fetch(origin + url, { method,
    headers: { Origin: origin, "Content-Type": "application/json", ...(auth ? { Cookie: "ktta_session=" + session.token } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), redirect: "manual" });
  assert.deepEqual(await (await request("/api/app-mode")).json(), { mode: "spectator", locked: true });
  assert.equal((await request("/viewer/live/")).status, 200);
  assert.equal((await request("/admin")).status, 200);
  assert.equal((await request("/viewer")).headers.get("Location"), "/viewer/live/");
  for (const page of ["/entry", "/ref", "/admin/historical-results.html"]) assert.equal((await request(page)).status, 404);
  for (const endpoint of ["/api/owner/db-download", "/api/admin/entry-statistics", "/api/pub/players", "/api/admin/notifications"]) assert.equal((await request(endpoint, undefined, true)).status, 404);
  assert.equal((await request("/api/players", { name: "作成しない" }, true)).status, 404);
  assert.equal((await request("/api/tournaments/" + sample.id, { public_view_enabled: true }, true, "PUT")).status, 400);
  assert.equal((await request(`/api/tournaments/${sample.id}/operations`)).status, 401);
  const m = before.on_table[0];
  await request(`/api/public/tournaments/${sample.id}/live`);
  const payload = { winner_slot: 1, winner_sets: 3, loser_sets: 2, sets: [] };
  assert.equal((await request(`/api/matches/${m.id}/finish`, payload)).status, 401);
  const result = await request(`/api/matches/${m.id}/finish`, payload, true);
  assert.equal(result.status, 200, await result.text());
  const shown = await (await request(`/api/public/tournaments/${sample.id}/live`)).json();
  assert.ok(shown.recent_finished.some(row => row.id === m.id), "更新通知の直後にも最新の結果を返す");
  assert.equal((await request(`/api/public/tournaments/${sample.id}/live`)).headers.get("Cache-Control"), "no-store");
  assert.equal(db.getMatch(m.id).status, "completed");
  assert.ok(!db.getOperationState(sample.id).on_table.some(row => row.id === m.id));
  assert.match((await request(`/api/public/tournaments/${sample.id}/live`)).headers.get("X-Robots-Tag"), /noindex/);
});
