// 申込番号の再送を検証する。登録済みの宛先への送信と、照合失敗時の扱いを確かめる。
process.env.DB_PATH = ":memory:";
process.env.ADMIN_KEY = "recovery-fixture";
process.env.KTTA_APP_MODE = "entry";
process.env.SMTP_USER = "sender@example.invalid";
process.env.SMTP_PASS = "fixture";
process.env.MAIL_BULK_DAILY_MAX = "150";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const { test } = require("node:test");
const nodemailer = require("nodemailer");
const db = require("../db");

const event = "女子シングルス";
function tournament(name) {
  const t = db.createTournament({ name, date: "2099-06-01" });
  db.updateEntrySettings(t.id, { entries_open: 1, event_config: [{ name: event, type: "singles" }] });
  return t.id;
}
function apply(id, team, email, name) {
  const result = db.createTeamEntry(id, { team_name: team, contact_email: email,
    contact_name: name, contact_tel: "000-0000-0000",
    entries: [{ event, type: "singles", name, team }] });
  assert.ok(result.ok, result.error);
  return result;
}

test("再発行は大会・団体・登録メールで照合し、番号を登録済みの宛先にだけ送る", async t => {
  const mails = [];
  t.mock.method(nodemailer, "createTransport", () => ({
    async sendMail(message) {
      mails.push(message);
      return { accepted: message.to.startsWith("failed@") ? [] : [message.to] };
    },
  }));
  const { app } = require("../server");
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  process.env.PUBLIC_BASE_URL = base;
  t.after(() => { delete process.env.PUBLIC_BASE_URL; });
  const first = tournament("合成大会"), other = tournament("別の合成大会");
  const email = "Case@example.invalid", team = "架空クラブＡ";
  const original = apply(first, team, email, "合成 甲");
  const second = apply(first, team, email, "合成 乙");
  const unrelated = apply(first, "別団体", email, "合成 丙");
  const wrongCup = apply(other, team, "outside@example.invalid", "合成 丁");
  const failure = apply(first, team, "failed@example.invalid", "合成 戊");
  db.updateEntrySettings(first, { entries_open: 0 });
  assert.notEqual(original.submission_id, second.submission_id);
  const post = (id, group, address, origin = base) => fetch(base + "/api/auth/applicant/recover", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ tournament_id: id, team_name: group, email: address }),
  });
  const waitFor = async predicate => {
    for (let i = 0; i < 60 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 15));
    assert.ok(predicate());
  };
  assert.equal((await post(first, team, email, "https://example.invalid")).status, 403);
  const none = await post(first, "別団体B", email);
  const differentTournament = await post(other, team, email);
  const matched = await post(first, "架空 クラブa", "CASE@example.invalid");
  assert.equal(none.status, 202);
  assert.equal(differentTournament.status, 202);
  assert.equal(matched.status, 202);
  assert.equal(matched.headers.get("cache-control"), "no-store");
  assert.equal(matched.headers.get("set-cookie"), null);
  const body = await matched.text();
  assert.equal(await none.text(), body);
  assert.equal(await differentTournament.text(), body);
  assert.ok(!body.includes(email) && !body.includes(original.applicant_token));
  await waitFor(() => mails.length === 1);
  const [mail] = mails;
  assert.equal(mail.to, email, "入力された宛先の文字列は使わない");
  assert.match(mail.text, /合成大会/);
  assert.ok(mail.text.includes(base + "/entry/status?tournament=" + first));
  assert.doesNotMatch(mail.text, /[?#&]token=|000-0000-0000|合成 甲|合成 乙/);
  const numbers = Array.from(mail.text.matchAll(/申込番号 ([A-Z2-9]{12})/g), x => x[1]);
  assert.equal(numbers.length, 2);
  assert.ok(!numbers.includes(original.applicant_token) && !numbers.includes(second.applicant_token));
  assert.deepEqual(numbers.map(n => db.resolveSubmissionToken(n)?.id).sort(),
    [original.submission_id, second.submission_id].sort());
  for (const entry of [original, second, unrelated, wrongCup]) {
    assert.equal(db.resolveSubmissionToken(entry.applicant_token)?.id, entry.submission_id);
  }
  const limited = await post(first, team, email);
  assert.equal(limited.status, 429);
  assert.equal((await post(first, team, "failed@example.invalid")).status, 202);
  await waitFor(() => mails.length === 2);
  const revoked = mails[1].text.match(/申込番号 ([A-Z2-9]{12})/)[1];
  assert.equal(db.resolveSubmissionToken(revoked), null);
  assert.equal(db.resolveSubmissionToken(failure.applicant_token)?.id, failure.submission_id);

  const status = await fetch(base + "/entry/status?tournament=" + first);
  assert.equal(status.status, 200, "受付終了後も大会別の修正ページを開ける");
  const statusHtml = await status.text();
  assert.match(statusHtml, /<details id="entry-recovery" class="entry-recovery">/);
  const recovery = await fetch(base + "/entry/status?tournament=" + first + "&recover=1");
  assert.equal(recovery.status, 200);
  assert.equal(recovery.headers.get("x-robots-tag"), "noindex, nofollow");
  const recoveryHtml = await recovery.text();
  assert.match(recoveryHtml, /<details id="entry-recovery" class="entry-recovery" open>/);
  assert.ok(recoveryHtml.includes('name="tournament_id" value="' + first + '"'));
  assert.match(recoveryHtml, /大会は選択済みです。/);
  assert.doesNotMatch(recoveryHtml, /id="recoveryTournament"/);
  assert.equal(mails.length, 2, "画面を開くだけではメールを送信しない");
  const tokenResponse = await fetch(base + "/api/auth/applicant/session", { method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: numbers[0], tournament_id: first }) });
  assert.equal(tokenResponse.status, 200);
  assert.match(tokenResponse.headers.get("set-cookie"), /HttpOnly/);
});
