const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const Database = require("better-sqlite3");

process.env.DB_PATH = ":memory:";
process.env.KTTA_APP_MODE = "entry";
process.env.ADMIN_KEY = "synthetic-only";
process.env.SMTP_USER = "";
process.env.SMTP_PASS = "";
delete process.env.SHEETS_BACKUP_URL;
let raw;
const prepare = Database.prototype.prepare;
Database.prototype.prepare = function (...args) {
  raw ||= this;
  return prepare.apply(this, args);
};
let db;
try { db = require("../db"); } finally { Database.prototype.prepare = prepare; }
const { app } = require("../server");

const singles = "合成シングルス", doubles = "合成ダブルス", team = "合成団体戦";
const ids = () => randomBytes(16).toString("hex");
const name = n => "合成 " + String.fromCharCode(0x4e00 + n);
const player = n => ({ event: singles, type: "singles", name: name(n), team: "合成クラブ", furigana: "ごうせい せんしゅ" });
const form = entries => ({
  team_name: "合成クラブ", contact_name: "合成 担当", contact_tel: "000-0000-0000",
  contact_email: "fictional@example.invalid", entries,
});
const group = count => ({ event: team, type: "team", team_name: "合成チーム", members: Array.from({ length: count }, (_, i) => name(200 + i)) });
function tournament() {
  const t = db.createTournament({ name: "合成申込", date: "2099-05-04" });
  db.updateEntrySettings(t.id, { entries_open: true, event_config: [
    { name: singles, type: "singles", fee: 500 },
    { name: doubles, type: "doubles", fee: 900 },
    { name: team, type: "team", fee: 100, fee_unit: "person", per_team: 30 },
  ] });
  return t;
}
function fixture(entries = [player(0)]) {
  const t = tournament();
  const created = db.createTeamEntry(t.id, form(entries), ids(), { queue_mail: true });
  assert.equal(created.ok, true, created.error);
  return { t, sid: created.submission_id, token: created.applicant_token };
}

let server, base;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  base = "http://127.0.0.1:" + server.address().port;
  // 保存時に外部台帳の控えを作成する。外部送信は行わない。
  db.configureEntryDelivery({ sheet_enabled: true });
});
after(() => new Promise(resolve => server.close(resolve)));

async function session(f, actor) {
  const headers = { Origin: base, "Content-Type": "application/json" };
  const admin = actor === "admin";
  if (admin) headers["X-Admin-Key"] = process.env.ADMIN_KEY;
  else {
    const r = await fetch(base + "/api/auth/applicant/session", {
      method: "POST", headers, body: JSON.stringify({ token: f.token, tournament_id: f.t.id }),
    });
    assert.equal(r.status, 200);
    headers.Cookie = r.headers.get("Set-Cookie").split(";")[0];
  }
  const path = admin ? "/api/submissions/" + f.sid : "/api/applicant/submission";
  const view = admin ? path + "/edit-view" : "/api/applicant/edit-view";
  return {
    async view() { return (await fetch(base + view, { headers })).json(); },
    async send(body, suffix = "") {
      const r = await fetch(base + path + suffix, { headers, method: admin && !suffix ? "PUT" : "POST", body: JSON.stringify(body) });
      return { status: r.status, body: await r.json(), cache: r.headers.get("Cache-Control") };
    },
  };
}
function snapshot(sid) {
  const tables = ["entrants", "entry_changes", "entry_change_mail_jobs", "entry_mail_jobs", "sheet_backup_log"];
  return {
    original: raw.prepare("SELECT * FROM entry_submissions WHERE id=?").get(sid),
    rows: tables.map(table => raw.prepare(`SELECT * FROM ${table} WHERE submission_id=? ORDER BY rowid`).all(sid)),
  };
}

for (const actor of ["applicant", "admin"]) {
  test(actor + ": 21件を追加し、最後のペアと金額まで保存する", async () => {
    const f = fixture(), edit = await session(f, actor);
    const pair = { event: doubles, name1: name(31), name2: name(32), team1: "合成一組", team2: "合成二組",
      furigana1: "ごうせい こう", furigana2: "ごうせい おつ" };
    const body = { add: [...Array.from({ length: 20 }, (_, i) => player(i + 1)), pair] };
    const r = await edit.send(body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changes.length, 21);
    assert.equal(r.body.view.entries.length, 22);
    assert.equal(db.getSubmissionById(f.sid).total_amount, 11_400);
    const stored = db.getEntrants(f.t.id).find(e => e.event === doubles);
    assert.deepEqual([stored.name, stored.partner_name, stored.partner_team, stored.partner_furigana],
      [pair.name1, pair.name2, pair.team2, pair.furigana2]);
  });

  test(actor + ": 101件の全取消を途中で止めず、参考徴収額も0円にする", async () => {
    const f = fixture(Array.from({ length: 100 }, (_, i) => player(i))), edit = await session(f, actor);
    assert.equal((await edit.send({ add: [player(100)] })).status, 200);
    const entries = (await edit.view()).entries.map(e => ({ entrant_id: e.entry_id, cancel: true }));
    assert.equal(entries.length, 101);
    const r = await edit.send({ entries });
    assert.equal(r.body.changes?.length, 101);
    assert.equal(r.body.view.counts.live, 0);
    assert.equal(r.body.view.counts.cancelled, 101);
    assert.equal(db.getSubmissionById(f.sid).total_amount, 0);
  });

  test(actor + ": 上限を超える団体メンバーまたは一部重複があれば連絡先を含め全件不変", async () => {
    const f = fixture([player(0), group(30)]), edit = await session(f, actor);
    const list = (await edit.view()).entries;
    const entrant_id = list.find(e => e.event === team).entry_id;
    const before = snapshot(f.sid);
    for (const changes of [
      { entries: [{ entrant_id, members: group(31).members }] },
      { add: [{ ...group(31), team_name: "合成別チーム" }] },
      { add: [player(1), player(0)] },
      { entries: [{ entrant_id: list[0].entry_id, cancel: true }, {}] },
    ]) {
      const r = await edit.send({ ...changes, contact: { contact_name: "合成 変更担当" } });
      assert.equal(r.status, 400);
      assert.equal(r.body.ok, undefined);
      assert.deepEqual(snapshot(f.sid), before);
    }
  });
}

test("同じ修正は1回だけ確定し、照会は書き込まず、別内容や古い画面で上書きしない", async () => {
  const f = fixture(), applicant = await session(f, "applicant"), admin = await session(f, "admin");
  const request_id = ids(), revision = (await applicant.view()).revision;
  const body = { request_id, revision, submission_id: f.sid, add: [player(1)] };
  const init = snapshot(f.sid);
  const missing = await applicant.send(body, "/receipt");
  assert.equal(missing.status, 200);
  assert.equal(missing.body.edit_state, "not_found");
  assert.deepEqual(snapshot(f.sid), init);
  const done = await applicant.send(body);
  assert.equal(done.status, 200);
  assert.equal(done.body.edit_state, "saved");
  assert.equal(done.body.request_id, request_id);
  const committed = snapshot(f.sid);
  assert.notDeepEqual(committed, init);
  for (const suffix of ["/receipt", ""]) {
    const replay = await applicant.send(body, suffix);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.edit_state, "saved");
    assert.equal(replay.body.recovered, true);
    assert.equal(replay.body.notification.id, done.body.notification.id);
    assert.equal(replay.body.view.counts.live, 2);
    assert.match(replay.cache, /no-store/);
    assert.deepEqual(snapshot(f.sid), committed);
  }
  assert.equal((await admin.send(body, "/receipt")).body.edit_state, "not_found");
  const other = fixture(), another = await session(other, "applicant");
  const otherBefore = snapshot(other.sid);
  assert.equal((await another.send(body)).status, 409);
  assert.equal((await another.send(body, "/receipt")).status, 409);
  assert.equal((await another.send({ ...body, submission_id: other.sid }, "/receipt")).body.edit_state, "not_found");
  assert.deepEqual(snapshot(other.sid), otherBefore);
  assert.equal((await applicant.send({ ...body, add: [player(2)] })).status, 409);
  assert.equal((await applicant.send({ ...body, request_id: ids(), add: [player(3)] })).status, 409);
  assert.deepEqual(snapshot(f.sid), committed);
});

for (const table of ["entry_changes", "entry_change_mail_jobs", "sheet_backup_log", "entry_edit_receipts"]) {
  test(table + "の記録だけが失敗しても申込・明細・料金・配送予定を変更しない", () => {
    const f = fixture(), before = snapshot(f.sid);
    raw.exec(`CREATE TRIGGER reject_edit_record BEFORE INSERT ON ${table}
      BEGIN SELECT RAISE(ABORT,'synthetic-edit-record-failure'); END`);
    try {
      assert.throws(() => db.editSubmission(f.sid, { add: [player(1)] },
        { actor: "admin", notifyOffice: "enabled", requestId: ids() }), /synthetic-edit-record-failure/);
      assert.deepEqual(snapshot(f.sid), before);
    } finally { raw.exec("DROP TRIGGER reject_edit_record"); }
  });
}

test("設定上限のない団体でも保存可能な人数を越える新規申込は一部だけ保存しない", () => {
  const t = tournament();
  db.updateEntrySettings(t.id, { entries_open: true, event_config: [{ name: team, type: "team", fee: 100, fee_unit: "person" }] });
  const r = db.createTeamEntry(t.id, form([group(31)]), ids(), { enforce: true, explicit_additions: true, queue_mail: true });
  assert.match(r.error || "", /30人/);
  assert.deepEqual(db.getEntrants(t.id), []);
});

test("DBの確認結果が異常のとき監視に503を返す", async () => {
  assert.equal((await fetch(base + "/api/health")).status, 200);
  const checkDatabase = db.checkDatabase;
  db.checkDatabase = () => false;
  try {
    const r = await fetch(base + "/api/health");
    assert.equal(r.status, 503);
    assert.equal((await r.json()).ok, false);
  } finally { db.checkDatabase = checkDatabase; }
});

test("DBを閉じて再起動しても、保存済みの修正と配送予定を読め、同じ修正を二重に保存しない", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-edit-receipt-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const env = { ...process.env, DB_PATH: path.join(dir, "fixture.db"), SNAPSHOT_DIR: path.join(dir, "snapshots") };
  const execute = script => {
    const executed = spawnSync(process.execPath, ["-e", script], { cwd: path.join(__dirname, ".."), env, encoding: "utf8" });
    assert.equal(executed.status, 0, executed.stderr);
    return JSON.parse(executed.stdout.trim().split("\n").at(-1));
  };
  const patch = { add: [player(1)] }, requestId = ids();
  const created = execute(`
    const db=require("./db");
    const t=db.createTournament({name:"合成の再起動",date:"2099-05-04"});
    db.updateEntrySettings(t.id,{entries_open:true,event_config:[{name:${JSON.stringify(singles)},type:"singles",fee:500}]});
    const start=db.createTeamEntry(t.id,${JSON.stringify(form([player(0)]))},"synthetic-entry", {queue_mail:true});
    const result=db.editSubmission(start.submission_id,${JSON.stringify(patch)},{
      actor:"admin",notifyOffice:"enabled",requestId:${JSON.stringify(requestId)},revision:""
    });
    console.log(JSON.stringify({id:start.submission_id,group:result.group,status:db.entryChangeMailStatus(start.submission_id,result.group)}));
  `);
  assert.ok(created.group);
  const restored = execute(`
    const db=require("./db");
    const id=${JSON.stringify(created.id)};
    const patch=${JSON.stringify(patch)}, opts={actor:"admin",notifyOffice:"enabled",requestId:${JSON.stringify(requestId)},revision:""};
    const receipt=db.editSubmission(id,patch,{...opts,lookupOnly:true}), replay=db.editSubmission(id,patch,opts);
    const current=db.getSubmissionById(id);
    console.log(JSON.stringify({receipt,replay, live:current.entries.length, amount:current.total_amount,
      status:db.entryChangeMailStatus(id,replay.group)}));
  `);
  assert.equal(restored.receipt.recovered, true);
  assert.equal(restored.replay.group, created.group);
  assert.equal(restored.live, 2);
  assert.equal(restored.amount, 1000);
  assert.deepEqual(restored.status, created.status);
});
