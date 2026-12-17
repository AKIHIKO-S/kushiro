// 申込を受けた種目に組合せ(JSON)を取り込んでも、申込とのつながり・申込番号の画面・参加料の合計が消えないこと。
//   ・以前は、取り込みが種目の出場者を全部消して作り直していたので、申込が宙に浮き、参加料が0円になっていた
//   ・申込に結びついた出場者は行を使い回し、変えるのは表の中の場所(シード・枠番号・ブロック・左右・登場回戦)だけ
//   ・だれの申込か1つに決められない人は結びつけない
// 氏名・団体はすべて架空。
// 実行: node --test test/import-keeps-entries.test.js
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-import-keep-"));
process.env.DB_PATH = path.join(dir, "test.db");
const db = require("../db");
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const MS = "男子シングルス", WS = "女子シングルス", MD = "男子ダブルス", TEAM = "男子団体戦";
const CFG = [
  { name: MS, type: "singles", fee: 700 }, { name: WS, type: "singles", fee: 700 },
  { name: MD, type: "doubles", fee: 1400 }, { name: TEAM, type: "team", fee: 3000 },
];
let seq = 0;
function open(status) {
  const t = db.createTournament({ name: "架空大会" + (++seq), date: "2099-03-07" });
  db.updateEntrySettings(t.id, { entries_open: 1, entry_deadline: "", event_config: CFG });
  if (status) db.updateTournament(t.id, { status });
  return t.id;
}
// 公開フォームと同じ経路(本人確認待ちにする)で申し込む
function apply(tid, org, entries) {
  const r = db.createTeamEntry(tid, {
    team_name: org, contact_name: org + " 担当", contact_email: "fixture" + (++seq) + "@example.com", contact_tel: "000-0000-0000", entries,
  }, "op-keep-" + (++seq), { enforce: true, confirm_player_links: true });
  assert.ok(r.ok, r.error);
  return r;
}
const single = (name, team, event = MS, kana = "てすと") => ({ event, type: "singles", name, team, furigana: kana });
const pair = (n1, t1, n2, t2, event = MD) => ({ event, type: "doubles", name1: n1, team1: t1, name2: n2, team2: t2, furigana1: "てすと", furigana2: n2 ? "てすと" : "" });
const team = (name, members) => ({ event: TEAM, type: "team", team_name: name, members });

const seedList = (event, players, extra) => ({ format: "tabletennis-seed-list-v1", event, placement: "as_drawn",
  players: players.map((p, i) => ({ seed: i + 1, ...p })), ...(extra || {}) });
// 8枠の表。names は上から順([氏名, 所属] または null=BYE)
function bracket(event, slots, extra) {
  const matches = [];
  let round = 1;
  for (let n = slots.length / 2; n >= 1; n /= 2, round++) {
    for (let pos = 0; pos < n; pos++) {
      const a = round === 1 ? slots[pos * 2] : ["", ""], b = round === 1 ? slots[pos * 2 + 1] : ["", ""];
      const side = (k, s) => ({ ["player" + k + "_name"]: s ? s[0] : "BYE", ["player" + k + "_team"]: s ? s[1] : "", ...((s && s[2] && Object.fromEntries(Object.entries(s[2]).map(([x, v]) => ["player" + k + "_" + x, v]))) || {}) });
      matches.push({ bracket_round: round, bracket_pos: pos, ...side(1, a), ...side(2, b) });
    }
  }
  return { format: "tabletennis-bracket-v1", event, bracket_size: slots.length, matches, ...(extra || {}) };
}

const rows = (tid, event) => db.getEntrants(tid, event);
const applied = (tid, event) => rows(tid, event).filter(e => e.submission_id);
const byName = (tid, event, name) => rows(tid, event).filter(e => e.name === name);
const r1 = (tid, event) => db.exportBracket(tid, event).matches.filter(m => m.bracket_round === 1);
const placedIds = (tid, event) => new Set(r1(tid, event).flatMap(m => [m.player1_entrant_id, m.player2_entrant_id]).filter(Boolean));
const view = (r) => db.getSubmissionByToken(r.applicant_token);
const feeOf = (...rs) => rs.reduce((s, r) => s + view(r).entries.filter(e => e.status !== "cancelled" && e.status !== "rejected").reduce((x, e) => x + e.fee, 0), 0);

const A = ["架空 一郎", "架空 二郎", "架空 三郎", "架空 四郎"], B = ["見本 一郎", "見本 二郎", "見本 三郎", "見本 四郎"];
function eight(event = MS) {
  const tid = open();
  const a = apply(tid, "架空クラブ", A.map(n => single(n, "架空クラブ", event)));
  const b = apply(tid, "見本クラブ", B.map(n => single(n, "見本クラブ", event)));
  return { tid, a, b };
}
const SEVEN = [...A.map(n => ({ name: n, team: "架空クラブ" })), ...B.slice(0, 3).map(n => ({ name: n, team: "見本クラブ" }))];
const SEVEN_SLOTS = [["架空 一郎", "架空クラブ"], null, ["架空 二郎", "架空クラブ"], ["架空 三郎", "架空クラブ"],
  ["架空 四郎", "架空クラブ"], ["見本 一郎", "見本クラブ"], ["見本 二郎", "見本クラブ"], ["見本 三郎", "見本クラブ"]];

// ── 起きていた不具合の再現(8人の申込 → 1人を除いた7人の組合せを取り込む) ──
for (const [label, make] of [
  ["選手リストの形式", () => seedList(MS, SEVEN)],
  ["完成した表の形式", () => bracket(MS, SEVEN_SLOTS)],
  ["複数種目の形式", () => ({ format: "tabletennis-tournament-v1", brackets: [seedList(MS, SEVEN)] })],
]) {
  test(`${label}: 8人の申込に7人の組合せを取り込んでも、申込・申込番号の画面・参加料が残る`, () => {
    const { tid, a, b } = eight();
    const before = applied(tid, MS).map(e => e.id).sort();
    assert.equal(before.length, 8);
    assert.equal(feeOf(a, b), 5600);

    const r = db.importBracket(tid, make());
    assert.ok(!r.error, r.error);
    (r.imported || []).forEach(x => assert.ok(!x.error, x.error));

    assert.equal(rows(tid, MS).length, 8, "出場者は増えも減りもしない");
    assert.deepEqual(applied(tid, MS).map(e => e.id).sort(), before, "申込に結びつく出場者は同じ8人のまま");
    assert.equal(view(a).entries.length, 4, "申込番号の画面に4人とも出る(1件目)");
    assert.equal(view(b).entries.length, 4, "申込番号の画面に4人とも出る(2件目)");
    assert.equal(feeOf(a, b), 5600, "参加料の合計が変わらない");

    const placed = placedIds(tid, MS);
    assert.equal(placed.size, 7, "表に入るのは7人だけ");
    const out = byName(tid, MS, "見本 四郎")[0];
    assert.ok(!placed.has(out.id), "表にいない申込者は表に入らない");
    assert.ok([...placed].every(id => before.includes(id)), "表の枠は、申込の出場者を指している");
    assert.equal(out.bracket_number || 0, 0, "表にいない申込者に番号は付かない");
  });
}

test("申込の内容(ふりがな・区分・連絡先・料金・状態)は取り込みで変わらず、表の中の場所だけが入る", () => {
  const { tid } = eight();
  const KEEP = ["name", "team", "furigana", "category", "gender", "division", "fee", "contact_name", "contact_email", "contact_tel",
    "applied_at", "submission_id", "status", "player_match", "extra_json", "age_group", "region", "note"];
  const pick = (e) => Object.fromEntries(KEEP.map(k => [k, e[k]]));
  const before = Object.fromEntries(applied(tid, MS).map(e => [e.id, pick(e)]));
  const r = db.importBracket(tid, seedList(MS, SEVEN.map(p => ({ ...p, gender: "female", category: "high", furigana: "べつのよみ" }))));
  assert.ok(!r.error, r.error);
  assert.deepEqual(Object.fromEntries(applied(tid, MS).map(e => [e.id, pick(e)])), before);
  assert.equal(byName(tid, MS, "架空 三郎")[0].seed, 3);
});

test("取り込み直しても申込は残り、前の取り込みの場所は持ち越さない", () => {
  const { tid, a, b } = eight();
  assert.ok(!db.importBracket(tid, seedList(MS, SEVEN)).error);
  // 2回目は「架空 一郎」を外して「見本 四郎」を入れる(8人のうち別の7人)
  const next = [...SEVEN.slice(1), { name: "見本 四郎", team: "見本クラブ" }];
  const r = db.importBracket(tid, seedList(MS, next));
  assert.ok(!r.error, r.error);
  assert.equal(applied(tid, MS).length, 8);
  assert.equal(feeOf(a, b), 5600);
  const out = byName(tid, MS, "架空 一郎")[0];
  assert.ok(!placedIds(tid, MS).has(out.id));
  assert.equal(out.bracket_number || 0, 0, "表から外れた人の番号は消える");
  assert.equal(out.seed || 0, 0, "表から外れた人の組番号は消える");
  assert.ok(placedIds(tid, MS).has(byName(tid, MS, "見本 四郎")[0].id));
});

test("書き出したJSONを取り込み直しても、同じ出場者のまま", () => {
  const { tid, a, b } = eight();
  assert.ok(!db.importBracket(tid, seedList(MS, SEVEN)).error);
  const before = r1(tid, MS).map(m => [m.player1_entrant_id, m.player2_entrant_id]);
  const r = db.importBracket(tid, JSON.parse(JSON.stringify(db.exportBracket(tid, MS))));
  assert.ok(!r.error, r.error);
  assert.deepEqual(r1(tid, MS).map(m => [m.player1_entrant_id, m.player2_entrant_id]), before);
  assert.equal(applied(tid, MS).length, 8);
  assert.equal(feeOf(a, b), 5600);
});

// ── 表の場所 ──
test("登場回戦つきの取り込み: 表にいない申込者と取り消した人は表に入らない", () => {
  const { tid, a, b } = eight();
  db.updateEntrant(byName(tid, MS, "見本 三郎")[0].id, { status: "cancelled" });
  const six = SEVEN.filter(p => p.name !== "見本 三郎").map((p, i) => ({ ...p, entry_round: i === 0 ? 3 : 1 }));
  const r = db.importBracket(tid, seedList(MS, six));
  assert.ok(!r.error, r.error);
  const placed = placedIds(tid, MS);
  assert.equal(placed.size, 6);
  assert.ok(!placed.has(byName(tid, MS, "見本 四郎")[0].id), "表にいない申込者");
  assert.ok(!placed.has(byName(tid, MS, "見本 三郎")[0].id), "取り消した人");
  assert.equal(byName(tid, MS, "架空 一郎")[0].entry_round, 3);
  assert.equal(applied(tid, MS).length, 8, "取り消した記録も残る");
  assert.equal(feeOf(a, b), 4900, "取り消した1人ぶんを除いた合計のまま");
});

test("表にいない申込者の取り消し: 表があるうちはできない。表を消すと取り消せて、取り込み直せる(OPERATIONS.md §4.8.2 の手順)", () => {
  const { tid, a, b } = eight();
  assert.ok(!db.importBracket(tid, seedList(MS, SEVEN)).error);
  const out = byName(tid, MS, "見本 四郎")[0];
  const cancel = () => db.editSubmission(out.submission_id, { entries: [{ entrant_id: out.id, cancel: true }] }, { actor: "admin" });
  assert.match(cancel().error, /組合せの作成後は/);
  assert.ok(!db.deleteEventMatches(tid, MS, {}).error);
  assert.ok(cancel().ok);
  const r = db.importBracket(tid, seedList(MS, SEVEN), { require_review: true });
  assert.ok(r.success, r.error || "取り消した人は、もう一覧に出ない");
  assert.deepEqual(r.entry_counts, { applicants: 7, linked: 7, not_in_table: 0, no_entry: 0 });
  assert.equal(byName(tid, MS, "見本 四郎")[0].status, "cancelled");
  assert.equal(feeOf(a, b), 4900);
});

test("左右の指定(side)が申込の出場者に入り、前の左右は残らない", () => {
  const { tid } = eight();
  const sided = SEVEN.map((p, i) => ({ ...p, seed: (i % 4) + 1, side: i < 4 ? "L" : "R" }));
  assert.ok(!db.importBracket(tid, seedList(MS, sided)).error);
  assert.deepEqual(applied(tid, MS).map(e => [e.name, e.bracket_side]).sort(), [...SEVEN.map((p, i) => [p.name, i < 4 ? "L" : "R"]), ["見本 四郎", ""]].sort());
  // side のない取り込みに替えたら、前の R/L で並びが変わらないこと
  assert.ok(!db.importBracket(tid, seedList(MS, SEVEN)).error);
  assert.deepEqual(r1(tid, MS).flatMap(m => [m.player1_name, m.player2_name]), [...SEVEN.map(p => p.name), "BYE"]);
});

test("regenerate:false(追加の取り込み)でも申込の出場者を使い、表にいない申込者は入れない", () => {
  const { tid, a, b } = eight();
  const r = db.importBracket(tid, seedList(MS, SEVEN.map((p, i) => ({ ...p, entry_round: i === 0 ? 2 : 1 })), { regenerate: false }));
  assert.ok(!r.error, r.error);
  assert.equal(rows(tid, MS).length, 8);
  assert.equal(placedIds(tid, MS).size, 7);
  assert.ok(!placedIds(tid, MS).has(byName(tid, MS, "見本 四郎")[0].id));
  assert.equal(feeOf(a, b), 5600);
});

test("表づくりに失敗したら、出場者も試合も取り込む前のまま", () => {
  const { tid, a, b } = eight();
  assert.ok(!db.importBracket(tid, seedList(MS, SEVEN)).error);
  const snap = () => JSON.stringify([rows(tid, MS).map(({ updated_at, ...e }) => e), db.exportBracket(tid, MS).matches]);
  const before = snap();
  const dup = seedList(MS, SEVEN.map((p, i) => ({ ...p, seed: i < 2 ? 1 : i + 1 })));   // 組番号1が2人
  const r = db.importBracket(tid, dup);
  assert.match(r.error, /組番号が重複/);
  assert.equal(snap(), before);
  assert.equal(feeOf(a, b), 5600);
});

// ── 完成した表の形式 ──
test("完成した表: 後の回戦の名前と結果も、同じ申込の出場者につながる", () => {
  const { tid, a, b } = eight();
  const j = bracket(MS, SEVEN_SLOTS);
  const m = (r, p) => j.matches.find(x => x.bracket_round === r && x.bracket_pos === p);
  m(1, 1).result = { winner_name: "架空 二郎", winner_sets: 3, loser_sets: 1 };
  Object.assign(m(2, 0), { player1_name: "架空 一郎", player1_team: "架空クラブ", player2_name: "架空 二郎", player2_team: "架空クラブ",
    result: { winner_name: "架空 一郎", winner_sets: 3, loser_sets: 0 } });
  const r = db.importBracket(tid, j);
  assert.ok(!r.error, r.error);
  assert.equal(r.matches_with_results, 2);
  assert.equal(rows(tid, MS).length, 8);
  const semi = db.exportBracket(tid, MS).matches.find(x => x.bracket_round === 2 && x.bracket_pos === 0);
  assert.equal(semi.player1_entrant_id, byName(tid, MS, "架空 一郎")[0].id);
  assert.equal(semi.player2_entrant_id, byName(tid, MS, "架空 二郎")[0].id);
  assert.equal(semi.result.winner_name, "架空 一郎");
  assert.equal(feeOf(a, b), 5600);
});

test("結果を入力した種目: force なしでは何も変えず、force を付ければ入れ替わる。どちらでも申込は残る", () => {
  for (const make of [(x) => seedList(MS, SEVEN, x), (x) => bracket(MS, SEVEN_SLOTS, x)]) {
    const { tid, a, b } = eight();
    assert.ok(!db.importBracket(tid, make()).error);
    const m = r1(tid, MS).find(x => x.player1_entrant_id && x.player2_entrant_id);
    assert.ok(!db.finishMatchOp(m.id, { winner_slot: 1, sets: [[11, 5], [11, 7], [11, 9]] }).error);
    const before = JSON.stringify([rows(tid, MS), db.exportBracket(tid, MS).matches]);

    const stopped = db.importBracket(tid, make());
    assert.equal(stopped.needs_force, true);
    assert.equal(JSON.stringify([rows(tid, MS), db.exportBracket(tid, MS).matches]), before);

    const r = db.importBracket(tid, make({ force: true }));
    assert.ok(!r.error, r.error);
    assert.equal(placedIds(tid, MS).size, 7);
    assert.ok(r1(tid, MS).every(x => x.player2_name === "BYE" || !(x.result && x.result.winner_name)), "前の結果は残らない");
    assert.equal(applied(tid, MS).length, 8);
    assert.equal(feeOf(a, b), 5600);
  }
});

test("表の書き方が違っても(旧字・空白・全角・学校の略称)申込と結びつき、表には申込の書き方で出る", () => {
  const tid = open();
  const r0 = apply(tid, "架空中", [single("髙橋　一", "共栄中"), single("見本ＡＢ", "架空クラブ"), single("架空 三郎", "見本クラブ"), single("架空 四郎", "見本クラブ")]);
  const r = db.importBracket(tid, bracket(MS, [["高橋 一", "共栄中学校"], ["見本AB", "架空 クラブ"], ["架空三郎", "見本クラブ"], ["架空 四郎", "見本クラブ"]]));
  assert.ok(!r.error, r.error);
  assert.equal(rows(tid, MS).length, 4);
  assert.equal(applied(tid, MS).length, 4);
  assert.equal(view(r0).entries.length, 4);
  const first = r1(tid, MS)[0];
  assert.equal(first.player1_name, "髙橋 一");
  assert.equal(first.player1_team, "共栄中");
});

// ── 選手番号 ──
test("選手番号があれば優先する: 同じ氏名・所属の申込が2件あっても、番号で1人に決まる", () => {
  const tid = open();
  const P = ["なまえ", "べつのよみ"].map((kana, i) => db.createPlayer({ name: "架空 同名", team: "架空クラブ", gender: "male", furigana: kana }));
  const r0 = apply(tid, "架空クラブ", [single("架空 同名", "架空クラブ"), single("見本 一郎", "架空クラブ")]);
  const second = db.createEntrant({ ...byName(tid, MS, "架空 同名")[0], id: undefined, player_match: undefined });   // 同じ申込に同姓同名をもう1人
  const ids = byName(tid, MS, "架空 同名").map(e => e.id);
  assert.equal(ids.length, 2);
  ids.forEach((id, i) => db.linkEntrantToPlayer(id, P[i].id, false));
  const no = db.getPlayer(P[1].id).player_no;
  assert.match(no, /^\d{6}$/);

  const without = db.importBracket(tid, seedList(MS, [{ name: "架空 同名", team: "架空クラブ" }, { name: "見本 一郎", team: "架空クラブ" }]));
  assert.ok(!without.error, without.error);
  assert.ok(ids.every(id => !placedIds(tid, MS).has(id)), "番号がなければ、どちらの申込にも結びつけない");

  for (const j of [
    seedList(MS, [{ name: "架空 同名", team: "架空クラブ", player_no: no }, { name: "見本 一郎", team: "架空クラブ" }]),
    bracket(MS, [["架空 同名", "架空クラブ", { player_no: Number(no) }], ["見本 一郎", "架空クラブ"]]),   // 数で書かれて先頭の0が落ちても読む
  ]) {
    const r = db.importBracket(tid, j);
    assert.ok(!r.error, r.error);
    assert.ok(placedIds(tid, MS).has(ids[1]), "番号の人の申込に結びつく");
    assert.ok(!placedIds(tid, MS).has(ids[0]));
    assert.equal(applied(tid, MS).length, 3);
  }
  assert.ok(second && r0);
});

// 同姓同名・同所属の2人を選手DBに作り、番号を返す
const twins = (name) => ["なまえ", "べつのよみ"].map(kana => db.getPlayer(db.createPlayer({ name, team: "架空クラブ", gender: "male", furigana: kana }).id));

test("完成した表: 同姓同名の2人は番号で別の人になり、後の回戦の枠は前の試合でたどる", () => {
  const P = twins("例示 双子");
  const table = bracket(MS, [["例示 双子", "架空クラブ", { player_no: P[0].player_no }], ["見本 一郎", "架空クラブ"], ["見本 二郎", "架空クラブ"], ["例示 双子", "架空クラブ", { player_no: P[1].player_no }]]);
  Object.assign(table.matches.find(m => m.bracket_round === 2), { player1_name: "例示 双子", player1_team: "架空クラブ", player2_name: "例示 双子", player2_team: "架空クラブ" });   // 決勝に番号はない
  const ends = (tid) => { const m = r1(tid, MS); return [m[0].player1_entrant_id, m[1].player2_entrant_id]; };
  const final = (tid) => { const m = db.exportBracket(tid, MS).matches.find(x => x.bracket_round === 2); return [m.player1_entrant_id, m.player2_entrant_id]; };

  const tid = open();   // 申込のある大会: それぞれの申込につながる
  apply(tid, "架空クラブ", [single("例示 双子", "架空クラブ"), single("見本 一郎", "架空クラブ"), single("見本 二郎", "架空クラブ")]);
  db.createEntrant({ ...byName(tid, MS, "例示 双子")[0], id: undefined, player_match: undefined });   // 同じ申込に同姓同名をもう1人
  const ids = byName(tid, MS, "例示 双子").map(e => e.id);
  ids.forEach((id, i) => db.linkEntrantToPlayer(id, P[i].id, false));
  const r = db.importBracket(tid, table);
  assert.ok(!r.error, r.error);
  assert.deepEqual(ends(tid), ids);
  assert.deepEqual(final(tid), ids);

  const none = open();   // 申込のない大会: 番号の選手につながる
  const r2 = db.importBracket(none, table);
  assert.ok(!r2.error, r2.error);
  assert.deepEqual(ends(none).map(id => db.getEntrant(id).player_id), P.map(p => p.id));
  assert.deepEqual(final(none), ends(none));
});

test("選手リスト: 申込のない人も、組合せに番号があればその番号の選手につながる", () => {
  const P = twins("例示 番号"), tid = open();
  const before = db.getPlayers().length;
  const r = db.importBracket(tid, seedList(MS, [{ name: "例示 番号", team: "架空クラブ", player_no: P[1].player_no }, { name: "例示 番号", team: "架空クラブ", player_no: P[0].player_no }]));
  assert.ok(!r.error, r.error);
  assert.deepEqual(rows(tid, MS).sort((x, y) => x.seed - y.seed).map(e => e.player_id), [P[1].id, P[0].id]);
  assert.equal(db.getPlayers().length, before, "選手DBに人を増やさない");
});

test("選手番号と氏名が食い違うときは、自動では結びつけない", () => {
  const tid = open();
  const p = db.createPlayer({ name: "架空 一郎", team: "架空クラブ", gender: "male", furigana: "かくう いちろう" });
  const r0 = apply(tid, "架空クラブ", [single("架空 一郎", "架空クラブ"), single("見本 二郎", "架空クラブ")]);
  const e = byName(tid, MS, "架空 一郎")[0];
  db.linkEntrantToPlayer(e.id, p.id, false);
  const r = db.importBracket(tid, seedList(MS, [{ name: "例示 五郎", team: "架空クラブ", player_no: db.getPlayer(p.id).player_no }, { name: "見本 二郎", team: "架空クラブ" }]));
  assert.ok(!r.error, r.error);
  assert.ok(!placedIds(tid, MS).has(e.id));
  assert.equal(view(r0).entries.length, 2, "申込は残る");
});

test("統合した選手の古い番号でも、統合先の人の申込に結びつく", () => {
  const tid = open();
  const keep = db.createPlayer({ name: "架空 旧姓", team: "架空クラブ", gender: "male", furigana: "かくう きゅうせい" });
  const gone = db.createPlayer({ name: "見本 新姓", team: "架空クラブ", gender: "male", furigana: "みほん しんせい" });
  const oldNo = db.getPlayer(gone.id).player_no;
  const m = db.mergePlayers(keep.id, gone.id);
  assert.ok(m && !m.error, m && m.error);
  apply(tid, "架空クラブ", [single("架空 旧姓", "架空クラブ"), single("見本 二郎", "架空クラブ")]);
  const e = byName(tid, MS, "架空 旧姓")[0];
  db.linkEntrantToPlayer(e.id, keep.id, false);
  const r = db.importBracket(tid, seedList(MS, [{ name: "架空 旧姓", team: "", player_no: oldNo }, { name: "見本 二郎", team: "架空クラブ" }]));
  assert.ok(!r.error, r.error);
  assert.ok(placedIds(tid, MS).has(e.id), "所属が空でも、番号と氏名が合えば結びつく");
});

// ── 1人に決められないとき ──
test("1人に決められない人は結びつけない(所属が違う・所属が空・同じ人が表に2人)。申込は残る", () => {
  const tid = open();
  const r0 = apply(tid, "架空クラブ", [single("架空 一郎", "架空クラブ"), single("架空 二郎", "架空クラブ"), single("架空 三郎", "架空クラブ"), single("架空 四郎", "架空クラブ")]);
  const ids = Object.fromEntries(applied(tid, MS).map(e => [e.name, e.id]));
  const r = db.importBracket(tid, seedList(MS, [
    { name: "架空 一郎", team: "別のクラブ" }, { name: "架空 二郎", team: "" },
    { name: "架空 三郎", team: "架空クラブ" }, { name: "架空 三郎", team: "架空クラブ" },
    { name: "架空 四郎", team: "架空クラブ" },
  ]));
  assert.ok(!r.error, r.error);
  const placed = placedIds(tid, MS);
  assert.ok(placed.has(ids["架空 四郎"]), "1人に決まる人は結びつく");
  for (const n of ["架空 一郎", "架空 二郎", "架空 三郎"]) assert.ok(!placed.has(ids[n]), n + " は結びつけない");
  assert.equal(view(r0).entries.length, 4);
  assert.equal(feeOf(r0), 2800);
});

test("取り消した申込には結びつけず、取り消したまま残す", () => {
  const { tid, a, b } = eight();
  const e = byName(tid, MS, "架空 二郎")[0];
  db.updateEntrant(e.id, { status: "cancelled" });
  const r = db.importBracket(tid, seedList(MS, SEVEN));
  assert.ok(!r.error, r.error);
  assert.ok(!placedIds(tid, MS).has(e.id));
  assert.equal(db.getEntrant(e.id).status, "cancelled");
  assert.equal(feeOf(a, b), 4900);
  assert.equal(byName(tid, MS, "架空 二郎").length, 2, "表の人は、申込のない出場者として入る");
});

// ── ダブルス ──
test("ダブルス: 2人の順番が逆でも、所属が1人ぶんでも、同じ組なら申込に結びつく", () => {
  const tid = open();
  const r0 = apply(tid, "架空クラブ", [
    pair("架空 一郎", "架空クラブ", "架空 二郎", "見本クラブ"), pair("架空 三郎", "架空クラブ", "架空 四郎", "架空クラブ"),
    pair("見本 一郎", "架空クラブ", "見本 二郎", "架空クラブ"), pair("見本 三郎", "架空クラブ", "見本 四郎", "架空クラブ")]);
  const ids = applied(tid, MD).map(e => e.id).sort();
  const tables = [
    seedList(MD, [
      { name: "架空 二郎", team: "見本クラブ", partner_name: "架空 一郎", partner_team: "架空クラブ" },
      { name: "架空 三郎", team: "架空クラブ", partner_name: "架空 四郎", partner_team: "架空クラブ" },
      { name: "見本 一郎", team: "架空クラブ", partner_name: "見本 二郎" },
      { name: "見本 三郎", team: "架空クラブ", partner_name: "見本 四郎", partner_team: "架空クラブ" }]),
    bracket(MD, [["架空 二郎 / 架空 一郎", "見本クラブ / 架空クラブ"], ["架空 三郎 / 架空 四郎", "架空クラブ"],
      ["見本 一郎／見本 二郎", "架空クラブ"], ["見本 三郎・見本 四郎", "架空クラブ"]]),
  ];
  for (const j of tables) {
    const r = db.importBracket(tid, j);
    assert.ok(!r.error, r.error);
    assert.deepEqual(rows(tid, MD).map(e => e.id).sort(), ids, "組は増えも減りもしない");
    assert.deepEqual([...placedIds(tid, MD)].sort(), ids);
    assert.equal(view(r0).entries.length, 4);
    assert.equal(feeOf(r0), 5600);
    const e = db.getEntrant(r1(tid, MD)[0].player1_entrant_id);
    assert.equal(e.partner_name, "架空 二郎", "相方は申込のまま");
  }
  assert.equal(r1(tid, MD)[0].player1_team, "架空クラブ / 見本クラブ", "表に2人ぶんの所属があれば、2人ぶんを残す");
  // 書き出しの所属は1人目だけでも、同じ組に戻る
  const again = db.importBracket(tid, JSON.parse(JSON.stringify(db.exportBracket(tid, MD))));
  assert.ok(!again.error, again.error);
  assert.deepEqual([...placedIds(tid, MD)].sort(), ids);
});

test("ダブルス: 相方が違う組と、相方のいない申込(ペア希望)は結びつけない", () => {
  const tid = open();
  const r0 = apply(tid, "架空クラブ", [
    pair("架空 一郎", "架空クラブ", "架空 二郎", "架空クラブ"), pair("架空 三郎", "架空クラブ", "架空 四郎", "架空クラブ"),
    pair("見本 一郎", "架空クラブ", "", ""), pair("見本 二郎", "架空クラブ", "", "")]);
  const r = db.importBracket(tid, seedList(MD, [
    { name: "架空 一郎", team: "架空クラブ", partner_name: "例示 九郎", partner_team: "架空クラブ" },
    { name: "架空 三郎", team: "架空クラブ", partner_name: "架空 四郎", partner_team: "架空クラブ" },
    { name: "見本 一郎", team: "架空クラブ", partner_name: "見本 二郎", partner_team: "架空クラブ" }]));
  assert.ok(!r.error, r.error);
  const placed = placedIds(tid, MD);
  assert.equal(applied(tid, MD).filter(e => placed.has(e.id)).length, 1);
  assert.deepEqual(r1(tid, MD).flatMap(m => [m.player1_name, m.player2_name]).filter(n => n !== "BYE"),
    ["架空 一郎 / 例示 九郎", "架空 三郎 / 架空 四郎", "見本 一郎 / 見本 二郎"], "表には、作った組合せのとおりに出る");
  assert.equal(view(r0).entries.length, 4);
});

// ── 団体 ──
test("団体: チーム名で結びつき、メンバーと参加料が残る。A と B は別のチーム", () => {
  const tid = open();
  const M = ["架空 一郎", "架空 二郎", "架空 三郎"];
  const r0 = apply(tid, "江南高校", [team("江南高校A", M), team("江南高校B", M), team("架空クラブ", M), team("見本クラブ", M)]);
  const ids = Object.fromEntries(applied(tid, TEAM).map(e => [e.name, e.id]));
  for (const j of [
    seedList(TEAM, [{ name: "江南 Ａ" }, { name: "架空 クラブ" }, { name: "江南高校" }, { name: "見本クラブ", team: "見本クラブ" }]),
    bracket(TEAM, [["江南A", ""], ["架空クラブ", "架空クラブ"], ["江南高校", ""], ["見本クラブ", ""]]),
  ]) {
    const r = db.importBracket(tid, j);
    assert.ok(!r.error, r.error);
    const placed = placedIds(tid, TEAM);
    assert.ok(placed.has(ids["江南高校A"]) && placed.has(ids["架空クラブ"]) && placed.has(ids["見本クラブ"]));
    assert.ok(!placed.has(ids["江南高校B"]), "A/B の付かない「江南高校」は、どちらか決められない");
    assert.equal(feeOf(r0), 12000);
    assert.deepEqual(view(r0).entries.find(e => e.name === "江南高校A").team_members, M);
  }
});

// ── 選手DB ──
test("申込で本人確認待ちの人は、取り込みで選手DBに結びつけない。確認済みの人は試合に選手IDが入る", () => {
  const tid = open();
  const p = db.createPlayer({ name: "架空 一郎", team: "架空クラブ", gender: "male", furigana: "てすと" });
  apply(tid, "架空クラブ", [single("架空 一郎", "架空クラブ"), single("架空 二郎", "架空クラブ"), single("見本 一郎", "架空クラブ")]);
  const [one, two] = ["架空 一郎", "架空 二郎"].map(n => byName(tid, MS, n)[0]);
  // 現行フォームは氏名・読みの一意一致を自動連携する。担当者が再確認に戻した状態を明示的に作る。
  assert.ok(!db.resolveEntrantPlayerMatch(one.id, "p1", "reopen", {}).error);
  assert.equal(JSON.parse(db.getEntrant(one.id).player_match).p1.status, "review");
  assert.ok(!db.resolveEntrantPlayerMatch(two.id, "p1", "create", {}).error);
  const players = db.getPlayers().length;
  const table = [{ name: "架空 一郎", team: "架空クラブ" }, { name: "架空 二郎", team: "架空クラブ" }, { name: "見本 一郎", team: "架空クラブ" }];
  for (const j of [seedList(MS, table), bracket(MS, [...table.map(x => [x.name, x.team]), null])]) {
    assert.ok(!db.importBracket(tid, j).error);
    const slot = (id) => r1(tid, MS).map(m => db.getMatch(m.id))
      .flatMap(m => [[m.player1_entrant_id, m.player1_id], [m.player2_entrant_id, m.player2_id]]).find(x => x[0] === id);
    assert.equal(slot(one.id)[1] || null, null, "本人確認待ちのまま");
    assert.equal(slot(two.id)[1], db.getEntrant(two.id).player_id, "確認済みの人は選手IDが試合に入る");
    assert.equal(db.getPlayers().length, players, "選手DBに人を増やさない");
  }
  // 組合せに選手番号があり、氏名も合えば、その番号の人として結びつく
  const no = db.getPlayer(p.id).player_no;
  assert.ok(!db.importBracket(tid, seedList(MS, [{ ...table[0], player_no: no }, ...table.slice(1)])).error);
  assert.equal(db.getEntrant(one.id).player_id, p.id);
  assert.equal(JSON.parse(db.getEntrant(one.id).player_match).p1.status, "linked");
});

// ── 申込のない大会は今までどおり ──
test("申込のない大会: 出場者を作り直し、選手DBへの連携と登録も今までどおり", () => {
  const t = db.createTournament({ name: "申込のない大会", date: "2099-05-05" });
  const four = [["申込外 一郎", "例示クラブ"], ["申込外 二郎", "例示クラブ"], ["申込外 三郎", "例示クラブ"], ["申込外 四郎", "例示クラブ"]];
  const r = db.importBracket(t.id, seedList(MS, four.map(([name, team]) => ({ name, team }))));
  assert.ok(!r.error, r.error);
  assert.equal(r.entrants_created, 4);
  assert.equal(r.linked_to_players, 4);
  const first = rows(t.id, MS).map(e => e.id);
  assert.ok(rows(t.id, MS).every(e => e.player_id));
  const r2 = db.importBracket(t.id, bracket(MS, four));
  assert.ok(!r2.error, r2.error);
  assert.equal(rows(t.id, MS).length, 4);
  assert.ok(rows(t.id, MS).every(e => !first.includes(e.id)), "出場者は作り直される");
  assert.ok(r1(t.id, MS).every(m => m.player1_entrant_id && m.player2_entrant_id));
});

test("Excelの往復(import-xlsx の処理)は出場者を消さないので、申込は元から残る", () => {
  const { tid, a, b } = eight();
  assert.ok(!db.generateBracket(tid, MS, { entrant_ids: applied(tid, MS).slice(0, 7).map(e => e.id) }).error);
  const ex = r1(tid, MS).flatMap(m => [1, 2].map(s => ({ event: MS, bracket_pos: m.bracket_pos, slot: s, entrant_id: m["player" + s + "_entrant_id"] || "",
    name: m["player" + s + "_name"] === "BYE" ? "" : m["player" + s + "_name"], team: m["player" + s + "_team"], bye: m["player" + s + "_name"] === "BYE" ? 1 : 0 })));
  const r = db.importBracketRoundtrip(tid, ex, { force: true });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(applied(tid, MS).length, 8);
  assert.equal(feeOf(a, b), 5600);
});
