"use strict";
(function () {
  const key = name => String(name || "").normalize("NFKC").replace(/\s/g, "").toLowerCase();
  function promote(division, rank, last) {
    if (!division || !rank) return 0;
    return Math.min(last, Math.max(1, division + (rank <= 2 ? -1 : rank === 3 ? 0 : 1)));
  }

  // 同名が複数ある場合や別ID同士では継続人数を推測しない。
  function overlap(team, old) {
    const count = (list, name) => list.filter(p => key(p.name) === key(name)).length;
    let linked = 0, similar = 0;
    for (const p of team.members) {
      if (p.id && old.members.some(q => q.id === p.id)) linked++;
      else if (count(team.members, p.name) === 1 && count(old.members, p.name) === 1 &&
        old.members.some(q => (!p.id || !q.id) && key(q.name) === key(p.name))) similar++;
    }
    return { linked, similar };
  }

  function suggest(teams, previous, last) {
    const lookup = t => key(t.previous || t.name);
    return teams.map(team => {
      const candidates = previous.filter(p => key(p.name) === lookup(team));
      const unique = candidates.length === 1 && teams.filter(t => lookup(t) === lookup(team)).length === 1;
      const old = unique ? candidates[0] : null;
      const proposal = old ? promote(old.division, old.rank, last) : 0;
      const continuity = old ? overlap(team, old) : { linked: 0, similar: 0 };
      const changed = old && old.members.length && continuity.linked + continuity.similar < team.members.length / 2;
      const issue = !old ? (candidates.length ? "前回名重複" : "新規・未照合") :
        !proposal ? "順位未確定" : changed ? "半数超が交代候補" : "";
      const sources = previous.map(p => ({ ...overlap(team, p), division: p.division }))
        .filter(p => p.division && p.linked >= 2).sort((a,b) => b.linked - a.linked);
      const reference = sources.length && sources[0].linked !== sources[1]?.linked ? sources[0].division : 0;
      return { ...team, ...continuity, issue, proposal, old, reference, at: proposal, reason: "" };
    });
  }
  const rules = { key, promote, suggest };
  if (typeof module !== "undefined") module.exports = rules;
  else window.KushiroRules = rules;
})();
