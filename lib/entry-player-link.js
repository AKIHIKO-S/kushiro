// 明示されたIDだけを検証する。氏名からIDを選ぶ処理はここに置かない。
function validatePlayerLink(person, context) {
  const raw = person.player_id;
  if (raw == null || raw === "") return { player_id: null };
  const fail = (reason) => ({ error: `${reason}。候補を選び直すか、選手IDの紐付けを解除してください。`, validation: true });
  if (typeof raw !== "string" || raw.length > 100) return fail("選手IDが正しくありません");
  const player = context.getPlayer(raw.trim());
  if (!player) return fail("選手IDを確認できません");
  const names = [player.name, ...(player.aliases || [])].map(context.nameKey);
  if (!context.nameKey(person.name) || !names.includes(context.nameKey(person.name))) return fail("氏名と選手IDが一致しません");
  const team = context.teamKey(person.team);
  if (!team || !(player.teams || []).some(t => context.teamKey(t) === team)) return fail("所属と選手IDが一致しません");
  return { player_id: player.id };
}

function prepareEntryPlayerLinks(entry, context) {
  const out = { ...entry };
  const check = (name, team, player_id) => validatePlayerLink({ name, team, player_id }, context);
  if (out.type === "team") {
    const names = Array.isArray(out.members) ? out.members.filter(Boolean) : [];
    const detail = out.members_detail || (out.extra_json && out.extra_json.members);
    if (Array.isArray(detail)) {
      out.members_detail = [];
      for (let i = 0; i < detail.length; i++) {
        const m = { ...detail[i] };
        if (m.player_id && context.nameKey(m.name) !== context.nameKey(names[i])) {
          return { error: "団体メンバーの氏名と選手IDの対応を確認してください。", validation: true };
        }
        const r = check(m.name, m.team || out.team_name, m.player_id);
        if (r.error) return r;
        m.player_id = r.player_id;
        out.members_detail.push(m);
      }
      if (out.extra_json && Array.isArray(out.extra_json.members)) out.extra_json = { ...out.extra_json, members: out.members_detail };
    }
  } else if (out.type === "doubles" || out.type === "mixed") {
    out.player_id1 = out.player_id1 !== undefined ? out.player_id1 : out.player_id;
    out.player_id2 = out.player_id2 !== undefined ? out.player_id2 : out.partner_player_id;
    // ペア希望で選手2だけ記入した場合、IDも申告も同じ人と一緒に移す。
    if (!String(out.name1 || "").trim() && String(out.name2 || "").trim()) {
      if (out.player_id1) return { error: "氏名のない選手に選手IDが指定されています。", validation: true };
      out.name1 = out.name2; out.name2 = "";
      out.team1 = out.team2 || out.team || out.team1; out.team2 = "";
      out.furigana1 = out.furigana2; out.furigana2 = "";
      out.player_id1 = out.player_id2; out.player_id2 = null;
      if (out.extra_json && Array.isArray(out.extra_json.players)) out.extra_json = { ...out.extra_json, players: [out.extra_json.players[1] || {}, {}] };
    }
    for (const i of [1, 2]) {
      const team = i === 1 ? out.team1 || out.team : out.team2 || out.team1 || out.team;
      const r = check(out[`name${i}`], team, out[`player_id${i}`]);
      if (r.error) return r;
      out[`player_id${i}`] = r.player_id;
    }
  } else {
    const r = check(out.name, out.team, out.player_id);
    if (r.error) return r;
    out.player_id = r.player_id;
  }
  return { entry: out };
}

module.exports = { validatePlayerLink, prepareEntryPlayerLinks };
