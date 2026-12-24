// 過去結果を表示する際に、原本に残っている氏名・所属と、照合済み選手の表記を必要な箇所で読み分ける。
"use strict";

const {schoolName:knownSchool} = require("./historical-affiliation");
const {isMiddleSchoolEntry} = require("./entry-player-link");

const historical = m => ["historical_manual","historical_pdf"].includes(m.result_source);
const individual = m => !/(?:団体|総当たり|リーグ戦)/u.test(m.event) && !/(?:予選リーグ|決勝リーグ|総当たり|リーグ第)/u.test(m.round);
const joinTeams = teams => [...new Set(teams.filter(Boolean))].join(" / ");
const hasHistoricalTeam = raw => !!raw?.trim() && !/^(?:所属\s*)?(?:要確認|確認中|不明|未定|未記載)(?:$|[（(])/u.test(raw.trim());

function createHistoricalIdentityDisplay(sql) {
  const tournament = sql.prepare("SELECT name,event_config FROM tournaments WHERE id=?");
  const schoolNames = sql.prepare(`SELECT name AS team FROM registered_teams WHERE active=1 AND name LIKE '%中学校'
    UNION SELECT team FROM players WHERE merged_into IS NULL AND team LIKE '%中学校'
    UNION SELECT team FROM affiliations WHERE team LIKE '%中学校'`);
  const teamKey = value => String(value || "").normalize("NFKC").replace(/\s+/gu,"");
  const schoolName = value => /.+中学校$/u.test(teamKey(value));
  function schoolAliases(fullName) {
    const stem = teamKey(fullName).slice(0,-3);
    return [stem, stem+"中", stem+"中学"];
  }
  const player = sql.prepare("SELECT name FROM players WHERE id=? AND merged_into IS NULL");
  const affiliations = sql.prepare(`SELECT team FROM affiliations WHERE player_id=?
    AND (COALESCE(start_date,'')='' OR start_date<=?) AND (COALESCE(end_date,'')='' OR end_date>?)
    ORDER BY rowid`);
  return function forRequest() {
    const names = new Map(), teams = new Map(), tournaments = new Map();
    let schoolCatalog;
    function middleSchool(tid,event) {
      if (!tid || !event) return false;
      if (!tournaments.has(tid)) {
        const t = tournament.get(tid);
        let events = [];
        try {
          const list = JSON.parse(t?.event_config || "[]");
          if (Array.isArray(list)) events = list;
        } catch {}
        tournaments.set(tid,{t,events});
      }
      const {t,events} = tournaments.get(tid);
      return !!t && isMiddleSchoolEntry(t,event,events.find(e=>e?.name===event));
    }
    function canonicalSchool(raw,id,date) {
      if (!raw || schoolName(raw)) return raw;
      const k = teamKey(raw);
      if (!schoolCatalog) {
        schoolCatalog = new Map();
        for (const {team} of schoolNames.all()) {
          if (!schoolName(team)) continue;
          for (const alias of schoolAliases(team)) {
            const choices = schoolCatalog.get(alias) || new Map();
            choices.set(teamKey(team),team.trim());
            schoolCatalog.set(alias,choices);
          }
        }
      }
      const choices = schoolCatalog.get(k);
      if (!choices) return raw;
      const dated = teamAt(id,date).split(" / ").filter(t => schoolName(t) && schoolAliases(t).includes(k));
      if (dated.length === 1) return dated[0];
      return choices.size === 1 ? choices.values().next().value : raw;
    }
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
    const team = (id,raw,date,middle) => {
      const value = hasHistoricalTeam(raw) ? raw : teamAt(id,date) || raw || "";
      return joinTeams(value.split(/\s+\/\s+/u).map(t=>{
        const school=knownSchool(t);
        if (school && (middle && school.endsWith("中学校") ||
            teamAt(id,date).split(" / ").some(a=>knownSchool(a)===school))) return school;
        return middle ? canonicalSchool(t,id,date) : t;
      }));
    };
    function slot(s,date) {
      const middle = middleSchool(s.tournament_id,s.event);
      const first=name(s.player_id) || s.name;
      const partner=name(s.partner_player_id) || s.partner_name;
      return {
        display_main_name:first,display_partner_name:partner,
        display_name: [first,partner].filter(Boolean).join("・"),
        display_team: joinTeams([team(s.player_id,s.team,date,middle),team(s.partner_player_id,s.partner_team,date,middle)]),
      };
    }
    function match(m,date,tid=m.tournament_id) {
      if (!historical(m) || !individual(m)) return {};
      const out = {};
      const middle = middleSchool(tid,m.event);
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
          ? joinTeams([team(id,pairTeams[0],date,middle),team(pid,pairTeams[1],date,middle)])
          : hasHistoricalTeam(rawTeam) ? team(id,rawTeam,date,middle) : joinTeams([team(id,"",date,middle),team(pid,"",date,middle)]) || rawTeam;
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
