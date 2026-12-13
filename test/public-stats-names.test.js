// 旧公開フラグにかかわらず、匿名の統計に選手名・所属・選手IDを載せない。
// ポートを開かずに app を直接呼ぶ。データはすべて合成。
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { Duplex } = require("stream");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-stats-names-"));
const ADMIN = "stats-names-admin-key-0123456789";
Object.assign(process.env, {
  DB_PATH: path.join(dir, "t.db"), SNAPSHOT_DIR: path.join(dir, "snap"), SEAL_DIR: path.join(dir, "fixture-images"),
  NODE_ENV: "test", ADMIN_KEY: ADMIN, KTTA_APP_MODE: "full", ALLOW_LEGACY_KEY_HEADERS: "1", PUBLIC_VIEW_DEFAULT: "0",
});
const db = require("../db.js");
const { app } = require("../server.js");

const NAME = "検査用氏名", TEAM = "検査用クラブ";
const p1 = db.createPlayer({ name: NAME + " 一郎", furigana: "けんさ いちろう", team: TEAM, gender: "male" });
const p2 = db.createPlayer({ name: NAME + " 二郎", furigana: "けんさ じろう", team: TEAM, gender: "male" });
db.addAchievement(p1.id, { event: "男子シングルス", tournament: "架空大会", place: 1, type: "singles", year: 2026 });
const t = db.createTournament({ name: "架空の大会", date: "2027-01-10", venue: "架空会場" });
db.updateTournament(t.id, { public_view_enabled: 0, entries_open: 1, status: "ongoing" });
db.createMatch({ tournament_id: t.id, event: "男子シングルス", round: "1回戦", winner_id: p1.id, winner_name: p1.name, loser_id: p2.id, loser_name: p2.name, winner_sets: 3, loser_sets: 1, status: "completed" });
db.createEntrant({ tournament_id: t.id, event: "男子シングルス", name: p1.name, display_name: p1.name, team: TEAM, player_id: p1.id });

function get(url, headers = {}) {
  return new Promise((resolve) => {
    const chunks = [];
    const socket = new Duplex({ read() {}, write(c, e, cb) { chunks.push(Buffer.from(c)); cb(); } });
    socket.remoteAddress = "203.0.113.7";
    const req = new http.IncomingMessage(socket);
    Object.assign(req, { method: "GET", url, headers: { host: "ktta.test", ...headers } });
    req.push(null);
    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    let timer = null;
    const done = () => {
      clearTimeout(timer);
      resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8"), cache: String(res.getHeader("Cache-Control") || "") });
    };
    res.on("finish", done);
    timer = setTimeout(done, 1000);   // つなぎっぱなしの応答(SSE)は途中までを調べる
    app(req, res);
  });
}
const bodyOf = (r) => JSON.parse(r.text.slice(r.text.indexOf("\r\n\r\n") + 4));
const leaks = (text) => [NAME, TEAM, p1.id, p2.id].filter((m) => text.includes(m));
const STATS = ["/api/public/stats", "/api/stats"];
const admin = { cookie: "ktta_session=" + db.createAuthSession({ principal_type: "admin", principal_id: "fixture-admin" }).token };

test("非公開の間: 統計は件数だけを返し、名前・所属・選手IDを返さない", async () => {
  db.kvSet("public_players_enabled", "0");
  for (const url of STATS) {
    const r = await get(url);
    assert.strictEqual(r.status, 200, url);
    assert.deepStrictEqual(leaks(r.text), [], url);
    const j = bodyOf(r);
    assert.deepStrictEqual([j.topPlayers, j.ratingRanking], [[], []], url);
    assert.strictEqual(j.playerCount, 2, url);
    assert.strictEqual(j.matchCount, 1, url);
    assert.match(r.cache, /no-store/, url);
  }
});

test("運営ログイン時: 非公開でも一覧は今までどおり返り、キャッシュに残さない", async () => {
  db.kvSet("public_players_enabled", "1");
  for (const url of STATS) {
    const r = await get(url, admin);
    const j = bodyOf(r);
    assert.ok(j.topPlayers.length > 0 && j.ratingRanking.length > 0, url);
    assert.match(r.cache, /no-store/, url);
  }
});

test("旧公開フラグがオンでも匿名の統計は件数だけを返す", async () => {
  db.kvSet("public_players_enabled", "1");
  for (const url of STATS) {
    const r = await get(url);
    assert.strictEqual(r.status, 200, url);
    assert.deepStrictEqual(leaks(r.text), [], url);
    const j = bodyOf(r);
    assert.deepStrictEqual([j.topPlayers, j.ratingRanking], [[], []], url);
    assert.strictEqual(j.playerCount, 2, url);
    assert.strictEqual(j.matchCount, 1, url);
  }
});

test("非公開(選手DB・観戦とも)なら、どのGETも未ログインに名前・所属を返さない", async () => {
  db.kvSet("public_players_enabled", "0");
  // Expressの正規表現はURL文字列に変換できない。分岐ごとの合成URLを登録し、追加漏れは失敗させる。
  const regexPaths = new Map([
    [String(/^\/(?:\.env(?:\..*)?|[^/]+\.env)$/i), ["/.env", "/.env.fixture", "/fixture.env"]],
    [String(/^\/uploads\/(seal|logo)\.(png|jpg|jpeg)$/), ["seal", "logo"].flatMap(name =>
      ["png", "jpg", "jpeg"].map(ext => "/uploads/" + name + "." + ext))],
  ]);
  const routes = app._router.stack
    .filter(({ route }) => route && (route.methods.get || route.methods._all))
    .flatMap(({ route }) => route.path)
    .flatMap(pattern => {
      if (typeof pattern === "string") return [pattern];
      assert.ok(pattern instanceof RegExp, "未対応のGETルート型: " + String(pattern));
      const paths = regexPaths.get(String(pattern));
      assert.ok(paths, "GETルートの合成URLが未登録: " + pattern);
      for (const url of paths) assert.ok(pattern.test(url), pattern + " と合成URLが不一致: " + url);
      return paths;
    });
  for (const paths of regexPaths.values()) {
    for (const url of paths) assert.ok(routes.includes(url), "列挙されていない合成URL: " + url);
  }
  assert.ok(routes.length > 100);
  const found = [];
  for (const route of routes) {
    const url = encodeURI(route.replace(/:pid/g, p1.id).replace(/players\/:id/g, "players/" + p1.id).replace(/:id/g, t.id).replace(/:\w+/g, p1.id).replace(/\*/g, "x"))
      + "?q=" + encodeURIComponent("検査") + "&event=" + encodeURIComponent("男子シングルス");
    const r = await get(url);
    // 選手IDは、URLに自分で入れた値の折り返しがあるので、氏名と所属で調べる
    if (r.text.includes(NAME) || r.text.includes(TEAM)) found.push(route);
  }
  assert.deepStrictEqual(found, []);
});

test("稼働確認はランキングを呼ばず、非公開の件数集計も順位を計算しない", async (t) => {
  db.kvSet("public_players_enabled", "1");
  const stats = t.mock.method(db, "getStats");
  const health = await get("/api/health");
  assert.strictEqual(health.status, 200);
  assert.strictEqual(bodyOf(health).ok, true);
  assert.match(health.cache, /no-store/);
  assert.strictEqual(stats.mock.callCount(), 0);
  await get("/api/public/stats");
  assert.deepStrictEqual(stats.mock.calls[0].arguments, [{ includeRankings: false }]);
  await get("/api/public/stats", admin);
  assert.deepStrictEqual(stats.mock.calls[1].arguments, [{ includeRankings: true }]);
});

test("ランキングは紙のペアと出場枠のペアが重なっても同じ1試合を一度だけ数える", () => {
  const raw = new (require("better-sqlite3"))(process.env.DB_PATH);
  try {
    const e1 = db.createEntrant({ tournament_id: t.id, event: "混合ダブルス", name: p1.name, player_id: p1.id,
      partner_name: p1.name, partner_player_id: p1.id, is_doubles: true });
    const e2 = db.createEntrant({ tournament_id: t.id, event: "混合ダブルス", name: p2.name, player_id: p2.id,
      partner_name: p2.name, partner_player_id: p2.id, is_doubles: true });
    const add = raw.prepare(`INSERT INTO matches
      (id, tournament_id, event, status, winner_id, loser_id, winner_name, loser_name, is_walkover,
       historical_winner_partner_id, historical_loser_partner_id, winner_entrant_id, player1_entrant_id, player2_entrant_id)
      VALUES (?, ?, '混合ダブルス', 'completed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const [id, loserName, walkover] of [["test-double",p2.name,0], ["test-walkover",p2.name,1], ["test-bye","BYE",0]]) {
      add.run(id,t.id,p1.id,p2.id,p1.name,loserName,walkover,p1.id,p2.id,e1.id,e1.id,e2.id);
    }
    const {topPlayers, ratingRanking} = db.getStats();
    assert.strictEqual(topPlayers.find(p => p.id === p1.id).match_wins, 2);
    assert.strictEqual(ratingRanking.find(p => p.id === p1.id).match_wins, 2);
    assert.strictEqual(ratingRanking.find(p => p.id === p2.id).match_losses, 2);
  } finally {
    raw.close();
  }
});
