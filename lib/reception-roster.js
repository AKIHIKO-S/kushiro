// 印刷とExcelで同じ「選手×種目」の名簿を使う。申込・料金設定・入金記録は変更しない。
const { isConfirmedEntry, savedEntryFee } = require("./entry-summary");
const { participantFees } = require("./participant-fees");
const { escapeHtml: esc } = require("./text");
const files = require("../public/shared/download-names");
const norm = v => String(v || "").normalize("NFKC").replace(/\s+/g, "");
const CAT = { middle: "中学生", high: "高校生", elementary: "小学生", university: "大学生", student: "学生", general: "一般" };
const NOTE = "参加費は保存済みの金額です。ダブルス・団体は登録選手へ均等配分し、1円の余りは登録順に配分します。所属別の参考額であり、申込団体への請求額・入金額とは異なります。未確認額は合計を確定しません。";
// 従来の印刷画面と同じ固定コード。管理画面から開くBlob帳票のCSPで許可済み。
const BREAK_SCRIPT = `(function(){var c=document.getElementById("brk");function set(on){document.body.classList.toggle("brk",on);}
var q=location.search.match(/[?&]break=(team|pack)/);var on=document.body.classList.contains("brk");if(q){on=q[1]==="team";}else{try{var v=localStorage.getItem("ktta_reception_break");if(v!==null){on=v==="1";}}catch(e){}}
c.checked=on;set(on);c.addEventListener("change",function(){set(c.checked);try{localStorage.setItem("ktta_reception_break",c.checked?"1":"0");}catch(e){}});})();`;
const yen = v => v === null ? "要確認" : v.toLocaleString("ja-JP") + "円";
const sum = rows => rows.some(r => r.fee === null) ? null : rows.reduce((n, r) => n + r.fee, 0);
const parse = (v, fallback) => { try { return typeof v === "string" ? JSON.parse(v) : v || fallback; } catch (_) { return fallback; } };

function entryPeople(e) {
  const ex = parse(e.extra_json, {});
  const members = parse(e.team_members, []);
  if (Array.isArray(members) && members.length) {
    return members.map((member, i) => {
      const p = typeof member === "object" ? member : (ex.members?.[i] || {});
      return { name: typeof member === "string" ? member : p.name, team: p.team || e.team,
        id: p.player_id, furi: p.furigana, grade: p.age_group || CAT[p.category] || "" };
    }).filter(p => String(p.name || "").trim());
  }
  const people = [{ name: e.name, team: e.team, id: e.player_id, furi: e.furigana,
    grade: e.age_group || CAT[e.category] || CAT[e.division] || e.division || "" }];
  if (e.is_doubles || /ダブルス|複/.test(e.event || "")) {
    const p = ex.players?.[1] || {};
    people.push({ name: e.partner_name, team: e.partner_team || e.team, id: e.partner_player_id,
      furi: e.partner_furigana, grade: p.age_group || CAT[p.category] || "" });
  }
  return people.filter(p => String(p.name || "").trim());
}

function buildReceptionRoster(entrants) {
  const entries = (entrants || []).filter(isConfirmedEntry);
  const numbers = new Set(), splitEvents = new Set();
  entries.forEach(e => {
    if (!(Number(e.bracket_number) > 0)) return;
    const k = JSON.stringify([e.event, e.bracket_number]);
    if (numbers.has(k)) splitEvents.add(e.event);
    numbers.add(k);
  });
  const teams = new Map();
  let unallocated = 0;
  entries.forEach(e => {
    const people = entryPeople(e), fee = savedEntryFee(e);
    if (!people.length) { unallocated++; return; }
    // 既存の申込控えと同じ配分を使う。同名でも別IDは統合しない。
    const shares = participantFees([{ type: "team", fee: fee ?? 0,
      members: people.map((_, i) => String(i)), members_detail: people.map((_, i) => ({ player_id: String(i + 1) })) }], fee ?? 0).rows;
    people.forEach((p, i) => {
      const teamName = String(p.team || "").trim() || "(所属未記入)";
      if (!teams.has(teamName)) teams.set(teamName, { name: teamName, people: new Map() });
      const team = teams.get(teamName);
      const key = p.id ? "id:" + p.id : "name:" + norm(p.name);
      if (!team.people.has(key)) team.people.set(key, { name: String(p.name).trim(), furi: p.furi || "", rows: [] });
      const person = team.people.get(key);
      if (!person.furi && p.furi) person.furi = p.furi;
      const n = Number(e.bracket_number);
      const side = splitEvents.has(e.event) ? ({ L: "左", R: "右" }[e.bracket_side] || "") : "";
      person.rows.push({ event: e.event || "種目未設定", grade: p.grade || "",
        number: Number.isSafeInteger(n) && n > 0 ? side + n : "",
        partner: people.length === 2 && (e.is_doubles || /ダブルス|複/.test(e.event || "")) ? people[1 - i].name : "",
        partnerTeam: people.length === 2 && (e.is_doubles || /ダブルス|複/.test(e.event || "")) ? people[1 - i].team || "" : "",
        fee: fee === null ? null : shares[i].amount });
    });
  });
  let serial = 0;
  const list = [...teams.values()].sort((a, b) => a.name.localeCompare(b.name, "ja")).map((t, i) => {
    const people = [...t.people.values()].sort((a, b) => (a.furi || a.name).localeCompare(b.furi || b.name, "ja"));
    people.forEach(p => {
      p.key = "P" + (++serial);
      p.rows.sort((a, b) => a.event.localeCompare(b.event, "ja"));
      p.fee = sum(p.rows);
    });
    const rows = people.flatMap(p => p.rows);
    return { name: t.name, key: "T" + i, people, count: rows.length, fee: sum(rows), unknown: rows.filter(r => r.fee === null).length };
  });
  const rows = list.flatMap(t => t.people.flatMap(p => p.rows));
  return { teams: list, entries: entries.length, persons: serial, unallocated,
    fee: unallocated ? null : sum(rows), knownFee: rows.reduce((n, r) => n + (r.fee ?? 0), 0) };
}

function buildReceptionRosterHTML(t, entrants, opts = {}) {
  const data = buildReceptionRoster(entrants);
  const tables = data.teams.map(team => `<section><table><colgroup>${[10, 37, 17, 41, 33, 13, 19, 20].map(w => `<col style="width:${w}mm">`).join("")}</colgroup>
<thead><tr><th colspan="8" class="team">${esc(team.name)}<span>選手 ${team.people.length}名 / 出場延べ ${team.count}件</span></th></tr>
<tr><th>受付</th><th>選手名・ふりがな</th><th>学年・区分</th><th>出場種目</th><th>ペア相手</th><th>種目<br>番号</th><th>種目別<br>参加費</th><th>選手別<br>参加費計</th></tr></thead>
${team.people.map(p => `<tbody>${p.rows.map((r, i) => `<tr>${i ? "" : `<td rowspan="${p.rows.length}" class="check"><span></span></td><th rowspan="${p.rows.length}" scope="rowgroup" class="name">${esc(p.name)}<small>${esc(p.furi)}</small></th>`}
<td>${esc(r.grade)}</td><td class="event">${esc(r.event)}</td><td>${esc(r.partner)}${r.partnerTeam && r.partnerTeam !== team.name ? `<small>${esc(r.partnerTeam)}</small>` : ""}</td>
<td class="number">${esc(r.number)}</td><td class="fee">${yen(r.fee)}</td>${i ? "" : `<td class="fee person-total" rowspan="${p.rows.length}">${yen(p.fee)}</td>`}</tr>`).join("")}</tbody>`).join("")}
<tbody class="total"><tr><th colspan="6" scope="row">${esc(team.name)}　参加費合計${team.unknown ? `（未確認 ${team.unknown}枠）` : ""}</th><td colspan="2">${yen(team.fee)}</td></tr></tbody></table></section>`).join("");
  return { data, html: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(files.title("受付名簿", t))}</title>
<style>@page{size:A4 portrait;margin:10mm}*{box-sizing:border-box}body{margin:0;background:#fff;color:#1b1d22;font:10pt/1.45 "BIZ UDPGothic","Hiragino Sans","Yu Gothic",sans-serif;letter-spacing:0}.toolbar{padding:12px 20px;background:#f2f3f1;border-bottom:1px solid #ccc;display:flex;flex-wrap:wrap;gap:12px;align-items:center}.toolbar button{font:inherit;padding:8px 16px;background:#14294a;color:white;border:0;border-radius:4px}.toolbar span{font-size:12px}.scroll{overflow-x:auto}.paper{width:190mm;margin:6mm auto}header{padding-bottom:3mm;border-bottom:1pt solid #14294a;margin-bottom:4mm}h1{font-size:15pt;margin:0 0 2mm;line-height:1.4}header p{margin:1mm 0;font-size:9pt}section{margin-bottom:5mm}table{width:190mm;border-collapse:collapse;table-layout:fixed}th,td{border:.5pt solid #92969c;padding:1.7mm 1.2mm;vertical-align:middle;overflow-wrap:anywhere}thead{display:table-header-group}thead th{background:#eaf0f6;font-size:8.5pt;text-align:center;line-height:1.3}.team{text-align:left;font-size:13pt;color:#14294a;background:#fff;border:0;border-bottom:1pt solid #14294a;padding:2mm 0}.team span{float:right;font-size:8.5pt;font-weight:400;color:#3e444c;margin-top:1mm}.name{text-align:left;font-size:10.5pt;font-weight:700}small{display:block;font-size:7.5pt;font-weight:400;line-height:1.4;margin-top:.7mm}.event{font-weight:600;font-size:9pt}.check{text-align:center}.check span{display:inline-block;width:4mm;height:4mm;border:.7pt solid #555}.number{text-align:center;font-weight:700;min-height:8mm}.fee{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;font-size:9pt}.person-total{font-weight:700}.total th{text-align:left}.total td{text-align:right;font-weight:700}.total{background:#f2f3f1}.notes{font-size:8pt;line-height:1.6;margin:3mm 0}tbody{break-inside:avoid}tr{break-inside:avoid}footer{border-top:1pt solid #14294a;padding-top:3mm;font-weight:700;text-align:right}@media(max-width:760px){.paper{margin:4mm}.toolbar{padding:10px 14px}}@media print{.toolbar{display:none}.scroll{overflow:visible}.paper{margin:0}th,td{-webkit-print-color-adjust:exact;print-color-adjust:exact}}</style></head><body>
<style>body.brk section+section{break-before:page}.toolbar label{display:flex;align-items:center;gap:6px;min-height:36px;font-size:13px}</style>
<div class="toolbar"><button type="button" onclick="window.print()">印刷 / PDF保存</button><label><input id="brk" type="checkbox">チームごとに改ページする</label><span>A4縦・余白10mm</span></div><div class="scroll"><main class="paper"><header><h1>${esc(t.name || "")}　受付名簿</h1><p>${esc(t.date || "")}　${esc(t.venue || "")}</p><p>確定出場 ${data.entries}件 / ${data.teams.length}所属 / 選手 ${data.persons}名（所属別）</p></header>
<p class="notes">種目番号は組合せ表の番号です。未設定の場合は空欄に記入できます。ダブルスのペアは同じ番号です。</p>${tables || "<p>確定した出場はまだありません。</p>"}<footer>大会全体の参加費合計　${yen(data.fee)}${data.fee === null ? `（確認済み分 ${yen(data.knownFee)}）` : ""}</footer><p class="notes">${NOTE}${data.unallocated ? ` 氏名未記入の出場 ${data.unallocated}件は名簿に配分できません。` : ""}</p></main></div><script>${BREAK_SCRIPT}</script></body></html>`.replace("<body>", opts.pack === false ? '<body class="brk">' : "<body>") };
}

function buildReceptionRosterWorkbook(t, entrants) {
  const XLSX = require("xlsx-js-style");
  const { makeSheet, writeWorkbook } = require("./entry-workbook");
  const { unzipSync, zipSync, strFromU8, strToU8 } = require("fflate");
  const data = buildReceptionRoster(entrants), wb = XLSX.utils.book_new();
  const money = n => ({ v: n === null ? "要確認" : n, z: '#,##0"円"' });
  const rows = data.teams.flatMap(team => team.people.flatMap(p => p.rows.map(r => ({ cells: [
    { v: "" }, { v: team.name }, { v: p.name }, { v: p.furi }, { v: r.grade }, { v: r.event },
    { v: r.partner }, { v: r.partnerTeam }, { v: r.number }, money(r.fee), { v: p.key }, { v: team.key },
  ] }))));
  const names = ["受付名簿", "選手別参加費", "チーム別参加費"];
  const subtitle = `${t.date || ""}　${t.venue || ""}　確定出場 ${data.entries}件`;
  const ws = makeSheet({ title: `${t.name || ""}　受付名簿`, subtitle: "種目番号は空欄に記入できます。" + subtitle,
    header: ["受付", "所属", "選手名", "ふりがな", "学年・区分", "出場種目", "ペア相手", "相手所属", "種目番号", "種目別参加費", "選手集計キー", "所属集計キー"],
    rows, minWidths: [6, 20, 18, 20, 12, 28, 18, 20, 10, 14], maxWidth: 40 });
  ws["!cols"][10].hidden = true; ws["!cols"][11].hidden = true;
  XLSX.utils.book_append_sheet(wb, ws, names[0]);
  const end = Math.max(5, rows.length + 4);
  const range = c => `'受付名簿'!$${c}$5:$${c}$${end}`;
  const formula = (key, value) => ({ t: value === null ? "s" : "n", v: value === null ? "要確認" : value,
    f: `IF(COUNTIFS(${range("K")},${key},${range("J")},"要確認")>0,"要確認",SUMIF(${range("K")},${key},${range("J")}))`, z: '#,##0"円"' });
  const people = data.teams.flatMap(team => team.people.map(p => ({ team, p })));
  const ps = makeSheet({ title: `${t.name || ""}　選手別参加費`, subtitle: NOTE,
    header: ["所属", "氏名", "ふりがな", "出場延べ数", "参加費計", "確認事項", "選手集計キー", "所属集計キー"],
    rows: people.map(({ team, p }) => ({ cells: [{ v: team.name }, { v: p.name }, { v: p.furi }, { v: p.rows.length }, money(p.fee),
      { v: p.fee === null ? "保存額を確認してください" : "" }, { v: p.key }, { v: team.key }] })),
    minWidths: [22, 20, 22, 12, 16, 30] });
  people.forEach(({ p }, i) => Object.assign(ps["E" + (i + 5)], formula("G" + (i + 5), p.fee)));
  ps["!cols"][6].hidden = true; ps["!cols"][7].hidden = true;
  XLSX.utils.book_append_sheet(wb, ps, names[1]);
  const ts = makeSheet({ title: `${t.name || ""}　所属別参加費合計`, subtitle: NOTE,
    header: ["所属", "選手数", "出場延べ数", "参加費合計", "確認事項", "所属集計キー"],
    rows: [...data.teams.map(team => ({ cells: [{ v: team.name }, { v: team.people.length }, { v: team.count }, money(team.fee),
      { v: team.unknown ? `未確認 ${team.unknown}枠` : "" }, { v: team.key }] })),
    { total: true, cells: [{ v: "大会全体" }, { v: data.persons }, { v: rows.length }, money(data.fee),
      { v: data.unallocated ? `氏名未記入 ${data.unallocated}件・金額未配分` : "" }, { v: "" }] }], minWidths: [28, 12, 14, 18, 35] });
  data.teams.forEach((team, i) => {
    const row = i + 5;
    Object.assign(ts["D" + row], { ...formula("F" + row, team.fee),
      f: `IF(COUNTIFS(${range("L")},F${row},${range("J")},"要確認")>0,"要確認",SUMIF(${range("L")},F${row},${range("J")}))` });
  });
  if (!data.unallocated) {
    const row = data.teams.length + 5, end = row - 1;
    Object.assign(ts["D" + row], { t: data.fee === null ? "s" : "n", v: data.fee === null ? "要確認" : data.fee,
      f: data.teams.length ? `IF(COUNTIF(D5:D${end},"要確認")>0,"要確認",SUM(D5:D${end}))` : "0" });
  }
  ts["!cols"][5].hidden = true;
  XLSX.utils.book_append_sheet(wb, ts, names[2]);
  [ws, ps, ts].forEach((sheet, i) => {
    const last = [9, 5, 4][i];
    sheet["!merges"] = [0, 1].map(r => ({ s: { r, c: 0 }, e: { r, c: last } }));
    sheet.A1.s = { ...sheet.A1.s, alignment: { wrapText: true, vertical: "center" } };
    sheet.A2.s = { ...sheet.A2.s, alignment: { wrapText: true, vertical: "center" } };
    sheet["!rows"][0].hpt = 40;
    sheet["!rows"][1].hpt = i ? 64 : 36;
  });
  // 罫線ライブラリが保存しない印刷設定だけを補う。各シートをA4横・横1枚にし、見出しを繰り返す。
  const files = unzipSync(writeWorkbook(wb));
  names.forEach((_, i) => {
    const path = `xl/worksheets/sheet${i + 1}.xml`;
    files[path] = strToU8(strFromU8(files[path])
      .replace(/(<worksheet\b[^>]*>)/, '$1<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>')
      .replace(/(<pageMargins\b[^>]*\/>)/, '$1<pageSetup paperSize="9" orientation="landscape" fitToWidth="1" fitToHeight="0"/>'));
  });
  const defs = names.map((name, i) => `<definedName name="_xlnm.Print_Titles" localSheetId="${i}">'${name}'!$1:$4</definedName><definedName name="_xlnm.Print_Area" localSheetId="${i}">'${name}'!$A$1:$${["J", "F", "E"][i]}$${Math.max(5, [rows.length, people.length, data.teams.length + 1][i] + 4)}</definedName>`).join("");
  const book = strFromU8(files["xl/workbook.xml"]);
  const withNames = book.includes("<definedNames>") ? book.replace("</definedNames>", defs + "</definedNames>") : book.replace("</workbook>", `<definedNames>${defs}</definedNames></workbook>`);
  files["xl/workbook.xml"] = strToU8(withNames.replace("</workbook>", '<calcPr calcId="0" calcMode="auto" fullCalcOnLoad="1" forceFullCalc="1"/></workbook>'));
  return Buffer.from(zipSync(files, { level: 6 }));
}

module.exports = { buildReceptionRoster, buildReceptionRosterHTML, buildReceptionRosterWorkbook };
