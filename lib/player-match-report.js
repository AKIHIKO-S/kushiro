"use strict";

const path = require("node:path");
const PDFDocument = require("pdfkit");
const { escapeHtml: esc } = require("./text");
const { describePlayerMatch, filterPlayerMatchRecords, playerMatchReportTitle, recordNameForPeriod } = require("../public/shared/player-match-records");

const fields = ["name", "team", "summary", "matches"];
// 既定では載せない項目(運営が選んだときだけ出力する)。fields を省略した呼び出しには含めない。
const optionalFields = ["jtta"];
const title = "選手戦績（シード選考資料）";
const headers = ["大会・日付", "種目・回戦", "勝敗・ゲーム", "対戦相手・ペア"];
const widths = [140, 120, 72, 191];
const margin = 36;
const ink = "#1b2430";

function makeReport(player, teams, matches, selected, query, jtta) {
  const includeRecords = selected.has("summary") || selected.has("matches");
  const completed = matches.filter(m => m.is_manual ||
    (m.status === "completed" && !["pending", "recheck", "void"].includes(m.review_state)));
  const filtered = filterPlayerMatchRecords(completed, query).map(m => [m, describePlayerMatch(player.id, m)]);
  const name = includeRecords && selected.has("name")
    ? recordNameForPeriod(player.name, filtered.map(([, d]) => d.formerName)) : player.name;
  const fileTitle = playerMatchReportTitle(name);
  const report = { info: [], fileTitle, printTitle: selected.has("name") ? fileTitle : title };
  if (selected.has("name")) report.info.push("氏名　" + name);
  if (selected.has("team")) report.info.push("現在の所属　" + (teams.join(" / ") || player.team || "未登録"));
  if (selected.has("jtta")) {
    const j = jtta || {};
    report.info.push(j.jtta_id
      ? "JTTA Park登録　ID " + j.jtta_id
        + "／" + (j.verified ? "確認済 " + j.verified_at : "未確認")
      : "JTTA Park登録　未確認");
  }
  if (!includeRecords) return report;
  if (query) report.info.push("検索条件に該当する戦績");
  if (selected.has("summary")) {
    const wins = filtered.filter(([, d]) => d.won && !d.walkover).length;
    const losses = filtered.filter(([, d]) => !d.won && !d.walkover).length;
    const awarded = filtered.filter(([, d]) => d.won && d.walkover).length;
    const withdrawals = filtered.length - wins - losses - awarded;
    report.info.push(`勝敗集計　${wins}勝 ${losses}敗（不戦勝 ${awarded}件・棄権 ${withdrawals}件）`);
  }
  if (selected.has("matches")) {
    report.rows = filtered.map(([m, d]) => [
      [m.is_manual ? "個別登録の戦績" : m.tournament_label || m.tournament_name || "大会名不明",
        m.is_manual ? m.played_at : m.tournament_date].filter(Boolean).join("\n"),
      [m.event || "種目不明", m.round, selected.has("name") && name !== d.formerName && d.formerName].filter(Boolean).join("\n"),
      [d.result, d.score?.join("－") || (d.walkover ? "" : "記録なし")].filter(Boolean).join("\n"),
      [d.opponent, d.opponentTeam, d.partner ? "ペア　" + d.partner : ""].filter(Boolean).join("\n"),
    ]);
  }
  return report;
}

function renderHtml(report, nonce) {
  const table = report.rows?.length ? `<table aria-label="対戦明細">
    <thead><tr>${headers.map(h => `<th scope="col">${h}</th>`).join("")}</tr></thead>
    <tbody>${report.rows.map(row => `<tr>${row.map(cell => `<td>${esc(cell)}</td>`).join("")}</tr>`).join("")}</tbody>
    </table>` : report.rows ? "<p>対象の試合記録はありません。</p>" : "";
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(report.printTitle)}</title>
    <style>
    @page{size:A4 portrait;margin:12mm}
    *{box-sizing:border-box}
    body{margin:0;padding:20px 16px;color:#1b2430;background:#fff;font:15px/1.55 system-ui,sans-serif}
    main,.toolbar{max-width:190mm;margin:auto}
    .toolbar{margin-bottom:16px}
    button{min-height:44px;padding:8px 14px;background:#14294a;color:#fff;border:0;border-radius:4px;font:inherit;cursor:pointer}
    h1{font-size:23px;line-height:1.3;margin:0 0 12px;padding-bottom:8px;border-bottom:2px solid}
    .info{margin:4px 0;overflow-wrap:anywhere}
    table{width:100%;border-collapse:collapse;table-layout:fixed;margin-top:14px}
    th,td{text-align:left;vertical-align:top;padding:6px;border-bottom:1px solid #bac4cc;overflow-wrap:anywhere;white-space:pre-line}
    th{background:#eff3f7;font-size:.86em}
    th:first-child{width:27%}th:nth-child(2){width:23%}th:nth-child(3){width:15%}
    tr{break-inside:avoid}
    @media(max-width:480px){body{font-size:13px}th,td{padding:4px}h1{font-size:19px}}
    @media print{body{padding:0;font-size:10pt}.toolbar{display:none}thead{display:table-header-group}}
    </style></head><body>
    <div class="toolbar"><button type="button" id="print">印刷する</button></div>
    <main><h1>${title}</h1>${report.info.map(line => `<p class="info">${esc(line)}</p>`).join("")}${table}</main>
    <script nonce="${esc(nonce)}">document.getElementById("print").addEventListener("click", () => window.print());</script>
    </body></html>`;
}

function renderPdf(report) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin, info: { Title: title } });
    const chunks = [];
    doc.on("data", chunk => chunks.push(chunk));
    doc.on("error", reject);
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    try {
      doc.font(path.join(__dirname, "../assets/fonts/NotoSansCJKjp-Regular.otf")).fillColor(ink);
      const right = doc.page.width - margin;
      const bottom = doc.page.height - margin;
      const text = (value, size) => doc.fontSize(size).text(value, margin, doc.y, { width: right - margin });
      text(title, 17);
      doc.moveDown(0.45);
      report.info.forEach(line => text(line, 10));

      function tableRow(cells, heading = false) {
        const options = widths.map(width => ({width: width - 10, lineGap: 1}));
        doc.fontSize(9);
        const height = Math.max(...cells.map((cell, index) => doc.heightOfString(cell, options[index]))) + 10;
        if (!heading && doc.y + height > bottom) {
          doc.addPage();
          text(title, 12);
          doc.moveDown(0.45);
          tableRow(headers, true);
        }
        const top = doc.y;
        if (heading) doc.rect(margin, top, right - margin, height).fill("#eff3f7").fillColor(ink);
        let x = margin;
        for (const [index, cell] of cells.entries()) {
          doc.text(cell, x + 5, top + 5, options[index]);
          x += widths[index];
        }
        doc.moveTo(margin, top + height).lineTo(right, top + height).lineWidth(0.5).stroke("#bac4cc");
        doc.y = top + height;
      }
      if (report.rows) {
        doc.moveDown(0.65);
        if (report.rows.length) {
          tableRow(headers, true);
          report.rows.forEach(row => tableRow(row));
        } else {
          text("対象の試合記録はありません。", 10);
        }
      }
      doc.end();
    } catch (error) {
      doc.destroy();
      reject(error);
    }
  });
}

module.exports = { fields, optionalFields, makeReport, renderHtml, renderPdf };
