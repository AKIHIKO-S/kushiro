// 過去大会の原本番号を訂正する。枠と試合・対戦候補の参照を一緒に動かし、別の選手に結果が移るのを防ぐ。
const crypto = require("node:crypto");

function correctHistoricalSlotNumbers(sql, store, tournamentId, event, data) {
  const from = data.from;
  const to = data.to;
  const valid = number => Number.isSafeInteger(number) && number >= 1 && number <= 2048;
  if (!valid(from) || !valid(to) || from === to) return {error:"変更前と変更後に異なる枠番号を指定してください"};

  return sql.transaction(() => {
    const ledger = store.getLedger(tournamentId,event);
    if (ledger.error) return ledger;
    const first = ledger.slots.find(slot=>slot.slot===from);
    const second = ledger.slots.find(slot=>slot.slot===to);
    if (!first) return {error:"変更前の出場枠が見つかりません"};
    const changes = [{from,to,name:first.name,partner:first.partner_name,team:first.team}];
    const mapping = new Map([[from,to]]);
    if (second) {
      changes.push({from:to,to:from,name:second.name,partner:second.partner_name,team:second.team});
      mapping.set(to,from);
    }
    const candidates = sql.prepare(`SELECT * FROM historical_review_candidates
      WHERE tournament_id=? AND event=? AND (slot_a IN (?,?) OR slot_b IN (?,?)) ORDER BY candidate_no`)
      .all(tournamentId,event,from,to,from,to);
    const matches = ledger.matches.filter(m=>mapping.has(m.winner_slot) || mapping.has(m.loser_slot));
    const token = crypto.createHash("sha256").update(JSON.stringify([tournamentId,event,first,second,candidates,matches])).digest("hex");
    const preview = {changes,candidates:candidates.length,matches:matches.length,token};
    if(data.preview===true)return preview;
    if(data.token!==token || data.attested!==true)return {error:"出場枠の変更内容をもう一度確認してください"};

    // 候補を参照する枠は元の行を維持したまま、一時番号を経由して移す。
    sql.pragma("defer_foreign_keys = ON");
    const move = sql.prepare("UPDATE historical_review_slots SET slot=? WHERE tournament_id=? AND event=? AND slot=?");
    move.run(-from,tournamentId,event,from);
    if (second) move.run(from,tournamentId,event,to);
    move.run(to,tournamentId,event,-from);
    const update = sql.prepare(`UPDATE historical_review_candidates SET slot_a=?,slot_b=?,source=?
      WHERE tournament_id=? AND event=? AND candidate_no=?`);
    const note = "枠番号を訂正しました。原本メモの旧番号との対応が不明な場合は要確認。";
    for (const candidate of candidates) {
      // 原本メモの文字を保ち、古い枠番号から勝者を自動判定しない。
      const source = candidate.source.startsWith(note) ? candidate.source : note + " " + candidate.source;
      update.run(mapping.get(candidate.slot_a) ?? candidate.slot_a,mapping.get(candidate.slot_b) ?? candidate.slot_b,
        source,tournamentId,event,candidate.candidate_no);
    }
    return {ledger:store.getLedger(tournamentId,event),changes};
  }).immediate();
}

module.exports={correctHistoricalSlotNumbers};
