// 2026-12-02: 合計の補足(種目別の参加料)と、6桁IDを申込側に出さない・任意マーク。
//  ① フォームの参加料計算(rowFee)はサーバー(createTeamEntry の参加料確定)と同じ金額になる(区分料金・1人あたり・ペア希望)
//  ② 種目別の小計を足すと合計に一致する(フォームの補足・確認ページの補足)
//  ③ 申込側のHTMLに6桁ID入力欄・選手ID表示が無い。候補を確認ボタンは残る。内部で送る player_id は残る
//  ④ 引率顧問・コーチに任意マーク。所属・ふりがなの間に候補の操作を挟まない
// 実行: node --test test/entry-fee-breakdown.test.js
process.env.DB_PATH = (process.env.TEST_TMP || "/tmp") + "/ktta_feebreak_" + process.pid + ".db";
const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const db = require("../db");
const entryForm = require("../entry_form.js");
after(() => { for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(process.env.DB_PATH + ext, { force: true }); } catch (e) {} } });

const EVENTS = [
  { name: "一般男子シングルス", type: "singles", category: "general", fee: 1000, fee_student: 600 },
  { name: "男子ダブルス", type: "doubles", category: "general", fee: 1200, fee_unit: "person" },
  { name: "団体戦", type: "team", category: "general", fee: 500, fee_unit: "person", per_team: 5, per_team_min: 3 },
];
const html = entryForm.buildEntryFormHTML({ id: "tf", name: "検証", date: "2027-10-10", entries_open: 1 }, EVENTS,
  { field_config: { version: 2, fields: { team_name: "required", player_team: "optional", supervisor: "optional", coach: "optional", advisor: "hidden" }, custom: [], event_overrides: {} }, submit_url: "/x" });

// フォームの rowFee を取り出し、DOMの代わりの部品で動かす
const rowFee = new Function(html.match(/function rowFee[\s\S]*?\n}\n/)[0].replace(/\\\\d/g, "\\d") + "; return rowFee;")();
const inputs = (names) => names.map(([name, value]) => ({ name, value }));
const fakeRow = ({ fee, names = [] }) => ({
  querySelector(sel) {
    if (sel === ".div-seg input:checked") return fee == null ? null : { getAttribute: () => String(fee) };
    const m = sel.match(/\*="(_n\d)"/);
    return m ? (names.find(n => n.name.includes(m[1])) || null) : null;
  },
  querySelectorAll: () => names.filter(n => /_m\d+$/.test(n.name)),
});

function openT() {
  const t = db.createTournament({ name: "料金検証大会", date: "2027-10-10" });
  db.updateEntrySettings(t.id, { entries_open: 1, event_config: EVENTS, field_config: { version: 2, fields: { team_name: "required" }, custom: [], event_overrides: {} } });
  return db.getTournament(t.id);
}
const BASE = { team_name: "検証クラブ", contact_name: "担当 太郎", contact_tel: "0154-00-0000", contact_email: "t@example.com" };

test("① フォームの参加料計算はサーバーと同じ金額(区分料金・1人あたり・ペア希望)", () => {
  const t = openT();
  const r = db.createTeamEntry(t.id, { ...BASE, entries: [
    { event: "一般男子シングルス", type: "singles", name: "山田 太郎", team: "ク", division: "middle", fee: 99999 },
    { event: "男子ダブルス", type: "doubles", name1: "甲 一", name2: "乙 二", team1: "ク", team2: "ク", fee: 1 },
    { event: "男子ダブルス", type: "doubles", name1: "丙 三", name2: "", team1: "ク", fee: 1 },
    { event: "団体戦", type: "team", team_name: "A", members: ["甲", "乙", "丙", "丁"], fee: 1 },
  ] }, "op-fee-" + process.pid, {});
  assert.ok(!r.error, r.error);
  const v = db.getSubmissionById(r.submission_id || (r.submission && r.submission.id));
  const server = Object.fromEntries(v.entries.map(e => [e.event + "|" + (e.name || ""), e.fee]));
  // クライアントの計算
  const c = {
    single: rowFee(EVENTS[0], fakeRow({ fee: 600 })),   // 中学生区分 = fee_student
    pair: rowFee(EVENTS[1], fakeRow({ names: inputs([["ev1_pair0_n1", "甲 一"], ["ev1_pair0_n2", "乙 二"]]) })),
    wish: rowFee(EVENTS[1], fakeRow({ names: inputs([["ev1_pair1_n1", "丙 三"], ["ev1_pair1_n2", ""]]) })),
    team: rowFee(EVENTS[2], fakeRow({ names: inputs([["ev2_team0_m0", "甲"], ["ev2_team0_m1", "乙"], ["ev2_team0_m2", "丙"], ["ev2_team0_m3", "丁"], ["ev2_team0_m4", ""]]) })),
  };
  const fees = v.entries.map(e => e.fee).sort((a, b) => a - b);
  assert.deepStrictEqual(fees, [c.single, c.pair, c.wish, c.team].sort((a, b) => a - b), "各行の参加料がフォームの計算と一致");
  assert.strictEqual(c.pair, 2400); assert.strictEqual(c.wish, 1200); assert.strictEqual(c.team, 2000); assert.strictEqual(c.single, 600);
  assert.strictEqual(v.total_amount, c.single + c.pair + c.wish + c.team, "合計も一致");
  assert.ok(server);
});

test("② 種目別の小計を足すと合計に一致する", () => {
  const fn = new Function("EVENTS", html.match(/function ttFeePartsText[\s\S]*?function recalcTotal/)[0].replace(/function recalcTotal$/, "") + "; return { ttFeePartsOf, ttFeePartsText };")(EVENTS);
  const entries = [{ event: "男子ダブルス", fee: 2400 }, { event: "一般男子シングルス", fee: 600 }, { event: "男子ダブルス", fee: 1200 }];
  const parts = fn.ttFeePartsOf(entries, 300);
  assert.deepStrictEqual(parts.map(p => p.label), ["一般男子シングルス", "男子ダブルス", "オプション"], "大会の種目順");
  assert.strictEqual(parts.reduce((a, p) => a + p.sum, 0), 2400 + 600 + 1200 + 300, "小計の合計 = 合計");
  assert.strictEqual(fn.ttFeePartsText(parts), "一般男子シングルス 600円 / 男子ダブルス 3,600円 / オプション 300円");
  // フォームの合計・補足の表示場所
  assert.match(html, /id="totalBreak"/, "TOTAL欄に補足");
  assert.match(html, /id="ttSumSub"/, "固定バーの合計の横に補足");
  assert.match(html, /内訳: /, "確認画面にも補足");
  const st = entryForm.buildApplicantStatusHTML();
  assert.match(st, /id="rTotalSub"/, "申込後の確認ページにも補足");
});

test("徴収額は端数を配分し、選手変更と全取消の後も最新の申込額と一致する", () => {
  const t = openT();
  const single = EVENTS[0].name, pair = EVENTS[1].name;
  db.updateEntrySettings(t.id, { entries_open: 1, event_config: [EVENTS[0], { ...EVENTS[1], fee: 1001, fee_unit: "entry" }] });
  const r = db.createTeamEntry(t.id, { ...BASE, entries: [
    { event: single, name: "架空 甲", team: "検証クラブ", fee: 1 },
    { event: pair, type: "doubles", name1: "架空　甲", name2: "架空 乙", team1: "検証クラブ", fee: 1 },
  ] });
  assert.ok(r.ok, r.error);
  assert.deepStrictEqual(r.participant_fees.rows.map(p => p.amount), [1501, 500]);
  assert.strictEqual(r.participant_fees.total, 2001);
  const edited = db.applicantReplaceEntrantBySubmission(r.submission_id, r.entrant_ids[1], { slot: 2, name: "架空 丙", team: "検証クラブ" });
  assert.ok(edited.ok, edited.error);
  const updated = db.getSubmissionById(r.submission_id);
  assert.ok(updated.participant_fees.rows.some(p => p.name === "架空 丙" && p.amount === 500));
  for (const id of r.entrant_ids) assert.ok(db.applicantCancelEntrantBySubmission(r.submission_id, id, "試験").ok);
  assert.deepStrictEqual(db.getSubmissionById(r.submission_id).participant_fees, { rows: [], other: 0, total: 0 });
});

test("徴収額のコピーは用途を限定しない文言にし、タブ区切りと安全化を維持する", () => {
  for (const page of [html, entryForm.buildApplicantStatusHTML()]) {
    assert.ok(page.includes('copy.textContent = "クリップボードにコピー";'));
    assert.ok(page.includes('feedback.textContent = "コピーしました。";'));
    assert.ok(!page.includes("Excelに貼り付ける内訳をコピー"));
    assert.ok(!page.includes("Excelのセルに貼り付けてください。"));
    assert.ok(page.includes("navigator.clipboard.writeText(tsv)"));
    assert.ok(page.includes("safeCell(p.name), safeCell(p.team), p.amount"));
    assert.ok(page.includes(".participant-fees button:hover, .participant-fees button:focus-visible { color: var(--st-white, #fff); background: var(--st-navy); }"));
  }
});

test("③ 申込側に6桁IDの入力・表示が無い。候補を確認は残り、内部の player_id は送る", () => {
  assert.ok(!html.includes("6桁ID"), "6桁ID入力欄なし");
  const noComments = html.split("\n").filter(l => !/^\s*\/\//.test(l)).join("\n");
  assert.ok(!/選手ID/.test(noComments), "選手IDの表示なし(コメントは除く)");
  assert.match(html, /tt-player-link__search/);
  assert.match(html, /textContent = "候補を確認"/);
  assert.match(html, /obj\.player_id = link\.player_id; obj\.player_no = link\.player_no;/, "選択結果は内部で送る");
  // 候補を確認の操作は入力欄のまとまりの最後(氏名・所属・ふりがなの間に挟まない)
  assert.match(html, /gridBox\.appendChild\(wrap\)/);
});

test("④ 引率顧問・コーチに任意マーク(必須マークと同じ形・地だけ中立色)", () => {
  assert.match(html, /引率顧問 <span class="required opt">任意<\/span>/);
  assert.match(html, /コーチ <span class="required opt">任意<\/span>/);
  assert.match(html, /\.required\.opt \{ background: var\(--st-wash\) !important; color: var\(--st-mute\) !important; \}/);
  assert.ok(!/顧問 <span class="required opt">/.test(html.replace(/引率顧問 <span/, "")), "非表示の顧問には付かない");
});
