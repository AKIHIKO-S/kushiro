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
  function inspect(teams,last) {
    const ids=new Map(), names=new Map(), counts=new Map();
    for (const t of teams) {
      counts.set(t.at,(counts.get(t.at)||0)+1);
      for (const p of t.members) {
        if (p.id) ids.set(p.id,(ids.get(p.id)||0)+1);
        const name=key(p.name);
        if (name) names.set(name,(names.get(name)||0)+1);
      }
    }
    // 同一名義の末尾の英字だけを団体内の順序の目安とする。
    const family=t=>key(t.name).match(/^(.+?)[.・-]?([a-z])$/);
    return teams.map(t=>{
      const errors=[], warnings=[];
      const label=family(t);
      if(label && t.at){
        const peers=teams.filter(u=>u!==t && u.at && family(u)?.[1]===label[1]);
        if(peers.some(u=>u.at===t.at))warnings.push("同団体が同じ部");
        if(peers.some(u=>(u.at-t.at)*family(u)[2].localeCompare(label[2])<0))warnings.push("団体内の順序を確認");
      }
      if(t.reason?.startsWith("変更前："))warnings.push("配置理由を確認");
      if (!t.at || t.at>last) errors.push("未配置");
      if (t.members.length<4 || t.members.length>6) errors.push("登録は4〜6名");
      if (teams.some(u=>u!==t && key(u.name)===key(t.name))) errors.push("同名チーム");
      if (t.members.some(m=>m.id && ids.get(m.id)>1)) errors.push("選手ID重複");
      else if (t.members.some(m=>names.get(key(m.name))>1)) warnings.push("同姓同名を確認");
      if (t.at && counts.get(t.at)>6) errors.push("7チーム以上");
      if (t.at && counts.get(t.at)===1) errors.push("部内1チーム");
      if (t.at && t.at!==t.proposal && !t.reason?.trim()) errors.push("変更理由が必要");
      if (t.issue) warnings.push(t.issue);
      if (t.wish && t.wish!==t.at) warnings.push("希望"+t.wish+"部と相違");
      if (t.note) warnings.push("申告あり");
      if (t.old && t.at && Math.abs(t.old.division-t.at)>=2) warnings.push("2部以上の変動");
      if (t.at && counts.get(t.at)===6) warnings.push("6チーム編成");
      return {id:t.id,errors,warnings};
    });
  }
  function automatic(teams,previous) {
    // 受付開始直後に、下位部のチームまで1部扱いになるのを防ぐ。
    const last=Math.max(1,Math.ceil(teams.length/5),...previous.map(t=>t.division||0));
    const rows=suggest(teams,previous,last);
    return {last,rows:rows.map(({id,at})=>({id,at})),alerts:inspect(rows,last)};
  }
  const rules = { key, promote, suggest, inspect, automatic };
  if (typeof module !== "undefined") module.exports = rules;
  else window.KushiroRules = rules;
})();
