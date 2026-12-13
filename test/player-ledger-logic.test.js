"use strict";
// 戦績台帳(admin)の集計規則。合成データのみ。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { describePlayerMatch } = require("../public/shared/player-match-records");

globalThis.TT = { h() { return {}; }, api: {}, toast() {} };
globalThis.describePlayerMatch = describePlayerMatch;
require("../public/admin/player-ledger.js");
const L = globalThis.KTTAPlayerLedger;

const ME = "p-me";
const mk = (o) => L.toGame(ME, Object.assign({ tournament_id: "t1", tournament_date: "2026-05-10", tournament_label: "合成大会", event: "男子シングルス",
  round: "1回戦", status: "completed", winner_id: ME, loser_id: "p-x", winner_sets: 3, loser_sets: 1, winner_name: "検査 一郎", loser_name: "試験 花子" }, o), 0);

test("勝率の母数は確定した勝敗だけ。不戦と未確定は除き、得点記録が無い確定試合は数える。0戦は勝率が出ない", () => {
  const rows = [mk({}), mk({ winner_id: "p-x", loser_id: ME }), mk({ winner_sets: 0, loser_sets: 0 }),
    mk({ is_walkover: 1, winner_sets: 0, loser_sets: 0 }), mk({ is_walkover: 1, winner_id: "p-x", loser_id: ME }), mk({ winner_id: "", loser_id: "" })];
  const t = L.totals(rows);
  assert.deepEqual([t.wins, t.losses, t.walkovers, t.unresolved, t.games], [2, 1, 2, 1, 3]);
  assert.equal(t.rate, "66.7");
  assert.equal(L.totals([]).rate, "—");
  assert.equal(L.totals([mk({ is_walkover: 1 })]).rate, "—", "不戦だけなら勝率は出さない");
});

test("出場数は大会IDで重複を排除する", () => {
  const t = L.totals([mk({}), mk({ round: "2回戦" }), mk({ tournament_id: "t2" })]);
  assert.equal(t.appearances, 2);
});

test("種目別成績は一般・回戦・順位別トーナメントをまとめ、大会IDで出場数を数える", () => {
  const rows = [
    mk({ event: "男子シングルス（１〜４回戦）" }),
    mk({ event: "一般男子シングルス", winner_id: "p-x", loser_id: ME }),
    mk({ event: "男子1位2位トーナメント", tournament_id: "t2" }),
    mk({ event: "男子シングルス Aブロック", tournament_id: "t2", is_walkover: 1 }),
    mk({ event: "１・２位トーナメント", winner_id: "", loser_id: ME }),
    mk({ event: "男子ダブルス（一般）３位・４位決勝トーナメント" }),
    mk({ event: "一般男子ダブルス" }),
    mk({ event: "男子3位4位トーナメント", winner_partner_id: "p-y" }),
    mk({ event: "混合ダブルス（一般）" }),
    mk({ event: "ミックスダブルス" }),
  ];
  const display = L.statsByEvent(rows, "male").map(t =>
    [t.event, t.appearances, t.wins, t.losses, t.walkovers, t.unresolved]);
  assert.deepEqual(display, [
    ["混合ダブルス", 1, 2, 0, 0, 0],
    ["男子ダブルス", 1, 3, 0, 0, 0],
    ["男子シングルス", 2, 2, 1, 1, 1],
  ]);
  assert.equal(rows[0].event, "男子シングルス（１〜４回戦）");
  const women = ["一般女子シングルス", "女子1位2位トーナメント", "1位2位トーナメント", "女子シングルス 第5回戦",
    "女子シングルス 代表決定戦 第2組", "個人戦 シングルス"];
  assert.deepEqual(L.statsByEvent(women.map(event => mk({ event })), "female").map(t => [t.event, t.wins]),
    [["女子シングルス", 6]]);
});

test("種目別成績は少年・学年・年代・部別を統合しない", () => {
  const distinct = ["少年男子 シングルス", "少年女子 シングルス", "ジュニア男子シングルス 1位トーナメント",
    "中1男子シングルス", "男子シングルス（60）1位・2位決勝トーナメント", "13歳以下女子シングルス 代表決定戦",
    "男子シングルス 一般・30歳未満・決勝トーナメント", "混合ダブルス（120）", "男子シングルス（1部）",
    "女子ダブルス（150・160）", "男子団体 1位トーナメント"];
  const rows = distinct.concat("一般男子シングルス").map(event => mk({ event }));
  const grouped = L.statsByEvent(rows, "male");
  assert.deepEqual(new Set(grouped.map(t => t.event)), new Set([...distinct, "男子シングルス"]));
  assert.ok(grouped.every(t => t.wins === 1));
});

test("対戦回数はID単位で上位5名。改名と同姓同名を区別し、同数なら直近の対戦を優先する", () => {
  const players = new Map(["a","b","c","d","e","f"].map(id => [id, { id, name: "合成 選手" }]));
  const rows = [...players.keys()].map((id, i) => mk({ loser_id: id, tournament_date: "2026-06-0" + (i + 1) }));
  rows.push(mk({ loser_id: "a", loser_name: "旧表記", winner_sets: 0, loser_sets: 0 }),
    mk({ winner_id: "a", loser_id: ME }), mk({ winner_id: "b", loser_id: ME, is_walkover: 1 }),
    mk({ loser_id: "c", status: "waiting" }), mk({ winner_id: "", loser_id: ME }),
    mk({ loser_id: "", loser_name: "合成 選手" }), mk({ winner_id: "a", loser_id: "b" }));
  const top = L.topOpponents(rows, players);
  assert.deepEqual(top.map(t => [t.player.id, t.games, t.rank]), [["a",3,1],["f",1,2],["e",1,2],["d",1,2],["c",1,2]]);
  assert.deepEqual([top[0].wins, top[0].losses, top[0].rate], [2,1,"66.7"]);
  assert.deepEqual(L.topOpponents(rows, new Map()), []);
  assert.deepEqual(L.topOpponents([], players), []);
});

test("ダブルスで本人が相方でも対戦した2人に各1回。味方・未照合・同一枠の重複を含めない", () => {
  const players = new Map([ME,"味方","A","B"].map(id => [id, { id, name: id }]));
  const rows = [
    mk({ winner_id: "味方", winner_partner_id: ME, loser_id: "A", loser_partner_id: "B" }),
    mk({ winner_id: "B", winner_partner_id: "A", loser_id: "味方", loser_partner_id: ME }),
    mk({ winner_partner_id: "味方", loser_id: "A", loser_partner_id: "A" }),
    mk({ winner_partner_id: "味方", loser_id: null, loser_partner_id: "B" }),
    mk({ winner_id: "B", loser_id: ME, is_walkover: 1 }),
    mk({ winner_partner_id: "味方", loser_id: ME, loser_partner_id: "味方" }),
  ];
  assert.deepEqual(L.topOpponents(rows, players).map(t => [t.player.id, t.wins, t.losses]), [["A",2,1],["B",2,1]]);
});

test("大会の最高成績: 決勝と書かれた試合だけを決勝とみなし、決勝トーナメント・ブロック決勝は優勝にしない", () => {
  assert.equal(L.bestFinish([mk({ round: "決勝" })]), "優勝");
  assert.equal(L.bestFinish([mk({ round: "決勝", winner_id: "p-x", loser_id: ME })]), "準優勝");
  assert.equal(L.bestFinish([mk({ round: "準決勝", winner_id: "p-x", loser_id: ME })]), "ベスト4");
  assert.equal(L.bestFinish([mk({ round: "準々決勝" })]), "ベスト8");
  assert.equal(L.bestFinish([mk({ round: "決勝トーナメント1回戦" })]), "");
  assert.equal(L.bestFinish([mk({ round: "ブロック決勝" })]), "");
  assert.equal(L.bestFinish([mk({ round: "決勝", winner_id: "", loser_id: "" })]), "", "未確定は出さない");
});

test("年度は4月始まり", () => {
  assert.equal(L.fiscalYear("2026-03-31"), 2025);
  assert.equal(L.fiscalYear("2026-04-01"), 2026);
  assert.equal(L.fiscalYear(""), 0);
});

test("従来一覧と同じ7通りの並べ方で、支部なしや性別未設定の選手も残す", () => {
  const roster = [
    { id: "a", furigana: "あ", branch: "釧路", team: "合成部", category: "general", gender: "female", appearances: 1, rating: 1500 },
    { id: "b", furigana: "い", branch: "釧路支部", team: "合成部", category: "high", gender: "female", appearances: 3, rating: 1500 },
    { id: "c", furigana: "か", team: "", category: "general", gender: "", appearances: 2, rating: 1600 },
    { id: "d", furigana: "さ", team: "合成部", gender: "male" },
  ];
  TT.CATS = [{ l: "高校生" }, { l: "一般" }];
  TT.catLabel = key => key === "high" ? "高校生" : "一般";
  TT.officialBranch = value => /^釧路/.test(value || "") ? "釧路支部" : "";
  const kana = s => /[あい]/.test(s) ? "あ行" : s + "行";
  const groups = view => L.rosterGroups(roster, view, kana).map(([name, ps]) => [name, ps.map(p => p.id).join("")]);
  assert.deepEqual(groups("accordion"), [["あ行","ab"],["か行","c"],["さ行","d"]]);
  assert.deepEqual(groups("branch"), [["釧路支部","ba"],["支部なし","cd"]]);
  assert.deepEqual(groups("gender"), [["男子","d"],["女子","ba"],["未設定","c"]]);
  assert.deepEqual(groups("team"), [["合成部","bad"],["無所属","c"]]);
  assert.deepEqual(groups("category"), [["高校生","b"],["一般","cad"]]);
  assert.deepEqual(groups("rating"), [["","cabd"]]);
  assert.deepEqual(groups("flat"), [["","abcd"]]);
});

test("配布HTMLにイベント属性の呼び出しを置かず、台帳の文字列でHTMLを組まない", () => {
  const html = fs.readFileSync(path.join(__dirname, "../public/admin/index.html"), "utf8");
  assert.ok(!/onclick="A\.setPlayerMode/.test(html), "引数つきの呼び出しはCSPの許可対象外");
  const js = fs.readFileSync(path.join(__dirname, "../public/admin/player-ledger.js"), "utf8");
  assert.ok(!js.includes("inner" + "HTML") && !js.includes("insertAdjacent"));
});
