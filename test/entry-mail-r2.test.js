// メール受理済みの記録を遠隔から復元する処理の検証。重複を取り込まず、古い記録で巻き戻さない。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { gzipSync } = require("node:zlib");
const Database = require("better-sqlite3");
const { backup, recover, decode, r2Storage } = require("../deploy/entry-mail-r2");
const { createJournal, journalPath, deliveryFingerprint } = require("../lib/entry-mail-recovery");

const fixtureKey = "entry:fixture-only:applicant";
const fingerprint = deliveryFingerprint(fixtureKey);
const capturedAt = 1797393600000;
const gzip = accepted => gzipSync(JSON.stringify({ version: 1, captured_at: capturedAt, accepted }));

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ktta-entry-mail-r2-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "entries.db");
}

test("R2からは受付済み情報だけを足し、同じ記録の再取得や古い記録で巻き戻さない", t => {
  const main = scratch(t);
  const local = createJournal(journalPath(main));
  t.after(() => local.close());
  assert.equal(local.verify(fixtureKey, "unsent"), true);
  assert.deepEqual(recover(main, { read: () => gzip([[fingerprint, capturedAt]]) }),
    { activity: "acceptance_imported", count: 1, captured_at: capturedAt });
  recover(main, { read: () => gzip([[fingerprint, capturedAt - 1]]) });
  assert.equal(fs.existsSync(main), false, "復旧処理は申込DBを開かない、生成もしない");
  assert.deepEqual(local.get(fixtureKey), { state: "sent", attempt: "", at: capturedAt });
  assert.equal(local.get("entry:fixture-unseen:admin"), undefined);
  assert.equal(local.verify(fixtureKey, "unsent"), false);
  assert.deepEqual(local.begin(fixtureKey, true), { stopped: true, state: "sent", at: capturedAt });
});

test("R2の欠落・破損・未受理行をエラーとし、復旧先に判定を追加しない", t => {
  const main = scratch(t);
  for (const bad of [null, Buffer.from("not gzip"), gzip([[fingerprint, capturedAt, "unsent"]]), gzip([[fingerprint, -1]])]) {
    assert.throws(() => recover(main, { read: () => bad }), /送信記録/);
    assert.equal(fs.existsSync(journalPath(main)), false);
  }
});

test("送信台帳導入前の受付済みは読み取りで退避し、未受理や別の宛先は含めない", t => {
  const main = scratch(t);
  const old = new Database(main);
  old.exec(`CREATE TABLE entry_mail_jobs (submission_id TEXT, recipient TEXT, state TEXT, sent_at INTEGER);
    INSERT INTO entry_mail_jobs VALUES ('fixture-only','applicant','sent',2100),('fixture-only','admin','failed',0);
    CREATE TABLE entry_change_mail_jobs (id TEXT, state TEXT, applicant_sent INTEGER, admin_sent INTEGER, applicant_sent_at INTEGER, admin_sent_at INTEGER);
    INSERT INTO entry_change_mail_jobs VALUES ('office-only','sent',0,0,0,0),('partial','pending',1,0,2300,0);`);
  old.close();
  const existingKey = deliveryFingerprint("change:previous-server:admin");
  let uploaded;
  const result = backup(main, {
    read: () => gzip([[existingKey, 1000]]),
    writeAndVerify: bytes => { uploaded = bytes; },
  }, capturedAt + 1);
  assert.equal(result.count, 4);
  assert.deepEqual(decode(uploaded).accepted, new Map([
    [fingerprint, 2100], [deliveryFingerprint("change:office-only:admin"), 0],
    [deliveryFingerprint("change:partial:applicant"), 2300], [existingKey, 1000],
  ]));
  assert.equal(fs.existsSync(journalPath(main)), false);
});

test("R2書き込み後の不一致や読み取り障害を成功にしない", () => {
  const bytes = gzip([[fingerprint, capturedAt]]);
  let writes = 0;
  let staged;
  const corrupt = r2Storage("r2:ktta-fixture/db/", ([verb, file]) => {
    if (verb === "copy") {
      writes++;
      staged = file;
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.deepEqual(fs.readFileSync(file), bytes);
      return Buffer.alloc(0);
    }
    if (verb === "cat") return Buffer.from("wrong");
    throw new Error("fixture");
  });
  assert.throws(() => corrupt.writeAndVerify(bytes), /一致を確認できません/);
  assert.equal(writes, 1);
  assert.equal(fs.existsSync(staged), false, "検証の成否にかかわらず私用の一時ファイルを残さない");
  assert.throws(() => backup("unused", r2Storage("r2:ktta-fixture/db/", () => { throw new Error("R2 unavailable"); })), /R2 unavailable/);
  assert.throws(() => r2Storage("other:ktta-fixture/db/"), /バックアップ先/);
});
