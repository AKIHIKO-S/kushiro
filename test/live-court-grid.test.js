// 観戦ライブの「コート盤面(tables)」のサイズ決定の回帰テスト。
//   旧実装は既定レイアウト 4×11=44 を court_count に関係なく使い、4コート運用でも44台を並べていた。
//   修正後: 既定レイアウトのままなら court_count から実コート数のグリッドを導出。明示レイアウトは尊重。
// 実行: node --test test/live-court-grid.test.js
process.env.DB_PATH = "/tmp/ktta_courtgrid_" + process.pid + ".db";
const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const db = require("../db");
after(() => { for (const x of ["", "-wal", "-shm"]) try { fs.rmSync(process.env.DB_PATH + x, { force: true }); } catch (e) {} });

let seq = 0;
function mk(courtCount, layout) {
  const t = db.createTournament(Object.assign({ name: "court" + (++seq), date: "2027-10-10", court_count: courtCount }, layout || {}));
  return t;
}
const tableCount = (tid) => db.getOperationState(tid).tables.length;

test("court_count=4 / 既定レイアウト → ライブ盤面は4台(44ではない)", () => {
  const t = mk(4);
  assert.strictEqual(tableCount(t.id), 4, "4コート運用は4台");
});

test("court_count=44 / 既定レイアウト → 4×11=44台のまま(本番大会場は不変)", () => {
  const t = mk(44);
  assert.strictEqual(tableCount(t.id), 44, "44コートは44台(従来どおり)");
});

test("自動配置で余ったマスは空き台にならず、右下の1番台から実台数だけ並ぶ", () => {
  for (const n of [12, 13, 23, 41]) {
    const { tables, tournament: t } = db.getOperationState(mk(n).id);
    assert.deepStrictEqual(tables.map(c => c.table_no), Array.from({ length: n }, (_, i) => n - i));
    assert.strictEqual(t.numbering_origin, "bottom-right");
    assert.strictEqual(tables.at(-1).display_row, t.court_rows);
    assert.strictEqual(tables.at(-1).display_col, t.court_cols);
  }
});

test("団体戦の追加台は使用中として表示し、古い画面からの二重呼出も拒否する", () => {
  const t = mk(13);
  const event = "男子団体";
  for (let i = 0; i < 4; i++) {
    db.createEntrant({ tournament_id: t.id, event, name: "合成チーム" + i, team: "組" + i, status: "confirmed" });
  }
  db.generateBracket(t.id, event, { regenerate: true });
  db.updateTournament(t.id, { status: "ongoing" });
  const [a, b] = db.getOperationState(t.id).callable;
  assert.ok(!db.callMatch(a.id, 3, null, { extra_tables: [12] }).error);
  const st = db.getOperationState(t.id);
  assert.strictEqual(st.on_table.length, 1);
  assert.deepStrictEqual(st.tables.filter(c => c.match).map(c => [c.table_no, c.is_extra, c.match.id]),
    [[12, true, a.id], [3, false, a.id]]);
  assert.match(db.callMatch(b.id, 12, null, { force: true }).error || "", /使用中/);
  assert.strictEqual(db.getOperationState(t.id).on_table.length, 1);
  assert.ok(!db.callMatch(b.id, 2).error, "12番台と2番台を混同しない");
});

test("旧配置の試合の結果を入力してから台数を減らせる", () => {
  const t = mk(14);
  const event = "一般";
  for (const name of ["甲 一", "乙 二"]) db.createEntrant({ tournament_id: t.id, event, name, status: "confirmed" });
  db.generateBracket(t.id, event, { regenerate: true });
  db.updateTournament(t.id, { status: "ongoing" });
  const [m] = db.getOperationState(t.id).callable;
  assert.ok(!db.callMatch(m.id, 14).error);
  assert.match(db.updateTournament(t.id, { court_count: 13 }).error, /14番台/);
  assert.strictEqual(db.getOperationState(t.id).tables.find(c => c.table_no === 14).match.id, m.id);
  db.finishMatchOp(m.id, { winner_slot: 2, winner_sets: 0, loser_sets: 0, sets: [] });
  assert.ok(!db.updateTournament(t.id, {court_count: 13}).error);
  const st = db.getOperationState(t.id);
  assert.strictEqual(st.tables.length, 13);
  assert.strictEqual(st.recent_finished[0].winner_slot, 2);
  assert.strictEqual(st.recent_finished[0].winner_sets, 0);
});

test("court_count=8 → 8台", () => {
  assert.strictEqual(tableCount(mk(8).id), 8);
});

test("明示レイアウト(court_rows×court_cols)を設定したら court_count より優先・尊重", () => {
  // レイアウトを 2×3=6 に明示設定。court_count=4 でも盤面は6台(運営の明示指定を尊重)。
  const t = mk(4, { court_rows: 2, court_cols: 3 });   // createTournament は court_rows/cols を受ける
  assert.strictEqual(tableCount(t.id), 6, "明示2×3=6台が尊重される");
  // setCourtLayout 経由での更新も尊重される
  db.setCourtLayout(t.id, { court_rows: 3, court_cols: 5 });
  assert.strictEqual(tableCount(t.id), 15, "setCourtLayoutで3×5=15台に");
});

test("呼出中の試合は実台番号の盤面セルに乗る(小規模グリッドでも消えない)", () => {
  const t = mk(4);
  db.createEntrant({ tournament_id: t.id, event: "男子シングルス", surname: "甲", given_name: "一", team: "A", status: "confirmed" });
  db.createEntrant({ tournament_id: t.id, event: "男子シングルス", surname: "乙", given_name: "二", team: "B", status: "confirmed" });
  db.generateBracket(t.id, "男子シングルス", { regenerate: true });
  db.updateTournament(t.id, { status: "ongoing" });
  const m = db.getMatchesByTournament(t.id).find(x => x.event === "男子シングルス" && x.player1_name && x.player2_name && x.player1_name !== "BYE" && x.player2_name !== "BYE");
  db.callMatch(m.id, 1);
  const st = db.getOperationState(t.id);
  const cell = st.tables.find(c => c.table_no === 1);
  assert.ok(cell, "台1のセルが盤面にある");
  assert.ok(cell.match && (cell.match.player1_name === "甲 一" || cell.match.player2_name === "甲 一"),
    "台1セルに呼出中の試合が乗る: " + JSON.stringify(cell.match && [cell.match.player1_name, cell.match.player2_name]));
});

test("44台から40台に変更する前に、主台・追加台と敗者の審判待機を確認する", () => {
  const {id} = mk(44);
  const event = "女子シングルス";
  for (let i = 1; i <= 4; i++) {
    const player = db.createPlayer({ name: "合成 選手" + i, team: "検証" + i });
    db.createEntrant({ tournament_id: id, event, player_id: player.id, name: player.name, status: "confirmed" });
  }
  db.generateBracket(id, event, {regenerate: true});
  db.updateTournament(id, {status: "ongoing"});
  db.setRefereeInputEnabled(id, true);
  const old = db.getRefereeCourtLinks(id).links.at(-1);
  const [a] = db.getOperationState(id).callable;
  const shrink = () => db.setCourtLayout(id, {court_rows: 4, court_cols: 10});
  assert.ok(!db.callMatch(a.id, 1, null, {extra_tables: [44]}).error);
  assert.match(shrink().error, /44番台/);
  assert.equal(tableCount(id), 44);
  db.uncallMatch(a.id);
  assert.ok(!db.callMatch(a.id, 44).error);
  assert.match(shrink().error, /44番台/);
  assert.match(db.updateTournament(id, {court_count: 40}).error, /44番台/);
  assert.ok(!db.finishMatchOp(a.id, {winner_slot: 1, winner_sets: 3, loser_sets: 1}).error);
  assert.match(shrink().error, /審判/);
  const [duty] = db.getOperationState(id, true).referee_standby;
  assert.ok(db.updateStandby(a.id, 0, duty.key).ok);
  assert.ok(!shrink().error);
  assert.equal(tableCount(id), 40);
  assert.equal(db.getRefereeCourtLinks(id).count, 40);
  assert.equal(db.resolveRefereeCourt(id, 44, old.key), null);
});

test("実台数の指定だけでも40台・44台を右下1番の4行で表示し、審判用リンクを台数分だけ発行する", () => {
  for (const n of [40,44]) {
    const {id} = mk(n);
    db.setRefereeInputEnabled(id, true);
    const {tournament, tables} = db.getOperationState(id);
    assert.deepStrictEqual([tournament.court_rows, tournament.court_cols], [4, n/4]);
    assert.deepStrictEqual(tables.map(x => x.table_no), Array.from({length: n}, (_, i) => n - i));
    assert.equal(db.getRefereeCourtLinks(id).count, n);
  }
});
