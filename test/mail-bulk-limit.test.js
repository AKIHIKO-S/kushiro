// 申込まわりの通知メールには1日の上限があり、ログインの認証コードの枠は残る。
// 実行: node --test test/mail-bulk-limit.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");

process.env.SMTP_USER = "sender@example.invalid";
process.env.SMTP_PASS = "test-pass";
process.env.ADMIN_EMAIL = "admin@example.invalid";
process.env.MAIL_BULK_DAILY_MAX = "2";

const nodemailer = require("nodemailer");
const sent = [];
nodemailer.createTransport = () => ({ sendMail: async m => { sent.push(m.subject); return { accepted: [m.to], rejected: [], messageId: "m" + sent.length }; } });
const mailer = require("../mailer");

test("通知は上限で止まり、認証コードは送れる。24時間たつと戻る", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const notice = () => mailer.sendOperatorRegistrationNotice({ name: "確認 太郎", email: "a@example.invalid" });
  await notice();
  await notice();
  const deferred = await notice();
  assert.equal(deferred.ok, false);
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.code, "mail_quota_wait");
  assert.equal(deferred.retry_at, now + 24 * 60 * 60_000);
  assert.equal(sent.length, 2);
  await mailer.sendOperatorLoginCode("operator@example.invalid", "123456");
  assert.equal(sent.length, 3, "認証コードは通知の上限を受けない");
  now += 24 * 60 * 60_000 + 1;
  await notice();
  assert.equal(sent.length, 4);
});
