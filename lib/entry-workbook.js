// 申込の集計Excel(1冊)。受付台帳と同じ「申込団体」単位で、参加費・名簿・種目別名簿・領収書差し込みを出す。
// 見た目は協会サイト調(public/shared/site-tokens.css)の色に合わせる: 見出しは紺、罫は細い灰、要確認は琥珀。
// 名簿と金額の集計は確定のみ。「要確認」には承認待ちと、確認事項のある確定行を出す。
// 取消・却下だけは出さない。生年月日・連絡先(メール・電話)は出さない(印刷・共有される前提のため)。
const XLSX = require("xlsx-js-style");
const GX = require("../public/shared/event-gender.js");
const { unzipSync, zipSync, strFromU8, strToU8 } = require("fflate");

const C = {
  ink: "1B1D22", navy: "14294A", white: "FFFFFF", sky: "EAF0F6", wash: "F2F3F1",
  mute: "5C6068", line: "D7D8DA", warn: "8A6510", warnBg: "F6EEDB",
};
const FONT = "BIZ UDPGothic";
const YEN = '#,##0"円"';
const NUM = "#,##0";
const hair = { style: "thin", color: { rgb: C.line } };
const box = { top: hair, bottom: hair, left: hair, right: hair };

const st = {
  title: { font: { name: FONT, sz: 15, bold: true, color: { rgb: C.ink } } },
  sub: { font: { name: FONT, sz: 11, color: { rgb: C.mute } } },
  head: { font: { name: FONT, sz: 11, bold: true, color: { rgb: C.white } }, fill: { fgColor: { rgb: C.navy } },
    alignment: { vertical: "center", horizontal: "center", wrapText: true }, border: box },
  cell: { font: { name: FONT, sz: 11, color: { rgb: C.ink } }, alignment: { vertical: "center", wrapText: true }, border: box },
  num: { font: { name: FONT, sz: 11, color: { rgb: C.ink } }, alignment: { vertical: "center", horizontal: "right" }, border: box },
  warn: { font: { name: FONT, sz: 11, bold: true, color: { rgb: C.warn } }, fill: { fgColor: { rgb: C.warnBg } },
    alignment: { vertical: "center", wrapText: true }, border: box },
  group: { font: { name: FONT, sz: 11, bold: true, color: { rgb: C.navy } }, fill: { fgColor: { rgb: C.sky } },
    alignment: { vertical: "center", wrapText: true }, border: box },
  total: { font: { name: FONT, sz: 11, bold: true, color: { rgb: C.ink } }, fill: { fgColor: { rgb: C.wash } },
    alignment: { vertical: "center", horizontal: "right" }, border: { ...box, top: { style: "medium", color: { rgb: C.ink } } } },
  totalLabel: { font: { name: FONT, sz: 11, bold: true, color: { rgb: C.ink } }, fill: { fgColor: { rgb: C.wash } },
    alignment: { vertical: "center" }, border: { ...box, top: { style: "medium", color: { rgb: C.ink } } } },
};
st.name = { ...st.cell, font: { ...st.cell.font, sz: 13 } };

// 種目の性別の色(男子=青・女子=赤・混合=緑・その他=無色)。見出しは淡い地+濃い文字+太い上端帯。判定と色は shared/event-gender.js
const gxHead = (name) => {
  const g = GX.of(name), c = GX.COLORS[g];
  if (!c) {   // 性別が判定できない種目は白(無色)
    return { font: { name: FONT, sz: 11, bold: true, color: { rgb: C.ink } }, fill: { patternType: "solid", fgColor: { rgb: C.white } },
      alignment: { vertical: "center", horizontal: "center", wrapText: true }, border: { ...box, top: { style: "thick", color: { rgb: C.line } } } };
  }
  return { font: { name: FONT, sz: 11, bold: true, color: { rgb: c.ink } }, fill: { patternType: "solid", fgColor: { rgb: c.tint } },
    alignment: { vertical: "center", horizontal: "center", wrapText: true },
    border: { ...box, top: { style: "thick", color: { rgb: c.ink } } } };
};
const gxTitle = (name) => {
  const g = GX.of(name), c = GX.COLORS[g];
  return c ? { font: { name: FONT, sz: 15, bold: true, color: { rgb: c.ink } }, fill: { patternType: "solid", fgColor: { rgb: c.tint } } } : st.title;
};

const gxCell = (name) => {
  const g = GX.of(name), c = GX.COLORS[g];
  if (!c) return st.cell;
  return { ...st.cell, font: { ...st.cell.font, bold: true, color: { rgb: c.ink } }, fill: { patternType: "solid", fgColor: { rgb: c.tint } } };
};

// 表示幅: 全角=2・半角=1 で数え、列幅(文字数)を決める。全項目が切れずに見える幅にする。
function textWidth(v) {
  let w = 0;
  for (const ch of String(v == null ? "" : v)) w += /[\u0000-ÿ｡-ﾟ]/.test(ch) ? 1 : 2;
  return w;
}
function displayOf(v, fmt) {
  if (typeof v === "number") return (fmt === YEN ? v.toLocaleString("ja-JP") + "円" : v.toLocaleString("ja-JP"));
  return v == null ? "" : String(v);
}

// rows: [{ cells:[{v, s, z}], height? }]。header は列見出し。title/subtitle は表の上に置く。
function makeSheet({ title, subtitle, header, rows, minWidths = [], maxWidth = 60, landscape = true, headStyles = [], titleStyle }) {
  const uniqueHeaders = new Set();
  header = header.map(h => {
    const base = String(h || "項目");
    let name = base, suffix = 2;
    while (uniqueHeaders.has(name.toLowerCase())) name = `${base} (${suffix++})`;
    uniqueHeaders.add(name.toLowerCase());
    return name;
  });
  const ws = {};
  const put = (r, c, v, s, z) => {
    const ref = XLSX.utils.encode_cell({ r, c });
    // 書式は1セットずつ複製して渡す(共有のスタイルに書式が移り、No.の列まで「円」表示になるのを防ぐ)。数値は書式を必ず指定する。
    const cell = { v: v == null ? "" : v, t: typeof v === "number" ? "n" : "s", s: { fill: { patternType: "solid", fgColor: { rgb: "FDFCF9" } }, ...s } };
    if (z) cell.z = z; else if (typeof v === "number") cell.z = "0";
    ws[ref] = cell;
  };
  const widths = header.map((h, i) => Math.max(minWidths[i] || 6, ...String(h).split("\n").map(textWidth)));
  for (let r = 0; r <= 3 + rows.length; r++) for (let c = 0; c < header.length; c++) put(r, c, "", st.cell);
  put(0, 0, title, titleStyle || st.title);
  put(1, 0, subtitle || "", st.sub);
  const top = 3;
  header.forEach((h, c) => put(top, c, h, headStyles[c] || st.head));
  rows.forEach((row, i) => {
    row.cells.forEach((cell, c) => {
      if (!cell) { put(top + 1 + i, c, "", st.cell); return; }
      put(top + 1 + i, c, cell.v, cell.s || (typeof cell.v === "number" ? st.num : st.cell), cell.z);
      const lines = displayOf(cell.v, cell.z).split("\n");
      const scale = (cell.s?.font?.sz || 11) / 11;
      widths[c] = Math.max(widths[c], ...lines.map(line => Math.ceil(textWidth(line) * scale)));
    });
  });
  const lastRow = top + rows.length;
  ws["!ref"] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: lastRow, c: header.length - 1 } });
  ws["!cols"] = widths.map(w => ({ wch: Math.min(maxWidth, w + 3) }));
  const headHeight = Math.max(36, ...header.map((h, c) => h.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(textWidth(line) / ws["!cols"][c].wch)), 0) * 14));
  const rowHeight = row => Math.max(row.height || 28, ...row.cells.map((cell, c) => {
    const scale = (cell?.s?.font?.sz || 11) / 11;
    const lines = displayOf(cell?.v, cell?.z).split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(textWidth(line) * scale / Math.max(1, ws["!cols"][c].wch - 2))), 0);
    return lines * 16 + 6;
  }));
  ws["!rows"] = [{ hpt: 26 }, { hpt: 32 }, { hpt: 8 }, { hpt: headHeight }, ...rows.map(row => ({ hpt: rowHeight(row) }))];
  ws["!tableRef"] = XLSX.utils.encode_range({ s: { r: top, c: 0 }, e: { r: lastRow - (rows.at(-1)?.total ? 1 : 0), c: header.length - 1 } });
  ws["!autofilter"] = { ref: ws["!tableRef"] };
  ws["!merges"] = [];
  ws["!margins"] = { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 };
  ws["!print"] = { orientation: landscape ? "landscape" : "portrait" };
  return ws;
}

// Excelのシート名は31文字まで・[]:*?/\ は使えない・重複不可。
function sheetName(name, used) {
  let base = String(name || "種目").replace(/[\[\]:*?/\\]/g, "・").slice(0, 28) || "種目";
  let n = base, i = 2;
  while (used.has(n)) n = base.slice(0, 26) + "(" + i++ + ")";
  used.add(n);
  return n;
}

const KIND_LABEL = { singles: "シングルス", doubles: "ダブルス", team: "団体" };
const GENDER_LABEL = { male: "男子", female: "女子", mixed: "混合" };
const DIVISION_LABEL = { general: "一般", middle: "中学生", high: "高校生", student: "学生", elementary: "小学生" };

// 新データでは選手ごとの配列が正本。旧出力との互換用に表示文字列も展開する。
function entryPeople(e) {
  if (Array.isArray(e.people)) return e.people;
  const split = v => String(v ?? "").split("\n");
  const names = split(e.name_text ?? e.name);
  const kana = split(e.kana_text ?? e.furigana), teams = split(e.team_text ?? e.team);
  return names.map((name, i) => ({ slot: e.kind === "team" ? `member:${i}` : i ? "partner" : "player",
    name, furigana: kana[i] || "", team: teams[i] ?? teams[0] ?? "", player_id: i ? e.partner_player_id : e.player_id }));
}

const xml = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));
const MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_NS = "http://schemas.openxmlformats.org/package/2006/relationships";

// 既存ライブラリが保存しないTable・固定行・実チャートだけをOOXMLとして補う。
function writeWorkbook(wb) {
  const files = unzipSync(XLSX.write(wb, { type: "buffer", bookType: "xlsx", cellStyles: true }));
  let types = strFromU8(files["[Content_Types].xml"]), chartId = 0;
  const addType = (part, type) => { types = types.replace("</Types>", `<Override PartName="/${part}" ContentType="application/vnd.openxmlformats-officedocument.${type}+xml"/></Types>`); };
  wb.SheetNames.forEach((name, i) => {
    const ws = wb.Sheets[name], n = i + 1, file = `xl/worksheets/sheet${n}.xml`;
    if (!ws["!tableRef"]) return;
    let sheet = strFromU8(files[file]);
    const pane = `<sheetViews><sheetView workbookViewId="0"><pane ySplit="4" topLeftCell="A5" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A5" sqref="A5"/></sheetView></sheetViews>`;
    sheet = /<sheetViews\b/.test(sheet) ? sheet.replace(/<sheetViews\b[^>]*>[\s\S]*?<\/sheetViews>/, pane) : sheet.replace(/<sheetData\b/, pane + "<sheetData");
    const range = XLSX.utils.decode_range(ws["!tableRef"]), headers = new Set();
    const columns = [];
    for (let c = range.s.c; c <= range.e.c; c++) {
      const base = String(ws[XLSX.utils.encode_cell({ r: range.s.r, c })]?.v || `列${c + 1}`);
      let title = base, suffix = 2;
      while (headers.has(title.toLowerCase())) title = `${base} (${suffix++})`;
      headers.add(title.toLowerCase());
      columns.push(`<tableColumn id="${c + 1}" name="${xml(title).replace(/\n/g, "&#10;")}"/>`);
    }
    const tablePath = `xl/tables/table${n}.xml`;
    files[tablePath] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><table xmlns="${MAIN_NS}" id="${n}" name="EntryTable${n}" displayName="EntryTable${n}" ref="${ws["!tableRef"]}" totalsRowShown="0"><autoFilter ref="${ws["!tableRef"]}"/><tableColumns count="${columns.length}">${columns.join("")}</tableColumns><tableStyleInfo name="TableStyleLight1" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/></table>`);
    addType(tablePath, "spreadsheetml.table");
    const relPath = `xl/worksheets/_rels/sheet${n}.xml.rels`;
    let rel = files[relPath] ? strFromU8(files[relPath]) : `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${PKG_NS}"></Relationships>`;
    rel = rel.replace("</Relationships>", `<Relationship Id="rIdEntryTable" Type="${REL_NS}/table" Target="../tables/table${n}.xml"/></Relationships>`);
    let drawing = "", drawingRels = "";
    (ws["!entryCharts"] || []).forEach((spec, j) => {
      const id = ++chartId, drawingPath = `xl/drawings/drawing${n}.xml`;
      const chartPath = `xl/charts/chart${id}.xml`;
      files[chartPath] = strToU8(chartXml(name, ws, spec));
      addType(chartPath, "drawingml.chart");
      const col = range.e.c + 2, row = 3 + j * 17;
      drawing += `<xdr:twoCellAnchor><xdr:from><xdr:col>${col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>${col + 9}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${row + 15}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${id + 1}" name="集計グラフ${id}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="${REL_NS}" r:id="rIdChart${id}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`;
      drawingRels += `<Relationship Id="rIdChart${id}" Type="${REL_NS}/chart" Target="../charts/chart${id}.xml"/>`;
      if (j === 0) addType(drawingPath, "drawing");
    });
    if (drawing) {
      files[`xl/drawings/drawing${n}.xml`] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${drawing}</xdr:wsDr>`);
      files[`xl/drawings/_rels/drawing${n}.xml.rels`] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${PKG_NS}">${drawingRels}</Relationships>`);
      rel = rel.replace("</Relationships>", `<Relationship Id="rIdEntryDrawing" Type="${REL_NS}/drawing" Target="../drawings/drawing${n}.xml"/></Relationships>`);
      sheet = sheet.replace("</worksheet>", `<drawing r:id="rIdEntryDrawing"/></worksheet>`);
    }
    sheet = sheet.replace("</worksheet>", `<tableParts count="1"><tablePart r:id="rIdEntryTable"/></tableParts></worksheet>`);
    files[relPath] = strToU8(rel);
    files[file] = strToU8(sheet);
  });
  files["[Content_Types].xml"] = strToU8(types);
  return Buffer.from(zipSync(files, { level: 6 }));
}

function chartXml(name, ws, { title, column }) {
  const r = XLSX.utils.decode_range(ws["!tableRef"]), count = r.e.r - r.s.r;
  const quoted = `'${name.replace(/'/g, "''")}'!`;
  const labels = [], values = [];
  for (let j = 0; j < count; j++) {
    const row = r.s.r + 1 + j;
    labels.push(`<c:pt idx="${j}"><c:v>${xml(ws[XLSX.utils.encode_cell({ r: row, c: 0 })]?.v)}</c:v></c:pt>`);
    const value = ws[XLSX.utils.encode_cell({ r: row, c: column })]?.v;
    if (typeof value === "number" && Number.isFinite(value)) values.push(`<c:pt idx="${j}"><c:v>${value}</c:v></c:pt>`);
  }
  const first = r.s.r + 2, last = r.e.r + 1, col = XLSX.utils.encode_col(column);
  return `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><c:lang val="ja-JP"/><c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="ja-JP" sz="1300"/><a:t>${xml(title)}</a:t></a:r></a:p></c:rich></c:tx></c:title><c:plotArea><c:layout/><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:v>${xml(title)}</c:v></c:tx><c:spPr><a:solidFill><a:srgbClr val="14294A"/></a:solidFill></c:spPr><c:cat><c:strRef><c:f>${xml(quoted + `$A$${first}:$A$${last}`)}</c:f><c:strCache><c:ptCount val="${count}"/>${labels.join("")}</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:f>${xml(quoted + `$${col}$${first}:$${col}$${last}`)}</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${count}"/>${values.join("")}</c:numCache></c:numRef></c:val></c:ser><c:axId val="100"/><c:axId val="200"/></c:barChart><c:catAx><c:axId val="100"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="b"/><c:crossAx val="200"/><c:crosses val="autoZero"/></c:catAx><c:valAx><c:axId val="200"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="l"/><c:majorGridlines/><c:numFmt formatCode="#,##0" sourceLinked="0"/><c:crossAx val="100"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx></c:plotArea><c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart></c:chartSpace>`;
}

// data: db.getEntryExport の戻り値
function appendEntryDetails(wb, data, used, subtitle) {
  const all = data.normalized_entries || data.statistics?.normalized_entries || (data.groups || []).flatMap(g => g.entries.map(e => ({ ...e, group_name: g.name, status: "confirmed", saved_fee: e.fee, estimated_fee: e.fee_estimated ? e.display_fee : null })));
  const fee = v => ({ v: v == null ? "不明" : v, z: YEN, s: v == null ? st.warn : st.num });
  const status = { confirmed: "確定", pending: "承認待ち", cancelled: "取消", rejected: "却下", approved: "確定" };
  const entryRows = all.map(e => {
    const saved = e.saved_fee ?? e.fee ?? null, estimated = e.estimated_fee ?? (e.fee_estimated ? e.display_fee : null);
    return { cells: [
      { v: String(e.id ?? "") }, { v: String(e.tournament_id ?? data.tournament?.id ?? "") },
      { v: e.group_name || e.group || "" }, { v: e.event }, { v: KIND_LABEL[e.kind] || e.kind || "" },
      { v: status[e.status] || e.status || "" }, { v: DIVISION_LABEL[e.division] || e.division || e.class_text || "" }, { v: entryPeople(e).length },
      fee(saved), { v: saved != null ? "" : estimated ?? "", z: YEN },
      { v: saved != null ? "保存" : estimated != null ? "算出（要確認）" : "不明", s: saved != null ? st.cell : st.warn },
      fee(saved ?? estimated), { v: e.applied_at || "" }, { v: (e.checks || []).join("\n") },
    ] };
  });
  XLSX.utils.book_append_sheet(wb, makeSheet({ title: "申込明細（1出場枠1行）", subtitle: subtitle + "　｜　参加費は入金額ではありません。取消・却下も原資料として保持します",
    header: ["申込ID", "大会ID", "申込団体", "種目", "形式", "状態", "区分", "選手枠数", "保存額", "算出額", "金額根拠", "確認できる参加費", "申込日時", "確認事項"],
    rows: entryRows, minWidths: [14, 14, 20, 18, 12, 10, 10, 10, 12, 12, 18, 16, 20, 25] }), sheetName("申込明細", used));
  const people = all.flatMap(e => entryPeople(e).map(p => ({ cells: [
    { v: String(e.id ?? "") }, { v: String(e.tournament_id ?? data.tournament?.id ?? "") }, { v: e.group_name || e.group || "" },
    { v: e.event }, { v: status[e.status] || e.status || "" }, { v: p.slot }, { v: String(p.player_no || p.player_id || "") },
    { v: p.name, s: st.name }, { v: p.furigana }, { v: p.team }, { v: p.region }, { v: GENDER_LABEL[p.gender] || p.gender || "" },
    { v: DIVISION_LABEL[p.category] || p.category || DIVISION_LABEL[e.division] || e.division || e.class_text || "" },
  ] })));
  XLSX.utils.book_append_sheet(wb, makeSheet({ title: "選手明細（1選手×種目1行）", subtitle: subtitle + "　｜　金額は申込明細で管理。実人数は選手IDで重複除去します",
    header: ["申込ID", "大会ID", "申込団体", "種目", "状態", "選手位置", "選手ID", "氏名", "ふりがな", "出場所属", "支部", "性別", "区分"],
    rows: people, minWidths: [14, 14, 20, 18, 10, 10, 10, 20, 20, 18, 10, 8, 10] }), sheetName("選手明細", used));
}

function appendStatistics(wb, stats, used, subtitle) {
  if (!stats) return;
  const dataStatus = { complete: "申込原資料全件確認済", results_only: "結果復元のみ", mixed: "混在", unverified: "未確認" };
  const value = (v, money = false) => ({ v: v == null ? "未確定" : v, z: money ? YEN : NUM, s: v == null ? st.warn : st.num });
  const metricCells = m => [value(m.entries), value(m.unique_players), value(m.person_slots), value(m.unmatched_players),
    value(m.saved_fee, true), value(m.estimated_fee, true), value(m.known_fee, true), value(m.unknown_fee_entries),
    { v: m.closed ? "締切後" : "受付途中" }, { v: dataStatus[m.data_status] || m.data_status || "未確認" }, { v: m.comparable ? "比較可" : "比較保留" }];
  const headers = ["申込件数", "選手実人数", "延べ出場人数", "未照合枠", "保存額", "算出額", "確認できる参加費", "金額不明件数", "受付状態", "資料状態", "比較状態"];
  const history = stats.history || (stats.selected ? [stats.selected] : []);
  const rows = history.map(m => ({ cells: [{ v: m.year ?? "" }, { v: m.name || "" }, ...metricCells(m)] }));
  const annual = makeSheet({ title: "年度統計", subtitle: subtitle + "　｜　金額不明がある回の参加費総額と前年比は保留。確認できる参加費は不明分を含みません",
    header: ["年度", "大会", ...headers], rows, minWidths: [8, 24, ...headers.map(() => 13)] });
  if (rows.length) annual["!entryCharts"] = [{ title: "申込件数（単・組・チーム）", column: 2 }, { title: "選手実人数（未確定は空欄）", column: 3 }, { title: "確認できる参加費（不明分を除く）", column: 8 }];
  XLSX.utils.book_append_sheet(wb, annual, sheetName("年度統計", used));
  XLSX.utils.book_append_sheet(wb, makeSheet({ title:"選手別同大会出場回数", subtitle:subtitle + "　｜　選択回までの確定申込を開催回ごとに重複除去。実出場確認ではありません。ID未照合は対象外。",
    header:["選手番号", "氏名", "ふりがな", "出場回数", "年度・開催回"],
    rows:(stats.player_appearances || []).map(p => ({ cells:[{v:p.player_no || p.player_id}, {v:p.name}, {v:p.furigana}, value(p.count), {v:p.tournaments.map(t => (t.year ? t.year + "年度 · " : "") + t.name).join(" ／ ")}] })),
    minWidths:[14,20,22,12,50] }), sheetName("選手別出場回数", used));
  const metrics = [["entries", "申込件数"], ["unique_players", "選手実人数"], ["person_slots", "延べ出場人数"], ["known_fee", "確認できる参加費"]];
  const comparisonRows = groups => groups.flatMap(g => metrics.map(([key, label]) => {
    const current = g.current || {}, previous = g.previous, comp = g.comparisons?.[key] || {};
    const money = key === "known_fee";
    return { cells: [{ v: g.name || "大会全体" }, { v: label }, value(current[key], money), value(previous?.[key], money),
      value(comp.delta, money), { v: comp.rate == null ? "保留" : comp.rate, z: "0.0%", s: comp.rate == null ? st.warn : st.num }, { v: comp.reason || "" }] };
  }));
  XLSX.utils.book_append_sheet(wb, makeSheet({ title: "団体前年比", subtitle: subtitle + "　｜　比較単位は申込団体。団体別実人数の単純合計は全体実人数と一致しない場合があります",
    header: ["申込団体", "指標", "当年", "前年", "前年差", "増減率", "比較保留の理由"],
    rows: comparisonRows([{ name: "大会全体", current: stats.selected, previous: stats.previous, comparisons: stats.comparisons }, ...(stats.groups || [])]),
    minWidths: [22, 22, 16, 16, 16, 12, 40] }), sheetName("団体前年比", used));
  const groupRows = (stats.groups || []).flatMap(g => (g.history || (g.current ? [g.current] : [])).map(m => ({ cells: [
    { v: g.name }, { v: String(g.id ?? "") }, { v: m.year ?? "" }, ...metricCells(m),
  ] })));
  XLSX.utils.book_append_sheet(wb, makeSheet({ title: "チーム別年度統計", subtitle,
    header: ["申込団体", "団体ID", "年度", ...headers], rows: groupRows, minWidths: [22, 14, 8, ...headers.map(() => 13)] }), sheetName("チーム別", used));
  const entries = stats.normalized_entries || [], cross = new Map();
  for (const e of entries) {
    if (e.status !== "confirmed" && e.status !== "approved") continue;
    const key = JSON.stringify([e.group_id, e.group_name, e.event]);
    if (!cross.has(key)) cross.set(key, { group: e.group_name, event: e.event, entries: 0, people: 0, ids: new Set(), unmatched: 0, saved: 0, estimated: 0, unknown: 0 });
    const m = cross.get(key);
    m.entries++;
    for (const p of entryPeople(e)) { if (p.name) m.people++; if (p.name && p.player_id != null && p.player_id !== "") m.ids.add(String(p.player_id)); else m.unmatched++; }
    if (e.saved_fee != null) m.saved += e.saved_fee;
    else if (e.estimated_fee != null) m.estimated += e.estimated_fee;
    else m.unknown++;
  }
  XLSX.utils.book_append_sheet(wb, makeSheet({ title: "種目クロス（確定出場）", subtitle,
    header: ["申込団体", "種目", "申込件数", "選手実人数", "延べ出場人数", "未照合枠", "保存額", "算出額", "確認できる参加費", "金額不明件数"],
    rows: [...cross.values()].map(m => ({ cells: [{ v: m.group }, { v: m.event }, value(m.entries), value(m.unmatched ? null : m.ids.size), value(m.people), value(m.unmatched), value(m.saved, true), value(m.estimated, true), value(m.saved + m.estimated, true), value(m.unknown)] })),
    minWidths: [22, 20, 12, 14, 14, 12, 14, 14, 18, 14] }), sheetName("種目クロス", used));
  const cumulative = stats.cumulative || { available: false, reason: "受付推移の資料がありません" };
  const days = cumulative.available ? (cumulative.series || []).flatMap(series => (series.days || []).map(day => ({ cells: [
    { v: series.year ?? "" }, { v: series.name }, { v: day.day }, value(day.entries), value(day.unique_players), value(day.known_fee, true), value(day.unknown_fee_entries),
  ] }))) : [];
  XLSX.utils.book_append_sheet(wb, makeSheet({ title: "受付推移", subtitle: cumulative.available ? cumulative.label || subtitle : cumulative.reason || "受付推移は利用できません",
    header: ["年度", "大会", "受付経過日", "申込件数", "選手実人数", "確認できる参加費", "金額不明件数"], rows: days,
    minWidths: [8, 24, 14, 14, 14, 18, 14] }), sheetName("受付推移", used));
}

function buildEntryWorkbook(data) {
  const t = data.tournament || {};
  const wb = XLSX.utils.book_new();
  const used = new Set();
  const when = [t.date, t.venue].filter(Boolean).join("　");
  const made = "作成 " + (data.generated_at || "");
  const subtitle = [when, made].filter(Boolean).join("　｜　");
  const groups = data.groups || [];
  const events = data.events || [];
  const custom = data.custom_fields || [];
  const review = data.review || [];
  const feeTextBy = {}; events.forEach(ev => { if (ev.fee_text) feeTextBy[ev.name] = ev.fee_text; });
  const estimatedFees = groups.flatMap(g => g.entries).filter(e => e.fee_estimated).length;
  const unresolvedFees = groups.flatMap(g => g.entries).filter(e => e.display_fee === null).length;
  const checkCell = e => (e.checks && e.checks.length) ? { v: e.checks.join("\n"), s: st.warn } : { v: "" };
  const feeCell = e => {
    const amount = e.display_fee === undefined ? e.fee : e.display_fee;
    return amount === null ? { v: "算出不可", s: st.warn } : { v: amount, z: YEN, s: e.fee_estimated ? st.warn : st.num };
  };

  // ─── 1. 集計用: 申込団体ごとの参加費 ───
  {
    const header = ["No.", "申込団体", "申込者", ...events.map(e => e.name.replace(/(シングルス|ダブルス)/, "\n$1") + (e.fee_text ? "\n(" + e.fee_text + ")" : "")), "確定出場", "参加費", "要確認"];
    const rows = [];
    const evTotal = events.map(() => 0);
    let nTotal = 0, feeTotal = 0, checkTotal = 0;
    groups.forEach((g, i) => {
      const counts = events.map((ev, k) => { const n = g.entries.filter(e => e.event === ev.name).length; evTotal[k] += n; return n; });
      const checks = g.entries.filter(e => e.checks.length).length;
      nTotal += g.entries.length; feeTotal += g.fee_total; checkTotal += checks;
      rows.push({ cells: [
        { v: i + 1, s: st.num }, { v: g.name }, { v: g.contact_name || "" },
        ...counts.map(n => ({ v: n || "", s: st.num, z: NUM })),
        { v: g.entries.length, z: NUM }, feeCell({ display_fee: g.fee_unresolved ? null : g.fee_total, fee_estimated: g.fee_unknown }),
        checks ? { v: checks + "件（疑義一覧）", s: st.warn } : { v: "" },
      ] });
    });
    rows.push({ total: true, cells: [
      { v: "", s: st.totalLabel }, { v: "確定出場合計", s: st.totalLabel }, { v: "", s: st.totalLabel },
      ...evTotal.map(n => ({ v: n, s: st.total, z: NUM })),
      { v: nTotal, s: st.total, z: NUM }, { ...feeCell({ display_fee: unresolvedFees ? null : feeTotal }), s: st.total },
      { v: checkTotal ? checkTotal + "件" : "", s: st.total },
    ] });
    const feeNote = [estimatedFees ? `大会設定から算出 ${estimatedFees}件（保存額は要確認）` : "",
      unresolvedFees ? `算出不可 ${unresolvedFees}件（合計金額は未確定）` : ""].filter(Boolean).join("　｜　");
    const ws = makeSheet({ title: (t.name || "大会") + "　確定出場の参加費集計",
      subtitle: [subtitle, feeNote].filter(Boolean).join("　｜　"), header, rows,
      minWidths: [4, 18, 10, ...events.map(() => 6), 6, 10, 8],
      headStyles: [null, null, null, ...events.map(ev => gxHead(ev.name))] });
    XLSX.utils.book_append_sheet(wb, ws, sheetName("集計用", used));
  }

  // 1選手×種目を1行にし、参加費は申込明細にだけ記録する。
  const personCols = custom.map(c => c.label);
  const zendoCols = data.zendo_enabled ? ["全道出場意思"] : [];
  const zendoCells = (e, p, i) => data.zendo_enabled ? [{ v: p.zendo_intent ?? String(e.zendo_text || "").split("\n")[i] ?? "" }] : [];
  const personValue = (p, e, key, i) => p[key] ?? String(e[key + "_text"] || "").split("\n")[i] ?? "";
  const extraCells = (e, p, i) => custom.map(c => {
    const value = p.answers?.[c.key] ?? String(e.answers?.[c.key] ?? "").split("\n")[i] ?? "";
    return { v: value === true ? "はい" : value === false ? "" : String(value) };
  });
  const playerCells = (e, p, i) => [
    { v: p.name || "", s: st.name }, { v: p.furigana || "" }, { v: p.team || "" },
    { v: e.class_text || DIVISION_LABEL[p.category] || p.category || DIVISION_LABEL[e.division] || e.division || "" },
    { v: personValue(p, e, "grade", i) }, { v: personValue(p, e, "age", i) },
    ...zendoCells(e, p, i), ...extraCells(e, p, i),
    { v: p.region || "" }, { v: GENDER_LABEL[p.gender] || p.gender || "" }, { v: String(p.player_no || p.player_id || "") },
    { v: String(e.id ?? "") }, { v: p.slot || "" },
  ];
  const personHeader = ["氏名", "ふりがな", "所属", "区分", "学年", "年齢", ...zendoCols, ...personCols, "支部", "性別", "選手ID", "申込ID", "選手位置"];
  const personMin = [18, 18, 16, 8, 5, 5, ...zendoCols.map(() => 10), ...custom.map(() => 10), 10, 6, 10, 14, 10];
  const selectedPeople = groups.flatMap(g => g.entries.flatMap(e => entryPeople(e).map((p, i) => ({ g, e, p, i }))));
  {
    const rows = selectedPeople.map(({ g, e, p, i }, n) => ({ cells: [
      { v: n + 1, s: st.num }, { v: g.name }, { v: e.event, s: gxCell(e.event) },
      ...playerCells(e, p, i), checkCell(e),
    ] }));
    const ws = makeSheet({ title: (t.name || "大会") + "　選手名簿（申込団体別）", subtitle,
      header: ["No.", "申込団体", "種目", ...personHeader, "確認事項"], rows,
      minWidths: [4, 20, 16, ...personMin, 18] });
    XLSX.utils.book_append_sheet(wb, ws, sheetName("選手名簿", used));
  }

  if (review.length) {
    const rows = review.flatMap(e => (e.checks || []).flatMap((reason, issueIndex) => entryPeople(e).map((p, index) => ({ e, p, index, issueIndex, reason })))).map(({ e, p, index, issueIndex, reason }, i) => ({ cells: [
      { v: i + 1, s: st.num },
      { v: reason.includes("重複") || reason.includes("重な") ? "重複" : reason.includes("参加費") || reason.includes("保存額") ? "参加費" : "申込内容", s: st.warn },
      { v: reason }, { v: e.group }, { v: e.event, s: gxCell(e.event) },
      { v: p.name, s: st.name }, { v: p.team }, { v: e.status }, index === 0 && issueIndex === 0 ? feeCell(e) : { v: "" },
    ], height: 28 }));
    const ws = makeSheet({ title: (t.name || "大会") + "　疑義一覧",
      subtitle: subtitle + "　｜　承認待ちは確定出場の集計・名簿には含みません。参加費の推計値は入金額ではありません",
      header: ["No.", "区分", "確認内容", "申込団体", "種目", "氏名", "所属", "状態", "参加費"], rows,
      minWidths: [4, 7, 28, 18, 15, 14, 12, 8, 10] });
    XLSX.utils.book_append_sheet(wb, ws, sheetName("疑義一覧", used));
  }

  const receiptSheet = sheetName("領収書差し込み用", used);
  // ─── 3. 種目ごとの名簿 ───
  events.forEach(ev => {
    const list = selectedPeople.filter(({ e }) => e.event === ev.name);
    if (!list.length) return;
    const rows = list.map(({ g, e, p, i }, n) => ({ cells: [
      { v: n + 1, s: st.num }, ...playerCells(e, p, i), { v: g.name }, checkCell(e),
    ] }));
    const count = groups.reduce((n, g) => n + g.entries.filter(e => e.event === ev.name).length, 0);
    const unit = ev.kind === "doubles" ? "組" : ev.kind === "team" ? "チーム" : "人";
    const ws = makeSheet({ title: (t.name || "大会") + "　" + ev.name + (ev.fee_text ? "（" + ev.fee_text + "）" : "") + "（" + count + unit + "）", subtitle,
      header: ["No.", ...personHeader, "申込団体", "確認事項"], rows,
      minWidths: [4, ...personMin, 20, 18], titleStyle: gxTitle(ev.name) });
    XLSX.utils.book_append_sheet(wb, ws, sheetName(ev.name, used));
  });

  // ─── 4. 領収書差し込み用 ───
  {
    const header = ["No.", "宛名（申込団体）", "申込者", "金額", "但し書き", "件数", "大会名", "大会日", "要確認"];
    const ready = groups.filter(g => !g.fee_unknown && !g.fee_unresolved && g.entries.every(e => Number.isSafeInteger(e.fee) && e.fee >= 0 && !e.fee_estimated));
    const rows = ready.map((g, i) => ({ cells: [
      { v: i + 1, s: st.num }, { v: g.name }, { v: g.contact_name || "" }, { v: g.fee_total, z: YEN },
      { v: (t.name || "大会") + " 参加費として" }, { v: g.entries.length, z: NUM },
      { v: t.name || "" }, { v: t.date || "" },
      g.entries.some(e => e.checks.length) ? { v: "名簿に確認事項あり", s: st.warn } : { v: "" },
    ] }));
    const feeNote = ready.length !== groups.length ? `参加費未確認の申込 ${groups.length - ready.length}件は発行保留` : "";
    const ws = makeSheet({ title: (t.name || "大会") + "　領収書 差し込み用一覧",
      subtitle: [subtitle, feeNote].filter(Boolean).join("　｜　"), header, rows,
      minWidths: [4, 18, 10, 10, 20, 5, 16, 10, 10] });
    XLSX.utils.book_append_sheet(wb, ws, receiptSheet);
  }

  appendEntryDetails(wb, data, used, subtitle);
  appendStatistics(wb, data.statistics ? { ...data.statistics, normalized_entries: data.normalized_entries || data.statistics.normalized_entries } : null, used, subtitle);
  return writeWorkbook(wb);
}

function buildGroupStatisticsWorkbook(stats, groupId) {
  const group = (stats.groups || []).find(g => g.id === groupId);
  if (!group) return null;
  const wb = XLSX.utils.book_new();
  const subtitle = `${stats.tournament.name}　｜　申込団体: ${group.name}　｜　参加費は入金額ではありません`;
  const add = (name, header, rows) => XLSX.utils.book_append_sheet(wb, makeSheet({ title: name, subtitle, header, rows }), name);
  add("年度別", ["年度", "大会", "申込件数", "実人数", "延べ出場", "保存額", "算出額", "金額不明"], group.history.map(m => ({ cells: [{v:m.year}, {v:m.name}, {v:m.entries}, {v:m.unique_players ?? "未確定"}, {v:m.person_slots}, {v:m.saved_fee}, {v:m.estimated_fee}, {v:m.unknown_fee_entries}] })));
  const entries = stats.normalized_entries.filter(e => e.group_id === groupId);
  add("申込明細", ["申込ID", "種目", "状態", "申込日", "保存額", "算出額", "確認事項"], entries.map(e => ({ cells: [{v:e.id}, {v:e.event}, {v:e.status}, {v:e.applied_at}, {v:e.saved_fee ?? "不明"}, {v:e.estimated_fee ?? ""}, {v:(e.checks || []).join("、")}] })));
  add("選手明細", ["申込ID", "選手番号", "氏名", "ふりがな", "出場所属", "種目", "状態"], stats.people.filter(p => p.group_id === groupId).map(p => ({ cells: [{v:p.entrant_id}, {v:p.player_no || p.player_id || "未照合"}, {v:p.name}, {v:p.furigana}, {v:p.team}, {v:p.event}, {v:p.status}] })));
  return writeWorkbook(wb);
}
module.exports = { buildEntryWorkbook, buildGroupStatisticsWorkbook, KIND_LABEL, textWidth, entryPeople, makeSheet, writeWorkbook };
