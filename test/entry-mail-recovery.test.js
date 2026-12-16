const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { fork } = require("node:child_process");
const { gzipSync } = require("node:zlib");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");
const { backup: backupAcceptance, recover: recoverAcceptance, decode, r2Storage } = require("../deploy/entry-mail-r2");

const worker = path.join(__dirname, "fixtures/entry-mail-recovery-worker.cjs");
const admin = { "X-Admin-Key": "fixture-admin" };
const owner = { "X-Owner-Key": "fixture-owner-distinct" };
const nextDay = 25 * 60 * 60 * 1000;

async function launch(t, dir, name, inbox, clock = 0) {
  const dbPath = path.join(dir, name + ".db");
  const child = fork(worker, [], { silent: true, execArgv: [], env: {
    PATH: process.env.PATH, HOME: dir, TZ: "Asia/Tokyo", NODE_ENV: "test", KTTA_APP_MODE: "entry",
    DB_PATH: dbPath, SNAPSHOT_DIR: path.join(dir, "snapshots-" + name), TEST_MAIL_CLOCK: String(clock),
    ADMIN_KEY: admin["X-Admin-Key"], OWNER_KEY: owner["X-Owner-Key"],
    SMTP_HOST: "localhost", SMTP_USER: "sender@example.invalid", SMTP_PASS: "fixture-only", ADMIN_EMAIL: "office@example.invalid",
  } });
  let stderr = "";
  child.stderr.on("data", data => { stderr += data; });
  const exit = once(child, "exit");
  const stop = async () => { if (child.exitCode == null && !child.signalCode) child.kill(); await exit; };
  t.after(stop);
  const [ready] = await Promise.race([once(child, "message"), exit.then(([code]) => {
    throw new Error("隔離アプリが起動しませんでした: " + code + "\n" + stderr);
  })]);
  assert.ok(ready.port);
  const origin = "http://127.0.0.1:" + ready.port;
  child.on("message", msg => { if (msg.delivery) inbox.push(msg.delivery); });
  let seq = 0;
  const command = (cmd, arg) => new Promise((resolve, reject) => {
    const id = ++seq;
    const onMessage = msg => {
      if (msg.seq !== id) return;
      child.off("message", onMessage);
      if (msg.error) reject(new Error(msg.error)); else resolve(msg.data);
    };
    child.on("message", onMessage);
    child.send({ name: cmd, arg, seq: id }, error => {
      if (error) { child.off("message", onMessage); reject(error); }
    });
  });
  const req = (url, body, headers = admin) => fetch(origin + url, {
    method: body === undefined ? "GET" : "POST",
    headers: body && !(body instanceof FormData) ? { ...headers, "Content-Type": "application/json" } : headers,
    body: body === undefined || body instanceof FormData ? body : JSON.stringify(body),
  });
  return { dbPath, command, req, stop, exit };
}

async function upload(app, archive) {
  const body = new FormData();
  body.append("file", new Blob([archive]), "ktta-20261216-030000.db.gz");
  const r = await app.req("/api/owner/restore-upload", body, owner);
  const data = await r.json();
  assert.equal(r.status, 200, JSON.stringify(data));
  assert.equal(data.restart_required, true);
  await app.exit;
}
const deskUrl = s => "/api/tournaments/" + s.tid + "/desk?submission_id=" + s.sid;
const getDesk = async (app, s) => (await (await app.req(deskUrl(s))).json()).row;
const confirm = (app, s, kind, recipient, options = {}, headers = owner) =>
  app.req("/api/owner/entry-mail-recovery/" + s.sid, {
    kind, job_id: kind === "entry" ? s.sid : s.notice, recipient,
    decision: "resend", source: "record", confirmed: true, operator: "dr-test", ...options,
  }, headers);
const retry = (app, s, recipient) => app.req("/api/submissions/" + s.sid + "/mail-resend", { recipient, notice_id: s.notice });
async function history(app, s) {
  const r = await app.req("/api/tournaments/" + s.tid + "/entry-changes");
  assert.equal(r.status, 200);
  return (await r.json()).items.filter(item => item.submission_id === s.sid);
}
async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail("配送結果が受付台帳に反映されませんでした");
}

test("復元の25時間後も自動送信せず、送信記録と照合した宛先だけにPDFを再送する", { timeout: 30000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-mail-restore-"));
  const inbox = [];
  const app = await launch(t, dir, "training", inbox);
  const a = await app.command("seed", { label: "未受理", fail: { "entry:applicant": "unsent", "change:admin": "unsent" } });
  const b = await app.command("seed", { label: "保存後受理", fail: { "entry:applicant": "unsent", "change:admin": "unsent" } });
  const c = await app.command("seed", { label: "保存前受理" });
  const d = await app.command("seed", { label: "結果不明", fail: { "entry:applicant": "unknown" } });
  const interrupted = await app.command("seed", { label: "再送中に通信断", fail: { "entry:applicant": "unsent" } });
  await app.command("drain");
  assert.equal(inbox.length, 15);
  const savedHistory = await history(app, a);
  assert.equal(savedHistory.length, 1);
  const savedRow = await getDesk(app, a);
  assert.equal(savedRow.players.length, 1);
  const download = await app.req("/api/owner/db-download", undefined, owner);
  assert.equal(download.status, 200);
  const archive = gzipSync(Buffer.from(await download.arrayBuffer()));

  // バックアップには待機中とあるが、現DB・メール側では既に受付済みの宛先を作る。
  await app.command("allow", Object.values(b.ids));
  assert.equal((await retry(app, b, "applicant")).status, 202);
  assert.equal((await retry(app, b, "change")).status, 202);
  await waitFor(async () => (await getDesk(app, b)).mail.every(m => m.state === "sent"));
  const beforeRestore = inbox.length;
  assert.equal(beforeRestore, 17);
  await upload(app, archive);

  const sameDay = await launch(t, dir, "training", inbox);
  assert.equal((await retry(sameDay, a, "applicant")).status, 409);
  assert.equal((await retry(sameDay, a, "change")).status, 409);
  await sameDay.command("drain");
  assert.equal(inbox.length, beforeRestore);
  await sameDay.stop();

  const restored = await launch(t, dir, "training", inbox, nextDay);
  t.after(async () => { await restored.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await restored.command("drain");
  assert.equal(inbox.length, beforeRestore, "24時間を超えても保留は解除しない");
  assert.deepEqual((await getDesk(restored, a)).players, savedRow.players);
  assert.deepEqual(await history(restored, a), savedHistory);
  const login = await restored.req("/api/auth/applicant/session", { token: a.token, tournament_id: a.tid }, {});
  assert.equal(login.status, 200, "元の申込番号が使える");
  const details = await restored.req("/api/applicant/me", undefined, { Cookie: login.headers.get("set-cookie").split(";")[0] });
  assert.equal((await details.json()).entries.length, 1);

  for (const sample of [b,c]) {
    const row = await getDesk(restored, sample);
    assert.equal(row.mail_recovery, undefined);
    assert.ok(row.mail.every(m => m.state === "sent"));
  }
  assert.equal((await confirm(restored, a, "entry", "applicant", {}, admin)).status, 401);
  assert.equal((await confirm(restored, a, "entry", "applicant", { confirmed: false })).status, 400);
  assert.equal((await confirm(restored, b, "entry", "applicant")).status, 409);
  assert.equal((await confirm(restored, d, "entry", "applicant")).status, 409);
  assert.equal((await confirm(restored, d, "entry", "applicant", { source: "provider" })).status, 400);
  const dRow = await getDesk(restored, d);
  assert.deepEqual(dRow.mail_recovery.map(x => [x.status, x.evidence_state]), [["held", "unknown"]]);
  const aRow = await getDesk(restored, a);
  assert.deepEqual(aRow.mail_recovery.map(x => [x.kind, x.recipient, x.evidence_state]).sort(),
    [["change", "admin", "unsent"], ["entry", "applicant", "unsent"]]);

  const approvals = await Promise.all([confirm(restored, a, "entry", "applicant"), confirm(restored, a, "entry", "applicant")]);
  assert.deepEqual(approvals.map(x => x.status).sort(), [202, 409]);
  assert.equal((await confirm(restored, a, "change", "admin")).status, 202);
  await waitFor(async () => !(await getDesk(restored, a)).mail_recovery);
  await restored.command("drain");
  assert.deepEqual(new Set(inbox.slice(beforeRestore).map(x => x.id)), new Set([a.ids["entry:applicant"], a.ids["change:admin"]]));
  assert.equal(inbox.length, beforeRestore + 2);
  assert.equal(new Set(inbox.map(x => x.id + " " + x.to)).size, inbox.length, "SMTP受付済みの宛先に二重送信しない");
  assert.equal((await getDesk(restored, d)).mail_recovery[0].status, "held");
  const provider = await confirm(restored, d, "entry", "applicant",
    { decision: "sent", source: "provider", reference: "fixture-activity-123" });
  assert.equal(provider.status, 200);
  assert.equal((await getDesk(restored, d)).mail_recovery, undefined);
  await restored.command("drain");
  assert.equal(inbox.length, beforeRestore + 2, "手動で受付済みを確認しても送らない");

  const interruptedId = interrupted.ids["entry:applicant"];
  await restored.command("fail", { id: interruptedId, state: "unknown" });
  assert.equal((await confirm(restored, interrupted, "entry", "applicant")).status, 202);
  await waitFor(async () => (await getDesk(restored, interrupted)).mail_recovery[0]?.evidence_state === "unknown");
  assert.equal((await retry(restored, interrupted, "applicant")).status, 409);
  assert.equal((await confirm(restored, interrupted, "entry", "applicant")).status, 409);
  assert.equal(inbox.filter(x => x.id === interruptedId).length, 1);
  const log = (await (await restored.req("/api/owner/audit", undefined, owner)).json()).log;
  assert.equal(log.filter(row => row.action.startsWith("復元メール照合:")).length, 4);
  await restored.stop();
  const restarted = await launch(t, dir, "training", inbox, nextDay * 2);
  await restarted.command("drain");
  assert.equal((await getDesk(restarted, interrupted)).mail_recovery[0].status, "held");
  assert.equal(new Set(inbox.map(x => x.id + " " + x.to)).size, inbox.length);
  await restarted.stop();
});

test("元DBの送信済み記録がなくても別台帳で照合でき、両方ない場合は保留する", { timeout: 30000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-mail-restore-journal-"));
  const inbox = [];
  const original = await launch(t, dir, "original", inbox);
  const sample = await original.command("seed", { label: "別台帳" });
  const snapshot = await original.req("/api/owner/db-download", undefined, owner);
  assert.equal(snapshot.status, 200);
  const archive = gzipSync(Buffer.from(await snapshot.arrayBuffer()));
  await original.command("drain");
  assert.equal(inbox.length, 4);
  await original.stop();

  // 本体は別のサーバーと同様の空DBに復元し、送信の別台帳だけ最新の写しを持たせる。
  const old = new Database(original.dbPath + ".entry-mail.db", { readonly: true, fileMustExist: true });
  const copyPath = path.join(dir, "with-record.db.entry-mail.db");
  try { await old.backup(copyPath); } finally { old.close(); }
  fs.chmodSync(copyPath, 0o600);
  const without = await launch(t, dir, "without-record", inbox);
  await upload(without, archive);
  const missing = await launch(t, dir, "without-record", inbox, nextDay);
  const pending = (await getDesk(missing, sample)).mail_recovery;
  assert.equal(pending.length, 4);
  assert.ok(pending.every(row => row.status === "held" && row.evidence_state === "unknown"));
  await missing.command("drain");
  assert.equal(inbox.length, 4);
  await missing.stop();

  const withRecord = await launch(t, dir, "with-record", inbox);
  await upload(withRecord, archive);
  const recovered = await launch(t, dir, "with-record", inbox, nextDay);
  t.after(async () => { await recovered.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const row = await getDesk(recovered, sample);
  assert.equal(row.mail_recovery, undefined);
  assert.ok(row.mail.every(mail => mail.state === "sent"));
  await recovered.command("drain");
  assert.equal(inbox.length, 4);
});

test("申込DBから独立した最新のR2送信記録で、新サーバーの復元後に二重送信を防ぐ", { timeout: 30000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-mail-restore-r2-"));
  const inbox = [];
  let object, writes = 0;
  const filename = "ktta-entry-mail-accepted-v1.json.gz";
  const storage = r2Storage("r2:ktta-fixture/db/", args => {
    if (args[0] === "lsf") {
      assert.equal(args[1], "r2:ktta-fixture/");
      return Buffer.from(object ? filename + "\n" : "");
    }
    if (args[0] === "cat") {
      assert.equal(args[1], "r2:ktta-fixture/" + filename);
      return Buffer.from(object);
    }
    assert.equal(args[0], "copy");
    assert.equal(path.basename(args[1]), filename);
    assert.equal(args[2], "r2:ktta-fixture/");
    writes++;
    object = fs.readFileSync(args[1]);
  });
  const original = await launch(t, dir, "original", inbox);
  const confirmed = await original.command("seed", { label: "R2採録済み" });
  const gap = await original.command("seed", { label: "R2保存後",
    fail: { "entry:applicant": "unsent", "change:admin": "unsent" } });
  const snapshot = await original.req("/api/owner/db-download", undefined, owner);
  assert.equal(snapshot.status, 200);
  const archive = gzipSync(Buffer.from(await snapshot.arrayBuffer()));
  await original.command("drain");
  assert.equal(inbox.length, 6);
  const lastBackup = backupAcceptance(original.dbPath, storage);
  assert.equal(lastBackup.activity, "uploaded_and_verified");
  assert.equal(lastBackup.count, 6, "別ファイルの受理済みだけを保存する");
  assert.equal(decode(object).accepted.has(confirmed.ids["change:admin"].slice(1, 65)), true);
  assert.equal(decode(object).accepted.has(gap.ids["entry:applicant"].slice(1, 65)), false);
  const { gunzipSync } = require("node:zlib");
  const json = gunzipSync(object).toString();
  assert.doesNotMatch(json, /example\.invalid|合成|unsent|unknown/);
  assert.equal(json.includes(confirmed.sid), false, "元の申込IDは退避しない");
  assert.equal(backupAcceptance(original.dbPath, storage).activity, "existing_verified");
  assert.equal(writes, 1);

  // 退避直後の受理はR2にない。古い「未受理」を復元しないため、再送は許可されない。
  await original.command("allow", [gap.ids["entry:applicant"]]);
  assert.equal((await retry(original, gap, "applicant")).status, 202);
  await waitFor(async () => (await getDesk(original, gap)).mail.find(x => x.recipient === "applicant")?.state === "sent");
  assert.equal(inbox.length, 7);
  await original.stop();

  const replacement = await launch(t, dir, "replacement", inbox);
  await upload(replacement, archive);
  const before = fs.readFileSync(replacement.dbPath);
  const imported = recoverAcceptance(replacement.dbPath, storage);
  assert.deepEqual(imported, { ...lastBackup, activity: "acceptance_imported" });
  assert.deepEqual(fs.readFileSync(replacement.dbPath), before, "送信記録の取込は申込DBを変更しない");
  const restored = await launch(t, dir, "replacement", inbox, nextDay);
  t.after(async () => { await restored.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.ok((await getDesk(restored, confirmed)).mail.every(m => m.state === "sent"));
  const pending = (await getDesk(restored, gap)).mail_recovery;
  assert.deepEqual(pending.map(x => [x.kind,x.recipient,x.status,x.evidence_state]).sort(), [
    ["change","admin","held","unknown"], ["entry","applicant","held","unknown"],
  ]);
  await restored.command("drain");
  assert.equal((await retry(restored, gap, "applicant")).status, 409);
  assert.equal((await confirm(restored, gap, "entry", "applicant")).status, 409);
  assert.equal((await confirm(restored, gap, "change", "admin")).status, 409);
  assert.equal(inbox.length, 7, "既送信・未照合のどちらも再送しない");
  assert.equal(backupAcceptance(restored.dbPath, storage).activity, "existing_verified");
  assert.equal(writes, 1, "復旧先の少ない記録でR2を巻き戻さない");
});
