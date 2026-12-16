"use strict";
// 取り込む組合せ(表)の人と、申込の出場者を照らし合わせる。DBには触らない。
//   ・選手番号を優先し、なければ氏名と所属の両方で見る。表と申込の双方で1対1のときだけ結びつける
//   ・1つに決められない人は結びつけず、候補と理由を返す(決めるのは人)
//   ・ダブルスは2人の組で見る(順番は問わない)。団体はチーム名で見る(A・Bは別のチーム)
const { teamKey: schoolTeamKey } = require("./historical-affiliation");

const plain = (s) => String(s == null ? "" : s).normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
// 学校の略称(「共栄中」など)は正式名にそろえる。学校以外は空白・全角半角・大文字小文字の違いだけを除く。
// 学校の一覧にない学校は、末尾の略し方だけをそろえる(途中の字まで見ると「中標津」などの地名に当たる)。
const SCHOOL_ENDINGS = [[/(?:高等学校|高校|高)$/u, "高校"], [/(?:中学校|中学|中)$/u, "中学校"], [/(?:小学校|小)$/u, "小学校"], [/(?:大学|大)$/u, "大学"]];
function teamKeyOf(raw) {
  const key = plain(raw), team = schoolTeamKey(key) || key;
  const ending = SCHOOL_ENDINGS.find(([re]) => re.test(team) && team.replace(re, ""));
  return ending ? team.replace(...ending) : team;
}
// 「江南A」と「江南高校 Ａ」を同じチームと見る。末尾の A・B はチームの区別なので残す(TTC のような英字の名前は切らない)。
function squadKeyOf(raw) {
  const key = plain(raw), m = key.match(/^(.*[^\x00-\x7f])\(?([a-z])\)?(?:チーム|組)?$/u);
  const base = teamKeyOf(m ? m[1] : key);
  return { base, key: m ? base + "#" + m[2] : base };
}

// 点数: 5=選手番号が一致 4=氏名と所属が一致 3=氏名だけ一致(所属がどちらか空) 1〜2=候補 0=別人
const NONE = { rank: 0, why: "" };
function comparePerson(u, a, near) {
  const numbered = !!(u.pid && a.pid);
  const name = u.name === a.name;
  if (numbered && u.pid === a.pid) {
    return name || u.known.has(u.name) ? { rank: 5, why: "" } : { rank: 2, why: "選手番号は同じですが、氏名が違います" };
  }
  if (numbered) return name ? { rank: 2, why: "選手番号が違います" } : NONE;
  // 申込では所属を空欄にできる。そのときは申込団体の名前で書かれていても同じとみなす。
  const team = u.team === a.team || (!a.team && !!u.team && u.team === a.org);
  if (name) {
    if (team) return { rank: 4, why: "" };
    if (!u.team || (!a.team && !a.org)) return { rank: 3, why: u.team ? "申込に所属が書かれていません" : "組合せに所属が書かれていません" };
    return { rank: 2, why: "所属が違います" };
  }
  if (!team) return NONE;
  if (u.name && (u.name === a.surname || a.name === u.surname)) return { rank: 1, why: "名字だけが一致しています" };
  return near(u.name, a.name) ? { rank: 1, why: "氏名が1文字違います" } : NONE;
}

// 表の1枠と申込1件を比べる。auto=自動で結びつけてよい / number=選手番号で決まった
function compare(u, a, near) {
  if (a.squad) {
    const s = u.squad;
    if (!s.base || !a.squad.base) return NONE;
    if (s.key === a.squad.key) return { rank: 4, auto: true, why: "" };
    const oneSided = s.base === a.squad.base && (s.key === s.base || a.squad.key === a.squad.base);
    if (oneSided) return { rank: 2, why: "チームの区別(A・Bなど)が、どちらかに書かれていません" };
    return near(s.key, a.squad.key) ? { rank: 1, why: "チーム名が1文字違います" } : NONE;
  }
  const P = u.people, Q = a.people;
  if (P.length === 1 && Q.length === 1) {
    const c = comparePerson(P[0], Q[0], near);
    return c.rank >= 4 ? { ...c, auto: true, number: c.rank === 5 } : c;
  }
  if (P.length === 2 && Q.length === 2) {
    let best = NONE;
    for (const [x, y] of [[0, 1], [1, 0]]) {
      const c = [comparePerson(P[0], Q[x], near), comparePerson(P[1], Q[y], near)].sort((m, n) => n.rank - m.rank);
      const auto = c[1].rank >= 3 && c[0].rank >= 4;   // 2人とも氏名が合い、どちらかは所属か番号まで合う
      const now = auto ? { rank: c[0].rank, auto, number: c[0].rank === 5, why: "" }
        : c[1].rank ? { rank: c[1].rank, why: c[1].why || c[0].why }
          : c[0].rank >= 3 ? { rank: 1, why: "相方が違います" } : NONE;
      if ((now.auto ? 10 : 0) + now.rank > (best.auto ? 10 : 0) + best.rank) best = now;
    }
    return best;
  }
  // 片方だけ相方が書かれている。表にいない相方の名前は申込から補えるが、逆は表から相方が消えるので選べない。
  const hit = P.flatMap(p => Q.map(q => comparePerson(p, q, near))).sort((m, n) => n.rank - m.rank)[0] || NONE;
  if (hit.rank < 3) return NONE;
  return P.length === 1 ? { rank: 1, why: "組合せに相方が書かれていません" }
    : { rank: 1, blocked: true, why: "相方のいない申込(ペア希望)です。申込に相方を入れてから取り込むと結びつきます" };
}

// units: [{ people:[{name,team,pid,known:[氏名…]}], title, entrant_id }]   title=団体のときのチーム名
// applicants: [{ id, active, people:[{name,surname,team,org,pid}], title }]   title があれば団体
// nameKey: 氏名の照合キー(空白・旧字をそろえる) / near: 1文字違いか
// 戻り値 linked: Map(表の番号 → {a:申込の番号, by}), open: [{u, why, candidates:[{a, why, blocked, team_only}], cancelled:[a…]}]
function matchEntries({ units, applicants, nameKey, near }) {
  const nk = (s) => nameKey(String(s == null ? "" : s).normalize("NFKC"));
  const surname = (s) => { const parts = String(s || "").normalize("NFKC").trim().split(/\s+/u); return parts.length > 1 ? nk(parts[0]) : ""; };
  const U = units.map(u => ({
    entrant_id: u.entrant_id || "", squad: squadKeyOf(u.title != null ? u.title : (u.people[0] || {}).name),
    people: u.people.map(p => ({ name: nk(p.name), surname: surname(p.name), team: teamKeyOf(p.team), pid: p.pid || "", known: new Set((p.known || []).map(nk)) })),
  }));
  const A = applicants.map(a => ({
    id: a.id, active: a.active !== false, squad: a.title != null ? squadKeyOf(a.title) : null,
    people: a.people.map(p => ({ name: nk(p.name), surname: p.surname ? nk(p.surname) : surname(p.name), team: teamKeyOf(p.team), org: teamKeyOf(p.org), pid: p.pid || "" })),
  }));
  const grid = U.map(u => A.map(a => {
    const c = compare(u, a, near);
    // 書き出したJSONには出場者のIDが入っている。氏名が同じなら、所属を書き直していても同じ人。
    if (!u.entrant_id || u.entrant_id !== a.id) return c;
    const sameName = a.squad ? c.auto : u.people.length <= a.people.length && u.people.every(p => a.people.some(q => q.name === p.name));
    return sameName ? { rank: 6, auto: true, same: true, why: "" } : c.rank ? c : { rank: 1, why: "書き出したときの出場者と、氏名が違います" };
  }));

  const linked = new Map(), used = new Set();
  for (const [by, ok] of [["entrant", c => c.same], ["player_no", c => c.number], ["name", c => c.auto]]) {
    const edges = [], perU = new Map(), perA = new Map();
    grid.forEach((row, i) => {
      if (linked.has(i)) return;
      row.forEach((c, j) => {
        if (!A[j].active || used.has(j) || !ok(c)) return;
        edges.push([i, j]);
        perU.set(i, (perU.get(i) || 0) + 1);
        perA.set(j, (perA.get(j) || 0) + 1);
      });
    });
    for (const [i, j] of edges) if (perU.get(i) === 1 && perA.get(j) === 1) { linked.set(i, { a: j, by }); used.add(j); }
  }

  // 全員の氏名が同じで、所属の書き方だけが違う候補(画面でまとめて選べる)。番号が違えば同姓同名の別人かもしれないので含めない。
  const teamOnly = (u, a, c) => !a.squad && !c.auto && u.people.length === a.people.length
    && u.people.every(p => a.people.some(q => q.name === p.name && !(p.pid && q.pid && p.pid !== q.pid)));
  const open = [];
  grid.forEach((row, i) => {
    if (linked.has(i)) return;
    const hits = row.map((c, a) => ({ a, ...c })).filter(c => c.rank && A[c.a].active && !used.has(c.a)).sort((x, y) => y.rank - x.rank);
    const exact = hits.filter(c => c.auto).length;
    const why = exact > 1 ? "当てはまる申込が複数あります" : exact === 1 ? "同じ申込に当てはまる人が、組合せに複数います" : hits.length ? hits[0].why : "";
    open.push({ u: i, why, candidates: hits.map(c => ({ a: c.a, why: c.why, blocked: !!c.blocked, team_only: teamOnly(U[i], A[c.a], c) })),
      cancelled: row.map((c, a) => a).filter(a => !A[a].active && row[a].auto) });
  });
  return { linked, open };
}

module.exports = { matchEntries, teamKeyOf, squadKeyOf };
