"use strict";

// 台割の候補表示と確定時の照合を同じ索引で行う。IDがある者同士は所属が変わってもIDだけで判定する。
module.exports = function operationIndex(matches, entrants, priority, members, desk) {
  const ids = new Map(), names = new Map(), players = new Map(), sides = new Map();
  const norm = v => String(v || "").normalize("NFKC").replace(/\s+/g, "");
  function index(map, key, row) {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  function people(m) {
    if (sides.has(m.id)) return sides.get(m.id);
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
    sides.set(m.id, list);
    return list;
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
    if (m.referee_id && ["pending","on_table"].includes(m.status)) index(ids, m.referee_id, { m, ref: true });
  }
  function blocks(match, soft = true) {
    const out = [];
    for (const player of people(match)) {
      const hits = [...(ids.get(player.id) || [])];
      for (const row of names.get(player.key) || []) {
        const other = row.p;
        if ((player.id && other.id) || (player.full !== other.full && player.family !== player.full && other.family !== other.full)) continue;
        hits.push(row);
      }
      const seen = new Set();
      for (const {m, ref} of hits) {
        if (m.id === match.id || seen.has(m.id)) continue;
        const type = ref ? "referee" : m.status === "on_table" ? "playing" : "priority";
        if (type === "priority" && (!soft || priority(m.event) >= priority(match.event))) continue;
        seen.add(m.id);
        const reason = ref ? "referee" : type === "playing" ? "active" : "surviving";
        const label = [m.table_no ? m.table_no + "番台" : "", m.event, m.round, ref ? "審判担当" : type === "playing" ? "試合中" : "勝ち上がり中"].filter(Boolean).join(" ");
        out.push({ slot: player.slot, player_name: player.name, type, label, locked_by_label: label,
          locked_by_match: m.id, locked_by_table: m.table_no, priority_event: m.event, priority_reason: reason,
          lock_info: { event: m.event, reason, label } });
      }
    }
    return out.sort((a,b) => (a.type === "priority") - (b.type === "priority"));
  }
  return { blocks, players: [...players.values()], people };
};
