// 保存済みの参加料を徴収用に配分する。大会設定から単価を再計算しない。
function participantFees(entries, total) {
  const rows = new Map();
  let allocated = 0;
  const splitKey = value => String(value || "").normalize("NFKC").replace(/\s+/g, "");
  for (const entry of entries) {
    if (entry.cancelled || ["cancelled", "rejected"].includes(entry.status)) continue;
    let people;
    if (entry.type === "team") {
      people = (entry.members || []).map((name, i) => {
        const member = entry.members_detail?.[i];
        return { name, team: member?.team || entry.team_name, id: member?.player_id };
      });
    } else if (["doubles", "mixed"].includes(entry.type)) {
      people = [
        { name: entry.name1, team: entry.team1 || entry.team, id: entry.player_id1 },
        { name: entry.name2, team: entry.team2 || entry.team1 || entry.team, id: entry.player_id2 },
      ];
    } else {
      people = [{ name: entry.name, team: entry.team, id: entry.player_id }];
    }
    people = people.filter(person => String(person.name || "").trim());
    if (!people.length) continue;
    const fee = Number(entry.fee) || 0;
    const share = Math.floor(fee / people.length);
    const remainder = fee - share * people.length;
    for (const [i, person] of people.entries()) {
      const key = person.id ? `id:${person.id}` : JSON.stringify([splitKey(person.name), splitKey(person.team)]);
      if (!rows.has(key)) rows.set(key, { name: person.name, team: person.team || "", amount: 0 });
      rows.get(key).amount += share + (i < remainder ? 1 : 0);
    }
    allocated += fee;
  }
  return { rows: [...rows.values()], other: total - allocated, total };
}

module.exports = { participantFees };
