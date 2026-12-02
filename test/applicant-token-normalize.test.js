// 申込番号(2026-12-02 オーナー指示):
//  ① 小文字・混在・前後の空白・全角・ハイフン区切り・全角ハイフン/長音でも、大文字の正規形と同じ申込を開ける(全入口は _hashToken に集約)
//  ② 新規発行の文字種から 0/O/1/I/l(=L)を外す(多数回の発行で1つも出ない・12桁・偏りなし)
//  ③ 既に発行済みの番号(L を含むものがある)は、小文字で入れても引き続き開ける。0とOなどの読み替えはしない
//  ④ 該当なしの応答は、大文字小文字の違いで変わらない(存在の判別材料を増やさない)
// 実行: node --test test/applicant-token-normalize.test.js
process.env.DB_PATH = (process.env.TEST_TMP || "/tmp") + "/ktta_apptok_" + process.pid + ".db";
const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const Database = require("better-sqlite3");
const db = require("../db");
after(() => { for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(process.env.DB_PATH + ext, { force: true }); } catch (e) {} } });

function issue() {
  const t = db.createTournament({ name: "番号検証大会", date: "2027-10-10" });
  db.updateEntrySettings(t.id, { entries_open: 1, event_config: [{ name: "男子シングルス", type: "singles", fee: 500 }],
    field_config: { version: 2, fields: { team_name: "required" }, custom: [], event_overrides: {} } });
  const r = db.createTeamEntry(t.id, { team_name: "検証クラブ", contact_name: "担当 太郎", contact_tel: "0154-00-0000", contact_email: "t@example.com",
    entries: [{ event: "男子シングルス", type: "singles", name: "山田 太郎", team: "ク" }] }, "op-tok-" + Math.random(), {});
  assert.ok(!r.error, r.error);
  return { tid: t.id, token: r.applicant_token, sid: r.submission_id };
}

test("① 大文字・小文字・空白・全角・ハイフン類の違いは同じ申込を開く", () => {
  const { token, sid } = issue();
  assert.match(token, /^[A-Z2-9]{12}$/);
  const lower = token.toLowerCase();
  const mixed = token.split("").map((c, i) => (i % 2 ? c.toLowerCase() : c)).join("");
  const dashed = token.replace(/(.{4})(.{4})(.{4})/, "$1-$2-$3");
  const zen = (s) => s.replace(/[A-Za-z0-9]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xFEE0));
  const variants = [token, lower, mixed, "  " + token + "  ", " " + lower + "　", dashed, dashed.toLowerCase(),
    zen(token), zen(lower), zen(dashed).replace(/-/g, "－"), dashed.replace(/-/g, "ー"), dashed.replace(/-/g, "‐"), dashed.replace(/-/g, " ")];
  variants.forEach((v) => {
    const r = db.resolveSubmissionToken(v);
    assert.ok(r, "開ける: " + JSON.stringify(v));
    assert.strictEqual(r.id, sid);
    assert.ok(db.getSubmissionByToken(v).ok, "表示用の取得も同じ: " + JSON.stringify(v));
    assert.strictEqual(db._hashToken(v), db._hashToken(token), "ハッシュが同じ");
  });
});

test("② 新規発行は 0/O/1/I/L を含まない12桁。多数回でも出ず、31種が偏りなく出る", () => {
  const seen = {};
  for (let i = 0; i < 20000; i++) {
    const t = db._genApplicantToken();
    assert.match(t, /^[A-HJKMNP-Z2-9]{12}$/, t);          // I, L, O を含まない
    assert.ok(!/[0O1IL]/.test(t) && !/l/.test(t), t);
    for (const c of t) seen[c] = (seen[c] || 0) + 1;
  }
  assert.strictEqual(Object.keys(seen).length, 31, "31種すべてが使われる");
  const counts = Object.values(seen), avg = counts.reduce((a, b) => a + b, 0) / 31;
  assert.ok(counts.every(n => Math.abs(n - avg) / avg < 0.08), "偏りが小さい(モジュロ偏りを避けている)");
});

test("③ 発行済みの番号(Lを含む)は小文字でも開ける。0とOなどの読み替えはしない", () => {
  const { sid } = issue();
  const legacy = "ALMKJHGFDSQP";   // 旧形式(32種の文字種。L を含む)
  const raw = new Database(process.env.DB_PATH);
  raw.prepare("INSERT OR IGNORE INTO submission_tokens (token_hash, submission_id) VALUES (?, ?)").run(db._hashToken(legacy), sid);
  raw.close();
  ["ALMKJHGFDSQP", "almkjhgfdsqp", "ALMK-JHGF-DSQP", "alMkJhGfDsQp"].forEach(v => assert.strictEqual(db.resolveSubmissionToken(v).id, sid, v));
  assert.strictEqual(db.resolveSubmissionToken("A1MKJHGFDSQP"), null, "Lと1は読み替えない");
  assert.strictEqual(db.resolveSubmissionToken("ALMKJHGFDS0P"), null, "QとOなどは別の文字のまま");
  assert.strictEqual(db.resolveSubmissionToken("ALMKJHGFDSQ"), null, "桁が足りなければ開かない");
});

test("④ 該当なしの応答は大文字小文字で変わらない", () => {
  const miss = ["ABCDEFGHJKMN", "abcdefghjkmn", " AbCd-EFgh-JkMn "].map(v => JSON.stringify(db.getSubmissionByToken(v)));
  assert.strictEqual(new Set(miss).size, 1, "同じ応答");
  assert.strictEqual(db.resolveSubmissionToken("abcdefghjkmn"), null);
});
