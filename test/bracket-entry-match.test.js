// 組合せの人と申込の照合(lib/bracket-entry-match.js)。DBを使わない決まりごとの検査。氏名・団体はすべて架空。
// 実行: node --test test/bracket-entry-match.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { matchEntries, teamKeyOf, squadKeyOf } = require("../lib/bracket-entry-match");

const nameKey = (s) => String(s).replace(/\s+/gu, "").replace(/髙/g, "高");
const near = (a, b) => a.length === b.length && a.length >= 3 && [...a].filter((c, i) => c !== b[i]).length === 1;
const P = (name, team = "", o = {}) => ({ name, team, ...o });
const unit = (...people) => ({ people });
const app = (id, ...people) => ({ id, people });
const squad = (id, title) => ({ id, title, people: [P(title, title)] });
const run = (units, applicants) => {
  const r = matchEntries({ units, applicants, nameKey, near });
  return {
    linked: Object.fromEntries([...r.linked].map(([u, x]) => [u, applicants[x.a].id + ":" + x.by])),
    open: Object.fromEntries(r.open.map(o => [o.u, { why: o.why, ids: o.candidates.map(c => applicants[c.a].id + (c.blocked ? "!" : "")), cancelled: o.cancelled.map(a => applicants[a].id) }])),
  };
};

test("所属: 空白・全角・大文字小文字・学校の略称をそろえる。違う学校は混ぜない", () => {
  assert.equal(teamKeyOf("共栄中"), teamKeyOf("共栄 中学校"));
  assert.equal(teamKeyOf("ＡＢクラブ"), teamKeyOf("ab クラブ"));
  assert.notEqual(teamKeyOf("北中"), teamKeyOf("北陽"));
  assert.notEqual(teamKeyOf("個人"), "", "「個人」は空欄と同じにしない");
});
test("所属: 学校の一覧にない学校でも、末尾の略し方(中・高・小・大)だけの違いは同じとみなす", () => {
  for (const same of [["例示中", "例示中学", "例示中学校"], ["例示高", "例示高校", "例示 高等学校"], ["例示小", "例示小学校"], ["例示大", "例示大学"]]) {
    assert.equal(new Set(same.map(teamKeyOf)).size, 1, same.join("・"));
  }
  assert.equal(new Set(["例示中", "例示高", "例示小", "例示大", "例示"].map(teamKeyOf)).size, 5, "学校の種類が違えば別");
  assert.equal(teamKeyOf("中"), "中", "略字だけの所属は変えない");
  assert.equal(teamKeyOf("中標津クラブ"), "中標津クラブ", "末尾でなければ変えない");
  assert.equal(squadKeyOf("例示中Ａ").key, squadKeyOf("例示中学校 A").key);
  assert.notEqual(squadKeyOf("例示中A").key, squadKeyOf("例示中学校B").key);
});
test("団体: 略称はそろえ、A・Bは別のチームのまま。英字で終わる名前は切らない", () => {
  assert.equal(squadKeyOf("江南Ａ").key, squadKeyOf("江南高校 A").key);
  assert.equal(squadKeyOf("江南高校(B)").key, squadKeyOf("江南Bチーム").key);
  assert.notEqual(squadKeyOf("江南A").key, squadKeyOf("江南B").key);
  assert.equal(squadKeyOf("例示TTC").key, "例示ttc");
});

test("氏名と所属の両方が合い、双方で1対1のときだけ結びつく", () => {
  const r = run([unit(P("高橋 一", "架空")), unit(P("見本 二", "架空"))], [app("a", P("髙橋　一", "架 空")), app("b", P("見本 二", "架空"))]);
  assert.deepEqual(r.linked, { 0: "a:name", 1: "b:name" });
});
test("同じ氏名・所属の申込が2件、または表に2人いるときは、どれも結びつけない", () => {
  const two = run([unit(P("架空 一", "X"))], [app("a", P("架空 一", "X")), app("b", P("架空 一", "X"))]);
  assert.deepEqual(two.linked, {});
  assert.deepEqual(two.open[0], { why: "当てはまる申込が複数あります", ids: ["a", "b"], cancelled: [] });
  const dup = run([unit(P("架空 一", "X")), unit(P("架空 一", "X"))], [app("a", P("架空 一", "X"))]);
  assert.deepEqual(dup.linked, {});
  assert.equal(dup.open[1].why, "同じ申込に当てはまる人が、組合せに複数います");
});
test("所属が違う・空・名字だけ・1文字違いは、理由つきの候補にとどめる", () => {
  const r = run([unit(P("架空 一", "Y")), unit(P("架空 二", "")), unit(P("見本", "X")), unit(P("例示 三郎", "X")), unit(P("見知らぬ 人", "X"))],
    [app("a", P("架空 一", "X")), app("b", P("架空 二", "X")), app("c", P("見本 花", "X")), app("d", P("例示 五郎", "X"))]);
  assert.deepEqual(r.linked, {});
  assert.deepEqual([0, 1, 2, 3, 4].map(i => [r.open[i].why, r.open[i].ids]), [
    ["所属が違います", ["a"]], ["組合せに所属が書かれていません", ["b"]], ["名字だけが一致しています", ["c"]], ["氏名が1文字違います", ["d"]], ["", []]]);
});
test("候補のうち、氏名が同じで所属だけが違うものに印を付ける(番号違い・1文字違い・名字だけ・団体には付けない)", () => {
  const marks = (units, applicants) => matchEntries({ units, applicants, nameKey, near }).open.map(o => o.candidates.map(c => c.team_only));
  assert.deepEqual(marks([unit(P("架空 一", "Y")), unit(P("架空 二", "")), unit(P("見本", "X")), unit(P("例示 三郎", "X"))],
    [app("a", P("架空 一", "X")), app("b", P("架空 二", "X")), app("c", P("見本 花", "X")), app("d", P("例示 五郎", "X"))]), [[true], [true], [false], [false]]);
  assert.deepEqual(marks([unit(P("架空 一", "X", { pid: "1", known: ["架空 一"] }))], [app("a", P("架空 一", "X", { pid: "2" }))]), [[false]], "番号違い");
  assert.deepEqual(marks([unit(P("架空 一", "X"))], [app("a", P("架空 一", "X")), app("b", P("架空 一", "X"))]), [[false, false]], "同じ申込が2件なら、まとめて選ばせない");
  assert.deepEqual(marks([unit(P("架空 一", "Y"), P("架空 二", "Y"))], [app("a", P("架空 二", "X"), P("架空 一", "X"))]), [[true]], "ダブルスは2人とも氏名が同じとき");
  assert.deepEqual(marks([unit(P("架空 一", "Y"), P("架空 九", "Y"))], [app("a", P("架空 一", "X"), P("架空 二", "X"))]), [[]], "相方も所属も違えば候補にしない");
  assert.deepEqual(marks([unit(P("架空 一", "X"), P("架空 九", "X"))], [app("a", P("架空 一", "X"), P("架空 二", "X"))]), [[false]], "相方違い");
  assert.deepEqual(marks([{ people: [P("江南", "江南")], title: "江南" }], [squad("a", "江南A")]), [[false]], "団体");
});
test("申込で所属が空欄なら、申込団体の名前でも、空欄のままでも結びつく", () => {
  const a = () => [app("a", P("架空 一", "", { org: "架空クラブ" }))];
  assert.deepEqual(run([unit(P("架空 一", "架空クラブ"))], a()).linked, { 0: "a:name" });
  assert.deepEqual(run([unit(P("架空 一", ""))], a()).linked, { 0: "a:name" });
  assert.equal(run([unit(P("架空 一", "別クラブ"))], a()).open[0].why, "所属が違います");
  assert.equal(run([unit(P("架空 一", "別クラブ"))], [app("a", P("架空 一", ""))]).open[0].why, "申込に所属が書かれていません");
});

test("選手番号が先。番号が同じで氏名も合えば、所属が違っても結びつく", () => {
  const r = run([unit(P("架空 一", "新しい所属", { pid: "p2" })), unit(P("架空 一", "X"))],
    [app("a", P("架空 一", "X", { pid: "p1" })), app("b", P("架空 一", "X", { pid: "p2" }))]);
  assert.deepEqual(r.linked, { 0: "b:player_no", 1: "a:name" });
});
test("選手番号が同じでも、登録のどの氏名とも違えば結びつけない。登録の別名なら結びつく", () => {
  const apps = [app("a", P("架空 一", "X", { pid: "p1" }))];
  assert.deepEqual(run([unit(P("見本 二", "X", { pid: "p1", known: ["架空 一"] }))], apps).open[0], { why: "選手番号は同じですが、氏名が違います", ids: ["a"], cancelled: [] });
  assert.deepEqual(run([unit(P("新姓 一", "Y", { pid: "p1", known: ["架空 一", "新姓 一"] }))], apps).linked, { 0: "a:player_no" });
});
test("氏名と所属が同じでも、選手番号が違えば別の人として扱う", () => {
  const r = run([unit(P("架空 一", "X", { pid: "p9" }))], [app("a", P("架空 一", "X", { pid: "p1" }))]);
  assert.deepEqual(r.linked, {});
  assert.equal(r.open[0].why, "選手番号が違います");
});
test("表の2人に同じ選手番号が書かれていたら、どちらも結びつけない", () => {
  const r = run([unit(P("架空 一", "X", { pid: "p1" })), unit(P("架空 一", "Y", { pid: "p1" }))], [app("a", P("架空 一", "X", { pid: "p1" }))]);
  assert.deepEqual(r.linked, {});
});

test("書き出しのIDは、氏名が同じときだけ使う", () => {
  const apps = [app("a", P("架空 一", "X")), app("b", P("架空 一", "X")), app("c", P("見本 二", "X"))];
  const r = run([{ ...unit(P("架空 一", "書き直した所属")), entrant_id: "b" }, { ...unit(P("別の 人", "X")), entrant_id: "c" }], apps);
  assert.deepEqual(r.linked, { 0: "b:entrant" });
  assert.deepEqual(r.open[1], { why: "書き出したときの出場者と、氏名が違います", ids: ["c"], cancelled: [] });
});

test("ダブルス: 順番は問わない。2人とも氏名が合い、どちらかの所属まで合えば結びつく", () => {
  const apps = [app("ab", P("架空 一", "X"), P("見本 二", "Y")), app("cd", P("例示 三", "X"), P("仮名 四", "X"))];
  assert.deepEqual(run([unit(P("見本 二", "Y"), P("架空 一", "X")), unit(P("例示 三", "X"), P("仮名 四", ""))], apps).linked, { 0: "ab:name", 1: "cd:name" });
  const r = run([unit(P("架空 一", ""), P("見本 二", "")), unit(P("例示 三", "X"), P("仮名 四", "Z"))], apps);
  assert.deepEqual(r.linked, {});
  assert.equal(r.open[0].why, "組合せに所属が書かれていません");
  assert.equal(r.open[1].why, "所属が違います");
});
test("ダブルス: 相方違い・名字だけは候補。ペア希望は選べない候補。表に相方がなければ選べる候補", () => {
  const apps = [app("ab", P("架空 一", "X"), P("見本 二", "X")), app("wish", P("仮名 五", "X"))];
  const r = run([unit(P("架空 一", "X"), P("例示 九", "X")), unit(P("架空", "X"), P("見本", "X")), unit(P("仮名 五", "X"), P("例示 九", "X")), unit(P("架空 一", "X"))], apps);
  assert.deepEqual(r.linked, {});
  assert.deepEqual([0, 1, 3].map(i => [r.open[i].why, r.open[i].ids]), [["相方が違います", ["ab"]], ["名字だけが一致しています", ["ab"]], ["組合せに相方が書かれていません", ["ab"]]]);
  assert.deepEqual(r.open[2].ids, ["wish!"]);
});

test("団体: チーム名で結びつく。A・Bが書かれていなければ候補にとどめる", () => {
  const apps = [squad("a", "江南高校A"), squad("b", "江南高校B"), squad("c", "架空クラブ")];
  const r = run([{ title: "江南 Ｂ", people: [P("江南 Ｂ")] }, { title: "架空　クラブ", people: [P("架空　クラブ")] }, { title: "江南", people: [P("江南")] }], apps);
  assert.deepEqual(r.linked, { 0: "b:name", 1: "c:name" });
  assert.deepEqual(r.open[2], { why: "チームの区別(A・Bなど)が、どちらかに書かれていません", ids: ["a"], cancelled: [] });
});

test("取り消した申込は候補にせず、表にいることだけを知らせる。申し込み直していれば新しいほうに結びつく", () => {
  const off = { ...app("old", P("架空 一", "X")), active: false };
  assert.deepEqual(run([unit(P("架空 一", "X"))], [off]).open[0], { why: "", ids: [], cancelled: ["old"] });
  assert.deepEqual(run([unit(P("架空 一", "X"))], [off, app("new", P("架空 一", "X"))]).linked, { 0: "new:name" });
});
