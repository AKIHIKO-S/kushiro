// 受付台帳からExcelに出した名簿・金額・保留情報を、元の申込と照合する。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const XLSX = require("xlsx-js-style");
const { unzipSync, strFromU8 } = require("fflate");
const { buildEntryWorkbook } = require("../lib/entry-workbook");
const { buildCorrectionWorkbook, parseCorrectionWorkbook } = require("../lib/entry-correction-workbook");

function fixture() {
  const person = (slot, id, name) => ({ slot, player_id: id, name, furigana: "けんしょう", team: "合成所属", region: "合成支部", gender: "男子", category: "一般" });
  const entries = [
    { id: "entry-single", kind: "singles", event: "男子シングルス", saved_fee: 0, people: [person("player", "000123", "合成単打選手")] },
    { id: "entry-double", kind: "doubles", event: "男子ダブルス", saved_fee: 900, people: [person("player", "000123", "合成単打選手"), person("partner", "654321", "合成複相手")] },
    { id: "entry-team", kind: "team", event: "団体", saved_fee: null, estimated_fee: null, people: [person("member:0", "100001", "合成団体一"), person("member:1", "100002", "合成団体二"), person("member:2", null, "合成団体三")] },
    { id: "entry-pending", kind: "singles", event: "男子シングルス", saved_fee: 800, people: [person("player", "100004", "合成承認待ち")], status: "pending" },
    { id: "entry-cancelled", kind: "singles", event: "男子シングルス", saved_fee: 800, people: [person("player", "100005", "合成取消")], status: "cancelled" },
  ].map(e => ({ tournament_id: "synthetic", group_id: "group-1", group_name: "合成申込団体", division: "general", status: "confirmed", version: "row-version-1", checks: [], ...e }));
  const confirmed = entries.filter(e => e.status === "confirmed").map(e => ({ ...e, fee: e.saved_fee, display_fee: e.saved_fee, answers: {}, class_text: "一般", lines: e.people.length }));
  const metrics = { tournament_id: "synthetic", name: "合成大会", year: 2099, entries: 3, unique_players: null, person_slots: 6, unmatched_players: 1, saved_fee: 900, estimated_fee: 0, known_fee: 900, unknown_fee_entries: 1, estimated_fee_entries: 0, closed: false, data_status: "unverified", comparable: false };
  return { tournament: { id: "synthetic", name: "合成大会", date: "2099-12-02" }, generated_at: "2099-12-02 12:00", events: confirmed.map(e => ({ name: e.event, kind: e.kind })),
    groups: [{ name: "合成申込団体", entries: confirmed, fee_total: 900, fee_unknown: true, fee_unresolved: true }], review: [], normalized_entries: entries,
    statistics: { selected: metrics, history: [metrics], previous: null, groups: [{ id: "group-1", name: "合成申込団体", current: metrics, history: [metrics] }], comparisons: { known_fee: { delta: null, rate: null, reason: "金額不明のため保留" } },
      cumulative: { available: false, reason: "申込日時が未確認" }, normalized_entries: entries } };
}
const read = buffer => XLSX.read(buffer, { type: "buffer", cellNF: true });
const rows = (wb, name) => XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: "" }).slice(4);
function edit(buffer, fn) {
  const wb = read(buffer);
  fn(wb.Sheets["疑義修正"], wb);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

test("個人別名簿・全件明細・枠単位の金額・領収書保留を維持する", () => {
  const wb = read(buildEntryWorkbook(fixture()));
  assert.equal(rows(wb, "選手名簿").length, 6);
  assert.equal(rows(wb, "男子ダブルス").length, 2);
  assert.equal(rows(wb, "団体").length, 3);
  assert.equal(rows(wb, "選手明細").length, 8);
  const details = rows(wb, "申込明細");
  assert.equal(details.length, 5);
  assert.equal(details[0][8], 0, "保存0円は欠損と扱わない");
  assert.equal(details[2][8], "不明");
  assert.equal(details[2][11], "不明");
  assert.equal(rows(wb, "領収書差し込み用").length, 0);
  for (const name of ["選手名簿", "選手明細", "男子ダブルス", "団体"]) {
    const headers = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1 })[3];
    assert.ok(!headers.some(h => /参加費|保存額|算出額/.test(h)), name);
  }
  assert.equal(rows(wb, "年度統計")[0][3], "未確定");
  assert.equal(rows(wb, "受付推移").length, 0);
  assert.equal(wb.Sheets["受付推移"].A2.v, "申込日時が未確認");
  assert.ok(rows(wb, "団体前年比").some(r => r.includes("金額不明のため保留")));
});

test("保存済み全シートの結合0・Table・フィルター・固定行・実チャートが存在する", () => {
  const buffer = buildEntryWorkbook(fixture()), files = unzipSync(buffer), wb = read(buffer);
  const all = Object.keys(files);
  assert.equal(all.filter(p => /^xl\/tables\/table\d+\.xml$/.test(p)).length, wb.SheetNames.length);
  assert.equal(all.filter(p => /^xl\/charts\/chart\d+\.xml$/.test(p)).length, 3);
  for (let i = 1; i <= wb.SheetNames.length; i++) {
    const xml = strFromU8(files[`xl/worksheets/sheet${i}.xml`]);
    assert.ok(!xml.includes("<mergeCell"));
    assert.ok(xml.includes('state="frozen"'));
    assert.ok(xml.includes('<tableParts count="1">'));
    assert.ok(xml.includes("<autoFilter"));
  }
  const styles = strFromU8(files["xl/styles.xml"]);
  assert.ok(styles.includes('<sz val="13"/>'));
  assert.ok(styles.includes('<sz val="11"/>'));
  assert.ok(!styles.includes('<sz val="10.5"/>'));
  const chart = strFromU8(files["xl/charts/chart2.xml"]);
  assert.ok(!chart.match(/<c:numCache>[\s\S]*?未確定/));
  assert.ok(!chart.includes('<c:pt idx="0"><c:v>0</c:v></c:pt>'), "実人数の未知を0にしない");
});

test("修正Excelは無編集なら変更0、氏名・選手ID・保存0円を往復できる", () => {
  const buffer = buildCorrectionWorkbook(fixture());
  const unchanged = parseCorrectionWorkbook(buffer);
  assert.equal(unchanged.tournament_id, "synthetic");
  assert.equal(unchanged.rows.length, 8);
  assert.deepEqual(unchanged.changes, []);
  const updated = edit(buffer, ws => { ws.I5 = { t: "s", v: "=合成変更氏名" }; ws.U5 = { t: "s", v: "000124" }; ws.W5 = { t: "n", v: 0 }; ws.W6 = { t: "n", v: 0 }; });
  assert.deepEqual(parseCorrectionWorkbook(updated).changes, [
    { entrant_id: "entry-single", slot: "player", version: "row-version-1", fields: { name: "=合成変更氏名", player_id: "000124" } },
    { entrant_id: "entry-double", slot: "player", version: "row-version-1", fields: { fee: 0 } },
  ]);
});

test("修正Excelは空欄化と不明額→保存0円を区別する", () => {
  const buffer = buildCorrectionWorkbook(fixture());
  const updated = edit(buffer, ws => { ws.K5 = { t: "s", v: "" }; ws.W6 = { t: "s", v: "" }; ws.W8 = { t: "n", v: 0 }; });
  const result = parseCorrectionWorkbook(updated);
  assert.deepEqual(result.changes.map(c => c.fields), [{ furigana: "" }, { fee: null }, { fee: 0 }]);
});

test("数式・元値改変・識別子改変・重複行・ペア側金額・不正な保存額を拒否する", () => {
  const buffer = buildCorrectionWorkbook(fixture());
  for (const change of [
    ws => { ws.I5 = { t: "n", v: 1, f: "1+1" }; },
    ws => { ws.H5 = { t: "s", v: "改変元値" }; },
    ws => { ws.A5 = { t: "s", v: "別申込" }; },
    ws => { ws.C5 = { t: "s", v: "別版" }; },
    ws => { ws.W7 = { t: "n", v: 800 }; },
    ws => { ws.W5 = { t: "s", v: "不明" }; },
    ws => { ws.W5 = { t: "n", v: -1 }; },
    ws => { for (let c = 0; c < 23; c++) { const col = XLSX.utils.encode_col(c); ws[col + "6"] = ws[col + "5"]; } },
  ]) assert.throws(() => parseCorrectionWorkbook(edit(buffer, change)));
});

test("外部入力は文字列セルとして書き出し、式を生成しない", () => {
  const data = fixture();
  data.groups[0].entries[0].people[0].name = '=HYPERLINK("https://invalid.example","合成")';
  data.normalized_entries[0].people[0].team = "+合成所属";
  const wb = read(buildEntryWorkbook(data));
  assert.equal(wb.Sheets["選手名簿"].D5.t, "s");
  assert.ok(wb.Sheets["選手名簿"].D5.v.startsWith("="));
  for (const ws of Object.values(wb.Sheets)) for (const [key, cell] of Object.entries(ws)) if (!key.startsWith("!")) assert.equal(cell.f, undefined);
});

test("保存額確定の0円団体だけ領収書へ出し、算出額の団体は保留する", () => {
  const data = fixture();
  const zero = data.groups[0].entries[0];
  data.groups = [{ name: "合成無料団体", entries: [zero], fee_total: 0, fee_unknown: false, fee_unresolved: false },
    { name: "合成算出団体", entries: [{ ...zero, fee: null, display_fee: 500, fee_estimated: true }], fee_total: 500, fee_unknown: true }];
  const receipt = rows(read(buildEntryWorkbook(data)), "領収書差し込み用");
  assert.equal(receipt.length, 1);
  assert.equal(receipt[0][3], 0);
});

test("選手ID表示と修正は6桁番号を優先し、重複除去は内部IDを維持する", () => {
  const data = fixture();
  const p = data.normalized_entries[0].people[0];
  p.player_id = "synthetic-internal-uuid";
  p.player_no = "001234";
  const buffer = buildEntryWorkbook(data), wb = read(buffer);
  assert.ok(rows(wb, "選手明細")[0].includes("001234"));
  assert.ok(!rows(wb, "選手明細")[0].includes("synthetic-internal-uuid"));
  const correction = buildCorrectionWorkbook(data);
  assert.equal(read(correction).Sheets["疑義修正"].T5.v, "001234");
  assert.equal(read(correction).Sheets["疑義修正"].U5.z, "@", "編集後も6桁の先頭0を保持する");
  assert.deepEqual(parseCorrectionWorkbook(correction).changes, []);
  const result = parseCorrectionWorkbook(edit(correction, ws => { ws.U5 = { t: "s", v: "001235" }; }));
  assert.deepEqual(result.changes[0].fields, { player_id: "001235" });
});

test("修正Excelの性別は日本語で編集し、APIへ内部値を返す", () => {
  const data = fixture();
  data.normalized_entries[0].people[0].gender = "male";
  const buffer = buildCorrectionWorkbook(data);
  assert.equal(read(buffer).Sheets["疑義修正"].P5.v, "男子");
  assert.deepEqual(parseCorrectionWorkbook(buffer).changes, []);
  const result = parseCorrectionWorkbook(edit(buffer, ws => { ws.Q5 = { t: "s", v: "女子" }; }));
  assert.deepEqual(result.changes[0].fields, { gender: "female" });
});

module.exports = { fixture };
