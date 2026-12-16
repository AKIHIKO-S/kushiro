const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");

process.env.NODE_ENV = "production";
process.env.KTTA_ADMIN_PROFILE = "standalone";
process.env.KTTA_APP_MODE = "entry";
process.env.DB_PATH = ":memory:";
process.env.ADMIN_KEY = "broadcast-fixture-admin";
process.env.OWNER_KEY = "broadcast-fixture-owner";
process.env.PUBLIC_BASE_URL = "https://broadcast.example.invalid";
process.env.SMTP_USER = "sender@example.invalid";
process.env.SMTP_PASS = "synthetic-only";
process.env.MAIL_BULK_DAILY_MAX = "2";

const db = require("../db");
const mailer = require("../mailer");
const { app } = require("../server");

test("一斉メールはオーナーが同じ宛先と文面を確認した時だけ一度予約し、既存の送信枠で個別配送する", async t => {
  const deliveries = [];
  t.mock.method(require("nodemailer"), "createTransport", () => ({
    sendMail: async mail => {
      deliveries.push(mail);
      if (mail.subject === "合成の応答断") throw new Error("架空の通信エラー");
      return { accepted: [mail.to.address], rejected: [] };
    },
  }));
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const account = db.operatorAccounts;
  const active = async email => {
    const invitation = account.issue(email);
    await account.accept(invitation.token, "Fixture-pass1", "合成 運営");
    return invitation.id;
  };
  const stoppedBefore = await active("disabled@example.invalid");
  account.disable(stoppedBefore);
  account.issue("invited@example.invalid");
  assert.equal((await account.register("awaiting@example.invalid", "合成 承認待ち", "Fixture-pass1")).created, true);
  const first = await active("first@example.invalid");
  await active("second@example.invalid");
  const stoppedAfter = await active("will-stop@example.invalid");

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const host = "http://127.0.0.1:" + server.address().port;
  const origin = process.env.PUBLIC_BASE_URL;
  const request = (url, body, cookie, from = origin) => fetch(host + url, {
    method: body === undefined ? "GET" : "POST",
    headers: { Origin: from, "Content-Type": "application/json", ...(cookie && { Cookie: cookie }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const signIn = async (role, key) => (await request("/api/auth/" + role + "/session", { key })).headers.get("set-cookie").split(";")[0];
  let owner = await signIn("owner", process.env.OWNER_KEY);
  const admin = await signIn("admin", process.env.ADMIN_KEY);
  const route = "/api/owner/operator-broadcasts";
  const draft = { subject: "合成の大会連絡", text: "当日の連絡です。\n二行目。" };
  const preview = async (mail = draft) => {
    const r = await request(route + "/preview", mail, owner);
    assert.equal(r.status, 200);
    return r.json();
  };
  const queue = (checked, extra = {}) => request(route, { ...checked, confirmed: true, ...extra }, owner);
  const overview = async () => (await request(route, undefined, owner)).json();
  const worker = () => account.broadcasts.deliverNext(mailer.sendOperatorBroadcast);
  const forbidden = await request(route, undefined, admin);
  assert.equal(forbidden.status, 401);
  assert.equal((await request(route, undefined)).status, 401);
  assert.equal((await request(route + "/preview", draft, admin)).status, 401);
  assert.equal((await request(route, { ...draft, confirmed: true }, admin)).status, 401);
  assert.equal((await request(route + "/preview", draft, owner, "https://other.example.invalid")).status, 403);
  assert.equal((await request(route + "/preview", { ...draft, subject: "a\r\nBcc: x@example.invalid" }, owner)).status, 400);

  const checked = await preview();
  assert.deepEqual(Object.keys(checked).sort(), ["count", "subject", "text", "token"]);
  assert.equal(checked.count, 3);
  assert.equal((await queue(checked, { confirmed: false })).status, 409);
  assert.equal((await queue(checked, { subject: "変更後" })).status, 409);
  assert.equal((await request(route, { ...checked, confirmed: true }, owner, "https://other.example.invalid")).status, 403);
  account.disable(first);
  await active("replacement@example.invalid");
  assert.equal((await queue(checked)).status, 409, "同じ件数でも宛先が変われば再確認");
  assert.equal(deliveries.length, 0);
  const updated = await preview();
  assert.equal(updated.count, 3);
  const [posted, duplicated] = await Promise.all([queue(updated), queue(updated)]);
  assert.deepEqual([posted.status, duplicated.status].sort(), [200, 202]);
  assert.deepEqual(await posted.json(), await duplicated.json());
  assert.equal((await overview()).recent.length, 1);
  assert.equal(deliveries.length, 0, "予約までは配送しない");

  account.disable(stoppedAfter);
  // 同じ枠で別の一通を消費した状態から開始する。
  await mailer.sendOperatorBroadcast({ to: "other@example.invalid", subject: "合成の既送信", text: "合成" });
  const workerCalls = () => Promise.all([worker(), worker(), worker()]);
  for (let i = 0; i < 4; i++) await workerCalls();
  assert.deepEqual((await overview()).recent[0].counts, { accepted: 1, pending: 1, skipped: 1 });
  assert.equal(deliveries.length, 2);
  now += 86_400_001;
  owner = await signIn("owner", process.env.OWNER_KEY);
  await worker();
  assert.deepEqual((await overview()).recent[0].counts, { accepted: 2, skipped: 1 });
  const broadcast = deliveries.slice(1);
  assert.deepEqual(broadcast.map(m => m.to.address).sort(), ["replacement@example.invalid", "second@example.invalid"]);
  assert.ok(broadcast.every(m => !m.cc && !m.bcc && m.subject === draft.subject && m.text === draft.text));
  assert.notEqual(broadcast[0].messageId, broadcast[1].messageId);
  assert.ok(!(JSON.stringify(await overview())).includes("@example.invalid"));
  const audit = db.getOwnerAudit(20).filter(r => r.action.includes("一斉メールを予約"));
  assert.equal(audit.length, 1);
  assert.ok(!JSON.stringify(audit).includes(draft.subject));
  assert.ok(!JSON.stringify(audit).includes("@example.invalid"));

  const uncertain = await preview({ ...draft, subject: "合成の応答断" });
  assert.equal((await queue(uncertain)).status, 202);
  await worker();
  assert.deepEqual((await overview()).recent[0].counts, { pending: 1, uncertain: 1 });
  const sent = deliveries.length;
  await worker();
  assert.equal(deliveries.length, sent, "不明分を再送せず、残りは送信枠の回復を待つ");
});
