// 申込フォームの入力補助(チーム名・選手名の候補)の回帰テスト。
//
// 守らせる不変条件:
//   ① チーム名の候補は、登録チームと選手DBの所属から前方一致→部分一致の順で返る
//   ② 選手名の候補は氏名・ふりがな・所属・選手IDだけ(学年・生年月日などを返さない)。1文字から検索し、空入力は返さない。最大5件
//   ③ 所属は並べ替えのヒントにだけ使い、絞り込まない(別のチームで出場する人も候補に出る)
//   ④ 統合済みの選手は出ない。同じ氏名・ふりがな・所属でも別IDは保持する(所属が違う同姓同名は別々に出る)
//   ⑤ チケットは大会ごと・期限つき・回数つき。改ざん・別の大会・使い切りは通らない
//   ⑥ 大会のスイッチは標準OFFで、保存できる
//   ⑦ 申込フォームのHTMLが、候補の部品を含み、全スクリプトが構文として読める
// 実行: node --test test/entry-suggest.test.js
process.env.DB_PATH = "/tmp/ktta_suggest_" + process.pid + ".db";
process.env.ADMIN_KEY = "suggest-test-fixture";
const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const { Script } = require("node:vm");
const db = require("../db");

after(() => {
  for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(process.env.DB_PATH + ext, { force: true }); } catch (e) {} }
});

function seed() {
  db.createPlayer({ name: "釧路 太郎", furigana: "くしろ たろう", team: "釧路中学校" });
  db.createPlayer({ name: "釧路 次郎", furigana: "くしろ じろう", team: "釧路高校" });
  db.createPlayer({ name: "釧路 花子", furigana: "くしろ はなこ", team: "根室中学校" });
  db.createPlayer({ name: "鶴居 一", furigana: "つるい はじめ", team: "鶴居クラブ" });
  db.createPlayer({ name: "同名 太郎", furigana: "どうめい たろう", team: "A卓球クラブ" });
  db.createPlayer({ name: "同名 太郎", furigana: "どうめい たろう", team: "B卓球クラブ" });
}

test("① チーム名の候補: 前方一致が先、部分一致が後。空入力は返さない", () => {
  seed();
  assert.deepStrictEqual(db.suggestTeams(""), []);
  const r = db.suggestTeams("釧路");
  assert.ok(r.includes("釧路中学校") && r.includes("釧路高校"), JSON.stringify(r));
  assert.ok(!r.includes("鶴居クラブ"));
  const inc = db.suggestTeams("居ク");
  assert.ok(inc.includes("鶴居クラブ"), "部分一致も出る: " + JSON.stringify(inc));
});

test("② 選手名の候補は氏名・ふりがな・所属・選手IDだけ。1文字から検索できる", () => {
  _flush();
  assert.ok(db.suggestPlayers("釧", "").some(p => p.name === "釧路 太郎"), "1文字から前方一致で探せる");
  assert.deepStrictEqual(db.suggestPlayers("　 ", ""), [], "空入力は返さない");
  const r = db.suggestPlayers("釧路", "");
  assert.ok(r.length >= 3, JSON.stringify(r));
  r.forEach(x => assert.deepStrictEqual(Object.keys(x).sort(), ["furigana", "name", "player_id", "player_no", "team"], "氏名・ふりがな・所属・選手ID以外は返さない"));
  const byKana = db.suggestPlayers("くしろ", "");
  assert.ok(byKana.some(x => x.name === "釧路 太郎"), "ふりがなでも探せる");
  const kata = db.suggestPlayers("クシロ", "");
  assert.ok(kata.some(x => x.name === "釧路 太郎"), "カタカナ入力でも探せる");
  assert.ok(db.suggestPlayers("釧路", "").length <= 5, "最大5件");
});

test("選手候補の表示用所属だけに登録支部の頭文字が付く", () => {
  const first = db.createPlayer({ name: "支部 検証甲", team: "合成中学校", branch: "釧路" });
  const partner = db.createPlayer({ name: "支部 検証乙", team: "合成クラブ", branch: "十勝" });
  const noBranch = db.createPlayer({ name: "支部 検証丙", team: "合成卓球部" });
  _flush();
  for (const [player, initial] of [[first, "釧"], [partner, "十"], [noBranch, ""]]) {
    const [hit] = db.suggestPlayers(player.player_no, player.team);
    assert.equal(hit.team, player.team);
    assert.equal(hit.team_label, initial ? initial + "：" + player.team : undefined);
    assert.equal(hit.branch, undefined);
  }
  const { first: a, partner: b } = db.historicalIdentityCandidates({
    name: first.name, team: first.team, partner_name: partner.name, partner_team: partner.team,
  });
  assert.equal(a[0].team_label, "釧：合成中学校");
  assert.equal(b[0].team_label, "十：合成クラブ");
});

test("1文字の名字も漢字・読みから探せ、所属優先と最大5件・数字の完全一致を保つ", () => {
  const p = db.createPlayer({ name: "森 検証", furigana: "もり けんしょう", team: "一字姓クラブ" });
  for (let i = 0; i < 7; i++) db.createPlayer({ name: "森 架空" + i, furigana: "もり かくう" + i, team: "別クラブ" });
  _flush();
  for (const q of ["森", "も", "モ", " 森　"]) {
    const hits = db.suggestPlayers(q, "一字姓クラブ");
    assert.strictEqual(hits[0].player_id, p.id);
    assert.strictEqual(hits.length, 5);
  }
  assert.deepStrictEqual(db.suggestPlayers("0"), [], "選手番号を1桁で列挙しない");
  assert.deepStrictEqual(db.suggestPlayers("森", "", 5, { exactName: true }), [], "Excelの氏名完全一致は姓だけを採用しない");
});

test("③ 所属は並べ替えのヒントだけ。絞り込まない", () => {
  _flush();
  const r = db.suggestPlayers("釧路", "根室中学校");
  assert.strictEqual(r[0].name, "釧路 花子", "所属が合う人が先頭");
  assert.ok(r.some(x => x.name === "釧路 太郎") && r.some(x => x.name === "釧路 次郎"), "別のチームの人も出る");
});

test("④ 統合済みは出ない。同じ氏名・ふりがな・所属でも別IDなら別々に出る", () => {
  _flush();
  const same = db.suggestPlayers("同名", "");
  assert.deepStrictEqual(same.map(x => x.team).sort(), ["A卓球クラブ", "B卓球クラブ"], "所属が違えば2件: " + JSON.stringify(same));
  db.createPlayer({ name: "同名 太郎", furigana: "どうめい たろう", team: "A卓球クラブ" });
  _flush();
  assert.strictEqual(db.suggestPlayers("同名", "").length, 3, "同じ所属でも別IDは選び分ける");
  const p = db.createPlayer({ name: "統合 済", furigana: "とうごう すみ", team: "X" });
  db.mergePlayers ? null : null;
  require("better-sqlite3")(process.env.DB_PATH).prepare("UPDATE players SET merged_into=? WHERE id=?").run("someone", p.id);
  _flush();
  assert.deepStrictEqual(db.suggestPlayers("統合", ""), [], "統合済みは候補に出ない");
});

test("⑤ チケット: 大会ごと・期限つき・回数つき。改ざんは通らない", () => {
  const { makeSuggestTicket, useSuggestTicket } = require("../server").__test__;
  const t = makeSuggestTicket("t-1");
  assert.strictEqual(useSuggestTicket(t, "t-1"), true);
  assert.strictEqual(useSuggestTicket(t, "t-2"), false, "別の大会では使えない");
  assert.strictEqual(useSuggestTicket("x" + t, "t-1"), false, "改ざんは通らない");
  assert.strictEqual(useSuggestTicket("", "t-1"), false);
  const u = makeSuggestTicket("t-3");
  for (let i = 0; i < 200; i++) assert.strictEqual(useSuggestTicket(u, "t-3"), true);
  assert.strictEqual(useSuggestTicket(u, "t-3"), false, "200回で使い切り");
  const realNow = Date.now;
  try {
    const v = makeSuggestTicket("t-4");
    Date.now = () => realNow() + 31 * 60 * 1000;
    assert.strictEqual(useSuggestTicket(v, "t-4"), false, "30分たつと使えない");
  } finally { Date.now = realNow; }
});

test("⑥ 大会のスイッチは標準OFFで、保存できる。未指定の保存では変わらない", () => {
  const t = db.createTournament({ name: "候補スイッチ", date: "2099-01-01" });
  assert.ok(!db.getTournament(t.id).entry_suggest_players, "標準はOFF");
  db.updateEntrySettings(t.id, { entries_open: 1, entry_suggest_players: true });
  assert.strictEqual(db.getTournament(t.id).entry_suggest_players, 1);
  db.updateEntrySettings(t.id, { entries_open: 1 });
  assert.strictEqual(db.getTournament(t.id).entry_suggest_players, 1, "未指定なら変えない");
  db.updateEntrySettings(t.id, { entries_open: 1, entry_suggest_players: false });
  assert.strictEqual(db.getTournament(t.id).entry_suggest_players, 0);
});

test("⑦ 申込フォームに候補の部品が入り、全スクリプトが構文として読める", () => {
  const entryForm = require("../entry_form");
  const t = db.createTournament({ name: "候補フォーム", date: "2099-01-01" });
  db.updateEntrySettings(t.id, { entries_open: 1, event_config: [
    { name: "男子シングルス", type: "singles", fee: 500 }, { name: "男子ダブルス", type: "doubles", fee: 800 },
    { name: "男子団体", type: "team", per_team: 4, per_team_min: 3, fee: 2000 }] });
  const html = entryForm.buildEntryFormHTML(db.getTournament(t.id), JSON.parse(db.getTournament(t.id).event_config),
    { submit_url: "https://example.invalid/api/public/tournaments/" + t.id + "/submit-team-entry" });
  assert.match(html, /suggest-ticket/);
  assert.match(html, /X-Suggest-Ticket/);
  assert.match(html, /\.tt-suggest__item/);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.ok(scripts.length >= 2);
  for (const [, src] of scripts) assert.doesNotThrow(() => new Script(src));
});

// 候補の元データは60秒キャッシュなので、テストでは入れ替えのたびに読み直させる
function _flush() { db.__resetSuggestCache && db.__resetSuggestCache(); }

test("⑧ 候補の部品の動き: 入力欄の種類の判定と、選んだときの氏名・ふりがなの入り方", () => {
  const vm = require("node:vm");
  const entryForm = require("../entry_form");
  const t = db.createTournament({ name: "候補の動き", date: "2099-01-01" });
  db.updateEntrySettings(t.id, { entries_open: 1, event_config: [{ name: "男子シングルス", type: "singles", fee: 500 }] });
  const html = entryForm.buildEntryFormHTML(db.getTournament(t.id), JSON.parse(db.getTournament(t.id).event_config),
    { submit_url: "https://example.invalid/api/public/tournaments/" + t.id + "/submit-team-entry" });
  const code = html.split("// ══ 入力補助: チーム名・選手名の候補(任意) ══")[1].split("// 初期化 (失敗しても安全網が案内を表示)")[0];

  // 最小限の偽DOM(要素・行・文書)
  class El {
    constructor(name, o = {}) { this.name = name; this.type = "text"; this.tagName = "INPUT"; this.value = ""; this.o = o; this.fired = 0; }
    getAttribute(k) { return this.o[k] == null ? null : this.o[k]; }
    setAttribute(k, v) { this.o[k] = v; }
    removeAttribute(k) { delete this.o[k]; }
    closest() { return this.row || null; }
    dispatchEvent() { this.fired++; }
  }
  const all = [];
  const mk = (name, o) => { const e = new El(name, o); all.push(e); return e; };
  const lookup = (sel) => {
    let m = /^input\[name="(.+)"\]$/.exec(sel); if (m) return all.filter(e => e.name === m[1] && e.tagName === "INPUT");
    m = /^\[data-join="(.+)"\]$/.exec(sel); if (m) return all.filter(e => e.o["data-join"] === m[1]);
    return [];
  };
  const doc = { querySelector: (s) => lookup(s)[0] || null, querySelectorAll: (s) => lookup(s), getElementById: () => ({ addEventListener() {} }),
    body: { appendChild() {} }, createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, addEventListener() {}, getBoundingClientRect: () => ({}) }), activeElement: null };
  const sandbox = { document: doc, window: { addEventListener() {}, scrollX: 0, scrollY: 0 }, fetch: () => Promise.resolve({ ok: false, status: 500 }),
    SUBMIT_URL: "https://example.invalid/api/public/tournaments/T/submit-team-entry", Event: function () {}, setTimeout, clearTimeout,
    ttBulkField: (el, key) => el.bulkFields[key],
    ttJoin: (el) => { const target = el.getAttribute("data-join"); const hid = all.find(e => e.name === target);
      if (hid) hid.value = all.filter(e => e.o["data-join"] === target).map(e => e.value).filter(Boolean).join(" "); } };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);

  // 種類の判定
  const kind = (name, o) => sandbox.ttSugKind(mk(name, o));
  assert.strictEqual(kind("team_name"), "team");
  assert.strictEqual(kind("ev0_p0_team"), "team");
  assert.strictEqual(kind("ev1_pair2_t1"), "team");
  assert.strictEqual(kind("ev2_team0_name"), "team");
  assert.strictEqual(kind("ev0_p0_name"), "player");
  assert.strictEqual(kind("ev1_pair0_n2"), "player");
  assert.strictEqual(kind("ev2_team0_m3"), "player");
  assert.strictEqual(kind("ev0_p0_nsei", { "data-join": "ev0_p0_name" }), "player", "姓名を分けた欄の姓");
  assert.strictEqual(kind("ev0_p0_fsei", { "data-join": "ev0_p0_furi" }), "", "ふりがなの欄は対象外");
  assert.strictEqual(kind("ev0_p0_furi"), "");
  assert.strictEqual(kind("contact_email"), "");

  all.length = 0;   // 種類の判定で作った要素を片付けてから、実際の1行を作る
  // 姓名を分けた氏名: 選ぶと姓・名とふりがな(せい・めい)が入る
  const row = { querySelector: (s) => lookup(s)[0] || null, querySelectorAll: (s) => lookup(s) };
  const hidName = mk("ev0_p0_name"); hidName.type = "hidden";
  const sei = mk("ev0_p0_nsei", { "data-join": "ev0_p0_name" }), mei = mk("ev0_p0_nmei", { "data-join": "ev0_p0_name" });
  const hidFuri = mk("ev0_p0_furi"); hidFuri.type = "hidden";
  const fsei = mk("ev0_p0_fsei", { "data-join": "ev0_p0_furi" }), fmei = mk("ev0_p0_fmei", { "data-join": "ev0_p0_furi" });
  [hidName, sei, mei, hidFuri, fsei, fmei].forEach(e => { e.row = row; });
  sandbox.TT_SUG.cur = { inp: sei, kind: "player" };
  sandbox.TT_SUG.items = [{ name: "釧路 太郎", furigana: "くしろ たろう" }];
  sandbox.ttSugPick(0);
  assert.deepStrictEqual([sei.value, mei.value, fsei.value, fmei.value], ["釧路", "太郎", "くしろ", "たろう"]);
  assert.strictEqual(hidName.value, "釧路 太郎");
  assert.strictEqual(hidFuri.value, "くしろ たろう");

  // 分けない氏名・ダブルスの選手2: 氏名とふりがなが入る。所属は触らない
  const name1 = mk("ev1_pair0_n2"), furi1 = mk("ev1_pair0_2_furi"), team1 = mk("ev1_pair0_t2");
  [name1, furi1, team1].forEach(e => { e.row = row; });
  team1.value = "自分で書いた所属";
  sandbox.TT_SUG.cur = { inp: name1, kind: "player" };
  sandbox.TT_SUG.items = [{ name: "釧路 次郎", furigana: "くしろ じろう", team: "釧路高校" }];
  sandbox.ttSugPick(0);
  assert.strictEqual(name1.value, "釧路 次郎");
  assert.strictEqual(furi1.value, "くしろ じろう");
  assert.strictEqual(team1.value, "釧路高校", "候補を選んだときは選手の所属へ置き換える");
  // 手入力していても、別の候補を選んだときは氏名・所属・ふりがなを一緒に入れ替える。
  team1.value = "";
  sandbox.TT_SUG.items = [{ name: "釧路 次郎", furigana: "くしろ じろう", team: "釧路高校" }];   // 選ぶと候補は閉じて空になるので、毎回入れ直す
  sandbox.TT_SUG.cur = { inp: name1, kind: "player" };
  sandbox.ttSugPick(0);
  assert.strictEqual(team1.value, "釧路高校", "空欄の所属には入る");
  sandbox.TT_SUG.items = [{ name: "根室 三郎", furigana: "ねむろ さぶろう", team: "根室中学校" }];
  sandbox.TT_SUG.cur = { inp: name1, kind: "player" };
  sandbox.ttSugPick(0);
  assert.strictEqual(team1.value, "根室中学校", "候補から入れた所属は、別の候補で入れ替わる");
  team1.value = "根室中学校(A)";
  sandbox.TT_SUG.items = [{ name: "釧路 太郎", furigana: "くしろ たろう", team: "釧路中学校" }];
  sandbox.TT_SUG.cur = { inp: name1, kind: "player" };
  sandbox.ttSugPick(0);
  assert.strictEqual(team1.value, "釧路中学校", "別の選手の所属を残さない");
  assert.strictEqual(furi1.value, "くしろ たろう");
  sandbox.TT_SUG.items = [{ name: "所属読み未登録", furigana: "", team: "" }];
  sandbox.TT_SUG.cur = { inp: name1, kind: "player" };
  sandbox.ttSugPick(0);
  assert.strictEqual(team1.value, "", "新候補に所属がなければ旧所属を消す");
  assert.strictEqual(furi1.value, "", "新候補に読みがなければ旧ふりがなを消す");

  // チーム名: 選ぶとその欄に入る
  const tm = mk("team_name");
  sandbox.TT_SUG.cur = { inp: tm, kind: "team" };
  sandbox.TT_SUG.items = ["釧路中学校"];
  sandbox.ttSugPick(0);
  assert.strictEqual(tm.value, "釧路中学校");

  // まとめ入力では、候補を選んだ側の読みと所属だけが入り、IDは転記まで保持される。
  const bulkNames = [mk("", { "data-bulk-player": "" }), mk("", { "data-bulk-player": "" })];
  for (const name of bulkNames) name.bulkFields = { furigana: mk(""), team: mk("") };
  assert.strictEqual(sandbox.ttSugKind(bulkNames[1]), "player");
  bulkNames[1].bulkFields.team.value = "希望する出場所属";
  const candidate = { name: "合成 乙", furigana: "ごうせい おつ", team: "合成クラブ", player_id: "fixture" };
  sandbox.TT_SUG.cur = { inp: bulkNames[1], kind: "player", bulk: true };
  sandbox.TT_SUG.items = [candidate];
  sandbox.ttSugPick(0);
  assert.strictEqual(bulkNames[1].value, candidate.name);
  assert.strictEqual(bulkNames[1].bulkFields.furigana.value, candidate.furigana);
  assert.strictEqual(bulkNames[1].bulkFields.team.value, "合成クラブ");
  assert.strictEqual(bulkNames[1]._ttBulkPlayer, candidate);
  assert.strictEqual(bulkNames[0].value, "");
  assert.strictEqual(bulkNames[0].bulkFields.furigana.value, "");
});
