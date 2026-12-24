// 受付CSVの検証。Excelで扱う氏名や所属を数式にせず、金額と件数は集計できる数値として出す。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { runInNewContext } = require("node:vm");
const xlsx = require("xlsx");

test("受付CSVは文字列を保護し、引用符・改行・列構成・数値を維持する", () => {
  const window = { addEventListener() {} };
  runInNewContext(fs.readFileSync(path.join(__dirname, "../public/shared/common.js"), "utf8"), { window, setInterval() {}, setTimeout() {} });
  const rows = [
    ["団体名", "申込責任者", "確定出場"],
    ["合成, \"俱楽部\"\r\n受付", "氏名", 2],
    ["＝合成団体", "  +合成氏名", 1],
    ["@担当", "-受付", 0],
    ["\t\r\n文字", "’通常表記", 5],
  ];
  const csv = window.TT.csvText(rows);
  assert.ok(csv.startsWith("\ufeff"));
  assert.ok(csv.includes('"合成, ""俱楽部""\r\n受付"'));
  const book = xlsx.read(Buffer.from(csv), { type: "buffer" });
  const sheet = book.Sheets[book.SheetNames[0]];
  assert.equal(sheet["!ref"], "A1:C5");
  assert.equal(sheet.A2.v, rows[1][0]);
  assert.equal(sheet.B2.v, "氏名");
  assert.equal(sheet.C2.v, 2);
  for (const [cell, raw] of [["A3", rows[2][0]], ["B3", rows[2][1]], ["A4", rows[3][0]], ["B4", rows[3][1]], ["A5", rows[4][0]]]) {
    assert.equal(sheet[cell].t, "s");
    assert.equal(sheet[cell].f, undefined);
    assert.equal(sheet[cell].v, "\u2019" + raw);
  }
  assert.equal(sheet.B5.v, rows[4][1]);
});
