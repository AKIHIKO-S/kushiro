"use strict";

// 審判の待機を長引かせないよう、その台の次戦終了で拘束が解ける対戦の多い順に使う。
// 種目優先順位は既存の呼出順を維持する。待機中の2人が同じ対戦に出ていても1件。
module.exports = function planCall(tables, callable, standby) {
  const free = tables.filter(t => !t.match).map(t => t.table_no);
  if (!free.length || !callable.length) return null;
  const duties = new Map(standby.map(d => [d.table, d]));
  const waits = new Map();
  const waiting = b => b.type === "referee" && duties.has(b.locked_by_table) &&
    duties.get(b.locked_by_table).source === b.locked_by_match;
  for (const m of callable) {
    const affected = new Set(m.blocks.filter(waiting).map(b => b.locked_by_table));
    for (const no of affected) waits.set(no, (waits.get(no) || 0) + 1);
  }
  const score = no => duties.has(no) ? waits.get(no) || 0 : -1;
  free.sort((a,b) => score(b) - score(a) || a - b);
  const empty = free.find(no => !duties.has(no));
  const assigned = m => m.referee_required === 0 || m.referee_id || m.referee_name;
  for (const m of callable) {
    if (m.is_blocked || m.pending_result) continue;
    const table = assigned(m) ? empty : free[0];
    if (table) return { table, match: m.id, held: waits.get(table) || 0, empty };
  }
  // 進行中なら終了を待つ。全台が空いた時だけ、解除台数が最少の1試合を本部に提示する。
  if (free.length !== tables.length || !standby.length) return null;
  let best = null;
  for (const m of callable) {
    if (m.pending_result || !m.blocks.every(waiting)) continue;
    const release = [...new Set(m.blocks.map(b => b.locked_by_table))].sort((a,b) => a - b);
    if (!release.length && assigned(m) && !empty) release.push(free[0]);
    if (!release.length || (best && best.release.length <= release.length)) continue;
    best = { match: m.id, release };
  }
  return best;
};
