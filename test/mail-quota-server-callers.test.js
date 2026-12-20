const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");

process.env.DB_PATH = ":memory:";
process.env.KTTA_APP_MODE = "entry";
process.env.ADMIN_KEY = "synthetic-quota-callers";
process.env.SMTP_USER = "sender@example.invalid";
process.env.SMTP_PASS = "synthetic-only";
process.env.MAIL_BULK_DAILY_MAX = "150";

test("再発行の送信結果を厳密に判定し、公開応答から登録有無・配送結果を判別させない", async t => {
  const messages = [];
  let mode = "quota";
  t.mock.method(require("nodemailer"), "createTransport", () => ({ sendMail: async message => {
    messages.push(message);
    if (mode === "smtp_error") throw Object.assign(new Error("秘密のSMTP応答 " + message.to), { code: "EAUTH" });
    if (mode === "rejected") return { accepted: [], rejected: [message.to] };
    return { accepted: [message.to], rejected: [], messageId: "synthetic" };
  } }));
  const db = require("../db");
  const mailer = require("../mailer");
  const { app } = require("../server");
  const issued = [];
  const issueNumbers = db.issueApplicantRecoveryNumbers;
  t.mock.method(db, "issueApplicantRecoveryNumbers", (...args) => {
    const deliveries = issueNumbers(...args);
    issued.push(deliveries);
    return deliveries;
  });
  const sendRecovery = mailer.sendApplicantRecovery;
  t.mock.method(mailer, "sendApplicantRecovery", async opts => {
    if (mode === "mailer_error") throw new Error("秘密の送信処理エラー " + opts.to);
    if (mode === "false_object") return { ok: false };
    return sendRecovery(opts);
  });
  let sequence = 0;
  mailer.configureBulkQuota({
    reserve() {
      if (mode === "quota") return { ok: false, retry_at: Date.now() + 86_400_000 };
      if (mode === "store_error") throw new Error("秘密のquota store障害");
      return { ok: true, id: ++sequence };
    },
    finish() {},
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const previousOrigin = process.env.PUBLIC_BASE_URL;
  process.env.PUBLIC_BASE_URL = base;
  t.after(() => {
    if (previousOrigin === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = previousOrigin;
  });
  const tournament = db.createTournament({ name: "合成再発行大会", date: "2099-06-01" });
  const event = "合成シングルス";
  db.updateEntrySettings(tournament.id, { entries_open: 1, event_config: [{ name: event, type: "singles", fee: 0 }] });
  const team = "合成クラブ";
  const originals = new Map();
  for (const kind of ["quota", "success", "rejected", "store_error", "smtp_error", "mailer_error", "false_object"]) {
    const email = kind + "@example.invalid";
    const result = db.createTeamEntry(tournament.id, { team_name: team, contact_email: email,
      contact_name: "合成担当", contact_tel: "000-0000-0000",
      entries: [{ event, name: "合成 " + kind, team }] });
    assert.ok(result.ok, result.error);
    originals.set(kind, result);
  }
  let publicBody;
  async function recover(kind) {
    mode = kind;
    const response = await fetch(base + "/api/auth/applicant/recover", {
      method: "POST", headers: { "Content-Type": "application/json", Origin: base },
      body: JSON.stringify({ tournament_id: tournament.id, team_name: team, email: kind + "@example.invalid" }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 202);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("set-cookie"), null);
    const body = await response.json();
    if (publicBody) assert.deepEqual(body, publicBody);
    else {
      publicBody = body;
      assert.deepEqual(Object.keys(body).sort(), ["message", "ok"]);
      assert.equal(body.ok, true, "公開のokは照合・配送成功ではなく要求受付だけを表す");
      assert.match(body.message, /登録情報と一致した場合/);
      assert.match(body.message, /迷惑メールフォルダー.*大会・メールアドレス・団体名/);
      assert.doesNotMatch(body.message, /お問い合わせ|事務局/);
    }
    // 合成store/transportは即時完了する。応答後のsetImmediateとPromise継続まで待つ。
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    const deliveries = issued.at(-1);
    if (kind === "unregistered") assert.deepEqual(deliveries, []);
    else {
      assert.equal(deliveries.length, 1);
      const original = originals.get(kind);
      assert.equal(db.resolveSubmissionToken(original.applicant_token)?.id, original.submission_id, "元の申込番号は失効させない");
      for (const { token } of deliveries[0].numbers) {
        assert.notEqual(token, original.applicant_token);
        assert.equal(db.resolveSubmissionToken(token)?.id || null, kind === "success" ? original.submission_id : null,
          "実際に送信できた番号だけを有効に残す");
        assert.ok(!JSON.stringify(body).includes(token));
      }
    }
    assert.doesNotMatch(JSON.stringify(body), /@|mail_quota_wait|retry_at|EAUTH|秘密|submission_id|token/);
  }

  for (const [kind, label] of [
    ["quota", "quota待機ではSMTPを呼ばず、発行した番号を失効させる"],
    ["unregistered", "登録なしでもquota待機と同じ公開応答を返す"],
    ["success", "SMTP受付済みの番号は有効に残す"],
    ["rejected", "SMTP明示拒否では番号を失効させる"],
    ["store_error", "quota store障害の待機でも番号を失効させる"],
    ["smtp_error", "SMTP失敗でも番号を失効させ、生のエラーを返さない"],
    ["mailer_error", "送信処理の例外でも番号を失効させる"],
    ["false_object", "失敗オブジェクトもtruthyな成功とは扱わない"],
  ]) await t.test(label, () => recover(kind));
  assert.equal(issued.length, 8);
  assert.equal(messages.length, 3, "quota待機・store障害・登録なしではSMTPを呼ばない");
});
