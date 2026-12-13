// 選手DBの一般公開(/players)の回帰テスト。未成年を含む名簿を出すので、出す項目の限定を重点的に守らせる。
//
// 守らせる不変条件:
//   ① 一覧は固定のページ分け(1ページ50人)。1回の要求で全員は返さない。全員をページでたどれる
//   ② 一覧・学校・選手ページの項目は許可リストだけ。ふりがな・内部ID・メモ・性別・Eloなどが応答のどこにも出ない
//   ③ 統合済みの選手は出ない
//   ④ 選手ページ: 棄権・不戦勝の別表示、相手の所属(不明は「所属不明」)、年度つきの大会名、年度別成績
//   ⑤ pid は内部IDに戻せない不透明な値
//   ⑥ HTTP: noindex(ヘッダー)、回数制限、申込集計モードでも読める
//   ⑪ 名鑑(旧デザイン)用の項目: 男女・「あ行」の見出し・成績・並び(ふりがなの文字は出さない)
//   ⑧ HTTP: 既定は非公開。未ログインには /api/pub/ が404、/players は名鑑(/viewer#search)へ転送、名鑑の画面は申込案内へ。
//      ログイン中の運営は見られる。オーナーが切り替えると、申込集計モードでも名鑑だけが全員に見え(他のタブのAPIは閉じたまま)、記録が残る
// 実行: NODE_OPTIONS='--require ./test/_setup.js' node --test test/public-players.test.js
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("fs");
const path = require("path");

process.env.DB_PATH = path.join(require("os").tmpdir(), "ktta_pubpl_" + process.pid + ".db");
process.env.KTTA_APP_MODE = "entry";
process.env.ADMIN_KEY = "fixture-pubpl";
process.env.PUBLIC_PLAYERS_MAX = "30";

const db = require("../db");
const PP = require("../lib/public-players");
const pp = PP.create(db);
after(() => { for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(process.env.DB_PATH + ext, { force: true }); } catch (e) {} } });

const SECRET_KANA = "ひみつふりがな";
const SECRET_NOTE = "内部メモ秘密";
const EV = "男子シングルス";
const m = (pos, p1, t1, p2, t2, result) => ({ bracket_round: 1, bracket_pos: pos, player1_name: p1, player1_team: t1,
  player2_name: p2, player2_team: p2 === "BYE" ? "" : t2, result });
const res = (w, l, extra) => ({ winner_name: w, loser_name: l, winner_sets: 3, loser_sets: 1, sets: [[11, 5], [11, 7], [7, 11], [11, 9]], ...(extra || {}) });

let T, A, ids = {};
test("下ごしらえ: 130人の登録+1大会", () => {
  for (let i = 0; i < 130; i++) {
    db.createPlayer({ name: "公開 " + String(i).padStart(3, "0"), furigana: SECRET_KANA + i, team: i < 60 ? "検証中学校" : "検証クラブ", branch: "釧路",
      gender: "female", category: i < 60 ? "middle" : "general", note: SECRET_NOTE });
  }
  const mk = (name, team) => db.createPlayer({ name, furigana: SECRET_KANA, team, branch: "釧路", gender: "male", category: "middle", note: SECRET_NOTE });
  A = mk("本人 太郎", "検証中学校"); mk("相手 一郎", "検証中学校"); mk("棄権 二郎", "検証中学校"); mk("不明 三郎", "");
  const dup = db.createPlayer({ name: "統合 元", team: "検証中学校", branch: "釧路", gender: "male", category: "middle" });
  const keep = db.createPlayer({ name: "統合 先", team: "検証中学校", branch: "釧路", gender: "male", category: "middle" });
  const mg = db.mergePlayers(keep.id, dup.id, {}); assert.ok(mg.ok, mg.error);
  T = db.createTournament({ name: "検証新人戦", date: "2026-11-22", public_view_enabled: true });
  const r = db.importBracket(T.id, { format: "tabletennis-bracket-v1", event: EV, bracket_size: 4, matches: [
    m(0, "本人 太郎", "検証中学校", "相手 一郎", "検証中学校", res("本人 太郎", "相手 一郎")),
    m(1, "棄権 二郎", "検証中学校", "不明 三郎", "", res("不明 三郎", "棄権 二郎", { winner_sets: 0, loser_sets: 0, sets: [], walkover: true })),
    { bracket_round: 2, bracket_pos: 0, player1_name: "本人 太郎", player1_team: "検証中学校", player2_name: "不明 三郎", player2_team: "",
      result: res("不明 三郎", "本人 太郎", { winner_sets: 3, loser_sets: 0, sets: [] }) } ] });
  assert.ok(!r.error, r.error);
  pp._reset();
});

test("① 一覧は固定の50人ずつ。全員をページでたどれる。範囲外のページは端に寄せる", () => {
  const p1 = pp.listPlayers({});
  assert.equal(p1.per_page, 50);
  assert.equal(p1.items.length, 50, "1回で返すのは50人まで");
  assert.ok(p1.total >= 134 && p1.pages >= 3);
  const seen = new Set();
  for (let pg = 1; pg <= p1.pages; pg++) pp.listPlayers({ page: pg, sort: "kana" }).items.forEach(x => seen.add(x.pid));
  assert.equal(seen.size, p1.total, "全ページをたどると全員になる(重複なし)");
  assert.equal(pp.listPlayers({ page: 9999 }).page, p1.pages);
  assert.equal(pp.listPlayers({ page: -5 }).page, 1);
  assert.ok(pp.listPlayers({ limit: 100000, per_page: 100000 }).items.length <= 50, "件数の指定では増やせない");
  assert.equal(pp.listPlayers({ q: "公開 07" }).total, 10);
  assert.equal(pp.listPlayers({ category: "middle", school: "検証クラブ" }).total, 0);
});

test("② 許可リスト以外の項目が、どの応答にも出ない", () => {
  const lists = [pp.listPlayers({}), pp.listPlayers({ sort: "kana", page: 2 }), pp.listPlayers({ q: "本人" }), pp.listSchools({ group: "middle" }), pp.listSchools({})];
  const top = new Set(PP.LIST_TOP_KEYS);
  lists.slice(0, 3).forEach(d => {
    Object.keys(d).forEach(k => assert.ok(top.has(k), "一覧の上位項目: " + k));
    d.items.forEach(x => assert.deepEqual(Object.keys(x).sort(), PP.LIST_KEYS.slice().sort()));
  });
  const me = pp.listPlayers({ q: "本人 太郎" }).items[0];
  const page = pp.playerPage(me.pid);
  assert.deepEqual(Object.keys(page).sort(), PP.DETAIL_KEYS.slice().sort());
  page.tournaments.forEach(t => {
    assert.deepEqual(Object.keys(t).sort(), PP.GROUP_KEYS.slice().sort());
    t.rows.forEach(r => assert.deepEqual(Object.keys(r).sort(), PP.ROW_KEYS.slice().sort()));
  });
  const dumps = JSON.stringify([lists, page, pp.listTournaments(() => true)]);
  [SECRET_KANA, SECRET_NOTE, "furigana", "rating", "player_no", "note", "merged", "email", "tel", "birth"].forEach(w =>
    assert.ok(!dumps.includes(w), "応答に含まれてはいけない: " + w));
  // 男女は「male/female/空」だけ。ふりがなの文字は出さず、見出し用の「あ行」だけ(2026-12-02 オーナー承認)
  lists.slice(0, 3).forEach(d => d.items.forEach(x => {
    assert.ok(["male", "female", ""].includes(x.gender), "gender: " + x.gender);
    assert.match(x.kana_row, /^(あ行|か行|さ行|た行|な行|は行|ま行|や行|ら行|わ行|他)$/);
  }));
  // 内部ID(選手・大会・試合)が出ない
  const internal = [A.id, T.id, ...db.getPlayers({}).slice(0, 20).map(p => p.id), ...db.getTournament(T.id).matches.map(x => x.id)];
  internal.forEach(id => assert.ok(!dumps.includes(id), "内部IDが出ている: " + id));
});

test("③ 統合済みの選手は出ない", () => {
  assert.equal(pp.listPlayers({ q: "統合 元" }).total, 0);
  assert.equal(pp.listPlayers({ q: "統合 先" }).total, 1);
});

test("名鑑の先頭文字: 読みと英字表示名からページ分け前に絞り、非公開選手や読みを返さない", () => {
  const person = (id, name, furigana = "", extra = {}) =>
    ({ id, name, furigana, team:"検証所属", gender:"female", ...extra });
  const entries = [
    ...Array.from({length:52}, (_,i) => person("u"+i, "検証 " + i, "う" + i)),
    person("a1", "赤木 検証", "あかぎてすと"), person("a2", "井上 検証", "ｲﾉｳｴﾃｽﾄ"),
    person("k", "岸 検証", "ｶﾞﾝﾃｽﾄ"), person("p", "はしだ 検証", "ぱしだてすと"),
    person("small", "綿 検証", "ヮタ"), person("kana-display", "カナ 検証"),
    person("l1", "Ｂｅｔａ Sample", "べーた"), person("l2", "Émile Sample"),
    person("o", "読未設定"), person("latin-not-prefix", "山本 Beta", "やまもと"),
    person("off", "Ｂ非公開", "あひこうかい", { historical_roster_private:1 }),
  ];
  const list = PP.create({
    kvGet: () => "初期文字の合成データ", getDirectoryPlayers: () => entries, getDirectoryTournaments: () => [], getDirectoryMatchSides: () => [], getPlayer: () => null
  });
  const names = (initial, query = {}) => list.listPlayers({ initial, sort:"kana", ...query }).items.map(p => p.name);
  assert.deepEqual(names("あ"), ["赤木 検証"]);
  assert.deepEqual(names("い"), ["井上 検証"]);
  assert.deepEqual(new Set(names("か")), new Set(["カナ 検証","岸 検証"]));
  assert.deepEqual(names("ﾊﾟ"), ["はしだ 検証"]);
  assert.deepEqual(names("わ行"), ["綿 検証"]);
  assert.deepEqual(names("ｂ"), ["Ｂｅｔａ Sample"]);
  assert.deepEqual(names("E"), ["Émile Sample"]);
  assert.deepEqual(names("other"), ["読未設定"]);
  assert.deepEqual(names("B",{q:"検証所属",gender:"male"}), []);
  assert.deepEqual(new Set(names("B",{q:"Sample",gender:"female"})), new Set(["Ｂｅｔａ Sample","Émile Sample"]));
  assert.deepEqual(names("A",{q:"赤木"}), ["赤木 検証"]);
  assert.deepEqual(names("B",{q:"あかぎ"}), ["赤木 検証"]);
  assert.deepEqual(names("あ行",{q:"Ｂ非公開"}), []);
  assert.equal(list.listPlayers({initial:"B",q:"検証所属",sort:"gender"}).sort,"kana");
  assert.equal(list.listPlayers({initial:"B",q:"　",sort:"gender"}).total,1);
  const page = list.listPlayers({initial:"あ行",page:2});
  assert.equal(page.total,54);
  assert.equal(page.items.length,4);
  assert.equal(list.listPlayers({initial:"ふりがな全文"}).total, entries.length-1, "不明なフィルターは無視する");
  assert.deepEqual(Object.keys(page.items[0]).sort(), PP.LIST_KEYS.slice().sort());
  assert.ok(!JSON.stringify(page).includes("あかぎてすと"));
});

test("大会名と氏名・所属・かなを組み合わせて公開済みの出場選手だけを探す", () => {
  const matches = q => pp.listPlayers({ tournament: "２０２６年度 検証新人", ...q });
  assert.equal(matches({}).total, 4);
  assert.equal(matches({ q: "本 人太郎" }).total, 1);
  assert.equal(matches({ initial:"B" }).total, 4, "大会名検索も先頭文字の選択に関係なく結果を返す");
  assert.equal(matches({ q: "ﾋﾐﾂ ﾌﾘｶﾞﾅ" }).total, 4);
  assert.equal(matches({ q: "該当なし" }).total, 0);
  db.updateTournament(T.id, { public_view_enabled: false });
  try {
    assert.deepEqual(matches({}), pp.listPlayers({ tournament: "存在しない大会" }));
    assert.equal(pp.listPlayers({ q: "本人太郎" }).items[0].wins, 0);
  } finally { db.updateTournament(T.id, { public_view_enabled: true }); }
});

test("性別未設定を男子として数えない", () => {
  const fake = PP.create({ ...db, getDirectoryPlayers: () => [
    {id:"a", name:"検証甲", gender:"male"}, {id:"b", name:"検証乙", gender:"female"}, {id:"c", name:"検証丙", gender:""}],
    getPlayer: () => null });
  assert.deepEqual(fake.listPlayers({}).counts, {male:1, female:1, unknown:1});
  assert.equal(fake.listPlayers({ gender:"male" }).total, 1);
});

test("④⑤ 選手ページ: 棄権・不戦勝・相手の所属・年度つき大会名・年度別成績。pid は内部IDに戻せない", () => {
  const me = pp.listPlayers({ q: "本人 太郎" }).items[0];
  assert.notEqual(me.pid, A.id);
  assert.match(me.pid, /^[0-9a-f]{20}$/);
  assert.equal(pp.pidOf(A.id), me.pid, "同じ選手は同じpid");
  assert.equal(pp.playerPage("0".repeat(20)), null);
  assert.equal(pp.playerPage("../etc/passwd"), null);
  const d = pp.playerPage(me.pid);
  assert.equal(d.name, "本人 太郎"); assert.equal(d.category_label, "中学生");
  assert.deepEqual(d.years, [{ year: "2026年度", tournaments: 1, wins: 1, losses: 1 }]);
  assert.equal(d.tournaments[0].label, "2026年度 検証新人戦");
  assert.equal(d.tournaments[0].date, "2026-11-22");
  assert.equal(d.tournaments[0].year, "2026年度");
  assert.equal(d.tournaments[0].kind, "singles");
  const rows = d.tournaments[0].rows;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].result, "win"); assert.equal(rows[0].score, "3-1"); assert.deepEqual(rows[0].sets, ["11-5", "11-7", "7-11", "11-9"]);
  assert.equal(rows[0].opp_team, "検証中学校");
  assert.equal(rows[1].result, "loss"); assert.equal(rows[1].score, "0-3"); assert.equal(rows[1].opp_team, "所属不明", "相手の所属が分からなければ「所属不明」");
  assert.ok(d.same_school.length > 0 && d.same_school.every(s => Object.keys(s).sort().join() === "name,pid"));
  // 棄権した選手: 勝敗に入れず「棄権」、相手は「不戦勝」
  const q = pp.playerPage(pp.listPlayers({ q: "棄権 二郎" }).items[0].pid);
  assert.equal(q.tournaments[0].rows[0].result, "withdrew"); assert.equal(q.tournaments[0].rows[0].score, null);
  assert.deepEqual([q.wins, q.losses], [0, 0]);
  assert.deepEqual(q.years[0].tournaments, 1, "棄権の大会も出場に数える");
  const w = pp.playerPage(pp.listPlayers({ q: "不明 三郎" }).items[0].pid);
  assert.equal(w.tournaments[0].rows.find(r => r.result === "walkover_win").opp_name, "棄権 二郎");
});

test("⑨ 選手ページは非公開大会の通常勝敗・不戦勝・年度集計を除外する", async t => {
  const privateMatch = db.createTournament({ name: "非公開検証戦", date: "2026-10-01" });
  const imported = db.importBracket(privateMatch.id, { format: "tabletennis-bracket-v1", event: EV, bracket_size: 4, matches: [
    m(0, "本人 太郎", "検証中学校", "相手 一郎", "検証中学校", res("本人 太郎", "相手 一郎")),
    { bracket_round: 2, bracket_pos: 0, player1_name: "本人 太郎", player1_team: "検証中学校", player2_name: "不明 三郎", player2_team: "",
      result: res("不明 三郎", "本人 太郎") } ] });
  assert.ok(!imported.error, imported.error);
  const privateWalkover = db.createTournament({ name: "非公開不戦勝戦", date: "2025-11-22" });
  const wo = db.importBracket(privateWalkover.id, { format: "tabletennis-bracket-v1", event: EV, bracket_size: 2, matches: [
    m(0, "本人 太郎", "検証中学校", "棄権 二郎", "検証中学校", res("本人 太郎", "棄権 二郎", { winner_sets: 0, loser_sets: 0, sets: [], walkover: true })) ] });
  assert.ok(!wo.error, wo.error);
  const full = db.getPlayer(A.id);
  assert.equal(full.matches.filter(m => m.tournament_id === privateMatch.id).length, 2, "非公開の通常勝敗がDBに存在する");
  assert.equal(full.walkovers.filter(m => m.tournament_id === privateWalkover.id).length, 1, "非公開の不戦勝がDBに存在する");
  const pid = pp.pidOf(A.id);

  await t.test("通常勝敗の詳細は公開大会だけ", () => {
    const page = pp.playerPage(pid);
    assert.deepEqual(page.tournaments.map(x => x.label), ["2026年度 検証新人戦"]);
    assert.deepEqual(page.tournaments[0].rows.map(x => x.result), ["win", "loss"]);
  });
  await t.test("非公開の不戦勝と棄権は双方の詳細に出ない", () => {
    assert.equal(pp.playerPage(pid).tournaments.flatMap(x => x.rows).some(x => x.result === "walkover_win"), false);
    const withdrew = pp.playerPage(pp.listPlayers({ q: "棄権 二郎" }).items[0].pid);
    assert.deepEqual(withdrew.tournaments.map(x => x.label), ["2026年度 検証新人戦"]);
    assert.equal(withdrew.tournaments[0].rows.length, 1);
  });
  await t.test("年度別の大会数・勝敗と通算勝敗に非公開大会を数えない", () => {
    const page = pp.playerPage(pid);
    assert.deepEqual(page.years, [{ year: "2026年度", tournaments: 1, wins: 1, losses: 1 }]);
    assert.deepEqual([page.wins, page.losses], [1, 1]);
  });
  await t.test("渡された大会公開判定を詳細と年度集計に適用する", () => {
    const custom = PP.create(db, { isPublicTournament: tournament => tournament.id === privateWalkover.id });
    const page = custom.playerPage(pid);
    assert.deepEqual(page.tournaments.map(x => x.label), ["2025年度 非公開不戦勝戦"]);
    assert.equal(page.tournaments[0].rows[0].result, "walkover_win");
    assert.deepEqual(page.years, [{ year: "2025年度", tournaments: 1, wins: 0, losses: 0 }]);
    const denied = PP.create(db, { isPublicTournament: () => false }).playerPage(pid);
    assert.deepEqual(denied.tournaments, []);
    assert.deepEqual(denied.years, []);
    assert.deepEqual([denied.wins, denied.losses], [0, 0]);
  });
  await t.test("公開を取り消した大会は次の取得から詳細と年度集計に出ない", () => {
    try {
      db.updateTournament(T.id, { public_view_enabled: false });
      const page = pp.playerPage(pid);
      assert.deepEqual(page.tournaments, []);
      assert.deepEqual(page.years, []);
      assert.deepEqual([page.wins, page.losses], [0, 0]);
    } finally {
      db.updateTournament(T.id, { public_view_enabled: true });
    }
  });
});

test("⑩ 非公開大会でも確認済みの履歴試合だけを選手戦績に公開し、取り消せる", () => {
  const tournament = db.createTournament({ name: "履歴照合戦", date: "2026-08-02" });
  const imported = db.importBracket(tournament.id, { format: "tabletennis-bracket-v1", event: EV, bracket_size: 4, matches: [
    m(0, "本人 太郎", "検証中学校", "相手 一郎", "検証中学校", res("本人 太郎", "相手 一郎")),
    m(1, "本人 太郎", "検証中学校", "不明 三郎", "", res("本人 太郎", "不明 三郎")),
  ] });
  assert.ok(!imported.error, imported.error);
  const match = db.getTournament(tournament.id).matches.find(x => x.winner_name === "本人 太郎" && x.loser_name === "相手 一郎");
  assert.ok(match);
  const sqlite = new (require("better-sqlite3"))(process.env.DB_PATH);
  const pid = pp.pidOf(A.id);
  const rows = () => pp.playerPage(pid).tournaments.filter(x => x.label.includes("履歴照合戦")).flatMap(x => x.rows);
  const winsInList = () => pp.listPlayers({q:"本人 太郎"}).items.find(p=>p.pid===pid).wins;
  try {
    assert.equal(rows().length, 0, "既定では非公開");
    const before = winsInList();
    sqlite.prepare("UPDATE matches SET public_player_history=1 WHERE id=?").run(match.id);
    assert.equal(rows().length, 0, "原本確認の印がなければ公開しない");
    sqlite.prepare("UPDATE matches SET result_source='historical_pdf' WHERE id=?").run(match.id);
    assert.equal(rows().length, 1, "確認済みの1試合だけ表示");
    assert.equal(rows()[0].opp_name, "相手 一郎");
    assert.equal(pp.playerPage(pid).years[0].wins, 2, "年度集計にも反映");
    assert.equal(winsInList(), before+1, "同じ公開大会の設定でも別接続からの結果更新を一覧へ反映");
    assert.equal(pp.listTournaments(t => Number(t.public_view_enabled) === 1).items.some(x => x.label.includes("履歴照合戦")), false, "大会一覧は非公開のまま");
    sqlite.prepare("UPDATE matches SET public_player_history=0 WHERE id=?").run(match.id);
    assert.equal(rows().length, 0, "個別公開の取り消しは即時反映");
    assert.equal(winsInList(), before, "一覧の集計も即時反映");
  } finally {
    sqlite.close();
  }
});

test("詳細の大会キーと種目種別: 年度境界、同名・同日開催、混合と団体、ダブルスの相方", () => {
  const names = ["検証 選手", "検証 相方", "検証 対戦"];
  const [id, partner, opp] = names.map((_, i) => "internal-test-" + i);
  const tours = ["tournament-test-1", "tournament-test-2", "tournament-test-3"];
  const win = (tid, date, event, extra = {}) => ({
    tournament_id: tid, tournament_name: "検証杯", tournament_date: date, event,
    winner_id: id, loser_id: opp, loser_name: names[2], status: "completed", ...extra,
  });
  const read = PP.create({
    kvGet: () => "fixture-secret",
    getDirectoryPlayers: () => [{id, name:names[0]}, {id:partner, name:names[1]}, {id:opp, name:names[2]}],
    getDirectoryTournaments: () => tours.map(id => ({id, public_view_enabled:1, event_config:'[{"name":"一般の部","type":"singles"}]'})),
    getPlayer: () => ({matches:[
      win(tours[0], "2027-04-01", "一般の部"),
      win(tours[0], "2027-04-01", "女子一般", {winner_partner_id:partner, winner_partner_name:names[1]}),
      win(tours[1], "2027-04-01", "混合ダブルス", {winner_partner_id:partner, winner_partner_name:names[1]}),
      win(tours[2], "2027-03-31", "男子団体"),
    ]}),
  });
  const page = read.playerPage(read.pidOf(id));
  const byEvent = Object.fromEntries(page.tournaments.map(t => [t.event, t]));
  assert.deepEqual(page.tournaments.map(t => t.kind), ["doubles", "singles", "mixed", "other"]);
  assert.equal(byEvent["男子団体"].year, "2026年度");
  assert.equal(byEvent["一般の部"].year, "2027年度");
  assert.match(byEvent["一般の部"].key, /^[0-9a-f]{20}$/);
  assert.equal(byEvent["一般の部"].key, byEvent["女子一般"].key);
  assert.notEqual(byEvent["一般の部"].key, byEvent["混合ダブルス"].key);
  assert.equal(byEvent["女子一般"].rows[0].partner_pid, read.pidOf(partner));
  assert.equal(byEvent["女子一般"].rows[0].score, null);
  const dump = JSON.stringify(page);
  assert.ok(![id, partner, opp, ...tours].some(key => dump.includes(key)));
});

test("⑦ 「個人」「○○個人」は所属なしの人。クラブとして一覧に出さず、同じ学校の選手にも並べない", () => {
  const mk = (name, team) => db.createPlayer({ name, furigana: SECRET_KANA, team, branch: "釧路", gender: "male", category: "general", note: SECRET_NOTE });
  mk("個人 甲", "個人"); mk("個人 乙", "個人"); mk("個人 丙", "苫小牧個人");
  pp._reset();
  const teams = pp.listSchools({}).items.map(x => x.team);
  assert.ok(!teams.includes("個人") && !teams.includes("苫小牧個人"), "学校・クラブ一覧に出さない");
  assert.equal(pp.listPlayers({ school: "個人" }).total, 0, "「個人」を学校として指定しても出ない");
  const kou = pp.listPlayers({ q: "個人 甲" }).items[0];
  assert.equal(kou.team, PP.INDIVIDUAL_LABEL, "所属は「所属なし(個人)」と表示");
  assert.equal(pp.playerPage(kou.pid).team, PP.INDIVIDUAL_LABEL);
  assert.deepEqual(pp.playerPage(kou.pid).same_school, [], "同じ学校の選手は出さない");
  assert.equal(pp.listPlayers({ q: "個人 丙" }).items[0].team, PP.INDIVIDUAL_LABEL, "苫小牧個人も同じ");
  assert.ok(pp.listPlayers({ sort: "kana" }).total >= 137, "全員の一覧には残る");
  assert.ok(!JSON.stringify(pp.listPlayers({ q: "個人" })).includes('"team":"個人"'), "「個人」の文字列を所属として返さない");
});

// ── HTTP(待ち受けずに、リクエストを直接アプリへ渡す。サンドボックスでもCIでも同じに動く) ──
const { IncomingMessage, ServerResponse } = require("http");
const { Socket } = require("net");
const call = (app, method, url, headers, body) => new Promise((resolve) => {
  const sock = new Socket(); Object.defineProperty(sock, "remoteAddress", { value: "127.0.0.1" });
  const req = new IncomingMessage(sock); req.method = method; req.url = url; req.headers = { host: "localhost" };
  Object.entries(headers || {}).forEach(([k, v]) => { req.headers[k.toLowerCase()] = v; });
  if (body != null) req.headers["content-length"] = String(Buffer.byteLength(body));
  const res = new ServerResponse(req); res.assignSocket(sock); const ch = [];
  res.write = (c) => { ch.push(Buffer.from(c)); return true; };
  res.end = (c) => { if (c) ch.push(Buffer.from(c)); resolve({ status: res.statusCode, headers: res.getHeaders(), text: Buffer.concat(ch).toString("utf8") }); };
  app(req, res); if (body != null) req.push(body); req.push(null);
});

// 回数制限(1分30回)は ⑥ が使い切るので、公開の入り切りを確かめる⑧を先に置く
test("⑧ HTTP: 既定は非公開(未ログインは404・名鑑は準備中)・運営は確認できる・オーナーの切り替えと記録・戻せる", async () => {
  db.kvSet("public_players_enabled", "");   // 既定=非公開に戻す
  const { app } = require("../server");
  const get = (p, headers) => call(app, "GET", p, headers);
  const adm = { "X-Admin-Key": process.env.ADMIN_KEY };
  const pid = pp.listPlayers({}).items[0].pid;
  // 非公開: 未ログインには、API を「無い」ものとして返す(URLを知っていても見られない)
  for (const p of ["/api/pub/players", "/api/pub/schools", "/api/pub/tournaments", "/api/pub/players/" + pid]) {
    const r = await get(p);
    assert.equal(r.status, 404, p + " は非公開の間は404");
    assert.equal(r.headers["cache-control"], "no-store");
  }
  assert.equal(JSON.parse((await get("/api/pub/players")).text).error, "見つかりません", "選手の情報を一切含まない");
  // 11/24の /players は、名鑑(/viewer の「選手データベース」)へ転送する。公開前の名鑑は「準備中」を出す
  for (const p of ["/players", "/players/", "/players/index.html", "/players/x"]) {
    const r = await get(p);
    assert.equal(r.status, 302, p); assert.equal(r.headers.location, "/viewer#search");
  }
  // 申込集計モード: 公開前の /viewer は申込案内へ。運営は確認のため開ける
  assert.equal((await get("/viewer")).status, 302); assert.equal((await get("/viewer")).headers.location, "/entry");
  assert.equal((await get("/viewer", adm)).status, 200, "運営は公開前でも名鑑を確認できる");
  // ログイン中の運営は、公開前でも API で確認できる(共有キャッシュには残さない)
  const pv = await get("/api/pub/players", adm);
  assert.equal(pv.status, 200); assert.equal(pv.headers["cache-control"], "private, no-store");
  assert.equal(pv.headers["x-pub-preview"], "1", "確認用の帯を出す目印");
  assert.equal((await get("/api/pub/players?preview=1",adm)).text,pv.text,
    "公開前の運営に開く名鑑と一般公開プレビューの内容が一致する");
  assert.match(pv.headers["x-robots-tag"] || "", /noindex/);
  // 切り替えは管理者以外には出来ない
  const post = (body, headers) => call(app, "POST", "/api/owner/public-players", { "Content-Type": "application/json", Origin: "http://localhost", ...(headers || {}) }, JSON.stringify(body));
  assert.ok([401, 403].includes((await post({ enabled: true })).status), "未ログインでは切り替えられない");
  assert.ok([401, 403].includes((await get("/api/owner/public-players")).status), "状態も未ログインには見せない");
  assert.equal((await get("/api/pub/players")).status, 404, "失敗した切り替えで公開されていない");
  assert.equal((await post({ enabled: "yes" }, adm)).status, 400, "true/false 以外は受け付けない");
  // 公開する: 全員が名鑑と API を見られる。noindex・公開項目はそのまま
  const on = await post({ enabled: true, operator: "own01" }, adm);
  assert.equal(on.status, 200);
  const st = JSON.parse(on.text);
  assert.equal(st.enabled, true); assert.ok(st.changed_at); assert.equal(st.changed_by, "own01"); assert.equal(st.history.length, 1);
  const pub = await get("/api/pub/players");
  assert.equal(pub.status, 200); assert.match(pub.headers["x-robots-tag"] || "", /noindex/); assert.equal(pub.headers["cache-control"], "no-store"); assert.equal(pub.headers["x-pub-preview"], undefined);
  const syncing = db.createPlayer({name:"連動 検証",team:"旧検証クラブ"});
  const publicPath = "/api/pub/players/" + pp.pidOf(syncing.id);
  assert.equal(JSON.parse((await get(publicPath)).text).team, "旧検証クラブ");
  const edited = await call(app,"PUT","/api/players/"+syncing.id,{...adm,"Content-Type":"application/json"},
    JSON.stringify({name:"連動 訂正",team:"新検証クラブ",branch:"検証支部",note:SECRET_NOTE,furigana:SECRET_KANA}));
  assert.equal(edited.status, 200);
  const live = JSON.parse((await get("/api/pub/players?q="+encodeURIComponent("連動 訂正"))).text);
  assert.equal(live.total,1);
  assert.equal(live.items[0].team,"新検証クラブ");
  const detail = await get(publicPath);
  assert.equal(detail.status,200);
  assert.equal(JSON.parse(detail.text).name,"連動 訂正");
  assert.ok(!detail.text.includes(SECRET_NOTE) && !detail.text.includes(SECRET_KANA));
  const privatePlayer = db.createPlayer({name:"連動 非公開",team:"旧検証クラブ",gender:"male",note:SECRET_NOTE},{historicalRosterPrivate:true});
  const privatePath = "/api/pub/players/"+pp.pidOf(privatePlayer.id);
  const historyCup = db.createTournament({name:"合成の非公開大会",date:"2026-10-01",status:"archived",public_view_enabled:false});
  const historySql = new (require("better-sqlite3"))(process.env.DB_PATH);
  try {
    historySql.prepare(`INSERT INTO matches(id,tournament_id,event,round,status,result_source,winner_id,loser_id,
      winner_name,loser_name,winner_sets,loser_sets,public_player_history)
      VALUES('preview-history',?,?,'決勝','completed','historical_pdf',?,?,?, ?,3,2,0)`)
      .run(historyCup.id,EV,privatePlayer.id,A.id,privatePlayer.name,A.name);
    assert.equal((await get(privatePath+"?preview=1")).status,404, "公開中も一般公開プレビューには認証が必要");
    const profile = await get(privatePath+"?preview=1",adm);
    assert.equal(profile.text,(await get(privatePath)).text,"公開ページとプレビューは同じ項目・戦績を返す");
    assert.equal(profile.status,200);
    assert.equal(profile.headers["cache-control"],"private, no-store");
    assert.equal(profile.headers["x-pub-preview"],"1");
    assert.ok(!profile.text.includes(SECRET_NOTE) && !profile.text.includes(privatePlayer.id));
    assert.equal(JSON.parse(profile.text).tournaments[0].rows[0].score,"3-2");
    assert.deepEqual(Object.keys(JSON.parse(profile.text)).sort(),PP.DETAIL_KEYS.slice().sort());
    assert.deepEqual(Object.keys(JSON.parse(profile.text).tournaments[0].rows[0]).sort(),PP.ROW_KEYS.slice().sort());
    const byTournament = pp.listPlayers({tournament:"合成の非公開大会"});
    assert.ok(byTournament.items.some(p=>p.pid===pp.pidOf(privatePlayer.id)));
    assert.ok(!pp.listTournaments().items.some(t=>t.label.includes("合成の非公開大会")));
    const corrected = await call(app,"PUT","/api/players/"+privatePlayer.id,{...adm,"Content-Type":"application/json"},
      JSON.stringify({name:"連動 確認専用",team:"新検証クラブ"}));
    assert.equal(corrected.status,200);
    historySql.prepare("UPDATE matches SET loser_sets=1 WHERE id='preview-history'").run();
    const q = "/api/pub/players?q="+encodeURIComponent("連動 確認専用");
    const previewList = JSON.parse((await get(q+"&preview=1",adm)).text);
    assert.equal(previewList.total,1);
    assert.equal(previewList.items[0].team,"新検証クラブ");
    assert.deepEqual(previewList,JSON.parse((await get(q)).text));
    assert.equal(JSON.parse((await get(privatePath)).text).tournaments[0].rows[0].score,"3-1");
    assert.equal(db.getPlayer(privatePlayer.id).historical_roster_private,1);
    historySql.prepare("UPDATE matches SET review_state='recheck' WHERE id='preview-history'").run();
    assert.equal((await get(privatePath)).status,404);
    assert.equal((await get(privatePath+"?preview=1",adm)).status,404);
    assert.equal(pp.listPlayers({tournament:"合成の非公開大会"}).total,0);
    historySql.prepare("UPDATE matches SET result_source='historical_manual', review_state='confirmed', is_walkover=1 WHERE id='preview-history'").run();
    const walkover = pp.playerPage(pp.pidOf(privatePlayer.id)).tournaments[0].rows[0];
    assert.equal(walkover.result,"walkover_win");
    assert.equal(walkover.score,null);
    // 取込や結果訂正と同じく別接続から更新する。公開の一覧・詳細が直前のキャッシュを使い続けないこと。
    historySql.prepare(`INSERT INTO matches(id,tournament_id,event,round,status,result_source,winner_id,loser_id,
      winner_name,loser_name,winner_sets,loser_sets)
      VALUES('public-history-sync',?,?,'決勝','completed','historical_pdf',?,?,?, ?,3,0)`)
      .run(T.id,EV,syncing.id,A.id,"連動 訂正",A.name);
    const publicListPath="/api/pub/players?q="+encodeURIComponent("連動 訂正");
    assert.equal(JSON.parse((await get(publicListPath)).text).items[0].wins,1);
    assert.equal(JSON.parse((await get(publicPath)).text).tournaments[0].rows[0].score,"3-0");
    historySql.prepare("UPDATE matches SET status='void' WHERE id='public-history-sync'").run();
    assert.equal(JSON.parse((await get(publicListPath)).text).items[0].wins,0);
    assert.deepEqual(JSON.parse((await get(publicPath)).text).tournaments,[]);
  } finally { historySql.close(); }
  assert.equal(db.deletePlayer(syncing.id).ok,true);
  assert.equal((await get(publicPath)).status,404);
  const vw = await get("/viewer");
  assert.equal(vw.status, 200, "公開中は、申込集計モードでも名鑑の画面が開く");
  assert.ok(vw.text.includes("選手名鑑") && vw.text.includes("entry-only"), "名鑑の画面(申込集計モードでは選手データベースだけを出す)");
  assert.equal((await get("/viewer/", {})).status, 200);
  assert.equal((await get("/api/public/tournaments")).status, 404, "他のタブの API は、申込集計モードのまま閉じている");
  assert.equal((await get("/api/public/players")).status, 404, "旧の選手名簿APIは閉じたまま");
  assert.equal((await get("/viewer/live")).status, 302, "観戦ページは閉じたまま");
  assert.equal((await get("/")).status, 302);
  assert.ok(!JSON.stringify(JSON.parse((await get("/api/pub/players?page=1")).text)).includes(SECRET_KANA), "公開しても、ふりがな等は出ない");
  // 非公開にもどす: 直ちに404、記録は2件
  const off = JSON.parse((await post({ enabled: false, operator: "own02" }, adm)).text);
  assert.equal(off.enabled, false); assert.equal(off.changed_by, "own02"); assert.equal(off.history.length, 2);
  assert.equal(off.history[1].by, "own01", "前の切り替えの記録が残る");
  assert.equal((await get("/api/pub/players")).status, 404);
  assert.equal((await get("/viewer")).status, 302);
  assert.equal(JSON.parse(db.kvGet("public_players_log")).length, 2);
});

test("⑥ HTTP: noindex・申込集計モードで読める・回数制限・一括取得できない", async () => {
  db.kvSet("public_players_enabled", "1");   // 公開した状態での挙動(既定は非公開。⑧で確かめる)
  const { app } = require("../server");
  const get = (p) => call(app, "GET", p);
  const list = await get("/api/pub/players");
  assert.equal(list.status, 200, "申込集計モードでも読める");
  assert.match(list.headers["x-robots-tag"] || "", /noindex/);
  const body = JSON.parse(list.text);
  assert.equal(body.items.length, 50);
  assert.equal((await get("/api/pub/players/" + "f".repeat(20))).status, 404);
  assert.ok([401, 403].includes((await get("/api/players")).status), "管理用の選手API(氏名・ふりがな入り)は、認証なしでは読めない");
  assert.ok([401, 403].includes((await get("/api/players/" + "f".repeat(20))).status));
  assert.equal((await call(app, "POST", "/api/pub/players", { "Content-Type": "application/json" }, "{}")).status, 404, "読み取りだけ");
  let limited = 0;
  for (let i = 0; i < 40; i++) if ((await get("/api/pub/schools")).status === 429) limited++;
  assert.ok(limited > 0, "回数制限がかかる");
});

test("⑪ 名鑑(旧デザイン)用: 男女で絞れる・並びの種類・男女の人数・一覧の成績が選手ページと同じ・「あ行」の見出し", () => {
  const all = pp.listPlayers({});
  assert.deepEqual(Object.keys(all.counts).sort(), ["female", "male"]);
  assert.equal(all.counts.male + all.counts.female, all.total, "男女の人数の合計=一覧の人数");
  const f = pp.listPlayers({ gender: "female" });
  assert.ok(f.total > 0 && f.total < all.total && f.items.every(x => x.gender === "female"));
  assert.equal(f.counts.male, 0);
  // 並び: ふりがな順の見出しの「行」は、並びの順(あ→か→さ…)でつながる
  const order = ["あ行", "か行", "さ行", "た行", "な行", "は行", "ま行", "や行", "ら行", "わ行", "他"];
  const rows = pp.listPlayers({ sort: "kana" }).items.map(x => order.indexOf(x.kana_row));
  assert.ok(rows.every((v, i) => i === 0 || v >= rows[i - 1]), "あ行から順に並ぶ(50音の順)");
  ["school", "branch", "category", "gender", "kana", "でたらめ"].forEach(sort => assert.ok(pp.listPlayers({ sort }).items.length > 0, sort));
  assert.equal(pp.listPlayers({ sort: "でたらめ" }).sort, "school", "知らない並びは既定へ");
  const g = pp.listPlayers({ sort: "gender" }).items.map(x => (x.gender === "male" ? 0 : 1));
  assert.ok(g.every((v, i) => i === 0 || v >= g[i - 1]), "男子→女子の順");
  // 一覧の成績=選手ページの成績(同じ数え方)
  const me = pp.listPlayers({ q: "本人 太郎" }).items[0], page = pp.playerPage(me.pid);
  assert.deepEqual([me.wins, me.losses, me.appearances], [page.wins, page.losses, page.appearances]);
  assert.ok(me.appearances >= 1 && me.wins + me.losses >= 1);
  assert.equal(PP.kanaRowOf("ぎんじ"), "か行", "濁点は元の仮名の行");
  assert.equal(PP.kanaRowOf("パンダ"), "は行"); assert.equal(PP.kanaRowOf("ABC"), "他"); assert.equal(PP.kanaRowOf(""), "他"); assert.equal(PP.kanaRowOf("ア"), "あ行");
});

test("一覧は個人明細を取得せず、台帳版が変わるまで全ページ共通の集計を使う", () => {
  let reads = 0;
  const directory = PP.create({
    ...db,
    getPlayer() { assert.fail("一覧で個人明細を照会した"); },
    getDirectoryMatchSides() { reads++; return db.getDirectoryMatchSides(); },
  });
  const page = directory.listPlayers({});
  directory.listPlayers({ page: 2 });
  assert.equal(reads, 1);
  assert.equal(page.items.length, 50);
  const info = directory.listPlayers({ q: A.name }).items[0];
  const detail = pp.playerPage(info.pid);
  assert.deepEqual([info.wins, info.losses, info.appearances], [detail.wins, detail.losses, detail.appearances]);
  db.updateTournament(T.id, { public_view_enabled: false });
  try {
    const hidden = directory.listPlayers({ q: A.name }).items[0];
    assert.equal(reads, 2);
    assert.ok(hidden.wins < info.wins);
  } finally {
    db.updateTournament(T.id, { public_view_enabled: true });
  }
});
