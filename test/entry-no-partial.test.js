// スパム判定で行を黙って落とさず、受付全体を保存前に拒否する回帰テスト。
process.env.DB_PATH = ":memory:";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const Database = require("better-sqlite3");

// インメモリの実接続を捕まえ、保存途中の障害と全テーブルの原子性を検査する。
const originalPrepare = Database.prototype.prepare;
let raw, db;
Database.prototype.prepare = function(...args) {
  if (!raw) raw = this;
  return originalPrepare.apply(this, args);
};
try { db = require("../db"); }
finally { Database.prototype.prepare = originalPrepare; }

const EVENT = "男子シングルス";
const entrant = (name, team = "合成クラブ") => ({ event: EVENT, type: "singles", name, team, furigana: "ごうせい せんしゅ" });
const form = entries => ({ team_name: "合成クラブ", contact_name: "合成 担当", contact_tel: "000-0000-0000",
  contact_email: "synthetic@example.invalid", entries });
const publicOpts = { enforce: true, explicit_additions: true, queue_mail: true, reject_registered: true,
  reject_same_applicant: true, confirm_player_links: true };
function tournament() {
  const t = db.createTournament({ name: "合成受付の原子性", date: "2099-05-01" });
  db.updateEntrySettings(t.id, { entries_open: 1, event_config: [
    { name: EVENT, type: "singles", fee: 500 }, { name: "男子団体戦", type: "team", fee: 1500 },
    { name: "男子ダブルス", type: "doubles", fee: 1000 },
  ] });
  return t;
}
function snapshot() {
  return Object.fromEntries(["entrants", "entry_submissions", "submission_tokens", "entry_mail_jobs", "tournament_players", "players", "affiliations"]
    .map(table => [table, raw.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n]));
}
function rejected(result, rows) {
  assert.equal(result.validation, true);
  assert.ok(result.error);
  assert.notEqual(result.ok, true);
  assert.notEqual(result.review_ok, true);
  assert.ok(!result.applicant_token && !result.submission_id);
  for (const row of rows) assert.match(result.error, new RegExp(`${row}行目`));
}

const emptyRows = [
  { label: "種目が空", row: { ...entrant("合成 空種目"), event: "　 " } },
  { label: "シングルスの氏名が空", row: entrant("　 ") },
  { label: "ダブルスの両名が空", row: { event: "男子ダブルス", type: "doubles", name1: "　 ", name2: "" } },
  { label: "混合ダブルスの両名が空", row: { event: "男子ダブルス", type: "mixed", name1: "", name2: "　 " } },
  { label: "団体名もメンバーも空", row: { event: "男子団体戦", type: "team", team_name: "", members: [] }, team_name: "" },
];
for (const fixture of emptyRows) {
  for (const reviewOnly of [false, true]) {
    test(`${fixture.label}なら公開${reviewOnly ? "確認" : "送信"}で全行を拒否する`, () => {
      const t = tournament();
      const before = snapshot();
      const data = form([entrant("合成 正常"), structuredClone(fixture.row)]);
      if (fixture.team_name !== undefined) data.team_name = fixture.team_name;
      rejected(db.createTeamEntry(t.id, data, "no-partial-empty", { ...publicOpts, review_only: reviewOnly }), [2]);
      assert.deepEqual(snapshot(), before);
    });
  }
}

test("公開送信の全行が空なら正常受付や申込番号を返さない", () => {
  const t = tournament();
  const before = snapshot();
  rejected(db.createTeamEntry(t.id, form([entrant(""), entrant("　 ")]), "no-partial-empty-all", publicOpts), [1, 2]);
  assert.deepEqual(snapshot(), before);
});

test("enforceなしの従来経路では空欄行を読み飛ばす動作を維持する", () => {
  const t = tournament();
  const data = form([entrant("合成 正常"), ...emptyRows.map(fixture => structuredClone(fixture.row))]);
  data.team_name = "";
  const result = db.createTeamEntry(t.id, data, "no-partial-legacy-empty");
  assert.equal(result.ok, true, result.error);
  assert.equal(result.entry_count, 1);
  assert.equal(db.getEntrants(t.id).length, 1);
});

test("団体名を申込全体から補える行は公開経路でも保存する", () => {
  const t = tournament();
  const result = db.createTeamEntry(t.id, form([
    { event: "男子団体戦", type: "team", team_name: "", members: [] },
  ]), "no-partial-team-fallback", publicOpts);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.entry_count, 1);
  assert.equal(db.getEntrants(t.id)[0].name, "合成クラブ");
});

test("一部の行だけが判定対象でも全件を拒否し、元の行番号を知らせる", () => {
  const t = tournament();
  const before = snapshot();
  const result = db.createTeamEntry(t.id, form([
    entrant("合成 甲"), entrant("合成 年次", "合成2026クラブ2027"),
    entrant("合成 乙"), entrant("合成 URL", "https://example.invalid"),
  ]), "no-partial-mixed", publicOpts);
  rejected(result, [2, 4]);
  assert.deepEqual(snapshot(), before);
});

test("全件が判定対象でも空成功や申込番号を返さない", () => {
  const t = tournament();
  const before = snapshot();
  rejected(db.createTeamEntry(t.id, form([entrant("http://example.invalid")]), "no-partial-all", publicOpts), [1]);
  assert.deepEqual(snapshot(), before);
});

test("重複確認だけの送信も保存と同じスパム検査を行う", () => {
  const t = tournament();
  const before = snapshot();
  rejected(db.createTeamEntry(t.id, form([entrant("合成 甲"), entrant("AAAAAAAAA")]), "no-partial-review",
    { ...publicOpts, review_only: true }), [2]);
  assert.deepEqual(snapshot(), before);
});

test("団体メンバーに判定対象があっても他の種目だけを保存しない", () => {
  const t = tournament();
  const before = snapshot();
  rejected(db.createTeamEntry(t.id, form([entrant("合成 甲"), {
    event: "男子団体戦", type: "team", team_name: "合成団体", members: ["合成 乙", "http://example.invalid"],
  }]), "no-partial-team", publicOpts), [2]);
  assert.deepEqual(snapshot(), before);
});

test("判定対象の入力を直せば同じ操作番号で全行を保存できる", () => {
  const t = tournament();
  const data = form([entrant("合成 甲"), entrant("合成 年次", "合成2026クラブ2027")]);
  const before = snapshot();
  rejected(db.createTeamEntry(t.id, structuredClone(data), "no-partial-retry", publicOpts), [2]);
  assert.deepEqual(snapshot(), before);
  data.entries[1].team = "合成クラブ";
  const result = db.createTeamEntry(t.id, data, "no-partial-retry", publicOpts);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.entry_count, 2);
  assert.equal(result.skipped_spam, 0);
  assert.equal(db.getSubmissionById(result.submission_id).entries.length, 2);
});

test("既存申込への追加も部分保存せず、元の出場と合計を保持する", () => {
  const t = tournament();
  const first = db.createTeamEntry(t.id, form([entrant("合成 元選手")]), "no-partial-original", publicOpts);
  assert.equal(first.ok, true, first.error);
  const before = snapshot();
  const original = raw.prepare("SELECT * FROM entry_submissions WHERE id=?").get(first.submission_id);
  rejected(db.createTeamEntry(t.id, form([entrant("合成 追加"), entrant("AAAAAAAAA")]), "",
    { ...publicOpts, into_submission: first.submission_id }), [2]);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(raw.prepare("SELECT * FROM entry_submissions WHERE id=?").get(first.submission_id), original);
});

test("正常な重複確認は書き込まず、通常送信は全行を保存する", () => {
  const t = tournament();
  const data = form([entrant("合成 甲"), entrant("合成 乙")]);
  const before = snapshot();
  assert.equal(db.createTeamEntry(t.id, structuredClone(data), "no-partial-valid", { ...publicOpts, review_only: true }).review_ok, true);
  assert.deepEqual(snapshot(), before);
  const result = db.createTeamEntry(t.id, data, "no-partial-valid", publicOpts);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.entry_count, 2);
  assert.equal(db.getEntrants(t.id).length, 2);
});

for (const table of ["entrants", "entry_submissions", "submission_tokens", "entry_mail_jobs"]) {
  test(`${table} の保存途中に例外が出たら申込全体をロールバックする`, () => {
    const t = tournament();
    const before = snapshot();
    raw.exec(`CREATE TRIGGER no_partial_save_failure BEFORE INSERT ON ${table}
      ${table === "entrants" ? "WHEN NEW.name='合成 二番'" : ""}
      BEGIN SELECT RAISE(ABORT, 'synthetic-save-failure'); END`);
    try {
      assert.throws(() => db.createTeamEntry(t.id, form([entrant("合成 一番"), entrant("合成 二番")]),
        "no-partial-failure-" + table, publicOpts), /synthetic-save-failure/);
      assert.deepEqual(snapshot(), before);
    } finally { raw.exec("DROP TRIGGER no_partial_save_failure"); }
  });
}
