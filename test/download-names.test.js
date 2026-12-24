// Excel・PDFなどの配布名を検証する。大会の日付と日本時間での扱いが対象。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const files = require("../public/shared/download-names");

test("大会の開催初日を日本時間で使い、日付不明なら日付を補わない", () => {
  const t = { name: "架空杯", date: "2026-12-31T15:00:00Z" };
  assert.equal(files.file("対戦票", t, "xlsx"), "対戦票2027年01月01日架空杯.xlsx");
  assert.equal(files.title("名簿", { ...t, date:"2024年2月29日〜3月2日" }), "名簿2024年02月29日架空杯");
  assert.equal(files.file("領収書", { ...t, date:"2025-02-29" }, "html"), "領収書架空杯.html");
  assert.equal(files.file("白紙トーナメント表", null, "xlsx", "32名"), "白紙トーナメント表_32名.xlsx");
});

test("長い名前も拡張子と識別子を保持し、パス・制御文字と不正な文字は除く", () => {
  const name = files.file("トーナメント表", {name:"シ\u3099ュニア/杯\\\u202e\r\n\ud800" + "長".repeat(100)}, "xlsx", "単:*?", "A");
  assert.ok(name.startsWith("トーナメント表ジュニア／杯＼"));
  assert.ok(name.endsWith("_単____A.xlsx"));
  assert.ok(Buffer.byteLength(name) <= 230);
  assert.doesNotMatch(name, /[\\/:*?"<>|\r\n\u202e]|\p{Cs}/u);
});

test("Blobの保存時もサーバーのUTF-8名を採り、壊れた応答・別の拡張子は採らない", () => {
  const expected = "申込統計2027年01月02日架空(O'Brien)杯_一部;二部.xlsx";
  const cd = files.attachment(expected, "stats.xlsx");
  assert.match(cd, /^attachment; filename="stats.xlsx"; filename\*=UTF-8''[^\s;'()]+$/);
  const name = value => files.fromResponse({headers: new Headers({"content-disposition":value})}, "予備.xlsx");
  assert.equal(name(cd), expected);
  assert.equal(name("attachment; filename*=UTF-8''%xx.xlsx"), "予備.xlsx");
  assert.equal(name('attachment; filename="wrong.html"'), "予備.xlsx");
  assert.equal(name('attachment; filename="old.xlsx"'), "old.xlsx");
});

test("バックアップはUTC採取日時を日本時間に変換し、同時刻の識別子を残す", () => {
  assert.equal(files.snapshot("auto_2026-12-31_15-02-03_abcdef1234567890.db"), "DBバックアップ2027年01月01日_000203_自動_abcdef1234567890.db");
  assert.equal(files.exportName("全選手", "csv", new Date("2026-12-31T15:02:03Z")), "全選手2027年01月01日_000203.csv");
});
