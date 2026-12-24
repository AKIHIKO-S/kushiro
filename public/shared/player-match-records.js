// 選手の過去戦績を絞り込む共通処理。画面と出力で大会・種目・対戦相手を同じ条件で探せるようにする。
"use strict";

function playerMatchReportTitle(name) {
  const safe = String(name || "").replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, " ").replace(/\s+/g," ").trim();
  return (safe || "選手") + " 個人明細";
}

function filterPlayerMatchRecords(matches, query) {
  const normalize = typeof module === "undefined" ? normalizePlayerSearch : require("./player-search");
  const term = normalize(query);
  if (!term) return matches;
  return matches.filter(m => [m.tournament_label, m.event, m.round,
    m.winner_display_name ?? m.winner_name, m.loser_display_name ?? m.loser_name,
    m.winner_display_partner_name ?? m.winner_partner_name, m.loser_display_partner_name ?? m.loser_partner_name,
    m.winner_display_team, m.loser_display_team, m.opp_team].some(value => normalize(value).includes(term)));
}

// 期間をまたいでも同じ選手IDで集計し、その期間に使った氏名だけを併記する。
function recordNameForPeriod(current, formerNames) {
  const names = [...new Set(formerNames.filter(Boolean))];
  if (!names.length) return current;
  if (formerNames.some(name => !name)) names.push(current);
  return names.join("／");
}

function describePlayerMatch(playerId, m) {
  const won = m.winner_id === playerId || m.winner_partner_id === playerId;
  const walkover = !!m.is_walkover;
  const opponentMain = won ? (m.loser_main_name || m.loser_name) : (m.winner_main_name || m.winner_name);
  const opponentPartner = won ? m.loser_partner_name : m.winner_partner_name;
  const own = won ? "winner" : "loser", other = won ? "loser" : "winner";
  const partner = m[own+"_id"] === playerId
    ? m[own+"_display_partner_name"] ?? m[own+"_partner_name"]
    : m[own+"_display_main_name"] ?? m[own+"_main_name"];
  const hasScore = !walkover && (m.winner_sets || 0) > (m.loser_sets || 0);
  return {
    won, walkover, partner,
    formerName: m[own + (m[own+"_id"] === playerId ? "_former_name" : "_partner_former_name")],
    opponentFormerNames: {
      [m[other+"_id"]]: m[other+"_former_name"],
      [m[other+"_partner_id"]]: m[other+"_partner_former_name"],
    },
    result: walkover ? (won ? "不戦勝" : "棄権") : (won ? "勝" : "敗"),
    score: hasScore ? (won ? [m.winner_sets, m.loser_sets] : [m.loser_sets, m.winner_sets]) : null,
    opponent: m[other+"_display_name"] || [opponentMain || "不明", opponentPartner].filter(Boolean).join("・"),
    opponentTeam: m[other+"_display_team"] || m.opp_team || m[other+"_team"] || "所属不明",
  };
}

if (typeof module !== "undefined") module.exports = { filterPlayerMatchRecords, describePlayerMatch, playerMatchReportTitle, recordNameForPeriod };
