// 本番DBをコピーせず、空の専用DBにだけプレゼン用の架空大会を作る。
function seedSpectatorTrial(db) {
  if (process.env.KTTA_APP_MODE !== "spectator") throw new Error("観戦専用の環境でのみ初期化できます");
  const saved = db.kvGet("spectator_trial_tournament");
  if (saved && db.getTournament(saved)) return { id: saved, existing: true };
  if (db.getTournaments().length || db.getPlayers().length) throw new Error("データのあるDBには試演データを作成しません");
  const date = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tokyo" }).format(new Date());
  const events = [{ name: "男子シングルス", type: "singles" }, { name: "女子シングルス", type: "singles" }, { name: "混合ダブルス", type: "mixed" }];
  const t = db.createTournament({ name: "観戦トライアル大会（架空データ）", date, venue: "試演アリーナ", status: "preparation",
    court_count: 4, court_rows: 2, court_cols: 2, public_view_enabled: true, enforce_referee_rule: false });
  db.updateEntrySettings(t.id, { entries_open: false, event_config: events });
  const letters = ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛"];
  for (const [ei, event] of events.entries()) {
    const players = Array.from({ length: event.type === "mixed" ? 4 : 8 }, (_, i) => ({
      name: `試演${ei + 1}${letters[i]}`, team: `架空クラブ${i % 4 + 1}`, gender: ei === 1 ? "female" : "male",
      ...(event.type === "mixed" ? { is_doubles: 1, partner_name: `架空${ei + 1}${letters[i]}`, partner_team: `架空クラブ${i % 4 + 1}`, partner_gender: "female" } : {}),
    }));
    const r = db.importBracket(t.id, { format: "tabletennis-seed-list-v1", event: event.name, players });
    if (r.error) throw new Error(r.error);
  }
  db.updateTournament(t.id, { status: "ongoing" });
  const firstRound = ev => db.getMatchesByTournament(t.id).filter(m => m.event === ev && m.bracket_round === 1);
  const male = firstRound(events[0].name), female = firstRound(events[1].name);
  const done = db.finishMatchOp(male[0].id, { winner_slot: 1, winner_sets: 3, loser_sets: 1, sets: [[11, 7], [9, 11], [11, 8], [11, 6]] });
  if (done.error) throw new Error(done.error);
  for (const [m, table] of [[male[1], 1], [female[0], 2]]) {
    const r = db.callMatch(m.id, table, null, { auto_assign_referee: false });
    if (r.error) throw new Error(r.error);
  }
  db.kvSet("spectator_trial_tournament", t.id);
  return { id: t.id, matches: db.getMatchesByTournament(t.id).length };
}
module.exports = { seedSpectatorTrial };
if (require.main === module) {
  if (!process.env.DB_PATH || process.env.DB_PATH.startsWith("/var/data/")) throw new Error("本番以外の専用DB_PATHを明示してください");
  console.log(JSON.stringify(seedSpectatorTrial(require("../db"))));
}
