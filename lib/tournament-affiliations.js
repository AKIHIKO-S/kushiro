"use strict";

const { schoolName, teamKey } = require("./historical-affiliation");

// 原本と照合済みIDから導く。日付は在籍期間ではなく出場所属を確認できた日。
// ビューを使い、照合訂正・統合取り消し後に古いIDへ履歴を残さない。
function evidenceSql({ verifiedTeams = true } = {}) {
  const slotTeam = name => verifiedTeams ? `COALESCE(NULLIF(verified_${name},''),${name})` : name;
  const excluded = column => ["団体", "リーグ", "総当たり"].map(s => `instr(${column},'${s}')=0`).join(" AND ");
  const doubles = ["ダブルス","ミックス","混合複","複の部"].map(s => `instr(m.event,'${s}')>0`).join(" OR ");
  const slots = [
    ["player_id","team","1=1"],
    ["partner_player_id","partner_team","trim(partner_name)<>''"],
  ].map(([id,team,when]) => `SELECT ${id} AS player_id, tournament_id, event, ${slotTeam(team)} AS team, 0 AS priority
    FROM historical_review_slots WHERE disposition<>'absent' AND ${when} AND ${excluded("event")} AND ${id} IS NOT NULL`);
  const matches = ["winner","loser"].flatMap(side => {
    const id = `m.${side}_id`, peer = `m.historical_${side}_partner_id`, team = `m.${side}_team`;
    const a = `substr(${team},1,instr(${team},' / ')-1)`, b = `substr(${team},instr(${team},' / ')+3)`;
    const eligible = `m.result_source IN ('historical_pdf','historical_manual')
      AND m.status='completed' AND COALESCE(m.review_state,'') IN ('','confirmed','resolved')
      AND NOT COALESCE(m.is_walkover,0) AND ${excluded("m.event")} AND ${excluded("m.round")}`;
    const separate = `instr(${team},' / ')>0 AND instr(${b},' / ')=0 AND ${peer} IS NOT NULL AND ${peer}<>${id}`;
    return [
      `SELECT ${id},m.tournament_id,m.event,CASE WHEN ${separate} THEN ${a} ELSE ${team} END,1
        FROM matches m WHERE ${eligible} AND ${id} IS NOT NULL
        AND ((${peer} IS NULL AND trim(COALESCE(m.historical_${side}_partner_name,''))='' AND NOT (${doubles})) OR (${separate}))`,
      `SELECT ${peer},m.tournament_id,m.event,${b},1 FROM matches m WHERE ${eligible} AND (${separate})`,
    ];
  });
  const playedEntrants = [["player_id","team"],["partner_player_id","partner_team"]].map(([id,team]) =>
    `SELECT e.${id},e.tournament_id,e.event,e.${team},0 FROM played JOIN entrants e ON e.id=played.entrant_id
      WHERE e.${id} IS NOT NULL AND e.status='confirmed' AND ${excluded("e.event")}`);

  return `WITH played AS (
      SELECT player1_entrant_id AS entrant_id FROM matches WHERE status='completed'
        AND NOT COALESCE(is_walkover,0) AND player1_entrant_id<>''
      UNION
      SELECT player2_entrant_id FROM matches WHERE status='completed'
        AND NOT COALESCE(is_walkover,0) AND player2_entrant_id<>''
    )
    SELECT DISTINCT a.player_id,a.tournament_id,substr(t.date,1,10) AS day,t.name AS tournament_name,
      a.event,a.team,a.priority
    FROM (${[...slots,...matches,...playedEntrants].join(" UNION ALL ")}) a
    JOIN tournaments t ON t.id=a.tournament_id
    JOIN players p ON p.id=a.player_id AND p.merged_into IS NULL
    WHERE COALESCE(t.status,'')<>'cancelled' AND trim(COALESCE(a.team,''))<>''
      AND substr(t.date,1,10)=date(substr(t.date,1,10),'+0 days')`;
}

function observedByPlayer(rows) {
  const byPlayer = new Map(), priorityByEvent = new Map();
  for (const row of rows) {
    const raw = row.team.trim();
    const scope = /中学|中体連|高校|高体連|小学/u.test(row.event) ? row.event : row.tournament_name;
    if (!teamKey(raw) || raw.length > 120) continue;
    const name = schoolName(raw,scope) || raw;
    const key = JSON.stringify([row.player_id,row.tournament_id,row.event]);
    const entry = priorityByEvent.get(key);
    if (entry && entry.priority < row.priority) continue;
    if (!entry || entry.priority > row.priority) priorityByEvent.set(key,{priority:row.priority,rows:[]});
    priorityByEvent.get(key).rows.push({...row,team:name});
  }
  for (const {rows:entries} of priorityByEvent.values()) for (const row of entries) {
    if (!byPlayer.has(row.player_id)) byPlayer.set(row.player_id,new Map());
    const key = JSON.stringify([row.tournament_id,teamKey(row.team)]);
    const player = byPlayer.get(row.player_id);
    if (!player.has(key)) player.set(key,{date:row.day,team:row.team,tournament_id:row.tournament_id,tournament_name:row.tournament_name});
  }
  return new Map([...byPlayer].map(([id,history])=>[id,[...history.values()].sort((a,b)=>
    b.date.localeCompare(a.date) || a.tournament_id.localeCompare(b.tournament_id) || a.team.localeCompare(b.team,"ja"))]));
}

function preferredTeam(history, registeredTeam) {
  const first = history[0];
  if (!first) return {};
  const teams = new Map(history.filter(a=>a.date===first.date).map(a=>[teamKey(a.team),a.team]));
  const team = teams.size === 1 ? teams.values().next().value : teams.get(teamKey(registeredTeam));
  return {latest_tournament_team_date:first.date, ...(team ? {display_team:team} : {}), latest_tournament_team_conflict:teams.size>1};
}

function tournamentAffiliations(sql) {
  sql.exec(`CREATE VIEW IF NOT EXISTS player_tournament_affiliations AS ${evidenceSql()}`);
  const list = sql.prepare("SELECT * FROM player_tournament_affiliations WHERE day<=?");
  const one = sql.prepare("SELECT * FROM player_tournament_affiliations WHERE day<=? AND player_id=?");
  const some = sql.prepare("SELECT * FROM player_tournament_affiliations WHERE day<=? AND player_id IN (SELECT value FROM json_each(?))");
  return {
    all: day => observedByPlayer(list.all(day)),
    forPlayer: (id,day) => observedByPlayer(one.all(day,id)).get(id) || [],
    forPlayers: (ids,day) => ids.length ? observedByPlayer(some.all(day,JSON.stringify(ids))) : new Map(),
  };
}

module.exports = { evidenceSql, observedByPlayer, preferredTeam, tournamentAffiliations };
