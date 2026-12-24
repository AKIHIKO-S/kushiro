// プロセスが止まってもメール復元の記録が残るかを、テスト用の子プロセスで確認する。
const assert = require("node:assert/strict");
const smtp = require("nodemailer");
const { messageId } = require("../../lib/entry-mail-recovery");

const failures = {};
const clock = Date.now;
Date.now = () => clock() + Number(process.env.TEST_MAIL_CLOCK || 0);
smtp.createTransport = () => ({ async sendMail(message) {
  const failure = failures[message.messageId];
  if (failure === "unsent") throw Object.assign(new Error("test refusal"), { command: "DATA", responseCode: 550 });
  const to = typeof message.to === "string" ? message.to : message.to.address;
  assert.match(to, /@example\.invalid$/);
  assert.equal(message.attachments?.length, 2);
  for (const { content } of message.attachments) assert.equal(content.subarray(0, 4).toString(), "%PDF");
  process.send({ delivery: { id: message.messageId, to } });
  if (failure === "unknown") throw Object.assign(new Error("test disconnect after acceptance"), { code: "ESOCKET" });
  return { accepted: [to], rejected: [] };
} });
const db = require("../../db");
const { app, __test__ } = require("../../server");

const handlers = {
  seed({ label, fail = {} }) {
    const event = "合成シングルス";
    const team = "合成 団体" + label;
    const tournament = db.createTournament({ name: "合成大会" + label, date: "2099-05-01" });
    db.updateEntrySettings(tournament.id, { entries_open: 1, event_config: [{ name: event, type: "singles", fee: 700 }] });
    const r = db.createTeamEntry(tournament.id, { team_name: team, contact_tel: "000-0000-0000",
      contact_email: "applicant@example.invalid", contact_name: "合成 担当",
      entries: [{ event, name: "合成 選手", furigana: "ごうせい せんしゅ", team }],
    }, "", { queue_mail: true });
    assert.ok(r.ok, r.error);
    const edit = db.editSubmission(r.submission_id, { contact: { contact_name: "合成 修正後" } },
      { actor: "applicant", notifyOffice: "enabled" });
    assert.ok(edit.ok, edit.error);
    const ids = {};
    for (const [kind, id] of [["entry", r.submission_id], ["change", edit.group]]) {
      for (const recipient of ["applicant", "admin"]) {
        const slot = kind + ":" + recipient;
        const msg = messageId(kind + ":" + id + ":" + recipient);
        ids[slot] = msg;
        if (fail[slot]) failures[msg] = fail[slot];
      }
    }
    return { tid: tournament.id, sid: r.submission_id, token: r.applicant_token, notice: edit.group, ids };
  },
  allow(ids) { for (const id of ids) delete failures[id]; },
  fail({ id, state }) { failures[id] = state; },
  async drain() {
    for (let batch = 0; batch < 3; batch++) {
      await __test__.deliverEntryMail();
      await __test__.deliverEntryChangeMail();
    }
  },
};
const server = app.listen(0, "127.0.0.1", () => process.send({ port: server.address().port }));
process.on("message", async ({ name, arg, seq }) => {
  try { process.send({ seq, data: await handlers[name](arg) }); }
  catch (error) { process.send({ seq, error: error.stack }); }
});
