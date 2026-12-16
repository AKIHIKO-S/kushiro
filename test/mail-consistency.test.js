// 本人宛てメールの実際のHTMLと文字版を比較する。
process.env.DB_PATH = ":memory:";
process.env.SMTP_USER = "sender@example.invalid";
process.env.SMTP_PASS = "fixture-only";
process.env.ADMIN_EMAIL = "office@example.invalid";
const { test } = require("node:test");
const assert = require("node:assert");
const nodemailer = require("nodemailer");
const mailer = require("../mailer");

let sent = null;
nodemailer.createTransport = () => ({ sendMail: async m => { sent = m; return { messageId: "<x>", accepted: ["a@example.invalid"] }; } });

test("申込者と選手の所属を区別し、保存済み金額と申込番号を両形式で表示する", async () => {
  const r = await mailer.sendConfirmationEmail({
    tournament: { id: "t1", name: "検証大会", date: "2026-12-06", venue: "市民体育館", entry_deadline: "2026-11-30 17:00" },
    formData: { contact_name: "検証 担当", contact_email: "a@example.invalid", team_name: "架空申込クラブ" },
    result: { applicant_token: "ABCD-EFGH-JKLM", total_amount: 2751, options: [{ label: "弁当", qty: 1, unit: "個", amount: 750 }],
      created_entries: [
        { type: "singles", event: "男子シングルス", name: "架空 太郎", team: "架空所属クラブ", player_id: "SYNTH1", fee: 1000 },
        { type: "doubles", event: "男子ダブルス", name1: "架空 太郎", team1: "架空所属クラブ", player_id1: "SYNTH1", name2: "架空 次郎", team2: "別所属クラブ", fee: 1001 },
      ] },
    appOrigin: "https://platform.example.invalid",
  });
  assert.ok(r.ok, JSON.stringify(r));
  const { text, html, attachments } = sent;
  for (const body of [text, html]) {
    for (const word of ["釧路卓球協会", "検証大会", "2026年12月6日（日）", "市民体育館", "本部席裏", "申込団体", "申込者",
      "架空申込クラブ", "架空所属クラブ", "別所属クラブ", "2,751円", "2,001円", "1,501円", "500円", "弁当", "750円",
      "2026年11月30日（月） 17時", "ABCD-EFGH-JKLM", "当日のキャンセル・欠席による参加料の返金", "Powered by KTTA Platform"]) {
      assert.ok(body.includes(word), word);
    }
    assert.ok(body.indexOf("申込合計") < body.indexOf("個人別参加費（参考）"));
    assert.doesNotMatch(body, /申込ID|SYNTH1/);
    assert.match(body, /https:\/\/platform\.example\.invalid\/entry\/status\?tournament=t1/);
    assert.doesNotMatch(body, /https:\/\/[^\s"]+ABCD-EFGH-JKLM/);
  }
  assert.equal(attachments.length, 2);
});

test("日程未定の無料大会では空の日時・会場や支払案内を表示しない", async () => {
  const result = await mailer.sendConfirmationEmail({
    tournament: { id: "t2", name: "日程未定大会" },
    formData: { contact_name: "検証 担当", contact_email: "a@example.invalid" },
    result: { total_amount: 0, created_entries: [{ type: "singles", name: "架空 太郎", fee: 0 }] },
  });
  assert.ok(result.ok);
  for (const body of [sent.text, sent.html]) {
    assert.match(body, /日程未定大会/);
    assert.match(body, /0円/);
    assert.doesNotMatch(body, /本部席裏|お支払い|申込番号|Invalid Date/);
  }
});
