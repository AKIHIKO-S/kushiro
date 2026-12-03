// 管理画面の通知(ナビの鈴)の元データ(db.listAdminNotifications)の回帰テスト。
//
// 守らせる不変条件:
//   ① 「前に見た時刻」より後の新しい申込と、申込者本人による変更が出る。本部の操作は出さない
//   ② 返した now を次の since に使うと、同じ出来事は二度と出ない(開いたら既読になる)
//   ③ 初回(since なし・不正)は「いま」から数える(過去の分で数字を膨らませない)
//   ④ 通知に連絡先などの個人情報を載せない
// 実行: node --test test/admin-notifications.test.js
process.env.DB_PATH = "/tmp/ktta_notif_" + process.pid + ".db";
const { test, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const db = require("../db");

after(() => {
  for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(process.env.DB_PATH + ext, { force: true }); } catch (e) {} }
});

function setup() {
  const t = db.createTournament({ name: "通知検証大会", date: "2099-05-04", venue: "架空会場" });
  db.updateEntrySettings(t.id, { entries_open: 1, event_config: [{ name: "男子シングルス", type: "singles", fee: 500 }] });
  const r = db.createTeamEntry(t.id, {
    team_name: "通知クラブ", contact_name: "連絡 太郎", contact_tel: "0154-00-0000", contact_email: "tsuuchi@example.invalid",
    entries: [{ event: "男子シングルス", type: "singles", name: "通知 一郎", furigana: "つうち いちろう", team: "通知クラブ" }],
  }, "op-notif-" + Math.random().toString(36).slice(2), { enforce: true });
  assert.ok(r.submission_id, JSON.stringify(r));
  return { t, r };
}
const LONG_AGO = "2000-01-01 00:00:00";

test("① 新しい申込と、申込者本人による変更が出る。本部の操作は出さない", () => {
  const { t, r } = setup();
  const view = db.getSubmissionEditView(r.submission_id, { admin: false });
  const eid = view.entries[0].entry_id;
  db.editSubmission(r.submission_id, { entries: [{ entrant_id: eid, name: "通知 二郎" }], reason: "記入ミス" }, { actor: "applicant" });
  db.editSubmission(r.submission_id, { entries: [{ entrant_id: eid, name: "通知 三郎" }], reason: "本部の直し" }, { actor: "admin" });
  const n = db.listAdminNotifications(LONG_AGO);
  const kinds = n.items.map(i => i.kind).sort();
  assert.deepStrictEqual(kinds, ["change", "entry"], "申込1件+申込者の変更1件。本部の変更は出ない: " + JSON.stringify(n.items));
  const entry = n.items.find(i => i.kind === "entry");
  assert.match(entry.detail, /通知クラブ/);
  assert.match(entry.detail, /通知検証大会/);
  assert.strictEqual(entry.tournament_id, t.id);
});

test("② 返した now を次の since にすると、同じ出来事は出ない", () => {
  setup();
  const first = db.listAdminNotifications(LONG_AGO);
  assert.ok(first.items.length >= 1);
  assert.strictEqual(db.listAdminNotifications(first.now).items.length, 0, "既読にした後は出ない");
});

test("③ 初回・不正な since は、いまから数える", () => {
  setup();
  assert.strictEqual(db.listAdminNotifications("").items.length, 0);
  assert.strictEqual(db.listAdminNotifications("not-a-date").items.length, 0);
  assert.strictEqual(db.listAdminNotifications(undefined).items.length, 0);
});

// 時刻をずらして過去の申込を作る(同じ秒に作ると新旧が決まらないため)
function age(submissionId, at) {
  const sqlite = require("better-sqlite3")(process.env.DB_PATH);
  sqlite.prepare("UPDATE entry_submissions SET created_at=? WHERE id=?").run(at, submissionId);
  sqlite.close();
}

// これまでのテストで作った分を消して、件数を数えられるようにする
function clearNotices() {
  const sqlite = require("better-sqlite3")(process.env.DB_PATH);
  sqlite.exec("DELETE FROM entry_changes; DELETE FROM entry_submissions");
  sqlite.close();
}

test("⑤ 既読になっても、recent には最新5件が新しい順で残る(数字の元の items は空)", () => {
  clearNotices();
  for (let i = 1; i <= 7; i++) age(setup().r.submission_id, `2001-01-0${i} 10:00:00`);
  const n = db.listAdminNotifications("2001-12-31 00:00:00");
  assert.strictEqual(n.items.length, 0);
  assert.deepStrictEqual(n.recent.map(i => i.at.slice(0, 10)), ["2001-01-07", "2001-01-06", "2001-01-05", "2001-01-04", "2001-01-03"]);
  assert.ok(n.recent.every(i => i.unread === false));
  const first = db.listAdminNotifications("");
  assert.strictEqual(first.items.length, 0, "初回は数えない");
  assert.strictEqual(first.recent.length, 5, "初回でも最新5件は出る");
});

test("⑥ 未読が5件より少なければ既読で5件まで埋め、多ければ未読を全部出す", () => {
  const few = db.listAdminNotifications("2001-01-05 10:00:00");
  assert.strictEqual(few.items.length, 2);
  assert.deepStrictEqual(few.recent.map(i => i.unread), [true, true, false, false, false]);
  const many = db.listAdminNotifications("2001-01-00 00:00:00");
  assert.strictEqual(many.items.length, 7);
  assert.strictEqual(many.recent.length, 7);
  assert.ok(many.recent.every(i => i.unread));
});

test("⑦ 削除した大会の分は recent にも出ない", () => {
  const { t, r } = setup();
  age(r.submission_id, "2002-01-01 10:00:00");
  assert.strictEqual(db.listAdminNotifications("").recent[0].tournament_id, t.id);
  db.deleteTournament(t.id);
  assert.ok(db.listAdminNotifications("").recent.every(i => i.tournament_id !== t.id));
});

test("④ 通知に連絡先などの個人情報を載せない", () => {
  setup();
  const n = db.listAdminNotifications(LONG_AGO);
  assert.ok(n.recent.length >= 1);
  const json = JSON.stringify(n);
  assert.ok(!/tsuuchi@example|連絡 太郎|0154-00-0000|通知 一郎|つうち/.test(json), "連絡先・選手名・ふりがなは載せない");
});

test("要対応(メール送信失敗・控えの未送信)の件数が返る", () => {
  const { r } = setup();
  const before = db.listAdminNotifications(LONG_AGO).alerts;
  const sqlite = require("better-sqlite3")(process.env.DB_PATH);
  sqlite.prepare("INSERT OR REPLACE INTO entry_mail_jobs (submission_id, recipient, state) VALUES (?, 'admin', 'failed')").run(r.submission_id);
  assert.ok(db.listAdminNotifications(LONG_AGO).alerts.mail_failed >= before.mail_failed + 1);
});
