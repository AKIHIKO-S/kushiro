// 所属別・選手別・種目別の受付名簿を検証する。別所属のダブルスが二重に請求されないことを確かめる。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const XLSX = require("xlsx-js-style");
const { unzipSync, strFromU8 } = require("fflate");
const { buildReceptionRoster: model, buildReceptionRosterHTML: html, buildReceptionRosterWorkbook: excel } = require("../lib/reception-roster");
const T = { name: "架空大会", date: "2026-12-09", venue: "検証体育館" };
const E = extra => ({ name: "見本 太郎", furigana: "みほん たろう", team: "架空クラブA", player_id: "p1", event: "男子シングルス 一般", fee: 1000, submission_id: "fixture", ...extra });
const D = extra => E({ event: "男子ダブルス 一般", is_doubles: 1, partner_name: "見本 次郎", partner_player_id: "p2", partner_team: "架空クラブB", partner_furigana: "みほん じろう", fee: 1501, ...extra });

test("所属別・選手別・種目別の金額は保存額と一致し、別所属ダブルスを二重計上しない", () => {
  const input = [E(), D()], before = JSON.stringify(input);
  const r = model(input);
  assert.equal(r.persons, 2);
  assert.equal(r.entries, 2);
  assert.equal(r.fee, 2501);
  assert.deepEqual(r.teams.map(t => t.fee), [1751, 750]);
  assert.deepEqual(r.teams[0].people[0].rows.map(r => r.fee).sort((a, b) => a - b), [751, 1000]);
  assert.equal(JSON.stringify(input), before, "申込・金額は変更しない");
});

test("未確認額と確認済み0円を区別し、承認待ち・取消・却下を除く", () => {
  const r = model([E({ fee: 0 }), D({ fee: null }), E({ name: "除外", fee: 999, status: "pending" }),
    E({ name: "除外", status: "cancelled" }), E({ name: "除外", status: "rejected" })]);
  assert.equal(r.entries, 2);
  assert.equal(r.fee, null);
  assert.equal(r.knownFee, 0);
  assert.equal(r.teams[0].people[0].rows.find(r => /シングルス/.test(r.event)).fee, 0);
  assert.equal(model([E({ fee: 0, submission_id: "" })]).fee, null, "旧データ既定値の0を無料と断定しない");
});

test("同名別IDは別人として保持し、欠損氏名で合計を確定しない", () => {
  assert.equal(model([E(), E({ player_id: "p2" })]).persons, 2);
  const r = model([E({ name: "" })]);
  assert.equal(r.unallocated, 1);
  assert.equal(r.fee, null);
  assert.match(html(T, [E({ name: "" })]).html, /氏名未記入/);
});

test("種目別の番号欄は組合せ前は空欄、取込後はペア共通番号で左右も識別", () => {
  const r = model([D({ bracket_number: 3, bracket_side: "L" }), E({ event: "男子ダブルス 一般", name: "別人", player_id: "p3", bracket_number: 3, bracket_side: "R" })]);
  assert.deepEqual(r.teams[0].people.flatMap(p => p.rows.map(r => r.number)).sort(), ["右3", "左3"].sort());
  assert.equal(r.teams[1].people[0].rows[0].number, "左3");
  const s = html(T, [E()]).html;
  assert.match(s, /<td class="number"><\/td>/);
  assert.match(s, /選手別<br>参加費計/);
  assert.doesNotMatch(s, /●|◎/);
});

test("団体戦の参加費も名簿のメンバーへ配分し、2人でもペアと誤表示しない", () => {
  const r = model([E({ event: "団体", team_members: JSON.stringify(["検証 甲", "検証 乙"]), fee: 1101 })]);
  assert.equal(r.persons, 2);
  assert.equal(r.fee, 1101);
  assert.ok(r.teams[0].people.every(p => p.rows[0].partner === ""));
});

test("HTMLの入力文字列をエスケープし、名簿には連絡先を出さない", () => {
  const s = html({ ...T, name: "<script>" }, [E({ name: "<img>", contact_email: "private@example.invalid", contact_tel: "090-private" })]).html;
  assert.match(s, /&lt;script&gt;/);
  assert.match(s, /&lt;img&gt;/);
  assert.doesNotMatch(s, /<img>|private/);
  assert.doesNotMatch(s, /<script><script>/);
});

test("Excelは名簿・個人計・チーム計を同じモデルから作り、数値と集計式と記入欄を保持", () => {
  const buf = excel(T, [E(), D()]), wb = XLSX.read(buf, { type: "buffer", cellStyles: true });
  assert.deepEqual(wb.SheetNames, ["受付名簿", "選手別参加費", "チーム別参加費"]);
  const s = wb.Sheets["受付名簿"];
  assert.equal(s.I5.v, "");
  assert.equal(s.J5.t, "n");
  const list = XLSX.utils.sheet_to_json(s, { header: 1 }).slice(4);
  assert.equal(list.reduce((n, r) => n + r[9], 0), 2501);
  const p = wb.Sheets["選手別参加費"], t = wb.Sheets["チーム別参加費"];
  assert.equal(p.E5.v, 1751);
  assert.match(p.E5.f, /SUMIF/);
  assert.equal(t.D5.v + t.D6.v, 2501);
  assert.equal(t.D7.v, 2501);
  assert.match(t.D7.f, /SUM\(D5:D6\)/);
  assert.match(t.D5.f, /COUNTIFS/);
  const files = unzipSync(buf);
  assert.match(strFromU8(files["xl/worksheets/sheet1.xml"]), /state="frozen"/);
  assert.match(strFromU8(files["xl/worksheets/sheet1.xml"]), /orientation="landscape" fitToWidth="1"/);
  assert.match(strFromU8(files["xl/worksheets/sheet1.xml"]), /pageSetUpPr fitToPage="1"/);
  assert.match(strFromU8(files["xl/workbook.xml"]), /Print_Titles/);
  assert.match(strFromU8(files["xl/workbook.xml"]), /Print_Area/);
  assert.match(strFromU8(files["xl/workbook.xml"]), /fullCalcOnLoad="1" forceFullCalc="1"/);
});

test("Excelは未確認金額を0とせず、文字入力を数式として実行しない", () => {
  const wb = XLSX.read(excel(T, [E({ name: '=HYPERLINK("https://example.invalid")', fee: null })]), { type: "buffer" });
  assert.equal(wb.Sheets["受付名簿"].C5.t, "s");
  assert.equal(wb.Sheets["受付名簿"].C5.f, undefined);
  assert.equal(wb.Sheets["選手別参加費"].E5.v, "要確認");
  assert.equal(wb.Sheets["チーム別参加費"].D5.v, "要確認");
  assert.ok(excel(T, []).length > 1000);
});
