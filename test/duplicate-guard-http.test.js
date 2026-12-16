// 二重申込の防止のHTTP経路の回帰テスト(サーバーを起動するので、待ち受けできる環境(CI)で動く)。
//
// 守らせる不変条件:
//   ① 同じ団体・同じ申込者の再送信は400。同名団体でも申込者が違えば通る
//   ② 公開の確認APIは、チケットが無いと使えず、返すのは { duplicate: true|false } だけ(団体名・件数・申込番号を含まない)
//   ③ 自分の申込を直している最中の確認(申込番号で入った本人)は、自分の出場を数えず、他の申込の出場は数える
// 実行: node --test test/duplicate-guard-http.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");

process.env.DB_PATH = ":memory:";
process.env.KTTA_APP_MODE = "entry";
process.env.ADMIN_KEY = "fixture-dup-guard";

const db = require("../db");
const { app } = require("../server");

test("再送信の拒否・確認APIの出力・本人の自己除外", async t => {
  const tour = db.createTournament({ name: "架空大会", date: "2099-05-01" });
  const M = "一般男子シングルス", F = "一般女子シングルス";
  db.updateEntrySettings(tour.id, { entries_open: 1, event_config: [{ name: M, type: "singles", fee: 500 }, { name: F, type: "singles", fee: 500 }] });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const call = (path, body, headers = {}) => fetch(base + path, {
    method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000),
  });
  const submit = (team, contact, event, name, op) => call(`/api/public/tournaments/${tour.id}/submit-team-entry`, {
    team_name: team, contact_name: contact, contact_tel: "000-0000-0000", contact_email: "a@example.invalid",
    entries: [{ event, name, furigana: "かくう " + op, team }],
  }, { "X-Op-Id": "dup-http-" + op });

  const first = await submit("架空クラブ", "検証 担当", M, "架空 太郎", "1");
  assert.equal(first.status, 201);
  const token = (await first.json()).applicant_token;
  assert.ok(token);
  const again = await submit("架空　クラブ", "検証　担当", F, "架空 花子", "2");
  assert.equal(again.status, 400);
  const againBody = await again.json();
  assert.match(againBody.error, /この団体・申込者の申込は既にあります/);
  assert.equal(againBody.code, "duplicate_entry", "修正画面への誘導を判別できる");
  const duplicatePlayer = await submit("別の架空クラブ", "別の 検証者", M, "架空 太郎", "same-player");
  assert.equal(duplicatePlayer.status, 400, "同じ大会・同じ種目の選手を別申込で登録しない");
  const duplicateBody = await duplicatePlayer.json();
  assert.equal(duplicateBody.code, "duplicate_entry");
  assert.match(duplicateBody.error, /申込番号から行ってください/);
  assert.ok(!JSON.stringify(duplicateBody).includes("架空クラブ"), "既存申込の団体名を返さない");
  assert.equal((await submit("架空クラブ", "別の 担当", F, "架空 花子", "3")).status, 201, "申込者が違えば通る");

  // ② 確認API
  const url = `/api/public/tournaments/${tour.id}/check-duplicate`;
  assert.equal((await call(url, { event: M, name: "架空 太郎" })).status, 401, "チケットが無ければ使えない");
  const ticket = (await (await call(`/api/public/tournaments/${tour.id}/suggest-ticket`, {})).json()).ticket;
  const h = { "X-Suggest-Ticket": ticket };
  const hit = await (await call(url, { event: M, name: "架空 太郎" }, h)).json();
  assert.deepEqual(hit, { duplicate: true });
  assert.deepEqual(await (await call(url, { event: F, name: "架空 太郎" }, h)).json(), { duplicate: false }, "別種目はなし");
  assert.ok(!JSON.stringify(hit).includes("架空クラブ"), "団体名を含まない");

  // ③ 申込番号で入った本人
  const ses = await call("/api/auth/applicant/session", { token });
  assert.equal(ses.status, 200);
  const cookie = ses.headers.getSetCookie().map(c => c.split(";")[0]).join("; ");
  const mine = await call("/api/applicant/check-duplicate", { event: M, name: "架空 太郎" }, { Cookie: cookie, Origin: base });
  assert.deepEqual(await mine.json(), { duplicate: false }, "自分の出場は数えない");
  const others = await call("/api/applicant/check-duplicate", { event: F, name: "架空 花子" }, { Cookie: cookie, Origin: base });
  assert.deepEqual(await others.json(), { duplicate: true }, "他の申込の出場は数える");
});

test("重複確認は書き込まず、同じ内容の確認済み送信だけを一度受け付ける", async t => {
  const tour = db.createTournament({ name: "架空確認大会", date: "2099-05-01" });
  const event = "男子シングルス";
  db.updateEntrySettings(tour.id, { entries_open: 1, event_config: [{ name: event, type: "singles", fee: 500 }] });
  const form = { team_name: "架空クラブ", contact_name: "検証 担当", contact_tel: "000-0000-0000", contact_email: "duplicate@example.invalid",
    entries: [{ event, name: "架空 太郎", furigana: "かくう たろう", team: "架空クラブ" }] };
  assert.ok(db.createTeamEntry(tour.id, structuredClone(form)).ok);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/public/tournaments/' + tour.id + '/submit-team-entry';
  const post = (payload, review = false, opId = 'duplicate-confirm-fixture') => fetch(url + (review ? '?review=duplicates' : ''), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Op-Id': opId },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(5000),
  });
  const draft = await post(form, true);
  assert.equal(draft.status, 400);
  const warning = await draft.json();
  assert.deepEqual(warning.duplicate_review, { applicant: true, fields: [{ row: 0, slot: 0, registered: true, repeated: false }] });
  assert.ok(warning.duplicate_confirmation);
  assert.equal(db.getEntries(tour.id).length, 1);
  const confirmed = { ...form, duplicate_confirmation: warning.duplicate_confirmation };
  assert.equal((await post({ ...confirmed, contact_tel: '000-0000-0001' })).status, 400, '入力変更後は確認し直す');
  assert.equal(db.getEntries(tour.id).length, 1);
  const accepted = await post(confirmed);
  assert.equal(accepted.status, 201);
  assert.equal((await accepted.json()).entry_count, 1);
  assert.equal(db.getEntries(tour.id).length, 2);
  const replay = await (await post(confirmed)).json();
  assert.equal(replay.replayed, true);
  assert.equal(db.getEntries(tour.id).length, 2);
  db.updateEntrySettings(tour.id, { entries_open: 1, event_config: [{ name: event, type: "singles", fee: 500, capacity: 2 }] });
  const fullWarning = await (await post(form, true, 'duplicate-full-fixture')).json();
  const rejected = await post({ ...form, duplicate_confirmation: fullWarning.duplicate_confirmation }, false, 'duplicate-full-fixture');
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /定員|満員/);
  assert.equal(db.getEntries(tour.id).length, 2);
});

test("ダブルスの同一入力と受付済みとの氏名一致を両方示し、理由が変われば前の確認で保存しない", async t => {
  const tour = db.createTournament({ name: "合成 重複理由大会", date: "2099-05-01" });
  const event = "男子ダブルス";
  db.updateEntrySettings(tour.id, { entries_open: 1, event_config: [{ name: event, type: "doubles", fee: 1000 }] });
  const pair = (name1, name2) => ({ event, type: "doubles", name1, name2, team1: "合成卓球部", team2: "合成第二卓球部",
    furigana1: "ごうせい いち", furigana2: "ごうせい に" });
  const saved = db.createTeamEntry(tour.id, { team_name: "先行申込の非表示団体", contact_name: "非表示の担当者",
    contact_email: "private-fixture@example.invalid", entries: [pair("合成 登録済", "合成 同名")] });
  assert.ok(saved.ok, saved.error);
  const form = { team_name: "合成申込団体", contact_name: "合成 受付担当", contact_email: "new-fixture@example.invalid",
    contact_tel: "000-0000-0000", entries: [pair("合成 選手甲", "合成　同名"), pair("合成 同名", "合成 選手乙")] };
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port + "/api/public/tournaments/" + tour.id + "/submit-team-entry";
  const post = (body, review = false) => fetch(url + (review ? "?review=duplicates" : ""), {
    method: "POST", headers: { "Content-Type": "application/json", "X-Op-Id": "duplicate-reasons-fixture" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });

  const preview = await post(form, true);
  assert.equal(preview.status, 400);
  const warning = await preview.json();
  assert.deepEqual(warning.duplicate_review, { applicant: false, fields: [
    { row: 0, slot: 1, registered: true, repeated: true },
    { row: 1, slot: 0, registered: true, repeated: true },
  ] });
  assert.doesNotMatch(JSON.stringify(warning), /先行申込の非表示団体|非表示の担当者|private-fixture|合成 登録済/);
  assert.equal(db.getEntries(tour.id).length, 1, "警告だけでは出場を作らない");

  const view = db.getSubmissionEditView(saved.submission_id, { admin: true });
  const cancelled = db.editSubmission(saved.submission_id, {
    entries: [{ entrant_id: view.entries[0].entry_id, cancel: true }], reason: "合成取消",
  }, { actor: "admin" });
  assert.ok(!cancelled.error, cancelled.error);
  const stale = await post({ ...form, duplicate_confirmation: warning.duplicate_confirmation });
  assert.equal(stale.status, 400, "同じ行でも警告の根拠が変わったら再確認する");
  const current = await stale.json();
  assert.deepEqual(current.duplicate_review.fields, [
    { row: 0, slot: 1, registered: false, repeated: true },
    { row: 1, slot: 0, registered: false, repeated: true },
  ]);
  assert.equal(db.getEntries(tour.id).length, 1);
});
