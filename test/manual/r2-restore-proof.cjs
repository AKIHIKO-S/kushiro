"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const zlib = require("node:zlib");
const { createHash, randomUUID } = require("node:crypto");
const { spawn, execFileSync } = require("node:child_process");
const { createRequire } = require("node:module");
const { setTimeout: delay } = require("node:timers/promises");

function childApp() {
  const { createRequire } = require("node:module");
  const fs = require("node:fs"), path = require("node:path");
  const at = createRequire(path.join(process.env.PROOF_APP_ROOT, "server.js"));
  const intake = process.env.PROOF_MSG_LOG;
  const offset = Number(process.env.PROOF_CLOCK_MS || "0"), now = Date.now.bind(Date);
  if (offset > 0) Date.now = () => now() + offset;
  const mail = at("nodemailer");
  const stream = intake ? mail.createTransport({ streamTransport: true, buffer: true }) : null;
  // 実データの復元では送信設定なし、合成DBではメモリー上のMIME生成のみ。
  mail.createTransport = () => {
    if (!stream) throw new Error("SMTP is disabled for archive verification");
    return { async sendMail(message) {
      const recipient = typeof message.to === "string" ? message.to : message.to?.address;
      if (!["applicant@example.invalid", "office@example.invalid"].includes(recipient) ||
          message.cc || message.bcc || message.envelope || !message.subject.includes("合成 復元訓練"))
        throw new Error("not a synthetic mail");
      const representation = await stream.sendMail(message);
      const pdfs = (message.attachments || []).length;
      if (!Buffer.isBuffer(representation.message) || pdfs !== 2) throw new Error("test MIME missing PDFs");
      // SQLiteとは別に記録し、DBを戻しても受信側にすでにあるメールが残るようにする。
      fs.appendFileSync(intake, JSON.stringify({ id: representation.messageId, to: recipient, pdfs }) + "\n", { mode: 0o600 });
      return { accepted: [recipient], rejected: [], messageId: representation.messageId };
    } };
  };
  const { app, __test__ } = at("./server");
  const server = app.listen(process.env.PROOF_SOCKET);
  server.on("error", () => process.exit(2));
  if (intake) process.on("message", async ({ id }) => {
    try {
      await __test__.deliverEntryMail();
      await __test__.deliverEntryChangeMail();
      process.send({ id, ok: true });
    } catch (_) { process.send({ id, ok: false }); }
  });
}

function request(socketPath, route, { body, headers, cookie, method } = {}) {
  const json = body != null && !Buffer.isBuffer(body);
  if (json) body = Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: route, method: method || (body ? "POST" : "GET"),
      headers: { Host: "localhost", Origin: "http://localhost", ...(json ? { "Content-Type": "application/json" } : {}),
        ...(body ? { "Content-Length": body.length } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers } }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("error", reject);
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks).toString()),
            cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] });
        } catch (error) { reject(error); }
      });
    });
    req.setTimeout(40_000, () => req.destroy(new Error("isolated HTTP timeout")));
    req.on("error", reject);
    req.end(body);
  });
}
async function until(read, label, timeout = 40_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await delay(80);
  }
  throw new Error(label);
}

function makeHarness(appRoot) {
  const folder = fs.realpathSync(process.cwd());
  const admin = randomUUID(), owner = randomUUID();
  const guard = { "X-Admin-Key": admin, "X-Owner-Key": owner };
  const slots = new Set();
  let sequence = 0;
  async function launch(dbName, { capture = false, advance = 0 } = {}) {
    assert.match(dbName, /^[a-z-]+\.db$/);
    const socket = "probe-" + ++sequence + ".sock";
    const dbPath = path.join(folder, dbName);
    assert.ok(path.dirname(dbPath) === folder && !fs.lstatSync(dbPath, { throwIfNoEntry: false })?.isSymbolicLink());
    const child = spawn(process.execPath, ["-e", "(" + childApp.toString() + ")()"], { cwd: folder, env: {
      PATH: process.env.PATH, HOME: folder, TMPDIR: folder, PROOF_APP_ROOT: appRoot, PROOF_SOCKET: socket,
      DB_PATH: dbPath, SNAPSHOT_DIR: path.join(folder, "safety"),
      NODE_ENV: "test", KTTA_APP_MODE: "entry", ADMIN_KEY: admin, OWNER_KEY: owner,
      ...(capture ? { PROOF_MSG_LOG: path.join(folder, "inbox.ndjson"), PROOF_CLOCK_MS: String(advance),
        SMTP_USER: "synthetic", SMTP_PASS: "synthetic", SMTP_FROM: "proof@example.invalid",
        ADMIN_EMAIL: "office@example.invalid", MAIL_BULK_DAILY_MAX: "100" } : {}),
    }, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    let exited = false;
    const done = new Promise(resolve => {
      child.once("exit", (code, signal) => { exited = true; resolve({ code, signal }); });
      child.once("error", () => { exited = true; resolve({ code: 2 }); });
    });
    const api = (route, opts = {}) => request(socket, route, { ...opts, headers: { ...guard, ...opts.headers } });
    const stop = async () => {
      if (!exited) child.kill("SIGTERM");
      await done;
      slots.delete(stop);
      fs.rmSync(socket, { force: true });
    };
    slots.add(stop);
    await until(async () => {
      if (exited) throw new Error("test app terminated at startup");
      try { return (await api("/api/health")).data.ok === true; }
      catch (_) { return false; }
    }, "test app did not become ready");
    const drain = async () => {
      assert.ok(capture);
      const id = randomUUID();
      await new Promise((resolve, reject) => {
        const cleanup = () => { clearTimeout(timer); child.off("message", found); };
        const found = event => {
          if (event.id !== id) return;
          cleanup();
          if (!event.ok) reject(new Error("delivery runner returned an error"));
          else resolve();
        };
        const timer = setTimeout(() => { cleanup(); reject(new Error("delivery runner timeout")); }, 40_000);
        child.on("message", found);
        child.send({ id });
      });
    };
    return { api, done, stop, drain, dbPath };
  }
  async function upload(app, archive, filename) {
    const form = new FormData();
    form.append("file", new Blob([archive]), filename);
    const payload = new Request("http://localhost/", { method: "POST", body: form });
    const response = await app.api("/api/owner/restore-upload", {
      body: Buffer.from(await payload.arrayBuffer()), headers: { "Content-Type": payload.headers.get("content-type") },
    });
    assert.equal(response.status, 200, "restore upload endpoint");
    assert.ok(response.data.ok && response.data.restart_required && response.data.safety_snapshot, "expected safe replacement and restart");
    assert.equal((await app.done).code, 0, "old process must exit after restore");
    await app.stop();
    return response.data;
  }
  return { launch, upload, close: async () => { for (const stop of slots) await stop(); } };
}

async function isolated(appRoot, base, work) {
  const cwd = process.cwd();
  const temporary = fs.mkdtempSync(path.join(base, "ktta-dr-"));
  try {
    process.chdir(temporary);
    const kit = makeHarness(appRoot);
    try { return await work(kit); } finally { await kit.close(); }
  } finally { process.chdir(cwd); fs.rmSync(temporary, { recursive: true, force: true }); }
}

const queries = {
  entry_submissions: "SELECT * FROM entry_submissions ORDER BY id",
  linked_entrants: "SELECT * FROM entrants WHERE submission_id IS NOT NULL AND submission_id <> '' ORDER BY id",
  submission_tokens: "SELECT * FROM submission_tokens ORDER BY token_hash",
  entry_receipts: "SELECT * FROM entry_receipts ORDER BY tournament_id, op_id",
  entry_edit_receipts: "SELECT * FROM entry_edit_receipts ORDER BY submission_id, actor, request_id",
  entry_changes: "SELECT * FROM entry_changes ORDER BY id",
  entry_mail_jobs: "SELECT * FROM entry_mail_jobs ORDER BY submission_id, recipient",
  entry_change_mail_jobs: "SELECT * FROM entry_change_mail_jobs ORDER BY id",
  bulk_mail_quota: "SELECT * FROM bulk_mail_quota ORDER BY id",
};

function inspect(Database, file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const integrity = db.pragma("integrity_check", { simple: true });
    const foreignKeyViolations = db.pragma("foreign_key_check").length;
    const tables = {};
    for (const [key, sql] of Object.entries(queries)) {
      const records = db.prepare(sql).all();
      tables[key] = { n: records.length, digest: createHash("sha256").update(JSON.stringify(records)).digest("hex") };
    }
    const pending = db.prepare("SELECT state, COUNT(*) n FROM entry_mail_jobs GROUP BY state ORDER BY state").all();
    const changes = db.prepare("SELECT state, COUNT(*) n FROM entry_change_mail_jobs GROUP BY state ORDER BY state").all();
    const sample = db.prepare("SELECT id, tournament_id FROM entry_submissions ORDER BY id LIMIT 10").all();
    const hold = db.prepare("SELECT v FROM app_kv WHERE k='mail_bulk_restore_hold_until'").get();
    return { integrity, foreignKeyViolations, tables, pending, changes, sample, hold: Number(hold?.v || 0) };
  } finally { db.close(); }
}

async function checkArchive(root, archive, filename, kit) {
  assert.ok(archive.length <= 32 * 1024 * 1024, "archive outside drill limit");
  const database = createRequire(path.join(root, "server.js"))("better-sqlite3");
  fs.writeFileSync("reference.db", zlib.gunzipSync(archive, { maxOutputLength: 128 * 1024 * 1024 }), { flag: "wx", mode: 0o600 });
  const reference = inspect(database, "reference.db");
  assert.equal(reference.integrity, "ok");
  const empty = await kit.launch("restore.db");
  const restored = await kit.upload(empty, archive, filename);
  const installed = inspect(database, "restore.db");
  assert.deepEqual(installed.tables, reference.tables, "the archive's rows were not restored exactly");
  assert.equal(installed.foreignKeyViolations, reference.foreignKeyViolations);
  assert.equal(installed.integrity, "ok");
  const live = await kit.launch("restore.db");
  for (const row of reference.sample) {
    const res = await live.api("/api/tournaments/" + encodeURIComponent(row.tournament_id) + "/desk?submission_id=" + encodeURIComponent(row.id));
    assert.equal(res.status, 200, "restored ledger read");
    assert.ok(res.data.row?.submission_id === row.id, "restored submission ID did not match");
  }
  const afterBoot = inspect(database, "restore.db");
  assert.deepEqual(afterBoot.tables, reference.tables, "boot changed archive records");
  assert.ok(afterBoot.hold > Date.now() + 23 * 60 * 60_000, "mail hold was not established");
  return {
    restoreRestarted: restored.restart_required, safetyBackup: Boolean(restored.safety_snapshot), healthy: true,
    counts: Object.fromEntries(Object.entries(afterBoot.tables).map(([key, result]) => [key, result.n])),
    exactRowsCompared: true, integrity: afterBoot.integrity, foreignKeysBefore: reference.foreignKeyViolations,
    foreignKeysAfter: afterBoot.foreignKeyViolations, sampleLedgerRead: reference.sample.length,
    mailJobs: afterBoot.pending, changeMailJobs: afterBoot.changes, mailHoldEstablished: true,
  };
}

async function remoteMain() {
  const root = "/opt/ktta";
  assert.notEqual(process.getuid?.(), 0, "verify as the service account, not root");
  const objects = "r2:ktta-backups/db";
  await isolated(root, os.tmpdir(), async kit => {
    const cli = (args) => execFileSync("rclone", ["--contimeout", "10s", "--timeout", "25s", "--retries", "1", ...args],
      { timeout: 45_000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const items = JSON.parse(cli(["lsjson", objects, "--files-only", "--no-mimetype"]));
    const selection = items.filter(x => /^ktta-\d{8}-\d{6}\.db\.gz$/.test(x.Name))
      .sort((a, b) => a.Name.localeCompare(b.Name)).at(-1);
    assert.ok(selection && selection.Size > 0 && selection.Size < 32 * 1024 * 1024, "no usable latest R2 archive");
    cli(["copyto", objects + "/" + selection.Name, "download.db.gz"]);
    fs.chmodSync("download.db.gz", 0o600);
    const bytes = fs.readFileSync("download.db.gz");
    assert.equal(bytes.length, selection.Size);
    const result = await checkArchive(root, bytes, selection.Name, kit);
    console.log("DR_PROOF " + JSON.stringify({ source: selection.Name, objectUpdatedAt: selection.ModTime,
      bytes: bytes.length, integrityComparedToR2: true, ...result, externalMailSent: 0 }));
  });
}
if (process.argv[2] === "r2") remoteMain().catch(error => {
  // 実データも接続設定も出力せず、失敗位置と種類だけ残す。
  console.error("DR_ERROR " + JSON.stringify({ code: error.code || error.name,
    at: error.stack?.split("\n").find(line => /at (checkArchive|async checkArchive|remoteMain|async remoteMain|Object.upload|async Object.upload|until|async until)/.test(line))?.trim() }));
  process.exitCode = 1;
});
module.exports = { isolated, checkArchive, until };
