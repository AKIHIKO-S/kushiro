// 運営が受け付ける申込Excelの形式と容量を検証する。現行版と旧版の互換も確かめる。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const XLSX = require("xlsx");
const { buildEntryTemplate } = require("../lib/entry-template");
const { readPublicEntry } = require("../lib/entry-upload");
const { readLimitedWorkbook, LIMITS } = require("../lib/entry-upload-workbook");

const config = { events: [{ name: "合成種目", type: "singles", category: "middle" }],
  fieldConfig: { fields: { grade: "optional" } } };
const template = buildEntryTemplate({ ...config, tournament: { name: "合成大会" } });
function filled(bookType, extra = {}) {
  const wb = XLSX.read(template);
  wb.Sheets["申込者"].B5 = { t: "s", v: "合成チーム" };
  const ws = wb.Sheets["合成種目"];
  XLSX.utils.sheet_add_aoa(ws, [["テスト 甲"]], { origin: "A6" });
  for (const [origin, value] of Object.entries(extra)) XLSX.utils.sheet_add_aoa(ws, [[value]], { origin });
  return XLSX.write(wb, { type: "buffer", bookType, compression: true });
}

test("配布直後のテンプレートと、記入したxlsx・旧xlsで入力値を維持する", async () => {
  const empty = await readPublicEntry(template, config);
  assert.deepEqual(empty, { contact: {}, events: [], warnings: [] });
  for (const type of ["xlsx", "biff8"]) {
    const out = await readPublicEntry(filled(type), config);
    assert.equal(out.error, undefined);
    assert.equal(out.contact.team_name, "合成チーム");
    assert.equal(out.events[0].rows[0].name, "テスト 甲");
    assert.deepEqual(out.warnings, []);
  }
});

test("正規テンプレートのまま検査予算を下げて、容量・部品数・シート数の拒否を確認", () => {
  assert.throws(() => readLimitedWorkbook(template, { ...LIMITS, expanded: 256 }), /展開後の容量/);
  assert.throws(() => readLimitedWorkbook(template, { ...LIMITS, parts: 1 }), /ファイル数/);
  for (const type of ["xlsx", "biff8"]) {
    assert.throws(() => readLimitedWorkbook(filled(type), { ...LIMITS, sheets: 2 }), /シート数/);
  }
});

test("空行を含めて走査し、記入例の次から300行目までを返す。省略した行は警告する", async () => {
  for (const type of ["xlsx", "biff8"]) {
    const out = await readPublicEntry(filled(type, { A305: "範囲内", A306: "範囲外", A315: "次ページ" }), config);
    assert.deepEqual(out.events[0].rows.map(r => r.name), ["テスト 甲", "範囲内"]);
    assert.match(out.warnings.join(""), /読み込んでいません/);
  }
});

test("正規テンプレートでも同時枠を超えたら待たせず、時間切れ後は再受付できる", async () => {
  const first = readPublicEntry(template, config, 1), second = readPublicEntry(template, config, 1);
  assert.equal((await readPublicEntry(template, config)).busy, true);
  for (const out of await Promise.all([first, second])) assert.match(out.error, /制限時間/);
  assert.deepEqual((await readPublicEntry(template, config)).warnings, []);
});
