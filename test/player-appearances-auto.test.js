// 出場回数(appearances)を試合データ由来の自動集計に一本化(オーナー決定 2026-07-18)の回帰:
//  - 手動格納値を無視し、その選手が対戦した「大会の異なり数」を返す(閲覧の「出場大会」と一致)。
//  - getPlayer(単体)・getPlayers(一覧)の双方で成立。
// 実行: node --test test/player-appearances-auto.test.js
process.env.DB_PATH = "/tmp/ktta_appear_" + process.pid + ".db";

const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const db = require("../db");

after(() => {
  for (const ext of ["", "-wal", "-shm"]) {
    try { fs.rmSync(process.env.DB_PATH + ext, { force: true }); } catch (e) {}
  }
});

// 指定選手が1試合する大会を1つ作る(相手も選手連携し勝敗=winner_id/loser_idが入る)
function playOneTournament(name, date, event, meId, oppId) {
  const t = db.createTournament({ name, date });
  db.updateEntrySettings(t.id, { entries_open: 1, event_config: [{ name: event, type: "singles", fee: 0 }] });
  db.createEntrant({ tournament_id: t.id, event, name: "自分", player_id: meId, status: "confirmed" });
  db.createEntrant({ tournament_id: t.id, event, name: "相手", player_id: oppId, status: "confirmed" });
  db.generateBracket(t.id, event, { regenerate: true });
  const m = db.getMatchesByTournament(t.id).find(x => x.event === event && (x.bracket_round || 1) === 1
    && x.player1_name && x.player2_name && x.player1_name !== "BYE" && x.player2_name !== "BYE");
  assert.ok(m, "実対戦がある");
  db.finishMatchOp(m.id, { winner_slot: 1, sets: [[11, 5], [11, 5], [11, 5]] });
  return t;
}

test("出場回数は試合由来の自動集計=大会の異なり数(手動値は無視)", () => {
  const EV = "男子シングルス";
  // 手動 appearances=99 を指定しても、表示は自動集計に上書きされる
  const me = db.createPlayer({ name: "出場 太郎", furigana: "しゆつじよう たろう", team: "釧路ク", gender: "male", appearances: 99 });
  const opp = db.createPlayer({ name: "相手 次郎", furigana: "あいて じろう", team: "帯広中", gender: "male" });

  // まだ試合が無い時点では 0
  assert.strictEqual(db.getPlayer(me.id).appearances, 0, "試合が無ければ自動集計は0(手動99は無視)");

  playOneTournament("出場検証大会A", "2027-11-01", EV, me.id, opp.id);
  playOneTournament("出場検証大会B", "2027-11-02", EV, me.id, opp.id);

  // getPlayer(単体)=2大会
  assert.strictEqual(db.getPlayer(me.id).appearances, 2, "2大会に出場=自動集計2");
  // getPlayers(一覧)でも2
  const row = db.getPlayers({}).find(x => x.id === me.id);
  assert.ok(row, "一覧に居る");
  assert.strictEqual(row.appearances, 2, "一覧の出場回数も自動集計2");
  // レート順ソート等が使う値も自動集計(sort=appearances)
  const sorted = db.getPlayers({ sort: "appearances" });
  assert.strictEqual(sorted.find(x => x.id === me.id).appearances, 2, "appearancesソートでも自動集計");
});

test("大会別の開催回を重複なく集計し、一般向けの件数には非公開の開催回を含めない", () => {
  const me = db.createPlayer({ name: "検証 参加者" });
  const opp = db.createPlayer({ name: "検証 対戦者" });
  const event = "男子シングルス";
  const editions = [
    playOneTournament("2024年度 第1回 検証杯", "2024-11-01", event, me.id, opp.id),
    playOneTournament("第2回 検証大会", "2025-11-01", event, me.id, opp.id),
    playOneTournament("2026年度 第3回 検証杯", "2026-11-01", event, me.id, opp.id),
  ];
  for (const t of editions) db.kvSet("entry_statistics:" + t.id, JSON.stringify({ series_key: "検証杯" }));
  const sql = require("better-sqlite3")(process.env.DB_PATH);
  try {
    // 同一開催回の別種目、試合の記録が確定していない開催回、個別戦績を混在させる。
    const add = sql.prepare(`INSERT INTO matches(id,tournament_id,event,status,winner_id,loser_id,winner_name,loser_name)
      VALUES(?,?,?,?,?,?,?,?)`);
    add.run("second-event", editions[0].id, "男子ダブルス", "completed", me.id, opp.id, me.name, opp.name);
    const pending = db.createTournament({ name: "未確定の検証大会" });
    add.run("pending-test", pending.id, event, "pending", me.id, opp.id, me.name, opp.name);
    assert.ok(db.createManualMatch(me.id, {won:true, opponent_name:opp.name}).ok);

    const admin = db.getPlayer(me.id, { includeAppearanceBreakdown: true });
    assert.strictEqual(admin.appearances, 3);
    assert.deepStrictEqual(admin.tournament_appearances, {total:3, by_tournament:[{label:"検証杯",count:3}]});
    assert.strictEqual(db.getPlayers().find(p => p.id === me.id).appearances, admin.appearances);

    const { create } = require("../lib/public-players");
    const publicIds = new Set([editions[0].id,editions[1].id,pending.id]);
    const pub = create(db,{isPublicTournament:t=>publicIds.has(t.id)});
    const row = pub.playerPage(pub.pidOf(me.id));
    assert.strictEqual(row.appearances, 2);
    assert.deepStrictEqual(row.tournament_appearances, [{label:"検証大会",count:2}]);
    publicIds.delete(editions[1].id);
    assert.deepStrictEqual(pub.playerPage(pub.pidOf(me.id)).tournament_appearances,[{label:"検証杯",count:1}]);
  } finally {
    sql.close();
  }
});

test("表記が変わった同じ大会の開催回をまとめ、単独の併催種目と混ぜない",()=>{
  const { summarizeAppearances } = require("../lib/player-appearances");
  const names = ["第18回なごやか亭杯くしろオープン","第19回なごやか亭杯／PMシニアオープン","PMシニアオープン",
    "第45回 湿原の風オープン選手権（VICTAS杯）","VICTAS杯 湿原の風オープン選手権"];
  const result = summarizeAppearances({kvGet:()=>null},names.map((name,i)=>({id:String(i),name})));
  assert.deepStrictEqual(Object.fromEntries(result.by_tournament.map(t=>[t.label,t.count])),
    {"なごやか亭杯":2,"PMシニアオープン":1,"VICTAS杯 湿原の風オープン選手権":2});
});

test("管理・一般の戦績は大会ごとに混合複、複、単の順になり、同日同名の別大会を混ぜない", () => {
  const me = db.createPlayer({ name: "種目順 検証者" });
  const opp = db.createPlayer({ name: "種目順 対戦者" });
  const name = "種目順 検証大会";
  const date = "2026-10-03";
  const t = db.createTournament({ name, date, public_view_enabled: true });
  const other = db.createTournament({ name, date, public_view_enabled: true });
  db.updateEntrySettings(t.id, { event_config: [{name:"一般の部", type:"doubles", fee:0}] });
  const sql = require("better-sqlite3")(process.env.DB_PATH);
  try {
    const insert = sql.prepare(`INSERT INTO matches
      (id,tournament_id,event,round,round_order,status,winner_id,loser_id,winner_name,loser_name,result_source,is_walkover)
      VALUES(?,?,?,?,?,'completed',?,?,?,?,'historical_pdf',?)`);
    const add = (id, tid, event, round, order, walkover = 0) =>
      insert.run(id, tid, event, round, order, me.id, opp.id, me.name, opp.name, walkover);
    add("order-single", t.id, "男子シングルス", "1回戦", 1);
    add("order-mixed-final", t.id, "ミックス", "決勝", 3);
    add("order-doubles", t.id, "男子複（一般）", "準決勝", 2);
    add("order-mixed-first", t.id, "ミックス", "1回戦", 1, 1);
    add("order-configured", t.id, "一般の部", "1回戦", 1);
    add("order-other-tournament", other.id, "男子シングルス", "1回戦", 1);
  } finally { sql.close(); }

  const admin = db.getPlayerMatchesForEdit(me.id);
  assert.strictEqual(admin.length, 6);
  assert.ok(admin[0].tournament_id === other.id || admin.at(-1).tournament_id === other.id);
  assert.deepStrictEqual(admin.filter(m => m.tournament_id === t.id).map(m => [m.event, m.round]), [
    ["ミックス", "1回戦"], ["ミックス", "決勝"], ["一般の部", "1回戦"], ["男子複（一般）", "準決勝"], ["男子シングルス", "1回戦"],
  ]);

  const pub = require("../lib/public-players").create(db);
  const page = pub.playerPage(pub.pidOf(me.id));
  const { key } = page.tournaments.find(g => g.kind === "mixed");
  assert.deepStrictEqual(page.tournaments.filter(g => g.key === key).map(g => g.kind), ["mixed","doubles","doubles","singles"]);
  assert.strictEqual(new Set(page.tournaments.map(g => g.key)).size, 2);
  assert.deepStrictEqual(page.tournaments.find(g => g.key === key).rows.map(m => m.round), ["1回戦","決勝"]);
  assert.strictEqual(page.tournaments.find(g => g.key === key).rows[0].result, "walkover_win");
});
