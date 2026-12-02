const Database = require("better-sqlite3");
const crypto = require("crypto");

const ROUNDS = new Map([
  ["1回戦", 1], ["2回戦", 2], ["3回戦", 3], ["4回戦", 4],
  ["準々決勝", 5], ["準決勝", 6], ["決勝", 7],
]);

function createHistoricalReviewStore(dbPath) {
  const sql = new Database(dbPath);
  sql.pragma("busy_timeout = 5000");
  sql.pragma("foreign_keys = ON");
  sql.exec(`
    CREATE TABLE IF NOT EXISTS historical_review_slots (
      tournament_id TEXT NOT NULL,
      event TEXT NOT NULL,
      slot INTEGER NOT NULL,
      name TEXT NOT NULL,
      team TEXT NOT NULL DEFAULT '',
      player_id TEXT,
      disposition TEXT NOT NULL DEFAULT '',
      evidence TEXT NOT NULL DEFAULT '',
      review_by TEXT NOT NULL DEFAULT '',
      reviewed_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (tournament_id, event, slot),
      FOREIGN KEY (tournament_id) REFERENCES tournaments(id) ON DELETE CASCADE,
      FOREIGN KEY (player_id) REFERENCES players(id) ON DELETE SET NULL
    );
  `);

  const key = (name, team) => `${name}\u0000${team}`;
  const error = (message) => ({ error: message });
  const tournament = sql.prepare("SELECT id,name,date FROM tournaments WHERE id=?");
  const slotsFor = sql.prepare("SELECT * FROM historical_review_slots WHERE tournament_id=? AND event=? ORDER BY slot");
  const matchesFor = sql.prepare(`SELECT id,event,round,round_order,winner_name,loser_name,winner_team,loser_team,
    winner_id,loser_id,is_walkover,result_source,review_by,review_note,played_at,status
    FROM matches WHERE tournament_id=? AND event=? ORDER BY round_order,match_no,id`);
  const player = sql.prepare("SELECT id,name,merged_into FROM players WHERE id=?");

  function getLedger(tid, event) {
    const t = tournament.get(tid);
    if (!t) return error("大会が見つかりません");
    if (!event || event.length > 100) return error("種目を指定してください");
    const slots = slotsFor.all(tid, event);
    if (!slots.length) return error("この種目の出場枠台帳は未登録です");
    const allMatches = matchesFor.all(tid, event);
    const matches = allMatches.filter(m => m.status === "completed");
    const roster = new Map(slots.map(s => [key(s.name, s.team), s]));
    const losses = new Map();
    const wins = new Map();
    const issues = [];
    for (const m of matches) {
      const loser = roster.get(key(m.loser_name, m.loser_team));
      if (!loser) { issues.push(`試合 ${m.id}: 敗者が出場枠台帳にありません`); continue; }
      if (losses.has(loser.slot)) issues.push(`枠${loser.slot}: 敗戦が重複しています`);
      losses.set(loser.slot, m.id);
      const winner = roster.get(key(m.winner_name, m.winner_team));
      if (!winner) issues.push(`試合 ${m.id}: 勝者が出場枠台帳にありません`);
      else wins.set(winner.slot, (wins.get(winner.slot) || 0) + 1);
    }
    const finals = matches.filter(m => m.round === "決勝" && !m.is_walkover);
    const champion = finals.length === 1 ? roster.get(key(finals[0].winner_name, finals[0].winner_team))?.slot : null;
    if (finals.length !== 1 || !champion) issues.push("決勝の勝者を一意に確認できません");
    const reviewedSlots = slots.map(s => ({ ...s,
      wins: wins.get(s.slot) || 0,
      result: losses.has(s.slot) ? "敗戦確認済" : s.slot === champion ? "優勝" : s.disposition === "absent" ? "欠場・取消" : "要確認",
      match_id: losses.get(s.slot) || null,
    }));
    const pending = reviewedSlots.filter(s => s.result === "要確認");
    return {
      tournament: t, event, slots: reviewedSlots, matches, pending,
      voided: allMatches.filter(m => m.status === "void"), issues,
      summary: { entrants: slots.length, matches: matches.length, losses: losses.size,
        absent: reviewedSlots.filter(s => s.result === "欠場・取消").length,
        pending: pending.length, champion: champion || null,
        complete: pending.length === 0 && issues.length === 0 },
    };
  }

  function seedRoster(tid, event, roster) {
    if (!tournament.get(tid)) return error("大会が見つかりません");
    if (!event || event.length > 100 || !Array.isArray(roster) || roster.length < 2 || roster.length > 1024) return error("出場枠が不正です");
    if (slotsFor.all(tid, event).length) return error("出場枠台帳は登録済みです");
    const usedSlots = new Set(), usedNames = new Set();
    for (const item of roster) {
      if (!Number.isSafeInteger(item.slot) || item.slot < 1 || item.slot > 2048 ||
        typeof item.name !== "string" || !item.name.trim() || item.name.length > 80 ||
        typeof item.team !== "string" || item.team.length > 100) return error("出場枠の値が不正です");
      if (usedSlots.has(item.slot) || usedNames.has(key(item.name.trim(), item.team.trim()))) return error("枠番号または氏名・所属が重複しています");
      usedSlots.add(item.slot); usedNames.add(key(item.name.trim(), item.team.trim()));
      if (item.player_id && (!player.get(item.player_id) || player.get(item.player_id).merged_into)) return error("選手IDが見つかりません");
    }
    const insert = sql.prepare(`INSERT INTO historical_review_slots(tournament_id,event,slot,name,team,player_id)
      VALUES(?,?,?,?,?,?)`);
    sql.transaction(() => {
      for (const item of roster) insert.run(tid,event,item.slot,item.name.trim(),item.team.trim(),item.player_id || null);
    })();
    return getLedger(tid,event);
  }

  function setDisposition(tid, event, slotNumber, data, actor) {
    const ledger = getLedger(tid,event);
    if (ledger.error) return ledger;
    const slot = ledger.slots.find(s => s.slot === slotNumber);
    if (!slot) return error("枠番号が見つかりません");
    if (slot.result === "敗戦確認済" || slot.result === "優勝") return error("結果が確定した枠は変更できません");
    const absent = data.disposition === "absent";
    if (absent && slot.wins) return error("勝利記録がある枠は欠場・取消にできません");
    if (!absent && data.disposition !== "") return error("判定が不正です");
    const evidence = String(data.evidence || "").trim().slice(0, 400);
    if (absent && !evidence) return error("欠場・取消の根拠を入力してください");
    sql.prepare(`UPDATE historical_review_slots SET disposition=?,evidence=?,review_by=?,
      reviewed_at=datetime('now') WHERE tournament_id=? AND event=? AND slot=?`).run(
      data.disposition, absent ? evidence : "", actor, tid,event,slotNumber);
    return getLedger(tid,event);
  }

  function addMatch(tid, event, data, actor) {
    const winnerSlot = Number(data.winner_slot), loserSlot = Number(data.loser_slot);
    const round = String(data.round || "").trim();
    const kind = String(data.kind || "");
    const evidence = String(data.evidence || "").trim().slice(0,400);
    if (!Number.isSafeInteger(winnerSlot) || !Number.isSafeInteger(loserSlot) || winnerSlot === loserSlot ||
      !ROUNDS.has(round) || !["played","walkover"].includes(kind) || !evidence) return error("対戦・回戦・根拠を確認してください");
    let winnerSets = null, loserSets = null;
    const hasWinnerSets = data.winner_sets !== "" && data.winner_sets != null;
    const hasLoserSets = data.loser_sets !== "" && data.loser_sets != null;
    if (hasWinnerSets !== hasLoserSets) return error("セット数は両方入力するか、両方空欄にしてください");
    if (hasWinnerSets) {
      winnerSets = Number(data.winner_sets); loserSets = Number(data.loser_sets);
      if (!Number.isSafeInteger(winnerSets) || !Number.isSafeInteger(loserSets) || winnerSets <= loserSets || loserSets < 0 || kind === "walkover") {
        return error("セット数は両方空欄、または勝者が多い整数で入力してください。不戦勝にセット数は付けられません");
      }
    }
    return sql.transaction(() => {
      const ledger = getLedger(tid,event);
      if (ledger.error) return ledger;
      if (ledger.issues.length) return error("台帳に矛盾があります。追加前に確認してください");
      const winner = ledger.slots.find(s => s.slot === winnerSlot);
      const loser = ledger.slots.find(s => s.slot === loserSlot);
      if (!winner || !loser) return error("出場枠が見つかりません");
      if (loser.result !== "要確認") return error("敗者は登録済み・欠場・優勝のいずれかです");
      if (winner.result === "欠場・取消") return error("欠場・取消の選手を勝者にできません");
      const pair = new Set([key(winner.name,winner.team),key(loser.name,loser.team)]);
      if (ledger.matches.some(m => pair.has(key(m.winner_name,m.winner_team)) && pair.has(key(m.loser_name,m.loser_team)))) return error("同じ対戦が登録済みです");
      if (ledger.matches.some(m => key(m.loser_name,m.loser_team) === key(winner.name,winner.team) && m.round_order < ROUNDS.get(round))) {
        return error("勝者が前の回戦で敗退しています");
      }
      if (ledger.matches.some(m => key(m.winner_name,m.winner_team) === key(loser.name,loser.team) && m.round_order > ROUNDS.get(round))) {
        return error("敗者が後の回戦で勝利しています");
      }
      const matchNo = sql.prepare("SELECT COALESCE(MAX(match_no),0)+1 no FROM matches WHERE tournament_id=? AND event=?").get(tid,event).no;
      const id = crypto.randomUUID();
      sql.prepare(`INSERT INTO matches(id,tournament_id,event,round,round_order,match_no,winner_id,loser_id,
        winner_name,loser_name,winner_team,loser_team,player1_id,player2_id,player1_name,player2_name,
        player1_team,player2_team,played_at,note,status,is_walkover,referee_required,result_source,
        review_state,review_note,review_by,public_player_history,winner_sets,loser_sets)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        id,tid,event,round,ROUNDS.get(round),matchNo,winner.player_id,loser.player_id,
        winner.name,loser.name,winner.team,loser.team,winner.player_id,loser.player_id,
        winner.name,loser.name,winner.team,loser.team,ledger.tournament.date,
        `運営確認: ${evidence}`,"completed",kind === "walkover" ? 1 : 0,0,
        "historical_manual","confirmed",evidence,actor,0,winnerSets || 0,loserSets || 0);
      return { id, ledger: getLedger(tid,event) };
    })();
  }

  function voidMatch(tid,event,id,actor) {
    return sql.transaction(() => {
      const match = sql.prepare("SELECT id,result_source,status FROM matches WHERE id=? AND tournament_id=? AND event=?").get(id,tid,event);
      if (!match || match.result_source !== "historical_manual" || match.status !== "completed") return error("この画面から取り消せる試合ではありません");
      sql.prepare("UPDATE matches SET status='void', public_player_history=0, review_state='void', review_by=?, review_at=datetime('now') WHERE id=?").run(actor,id);
      return getLedger(tid,event);
    })();
  }

  return { getLedger, seedRoster, setDisposition, addMatch, voidMatch, close: () => sql.close() };
}

module.exports = { createHistoricalReviewStore };
