// 確認済みの改姓だけを戦績に適用する。誤字の訂正や同姓同名の統合を旧姓と誤認しない。
"use strict";

const key = name => String(name || "").normalize("NFKC").replace(/\s+/gu, "");

function recordNames(sql, resolve) {
  const changes = new Map();
  const rows = sql.prepare(`SELECT survivor_id, survivor_before_json FROM player_merges
    WHERE undone_at = '' AND survivor_before_json LIKE '%surname_change%' ORDER BY rowid DESC`).all();
  for (const row of rows) {
    let change;
    try { change = JSON.parse(row.survivor_before_json).identity_change; }
    catch { continue; }
    if (change?.kind !== "surname_change" || !change.old_name || !change.new_name) continue;
    const id = resolve(row.survivor_id);
    if (!changes.has(id)) changes.set(id, []);
    changes.get(id).push(change);
  }

  // 改姓日を境に古い氏名へ遡る。日付不明の場合は記録に残る氏名と一致する場合だけ採用する。
  function at(id, date, recorded) {
    const history = changes.get(id);
    if (!history) return null;
    const day = String(date || "").slice(0, 10);
    let name = history[0].new_name;
    for (const change of history) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !change.changed_on) {
        const old = history.find(c => key(recorded) === key(c.old_name));
        return old ? { name: old.old_name, former: true } : null;
      }
      if (day >= change.changed_on) break;
      name = change.old_name;
    }
    return { name, former: name !== history[0].new_name };
  }

  function match(m) {
    const display = {};
    for (const side of ["winner", "loser"]) {
      const raw = m[side + "_name"] || "";
      const peer = m[side + "_partner_name"] || "";
      const date = m.tournament_date || m.played_at;
      const parts = raw.split(/\s*[・/／]\s*/u);
      const main = at(m[side + "_id"], date, parts[0]);
      const partner = at(m[side + "_partner_id"], date, peer || parts[1]);
      if (!main && !partner) continue;
      const first = main?.name || m[side + "_display_main_name"] || parts[0];
      const second = partner?.name || m[side + "_display_partner_name"] || peer || parts[1];
      display[side + "_display_main_name"] = first;
      display[side + "_display_partner_name"] = second;
      display[side + "_display_name"] = [first, second].filter(Boolean).join("・");
      if (main?.former) display[side + "_former_name"] = first;
      if (partner?.former) display[side + "_partner_former_name"] = second;
    }
    return { ...m, ...display };
  }
  return { at, match, size: changes.size };
}

module.exports = { recordNames };
