const path = require("node:path");
const PDFDocument = require("pdfkit");
const { participantFees } = require("./participant-fees");

const FONT = path.join(__dirname, "../assets/fonts/NotoSansCJKjp-Regular.otf");
const NAVY = "#14294a";
const INK = "#1b1d22";
const RULE = "#92969c";
const SIZE = 9;
const LINE = 13;
const PAD = 5;
const MARGIN = 36;
const STATUS = { confirmed: "受付済", pending: "承認待ち", cancelled: "取消", rejected: "却下" };
const TYPES = { singles: "シングルス", doubles: "ダブルス", mixed: "混合ダブルス", team: "団体" };
const DIVISIONS = { general: "一般", student: "中高校生" };
const text = value => String(value == null ? "" : value).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").replace(/\t/g, " ");
const yen = value => `${(Number(value) || 0).toLocaleString("ja-JP")}円`;
const status = entry => entry.cancelled ? "取消" : (STATUS[entry.status || "confirmed"] || text(entry.status));
const confirmed = entry => !entry.cancelled && (!entry.status || entry.status === "confirmed");

function jst(value) {
  if (!value) return "未提供";
  // DBのタイムゾーンなし保存日時は、サーバのlocaltime(JST)として扱う。
  const local = typeof value === "string" && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value);
  const date = value instanceof Date ? value : new Date(local ? `${value.replace(" ", "T")}+09:00` : value);
  if (!Number.isFinite(date.getTime())) return "未提供";
  return `${new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(date)} JST`;
}

function answerLines(answers, fields = []) {
  return fields.flatMap(({ key, label }) => {
    // 設定項目に紛れた場合も、生年月日・内部ID・能力トークンは印字しない。
    if (/birth|birthday|dob|生年月日|誕生日|player[_ -]?id|選手.?id|token|secret|申込番号/i.test(`${key} ${label}`.normalize("NFKC"))) return [];
    const value = answers && Object.hasOwn(answers, key) ? answers[key] : null;
    if (value == null || value === "" || !["string", "number", "boolean"].includes(typeof value)) return [];
    return [`${text(label)}: ${typeof value === "boolean" ? (value ? "はい" : "いいえ") : text(value)}`];
  });
}

function people(entry) {
  const extra = entry.extra_json || {};
  if (entry.type === "team") return (entry.members || []).map((name, i) => {
    const detail = entry.members_detail?.[i] || extra.members?.[i] || {};
    return { name, team: detail.team || entry.team_name, furigana: detail.furigana, extra: detail };
  });
  if (["doubles", "mixed"].includes(entry.type)) return [
    { name: entry.name1 || "未定", team: entry.team1 || entry.team, furigana: entry.furigana1, extra: extra.players?.[0] || {} },
    { name: entry.name2 || "未定", team: entry.team2 || entry.team1 || entry.team, furigana: entry.furigana2, extra: extra.players?.[1] || {} },
  ];
  return [{ name: entry.name || "未定", team: entry.team, furigana: entry.furigana, extra }];
}

function personText(person, fields) {
  const extra = person.extra;
  const details = [extra.grade && `学年・年齢: ${text(extra.grade)}`, extra.age && `年齢: ${text(extra.age)}`,
    (extra.division_label || extra.division) && `区分: ${text(extra.division_label || DIVISIONS[extra.division] || extra.division)}`].filter(Boolean);
  return [`${text(person.name)}（読み: ${text(person.furigana || extra.furigana) || "未登録"}）`, `所属: ${text(person.team) || "未登録"}`,
    details.join(" / "), answerLines(extra.answers, fields).join(" / ")].filter(Boolean).join("\n");
}

// 文字単位で折り返すため、空白なしの長い回答や欧文もセル外に出ない。
function wrap(doc, value, width, size = SIZE) {
  doc.fontSize(size);
  return text(value).split("\n").flatMap(paragraph => {
    const lines = [];
    let line = "";
    for (const char of paragraph) {
      if (line && doc.widthOfString(line + char) > width) { lines.push(line); line = ""; }
      line += char;
    }
    lines.push(line);
    return lines;
  });
}

function createLayout(doc, title, opts) {
  const width = doc.page.width - MARGIN * 2;
  const bottom = doc.page.height - 58;
  let y, pageTop;
  function line(value, x, top, size = SIZE, color = INK) {
    doc.fontSize(size).fillColor(color).text(text(value), x, top, { lineBreak: false });
  }
  function pageHeader() {
    line(title, MARGIN, 28, 16, NAVY);
    const meta = [`受付台帳ID: ${text(opts.result.submission_id) || "未提供"}    発行日時: ${jst(opts.issuedAt)}`,
      `最新保存日時: ${jst(opts.result.updated_at)} / 最新保存状態${opts.kind === "edit" ? "（変更後）" : ""}`];
    y = 56;
    for (const value of meta) for (const part of wrap(doc, value, width)) { line(part, MARGIN, y); y += LINE; }
    doc.moveTo(MARGIN, y + 5).lineTo(MARGIN + width, y + 5).strokeColor(NAVY).lineWidth(1).stroke();
    y += 18;
    pageTop = y;
  }
  function newPage() {
    doc.addPage();
    pageHeader();
  }
  function table(titleText, headings, fractions, rows) {
    const widths = fractions.map(fraction => width * fraction);
    function header() {
      doc.rect(MARGIN, y, width, 23).fill(NAVY);
      line(titleText, MARGIN + PAD, y + 4, 10, "#ffffff");
      y += 23;
      let x = MARGIN;
      headings.forEach((heading, i) => {
        doc.rect(x, y, widths[i], 26).fillAndStroke("#eaf0f6", RULE);
        line(heading, x + PAD, y + PAD, SIZE, NAVY);
        x += widths[i];
      });
      y += 26;
    }
    const firstLines = Math.max(1, ...widths.map((w, i) => wrap(doc, rows[0]?.[i], w - PAD * 2).length));
    const firstHeight = firstLines * LINE + PAD * 2;
    // 見出しだけを前ページに置かず、最初の行（巨大な行なら冒頭3行）と一緒に送る。
    const firstBlock = firstHeight <= bottom - pageTop - 49 ? firstHeight : LINE * 3 + PAD * 2;
    if (y + 49 + firstBlock > bottom) newPage();
    header();
    for (const row of rows) {
      const cells = widths.map((w, i) => wrap(doc, row[i], w - PAD * 2));
      const count = Math.max(...cells.map(cell => cell.length));
      // 通常の行はひとかたまりで送る。1ページより長い行だけ分割する。
      if (count * LINE + PAD * 2 > bottom - y && count * LINE + PAD * 2 <= bottom - pageTop - 49) { newPage(); header(); }
      let offset = 0;
      while (offset < count) {
        let available = Math.floor((bottom - y - PAD * 2) / LINE);
        if (available < 1) { newPage(); header(); available = Math.floor((bottom - y - PAD * 2) / LINE); }
        const take = Math.min(count - offset, available);
        const height = take * LINE + PAD * 2;
        let x = MARGIN;
        cells.forEach((cell, i) => {
          doc.rect(x, y, widths[i], height).lineWidth(0.5).strokeColor(RULE).stroke();
          const fragment = offset >= cell.length && i === 0 ? ["（続き）"] : cell.slice(offset, offset + take);
          fragment.forEach((value, j) => line(value, x + PAD, y + PAD + j * LINE));
          x += widths[i];
        });
        y += height;
        offset += take;
      }
    }
    y += 12;
  }
  function finish() {
    const pages = doc.bufferedPageRange();
    for (let i = 0; i < pages.count; i++) {
      doc.switchToPage(pages.start + i);
      doc.moveTo(MARGIN, doc.page.height - 45).lineTo(MARGIN + width, doc.page.height - 45).strokeColor(RULE).lineWidth(0.5).stroke();
      doc.fontSize(8).fillColor(INK).text(`${i + 1} / ${pages.count} ページ`, MARGIN, doc.page.height - 37, { width, align: "right", lineBreak: false });
    }
  }
  doc.on("pageAdded", () => doc.font("Japanese"));
  doc.font("Japanese");
  pageHeader();
  return { table, finish };
}

function information(layout, opts, receipt) {
  const { tournament: t, formData: f } = opts;
  const rows = [["大会", [t.name, [t.date, t.venue].filter(Boolean).join(" / ")].filter(Boolean).join("\n")]];
  if (receipt) {
    rows.push(["申込者", [f.team_name, f.contact_name && `連絡担当: ${text(f.contact_name)}`, f.contact_email, f.contact_tel && `電話: ${text(f.contact_tel)}`].filter(Boolean).join("\n")]);
    const staff = [["supervisor", "引率顧問"], ["advisor", "顧問"], ["coach", "コーチ"]].filter(([key]) => f[key]).map(([key, label]) => `${label}: ${text(f[key])}`);
    if (staff.length) rows.push(["引率・指導", staff.join(" / ")]);
    const answers = answerLines(f.extra, opts.fields?.submission);
    if (answers.length) rows.push(["申込回答", answers.join("\n")]);
  } else {
    rows.push(["申込団体", f.team_name]);
    rows.push(["用途", "この金額は徴収の参考です。領収書・請求書・入金記録ではありません。"],
      ["計算対象", "受付済の保存済参加費を種目ごとに均等配分し、1円の端数は名簿順です。取消・保留・却下は対象外です。"]);
  }
  layout.table("大会・申込情報", ["項目", "内容"], [0.22, 0.78], rows);
}

function receiptDocument(layout, opts) {
  const { result, fields } = opts;
  const entries = result.document_entries ?? result.created_entries ?? [];
  information(layout, opts, true);
  const rows = [];
  entries.forEach((entry, i) => {
    const players = people(entry);
    rows.push([[`${i + 1}. ${text(entry.event)}`,
      [TYPES[entry.type], entry.division_label || DIVISIONS[entry.division] || entry.division].filter(Boolean).join(" / "),
      `${status(entry)} / 保存済参加費: ${yen(entry.fee)}`, entry.type === "team" && entry.team_name].filter(Boolean).join("\n"),
    players.length ? players.map((person, index) => `選手 ${index + 1}: ${personText(person, fields?.player)}`).join("\n\n") : "名簿未定"]);
  });
  layout.table("申込明細（最新保存状態）", ["種目 / 状態・参加費", "選手・申込内容"], [0.32, 0.68], rows.length ? rows : [["申込明細", "申込明細はありません。"]]);
  const options = (result.options || []).map(o => [o.label, `${o.qty}${o.unit || ""}`, yen(o.amount)]);
  layout.table("オプション・保存済み合計", ["項目", "数量 / 内訳", "金額"], [0.5, 0.27, 0.23], [...options, ["申込合計", "徴収対象の保存額", yen(result.total_amount)]]);
  if (opts.formData.note) layout.table("通信欄", ["項目", "内容"], [0.22, 0.78], [["通信欄", opts.formData.note]]);
}

function feeDocument(layout, opts) {
  const { result } = opts;
  const entries = (result.created_entries || []).filter(confirmed);
  const total = Number(result.total_amount) || 0;
  const collection = participantFees(entries, total);
  information(layout, opts, false);
  const shares = entries.map(entry => {
    const allocation = participantFees([entry], Number(entry.fee) || 0);
    return [[entry.event, entry.division_label || DIVISIONS[entry.division] || entry.division,
      `${status(entry)} / 保存済参加費: ${yen(entry.fee)}`].filter(Boolean).join("\n"),
    allocation.rows.length ? allocation.rows.map(p => `${p.name}${p.team ? `（${p.team}）` : ""} / 配分: ${yen(p.amount)}`).join("\n") : "名簿未定（未配分）"];
  });
  layout.table("種目別参加費・選手配分（参考）", ["種目 / 状態・参加費", "選手 / 所属・配分額"], [0.36, 0.64], shares.length ? shares : [["徴収対象の申込はありません。", yen(0)]]);
  layout.table("選手別合計（参考）", ["選手", "所属", "参考徴収額"], [0.4, 0.37, 0.23],
    collection.rows.length ? collection.rows.map(p => [p.name, p.team, yen(p.amount)]) : [["選手への配分なし", "", yen(0)]]);
  const options = result.options || [];
  const optionTotal = options.reduce((sum, o) => sum + (Number(o.amount) || 0), 0);
  const summary = [["選手配分合計", "", yen(collection.rows.reduce((sum, p) => sum + p.amount, 0))],
    ...options.map(o => [o.label, `${o.qty}${o.unit || ""}`, yen(o.amount)])];
  if (collection.other !== optionTotal) summary.push(["その他（名簿未定など）", "未配分額", yen(collection.other - optionTotal)]);
  summary.push(["参考徴収総計", "保存済み合計", yen(total)]);
  layout.table("オプション・参考徴収総計", ["項目", "数量 / 内訳", "金額"], [0.5, 0.27, 0.23], summary);
}

function buildPdf(title, opts, render) {
  return new Promise((resolve, reject) => {
    // フッターは本文領域の外に置くが、PDFKitの自動改ページ境界内に収める。
    const doc = new PDFDocument({ size: "A4", margins: { top: MARGIN, left: MARGIN, right: MARGIN, bottom: 20 }, bufferPages: true,
      info: { Title: title, Author: "KTTA Platform", CreationDate: opts.issuedAt, ModDate: opts.issuedAt } });
    const chunks = [];
    doc.on("data", chunk => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    try {
      doc.registerFont("Japanese", FONT);
      const layout = createLayout(doc, title, opts);
      render(layout, opts);
      layout.finish();
      doc.end();
    } catch (error) {
      doc.destroy();
      reject(error);
    }
  });
}

// 最新保存結果を渡す。送信側で宛先の本人確認と送信可否を判定する。
async function buildEntryMailAttachments(opts) {
  const input = { ...opts, issuedAt: opts.issuedAt || new Date() };
  const date = jst(input.issuedAt).slice(0, 10).replaceAll("/", "");
  const [receipt, fees] = await Promise.all([buildPdf("申込控え", input, receiptDocument), buildPdf("参考徴収額", input, feeDocument)]);
  return [{ filename: `${date}_申込控え.pdf`, content: receipt, contentType: "application/pdf" },
    { filename: `${date}_参考徴収額.pdf`, content: fees, contentType: "application/pdf" }];
}

module.exports = { buildEntryMailAttachments };
