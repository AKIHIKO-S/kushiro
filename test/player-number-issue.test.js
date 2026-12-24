// 未付与の選手への6桁IDの発行を検証する。既に使われた番号の再利用を防ぐ条件が対象。
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const Database = require("better-sqlite3");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-player-number-"));
process.env.DB_PATH = path.join(dir, "test.db");
process.env.SNAPSHOT_DIR = path.join(dir, "snapshots");
process.env.KTTA_APP_MODE = "entry";
process.env.ADMIN_KEY = "number-issue-test-key";
const db = require("../db");
const { app } = require("../server");
const sql = new Database(process.env.DB_PATH);
const row = id => sql.prepare("SELECT * FROM players WHERE id=?").get(id);
let server, origin, cookie;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = "http://127.0.0.1:" + server.address().port;
  const res = await fetch(origin + "/api/auth/admin/session", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: process.env.ADMIN_KEY }),
  });
  assert.equal(res.status, 200);
  cookie = res.headers.get("set-cookie").split(";")[0];
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  sql.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function post(id, headers = { Cookie: cookie, Origin: origin }) {
  return fetch(origin + "/api/players/" + id + "/issue-number", { method: "POST", headers });
}

test("空欄の選手だけに6桁を発行し、過去の番号を避けて台帳と検索に即時反映する", async (t) => {
  const player = db.createPlayer({ name: "発行 太郎", furigana: "はっこう たろう", team: "検証クラブ" });
  sql.prepare("UPDATE players SET player_no='' WHERE id=?").run(player.id);
  const before = row(player.id);
  const used = sql.prepare("SELECT 1 FROM app_kv WHERE k=?");
  const next = ["000123", "000124"].find(no => !used.get("issued_player_no:" + no));
  let calls = 0;
  t.mock.method(crypto, "randomInt", () => ++calls === 1 ? Number(player.player_no) : Number(next));
  assert.deepEqual(db.suggestPlayers(next), []);

  const replies = await Promise.all([post(player.id), post(player.id)]);
  assert.ok(replies.every(res => res.status === 200 && res.headers.get("cache-control") === "no-store"));
  const results = await Promise.all(replies.map(res => res.json()));
  assert.deepEqual(results.map(result => result.issued).sort(), [false, true]);
  assert.ok(results.every(result => result.player_no === next));
  assert.equal(calls, 2);
  assert.deepEqual(row(player.id), { ...before, player_no: next });
  assert.equal(db.suggestPlayers(next)[0].player_id, player.id);
});

test("申込集計モードでも管理者に限定し、発行済み・統合済みの台帳を保護する", async () => {
  const existing = db.createPlayer({ name: "既存 次郎", team: "検証クラブ" });
  const missing = db.createPlayer({ name: "未発行 三郎", team: "検証クラブ" });
  const merged = db.createPlayer({ name: "統合 四郎", team: "検証クラブ" });
  sql.prepare("UPDATE players SET player_no=NULL, merged_into=? WHERE id=?").run(existing.id, merged.id);
  sql.prepare("UPDATE players SET player_no=NULL WHERE id=?").run(missing.id);

  assert.equal((await post(missing.id, {})).status, 401);
  assert.equal((await post(missing.id, { Cookie: cookie, Origin: "https://example.invalid" })).status, 403);
  assert.equal(row(missing.id).player_no, null);
  assert.equal((await post("nonexistent")).status, 404);
  assert.equal((await post(merged.id)).status, 409);
  assert.equal(row(merged.id).player_no, null);
  const existingResult = await (await post(existing.id)).json();
  assert.deepEqual(existingResult, { player_no: existing.player_no, issued: false });
  assert.equal(row(existing.id).player_no, existing.player_no);
  const issued = await (await post(missing.id)).json();
  assert.match(issued.player_no, /^\d{6}$/);
  assert.equal(row(missing.id).player_no, issued.player_no);
});
