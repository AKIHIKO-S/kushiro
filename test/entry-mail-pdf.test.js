// 申込控えと個人別徴収額のPDFを検証する。金額・名簿・添付ファイル名の根拠を確かめる。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { buildEntryMailAttachments } = require("../lib/entry-mail-pdf");

const issuedAt = new Date("2026-12-08T16:02:03Z");
function fixture() {
  const entries = [
    { type: "singles", event: "合成男子単", name: "試験 甲", team: "架空東クラブ", furigana: "しけん こう",
      division: "student", division_label: "中学の部", status: "confirmed", fee: 701, player_id: "INTERNAL-ID-ONE",
      extra_json: { grade: "中2", birth_date: "2080-04-19", answers: { lunch: true, count: 0, ignored: "非選択回答" } } },
    { type: "mixed", event: "合成混合複", name1: "試験 甲", name2: "試験 乙", team1: "架空東クラブ", team2: "架空西クラブ",
      furigana1: "しけん こう", furigana2: "しけん おつ", division_label: "一般の部", status: "confirmed", fee: 1001,
      player_id1: "INTERNAL-ID-ONE", player_id2: "INTERNAL-ID-TWO",
      extra_json: { players: [{ grade: "中2", answers: { lunch: false } }, { grade: "高1", answers: { lunch: true } }] } },
    { type: "team", event: "合成団体", team_name: "架空団体", members: ["試験 丙", "試験 丁", "試験 戊"],
      status: "confirmed", fee: 1000, members_detail: [
        { name: "試験 丙", team: "架空南クラブ", furigana: "しけん へい", grade: "小6", answers: { lunch: true }, player_id: "INTERNAL-ID-THREE" },
        { name: "試験 丁", furigana: "しけん てい", grade: "高2" },
        { name: "試験 戊", furigana: "しけん ぼ", grade: "一般" },
      ] },
  ];
  return {
    tournament: { id: "synthetic-tournament", name: "架空検証大会", date: "2026-12-20", venue: "架空体育館", event_config: [{ name: "合成男子単", fee: 99999 }] },
    formData: { team_name: "架空申込団体", contact_name: "試験 連絡担当", contact_email: "synthetic@example.invalid", contact_tel: "000-0000-0000",
      supervisor: "試験 引率", advisor: "試験 顧問", coach: "試験 指導", extra: { travel: "貸切バス", token: "ANSWER-SECRET", birth_date: "2081-05-21" }, note: "合成通信欄末尾" },
    fields: { submission: [{ key: "travel", label: "交通手段" }, { key: "token", label: "秘密" }, { key: "birth_date", label: "生年月日" }],
      player: [{ key: "lunch", label: "昼食希望" }, { key: "count", label: "同伴数" }, { key: "object", label: "構造化回答" }] },
    result: { submission_id: 4321, created_entries: entries, document_entries: entries, total_amount: 3302,
      updated_at: "2026-12-09 00:59:58", options: [{ label: "合成弁当", qty: 2, unit: "個", amount: 600 }], applicant_token: "SECRET-TOKEN-DO-NOT-PRINT" },
    issuedAt,
  };
}

async function extract(attachment) {
  assert.equal(attachment.contentType, "application/pdf");
  assert.ok(Buffer.isBuffer(attachment.content));
  assert.equal(attachment.content.subarray(0, 5).toString(), "%PDF-");
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data: new Uint8Array(attachment.content), useSystemFonts: false });
  try {
    const pdf = await task.promise;
    const pages = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const { items } = await page.getTextContent();
      pages.push({ items, text: items.map(item => item.str).join(""), width: page.view[2], height: page.view[3] });
    }
    return { pages, text: pages.map(page => page.text).join("") };
  } finally {
    await task.destroy();
  }
}

test("2つのPDFをJST日付名で返し、保存済み申込詳細と参考徴収額を含む", async () => {
  const opts = fixture();
  opts.formData.extra.mobile = "印刷対象外の連絡先";
  opts.fields.submission.push({key:"mobile",label:"緊急連絡先"});
  const before = structuredClone(opts);
  const attachments = await buildEntryMailAttachments(opts);
  assert.equal(attachments.length, 2);
  assert.deepEqual(attachments.map(a => a.filename), [
    "申込控え2026年12月20日架空検証大会_20261209_010203.pdf",
    "個人別参加費明細（参考）2026年12月20日架空検証大会_20261209_010203.pdf",
  ]);
  const [receipt, fees] = await Promise.all(attachments.map(extract));
  for (const word of ["架空検証大会", "架空体育館", "受付台帳ID: 4321", "2026/12/09 01:02:03 JST", "2026/12/09 00:59:58 JST", "最新保存状態", "釧路卓球協会", "取扱注意", "第1版", "Powered by KTTA Platform"]) {
    assert.ok(receipt.text.includes(word), word);
    assert.ok(fees.text.includes(word), word);
  }
  for (const word of ["試験 甲", "試験 乙", "試験 丙", "試験 丁", "試験 戊", "架空西クラブ", "架空南クラブ", "しけん おつ", "しけん ぼ", "中2", "高1", "小6", "中学の部", "受付済", "昼食希望: はい", "昼食希望: いいえ", "同伴数: 0", "交通手段: 貸切バス", "合成通信欄末尾", "試験 引率", "試験 顧問", "試験 指導"]) {
    assert.ok(receipt.text.includes(word), word);
  }
  for (const word of ["参考", "領収書", "入金記録", "個人別の内訳", "ダブルスの分け方", "1,202円", "500円", "334円", "333円", "600円", "3,302円", "合成弁当"]) assert.ok(fees.text.includes(word), word);
  for (const doc of [receipt, fees]) {
    for (const value of [opts.formData.contact_email,opts.formData.contact_tel,opts.formData.extra.mobile]) assert.ok(!doc.text.includes(value));
    for (const secret of ["2080-04-19", "2081-05-21", "INTERNAL-ID", "SECRET-TOKEN", "ANSWER-SECRET", "非選択回答", "99,999円"]) assert.ok(!doc.text.includes(secret), secret);
  }
  assert.ok(!fees.text.includes("synthetic@example.invalid"), "集金用PDFから連絡先を除く");
  assert.deepEqual(opts, before, "入力を変更しない");
});

test("document_entriesを優先し取消・保留・却下を残すが徴収額に配分しない", async () => {
  const opts = fixture();
  const active = opts.result.created_entries[0];
  opts.result.created_entries = [active];
  opts.result.document_entries = [active, ...["cancelled", "pending", "rejected"].map((status, i) => ({
    type: "singles", event: `保存状態種目${i}`, name: `非徴収選手${i}`, status, fee: 9876,
  }))];
  opts.result.total_amount = 701;
  opts.result.options = [];
  opts.kind = "edit";
  opts.result.edition = 3;
  const [receipt, fees] = await Promise.all((await buildEntryMailAttachments(opts)).map(extract));
  for (const doc of [receipt, fees]) assert.ok(doc.pages.every(p => p.text.includes("第3版（変更後）")));
  for (const word of ["取消", "承認待ち", "却下", "非徴収選手0", "非徴収選手1", "非徴収選手2", "9,876円", "変更後"]) assert.ok(receipt.text.includes(word), word);
  for (const name of ["非徴収選手0", "非徴収選手1", "非徴収選手2"]) assert.ok(!fees.text.includes(name), name);
  assert.ok(fees.text.includes("701円"));
});

test("全取消と申込0件で2添付を生成し、古い参加費を請求しない", async () => {
  for (const empty of [false, true]) {
    const opts = fixture();
    opts.result.document_entries = empty ? [] : opts.result.created_entries.map(e => ({ ...e, status: "cancelled" }));
    opts.result.created_entries = [];
    opts.result.total_amount = 0;
    opts.result.options = [];
    const [receipt, fees] = await Promise.all((await buildEntryMailAttachments(opts)).map(extract));
    assert.ok(receipt.text.includes(empty ? "申込明細はありません" : "取消"));
    assert.ok(fees.text.includes("徴収対象の申込はありません"));
    assert.ok(fees.text.includes("0円"));
    assert.ok(!fees.text.includes("701円"));
    assert.ok(!fees.text.includes("1,001円"));
  }
});

test("document_entries未提供の旧呼出し、片方未定ペア、空の団体を扱う", async () => {
  const opts = fixture();
  delete opts.result.document_entries;
  delete opts.result.updated_at;
  opts.result.created_entries = [
    { type: "doubles", event: "合成ペア希望", name1: "合成片方", team1: "架空クラブ", fee: 701 },
    { type: "team", event: "合成名簿未定", team_name: "架空団体", members: [], fee: 1000 },
  ];
  opts.result.total_amount = 1701;
  opts.result.options = [];
  const [receipt, fees] = await Promise.all((await buildEntryMailAttachments(opts)).map(extract));
  assert.ok(receipt.text.includes("合成片方"));
  assert.ok(receipt.text.includes("未定"));
  assert.ok(fees.text.includes("1,000円"), "配分できない費用はその他に残す");
  assert.ok(fees.text.includes("1,701円"));
});

test("単打1件・複1件の3選手と連絡先・回答・通信欄を各PDF1ページで一覧できる", async () => {
  const opts = fixture();
  const single = opts.result.created_entries[0];
  const pair = { ...opts.result.created_entries[1], name1: "試験 別選手" };
  opts.result.created_entries = [single, pair];
  opts.result.document_entries = [single, pair];
  opts.result.total_amount = 2302;
  const docs = await Promise.all((await buildEntryMailAttachments(opts)).map(extract));
  for (const doc of docs) {
    assert.equal(doc.pages.length, 1);
    assert.ok(doc.text.includes("2,302円"));
    assert.ok(doc.text.includes("試験 別選手"));
  }
  assert.ok(docs[0].text.includes("合成通信欄末尾"));
});

test("参考徴収額はcreated_entries中に非受付済が紛れても配分しない", async () => {
  const opts = fixture();
  opts.result.created_entries.push(...["pending", "rejected", "cancelled"].map(status => ({
    type: "singles", name: `非対象${status}`, event: "対象外種目", status, fee: 9999,
  })));
  const fees = await extract((await buildEntryMailAttachments(opts))[1]);
  assert.ok(!fees.text.includes("非対象"));
  assert.ok(!fees.text.includes("9,999円"));
});

test("長文・多数選手は切れずに改ページし、各ページに見出し・ID・頁数を繰り返す", async () => {
  const opts = fixture();
  opts.formData.note = `${"長文検証あいうえお。".repeat(350)}通信欄最終印`;
  opts.formData.extra.travel = `${"BUS_WITHOUT_SPACES_".repeat(90)}ANSWER_END`;
  opts.result.created_entries = Array.from({ length: 65 }, (_, i) => ({
    type: "team", event: `合成種目${i}`, team_name: `架空チーム${i}`, status: "confirmed", fee: 1001,
    members: Array.from({ length: 6 }, (_, j) => `合成選手${i}番${j}号`),
    members_detail: Array.from({ length: 6 }, (_, j) => ({ furigana: `けんしょう${i}の${j}`, grade: "高3", answers: { lunch: true } })),
  }));
  opts.result.document_entries = opts.result.created_entries;
  opts.result.total_amount = 65 * 1001 + 600;
  const docs = await Promise.all((await buildEntryMailAttachments(opts)).map(extract));
  for (const doc of docs) {
    assert.ok(doc.pages.length > 5);
    assert.ok(doc.text.includes("合成選手64番5号"), "最終選手が存在");
    for (const [i, page] of doc.pages.entries()) {
      assert.ok(page.text.includes("受付台帳ID: 4321"));
      assert.ok(page.text.includes(`${i + 1} / ${doc.pages.length} ページ`));
      assert.ok(/項目\s*内容|種目|選手|申込回答|氏名|費用の内訳|申込合計との照合/.test(page.text), "表見出しを繰り返す: " + page.text.slice(0, 350));
      if (page.text.includes("通信欄")) assert.ok(page.items.some(item => /^[長文検証あいうえお。]+/.test(item.str)), "通信欄の見出しだけを前ページに残さない");
      for (const item of page.items.filter(item => item.str.trim())) {
        const x = item.transform[4], y = item.transform[5];
        assert.ok(x >= 35 && x + item.width <= page.width - 34, `横はみ出し: ${item.str}`);
        assert.ok(y >= 25 && y <= page.height - 25, `縦はみ出し: ${item.str}`);
      }
    }
  }
  assert.ok(docs[0].text.includes("通信欄最終印"));
  assert.ok(docs[0].text.includes("ANSWER_END"));
  const note = docs[0].pages.flatMap(page => page.items).map(item => item.str)
    .filter(value => /^[長文検証あいうえお。]+(?:通信欄最終印)?$/.test(value)).join("");
  assert.equal(note, opts.formData.note, "改ページの見出し・フッターを除いた長文全体が一致する");
  for (const entry of opts.result.created_entries) for (const name of entry.members) {
    assert.ok(docs[0].text.includes(name), `申込控えの選手欠落: ${name}`);
    assert.ok(docs[1].text.includes(name), `参考徴収額の選手欠落: ${name}`);
  }
});

test("生成中にファイル・一時ディレクトリへ書き込まない", async t => {
  const forbidden = () => { throw new Error("PDF生成中のファイル書込みは禁止"); };
  for (const name of ["writeFile", "writeFileSync", "appendFile", "appendFileSync", "createWriteStream", "mkdir", "mkdirSync", "mkdtemp", "mkdtempSync", "rename", "renameSync", "copyFile", "copyFileSync"]) t.mock.method(fs, name, forbidden);
  for (const name of ["writeFile", "appendFile", "mkdir", "mkdtemp", "rename", "copyFile"]) t.mock.method(fs.promises, name, forbidden);
  for (const [api, method] of [[fs, "open"], [fs, "openSync"], [fs.promises, "open"]]) {
    const original = api[method];
    t.mock.method(api, method, function(file, flags, ...args) {
      assert.ok(typeof flags === "string" ? !/[wa+]/.test(flags) : !(flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)), "書込みモードのopenは禁止");
      return original.call(this, file, flags, ...args);
    });
  }
  const attachments = await buildEntryMailAttachments(fixture());
  assert.equal(attachments.length, 2);
  assert.ok(attachments.every(a => Buffer.isBuffer(a.content)));
});
