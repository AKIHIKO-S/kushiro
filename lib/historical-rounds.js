"use strict";

// 原本の照合キーは残し、紙面ごとのブロックを大会全体の種目・回戦へ読み替える。
// 選手1人の戦績だけではブロック数が分からないため、大会全体の台帳から判定する。
function historicalRoundView(sql, tid) {
  const rows = sql.prepare(`SELECT event,MAX(round_order) AS last_order,MAX(round='予備戦') AS has_opening FROM matches
    WHERE tournament_id=? AND result_source IN ('historical_pdf','historical_manual') GROUP BY event`).all(tid);
  if (sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='historical_review_slots'").get()) {
    rows.push(...sql.prepare("SELECT DISTINCT event FROM historical_review_slots WHERE tournament_id=?").all(tid));
  }
  if (sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='historical_review_candidates'").get()) {
    rows.push(...sql.prepare(`SELECT DISTINCT event,1 AS has_opening FROM historical_review_candidates
      WHERE tournament_id=? AND round='予備戦'`).all(tid));
  }
  const eventKey = event => String(event || "").normalize("NFKC").trim();
  const openingEvents = new Set(rows.filter(row=>row.has_opening).map(row=>eventKey(row.event)));
  const hasOpeningRound = event => openingEvents.has(eventKey(event));
  const numberedRound = /^(\d+)回戦$/u;
  const split = event => {
    const text = eventKey(event);
    const block = text.match(/^(.*?)\s*([A-D])ブロック$/u);
    if (block) return {base:block[1].trim(),block:block[2]};
    const shared = text.match(/^(.*?)\s*総合(?:戦|決勝)$/u);
    return {base:shared ? shared[1].trim() : text,block:"",shared:!!shared};
  };
  const groups = new Map();
  for (const row of rows) {
    const part=split(row.event);
    if (!groups.has(part.base)) groups.set(part.base,{blocks:new Set(),last:0});
    const group=groups.get(part.base);
    if (part.block) {
      group.blocks.add(part.block);
      group.last=Math.max(group.last,Number(row.last_order)||0);
    }
  }
  const remaining = new Map([["決勝",0],["準決勝",1],["準々決勝",2],["ベスト16",3],["ベスト32",4]]);
  const roundName = distance => ["決勝","準決勝","準々決勝"][distance] || `ベスト${2 ** (distance+1)}`;
  function eventInfo(event) {
    const part=split(event),group=groups.get(part.base);
    const letters=[...(group?.blocks || [])].sort().join("");
    const offset=letters==="AB" ? 1 : letters==="ABCD" ? 2 : 0;
    return {...part,offset,last:group?.last || 0,
      label:part.block ? `${part.base}（${part.block}ブロック）` : part.base};
  }
  function roundLabel(event, round) {
    const info=eventInfo(event),original=String(round || "");
    const local=original.normalize("NFKC").replace(/^(?:[A-D]ブロック|総合)(?=決勝$)/u,"");
    if (local==="予備戦") return "1回戦";
    // 同じ組み合わせ表の回戦だけを繰り上げ、準決勝・決勝の名称と原本上の順序は保つ。
    const numbered=local.match(numberedRound);
    if (numbered && hasOpeningRound(event)) return `${Number(numbered[1])+1}回戦`;
    if (info.block && info.offset && remaining.has(local)) return roundName(remaining.get(local)+info.offset);
    if (info.block && !info.offset && local==="決勝") return `${info.block}ブロック決勝`;
    return local;
  }
  function registration(m) {
    const info=eventInfo(m.event);
    if (!info.block && !info.shared && !hasOpeningRound(m.event) && m.round!=="予備戦") return null;
    const local=String(m.round || "").normalize("NFKC").replace(/^総合(?=決勝$)/u,"");
    // ブロックを勝ち抜いた対戦は、紙面内の最終回戦より後ろに並べる。
    const order=info.shared && info.offset && info.last && remaining.has(local)
      ? info.last+info.offset-remaining.get(local) : m.round_order;
    return {event:info.base,round:roundLabel(m.event,m.round),round_order:order};
  }
  function match(m) {
    if (!["historical_pdf","historical_manual"].includes(m.result_source) || m.source_round!==undefined) return m;
    const round=String(m.round || "").normalize("NFKC");
    const renumber=round==="予備戦" || (hasOpeningRound(m.event) && numberedRound.test(round));
    const official=m.historical_event && !renumber
      ? {event:m.historical_event,round:m.historical_round,round_order:m.historical_round_order}
      : registration(m);
    return official ? {...m,source_event:m.event,source_round:m.round,...official} : m;
  }
  return {eventInfo,roundLabel,hasOpeningRound,registration,match};
}

module.exports={historicalRoundView};
