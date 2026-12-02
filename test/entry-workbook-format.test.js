// 集計表Excelの体裁の回帰テスト(できあがった xlsx を読み戻して確かめる)。
//
// 守らせる不変条件:
//   ① No. の列は通貨(円)ではなく数値の書式(0)。人数の列は桁区切り、金額だけが「円」
//   ② 区分は内部値(general など)ではなく日本語の区分名で出る
//   ③ 種目の見出しに参加料を併記する(学生料金・参加区分の料金があればそれも)。料金が未設定なら併記しない
// 実行: node --test test/entry-workbook-format.test.js
process.env.DB_PATH = require("path").join(require("os").tmpdir(), "ktta_wbfmt_" + process.pid + ".db");
const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const XLSX = require("xlsx-js-style");
const db = require("../db");
const { buildEntryWorkbook } = require("../lib/entry-workbook");

after(() => { for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(process.env.DB_PATH + ext, { force: true }); } catch (e) {} } });

test("No.は数値書式・区分は日本語・種目見出しに参加料を併記", () => {
  const t = db.createTournament({ name: "体裁検証大会", date: "2099-12-06" });
  db.updateEntrySettings(t.id, { entries_open: 1, entry_deadline: "", event_config: [
    { name: "男子シングルス", type: "singles", fee: 2000 },
    { name: "一般ダブルス", type: "doubles", fee: 1500, fee_student: 1000 },
    { name: "小学生シングルス", type: "singles", fee: 500, entry_categories: [
      { value: "hopes", label: "ホープス(4年以下)", short: "ホープス", fee_override: 400 }, { value: "cub", label: "カブ", short: "カブ", fee_override: 300 }] },
    { name: "料金未設定シングルス", type: "singles" },
  ] });
  let n = 0;
  const go = (team, entry) => {
    const r = db.createTeamEntry(t.id, { team_name: team, contact_name: "担当 " + (++n), contact_tel: "1", contact_email: "a@b.co", entries: [entry] }, "wb" + n, {});
    assert.ok(!r.error, r.error);
    return r;
  };
  go("A団", { event: "男子シングルス", type: "singles", name: "甲 一", furigana: "こう いち", team: "A団", division: "general" });
  go("B団", { event: "一般ダブルス", type: "doubles", name1: "乙 一", name2: "乙 二", furigana1: "おつ いち", furigana2: "おつ に", team1: "B団", team2: "B団", division: "middle" });
  go("C団", { event: "小学生シングルス", type: "singles", name: "丙 一", furigana: "へい いち", team: "C団", division: "hopes" });
  go("D団", { event: "料金未設定シングルス", type: "singles", name: "丁 一", furigana: "てい いち", team: "D団" });

  const buf = buildEntryWorkbook(db.getEntryExport(t.id));
  const wb = XLSX.read(buf, { type: "buffer", cellNF: true });
  const sh = wb.Sheets["集計用"];
  // ① No.列(A5〜)
  for (const a of ["A5", "A6", "A7", "A8"]) { assert.strictEqual(sh[a].z, "0", a + " は数値書式: " + sh[a].z); assert.ok(!/円/.test(sh[a].w), a + ": " + sh[a].w); }
  // 金額の列だけが円
  const feeHead = XLSX.utils.decode_range(sh["!ref"]).e.c - 1;
  assert.match(sh[XLSX.utils.encode_cell({ r: 4, c: feeHead })].z, /円/);
  // ③ 見出し
  const heads = []; for (let c = 0; c <= XLSX.utils.decode_range(sh["!ref"]).e.c; c++) { const x = sh[XLSX.utils.encode_cell({ r: 3, c })]; heads.push(x ? x.v : ""); }
  const joined = heads.join("|");
  assert.ok(joined.includes("(¥2,000)"), joined);
  assert.ok(joined.includes("¥1,500（学生 ¥1,000）"));
  assert.ok(joined.includes("¥500（ホープス ¥400・カブ ¥300）"));
  const none = heads.find(h => h.startsWith("料金未設定"));
  assert.ok(none && !/[¥(]/.test(none), "料金が未設定なら併記しない: " + none);
  // ② 区分(選手名簿の区分の列)
  const ros = wb.Sheets["選手名簿"];
  const texts = []; Object.keys(ros).filter(k => k[0] !== "!").forEach(k => texts.push(String(ros[k].v)));
  assert.ok(texts.includes("一般") && texts.includes("中学生") && texts.includes("ホープス"), "区分は日本語: " + texts.filter(x => x.length < 8).join(","));
  assert.ok(!texts.some(x => /^(general|middle|high|hopes|student)$/.test(x)), "内部値が出ていない");
});

test("種目見出しの塗りは性別で変わる(男子=青・女子=赤・混合=緑・その他=無色)", () => {
  const t = db.createTournament({ name: "色分け検証大会", date: "2099-12-06" });
  db.updateEntrySettings(t.id, { entries_open: 1, entry_deadline: "", event_config: [
    { name: "男子シングルス", type: "singles", fee: 1 }, { name: "女子シングルス", type: "singles", fee: 1 },
    { name: "混合ダブルス", type: "doubles", fee: 1 }, { name: "ラージボール", type: "singles", fee: 1 } ] });
  let n = 0;
  const add = (ev, type, who) => { const r = db.createTeamEntry(t.id, { team_name: "色" + (++n), contact_name: "担当" + n, contact_tel: "1", contact_email: "a@b.co",
    entries: [type === "doubles" ? { event: ev, type, name1: who + "一", name2: who + "二", furigana1: "あ い", furigana2: "う え", team1: "x", team2: "x" } : { event: ev, type, name: who, furigana: "あ い", team: "x" }] }, "g" + n, {}); assert.ok(!r.error, r.error); };
  add("男子シングルス", "singles", "甲 一"); add("女子シングルス", "singles", "乙 一"); add("混合ダブルス", "doubles", "丙 "); add("ラージボール", "singles", "丁 一");
  const buf = buildEntryWorkbook(db.getEntryExport(t.id));
  const wb = XLSX.read(buf, { type: "buffer", cellStyles: true });
  const sh = wb.Sheets["集計用"];
  const fills = [3, 4, 5, 6].map(c => { const x = sh[XLSX.utils.encode_cell({ r: 3, c })]; return [x.v.split("\n")[0], x.s && x.s.fgColor && x.s.fgColor.rgb]; });
  const by = Object.fromEntries(fills);
  assert.strictEqual(by["男子"], "EAF1FA");
  assert.strictEqual(by["女子"], "FCEDEF");
  assert.strictEqual(by["混合ダブルス"] || by["混合"], "E7F3EA");
  assert.notStrictEqual(by["ラージボール"], "EAF1FA");
  assert.strictEqual(by["ラージボール"], "FFFFFF", "判定できない種目は白(無色)");
});

test("旧データの保存額が空でも単一料金なら団体別に算出し、疑義一覧に根拠を残す", () => {
  const t = db.createTournament({ name: "旧データ集計", date: "2099-12-06" });
  db.updateEntrySettings(t.id, { event_config: [{ name: "男子シングルス", type: "singles", fee: 500 }] });
  db.createEntrant({ tournament_id: t.id, event: "男子シングルス", name: "架空 一郎", team: "架空中学校", status: "confirmed" });
  db.createEntrant({ tournament_id: t.id, event: "男子シングルス", name: "架空 二郎", team: "架空中学校", status: "confirmed" });
  const data = db.getEntryExport(t.id);
  assert.equal(data.groups[0].fee_total, 1000);
  assert.equal(data.groups[0].fee_unknown, true);
  assert.ok(data.groups[0].entries.every(e => e.fee === null && e.display_fee === 500));
  const book = XLSX.read(buildEntryWorkbook(data), { type: "buffer" });
  const summary = XLSX.utils.sheet_to_json(book.Sheets["集計用"], { header: 1 });
  assert.equal(summary[4].at(-2), 1000);
  assert.equal(summary[5].at(-2), 1000);
  const doubts = XLSX.utils.sheet_to_json(book.Sheets["疑義一覧"], { header: 1 }).slice(4);
  assert.equal(doubts.filter(r => String(r[2]).includes("大会設定から算出")).length, 2);
  const receiptRows = XLSX.utils.sheet_to_json(book.Sheets["領収書差し込み用"], { header: 1 }).slice(4);
  assert.equal(receiptRows.length, 0, "推計額のまま領収書を発行しない");
});

test("料金区分が不明な旧データには金額を作らず、集計と疑義一覧に算出不可を示す", () => {
  const t = db.createTournament({ name: "複数料金検証", date: "2099-12-07" });
  db.updateEntrySettings(t.id, { event_config: [{ name: "混合シングルス", type: "singles", fee: 500, fee_student: 300 }] });
  db.createEntrant({ tournament_id: t.id, event: "混合シングルス", name: "架空 三郎", team: "架空団体", status: "confirmed" });
  const data = db.getEntryExport(t.id);
  assert.equal(data.groups[0].fee_unresolved, true);
  const book = XLSX.read(buildEntryWorkbook(data), { type: "buffer" });
  assert.equal(XLSX.utils.sheet_to_json(book.Sheets["集計用"], { header: 1 })[4].at(-2), "算出不可");
  assert.ok(XLSX.utils.sheet_to_json(book.Sheets["疑義一覧"], { header: 1 }).flat().includes("参加費を算出できません（要確認）"));
});
