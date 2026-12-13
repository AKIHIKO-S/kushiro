"use strict";

const historical = m => ["historical_manual","historical_pdf"].includes(m.result_source);
const individual = m => !/(?:団体|総当たり|リーグ戦)/u.test(m.event) && !/(?:予選リーグ|決勝リーグ|総当たり|リーグ第)/u.test(m.round);
const joinTeams = teams => [...new Set(teams.filter(Boolean))].join(" / ");
const hasHistoricalTeam = raw => !!raw?.trim() && !/^(?:所属\s*)?(?:要確認|確認中|不明|未定|未記載)(?:$|[（(])/u.test(raw.trim());

function createHistoricalIdentityDisplay(sql) {
  const player = sql.prepare("SELECT name FROM players WHERE id=? AND merged_into IS NULL");
  const affiliations = sql.prepare(`SELECT team FROM affiliations WHERE player_id=?
    AND (COALESCE(start_date,'')='' OR start_date<=?) AND (COALESCE(end_date,'')='' OR end_date>?)
    ORDER BY rowid`);
  return function forRequest() {
    const names = new Map(), teams = new Map();
    const name = id => {
      if (!id) return "";
      if (!names.has(id)) names.set(id,player.get(id)?.name || "");
      return names.get(id);
    };
    const teamAt = (id,date) => {
      const day = String(date || "").slice(0,10);
      if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return "";
      const key = id+":"+day;
      if (!teams.has(key)) teams.set(key,joinTeams(affiliations.all(id,day,day).map(a=>a.team.trim())));
      return teams.get(key);
    };
    const team = (id,raw,date) => hasHistoricalTeam(raw) ? raw : teamAt(id,date) || raw || "";
    function slot(s,date) {
      return {
        display_name: [name(s.player_id) || s.name,name(s.partner_player_id) || s.partner_name].filter(Boolean).join("・"),
        display_team: joinTeams([team(s.player_id,s.team,date),team(s.partner_player_id,s.partner_team,date)]),
      };
    }
    function match(m,date) {
      if (!historical(m) || !individual(m)) return {};
      const out = {};
      for (const side of ["winner","loser"]) {
        const raw = m[side+"_name"] || "";
        const id = m[side+"_id"];
        const pid = m["historical_"+side+"_partner_id"] || m[side+"_partner_id"];
        const rawPeer = m["historical_"+side+"_partner_name"] || m[side+"_partner_name"] || "";
        const current = name(id), currentPeer = name(pid);
        const unresolvedPair = !rawPeer && raw.match(/^氏名要確認(?:[（(]枠\s*\d+[）)])?\s*[・/／]\s*(.+)$/u);
        const peer = currentPeer || rawPeer || (unresolvedPair ? unresolvedPair[1] : "");
        const suffix = rawPeer && ["・"," / ","／"].map(sep=>sep+rawPeer).find(end=>raw.endsWith(end));
        const printed = suffix ? raw.slice(0,-suffix.length) : raw;
        // 旧取込で相方を分離できないときは連結名を失わない。
        const legacyPair = !rawPeer && !(current && (currentPeer || unresolvedPair)) && /[・/／]/u.test(raw) &&
          (pid || /ダブルス|混合複|ミックス|複(?:の部|$)/u.test(m.event));
        const main = legacyPair ? raw : current || printed;
        const group = legacyPair ? raw : [main,peer].filter(Boolean).join("・");
        const rawTeam = m[side+"_team"] || "";
        const pairTeams = rawTeam.split(" / ");
        const displayTeam = pairTeams.length===2 && pid
          ? joinTeams([team(id,pairTeams[0],date),team(pid,pairTeams[1],date)])
          : hasHistoricalTeam(rawTeam) ? rawTeam : joinTeams([teamAt(id,date),teamAt(pid,date)]) || rawTeam;
        Object.assign(out,{
          [side+"_display_main_name"]:main,
          [side+"_display_partner_name"]:legacyPair ? "" : peer,
          [side+"_display_name"]:group,
          [side+"_display_team"]:displayTeam,
        });
      }
      return out;
    }
    return {slot,match};
  };
}

module.exports = {createHistoricalIdentityDisplay,hasHistoricalTeam};
