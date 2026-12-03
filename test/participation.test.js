// 年度の参加記録(lib/participation.js)。合成データのテスト用DBだけで行う。
//  ① 取り込みは冪等(同じ大会を2回入れても増えない・内容が変われば置き換える)。大会単位で取り消せる
//  ② 試合・entrants・選手(Elo)を変えない。選手DBに無い人を作らない
//  ③ 同姓同名・選手DBに無い人は「決めない」。番号一致→氏名一致の順
//  ④ 集計は実人数(漢字一致)と延べ・区分・性別・所属・参加大会数。氏名を含めない
//  ⑤ 壊れた取り込みファイルは理由を返し、何も書かない
// 実行: node --test test/participation.test.js
process.env.DB_PATH = (process.env.TEST_TMP || "/tmp") + "/ktta_participation_" + process.pid + ".db";
const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const Database = require("better-sqlite3");
const db = require("../db");
after(() => { for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(process.env.DB_PATH + ext, { force: true }); } catch (e) {} } });

const raw = () => new Database(process.env.DB_PATH);
const count = (sql) => { const r = raw(); const n = r.prepare(sql).get().n; r.close(); return n; };
const mk = (name, team) => db.createPlayer({ name, furigana: "かくう", team, _allowAnyName: true });
const a = mk("架空甲一", "甲会");
mk("架空乙二", "乙会"); mk("架空乙二", "丙会");   // 同姓同名
const rec = (name, event, over) => ({ name, event, team: "甲会", type: "singles", category: "一般", gender: "male", ...over });
const payload = () => ({
  format: "ktta-participation-v1", season: "2026",
  tournaments: [
    { id: "t-a", name: "架空杯", date: "2026-04-01", records: [
      rec("架空甲一", "一般男子シングルス", { player_no: a.player_no }), rec("架空甲一", "一般男子ダブルス", { type: "doubles" }),
      rec("架空乙二", "一般男子シングルス"), rec("架空丙三", "一般女子シングルス", { gender: "female", team: "架空中学", category: "中学", category_inferred: true }),
      rec("架空丙三", "一般女子シングルス", { gender: "female", team: "架空中学", category: "中学" }),   // 同じ記載の重複
      rec("", "空の行"),
    ] },
    { id: "t-b", name: "架空リーグ", date: "2026-07-11", records: [rec("架空甲一", "団体", { type: "team" }), rec("架空丁四", "団体", { type: "team", gender: "", category: "" })] },
  ],
});

test("③ プレビュー: 番号一致→氏名一致→同姓同名→無し。DBは変えない", () => {
  const before = count("SELECT COUNT(*) n FROM participation_records");
  const pv = db.participation.preview(payload());
  assert.ifError(pv.error);
  const t = pv.tournaments[0];
  assert.deepStrictEqual(t.match, { by_no: 1, by_name: 0, ambiguous: 1, not_found: 1 });
  assert.strictEqual(t.people, 3);
  assert.strictEqual(t.entries, 4, "重複と空の行は除く");
  assert.deepStrictEqual(t.ambiguous, ["架空乙二"]);
  assert.deepStrictEqual(t.not_found, ["架空丙三"]);
  assert.strictEqual(pv.skipped, 2);
  assert.strictEqual(pv.tournaments[1].match.by_name, 1);
  assert.strictEqual(count("SELECT COUNT(*) n FROM participation_records"), before);
});

test("①② 取り込みは冪等で置き換え。試合・entrants・選手は変わらない。大会単位で取り消せる", () => {
  const snapshot = () => [count("SELECT COUNT(*) n FROM matches"), count("SELECT COUNT(*) n FROM entrants"), count("SELECT COUNT(*) n FROM players"), count("SELECT COALESCE(SUM(rating),0) n FROM players")];
  const before = snapshot();
  const r1 = db.participation.apply(payload());
  assert.strictEqual(r1.inserted, 6);
  const r2 = db.participation.apply(payload());
  assert.strictEqual(r2.inserted, 6);
  assert.strictEqual(r2.replaced, 6, "2回目は置き換え");
  assert.strictEqual(count("SELECT COUNT(*) n FROM participation_records"), 6, "増えない");
  const changed = payload(); changed.tournaments[0].records = [rec("架空甲一", "一般男子シングルス")];
  db.participation.apply(changed);
  assert.strictEqual(count("SELECT COUNT(*) n FROM participation_records WHERE ext_id='t-a'"), 1, "内容が変われば置き換える");
  assert.deepStrictEqual(snapshot(), before, "試合・entrants・選手数・レーティングは不変");
  assert.strictEqual(db.participation.remove("t-a").removed, 1);
  assert.ok(db.participation.remove("t-a").error, "2回目の取り消しは何もしない");
  assert.strictEqual(count("SELECT COUNT(*) n FROM participation_records"), 2);
  db.participation.apply(payload());
});

test("④ 集計: 実人数・延べ・内訳・参加大会数。氏名を含めない", () => {
  const s = db.participation.stats("2026");
  assert.strictEqual(s.total_people, 4);
  assert.strictEqual(s.total_entries, 6);
  assert.deepStrictEqual(s.tournaments.map((t) => [t.ext_id, t.people, t.entries]), [["t-a", 3, 4], ["t-b", 2, 2]]);
  const cat = Object.fromEntries(s.by_category.map((c) => [c.label, c.entries]));
  assert.deepStrictEqual(cat, { "中学": 1, "一般": 4, "不明": 1 });
  assert.strictEqual(s.by_category.find((c) => c.label === "中学").inferred, 1);
  assert.deepStrictEqual(s.participation_count, [{ n: 1, people: 3 }, { n: 2, people: 1 }]);
  const json = JSON.stringify(s);
  for (const n of ["架空甲一", "架空乙二", "架空丙三", "架空丁四"]) assert.ok(!json.includes(n), "集計に氏名を入れない");
  assert.deepStrictEqual(db.participation.seasons().map((x) => x.season), ["2026"]);
});

test("⑤ 壊れた取り込みファイルは理由を返し、何も書かない", () => {
  const n = count("SELECT COUNT(*) n FROM participation_records");
  for (const bad of [null, {}, { format: "x" }, { format: "ktta-participation-v1", season: "26", tournaments: [] },
    { format: "ktta-participation-v1", season: "2026", tournaments: [{ id: "a b", name: "x", date: "2026-01-01" }] },
    { format: "ktta-participation-v1", season: "2026", tournaments: [{ id: "ok-1", name: "x", date: "1/1" }] },
    { format: "ktta-participation-v1", season: "2026", tournaments: [{ id: "ok-1", name: "x", date: "2026-01-01" }, { id: "ok-1", name: "y", date: "2026-01-02" }] }]) {
    assert.ok(db.participation.preview(bad).error, JSON.stringify(bad));
    assert.ok(db.participation.apply(bad).error);
  }
  assert.strictEqual(count("SELECT COUNT(*) n FROM participation_records"), n);
});
