"use strict";

function filterPlayerMatchRecords(matches, query) {
  const normalize = typeof module === "undefined" ? normalizePlayerSearch : require("./player-search");
  const term = normalize(query);
  if (!term) return matches;
  return matches.filter(m => [m.tournament_label, m.event, m.round, m.winner_name, m.loser_name,
    m.winner_partner_name, m.loser_partner_name, m.opp_team].some(value => normalize(value).includes(term)));
}

function describePlayerMatch(playerId, m) {
  const won = m.winner_id === playerId || m.winner_partner_id === playerId;
  const walkover = !!m.is_walkover;
  const opponentMain = won ? (m.loser_main_name || m.loser_name) : (m.winner_main_name || m.winner_name);
  const opponentPartner = won ? m.loser_partner_name : m.winner_partner_name;
  const partner = won
    ? (m.winner_id === playerId ? m.winner_partner_name : m.winner_main_name)
    : (m.loser_id === playerId ? m.loser_partner_name : m.loser_main_name);
  const hasScore = !walkover && (m.winner_sets || 0) > (m.loser_sets || 0);
  return {
    won, walkover, partner,
    result: walkover ? (won ? "不戦勝" : "棄権") : (won ? "勝" : "敗"),
    score: hasScore ? (won ? [m.winner_sets, m.loser_sets] : [m.loser_sets, m.winner_sets]) : null,
    opponent: [opponentMain || "不明", opponentPartner].filter(Boolean).join("・"),
    opponentTeam: m.opp_team || (won ? m.loser_team : m.winner_team) || "所属不明",
  };
}

if (typeof module !== "undefined") module.exports = { filterPlayerMatchRecords, describePlayerMatch };
