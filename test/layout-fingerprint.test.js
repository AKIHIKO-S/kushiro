// コートレイアウト変更(setCourtLayout)・大会情報編集(updateTournament)が
// 進行フィンガープリント(getOpsFingerprint)を変えることを検証する。
// 変わらないと 公開 /live のキャッシュ・ETag 304・SSE通知が発火せず、
// 「台のレイアウトを変更しても閲覧/観戦画面に何も反映されない」固着になる(実バグ)。
// 実行: node --test test/layout-fingerprint.test.js
process.env.DB_PATH = "/tmp/ktta_layoutfp_" + process.pid + ".db";

const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const db = require("../db");
const Database = require("better-sqlite3");

after(() => {
  for (const ext of ["", "-wal", "-shm"]) {
    try { fs.rmSync(process.env.DB_PATH + ext, { force: true }); } catch (e) {}
  }
});

// updated_at は秒粒度のため、直前の値を過去に退避してから変更する(同一秒のフレークを排除)
function backdate(tid) {
  const sq = new Database(process.env.DB_PATH);
  sq.prepare("UPDATE tournaments SET updated_at='2000-01-01 00:00:00' WHERE id=?").run(tid);
  sq.close();
}

test("setCourtLayout がフィンガープリントを変える(公開/liveキャッシュ・SSEが更新される)", () => {
  const t = db.createTournament({ name: "FP検証", date: "2027-01-01" });
  backdate(t.id);
  const fp1 = db.getOpsFingerprint(t.id).v;
  db.setCourtLayout(t.id, { court_rows: 2, court_cols: 5, hq_position: "top", numbering_origin: "top-left" });
  const fp2 = db.getOpsFingerprint(t.id).v;
  assert.notStrictEqual(fp2, fp1, "レイアウト変更でfpが変わる: " + fp1 + " → " + fp2);
});

test("updateTournament(会場名など)もフィンガープリントを変える", () => {
  const t = db.createTournament({ name: "FP検証2", date: "2027-01-01" });
  backdate(t.id);
  const fp1 = db.getOpsFingerprint(t.id).v;
  db.updateTournament(t.id, { venue: "新会場" });
  const fp2 = db.getOpsFingerprint(t.id).v;
  assert.notStrictEqual(fp2, fp1, "大会情報編集でfpが変わる");
});

test("フィンガープリントはETag安全(空白・引用符を含まない)", () => {
  const t = db.createTournament({ name: "FP検証3", date: "2027-01-01" });
  const fp = db.getOpsFingerprint(t.id).v;
  assert.ok(!/[\s"]/.test(fp), "空白/引用符なし: " + JSON.stringify(fp));
});

test("同じ完了数・点数・終了時刻の勝者訂正を競技者枠と進行版に反映する", () => {
  const t = db.createTournament({ name: "同名対戦", date: "2027-01-01" });
  const other = db.createTournament({ name: "他大会", date: "2027-01-02" });
  const event = "男子ダブルス";
  for (const [i, team] of ["東組", "西組"].entries()) {
    db.createEntrant({ tournament_id: t.id, event, seed: i + 1, name: "同名 選手", partner_name: "同名 相方",
      team, partner_team: team, is_doubles: true, status: "confirmed" });
  }
  db.generateBracket(t.id, event, { regenerate: true });
  const [match] = db.getMatchesByTournament(t.id);
  assert.ok(match.player1_entrant_id && match.player2_entrant_id);
  assert.ok(!match.player1_id && !match.player2_id);
  assert.ok(!db.finishMatchOp(match.id, { winner_slot: 2, winner_sets: 3, loser_sets: 1 }).error);
  const before = db.getOperationState(t.id);
  const otherVersion = db.getOpsFingerprint(other.id).v;
  assert.strictEqual(before.recent_finished[0].winner_slot, 2);
  assert.ok(!db.correctResult(match.id, { winner_slot: 1, winner_sets: 3, loser_sets: 1 }).error);
  const sql = new Database(process.env.DB_PATH);
  try {
    sql.prepare("UPDATE matches SET finished_at=? WHERE id=?").run(before.recent_finished[0].finished_at, match.id);
  } finally { sql.close(); }
  const after = db.getOperationState(t.id);
  assert.strictEqual(after.finished_count, before.finished_count);
  assert.strictEqual(after.recent_finished[0].winner_sets, 3);
  assert.strictEqual(after.recent_finished[0].winner_slot, 1);
  assert.notStrictEqual(after.revision, before.revision);
  assert.strictEqual(after.revision, db.getOpsFingerprint(t.id).v);
  assert.strictEqual(db.getOpsFingerprint(other.id).v, otherVersion);
});
