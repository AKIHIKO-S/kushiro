"use strict";

// 大会前の確定表を、選手名や個人IDを出力せず原本番号で再点検する。
// 対戦位置はデータ上0始まり、紙と照合する表示は1始まり。
function checkOriginalDraw(data) {
  if (!Array.isArray(data?.matches) || !data.matches.length) return { error: "決勝までの対戦表が必要です" };
  const grid = new Map(), ids = new Set(), numbers = new Set(), rows = [];
  const key = (r, p) => r + "-" + (p + 1);
  let last = 0, later = 0;
  for (const m of data.matches) {
    const r = m?.bracket_round, p = m?.bracket_pos;
    if (!Number.isInteger(r) || r < 1 || r > 20 || !Number.isInteger(p) || p < 0 || p >= 2 ** (20 - r))
      return { error: "回戦と対戦位置を明記してください" };
    if (grid.has(key(r,p))) return { error: key(r,p) + " の対戦位置が重複しています" };
    if (m.id != null && ids.has(m.id)) return { error: key(r,p) + " の試合IDが重複しています" };
    if (m.id != null) ids.add(m.id);
    grid.set(key(r,p), m);
    last = Math.max(last,r);
  }
  if (!grid.has(key(last,0)) || (data.bracket_size != null && data.bracket_size !== 2 ** last) ||
      (data.total_rounds != null && data.total_rounds !== last)) return {error:"決勝の位置と表の大きさを確認してください"};
  for (const m of [...data.matches].sort((a,b) => a.bracket_round - b.bracket_round || a.bracket_pos - b.bracket_pos)) {
    const r = m.bracket_round, p = m.bracket_pos, code = key(r,p);
    const target = grid.get(key(r+1, Math.floor(p/2))), slot = p%2+1;
    if ((r === last ? p !== 0 : !target) || (m.next_match_id !== undefined && (m.next_match_id !== (target?.id ?? null) || (target && !m.next_match_id))) ||
        (target && m.next_slot != null && m.next_slot !== slot)) return {error: code + " の進出先を確認してください"};
    const label = String(m.round || "").trim();
    if (!label || (r === last) !== /^(?:決勝|決勝戦)$/.test(label))
      return {error: code + " の回戦名を確認してください。最終戦は決勝と明記します"};
    if (m.result || m.needs_review) return {error: code + " に結果があります。大会前の表を使ってください"};
    const inputs = [];
    for (const s of [1,2]) {
      const from = key(r-1,2*p+s-1), field = "player" + s + "_";
      const name = String(m[field+"name"] || "").trim(), no = Number(m[field+"bracket_number"] || 0);
      const side = m[field+"bracket_side"] || "";
      const where = code + " の枠" + s;
      if (grid.has(from)) {
        if (name || no || m[field+"entrant_id"] || m[field+"player_no"] || m[field+"partner_player_no"])
          return {error: where + " は " + from + " の勝者枠です。選手が先に記入されています"};
        inputs.push(from + "勝者");
      } else if (name === "BYE") {
        if (no) return {error: where + " の空き枠に原本番号があります"};
        inputs.push("BYE");
      } else {
        if (!name || !Number.isSafeInteger(no) || no < 1 || !["","L","R"].includes(side))
          return { error: where + " の原本番号・左右・出場者または進出元を確認してください" };
        const label = (side === "L" ? "左" : side === "R" ? "右" : "") + no;
        if (numbers.has(label) || (side ? numbers.has(String(no)) : numbers.has("左"+no) || numbers.has("右"+no)))
          return {error: where + " の原本番号 " + label + " が重複しています"};
        numbers.add(label);
        inputs.push(label);
        if (r > 1) later++;
      }
    }
    rows.push({code, round:m.round || "", inputs, next:target ? key(r+1, Math.floor(p/2)) + "枠" + slot : "決勝終了"});
  }
  if (numbers.size < 2) return {error:"出場枠が2つ以上必要です"};
  const draw={entries:numbers.size,later,matches:rows.length,rows};
  if (data.paper_draw!==undefined) {
    const ref=require("./paper-draw").compare(data,draw);
    if (ref.error) return ref;
    draw.hashes=ref.hashes;
  }
  return draw;
}

module.exports = checkOriginalDraw;
