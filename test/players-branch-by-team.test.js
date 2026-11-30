// チーム単位の支部一括登録。実名簿は使わず、隔離した合成DBでAPI境界を確認する。
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");

process.env.DB_PATH = path.join(require("node:os").tmpdir(), "ktta_branch_team_" + process.pid + ".db");
process.env.ADMIN_KEY = "fixture-branch-team";
process.env.KTTA_APP_MODE = "entry";
const db = require("../db");
const { app } = require("../server");
after(() => { for (const ext of ["", "-wal", "-shm"]) fs.rmSync(process.env.DB_PATH + ext, { force: true }); });

test("支部未設定チームは管理者だけが閲覧・プレビュー・一括登録できる", async t => {
  const person = db.createPlayer({ name: "架空 選手", team: "架空クラブ", _allowAnyName: true });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const endpoint = "/api/players/branches-by-team";
  const changes = [{ team: "架空クラブ", branch: "釧路市", expected_missing: 1 }];
  const headers = { "Content-Type": "application/json", "X-Admin-Key": process.env.ADMIN_KEY };
  const post = (body, auth) => fetch(base + endpoint, { method: "POST", headers: auth ? headers : { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await fetch(base + "/api/players/teams-without-branch")).status, 401);
  assert.equal((await post({ changes }, false)).status, 401);
  const listed = await fetch(base + "/api/players/teams-without-branch", { headers }).then(r => r.json());
  assert.ok(listed.teams.some(row => row.team === "架空クラブ" && row.missing === 1));
  const dry = await (await post({ changes, dry_run: true }, true)).json();
  assert.equal(dry.affected, 1);
  assert.equal(db.getPlayer(person.id).branch, "");
  const applied = await (await post({ changes }, true)).json();
  assert.equal(applied.updated, 1);
  assert.ok(applied.backup, "適用前バックアップを返す");
  assert.equal(db.getPlayer(person.id).branch, "釧路");
  const stale = await post({ changes }, true);
  assert.equal(stale.status, 400);
});
