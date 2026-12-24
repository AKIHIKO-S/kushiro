// 退避の監視テスト用。実宛先へ配信せず、通知を送る処理とその結果を観測する。
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const nodemailer = require("nodemailer");

nodemailer.createTransport = () => ({
  sendMail: async message => {
    assert.ok(process.env.R2_TEST_MAIL_PATH);
    assert.deepEqual(message.to, { address: "office@example.invalid" });
    fs.appendFileSync(process.env.R2_TEST_MAIL_PATH, JSON.stringify(message) + "\n");
    return { accepted: ["office@example.invalid"], rejected: [] };
  },
});
