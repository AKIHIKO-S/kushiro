// メールの退避監視を検証する。成功の記録、停止や失敗の検知、通知の扱いを確かめる。
"use strict";

const { once } = require("node:events");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const Database = require("better-sqlite3");
const { recordSuccess, readHealth, checkHealth } = require("../lib/entry-mail-r2-health");

const working = { timerActive: true, backupFailed: false };
const time = 1797393600000;
const minute = 60_000;

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-entry-mail-r2-monitor-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, dbPath: path.join(dir, "entries.db") };
}

test("0件の初回退避と変更のない次の回はどちらも成功日時を更新し、通知しない", async t => {
  const { dir, dbPath } = scratch(t);
  const database = new Database(dbPath);
  database.exec(`CREATE TABLE entry_mail_jobs (submission_id, recipient, state, sent_at);
    CREATE TABLE entry_change_mail_jobs (id, state, applicant_sent, admin_sent, applicant_sent_at, admin_sent_at)`);
  database.close();
  const rclone = path.join(dir, "rclone");
  fs.copyFileSync(path.join(__dirname, "fixtures", "entry-mail-r2-fake-rclone.cjs"), rclone);
  fs.chmodSync(rclone, 0o700);
  const run = action => spawnSync(process.execPath, [path.join(__dirname, "../deploy/entry-mail-r2.js"), action], {
    timeout: 10000, encoding: "utf8", env: { ...process.env, DB_PATH: dbPath,
      OFFSITE_R2_REMOTE: "r2:ktta-fixture/db/", RCLONE_CMD: rclone },
  });
  const notify = t.mock.fn(async () => true);
  const before = fs.readFileSync(dbPath);
  let result = run("backup");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"activity":"uploaded_and_verified","count":0/);
  let state = await checkHealth(dbPath, { units: working, notify });
  assert.equal(state.state, "healthy");
  const first = state.last_success_at;
  assert.equal(state.record_count, 0);
  assert.ok(first);
  const object = path.join(dir, "ktta-entry-mail-accepted-v1.json.gz");
  const archived = fs.readFileSync(object);

  result = run("backup");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"activity":"existing_verified","count":0/);
  state = await checkHealth(dbPath, { units: working, notify });
  assert.equal(state.state, "healthy");
  assert.ok(state.last_success_at > first, "R2の世代とは別の成功日時");
  assert.equal(state.record_count, 0);
  assert.equal(notify.mock.callCount(), 0);
  assert.deepEqual(fs.readFileSync(object), archived, "変化がない世代は書き直さない");

  const successAt = state.last_success_at;
  fs.writeFileSync(path.join(dir, "connection-failed"), "");
  result = run("backup");
  assert.notEqual(result.status, 0);
  assert.equal(readHealth(dbPath).last_success_at, successAt, "失敗で成功日時を進めない");
  fs.unlinkSync(path.join(dir, "connection-failed"));
  result = run("recover");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readHealth(dbPath).last_success_at, successAt, "復元は退避の成功として扱わない");
  assert.deepEqual(fs.readFileSync(dbPath), before, "監視も送信記録の取込も申込DBの内容を変更しない");
});

test("失敗と停止を通知し、同じ障害では重複せず、復旧後の別の障害は通知する", async t => {
  const { dbPath } = scratch(t);
  process.env.SMTP_USER = "sender@example.invalid";
  process.env.SMTP_PASS = "fixture-only";
  process.env.ADMIN_EMAIL = "office@example.invalid";
  const nodemailer = require("nodemailer");
  const send = t.mock.fn(async () => ({ accepted: ["office@example.invalid"], rejected: [] }));
  t.mock.method(nodemailer, "createTransport", () => ({ sendMail: send }));
  const { sendEntryMailR2Alert: notify } = require("../mailer");
  const check = (now, units) => checkHealth(dbPath, { units, notify, now });
  recordSuccess(dbPath, 0, time);
  const failed = await check(time + minute, { ...working, backupFailed: true });
  assert.equal(failed.state, "failed");
  assert.ok(failed.last_alert_at);
  assert.equal(failed.last_success_at, new Date(time).toISOString());
  assert.equal((await check(time + 2 * minute, { timerActive: false })).state, "stopped");
  assert.equal(send.mock.callCount(), 1, "異常が解消するまでは一つの通知");
  assert.deepEqual(send.mock.calls[0].arguments[0].to, { address: "office@example.invalid" });
  assert.match(send.mock.calls[0].arguments[0].text, /失敗しました/);
  assert.doesNotMatch(send.mock.calls[0].arguments[0].text, /example\.invalid|fixture-only/);

  recordSuccess(dbPath, 0, time + 3 * minute);
  const healthy = await check(time + 3 * minute, working);
  assert.equal(healthy.state, "healthy");
  assert.equal(healthy.last_alert_at, null);
  const stopped = await check(time + 4 * minute, { timerActive: false });
  assert.equal(stopped.state, "stopped");
  assert.equal(send.mock.callCount(), 2);
  assert.match(send.mock.calls[1].arguments[0].text, /停止しています/);
});

test("初回は猶予を取り、定期処理が残っていても15分間成功しなければ通知する", async t => {
  const { dbPath } = scratch(t);
  const notify = t.mock.fn(async () => true);
  const check = now => checkHealth(dbPath, { units: working, notify, now });
  assert.equal((await check(time)).state, "waiting");
  assert.equal((await check(time + 14 * minute)).state, "waiting");
  assert.equal(notify.mock.callCount(), 0);
  assert.equal((await check(time + 15 * minute)).state, "stale");
  assert.equal(notify.mock.callCount(), 1);
  assert.equal(notify.mock.calls[0].arguments[0].lastSuccessAt, null);
  assert.equal(readHealth(dbPath, time + 18 * minute).state, "monitor_stale");
});

test("SMTPの受理が取れない通知は15分空けて再試行し、受理後は繰り返さない", async t => {
  const { dbPath } = scratch(t);
  let attempts = 0;
  const notify = t.mock.fn(async () => ++attempts > 1);
  const check = now => checkHealth(dbPath, { units: null, notify, now });
  const first = await check(time);
  assert.equal(first.state, "check_failed");
  assert.equal(first.notification_attempted, true);
  assert.equal(first.last_alert_at, null);
  assert.equal((await check(time + 14 * minute)).notification_attempted, false);
  assert.ok((await check(time + 15 * minute)).last_alert_at);
  assert.equal((await check(time + 30 * minute)).notification_attempted, false);
  assert.equal(notify.mock.callCount(), 2);
});

test("管理画面用APIはオーナーだけに最終成功・0件・状態を共有キャッシュなしで返す", async t => {
  const { dbPath } = scratch(t);
  Object.assign(process.env, { DB_PATH: dbPath, KTTA_APP_MODE: "entry", NODE_ENV: "test", ADMIN_KEY: "fixture-admin-monitor",
    OWNER_KEY: "fixture-owner-monitor", SNAPSHOT_DIR: dbPath + "-snapshots" });
  const now = Date.now();
  recordSuccess(dbPath, 0, now);
  await checkHealth(dbPath, { units: working, now, notify: async () => { assert.fail("正常時は通知しない"); } });
  const { app } = require("../server");
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port + "/api/owner/entry-mail-r2-status";
  const request = headers => fetch(url, { headers, signal: AbortSignal.timeout(5000) });
  assert.equal((await request({})).status, 401);
  assert.equal((await request({ "X-Admin-Key": process.env.ADMIN_KEY })).status, 401);
  const owner = await request({ "X-Owner-Key": process.env.OWNER_KEY });
  assert.equal(owner.status, 200);
  assert.equal(owner.headers.get("cache-control"), "no-store");
  assert.deepEqual(await owner.json(), { state: "healthy", last_success_at: new Date(now).toISOString(),
    record_count: 0, last_alert_at: null });
});
