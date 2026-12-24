// 申込の控えと参考用個人別参加費明細のPDFを作る。長い名簿を複数ページに分けて出力する。
const path = require("node:path");
const PDFDocument = require("pdfkit");
const files = require("../public/shared/download-names");
const { participantFees, participantKey, participantSlots } = require("./participant-fees");
const { summarizeEntryMail, ORGANIZER, FOOTER, PAYMENT, REFUND, TYPES, yen } = require("./entry-mail-summary");

const FONT = path.join(__dirname, "../assets/fonts/NotoSansCJKjp-Regular.otf");
const NAVY = "#14294a";
const INK = "#1b1d22";
const RULE = "#c3ccd5";
const MUTED = "#49596b";
const PALE = "#e9eff5";
const SIZE = 10;
const LINE = 14;
const PAD = 5;
const MARGIN = 36;
const STATUS = { confirmed: "受付済", pending: "承認待ち", cancelled: "取消", rejected: "却下" };
const DIVISIONS = { general: "一般", student: "中高校生" };
const text = value => String(value == null ? "" : value).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").replace(/\t/g, " ");
const status = entry => entry.cancelled ? "取消" : (STATUS[entry.status || "confirmed"] || text(entry.status));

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
    // 設定項目にも連絡先や本人確認情報が含まれる場合がある。
    const field = `${key} ${label}`.normalize("NFKC").replace(/[\s_‐-]/g, "");
    if (/birth|dob|生年月日|誕生日|playerid|選手.?id|token|secret|申込番号|mail|phone|tel|address|postal|メール|電話|携帯|住所|郵便番号|連絡先|緊急連絡|認証番号/i.test(field)) return [];
    const value = answers && Object.hasOwn(answers, key) ? answers[key] : null;
    if (value == null || value === "" || !["string", "number", "boolean"].includes(typeof value)) return [];
    return [`${text(label)}: ${typeof value === "boolean" ? (value ? "はい" : "いいえ") : text(value)}`];
  });
}

function division(entry) {
  return entry.division_label || DIVISIONS[entry.division] || entry.division || "";
}

function personDetails(person, fields) {
  const extra = person.extra;
  return [
    extra.grade && `学年・年齢 ${text(extra.grade)}`,
    extra.age && `年齢 ${text(extra.age)}`,
    division(extra),
    ...answerLines(extra.answers, fields),
  ].filter(Boolean).join("　");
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
  function line(value, x, top, size = SIZE, color = INK, strong = false) {
    doc.save().fontSize(size).fillColor(color);
    if (strong) doc.strokeColor(color).lineWidth(size * 0.026);
    doc.text(text(value), x, top, { lineBreak: false, fill: true, stroke: strong });
    doc.restore();
  }
  function rule(top, color = RULE, weight = 0.55) {
    doc.moveTo(MARGIN, top).lineTo(MARGIN + width, top).strokeColor(color).lineWidth(weight).stroke();
  }
  function pageHeader() {
    line(ORGANIZER, MARGIN, 22, 14, NAVY, true);
    const edition = opts.result.edition || 1;
    const label = `取扱注意　／　第${edition}版${edition > 1 || opts.kind === "edit" ? "（変更後）" : ""}`;
    line(label, MARGIN + width - doc.fontSize(10).widthOfString(label), 26, 10, NAVY, true);
    rule(47, NAVY, 2);
    line(title, MARGIN, 57, 21, NAVY, true);
    const meta = [`受付台帳ID: ${text(opts.result.submission_id) || "未提供"}`,
      `最新保存日時: ${jst(opts.result.updated_at)} / 最新保存状態`];
    y = 91;
    for (const value of meta) for (const part of wrap(doc, value, width - 190, 8.6)) {
      line(part, MARGIN, y, 8.6, MUTED);
      y += 12;
    }
    y += 8;
    pageTop = y;
  }
  function overview(summary, receipt) {
    const docs = opts.result.document_entries ?? summary.entries;
    if (receipt && docs.length && docs.every(e => status(e) === "受付済")) {
      line("受付済み", MARGIN + 123, 67, 10, "#176247", true);
    }
    const box = 178;
    doc.rect(MARGIN + width - box, 55, box, 74).fill(PALE);
    line(receipt ? "申込合計" : "個人別参加費の合計", MARGIN + width - box + 10, 62, 11, NAVY);
    const amount = yen(receipt ? summary.total : summary.participantTotal);
    doc.fontSize(24);
    line(amount, MARGIN + width - doc.widthOfString(amount) - 10, 78, 24, NAVY, true);
    line(receipt ? `参加者 ${summary.participants.length}名` : "個人別に配分した参考額", MARGIN + width - box + 10, 110, 9, MUTED);
    y = Math.max(y, 137);
    for (const [value, size] of [[opts.tournament.name || "大会", 14],
      [[opts.tournament.date, opts.tournament.venue].filter(Boolean).join("　"), 10]]) {
      for (const part of wrap(doc, value, width, size)) {
        if (y + size + 6 > bottom) newPage();
        line(part, MARGIN, y, size, NAVY);
        y += size + 5;
      }
    }
    y += 8;
  }
  function caption(value, color = MUTED) {
    const lines = wrap(doc, value, width, 9.2);
    if (lines.length * 14 <= bottom - pageTop && y + lines.length * 14 > bottom) newPage();
    for (const part of lines) {
      if (y + 14 > bottom) newPage();
      line(part, MARGIN, y, 9.2, color);
      y += 14;
    }
    y += 4;
  }
  function newPage() {
    doc.addPage();
    pageHeader();
  }
  function facts(pairs) {
    rule(y);
    y += 6;
    for (const row of pairs) {
      const cells = row.map(([label, value]) => ({ label, parts: wrap(doc, value || "—", width / 2 - 67, 10) }));
      const count = Math.max(...cells.map(cell => cell.parts.length));
      for (let j = 0; j < count; j++) {
        const start = !j || y + LINE > bottom;
        if (y + LINE > bottom) newPage();
        cells.forEach(({ label, parts }, i) => {
          const x = MARGIN + width / 2 * i;
          if (start && j < parts.length) line(label, x, y, 9, MUTED);
          if (j < parts.length) line(parts[j], x + 58, y, 10);
        });
        y += LINE;
      }
      y += 4;
    }
    y += 9;
  }
  function table(titleText, headings, fractions, rows, numeric = []) {
    const headingHeight = 43;
    const widths = fractions.map(fraction => width * fraction);
    function header() {
      line(titleText, MARGIN, y, 13, NAVY, true);
      rule(y + 21, NAVY, 1.4);
      y += 22;
      doc.rect(MARGIN, y, width, 21).fill(PALE);
      let x = MARGIN;
      headings.forEach((heading, i) => {
        doc.fontSize(SIZE);
        const size = Math.min(SIZE, SIZE * (widths[i] - PAD * 2) / doc.widthOfString(heading));
        doc.fontSize(size);
        const start = numeric.includes(i) ? x + widths[i] - PAD - doc.widthOfString(heading) : x + PAD;
        line(heading, start, y + 3, size, NAVY);
        x += widths[i];
      });
      y += 21;
    }
    const firstLines = Math.max(1, ...widths.map((w, i) => wrap(doc, rows[0]?.[i], w - PAD * 2).length));
    const firstHeight = firstLines * LINE + PAD * 2;
    // 見出しだけを前ページに置かず、最初の行（巨大な行なら冒頭3行）と一緒に送る。
    const firstBlock = firstHeight <= bottom - pageTop - headingHeight ? firstHeight : LINE * 3 + PAD * 2;
    if (y + headingHeight + firstBlock > bottom) newPage();
    header();
    for (const row of rows) {
      const cells = widths.map((w, i) => wrap(doc, row[i], w - PAD * 2, numeric.includes(i) ? 10.5 : SIZE));
      const count = Math.max(...cells.map(cell => cell.length));
      // 通常の行はひとかたまりで送る。1ページより長い行だけ分割する。
      if (count * LINE + PAD * 2 > bottom - y && count * LINE + PAD * 2 <= bottom - pageTop - headingHeight) { newPage(); header(); }
      let offset = 0;
      while (offset < count) {
        let available = Math.floor((bottom - y - PAD * 2) / LINE);
        if (available < 1) { newPage(); header(); available = Math.floor((bottom - y - PAD * 2) / LINE); }
        const take = Math.min(count - offset, available);
        const height = take * LINE + PAD * 2;
        const total = numeric.length && row === rows.at(-1) && ["申込合計","参加費の合計"].includes(row[0]);
        if (total) doc.rect(MARGIN, y, width, height).fill(PALE);
        let x = MARGIN;
        cells.forEach((cell, i) => {
          const fragment = offset >= cell.length && i === 0 ? ["（続き）"] : cell.slice(offset, offset + take);
          const isMoney = numeric.includes(i);
          if (!total && isMoney && i === widths.length - 1) doc.rect(x, y, widths[i], height).fill("#f4f7fa");
          fragment.forEach((value, j) => {
            const size = isMoney ? 10.5 : SIZE;
            doc.fontSize(size);
            const start = isMoney ? x + widths[i] - PAD - doc.widthOfString(value) : x + PAD;
            line(value, start, y + PAD + j * LINE, size, isMoney || total ? NAVY : INK, total || (isMoney && i === widths.length - 1));
          });
          x += widths[i];
        });
        y += height;
        rule(y);
        offset += take;
      }
    }
    y += 13;
  }
  function finish() {
    const pages = doc.bufferedPageRange();
    for (let i = 0; i < pages.count; i++) {
      doc.switchToPage(pages.start + i);
      doc.moveTo(MARGIN, doc.page.height - 45).lineTo(MARGIN + width, doc.page.height - 45).strokeColor(RULE).lineWidth(0.5).stroke();
      line(FOOTER, MARGIN, doc.page.height - 40, 9, NAVY);
      doc.fontSize(8.5).fillColor(MUTED).text(`発行日時 ${jst(opts.issuedAt)}　 ${i + 1} / ${pages.count} ページ`,
        MARGIN, doc.page.height - 39, { width, align: "right", lineBreak: false });
    }
  }
  doc.on("pageAdded", () => doc.font("Japanese"));
  doc.font("Japanese");
  pageHeader();
  return { overview, caption, facts, table, finish };
}

function amountRows(summary) {
  const rows = summary.options.map(o => ["オプション　" + o.label, `${o.qty}${o.unit || ""}`, yen(o.amount)]);
  if (summary.difference) rows.push(["その他の差額", "", yen(summary.difference)]);
  rows.push(["申込合計", "", yen(summary.total)]);
  return rows;
}

function rosterLabel(entry, label) {
  const match = /^(男子|女子)?シングルス$/.exec(entry.event || "");
  if (entry.type === "singles" && match && division(entry)) return [match[1], division(entry)].filter(Boolean).join("");
  return label;
}

function labelOf(entry) {
  return [entry.event || TYPES[entry.type] || "種目未設定", division(entry)].filter(Boolean).join("　");
}

function receiptRoster(entries, fields) {
  const roster = new Map();
  const supplemental = [];
  const types = new Set();
  for (const entry of entries) {
    const type = Object.hasOwn(TYPES, entry.type) ? entry.type : "singles";
    const slots = participantSlots(entry);
    const players = slots.filter(p => String(p.name || "").trim());
    const label = labelOf(entry);
    const extra = status(entry) === "受付済" ? "" : `（${status(entry)}）`;
    if (!extra && players.length) types.add(type);
    if (players.length === 0 || players.length < slots.length || extra) {
      const details = players.map(p => [p.name, p.furigana || p.extra.furigana, p.team, personDetails(p, fields)].filter(Boolean).join("　"));
      supplemental.push([label + extra, details.join("\n") || "名簿未定", yen(entry.fee)]);
    }
    if (extra) continue;
    for (const [i, person] of slots.entries()) {
      if (!players.includes(person)) continue;
      const id = participantKey(person);
      const reading = person.furigana || person.extra.furigana;
      if (!roster.has(id)) roster.set(id, { name: person.name, reading, team: person.team || "", events: {} });
      const row = roster.get(id);
      if (!row.reading) row.reading = reading;
      const affiliation = person.team && person.team !== row.team ? `所属 ${person.team}` : "";
      const partner = type === "doubles" || type === "mixed" ? "ペア " + (slots[1 - i].name || "未定") : "";
      const group = type === "team" ? entry.team_name : "";
      const more = [partner, group && group !== person.team ? group : "", affiliation, personDetails(person, fields)].filter(Boolean);
      (row.events[type] ||= []).push([rosterLabel(entry, label), ...more].join("\n"));
    }
  }
  const columns = Object.keys(TYPES).filter(type => types.has(type));
  const headings = ["氏名", "所属", ...columns.map(type => type === "mixed" ? "混合のペア" : type === "doubles" ? "ダブルスのペア" : TYPES[type])];
  const widths = columns.length ? [0.19, 0.16, ...columns.map(() => 0.65 / columns.length)] : [0.4, 0.6];
  const rows = [...roster.values()].map(p => [[p.name, p.reading].filter(Boolean).join("\n"), p.team,
    ...columns.map(type => p.events[type]?.join("\n") || "－")]);
  return { headings, widths, rows, supplemental };
}

function receiptDocument(layout, opts) {
  const { result, formData: f, fields, summary } = opts;
  const entries = result.document_entries ?? result.created_entries ?? [];
  layout.overview(summary, true);
  const staff = [["supervisor", "引率顧問"], ["advisor", "顧問"], ["coach", "コーチ"]]
    .filter(([key]) => f[key]).map(([key, label]) => `${label} ${text(f[key])}`).join("　");
  const answers = answerLines(f.extra, fields?.submission).join("\n");
  layout.facts([
    [["申込団体", f.team_name], ["申込者", f.contact_name]],
  ]);
  const roster = receiptRoster(entries, fields?.player);
  if (summary.countLine) layout.caption(summary.countLine);
  if (roster.rows.length) layout.table("参加者と出場種目", roster.headings, roster.widths, roster.rows);
  else if (!entries.length) layout.caption("申込明細はありません。");
  const grouped = new Map();
  for (const entry of summary.entries) {
    const fee = Number(entry.fee) || 0;
    const label = [TYPES[entry.type] || "シングルス", division(entry)].filter(Boolean).join("　");
    const unit = { team: "チーム", doubles: "組", mixed: "組" }[entry.type] || "名";
    const key = JSON.stringify([label, unit, fee]);
    if (!grouped.has(key)) grouped.set(key, { label, unit, fee, count: 0 });
    grouped.get(key).count++;
  }
  const costs = [...grouped.values()].map(({ label, unit, fee, count }) => [label, `${yen(fee)} × ${count}${unit}`, yen(fee * count)]);
  layout.table("費用の内訳", ["種目・項目", "数量・内訳", "金額"], [0.51, 0.29, 0.20], [...costs, ...amountRows(summary)], [2]);
  if (summary.total > 0) {
    layout.caption(PAYMENT, NAVY);
    layout.caption(REFUND);
  }
  if (roster.supplemental.length === 1) {
    const [event, players, amount] = roster.supplemental[0];
    layout.caption(`${event}　${players}　保存済参加費 ${amount}`);
  } else if (roster.supplemental.length > 1) {
    layout.table("要確認・取消等の申込明細", ["種目・状態", "選手", "保存済参加費"], [0.40, 0.40, 0.20], roster.supplemental, [2]);
  }
  if (staff || answers) layout.table("申込者の補足", ["引率・指導", "申込回答"], [0.42, 0.58], [[staff, answers]]);
  if (f.note) layout.table("通信欄", ["項目", "内容"], [0.20, 0.80], [["通信欄", f.note]]);
}

function feeDocument(layout, opts) {
  const { summary } = opts;
  layout.overview(summary, false);
  if (opts.formData.team_name) layout.caption("申込団体　" + opts.formData.team_name);
  const types = Object.keys(TYPES).filter(type => summary.participants.some(p => Object.hasOwn(p.byType, type)));
  const columnLabel = type => type === "mixed" ? "混合" : TYPES[type];
  const headings = ["選手", "所属", ...types.map(columnLabel), "個人計"];
  const widths = types.length ? [0.21, 0.18, ...types.map(() => 0.44 / types.length), 0.17] : [0.39, 0.42, 0.19];
  const numeric = headings.map((_, i) => i).slice(2);
  if (summary.participants.length) {
    const rows = summary.participants.map(p => [p.name, p.team, ...types.map(type => Object.hasOwn(p.byType, type) ? yen(p.byType[type]) : "－"), yen(p.amount)]);
    rows.push(["参加費の合計", "", ...types.map(type => yen(summary.participants.reduce((sum, p) => sum + (p.byType[type] || 0), 0))), yen(summary.participantTotal)]);
    layout.table("個人別の内訳", headings, widths, rows, numeric);
  } else {
    layout.caption(summary.entries.length ? "選手名が未定のため、個人別の配分はありません。" : "徴収対象の申込はありません。");
  }

  const pairs = summary.entries.filter(e => e.type === "doubles" || e.type === "mixed");
  if (pairs.length) {
    const rows = pairs.map(entry => {
      const { rows: shares } = participantFees([entry], Number(entry.fee) || 0);
      const names = participantSlots(entry).map(p => p.name || "未定").join("／");
      const amounts = shares.length === 2 && shares[0].amount === shares[1].amount
        ? `各 ${yen(shares[0].amount)}`
        : shares.map(p => `${p.name} ${yen(p.amount)}`).join("\n");
      return [labelOf(entry), names, yen(entry.fee), amounts || "未配分"];
    });
    layout.table("ダブルスの分け方", ["種目", "ペア", "1組分", "個人別の金額"], [0.27, 0.27, 0.16, 0.30], rows, [2]);
  }
  const items = [["個人別参加費の合計", "", yen(summary.participantTotal)]];
  if (summary.unallocated) items.push(["未配分の参加費", "名簿未定など", yen(summary.unallocated)]);
  layout.table("申込合計との照合", ["項目", "内訳", "金額"], [0.52, 0.28, 0.20], [...items, ...amountRows(summary)], [2]);
  layout.caption("集金用の参考額です。領収書・請求書・入金記録には使えません。");
  if (pairs.length || types.includes("team")) layout.caption("参加費は記名された選手で分け、1円の端数は名簿順に配分します。");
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
  const input = { ...opts, result: opts.result || {}, issuedAt: opts.issuedAt || new Date() };
  input.summary = summarizeEntryMail(input.result);
  const issued = files.stamp(input.issuedAt);
  const [receipt, fees] = await Promise.all([buildPdf("申込控え", input, receiptDocument), buildPdf("個人別参加費明細（参考）", input, feeDocument)]);
  return [{ filename: files.file("申込控え", input.tournament, "pdf", issued), content: receipt, contentType: "application/pdf" },
    { filename: files.file("個人別参加費明細（参考）", input.tournament, "pdf", issued), content: fees, contentType: "application/pdf" }];
}

module.exports = { buildEntryMailAttachments };
