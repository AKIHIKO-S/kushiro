// オーナー向けの監視を検証する。失敗の集中を記録し、通知に失敗した後も再試行できることを確かめる。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const Database = require("better-sqlite3");
const { createOperatorAccounts } = require("../lib/operator-accounts");
const { createSecurityMonitor } = require("../lib/security-monitor");
const { pinnedEmail } = require("../lib/owner-recovery-pin");
const { prepare, readPin, recover } = require("../deploy/recover-owner");
const { authenticator } = require("./_passkey-authenticator");

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-owner-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return path.join(dir, "fixture.db");
}

test("失敗の集中は同一アカウントでも検知し、通知失敗を再起動後も再試行する", async t => {
  const file = temp(t);
  let now = Date.now(), delivered = false;
  const attempts = [];
  const open = () => createSecurityMonitor(file, async notice => {
    attempts.push(notice);
    return notice.recipient === "office" || delivered;
  }, () => now);
  let monitor = open();
  t.after(() => monitor.close());
  const login = { method: "POST", route: { path: "/api/auth/admin/password" }, path: "/api/auth/admin/password",
    body: { email: "Fixture@example.invalid", password: "private-<script>" } };
  for (let n = 1; n < 5; n++) monitor.observe(login, 401, "192.0.2." + n);
  await monitor.flush();
  assert.equal(attempts.length, 0);
  monitor.observe(login, 401, "192.0.2.5");
  await monitor.flush();
  assert.deepEqual(attempts.map(n => n.recipient), ["office", "owner"]);
  assert.equal(monitor.report().alerts.find(a => a.recipient === "owner").sent, null);
  monitor.close();
  monitor = open();
  delivered = true;
  now += 299999;
  await monitor.flush();
  assert.equal(attempts.length, 2);
  now++;
  await Promise.all([monitor.flush(), monitor.flush()]);
  assert.deepEqual(attempts.map(n => n.recipient), ["office", "owner", "owner"]);
  assert.equal(monitor.report().alerts.find(a => a.recipient === "owner").sent, now);
  now++;
  monitor.observe(login, 429, "192.0.2.6");
  await monitor.flush();
  assert.equal(attempts.length, 3);
  now += 30 * 60000;
  await monitor.flush();
  assert.equal(attempts.length, 5);
  assert.equal(monitor.report().events.length, 6);
  assert.doesNotMatch(JSON.stringify([monitor.report(), attempts]), /private|@example|192\.0\.2\.|<script>/);
  assert.equal(fs.statSync(file).mode & 0o077, 0);
});

test("セキュリティ通知だけを止め、監査と宛先別の未送信を残す。再開後は未送信だけを送る", async t => {
  let paused = true;
  const deliveries = [];
  const monitor = createSecurityMonitor(":memory:", async ({ recipient }) => {
    deliveries.push(recipient);
    paused = true;
    return true;
  }, Date.now, () => paused);
  t.after(() => monitor.close());
  monitor.record("critical");
  await monitor.flush();
  assert.deepEqual(deliveries, []);
  assert.equal(monitor.report().events[0].kind, "critical");
  assert.ok(monitor.report().alerts.every(a => a.sent === null));
  paused = false;
  await monitor.flush();
  assert.deepEqual(deliveries, ["office"]);
  assert.equal(monitor.report().alerts.find(a => a.recipient === "owner").sent, null);
  paused = false;
  await monitor.flush();
  assert.deepEqual(deliveries, ["office", "owner"]);
  assert.ok(monitor.report().alerts.every(a => a.sent !== null));
});

test("通知は本人と事務局に別送し、接続元・相互のアドレス・認証情報を含めない", async t => {
  Object.assign(process.env, { SMTP_USER: "sender@example.invalid", SMTP_PASS: "fixture-only", ADMIN_EMAIL: "office@example.invalid" });
  const send = t.mock.fn(async mail => ({ accepted: [mail.to.address], rejected: [] }));
  t.mock.method(require("nodemailer"), "createTransport", () => ({ sendMail: send }));
  const { sendSecurityAlert } = require("../mailer");
  const monitor = createSecurityMonitor(":memory:", notice => sendSecurityAlert(notice, () => "owner@example.invalid"));
  t.after(() => monitor.close());
  monitor.record("proof", { ip: "192.0.2.1", subject: "account@example.invalid" });
  await monitor.flush();
  assert.equal(send.mock.callCount(), 2);
  assert.ok(monitor.report().alerts.every(a => a.sent));
  const messages = send.mock.calls.map(c => c.arguments[0]);
  assert.deepEqual(messages.map(m => m.to.address).sort(), ["office@example.invalid", "owner@example.invalid"]);
  for (const mail of messages) {
    assert.equal(mail.cc || mail.bcc, undefined);
    assert.match(mail.text, /オーナーキーの照合失敗/);
    assert.doesNotMatch(mail.text, /192\.0\.2|example\.invalid|fixture-only/);
  }
  const notice = { recipient: "owner", at: Date.now(), reason: "合成警報" };
  assert.equal(await sendSecurityAlert(notice, () => "office@example.invalid"), false);
  assert.equal(await sendSecurityAlert({ ...notice, recipient: "other" }), false);
  assert.equal(send.mock.callCount(), 2);
  assert.ok(await sendSecurityAlert({ ...notice, recipient: "office", testId: "TEST20261217" }));
  const check = send.mock.calls[2].arguments[0];
  assert.match(check.subject, /到達確認・対応不要.*TEST20261217/);
  assert.doesNotMatch(check.text, /合成警報/);
});

test("復旧対象の通知先が不明でも事務局の後続通知を止めず、本人宛てを保留する", async t => {
  let now = Date.now(), office = 0;
  const monitor = createSecurityMonitor(":memory:", async notice => {
    if (notice.recipient === "owner") throw new Error("照合不可");
    office++;
    return true;
  }, () => now);
  t.after(() => monitor.close());
  monitor.record("proof");
  await monitor.flush();
  now += 31 * 60000;
  monitor.record("proof");
  await monitor.flush();
  assert.equal(office, 2);
  assert.equal(monitor.report().alerts.find(a => a.recipient === "owner").sent, null);
});

test("監査は入力本文・URL・キーを保管せず、通常の確認画面では警報を出さない", t => {
  const monitor = createSecurityMonitor(":memory:");
  t.after(() => monitor.close());
  const ip = "192.0.2.10";
  const req = { method: "POST", path: "/api/private-id", route: { path: "/api/auth/admin/backup-codes" },
    headers: { "X-KTTA-Owner-Confirm": "private" }, query: { token: "<script>" } };
  monitor.observe({ ...req, ownerChallenge: true }, 403, ip);
  assert.equal(monitor.report().events.length, 0);
  monitor.observe({ ...req, body: { changes: [{ field: "<script>" }] } }, 400, ip);
  monitor.observe({ ...req, route: undefined, query: { field: "union select" } }, 404, ip);
  monitor.observe({ ...req, ownerProofFailed: true }, 403, ip);
  for (let n = 0; n < 5; n++) monitor.observe({ ...req, method: "GET" }, 401, ip);
  for (const recipient of ["office", "owner"]) {
    assert.deepEqual(monitor.report().alerts.filter(a => a.recipient === recipient).map(row => row.kind).sort(), ["denied", "input", "proof"]);
  }
  assert.equal(monitor.report().events.length, 8);
  assert.deepEqual(monitor.report().events.filter(e => e.kind === "input").map(e => e.label), ["SQL操作の疑い", "スクリプトの疑い"]);
  assert.doesNotMatch(JSON.stringify(monitor.report()), /private|192\.0\.2\.|<script>|union select/);
});

test("復旧先は事前指定した本人だけ。失効した認証情報を使わずメール再設定と新しいパスキーで戻る", async t => {
  const base = temp(t);
  const accounts = createOperatorAccounts(base);
  const password = "Fixture-pass1";
  const email = "one@example.invalid";
  const create = async address => (await accounts.accept(accounts.issue(address).token, password, "合成 担当")).id;
  const id = await create(email), other = await create("two@example.invalid");
  const db = new Database(base + ".operators.db");
  const monitor = createSecurityMonitor(":memory:");
  t.after(() => { db.close(); monitor.close(); });
  const site = { rpID: "localhost", origin: "http://localhost" };
  const enroll = async () => {
    const opt = await accounts.security.registrationOptions(accounts.profile(id), site);
    const key = authenticator(site.origin).create(opt.options);
    assert.equal((await accounts.security.register(id, opt.flow, key, site, "合成端末")).ok, true);
  };
  accounts.setOwner(id, true);
  assert.throws(() => prepare(db, email));
  await enroll();
  const pin = prepare(db, email);
  assert.throws(() => prepare(db, "two@example.invalid"));
  accounts.disable(id);
  accounts.setOwner(other, true);
  assert.equal(pinnedEmail(accounts.list(), pin), email);
  assert.throws(() => pinnedEmail([{ id, email: "two@example.invalid" }], pin));
  assert.throws(() => pinnedEmail([{ id: other, email }], pin));
  const session = accounts.createSession(other, null, "passkey");
  const reset = accounts.issueReset("two@example.invalid");
  assert.throws(() => recover(db, "two@example.invalid", pin, monitor));
  assert.throws(() => recover(db, email, pin, { record() { throw new Error("書込不可"); } }));
  assert.ok(accounts.session(session.token));
  assert.equal(accounts.isOwner(id), false);
  recover(db, email, pin, monitor);
  assert.equal(accounts.session(session.token), null);
  assert.equal(accounts.isOwner(other), false);
  assert.deepEqual(await accounts.accept(reset.token, password), {});
  assert.deepEqual(await accounts.checkPassword(email, password), {});
  assert.equal(accounts.security.hasPasskey(id), false);
  assert.equal(monitor.report().alerts[0].kind, "recovery");
  const restore = accounts.issueReset(email);
  assert.equal((await accounts.accept(restore.token, "New-pass2", "", { keepAuthenticators: true })).id, id);
  const first = accounts.createSession(id, null, "email_otp");
  assert.equal(accounts.session(first.token).principal_type, "admin");
  await enroll();
  assert.equal(accounts.session(first.token), null);
  const restored = accounts.createSession(id, null, "passkey");
  assert.equal(accounts.session(restored.token).principal_type, "owner");
  accounts.security.regenerateBackupCodes(id);
  recover(db, email, pin, monitor);
  assert.equal(accounts.session(restored.token), null);
  assert.equal(accounts.security.hasPasskey(id), false);
  assert.equal(accounts.security.status(id).backup_codes_left, 0);
  assert.equal(fs.existsSync(base), false);
});

test("復旧設定は信頼する所有者の通常ファイルだけ。共有書込・リンク・不正形式を拒否", t => {
  const file = temp(t);
  const uid = process.getuid();
  fs.writeFileSync(file, "a".repeat(64) + "\n", { mode: 0o644 });
  assert.equal(readPin(file, uid), "a".repeat(64));
  assert.throws(() => readPin(file, uid + 1));
  fs.symlinkSync(file, file + ".link");
  assert.throws(() => readPin(file + ".link", uid));
  fs.chmodSync(file, 0o664);
  assert.throws(() => readPin(file, uid));
  fs.chmodSync(file, 0o644);
  fs.writeFileSync(file, "invalid");
  assert.throws(() => readPin(file, uid));
});
