"use strict";

// 台割の候補表示と確定時の照合を同じ索引で行う。IDがある者同士は所属が変わってもIDだけで判定する。
module.exports = function operationIndex(matches, entrants, priority, members, desk, reserve = false) {
  const ids = new Map(), names = new Map(), players = new Map(), sides = new Map();
  const norm = v => String(v || "").normalize("NFKC").replace(/\s+/g, "");
  function index(map, key, row) {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  function people(m) {
    if (sides.has(m)) return sides.get(m);
    const list = [];
    function add(slot, id, name, team, surname) {
      if (!name || name === "BYE") return;
      const full = norm(name), family = norm(surname || name.trim().split(/\s/)[0]);
      const key = norm(team) + "|" + family;
      list.push({ slot, id, name, team, full, family, key });
    }
    for (const slot of ["player1", "player2"]) {
      const e = entrants.get(m[slot + "_entrant_id"]);
      const team = e?.team || m[slot + "_team"] || "";
      const group = members(e);
      if (group.length) {
        for (const name of group) add(slot, null, name, team);
      } else {
        add(slot, m[slot + "_id"] || e?.player_id, e?.name || m[slot + "_name"], team, e?.surname);
        if (e) add(slot + "_partner", e.partner_player_id, e.partner_name || e.partner_surname, e.partner_team || team, e.partner_surname);
      }
    }
    sides.set(m, list);
    return list;
  }
  // 敗者がペアなら2人とも次の試合を担当する。相方の別種目も個人ごとに止める。
  const duties = [], latest = new Map(), occupied = new Set();
  const samePerson = (a,b) => a.id && b.id ? a.id===b.id : !!a.name && norm(a.name)===norm(b.name);
  function losingSide(m) {
    if (!m || m.is_walkover || !m.loser_name || m.loser_name==="BYE" || /団体|チーム/.test(m.event)) return [];
    const slots=["player1","player2"].filter(k=>m.loser_id ? m[k+"_id"]===m.loser_id : m[k+"_name"]===m.loser_name);
    if (slots.length!==1) return [];
    return people(m).filter(p=>p.slot.startsWith(slots[0])).map(p=>({id:p.id||null,name:p.name,team:p.team}));
  }
  for (const m of matches) {
    if (m.status==="on_table") {
      occupied.add(m.table_no);
      for (const n of (m.extra_tables||"").split(",")) if (n) occupied.add(+n);
    }
    if ((m.referee_id || m.referee_name) && ["pending","on_table"].includes(m.status))
      duties.push({m,id:m.referee_id,name:m.referee_name});
    if ((m.referee_partner_id || m.referee_partner_name) && ["pending","on_table"].includes(m.status))
      duties.push({m,id:m.referee_partner_id,name:m.referee_partner_name});
    if (m.status==="completed" && m.table_no>0 && m.referee_turn>0 &&
        (!latest.has(m.table_no) || m.referee_turn>latest.get(m.table_no).referee_turn)) latest.set(m.table_no,m);
  }
  const nextRefs = new Map();
  if (reserve) for (const [table,m] of latest) {
    if (occupied.has(table) || !m.next_referee) continue;
    const candidates=losingSide(m);
    if (!candidates.length) continue;
    nextRefs.set(table,{source:m.id,table,candidates});
    for (const person of candidates) duties.push({m,...person,waiting:true});
  }
  function dutyOf(p,exceptId) {
    return duties.find(d=>d.m.id!==exceptId && samePerson(d,p));
  }
  function refereeError(m,p,sourceId) {
    if (m && people(m).some(x=>samePerson(x,p))) return "出場選手は同じ試合の審判にできません";
    const duty=duties.find(d=>d.m.id!==m?.id && d.m.id!==sourceId && samePerson(d,p));
    if (duty) return (duty.m.table_no ? duty.m.table_no+"番台で" : "他の試合で")+"審判を担当しています";
    const live=matches.find(x=>x.status==="on_table" && x.id!==m?.id && people(x).some(y=>samePerson(y,p)));
    return live ? live.table_no+"番台で試合中です" : "";
  }
  const weights = { on_table: 4, pending: 3, waiting: 2, completed: 1 };
  for (const m of matches) {
    if (!weights[m.status] || (!desk && m.status === "completed")) continue;
    for (const p of people(m)) {
      if (m.status !== "completed") {
        const item = { p, m };
        index(ids, p.id, item);
        index(names, p.key, item);
      }
      if (!desk) continue;
      // 未照合では同姓別人の戦績を混ぜない。大会内の同じ出場枠だけを束ねる。
      const base = p.slot.split("_")[0];
      const k = p.id || [m[base + "_entrant_id"] || m.id, p.slot.endsWith("_partner"), p.full, p.team].join("|");
      if (!players.has(k)) players.set(k, { name: p.name, team: p.team, linked: !!p.id, events: Object.create(null) });
      const ev = players.get(k).events, prev = ev[m.event];
      if (prev && (weights[prev.status] > weights[m.status] ||
          (prev.status === m.status && prev.r >= (m.bracket_round || m.round_order)))) continue;
      ev[m.event] = { status: m.status, round: m.round, r: m.bracket_round || m.round_order, table: m.table_no,
        match: m.id, number: m[base + "_bracket_number"] || 0 };
    }
  }
  function blocks(match, soft = true) {
    const out = [];
    for (const player of people(match)) {
      const hits = [...(ids.get(player.id) || [])];
      const duty = dutyOf(player,match.id);
      if (duty) hits.unshift({m:duty.m,ref:true,waiting:duty.waiting});
      for (const row of names.get(player.key) || []) {
        const other = row.p;
        if ((player.id && other.id) || (player.full !== other.full && player.family !== player.full && other.family !== other.full)) continue;
        hits.push(row);
      }
      const seen = new Set();
      for (const {m, ref, waiting} of hits) {
        if (m.id === match.id || seen.has(m.id)) continue;
        const type = ref ? "referee" : m.status === "on_table" ? "playing" : "priority";
        if (type === "priority" && (!soft || priority(m.event) >= priority(match.event))) continue;
        seen.add(m.id);
        const reason = ref ? "referee" : type === "playing" ? "active" : "surviving";
        const label = [m.table_no ? m.table_no + "番台" : "", waiting ? "" : m.event, waiting ? "" : m.round, waiting ? "次の審判待機" : ref ? "審判担当" : type === "playing" ? "試合中" : "勝ち上がり中"].filter(Boolean).join(" ");
        out.push({ slot: player.slot, player_name: player.name, type, label, locked_by_label: label,
          locked_by_match: m.id, locked_by_table: m.table_no, priority_event: m.event, priority_reason: reason,
          lock_info: { event: m.event, reason, label } });
      }
    }
    return out.sort((a,b) => (a.type === "priority") - (b.type === "priority"));
  }
  if (desk) for (const [id,p] of players) {
    const d=dutyOf({id:p.linked?id:null,name:p.name});
    if (d) p.referee={table:d.m.table_no,waiting:!!d.waiting,match:d.m.id};
  }
  return { blocks, players: [...players.values()], people, nextRefs, refereeError, dutyOf };
};
