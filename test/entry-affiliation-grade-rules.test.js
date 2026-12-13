// 2026-12-02 オーナー承認の規則(申込の送信時検査): 
//  - 所属は団体戦ではない種目(個人戦・ダブルス・混合)で必須。団体戦は聞かない
//  - 学年は学年別の種目だけ必須。ふつうの種目では聞かない。大会の学年スイッチがオフなら全種目で聞かない
//  - 団体戦と個人戦が混在する申込は、記入した行ごとに判定する
//  - フォームHTML(entry_form.js)のブラウザ側規則も同じ結果になる
// 実行: node --test test/entry-affiliation-grade-rules.test.js
process.env.DB_PATH = (process.env.TEST_TMP || "/tmp") + "/ktta_affgrade_" + process.pid + ".db";
const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const db = require("../db");
const entryForm = require("../entry_form.js");

after(() => { for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(process.env.DB_PATH + ext, { force: true }); } catch (e) {} } });

const EVENTS = [
  { name: "一般男子シングルス", type: "singles", category: "general", fee: 1000 },
  { name: "中学男子シングルス", type: "singles", category: "middle", fee: 800 },
  { name: "一般ダブルス", type: "doubles", category: "general", fee: 1600 },
  { name: "混合ダブルス", type: "mixed", category: "general", fee: 1600 },
  { name: "団体戦", type: "team", category: "general", fee: 3000, per_team: 4, per_team_min: 3 },
];
function openT(fields, overrides) {
  const t = db.createTournament({ name: "規則検証大会", date: "2027-10-10" });
  db.updateEntrySettings(t.id, { entries_open: 1, event_config: EVENTS,
    field_config: { version: 2, fields: { team_name: "required", ...fields }, custom: [], event_overrides: overrides || {} } });
  return db.getTournament(t.id);
}
const BASE = { team_name: "検証クラブ", contact_name: "担当 太郎", contact_tel: "0154-00-0000", contact_email: "t@example.com" };
const submit = (t, entries) => db.createTeamEntry(t.id, { ...BASE, entries }, "op-" + Math.random().toString(36).slice(2), { enforce: true });
const single = (over) => ({ event: "一般男子シングルス", type: "singles", name: "山田 太郎", team: "検証ク", ...over });

test("所属: 個人戦・ダブルス・混合は必須。空ならエラー、書けば通る", () => {
  const t = openT({ player_team: "optional" });   // 大会設定が任意でも、団体戦ではない種目は必須
  assert.match(submit(t, [single({ team: "" })]).error || "", /所属を入力してください/);
  assert.match(submit(t, [{ event: "一般ダブルス", type: "doubles", name1: "甲 一", name2: "乙 二", team1: "", team2: "ク" }]).error || "", /選手1の所属/);
  assert.match(submit(t, [{ event: "混合ダブルス", type: "mixed", name1: "甲 一", name2: "乙 二", team1: "ク", team2: "" }]).error || "", /選手2の所属/);
  assert.ok(!submit(t, [single({})]).error);
});
test("所属: 団体戦は必須にしない(チーム名とメンバーだけで通る)", () => {
  const t = openT({ player_team: "optional" });
  const r = submit(t, [{ event: "団体戦", type: "team", team_name: "検証A", members: ["甲", "乙", "丙"] }]);
  assert.ok(!r.error, r.error);
});
test("所属: 団体戦と個人戦が混在する申込は、記入した行ごとに判定する", () => {
  const t = openT({ player_team: "optional" });
  const team = { event: "団体戦", type: "team", team_name: "検証A", members: ["甲", "乙", "丙"] };
  assert.match(submit(t, [team, single({ team: "" })]).error || "", /所属を入力してください/, "個人戦の行の所属が空ならエラー");
  assert.ok(!submit(t, [team, single({})]).error, "個人戦の所属があれば通る");
});
test("所属: 大会設定で聞かない(hidden)ときと、種目ごとの上書き(任意)は尊重する", () => {
  assert.ok(!submit(openT({ player_team: "hidden" }), [single({ team: "" })]).error);
  const t = openT({ player_team: "optional" }, { "一般男子シングルス": { player_team: "optional" } });
  assert.ok(!submit(t, [single({ team: "" })]).error);
});
test("学年: 学年別の種目だけ必須。ふつうの種目は聞かない(送られても必須にしない)", () => {
  const t = openT({ player_team: "optional", grade: "optional" });
  assert.ok(!submit(t, [single({})]).error, "一般は学年なしで通る");
  assert.match(submit(t, [single({ event: "中学男子シングルス" })]).error || "", /学年を入力してください/);
  assert.ok(!submit(t, [single({ event: "中学男子シングルス", extra_json: { grade: "中2" } })]).error);
});
test("学年: 大会の学年スイッチがオフ(hidden)なら学年別でも聞かない", () => {
  const t = openT({ player_team: "optional", grade: "hidden" });
  assert.ok(!submit(t, [single({ event: "中学男子シングルス" })]).error);
});
test("学年: 種目ごとの上書きは主催者の判断を優先する", () => {
  const t = openT({ player_team: "optional", grade: "optional" }, { "一般男子シングルス": { grade: "required" } });
  assert.match(submit(t, [single({})]).error || "", /学年を入力してください/);
});

// フォームHTML側(ブラウザで動く規則関数をそのまま取り出して検証する)
test("フォームHTML: gradeStateFor / ptStateFor が同じ規則で、団体戦の所属は出さない", () => {
  const t = { id: "tf", name: "検証", date: "2027-10-10", entries_open: 1 };
  const html = entryForm.buildEntryFormHTML(t, EVENTS, { field_config: { version: 2, fields: { team_name: "required", player_team: "optional", grade: "optional" }, custom: [], event_overrides: {} }, submit_url: "/x" });
  const js = html.match(/function isStudentEvent[\s\S]*?function ptStateFor[\s\S]*?\n}\n/)[0]
    + html.match(/function fstFor[\s\S]*?\n}\n/)[0];
  const browserEvents = JSON.parse(html.match(/const EVENTS = (.+);/)[1]);
  const fn = new Function("FIELD_CFG", "EVENTS", js + "; return { gradeStateFor, ptStateFor };");
  const r = fn({ fields: { player_team: "optional", grade: "optional" }, event_overrides: {} }, browserEvents);
  const ev = Object.fromEntries(EVENTS.map(e => [e.name, e]));
  assert.strictEqual(r.gradeStateFor(ev["一般男子シングルス"], "一般男子シングルス"), "hidden");
  assert.strictEqual(r.gradeStateFor(ev["中学男子シングルス"], "中学男子シングルス"), "required");
  assert.strictEqual(r.ptStateFor("一般男子シングルス"), "required");
  assert.strictEqual(r.ptStateFor("中学男子シングルス"), "optional");
  const off = fn({ fields: { player_team: "hidden", grade: "hidden" }, event_overrides: {} }, browserEvents);
  assert.strictEqual(off.gradeStateFor(ev["中学男子シングルス"], "中学男子シングルス"), "hidden");
  assert.strictEqual(off.ptStateFor("一般男子シングルス"), "hidden");
});

// 確認・修正ページ(2026-12-02): 種目の色・注意書き・固定ボタン・種目の並び順
test("確認ページ: 種目色は8色すべて別。注意書きと固定の保存ボタンがある。種目の並び順を使って色を割り当てる", () => {
  const html = entryForm.buildApplicantStatusHTML();
  const cs = [...html.matchAll(/\.c(\d)\{--c:(#[0-9a-f]{6});--t:(#[0-9a-f]{6})\}/g)];
  assert.strictEqual(cs.length, 8, "8色");
  assert.strictEqual(new Set(cs.map(m => m[2])).size, 8, "文字色が重ならない");
  assert.strictEqual(new Set(cs.map(m => m[3])).size, 8, "地色が重ならない");
  assert.match(html, /notice-strong/);
  assert.match(html, /修正する前にお読みください/);
  assert.match(html, /#editPane \.mfoot\{position:fixed/, "保存ボタンは下に固定");
  assert.match(html, /d\.event_order/, "大会の種目順で色を決める");
  assert.match(html, /k>=8\?/, "9種目目以降は番号を併記");
  assert.match(html, /@media\(min-width:960px\)\{\s*\.wrap\{max-width:none/, "PCは画面幅いっぱい");
});
test("申込の確認データに、大会の種目の並び順(event_order)が入る", () => {
  const t = openT({ player_team: "optional" });
  const r = submit(t, [single({})]);
  assert.ok(!r.error, r.error);
  const sid = r.submission_id || (r.submission && r.submission.id);
  assert.ok(sid, "申込IDが返る");
  const v = db.getSubmissionById(sid);
  assert.deepStrictEqual(v.event_order, EVENTS.map(e => e.name));
});
