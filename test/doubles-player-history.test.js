// ダブルスの試合を代表者と相方の両方の戦績で読めることを検証する。
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");

process.env.DB_PATH = path.join(os.tmpdir(), "ktta_doubles_history_" + process.pid + ".db");
const db = require("../db");
const pp = require("../lib/public-players").create(db);
after(() => { for (const ext of ["", "-wal", "-shm"]) fs.rmSync(process.env.DB_PATH + ext, { force: true }); });

test("ダブルスの代表者と相方に同じ試合・ペア・勝敗が記録される", () => {
  const people = ["架空 甲", "架空 乙", "架空 丙", "架空 丁"].map(name =>
    db.createPlayer({ name, team: "架空クラブ", branch: "釧路" }));
  const t = db.createTournament({ name: "履歴ダブルス検証", date: "2026-09-01", public_view_enabled: false });
  const event = "男子ダブルス Aブロック";
  const a = db.createEntrant({ tournament_id: t.id, event, name: people[0].name, partner_name: people[1].name,
    team: "架空クラブ", partner_team: "架空クラブ", player_id: people[0].id, partner_player_id: people[1].id });
  const b = db.createEntrant({ tournament_id: t.id, event, name: people[2].name, partner_name: people[3].name,
    team: "架空クラブ", partner_team: "架空クラブ", player_id: people[2].id, partner_player_id: people[3].id });
  const raw = new Database(process.env.DB_PATH);
  raw.prepare(`INSERT INTO matches (id,tournament_id,event,round,round_order,status,result_source,public_player_history,
    winner_id,loser_id,winner_name,loser_name,winner_team,loser_team,player1_id,player2_id,
    player1_entrant_id,player2_entrant_id,winner_entrant_id)
    VALUES (?,?,?,?,?,'completed','historical_pdf',1,?,?,?,?,?,?,?,?,?,?,?)`).run(
    "doubles-history-1", t.id, event, "1回戦", 1,
    people[0].id, people[2].id, a.display_name, b.display_name, "架空クラブ", "架空クラブ",
    people[0].id, people[2].id, a.id, b.id, a.id);
  raw.close();

  const roster = new Map(db.getPlayers({}).map(p => [p.id, p]));
  assert.equal(roster.get(people[1].id).match_wins, 1);
  assert.equal(roster.get(people[3].id).match_losses, 1);
  for (const [index, person] of people.entries()) {
    const full = db.getPlayer(person.id);
    assert.equal(full.matches.length, 1);
    assert.equal(db.getPlayerMatchesForEdit(person.id).length, 1);
    assert.equal(full.appearances, 1);
    assert.equal(full.level_stats.district[index < 2 ? "wins" : "losses"], 1);
    const page = pp.playerPage(pp.pidOf(person.id));
    assert.equal(page.tournaments[0].rows.length, 1);
    assert.equal(page.tournaments[0].rows[0].result, index < 2 ? "win" : "loss");
    assert.equal(page.tournaments[0].rows[0].partner_name, people[index ^ 1].name);
    assert.equal(page.years[0][index < 2 ? "wins" : "losses"], 1);
    assert.equal(page.tournaments[0].rows[0].round, "1回戦");
  }
  assert.equal(pp.playerPage(pp.pidOf(people[1].id)).tournaments[0].rows[0].opp_name,
    people[2].name + "・" + people[3].name);
});

test("別大会の通常試合でも相方の戦績とペアが引き継がれる", () => {
  const people = ["仮名 一", "仮名 二", "仮名 三", "仮名 四"].map(name =>
    db.createPlayer({ name, team: "仮名クラブ", branch: "釧路" }));
  const t = db.createTournament({ name: "通常ダブルス検証", date: "2026-10-01", public_view_enabled: true });
  const event = "混合ダブルス";
  const a = db.createEntrant({ tournament_id: t.id, event, name: people[0].name, partner_name: people[1].name,
    team: "仮名クラブ", partner_team: "仮名クラブ", player_id: people[0].id, partner_player_id: people[1].id });
  const b = db.createEntrant({ tournament_id: t.id, event, name: people[2].name, partner_name: people[3].name,
    team: "仮名クラブ", partner_team: "仮名クラブ", player_id: people[2].id, partner_player_id: people[3].id });
  const raw = new Database(process.env.DB_PATH);
  raw.prepare(`INSERT INTO matches (id,tournament_id,event,round,round_order,status,result_source,
    winner_id,loser_id,winner_name,loser_name,winner_team,loser_team,player1_id,player2_id,
    player1_entrant_id,player2_entrant_id,winner_entrant_id)
    VALUES (?,?,?,?,?,'completed','live',?,?,?,?,?,?,?,?,?,?,?)`).run(
    "doubles-history-2", t.id, event, "1回戦", 1,
    people[2].id, people[0].id, b.display_name, a.display_name, "仮名クラブ", "仮名クラブ",
    people[0].id, people[2].id, a.id, b.id, b.id);
  raw.close();
  pp._reset();
  for (const [index, person] of people.entries()) {
    const page = pp.playerPage(pp.pidOf(person.id));
    const row = page.tournaments[0].rows[0];
    assert.equal(row.partner_name, people[index ^ 1].name);
    assert.equal(row.result, index < 2 ? "loss" : "win");
    assert.equal(db.getPlayer(person.id).matches.length, 1);
  }
});
