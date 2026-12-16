"use strict";

const assert = require("node:assert/strict");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { createRequire } = require("node:module");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");

const live = process.argv[2] === "deliver";
const root = live ? "/opt/ktta" : process.env.KTTA_PROOF_ROOT || process.cwd();
const playwrightModule = live ? "" : process.env.KTTA_PLAYWRIGHT_MODULE;
const chrome = process.env.KTTA_TEST_CHROME;
const marker = "KTTAE2E20261216Q733";
const office = live ? String(process.env.ADMIN_EMAIL || "").trim().toLowerCase() : "office@example.invalid";
const hash = value => createHash("sha256").update(value).digest("hex");
const productionPath = live ? process.env.DB_PATH || "/var/data/tournament.db" : "";
let phase = "setup";
const say = info => console.log("PROOF " + JSON.stringify(info));

// 本番アプリに設定を追加せず、SMTPの既存設定だけをこの隔離プロセスへ渡す。
if (live) {
  assert.equal(hash(office), "d60e7af9a31409b1588b3cb3cc531e8ff406057f1a093d6ffbc7e1a8f4b54765", "テスト先が事務局設定と一致しません");
  assert.equal(process.env.SMTP_HOST, "smtp.mx.cloudflare.net");
  assert.equal(process.env.SMTP_PORT, "465");
  assert.ok(process.env.SMTP_USER && process.env.SMTP_PASS && process.env.SMTP_FROM);
  assert.notEqual(process.env.SMTP_SECURE, "false");
  if (process.getuid() === 0) {
    const accountId = flag => Number(execFileSync("/usr/bin/id", [flag, "ktta"], { encoding: "utf8" }).trim());
    const gid = accountId("-g"), uid = accountId("-u");
    assert.ok(gid > 0 && uid > 0);
    process.setgroups([gid]);
    process.setgid(gid);
    process.setuid(uid);
  }
}
const smtp = Object.fromEntries(["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "SMTP_FROM", "SMTP_SECURE"]
  .filter(k => live && process.env[k]).map(k => [k, process.env[k]]));
const keep = new Set(["PATH", "TMPDIR", "HOME", "LANG", "LC_ALL", "TZ"]);
for (const k of Object.keys(process.env)) if (!keep.has(k)) delete process.env[k];
const testKey = randomBytes(20).toString("hex");
Object.assign(process.env, live ? smtp : { SMTP_USER: "synthetic", SMTP_PASS: "synthetic", SMTP_FROM: "proof@example.invalid" },
  { NODE_ENV: "development", DB_PATH: ":memory:", ADMIN_KEY: testKey, ADMIN_EMAIL: office, KTTA_APP_MODE: "entry", MAIL_BULK_DAILY_MAX: "12" });
process.chdir(root);

const appRequire = createRequire(path.join(root, "server.js"));
function productionCounts() {
  if (!live) return null;
  const Database = appRequire("better-sqlite3");
  const reader = new Database(productionPath, { readonly: true, fileMustExist: true, timeout: 2000 });
  try {
    return {
      submissions: reader.prepare("SELECT COUNT(*) AS n FROM entry_submissions").get().n,
      testTournaments: reader.prepare("SELECT COUNT(*) AS n FROM tournaments WHERE instr(name, ?) > 0").get(marker).n,
    };
  } finally { reader.close(); }
}
const nodemailer = appRequire("nodemailer");
const createTransport = nodemailer.createTransport.bind(nodemailer);
const released = new Set(), blocked = new Map(), attempted = new Set(), accepted = new Map();
const smtpErrors = [];
nodemailer.createTransport = (...args) => {
  const underlying = live ? createTransport(...args) : null;
  return { async sendMail(msg) {
    const to = typeof msg.to === "string" ? msg.to : msg.to?.address;
    assert.equal(to, office, "事務局以外には送信しない");
    assert.ok(!msg.cc && !msg.bcc && !msg.envelope && msg.subject.includes(marker));
    const channel = msg.subject.startsWith("【新規申込】") ? "new-admin"
      : msg.subject.endsWith("申込を受け付けました") ? "new-applicant"
      : msg.subject.endsWith("申込内容の修正がありました")
        ? (msg.text.includes("による申込内容の修正がありました") ? "edit-admin" : "edit-applicant") : "";
    assert.ok(channel && /^<[0-9a-f]{64}@kushirotta\.jp>$/.test(msg.messageId));
    assert.equal(msg.attachments.length, 2);
    const attachments = msg.attachments.map(({ content, filename }) => {
      assert.ok(Buffer.isBuffer(content) && content.subarray(0, 5).toString() === "%PDF-");
      assert.match(filename, /\.pdf$/);
      return { filename, bytes: content.length };
    });
    assert.ok(attachments.some(a => a.filename.includes("申込控え")));
    assert.ok(attachments.some(a => a.filename.includes("個人別参加費明細")));
    if (channel.endsWith("-applicant") && !released.has(channel)) {
      blocked.set(channel, (blocked.get(channel) || 0) + 1);
      throw Object.assign(new Error("isolated SMTP DATA rejection"), { code: "EMESSAGE", responseCode: 554, command: "DATA" });
    }
    assert.ok(!attempted.has(channel), "同じ検証メールの実送信は1回だけにする");
    attempted.add(channel);
    let result;
    try {
      result = live ? await underlying.sendMail(msg) : { accepted: [office], rejected: [], messageId: msg.messageId };
    } catch (e) {
      smtpErrors.push({ channel, code: e.code, responseCode: e.responseCode });
      throw e;
    }
    assert.equal(result.accepted?.length, 1);
    assert.equal(result.rejected?.length || 0, 0);
    accepted.set(channel, { id: msg.messageId, attachments });
    if (live) say({ step: "smtp-accepted", channel, id: msg.messageId, pdfs: attachments.length });
    return result;
  } };
};

const db = appRequire("./db"), { app, __test__ } = appRequire("./server");
const claimInitial = db.claimEntryMail.bind(db), claimChanges = db.claimEntryChangeMail.bind(db);
let dueOnly = 0;
db.claimEntryMail = sid => claimInitial(sid, Math.max(Date.now(), dueOnly));
db.claimEntryChangeMail = () => claimChanges(Math.max(Date.now(), dueOnly));
async function poll(read, label) {
  const stop = Date.now() + 65_000;
  while (Date.now() < stop) {
    const result = await read();
    if (result) return result;
    await delay(150);
  }
  throw new Error(label);
}
const event = "男子シングルス", club = "合成卓球部・配送試験専用";
const names = { first: "合成 初回", corrected: "合成 訂正", added: "合成 追加" };
const player = (name, furigana) => ({ name, furigana, team: club, event, type: "singles" });

async function main() {
  const before = productionCounts();
  if (live) assert.equal(before.testTournaments, 0);
  assert.equal(db.getTournaments().length, 0);
  const t = db.createTournament({ name: "【テスト大会・対応不要】" + marker, date: "2099-03-07" });
  db.updateEntrySettings(t.id, { entries_open: true, event_config: [{ name: event, fee: 700, type: "singles" }],
    field_config: { version: 1, fields: { name_split: "hidden", furigana: "required", player_team: "required" } } });
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  let browser, page, admin = "", applicant = "";
  async function api(url, body, cookie) {
    const r = await fetch(base + url, { method: body === undefined ? "GET" : "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { Origin: base, "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json(), cookie: r.headers.get("set-cookie")?.split(";")[0] };
  }
  const desk = "/api/tournaments/" + t.id + "/desk";
  async function readDesk() {
    const r = await api(desk, undefined, admin);
    assert.equal(r.status, 200);
    return r.data;
  }
  function matchMail(data, recipient) { return data.rows[0]?.mail.find(j => j.recipient === recipient); }
  async function failToLimit(sid, recipient, channel) {
    const send = recipient === "applicant" ? () => __test__.deliverEntryMail(sid) : __test__.deliverEntryChangeMail;
    for (let i = 1; i <= 3; i++) {
      const job = await poll(async () => {
        const j = matchMail(await readDesk(), recipient);
        return blocked.get(channel) === i && j?.state === (i < 3 ? "pending" : "failed") && j;
      }, "所定の配送試行に達しない");
      if (i < 3) {
        assert.ok(job.due_at > Date.now());
        dueOnly = job.due_at + 1;
        try { await send(); } finally { dueOnly = 0; }
      }
    }
    const row = (await readDesk()).rows[0];
    const issue = row.issues.find(i => i.type === "mail" && i.recipient === recipient);
    assert.ok(issue?.detail.includes("申込は保存済み"));
    return { row, issue };
  }
  async function resend(sid, recipient, noticeId, channel) {
    released.add(channel);
    const url = "/api/submissions/" + sid + "/mail-resend";
    if (page) {
      const location = base + "/admin/#desk/" + t.id;
      if (page.url() === location) await page.reload();
      else await page.goto(location);
      await page.locator(".ed-row").filter({ hasText: club }).click();
      await page.getByRole("button", { name: "このメールを再送", exact: true }).click();
      const response = page.waitForResponse(res => res.url() === base + url && res.request().method() === "POST");
      await page.getByRole("button", { name: "再送する", exact: true }).click();
      assert.equal((await response).status(), 202);
      await page.getByText("メールの再送を予約しました").waitFor();
    } else {
      const r = await api(url, { recipient, notice_id: noticeId }, admin);
      assert.equal(r.status, 202);
    }
    await poll(async () => matchMail(await readDesk(), recipient)?.state === "sent", "管理画面の再送後に確定しない");
  }
  try {
    phase = "admin-login";
    const login = await api("/api/auth/admin/session", { key: testKey });
    assert.equal(login.status, 200);
    admin = login.cookie;
    if (playwrightModule) {
      browser = await require(playwrightModule).chromium.launch({ executablePath: chrome });
      page = await browser.newPage({ viewport: { width: 375, height: 812 } });
      assert.ok((await page.request.post(base + "/api/auth/admin/session", { data: { key: testKey } })).ok());
    }
    phase = "new-save";
    const payload = { op_id: randomUUID(), receipt_key: randomBytes(32).toString("hex"), team_name: club,
      contact_name: "合成 担当", contact_tel: "000-0000-0000", contact_email: office,
      entries: [player(names.first, "ごうせい しょかい")] };
    const submit = "/api/public/tournaments/" + t.id + "/submit-team-entry";
    assert.equal((await api(submit + "?review=duplicates", payload)).status, 200);
    const initial = await api(submit, payload);
    assert.equal(initial.status, 201);
    const sid = initial.data.submission_id, token = initial.data.applicant_token;
    assert.ok(sid && token && initial.data.receipt_state === "accepted");
    const receipt = await api(submit + "?review=receipt", payload);
    assert.equal(receipt.data.applicant_token, token);
    const saved = await readDesk();
    assert.deepEqual([saved.totals.submissions, saved.totals.entries], [1, 1]);
    assert.deepEqual(db.getEntrants(t.id).map(p => p.name), [names.first]);
    assert.equal(db.getSubmissionById(sid).total_amount, 700);
    phase = "new-send-fail-and-retry";
    await poll(async () => matchMail(await readDesk(), "admin")?.state === "sent", "初回の事務局通知が確定しない");
    const failed = await failToLimit(sid, "applicant", "new-applicant");
    assert.equal(failed.row.entries, 1);
    assert.equal(matchMail({ rows: [failed.row] }, "admin").state, "sent");
    const firstSent = matchMail({ rows: [failed.row] }, "admin").sent_at;
    await resend(sid, "applicant", "", "new-applicant");
    assert.equal(matchMail(await readDesk(), "admin").sent_at, firstSent);
    say({ step: phase, retained: 1, failedAttempts: blocked.get("new-applicant"), resend: "sent", otherRecipientRepeated: false });

    phase = "edit-save";
    const appLogin = await api("/api/auth/applicant/session", { token, tournament_id: t.id });
    assert.equal(appLogin.status, 200);
    applicant = appLogin.cookie;
    const view = (await api("/api/applicant/edit-view", undefined, applicant)).data;
    const edit = await api("/api/applicant/submission", { submission_id: sid, request_id: randomBytes(16).toString("hex"), revision: view.revision,
      entries: [{ entrant_id: view.entries[0].entry_id, name: names.corrected, furigana: "ごうせい ていせい" }],
      add: [player(names.added, "ごうせい ついか")] }, applicant);
    assert.equal(edit.status, 200);
    assert.equal(edit.data.edit_state, "saved");
    phase = "edit-send-fail-and-retry";
    const change = await failToLimit(sid, "change", "edit-applicant");
    assert.equal(change.row.entries, 2);
    assert.equal(db.getSubmissionById(sid).total_amount, 1400);
    const storedNames = db.getEntrants(t.id).map(p => p.name).sort();
    assert.deepEqual(storedNames, [names.corrected, names.added].sort());
    const noticeId = edit.data.notification.id;
    assert.equal(change.issue.notice_id, noticeId);
    assert.equal(db.entryChangeMailStatus(sid, noticeId).office_state, "sent");
    const adminAt = matchMail({ rows: [change.row] }, "change").admin_sent_at;
    await resend(sid, "change", noticeId, "edit-applicant");
    const finalDesk = await readDesk();
    assert.deepEqual([finalDesk.totals.submissions, finalDesk.totals.entries], [1, 2]);
    assert.equal(matchMail(finalDesk, "change").admin_sent_at, adminAt);
    assert.equal(accepted.size, 4);
    assert.deepEqual(db.getEntrants(t.id).map(p => p.name).sort(), storedNames);
    const after = productionCounts();
    if (live) assert.equal(after.testTournaments, 0);
    say({ step: "done", sendVia: live ? "Cloudflare SMTP" : "simulated", browserResend: Boolean(page),
      testLedger: { submissions: 1, beforeEntries: 1, afterEntries: 2, feeBefore: 700, feeAfter: 1400 },
      failedAttempts: Object.fromEntries(blocked), mail: Object.fromEntries(accepted),
      production: { before, after, testRowsWritten: 0 } });
  } finally {
    if (browser) await browser.close();
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
  }
}
main().catch(e => {
  say({ step: phase, ok: false, error: live ? String(e.code || e.name) : e.message,
    at: e.stack?.split("\n").find(line => line.includes("main"))?.trim(), accepted: [...accepted.keys()],
    blocked: Object.fromEntries(blocked), smtpErrors });
  process.exitCode = 1;
});
