// 送信後に応答が消えたとき、本人だけが同じ申込番号と保存内容を確認できるかを検証する。
const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), { spawnSync } = require("node:child_process");
process.env.DB_PATH = ":memory:";
process.env.KTTA_APP_MODE = "entry";
process.env.ADMIN_KEY = "synthetic-recovery-test";
process.env.SMTP_USER = "";
process.env.SMTP_PASS = "";
process.env.TURNSTILE_SECRET = "synthetic-only";
const nativeFetch = global.fetch;
let verifications = 0;
let verifyFixture = null;
global.fetch = async (url, init) => {
  if (String(url).startsWith("https://challenges.cloudflare.com/turnstile/")) {
    verifications++;
    const token = new URLSearchParams(init.body).get("response");
    return Response.json(verifyFixture ? await verifyFixture(token) : { success: token === "fresh" });
  }
  return nativeFetch(url, init);
};
const Database = require("better-sqlite3"), prepare = Database.prototype.prepare;
let raw, db;
Database.prototype.prepare = function(...args) { raw ||= this; return prepare.apply(this, args); };
try { db = require("../db"); } finally { Database.prototype.prepare = prepare; }
const { app } = require("../server");
after(() => { global.fetch = nativeFetch; });
function fixture() {
  const t = db.createTournament({ name: "合成受付確認", date: "2099-05-04" });
  db.updateEntrySettings(t.id, { entries_open: 1, event_config: [{ name: "男子シングルス", type: "singles", fee: 700 }] });
  return t;
}
function form() {
  return { team_name: "合成クラブ", contact_name: "合成 担当", contact_email: "fixture@example.invalid", contact_tel: "000-0000-0000",
    cf_turnstile_token: "fresh", receipt_key: crypto.randomBytes(32).toString("hex"), entries: [{ event: "男子シングルス", name: "合成 選手", team: "合成クラブ", fee: 1 }] };
}
test("保存済みの受付を本人用キーで確認し、使用済み認証でも番号と保存内容を復旧する", async t => {
  const server = app.listen(0, "127.0.0.1"); await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port, tournament = fixture(), body = form(), op = crypto.randomUUID();
  const url = base + `/api/public/tournaments/${tournament.id}/submit-team-entry`;
  async function post(value = body, query = "", id = op) {
    const response = await nativeFetch(url + query, { method: "POST", headers: { "Content-Type": "application/json", Origin: base, "X-Op-Id": id }, body: JSON.stringify(value) });
    return { status: response.status, data: await response.json(), cache: response.headers.get("Cache-Control") };
  }
  const before = await post(body, "?review=receipt");
  assert.deepEqual(before.data, { receipt_state: "not_found" }); assert.equal(verifications, 0);
  const accepted = await post(); assert.equal(accepted.status, 201); assert.equal(accepted.data.entry_count, 1);
  assert.equal(accepted.data.total_amount, 700); assert.ok(accepted.data.applicant_token); assert.equal(verifications, 1);
  const query = await post({ ...body, cf_turnstile_token: "used" }, "?review=receipt");
  assert.equal(query.status, 200); assert.equal(query.data.receipt_state, "accepted");
  assert.equal(query.data.applicant_token, accepted.data.applicant_token); assert.equal(query.data.total_amount, 700);
  assert.equal(query.data.created_entries.length, 1); assert.equal(query.cache, "no-store"); assert.equal(verifications, 1);
  const replay = await post({ ...body, cf_turnstile_token: "used" });
  assert.equal(replay.status, 201); assert.equal(replay.data.applicant_token, accepted.data.applicant_token);
  assert.equal(db.getEntryDesk(tournament.id).totals.submissions, 1); assert.equal(verifications, 1);
  const wrong = await post({ ...body, receipt_key: "f".repeat(64) }, "?review=receipt");
  assert.equal(wrong.status, 403); assert.equal(wrong.data.applicant_token, undefined); assert.equal(wrong.data.created_entries, undefined);
  const changed = await post({ ...body, contact_name: "別の合成担当" }, "?review=receipt");
  assert.equal(changed.status, 409); assert.equal(changed.data.applicant_token, undefined);
  const missing = await post({ ...body, receipt_key: undefined }, "?review=receipt"); assert.equal(missing.status, 400);
  const other = fixture();
  assert.equal(db.getPublicEntryReceipt(other.id, db.publicEntryOperationId(other.id, op), body.receipt_key, db.entryReceiptDigest(body)), null);
});

test("受付結果と原本は同時保存され、期限後・個人情報削除後の確認を拒否する", () => {
  const t = fixture(), body = form(), opId = db.publicEntryOperationId(t.id, crypto.randomUUID());
  const digest = db.entryReceiptDigest(body);
  const result = db.createTeamEntry(t.id, body, opId, { receipt: { key: body.receipt_key, digest }, queue_mail: true });
  assert.ok(result.ok); assert.equal(db.getPublicEntryReceipt(t.id, opId, body.receipt_key, digest).submission_id, result.submission_id);
  const now = Date.now;
  try { Date.now = () => now() + 24 * 60 * 60_000 + 100; assert.equal(db.getPublicEntryReceipt(t.id, opId, body.receipt_key, digest).status, 410); }
  finally { Date.now = now; }
  db.deleteSubmissionPII(result.submission_id);
  assert.ok(!db.getPublicEntryReceipt(t.id, opId, body.receipt_key, digest)?.applicant_token);
  assert.equal(db.getPublicEntryReceipt(t.id, opId, body.receipt_key, digest).status, 410);
});

test("同じ認証の並行送信は後発にも保存済みの同じ番号を返し、受付停止後も照合できる", { timeout: 5000 }, async t => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = "http://127.0.0.1:" + server.address().port, tournament = fixture();
  const body = form(), op = crypto.randomUUID();
  const endpoint = base + "/api/public/tournaments/" + tournament.id + "/submit-team-entry";
  let unblock, secondArrived;
  const gate = new Promise(resolve => { unblock = resolve; });
  const verifyingSecond = new Promise(resolve => { secondArrived = resolve; });
  let attempts = 0;
  verifyFixture = async () => {
    if (++attempts === 1) {
      await verifyingSecond;
      return { success: true };
    }
    secondArrived();
    await gate;
    return { success: false, "error-codes": ["timeout-or-duplicate"] };
  };
  t.after(async () => {
    secondArrived(); unblock(); verifyFixture = null;
    await new Promise(resolve => server.close(resolve));
  });
  const post = (query = "") => nativeFetch(endpoint + query, { method: "POST",
    headers: { "Content-Type": "application/json", "X-Op-Id": op }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000) });
  const a = post(), b = post();
  const first = await Promise.race([a,b]);
  unblock();
  assert.equal(first.status, 201);
  const receipt = await first.json();
  assert.equal(attempts, 2);
  for (const response of await Promise.all([a,b])) {
    assert.equal(response.status, 201);
    if (!response.bodyUsed) assert.equal((await response.json()).applicant_token, receipt.applicant_token);
  }
  assert.equal(db.getEntryDesk(tournament.id).totals.submissions, 1);
  db.updateEntrySettings(tournament.id, { entries_open: 0 });
  const stopped = await nativeFetch(base + "/entry/" + tournament.id);
  assert.equal(stopped.status, 404);
  assert.equal(stopped.headers.get("Cache-Control"), "no-store");
  const page = await stopped.text();
  assert.match(page, /送信済みの受付結果を確認する/);
  assert.doesNotMatch(page, /合成受付確認|男子シングルス|id="entryForm"/);
  const recovered = await post("?review=receipt");
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).applicant_token, receipt.applicant_token);
  assert.equal(db.getEntryDesk(tournament.id).totals.submissions, 1);
});

test("受付内容の識別は項目順と認証の更新に左右されず、選手変更は区別する", () => {
  assert.equal(db.entryReceiptDigest({ a: { x: 1, y: 2 }, cf_turnstile_token: "old" }), db.entryReceiptDigest({ cf_turnstile_token: "new", a: { y: 2, x: 1 } }));
  assert.notEqual(db.entryReceiptDigest({ entries: [{ name: "合成 甲" }] }), db.entryReceiptDigest({ entries: [{ name: "合成 乙" }] }));
});

test("確認控えの保存だけが失敗しても、申込・出場枠・番号・通知待ちを全て戻す", () => {
  const t = fixture(), body = form();
  const tables = ["entry_receipts", "entry_submissions", "entrants", "submission_tokens", "entry_mail_jobs"];
  const counts = () => tables.map(name => raw.prepare(`SELECT count(*) n FROM ${name}`).get().n);
  const before = counts();
  raw.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON entry_receipts BEGIN SELECT RAISE(ABORT,'synthetic-receipt-failure'); END");
  try {
    assert.throws(() => db.createTeamEntry(t.id, body, "synthetic-atomic-receipt", { receipt: { key: body.receipt_key, digest: db.entryReceiptDigest(body) }, queue_mail: true }), /synthetic-receipt-failure/);
    assert.deepEqual(counts(), before);
  } finally { raw.exec("DROP TRIGGER fail_receipt"); }
});

test("別プロセスの再起動後も同じ申込番号を復旧し、二重保存しない", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-receipt-restart-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const body = form(), opId = "synthetic-restart", key = body.receipt_key;
  const env = { ...process.env, DB_PATH: path.join(dir, "fixture.db"), SNAPSHOT_DIR: path.join(dir, "snapshots"), SMTP_USER: "", SMTP_PASS: "" };
  const run = script => {
    const result = spawnSync(process.execPath, ["-e", script], { cwd: path.join(__dirname, ".."), env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout.trim().split("\n").at(-1));
  };
  const created = run(`const db=require('./db'); const body=${JSON.stringify(body)}; const digest=db.entryReceiptDigest(body); console.log(JSON.stringify(db.createTeamEntry(db.createTournament({id:'unused',name:'合成再起動',date:'2099-05-04'}).id,body,${JSON.stringify(opId)},{allow_closed:true,receipt:{key:body.receipt_key,digest}})));`);
  assert.ok(created.ok, created.error);
  const restored = run(`const db=require('./db'); const t=db.getTournaments().find(t=>t.name==='合成再起動'); const body=${JSON.stringify(body)}; const receipt=db.getPublicEntryReceipt(t.id,${JSON.stringify(opId)},${JSON.stringify(key)},db.entryReceiptDigest(body)); console.log(JSON.stringify({receipt,rows:db.getEntrants(t.id).length}));`);
  assert.equal(restored.receipt.applicant_token, created.applicant_token);
  assert.equal(restored.rows, 1);
});
