const { test } = require("node:test");
const assert = require("node:assert/strict");
const nodemailer = require("nodemailer");
const pdf = require("../lib/entry-mail-pdf");
const buildAttachments = pdf.buildEntryMailAttachments;
const DAY = 86_400_000;
const START = 1_800_000_000_000;

// 実DBはmain側との統合で検査する。予約は同期で確保し、未完了予約も消費に含める。
function persistentStore() {
  const rows = new Map();
  let sequence = 0;
  return {
    rows,
    reserve(limit, now) {
      for (const [id, row] of rows) if (row.at <= now - DAY) rows.delete(id);
      if (rows.size >= limit) return { ok: false, retry_at: Math.min(...[...rows.values()].map(r => r.at)) + DAY };
      const id = ++sequence;
      rows.set(id, { at: now, accepted: false });
      return { ok: true, id };
    },
    finish(id, accepted, now) {
      assert.ok(rows.has(id), "予約IDをそのまま渡す");
      if (accepted) rows.set(id, { at: now, accepted: true });
      else rows.delete(id);
    },
  };
}

function fixture(t, { limit = "150", production = false, enabled = true, admin = "office@example.invalid", realPdf = false } = {}) {
  const saved = { ...process.env };
  Object.assign(process.env, {
    NODE_ENV: production ? "production" : "test", MAIL_BULK_DAILY_MAX: limit,
    SMTP_USER: enabled ? "sender@example.invalid" : "", SMTP_PASS: enabled ? "synthetic-only" : "",
    ADMIN_EMAIL: admin,
  });
  t.after(() => { process.env = saved; });
  let now = START;
  t.mock.method(Date, "now", () => now);
  const messages = [];
  let deliver = async m => ({ accepted: [typeof m.to === "string" ? m.to : m.to.address], rejected: [], messageId: "synthetic" });
  t.mock.method(nodemailer, "createTransport", () => ({ sendMail(m) { messages.push(m); return deliver(m); } }));
  let generate = realPdf ? buildAttachments : async () => [{ content: Buffer.from("%PDF-synthetic"), contentType: "application/pdf" }];
  t.mock.method(pdf, "buildEntryMailAttachments", (...args) => generate(...args));
  const reload = () => { delete require.cache[require.resolve("../mailer")]; return require("../mailer"); };
  const mailer = reload();
  return { mailer, reload, messages, advance: ms => { now += ms; }, deliver: fn => { deliver = fn; }, generate: fn => { generate = fn; } };
}

function entryOpts() {
  return {
    tournament: { id: "synthetic", name: "架空大会", event_config: [] },
    formData: { contact_email: "club@example.invalid", entries: [] },
    result: { created_entries: [], entry_count: 0, total_amount: 0 },
    recipient: "applicant", numbers: [{ token: "synthetic" }], to: "club@example.invalid", link: "https://example.invalid",
  };
}
const notice = mailer => mailer.sendOperatorRegistrationNotice({ name: "合成担当", email: "club@example.invalid" });
const waiting = retry_at => ({ ok: false, deferred: true, retry_at, code: "mail_quota_wait" });

test("メモリfallbackでも上限は通常失敗でなく回復日時付き待機になる", async t => {
  const f = fixture(t, { limit: "2" });
  assert.equal((await notice(f.mailer)).ok, true);
  assert.equal((await notice(f.mailer)).ok, true);
  assert.deepEqual(await notice(f.mailer), waiting(START + DAY));
  assert.equal(f.messages.length, 2);
  f.advance(DAY);
  assert.equal((await notice(f.mailer)).ok, true);
});

test("150宛先を超える通知は待機し、24時間境界で回復する", async t => {
  const f = fixture(t);
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  for (let i = 0; i < 150; i++) assert.equal((await notice(f.mailer)).ok, true);
  assert.deepEqual(await notice(f.mailer), waiting(START + DAY));
  assert.equal(f.messages.length, 150);
  f.advance(DAY - 1);
  assert.deepEqual(await notice(f.mailer), waiting(START + DAY));
  f.advance(1);
  assert.equal((await notice(f.mailer)).ok, true);
});

test("同じstoreを使う別mailerインスタンスと再起動でも予約上限を共有する", async t => {
  const f = fixture(t, { limit: "2" });
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  const second = f.reload();
  second.configureBulkQuota(store);
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => notice(i % 2 ? second : f.mailer)));
  assert.equal(results.filter(r => r.ok).length, 2);
  assert.equal(results.filter(r => r.deferred).length, 10);
  assert.equal(f.messages.length, 2);
  const restarted = f.reload();
  restarted.configureBulkQuota(store);
  assert.deepEqual(await notice(restarted), waiting(START + DAY));
  f.advance(DAY);
  assert.equal((await notice(restarted)).ok, true);
});

test("crash相当の未完了予約も24時間は保持する", async t => {
  const f = fixture(t, { limit: "1" });
  const store = persistentStore();
  store.reserve(1, START);
  f.mailer.configureBulkQuota(store);
  assert.deepEqual(await notice(f.mailer), waiting(START + DAY));
  assert.equal(f.messages.length, 0);
  f.advance(DAY);
  assert.equal((await notice(f.mailer)).ok, true);
});

test("全bulk関数が同じ型付き待機を捕捉し、認証メールは枠を使わない", async t => {
  const f = fixture(t);
  let reserves = 0;
  f.mailer.configureBulkQuota({ reserve() { reserves++; return { ok: false, retry_at: START + DAY }; }, finish() { assert.fail("未予約"); } });
  const opts = entryOpts();
  for (const send of [
    () => f.mailer.sendConfirmationEmail(opts), () => f.mailer.sendAdminNotification(opts),
    () => f.mailer.sendEntryChangeNotification(opts), () => notice(f.mailer),
    () => f.mailer.sendApplicantRecovery(opts),
  ]) assert.deepEqual(await send(), waiting(START + DAY));
  assert.equal(reserves, 5);
  assert.equal(f.messages.length, 0);
  await f.mailer.sendOperatorLoginCode("operator@example.invalid", "123456");
  await f.mailer.sendOperatorInvite("operator@example.invalid", "https://example.invalid");
  await f.mailer.sendOperatorReset("operator@example.invalid", "https://example.invalid");
  assert.equal(reserves, 5);
  assert.equal(f.messages.length, 3);
});

test("SMTPの同期例外と非同期失敗は枠を返し、元のエラーコードを保持する", async t => {
  const f = fixture(t, { limit: "1" });
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  for (const send of [() => notice(f.mailer), () => f.mailer.sendConfirmationEmail(entryOpts()),
    () => f.mailer.sendAdminNotification(entryOpts()), () => f.mailer.sendEntryChangeNotification(entryOpts())]) {
    for (const sync of [true, false]) {
      f.deliver(() => { const e = Object.assign(new Error("合成SMTP失敗"), { code: "EAUTH" }); if (sync) throw e; return Promise.reject(e); });
      const result = await send();
      assert.equal(result.ok, false);
      assert.equal(result.code, "EAUTH");
      assert.equal(result.error, undefined);
      assert.equal(result.deferred, undefined);
      assert.equal(store.rows.size, 0);
    }
  }
  assert.equal(await f.mailer.sendApplicantRecovery(entryOpts()), false);
  assert.equal(store.rows.size, 0);
});

test("PDF失敗はSMTPを呼ばず枠を残さない", async t => {
  const f = fixture(t, { limit: "1" });
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  f.generate(async () => { throw Object.assign(new Error("合成PDF失敗"), { code: "PDF_SYNTHETIC" }); });
  for (const send of [f.mailer.sendConfirmationEmail, f.mailer.sendAdminNotification, f.mailer.sendEntryChangeNotification]) {
    const result = await send(entryOpts());
    assert.equal(result.ok, false);
    assert.equal(result.code, "PDF_SYNTHETIC");
  }
  assert.equal(f.messages.length, 0);
  assert.equal(store.rows.size, 0);
});

test("複数toは宛先数で予約し、部分拒否は失敗だがSMTP受付済み分だけ枠を保持する", async t => {
  const f = fixture(t, { limit: "2", admin: '"合成, 担当" <one@example.invalid>, two@example.invalid' });
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  f.deliver(async () => ({ accepted: ["one@example.invalid"], rejected: ["two@example.invalid"], messageId: "partial" }));
  assert.equal((await f.mailer.sendAdminNotification(entryOpts())).ok, false);
  assert.equal(store.rows.size, 1);
  assert.equal([...store.rows.values()][0].accepted, true);
  // 次の2宛先を全部予約できない場合、途中の予約も返してSMTPには渡さない。
  assert.deepEqual(await f.mailer.sendAdminNotification(entryOpts()), waiting(START + 60_000));
  assert.equal(f.messages.length, 1);
  assert.equal(store.rows.size, 1);
});

test("全拒否・accepted無しを成功にせず、changeはSMTP accepted契約を保持する", async t => {
  const f = fixture(t, { limit: "1" });
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  for (const info of [{ accepted: [], rejected: ["club@example.invalid"] }]) {
    f.deliver(async () => info);
    assert.equal((await f.mailer.sendConfirmationEmail(entryOpts())).ok, false);
    assert.equal(store.rows.size, 0);
  }
  f.deliver(async () => ({ accepted: ["club@example.invalid"], rejected: [], messageId: "smtp-only" }));
  const result = await f.mailer.sendEntryChangeNotification(entryOpts());
  assert.deepEqual(result.accepted, ["club@example.invalid"]);
  assert.deepEqual(result.rejected, []);
  assert.equal(result.messageId, "smtp-only");
  assert.equal(result.ok, true);
  assert.equal(store.rows.size, 1);
});

test("reserve障害は短期待機とし、障害本文を返さずSMTPを呼ばない", async t => {
  const f = fixture(t);
  f.mailer.configureBulkQuota({ async reserve() { throw new Error("非公開store障害"); }, finish() { assert.fail(); } });
  const result = await f.mailer.sendConfirmationEmail(entryOpts());
  assert.deepEqual(result, waiting(START + 60_000));
  assert.equal(f.messages.length, 0);
});

test("finish障害でも受付済みを失敗・再送にせず予約を保守的に残す", async t => {
  const f = fixture(t, { limit: "1" });
  const store = persistentStore();
  store.finish = () => { throw new Error("非公開finish障害"); };
  f.mailer.configureBulkQuota(store);
  assert.equal((await notice(f.mailer)).ok, true);
  assert.equal(store.rows.size, 1);
  assert.deepEqual(await notice(f.mailer), waiting(START + DAY));
  assert.equal(f.messages.length, 1);
});

test("production未configureはfailclosedだがSMTP無効のskipと認証メールは維持する", async t => {
  const f = fixture(t, { production: true });
  assert.deepEqual(await notice(f.mailer), waiting(START + 60_000));
  assert.equal(f.messages.length, 0);
  await f.mailer.sendOperatorLoginCode("operator@example.invalid", "123456");
  assert.equal(f.messages.length, 1);
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  assert.equal((await notice(f.mailer)).ok, true);
});

test("SMTP無効時にはstoreを参照せずskipする", async t => {
  const f = fixture(t, { production: true, enabled: false });
  f.mailer.configureBulkQuota({ reserve() { assert.fail("SMTP無効"); }, finish() { assert.fail(); } });
  assert.equal((await f.mailer.sendConfirmationEmail(entryOpts())).skipped, true);
  assert.equal((await f.mailer.sendAdminNotification(entryOpts())).skipped, true);
  assert.ok((await f.mailer.sendEntryChangeNotification(entryOpts())).skipped);
  assert.equal((await notice(f.mailer)).skipped, true);
  assert.equal(await f.mailer.sendApplicantRecovery(entryOpts()), false);
  assert.equal(f.messages.length, 0);
});

test("非ASCIIドメインのSMTP正規化でも受付済み枠を誤って解放しない", async t => {
  const f = fixture(t, { limit: "1", admin: "office@例え.テスト" });
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  f.deliver(async () => ({ accepted: ["office@xn--r8jz45g.xn--zckzah"], rejected: [] }));
  assert.equal((await notice(f.mailer)).ok, true);
  assert.equal(store.rows.size, 1);
  assert.deepEqual(await notice(f.mailer), waiting(START + DAY));
});

test("同時刻のメモリ予約で一方のSMTP失敗が成功側の枠を返さない", async t => {
  const f = fixture(t, { limit: "2" });
  let reject;
  f.deliver(() => new Promise((_, r) => { reject = r; }));
  const failed = notice(f.mailer);
  await new Promise(resolve => setImmediate(resolve));
  f.deliver(async () => ({ accepted: ["office@example.invalid"], rejected: [] }));
  assert.equal((await notice(f.mailer)).ok, true);
  reject(Object.assign(new Error("合成失敗"), { code: "EAUTH" }));
  assert.equal((await failed).ok, false);
  assert.equal((await notice(f.mailer)).ok, true);
  assert.deepEqual(await notice(f.mailer), waiting(START + DAY));
});

test("2宛先目のreserve障害でSMTPを止め、先に確保した予約を返す", async t => {
  const f = fixture(t, { admin: "one@example.invalid, two@example.invalid" });
  const store = persistentStore();
  const reserve = store.reserve;
  let count = 0;
  store.reserve = async (...args) => { if (++count === 2) throw new Error("合成store障害"); return reserve(...args); };
  f.mailer.configureBulkQuota(store);
  assert.deepEqual(await notice(f.mailer), waiting(START + 60_000));
  assert.equal(store.rows.size, 0);
  assert.equal(f.messages.length, 0);
});

test("枠を返すfinishが失敗しても不明予約を再利用せず待機する", async t => {
  const f = fixture(t, { limit: "1" });
  const store = persistentStore();
  store.finish = async () => { throw new Error("合成finish障害"); };
  f.mailer.configureBulkQuota(store);
  f.deliver(async () => { throw Object.assign(new Error("合成SMTP失敗"), { code: "EAUTH" }); });
  assert.equal((await notice(f.mailer)).code, "EAUTH");
  assert.equal(store.rows.size, 1);
  assert.deepEqual(await notice(f.mailer), waiting(START + DAY));
  assert.equal(f.messages.length, 1);
});

test("非同期storeでも同時送信は150宛先までに制限する", async t => {
  const f = fixture(t);
  const store = persistentStore();
  const reserve = store.reserve;
  const finish = store.finish;
  store.reserve = async (limit, now) => { await new Promise(resolve => setImmediate(resolve)); return reserve(limit, now); };
  store.finish = async (...args) => { await new Promise(resolve => setImmediate(resolve)); return finish(...args); };
  f.mailer.configureBulkQuota(store);
  const results = await Promise.all(Array.from({ length: 160 }, () => notice(f.mailer)));
  assert.equal(results.filter(r => r.ok).length, 150);
  assert.equal(results.filter(r => r.deferred).length, 10);
  assert.equal(f.messages.length, 150);
  assert.equal(store.rows.size, 150);
});

test("SMTP受付が遅れてもfinishには完了時刻を渡し24時間の枠を保つ", async t => {
  const f = fixture(t, { limit: "1" });
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  f.deliver(async () => { f.advance(30_000); return { accepted: ["office@example.invalid"], rejected: [] }; });
  assert.equal((await notice(f.mailer)).ok, true);
  assert.deepEqual(await notice(f.mailer), waiting(START + 30_000 + DAY));
});

test("実PDFはファイル保存を禁止したままBufferでSMTPへ渡す", async t => {
  const f = fixture(t, { realPdf: true });
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  const fs = require("node:fs");
  const noWrite = () => { assert.fail("PDFをファイル保存してはいけない"); };
  for (const name of ["writeFile", "writeFileSync", "createWriteStream", "appendFile", "appendFileSync"])
    t.mock.method(fs, name, noWrite);
  for (const name of ["writeFile", "appendFile"]) t.mock.method(fs.promises, name, noWrite);
  for (const send of [f.mailer.sendConfirmationEmail, f.mailer.sendAdminNotification, f.mailer.sendEntryChangeNotification])
    assert.equal((await send(entryOpts())).ok, true);
  assert.equal(f.messages.length, 3);
  for (const message of f.messages) {
    assert.equal(message.attachments.length, 2);
    for (const attachment of message.attachments) {
      assert.ok(Buffer.isBuffer(attachment.content));
      assert.equal(attachment.content.subarray(0, 5).toString(), "%PDF-");
      assert.equal(attachment.path, undefined);
      assert.equal(attachment.href, undefined);
    }
  }
});

test("複数宛先の一部しかacceptedが返らない応答も成功にしない", async t => {
  const f = fixture(t, { admin: "one@example.invalid, two@example.invalid" });
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  f.deliver(async () => ({ accepted: ["one@example.invalid"] }));
  assert.equal((await notice(f.mailer)).ok, false);
  assert.equal(store.rows.size, 2);
  assert.equal((await f.mailer.sendAdminNotification(entryOpts())).ok, false);
  assert.equal(store.rows.size, 4);
});

test("送信先以外のacceptedは成功にせず、送信不明の予約を保持する", async t => {
  const f = fixture(t);
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  f.deliver(async () => ({ accepted: ["other@example.invalid"], rejected: [] }));
  assert.equal((await f.mailer.sendConfirmationEmail(entryOpts())).ok, false);
  assert.equal((await f.mailer.sendEntryChangeNotification(entryOpts())).ok, false);
  assert.equal(await f.mailer.sendApplicantRecovery(entryOpts()), false);
  assert.equal(store.rows.size, 3);
});

test("changeの部分拒否はfalseでも生のaccepted/rejectedを保持する", async t => {
  const f = fixture(t);
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  f.deliver(async () => ({ accepted: ["club@example.invalid"], rejected: ["other@example.invalid"], messageId: "partial" }));
  const result = await f.mailer.sendEntryChangeNotification(entryOpts());
  assert.equal(result.ok, false);
  assert.deepEqual(result.accepted, ["club@example.invalid"]);
  assert.deepEqual(result.rejected, ["other@example.invalid"]);
  assert.equal(store.rows.size, 1);
});

test("上限0でも未来の待機時刻を返し、SMTPを呼ばない", async t => {
  const f = fixture(t, { limit: "0" });
  assert.deepEqual(await notice(f.mailer), waiting(START + 60_000));
  assert.equal(f.messages.length, 0);
});

test("SMTPタイムアウト・ESOCKET・一般エラーは送信不明として予約を24時間残す", async t => {
  const f = fixture(t);
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  for (const code of ["ETIMEDOUT", "ESOCKET", "ECONNRESET", undefined]) {
    f.deliver(async () => { throw Object.assign(new Error("秘密のSMTP応答 club@example.invalid"), { code }); });
    const result = await f.mailer.sendConfirmationEmail(entryOpts());
    assert.equal(result.ok, false);
    assert.equal(result.error, undefined);
    assert.equal(result.code, code || "mail_send_failed");
  }
  assert.equal(store.rows.size, 4);
  assert.ok([...store.rows.values()].every(row => !row.accepted));
  const restart = f.reload();
  restart.configureBulkQuota(store);
  const reserve = store.reserve;
  store.reserve = (_, now) => reserve(4, now);
  assert.deepEqual(await notice(restart), waiting(START + DAY));
  f.advance(DAY);
  f.deliver(async () => ({ accepted: ["office@example.invalid"], rejected: [] }));
  assert.equal((await notice(restart)).ok, true);
});

test("認証・DNS失敗とSMTP明示拒否だけを確実未送信として解放する", async t => {
  const f = fixture(t, { limit: "1" });
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  for (const error of [
    { code: "EAUTH" }, { code: "EDNS" }, { code: "EENVELOPE", command: "API" },
    { code: "EMESSAGE", command: "DATA", responseCode: 554 },
    { code: "EENVELOPE", command: "MAIL FROM", responseCode: 450 },
    { code: "EENVELOPE", command: "RCPT TO", rejected: ["office@example.invalid"] },
  ]) {
    f.deliver(async () => { throw Object.assign(new Error("非公開SMTP本文"), error); });
    const result = await notice(f.mailer);
    assert.equal(result.ok, false);
    assert.equal(result.code, error.code);
    assert.equal(result.error, undefined);
    assert.equal(store.rows.size, 0);
  }
});

test("SMTP例外に部分rejectedがあればその宛先だけ解放し残りは送信不明とする", async t => {
  const f = fixture(t, { admin: "one@example.invalid, two@example.invalid" });
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  f.deliver(async () => { throw Object.assign(new Error("応答喪失"), { code: "ESOCKET", accepted: ["one@example.invalid"], rejected: ["two@example.invalid"] }); });
  assert.equal((await notice(f.mailer)).ok, false);
  assert.equal(store.rows.size, 1);
  assert.equal([...store.rows.values()][0].accepted, false, "RCPT段階のacceptedを最終受付とは断定しない");
});

test("SMTP成功応答でもaccepted/rejectedなしなら送信不明として予約を残す", async t => {
  const f = fixture(t, { limit: "1" });
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  f.deliver(async () => ({ messageId: "unknown" }));
  assert.equal((await notice(f.mailer)).ok, false);
  assert.equal(store.rows.size, 1);
  assert.deepEqual(await notice(f.mailer), waiting(START + DAY));
});

test("初回・変更通知はdeliveryIdからPIIなしの固定Message-IDを作る", async t => {
  const f = fixture(t);
  f.mailer.configureBulkQuota(persistentStore());
  const opts = entryOpts();
  const sends = [f.mailer.sendConfirmationEmail, f.mailer.sendAdminNotification, f.mailer.sendEntryChangeNotification];
  for (const [i, send] of sends.entries()) {
    const deliveryId = i === 2 ? "change:synthetic:applicant" : "entry:synthetic:" + (i ? "admin" : "applicant");
    await send({ ...opts, deliveryId });
    await send({ ...opts, deliveryId });
    const [first, retry] = f.messages.slice(-2);
    assert.match(first.messageId, /^<[a-f0-9]{64}@kushirotta\.jp>$/);
    assert.equal(first.messageId, retry.messageId);
    assert.doesNotMatch(first.messageId, /synthetic|applicant|admin|club/);
  }
  assert.notEqual(f.messages[0].messageId, f.messages[2].messageId);
  assert.notEqual(f.messages[0].messageId, f.messages[4].messageId);
  await f.mailer.sendConfirmationEmail(opts);
  assert.equal(f.messages.at(-1).messageId, undefined);
});

test("複数宛先の同時予約が競合して返却された場合は空いた枠を24時間待たせない", async t => {
  const f = fixture(t, { limit: "2", admin: "one@example.invalid, two@example.invalid" });
  const store = persistentStore();
  f.mailer.configureBulkQuota(store);
  const results = await Promise.all([notice(f.mailer), notice(f.mailer)]);
  assert.deepEqual(results, [waiting(START + 60_000), waiting(START + 60_000)]);
  assert.equal(store.rows.size, 0);
  assert.equal(f.messages.length, 0);
  f.advance(60_000);
  assert.equal((await notice(f.mailer)).ok, true);
  assert.equal(f.messages.length, 1);
  assert.equal(store.rows.size, 2);
});
