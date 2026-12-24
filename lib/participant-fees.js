// 参加費を個人ごとの参考明細に振り分ける。ダブルスなどを按分した後の個人分を申込単位の合計と合わせる。
const normalizeKey = value => String(value || "").normalize("NFKC").replace(/\s+/g, "");

function participantKey({ id, name, team }) {
  return id ? `id:${id}` : JSON.stringify([normalizeKey(name), normalizeKey(team)]);
}

function participantSlots(entry) {
  const extra = entry.extra_json || {};
  if (entry.type === "team") {
    return (entry.members || []).map((name, i) => {
      const detail = entry.members_detail?.[i] || {};
      return {
        name, team: detail.team || entry.team_name, id: detail.player_id,
        extra: entry.members_detail?.[i] || extra.members?.[i] || {},
      };
    });
  }
  if (entry.type === "doubles" || entry.type === "mixed") {
    return [
      { name: entry.name1, team: entry.team1 || entry.team, id: entry.player_id1, furigana: entry.furigana1, extra: extra.players?.[0] || {} },
      { name: entry.name2, team: entry.team2 || entry.team1 || entry.team, id: entry.player_id2, furigana: entry.furigana2, extra: extra.players?.[1] || {} },
    ];
  }
  return [{ name: entry.name, team: entry.team, id: entry.player_id, furigana: entry.furigana, extra }];
}

// 保存済みの参加料を徴収用に配分する。大会設定から単価を再計算しない。
function participantFees(entries, total, { byType = false } = {}) {
  const rows = new Map();
  let allocated = 0;
  for (const entry of entries) {
    if (entry.cancelled || ["cancelled", "rejected"].includes(entry.status)) continue;
    const people = participantSlots(entry).filter(person => String(person.name || "").trim());
    if (!people.length) continue;
    const fee = Number(entry.fee) || 0;
    const share = Math.floor(fee / people.length);
    const remainder = fee - share * people.length;
    for (const [i, person] of people.entries()) {
      const key = participantKey(person);
      if (!rows.has(key)) {
        const row = { name: person.name, team: person.team || "", amount: 0 };
        if (byType) row.byType = Object.create(null);
        rows.set(key, row);
      }
      const row = rows.get(key);
      const amount = share + (i < remainder ? 1 : 0);
      row.amount += amount;
      if (byType) {
        const type = ["team", "doubles", "mixed"].includes(entry.type) ? entry.type : "singles";
        row.byType[type] = (row.byType[type] || 0) + amount;
      }
    }
    allocated += fee;
  }
  return { rows: [...rows.values()], other: total - allocated, total };
}

module.exports = { participantFees, participantKey, participantSlots };
